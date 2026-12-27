import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import sharp from 'sharp';
import { createLayerImages, fillBackground, needsSubjectChecks } from './pixels.js';
import { createParallaxService, fetchGalleryImage } from './service.js';
import { createPuzzleLayersRouter } from './router.js';
import { prepareModelInput, cropPrediction, MODEL_SIZE } from './input.js';
import { prepareDepthInput, normalizeDepthPrediction } from './depth.js';

const width = 48; const height = 48;
const pixels = Buffer.alloc(width * height * 3);
const mask = Buffer.alloc(width * height);
for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
  const i = y * width + x; const subject = x >= 16 && x < 32 && y >= 12 && y < 36;
  pixels.set(subject ? [240, 40, 30] : [30, 80, 180], i * 3); mask[i] = subject ? 255 : 0;
}
const image = await sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer();
const fixture = await createLayerImages(image, mask, width, height);

test('model preprocessing preserves portrait geometry and dark RGB values, then crops padding', async () => {
  const portrait = await sharp({ create: { width: 12, height: 24, channels: 3, background: { r: 50, g: 25, b: 10 } } }).png().toBuffer();
  const layout = await prepareModelInput(portrait);
  assert.equal(layout.width, 512); assert.equal(layout.height, 1024);
  assert.equal(layout.left, 256); assert.equal(layout.top, 0);
  assert.equal(layout.values[0], 0);
  assert.ok(Math.abs(layout.values[layout.left] - 50 / 255) < 0.000001);
  const prediction = new Float32Array(MODEL_SIZE * MODEL_SIZE);
  prediction[256] = 0.75;
  const cropped = cropPrediction(prediction, layout);
  assert.equal(cropped.length, 512 * 1024); assert.equal(cropped[0], 191);
  assert.throws(() => cropPrediction(new Float32Array(MODEL_SIZE * MODEL_SIZE), layout), /未识别/);
  prediction[256] = NaN;
  assert.throws(() => cropPrediction(prediction, layout), /无效/);
});

test('subject checks flip back to source coordinates and change brightness only inside the image', async () => {
  const rgb = Buffer.from([40, 20, 10, 200, 100, 50]);
  const source = await sharp(rgb, { raw: { width: 2, height: 1, channels: 3 } }).png().toBuffer();
  const original = await prepareModelInput(source);
  const flipped = await prepareModelInput(source, { flip: true });
  const centered = await prepareModelInput(source, { centered: true });
  const offset = original.top * MODEL_SIZE + original.left;
  assert.equal(flipped.values[offset], original.values[offset + original.width - 1]);
  assert.ok(Math.abs(centered.values[offset] - original.values[offset] + 0.5) < 0.000001);
  assert.equal(centered.values[0], 0, 'padding stays black during the brightness check');
  const prediction = new Float32Array(MODEL_SIZE * MODEL_SIZE);
  prediction[offset] = 0.75;
  const restored = cropPrediction(prediction, flipped);
  assert.equal(restored[original.width - 1], 191);
  assert.equal(restored[0], 0);
});

test('depth inputs stay bounded for extreme ratios and output increases towards nearer surfaces', async () => {
  for (const [w, h] of [[1024, 350], [350, 1024], [1024, 1], [1, 1024], [1, 1]]) {
    const source = await sharp({ create: { width: w, height: h, channels: 3, background: '#ffffff' } }).png().toBuffer();
    const input = await prepareDepthInput(source);
    assert.ok(input.width <= 1022 && input.height <= 1022);
    assert.equal(input.width % 14, 0); assert.equal(input.height % 14, 0);
    assert.equal(input.values.length, input.width * input.height * 3);
    assert.ok(Math.abs(input.values[0] - (1 - 0.485) / 0.229) < 0.00001);
  }
  assert.deepEqual([...normalizeDepthPrediction(new Float32Array([2, 4, 6, 8]), [1, 2, 2]).data], [0, 85, 170, 255]);
  assert.deepEqual([...normalizeDepthPrediction(new Float32Array(4).fill(2), [1, 2, 2]).data], [0, 0, 0, 0]);
  assert.throws(() => normalizeDepthPrediction(new Float32Array([NaN]), [1, 1]), /无效/);
  assert.throws(() => normalizeDepthPrediction(new Float32Array(4), [1, 3, 3]), /尺寸无效/);
});

async function options(t, override = {}) {
  const root = path.resolve('node_modules/.cache/parallax-tests'); await fs.mkdir(root, { recursive: true });
  const cacheDir = await fs.mkdtemp(path.join(root, 'case-'));
  t.after(async () => { assert.ok(cacheDir.startsWith(root + path.sep)); await fs.rm(cacheDir, { recursive: true, force: true }); });
  return {
    cacheDir, lookupImage: async (id) => ({ image_url: `https://example.com/${id}.webp`, style: '海报版' }),
    loadImage: async () => image, getModel: async () => 'fixture-model', getDepthModel: async () => 'fixture-depth-model', availableMemory: () => Infinity,
    onMetrics: () => {},
    runWorker: async ({ output }) => {
      await fs.writeFile(path.join(output, 'foreground.webp'), fixture.foreground);
      await fs.writeFile(path.join(output, 'subject.webp'), fixture.subject);
      await fs.writeFile(path.join(output, 'background.webp'), fixture.background);
      await fs.writeFile(path.join(output, 'meta.json'), JSON.stringify({ width, height, hasForeground: fixture.hasForeground }));
    }, ...override,
  };
}

test('separation creates real alpha, removes subject colors from the background, and preserves known pixels', async () => {
  const foreground = await sharp(fixture.subject).raw().toBuffer();
  assert.equal(foreground[3], 0);
  assert.equal(foreground[(24 * width + 24) * 4 + 3], 255);
  assert.equal(foreground[(24 * width + 24) * 4], 240, 'subject identity pixels are preserved');
  const filled = fillBackground(pixels, mask, width, height);
  assert.deepEqual([...filled.subarray((24 * width + 24) * 3, (24 * width + 24) * 3 + 3)], [30, 80, 180]);
  assert.deepEqual([...filled.subarray(0, 3)], [...pixels.subarray(0, 3)]);
  await assert.rejects(() => createLayerImages(image, Buffer.alloc(width * height), width, height), /无法可靠/);
  await assert.rejects(() => createLayerImages(image, Buffer.alloc(width * height, 255), width, height), /无法可靠/);
});

test('saliency alone keeps detached details with the character and preserves aligned source pixels', async () => {
  const w = 96; const h = 96;
  const rgb = Buffer.alloc(w * h * 3);
  const matte = Buffer.alloc(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    const main = x >= 35 && x < 65 && y >= 12 && y < 76;
    const near = x < 18 && y > 78;
    const fringe = x === 34 && y >= 12 && y < 76;
    matte[i] = main || near ? 255 : fringe ? 115 : 0;
    rgb.set(main ? [240, 40, 30] : near ? [30, 190, 40] : fringe ? [130, 60, 100] : [30, 80, 180], i * 3);
  }
  // A tiny disconnected high-confidence mark must not turn into floating scenery.
  matte[4 * w + 90] = 255;
  const source = await sharp(rgb, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  const layers = await createLayerImages(source, matte, w, h);
  assert.equal(layers.hasForeground, false, 'geometry alone cannot establish foreground depth');
  const subject = await sharp(layers.subject).ensureAlpha().raw().toBuffer();
  const foreground = await sharp(layers.foreground).ensureAlpha().raw().toBuffer();
  assert.equal(subject[(40 * w + 45) * 4 + 3], 255);
  assert.equal(foreground[(40 * w + 45) * 4 + 3], 0);
  assert.equal(foreground[(88 * w + 8) * 4 + 3], 0);
  assert.equal(subject[(88 * w + 8) * 4 + 3], 255);
  assert.equal(subject[(4 * w + 90) * 4 + 3], 0);
  const composite = await sharp(layers.background).composite([{ input: layers.subject }, { input: layers.foreground }]).removeAlpha().raw().toBuffer();
  let maxError = 0;
  for (let i = 0; i < rgb.length; i++) maxError = Math.max(maxError, Math.abs(rgb[i] - composite[i]));
  assert.ok(maxError <= 2, `aligned composite changed source by ${maxError}`);
  const empty = await sharp(fixture.foreground).ensureAlpha().raw().toBuffer();
  assert.equal(fixture.hasForeground, false);
  assert.equal(empty.some((value, i) => i % 4 === 3 && value > 0), false);
});

test('depth keeps extended hands and detached character details in the complete subject layer', async () => {
  const w = 96; const h = 96;
  const rgb = Buffer.alloc(w * h * 3);
  const matte = Buffer.alloc(w * h);
  const depth = Buffer.alloc(w * h, 25);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    const main = x >= 28 && x < 68 && y >= 10 && y < 84;
    const hand = x >= 36 && x < 60 && y >= 65;
    const detached = x < 12 && y >= 84;
    const accessory = x >= 8 && x < 16 && y >= 64 && y < 74;
    const near = x >= 80 && y >= 76;
    matte[i] = main || hand || detached || accessory ? 255 : 0;
    depth[i] = near ? 255 : hand || detached || accessory ? 210 : main ? 120 : 25;
    rgb.set(hand ? [30, 190, 40] : detached ? [190, 30, 70] : accessory ? [15, 15, 20] : near ? [70, 180, 30] : main ? [240, 40, 30] : [30, 80, 180], i * 3);
  }
  const source = await sharp(rgb, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  const layers = await createLayerImages(source, matte, w, h, { depth: { data: depth, width: w, height: h } });
  assert.equal(layers.hasForeground, true, 'independent scenery outside the character can still become foreground');
  const subject = await sharp(layers.subject).ensureAlpha().raw().toBuffer();
  const foreground = await sharp(layers.foreground).ensureAlpha().raw().toBuffer();
  const face = (28 * w + 48) * 4;
  const hand = (74 * w + 48) * 4;
  const detached = (90 * w + 6) * 4;
  const accessory = (68 * w + 12) * 4;
  const near = (84 * w + 86) * 4;
  assert.equal(subject[face + 3], 255);
  assert.equal(foreground[face + 3], 0, 'the face stays in the subject layer');
  assert.deepEqual([...subject.subarray(hand, hand + 4)], [30, 190, 40, 255], 'the extended hand stays intact in the subject');
  assert.equal(foreground[hand + 3], 0, 'depth cannot move the hand into foreground');
  assert.deepEqual([...subject.subarray(detached, detached + 4)], [190, 30, 70, 255], 'detached character details stay with the subject');
  assert.equal(foreground[detached + 3], 0);
  assert.deepEqual([...subject.subarray(accessory, accessory + 4)], [15, 15, 20, 255], 'high-contrast detached accessories stay in the subject');
  assert.equal(foreground[accessory + 3], 0);
  assert.equal(foreground[near + 3], 255);
  assert.equal(subject[near + 3], 0);
  for (let i = 0; i < matte.length; i++) {
    if (!matte[i]) continue;
    assert.equal(foreground[i * 4 + 3], 0, `character pixel ${i} must not enter foreground`);
    assert.equal(subject[i * 4 + 3], 255);
    assert.deepEqual([...subject.subarray(i * 4, i * 4 + 3)], [...rgb.subarray(i * 3, i * 3 + 3)], `character pixel ${i} was repainted`);
  }
  const composite = await sharp(layers.background).composite([{ input: layers.subject }, { input: layers.foreground }]).removeAlpha().raw().toBuffer();
  let maxError = 0;
  for (let i = 0; i < rgb.length; i++) maxError = Math.max(maxError, Math.abs(rgb[i] - composite[i]));
  assert.ok(maxError <= 2, `aligned depth layers changed source by ${maxError}`);
  const flat = await createLayerImages(source, matte, w, h, { depth: { data: Buffer.alloc(w * h, 120), width: w, height: h } });
  assert.equal(flat.hasForeground, false, 'an uninformative depth map cannot invent an extra near object');
});

test('color boundaries keep a genuinely nearer prop whole without entering the character', async () => {
  const w = 96; const h = 96;
  const rgb = Buffer.alloc(w * h * 3);
  const matte = Buffer.alloc(w * h);
  const depth = Buffer.alloc(w * h, 25);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    const main = x >= 24 && x < 72 && y >= 8 && y < 88;
    const prop = x >= 2 && x < 14 && y >= 62 && y < 80;
    const base = x < 16 && y >= 80;
    matte[i] = main ? 255 : 0;
    depth[i] = base || prop && y >= 70 ? 235 : prop ? 165 : main ? 120 : 25;
    rgb.set(prop ? [28, 25, 34] : main || base ? [220, 210, 205] : [30, 80, 180], i * 3);
  }
  const source = await sharp(rgb, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  const layers = await createLayerImages(source, matte, w, h, { depth: { data: depth, width: w, height: h } });
  const foreground = await sharp(layers.foreground).ensureAlpha().raw().toBuffer();
  assert.equal(foreground[(66 * w + 8) * 4 + 3], 255, 'the top half of the near prop must move with its lower half');
  assert.equal(foreground[(24 * w + 48) * 4 + 3], 0, 'the face remains separate');
  for (let y = 62; y < 70; y++) for (let x = 2; x < 14; x++) depth[y * w + x] = 85;
  const uncertain = await createLayerImages(source, matte, w, h, { depth: { data: depth, width: w, height: h } });
  const rejected = await sharp(uncertain.foreground).ensureAlpha().raw().toBuffer();
  assert.equal(rejected[(75 * w + 8) * 4 + 3], 0, 'a mixed-depth prop is rejected whole instead of lifting only its nearer half');
});

test('decorations behind the character stay in the background despite strong contrast and depth variation', async () => {
  const w = 96; const h = 96;
  const rgb = Buffer.alloc(w * h * 3);
  const matte = Buffer.alloc(w * h);
  const depth = Buffer.alloc(w * h, 25);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    const main = x >= 24 && x < 72 && y >= 8 && y < 88;
    const detail = x < 10 && y >= 20 && y < 35;
    const largeBackground = x >= 76 && y >= 40;
    matte[i] = main ? 255 : 0;
    depth[i] = main ? 235 : detail ? 130 : largeBackground ? 140 : 25;
    rgb.set(main ? [230, 70, 40] : detail ? [240, 180, 30] : largeBackground ? [30, 80, 200] : [30, 80, 180], i * 3);
  }
  const source = await sharp(rgb, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  const layers = await createLayerImages(source, matte, w, h, { depth: { data: depth, width: w, height: h } });
  assert.equal(layers.hasForeground, false, 'foreground must be nearer than the character');
  const foreground = await sharp(layers.foreground).ensureAlpha().raw().toBuffer();
  assert.equal(foreground[(26 * w + 4) * 4 + 3], 0, 'the farther upper decoration stays behind the character');
  assert.equal(foreground[(70 * w + 86) * 4 + 3], 0, 'large background regions stay in the background layer');
  let area = 0; let backgroundArea = 0;
  for (let i = 0; i < matte.length; i++) {
    if (!matte[i]) backgroundArea++;
    else assert.equal(foreground[i * 4 + 3], 0, 'the complete character is protected');
    if (foreground[i * 4 + 3] >= 10) area++;
  }
  assert.ok(area <= w * h * 0.08 && area <= backgroundArea * 0.2, 'foreground only contains a small part of the background');
});

test('uncertain road reflections at the bottom stay in the background', async () => {
  const w = 96; const h = 128;
  const rgb = Buffer.alloc(w * h * 3);
  const matte = Buffer.alloc(w * h);
  const depth = Buffer.alloc(w * h, 25);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    const main = x >= 32 && x < 64 && y >= 8 && y < 112;
    const floor = y >= 112;
    matte[i] = main ? 255 : 0;
    depth[i] = main ? 120 : floor ? Math.round(120 + (y - 112) / 15 * 135) : 25;
    rgb.set(main ? [225, 60, 40] : floor ? [70, 110, 160] : [30, 80, 120], i * 3);
  }
  const source = await sharp(rgb, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  const layers = await createLayerImages(source, matte, w, h, { depth: { data: depth, width: w, height: h } });
  assert.equal(layers.hasForeground, false, 'a continuous floor depth gradient is insufficient evidence for an independent foreground object');
  const foreground = await sharp(layers.foreground).ensureAlpha().raw().toBuffer();
  assert.equal(foreground.some((value, i) => i % 4 === 3 && value > 0), false);
});

test('attached translucent fins, bright character effects and detached ornaments stay with the role', async () => {
  const w = 96; const h = 128;
  const rgb = Buffer.alloc(w * h * 3);
  const matte = Buffer.alloc(w * h);
  const depth = Buffer.alloc(w * h, 25);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    const body = x >= 30 && x < 66 && y >= 10 && y < 110;
    const fin = x >= 15 && x < 30 && y >= 60 && y < 100;
    const effect = x >= 66 && x < 81 && y >= 30 && y < 36;
    const ornament = x >= 7 && x < 13 && y >= 20 && y < 26;
    matte[i] = body || ornament ? 255 : fin ? 60 : effect ? 80 : 0;
    depth[i] = effect || ornament ? 240 : body ? 120 : fin ? 40 : 25;
    rgb.set(body ? [225, 60, 40] : fin ? [40, 170, 200] : effect || ornament ? [245, 250, 255] : [30, 80, 120], i * 3);
  }
  const source = await sharp(rgb, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  const layers = await createLayerImages(source, matte, w, h, { depth: { data: depth, width: w, height: h } });
  const subject = await sharp(layers.subject).ensureAlpha().raw().toBuffer();
  const foreground = await sharp(layers.foreground).ensureAlpha().raw().toBuffer();
  for (const [x, y] of [[20, 80], [74, 32], [9, 23], [48, 105]]) {
    const offset = (y * w + x) * 4;
    assert.ok(subject[offset + 3] > 0, 'role detail is retained regardless of its depth or brightness');
    assert.equal(foreground[offset + 3], 0);
  }
  const composite = await sharp(layers.background).composite([{ input: layers.subject }, { input: layers.foreground }]).removeAlpha().raw().toBuffer();
  for (let i = 0; i < rgb.length; i++) assert.ok(Math.abs(rgb[i] - composite[i]) <= 2);
});

test('small foreground fragments near every canvas edge stay in the background', async () => {
  const w = 128; const h = 128;
  for (const [edgeX, edgeY] of [[0, 40], [122, 40], [15, 0], [100, 120]]) {
    const rgb = Buffer.alloc(w * h * 3);
    const matte = Buffer.alloc(w * h);
    const depth = Buffer.alloc(w * h, 25);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const body = x >= 42 && x < 86 && y >= 18 && y < 110;
      const prop = x >= 12 && x < 28 && y >= 88 && y < 106;
      const fragment = x >= edgeX && x < edgeX + 6 && y >= edgeY && y < edgeY + 8;
      matte[i] = body ? 255 : 0;
      depth[i] = body ? 120 : prop || fragment ? 250 : 25;
      rgb.set(body ? [225, 60, 40] : prop || fragment ? [35, 220, 60] : [30, 80, 120], i * 3);
    }
    const source = await sharp(rgb, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
    const layers = await createLayerImages(source, matte, w, h, { depth: { data: depth, width: w, height: h } });
    const foreground = await sharp(layers.foreground).ensureAlpha().raw().toBuffer();
    assert.equal(layers.hasForeground, true, 'a substantial independent foreground object is retained');
    assert.equal(foreground[(96 * w + 20) * 4 + 3], 255);
    assert.equal(foreground[((edgeY + 3) * w + edgeX + 2) * 4 + 3], 0, 'tiny edge details cannot be expanded into foreground');
  }
});

test('mirrored ground reflections separate from the shoe while ordinary lower body details remain', async () => {
  const w = 96; const h = 128;
  for (const reflected of [true, false]) {
    const rgb = Buffer.alloc(w * h * 3);
    const matte = Buffer.alloc(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const body = x >= 30 && x < 66 && y >= 10 && y < 100;
      const shoe = x >= 44 && x < 58 && y >= 96 && y <= 112;
      const lower = x >= 44 && x < 58 && y > 112;
      matte[i] = body || shoe ? 250 : lower ? 220 : 0;
      for (let c = 0; c < 3; c++) {
        const textureY = reflected && lower ? 224 - y : y;
        rgb[i * 3 + c] = shoe || lower ? (x * 37 + textureY * 71 + c * 97) % 256 : body ? 180 : 40;
      }
    }
    const source = await sharp(rgb, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
    const layers = await createLayerImages(source, matte, w, h);
    const subject = await sharp(layers.subject).ensureAlpha().raw().toBuffer();
    assert.equal(subject[(109 * w + 50) * 4 + 3], 255, 'the actual shoe remains fully opaque');
    assert.equal(subject[(121 * w + 50) * 4 + 3] > 0, !reflected, 'only a verified mirrored duplicate is removed');
    const composite = await sharp(layers.background).composite([{ input: layers.subject }, { input: layers.foreground }]).removeAlpha().raw().toBuffer();
    for (let i = 0; i < rgb.length; i++) assert.ok(Math.abs(rgb[i] - composite[i]) <= 2);
  }
});

test('subject checks remove broad background adhesion while preserving translucent effects and body boundaries', async () => {
  const w = 128; const h = 128;
  const rgb = Buffer.alloc(w * h * 3);
  const matte = Buffer.alloc(w * h);
  const check = Buffer.alloc(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    const body = x >= 48 && x < 88 && y >= 10 && y < 116;
    const background = x < 48 && y >= 24 && y < 100;
    const fin = x < 48 && y >= 100 && y < 116;
    const ornament = x >= 88 && y >= 30 && y < 50;
    matte[i] = body ? 255 : background ? 140 : fin ? 60 : ornament ? 80 : 0;
    check[i] = body ? 255 : 0;
    rgb.set(body ? [225, 60, 40] : fin || ornament ? [70, 170, 200] : [30, 80, 120], i * 3);
  }
  const source = await sharp(rgb, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  assert.equal(needsSubjectChecks(matte, w, h), true, 'broad uncertain edge scenery triggers supplementary checks');
  assert.equal(needsSubjectChecks(check, w, h), false, 'a clean central character needs no supplementary inference');
  const layers = await createLayerImages(source, matte, w, h, { subjectChecks: [check, check] });
  const subject = await sharp(layers.subject).ensureAlpha().raw().toBuffer();
  assert.equal(subject[(50 * w + 10) * 4 + 3], 0, 'confirmed broad background remains behind the role');
  for (const [x, y] of [[60, 50], [46, 50], [20, 108], [100, 40]]) {
    assert.ok(subject[(y * w + x) * 4 + 3] > 0, 'body boundary, transparent fin and attached ornament remain');
  }
  const uncertain = matte.map((value) => value === 255 ? 210 : value);
  assert.equal(needsSubjectChecks(uncertain, w, h), false, 'an uncertain primary role stays intact');
  const baseline = await createLayerImages(source, uncertain, w, h);
  const checked = await createLayerImages(source, uncertain, w, h, { subjectChecks: [Buffer.alloc(w * h)] });
  assert.deepEqual(checked.subject, baseline.subject, 'a failed secondary interpretation cannot erase the primary role');
});

test('duplicate work is coalesced, two images run concurrently, and disk cache survives a service restart', async (t) => {
  let calls = 0; let active = 0; let peak = 0;
  const settings = await options(t);
  const original = settings.runWorker;
  settings.runWorker = async (args) => { calls++; active++; peak = Math.max(peak, active); await new Promise(setImmediate); await original(args); active--; };
  const service = createParallaxService(settings);
  const [one, duplicate, two] = await Promise.all([service.prepare(1), service.prepare(1), service.prepare(2)]);
  assert.deepEqual(one, duplicate); assert.notEqual(one.key, two.key);
  assert.equal(calls, 2); assert.equal(peak, 2);
  assert.deepEqual(await createParallaxService(settings).prepare(1), one); assert.equal(calls, 2);
  assert.ok(await service.asset(one.key, 'foreground.webp'));
  assert.ok(await service.asset(one.key, 'subject.webp'));
  assert.equal(await service.asset(one.key, 'input.png'), null);
  assert.equal(await service.asset('../private', 'foreground.webp'), null);
  await fs.unlink(path.join(settings.cacheDir, 'layers', one.key, 'subject.webp'));
  assert.deepEqual(await service.prepare(1), one, 'incomplete legacy cache is rebuilt');
  assert.equal(calls, 3);
});

test('all gallery styles can be layered while invalid ids and missing images still reject', async (t) => {
  let loaded = 0;
  const styles = ['三视图', '剪影版', '新增类型', '', undefined];
  const service = createParallaxService(await options(t, {
    lookupImage: async (id) => id === 9 ? null : { image_url: id === 10 ? '' : `https://example.com/${id}.webp`, style: styles[id - 3] },
    loadImage: async () => { loaded++; return image; },
  }));
  for (const id of [-1, {}, 'http://127.0.0.1', '../private', '']) await assert.rejects(() => service.prepare(id), { status: 400 });
  assert.equal(loaded, 0);
  for (let id = 3; id < 8; id++) assert.ok((await service.prepare(id)).key);
  assert.equal(loaded, 5);
  for (const id of [9, 10]) await assert.rejects(() => service.prepare(id), { status: 404 });
  assert.equal(loaded, 5, 'invalid gallery rows never reach image loading');
});

test('yinghua print mode reaches the worker and uses a distinct cache for the same URL', async (t) => {
  let style = '海报版';
  let depthCalls = 0;
  const tasks = [];
  const settings = await options(t, {
    lookupImage: async () => ({ image_url: 'https://example.com/same.webp', style }),
    getDepthModel: async () => { depthCalls++; return 'fixture-depth-model'; },
  });
  const write = settings.runWorker;
  settings.runWorker = async (args) => { tasks.push(args); await write(args); };
  const service = createParallaxService(settings);
  const ordinary = await service.prepare(1);
  for (style of ['影画合成', '零命 · 单色调深色剪影', '三命 · 暗色背景 / 亮色主角', '六命 · 全彩 / 肤色高光']) {
    const print = await service.prepare(1);
    assert.notEqual(print.key, ordinary.key);
  }
  assert.equal(tasks.length, 2, 'all print variants reuse the same corrected result');
  assert.deepEqual(tasks.map(({ typography }) => typography), [false, true]);
  assert.equal(depthCalls, 2);
  assert.equal(tasks[1].depthModel, tasks[0].depthModel, 'mixed image styles can reuse the same warm worker');
});

test('gallery GIF images can be loaded and layer preparation uses their first frame', async (t) => {
  const gif = await sharp(Buffer.concat([pixels, Buffer.alloc(pixels.length, 18)]), {
    raw: { width, height: height * 2, channels: 3, pageHeight: height },
  }).gif({ delay: [40, 90] }).toBuffer();
  t.mock.method(globalThis, 'fetch', async () => new Response(gif, { headers: { 'Content-Type': 'image/gif' } }));
  assert.deepEqual(await fetchGalleryImage('https://93.184.215.14/gallery.gif'), gif);
  const settings = await options(t, { loadImage: async () => gif });
  const write = settings.runWorker;
  settings.runWorker = async (args) => {
    const prepared = await sharp(await fs.readFile(args.input)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.equal(prepared.info.width, width); assert.equal(prepared.info.height, height);
    assert.deepEqual(prepared.data, pixels, 'the red/blue first frame is used instead of the grey second frame');
    await write(args);
  };
  assert.ok((await createParallaxService(settings).prepare(1)).key);
});

test('insufficient memory fails safely without downloading a model or reading images', async (t) => {
  let touched = false;
  const service = createParallaxService(await options(t, { availableMemory: () => 512 * 1024 * 1024, getModel: async () => { touched = true; return ''; }, loadImage: async () => { touched = true; return image; } }));
  await assert.rejects(() => service.prepare(1), { status: 503 }); assert.equal(touched, false);
});

test('configurable memory thresholds allow low-memory hosts to run single-worker jobs', async (t) => {
  const service = createParallaxService(await options(t, {
    availableMemory: () => 512 * 1024 * 1024,
    coldStartMinMemoryMb: 384,
    warmMinMemoryMb: 256,
    concurrency: 1,
  }));
  assert.ok((await service.prepare(1)).key);
  await service.close();
});

test('memory reservations reduce concurrency and an explicit single-worker setting is respected', async (t) => {
  for (const override of [{ availableMemory: () => 2500 * 1024 * 1024 }, { concurrency: 1 }]) {
    let active = 0; let peak = 0;
    const settings = await options(t, override);
    const write = settings.runWorker;
    settings.runWorker = async (args) => {
      active++; peak = Math.max(peak, active);
      try { await new Promise(setImmediate); await write(args); }
      finally { active--; }
    };
    const service = createParallaxService(settings);
    await Promise.all([service.prepare(1), service.prepare(2), service.prepare(3)]);
    assert.equal(peak, 1);
    await service.close();
  }
});

test('a bounded queue coalesces duplicates while full and recovers after a worker failure', async (t) => {
  const settings = await options(t, { concurrency: 2, maxPending: 3 });
  const write = settings.runWorker;
  const started = [];
  const gates = [];
  settings.runWorker = async (args) => {
    const number = started.length + 1;
    started.push(number);
    await new Promise((resolve) => gates.push(resolve));
    if (number === 1) throw new Error('fixture crash');
    await write(args);
  };
  const service = createParallaxService(settings);
  const first = assert.rejects(() => service.prepare(1), /fixture crash/);
  t.after(() => { for (const release of gates) release(); });
  while (gates.length < 1) await new Promise(setImmediate);
  const second = service.prepare(2);
  while (gates.length < 2) await new Promise(setImmediate);
  const errors = [];
  const waiting = [3, 4, 5].map((id) => service.prepare(id).catch((error) => { errors.push(error); return null; }));
  while (errors.length < 2) await new Promise(setImmediate);
  assert.ok(errors.every((error) => error.status === 429));
  const duplicate = service.prepare(2);
  assert.equal(started.length, 2);
  gates[0]();
  await first;
  while (gates.length < 3) await new Promise(setImmediate);
  gates[1](); gates[2]();
  assert.deepEqual(await duplicate, await second);
  assert.equal((await Promise.all(waiting)).filter(Boolean).length, 1);
  assert.equal((await fs.readdir(path.join(settings.cacheDir, 'work'))).length, 0);
  await service.close();
});

test('queued work expires without running and close rejects the remaining queued tasks', async (t) => {
  const settings = await options(t, { concurrency: 1, queueTimeoutMs: 20 });
  const write = settings.runWorker;
  let release;
  let calls = 0;
  settings.runWorker = async (args) => {
    calls++;
    await new Promise((resolve) => { release = resolve; });
    await write(args);
  };
  const service = createParallaxService(settings);
  const active = service.prepare(1);
  while (!release) await new Promise(setImmediate);
  await assert.rejects(() => service.prepare(2), /排队超时/);
  const queued = assert.rejects(() => service.prepare(3), /已关闭/);
  await new Promise(setImmediate);
  const closing = service.close();
  release();
  await Promise.all([active, queued, closing]);
  assert.equal(calls, 1);
  await assert.rejects(() => service.prepare(4), /已关闭/);
});

test('cache hits report timing and metrics failures cannot invalidate successful layers', async (t) => {
  const reports = [];
  const settings = await options(t, { onMetrics: (metrics) => { reports.push(metrics); } });
  const service = createParallaxService(settings);
  const first = await service.prepare(1);
  assert.deepEqual(await service.prepare(1), first);
  assert.equal(reports[0].cacheHit, false);
  assert.equal(reports[1].cacheHit, true);
  assert.ok(reports.every((metrics) => metrics.queueMs >= 0 && metrics.totalMs >= 0));
  const restarted = createParallaxService({ ...settings, onMetrics: () => { throw new Error('logger failed'); } });
  assert.deepEqual(await restarted.prepare(1), first);
  await Promise.all([service.close(), restarted.close()]);
});

test('persistent cache maintenance removes abandoned jobs while preserving active and recent work', async (t) => {
  const settings = await options(t);
  const workRoot = path.join(settings.cacheDir, 'work');
  const old = new Date(Date.now() - 7200000);
  for (const name of ['job-abandoned', 'job-recent', 'unrelated']) {
    const directory = path.join(workRoot, name);
    await fs.mkdir(directory, { recursive: true });
    if (name !== 'job-recent') await fs.utimes(directory, old, old);
  }
  let release;
  let heldDirectory;
  const write = settings.runWorker;
  settings.runWorker = async (args) => {
    await write(args);
    if (!heldDirectory) {
      heldDirectory = args.output;
      await fs.utimes(args.output, old, old);
      await new Promise((resolve) => { release = resolve; });
    }
  };
  const service = createParallaxService(settings);
  const first = service.prepare(1);
  while (!release) await new Promise(setImmediate);
  try {
    await service.prepare(2);
    await assert.rejects(() => fs.access(path.join(workRoot, 'job-abandoned')), { code: 'ENOENT' });
    await fs.access(path.join(workRoot, 'job-recent'));
    await fs.access(path.join(workRoot, 'unrelated'));
    await fs.access(heldDirectory);
  } finally {
    release();
    await first;
    await service.close();
  }
});

test('invalid images and failed inference leave no partial cache and can be retried', async (t) => {
  let calls = 0;
  const settings = await options(t);
  const original = settings.runWorker;
  settings.runWorker = async (args) => { if (++calls === 1) throw new Error('model interrupted'); await original(args); };
  const service = createParallaxService(settings);
  await assert.rejects(() => service.prepare(1), /model interrupted/);
  assert.equal((await fs.readdir(path.join(settings.cacheDir, 'work'))).length, 0);
  assert.ok((await service.prepare(1)).key);
  await assert.rejects(() => createParallaxService({ ...settings, loadImage: async () => Buffer.from('not an image') }).prepare(2), { status: 422 });
});

test('depth model preparation failures are retryable and both validated paths reach the worker', async (t) => {
  let attempts = 0;
  const settings = await options(t, { getDepthModel: async () => {
    if (++attempts === 1) throw new Error('depth download interrupted');
    return 'fixture-depth-model';
  } });
  const original = settings.runWorker;
  settings.runWorker = async (args) => {
    assert.equal(args.model, 'fixture-model'); assert.equal(args.depthModel, 'fixture-depth-model');
    await original(args);
  };
  const service = createParallaxService(settings);
  await assert.rejects(() => service.prepare(1), /depth download interrupted/);
  assert.equal(await fs.access(path.join(settings.cacheDir, 'work')).then(() => true, () => false), false);
  assert.ok((await service.prepare(1)).key);
  assert.equal(attempts, 2);
});

test('a worker returning only two assets cannot publish an incomplete three-layer cache', async (t) => {
  const settings = await options(t, { runWorker: async ({ output }) => {
    await fs.writeFile(path.join(output, 'foreground.webp'), fixture.foreground);
    await fs.writeFile(path.join(output, 'background.webp'), fixture.background);
    await fs.writeFile(path.join(output, 'meta.json'), JSON.stringify({ width, height }));
  } });
  await assert.rejects(() => createParallaxService(settings).prepare(1), /不完整/);
  assert.equal((await fs.readdir(path.join(settings.cacheDir, 'layers'))).length, 0);
  assert.equal((await fs.readdir(path.join(settings.cacheDir, 'work'))).length, 0);
});

test('remote image loading refuses loopback and private network URLs', async () => {
  await assert.rejects(() => fetchGalleryImage('http://127.0.0.1/private'));
  await assert.rejects(() => fetchGalleryImage('http://192.168.1.1/private'));
});

test('HTTP endpoint serves only the three derived assets and limits expensive work', async (t) => {
  const app = express(); app.use(express.json()); app.use('/api/puzzle-layers', createPuzzleLayersRouter(await options(t)));
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${server.address().port}/api/puzzle-layers`;
  const post = (body) => fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const result = await (await post({ galleryId: 1 })).json(); assert.equal(result.ok, true);
  const asset = await fetch(`${base}/${result.key}/foreground.webp`); assert.equal(asset.status, 200); assert.match(asset.headers.get('cache-control'), /immutable/);
  assert.equal((await sharp(Buffer.from(await asset.arrayBuffer())).metadata()).hasAlpha, true);
  assert.equal((await fetch(`${base}/${result.key}/subject.webp`)).status, 200);
  assert.equal((await fetch(`${base}/${result.key}/meta.json`)).status, 404);
  assert.equal((await post({ imageUrl: 'http://127.0.0.1/private' })).status, 400);
  assert.equal((await post({ galleryId: -1 })).status, 400);
  assert.equal((await post({ galleryId: 2 })).status, 200);
  assert.equal((await post({ galleryId: 3 })).status, 429);
});

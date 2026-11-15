import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { usesYinghuaTypography, separateYinghuaTypography } from './typography.js';
import { createLayerImages } from './pixels.js';

function printedScene({ swallowed = true, ink = [245, 35, 130] } = {}) {
  const width = 180; const height = 120;
  const rgb = Buffer.alloc(width * height * 3);
  const mask = Buffer.alloc(width * height);
  const front = Buffer.alloc(mask.length);
  const rect = (x, y, w, h, color, mark) => {
    for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) {
      const i = yy * width + xx;
      rgb.set(color, i * 3);
      if (mark) mark(i);
    }
  };
  rect(0, 0, width, height, ink.every((c) => c < 30) ? [210, 210, 215] : [18, 18, 25]);
  const letter = (x, y, h, mark) => {
    rect(x, y, 4, h, ink, mark);
    for (const offset of [0, Math.floor(h / 2) - 2, h - 4]) rect(x, y + offset, 17, 4, ink, mark);
  };
  for (let x = 4; x < 160; x += 24) letter(x, 1, 32);
  rect(54, 15, 96, 103, [45, 130, 215], (i) => { mask[i] = 255; });
  for (let x = 10; x <= 106; x += 24) letter(x, 92, 22, (i) => { front[i] = 255; mask[i] = swallowed ? 255 : 0; });
  // The closing quotes are shorter and don't share the letters' baseline.
  for (const x of [133, 140]) rect(x, 92, 3, 7, ink, (i) => { front[i] = 255; mask[i] = swallowed ? 255 : 0; });
  return { width, height, rgb, mask, front };
}

test('only saved yinghua composite and zero/three/six-fate styles use print separation', () => {
  for (const style of ['影画合成', '零命', '零命 · 单色调深色剪影', '三命 · 暗色背景 / 亮色主角', '六命 · 全彩 / 肤色高光']) assert.equal(usesYinghuaTypography(style), true, style);
  for (const style of ['海报版', '动作底稿', '三视图', '自由创作', '', undefined, '六命之外', {}]) assert.equal(usesYinghuaTypography(style), false, String(style));
});

test('front print and both quotes separate by their ink contours, while the rear title and character stay out', () => {
  for (const ink of [[245, 35, 130], [240, 240, 240], [0, 0, 0]]) {
    const scene = printedScene({ ink });
    const { foreground } = separateYinghuaTypography(scene.rgb, scene.width, scene.height);
    assert.equal(foreground.equals(scene.front), true, `ink ${ink} should contain only the printed front title`);
  }
  const width = 120; const height = 80;
  const rgb = Buffer.alloc(width * height * 3, 30);
  // One near rectangular prop is not a line of lettering.
  for (let y = 59; y < 75; y++) for (let x = 12; x < 72; x++) rgb.fill(230, (y * width + x) * 3, (y * width + x) * 3 + 3);
  assert.equal(separateYinghuaTypography(rgb, width, height).foreground.some(Boolean), false);
});

test('print layers restore hidden character pixels and composite back to the source with no ink duplicate', async () => {
  for (const swallowed of [true, false]) {
    const { rgb, mask, width, height, front } = printedScene({ swallowed });
    const source = await sharp(rgb, { raw: { width, height, channels: 3 } }).png().toBuffer();
    const layers = await createLayerImages(source, mask, width, height, { typography: true });
    assert.equal(layers.hasForeground, true);
    const foreground = await sharp(layers.foreground).ensureAlpha().raw().toBuffer();
    const subject = await sharp(layers.subject).ensureAlpha().raw().toBuffer();
    const background = await sharp(layers.background).removeAlpha().raw().toBuffer();
    for (let i = 0; i < front.length; i++) {
      assert.equal(foreground[i * 4 + 3], front[i]);
      if (front[i]) assert.notDeepEqual([...subject.subarray(i * 4, i * 4 + 3)], [245, 35, 130]);
      for (let c = 0; c < 3; c++) {
        const middle = subject[i * 4 + c] * subject[i * 4 + 3] / 255 + background[i * 3 + c] * (1 - subject[i * 4 + 3] / 255);
        const result = foreground[i * 4 + c] * foreground[i * 4 + 3] / 255 + middle * (1 - foreground[i * 4 + 3] / 255);
        assert.ok(Math.abs(result - rgb[i * 3 + c]) <= 1);
      }
    }
    const hidden = (96 * width + 60) * 4;
    assert.equal(subject[hidden + 3], 255, 'character silhouette is restored beneath the ink');
    assert.deepEqual([...subject.subarray(hidden, hidden + 3)], [45, 130, 215]);
    const rear = (8 * width + 5) * 3;
    assert.deepEqual([...background.subarray(rear, rear + 3)], [245, 35, 130], 'rear title stays on the background');
    assert.equal((await createLayerImages(source, mask, width, height)).hasForeground, false, 'ordinary styles retain the original logic');
  }
});

test('antialiased front edges join the front layer instead of leaving a printed outline on the character', async () => {
  const { rgb, mask, width, height, front } = printedScene();
  const edge = 100 * width + 81;
  assert.equal(front[edge], 0);
  for (let c = 0; c < 3; c++) rgb[edge * 3 + c] = Math.round(rgb[edge * 3 + c] * 0.6 + [245, 35, 130][c] * 0.4);
  const source = await sharp(rgb, { raw: { width, height, channels: 3 } }).png().toBuffer();
  const layers = await createLayerImages(source, mask, width, height, { typography: true });
  const subject = await sharp(layers.subject).ensureAlpha().raw().toBuffer();
  const foreground = await sharp(layers.foreground).ensureAlpha().raw().toBuffer();
  assert.deepEqual([...subject.subarray(edge * 4, edge * 4 + 3)], [45, 130, 215]);
  assert.ok(foreground[edge * 4 + 3] > 0 && foreground[edge * 4 + 3] < 255);
});

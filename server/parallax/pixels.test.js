import test from 'node:test';
import assert from 'node:assert/strict';
import { dilateMatte, fillBackground } from './pixels.js';

function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function refDilateMatte(alpha, width, height, radius, threshold = 0) {
  const count = width * height;
  const expanded = Buffer.alloc(count);
  const horizontal = new Uint8Array(count);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x;
    for (let dx = -radius; dx <= radius; dx++) if (x + dx >= 0 && x + dx < width && alpha[i + dx] > threshold) { horizontal[i] = 1; break; }
  }
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x;
    for (let dy = -radius; dy <= radius; dy++) if (y + dy >= 0 && y + dy < height && horizontal[i + dy * width]) { expanded[i] = 255; break; }
  }
  return expanded;
}

function refFillBackground(rgb, alpha, width, height) {
  const count = width * height;
  const holes = refDilateMatte(alpha, width, height, 3, 12);
  const output = Buffer.from(rgb);
  const seen = new Uint8Array(count);
  const queue = new Int32Array(count);
  let head = 0; let tail = 0;
  const neighbors = (i, visit) => {
    if (i % width) visit(i - 1);
    if (i % width < width - 1) visit(i + 1);
    if (i >= width) visit(i - width);
    if (i < count - width) visit(i + width);
  };
  for (let i = 0; i < count; i++) if (!holes[i]) {
    let boundary = false;
    neighbors(i, (j) => { if (holes[j]) boundary = true; });
    if (boundary) { queue[tail++] = i; seen[i] = 1; }
  }
  if (!tail) throw new Error('没有足够的背景可用于分层');
  while (head < tail) {
    const i = queue[head++];
    neighbors(i, (j) => {
      if (!holes[j] || seen[j]) return;
      for (let c = 0; c < 3; c++) output[j * 3 + c] = output[i * 3 + c];
      seen[j] = 1; queue[tail++] = j;
    });
  }
  for (let pass = 0; pass < 4; pass++) {
    const previous = Buffer.from(output);
    for (let i = 0; i < count; i++) if (holes[i]) {
      let weight = 4;
      const sums = [previous[i * 3] * 4, previous[i * 3 + 1] * 4, previous[i * 3 + 2] * 4];
      neighbors(i, (j) => { weight++; for (let c = 0; c < 3; c++) sums[c] += previous[j * 3 + c]; });
      for (let c = 0; c < 3; c++) output[i * 3 + c] = Math.round(sums[c] / weight);
    }
  }
  for (let i = 0; i < count; i++) {
    if (alpha[i]) continue;
    for (let c = 0; c < 3; c++) output[i * 3 + c] = rgb[i * 3 + c];
  }
  return output;
}

test('dilateMatte matches reference bit-for-bit across edge dimensions, radii, and thresholds', () => {
  const rng = createRng(0x5eed1234);
  const dimensions = [
    [1, 1], [1, 2], [2, 1], [1, 64], [64, 1],
    [2, 3], [3, 2], [4, 4], [7, 13], [13, 7],
    [64, 48], [1, 1024], [1024, 1],
  ];
  for (const [width, height] of dimensions) {
    const count = width * height;
    const radii = [...new Set([
      -2, -1, 0, 1, 2, 3, 9, 31,
      Math.max(1, width - 1), width, width + 5,
      Math.max(1, height - 1), height, height + 5,
    ])];
    const masks = [
      Buffer.alloc(count),
      Buffer.alloc(count, 255),
      (() => {
        // Sparse random grayscale including boundary values near thresholds 0, 9, 12, 128
        const buf = Buffer.alloc(count);
        for (let i = 0; i < count; i++) {
          const r = rng() % 100;
          if (r < 3) buf[i] = 255;
          else if (r < 6) buf[i] = [0, 1, 8, 9, 10, 11, 12, 13, 127, 128, 129, 254][rng() % 12];
        }
        return buf;
      })(),
      (() => {
        // Single active pixel near corners/edges to verify zero cross-row bleed
        const buf = Buffer.alloc(count);
        buf[count - 1] = 200;
        if (count > 1) buf[Math.floor(count / 2)] = 15;
        return buf;
      })(),
    ];
    for (const alpha of masks) {
      for (const radius of radii) {
        // Keep 1x1024 / 1024x1 reference check fast while still testing large radii > max dimension
        if (count >= 1024 && radius > 31 && radius !== width + 5 && radius !== height + 5) continue;
        for (const threshold of [0, 9, 12, 128, 255]) {
          const actual = dilateMatte(alpha, width, height, radius, threshold);
          const expected = refDilateMatte(alpha, width, height, radius, threshold);
          assert.equal(Buffer.isBuffer(actual), true, `Buffer expected for ${width}x${height} r=${radius}`);
          assert.equal(
            actual.equals(expected),
            true,
            `mismatch at ${width}x${height} r=${radius} threshold=${threshold}`,
          );
        }
      }
    }
  }
});

test('dilateMatte never bleeds horizontally across row boundaries when radius exceeds width', () => {
  // 2x5 image: only row 2 has an active pixel at (1, 2).
  // With radius=10 on horizontal-only pass, rows 0 and 4 are within vertical radius 10,
  // so test a tall 2x12 image with radius=3: row 0 must NOT receive row 5's pixel.
  const width = 2; const height = 12;
  const alpha = Buffer.alloc(width * height);
  alpha[5 * width + 1] = 255;
  const actual = dilateMatte(alpha, width, height, 3, 0);
  const expected = refDilateMatte(alpha, width, height, 3, 0);
  assert.equal(actual.equals(expected), true);
  assert.equal(actual[0], 0);
  assert.equal(actual[1], 0);
  assert.equal(actual[2 * width], 255);
  assert.equal(actual[8 * width + 1], 255);
  assert.equal(actual[9 * width], 0);

  // 1x1024 strip with single pixel at y=500 and radius=10 > width=1
  const strip = Buffer.alloc(1024);
  strip[500] = 50;
  const actualStrip = dilateMatte(strip, 1, 1024, 10, 12);
  const expectedStrip = refDilateMatte(strip, 1, 1024, 10, 12);
  assert.equal(actualStrip.equals(expectedStrip), true);
  assert.equal(actualStrip[489], 0);
  assert.equal(actualStrip[490], 255);
  assert.equal(actualStrip[510], 255);
  assert.equal(actualStrip[511], 0);
});

test('fillBackground matches reference bit-for-bit across dimensions, border holes, and seeded masks', () => {
  const rng = createRng(0xbeefcafe);
  const cases = [
    [1, 64], [64, 1], [2, 16], [16, 2],
    [7, 13], [13, 7], [8, 8], [16, 16], [32, 24], [64, 48],
  ];
  for (const [width, height] of cases) {
    const count = width * height;
    for (let trial = 0; trial < 3; trial++) {
      const rgb = Buffer.alloc(count * 3);
      for (let i = 0; i < rgb.length; i++) rgb[i] = rng() & 255;
      const alpha = Buffer.alloc(count);
      if (trial === 0) {
        // Interior hole + soft fringe (values below and above threshold 12)
        const cx = Math.floor(width / 2);
        const cy = Math.floor(height / 2);
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
          const dx = Math.abs(x - cx);
          const dy = Math.abs(y - cy);
          if (dx <= Math.max(0, Math.floor(width / 6)) && dy <= Math.max(0, Math.floor(height / 6))) {
            alpha[y * width + x] = 255;
          } else if (dx <= Math.floor(width / 6) + 2 && dy <= Math.floor(height / 6) + 2) {
            alpha[y * width + x] = (x + y) % 2 === 0 ? 12 : 6;
          }
        }
      } else if (trial === 1) {
        // Border-touching holes at top-left and bottom-right corners (exercises weight=5,6,7 diffusion)
        for (let y = 0; y < Math.min(height, Math.max(1, Math.floor(height / 4))); y++) {
          for (let x = 0; x < Math.min(width, Math.max(1, Math.floor(width / 4))); x++) {
            alpha[y * width + x] = 200;
          }
        }
        const y0 = Math.max(0, height - Math.max(1, Math.floor(height / 5)));
        const x0 = Math.max(0, width - Math.max(1, Math.floor(width / 5)));
        for (let y = y0; y < height; y++) {
          for (let x = x0; x < width; x++) {
            alpha[y * width + x] = 180;
          }
        }
      } else {
        // Random sparse islands + low-alpha fringe pixels
        for (let i = 0; i < count; i++) {
          const r = rng() % 100;
          if (r < 4) alpha[i] = 13 + (rng() % 243);
          else if (r < 14) alpha[i] = 1 + (rng() % 12);
        }
        // Guarantee at least one non-hole seed and at least one hole
        alpha[0] = 0;
      }

      const rgbSnapshot = Buffer.from(rgb);
      const alphaSnapshot = Buffer.from(alpha);
      let refErr = null;
      let expected = null;
      try {
        expected = refFillBackground(rgb, alpha, width, height);
      } catch (err) {
        refErr = err;
      }

      if (refErr) {
        assert.throws(() => fillBackground(rgb, alpha, width, height), { message: refErr.message });
      } else {
        const actual = fillBackground(rgb, alpha, width, height);
        assert.equal(Buffer.isBuffer(actual), true);
        assert.equal(
          actual.equals(expected),
          true,
          `fillBackground mismatch at ${width}x${height} trial=${trial}`,
        );
      }
      assert.equal(rgb.equals(rgbSnapshot), true, 'rgb input must not be mutated');
      assert.equal(alpha.equals(alphaSnapshot), true, 'alpha input must not be mutated');
    }
  }
});

test('fillBackground preserves exact BFS neighbor tie-breaking order and error cases', () => {
  // Construct symmetric holes surrounded by 4 distinct colors so equidistant pixels test left/right/up/down priority
  const width = 21; const height = 21;
  const rgb = Buffer.alloc(width * height * 3);
  const alpha = Buffer.alloc(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x;
    if (y < 10 && x < 10) rgb.set([250, 10, 20], i * 3);
    else if (y < 10) rgb.set([20, 240, 30], i * 3);
    else if (x < 10) rgb.set([30, 40, 245], i * 3);
    else rgb.set([235, 210, 15], i * 3);
    if (x >= 8 && x <= 12 && y >= 8 && y <= 12) alpha[i] = 255;
  }
  const actual = fillBackground(rgb, alpha, width, height);
  const expected = refFillBackground(rgb, alpha, width, height);
  assert.equal(actual.equals(expected), true);

  // Error cases must match original behavior
  assert.throws(() => fillBackground(Buffer.alloc(3), Buffer.alloc(1), 1, 1), /没有足够的背景/);
  assert.throws(() => fillBackground(Buffer.alloc(3), Buffer.from([255]), 1, 1), /没有足够的背景/);
  assert.throws(() => fillBackground(Buffer.alloc(16 * 16 * 3), Buffer.alloc(16 * 16), 16, 16), /没有足够的背景/);
  assert.throws(() => fillBackground(Buffer.alloc(16 * 16 * 3), Buffer.alloc(16 * 16, 255), 16, 16), /没有足够的背景/);
  // 7x7 with center pixel opaque: radius-3 dilation fills entire 7x7 leaving zero seeds
  const fullDilate = Buffer.alloc(49);
  fullDilate[24] = 255;
  assert.throws(() => fillBackground(Buffer.alloc(49 * 3), fullDilate, 7, 7), /没有足够的背景/);
});

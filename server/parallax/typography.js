/** These saved styles share an upper rear title and a lower, overlapping front title. */
export function usesYinghuaTypography(style) {
  return typeof style === 'string' && /^(?:影画合成|[零三六]命)(?:$|[\s·（(])/u.test(style.trim());
}

const distance = (rgb, offset, color) => Math.max(Math.abs(rgb[offset] - color[0]), Math.abs(rgb[offset + 1] - color[1]), Math.abs(rgb[offset + 2] - color[2]));

function palette(rgb, width, height, start, end) {
  const bins = new Map();
  for (let y = Math.max(1, start); y < Math.min(height - 1, end); y += 2) for (let x = 1; x < width - 1; x += 2) {
    const offset = (y * width + x) * 3;
    const color = [...rgb.subarray(offset, offset + 3)];
    // Print interiors are flat; outlines, highlights and character textures aren't seeds.
    if ([offset - 3, offset + 3, offset - width * 3, offset + width * 3].some((i) => distance(rgb, i, color) > 12)) continue;
    const key = (color[0] >> 4) * 256 + (color[1] >> 4) * 16 + (color[2] >> 4);
    const bin = bins.get(key) ?? { count: 0, sums: [0, 0, 0] };
    bin.count++;
    for (let c = 0; c < 3; c++) bin.sums[c] += color[c];
    bins.set(key, bin);
  }
  const colors = [];
  for (const bin of [...bins.values()].sort((a, b) => b.count - a.count)) {
    if (bin.count < Math.max(4, width * height * 0.0002)) break;
    const color = bin.sums.map((sum) => Math.round(sum / bin.count));
    if (colors.some((existing) => distance(Buffer.from(existing), 0, color) < 30)) continue;
    colors.push(color);
    if (colors.length === 10) break;
  }
  return colors;
}

function componentsForColor(rgb, width, height, start, end, color, tolerance) {
  const mask = Buffer.alloc(width * height);
  for (let y = start; y < end; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x;
    if (distance(rgb, i * 3, color) <= tolerance) mask[i] = 255;
  }
  const labels = new Int32Array(mask.length);
  const queue = new Int32Array(mask.length);
  const components = [];
  for (let i = start * width; i < end * width; i++) {
    if (!mask[i] || labels[i]) continue;
    const id = components.length + 1;
    let head = 0; let tail = 1; let minX = width; let maxX = 0; let minY = height; let maxY = 0;
    queue[0] = i; labels[i] = id;
    while (head < tail) {
      const current = queue[head++]; const x = current % width; const y = Math.floor(current / width);
      minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      for (const next of [x > 0 ? current - 1 : -1, x + 1 < width ? current + 1 : -1, current - width, current + width]) {
        if (next < start * width || next >= end * width || !mask[next] || labels[next]) continue;
        labels[next] = id; queue[tail++] = next;
      }
    }
    components.push({ id, area: tail, minX, maxX, minY, maxY, width: maxX - minX + 1, height: maxY - minY + 1 });
  }
  return { labels, components };
}

function titleRow(rgb, width, height) {
  const start = Math.floor(height * 0.52);
  const end = height;
  let best;
  for (const color of palette(rgb, width, height, start, end)) {
    const { labels, components } = componentsForColor(rgb, width, height, start, end, color, 22);
    const letters = components.filter((part) => part.area >= width * height * 0.00025
      && part.minY > start && part.height >= height * 0.045 && part.height <= height * 0.3
      && part.width >= width * 0.006 && part.width <= width * 0.9
      && part.area / (part.width * part.height) >= 0.12);
    for (const anchor of letters) {
      const aligned = letters.filter((part) => Math.abs(part.maxY - anchor.maxY) <= Math.max(2, height * 0.018, anchor.height * 0.14)
        && Math.abs(part.minY - anchor.minY) <= Math.max(2, anchor.height * 0.3));
      const minX = Math.min(...aligned.map((part) => part.minX));
      const maxX = Math.max(...aligned.map((part) => part.maxX));
      const minY = Math.min(...aligned.map((part) => part.minY));
      const maxY = Math.max(...aligned.map((part) => part.maxY));
      const area = aligned.reduce((sum, part) => sum + part.area, 0);
      if (maxX - minX < width * 0.2 || area < width * height * 0.005 || area > width * height * 0.24) continue;
      // Also allow touching glyphs, but demand repeated strokes rather than a flat panel.
      let runs = 0;
      const ids = new Set(aligned.map((part) => part.id));
      for (let y = minY; y <= maxY; y++) {
        let rowRuns = 0; let inside = false;
        for (let x = minX; x <= maxX; x++) {
          const next = ids.has(labels[y * width + x]);
          if (next && !inside) rowRuns++;
          inside = next;
        }
        runs = Math.max(runs, rowRuns);
      }
      if (runs < 3 || (aligned.length < 3 && runs < 4)) continue;
      const score = area * Math.min(runs, 8);
      if (best && score <= best.score) continue;
      // Quotes and broken print fragments join only the identified title's bounds.
      for (const part of components) if (part.minX >= minX - width * 0.18 && part.maxX <= maxX + width * 0.18
        && part.minY >= minY - (maxY - minY) * 0.15 && part.maxY <= maxY + 2
        && part.area >= 2 && part.height <= maxY - minY + 3) ids.add(part.id);
      const matte = Buffer.alloc(width * height);
      for (let i = start * width; i < end * width; i++) if (ids.has(labels[i])) matte[i] = 255;
      best = { score, matte, color };
    }
  }
  return best;
}

/** Infer print by colour, repeated strokes and baselines, independently of depth/saliency. */
export function separateYinghuaTypography(rgb, width, height) {
  const front = titleRow(rgb, width, height);
  return { foreground: front?.matte ?? Buffer.alloc(width * height), color: front?.color };
}

import { MAX_STITCH_HEIGHT } from './constants';

export interface ThumbEntry {
  url: string;
  size?: number;
  position: 'bottom-left' | 'bottom-right';
}

type DecodedImage = HTMLImageElement | ImageBitmap;
type Canvas = {
  getContext(contextId: '2d'): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
};
type CreateCanvas<T extends Canvas> = (width: number, height: number) => T;

function dimensions(image: DecodedImage) {
  return 'naturalWidth' in image
    ? { width: image.naturalWidth, height: image.naturalHeight }
    : { width: image.width, height: image.height };
}

export async function drawStitchedImages<T extends Canvas>(
  urls: string[],
  load: (url: string) => Promise<DecodedImage>,
  createCanvas: CreateCanvas<T>,
): Promise<T> {
  if (!urls.length) throw new Error('stitchImages: no images provided');
  const images = await Promise.all(urls.map(load));
  const sizes = images.map(dimensions);
  if (images.length === 1) {
    const canvas = createCanvas(sizes[0].width, sizes[0].height);
    canvas.getContext('2d')!.drawImage(images[0], 0, 0);
    return canvas;
  }
  const height = Math.min(Math.max(...sizes.map((size) => size.height)), MAX_STITCH_HEIGHT);
  const widths = sizes.map((size) => Math.round((size.width / size.height) * height));
  const canvas = createCanvas(widths.reduce((sum, width) => sum + width, 0), height);
  const ctx = canvas.getContext('2d')!;
  let x = 0;
  for (const [index, image] of images.entries()) {
    ctx.drawImage(image, x, 0, widths[index], height);
    x += widths[index];
  }
  return canvas;
}

export async function drawImageThumbnails<T extends Canvas>(
  base: string,
  thumbs: ThumbEntry[],
  load: (url: string) => Promise<DecodedImage>,
  createCanvas: CreateCanvas<T>,
): Promise<T> {
  const [baseImage, ...images] = await Promise.all([load(base), ...thumbs.map((thumb) => load(thumb.url))]);
  const { width, height } = dimensions(baseImage);
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(baseImage, 0, 0);
  const margin = Math.round(height * 0.02);
  const entries = thumbs.map((thumb, index) => {
    const image = images[index];
    const size = dimensions(image);
    const h = Math.round(height * (thumb.size ?? 0.2));
    return { image, position: thumb.position, w: Math.round((size.width / size.height) * h), h };
  });
  const left = entries.filter((thumb) => thumb.position === 'bottom-left');
  const right = entries.filter((thumb) => thumb.position !== 'bottom-left');
  const rightWidth = right.reduce((sum, thumb) => sum + thumb.w, 0) + (right.length - 1) * margin;
  const rows = [{ entries: left, x: margin }, { entries: right, x: width - rightWidth }];

  for (const row of rows) {
    let x = row.x;
    for (const { image, w, h } of row.entries) {
      const y = height - h - margin;
      ctx.fillStyle = 'rgba(0,0,0,0.5)';
      ctx.fillRect(x - 4, y - 4, w + 8, h + 8);
      ctx.drawImage(image, x, y, w, h);
      x += w + margin;
    }
  }
  return canvas;
}

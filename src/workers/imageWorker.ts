import { drawImageThumbnails, drawStitchedImages, type ThumbEntry } from '../lib/imageLayout';

function createCanvas(width: number, height: number): OffscreenCanvas {
  return new OffscreenCanvas(width, height);
}

function loadImage(src: string): Promise<ImageBitmap> {
  const url = src.trim();
  return fetch(url)
    .then((r) => {
      if (!r.ok) throw new Error(`fetch failed ${r.status}: ${url.slice(0, 80)}`);
      return r.blob();
    })
    .then((blob) => createImageBitmap(blob));
}

self.onmessage = async (e: MessageEvent) => {
  const msg = e.data;
  const requestId = msg?.requestId;
  if (!msg || typeof msg !== 'object') return;
  const decoded: ImageBitmap[] = [];
  let finished = false;
  const load = async (source: string) => {
    const bitmap = await loadImage(source);
    // A sibling decode may have failed while this one was still loading.
    if (finished) bitmap.close?.();
    else decoded.push(bitmap);
    return bitmap;
  };

  try {
    let canvas: OffscreenCanvas;
    if (msg.type === 'stitch') {
      const urls = (msg.dataUrls as string[]).filter((url) => url && url.trim());
      canvas = await drawStitchedImages(urls, load, createCanvas);
    } else if (msg.type === 'embedThumbnail') {
      canvas = await drawImageThumbnails(msg.base, msg.thumbs as ThumbEntry[], load, createCanvas);
    } else {
      return;
    }
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    postMessage({ requestId, type: 'result', blob });
  } catch (err) {
    postMessage({
      requestId,
      type: 'error',
      message: err instanceof Error ? err.message : 'unknown worker error',
    });
  } finally {
    finished = true;
    for (const bitmap of decoded) bitmap.close?.();
  }
};

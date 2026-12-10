// ─── Main-thread pool: one Worker + bounded result/in-flight cache ───────────
//
// Exposes the same async signature as the original stitchImages/embedThumbnail:
//   Promise<string>  (data-URL, ready for <img src> or parseDataUrl())
//
// Falls back to synchronous main-thread canvas if the environment doesn't
// support OffscreenCanvas, or if the Worker crashes mid-flight.

// ── Feature gate ──────────────────────────────────────────────────────────────

function hasOffscreenCanvas(): boolean {
  return typeof OffscreenCanvas !== 'undefined';
}

// ── Types ─────────────────────────────────────────────────────────────────────

export type { ThumbEntry } from './imageLayout';

// ── Cache ─────────────────────────────────────────────────────────────────────

import { CACHE_TTL_MS, CACHE_PURGE_INTERVAL_MS, WORKER_TIMEOUT_MS } from './constants';
import { drawImageThumbnails, drawStitchedImages, type ThumbEntry } from './imageLayout';
import { readBlobAsDataUrl } from './validation';
import { ImageResultCache, imageResultKey } from './imageResultCache';
// One shared 32 MiB upper estimate, rather than three unbounded data-URL maps.
const resultCache = new ImageResultCache(32 * 1024 * 1024, 24, CACHE_TTL_MS);

// Purge expired entries every 60 s; Map iteration is O(n) but n is tiny.
setInterval(() => resultCache.purgeExpired(), CACHE_PURGE_INTERVAL_MS);

// ── Worker reference ──────────────────────────────────────────────────────────

let worker: Worker | null = null;
const WORKER_TIMEOUT = WORKER_TIMEOUT_MS; // 6 min — matches generate() upstream timeout

function getWorker(): Worker | null {
  if (!worker) {
    if (!hasOffscreenCanvas()) return null;
    try {
      worker = new Worker(new URL('../workers/imageWorker.ts', import.meta.url), {
        type: 'module',
      });
      wireWorker(worker);
    } catch {
      return null;
    }
  }
  return worker;
}

// ── Request/response plumbing ─────────────────────────────────────────────────

type StitchPayload = { type: 'stitch'; dataUrls: string[] };
type EmbedPayload = {
  type: 'embedThumbnail';
  base: string;
  thumbs: ThumbEntry[];
};
type Msg = StitchPayload | EmbedPayload;

interface PendingRequest {
  worker: Worker;
  resolve: (blob: Blob) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}
const pendingRequests = new Map<number, PendingRequest>();
let nextRequestId = 0;

function disposeWorker(w: Worker, error: Error) {
  if (worker === w) worker = null;
  w.terminate();
  for (const [id, entry] of pendingRequests) {
    if (entry.worker !== w) continue;
    pendingRequests.delete(id);
    clearTimeout(entry.timer);
    entry.reject(error);
  }
}

function wireWorker(w: Worker) {
  w.addEventListener('message', (e: MessageEvent) => {
    const data = e.data as { type: string; requestId?: number; blob?: Blob; message?: string };
    if (!data || typeof data !== 'object' || typeof data.requestId !== 'number') return;
    const entry = pendingRequests.get(data.requestId);
    if (!entry || entry.worker !== w) return;
    if (data.type !== 'error' && !(data.type === 'result' && data.blob instanceof Blob)) return;
    pendingRequests.delete(data.requestId);
    clearTimeout(entry.timer);
    if (data.type === 'result') entry.resolve(data.blob!);
    else entry.reject(new Error(data.message ?? 'worker error'));
  });

  w.addEventListener('error', () => disposeWorker(w, new Error('worker crashed')));
  w.addEventListener('messageerror', () => disposeWorker(w, new Error('worker message could not be decoded')));
}

function sendToWorker(w: Worker, payload: Msg): Promise<string> {
  return new Promise((resolve, reject) => {
    const requestId = ++nextRequestId;
    const timer = setTimeout(
      () => disposeWorker(w, new Error('worker request timed out')),
      WORKER_TIMEOUT,
    );
    pendingRequests.set(requestId, {
      worker: w,
      resolve: (blob) => { void readBlobAsDataUrl(blob, 'FileReader failed on worker Blob').then(resolve, reject); },
      reject,
      timer,
    });
    try {
      w.postMessage({ ...payload, requestId });
    } catch (error) {
      disposeWorker(w, error instanceof Error ? error : new Error('worker postMessage failed'));
    }
  });
}

function canvasToDataUrl(canvas: HTMLCanvasElement): Promise<string> {
  return new Promise((resolve, reject) => canvas.toBlob((blob) => {
    if (!blob) return reject(new Error('canvas.toBlob returned null'));
    readBlobAsDataUrl(blob, 'FileReader failed on worker Blob').then(resolve, reject);
  }, 'image/png'));
}

// ── Main-thread fallback (canvas + asynchronous PNG encoding) ─────────────────

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/**
 * Extract the left/front third of a conventional horizontal character
 * three-view. Portrait and square references are deliberately skipped: adding
 * the same file twice would not give the edit model a second structural cue.
 */
async function fallbackExtractFrontViewStructureAnchor(source: string): Promise<string | null> {
  const image = await loadImg(source);
  if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth / image.naturalHeight < 1.45) {
    return null;
  }

  // Module 01 creates front / side / back views from left to right, followed by
  // a face close-up. Keep the complete left view with a small outer margin so
  // hands, shoes, and long hair at the silhouette edge remain intact.
  const sourceX = Math.round(image.naturalWidth * 0.015);
  const sourceWidth = Math.round(image.naturalWidth * 0.28);
  if (sourceWidth < 32) return null;

  const canvas = document.createElement('canvas');
  canvas.width = sourceWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.drawImage(
    image,
    sourceX,
    0,
    Math.min(sourceWidth, image.naturalWidth - sourceX),
    image.naturalHeight,
    0,
    0,
    sourceWidth,
    image.naturalHeight,
  );

  return canvasToDataUrl(canvas);
}

function loadImg(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`image load failed: ${url.slice(0, 80)}`));
    img.src = url;
  });
}

// ── Public API (mirrors original stitchImages / embedThumbnail signatures) ─────

export async function stitchImages(dataUrls: (string | null | undefined)[]): Promise<string> {
  const urls = dataUrls.filter((url): url is string => Boolean(url && url.trim()));
  const key = await imageResultKey('stitch', urls);
  return resultCache.run(key, async () => {
    const w = getWorker();
    if (w) {
      try {
        return await sendToWorker(w, { type: 'stitch', dataUrls: urls });
      } catch {
        // Worker died mid-flight: fall through to main thread.
      }
    }
    return canvasToDataUrl(await drawStitchedImages(urls, loadImg, createCanvas));
  });
}

export async function embedThumbnail(
  base: string,
  thumb: string,
  size = 0.2,
  position: ThumbEntry['position'] = 'bottom-right',
): Promise<string> {
  return embedThumbnails(base, [{ url: thumb, size, position }]);
}

export async function embedThumbnails(
  base: string,
  thumbs: ThumbEntry[],
): Promise<string> {
  const key = await imageResultKey('embed', [base, ...thumbs.map((thumb) => thumb.url)], thumbs.map((thumb) => [thumb.size ?? 0.2, thumb.position]));
  return resultCache.run(key, async () => {
    const w = getWorker();
    if (w) {
      try {
        return await sendToWorker(w, {
          type: 'embedThumbnail',
          base,
          thumbs: thumbs.map(({ url, size, position }) => ({ url, size, position })),
        });
      } catch {
        // fall through
      }
    }
    return canvasToDataUrl(await drawImageThumbnails(base, thumbs, loadImg, createCanvas));
  });
}

/**
 * Prepare a distinct front-view anatomy reference from a conventional module-01
 * horizontal three-view. A failure or an unrecognised layout is non-fatal: the
 * caller simply keeps the original two-reference edit path.
 */
export async function extractFrontViewStructureAnchor(source: string): Promise<string | null> {
  try {
    const key = await imageResultKey('front-structure-v1', [source]);
    return await resultCache.run(key, async () => {
      const anchor = await fallbackExtractFrontViewStructureAnchor(source);
      if (!anchor) throw new Error('reference is not a horizontal three-view');
      return anchor;
    });
  } catch {
    return null;
  }
}

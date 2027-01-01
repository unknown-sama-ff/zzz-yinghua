import { galleryImageProxyUrl, listGalleryPage, type GalleryPage, type GalleryRow } from './galleryClient';

export function eligiblePuzzleImages(rows: GalleryRow[]): GalleryRow[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (!row || typeof row.image_url !== 'string' || !row.image_url.trim() || seen.has(row.image_url)) return false;
    seen.add(row.image_url);
    return true;
  });
}

/** Read every page once, rather than limiting random draws to the newest gallery page. */
export async function loadPuzzleGallery(
  listPage: (options: { limit: number; offset: number }) => Promise<GalleryPage> = (options) => listGalleryPage({ ...options, purpose: 'puzzle' }),
): Promise<GalleryRow[]> {
  const rows: GalleryRow[] = [];
  const ids = new Set<string>();
  let offset = 0;
  while (true) {
    const page = await listPage({ limit: 1000, offset });
    const fresh = page.rows.filter((row) => !ids.has(String(row.id)));
    for (const row of fresh) ids.add(String(row.id));
    rows.push(...fresh);
    if (!page.hasMore || fresh.length === 0) break;
    offset += page.rows.length;
  }
  return eligiblePuzzleImages(rows);
}

/** Keep the last complete pool usable while an expired catalogue refreshes. */
export function createPuzzleGalleryPool(load = loadPuzzleGallery, now = Date.now) {
  let rows: GalleryRow[] | null = null;
  let pending: Promise<GalleryRow[]> | null = null;
  let loadedAt = 0;
  let generation = 0;
  const invalidate = () => { generation++; rows = null; pending = null; };
  return {
    async get(): Promise<GalleryRow[]> {
      if (!pending && (!rows || now() - loadedAt >= 120000)) {
        const current = generation;
        const task = Promise.resolve().then(() => load()).then((result) => {
          if (generation === current) { rows = result; loadedAt = now(); }
          return result;
        }).finally(() => { if (pending === task) pending = null; });
        pending = task;
        void task.catch(() => {});
      }
      return rows ?? pending!;
    },
    prepend(row: GalleryRow) {
      if (rows === null || pending !== null) {
        invalidate();
        return;
      }
      const [candidate] = eligiblePuzzleImages([row]);
      if (!candidate) return;
      const idKey = String(candidate.id);
      rows = [
        candidate,
        ...rows.filter((item) => String(item.id) !== idKey && item.image_url !== candidate.image_url),
      ];
    },
    remove(id: number | string) {
      if (rows === null || pending !== null) {
        invalidate();
        return;
      }
      const idKey = String(id);
      rows = rows.filter((item) => String(item.id) !== idKey);
    },
    invalidate,
  };
}

/** An optional session history makes each image participate once before the pool repeats. */
export function pickPuzzleImage(rows: GalleryRow[], currentUrl?: string, random = Math.random, seenUrls?: Set<string>): GalleryRow | null {
  const alternatives = rows.filter((row) => row.image_url !== currentUrl);
  const available = alternatives.length ? alternatives : rows;
  let candidates = available.filter((row) => !seenUrls?.has(row.image_url));
  if (!candidates.length) { seenUrls?.clear(); candidates = available; }
  const picked = candidates.length ? candidates[Math.floor(random() * candidates.length)] : null;
  if (picked) seenUrls?.add(picked.image_url);
  return picked;
}

export async function loadPuzzleImage(url: string): Promise<{ src: string; width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const images: HTMLImageElement[] = [];
    const timers: number[] = [];
    let finished = false;
    let proxyStarted = false;
    let failed = 0;
    const finish = (result?: { src: string; width: number; height: number }, winner?: HTMLImageElement) => {
      if (finished) return;
      finished = true;
      for (const timer of timers) window.clearTimeout(timer);
      for (const image of images) { image.onload = image.onerror = null; if (image !== winner) image.src = ''; }
      if (result) resolve(result); else reject(new Error('这张图片暂时无法加载，请换一张重试。'));
    };
    const startProxy = () => {
      if (finished || proxyStarted) return;
      proxyStarted = true;
      load(galleryImageProxyUrl(url));
    };
    const load = (src: string) => {
      if (finished) return;
      const image = new Image();
      images.push(image);
      image.onload = () => {
        if (image.naturalWidth && image.naturalHeight) finish({ src, width: image.naturalWidth, height: image.naturalHeight }, image);
        else image.onerror?.(new Event('error'));
      };
      image.onerror = () => {
        image.onload = image.onerror = null;
        failed++;
        if (!proxyStarted) startProxy();
        if (failed === 2) finish();
      };
      image.src = src;
    };
    timers.push(window.setTimeout(() => finish(), 15000));
    // Give a fast CDN a head start, but don't wait through a long failed connection.
    timers.push(window.setTimeout(startProxy, 750));
    load(url);
  });
}

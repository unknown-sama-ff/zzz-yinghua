export const DEFAULT_GALLERY_CACHE_MAX_ENTRIES = 60;

export interface GalleryImageCacheOptions {
  /** Maximum cached image_url -> localPath entries (default 60, 3x page size). */
  maxEntries?: number;
  /** Synchronously checks whether a cached local file still exists on disk. */
  fileExists: (filePath: string) => boolean;
  /** Best-effort async unlink invoked when an unprotected entry is evicted. */
  unlinkFile?: (filePath: string) => void;
  /** Returns local paths that must never be unlinked (active rows / preview). */
  getProtectedPaths?: () => ReadonlySet<string>;
}

export interface CachedGalleryRow {
  localPath: string;
  loading: boolean;
  failed: boolean;
}

export interface PreparedGalleryRows<T extends { image_url: string }> {
  rows: Array<T & CachedGalleryRow>;
  missingRows: Array<T & CachedGalleryRow>;
}

export function isValidImageUrl(url: unknown): url is string {
  return typeof url === 'string' && url.trim().length > 0;
}

/**
 * Collect every local file path currently rendered, about to be rendered, or
 * opened in wx.previewImage so LRU eviction never deletes an active file.
 */
export function collectProtectedGalleryPaths(
  currentRows?: ReadonlyArray<{ localPath?: string }>,
  pendingRows?: ReadonlyArray<{ localPath?: string }>,
  lastPreviewPath?: string,
): Set<string> {
  const protectedPaths = new Set<string>();
  if (currentRows) {
    for (const row of currentRows) {
      if (row && row.localPath) {
        protectedPaths.add(row.localPath);
      }
    }
  }
  if (pendingRows) {
    for (const row of pendingRows) {
      if (row && row.localPath) {
        protectedPaths.add(row.localPath);
      }
    }
  }
  if (lastPreviewPath) {
    protectedPaths.add(lastPreviewPath);
  }
  return protectedPaths;
}

/**
 * Synchronously pre-populate gallery rows from verified local cache hits before
 * calling setData, eliminating "加载中…" flicker and repeat downloads for cached
 * items while returning only the rows that still need to be downloaded.
 */
export function prepareGalleryRows<T extends { image_url: string }>(
  rawRows: readonly T[],
  cache: GalleryImageCache,
): PreparedGalleryRows<T> {
  const rows: Array<T & CachedGalleryRow> = [];
  const missingRows: Array<T & CachedGalleryRow> = [];

  for (const row of rawRows) {
    if (!isValidImageUrl(row.image_url)) {
      rows.push({ ...row, localPath: '', loading: false, failed: true });
      continue;
    }
    const cachedPath = cache.getVerified(row.image_url);
    if (cachedPath) {
      rows.push({ ...row, localPath: cachedPath, loading: false, failed: false });
    } else {
      const pending = { ...row, localPath: '', loading: true, failed: false };
      rows.push(pending);
      missingRows.push(pending);
    }
  }

  return { rows, missingRows };
}

/**
 * Active-path-safe LRU local-file cache with in-flight download deduplication
 * for the WeChat mini program gallery.
 */
export class GalleryImageCache {
  private readonly maxEntries: number;
  private readonly fileExists: (filePath: string) => boolean;
  private readonly unlinkFile?: (filePath: string) => void;
  private readonly getProtectedPaths?: () => ReadonlySet<string>;
  private readonly entries = new Map<string, string>();
  private readonly inFlight = new Map<string, Promise<string>>();

  constructor(options: GalleryImageCacheOptions) {
    const rawMax = options.maxEntries ?? DEFAULT_GALLERY_CACHE_MAX_ENTRIES;
    this.maxEntries =
      Number.isFinite(rawMax) && rawMax >= 1
        ? Math.floor(rawMax)
        : DEFAULT_GALLERY_CACHE_MAX_ENTRIES;
    this.fileExists = options.fileExists;
    this.unlinkFile = options.unlinkFile;
    this.getProtectedPaths = options.getProtectedPaths;
  }

  get size(): number {
    return this.entries.size;
  }

  get inFlightSize(): number {
    return this.inFlight.size;
  }

  peek(imageUrl: string): string | undefined {
    return this.entries.get(imageUrl);
  }

  keys(): string[] {
    return Array.from(this.entries.keys());
  }

  /**
   * Look up a cached local path, verify it still exists on disk, and refresh
   * LRU recency. Stale entries whose files disappeared are removed silently.
   */
  getVerified(imageUrl: string): string | null {
    if (!isValidImageUrl(imageUrl)) return null;
    const cachedPath = this.entries.get(imageUrl);
    if (!cachedPath) return null;

    if (!this.safeFileExists(cachedPath)) {
      this.entries.delete(imageUrl);
      return null;
    }

    // Touch LRU recency (Map order is oldest -> newest).
    this.entries.delete(imageUrl);
    this.entries.set(imageUrl, cachedPath);
    return cachedPath;
  }

  /**
   * Store a downloaded local file path, evict unprotected LRU entries over the
   * entry cap, and clean up any replaced file path if it is no longer used.
   */
  set(
    imageUrl: string,
    localPath: string,
    extraProtectedPaths?: ReadonlySet<string>,
  ): string[] {
    if (!isValidImageUrl(imageUrl) || typeof localPath !== 'string' || !localPath) {
      return [];
    }

    const prevPath = this.entries.get(imageUrl);
    this.entries.delete(imageUrl);
    this.entries.set(imageUrl, localPath);

    const unlinked = this.evictIfNeeded(imageUrl, extraProtectedPaths);

    if (prevPath && prevPath !== localPath) {
      const protectedPaths = this.safeCollectProtectedPaths(extraProtectedPaths);
      if (protectedPaths && !protectedPaths.has(prevPath) && !this.isPathReferenced(prevPath)) {
        this.safeUnlink(prevPath);
        unlinked.push(prevPath);
      }
    }

    return unlinked;
  }

  /**
   * Return a verified cached file or coalesce concurrent downloads for the same
   * imageUrl. Failed downloads are never cached and are always removed from the
   * in-flight map in .finally() so subsequent attempts can retry cleanly.
   */
  resolve(
    imageUrl: string,
    download: (url: string) => Promise<string>,
    extraProtectedPaths?: ReadonlySet<string>,
  ): Promise<string> {
    if (!isValidImageUrl(imageUrl)) {
      return Promise.reject(new Error('Invalid image URL'));
    }

    const cachedPath = this.getVerified(imageUrl);
    if (cachedPath) {
      return Promise.resolve(cachedPath);
    }

    const existing = this.inFlight.get(imageUrl);
    if (existing) {
      return existing;
    }

    const tracked = Promise.resolve()
      .then(() => download(imageUrl))
      .then((localPath) => {
        if (typeof localPath !== 'string' || !localPath) {
          throw new Error('Downloaded image path is empty');
        }
        this.set(imageUrl, localPath, extraProtectedPaths);
        return localPath;
      })
      .finally(() => {
        if (this.inFlight.get(imageUrl) === tracked) {
          this.inFlight.delete(imageUrl);
        }
      });

    this.inFlight.set(imageUrl, tracked);
    return tracked;
  }

  /**
   * Evict oldest unprotected entries while over maxEntries, skipping any entry
   * whose localPath is still protected or shared by another cached key.
   */
  evictIfNeeded(keepKey?: string, extraProtectedPaths?: ReadonlySet<string>): string[] {
    if (this.entries.size <= this.maxEntries) {
      return [];
    }

    const protectedPaths = this.safeCollectProtectedPaths(extraProtectedPaths);
    if (!protectedPaths) {
      // Fail-safe: never risk unlinking active files if protection lookup threw.
      return [];
    }

    const unlinked: string[] = [];
    for (const [key, filePath] of this.entries) {
      if (this.entries.size <= this.maxEntries) break;
      if (key === keepKey) continue;
      if (protectedPaths.has(filePath)) continue;

      this.entries.delete(key);
      if (!this.isPathReferenced(filePath)) {
        this.safeUnlink(filePath);
        unlinked.push(filePath);
      }
    }

    return unlinked;
  }

  private safeFileExists(filePath: string): boolean {
    if (!filePath) return false;
    try {
      return Boolean(this.fileExists(filePath));
    } catch {
      return false;
    }
  }

  private safeCollectProtectedPaths(extraProtectedPaths?: ReadonlySet<string>): Set<string> | null {
    const protectedPaths = new Set<string>();
    if (this.getProtectedPaths) {
      try {
        const current = this.getProtectedPaths();
        if (current) {
          for (const filePath of current) {
            if (filePath) protectedPaths.add(filePath);
          }
        }
      } catch {
        return null;
      }
    }
    if (extraProtectedPaths) {
      for (const filePath of extraProtectedPaths) {
        if (filePath) protectedPaths.add(filePath);
      }
    }
    return protectedPaths;
  }

  private isPathReferenced(filePath: string): boolean {
    for (const existingPath of this.entries.values()) {
      if (existingPath === filePath) return true;
    }
    return false;
  }

  private safeUnlink(filePath: string): void {
    if (!this.unlinkFile || !filePath) return;
    try {
      this.unlinkFile(filePath);
    } catch {
      // Best-effort cleanup only.
    }
  }
}

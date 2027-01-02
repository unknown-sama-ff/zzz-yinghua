import { listGallery, proxyImageToFile, GalleryRow } from '../../utils/api';
import {
  DEFAULT_GALLERY_CACHE_MAX_ENTRIES,
  GalleryImageCache,
  collectProtectedGalleryPaths,
  prepareGalleryRows,
} from '../../utils/galleryImageCache';

interface DisplayRow extends GalleryRow {
  localPath: string;
  loading: boolean;
  failed: boolean;
}

interface GalleryPageState {
  data: {
    rows: DisplayRow[];
    loading: boolean;
  };
  _loadSeq: number;
  _lastPreviewPath: string;
  _pendingRows: DisplayRow[];
}

function wxFileExists(filePath: string): boolean {
  if (!filePath) return false;
  try {
    wx.getFileSystemManager().accessSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function wxUnlinkFileBestEffort(filePath: string): void {
  if (!filePath) return;
  try {
    wx.getFileSystemManager().unlink({
      filePath,
      fail: () => {
        /* best-effort cache cleanup */
      },
    });
  } catch {
    /* ignore */
  }
}

let activeGalleryPage: GalleryPageState | null = null;

const imagePathCache = new GalleryImageCache({
  maxEntries: DEFAULT_GALLERY_CACHE_MAX_ENTRIES,
  fileExists: wxFileExists,
  unlinkFile: wxUnlinkFileBestEffort,
  getProtectedPaths: () =>
    activeGalleryPage
      ? collectProtectedGalleryPaths(
          activeGalleryPage.data?.rows,
          activeGalleryPage._pendingRows,
          activeGalleryPage._lastPreviewPath,
        )
      : new Set<string>(),
});

Page({
  data: {
    rows: [] as DisplayRow[],
    loading: false,
  },

  _loadSeq: 0,
  _lastPreviewPath: '',
  _pendingRows: [] as DisplayRow[],

  onLoad() {
    this._loadSeq = 0;
    this._lastPreviewPath = '';
    this._pendingRows = [];
    activeGalleryPage = this;
  },

  onShow() {
    activeGalleryPage = this;
    this.loadGallery();
  },

  onUnload() {
    this._loadSeq = (this._loadSeq || 0) + 1;
    this._pendingRows = [];
    if (activeGalleryPage === this) {
      activeGalleryPage = null;
    }
  },

  onPullDownRefresh() {
    activeGalleryPage = this;
    this.loadGallery().finally(() => wx.stopPullDownRefresh());
  },

  async loadGallery() {
    activeGalleryPage = this;
    const seq = (this._loadSeq || 0) + 1;
    this._loadSeq = seq;
    if (!this.data.rows.length) {
      this.setData({ loading: true });
    }

    try {
      const res = await listGallery();
      if (seq !== this._loadSeq) return;

      const rawRows = Array.isArray(res?.rows) ? res.rows : [];
      const { rows, missingRows } = prepareGalleryRows(rawRows, imagePathCache);
      if (seq !== this._loadSeq) return;

      this._pendingRows = rows;
      try {
        this.setData({ rows });
      } finally {
        if (this._pendingRows === rows) {
          this._pendingRows = [];
        }
      }
      imagePathCache.evictIfNeeded();

      // Download only cache misses through the SSRF-guarded proxy, 4 at a time.
      for (let i = 0; i < missingRows.length; i += 4) {
        if (seq !== this._loadSeq) return;
        await Promise.all(
          missingRows.slice(i, i + 4).map((row) => this.loadRowImage(row.id, row.image_url, seq)),
        );
      }
    } catch (e: any) {
      if (seq === this._loadSeq) {
        wx.showToast({ title: e?.message || '无法获取画廊', icon: 'none' });
      }
    } finally {
      if (seq === this._loadSeq && this.data.loading) {
        this.setData({ loading: false });
      }
    }
  },

  async loadRowImage(id: number, imageUrl: string, seq: number) {
    if (seq !== this._loadSeq) return;
    try {
      const path = await imagePathCache.resolve(imageUrl, proxyImageToFile);
      if (seq !== this._loadSeq) return;
      this.updateRow(id, { localPath: path, loading: false, failed: false }, seq);
    } catch {
      if (seq !== this._loadSeq) return;
      this.updateRow(id, { loading: false, failed: true }, seq);
    }
  },

  updateRow(id: number, patch: Partial<DisplayRow>, seq?: number) {
    if (seq !== undefined && seq !== this._loadSeq) return;
    const rows = this.data.rows.map((r: DisplayRow) => (r.id === id ? { ...r, ...patch } : r));
    this.setData({ rows });
  },

  onPreview(e: any) {
    activeGalleryPage = this;
    const url = e?.currentTarget?.dataset?.url;
    if (url) {
      this._lastPreviewPath = url;
      wx.previewImage({ urls: [url], current: url });
    }
  },
});

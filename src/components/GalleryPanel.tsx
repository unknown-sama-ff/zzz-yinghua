import { useEffect, useRef, useState, memo } from 'react';
import {
  appendUniqueGalleryRows,
  deleteFromGallery,
  galleryImageProxyUrl,
  galleryThumbnailUrl,
  listGalleryPage,
  prependGalleryRow,
  removeGalleryRow,
  resolveGallerySavedEvent,
  GALLERY_DELETED_EVENT,
  GALLERY_PAGE_SIZE,
  GALLERY_SAVED_EVENT,
  type GalleryRow,
} from '../lib/galleryClient';
import { formatTime } from '../lib/formatTime';
import { SectionHeader } from './SectionHeader';
import { ZoomButton } from './ImageLightbox';
import { isGifImage } from '../lib/download';
import { isAnimatedWebpUrl } from '../lib/animation';

const TOKENS_KEY = 'yinghua_gallery_tokens';

function readTokens(): Record<string, string> {
  try {
    const raw = localStorage.getItem(TOKENS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

/**
 * Lists use a 640px thumbnail. A failed thumbnail degrades once to the existing
 * image proxy; zoom always opens the original, independently of this fallback.
 */
const GalleryImage = memo(function GalleryImage({
  id,
  url,
  alt,
  characterName,
  animated,
}: {
  id: number | string;
  url: string;
  alt: string;
  characterName?: string;
  animated: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const proxied = galleryImageProxyUrl(url);
  return (
    <div className="relative flex aspect-[4/5] w-full items-center justify-center overflow-hidden bg-zzz-ink/40">
      <img
        src={failed ? proxied : galleryThumbnailUrl(id)}
        alt={alt}
        loading="lazy"
        decoding="async"
        data-inpaint-type={animated ? undefined : 'gallery'}
        data-inpaint-src={animated ? undefined : proxied}
        data-inpaint-style={animated ? undefined : alt}
        data-inpaint-character={animated || !characterName ? undefined : characterName}
        data-no-inpaint={animated ? '' : undefined}
        onError={() => setFailed(true)}
        className="h-full w-full object-contain"
      />
      <ZoomButton src={url} alt={alt} fallbackSrc={proxied} />
    </div>
  );
});

export const GalleryPanel = memo(function GalleryPanel() {
  const [rows, setRows] = useState<GalleryRow[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [deletingId, setDeletingId] = useState<number | string | null>(null);
  const loadRequest = useRef(0);
  const fetchingRef = useRef(false);
  const hasLoadedRef = useRef(false);
  const errorRef = useRef<string | null>(null);
  // Tokens are read fresh from localStorage on every render, so a work saved
  // after this panel already mounted is still deletable without a reload.
  const tokens = readTokens();

  const setErrorState = (next: string | null) => {
    errorRef.current = next;
    setError(next);
  };

  const loadGallery = async (mode: 'initial' | 'refresh' = 'initial') => {
    const request = ++loadRequest.current;
    fetchingRef.current = true;
    if (mode === 'initial') setLoading(true);
    else setRefreshing(true);
    setErrorState(null);
    try {
      const page = await listGalleryPage({ offset: 0 });
      if (request !== loadRequest.current) return;
      hasLoadedRef.current = true;
      setRows(page.rows);
      setHasMore(page.hasMore);
    } catch (err) {
      if (request !== loadRequest.current) return;
      setErrorState(err instanceof Error ? err.message : '加载失败');
    } finally {
      if (request === loadRequest.current) {
        fetchingRef.current = false;
        setLoading(false);
        setRefreshing(false);
      }
    }
  };

  const loadMore = async () => {
    const request = loadRequest.current;
    setLoadingMore(true);
    setErrorState(null);
    try {
      const page = await listGalleryPage({ offset: rows.length });
      if (request !== loadRequest.current) return;
      // Append with String(id) deduplication so concurrent saves never create duplicate React keys.
      setRows((prev) => appendUniqueGalleryRows(prev, page.rows));
      setHasMore(page.hasMore);
    } catch (err) {
      if (request !== loadRequest.current) return;
      setErrorState(err instanceof Error ? err.message : '加载更多失败');
    } finally {
      setLoadingMore(false);
    }
  };

  const deleteRow = async (id: number | string) => {
    const token = readTokens()[String(id)];
    if (!token) {
      setErrorState('只有保存该作品的浏览器可以删除它');
      return;
    }
    setDeletingId(id);
    setErrorState(null);
    try {
      await deleteFromGallery(id, token);
      const next = { ...readTokens() };
      delete next[String(id)];
      try { localStorage.setItem(TOKENS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      setRows((prev) => removeGalleryRow(prev, id));
      window.dispatchEvent(new CustomEvent(GALLERY_DELETED_EVENT, { detail: { id } }));
      if (fetchingRef.current) {
        void loadGallery('refresh');
      } else {
        ++loadRequest.current;
      }
    } catch (err) {
      setErrorState(err instanceof Error ? err.message : '删除失败');
    } finally {
      setDeletingId(null);
    }
  };

  useEffect(() => {
    void loadGallery();
    const handleSaved = (event: Event) => {
      const action = resolveGallerySavedEvent((event as CustomEvent<unknown>).detail, {
        hasLoaded: hasLoadedRef.current,
        fetching: fetchingRef.current,
        hasError: errorRef.current !== null,
      });
      if (action.mode === 'refresh') {
        void loadGallery('refresh');
        return;
      }
      setRows((prev) => prependGalleryRow(prev, action.row));
    };
    window.addEventListener(GALLERY_SAVED_EVENT, handleSaved);
    return () => {
      ++loadRequest.current;
      fetchingRef.current = false;
      window.removeEventListener(GALLERY_SAVED_EVENT, handleSaved);
    };
  }, []);

  return (
    <section className="glass p-6" data-inpaint-zone="gallery">
      <div className="flex items-center justify-between gap-3">
        <div>
          <SectionHeader title="画廊 · 生成作品" />
          <p className="mt-1 font-mono text-[10px] text-zzz-text/40">（共预计可存800张，一般来说不用删除，上传你认为好看的，值得大家一起欣赏的作品吧！）</p>
        </div>
        <button
          onClick={() => void loadGallery('refresh')}
          disabled={refreshing || loading}
          className="glass-btn px-3 py-1.5 font-mono text-xs text-zzz-text disabled:opacity-40"
        >
          {refreshing ? '刷新中…' : '刷新画廊'}
        </button>
      </div>

      {loading && (
        <p className="mt-2 font-mono text-xs text-zzz-text/50">加载中…</p>
      )}

      {error && (
        <div className="mt-2 flex items-center gap-3">
          <p className="font-mono text-xs text-zzz-magenta">⚠ {error}</p>
          <button
            onClick={() => void loadGallery('initial')}
            disabled={loading || refreshing}
            className="glass-btn px-2 py-1 font-mono text-[10px] text-zzz-text disabled:opacity-40"
          >
            重试
          </button>
        </div>
      )}

      {!loading && !error && rows.length === 0 && (
        <p className="mt-2 font-mono text-xs text-zzz-text/45">还没有保存的作品，生成影画后点击「保存到画廊」按钮即可在此查看。</p>
      )}

      {rows.length > 0 && (
        // max-h caps the panel to roughly 5 rows at the 4-column breakpoint;
        // overflow-y-auto scrolls internally instead of growing the page to
        // fit every fetched row.
        <div className="mt-3 max-h-[900px] overflow-y-auto pr-1">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4">
          {rows.map((row) => (
            <div
              key={row.id}
              className="group relative overflow-hidden rounded-xl border border-zzz-text/10 bg-zzz-text/[0.03]"
            >
              <GalleryImage
                key={row.image_url}
                id={row.id}
                url={row.image_url}
                alt={row.style}
                characterName={row.character_name}
                animated={isGifImage(row.image_url) || isAnimatedWebpUrl(row.image_url)}
              />
              <div className="p-2 font-mono text-[10px] text-zzz-text/55 leading-relaxed">
                <div className="text-zzz-primary/80 truncate">{row.style}{isGifImage(row.image_url) ? ' · GIF 动画' : isAnimatedWebpUrl(row.image_url) ? ' · WebP 动画' : ''}</div>
                {row.character_name && <div>角色：{row.character_name}</div>}
                {row.provider && <div className="text-zzz-text/35">{row.provider === 'viewer-composite' ? '来源：查看器合成' : `提供方：${row.provider}`}</div>}
                <div className="text-zzz-text/35">{formatTime(row.created_at, 'Asia/Shanghai')}</div>
                {tokens[String(row.id)] && (
                  <button
                    onClick={() => void deleteRow(row.id)}
                    disabled={deletingId === row.id}
                    className="glass-btn mt-2 px-2 py-1 text-[10px] text-zzz-magenta disabled:opacity-40"
                  >
                    {deletingId === row.id ? '删除中…' : '删除'}
                  </button>
                )}
              </div>
            </div>
          ))}
          </div>

          {hasMore && (
            <div className="mt-3 flex justify-center">
              <button
                onClick={() => void loadMore()}
                disabled={loadingMore || refreshing}
                className="glass-btn px-4 py-1.5 font-mono text-xs text-zzz-text disabled:opacity-40"
              >
                {loadingMore ? '加载中…' : `加载更多（每次 ${GALLERY_PAGE_SIZE} 张）`}
              </button>
            </div>
          )}
        </div>
      )}

    </section>
  );
});

import { API_BASE } from './apiBase';
import { GALLERY_FETCH_TIMEOUT_MS } from './constants';

export interface GallerySaveInput {
  imageBase64: string;
  mime: string;
  style: string;
  characterName: string;
  prompt: string;
  provider: string;
  deleteToken: string;
}

export interface GallerySaveResult {
  id: number | string;
  image_url: string;
  style: string;
  character_name: string;
  prompt: string;
  provider: string;
  created_at: string;
}

/** A saved gallery piece as returned by the read API. */
export interface GalleryRow {
  // The table's id may be UUID or BIGINT depending on how it was created
  // (see Supabase-Schema.md), so both shapes have to be accepted.
  id: number | string;
  created_at: string;
  image_url: string;
  style: string;
  character_name: string;
  prompt: string;
  provider: string;
}

export interface GalleryPage {
  rows: GalleryRow[];
  hasMore: boolean;
}

/** Rows fetched per gallery page. */
export const GALLERY_PAGE_SIZE = 60;
export const GALLERY_SAVED_EVENT = 'yinghua:gallery-saved';
export const GALLERY_DELETED_EVENT = 'yinghua:gallery-deleted';

function isValidGalleryId(id: unknown): id is number | string {
  return typeof id === 'number'
    ? Number.isFinite(id)
    : typeof id === 'string' && id.trim().length > 0;
}

/** Validate and normalize a saved row payload carried on `GALLERY_SAVED_EVENT`. */
export function parseGallerySavedRow(detail: unknown): GalleryRow | null {
  if (!detail || typeof detail !== 'object') return null;
  const record = detail as Record<string, unknown>;
  if (!isValidGalleryId(record.id)) return null;
  if (typeof record.image_url !== 'string' || !record.image_url.trim()) return null;
  return {
    id: record.id,
    image_url: record.image_url,
    style: typeof record.style === 'string' ? record.style : '',
    character_name: typeof record.character_name === 'string' ? record.character_name : '',
    prompt: typeof record.prompt === 'string' ? record.prompt : '',
    provider: typeof record.provider === 'string' ? record.provider : '',
    created_at: typeof record.created_at === 'string' ? record.created_at : '',
  };
}

/** Extract a valid deleted row id carried on `GALLERY_DELETED_EVENT`. */
export function parseGalleryDeletedId(detail: unknown): number | string | null {
  if (!detail || typeof detail !== 'object') return null;
  const id = (detail as Record<string, unknown>).id;
  return isValidGalleryId(id) ? id : null;
}

/** Prepend a row to the gallery list while deduplicating by `String(id)`. */
export function prependGalleryRow(rows: GalleryRow[], row: GalleryRow): GalleryRow[] {
  const idKey = String(row.id);
  return [row, ...rows.filter((item) => String(item.id) !== idKey)];
}

/** Remove a deleted row from the gallery list by `String(id)`. */
export function removeGalleryRow(rows: GalleryRow[], id: number | string): GalleryRow[] {
  const idKey = String(id);
  return rows.filter((item) => String(item.id) !== idKey);
}

/** Append paginated gallery rows while deduplicating by `String(id)`. */
export function appendUniqueGalleryRows(prev: GalleryRow[], incoming: GalleryRow[]): GalleryRow[] {
  const seen = new Set(prev.map((item) => String(item.id)));
  const fresh: GalleryRow[] = [];
  for (const row of incoming) {
    const idKey = String(row.id);
    if (seen.has(idKey)) continue;
    seen.add(idKey);
    fresh.push(row);
  }
  return fresh.length === 0 ? prev : [...prev, ...fresh];
}

/**
 * Decide whether a `GALLERY_SAVED_EVENT` can be applied incrementally or must
 * fall back to a full refresh (e.g. while an initial/refresh fetch is in flight,
 * before the first load completed, while an error is active, or without a valid row).
 */
export function resolveGallerySavedEvent(
  detail: unknown,
  state: { hasLoaded: boolean; fetching: boolean; hasError: boolean },
): { mode: 'incremental'; row: GalleryRow } | { mode: 'refresh' } {
  if (!state.hasLoaded || state.fetching || state.hasError) {
    return { mode: 'refresh' };
  }
  const row = parseGallerySavedRow(detail);
  if (!row) {
    return { mode: 'refresh' };
  }
  return { mode: 'incremental', row };
}

/**
 * Read a page of the gallery through our own backend.
 *
 * This deliberately does not use @supabase/supabase-js from the browser: many
 * visitors can't reach *.supabase.co reliably, and a stalled direct connection
 * never rejects, which used to leave the panel loading indefinitely. The server
 * reads the table with the service-role key instead, so the browser only ever
 * talks to this origin — and the abort timeout guarantees a decidable outcome.
 */
export async function listGalleryPage(
  { limit = GALLERY_PAGE_SIZE, offset = 0, purpose }: { limit?: number; offset?: number; purpose?: 'puzzle' } = {},
): Promise<GalleryPage> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GALLERY_FETCH_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/gallery?limit=${limit}&offset=${offset}${purpose === 'puzzle' ? '&purpose=puzzle' : ''}`, {
      signal: controller.signal,
    });
  } catch (err) {
    // An abort here means the deadline fired, not that the user navigated away.
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('网络超时 // 请检查网络后重试');
    }
    throw new Error('无法连接到服务器 // 请检查网络后重试');
  } finally {
    clearTimeout(timer);
  }

  const data = await response.json().catch(() => ({})) as {
    ok?: boolean;
    rows?: GalleryRow[];
    hasMore?: boolean;
    message?: string;
  };
  if (!response.ok || !data.ok || !Array.isArray(data.rows)) {
    throw new Error(data.message || '加载画廊失败');
  }
  return { rows: purpose === 'puzzle' ? data.rows.map((row) => ({ ...row, prompt: row.prompt ?? '', provider: row.provider ?? '' })) : data.rows, hasMore: Boolean(data.hasMore) };
}

/** Route an image through our backend — used only when the direct load fails. */
export function galleryImageProxyUrl(imageUrl: string): string {
  return `${API_BASE}/proxy-image?url=${encodeURIComponent(imageUrl)}`;
}

/** Fixed-size public thumbnails; arbitrary source URLs and resize options are not accepted. */
export function galleryThumbnailUrl(id: number | string): string {
  return `${API_BASE}/gallery/${encodeURIComponent(String(id))}/thumbnail`;
}

/** Persist a generated piece to the gallery via the server (service-role key). */
export async function saveToGallery(input: GallerySaveInput): Promise<GallerySaveResult> {
  const response = await fetch(`${API_BASE}/gallery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const data = await response.json().catch(() => ({})) as { ok?: boolean; row?: GallerySaveResult; message?: string };
  if (!response.ok || !data.ok || !data.row) {
    throw new Error(data.message || '保存到画廊失败');
  }
  return data.row;
}

/** Delete a gallery piece the current browser saved (delete-token owned). */
export async function deleteFromGallery(id: number | string, deleteToken: string): Promise<void> {
  const response = await fetch(`${API_BASE}/gallery/${encodeURIComponent(String(id))}`, {
    method: 'DELETE',
    headers: {
      'Content-Type': 'application/json',
      // Some reverse proxies strip DELETE request bodies — the server reads the
      // token from the header as a fallback.
      'X-Delete-Token': deleteToken,
    },
    body: JSON.stringify({ deleteToken }),
  });
  const data = await response.json().catch(() => ({})) as { ok?: boolean; message?: string };
  if (!response.ok || !data.ok) {
    throw new Error(data.message || '删除失败');
  }
}

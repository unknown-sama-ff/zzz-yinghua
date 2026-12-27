import type { ApiResponse, GenRequest, GptImageQuality, UpstreamErrorDetails } from '../types';
import { API_BASE } from './apiBase';
import { GENERATE_TIMEOUT_MS, JSON_WORKER_TIMEOUT_MS, POLL_DEADLINE_MS, POLL_INTERVAL_MS } from './constants';
import { withDenoise } from './denoise';
import { useProviderStore } from '../store/useProviderStore';

let jsonWorker: Worker | null = null;
let jsonParseRequestId = 0;
const jsonWorkerRequests = new WeakMap<Worker, Set<(error: Error) => void>>();

function getJsonWorker(): Worker | null {
  if (!jsonWorker) {
    try {
      jsonWorker = new Worker(new URL('../workers/jsonWorker.ts', import.meta.url), {
        type: 'module',
      });
    } catch {
      return null;
    }
  }
  return jsonWorker;
}

function invalidateJsonWorker(worker: Worker, error: Error): void {
  if (jsonWorker === worker) {
    jsonWorker = null;
    worker.terminate();
  }
  for (const rejectRequest of [...(jsonWorkerRequests.get(worker) ?? [])]) rejectRequest(error);
}

async function parseJsonOffThread(response: Response): Promise<ApiResponse> {
  const responseBlob = await response.blob();
  const worker = getJsonWorker();
  if (!worker) {
    return JSON.parse(await responseBlob.text()) as ApiResponse;
  }

  const requestId = `json-${++jsonParseRequestId}`;

  try {
    return await new Promise<ApiResponse>((resolve, reject) => {
      let settled = false;
      const workerRequests = jsonWorkerRequests.get(worker) ?? new Set<(error: Error) => void>();
      jsonWorkerRequests.set(worker, workerRequests);
      const rejectRequest = (error: Error) => {
        if (cleanup()) reject(error);
      };
      function cleanup(): boolean {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        workerRequests.delete(rejectRequest);
        worker!.removeEventListener('message', handler);
        worker!.removeEventListener('error', handleWorkerError);
        worker!.removeEventListener('messageerror', handleWorkerError);
        return true;
      }
      const timer = setTimeout(
        () => {
          invalidateJsonWorker(worker, new Error('json worker timed out'));
        },
        JSON_WORKER_TIMEOUT_MS,
      );
      const handler = (e: MessageEvent) => {
        const data = e.data as { requestId?: string; type: string; data?: ApiResponse; message?: string };
        if (!data || typeof data !== 'object' || data.requestId !== requestId) return;
        if (!cleanup()) return;
        if (data.type === 'result' && data.data) {
          resolve(data.data);
        } else {
          reject(new Error(data.message ?? 'json worker error'));
        }
      };
      const handleWorkerError = () => {
        invalidateJsonWorker(worker, new Error('json worker unavailable'));
      };
      workerRequests.add(rejectRequest);
      worker.addEventListener('message', handler);
      worker.addEventListener('error', handleWorkerError);
      worker.addEventListener('messageerror', handleWorkerError);
      try {
        // Keep the Blob for a main-thread fallback if the Worker crashes,
        // times out, or cannot receive the message. Cloning a Blob avoids
        // duplicating the full response buffer for this fallback path.
        worker.postMessage({ requestId, blob: responseBlob });
      } catch {
        if (cleanup()) reject(new Error('json worker request failed'));
      }
    });
  } catch (workerError) {
    try {
      return JSON.parse(await responseBlob.text()) as ApiResponse;
    } catch {
      throw workerError;
    }
  }
}

// ── Shared primitives ────────────────────────────────────────────────────────

export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public status?: number,
    public requestId?: string,
    public upstreamError?: UpstreamErrorDetails,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const TIMEOUT_ERROR = new ApiError('UPSTREAM_TIMEOUT', '生成超时（上游耗时过长）// 请重试或稍后再试');
const NETWORK_ERROR = new ApiError('UNKNOWN', '无法连接到后端代理 // 请确认服务端已启动或网络连接');

/** Create an AbortController with an auto-fire timeout. */
function withAbortTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<{ data: T; clear: () => void }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fn(controller.signal).then(
    (data) => ({
      data,
      clear: () => clearTimeout(timer),
    }),
    (err) => {
      clearTimeout(timer);
      throw err;
    },
  );
}

/** Wrap a fetch call with abort-timeout + error normalization. */
async function fetchJson(
  url: string,
  init: RequestInit & { timeout?: number },
  requestId?: string,
): Promise<ApiResponse> {
  const useWorker = init.timeout !== 0;
  const timeoutMs = init.timeout ?? GENERATE_TIMEOUT_MS;
  delete init.timeout;

  const { data: res, clear } = await withAbortTimeout(
    (signal) => fetch(url, { ...init, signal }),
    timeoutMs,
  );

  const responseRequestId = res.headers.get('x-request-id') || requestId;

  try {
    if (!res.ok) {
      const error = await res.json().catch(() => null) as ApiResponse | null;
      if (error?.ok === false && typeof error.message === 'string') {
        throw new ApiError(error.code, error.message, res.status, responseRequestId, error.upstreamError);
      }
      throw new ApiError('UPSTREAM_ERROR', `服务端返回异常 (${res.status})`, res.status, responseRequestId);
    }

    try {
      return useWorker ? await parseJsonOffThread(res) : (await res.json()) as ApiResponse;
    } catch {
      throw new ApiError('UPSTREAM_ERROR', `服务端返回异常 (${res.status})`, res.status, responseRequestId);
    }
  } finally {
    // Keep the request deadline active while reading and parsing the response.
    clear();
  }
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function pollTask(taskId: string, requestId?: string): Promise<string[]> {
  const deadline = Date.now() + POLL_DEADLINE_MS;
  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    const res = await fetch(`${API_BASE}/task/${encodeURIComponent(taskId)}`);
    if (res.status === 202) continue;
    if (!res.ok) {
      const error = await res.json().catch(() => null) as ApiResponse | null;
      if (error?.ok === false) {
        throw new ApiError(error.code, error.message, res.status, requestId, error.upstreamError);
      }
      throw new ApiError('UPSTREAM_ERROR', `任务查询失败 (${res.status})`, res.status, requestId);
    }
    const data = (await res.json()) as ApiResponse;
    if (!data.ok) throw new ApiError(data.code, data.message, res.status, requestId, data.upstreamError);
    if (data.images && data.images.length > 0) return data.images;
    if (data.taskId && data.images?.length === 0) continue; // still processing
  }
  throw new ApiError('UPSTREAM_TIMEOUT', '生图任务轮询超时');
}

// ── Public API ───────────────────────────────────────────────────────────────

export async function generate(req: GenRequest): Promise<string[]> {
  const request = withDenoise(req, req.denoiseEnabled ?? useProviderStore.getState().denoiseEnabled);
  try {
    const data = await fetchJson(`${API_BASE}/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
      timeout: GENERATE_TIMEOUT_MS,
    }, req.idempotencyKey);

    if (!data.ok) {
      throw new ApiError(data.code, data.message, undefined, req.idempotencyKey, data.upstreamError);
    }

    if (data.taskId) {
      return pollTask(data.taskId, req.idempotencyKey);
    }

    return data.images;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new ApiError(TIMEOUT_ERROR.code, TIMEOUT_ERROR.message, undefined, req.idempotencyKey);
    }
    throw new ApiError(NETWORK_ERROR.code, NETWORK_ERROR.message, undefined, req.idempotencyKey);
  }
}

export async function inpaint(params: {
  denoiseEnabled?: boolean;
  imageDataUrl: string;
  maskDataUrl?: string;
  prompt: string;
  provider?: GenRequest['provider'];
  quality?: GptImageQuality;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  useServerPreset?: boolean;
  /** Tells the proxy to reject a request if its required precise-edit mask is lost. */
  editMode?: 'smart' | 'precise';
}): Promise<string[]> {
  const {
    imageDataUrl,
    maskDataUrl,
    prompt,
    provider = 'gpt-image',
    quality,
    model,
    apiKey,
    baseUrl,
    useServerPreset,
    editMode = 'smart',
  } = params;

  function parseDataUrl(dataUrl: string): { base64: string; mime: string } {
    const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) throw new ApiError('INVALID_INPUT', '图片格式无效，请重新选择图片后重试');
    return { base64: match[2], mime: match[1] };
  }

  function base64ToUint8Array(b64: string): Uint8Array {
    try {
      const binary = atob(b64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return bytes;
    } catch {
      throw new ApiError('INVALID_INPUT', '图片数据无效，请重新选择图片后重试');
    }
  }

  function isClientFetchableImageUrl(url: string): boolean {
    if (url.startsWith('/') || url.startsWith('blob:')) return true;
    if (API_BASE && url.startsWith(`${API_BASE}/`)) return true;
    if (typeof window === 'undefined' || !/^https?:\/\//i.test(url)) return false;
    try {
      return new URL(url).origin === window.location.origin;
    } catch {
      return false;
    }
  }

  function extensionForMime(mime: string): string {
    const clean = mime.split(';')[0].trim().toLowerCase();
    if (clean === 'image/jpeg' || clean === 'image/jpg') return 'jpg';
    if (clean === 'image/webp') return 'webp';
    return 'png';
  }

  const form = new FormData();
  if (imageDataUrl.startsWith('data:')) {
    const { base64: imageBase64, mime: imageMime } = parseDataUrl(imageDataUrl);
    const imageBytes = base64ToUint8Array(imageBase64);
    const imageBlob = new Blob([imageBytes as BlobPart], { type: imageMime });
    form.append('image', imageBlob, `image.${extensionForMime(imageMime)}`);
  } else if (isClientFetchableImageUrl(imageDataUrl)) {
    let imageBlob: Blob;
    try {
      const response = await fetch(imageDataUrl);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      imageBlob = await response.blob();
    } catch {
      throw new ApiError('INVALID_INPUT', '无法读取待编辑的原图，请重试');
    }
    const imageMime = imageBlob.type || 'image/png';
    form.append('image', imageBlob, `image.${extensionForMime(imageMime)}`);
  } else if (/^https?:\/\//i.test(imageDataUrl)) {
    form.append('imageUrl', imageDataUrl);
  } else {
    throw new ApiError('INVALID_INPUT', '图片格式无效，请重新选择图片后重试');
  }

  const request = withDenoise({ provider, prompt }, params.denoiseEnabled ?? useProviderStore.getState().denoiseEnabled);
  form.append('prompt', request.prompt);
  if (request.preserveInputQuality) {
    form.append('preserveInputQuality', 'true');
    form.append('inputImageMaxDimension', String(request.inputImageMaxDimension));
  }
  form.append('provider', provider);
  if (quality !== undefined) form.append('quality', quality);
  form.append('editMode', editMode);
  if (model) form.append('model', model);
  if (apiKey) form.append('apiKey', apiKey);
  if (baseUrl) form.append('baseUrl', baseUrl);
  if (useServerPreset) form.append('useServerPreset', 'true');

  if (maskDataUrl) {
    const { base64: maskBase64, mime: maskMime } = parseDataUrl(maskDataUrl);
    const maskBytes = base64ToUint8Array(maskBase64);
    const maskBlob = new Blob([maskBytes as BlobPart], { type: maskMime });
    const maskExt = maskMime === 'image/jpeg' || maskMime === 'image/jpg' ? 'jpg' : 'png';
    form.append('mask', maskBlob, `mask.${maskExt}`);
  }

  try {
    const data = await fetchJson(`${API_BASE}/inpaint`, {
      method: 'POST',
      body: form,
      timeout: GENERATE_TIMEOUT_MS,
    });

    if (!data.ok) {
      throw new ApiError(data.code, data.message, undefined, undefined, data.upstreamError);
    }

    if (data.taskId) {
      return pollTask(data.taskId);
    }

    return data.images;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err instanceof DOMException && err.name === 'AbortError') throw TIMEOUT_ERROR;
    throw NETWORK_ERROR;
  }
}


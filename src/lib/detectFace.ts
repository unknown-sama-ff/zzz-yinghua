import { API_BASE } from './apiBase';
import { VISION_TIMEOUT_MS } from './constants';
import { parseDataUrl, resolveRemoteDataUrl } from './validation';

export interface FaceBounds {
  faceTop: number;
  faceBottom: number;
  faceLeft: number;
  faceRight: number;
  bodyAxisAngle: number;
}

async function resizeDataUrl(src: string, maxDim: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const w = Math.round(img.width * scale);
      const h = Math.round(img.height * scale);
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return reject(new Error('resizeDataUrl: no 2d context'));
      ctx.drawImage(img, 0, 0, w, h);
      resolve(canvas.toDataURL('image/png'));
    };
    img.onerror = () => reject(new Error('resizeDataUrl: image load failed'));
    img.src = src;
  });
}

export async function detectFace(
  source: string,
  useServerPreset: boolean,
  visionCred: { apiKey: string; baseUrl: string; model: string },
): Promise<FaceBounds> {
  const opts = useServerPreset ? { useServerPreset: true } : {
    apiKey: visionCred.apiKey || undefined,
    baseUrl: visionCred.baseUrl || undefined,
    model: visionCred.model || undefined,
  };
  const { base64: imageBase64, mime: imageMime } = parseDataUrl(await resolveRemoteDataUrl(source));
  const small = await resizeDataUrl(`data:${imageMime};base64,${imageBase64}`, 512);
  const parsed = small.split(',');
  const smallBase64 = parsed[1] || imageBase64;
  const smallMime = small.startsWith('data:image/jpeg') ? 'image/jpeg' : imageMime;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VISION_TIMEOUT_MS);
  try {
    const res = await fetch(`${API_BASE}/detect-face`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageBase64: smallBase64, imageMime: smallMime, ...opts }),
      signal: controller.signal,
    });
    const json = await res.json();
    if (!json.ok) throw new Error(json.message ?? '人脸检测失败');
    return {
      faceTop: json.faceTop,
      faceBottom: json.faceBottom,
      faceLeft: json.faceLeft,
      faceRight: json.faceRight,
      bodyAxisAngle: json.bodyAxisAngle ?? 8,
    };
  } catch (err: any) {
    if (err.name === 'AbortError') throw new Error('人脸检测超时，请重试');
    if (err instanceof TypeError && err.message === 'Failed to fetch') {
      throw new Error('网络连接失败，请检查网络后重试');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

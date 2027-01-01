import { parseDataUrl } from './validation';
import { detectAnimationMime } from './animation';
import { GALLERY_SAVED_EVENT, galleryImageProxyUrl, saveToGallery, type GallerySaveInput, type GallerySaveResult } from './galleryClient';

export type GalleryImageMetadata = Pick<GallerySaveInput, 'style' | 'characterName' | 'prompt' | 'provider'>;

// Delete tokens let the uploading browser delete its own work; only the SHA-256
// hash is stored server-side, so they can't be recovered from the public table.
const TOKENS_KEY = 'yinghua_gallery_tokens';

function generateDeleteToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function rememberToken(id: number | string, token: string): void {
  try {
    const raw = localStorage.getItem(TOKENS_KEY);
    const map = raw ? JSON.parse(raw) : {};
    map[String(id)] = token;
    localStorage.setItem(TOKENS_KEY, JSON.stringify(map));
  } catch {
    // localStorage unavailable — the piece is saved but won't be deletable.
  }
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function loadImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
  const objectUrl = URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('图片解码失败'));
    };
    image.src = objectUrl;
  });
}

function canvasToWebp(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('WebP 编码失败'));
      },
      'image/webp',
      0.9,
    );
  });
}

async function convertToWebp(source: Blob): Promise<Blob> {
  let bitmap: ImageBitmap | null = null;
  let image: HTMLImageElement | null = null;

  try {
    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(source);
    } else {
      image = await loadImageFromBlob(source);
    }
  } catch {
    image = await loadImageFromBlob(source);
  }

  const width = bitmap?.width ?? image?.naturalWidth;
  const height = bitmap?.height ?? image?.naturalHeight;
  if (!width || !height) throw new Error('图片尺寸无效');

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('无法创建图片画布');

  try {
    context.drawImage(bitmap ?? image!, 0, 0);
    return await canvasToWebp(canvas);
  } finally {
    bitmap?.close();
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const idx = result.indexOf(',');
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.readAsDataURL(blob);
  });
}


/** Shared upload path for generated images and locally rendered composites. */
export async function saveGalleryImage(source: Blob | string, metadata: GalleryImageMetadata): Promise<GallerySaveResult> {
  let imageBlob: Blob;
  if (typeof source === 'string' && /^https?:\/\//i.test(source)) {
    try {
      const response = await fetch(source);
      if (!response.ok) throw new Error('图片读取失败');
      imageBlob = await response.blob();
    } catch {
      const response = await fetch(galleryImageProxyUrl(source));
      if (!response.ok) throw new Error('图片读取失败');
      imageBlob = await response.blob();
    }
  } else if (typeof source === 'string') {
    const { mime, base64 } = parseDataUrl(source);
    const bytes = base64ToUint8Array(base64);
    const arrayBuffer = new Uint8Array(bytes).buffer as ArrayBuffer;
    imageBlob = new Blob([arrayBuffer], { type: mime || 'image/png' });
  } else {
    imageBlob = source;
  }
  // Send animation bytes to the server for bounded frame-aware compression.
  const animationMime = detectAnimationMime(new Uint8Array(await imageBlob.slice(0, 21).arrayBuffer()));
  const upload = animationMime ? new Blob([imageBlob], { type: animationMime }) : await convertToWebp(imageBlob);
  const imageBase64 = await blobToBase64(upload);
  const deleteToken = generateDeleteToken();
  const row = await saveToGallery({
    imageBase64,
    mime: upload.type || 'image/webp',
    style: metadata.style,
    characterName: metadata.characterName,
    prompt: metadata.prompt,
    provider: metadata.provider,
    deleteToken,
  });
  rememberToken(row.id, deleteToken);
  window.dispatchEvent(new CustomEvent(GALLERY_SAVED_EVENT, { detail: row }));
  return row;
}

import type { GptImageQuality, ProviderName } from '../types';
import { API_BASE } from './apiBase';
import { isGptImageQuality, maxInputImagesForGptModel } from '../../shared/gptImageModels.js';

export { gptImageQualityOptionsForModel, supportsGptImageGif, supportsGptImageTransparency, isGptImageQuality } from '../../shared/gptImageModels.js';

export const GPT_IMAGE_QUALITY_LABELS: Record<GptImageQuality, string> = {
  auto: '自动', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高',
};
/** Only public quality options are fetched; credentials never leave the server. */
export async function fetchPresetImageCapabilities(): Promise<{ qualityOptions: GptImageQuality[]; gifSupported: boolean; maxInputImages: number; transparencySupported: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(
      `${API_BASE}/image-capabilities`,
      { signal: controller.signal, cache: 'no-store' },
    );
    if (!response.ok) throw new Error('无法读取服务器精细度选项');
    const data: unknown = await response.json();
    if (!data || typeof data !== 'object' || !('ok' in data) || data.ok !== true
      || !('presetQualityOptions' in data) || !Array.isArray(data.presetQualityOptions)
      || !data.presetQualityOptions.every(isGptImageQuality) || !data.presetQualityOptions.includes('auto')) {
      throw new Error('服务器精细度选项格式无效');
    }
    return { qualityOptions: [...new Set<GptImageQuality>(data.presetQualityOptions)],
      gifSupported: 'presetGifSupported' in data && data.presetGifSupported === true,
      maxInputImages: 'presetMaxInputImages' in data && Number.isInteger(data.presetMaxInputImages)
        ? Math.max(1, Math.min(16, Number(data.presetMaxInputImages))) : 1,
      transparencySupported: 'presetTransparencySupported' in data && data.presetTransparencySupported === true };
  } finally {
    clearTimeout(timer);
  }
}

export function maxInputImagesForModel(provider: ProviderName, model?: string): number {
  return provider === 'gpt-image' ? maxInputImagesForGptModel(model) : 1;
}

export function maxReferenceImagesForModel(provider: ProviderName, model?: string): number {
  return Math.max(0, maxInputImagesForModel(provider, model) - 1);
}

export function supportsMultipleImageInputs(provider: ProviderName, model?: string): boolean {
  return maxInputImagesForModel(provider, model) > 1;
}

/**
 * gpt-image takes pixel dimensions, not ratios. 1:1, 4:3 and 3:4 land on
 * OpenAI's documented sizes; 16:9 and 9:16 are relay-supported extras.
 */
const GPT_IMAGE_SIZE_BY_ASPECT_RATIO: Record<string, string> = {
  '1:1': '1024x1024',
  '16:9': '1536x864',
  '9:16': '864x1536',
  '4:3': '1536x1024',
  '3:4': '1024x1536',
};

export function gptImageSizeForAspectRatio(aspectRatio: string): string {
  return GPT_IMAGE_SIZE_BY_ASPECT_RATIO[aspectRatio.trim()] ?? '1024x1024';
}

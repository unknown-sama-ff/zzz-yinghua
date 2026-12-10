import { gptImageQualityOptionsForModel, isGptImageQuality, supportsGptImageTransparency } from '../../shared/gptImageModels.js';

export { gptImageQualityOptionsForModel, maxInputImagesForGptModel, supportsGptImageGif, supportsGptImageTransparency } from '../../shared/gptImageModels.js';

/** Validate before using any public generation budget or contacting upstream. */
export function validateGptImageBackground(req) {
  if (req.background === undefined) return null;
  if (!['transparent', 'opaque', 'auto'].includes(req.background)) return '无效的图片背景选项';
  if (req.provider !== 'gpt-image') return '图片背景选项仅支持 gpt-image 提供方';
  if (req.background === 'transparent') {
    if (['jpeg', 'gif'].includes(req.output_format)) return '透明背景仅支持 PNG 或 WebP 输出';
    if (!supportsGptImageTransparency(resolveGptImageModel(req))) return '当前模型未确认支持透明背景，请检查模型或服务器预设';
  }
  return null;
}

export function resolveGptImageModel(req) {
  return req.useServerPreset === true ? (process.env.GPT_IMAGE_MODEL || 'gpt-image-2') : req.model;
}

/** Shared by generation and inpaint; run before spending any preset budget. */
export function validateGptImageQuality(req) {
  if (req.provider !== 'gpt-image' || req.quality === undefined) return null;
  if (!isGptImageQuality(req.quality)) {
    return '无效的生成精细度';
  }
  if (!gptImageQualityOptionsForModel(resolveGptImageModel(req)).includes(req.quality)) {
    return '当前模型不支持所选生成精细度，请选择自动、低、中或高';
  }
  return null;
}

// Match documented families and date snapshots, never arbitrary future aliases.
const KNOWN_MODEL = /^gpt-image-(?:1(?:\.5|-mini)?|2|2\.[56](?:-sunburst|-flare)?)(?:-\d{4}-\d{2}-\d{2})?$/;
const TRANSPARENT_MODEL = /^gpt-image-(?:1(?:\.5|-mini)?|2|2\.[56]-(?:sunburst|flare))(?:-\d{4}-\d{2}-\d{2})?$/;
const BASE_QUALITIES = Object.freeze(['auto', 'low', 'medium', 'high']);
const EXTENDED_QUALITIES = Object.freeze([...BASE_QUALITIES, 'xhigh', 'max']);
const EXTENDED_QUALITY_MODELS = new Set(['gpt-image-2.5', 'gpt-image-2.5-sunburst', 'gpt-image-2.5-flare']);

function normalizeModel(model) {
  return String(model || '').trim().toLowerCase();
}

export function maxInputImagesForGptModel(model) {
  return KNOWN_MODEL.test(normalizeModel(model)) ? 16 : 1;
}

export function supportsGptImageTransparency(model) {
  return TRANSPARENT_MODEL.test(normalizeModel(model));
}

export function supportsGptImageGif(model) {
  return /^gpt-image-2\.6(?:-|$)/.test(normalizeModel(model));
}

export function gptImageQualityOptionsForModel(model) {
  const normalized = normalizeModel(model);
  return EXTENDED_QUALITY_MODELS.has(normalized) || supportsGptImageGif(normalized)
    ? EXTENDED_QUALITIES : BASE_QUALITIES;
}

export function isGptImageQuality(value) {
  return typeof value === 'string' && EXTENDED_QUALITIES.includes(value);
}

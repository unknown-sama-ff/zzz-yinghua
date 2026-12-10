import type { GptImageQuality } from '../src/types';

export function maxInputImagesForGptModel(model?: string): number;
export function supportsGptImageTransparency(model?: string): boolean;
export function supportsGptImageGif(model?: string): boolean;
export function gptImageQualityOptionsForModel(model?: string): readonly GptImageQuality[];
export function isGptImageQuality(value: unknown): value is GptImageQuality;

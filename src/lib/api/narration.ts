/**
 * Fal's single-speaker ElevenLabs schemas and per-1,000-character prices.
 * https://fal.ai/models/fal-ai/elevenlabs/tts/multilingual-v2/api
 * https://fal.ai/models/fal-ai/elevenlabs/tts/turbo-v2.5/api
 * https://fal.ai/models/fal-ai/elevenlabs/tts/eleven-v3/api
 * https://fal.ai/models/elevenlabs/tts/eleven-v4/api
 * https://fal.ai/models/elevenlabs/tts/eleven-v4-turbo/api
 */
export interface NarrationSettings {
  model: string;
  voice: string;
  speed: number;
  stability: number;
  similarityBoost: number;
  style: number;
  languageCode: string;
  normalization: 'auto' | 'on' | 'off';
}

interface NarrationModel {
  id: string;
  name: string;
  endpoint: string;
  pricePerThousand: number;
  maxLength: number;
  supportsSpeed: boolean;
  supportsSimilarity: boolean;
  supportsTags: boolean;
}

export const NARRATION_MODELS: readonly NarrationModel[] = [
  {
    id: 'elevenlabs-multilingual-v2', name: 'ElevenLabs Multilingual v2',
    endpoint: 'fal-ai/elevenlabs/tts/multilingual-v2', pricePerThousand: 0.1, maxLength: 10_000,
    supportsSpeed: true, supportsSimilarity: true, supportsTags: false,
  },
  {
    id: 'elevenlabs-eleven-v4', name: 'ElevenLabs v4',
    endpoint: 'elevenlabs/tts/eleven-v4', pricePerThousand: 0.08, maxLength: 5_000,
    supportsSpeed: false, supportsSimilarity: true, supportsTags: true,
  },
  {
    id: 'elevenlabs-eleven-v4-turbo', name: 'ElevenLabs v4 Turbo',
    endpoint: 'elevenlabs/tts/eleven-v4-turbo', pricePerThousand: 0.04, maxLength: 5_000,
    supportsSpeed: false, supportsSimilarity: true, supportsTags: true,
  },
  {
    id: 'elevenlabs-eleven-v3', name: 'ElevenLabs v3',
    endpoint: 'fal-ai/elevenlabs/tts/eleven-v3', pricePerThousand: 0.1, maxLength: 5_000,
    supportsSpeed: false, supportsSimilarity: false, supportsTags: true,
  },
  {
    id: 'elevenlabs-turbo-v2.5', name: 'ElevenLabs Turbo v2.5',
    endpoint: 'fal-ai/elevenlabs/tts/turbo-v2.5', pricePerThousand: 0.05, maxLength: 40_000,
    supportsSpeed: true, supportsSimilarity: true, supportsTags: false,
  },
];

// Use the named voices published in the partner schemas across all five models.
export const NARRATION_VOICES = [
  'Rachel', 'Alice', 'Aria', 'Bill', 'Brian', 'Callum', 'Charlie', 'Charlotte', 'Chris',
  'Daniel', 'Eric', 'George', 'Jessica', 'Laura', 'Liam', 'Lily', 'Matilda', 'River',
  'Roger', 'Sarah', 'Will',
] as const;

// Only offer explicit languages common to the models. Auto-detection also
// accepts the additional languages available on the newer models.
export const NARRATION_LANGUAGES = [
  { code: '', name: 'Auto-detect' }, { code: 'en', name: 'English' }, { code: 'es', name: 'Spanish' },
  { code: 'ar', name: 'Arabic' }, { code: 'bg', name: 'Bulgarian' }, { code: 'zh', name: 'Chinese' },
  { code: 'hr', name: 'Croatian' }, { code: 'cs', name: 'Czech' }, { code: 'da', name: 'Danish' },
  { code: 'nl', name: 'Dutch' }, { code: 'fil', name: 'Filipino' }, { code: 'fi', name: 'Finnish' },
  { code: 'fr', name: 'French' }, { code: 'de', name: 'German' }, { code: 'el', name: 'Greek' },
  { code: 'hi', name: 'Hindi' }, { code: 'id', name: 'Indonesian' }, { code: 'it', name: 'Italian' },
  { code: 'ja', name: 'Japanese' }, { code: 'ko', name: 'Korean' }, { code: 'ms', name: 'Malay' },
  { code: 'pl', name: 'Polish' }, { code: 'pt', name: 'Portuguese' }, { code: 'ro', name: 'Romanian' },
  { code: 'ru', name: 'Russian' }, { code: 'sk', name: 'Slovak' }, { code: 'sv', name: 'Swedish' },
  { code: 'ta', name: 'Tamil' }, { code: 'tr', name: 'Turkish' }, { code: 'uk', name: 'Ukrainian' },
] as const;

export const DEFAULT_NARRATION_SETTINGS: NarrationSettings = {
  model: NARRATION_MODELS[0].id, voice: 'Rachel', speed: 1, stability: 0.5,
  similarityBoost: 0.75, style: 0, languageCode: '', normalization: 'auto',
};

export function getNarrationModel(id: unknown) {
  return NARRATION_MODELS.find(model => model.id === id);
}

export function estimateNarrationCost(modelId: string, characters: number): number {
  const model = getNarrationModel(modelId);
  if (!model) throw new Error('Unknown narration model.');
  return model.pricePerThousand * characters / 1000;
}

function settingsRecord(value: unknown) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function inRange(value: unknown, min = 0, max = 1): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

/** Normalize saved drafts and reset unsupported controls when the model changes. */
export function normalizeNarrationSettings(value: unknown): NarrationSettings {
  const fields = settingsRecord(value);
  const defaults = DEFAULT_NARRATION_SETTINGS;
  const model = getNarrationModel(fields.model) ?? NARRATION_MODELS[0];
  const stability = inRange(fields.stability) ? fields.stability : defaults.stability;
  return {
    model: model.id,
    voice: typeof fields.voice === 'string' && NARRATION_VOICES.some(voice => voice === fields.voice) ? fields.voice : defaults.voice,
    speed: model.supportsSpeed && inRange(fields.speed, 0.7, 1.2) ? fields.speed : defaults.speed,
    stability: model.id === 'elevenlabs-eleven-v3' ? Math.round(stability * 2) / 2 : stability,
    similarityBoost: model.supportsSimilarity && inRange(fields.similarityBoost) ? fields.similarityBoost : defaults.similarityBoost,
    style: model.supportsSpeed && inRange(fields.style) ? fields.style : defaults.style,
    languageCode: NARRATION_LANGUAGES.find(language => language.code === fields.languageCode)?.code ?? defaults.languageCode,
    normalization: fields.normalization === 'on' || fields.normalization === 'off' ? fields.normalization : 'auto',
  };
}

export const NARRATION_OUTPUT_FORMAT = 'mp3_44100_128';

export function buildNarrationInput(body: {
  text?: unknown; settings?: unknown; previousText?: unknown; nextText?: unknown;
}) {
  const fields = settingsRecord(body.settings);
  const model = getNarrationModel(fields.model);
  if (!model) throw new Error('Unknown narration model.');
  if (typeof body.text !== 'string' || !body.text.trim()) throw new Error('Enter text for this paragraph.');
  const text = body.text.trim();
  if (Array.from(text).length > model.maxLength) {
    throw new Error(`A paragraph can contain up to ${model.maxLength.toLocaleString('en-US')} characters with ${model.name}.`);
  }
  const settings = normalizeNarrationSettings(fields);
  if (settings.voice !== fields.voice) throw new Error('Choose an available ElevenLabs voice.');
  for (const key of ['stability', 'speed', 'style', 'similarityBoost', 'languageCode', 'normalization'] as const) {
    if (fields[key] !== undefined && fields[key] !== settings[key]) throw new Error(`Invalid narration setting: ${key}.`);
  }
  const input: Record<string, unknown> = {
    text, voice: settings.voice, stability: settings.stability,
    apply_text_normalization: settings.normalization,
    ...(settings.languageCode ? { language_code: settings.languageCode } : {}),
    ...(model.supportsSimilarity ? { similarity_boost: settings.similarityBoost } : {}),
  };
  if (model.supportsSpeed) {
    input.speed = settings.speed;
    input.style = settings.style;
    // v2 can use adjacent text for continuity. Never send the whole script.
    if (typeof body.previousText === 'string' && body.previousText.trim()) input.previous_text = body.previousText.trim().slice(-500);
    if (typeof body.nextText === 'string' && body.nextText.trim()) input.next_text = body.nextText.trim().slice(0, 500);
  } else {
    // Fal's v2 endpoints return MP3 directly and do not accept output_format.
    input.output_format = NARRATION_OUTPUT_FORMAT;
  }
  return { model, settings, text, input };
}

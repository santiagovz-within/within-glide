import { compilePromptForModel, IMAGE_TAG_PATTERN } from '@/lib/promptTags';
import type { PromptTag } from '@/types';

// Nano Banana 3 accepts 14 inputs; the selected canvas image occupies the first.
export const MAX_IMAGE_EDITOR_REFERENCES = 13;

/** Accept older clients with one reference, while keeping new uploads ordered. */
export function editorReferenceUrls(values: unknown, legacyValue?: unknown): string[] {
  const references = values === undefined
    ? legacyValue === undefined || legacyValue === null ? [] : [legacyValue]
    : values;
  if (!Array.isArray(references) || references.length > MAX_IMAGE_EDITOR_REFERENCES
    || references.some(value => typeof value !== 'string' || !value || value.length > 16_000)) {
    throw new Error(`Add up to ${MAX_IMAGE_EDITOR_REFERENCES} valid reference images.`);
  }
  return references as string[];
}

/** Uploaded @image1 is provider attachment 2: attachment 1 is the masked base. */
export function compileEditorPrompt(prompt: string, tags: unknown, referenceUrls: string[]): string {
  const labels = new Set([...prompt.matchAll(IMAGE_TAG_PATTERN)].map(match => `image${match[1]}`));
  // Plain older clients can type positional tags; rich editor clients send pins.
  const supplied = tags === undefined
    ? [...labels].map(label => ({ label, portIndex: Number(label.slice(5)) - 1 }))
    : tags;
  if (!Array.isArray(supplied) || supplied.length > 100) throw new Error('Reference tags are invalid. Remove and add the image tags again.');
  const byLabel = new Map<string, PromptTag>();
  for (const value of supplied) {
    if (!value || typeof value.label !== 'string' || !/^image[1-9]\d{0,3}$/.test(value.label)
      || !Number.isSafeInteger(value.portIndex) || value.portIndex < 0) {
      throw new Error('Reference tags are invalid. Remove and add the image tags again.');
    }
    if (!labels.has(value.label)) continue;
    if (value.portIndex >= referenceUrls.length || !referenceUrls[value.portIndex]) {
      throw new Error(`Reference @${value.label} is missing. Add its image or remove the tag before generating.`);
    }
    if (byLabel.has(value.label) && byLabel.get(value.label)!.portIndex !== value.portIndex + 1) {
      throw new Error(`Reference @${value.label} is ambiguous. Remove and add the tag again.`);
    }
    byLabel.set(value.label, { label: value.label, portIndex: value.portIndex + 1 });
  }
  for (const label of labels) {
    if (!byLabel.has(label)) throw new Error(`Reference @${label} is missing. Add its image or remove the tag before generating.`);
  }
  return compilePromptForModel(prompt, [...byLabel.values()], ['masked-base', ...referenceUrls]).prompt;
}

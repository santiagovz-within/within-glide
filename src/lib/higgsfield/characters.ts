import 'server-only';
import { isClientId as isUuid } from '@/lib/flowClients';
import { canonicalizeGcsUrl } from '@/lib/utils/mediaUtils';
import { creditCost, recordCharge, submitBillable } from './billing';
import { importReference } from './media';
import { type CallTool, type Fields, HiggsfieldError, object } from './mcp';

export interface CharacterSource {
  sourceType: 'canvas' | 'chat';
  sourceId: string;
  nodeId: string | null;
}

export function characterSource(input: Fields): CharacterSource {
  const { sourceType, sourceId, nodeId } = input;
  if (!isUuid(sourceId) || (sourceType !== 'canvas' && sourceType !== 'chat')) {
    throw new HiggsfieldError('Select a saved canvas or Image & Video chat.');
  }
  if (sourceType === 'canvas') {
    if (typeof nodeId !== 'string' || !nodeId.trim() || nodeId.length > 255) {
      throw new HiggsfieldError('Select a saved character node.');
    }
    return { sourceType, sourceId: sourceId.toLowerCase(), nodeId };
  }
  if (nodeId != null) throw new HiggsfieldError('Chat training cannot target a canvas node.');
  return { sourceType, sourceId: sourceId.toLowerCase(), nodeId: null };
}

export function characterInput(input: unknown, userId: string) {
  const body = object(input);
  const { trainingId, photoUrls, confirmed } = body;
  if (confirmed !== true) throw new HiggsfieldError('Confirm photo permissions and the training charge first.');
  if (!isUuid(trainingId)) throw new HiggsfieldError('Invalid training ID.');
  const source = characterSource(body);
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 80 || [...name].some(letter => letter.charCodeAt(0) < 32)) {
    throw new HiggsfieldError('Choose a character name of 1–80 characters.');
  }
  if (!Array.isArray(photoUrls) || photoUrls.length < 5 || photoUrls.length > 20) {
    throw new HiggsfieldError('Select 5–20 photos of the same person.');
  }
  const photos = photoUrls.map(value => {
    if (typeof value !== 'string' || value.length > 16_000) throw new HiggsfieldError('Invalid training photo.');
    const ref = canonicalizeGcsUrl(value);
    if ((!ref.startsWith('gcs:' + userId + '/') && !ref.startsWith('gcs:refs/' + userId + '/'))
        || /[?#\\]/.test(ref) || ref.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new HiggsfieldError('Only photos from your own Glide uploads can be used for training.', 403);
    }
    return ref;
  });
  if (new Set(photos).size !== photos.length) throw new HiggsfieldError('Remove duplicate training photos.');
  return { ...source, trainingId: trainingId.toLowerCase(), name, photos };
}

export type CharacterInput = ReturnType<typeof characterInput>;

export interface CharacterResult {
  status: 'processing' | 'completed' | 'error';
  soul_id?: string;
  preview_url?: string;
  error_message?: string;
}

export const unknownTraining = 'Training could not be confirmed. Ask a Glide admin to check the shared Higgsfield workspace before retrying.';

function characterResult(response: Fields, expectedId?: string): CharacterResult {
  const data = object(response.data ?? response.result ?? response);
  const list = [data.characters, data.souls, data.items, response.data].find(Array.isArray);
  // Training can return a gallery with other workspace characters. Bind only
  // the newly trained identity, or the one explicitly requested for status.
  const target = expectedId ?? data.training_id ?? data.character_id;
  const match = target && list?.find(entry => (object(entry).soul_id ?? object(entry).id) === target);
  const item = object(data.character ?? data.soul ?? match ?? (list?.length === 1 ? list[0] : data));
  const returnedId = item.soul_id ?? item.character_id ?? item.id ?? data.soul_id ?? data.training_id;
  const id = returnedId ?? expectedId;
  const status = String(item.status ?? data.status ?? '').toLowerCase();
  if ((target && id !== target) || (item.type && item.type !== 'soul_2')) {
    throw new HiggsfieldError(unknownTraining, 502);
  }
  // An unscoped tool error (e.g. an expired session) says nothing about
  // the training job. Keep its reservation so a reconnect can resume it.
  if (expectedId && (!status || (status === 'error' && !returnedId))) {
    throw new HiggsfieldError('Higgsfield could not verify the character status. Please retry.', 502);
  }
  if (['failed', 'error', 'canceled', 'cancelled', 'rejected'].includes(status)) {
    return { status: 'error', error_message: 'Higgsfield could not train this character. Check your reference photos.' };
  }
  if (!isUuid(id)) throw new HiggsfieldError(unknownTraining, 502);
  const preview = item.preview_url ?? item.thumbnail_url ?? object(item.preview).url;
  // Never persist temporary signed credentials or untrusted image hosts.
  const previewUrl = typeof preview === 'string' && /^https:\/\/(?:(?:[\w-]+\.)*(?:higgsfield|higgs)\.ai|d2ol7oe51mr4n9\.cloudfront\.net)\/[^?#]+$/i.test(preview)
    ? preview : undefined;
  return {
    status: ['ready', 'completed', 'trained'].includes(status) ? 'completed' : 'processing',
    soul_id: id,
    ...(previewUrl && { preview_url: previewUrl }),
  };
}

export async function trainCharacter(call: CallTool, userId: string, input: CharacterInput) {
  const result = await submitBillable(call, userId, input.trainingId, 'character', 25, async () => {
    const images: string[] = [];
    for (let i = 0; i < input.photos.length; i += 3) {
      images.push(...await Promise.all(input.photos.slice(i, i + 3).map(ref => importReference(call, ref, 'image'))));
    }
    if (!images.every(isUuid) || new Set(images).size !== images.length) {
      throw new HiggsfieldError('Higgsfield could not confirm distinct training photos.', 422);
    }
    return { tool: 'show_characters', args: { action: 'train', type: 'soul_2', name: input.name, images } };
  });
  return characterResult(result);
}

export async function pollCharacter(call: CallTool, userId: string, trainingId: string, soulId: string) {
  // Supplying name or images can switch this tool to paid training mode.
  const data = await call('show_characters', { action: 'status', type: 'soul_2', soul_id: soulId });
  const result = characterResult(data, soulId);
  const credits = creditCost(data);
  if (credits !== undefined && result.status !== 'processing') await recordCharge(userId, trainingId, credits);
  return result;
}

import { createAdminClient } from '@/lib/supabase/server';
import { HiggsfieldAuthError } from './auth';
import { type CallTool, type Fields, HiggsfieldError, object } from './mcp';

type Gallery = 'soul' | 'genjutsu';

export function stylesFromResult(data: Fields, source: Gallery) {
  const page = object(data.data);
  const list = [data.items, data.presets, data.styles, data.results, page.items, page.presets, page.styles, data.data].find(Array.isArray);
  return (list ?? []).flatMap(entry => {
    const item = object(entry);
    const id = source === 'soul' ? item.id ?? item.style_id : item.preset_id ?? item.id;
    const name = item.name ?? item.title;
    const preview = item.thumbnail_url ?? item.preview_url ?? object(item.preview).url;
    if (typeof id !== 'string' || !/^[\w.:-]{1,200}$/.test(id) || typeof name !== 'string'
        || (source === 'genjutsu' && !id.startsWith('genjutsu-style:'))) return [];
    const previewUrl = typeof preview === 'string' && /^https:\/\/(?:[\w-]+\.)*(?:higgsfield|higgs)\.ai\//i.test(preview)
      ? preview : undefined;
    return [{ id, name, previewUrl }];
  });
}

export async function loadStyles(call: CallTool, source: Gallery) {
  const styles = new Map<string, ReturnType<typeof stylesFromResult>[number]>();
  let cursor: number | string | undefined;
  // Bound automatic browsing and stop on repeated cursors.
  for (let i = 0; i < 4; i++) {
    let result: Fields;
    try {
      result = await call('get_presets', {
        source, limit: 50, ...(source === 'genjutsu' ? { category: 'genjutsu-styles' } : {}),
        ...(cursor !== undefined && { cursor }),
      });
    } catch (error) {
      if (error instanceof HiggsfieldAuthError || !styles.size) throw error;
      // Retain usable presets if the provider fails partway through paging.
      break;
    }
    for (const item of stylesFromResult(result, source)) styles.set(item.id, item);
    const next = result.next_cursor ?? object(result.data).next_cursor;
    if (!next || (typeof next !== 'string' && typeof next !== 'number') || next === cursor) break;
    // Genjutsu expects a numeric offset. Preserve the provider's cursor type.
    cursor = next;
  }
  return Array.from(styles.values());
}

// The provider library contains every member's characters and the admin's
// private ones. Only Glide's server-owned training records establish ownership.
function completedCharacters(userId: string) {
  return createAdminClient().from('higgsfield_characters').select('soul_id, name')
    .eq('user_id', userId).eq('status', 'completed');
}

export async function loadSoulCharacters(userId: string) {
  const { data, error } = await completedCharacters(userId).order('created_at', { ascending: false });
  if (error) throw new HiggsfieldError('Could not load your saved characters.', 503);
  return (data ?? []).map(row => ({ id: row.soul_id, name: row.name }));
}

export async function requireOwnedCharacter(userId: string, soulId: string) {
  const { data, error } = await completedCharacters(userId).eq('soul_id', soulId).limit(1).maybeSingle();
  if (error) throw new HiggsfieldError('Could not verify your saved character.', 503);
  if (!data) throw new HiggsfieldError('Choose a character you trained in Glide.', 403);
}

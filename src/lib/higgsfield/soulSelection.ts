import type { useHiggsfieldOptions } from '@/lib/useHiggsfieldOptions';

type SoulSettings = { higgsfieldStyleId?: string; higgsfieldSoulId?: string };
type SoulCatalog = Pick<ReturnType<typeof useHiggsfieldOptions>, 'connected' | 'soulStyles' | 'soulCharacters'>;

/** A reference image temporarily replaces both saved choices. Never discard a missing choice on behalf of the user. */
export function getSoulSelection(enabled: boolean, catalog: SoulCatalog, settings: SoulSettings) {
  const active = enabled && catalog.connected;
  const styles = active ? catalog.soulStyles : [];
  const characters = active ? catalog.soulCharacters : [];
  const styleId = styles.find(style => style.id === settings.higgsfieldStyleId)?.id;
  const characterId = characters.find(character => character.id === settings.higgsfieldSoulId)?.id;
  const missing = active && settings.higgsfieldStyleId && !styleId
    ? { label: 'style', reset: { higgsfieldStyleId: undefined } }
    : active && settings.higgsfieldSoulId && !characterId
      ? { label: 'character', reset: { higgsfieldSoulId: undefined } }
      : undefined;
  return { styles, characters, styleId, characterId, missing };
}

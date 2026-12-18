import { higgsfieldConnection, HiggsfieldAuthError, requireHiggsfieldUser } from '@/lib/higgsfield/auth';
import { connectionError, withHiggsfield } from '@/lib/higgsfield/mcp';
import { getHiggsfieldUsage } from '@/lib/higgsfield/usage';
import { loadSoulCharacters, loadStyles } from '@/lib/higgsfield/catalog';

const empty = { connected: false, presets: [], soulStyles: [], soulCharacters: [] };
const headers = { 'Cache-Control': 'private, no-store' };

// Galleries are optional. Keep direct generation usable during a gallery
// outage, while ensuring an expired account always prompts for sign-in.
async function optional<T>(load: Promise<T[]>) {
  try { return await load; } catch (error) {
    if (error instanceof HiggsfieldAuthError) throw error;
    return [];
  }
}

export async function GET(request: Request) {
  let isAdmin: boolean | undefined;
  try {
    const userId = await requireHiggsfieldUser();
    const connection = await higgsfieldConnection(userId);
    isAdmin = connection.isAdmin;
    if (!connection.connected) return Response.json({ ...empty, isAdmin }, { headers });
    const model = new URL(request.url).searchParams.get('model');
    const [{ used, limit, remaining, unknown }, options] = await Promise.all([
      getHiggsfieldUsage(userId),
      withHiggsfield(userId, async call => {
        if (model === 'genjutsu') return { presets: await optional(loadStyles(call, 'genjutsu')) };
        const [soulStyles, soulCharacters] = await Promise.all([
          optional(loadStyles(call, 'soul')), optional(loadSoulCharacters(userId)),
        ]);
        return { soulStyles, soulCharacters };
      }),
    ]);
    return Response.json({ ...empty, ...options, connected: true, isAdmin, usage: { used, limit, remaining, unknown } }, { headers });
  } catch (error) {
    if (error instanceof HiggsfieldAuthError && error.status === 401) return Response.json({ ...empty, isAdmin }, { headers });
    return connectionError(error);
  }
}

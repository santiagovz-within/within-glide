import 'server-only';

import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { getGcsBucket } from '@/lib/gcs';

const run = promisify(execFile);
const MAX_BYTES = 40 * 1024 * 1024;
const MAX_SECONDS = 30 * 60;

export class NarrationAssemblyError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

/** Only pass generation IDs verified against the caller's saved narration takes. */
export async function assembleNarration(userId: string, ids: string[]) {
  const dir = await mkdtemp(join(tmpdir(), 'glide-narration-'));
  try {
    const signal = AbortSignal.timeout(120_000);
    const bucket = getGcsBucket();
    const files = ids.map((_, index) => `take-${index}.mp3`);
    let bytes = 0;
    for (const [index, id] of ids.entries()) {
      // Stream directly into private temporary files. The cap applies to actual
      // bytes received, even if the stored size is wrong or an object changes.
      const source = bucket.file(`${userId}/${id}.mp3`).createReadStream({ decompress: false });
      await pipeline(source, async function* limit(chunks) {
        for await (const chunk of chunks) {
          bytes += chunk.length;
          if (bytes > MAX_BYTES) throw new NarrationAssemblyError('The selected takes exceed 40 MB.', 413);
          yield chunk;
        }
      }, createWriteStream(join(dir, files[index]), { flags: 'wx' }), { signal });
    }

    // Decode each input as MP3 only. Re-encoding once gives the result one
    // seek table and removes the per-file headers and encoder padding at joins.
    const inputs = files.flatMap(file => ['-protocol_whitelist', 'file', '-threads', '1', '-f', 'mp3', '-i', file]);
    const filters = files.map((_, i) =>
      `[${i}:a:0]aformat=sample_rates=44100:channel_layouts=mono,asetpts=PTS-STARTPTS[a${i}]`);
    filters.push(files.map((_, i) => `[a${i}]`).join('') + `concat=n=${files.length}:v=0:a=1[out]`);
    const { stdout } = await run('ffmpeg', [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror', '-max_alloc', '16777216',
      '-filter_complex_threads', '1', '-nostats', '-progress', 'pipe:1', ...inputs,
      '-filter_complex', filters.join(';'), '-map', '[out]', '-map_metadata', '-1',
      // Decode one extra second to detect overlength instead of silently truncating.
      '-t', String(MAX_SECONDS + 1), '-threads', '1', '-c:a', 'libmp3lame', '-b:a', '128k', 'track.mp3',
    ], {
      cwd: dir, env: { PATH: process.env.PATH, NODE_ENV: process.env.NODE_ENV },
      signal, timeout: 90_000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024,
    });
    const micros = [...stdout.matchAll(/^out_time_us=(\d+)$/gm)].at(-1)?.[1];
    const duration = Number(micros) / 1_000_000;
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('No audio produced');
    if (duration > MAX_SECONDS) throw new NarrationAssemblyError('The selected takes exceed 30 minutes.', 413);
    return { audio: await readFile(join(dir, 'track.mp3')), duration };
  } catch (error) {
    if (error instanceof NarrationAssemblyError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new NarrationAssemblyError('FFmpeg is required on the Glide server to assemble narration.', 503);
    }
    throw new NarrationAssemblyError('Could not combine the saved takes. Check that each paragraph plays, then try again.', 502);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

import 'server-only';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getHiggsfieldSession, HIGGSFIELD_MCP_URL, HiggsfieldAuthError } from './auth';

export type Tool = 'get_presets' | 'show_characters' | 'media_import_url' | 'media_upload' | 'media_confirm'
  | 'estimate_image_cost' | 'estimate_video_cost' | 'generate_image' | 'generate_video' | 'execute_preset' | 'job_status';
export type Fields = Record<string, unknown>;
export type CallTool = (name: Tool, args: Fields) => Promise<Fields>;

export class HiggsfieldError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export function object(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}

function payload(value: unknown): Fields {
  if (Array.isArray(value)) return { items: value };
  const fields = object(value);
  // MCP tools can wrap a non-object return in a single "result" field.
  if (Object.keys(fields).length === 1 && 'result' in fields && typeof fields.result === 'object') {
    return Array.isArray(fields.result) ? { items: fields.result } : object(fields.result);
  }
  return fields;
}

export function toolData(result: { structuredContent?: unknown; content: unknown[]; isError?: boolean }) {
  const text = result.content.map(object).flatMap(item =>
    item.type === 'text' && typeof item.text === 'string' ? [item.text] : []);
  if (result.isError) {
    // Never include signed URLs, prompts, bearer tokens or raw tool responses in browser errors.
    const reason = text.join(' ') + JSON.stringify(result.structuredContent ?? {});
    if (/insufficient|out of credits|not enough credits/i.test(reason)) {
      throw new HiggsfieldError('This Higgsfield workspace has insufficient credits.', 402);
    }
    if (/rate limit|concurren/i.test(reason)) throw new HiggsfieldError('Higgsfield is busy. Try again shortly.', 429);
    if (/moderation|nsfw|content policy/i.test(reason)) throw new HiggsfieldError('Higgsfield declined this content.');
    throw new HiggsfieldError('Higgsfield rejected this request. Check the selected model, settings and inputs.', 422);
  }
  const structured = payload(result.structuredContent);
  if (Object.keys(structured).length) return structured;
  for (const part of text) {
    try {
      const parsed = payload(JSON.parse(part));
      if (Object.keys(parsed).length) return parsed;
    } catch { /* Some tools return a separate display message alongside JSON. */ }
  }
  throw new HiggsfieldError('Higgsfield returned an unexpected response. Ask a Glide admin to check Higgsfield Assets before retrying.', 502);
}

// Use the server's declared encoding before a paid call. Trying both encodings
// in succession could generate twice if a successful response were lost.
async function generationArguments(client: Client, name: Tool, args: Fields) {
  let cursor: string | undefined;
  for (let i = 0; i < 10; i++) {
    const page = await client.listTools({ cursor }, { timeout: 15_000 });
    const tool = page.tools.find(entry => entry.name === name);
    if (tool) {
      const params = object(tool.inputSchema.properties?.params);
      return params.type === 'string' ? { ...args, params: JSON.stringify(args.params) } : args;
    }
    if (!page.nextCursor || page.nextCursor === cursor) break;
    cursor = page.nextCursor;
  }
  throw new HiggsfieldError('This generation tool is unavailable in the connected Higgsfield workspace.', 422);
}

/** One transport per authenticated operation. Keep the transport scoped to one request under the shared grant. */
export async function withHiggsfield<T>(userId: string, run: (call: CallTool) => Promise<T>): Promise<T> {
  const { accessToken, connectionId } = await getHiggsfieldSession(userId);
  let token = accessToken;
  const transport = new StreamableHTTPClientTransport(new URL(HIGGSFIELD_MCP_URL), {
    fetch: async (url, init) => {
      if (new URL(url instanceof Request ? url.url : url).href !== HIGGSFIELD_MCP_URL) throw new Error('Unexpected MCP origin');
      const send = (bearer: string) => {
        const headers = new Headers(init?.headers);
        headers.set('Authorization', 'Bearer ' + bearer);
        return fetch(url, { ...init, headers, redirect: 'error', cache: 'no-store' });
      };
      const previous = token;
      const response = await send(previous);
      if (response.status !== 401) return response;
      await response.body?.cancel();
      // Only retry an explicit authentication rejection, never an ambiguous paid submission.
      token = (await getHiggsfieldSession(userId, previous, connectionId)).accessToken;
      const retry = await send(token);
      if (retry.status === 401) {
        await retry.body?.cancel();
        throw new HiggsfieldAuthError('Ask a Glide admin to reconnect Higgsfield.', 401);
      }
      return retry;
    },
  });
  const client = new Client({ name: 'WITHIN Glide', version: '1.0.0' });
  try {
    await client.connect(transport, { timeout: 15_000 });
    return await run(async (name, args) => {
      const inputs = 'params' in args
        ? await generationArguments(client, name, args) : args;
      const result = await client.callTool({ name, arguments: inputs }, undefined, { timeout: 60_000 });
      if ('toolResult' in result) return payload(result.toolResult);
      return toolData(result);
    });
  } finally {
    await client.close().catch(() => undefined);
  }
}

export function higgsfieldFailure(error: unknown) {
  if (error instanceof HiggsfieldAuthError || error instanceof HiggsfieldError) {
    return error;
  }
  return new HiggsfieldError('Higgsfield could not confirm the request. Ask a Glide admin to check Higgsfield Assets before retrying.', 502);
}

export function connectionError(error: unknown) {
  const failure = higgsfieldFailure(error);
  return Response.json({ error: failure.message }, { status: failure.status, headers: { 'Cache-Control': 'no-store' } });
}

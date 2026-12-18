import 'server-only';
import { Resolver } from 'node:dns/promises';
import type { IncomingMessage } from 'node:http';
import { get } from 'node:https';
import { BlockList, isIPv4, isIP } from 'node:net';
import type { Readable } from 'node:stream';

export class McpUploadError extends Error {
  constructor(message: string, public status = 400, public code = 'invalid_upload') {
    super(message);
    this.name = 'McpUploadError';
  }
}

export const MAX_MEDIA_BYTES = 200 * 1024 * 1024;
const blocked = new BlockList();
// Import over IPv4 only. Keep private, carrier, loopback, link-local, documentation,
// benchmarking, multicast and reserved destinations away from the server.
for (const subnet of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
]) {
  const [ip, prefix] = subnet.split('/');
  blocked.addSubnet(ip, Number(prefix));
}

function invalidLink() {
  return new McpUploadError('Use a public HTTPS file link or upload the file with prepare and complete.', 400, 'invalid_upload_url');
}

function checkedUrl(raw: string, base?: URL) {
  let url: URL;
  try { url = new URL(raw, base); } catch { throw invalidLink(); }
  const host = url.hostname;
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !host.includes('.')
    || isIP(host) || !/^[a-z0-9.-]+$/.test(host) || /\.(localhost|local|internal)\.?$/.test(host)) throw invalidLink();
  if (!base && host === 'drive.google.com') {
    const id = url.pathname.match(/^\/file\/d\/([A-Za-z0-9_-]+)(?:\/|$)/)?.[1]
      ?? (['/open', '/uc'].includes(url.pathname) ? url.searchParams.get('id') : null);
    if (!id || !/^[A-Za-z0-9_-]{8,256}$/.test(id)) {
      throw new McpUploadError('Provide a Google Drive file link. Folders and Google document links cannot be imported.');
    }
    const download = new URL('https://drive.usercontent.google.com/download');
    download.search = new URLSearchParams({ id, export: 'download', confirm: 't' }).toString();
    const key = url.searchParams.get('resourcekey');
    if (key) download.searchParams.set('resourcekey', key);
    return download;
  }
  return url;
}

export async function readUploadStream(stream: Readable, limit: number) {
  let size = 0;
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > limit) throw new McpUploadError('The file exceeds the upload size limit.', 413);
      chunks.push(chunk);
    }
    if (!size) throw new McpUploadError('The uploaded file is empty.');
    return Buffer.concat(chunks, size);
  } finally { stream.destroy(); }
}

async function requestFile(url: URL, signal: AbortSignal) {
  const addresses = await new Resolver({ timeout: 5000, tries: 1 }).resolve4(url.hostname);
  if (!addresses.length || addresses.some(ip => !isIPv4(ip) || blocked.check(ip))) throw invalidLink();
  // Pin the checked address on a fresh connection. Keep TLS and Host bound to
  // the original hostname. No cookies, bearer tokens or client headers travel.
  return new Promise<IncomingMessage>((resolve, reject) => {
    get(url, {
      signal, agent: false, family: 4,
      lookup: (_host, _options, callback) => callback(null, addresses[0], 4),
    }, resolve).once('error', reject);
  });
}

export async function downloadMcpLink(raw: string) {
  let url = checkedUrl(raw);
  const signal = AbortSignal.timeout(60_000);
  try {
    for (let redirects = 0; redirects <= 4; redirects++) {
      const response = await requestFile(url, signal);
      try {
        if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0) && response.headers.location) {
          url = checkedUrl(response.headers.location, url);
          continue;
        }
        if (response.statusCode !== 200 || response.headers['content-type']?.toLowerCase().startsWith('text/html')) {
          throw new McpUploadError('Link did not return a downloadable file. For private Drive files, use request_upload_link to choose a downloaded copy or transfer authorized bytes with prepare and complete.', 422, 'file_unavailable');
        }
        if (Number(response.headers['content-length']) > MAX_MEDIA_BYTES) throw new McpUploadError('Files cannot exceed 200 MiB.', 413);
        return await readUploadStream(response, MAX_MEDIA_BYTES);
      } finally { response.destroy(); }
    }
    throw invalidLink();
  } catch (error) {
    // Signed URLs and upstream error bodies may contain secrets.
    if (error instanceof McpUploadError) throw error;
    throw new McpUploadError('Could not download this file. Check the link or upload the file directly.', 422, 'file_unavailable');
  }
}

import { randomBytes } from 'node:crypto';
import { McpAuthError } from '@/lib/mcp/auth';
import { browserUser, escapeOAuthHtml, oauthPage } from '@/lib/mcp/oauthBrowser';
import { getMcpOrigin } from '@/lib/mcp/oauthConfig';
import { readOAuthForm, readUnique } from '@/lib/mcp/oauthValidation';
import { readUploadLink, verifyUploadOwner } from '@/lib/mcp/uploadPicker';
import { McpUploadError } from '@/lib/mcp/uploadSource';
import { uploadMcpMedia } from '@/lib/mcp/uploads';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Only the signed upload URL leaves this origin. The File goes directly to
// Cloud Storage, where the connector checks it before making the asset usable.
const pickerScript = `
const fileInput = document.querySelector('#file');
const submit = document.querySelector('#upload');
const status = document.querySelector('#status');
fileInput.addEventListener('change', () => {
  submit.disabled = !fileInput.files.length;
  status.textContent = '';
});
async function step(fields) {
  const response = await fetch(location.href, {
    method: 'POST', body: new URLSearchParams(fields), redirect: 'error',
  });
  const data = await response.json();
  if (!response.ok) { status.textContent = data.message; return null; }
  return data;
}
submit.addEventListener('click', async () => {
  const file = fileInput.files[0];
  if (!file || submit.disabled) return;
  submit.disabled = fileInput.disabled = true;
  let done = false;
  try {
    status.textContent = 'Preparing upload…';
    const contentType = file.type || ({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
      webp: 'image/webp', mp4: 'video/mp4', mov: 'video/quicktime' })[file.name.split('.').pop().toLowerCase()];
    if (!fileInput.accept.split(',').includes(contentType)) {
      status.textContent = 'Choose a JPEG, PNG, WebP, MP4 or MOV file.';
      return;
    }
    const maxMiB = contentType.startsWith('image/') ? 100 : 200;
    if (!file.size || file.size > maxMiB * 1024 * 1024) {
      status.textContent = 'Choose a nonempty file up to ' + maxMiB + ' MiB.';
      return;
    }
    const result = await step({ action: 'prepare', content_type: contentType, size_bytes: file.size });
    if (!result) return;
    if (result.status === 'ready') {
      status.textContent = 'This link already has a file. Return to Claude and say “done”, or ask for a new link to upload another file.';
    } else if (result.status === 'awaiting_upload') {
      status.textContent = 'Uploading ' + file.name + '…';
      const sent = await fetch(result.upload_url, {
        method: 'PUT', headers: { 'Content-Type': contentType }, body: file, credentials: 'omit',
        redirect: 'error', referrerPolicy: 'no-referrer',
      });
      if (!sent.ok) throw new Error();
      status.textContent = 'Verifying your file…';
      const completed = await step({ action: 'complete' });
      if (!completed) return;
      if (completed.status !== 'ready') throw new Error();
      status.textContent = 'File ready. Return to Claude and say “done” to continue.';
    } else throw new Error();
    done = true;
    submit.textContent = 'Uploaded';
  } catch {
    status.textContent = 'Upload interrupted. Retry with this file or ask Claude for a fresh link.';
  } finally {
    if (!done) submit.disabled = fileInput.disabled = false;
  }
});`;

function failure(error: unknown) {
  if (error instanceof McpAuthError || error instanceof McpUploadError) return { status: error.status, message: error.message };
  return { status: 503, message: 'Glide could not complete the upload. Please try again.' };
}

export async function GET(request: Request) {
  try {
    const link = readUploadLink(request);
    const browser = await browserUser(request);
    if (browser.redirect) return browser.redirect;
    verifyUploadOwner(browser.user.userId, link);
    const nonce = randomBytes(18).toString('base64');
    const response = oauthPage('Choose a file for Claude', `
      <p>Upload one file to <strong class="email">${escapeOAuthHtml(browser.user.email)}</strong> for your Glide conversation.</p>
      <p id="formats">JPEG, PNG or WebP up to 100 MiB and 8,192 pixels per side. MP4 or MOV up to 200 MiB.</p>
      <input type="file" id="file" aria-label="Photo or video" aria-describedby="formats" accept="image/jpeg,image/png,image/webp,video/mp4,video/quicktime" style="width:100%">
      <div class="actions"><button id="upload" type="button" class="primary" disabled>Upload file</button></div>
      <p role="status" id="status" class="email"></p>
      <noscript>Enable JavaScript to upload a file from this browser.</noscript>
      <script nonce="${nonce}">${pickerScript}</script>`);
    response.headers.set('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self' https://storage.googleapis.com; img-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`);
    return response;
  } catch (error) {
    const { status, message } = failure(error);
    return oauthPage('Could not open upload', `<p>${escapeOAuthHtml(message)}</p>`, status);
  }
}

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
export async function POST(request: Request) {
  try {
    if (request.headers.get('origin') !== getMcpOrigin()) throw new McpAuthError(403, 'access_denied', 'Use the original upload link from Claude.');
    const link = readUploadLink(request);
    const browser = await browserUser(request);
    if (browser.redirect) throw new McpAuthError(401, 'access_denied', 'Your Glide session expired. Reload this page and sign in.');
    verifyUploadOwner(browser.user.userId, link);
    const form = await readOAuthForm(request);
    const action = readUnique(form, 'action');
    if (!((action === 'complete' && form.size === 1) || (action === 'prepare' && form.size === 3))) {
      throw new McpAuthError(400, 'invalid_request', 'Invalid file transfer step.');
    }
    const result = await uploadMcpMedia(browser.user, {
      request_id: link.request_id, action,
      ...(action === 'prepare' ? { content_type: readUnique(form, 'content_type'), size_bytes: Number(readUnique(form, 'size_bytes')) } : {}),
    });
    return Response.json(result, { headers });
  } catch (error) {
    const { status, message } = failure(error);
    return Response.json({ message }, { status, headers });
  }
}

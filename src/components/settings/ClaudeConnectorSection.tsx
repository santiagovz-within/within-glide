'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';

export function ClaudeConnectorSection() {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const configuredOrigin = process.env.NEXT_PUBLIC_APP_URL?.replace(/\/+$/, '');
  const endpoint = configuredOrigin ? `${configuredOrigin}/api/mcp` : '/api/mcp';

  async function copyEndpoint() {
    try {
      await navigator.clipboard.writeText(new URL(endpoint, window.location.origin).href);
      setCopied(true);
      setError('');
    } catch {
      setError('Could not copy the address. Select and copy it below.');
    }
  }

  return (
    <section className="mb-8" aria-labelledby="claude-connector-heading">
      <h2 id="claude-connector-heading" className="text-sm font-semibold uppercase tracking-wider mb-4" style={{ color: 'var(--color-white-muted)' }}>
        Claude
      </h2>
      <div className="p-4 rounded-xl space-y-4" style={{ background: 'var(--color-bg-elevated)', border: 'var(--border-default)' }}>
        <div>
          <p className="text-sm font-medium" style={{ color: 'var(--color-white)' }}>Use Glide from Claude</p>
          <p className="text-xs mt-1 leading-relaxed" style={{ color: 'var(--color-white-muted)' }}>
            Create flows and edit images and videos from your Claude account. Connect with your WITHIN Google account to use your Glide content and generation budget.
          </p>
        </div>
        <ol className="list-decimal pl-4 space-y-2 text-xs leading-relaxed" style={{ color: 'var(--color-white-muted)' }}>
          <li>In Claude, open Settings → Connectors → Add custom connector.</li>
          <li>Paste the address below and choose OAuth sign-in.</li>
          <li>Choose your own OAuth client and enter <code style={{ color: 'var(--color-white)' }}>glide-claude</code> as the client ID. Leave the client secret empty.</li>
          <li>Connect and sign in with your approved WITHIN account. Enable Glide in the conversation where you want to use it.</li>
        </ol>
        <div className="flex items-center gap-2 rounded-lg p-3" style={{ background: 'var(--color-bg-surface)', border: 'var(--border-default)' }}>
          <code className="text-xs break-all flex-1 select-all" style={{ color: 'var(--color-white)' }}>{endpoint}</code>
          <button type="button" onClick={copyEndpoint} className="p-2 rounded-md hover:opacity-80" aria-label="Copy Glide connector address" style={{ color: 'var(--color-white-muted)' }}>
            {copied ? <Check size={15} /> : <Copy size={15} />}
          </button>
        </div>
        <p role="status" className="text-xs" style={{ color: error ? 'var(--color-error)' : 'var(--color-white-muted)' }}>
          {error || (copied ? 'Connector address copied.' : 'Image and video generation uses your existing Glide budget.')}
        </p>
        <div className="flex flex-wrap gap-4 text-xs">
          <Link href="/oauth/connections" className="underline underline-offset-4" style={{ color: 'var(--color-white)' }}>Manage connected access</Link>
          <a href="https://claude.ai/settings/connectors" target="_blank" rel="noreferrer" className="inline-flex gap-1 items-center underline underline-offset-4" style={{ color: 'var(--color-white)' }}>
            Open Claude connectors <ExternalLink size={12} />
          </a>
        </div>
      </div>
    </section>
  );
}

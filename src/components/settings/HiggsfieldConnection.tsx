'use client';

import { useEffect, useState } from 'react';
import { Link2, Loader2, RefreshCw, Save, Unlink } from 'lucide-react';
import type { HiggsfieldUsage as Usage } from '@/lib/higgsfield/usage';

type Connection = { configured: boolean; connected: boolean; isAdmin: boolean };
type Totals = Pick<Usage, 'reserved' | 'estimated' | 'unknown'>;

const credits = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });
const muted = { color: 'var(--color-white-muted)' };
const action = { background: 'var(--action-btn-bg)', color: 'var(--action-btn-color)' };
const field = { background: 'var(--color-bg-surface)', border: 'var(--border-default)', color: 'var(--color-white)' };
const button = 'inline-flex gap-1.5 items-center rounded-lg px-3 py-1.5 text-xs font-medium cursor-pointer disabled:opacity-40 disabled:cursor-default';

function breakdown(totals: Totals) {
  return [
    totals.reserved > 0 && credits.format(totals.reserved) + ' reserved',
    totals.estimated > 0 && credits.format(totals.estimated) + ' estimated',
    totals.unknown > 0 && totals.unknown + ' unpriced',
  ].filter(Boolean).join(' · ');
}

function DailyLimit({ usage, onSave }: { usage: Usage; onSave: (usage: Usage) => void }) {
  const [unlimited, setUnlimited] = useState(usage.limit === null);
  const [value, setValue] = useState(usage.limit?.toString() ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const limit = unlimited ? null : Number(value);
  const valid = limit === null || (/^\d+(\.\d{1,4})?$/.test(value) && limit <= 1_000_000_000);

  async function save() {
    if (saving || !valid || limit === usage.limit || !usage.isAdmin) return;
    setError('');
    setSaving(true);
    try {
      const response = await fetch('/api/higgsfield/usage', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ limit }),
      });
      const updated = await response.json();
      if (!response.ok) throw new Error(updated.error || 'Could not save the daily limit.');
      onSave(updated);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save the daily limit.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-2">
      <p className="text-xs font-medium">Daily limit per person</p>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Daily limit mode" disabled={saving} value={unlimited ? 'track' : 'cap'}
          onChange={event => { setUnlimited(event.target.value === 'track'); setError(''); }}
          className="rounded-lg px-2 py-1.5 text-xs" style={field}>
          <option value="track">Track only</option>
          <option value="cap">Set a limit</option>
        </select>
        {!unlimited && <input aria-label="Daily credits per person" type="text" inputMode="decimal" placeholder="Credits"
          value={value} disabled={saving} aria-invalid={!!value && !valid}
          onChange={event => { setValue(event.target.value); setError(''); }}
          onKeyDown={event => { if (event.key === 'Enter') void save(); }}
          className="min-w-20 w-24 flex-1 rounded-lg px-2.5 py-1.5 text-xs" style={field} />}
        <button type="button" className={button} style={action} onClick={save}
          disabled={saving || !valid || limit === usage.limit}>
          {saving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}Save
        </button>
      </div>
      <p className="text-xs leading-relaxed" style={muted}>
        {unlimited ? 'Track usage without a cap for all approved users.'
          : !valid && value ? 'Enter 0 to 1,000,000,000 credits with up to four decimal places.'
          : limit === 0 && value ? 'Saving zero pauses Higgsfield for everyone.'
          : 'Each approved user gets the same daily limit. Zero pauses Higgsfield for everyone.'}
      </p>
      {error && <p role="alert" className="text-xs" style={{ color: 'var(--color-error)' }}>{error}</p>}
    </div>
  );
}

function DailyUsage({ isAdmin }: { isAdmin: boolean }) {
  const [usage, setUsage] = useState<Usage>();
  const [error, setError] = useState(false);
  const [saved, setSaved] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(current => current + 1);

  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 3_000);
    return () => clearTimeout(timer);
  }, [saved]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    fetch('/api/higgsfield/usage', { cache: 'no-store', signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error();
        const current: Usage = await response.json();
        if (controller.signal.aborted) return;
        setUsage(current);
        setError(false);
        const delay = Date.parse(current.resetAt) - Date.now();
        if (delay > 0) timer = setTimeout(refresh, delay + 1_000);
      })
      .catch(() => { if (!controller.signal.aborted) setError(true); });
    window.addEventListener('focus', refresh);
    window.addEventListener('higgsfield:usage-changed', refresh);
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('higgsfield:usage-changed', refresh);
    };
  }, [revision]);

  if (error) return <p className="text-xs" role="status">Could not load usage. <button type="button" className="underline cursor-pointer" onClick={refresh}>Retry</button></p>;
  if (!usage) return <p className="text-xs" style={muted}>Loading usage…</p>;
  const admin = isAdmin && usage.isAdmin;
  const users = admin ? [...(usage.users ?? [])].sort((a, b) => b.used - a.used || a.name.localeCompare(b.name)) : [];
  const detail = breakdown(usage);
  return (
    <div className="space-y-4 pt-3" style={{ borderTop: 'var(--border-default)' }}>
      <div className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
          <span className="font-medium">Your usage today</span>
          <span className="tabular-nums">
            {credits.format(usage.used)}{usage.limit !== null && ' / ' + credits.format(usage.limit)} credits
            {usage.limit === null && ' · No cap'}
          </span>
        </div>
        {usage.limit !== null && usage.limit > 0 && (
          <div className="h-1 rounded-full overflow-hidden" style={{ background: 'var(--color-bg-hover)' }}>
            <div className="h-full rounded-full" style={{ background: 'var(--color-accent)', width: Math.min(100, usage.used / usage.limit * 100) + '%' }} />
          </div>
        )}
        {detail && <p className="text-xs" style={muted}>{detail}</p>}
        {usage.remaining === 0 && <p className="text-xs">
          {usage.limit === 0 ? 'An admin has paused Higgsfield.' : usage.unknown > 0
            ? 'New jobs are paused until costs are confirmed or the day resets.' : 'You’ve reached your daily limit.'}
        </p>}
        <p className="text-xs leading-relaxed" style={muted}>
          Resets at midnight in Mexico City.
          {(admin || usage.reserved > 0 || usage.estimated > 0) && ' Totals include reservations and estimates.'}
          {(admin || usage.unknown > 0) && ' Unpriced jobs are counted separately.'}
        </p>
      </div>
      {admin && <>
        <DailyLimit key={String(usage.limit)} usage={usage} onSave={next => {
          setUsage(next); setSaved(true); refresh();
        }} />
        {saved && <p role="status" className="text-xs" style={{ color: 'var(--color-success)' }}>Daily limit saved.</p>}
        {!!users.length && <details>
          <summary className="cursor-pointer text-xs font-medium">Team usage today ({users.length})</summary>
          <div className="mt-2 max-h-60 overflow-auto">
            <table className="w-full text-xs">
              <thead style={muted}><tr><th scope="col" className="text-left font-medium">User</th><th scope="col" className="text-right font-medium">Credits</th></tr></thead>
              <tbody>{users.map(user => (
                <tr key={user.userId} style={{ borderTop: 'var(--border-default)' }}>
                  <td className="py-2 pr-2 break-all">{user.name}<span className="block text-[11px]" style={muted}>{breakdown(user)}</span></td>
                  <td className="text-right align-top py-2 tabular-nums">{credits.format(user.used)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </details>}
      </>}
    </div>
  );
}

export function HiggsfieldConnection() {
  const [state, setState] = useState<Connection>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const status = new URLSearchParams(window.location.search).get('higgsfield');
    fetch('/api/higgsfield/connection', { signal: controller.signal, cache: 'no-store' })
      .then(async response => {
        if (!response.ok) throw new Error();
        const data: Connection = await response.json();
        if (controller.signal.aborted) return;
        setState(data);
        setMessage(data.isAdmin && status === 'denied' ? 'Connection canceled.'
          : data.isAdmin && status === 'error' ? 'Could not complete sign-in. Please try again.' : '');
      })
      .catch(() => { if (!controller.signal.aborted) setMessage('Could not check the shared connection.'); });
    return () => controller.abort();
  }, [attempt]);

  async function toggle() {
    if (busy || !state?.configured || !state.isAdmin) return;
    const operation = state.connected ? 'disconnect' : 'connect';
    if (state.connected && !confirm('Disconnect Higgsfield for all Glide users? Pending jobs may need the same workspace reconnected to retrieve results.')) return;
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/higgsfield/' + operation, { method: 'POST' });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Higgsfield is unavailable.');
      if (operation === 'connect') {
        window.location.assign(result.url);
        return;
      }
      setState({ ...state, connected: false });
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not update the connection.');
    }
    setBusy(false);
  }

  return (
    <section id="higgsfield" className="mb-8 scroll-mt-8">
      <h2 className="text-sm font-semibold uppercase tracking-wider mb-4" style={muted}>Higgsfield</h2>
      <div className="p-4 rounded-xl space-y-3" style={{ background: 'var(--color-bg-elevated)', border: 'var(--border-default)' }}>
        <div className="flex flex-wrap items-center gap-3">
          <Link2 size={18} className="shrink-0" />
          <div className="flex-1 min-w-fit">
            <p className="text-sm font-medium">Shared workspace</p>
            <p className="text-xs" style={muted}>{!state ? (message ? 'Unavailable' : 'Checking connection…')
              : state.connected ? 'Connected' : 'Disconnected'}</p>
          </div>
          {state?.configured && state.isAdmin && <button type="button" onClick={toggle} disabled={busy}
            className={button} style={state.connected ? field : action}>
            {busy ? <Loader2 size={13} className="animate-spin" /> : state.connected ? <Unlink size={13} /> : <Link2 size={13} />}
            {state.connected ? 'Disconnect' : 'Connect Higgsfield'}
          </button>}
        </div>
        {state && <p className="text-xs leading-relaxed" style={muted}>
          {state.isAdmin
            ? 'All approved Glide users can spend credits from this Higgsfield workspace. Personal sign-in credentials stay private.'
            : state.connected ? 'Each job uses credits from the shared Higgsfield workspace.' : 'A Glide admin manages this connection.'}
          {' '}Higgsfield keeps uploaded media and results in the shared workspace.
        </p>}
        {state?.isAdmin && !state.configured && <p className="text-xs" style={muted}>Finish the server setup to connect a workspace.</p>}
        {message && <p className="text-xs" role="status" style={{ color: 'var(--color-error)' }}>
          {message} {!state && <button type="button" className="inline-flex items-center gap-1 underline cursor-pointer"
            onClick={() => setAttempt(value => value + 1)}><RefreshCw size={12} />Retry</button>}
        </p>}
        {state && <DailyUsage isAdmin={state.isAdmin} />}
      </div>
    </section>
  );
}

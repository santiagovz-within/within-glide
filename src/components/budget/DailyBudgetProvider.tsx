'use client';
import Image from 'next/image';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, Clock, Info, LockKeyhole, Mail, Wallet, X } from 'lucide-react';
import { budgetMoney, type DailyBudget } from '@/lib/dailyBudget';
import { useDailyBudgetStore, type BudgetView } from '@/lib/stores/dailyBudgetStore';
import styles from './DailyBudget.module.css';

export function BudgetIndicator({ compact = false }: { compact?: boolean }) {
  const { budget, open } = useDailyBudgetStore();
  if (!budget) return null;
  return <button className={styles.indicator} title={`Today: ${budgetMoney(budget.spentUsd)} of ${budgetMoney(budget.limitUsd)} USD. Resets at midnight CDMX.`}
    onClick={() => open(budget.request?.status === 'pending' ? 'pending' : 'cap')}>
    {compact ? <Wallet size={16} /> : <><span>Today · {budgetMoney(budget.spentUsd)} / {budgetMoney(budget.limitUsd)}</span><small>{budget.capped ? 'Daily limit reached' : budget.request?.status === 'pending' ? 'Extension awaiting review' : 'Resets at midnight CDMX'}</small></>}
  </button>;
}

export function DailyBudgetProvider() {
  const { budget, view, setBudget, open } = useDailyBudgetStore();
  const dialog = useRef<HTMLDialogElement>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const dismissedCap = useRef('');
  const lastDecision = useRef('');
  const submitting = useRef(false);
  const requestSequence = useRef(0);
  const lifetime = useRef({ active: false });
  const refresh = useCallback(async () => {
    if (submitting.current) return;
    const sequence = ++requestSequence.current;
    try {
      const response = await fetch('/api/budget', { cache: 'no-store' });
      if (!response.ok) return;
      const next = await response.json() as DailyBudget;
      if (!lifetime.current.active || sequence !== requestSequence.current) return;
      const previous = useDailyBudgetStore.getState().budget;
      const currentView = useDailyBudgetStore.getState().view;
      setBudget(next);
      if (previous && previous.day !== next.day) { open(null); setReason(''); setError(''); dismissedCap.current = ''; return; }
      const decisionKey = next.request ? `${next.request.id}:${next.request.status}` : '';
      if (next.request && ['approved', 'denied'].includes(next.request.status) && decisionKey !== lastDecision.current) {
        lastDecision.current = decisionKey;
        if (previous?.request?.status === 'pending' && !next.capped) { open(next.request.status as BudgetView); return; }
        if (previous?.request?.status === 'pending' && next.request.status === 'denied') { open('denied'); return; }
      }
      if (['request','pending','approved','denied'].includes(currentView ?? '')) return;
      if (next.capped) {
        const key = `${next.day}:${next.limitUsd}`;
        if (dismissedCap.current !== key) open(next.request?.status === 'pending' ? 'pending' : 'cap');
      } else if (next.spentUsd >= 100 && !next.warningAcknowledged) open('warning');
      else if (currentView === 'warning') open(null);
    } catch { /* Provider routes still enforce the budget during status outages. */ }
  }, [open, setBudget]);
  useEffect(() => {
    const lifecycle = lifetime.current;
    lifecycle.active = true;
    let debounce: ReturnType<typeof setTimeout>;
    const schedule = () => { clearTimeout(debounce); debounce = setTimeout(() => { void refresh(); }, 750); };
    const visible = () => { if (document.visibilityState === 'visible') void refresh(); };
    const initial = setTimeout(() => { void refresh(); }, 0);
    const timer = setInterval(visible, 15_000);
    window.addEventListener('glide:budget-refresh', schedule);
    window.addEventListener('focus', visible);
    document.addEventListener('visibilitychange', visible);
    return () => { lifecycle.active = false; clearTimeout(initial); useDailyBudgetStore.setState({ budget: null, view: null }); clearInterval(timer); clearTimeout(debounce); window.removeEventListener('glide:budget-refresh', schedule); window.removeEventListener('focus', visible); document.removeEventListener('visibilitychange', visible); };
  }, [refresh]);
  useEffect(() => {
    if (view && budget) dialog.current?.showModal(); else dialog.current?.close();
  }, [view, budget]);
  const close = () => {
    if (busy || view === 'warning') return;
    if (budget) dismissedCap.current = `${budget.day}:${budget.limitUsd}`;
    setError(''); open(null);
  };
  async function submit(endpoint: string, payload: object, nextView: BudgetView) {
    if (submitting.current) return;
    submitting.current = true; requestSequence.current++;
    setBusy(true); setError('');
    try {
      const response = await fetch(`/api/budget/${endpoint}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Something went wrong. Please try again.');
      setBudget(result); open(nextView);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Please try again.'); }
    finally { submitting.current = false; setBusy(false); }
  }
  if (!budget) return null;
  const pendingOnly = !budget.capped && budget.reservedUsd > 0;
  const canRequest = budget.spentUsd + budget.reservedUsd >= 200;
  const primary = `${styles.button} ${styles.primary}`;
  const secondary = `${styles.button} ${styles.secondary}`;
  const remaining = Math.max(0, budget.limitUsd - budget.spentUsd);
  const spend = <div className={styles.spend}><div className={styles.spendTop}><span>Today’s spend</span><span><b>{budgetMoney(budget.spentUsd)}</b><small>USD</small></span></div>
    <div className={styles.progress}><i style={{ width: `${Math.min(100, budget.spentUsd / budget.limitUsd * 100)}%`, ...(budget.capped ? { background: 'var(--color-error)' } : {}) }} /></div>
    <div className={styles.spendBottom}><span>{budget.capped ? 'Daily budget used' : `${budgetMoney(remaining)} remaining`}</span><span>{budgetMoney(budget.limitUsd)} daily limit</span></div>
    {budget.reservedUsd > 0 && <p className={styles.helper}>{budgetMoney(budget.reservedUsd)} reserved for ongoing generations</p>}</div>;
  return <dialog ref={dialog} className={styles.dialog} aria-labelledby="budget-dialog-title" aria-describedby="budget-dialog-copy" onCancel={event => { event.preventDefault(); close(); }}>
    {view === 'warning' && <div className={styles.hero}><span className={styles.heroLabel}>A FRIENDLY<br />HEADS-UP</span><Image src="/budget/cowboy.webp" width={190} height={190} className={styles.cowboy} alt="A small dog wearing a red cowboy hat and blue boots" /><span className={styles.spark} aria-hidden>✦</span></div>}
    {view !== 'warning' && <button className={styles.close} onClick={close} disabled={busy} aria-label="Close dialog"><X size={16} /></button>}
    <div className={styles.content}>
      {view === 'warning' && <><h2 id="budget-dialog-title" className={styles.title}>Whoa, easy there, cowboy!</h2><p id="budget-dialog-copy" className={styles.copy}>You’ve spent <strong>$100+ USD</strong> on generations today. This is a heads-up, not your cap. Keep creating—just go easy on the reins.</p>{spend}<button className={`${primary} ${styles.full}`} disabled={busy} onClick={() => void submit('acknowledge', { day: budget.day }, null)}>{busy ? 'Saving…' : 'Accept & Continue'}<ArrowRight size={16} /></button><p className={styles.footnote}><Clock size={12} />Resets at midnight · Mexico City (CDMX)</p></>}
      {view === 'cap' && <><div className={styles.statusIcon}><LockKeyhole size={21} /></div><h2 id="budget-dialog-title" className={styles.title}>{budget.capped ? 'You’ve reached your daily limit' : pendingOnly ? 'Budget reserved for ongoing work' : 'Your daily budget'}</h2><p id="budget-dialog-copy" className={styles.copy}>{budget.capped ? <>You’ve used your <strong>{budgetMoney(budget.limitUsd)} USD</strong> budget for today. New generations are paused until your budget resets, unless an extension is approved.</> : pendingOnly ? 'Some of your budget is reserved while generations finish. If your next generation won’t fit, wait for those results or choose a less expensive option.' : 'Keep an eye on today’s generation spend. A new generation must fit within your available budget.'}</p>{spend}<div className={styles.info}><Clock size={14} /><p>Your budget resets at <strong>midnight in Mexico City (CDMX)</strong>. Your existing work is still available.</p></div><div className={styles.actions}><button className={secondary} onClick={close}>Close</button>{canRequest && <button className={primary} onClick={() => { setError(''); open(budget.request?.status === 'pending' ? 'pending' : 'request'); }}>{budget.request?.status === 'pending' ? 'View request' : 'Ask for extension'}<ArrowRight size={16} /></button>}</div></>}
      {view === 'request' && <><div className={`${styles.statusIcon} ${styles.blue}`}><Mail size={21} /></div><h2 id="budget-dialog-title" className={styles.title}>Need a little more room?</h2><p id="budget-dialog-copy" className={styles.copy}>Tell us what you’re working on and why you need more budget today. Your admin will review your request and decide how much to add.</p><form onSubmit={event => { event.preventDefault(); void submit('requests', { day: budget.day, reason }, 'pending'); }}><label className={styles.label} htmlFor="budget-reason">Reason for extension <small>Required</small></label><textarea id="budget-reason" className={`${styles.input} ${styles.textarea}`} required maxLength={1000} value={reason} disabled={busy} onChange={event => setReason(event.target.value)} placeholder="What are you working on, and why do you need more budget today?" /><div className={styles.helper}><span>A little context helps your admin decide.</span><span>{reason.length}/1,000</span></div><div className={styles.info}><Info size={14} /><p>We’ll email you when there’s a decision. Generations stay paused while your request is reviewed.</p></div><div className={styles.actions}><button type="button" className={secondary} disabled={busy} onClick={() => { setError(''); open('cap'); }}>Cancel</button><button type="submit" className={primary} disabled={busy || !reason.trim()}>{busy ? 'Sending…' : 'Send request'}<ArrowRight size={16} /></button></div></form></>}
      {view === 'pending' && <><div className={`${styles.statusIcon} ${styles.blue}`}><Mail size={21} /></div><h2 id="budget-dialog-title" className={styles.title}>Request sent</h2><p id="budget-dialog-copy" className={styles.copy}>Your budget extension request is with your admin. We’ll email you once it’s <strong>approved or denied</strong>.</p><div className={styles.summary}><div><span>Status</span><b>Awaiting review</b></div><div><span>Today’s spend</span><b>{budgetMoney(budget.spentUsd)} USD</b></div><div><span>Generation</span><b>{budget.remainingUsd <= 0 ? 'Paused' : 'Within available budget'}</b></div></div><p className={`${styles.copy} mt-4`}>You can still browse, download, and organize your existing work.</p><button className={`${primary} ${styles.full} mt-6`} onClick={close}>Got it</button></>}
      {view === 'approved' && <><div className={`${styles.statusIcon} ${styles.green}`}><Check size={21} /></div><h2 id="budget-dialog-title" className={styles.title}>Budget extended. You’re good to go.</h2><p id="budget-dialog-copy" className={styles.copy}>Your admin approved an extra <strong>{budgetMoney(Number(budget.request?.additional_usd ?? 0))} USD</strong> for today. You can generate again.</p><div className={styles.summary}><div><span>New daily limit</span><b>{budgetMoney(budget.limitUsd)} USD</b></div><div><span>Available to spend</span><b>{budgetMoney(budget.remainingUsd)} USD</b></div></div><button className={`${primary} ${styles.full} mt-6`} onClick={close}>Continue creating<ArrowRight size={16} /></button><p className={styles.footnote}><Clock size={12} />Extra budget expires at midnight · CDMX</p></>}
      {view === 'denied' && <><div className={styles.statusIcon}><LockKeyhole size={21} /></div><h2 id="budget-dialog-title" className={styles.title}>Extension not approved</h2><p id="budget-dialog-copy" className={styles.copy}>Your request for more budget today was declined. New generations remain paused until <strong>midnight in Mexico City (CDMX)</strong>.</p><div className={styles.info}><Info size={14} /><p>Your existing work is still available. Your regular <strong>$200 USD daily budget</strong> resets tomorrow.</p></div><button className={`${primary} ${styles.full} mt-6`} onClick={close}>Got it</button></>}
      {error && <p role="alert" className={styles.error}>{error}</p>}
    </div>
  </dialog>;
}

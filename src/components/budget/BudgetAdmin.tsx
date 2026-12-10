'use client';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, RefreshCw } from 'lucide-react';
import { approvedBudgetAmount, budgetDay, budgetMoney, type BudgetRequest, type DailyBudget } from '@/lib/dailyBudget';
import styles from './DailyBudget.module.css';

export function BudgetRequestList() {
  const [requests, setRequests] = useState<BudgetRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/admin/budget-requests', { cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setRequests(data.requests); setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not load requests.'); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { const initial = setTimeout(() => { void load(); }, 0); const timer = setInterval(() => { void load(); }, 30_000); return () => { clearTimeout(initial); clearInterval(timer); }; }, [load]);
  const today = budgetDay();
  return <div className="p-8 overflow-auto h-full"><div className="flex items-center justify-between mb-2"><h1 className="text-2xl font-semibold">Budget requests</h1><button className={`${styles.button} ${styles.secondary}`} onClick={() => void load()}><RefreshCw size={14} />Refresh</button></div><p className={`${styles.copy} mb-6`}>Review daily budget extensions. Approved amounts expire at midnight in Mexico City (CDMX).</p>{error && <p role="alert" className={styles.error}>{error}</p>}{loading ? <p className={styles.copy}>Loading requests…</p> : !requests.length ? <p className={styles.copy}>No budget requests yet.</p> : <div className="overflow-x-auto rounded-xl" style={{ border: 'var(--border-default)' }}><table className="w-full text-sm text-left"><thead style={{ background: 'var(--color-bg-elevated)', color: 'var(--color-white-muted)' }}><tr>{['User','Budget day · CDMX','Status','Extra budget',''].map((label, i) => <th key={i} className="p-4 font-medium">{label}</th>)}</tr></thead><tbody>{requests.map(request => <tr key={request.id} style={{ borderTop: 'var(--border-default)' }}><td className="p-4">{request.display_name || request.email}<small className="block mt-1" style={{ color: 'var(--color-white-muted)' }}>{request.email}</small></td><td className="p-4 whitespace-nowrap">{request.budget_day}</td><td className="p-4 capitalize">{request.status === 'pending' && request.budget_day !== today ? 'expired' : request.status}</td><td className="p-4">{request.additional_usd ? `${budgetMoney(Number(request.additional_usd))} USD` : '—'}</td><td className="p-4"><Link className="underline" href={`/dashboard/admin/budget-requests/${request.id}`}>Review</Link></td></tr>)}</tbody></table></div>}</div>;
}
export function BudgetRequestReview({ id }: { id: string }) {
  const [request, setRequest] = useState<BudgetRequest | null>(null);
  const [budget, setBudget] = useState<DailyBudget | null>(null);
  const [amount, setAmount] = useState('50');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const submitting = useRef(false);
  const load = useCallback(async () => {
    try {
      const response = await fetch(`/api/admin/budget-requests/${id}`, { cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setRequest(data.request); setBudget(data.budget); setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not load request.'); }
    finally { setLoading(false); }
  }, [id]);
  useEffect(() => { const timer = setTimeout(() => { void load(); }, 0); return () => clearTimeout(timer); }, [load]);
  async function decide(decision: 'approved' | 'denied') {
    if (submitting.current) return;
    submitting.current = true; setSaving(true); setError('');
    try {
      const response = await fetch(`/api/admin/budget-requests/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision, amount: Number(amount) }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      setRequest(result.request); setBudget(result.budget);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not save decision.'); }
    finally { submitting.current = false; setSaving(false); }
  }
  const expired = request && (request.status === 'expired' || request.budget_day !== budget?.day);
  const pending = request?.status === 'pending' && !expired;
  const validAmount = approvedBudgetAmount(Number(amount));
  return <div className="h-full overflow-auto p-6"><Link href="/dashboard/admin/budget-requests" className="inline-flex items-center gap-2 text-xs mb-8" style={{ color: 'var(--color-white-muted)' }}><ArrowLeft size={14} />All budget requests</Link><div className="flex justify-center"><section className={styles.review}><div className={styles.content}>
    {loading ? <p className={styles.copy}>Loading request…</p> : request && budget ? <><p className={styles.eyebrow}>Admin · Budget request</p><h1 className={styles.title}>{pending ? 'Review budget extension' : expired ? 'This request has expired' : request.status === 'approved' ? 'Budget extension approved' : 'Budget extension denied'}</h1><p className={styles.copy}>{pending ? <>This user has reached their daily budget.<br />{request.budget_day} · Mexico City (CDMX)</> : expired ? 'This request belongs to a previous budget day. Approving it cannot add credits to today’s budget.' : 'The decision has been saved. The user will receive an email.'}</p><div className={styles.person}><strong>{request.display_name || request.email}</strong><small>{request.email}</small></div><blockquote className={styles.quote}>“{request.reason}”</blockquote>{pending ? <><label className={styles.label} htmlFor="budget-extra">Additional budget <small>USD · Today only</small></label><input id="budget-extra" className={styles.input} type="number" min="0.01" max="100000" step="0.01" value={amount} onChange={event => setAmount(event.target.value)} disabled={saving} /><div className={styles.summary}><div><span>Today’s spend</span><b>{budgetMoney(budget.spentUsd)} USD</b></div><div><span>Current daily limit</span><b>{budgetMoney(budget.limitUsd)} USD</b></div><div><span>New daily limit</span><b>{validAmount ? `${budgetMoney(budget.limitUsd + validAmount)} USD` : '—'}</b></div></div><p className={styles.helper}>Extra budget expires at midnight in CDMX. The user receives your decision by email.</p><div className={styles.actions}><button className={`${styles.button} ${styles.danger}`} disabled={saving} onClick={() => void decide('denied')}>Deny request</button><button className={`${styles.button} ${styles.primary}`} disabled={saving || !validAmount} onClick={() => void decide('approved')}>{saving ? 'Saving…' : `Approve +${budgetMoney(validAmount ?? 0)}`}</button></div></> : request.status === 'approved' && <div className={styles.info}><Check size={16} /><p>{budgetMoney(Number(request.additional_usd))} USD approved for {request.budget_day}.</p></div>}</> : null}
    {error && <><p role="alert" className={styles.error}>{error}</p>{!request && <button className={`${styles.button} ${styles.secondary} mt-4`} onClick={() => void load()}>Try again</button>}</>}
  </div></section></div></div>;
}

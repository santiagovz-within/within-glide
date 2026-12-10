import 'server-only';
import { createAdminClient } from '@/lib/supabase/server';
import { getAdminEmails, getAppUrl } from '@/lib/access-requests';
import { sendEmail, escapeHtml } from '@/lib/email';
import { budgetMoney, type BudgetRequest } from '@/lib/dailyBudget';

export function renderBudgetEmail(request: BudgetRequest, kind: 'request' | 'decision', appUrl: string, limitUsd: number) {
  const admin = kind === 'request';
  const approved = request.status === 'approved';
  const who = request.display_name || request.email;
  const headline = admin ? 'A little more budget?' : approved ? 'More room to create.' : 'Your extension wasn’t approved.';
  const subject = admin ? `Budget extension request: ${who}` : approved ? 'Your Glide budget has been extended' : 'Update on your Glide budget request';
  const content = admin
    ? `${who} (${request.email}) has reached their daily budget and is asking for an extension.\n\nReason: ${request.reason}`
    : approved
      ? `Hi ${who},\n\nYour budget extension was approved. ${budgetMoney(Number(request.additional_usd))} USD has been added for ${request.budget_day}. Your daily limit is now ${budgetMoney(limitUsd)} USD. You can generate again.`
      : `Hi ${who},\n\nYour request for additional budget for ${request.budget_day} was declined. New generations remain paused until midnight in Mexico City (CDMX). You can still browse, download, and organize your existing work.`;
  const expiry = `Budget day: ${request.budget_day} (America/Mexico_City). Extra budget expires at the end of this day, at midnight CDMX. Your regular $200 USD daily budget resets then.`;
  const url = `${appUrl}${admin ? `/dashboard/admin/budget-requests/${request.id}` : '/dashboard'}`;
  const label = admin ? 'Review request' : 'Open Glide';
  return { subject, text: `${headline}\n\n${content}\n\n${expiry}\n\n${label}: ${url}`,
    html: `<!doctype html><html><body style="margin:0;background:#0f0f10;color:#fff;font-family:Arial,sans-serif;padding:32px 16px"><div style="max-width:480px;margin:auto;background:#1c1c1d;border:1px solid #363637;border-radius:16px;padding:32px"><p style="font-size:11px;letter-spacing:1px;color:#3b9eff">WITHIN GLIDE</p><h1 style="font-size:23px;line-height:1.3">${escapeHtml(headline)}</h1><p style="font-size:14px;line-height:1.8;color:#b3b3b3;white-space:pre-wrap">${escapeHtml(content)}</p><p style="font-size:12px;line-height:1.7;color:#a3a3a3">${escapeHtml(expiry)}</p><a href="${escapeHtml(url)}" style="display:block;text-align:center;margin-top:24px;padding:13px 20px;border-radius:8px;background:#fff;color:#000;text-decoration:none;font-size:14px;font-weight:600">${label}</a>${admin ? '<p style="font-size:11px;color:#a3a3a3;margin-top:20px">Sign in as an admin to approve an extra amount or deny this request.</p>' : ''}</div></body></html>` };
}
/** Durable outbox. Concurrent page visits claim distinct messages; failures retry
 * with backoff. SMTP is at-least-once if delivery succeeds but its receipt is lost. */
export async function deliverBudgetEmails(userId?: string): Promise<void> {
  const db = createAdminClient();
  const { data: messages, error } = await db.rpc('glide_claim_budget_mail', { p_user: userId ?? null });
  if (error) { console.error('[budget/email] Could not claim notifications:', error.message); return; }
  for (const message of messages ?? []) {
    try {
      const { data: request, error: lookupError } = await db.from('budget_extension_requests').select('*').eq('id', message.request_id).single();
      if (lookupError || !request) throw new Error('Could not load request');
      const appUrl = getAppUrl();
      if (!appUrl || !/^https?:\/\//.test(appUrl)) throw new Error('NEXT_PUBLIC_APP_URL is not configured');
      const { data: approved } = await db.from('budget_extension_requests').select('additional_usd')
        .eq('user_id', request.user_id).eq('budget_day', request.budget_day).eq('status', 'approved');
      const limitUsd = 200 + (approved ?? []).reduce((sum, row) => sum + Number(row.additional_usd), 0);
      const recipients = message.kind === 'request' ? await getAdminEmails(db) : [request.email];
      const result = await sendEmail({ to: recipients, ...renderBudgetEmail(request, message.kind, appUrl, limitUsd),
        ...(message.kind === 'request' ? { replyTo: request.email } : {}) });
      if (!result.ok) throw new Error(result.error);
      const { error: saved } = await db.from('budget_email_outbox').update({ sent_at: new Date().toISOString(), leased_until: null, last_error: null }).eq('id', message.id);
      if (saved) console.error('[budget/email] Could not save delivery receipt', message.id);
    } catch (error) {
      console.error('[budget/email] Notification will retry:', message.id);
      await db.from('budget_email_outbox').update({ last_error: error instanceof Error ? error.message : 'Email delivery failed',
        leased_until: new Date(Date.now() + Math.min(60 * 60_000, 30_000 * 2 ** Math.min(message.attempts, 7))).toISOString() }).eq('id', message.id);
    }
  }
}

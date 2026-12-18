import Link from 'next/link';
import { ArrowUpRight, Coins } from 'lucide-react';
import type { HiggsfieldDailyCredits } from '@/lib/useHiggsfieldOptions';

interface ConnectionOptions {
  loading: boolean;
  connected: boolean;
  isAdmin: boolean;
  usage?: HiggsfieldDailyCredits;
  error: string | null;
  retry: () => void;
}

const credits = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });

function usageLabel(usage?: HiggsfieldDailyCredits) {
  if (!usage) return 'Shared Higgsfield credits';
  const { limit, used, unknown } = usage;
  if (limit === 0) return 'Higgsfield paused by admin';
  if (limit !== null && unknown) return 'Higgsfield paused · awaiting cost';
  const amount = credits.format(used) + (limit === null ? '' : ' / ' + credits.format(limit));
  return `Shared Higgsfield · ${amount} credits today${unknown ? ' + ' + unknown + ' unpriced' : ''}`;
}

/** The shared workspace pays in Higgsfield credits, separate from Fal pricing. */
export function HiggsfieldCredits({ options, gcsOnly, missingSelection }: {
  options: ConnectionOptions;
  gcsOnly?: boolean;
  missingSelection?: { label: string; clear: () => void };
}) {
  return (
    <div role="status" className="nodrag flex flex-wrap items-center gap-1 text-[11px] leading-4 opacity-70 hover:opacity-100 focus-within:opacity-100">
      {gcsOnly ? 'Higgsfield saves inputs outside GCS, so it’s unavailable in GCS-only flows.'
        : options.loading ? 'Checking Higgsfield…' : options.error ? (
        <>
          <span>{options.error}</span>
          <button type="button" className="cursor-pointer underline underline-offset-2" onClick={options.retry}>Retry</button>
        </>
      ) : !options.connected ? (
        <Link href="/dashboard/settings#higgsfield" target="_blank" rel="noopener noreferrer"
          className="inline-flex items-center gap-1 underline underline-offset-2">
          {options.isAdmin ? 'Connect shared Higgsfield in Settings' : 'Higgsfield offline · Contact a Glide admin'}
          <ArrowUpRight size={12} aria-hidden />
        </Link>
      ) : missingSelection ? (
        <>
          <span>The selected Soul {missingSelection.label} is unavailable.</span>
          <button type="button" className="cursor-pointer underline underline-offset-2" onClick={options.retry}>Retry</button>
          or
          <button type="button" className="cursor-pointer underline underline-offset-2" onClick={missingSelection.clear}>clear the {missingSelection.label}</button>
        </>
      ) : (
        <Link href="/dashboard/settings#higgsfield" target="_blank" rel="noopener noreferrer"
          title="The shared Higgsfield workspace keeps inputs and results. View your daily usage in Settings."
          className="inline-flex items-center gap-1 hover:underline underline-offset-2">
          <Coins size={12} className="shrink-0" aria-hidden />{usageLabel(options.usage)}
          <ArrowUpRight size={12} className="shrink-0" aria-hidden />
        </Link>
      )}
    </div>
  );
}

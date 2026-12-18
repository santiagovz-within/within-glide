'use client';

import { AlertCircle, Check } from 'lucide-react';
import { cn } from '@/lib/utils/cn';
import glassStyles from './ImageGenerationGlass.module.css';

/** A saved error may belong to a different provider than the currently selected model. */
export function GenerationFailureOverlay({
  message,
  requestId,
}: {
  message?: string;
  requestId?: string;
}) {
  return (
    <div
      className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 px-3 py-3 text-center nodrag nowheel"
      style={{ background: '#151516', overflowY: 'auto' }}
    >
      <div className="flex items-center gap-1.5" style={{ color: 'var(--color-error)' }}>
        <AlertCircle size={11} className="shrink-0" />
        <span className="text-xs font-semibold">Generation failed</span>
      </div>
      <p
        className="text-xs leading-snug"
        style={{ color: 'rgba(255,255,255,0.6)', fontSize: 10, wordBreak: 'break-word' }}
      >
        {message ?? 'The provider did not report a reason for this failure.'}
      </p>
      {requestId && (
        <p
          className="select-text"
          style={{ color: 'var(--color-white-subtle)', fontSize: 9, wordBreak: 'break-all' }}
          title="Include this ID when reporting a problem with the generation"
        >
          Request ID {requestId}
        </p>
      )}
    </div>
  );
}

/**
 * Regenerating with the same inputs just reproduces the same rejection, so the
 * Generate button stays disabled until the user confirms they changed something.
 */
export function RegenerateGate({ onChangesApplied, disabled }: { onChangesApplied: () => void; disabled?: boolean }) {
  return (
    <div className={glassStyles.rowBetween} style={{ paddingInline: 2 }}>
      <span className={glassStyles.microLabel}>
        Make changes before regenerating
      </span>
      <button
        onClick={onChangesApplied}
        disabled={disabled}
        className={cn(
          glassStyles.glassSurface,
          glassStyles.chip,
          glassStyles.chipAuto,
          'nodrag transition-opacity hover:opacity-80 active:opacity-60 disabled:opacity-40',
        )}
      >
        <span className={cn(glassStyles.glassContent, glassStyles.buttonContent)}>
          <Check size={10} />
          Changes applied
        </span>
      </button>
    </div>
  );
}

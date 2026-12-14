'use client';

import type { CSSProperties } from 'react';
import type { ImageUploadProgress } from '@/lib/utils/imageUploadProgress';
import styles from './UploadProgress.module.css';

const labels: Record<ImageUploadProgress['stage'], string> = {
  validating: 'Checking image…',
  uploading: 'Uploading image…',
  queued: 'Waiting to optimize…',
  optimizing: 'Optimizing image losslessly…',
  saving: 'Saving image…',
  previews: 'Preparing previews…',
  complete: 'Image ready',
};

export function UploadProgress({ progress, label, color = 'var(--color-accent)' }: {
  progress: ImageUploadProgress;
  label?: string;
  color?: string;
}) {
  const percent = progress.stage === 'complete' ? 100
    : progress.stage === 'uploading' && typeof progress.percent === 'number' && Number.isFinite(progress.percent)
      ? Math.min(100, Math.max(0, Math.round(progress.percent))) : undefined;
  const status = progress.stage === 'queued' && progress.queuePosition
    ? `${labels.queued} Position ${progress.queuePosition}` : labels[progress.stage];
  return <div className={styles.root} style={{ '--upload-progress-color': color } as CSSProperties}>
    {label && <p className={styles.filename} title={label}>{label}</p>}
    <div className={styles.caption}>
      <span role="status" aria-live="polite">{status}</span>
      {percent !== undefined && <span className={styles.percent}>{percent}%</span>}
    </div>
    <div className={styles.track} role="progressbar" aria-label={label ? `${label}: ${status}` : status}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={percent === undefined || progress.stage === 'complete' ? status : `${percent}% uploaded`}>
      <div className={percent === undefined ? styles.indeterminate : styles.fill}
        style={percent === undefined ? undefined : { width: `${percent}%` }} />
    </div>
  </div>;
}

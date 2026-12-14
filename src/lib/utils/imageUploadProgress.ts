/** Shared browser/server upload states. Percent is measured transfer progress,
 * not an estimate of how long image processing will take. */
export type ImageUploadStage = 'validating' | 'uploading' | 'queued' | 'optimizing' | 'saving' | 'previews' | 'complete';

export interface ImageUploadProgress {
  stage: ImageUploadStage;
  percent?: number;
  /** 1 means next in line. Present only while waiting for a processing slot. */
  queuePosition?: number;
}

export type ImageUploadProgressCallback = (progress: ImageUploadProgress) => void;

export type ImageUploadEvent =
  | ({ type: 'progress' } & ImageUploadProgress)
  | { type: 'complete'; ref: string; readUrl: string }
  | { type: 'error'; error: string; status: number }
  | { type: 'heartbeat' };

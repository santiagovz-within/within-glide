import 'server-only';
import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { McpFlowError } from './flowSchema';
import { MCP_QA_PAGE_SIZE } from './vision';

const check = z.enum(['pass', 'fail', 'uncertain', 'not_applicable']);
export const RecordImageReviewInputSchema = z.object({
  job_id: z.string().uuid(),
  decision: z.enum(['approve', 'reject', 'needs_review']),
  product: check.describe('Product geometry, brand, packaging and colors compared to the real references.'),
  aesthetics: check.describe('Brief, framing, lighting, shadows and visual artifacts.'),
  characters: check.describe('Faces, hands, anatomy and consistency. Use not_applicable if there are no characters.'),
  text: check.describe('Spelling, lettering, logos and legibility. Zoom in if needed.'),
  notes: z.string().trim().min(3).max(2000).describe('Visible evidence and locations of defects or uncertainty.'),
  receipts: z.array(z.string().length(43)).max(16).optional().describe('For approval, include review_receipt from every default inspect_images page.'),
}).strict();
export type ImageReview = Omit<z.infer<typeof RecordImageReviewInputSchema>, 'job_id' | 'receipts'>;

// A receipt shows the connector supplied this job's real pixels to the session.
// Claude is responsible for the judgment. A crop or custom comparison cannot
// substitute for seeing all of the original reference pages.
export function reviewReceipt(userId: string, jobId: string, offset: number) {
  const key = process.env.MCP_JOB_RUNNER_SECRET;
  if (!key || key.length < 32) throw new McpFlowError('Image review is temporarily unavailable.', 503);
  return createHmac('sha256', key).update(`glide:mcp:inspect:v1:${userId}:${jobId}:${offset}`).digest('base64url');
}

export function validateImageReview(userId: string, raw: unknown, referenceCount: number, hasProductRefs: boolean) {
  const { job_id, receipts, ...review } = RecordImageReviewInputSchema.parse(raw);
  if (review.decision === 'approve') {
    const checks = [review.product, review.aesthetics, review.characters, review.text];
    if (checks.includes('fail') || checks.includes('uncertain') || review.aesthetics !== 'pass'
      || (hasProductRefs && review.product !== 'pass') || (!referenceCount && review.product === 'pass')) {
      throw new McpFlowError('Approval requires verified checks. Reject a failed result or use needs_review when uncertain.');
    }
    for (let offset = 0; offset < Math.max(referenceCount, 1); offset += MCP_QA_PAGE_SIZE) {
      if (!receipts?.includes(reviewReceipt(userId, job_id, offset))) {
        throw new McpFlowError(`Inspect the original references with inspect_images(job_id, reference_offset: ${offset}) and include all review receipts before approval.`, 409, 'inspection_required');
      }
    }
  }
  return review;
}

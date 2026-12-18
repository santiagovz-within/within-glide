import { higgsfieldAuthFailure, higgsfieldClientMetadata } from '@/lib/higgsfield/auth';

// Public by design. The authorization server fetches this exact URL as the client ID.
export function GET() {
  try {
    return Response.json(higgsfieldClientMetadata());
  } catch (error) {
    return higgsfieldAuthFailure(error);
  }
}

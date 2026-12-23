import { NextRequest, NextResponse } from 'next/server';
import type { MaskCompositeSource } from '@/lib/maskGenerationServer';
import { createClient } from '@/lib/supabase/server';
import { ApiError, fal } from '@fal-ai/client';
import { musicFileType } from '@/lib/api/music';
import { uploadToGCS } from '@/lib/gcs';
import { getSignedReadUrl, isGcsRef, signGcsRef } from '@/lib/gcs';
import { uploadMediaToGCS } from '@/lib/mediaDerivatives';
import { describeFalError, isTerminalFalError } from '@/lib/falErrors';
import { failGeneration } from '@/lib/generationFailures';
import { expireUnverifiedGeneration, isHiggsfieldPoll, rememberActiveGeneration } from '@/lib/falRecovery';
import { saveVideoResultParameters, videoGenerationMetadata } from '@/lib/seedanceDraft';
import { NANO_BANANA_SVG_ENDPOINT } from '@/lib/imageOutputFormats';
import { LAYERIZE_ENDPOINT, LEGACY_LAYERIZE_ENDPOINT } from '@/lib/layerize';
import {
  fetchFalQueueResult,
  getFalBillingColumns,
  mergeFalBillingParameters,
  persistFalBillingBestEffort,
} from '@/lib/falResult';

fal.config({ credentials: process.env.FAL_KEY });

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ requestId: string }> }
) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { requestId } = await params;
    let mediaType = request.nextUrl.searchParams.get('mediaType') === 'audio'
      ? 'audio' : request.nextUrl.searchParams.get('mediaType') === 'image'
      ? 'image'
      : 'video';

    // The endpoint must match whatever was used to submit the job.
    // The client passes it as a query param so we don't have to hardcode a model.
    const requestedEndpoint = request.nextUrl.searchParams.get('endpoint');

    const { data: existingGeneration, error: lookupError } = await supabase
      .from('generations')
      .select('id, media_url, media_type, status, error_message, parameters, created_at')
      .eq('fal_request_id', requestId)
      .eq('user_id', user.id)
      .maybeSingle();

    if (lookupError) {
      throw new Error(`Could not load queued generation: ${lookupError.message}`);
    }
    // Audio requests must belong to the signed-in user; use the stored kind.
    if (existingGeneration?.media_type === 'audio') mediaType = 'audio';
    if (mediaType === 'audio' && !existingGeneration) {
      return NextResponse.json({ error: 'Audio generation not found' }, { status: 404 });
    }
    if (!existingGeneration && await isHiggsfieldPoll(supabase, user.id, requestId, requestedEndpoint)) {
      // Keep the normal Higgsfield authorization, ownership and billing checks.
      return new Response(null, { status: 307, headers: {
        Location: `/api/higgsfield/status/${encodeURIComponent(requestId)}`,
        'Cache-Control': 'private, no-store',
      } });
    }
    const expireRecovery = async () => {
      if (!existingGeneration) return null;
      const error = await expireUnverifiedGeneration(supabase, user.id, existingGeneration);
      return error ? NextResponse.json({ status: 'failed', error, requestId }) : null;
    };

    const storedParameters = existingGeneration?.parameters;
    const storedEndpoint = storedParameters
      && typeof storedParameters === 'object'
      && typeof (storedParameters as { endpoint?: unknown }).endpoint === 'string'
      ? (storedParameters as { endpoint: string }).endpoint
      : null;
    const endpoint = storedEndpoint || requestedEndpoint;

    // Session recovery also sees editor jobs. Layer results need their own
    // persistence path, rather than the ordinary single-image result decoder.
    if (endpoint && [LAYERIZE_ENDPOINT, LEGACY_LAYERIZE_ENDPOINT].includes(endpoint)) {
      return new Response(null, { status: 307, headers: { Location: `/api/fal/layerize/status/${encodeURIComponent(requestId)}` } });
    }

    if (existingGeneration?.status === 'completed' && existingGeneration.media_url) {
      const mediaUrl = isGcsRef(existingGeneration.media_url)
        ? await signGcsRef(existingGeneration.media_url)
        : existingGeneration.media_url;
      return NextResponse.json({
        status: 'completed',
        mediaUrls: [mediaUrl],
        generationId: existingGeneration.id,
        ...(mediaType === 'video' ? { videoMetadata: videoGenerationMetadata(existingGeneration) } : {}),
      });
    }
    if (existingGeneration?.status === 'failed') {
      return NextResponse.json({
        status: 'failed',
        error: existingGeneration.error_message ?? 'FAL reported the job failed.',
        generationId: existingGeneration.id,
        requestId,
      });
    }

    if (!endpoint) {
      return NextResponse.json({ error: 'The generation endpoint is required to check this request.' }, { status: 400 });
    }
    let status;
    try {
      status = await fal.queue.status(endpoint, { requestId, logs: false });
    } catch (error) {
      // Status-service/auth/network errors do not mean inference failed.
      // A missing/expired request is terminal, after allowing a newly submitted
      // request a short visibility grace period. Never expire queued/running work.
      if (error instanceof ApiError && [404, 410].includes(error.status)
        && (!existingGeneration || Date.now() - Date.parse(existingGeneration.created_at) >= 60_000)) {
        return await failGeneration(supabase, user.id, requestId,
          'FAL can no longer find this generation request. Please generate again.');
      }
      const expired = await expireRecovery();
      if (expired) return expired;
      throw error;
    }

    if (status.status === 'COMPLETED') {
      const failure = status as { error?: string; error_type?: string };
      if (failure.error || failure.error_type) {
        return await failGeneration(supabase, user.id, requestId,
          failure.error ?? `FAL generation failed (${failure.error_type}).`);
      }
      // FAL marks a failed run COMPLETED and only reveals why when the result is
      // fetched: it answers 422/500 with the reason in `detail`.
      let result;
      try {
        result = await fetchFalQueueResult<Record<string, unknown>>(status.response_url, requestId);
      } catch (err) {
        if (!isTerminalFalError(err)) {
          const expired = await expireRecovery();
          if (expired) return expired;
          throw err;
        }
        const message = describeFalError(err);
        console.error(`[fal/status] ${endpoint} request ${requestId} failed: ${message}`);
        return await failGeneration(supabase, user.id, requestId, message);
      }

      if (mediaType === 'audio' && existingGeneration) {
        const audioResult = result.data as { audio?: string | { url: string }; audios?: Array<{ url: string }>; duration?: number };
        const url = audioResult.audios?.[0]?.url ?? (typeof audioResult.audio === 'string' ? audioResult.audio : audioResult.audio?.url);
        if (!url) return await failGeneration(supabase, user.id, requestId, 'FAL returned no audio URL.');
        const response = await fetch(url);
        if (!response.ok) {
          if ([404, 410].includes(response.status)) {
            const expired = await expireRecovery();
            if (expired) return expired;
          }
          throw new Error(`Could not download completed audio (${response.status}).`);
        }
        const format = String((storedParameters as Record<string, unknown>)?.outputFormat ?? 'mp3_44100_128');
        const { extension, contentType } = musicFileType(format);
        const objectPath = `${user.id}/${existingGeneration.id}.${extension}`;
        const gcsRef = await uploadToGCS(await response.arrayBuffer(), objectPath, contentType);
        const signedUrl = await getSignedReadUrl(objectPath);
        const billing = await getFalBillingColumns(endpoint, result.billableUnits);
        const { error } = await supabase.from('generations').update({
          media_url: gcsRef, status: 'completed', parameters: mergeFalBillingParameters(storedParameters, billing),
          ...(typeof audioResult.duration === 'number' && Number.isFinite(audioResult.duration) && audioResult.duration > 0
            ? { duration_seconds: audioResult.duration } : {}),
        }).eq('id', existingGeneration.id).eq('user_id', user.id);
        if (error) throw new Error(`Could not save completed audio: ${error.message}`);
        await persistFalBillingBestEffort(billing, columns => supabase.from('generations')
          .update(columns).eq('id', existingGeneration.id).eq('user_id', user.id), `audio ${existingGeneration.id}`);
        return NextResponse.json({ status: 'completed', mediaUrls: [signedUrl], generationId: existingGeneration.id });
      }

      if (mediaType === 'image') {
        if (endpoint === NANO_BANANA_SVG_ENDPOINT && existingGeneration) {
          const { saveNanoBananaSvg } = await import('@/lib/nanoBananaSvgServer');
          const saved = await saveNanoBananaSvg(result.data, user.id, existingGeneration.id);
          const previewRef = await uploadMediaToGCS(saved.preview, `${user.id}/${existingGeneration.id}.png`, 'image/png');
          const billing = await getFalBillingColumns(endpoint, result.billableUnits);
          const { error } = await supabase.from('generations').update({
            media_url: previewRef, status: 'completed', width: saved.width, height: saved.height,
            parameters: mergeFalBillingParameters({ ...storedParameters, svgUrl: saved.svgRef, outputFormat: 'svg' }, billing),
          }).eq('id', existingGeneration.id).eq('user_id', user.id);
          if (error) throw new Error(`Could not save the SVG generation: ${error.message}`);
          await persistFalBillingBestEffort(billing, columns => supabase.from('generations').update(columns)
            .eq('id', existingGeneration.id).eq('user_id', user.id), `SVG ${existingGeneration.id}`);
          return NextResponse.json({ status: 'completed', mediaUrls: [await signGcsRef(previewRef)], generationId: existingGeneration.id });
        }
        const falResult = result.data as {
          images?: Array<{ url: string; content_type?: string; width?: number; height?: number }>;
          image?: { url: string; content_type?: string; width?: number; height?: number };
        };
        const outputImage = falResult.images?.[0] ?? falResult.image;
        const imageUrl = outputImage?.url;
        let dimensions = typeof outputImage?.width === 'number' && typeof outputImage?.height === 'number'
          && Number.isInteger(outputImage.width) && Number.isInteger(outputImage.height)
          && outputImage.width > 0 && outputImage.height > 0
          ? { width: outputImage.width, height: outputImage.height }
          : {};

        if (!imageUrl) {
          return await failGeneration(supabase, user.id, requestId, 'FAL returned no image URL in the result.');
        }
        if (!existingGeneration) {
          return NextResponse.json({
            status: 'failed',
            error: 'Queued generation record was not found.',
            requestId,
          });
        }

        const imageRes = await fetch(imageUrl);
        if (!imageRes.ok) {
          if ([404, 410].includes(imageRes.status)) {
            const expired = await expireRecovery();
            if (expired) return expired;
          }
          throw new Error(`Could not download completed FAL image (${imageRes.status}).`);
        }
        let imageBuffer: Buffer = Buffer.from(await imageRes.arrayBuffer());
        const maskComposite = (storedParameters as { maskComposite?: MaskCompositeSource } | null)?.maskComposite;
        if (maskComposite) {
          const { finishMaskImage } = await import('@/lib/maskGenerationServer');
          const masked = await finishMaskImage(imageBuffer, maskComposite);
          imageBuffer = masked.buffer;
          dimensions = { width: masked.width, height: masked.height };
        }
        // Preserve GIF bytes and extension even if the CDN responds as octet-stream.
        const signature = imageBuffer.subarray(0, 6).toString('ascii');
        const contentType = maskComposite ? 'image/png' : signature === 'GIF87a' || signature === 'GIF89a'
          ? 'image/gif'
          : falResult.images?.[0]?.content_type ?? falResult.image?.content_type
            ?? imageRes.headers.get('content-type') ?? 'image/jpeg';
        const ext = contentType.split('/')[1]?.split(';')[0] ?? 'jpg';
        const objectPath = `${user.id}/${existingGeneration.id}.${ext}`;
        const gcsRef = await uploadMediaToGCS(imageBuffer, objectPath, contentType);
        const signedUrl = await getSignedReadUrl(objectPath);
        const billing = await getFalBillingColumns(endpoint, result.billableUnits);

        const { error: updateError } = await supabase
          .from('generations')
          .update({
            media_url: gcsRef,
            status: 'completed',
            fal_request_id: requestId,
            ...dimensions,
            parameters: mergeFalBillingParameters(storedParameters, billing),
          })
          .eq('id', existingGeneration.id)
          .eq('user_id', user.id);

        if (updateError) {
          throw new Error(`Could not save completed generation: ${updateError.message}`);
        }

        await persistFalBillingBestEffort(
          billing,
          columns => supabase
            .from('generations')
            .update(columns)
            .eq('id', existingGeneration.id)
            .eq('user_id', user.id),
          `generation ${existingGeneration.id}`,
        );

        return NextResponse.json({
          status: 'completed',
          mediaUrls: [signedUrl],
          generationId: existingGeneration.id,
        });
      }

      const falResult = result.data as { video?: { url: string }; draft_id?: string; seed?: number };
      const videoUrl = falResult.video?.url;

      if (!videoUrl) {
        return await failGeneration(supabase, user.id, requestId, 'FAL returned no video URL in the result.');
      }
      if (!existingGeneration) {
        return NextResponse.json({ status: 'failed', error: 'Queued generation record was not found.', requestId });
      }

      const videoRes = await fetch(videoUrl);
      if (!videoRes.ok) {
        if ([404, 410].includes(videoRes.status)) {
          const expired = await expireRecovery();
          if (expired) return expired;
        }
        throw new Error(`Could not download completed FAL video (${videoRes.status}).`);
      }
      const videoBuffer = await videoRes.arrayBuffer();
      const genId = existingGeneration?.id ?? crypto.randomUUID();
      const objectPath = `${user.id}/${genId}.mp4`;
      const gcsRef = await uploadMediaToGCS(videoBuffer, objectPath, 'video/mp4');
      const signedUrl = await getSignedReadUrl(objectPath);
      const billing = await getFalBillingColumns(endpoint, result.billableUnits);
      const completedParameters = saveVideoResultParameters(
        mergeFalBillingParameters(storedParameters, billing), falResult, existingGeneration.created_at,
      );

      const { error: updateError } = await supabase
        .from('generations')
        .update({
          media_url: gcsRef,
          status: 'completed',
          fal_request_id: requestId,
          parameters: completedParameters,
        })
        .eq('fal_request_id', requestId)
        // A second poll must not overwrite a completion reservation on a finished draft.
        .eq('status', 'processing')
        .eq('user_id', user.id);

      if (updateError) {
        throw new Error(`Could not save completed generation: ${updateError.message}`);
      }

      await persistFalBillingBestEffort(
        billing,
        columns => supabase
          .from('generations')
          .update(columns)
          .eq('fal_request_id', requestId)
          .eq('user_id', user.id),
        `request ${requestId}`,
      );

      const { data: gen } = await supabase
        .from('generations')
        .select('id')
        .eq('fal_request_id', requestId)
        .single();

      return NextResponse.json({
        status: 'completed',
        mediaUrls: [signedUrl],
        generationId: gen?.id,
        videoMetadata: videoGenerationMetadata({ ...existingGeneration, parameters: completedParameters }),
      });
    }

    const s = status as { status: string; queue_position?: number; error?: string; detail?: string };

    // The queue contract only documents IN_QUEUE/IN_PROGRESS/COMPLETED, but treat
    // any explicit failure status as terminal in case FAL adds one.
    if (['FAILED', 'ERROR', 'CANCELLED', 'CANCELED'].includes(s.status)) {
      const message = s.error ?? s.detail ?? 'FAL reported the job failed.';
      return await failGeneration(supabase, user.id, requestId, message);
    }

    if (s.status === 'IN_QUEUE' || s.status === 'IN_PROGRESS') {
      if (existingGeneration) await rememberActiveGeneration(supabase, user.id, existingGeneration);
      return NextResponse.json({ status: 'pending', queuePosition: s.queue_position ?? null });
    }
    const expired = await expireRecovery();
    if (expired) return expired;
    return NextResponse.json({ status: 'error', error: 'FAL returned an unrecognized request status.' }, { status: 503 });
  } catch (err) {
    console.error('Status check error:', err);
    return NextResponse.json({ status: 'error', error: describeFalError(err) }, { status: 500 });
  }
}

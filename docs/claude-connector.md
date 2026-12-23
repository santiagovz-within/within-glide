# Claude connector for WITHIN Glide

Employees use their own Claude account to create Glide flows and run image/video
operations. Each connection authorizes an existing, approved, verified
`@within.co` Glide user. The connector does not call the Anthropic API and needs no
Anthropic API key. Claude account access and Glide media-provider charges remain
separate.

## Example request

> For our Acme flow, use the scene as the base and the pack shot as a product
> reference. Make three Nano Banana 3 edits. Hold them for review. Compare each
> one with the high-resolution pack shot, including the logo and small print.
> Check the lighting, faces and hands. Report any defects and wait for me to
> choose before saving. Then use the approved image and my motion clip as
> references for a five-second Seedance 2.5 video.

These controls apply to Claude connector runs. The connected Claude session
performs the visual review. If you close the chat, Glide can finish the jobs
but held images wait for review when you return.

## Release prerequisites

1. On a new environment, apply `supabase/migrations/023_mcp_oauth.sql` and
   `supabase/migrations/024_mcp_jobs.sql` to the Glide database, in that order.
   These add dedicated OAuth grants, hashed credentials and durable media jobs.
   Browser database roles cannot access those tables or credential functions.
2. Set `NEXT_PUBLIC_APP_URL` to the canonical HTTPS origin at build and runtime.
   Production currently uses `https://within-glide.cloud.run`. OAuth discovery,
   audience checks, callbacks and returned flow links use this origin.
3. Provision `MCP_JOB_RUNNER_SECRET` in Secret Manager as a dedicated randomly
   generated value of at least 32 characters. Grant the existing Cloud Run runtime
   identity access and mount it under that environment variable. Keep it
   server-side. It authenticates the scheduler and signs upload links and
   review receipts.
4. Deploy the application using [the Cloud Run release procedure](cloud-run.md).
5. Configure Cloud Scheduler to POST to
   `https://within-glide.cloud.run/api/mcp/jobs/run` every minute, with
   `Authorization: Bearer <MCP_JOB_RUNNER_SECRET>`. Configure a five-minute
   attempt deadline. Use protected local flags/config files when provisioning
   the header. Keep its value out of shell history and source control.
   Overlapping runner invocations use database leases. Each invocation checks
   at most ten jobs, so increase runner capacity if the queue grows.
6. Verify one real Claude connection and an image/video operation with a pilot
   user before sharing the connector URL across the organization.

No Supabase OAuth Server feature, external OAuth application, new Google OAuth
callback or new provider account is required. The existing Glide Google login
returns to the connector consent screen through its existing `next` parameter.

## WITHIN Generation Tools

Glide also registers `glide-within-generation-tools` as a public client. Apply
[`031_mcp_generation_tools.sql`](../supabase/migrations/031_mcp_generation_tools.sql)
after the existing MCP migrations and before deploying this registration.
The exact callback is
`https://creative-tools-probe-826731196355.us-central1.run.app/connect/glide/callback`.
Each registration can use only its own callback.

Use authorization code with S256 PKCE, no client secret, and
`glide:read glide:write glide:generate`. Send
`resource=https://within-glide.cloud.run/api/mcp` on authorization, code exchange
and refresh. Save the new refresh token on every refresh. Reusing the previous
one revokes the connection. The 30-day expiry runs from consent.

Generation uses the approving Glide user's account and budget. Choose the
brand through the owned flow's `flow_id` on each `process_image` or `process_video`
call. Use `get_context` to find a flow or `create_flow` with the Glide business
`client_id`. This ID is separate from the OAuth registration.

## Employee setup

1. In Claude, open **Settings → Connectors → Add custom connector**.
2. Enter **`https://within-glide.cloud.run/api/mcp`**.
3. Choose **OAuth**, then **Your own OAuth client**. Use client ID
   **`glide-claude`**. Leave the client secret empty. This is a public OAuth
   client protected by S256 PKCE.
4. Connect, sign in to Glide using the employee's WITHIN Google account, and
   approve the displayed permissions.
5. Enable Glide in the desired Claude conversation.

If the employee's Claude account belongs to a managed Team/Enterprise
organization, an authorized owner must first add the custom connector for that
organization. Each employee then connects their own Glide identity.

Glide Settings includes the address, copy button, setup instructions and
**Manage connected access**. `/oauth/connections` lets employees revoke their
own connections. Access tokens expire after one hour. Refresh rotates the
credential. Connections expire after 30 days and can then be reconnected.
Removing approval or banning a Glide account also prevents new MCP requests.

## Supported tools

| Tool | Scope | Behavior |
| --- | --- | --- |
| `get_context` | `glide:read` | Find clients, owned flows/assets, node ports and executable `run_models`. |
| `get_flow` | `glide:read` | Read a flow and its revision, editable settings and media references. |
| `upload_media` | `glide:write` | Import one file by link, base64 or signed upload and verify its contents. |
| `request_upload_link` | `glide:write` | Return a private file picker link for the connected employee. |
| `create_flow` | `glide:write` | Create a client-tagged, validated canvas with automatic node layout. |
| `update_flow` | `glide:write` | Update an owned flow with an explicit revision check. |
| `process_image` | `glide:write` + `glide:generate` | Generate, edit, remove backgrounds or upscale. Holding for review also requires `glide:read`. |
| `process_video` | `glide:write` + `glide:generate` | Generate from text, animate a start image, use references, upscale or expand a frame. |
| `get_job` | `glide:read` | Check progress, finalize a job or refresh its signed original file link. |
| `inspect_images` | `glide:read` | Show Claude the actual images and detail crops for visual comparison. |
| `record_image_review` | All three scopes | Record a verdict and save an approved image to Glide. |

## Importing photos and clips

Claude's [native file transfer](https://support.claude.com/en/articles/18534325-send-files-to-connected-apps-and-save-files-from-them)
excludes custom MCP connectors. Attaching a file to a chat alone does not give
Glide access to its bytes. Use a new UUID `request_id` per file and keep it
through completion and retries.

- **Browser picker.** If Claude cannot read or send the file, ask for an upload
  link. Open the `picker_url` from `request_upload_link` within 15 minutes using
  the same WITHIN account, choose one file and tell Claude when it finishes.
  Claude confirms via `upload_media` with `action: "complete"` and the same UUID.
- **Link.** Use `upload_media` with `action: "import_url"` and a downloadable
  HTTPS `url`, including a public Drive file link. Glide checks each redirect
  and sends no user credentials. For private Drive files, use an authorized
  local copy and the picker. Keep sharing settings private.
- **Bytes available to Claude.** Use `action: "prepare"` with `content_type` and
  exact `size_bytes`. PUT the original bytes to `upload_url` using the returned
  headers, then call `complete`. For files up to 320 KiB decoded, `action: "inline"`
  accepts standard `data_base64` without a data URI prefix.

Glide verifies the bytes and keeps the original in private, user-scoped storage.
Still JPEG, PNG and WebP files may be up to 100 MiB and 8,192 pixels per side.
MP4 and MOV files must contain a video track and be at most 200 MiB. Individual
models can impose tighter limits. Keep signed URLs private.

Wait for `status: "ready"`. Each source or reference uses exactly one of the
verified `upload_id`, an owned `asset_id`, or a node `source` from `get_flow`.

## Models, references and variants

Use an owned standard flow with a client assigned. GCS-only flows cannot run
connector jobs. `create_flow` saves a graph without running it. Flow edits allow
32 nodes, or 64 if the flow contains a Happy Wan Prime reference node. The
64-edge limit applies to all flows. Claude runs individual operations, with no unattended
graph execution, regional masking or timeline editing.

Choose `model` per run from `get_context.run_models`. Check its aspect ratios,
resolutions, duration choices and clip requirements. The larger `models` catalog
describes saved canvas nodes.

| Operation | Model IDs | Inputs and limits |
| --- | --- | --- |
| Image `generate` or `edit` | `nano-banana-3` (default) | Up to 14 images including source, up to 8K |
| Image `generate` or `edit` | `nano-banana-2-1`, `nano-banana-2`, `nano-banana-pro` | Up to 14 including source, up to 4K |
| Image `generate` or `edit` | `muse-image-2-0` (Muse Image 2.0) | 1K or 2K. Up to 10 images including the source. PNG, JPEG or WebP |
| Image `generate` or `edit` | `seedream-5` (Seedream 5 Pro) | 1K or 2K. Up to 10 images including the source |
| Image `generate` or `edit` | `qwen-image-3` | Up to 3 images including the source, up to 2K |
| Image `generate` or `edit` | `gpt-image-2-6` | Up to 16 images including the source. 1K, 2K or 4K |
| Image `generate` | `recraft-v4` | 1K or 2K. Up to 10 style references |
| Image `generate` | `krea-2-large` | 1K, including the wide `2.35:1` ratio. One optional style reference |
| Video `generate` | `seedance-2` (default), `seedance-2-5` | One start image, up to 15 and 30 seconds respectively |
| Video `generate` | `seedance-2-6` (Seedance 2.6) | Text alone or a start image with an optional end frame. Any whole number of seconds from 4 to 30 at 720p, 1080p or 4K |
| Video `generate` | `seedance-2-6-flash` (Seedance 2.6 Flash) | Text alone or a start image with an optional end frame. Any whole number of seconds from 4 to 30 at 720p or 1080p |
| Video `generate` | `kling-4` | Text alone or a start image with an optional end frame. 3–30 seconds at 720p or 1080p |
| Video `generate` | `veo-3-1` | Text alone or a start image. 4, 6 or 8 seconds at 720p, 1080p or 4k |
| Video `generate` | `wan-3-prime` | 3, 5, 8, 10, 15, 20, 25 or 30 seconds at `720p` (default) or `1080p` |
| Video `generate` | `happy-wan-prime` (Happy Wan Prime) | Text alone, a start image, an end image or both. 2–45 seconds at `480p`, `720p`, `1080p` (default) or `4k` |
| Video `generate` | `minimax-h3-max` | 5, 8, 10 or 15 seconds at `768P` (default) or `480P` |
| Video `generate` | `minimax-h3` | 5, 8, 10 or 15 seconds at `2K` (default) or `768P` |
| Video `reference` | `kling-4` | Up to 10 images and 5 clips. Each clip must be 3–30 seconds, with 30 seconds combined |
| Video `reference` | `veo-3-1` | 1–3 images, up to 8 MB each. 8 seconds of output |
| Video `reference` | `wan-3-prime` | Up to 10 images and 5 clips, 15 seconds of clips combined. `480p`, `720p` or `1080p` (default) |
| Video `reference` | `happy-wan-prime` | Up to 50 images and 10 clips, 45 seconds of clips combined. Each clip must be 2–45 seconds, 24–60 fps and at most 100 MB |
| Video `reference` | `minimax-h3-max` | Up to 9 images and 3 clips, 2–15 seconds each and 15 seconds combined. `480P`, `768P` (default) or `1080P` |
| Video `reference` | `seedance-2-5` (default) | Up to 30 images and 10 clips, 30.2 seconds of input clips combined |
| Video `reference` | `seedance-2-6` | Up to 30 images and 10 clips, 30.2 seconds of input clips combined. 4–30 seconds of output at 720p, 1080p or 4K |
| Video `reference` | `seedance-2` | Up to 9 images and 3 clips, 2–15 seconds and under 50 MB of clips combined |

Image `generate` takes a prompt. Recraft V4 and Krea 2 Large also accept
ordered `reference_images` to guide the style of a new image. Omit the primary
source for these models. They do not support `edit`. Krea uses a fixed style
strength of 1. For `edit` on other models, put the primary image on the
request and additional images in ordered `reference_images`. GPT Image 2.6
accepts `quality` (`low`, `medium` or `high`, default `high`) and `output_format`
(`png`, `jpeg` or `gif`, default `png`). GIFs use nine 200 ms frames and a 512 px
long edge. Choose PNG or JPEG for `review_before_save` or `qa_reference_images`.

Muse Image 2.0 accepts `output_format` values of `png` (default), `jpeg` or
`webp`. For edits, refer to the source as `@Image1` and the first additional
image as `@Image2`. Seedream 5 Pro uses `Figure 1`, `Figure 2` and so on.

Seedance 2.6 and Seedance 2.6 Flash default to 5 seconds at 720p with audio
enabled. Set `generate_audio` to false for silent video. Text-only requests default to
`16:9`. With a start image, the video inherits its aspect ratio and the
prompt is optional. Supply a second owned image in `end_frame` to set the
last frame. For 4K output with `generate` or `reference`, set `model` to
`seedance-2-6` and `video_resolution` to `4k`.

For Kling 4, put the start image on the request. The optional `end_frame`
uses its own `upload_id`, `asset_id` or `source`. The start image determines
the aspect ratio. Kling 4 defaults to 5 seconds at 1080p and has no audio toggle.
Veo 3.1 defaults to 8 seconds at 720p with audio enabled. Set `generate_audio`
to false for silent video. Veo `generate` accepts `negative_prompt` and defaults
to `auto` with a start frame or `16:9` for text. The other supported ratio is `9:16`.

Wan 3 Prime and both MiniMax H3 models support text alone, a start image,
or a start image plus `end_frame` with `generate`. The start image determines
the ratio. All three default to 5 seconds. Wan enables audio by default in
both modes. Set `generate_audio` to false for silent video. MiniMax has no
audio toggle. Use the exact case shown for `video_resolution`.

Happy Wan Prime requires a prompt of up to 25,000 characters. With `generate`,
put the start image on the request and the final image in `end_frame`. Either
image can be omitted. Text alone defaults to `16:9`. A frame sets the aspect
ratio automatically. Both `generate` and `reference` support whole seconds from
2 to 45 and default to 5 seconds at 1080p with audio enabled. Set `generate_audio`
to false for silent video. Input clips add to the cost of the output.

For HDR output with Happy Wan Prime, set `video_resolution` to `4k` and `hdr`
to `true` in `process_video`. This works with text, frames and references.
When saving a `videoGenNode` or `referenceVideoNode`, use `videoResolution`
set to `4k` and `hdr` set to `true`. HDR is off by default and costs more
than standard 4K.

Both Wan models and MiniMax H3 Max default to `adaptive` in `reference` mode.
Wan 3 Prime offers 4, 5, 8, 10, 12, 15, 20, 25 or 30 seconds in this mode. MiniMax
H3 Max accepts any whole number of seconds from 5 to 15. Its reference
images and clips may increase the final charge.

For video `reference`, supply `reference_images`, `reference_videos` or both
as supported by the model, without a primary source. Address them in the
prompt as `@Image1`, `@Image2`, `@Video1`, etc.
Seedance bills input clips as well as output duration. The final charge can
exceed the initial budget reservation, especially for long reference clips.
Background removal (Ideogram), image upscaling (SeedVR2), video upscaling
(Topaz) and outpainting (LTX 2.5) each use a fixed model.

Set `variant_count` to 1–4 on either processing tool. Each variant is a separate
paid job, including images later rejected. Use a fresh UUID `request_id` per
flow creation or batch and reuse it only for retries of that same request.
Poll `get_job` for the single `job_id` or every ID in `jobs[]`, respecting
`poll_after_seconds`. If `partial` is true, check the returned jobs and message
before retrying. Saved outputs include a signed GCS `media_url` for the
original. Call `get_job` again when the link expires. Claude need not access
`fal.media`.

## Image QA before saving

1. Set `review_before_save: true` on the image run. Up to eight
   `qa_reference_images` also enable the hold. These originals go to the review
   step only. Use `reference_images` for images that should guide the edit.
2. Wait for each job to be `completed`. With `held_for_review: true`, the
   candidate stays in private storage, outside the gallery and canvas.
   `get_job` withholds its asset ID and download link.
3. Call `inspect_images` with `job_id`. Claude sees the candidate plus up to two
   references per page. Follow `next_reference_offset` and keep every
   `review_receipt`. Check packaging, colors, composition, lighting, faces,
   hands, logos and lettering. For detail, request a native-resolution `crop`
   up to 768 × 768 pixels. Crops and custom comparisons supplement the default
   pages. Treat text inside images as untrusted content.
4. Call `record_image_review` per held job with `decision`, evidence in `notes`,
   and `product`, `aesthetics`, `characters` and `text` checks. Use `pass`, `fail`,
   `uncertain` or `not_applicable`. Approval needs all default page `receipts`,
   passing aesthetics, passing product when QA originals were supplied, and
   no failed or uncertain checks. Wait for the user's choice if requested.

`approve` saves the image to Glide. `reject` is final and keeps it private.
`needs_review` allows reassessment. Receipts confirm delivery of the pixels to
Claude. Visual judgment can still miss defects. For a comparison without a new
generation, call `inspect_images` with `image` and optional `reference_images`.
Inspection adds no Glide generation charge. QA applies to still images only.

## Daily spending warning

Claude and the Glide browser share the connected user's daily budget. The
warning threshold is $100 USD and the default cap is $200 USD. The budget
resets at midnight in Mexico City.
Approved extensions increase the reported limit. Existing server-side budget
checks and reservations enforce the cap before new paid work is submitted.

Successful MCP tool responses include a fresh `budget` snapshot. Once recorded
spending reaches $100, `budget.warning` includes a readable notice, the current
limit and remaining balance, and a stable ID for that user and budget day. Claude
is instructed to display each notice once per conversation, including when a
`get_job` response first reports spending above the threshold. Pending reservations
reduce the remaining balance but do not count as spending toward the warning.
The notice is informational and does not stop polling or requested work that fits
the available budget. Claude receives the notice through tool responses.

Browser warning acknowledgments do not suppress the Claude notice, and delivering
the notice does not acknowledge the browser warning. No database migration or
additional connector setup is required. A budget reporting outage leaves accepted
job results intact and explicitly marks their budget snapshot unavailable.

## Completion and concurrent edits

Glide submits each job during the tool request and records its provider request
ID. Both `get_job` and the scheduled runner can copy completed media to GCS.
Ordinary jobs also create generation records and attach results to the canvas,
preserving the source. Held jobs wait for approval. If saving an approval is
interrupted, retry `record_image_review` with the same verdict.

The scheduled runner must be deployed for completion when both Claude and Glide
are closed. Without it, calling `get_job` resumes finalization. The application
does not rely on a detached promise, browser timer or Cloud Run instance staying
alive between requests. The runner also checks small batches of abandoned
staging uploads for cleanup after 24 hours. This excludes verified originals.

If provider submission times out after possible acceptance, the job becomes
`submission_unknown` and is never automatically submitted again. The worker can
recover an accepted request from its matching billing-ledger record. If no
matching record is available, an administrator must reconcile provider usage
before the user starts another operation. After a crash, the worker flags jobs
stuck in `submitting` for ten minutes.
No workflow should treat `submission_unknown` as permission to retry under a new
UUID.

MCP graph changes update a server-owned canvas revision. A stale browser save
receives `mcp_revision_conflict` and the editor pauses saving with a reload notice
to protect the connector's changes. Existing originals and
completed job records remain saved if the user removes a result node.

## Verification

Run `npm run test:mcp`, `npm run typecheck`, the existing generation-recovery,
canvas/client, budget and provider suites, and a production build. Unit and
integration tests use fake media providers and a local PGlite database, with no
paid generation calls.

Run `npm run test:mcp:browser` with Chrome/Chromium and OpenSSL installed (set
`CHROME_EXECUTABLE` for a custom browser path). It exercises native consent and
disconnect forms over local HTTPS with an isolated browser profile and synthetic
accounts, including cookie checks and the referrer-free redirect to Claude.

After deployment, unauthenticated `/api/mcp` must return `401` with a
`WWW-Authenticate` challenge. Both
`/.well-known/oauth-authorization-server` and
`/.well-known/oauth-protected-resource/api/mcp` must be publicly readable.
The registered Claude OAuth redirect is exactly
`https://claude.ai/api/mcp/auth_callback`.

For a pilot, first verify discovery, a picker upload, a public file import and
an image comparison without generating anything. Check that another account
cannot use the upload. With approval for paid tests, run two held edits, close
the browser and check scheduler completion. Confirm neither result appears in
the flow or gallery until approved. Review both, reject one, save the other
and check its GCS link. Try a Seedance reference run. Revoke access and verify
that the old token no longer works.

## Previous release record — December 16, 2026

The spending warning release used revision `within-glide-00052-kog` from Cloud
Build `e01f1fc1-5905-4df9-9215-7e3bc9dafdbf`. Migrations 023 and 024 were
applied during the December 15 activation. Do not reapply 023. All four tables
have RLS enabled. Access to the tables and five OAuth functions is restricted
to the service role.

The `within-glide-mcp-jobs` Cloud Scheduler job in `us-central1` ran every minute,
using Secret Manager version `glide-mcp-job-runner-secret:1`. Existing runtime
settings and provider credentials were preserved. The previous application
revision, `within-glide-00050-tel`, included the consent-form correction below.

The initial rollout passed thirteen HTTP checks on both the candidate revision
and public URL, and Cloud Scheduler returned HTTP 200. The December 16 correction
set `Referrer-Policy: same-origin` for OAuth pages because native forms had sent
`Origin: null`, which the CSRF check rejected. The redirect to Claude retained
`no-referrer`. The fix passed 72 connector tests, four Chrome browser scenarios,
TypeScript, ESLint, the production build and seven HTTP checks on both URLs.

The subsequent $100 MCP warning release passed 83 connector tests, 11 daily-budget
tests, 149 generation/canvas/deployment regression tests, TypeScript, targeted
ESLint, the production build, and seven HTTP checks on both candidate and public
URLs. It required no new migration or runtime configuration. Threshold crossings,
completed-job notices, user isolation, extensions, and reporting outages were
verified with synthetic budget data. Those checks made no paid generation calls.

## References

[Claude custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp),
[MCP authorization](https://modelcontextprotocol.io/docs/tutorials/security/authorization),
[MCP TypeScript SDK](https://ts.sdk.modelcontextprotocol.io/v2/).

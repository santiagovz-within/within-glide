# WITHIN Glide

**WITHIN Glide** is an internal AI-powered creative tool built by [WITHIN](https://www.within.co) for generating, editing, and composing images and videos using a visual node-based canvas.

---

## What It Is

Glide gives creative teams a drag-and-drop canvas where AI models are wired together as nodes. Instead of using AI tools one prompt at a time, you build reusable workflows — chain a prompt into an image generator, pass that image into an upscaler, branch it into a background remover, and route the result to an output or gallery, all without writing any code.

It is designed for internal use at WITHIN, with Google OAuth login restricted to `@within.co` accounts and an admin approval gate for new users.

---

## How It Works

### The Canvas

The main workspace is a React Flow canvas where every operation is a **node**. Nodes have typed input and output ports (image, video, prompt) that enforce compatible connections. You build a workflow by connecting nodes with edges — the output of one node feeds the input of the next.

Workflows are saved automatically as flows, each with a thumbnail preview, and can be opened from the Canvas Flow dashboard page.

### Node Types

| Node | What it does |
|------|-------------|
| **Prompt** | Text prompt that live-syncs to any connected generation node |
| **Image Input** | Upload or drag-in a reference image |
| **Video Input** | Upload a source video |
| **Media Input** | Upload either an image or video from a single node |
| **Image Generation** | Generate images from a text prompt using a selected model |
| **Video Generation** | Generate videos from a text prompt or start/end frame images |
| **Reference to Video** | Guide a video with connected images and clips, including Genjutsu motion transfer, object swap and restyling |
| **Music Generation** | Generate music from a prompt and send tracks to Gallery Output |
| **Narration** | Type a script or connect a Prompt, record individual paragraphs and send the assembled voiceover to Gallery Output |
| **Modify** | Edit an existing image with a prompt (inpaint/restyle) or expand its canvas (outpaint) |
| **Upscale** | Upscale an image with AI (SeedVR2 or Topaz) |
| **Upscale Media** | Upscale either an image or video through a single node |
| **Video Upscale** | AI upscale for videos |
| **Remove Background** | Remove the background from an image |
| **Image to Prompt** | Reverse-engineer a text prompt from an image |
| **Select** | Pick one image from a batch |
| **Video to GIF** | Convert a video clip to an animated GIF with configurable FPS and size |
| **Output** | Preview and download the final image or video |
| **Gallery Output** | Route multiple results into a scrollable gallery |
| **Group** | Group nodes together for organisation |

### AI Models

Most models run through [Fal](https://fal.ai). After the
[one-time server setup](docs/cloud-run.md#enable-higgsfield-mcp-connections),
an approved Glide admin connects one shared Higgsfield account in
**Settings → Higgsfield**. All approved users can then use it. Glide ignores
existing personal grants. [Higgsfield MCP](https://higgsfield.ai/creator-hub/help-center/integrations/what-is-higgsfield-mcp)
spends workspace credits even on Ultra.

**Shared library privacy.** Higgsfield retains submitted media, training photos
and results in the shared account’s library. People with access to that library
may see them. Glide saves results to GCS and disables Higgsfield on GCS-only
canvases.

Choose **Create character** in the Soul 2 picker or add **Create Character**
from the canvas toolbar. Name the character and add 5–20 distinct photos of
one person. Confirm permission and the estimated credit charge, then click
**Train character**. You can leave and return while training runs. The Soul 2
picker shows only characters you finished training in Glide. For Genjutsu,
use a generated Soul 2 image as a reference in a mode that accepts one.
Shared previews and forks omit the training card's private data. Photos on
separate media nodes remain visible to people you share the canvas with.
Run `npm run test:higgsfield` for offline checks.

| Model | Type |
|-------|------|
| Higgsfield Soul 2 | Image Generation and Image & Video chat, with saved characters, style presets or a single image reference |
| Higgsfield Genjutsu | Reference to Video using one 4–30 second clip at 480p, 720p or 1080p |
| ElevenLabs Multilingual v2, Turbo v2.5, v3, v4 and v4 Turbo | Speech generation through Fal in Audio and the Narration node |
| GPT Image 2.5 (OpenAI) | Image generation and editing |
| Nano Banana 2.1 (Google) | Image generation and editing (up to 4K) |
| Nano Banana 2 | Image generation |
| Nano Banana Pro | Image generation |
| Seedream v5 (ByteDance) | Image generation and editing |
| GPT Image 2 (OpenAI) | Image generation |
| Qwen Image 3.0 (Alibaba) | Image generation and editing |
| Krea 2 Large | Image generation with style references |
| Recraft V4 | Image generation with style references |
| FLUX 2 Pro | Image generation |
| Happy Wan Prime (Alibaba) | Text, image and reference to video at 480p, 720p, 1080p or 4K for 2–45 seconds. HDR is optional at 4K |
| Seedance 2.6 (ByteDance) | Text, image and reference to video at 720p, 1080p or 4K for 4–30 seconds |
| Seedance 2.5 / 2.0 / 2.6 Flash (ByteDance) | Video generation |
| Veo 3.1 (Google) | Video generation |
| Kling v4 | Video generation |
| SeedVR2 | Image / video upscale |
| Topaz | Image upscale |
| Ideogram Remove Background | Background removal |
| FLUX 2 Pro Outpaint | Canvas expansion |

### Storage

All generated media is stored in **Google Cloud Storage**. Files are never served directly through the Next.js server.

### Figma Integration

A companion Figma plugin can receive GIFs sent directly from the canvas. Users generate a link token in Settings, paste it into the plugin once, and any GIF exported from the canvas is pushed to their Figma clipboard automatically.

### Claude Connector

The MCP connector lets approved WITHIN users create flows and process media from
their own Claude accounts. It uses individual Glide sign-in, preserves client
attribution and daily budgets, and requires no Anthropic API key. See
[Claude connector setup](docs/claude-connector.md) for migrations, worker setup,
employee connection instructions and supported operations.

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Framework | Next.js 16 (App Router) |
| UI | React 19, Tailwind CSS 4 |
| Canvas | React Flow (`@xyflow/react`) |
| State | Zustand |
| Auth & Database | Supabase (Postgres + Row Level Security) |
| Storage | Google Cloud Storage |
| AI inference | FAL AI and optional Higgsfield MCP |
| Image processing | Sharp (server), browser-image-compression (client) |
| Video processing | FFmpeg (WASM) |
| Narration assembly | Server-side FFmpeg with libmp3lame |
| Deployment | Google Cloud Run; old Vercel address redirects to Cloud Run |

---

## Dashboard Pages

- **Canvas Flow** — Create and open node-based AI workflows
- **Gallery** — Browse generated images, videos, music and finished voiceovers with filtering and pagination
- **Image & Video** — Lightweight prompt-to-image/video interface without the canvas
- **Audio** — Switch between Music and Narration in each recording session. Music includes ElevenLabs Music v2.5, Sonilo v1.1, Google Lyria 3.5, MiniMax Music 3 and Stable Audio 2.5. The same models are available in the canvas Music Generation node. Lyria takes length hints in the prompt. MiniMax requires lyrics and accepts a maximum length. Stable Audio supports up to 190 seconds.
- **Settings** — Profile (username), appearance, Figma integration token and Higgsfield usage
- **Admin → All Usage** — Generation counts, model usage, user activity, and hourly traffic charts (admin only)
- **Admin → Users** — User management and approval (admin only)
- **Admin → Clients** — Add and rename clients used for mandatory flow tagging (admin only)

New flows require a client. Existing flows prompt for a client when reopened. See [Flow client tagging](docs/flow-clients.md) for the required database migration, historical cost attribution, and client spending reports.

Fal costs and estimates fetch pricing only for the selected FAL endpoint.
Missing prices stay unknown; they are never recorded as zero. To reconcile missing
costs with FAL's original billing events, run `scripts/reconcile-fal-billing.py`
with explicit `--start`, `--end`, and a private `.context/` `--output` path. It
defaults to a dry run; `--apply` fills only missing `fal_cost_usd` values and saves
an audit receipt. Supply `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`,
and `FAL_ADMIN_KEY` through the environment. Recent billing events may be delayed;
rerunning the same interval is safe. Run `npm run test:billing` for regression checks.

Before deploying Audio, apply `supabase/migrations/018_audio_generations.sql` and `supabase/migrations/019_recording_sessions.sql` if they have not already been applied. Existing sessions remain in Image & Video; recording sessions are separated by session kind. Run `npm run test:music` to check model payloads, audio storage, session isolation, and generation recovery.

### Narration

Open **Audio → Narration** or add a **Narration** node on the canvas. Separate
paragraphs with a blank line. Choose a default voice and model, then adjust
individual paragraphs as needed. Lock a take to protect it from global changes.
**Generate changed** shows the estimated Fal cost and records only the changed
paragraphs. Use the take picker to compare earlier readings. **Assemble track**
combines the selected takes in script order and saves one MP3 to Gallery
without another speech request.

For setup, see [ElevenLabs narration](docs/cloud-run.md#elevenlabs-narration).
Run `npm run test:narration` to check the editor, migrations, Fal requests,
assembly and audio history locally.

---

## Daily generation budgets

Glide warns each user at $100 USD of daily generation spend and stops new
generations at their $200 USD daily budget. Users can request an extension with
a reason; admins approve an extra amount or deny the request through an emailed
review link. Budgets reset at midnight in Mexico City. Apply migration 020 before
releasing this feature. See [Daily budgets](docs/daily-budgets.md) for accounting,
email delivery, rollout, and tests.

Glide tracks **Higgsfield credits** separately for each user. By default,
**Track only** applies no cap. In **Settings → Higgsfield**, admins can review
team usage and set one daily limit that applies to each person individually.
Zero pauses new paid requests for everyone. Totals include reservations and
estimated charges. With a cap, every request needs a price estimate.
The day resets at midnight in Mexico City.

---

## Local Development

### Prerequisites

- Node.js 22+
- A Supabase project
- A Google Cloud Storage bucket with a service account key
- A FAL AI API key

### Environment Variables

Create a `.env.local` file at the root:

```env
NEXT_PUBLIC_SUPABASE_URL=
NEXT_PUBLIC_SUPABASE_ANON_KEY=
SUPABASE_SERVICE_ROLE_KEY=
GCS_BUCKET_NAME=
GCS_CREDENTIALS_JSON=      # full service account JSON, paste as a single line
FAL_KEY=
FAL_ADMIN_KEY=             # FAL balance/admin reporting
GOOGLE_AI_API_KEY=         # Google AI features
HIGGSFIELD_TOKEN_ENCRYPTION_KEY=  # optional — server-only key for the shared OAuth grant
GMAIL_USER=                # optional — Google account that sends access-request emails
GMAIL_APP_PASSWORD=        # app password for that account (not the normal password)
NEXT_PUBLIC_APP_URL=       # public email links and canonical HTTPS origin for Higgsfield OAuth
```

### Running

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

### GCS CORS Setup

The first time you set up the bucket, configure CORS so browsers can PUT files directly:

```bash
npm run setup-gcs-cors
```

---

## Deployment

The Cloud Run deployment uses the existing **within-glide** Google Cloud project.
See [Cloud Run deployment and rollback](docs/cloud-run.md) for configuration,
secret handling, image processing, validation, and deployment commands.

**Production is https://within-glide.cloud.run.** The old
`https://within-glide.vercel.app` address redirects there at Vercel's CDN,
preserving paths and query parameters. The previous Vercel deployment is retained
for rollback. A push to `main` still triggers a Vercel deployment, but the
project-level redirect stays in effect. Cloud Run releases are deployed separately.

Repository: [github.com/santiagovz-within/within-glide](https://github.com/santiagovz-within/within-glide)


### Full-resolution image uploads

Canvas and Image & Video accept still JPEG, PNG, and WebP originals up to 100 MiB
(shown as 100 MB in the UI), with neither dimension above 8192 pixels. Oversized
originals are rejected before signing or uploading, rather than resized to fit.
The signed storage request binds the approved byte length.

Images upload directly to temporary GCS objects, then server-side finalization
serially creates lossless WebP at the original dimensions. Conversion replaces
the original only when smaller and verified to retain decoded pixels, orientation,
and color profile; otherwise the original encoding is retained. Temporary copies
are removed after finalization, and client retries reuse the same uploaded object.
The browser reports measured transfer progress, followed by streamed queue position,
lossless optimization, saving, and preview stages. Processing stages use an
indeterminate bar because the encoder does not report a reliable percentage.
Each instance admits one full-resolution conversion at a time, with a bounded FIFO
queue and a two-minute queue deadline. Disconnected queued requests are removed;
active conversions finish safely. Preview generation runs outside the conversion
slot so the next upload can start sooner. Upload requests, processing streams,
native encodes, and staging cleanup have deadlines; retries retain the same object.
Smaller thumbnails remain separate. The Image Editor's 2K provider working crops
are independent of the resolution of the stored original and final composite.

### Model image preparation

Before a paid FAL submission, image inputs from Canvas, Image & Video, and the
Image Editor pass through shared server-side preparation. Provider profiles in
`src/lib/providerImagePolicies.ts` define byte, format, dimension, reference-count,
and mask requirements. Published or observed provider limits are distinguished
from conservative application budgets. Direct Google requests use the same image
processor and also check the complete inline request size, including base64.

Compatible originals are reused. Otherwise, preparation first tries lossless
encoding, then high-quality compression of a separate provider copy. Dimensions
change only when the selected profile requires it; masks retain exact binary
pixels and must match their base image. Originals and final editor composites
are never overwritten. SAM selection preserves full image geometry while keeping
its input below the observed 100 MiB limit, including large generated composites.
Input errors are reported before reserving a generation budget or submitting work.

Prepared FAL copies are cached by owner, immutable source generation, and complete
provider policy under `_temporary/provider-inputs/v1/`. Cached files use
generation-pinned signed URLs and expire seven days after their last use.
Preparation shares the bounded image-processing queue, with separate read and
encoding deadlines. Sources are limited to 384 MiB and 80 megapixels during model
preparation; this does not raise the 100 MiB / 8192-pixel upload limits.

Configure the cache lifecycle once per bucket, including after provisioning a new
environment. The command preserves unrelated lifecycle rules and uses a metadata
precondition to avoid overwriting concurrent bucket changes:

```sh
node scripts/configure-provider-cache-lifecycle.mjs within-glide          # dry run
node scripts/configure-provider-cache-lifecycle.mjs within-glide --apply  # enable expiry
```

The rule affects only `_temporary/provider-inputs/`. Bounded cleanup during
requests supplements the bucket lifecycle; the lifecycle also removes unused
copies from inactive accounts.

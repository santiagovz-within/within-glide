// ============================================================
// DATABASE TYPES
// ============================================================

export interface Profile {
  id: string;
  username: string;
  display_name: string | null;
  theme: 'dark' | 'light';
  is_admin: boolean;
  is_test_user: boolean;
  created_at: string;
  updated_at: string;
}

export interface Client {
  id: string;
  name: string;
  created_at: string;
  updated_at: string;
}

export interface Flow {
  id: string;
  user_id: string;
  client_id: string | null;
  client?: Pick<Client, 'id' | 'name'> | null;
  title: string;
  description: string | null;
  thumbnail_url: string | null;
  flow_data: FlowData;
  is_template: boolean;
  base_flow_order: number | null;
  is_shared: boolean;
  is_gcs_only: boolean;
  gcs_only_eligible: boolean;
  lifecycle_state: 'draft' | 'active';
  created_at: string;
  updated_at: string;
}

export interface Generation {
  id: string;
  user_id: string;
  client_id: string | null;
  source_type: 'canvas' | 'chat';
  source_id: string | null;
  node_id: string | null;
  model: string;
  prompt: string | null;
  negative_prompt: string | null;
  parameters: Record<string, unknown>;
  reference_image_urls: string[] | null;
  media_type: 'image' | 'video' | 'audio' | 'prompt';
  media_url: string;
  thumbnail_url: string | null;
  width: number | null;
  height: number | null;
  duration_seconds: number | null;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  error_message: string | null;
  fal_request_id: string | null;
  fal_billable_units: number | null;
  fal_unit_price_usd: number | null;
  fal_cost_usd: number | null;
  created_at: string;
  expires_at: string;
}

export interface ChatSession {
  id: string;
  user_id: string;
  title: string;
  kind?: 'image-video' | 'audio';
  thumbnail_url?: string | null;
  created_at: string;
  updated_at: string;
}

export interface ChatMessage {
  id: string;
  session_id: string;
  user_id: string;
  role: 'user' | 'system';
  content: string | null;
  generation_ids: string[] | null;
  reference_image_urls?: string[] | null;
  created_at: string;
}

// ============================================================
// REACT FLOW TYPES
// ============================================================

export type NodeType =
  | 'promptNode'
  | 'imageInputNode'
  | 'imageToPromptNode'
  | 'imageGenNode'
  | 'createCharacterNode'
  | 'videoGenNode'
  | 'musicGenNode'
  | 'narrationNode'
  | 'referenceVideoNode'
  | 'videoInputNode'
  | 'videoUpscaleNode'
  | 'upscaleNode'
  | 'modifyNode'
  | 'selectNode'
  | 'outputNode'
  | 'galleryOutputNode'
  | 'videoToGifNode'
  | 'removeBgNode'
  | 'groupNode'
  | 'mediaInputNode'
  | 'upscaleMediaNode';

export interface FlowViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface FlowData {
  /** Server-owned connector metadata; canvas autosave must preserve it. */
  _mcp?: { creation_hash?: string; graph_revision?: string };
  nodes: FlowNode[];
  edges: FlowEdge[];
  viewport: FlowViewport;
}

export interface FlowNode {
  id: string;
  type: NodeType;
  position: { x: number; y: number };
  data: NodeData;
}

export interface FlowEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
  targetHandle?: string;
  animated?: boolean;
}

export interface PaletteColor {
  name: string;
  hex: string;
}

// Node-specific data types — all extend Record<string, unknown> for React Flow compatibility
export interface PromptNodeData extends Record<string, unknown> {
  prompt: string;
  /** Positional `@imageN` references in `prompt`. See PromptTag. */
  promptTags?: PromptTag[];
  label?: string;
  paletteEnabled?: boolean;
  palette?: PaletteColor[];
  promptHistory?: string[];
}

export interface ImageInputNodeData extends Record<string, unknown> {
  imageUrl?: string;
  imageEdits?: import('@/lib/imageEdits').ImageEditHistory[];
  naturalWidth?: number;
  naturalHeight?: number;
  label?: string;
  // Set by FlowCanvas during canvas-drag uploads to drive status display in the node
  uploadStatus?: import('@/lib/utils/imageUploadProgress').ImageUploadStage | 'compressing' | 'error';
  uploadQueuePosition?: number;
  uploadProgress?: number;
  uploadError?: string;
}

/** Why FAL rejected one generation, shown inside the thumbnail that failed. */
export interface GenerationFailure {
  message: string;
  requestId?: string;
}

/**
 * An inline `@imageN` or `@videoN` reference inside a prompt. `label` is the text without
 * the "@" (e.g. "image1"); `portIndex` is the 0-based reference port.
 *
 * On an Image Generation node the tag is *pinned*: `edgeId`/`sourceNodeId`
 * identify the exact connection it was picked from. Missing connections retain
 * their tags and are highlighted until repaired. On a Prompt node the tag is *positional* (no
 * edgeId): it means "port N of whichever generation node this prompt feeds".
 */
export interface PromptTag {
  label: string;
  portIndex: number;
  edgeId?: string;
  sourceNodeId?: string;
}

/** The editable prompt frozen when Generate is clicked, before model compilation. */
export interface GenerationPromptSnapshot {
  prompt: string;
  promptTags: PromptTag[];
}

export interface CreateCharacterNodeData extends Record<string, unknown> {
  name: string;
  photoUrls: string[];
  status: NodeStatus;
  trainingId?: string;
  dismissedTrainingId?: string;
  previousSoulId?: string;
  trainingPhotos?: string[];
  startedAt?: string;
  soulId?: string;
  previewUrl?: string;
  errorMessage?: string;
  targetNodeId?: string;
  label?: string;
}

export interface ImageGenNodeData extends Record<string, unknown> {
  higgsfieldStyleId?: string;
  higgsfieldSoulId?: string;
  outputFormat?: import('@/lib/imageOutputFormats').ImageOutputFormat;
  model: string;
  aspectRatio: string;
  resolution: string;
  numImages: number;
  prompt?: string;
  promptConnected?: boolean;
  /** Live `@imageN` references in `prompt`. See PromptTag. */
  promptTags?: PromptTag[];
  inputImageUrls?: string[];
  imagePortCount?: number;
  generatedImages?: string[];
  /** Object edits are attached to originals, independent of generation batches. */
  imageEdits?: import('@/lib/imageEdits').ImageEditHistory[];
  generationSlots?: Array<string | null>;
  generationHistory?: string[][];
  /** Parallel to generationHistory; null means an older prompt has not been loaded. */
  generationPromptHistory?: Array<GenerationPromptSnapshot | null>;
  /** Connected prompt before selecting a local historical version. */
  promptHistorySource?: GenerationPromptSnapshot;
  /** Parallel to `generationSlots`: the failure for each slot that has one. */
  generationErrors?: Array<GenerationFailure | null>;
  status: NodeStatus;
  errorMessage?: string;
  pendingRequests?: Array<{ requestId: string; endpoint: string; slotIndex?: number }>;
  label?: string;
}

export interface MusicGenNodeData extends Record<string, unknown> {
  lyrics?: string;
  model: string;
  duration: number;
  numSounds: number;
  outputFormat: string;
  prompt?: string;
  promptConnected?: boolean;
  generatedAudios?: string[];
  generationSlots?: Array<string | null>;
  generationHistory?: string[][];
  generationErrors?: Array<GenerationFailure | null>;
  pendingRequests?: Array<{ requestId: string; endpoint: string; slotIndex?: number }>;
  status: NodeStatus;
  errorMessage?: string;
  label?: string;
}

export interface NarrationNodeData extends Record<string, unknown> {
  prompt?: string;
  promptConnected?: boolean;
  narration?: import('@/lib/narration').NarrationScript;
  /** Only the assembled voiceover is exposed to other nodes. */
  generatedAudios?: string[];
  status?: NodeStatus;
  label?: string;
}

export interface VideoGenerationMetadata {
  generationId: string;
  hdr?: boolean;
  endpoint?: string;
  resolution?: string;
  seed?: number;
  createdAt?: string;
  isDraft?: boolean;
  draftId?: string;
  draftExpiresAt?: string;
  sourceDraftGenerationId?: string;
  /** Frozen settings for this result, independent of the node's current inputs. */
  aspectRatio?: string;
  duration?: number;
  referenceVideoUrls?: string[];
}

export interface VideoGenNodeData extends Record<string, unknown> {
  model: string;
  aspectRatio: string;
  imageAspectRatio?: string;
  duration?: number;
  generateAudio?: boolean;
  hdr?: boolean;
  draftMode?: boolean;
  videoResolution?: '480p' | '720p' | '1080p' | '4k' | '480P' | '768P' | '1080P' | '2K';
  /** @deprecated Read only as a fallback for videos saved before videoResolution was introduced. */
  seedanceResolution?: '480p' | '720p' | '1080p' | '4k';
  prompt?: string;
  promptConnected?: boolean;
  promptTags?: PromptTag[];
  startFrameUrl?: string;
  endFrameUrl?: string;
  videoUrl?: string;
  videoHistory?: string[];
  /** Parallel to videoHistory, independent of the current editable prompt. */
  generationPromptHistory?: Array<GenerationPromptSnapshot | null>;
  /** Connected prompt before selecting a local historical version. */
  promptHistorySource?: GenerationPromptSnapshot;
  /** Parallel to videoHistory; null entries preserve compatibility with older flows. */
  videoHistoryMetadata?: Array<VideoGenerationMetadata | null>;
  status: NodeStatus;
  errorMessage?: string;
  /** FAL request that produced `errorMessage`, so the failure can be traced in FAL. */
  errorRequestId?: string;
  pendingRequestId?: string;
  pendingEndpoint?: string;
  label?: string;
}

export interface ReferenceVideoNodeData extends VideoGenNodeData {
  genjutsuMode?: 'motion-transfer' | 'object-swap' | 'restyle';
  genjutsuPreset?: string;
  referenceDuration?: number | 'auto';
}

export interface UpscaleNodeData extends Record<string, unknown> {
  model: string;
  scaleFactor: number;
  /** Sub-model for models that expose one (e.g. Topaz "Standard V2"). */
  modelVariant?: string;
  inputImageUrl?: string;
  outputImageUrl?: string;
  status: NodeStatus;
  errorMessage?: string;
  label?: string;
}

export interface SelectNodeData extends Record<string, unknown> {
  selectedIndex?: number;
  selectedImageUrl?: string;
  label?: string;
}

export interface OutputNodeData extends Record<string, unknown> {
  mediaUrl?: string;
  mediaType?: 'image' | 'video';
  label?: string;
}

export interface GalleryOutputNodeData extends Record<string, unknown> {
  label?: string;
}

export interface GroupNodeData extends Record<string, unknown> {
  label?: string;
  color?: string;
}

export interface ImageToPromptNodeData extends Record<string, unknown> {
  inputImageUrl?: string;
  generatedPrompt?: string;
  promptHistory?: string[];
  status: NodeStatus;
  label?: string;
}

export interface RemoveBgNodeData extends Record<string, unknown> {
  inputImageUrl?: string;
  outputImageUrl?: string;
  status: NodeStatus;
  errorMessage?: string;
  label?: string;
}

export interface VideoToGifNodeData extends Record<string, unknown> {
  videoUrl?: string;
  fps?: number;
  outputWidth?: number;
  startTime?: number;
  duration?: number;
  ditherLevel?: number;
  gifUrl?: string;
  gifGcsRef?: string;
  label?: string;
}

export interface ModifyNodeData extends Record<string, unknown> {
  model: string;
  mode?: 'prompt' | 'mask' | 'layerize' | 'expand';
  maskOriginalUrl?: string;
  maskVersions?: import('@/lib/maskGeneration').MaskVersion[];
  maskSelectedVersionId?: string;
  maskDraft?: { baseImageUrl: string; drawing: import('@/lib/maskGeneration').MaskDrawing };
  maskPending?: boolean;
  layerizeInputUrl?: string;
  layerizeSourceUrl?: string;
  layerizeLayers?: import('@/lib/layerize').EditableLayer[];
  layerizeSelectedId?: string;
  layerizeRequestId?: string;
  layerizeRequestSourceUrl?: string;
  layerizeCompositionDirty?: boolean;
  prompt?: string;
  promptConnected?: boolean;
  inputImageUrl?: string;
  outputImageUrl?: string;
  aspectRatio?: string;
  resolution?: string;
  status: NodeStatus;
  errorMessage?: string;
  label?: string;
  expandTop?: number;
  expandRight?: number;
  expandBottom?: number;
  expandLeft?: number;
  expandAnchor?: string;
  // Video outpaint fields (active when a video source is connected)
  outpaintAspectRatio?: string;
  outpaintModel?: string;
  outpaintResolution?: '480p' | '540p' | '720p' | '768p' | '1080p';
  outpaintAnchor?: string;
  outpaintSourceScale?: number;
  outpaintFps?: number;
  outpaintPrompt?: string;
  outpaintNegativePrompt?: string;
  outputVideoUrl?: string;
  // Queue-backed edit models (Seedream) resolve asynchronously
  pendingRequestId?: string;
  pendingEndpoint?: string;
}

export interface VideoInputNodeData extends Record<string, unknown> {
  videoUrl?: string;
  label?: string;
  uploadStatus?: 'compressing' | 'uploading' | 'error';
  uploadProgress?: number;
  uploadError?: string;
}

export interface BulkItemResult {
  inputUrl: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  outputUrl?: string;
  errorMessage?: string;
}

export interface UpscaleMediaNodeData extends Record<string, unknown> {
  model: string;
  scaleFactor: number;
  /** Sub-model for image upscale models that expose one (e.g. Topaz "Standard V2"). */
  modelVariant?: string;
  upscaleFactor: number;
  targetFps?: number;
  h264Output?: boolean;
  outputImageUrl?: string;
  outputVideoUrl?: string;
  status: NodeStatus;
  errorMessage?: string;
  label?: string;
  bulkResults?: BulkItemResult[];
}

export interface MediaInputNodeData extends Record<string, unknown> {
  mediaType?: 'image' | 'video';
  imageUrl?: string;
  imageEdits?: import('@/lib/imageEdits').ImageEditHistory[];
  videoUrl?: string;
  naturalWidth?: number;
  naturalHeight?: number;
  label?: string;
  uploadStatus?: import('@/lib/utils/imageUploadProgress').ImageUploadStage | 'compressing' | 'error';
  uploadQueuePosition?: number;
  uploadProgress?: number;
  uploadError?: string;
  /** Transient local preview shown while a canvas-dropped image uploads. */
  uploadPreviewUrl?: string;
}

export interface VideoUpscaleNodeData extends Record<string, unknown> {
  videoUrl?: string;
  upscaleFactor?: number;
  status: NodeStatus;
  errorMessage?: string;
  label?: string;
}

export type NodeData =
  | PromptNodeData
  | ImageInputNodeData
  | ImageToPromptNodeData
  | ImageGenNodeData
  | CreateCharacterNodeData
  | MusicGenNodeData
  | NarrationNodeData
  | VideoGenNodeData
  | ReferenceVideoNodeData
  | VideoInputNodeData
  | VideoUpscaleNodeData
  | UpscaleNodeData
  | ModifyNodeData
  | SelectNodeData
  | OutputNodeData
  | GalleryOutputNodeData
  | VideoToGifNodeData
  | RemoveBgNodeData
  | GroupNodeData
  | MediaInputNodeData
  | UpscaleMediaNodeData;

export type NodeStatus = 'idle' | 'processing' | 'completed' | 'error';

// ============================================================
// API TYPES
// ============================================================

export type MediaType = 'image' | 'video';
export type Provider = 'fal' | 'google' | 'higgsfield';

/**
 * How a model lets a prompt point at one of its input images.
 *  - native: the model has its own token syntax (e.g. "@Image{n}"); substituted verbatim.
 *  - plain:  natural language only (e.g. "the {ordinal} image attached", "image {n}").
 * `{n}` is the 1-based position among the images actually sent; `{ordinal}` is
 * that position as a word.
 */
export interface PromptReferenceStyle {
  kind: 'native' | 'plain';
  template: string;
}

export interface ModelConfig {
  id: string;
  name: string;
  provider: Provider;
  type: 'image' | 'video' | 'upscale' | 'prompt';
  supportedAspectRatios: string[];
  supportedResolutions: string[];
  maxBatchSize: number;
  supportsImageInput: boolean;
  supportsNegativePrompt: boolean;
  estimatedTimeSeconds: number;
  maxReferenceImages?: number;
  /** How "@imageN" chips are rewritten for this model at submit time. Defaults to plain "the {ordinal} image attached". */
  promptReference?: PromptReferenceStyle;
}

export interface GenerateImageRequest {
  outputFormat?: import('@/lib/imageOutputFormats').ImageOutputFormat;
  model: string;
  prompt: string;
  negativePrompt?: string;
  aspectRatio?: string;
  resolution?: string;
  numImages?: number;
  referenceImageUrls?: string[];
  seed?: number;
}

export interface GenerateVideoRequest {
  model: string;
  prompt: string;
  aspectRatio?: string;
  duration?: number;
  videoResolution?: VideoGenNodeData['videoResolution'];
  generateAudio?: boolean;
  hdr?: boolean;
  promptTags?: PromptTag[];
  startFrameUrl?: string;
  endFrameUrl?: string;
}

export interface GenerateResponse {
  generationId: string;
  mediaUrls: string[];
  requestId?: string;
  status: 'completed' | 'pending';
}

export interface UpscaleRequest {
  model: string;
  imageUrl: string;
  scaleFactor?: number;
  modelVariant?: string;
}

export interface EnhancePromptRequest {
  prompt: string;
  mediaType: 'image' | 'video';
  modelName: string;
}

// ============================================================
// UI STATE TYPES
// ============================================================

export interface Toast {
  id: string;
  type: 'success' | 'error' | 'warning' | 'info';
  message: string;
  duration?: number;
}

export interface ModalState {
  isOpen: boolean;
  type?: 'generation-detail' | 'confirm-delete' | 'rename';
  data?: unknown;
}

export type Theme = 'dark' | 'light';

// ============================================================
// BUG REPORT TYPES
// ============================================================

export interface BugReport {
  id: string;
  user_id: string;
  title: string;
  description: string;
  image_url?: string | null;
  status: 'open' | 'resolved';
  resolved_by: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
  author_username?: string;
  author_display_name?: string | null;
  comment_count?: number;
}

export interface BugReportComment {
  id: string;
  bug_report_id: string;
  user_id: string;
  content: string;
  created_at: string;
  author_username?: string;
  author_display_name?: string | null;
}

export interface BugReportDetail extends BugReport {
  comments: BugReportComment[];
}

// ============================================================
// CHAT TYPES
// ============================================================

export type ChatMode = 'image' | 'video';

export interface ChatSettings {
  outputFormat?: import('@/lib/imageOutputFormats').ImageOutputFormat;
  higgsfieldStyleId?: string;
  higgsfieldSoulId?: string;
  model: string;
  aspectRatio: string;
  resolution: string;
  quality: string;
  numGenerations: number;
  duration: number;
  videoResolution?: VideoGenNodeData['videoResolution'];
  generateAudio?: boolean;
  hdr?: boolean;
  draftMode?: boolean;
}

export interface ChatMessageWithGenerations extends ChatMessage {
  generations?: Generation[];
}

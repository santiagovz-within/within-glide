import type { NARRATION_VOICES } from './api/narration';

// Public ElevenLabs samples. Never send script text or call the paid Fal queue to audition a voice.
// https://elevenlabs.io/docs/help-center/product/voices/my-voices/what-are-legacy-voices
const base = 'https://storage.googleapis.com/eleven-public-prod/premade/voices/';

export interface VoicePreview { url: string; accent: string; legacy?: boolean }
export type NarrationVoice = typeof NARRATION_VOICES[number];

export const VOICE_PREVIEWS: Record<NarrationVoice, VoicePreview> = {
  Alice: { accent: 'British', url: base + 'Xb7hH8MSUJpSbSDYk0k2/d10f7534-11f6-41fe-a012-2de1e482d336.mp3' },
  Aria: { accent: 'American', url: base + '9BWtsMINqrJLrRacOk9x/405766b8-1f4e-4d3c-aba1-6f25333823ec.mp3', legacy: true },
  Bill: { accent: 'American', url: base + 'pqHfZKP75CvOlQylNhV4/d782b3ff-84ba-4029-848c-acf01285524d.mp3' },
  Brian: { accent: 'American', url: base + 'nPczCjzI2devNBz1zQrb/2dd3e72c-4fd3-42f1-93ea-abc5d4e5aa1d.mp3' },
  Callum: { accent: 'American', url: base + 'N2lVS1w4EtoT3dr4eOWO/ac833bd8-ffda-4938-9ebc-b0f99ca25481.mp3' },
  Charlie: { accent: 'Australian', url: base + 'IKne3meq5aSn9XLyUdCD/102de6f2-22ed-43e0-a1f1-111fa75c5481.mp3' },
  Charlotte: { accent: 'British', url: base + 'XB0fDUnXU5powFXDhCwa/942356dc-f10d-4d89-bda5-4f8505ee038b.mp3', legacy: true },
  Chris: { accent: 'American', url: base + 'iP95p4xoKVk53GoZ742B/3f4bde72-cc48-40dd-829f-57fbf906f4d7.mp3' },
  Daniel: { accent: 'British', url: base + 'onwK4e9ZLuTAKqWW03F9/7eee0236-1a72-4b86-b303-5dcadc007ba9.mp3' },
  Eric: { accent: 'American', url: base + 'cjVigY5qzO86Huf0OWal/d098fda0-6456-4030-b3d8-63aa048c9070.mp3' },
  George: { accent: 'British', url: base + 'JBFqnCBsd6RMkjVDRZzb/e6206d1a-0721-4787-aafb-06a6e705cac5.mp3' },
  Jessica: { accent: 'American', url: base + 'cgSgspJ2msm6clMCkdW9/56a97bf8-b69b-448f-846c-c3a11683d45a.mp3' },
  Laura: { accent: 'American', url: base + 'FGY2WhTYpPnrIDTdsKH5/67341759-ad08-41a5-be6e-de12fe448618.mp3' },
  Liam: { accent: 'American', url: base + 'TX3LPaxmHKxFdv7VOQHJ/63148076-6363-42db-aea8-31424308b92c.mp3' },
  Lily: { accent: 'British', url: base + 'pFZP5JQG7iQjIQuC4Bku/89b68b35-b3dd-4348-a84a-a3c13a3c2b30.mp3' },
  Matilda: { accent: 'American', url: base + 'XrExE9yKIg1WjnnlVkGX/b930e18d-6b4d-466e-bab2-0ae97c6d8535.mp3' },
  Rachel: { accent: 'American', url: base + '21m00Tcm4TlvDq8ikWAM/df6788f9-5c96-470d-8312-aab3b3d8f50a.mp3', legacy: true },
  River: { accent: 'American', url: base + 'SAz9YHcvj6GT2YYXdXww/e6c95f0b-2227-491a-b3d7-2249240decb7.mp3' },
  Roger: { accent: 'American', url: base + 'CwhRBWXzGAHq8TQ4Fs17/58ee3ff5-f6f2-4628-93b8-e38eb31806b0.mp3' },
  Sarah: { accent: 'American', url: base + 'EXAVITQu4vr4xnSDxMaL/01a3e33c-6e99-4ee7-8543-ff2216a32186.mp3' },
  Will: { accent: 'American', url: base + 'bIHbv24MWmeRgasZH58o/8caf8f3d-ad29-4980-af41-53f20c72d7a4.mp3' },
};

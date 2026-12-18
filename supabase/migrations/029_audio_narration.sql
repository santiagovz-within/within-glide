-- Each recording session keeps its editable script and take selections under
-- the same owner policies as its title. Audio files remain in private storage.
ALTER TABLE public.chat_sessions ADD COLUMN IF NOT EXISTS narration jsonb;

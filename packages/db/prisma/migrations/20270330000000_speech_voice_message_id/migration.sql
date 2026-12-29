-- Groups the utterances of one spoken reply so free voice limits count replies, not sentences.
-- Nullable and additive: the previous release neither writes nor reads it.
ALTER TABLE speech_costs ADD COLUMN "voiceMessageId" TEXT;

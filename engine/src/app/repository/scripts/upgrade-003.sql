-- Several providers (ADR-0010): DeepSeek, OpenAI and OpenRouter.
-- Every spend event recorded before this script was a DeepSeek call.
ALTER TABLE spend_events ADD COLUMN provider text NOT NULL DEFAULT 'deepseek'
  CHECK (provider IN ('deepseek', 'openai', 'openrouter'));
ALTER TABLE spend_events ALTER COLUMN provider DROP DEFAULT;

-- Providers without time-of-day prices are recorded as 'flat'.
ALTER TABLE spend_events DROP CONSTRAINT spend_events_tariff_check;
ALTER TABLE spend_events ADD CONSTRAINT spend_events_tariff_check CHECK (tariff IN ('peak', 'off_peak', 'flat'));

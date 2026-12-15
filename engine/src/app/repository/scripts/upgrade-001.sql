-- One row per model call that cost money. The budget guardrail sums this table.
-- Columns mirror what the DeepSeek API reports in `usage`, plus the price table used to compute `usd`.
CREATE TABLE spend_events (
  id                      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at             timestamptz NOT NULL,
  model                   text        NOT NULL,
  tariff                  text        NOT NULL CHECK (tariff IN ('peak', 'off_peak')),
  cache_hit_input_tokens  bigint      NOT NULL CHECK (cache_hit_input_tokens >= 0),
  cache_miss_input_tokens bigint      NOT NULL CHECK (cache_miss_input_tokens >= 0),
  output_tokens           bigint      NOT NULL CHECK (output_tokens >= 0),
  -- Plain numeric on purpose: no rounding, so many tiny costs still add up exactly.
  usd                     numeric     NOT NULL CHECK (usd >= 0),
  price_table             text        NOT NULL,
  run_id                  text
);

-- The guardrail only ever asks for "spend between two instants".
CREATE INDEX spend_events_occurred_at_idx ON spend_events (occurred_at);

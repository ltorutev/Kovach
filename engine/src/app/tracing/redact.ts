/** What replaces a secret wherever it would be written. */
export const REDACTED = '[REDACTED]';
/** Tool arguments and results above this many characters are cut in span attributes (the full text is in messages.jsonl). */
export const MAX_ATTRIBUTE_CHARS = 2_000;

/**
 * Replaces every occurrence of each secret with REDACTED. Secrets shorter than 4 characters are ignored:
 * replacing them would mangle ordinary text and they protect nothing.
 */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= 4) out = out.split(secret).join(REDACTED);
  }
  return out;
}

/** Cuts text longer than `max` characters and says how much was dropped. */
export function truncate(text: string, max = MAX_ATTRIBUTE_CHARS): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}… [${text.length - max} more characters]`, truncated: true };
}

export const REDACTED = '[REDACTED]';

export const MAX_ATTRIBUTE_CHARS = 2_000;

export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= 4) out = out.split(secret).join(REDACTED);
  }
  return out;
}

export function truncate(text: string, max = MAX_ATTRIBUTE_CHARS): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}… [${text.length - max} more characters]`, truncated: true };
}

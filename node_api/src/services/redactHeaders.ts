// node_api/src/services/redactHeaders.ts
// Header redaction for any request log or APM field (task B-O03). Credentials must never be
// written to logs. Nothing logs request headers yet; any future logger must call this first.

const SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-refresh-token',
  'cookie',
  'set-cookie',
]);

export const REDACTED = '[REDACTED]';

/** Returns a copy of headers with credential values replaced. Header names match case-insensitively. */
export function redactHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = SENSITIVE_HEADERS.has(name.toLowerCase()) ? REDACTED : value;
  }
  return out;
}

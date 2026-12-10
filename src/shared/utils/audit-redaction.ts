export const AUDIT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REDACTED = '[REDACTED]';
const sensitiveKey = /password|secret|token|authorization|cookie|credential|privatekey|apikey|document|attachment|passport|nationalid|bank|account|beneficiary|routing|iban|swift|destination|wallet|card|cvv|cvc|recoverycode|mfa|totp/i;

/** Defense in depth, not permission to submit arbitrary request bodies as metadata. */
export function redactAuditValue(value: unknown, depth = 0, seen = new WeakSet<object>()): any {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    if (/(?:https?|s3|gs):\/\/|data:|(?:^|[\s"'=])\/(?:storage|uploads|documents)\/|bearer\s|eyJ[\w-]+\.[\w-]+\.[\w-]+|(?:password|secret|token|signature|api[_-]?key)\s*[:=]/i.test(value)) {
      return REDACTED;
    }
    return value.slice(0, 2000);
  }
  if (typeof value !== 'object' || depth >= 8 || seen.has(value)) return REDACTED;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.slice(0, 100).map(item => redactAuditValue(item, depth + 1, seen));
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return REDACTED;
  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value).slice(0, 100)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
    output[key] = sensitiveKey.test(key.replace(/[^a-z0-9]/gi, ''))
      ? REDACTED
      : redactAuditValue(child, depth + 1, seen);
  }
  return output;
}

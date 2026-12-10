/**
 * Hardened CSV serialization (Task 27).
 *
 * - Every cell is quoted when it contains a comma, quote or line break.
 * - Spreadsheet formula injection is neutralized: cells whose first
 *   non-space character is one of = + - @ | % (or that start with a tab or
 *   carriage return) are prefixed with a single quote so spreadsheet
 *   applications treat them as text.
 * - Objects are JSON-encoded then escaped like any other cell.
 */

function stringifyCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export function escapeCsvCell(value: unknown): string {
  const text = stringifyCell(value);
  const neutralized = /^[\t\r]/.test(text) || /^\s*[=+\-@|%]/.test(text)
    ? `'${text}`
    : text;
  return /[",\n\r]/.test(neutralized)
    ? `"${neutralized.replace(/"/g, '""')}"`
    : neutralized;
}

export function toCsv(
  headers: string[],
  rows: Array<Record<string, unknown>>,
): string {
  const lines = [
    headers.map((header) => escapeCsvCell(header)).join(','),
    ...rows.map((row) => headers.map((header) => escapeCsvCell(row[header])).join(',')),
  ];
  return lines.join('\r\n');
}

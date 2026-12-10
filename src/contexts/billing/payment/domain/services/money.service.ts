import { UnprocessableEntityException } from '@nestjs/common';

/**
 * Currency-safe money conversion (Task 17). Amounts are handled as decimal
 * strings and bigint minor units — never binary floats. Currencies whose
 * exponent exceeds the 2-decimal storage precision are rejected until
 * storage/gateway handling expands together.
 */
export const CURRENCY_EXPONENTS: Record<string, number> = {
  NGN: 2,
  USD: 2,
  EUR: 2,
  GBP: 2,
  GHS: 2,
  KES: 2,
  ZAR: 2,
  JPY: 0,
};

export function currencyExponent(currency: string): number {
  const exponent = CURRENCY_EXPONENTS[currency?.toUpperCase()];
  if (exponent === undefined) {
    throw new UnprocessableEntityException(`Unsupported currency: ${currency}`);
  }
  return exponent;
}

function parseDecimal(value: string | number): { negative: boolean; int: string; frac: string } {
  const text = typeof value === 'number' ? value.toFixed(8).replace(/\.?0+$/, '') : String(value).trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) {
    throw new UnprocessableEntityException(`Invalid monetary amount: ${value}`);
  }
  return { negative: match[1] === '-', int: match[2], frac: match[3] ?? '' };
}

/** Convert a decimal amount to integer minor units (string of digits). Rejects over-precision. */
export function toMinorUnits(value: string | number, currency: string): string {
  const exponent = currencyExponent(currency);
  const { negative, int, frac } = parseDecimal(value);
  const padded = (frac + '0'.repeat(exponent)).slice(0, exponent);
  const remainder = frac.slice(exponent);
  if (/[1-9]/.test(remainder)) {
    throw new UnprocessableEntityException(
      `Amount ${value} cannot be represented exactly in ${currency.toUpperCase()} minor units`,
    );
  }
  const minor = BigInt(int + padded || '0');
  return (negative && minor !== 0n ? '-' : '') + minor.toString();
}

/** Convert integer minor units back to a canonical decimal string. */
export function fromMinorUnits(minor: string | bigint, currency: string): string {
  const exponent = currencyExponent(currency);
  const value = BigInt(minor);
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(exponent + 1, '0');
  const int = exponent === 0 ? digits : digits.slice(0, -exponent);
  const frac = exponent === 0 ? '' : digits.slice(-exponent);
  return `${negative ? '-' : ''}${int}${exponent ? `.${frac}` : ''}`;
}

/** Sum decimal strings in minor units, returning a decimal string in the same currency. */
export function sumMinorUnits(amounts: Array<string | number>, currency: string): string {
  let total = 0n;
  for (const amount of amounts) {
    total += BigInt(toMinorUnits(amount, currency));
  }
  return fromMinorUnits(total, currency);
}

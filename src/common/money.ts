/** Convertit « 19.90 » en plus petite unité (1990 si 2 décimales) ; null si la devise n'admet pas ces décimales. */
export function toMinor(amount: string, digits: number): number | null {
  const m = /^(\d{1,10})(?:\.(\d{1,3}))?$/.exec(amount);
  if (!m) return null;
  const decimals = m[2] ?? '';
  if (decimals.length > digits) return null;
  return Number(m[1] + decimals.padEnd(digits, '0'));
}

export function fromMinor(minor: number | string, digits: number): string {
  const s = String(minor).padStart(digits + 1, '0');
  return digits === 0 ? s : `${s.slice(0, -digits)}.${s.slice(-digits)}`;
}

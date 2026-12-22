// Money rounding for invoice totals and balances.
//
// Stored amounts are currency values with 2 decimal places. Raw float
// arithmetic leaks artifacts into the store (3 * 0.1 = 0.30000000000000004,
// 100 * 0.07 = 7.000000000000001), which then poison balances, remaining
// amounts and equality checks. Every computed money value that gets
// stored passes through roundMoney first.

/** Round a money value to 2 decimal places. Non-finite input -> 0. */
export function roundMoney(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(Math.abs(value) * 100) / 100;
  return value < 0 ? -rounded : rounded;
}

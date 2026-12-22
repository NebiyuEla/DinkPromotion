// Refund the customer's paid amount in proportion to the undelivered units.
// Invalid provider data must never trigger a credit.
export function partialRefundMinor(paidMinor: number, quantity: number, remains: string | null): number | null {
  if (!Number.isSafeInteger(paidMinor) || paidMinor <= 0 ||
      !Number.isSafeInteger(quantity) || quantity <= 0 ||
      remains === null || !/^\d+$/.test(remains.trim())) return null;
  const remaining = Number(remains.trim());
  if (!Number.isSafeInteger(remaining) || remaining <= 0 || remaining > quantity) return null;
  const numerator = BigInt(paidMinor) * BigInt(remaining);
  return Number((numerator + BigInt(Math.floor(quantity / 2))) / BigInt(quantity));
}

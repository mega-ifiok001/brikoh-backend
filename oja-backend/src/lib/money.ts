/** Exact minor-unit money helpers. Use decimal strings at API boundaries
 * and integer minor units for internal payment accounting. */
export function nairaToKobo(amount: string): bigint {
  const normalized = amount.trim();
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/.exec(normalized);
  if (match === null) throw new Error("Amount must be a non-negative decimal with at most 2 places");

  const whole = BigInt(match[1]!);
  const fraction = BigInt((match[2] ?? "").padEnd(2, "0"));
  return whole * 100n + fraction;
}

export function koboToNaira(amount: bigint): string {
  if (amount < 0n) throw new Error("Amount cannot be negative");
  const naira = amount / 100n;
  const kobo = (amount % 100n).toString().padStart(2, "0");
  return `${naira}.${kobo}`;
}

/** Round half up to the nearest kobo using integer arithmetic only. */
export function calculateCommissionKobo(amountKobo: bigint, basisPoints: number): bigint {
  if (amountKobo < 0n) throw new Error("Amount cannot be negative");
  if (!Number.isInteger(basisPoints) || basisPoints < 0 || basisPoints > 10_000) {
    throw new Error("Commission basis points must be an integer from 0 to 10000");
  }

  return (amountKobo * BigInt(basisPoints) + 5_000n) / 10_000n;
}

import { z } from "zod";
import { validateOrThrow } from "../../lib/validate.js";

export { validateOrThrow };

export const marketplaceFeePayerSchema = z
  .object({
    feePayer: z.enum(["MERCHANT", "CUSTOMER"]),
  })
  .strict();

/**
 * Provider allowlist — the set of payment providers merchants may
 * configure. Adding a provider (OPAY, MONNIFY…) extends this enum AND
 * ships a matching lib/providers/<name>.ts implementation; no other
 * code changes.
 */
export const paymentProviderSchema = z.enum(["paystack"]);
export type PaymentProviderKey = z.infer<typeof paymentProviderSchema>;

/** Paystack keys always carry their mode segment: pk_test_ / pk_live_. */
const paystackPublicKeySchema = z
  .string()
  .regex(/^pk_(test|live)_[A-Za-z0-9]+$/, "publicKey must be a Paystack pk_ key");

const paystackSecretKeySchema = z
  .string()
  .regex(/^sk_(test|live)_[A-Za-z0-9]+$/, "secretKey must be a Paystack sk_ key");

export const setPaymentProviderSchema = z.object({
  provider: paymentProviderSchema,
  publicKey: paystackPublicKeySchema,
  secretKey: paystackSecretKeySchema,
});

export const setMerchantPaymentAccountSchema = z.object({
  bankCode: z.string().trim().min(2).max(32),
  accountNumber: z
    .string()
    .trim()
    .regex(/^\d{10}$/, "A Nigerian bank account number must contain 10 digits"),
});

/** The only view of payment credentials ever sent to clients. */
export interface PaymentProviderSettingsView {
  configured: boolean;
  provider: PaymentProviderKey;
  publicKey: string | null;
  secretKeyMasked: string | null;
  updatedAt: Date | null;
}

import { timingSafeEqual } from "node:crypto";
import { koboToNaira } from "../money.js";
import { PaymentProviderError } from "../paymentProvider.js";

export const FLUTTERWAVE_V3_API_BASE = "https://api.flutterwave.com/v3";

export interface FlutterwaveOptions {
  secretKey: string;
  webhookSecretHash?: string;
  apiBase?: string;
  fetchFn?: typeof fetch;
}

export interface FlutterwaveCheckoutInput {
  txReference: string;
  amountMinor: bigint;
  commissionMinor: bigint;
  subaccountId: string;
  email: string;
  redirectUrl: string;
  metadata: Record<string, string>;
}

export interface FlutterwaveVerifiedTransaction {
  id: string;
  txReference: string;
  status: "successful" | "failed" | "pending" | "unknown";
  amountMinor: bigint | null;
  currency: string | null;
  feeMinor: bigint | null;
  paidAt: string | null;
}

export interface FlutterwaveSubaccountInput {
  bankCode: string;
  accountNumber: string;
  businessName: string;
  businessMobile: string;
  businessEmail?: string;
  businessContact?: string;
  businessContactMobile?: string;
}

export interface FlutterwaveSubaccount {
  id: string;
  bankName: string | null;
}

type FlwEnvelope<T> = {
  status?: string;
  data?: T;
  error?: { code?: unknown; type?: unknown };
};

function safeProviderCode(payload: FlwEnvelope<unknown>): string | undefined {
  const rawCode = payload.error?.code ?? payload.error?.type;
  if (typeof rawCode !== "string") return undefined;
  const code = rawCode.replace(/[^a-zA-Z0-9_.:-]/g, "").slice(0, 64);
  return code.length > 0 ? code : undefined;
}

function parseProviderMoney(value: unknown): bigint | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const amount = String(value);
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/.exec(amount);
  if (match === null) return null;
  return BigInt(match[1]!) * 100n + BigInt((match[2] ?? "").padEnd(2, "0"));
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Flutterwave v3 adapter. This is deliberately separate from the legacy
 * Paystack-compatible PaymentProvider contract because split settlement,
 * merchant subaccounts, and platform-owned credentials have different
 * trust and lifecycle rules.
 */
export function createFlutterwaveProvider(options: FlutterwaveOptions) {
  const apiBase = options.apiBase ?? FLUTTERWAVE_V3_API_BASE;
  const fetchFn = options.fetchFn ?? ((...args: Parameters<typeof fetch>) => fetch(...args));

  async function request<T>(path: string, init?: { method?: "GET" | "POST" | "PUT"; body?: unknown }): Promise<T> {
    let response: Response;
    try {
      response = await fetchFn(`${apiBase}${path}`, {
        method: init?.method ?? "GET",
        headers: {
          Authorization: `Bearer ${options.secretKey}`,
          ...(init?.body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
    } catch {
      throw new PaymentProviderError(0, "Flutterwave is unreachable");
    }

    const payload = (await response.json().catch(() => ({}))) as FlwEnvelope<T>;
    if (!response.ok || payload.status !== "success" || payload.data === undefined) {
      throw new PaymentProviderError(
        response.status,
        "Flutterwave rejected the request",
        safeProviderCode(payload),
      );
    }
    return payload.data;
  }

  return {
    id: "flutterwave" as const,

    verifyWebhookSignature(signature: string | undefined): boolean {
      return typeof options.webhookSecretHash === "string" && typeof signature === "string"
        && safeEqual(signature, options.webhookSecretHash);
    },

    async initiateCheckout(input: FlutterwaveCheckoutInput): Promise<{ checkoutUrl: string }> {
      if (input.amountMinor <= 0n || input.commissionMinor < 0n || input.commissionMinor > input.amountMinor) {
        throw new PaymentProviderError(400, "Invalid payment allocation");
      }

      const merchantAllocation = input.amountMinor - input.commissionMinor;
      const data = await request<{ link?: string }>("/payments", {
        method: "POST",
        body: {
          tx_ref: input.txReference,
          amount: koboToNaira(input.amountMinor),
          currency: "NGN",
          redirect_url: input.redirectUrl,
          customer: { email: input.email },
          meta: input.metadata,
          subaccounts: [
            {
              id: input.subaccountId,
              // The fixed merchant allocation protects the seller share;
              // Flutterwave's fees are taken from Brikoh's remainder.
              transaction_charge_type: "flat_subaccount",
              transaction_charge: koboToNaira(merchantAllocation),
            },
          ],
        },
      });
      if (typeof data.link !== "string" || data.link.length === 0) {
        throw new PaymentProviderError(502, "Flutterwave returned no checkout URL");
      }
      return { checkoutUrl: data.link };
    },

    async verifyTransaction(transactionId: string): Promise<FlutterwaveVerifiedTransaction> {
      if (!/^\d+$/.test(transactionId)) {
        throw new PaymentProviderError(400, "Invalid Flutterwave transaction ID");
      }
      const data = await request<{
        id?: string | number;
        tx_ref?: string;
        status?: string;
        amount?: string | number;
        currency?: string;
        app_fee?: string | number;
        created_at?: string;
      }>(`/transactions/${encodeURIComponent(transactionId)}/verify`);
      const status = data.status === "successful" || data.status === "failed" || data.status === "pending"
        ? data.status
        : "unknown";
      return {
        id: String(data.id ?? transactionId),
        txReference: data.tx_ref ?? "",
        status,
        amountMinor: parseProviderMoney(data.amount),
        currency: data.currency ?? null,
        feeMinor: parseProviderMoney(data.app_fee),
        paidAt: data.created_at ?? null,
      };
    },

    async createSubaccount(input: FlutterwaveSubaccountInput): Promise<FlutterwaveSubaccount> {
      const data = await request<{
        subaccount_id?: string;
        bank_name?: string;
      }>("/subaccounts", {
        method: "POST",
        body: {
          account_bank: input.bankCode,
          account_number: input.accountNumber,
          business_name: input.businessName,
          business_mobile: input.businessMobile,
          ...(input.businessEmail ? { business_email: input.businessEmail } : {}),
          ...(input.businessContact ? { business_contact: input.businessContact } : {}),
          ...(input.businessContactMobile ? { business_contact_mobile: input.businessContactMobile } : {}),
          country: "NG",
          split_type: "percentage",
          split_value: 0.95,
        },
      });
      if (typeof data.subaccount_id !== "string" || data.subaccount_id.length === 0) {
        throw new PaymentProviderError(502, "Flutterwave returned no merchant subaccount ID");
      }
      return { id: data.subaccount_id, bankName: data.bank_name ?? null };
    },

    async resolveBankAccount(bankCode: string, accountNumber: string): Promise<{ accountName: string }> {
      const data = await request<{ account_name?: string }>("/accounts/resolve", {
        method: "POST",
        body: { account_bank: bankCode, account_number: accountNumber },
      });
      if (typeof data.account_name !== "string" || data.account_name.length === 0) {
        throw new PaymentProviderError(502, "Flutterwave could not verify the bank account");
      }
      return { accountName: data.account_name };
    },

    async listSubaccountSettlements(subaccountId: string, from: string, to: string, page: number) {
      const query = new URLSearchParams({
        subaccount_id: subaccountId,
        from,
        to,
        page: String(page),
      });
      return request<Array<{ id?: string | number; status?: string; processed_date?: string | null }>>(
        `/settlements?${query.toString()}`,
      );
    },

    async getSettlementTransactions(settlementId: string) {
      const data = await request<{
        id?: string | number;
        status?: string;
        processed_date?: string | null;
        transactions?: Array<{
          tx_ref?: string;
          status?: string;
          subaccount_settlement?: string | number;
        }>;
      }>(`/settlements/${encodeURIComponent(settlementId)}?page=1`);
      return {
        id: String(data.id ?? settlementId),
        status: data.status ?? "unknown",
        processedAt: data.processed_date ?? null,
        transactions: (data.transactions ?? []).map((transaction) => ({
          txReference: transaction.tx_ref ?? "",
          status: transaction.status ?? "unknown",
          merchantSettlement: parseProviderMoney(transaction.subaccount_settlement) ?? 0n,
        })),
      };
    },
  };
}

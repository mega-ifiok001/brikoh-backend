import { env } from "../../config/env.js";
import { Prisma } from "../../../generated/prisma/client.js";
import { AppError } from "../../lib/AppError.js";
import { createFlutterwaveProvider } from "../../lib/providers/flutterwave.js";
import { calculateCommissionKobo, nairaToKobo } from "../../lib/money.js";
import { getPrismaClient } from "../../lib/prisma.js";

export interface NewMarketplacePayment {
  storeId: string;
  orderId: string;
  idempotencyKey: string;
  requestHash: string;
  txReference: string;
  amount: string;
  /** Amount eligible for Brikoh commission; excludes delivery fees. */
  commissionableAmount?: string;
  commissionPayer?: "MERCHANT" | "CUSTOMER";
}

export function assertMarketplaceCheckoutEnabled(): void {
  if (!env.FLUTTERWAVE_ENABLE_MARKETPLACE) {
    throw new AppError(
      503,
      "MARKETPLACE_PAYMENTS_DISABLED",
      "Online payments are temporarily unavailable",
    );
  }
  if (
    env.FLUTTERWAVE_SECRET_KEY === undefined ||
    env.FLUTTERWAVE_WEBHOOK_SECRET_HASH === undefined
  ) {
    throw new AppError(
      503,
      "PAYMENT_PROVIDER_NOT_CONFIGURED",
      "Online payments are not configured",
    );
  }
}

export async function requireActiveMerchantSubaccount(storeId: string): Promise<string> {
  const account = await getPrismaClient().merchantPaymentAccount.findUnique({
    where: { storeId },
    select: { status: true, flutterwaveSubaccountId: true },
  });
  if (account?.status !== "ACTIVE" || account.flutterwaveSubaccountId === null) {
    throw new AppError(
      409,
      "MERCHANT_PAYMENT_ACCOUNT_REQUIRED",
      "Complete bank verification and Flutterwave setup before accepting online payments",
    );
  }
  return account.flutterwaveSubaccountId;
}

export async function createMarketplacePaymentAttempt(
  tx: Prisma.TransactionClient,
  input: NewMarketplacePayment,
): Promise<void> {
  const amountMinor = nairaToKobo(input.amount);
  const commissionableAmountMinor = nairaToKobo(input.commissionableAmount ?? input.amount);
  if (commissionableAmountMinor > amountMinor) {
    throw new AppError(
      400,
      "INVALID_COMMISSION_BASE",
      "Commission base cannot exceed the payment amount",
    );
  }
  const commissionBasisPoints = env.FLUTTERWAVE_MARKETPLACE_COMMISSION_BPS;
  const commissionMinor = calculateCommissionKobo(commissionableAmountMinor, commissionBasisPoints);
  await tx.marketplacePayment.create({
    data: {
      storeId: input.storeId,
      orderId: input.orderId,
      provider: "flutterwave",
      idempotencyKey: input.idempotencyKey,
      requestHash: input.requestHash,
      txReference: input.txReference,
      amountMinor,
      commissionableAmountMinor,
      commissionBasisPoints,
      commissionMinor,
      commissionPayer: input.commissionPayer ?? "MERCHANT",
    },
  });
}

export async function getMarketplacePaymentForReplay(storeId: string, idempotencyKey: string) {
  return getPrismaClient().marketplacePayment.findUnique({
    where: { storeId_idempotencyKey: { storeId, idempotencyKey } },
    include: { order: true },
  });
}

export async function initiateMarketplacePayment(
  paymentId: string,
  subaccountId: string,
  email: string,
  redirectUrl: string,
) {
  assertMarketplaceCheckoutEnabled();
  const prisma = getPrismaClient();
  const attempt = await prisma.marketplacePayment.findUnique({ where: { id: paymentId } });
  if (attempt === null) throw new AppError(404, "PAYMENT_NOT_FOUND", "Payment attempt not found");
  if (attempt.checkoutUrl !== null) return attempt.checkoutUrl;
  if (attempt.status !== "PENDING") {
    throw new AppError(
      409,
      "PAYMENT_ATTEMPT_NOT_RETRYABLE",
      "This payment attempt cannot be initiated again",
    );
  }

  const provider = createFlutterwaveProvider({
    secretKey: env.FLUTTERWAVE_SECRET_KEY!,
    webhookSecretHash: env.FLUTTERWAVE_WEBHOOK_SECRET_HASH!,
  });
  try {
    const { checkoutUrl } = await provider.initiateCheckout({
      txReference: attempt.txReference,
      amountMinor: attempt.amountMinor,
      commissionMinor: attempt.commissionMinor,
      subaccountId,
      email,
      redirectUrl,
      metadata: { orderId: attempt.orderId, storeId: attempt.storeId },
    });
    await prisma.$transaction(async (tx) => {
      await tx.marketplacePayment.updateMany({
        where: { id: paymentId, status: "PENDING", checkoutUrl: null },
        data: { checkoutUrl },
      });
      await tx.order.updateMany({
        where: { id: attempt.orderId, storeId: attempt.storeId, status: "PENDING" },
        data: { authorizationUrl: checkoutUrl },
      });
    });
    return checkoutUrl;
  } catch (error) {
    const status =
      typeof error === "object" && error !== null && "status" in error
        ? Number((error as { status: unknown }).status)
        : 0;
    const ambiguous = status === 0 || status >= 500;
    if (!ambiguous) {
      await prisma.$transaction(async (tx) => {
        await tx.marketplacePayment.updateMany({
          where: { id: paymentId, status: "PENDING", checkoutUrl: null },
          data: { status: "FAILED" },
        });
        await tx.order.updateMany({
          where: { id: attempt.orderId, storeId: attempt.storeId, status: "PENDING" },
          data: { status: "CANCELLED" },
        });
      });
    }
    throw new AppError(
      ambiguous ? 409 : 502,
      ambiguous ? "PAYMENT_INITIATION_UNKNOWN" : "PAYMENT_PROVIDER_ERROR",
      ambiguous
        ? "Flutterwave's checkout result is unclear; the payment is being reconciled. Do not start another attempt yet"
        : "Flutterwave could not start checkout; start a new attempt",
    );
  }
}

export async function getMerchantSettlementViews(storeId: string) {
  const payments = await getPrismaClient().marketplacePayment.findMany({
    where: { storeId },
    include: { order: { select: { total: true } } },
    orderBy: { createdAt: "desc" },
  });
  return payments.map((payment) => ({
    orderId: payment.orderId,
    reference: payment.txReference,
    total: payment.order.total.toFixed(2),
    currency: payment.currency,
    transactionStatus:
      payment.status === "SUCCEEDED" ||
      payment.status === "REFUND_PENDING" ||
      payment.status === "PARTIALLY_REFUNDED" ||
      payment.status === "REFUNDED" ||
      payment.status === "DISPUTED" ||
      payment.status === "REVERSED"
        ? "success"
        : payment.status === "FAILED" || payment.status === "EXPIRED"
          ? "failed"
          : "pending",
    paidAt: payment.verifiedAt,
    settlement: {
      status: payment.settlementStatus,
      settledAt: payment.settledAt,
      detail:
        payment.settlementStatus === "SETTLED"
          ? "Flutterwave confirmed merchant settlement"
          : payment.settlementStatus === "PENDING"
            ? "Payment succeeded; merchant settlement confirmation is pending"
            : payment.settlementStatus === "NOT_STARTED"
              ? "Payment has not succeeded; settlement has not started"
              : payment.settlementStatus === "UNKNOWN"
                ? "Settlement status needs reconciliation"
                : "Flutterwave reported a settlement failure",
    },
  }));
}

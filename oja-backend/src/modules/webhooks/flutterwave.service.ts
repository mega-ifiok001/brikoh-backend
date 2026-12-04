import { Prisma } from "../../../generated/prisma/client.js";
import { env } from "../../config/env.js";
import { AppError } from "../../lib/AppError.js";
import { koboToNaira } from "../../lib/money.js";
import { createFlutterwaveProvider } from "../../lib/providers/flutterwave.js";
import { getPrismaClient } from "../../lib/prisma.js";
import { markOrderPaidAndDecrementStock } from "./service.js";
import { flutterwaveWebhookSchema, validateOrThrow, type FlutterwaveWebhookPayload } from "./schemas.js";

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

/**
 * Handles only Flutterwave payment events for marketplace attempts. It
 * authenticates the configured secret hash, verifies the transaction by ID,
 * compares the verified values to Brikoh's immutable attempt, and applies
 * order + ledger effects in one transaction. No wallet is credited.
 */
export async function handleFlutterwaveMarketplaceWebhook(
  rawBody: Buffer,
  signature: string,
): Promise<{ outcome: "PROCESSED" | "DUPLICATE" | "IGNORED" }> {
  if (env.FLUTTERWAVE_SECRET_KEY === undefined || env.FLUTTERWAVE_WEBHOOK_SECRET_HASH === undefined) {
    throw new AppError(503, "PAYMENT_PROVIDER_NOT_CONFIGURED", "Flutterwave webhook is not configured");
  }

  let payload: FlutterwaveWebhookPayload;
  try {
    payload = validateOrThrow(flutterwaveWebhookSchema, JSON.parse(rawBody.toString("utf8")));
  } catch (error) {
    if (error instanceof SyntaxError) throw new AppError(400, "VALIDATION_ERROR", "Malformed JSON body");
    throw error;
  }

  const provider = createFlutterwaveProvider({
    secretKey: env.FLUTTERWAVE_SECRET_KEY,
    webhookSecretHash: env.FLUTTERWAVE_WEBHOOK_SECRET_HASH,
  });
  if (!provider.verifyWebhookSignature(signature)) {
    throw new AppError(401, "INVALID_SIGNATURE", "Webhook signature verification failed");
  }
  if (payload.event !== "charge.completed") return { outcome: "IGNORED" };

  const prisma = getPrismaClient();
  const transactionId = String(payload.data.id);
  const existingEvent = await prisma.webhookEvent.findUnique({
    where: { provider_externalEventId: { provider: "flutterwave", externalEventId: transactionId } },
  });
  if (existingEvent !== null) return { outcome: "DUPLICATE" };

  const attempt = await prisma.marketplacePayment.findUnique({
    where: { txReference: payload.data.tx_ref },
  });
  if (attempt === null) throw new AppError(404, "PAYMENT_NOT_FOUND", "No payment matches this Flutterwave reference");

  const verified = await provider.verifyTransaction(transactionId);
  const verifiedAmount = verified.amountMinor;
  const verificationMismatch =
    verified.id !== transactionId
    || verified.txReference !== attempt.txReference
    || verified.amountMinor !== attempt.amountMinor
    || verified.currency !== attempt.currency;
  if (verificationMismatch) {
    const mismatchPayload: Prisma.InputJsonValue = {
      event: payload.event,
      data: {
        id: transactionId,
        tx_ref: payload.data.tx_ref,
        verified_tx_ref: verified.txReference,
        verified_amount_minor: verified.amountMinor?.toString() ?? null,
        verified_currency: verified.currency,
      },
    };
    try {
      await prisma.$transaction(async (tx) => {
        const event = await tx.webhookEvent.create({
          data: {
            storeId: attempt.storeId,
            provider: "flutterwave",
            externalEventId: transactionId,
            payload: mismatchPayload,
            status: "PENDING",
          },
        });
        await tx.marketplacePayment.updateMany({
          where: { id: attempt.id, status: "PENDING" },
          data: {
            status: "DISPUTED",
            settlementStatus: "UNKNOWN",
            providerTransactionId: transactionId,
            verifiedAt: new Date(),
          },
        });
        await tx.webhookEvent.update({
          where: { id: event.id },
          data: { status: "PROCESSED", processedAt: new Date() },
        });
      });
    } catch (error) {
      if (isUniqueViolation(error)) return { outcome: "DUPLICATE" };
      throw error;
    }
    return { outcome: "PROCESSED" };
  }
  if (verified.status !== "successful" && verified.status !== "failed") {
    throw new AppError(409, "PAYMENT_NOT_FINAL", "Flutterwave has not reported a final transaction result");
  }

  const sanitizedPayload: Prisma.InputJsonValue = {
    event: payload.event,
    data: {
      id: transactionId,
      tx_ref: payload.data.tx_ref,
      status: verified.status,
      amount: verifiedAmount === null ? null : verifiedAmount.toString(),
      currency: verified.currency,
      app_fee: verified.feeMinor?.toString() ?? null,
    },
  };

  let fulfilled = false;
  try {
    await prisma.$transaction(async (tx) => {
      const event = await tx.webhookEvent.create({
        data: {
          storeId: attempt.storeId,
          provider: "flutterwave",
          externalEventId: transactionId,
          payload: sanitizedPayload,
          status: "PENDING",
        },
      });

      if (verified.status === "failed") {
        await tx.marketplacePayment.updateMany({
          where: { id: attempt.id, status: "PENDING" },
          data: { status: "FAILED" },
        });
        await tx.order.updateMany({
          where: { id: attempt.orderId, storeId: attempt.storeId, status: "PENDING" },
          data: { status: "FAILED" },
        });
      } else {
        const updated = await tx.marketplacePayment.updateMany({
          where: { id: attempt.id, status: "PENDING" },
          data: {
            status: "SUCCEEDED",
            providerTransactionId: transactionId,
            providerFeeMinor: verified.feeMinor,
            verifiedAt: verified.paidAt !== null && !Number.isNaN(Date.parse(verified.paidAt))
              ? new Date(verified.paidAt)
              : new Date(),
            settlementStatus: "PENDING",
          },
        });
        if (updated.count === 1) {
          fulfilled = await markOrderPaidAndDecrementStock(tx, attempt.orderId, attempt.storeId, {
            amountPaid: new Prisma.Decimal(koboToNaira(attempt.amountMinor)),
          });

          const merchantAllocation = attempt.amountMinor - attempt.commissionMinor;
          const postings = [
            { accountCode: "FLUTTERWAVE_CLEARING_RECEIVABLE", direction: "DEBIT" as const, amountMinor: attempt.amountMinor },
            ...(merchantAllocation > 0n
              ? [{ accountCode: "MERCHANT_SETTLEMENT_PAYABLE", direction: "CREDIT" as const, amountMinor: merchantAllocation }]
              : []),
            ...(attempt.commissionMinor > 0n
              ? [{ accountCode: "BRIKOH_COMMISSION_REVENUE", direction: "CREDIT" as const, amountMinor: attempt.commissionMinor }]
              : []),
          ];
          await tx.paymentJournal.create({
            data: {
              storeId: attempt.storeId,
              sourceType: "ORDER_PAYMENT",
              sourceId: attempt.id,
              currency: attempt.currency,
              postings: { create: postings },
            },
          });
        }
      }

      await tx.webhookEvent.update({
        where: { id: event.id },
        data: { status: "PROCESSED", processedAt: new Date() },
      });
    });
  } catch (error) {
    if (isUniqueViolation(error)) return { outcome: "DUPLICATE" };
    throw error;
  }

  if (fulfilled) {
    const { notifyPaymentReceived, NOTIFICATION_REF_TYPES } = await import("../notifications/service.js");
    const { defaultAlertSender } = await import("../notifications/email.js");
    const { sendCustomerReceiptWithDefault } = await import("../receipts/service.js");
    await notifyPaymentReceived(defaultAlertSender(), attempt.storeId, NOTIFICATION_REF_TYPES.ORDER, attempt.orderId);
    await sendCustomerReceiptWithDefault(attempt.storeId, NOTIFICATION_REF_TYPES.ORDER, attempt.orderId);
  }
  return { outcome: "PROCESSED" };
}

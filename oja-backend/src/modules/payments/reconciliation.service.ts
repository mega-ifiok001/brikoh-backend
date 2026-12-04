import { env } from "../../config/env.js";
import { createFlutterwaveProvider } from "../../lib/providers/flutterwave.js";
import { getPrismaClient } from "../../lib/prisma.js";

let running = false;

function dateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Reconciles successful marketplace charges against Flutterwave settlement
 * batches for each merchant subaccount. A charge stays PENDING until a
 * completed provider settlement contains its exact Brikoh tx_ref.
 */
export async function reconcileFlutterwaveSettlements(now = new Date()): Promise<number> {
  if (running || env.FLUTTERWAVE_SECRET_KEY === undefined) return 0;
  running = true;
  try {
    const prisma = getPrismaClient();
    const unsettled = await prisma.marketplacePayment.findMany({
      where: {
        status: "SUCCEEDED",
        settlementStatus: { in: ["PENDING", "PARTIALLY_SETTLED", "UNKNOWN"] },
      },
      select: { id: true, storeId: true, txReference: true, createdAt: true },
      orderBy: { createdAt: "asc" },
    });
    if (unsettled.length === 0) return 0;

    const provider = createFlutterwaveProvider({
      secretKey: env.FLUTTERWAVE_SECRET_KEY,
      webhookSecretHash: env.FLUTTERWAVE_WEBHOOK_SECRET_HASH,
    });
    const byStore = new Map<string, typeof unsettled>();
    for (const payment of unsettled) {
      const rows = byStore.get(payment.storeId) ?? [];
      rows.push(payment);
      byStore.set(payment.storeId, rows);
    }

    let reconciled = 0;
    for (const [storeId, payments] of byStore) {
      // A provider outage or malformed settlement response for one merchant
      // must not prevent other merchants from reconciling in this sweep.
      try {
      const account = await prisma.merchantPaymentAccount.findUnique({
        where: { storeId },
        select: { status: true, flutterwaveSubaccountId: true },
      });
      if (account?.status !== "ACTIVE" || account.flutterwaveSubaccountId === null) continue;

      const refs = new Map(payments.map((payment) => [payment.txReference, payment]));
      const from = dateOnly(new Date(payments[0]!.createdAt.getTime() - 24 * 60 * 60 * 1000));
      const to = dateOnly(now);
      for (let page = 1; page <= 50; page++) {
        const settlements = await provider.listSubaccountSettlements(
          account.flutterwaveSubaccountId,
          from,
          to,
          page,
        );
        if (settlements.length === 0) break;

        for (const settlement of settlements) {
          if (settlement.id === undefined) continue;
          const details = await provider.getSettlementTransactions(String(settlement.id));
          const completed = details.status === "completed" || details.status === "completed-offline";
          for (const tx of details.transactions) {
            if (tx.txReference.length === 0 || tx.merchantSettlement <= 0n) continue;
            const payment = refs.get(tx.txReference);
            if (payment === undefined) continue;
            if (!completed || tx.status.toLowerCase() !== "successful") continue;
            const current = await prisma.marketplacePayment.findUnique({
              where: { id: payment.id },
              select: { amountMinor: true, commissionMinor: true, currency: true },
            });
            if (current === null) continue;
            const merchantAllocation = current.amountMinor - current.commissionMinor;
            const result = await prisma.$transaction(async (db) => {
              const updated = await db.marketplacePayment.updateMany({
                where: {
                  id: payment.id,
                  status: "SUCCEEDED",
                  settlementStatus: { not: "SETTLED" },
                },
                data: {
                  settlementStatus: "SETTLED",
                  flutterwaveSettlementId: details.id,
                  settledAt: details.processedAt !== null && !Number.isNaN(Date.parse(details.processedAt))
                    ? new Date(details.processedAt)
                    : now,
                },
              });
              if (updated.count === 1 && merchantAllocation > 0n) {
                await db.paymentJournal.create({
                  data: {
                    storeId,
                    sourceType: "MERCHANT_SETTLEMENT",
                    sourceId: `${payment.id}:${details.id}`,
                    currency: current.currency,
                    postings: {
                      create: [
                        { accountCode: "MERCHANT_SETTLEMENT_PAYABLE", direction: "DEBIT", amountMinor: merchantAllocation },
                        { accountCode: "FLUTTERWAVE_CLEARING_RECEIVABLE", direction: "CREDIT", amountMinor: merchantAllocation },
                      ],
                    },
                  },
                });
              }
              return updated.count;
            });
            reconciled += result;
          }
        }
        if (settlements.length < 10) break;
      }
      } catch {
        console.error("[payments] Flutterwave settlement reconciliation failed for a merchant");
      }
    }
    return reconciled;
  } finally {
    running = false;
  }
}

export function startFlutterwaveSettlementSweep(): void {
  if (env.NODE_ENV === "test") return;
  const timer = setInterval(() => {
    void reconcileFlutterwaveSettlements().catch(() => {
      console.error("[payments] Flutterwave settlement reconciliation failed");
    });
  }, env.FLUTTERWAVE_SETTLEMENT_SWEEP_INTERVAL_MS);
  timer.unref();
}

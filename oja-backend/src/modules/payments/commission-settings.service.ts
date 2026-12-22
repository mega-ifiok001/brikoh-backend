import { env } from "../../config/env.js";
import { AppError } from "../../lib/AppError.js";
import { getPrismaClient } from "../../lib/prisma.js";
import { validateOrThrow } from "../../lib/validate.js";
import { logStoreActivity } from "../activity/service.js";
import { marketplaceFeePayerSchema } from "./schemas.js";

export async function getMarketplaceCommissionSettings(storeId: string) {
  const store = await getPrismaClient().store.findUnique({
    where: { id: storeId },
    select: { marketplaceFeePayer: true },
  });
  if (store === null) throw new AppError(404, "NOT_FOUND", "Store not found");
  return {
    feePayer: store.marketplaceFeePayer,
    rateBasisPoints: env.FLUTTERWAVE_MARKETPLACE_COMMISSION_BPS,
    commissionBase: "DISCOUNTED_PRODUCT_SUBTOTAL" as const,
    deliveryIncludedInCommissionBase: false,
    appliesTo: "FLUTTERWAVE_CHECKOUT" as const,
  };
}

export async function updateMarketplaceCommissionSettings(
  storeId: string,
  staffMemberId: string | undefined,
  input: unknown,
) {
  const { feePayer } = validateOrThrow(marketplaceFeePayerSchema, input);
  const prisma = getPrismaClient();
  await prisma.$transaction(async (tx) => {
    const current = await tx.store.findUnique({
      where: { id: storeId },
      select: { marketplaceFeePayer: true },
    });
    if (current === null) throw new AppError(404, "NOT_FOUND", "Store not found");
    await tx.store.update({ where: { id: storeId }, data: { marketplaceFeePayer: feePayer } });
    await logStoreActivity(tx, {
      storeId,
      staffMemberId: staffMemberId ?? null,
      action: "store.payments.commission_settings.updated",
      detail: { oldFeePayer: current.marketplaceFeePayer, feePayer },
    });
  });
  return getMarketplaceCommissionSettings(storeId);
}

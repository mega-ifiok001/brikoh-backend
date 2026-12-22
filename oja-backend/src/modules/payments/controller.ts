import type { NextFunction, Request, Response } from "express";
import { AppError } from "../../lib/AppError.js";
import {
  configureMerchantPaymentAccount,
  getMerchantPaymentAccount,
} from "./merchantAccount.service.js";
import { getMerchantSettlementViews } from "./marketplace.service.js";
import {
  getMarketplaceCommissionSettings,
  updateMarketplaceCommissionSettings,
} from "./commission-settings.service.js";

function requireTenant(req: Request): { storeId: string } {
  const tenant = req.tenant;
  if (tenant === undefined) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }
  return { storeId: tenant.storeId };
}

/** GET /api/dashboard/payments/commission-settings */
export async function getMarketplaceCommissionSettingsHandler(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { storeId } = requireTenant(req);
    res.status(200).json(await getMarketplaceCommissionSettings(storeId));
  } catch (err) {
    next(err);
  }
}

/** PUT /api/dashboard/payments/commission-settings */
export async function updateMarketplaceCommissionSettingsHandler(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { storeId } = requireTenant(req);
    res
      .status(200)
      .json(
        await updateMarketplaceCommissionSettings(storeId, req.tenant?.staffMemberId, req.body),
      );
  } catch (err) {
    next(err);
  }
}

/** GET /api/dashboard/payments/settlements */
export async function getSettlementStatusesHandler(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { storeId } = requireTenant(req);
    res.status(200).json({ settlements: await getMerchantSettlementViews(storeId) });
  } catch (err) {
    next(err);
  }
}

/** GET /api/dashboard/payments/merchant-account */
export async function getMerchantPaymentAccountHandler(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { storeId } = requireTenant(req);
    res.status(200).json(await getMerchantPaymentAccount(storeId));
  } catch (err) {
    next(err);
  }
}

/** PUT /api/dashboard/payments/merchant-account */
export async function configureMerchantPaymentAccountHandler(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { storeId } = requireTenant(req);
    res.status(200).json(await configureMerchantPaymentAccount(storeId, req.body));
  } catch (err) {
    next(err);
  }
}

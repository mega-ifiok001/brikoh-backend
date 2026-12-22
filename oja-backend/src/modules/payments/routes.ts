import { Router } from "express";
import { rateLimit } from "../../middleware/rateLimit.js";
import {
  getMerchantPaymentAccountHandler,
  getSettlementStatusesHandler,
  configureMerchantPaymentAccountHandler,
  getMarketplaceCommissionSettingsHandler,
  updateMarketplaceCommissionSettingsHandler,
} from "./controller.js";

const paymentsRouter: Router = Router();

paymentsRouter.get("/settlements", getSettlementStatusesHandler);
paymentsRouter.get("/commission-settings", getMarketplaceCommissionSettingsHandler);
paymentsRouter.put(
  "/commission-settings",
  rateLimit({ windowMs: 60_000, max: 30 }),
  updateMarketplaceCommissionSettingsHandler,
);
paymentsRouter.get("/merchant-account", getMerchantPaymentAccountHandler);
paymentsRouter.put(
  "/merchant-account",
  rateLimit({ windowMs: 60_000, max: 5 }),
  configureMerchantPaymentAccountHandler,
);

export { paymentsRouter };

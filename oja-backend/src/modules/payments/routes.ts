import { Router } from "express";
import { rateLimit } from "../../middleware/rateLimit.js";
import {
  getMerchantPaymentAccountHandler,
  getSettlementStatusesHandler,
  configureMerchantPaymentAccountHandler,
} from "./controller.js";

const paymentsRouter: Router = Router();

paymentsRouter.get("/settlements", getSettlementStatusesHandler);
paymentsRouter.get("/merchant-account", getMerchantPaymentAccountHandler);
paymentsRouter.put(
  "/merchant-account",
  rateLimit({ windowMs: 60_000, max: 5 }),
  configureMerchantPaymentAccountHandler,
);

export { paymentsRouter };

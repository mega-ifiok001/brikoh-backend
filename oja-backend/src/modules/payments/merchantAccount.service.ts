import { env } from "../../config/env.js";
import { AppError } from "../../lib/AppError.js";
import { createFlutterwaveProvider } from "../../lib/providers/flutterwave.js";
import { PaymentProviderError } from "../../lib/paymentProvider.js";
import { getPrismaClient } from "../../lib/prisma.js";
import { decryptSecret, encryptSecret } from "../../lib/secrets.js";
import { validateOrThrow } from "../../lib/validate.js";
import { setMerchantPaymentAccountSchema } from "./schemas.js";

type MerchantAccountRecord = {
  status: "CREATING" | "ACTIVE" | "FAILED" | "UNKNOWN" | "SUSPENDED";
  bankName: string;
  accountName: string;
  accountNumberLast4: string;
  verifiedAt: Date | null;
  activatedAt: Date | null;
  updatedAt: Date;
};

function toView(account: MerchantAccountRecord) {
  return {
    status: account.status,
    bankName: account.bankName,
    accountName: account.accountName,
    accountNumberMasked: `••••${account.accountNumberLast4}`,
    verifiedAt: account.verifiedAt,
    activatedAt: account.activatedAt,
    updatedAt: account.updatedAt,
  };
}

function provider() {
  if (env.FLUTTERWAVE_SECRET_KEY === undefined) {
    throw new AppError(503, "PAYMENT_PROVIDER_NOT_CONFIGURED", "Flutterwave is not configured");
  }
  return createFlutterwaveProvider({
    secretKey: env.FLUTTERWAVE_SECRET_KEY,
    webhookSecretHash: env.FLUTTERWAVE_WEBHOOK_SECRET_HASH,
  });
}

function prismaErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

async function activeOrConflict(storeId: string, bankCode: string, accountNumber: string) {
  const prisma = getPrismaClient();
  const current = await prisma.merchantPaymentAccount.findUnique({ where: { storeId } });
  if (current === null) return null;
  const sameDestination = current.bankCode === bankCode
    && decryptSecret(current.accountNumberEncrypted) === accountNumber;
  if (current.status === "ACTIVE" && sameDestination) return toView(current);
  if (current.status === "FAILED") return null;
  if (current.status === "ACTIVE") {
    throw new AppError(
      409,
      "MERCHANT_DESTINATION_CHANGE_REQUIRES_REVIEW",
      "Changing an active settlement bank account requires support review",
    );
  }
  throw new AppError(
    409,
    "MERCHANT_ACCOUNT_SETUP_IN_PROGRESS",
    "Merchant bank setup is still being processed; contact support before retrying",
  );
}

/**
 * Verifies the merchant's Nigerian bank account and creates its Flutterwave
 * subaccount. A timed-out create is recorded as UNKNOWN rather than retried:
 * v3 does not document request idempotency for subaccount creation, so an
 * automatic retry could create duplicate settlement destinations.
 */
export async function configureMerchantPaymentAccount(storeId: string, input: unknown) {
  const data = validateOrThrow(setMerchantPaymentAccountSchema, input);
  const alreadyActive = await activeOrConflict(storeId, data.bankCode, data.accountNumber);
  if (alreadyActive !== null) return alreadyActive;

  const prisma = getPrismaClient();
  const store = await prisma.store.findUnique({
    where: { id: storeId },
    select: {
      name: true,
      businessPhone: true,
      owner: { select: { account: { select: { email: true, firstName: true, lastName: true } } } },
    },
  });
  if (store === null) throw new AppError(404, "NOT_FOUND", "Store not found");

  const flw = provider();
  let accountName: string;
  try {
    ({ accountName } = await flw.resolveBankAccount(data.bankCode, data.accountNumber));
  } catch (error) {
    if (error instanceof PaymentProviderError) {
      // Keep provider diagnostics useful without logging bank details,
      // account names, raw response bodies, or credentials.
      console.error("[payments] Flutterwave bank-account lookup failed", {
        httpStatus: error.status,
        providerCode: error.providerCode ?? null,
      });
    } else {
      console.error("[payments] Flutterwave bank-account lookup failed unexpectedly");
    }
    if (
      error instanceof PaymentProviderError
      && (error.status === 0 || error.status === 429 || error.status >= 500)
    ) {
      throw new AppError(
        503,
        "BANK_VERIFICATION_UNAVAILABLE",
        "Flutterwave bank verification is temporarily unavailable; try again later",
      );
    }
    if (error instanceof PaymentProviderError && (error.status === 401 || error.status === 403)) {
      throw new AppError(
        503,
        "PAYMENT_PROVIDER_CONFIGURATION_ERROR",
        "Flutterwave bank verification is not available; check the configured credentials and account permissions",
      );
    }
    throw new AppError(422, "BANK_ACCOUNT_VERIFICATION_FAILED", "Flutterwave could not verify these bank details");
  }

  const encryptedAccountNumber = encryptSecret(data.accountNumber);
  const existing = await prisma.merchantPaymentAccount.findUnique({ where: { storeId } });
  let setupId: string;
  if (existing?.status === "FAILED") {
    const claimed = await prisma.merchantPaymentAccount.updateMany({
      where: { id: existing.id, status: "FAILED" },
      data: {
        status: "CREATING",
        bankCode: data.bankCode,
        bankName: data.bankCode,
        accountName,
        accountNumberEncrypted: encryptedAccountNumber,
        accountNumberLast4: data.accountNumber.slice(-4),
        verifiedAt: new Date(),
        lastErrorCode: null,
      },
    });
    if (claimed.count !== 1) {
      throw new AppError(409, "MERCHANT_ACCOUNT_SETUP_IN_PROGRESS", "Merchant bank setup is already being processed");
    }
    setupId = existing.id;
  } else {
    try {
      const row = await prisma.merchantPaymentAccount.create({
        data: {
          storeId,
          status: "CREATING",
          bankCode: data.bankCode,
          bankName: data.bankCode,
          accountName,
          accountNumberEncrypted: encryptedAccountNumber,
          accountNumberLast4: data.accountNumber.slice(-4),
          verifiedAt: new Date(),
        },
      });
      setupId = row.id;
    } catch (error) {
      if (prismaErrorCode(error) === "P2002") {
        const raced = await activeOrConflict(storeId, data.bankCode, data.accountNumber);
        if (raced !== null) return raced;
      }
      throw error;
    }
  }

  try {
    const subaccount = await flw.createSubaccount({
      bankCode: data.bankCode,
      accountNumber: data.accountNumber,
      businessName: store.name,
      businessMobile: store.businessPhone,
      ...(store.owner?.account.email ? { businessEmail: store.owner.account.email } : {}),
      ...(store.owner?.account.firstName || store.owner?.account.lastName
        ? { businessContact: [store.owner.account.firstName, store.owner.account.lastName].filter(Boolean).join(" ") }
        : {}),
      businessContactMobile: store.businessPhone,
    });
    const active = await prisma.merchantPaymentAccount.update({
      where: { id: setupId },
      data: {
        status: "ACTIVE",
        bankName: subaccount.bankName ?? data.bankCode,
        flutterwaveSubaccountId: subaccount.id,
        activatedAt: new Date(),
        lastErrorCode: null,
      },
    });
    return toView(active);
  } catch (error) {
    if (error instanceof PaymentProviderError) {
      console.error("[payments] Flutterwave subaccount creation failed", {
        httpStatus: error.status,
        providerCode: error.providerCode ?? null,
      });
    } else {
      console.error("[payments] Flutterwave subaccount creation failed unexpectedly");
    }
    const isAmbiguous =
      typeof error === "object"
      && error !== null
      && "status" in error
      && (Number((error as { status: unknown }).status) === 0 || Number((error as { status: unknown }).status) >= 500);
    await prisma.merchantPaymentAccount.update({
      where: { id: setupId },
      data: {
        status: isAmbiguous ? "UNKNOWN" : "FAILED",
        lastErrorCode: isAmbiguous ? "PROVIDER_RESULT_UNKNOWN" : "SUBACCOUNT_CREATE_FAILED",
      },
    });
    throw new AppError(
      isAmbiguous ? 409 : 502,
      isAmbiguous ? "MERCHANT_ACCOUNT_RECONCILIATION_REQUIRED" : "SUBACCOUNT_CREATE_FAILED",
      isAmbiguous
        ? "Flutterwave's result is unclear; contact support before retrying to avoid duplicate subaccounts"
        : "Flutterwave could not create a settlement account; verify the details and try again",
    );
  }
}

export async function getMerchantPaymentAccount(storeId: string) {
  const account = await getPrismaClient().merchantPaymentAccount.findUnique({ where: { storeId } });
  return account === null ? { configured: false, status: null } : { configured: true, ...toView(account) };
}

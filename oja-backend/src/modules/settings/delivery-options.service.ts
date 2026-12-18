import type { $Enums, Prisma } from "../../../generated/prisma/client.js";
import { AppError } from "../../lib/AppError.js";
import { getPrismaClient } from "../../lib/prisma.js";
import { validateOrThrow } from "../../lib/validate.js";
import { logStoreActivity } from "../activity/service.js";
import {
  deliveryOptionCreateSchema,
  deliveryOptionUpdateSchema,
  type DeliveryOptionCreateInput,
  type DeliveryOptionUpdateInput,
} from "./schemas.js";

/**
 * ============================================================
 * DELIVERY OPTIONS — the fulfilment choices at storefront checkout
 * ============================================================
 * A store's options ("Pick up at store", "Delivery Rider — ₦2,000"). The
 * buyer picks one at checkout and pays its `baseFee`; the fee is read from
 * this row, never from the client. Owner-only (the settings group).
 * Deleting an option is safe — orders freeze their own delivery snapshot,
 * so history never depends on this row. Phase 1 is flat-fee only.
 * ============================================================
 */

export interface DeliveryOptionView {
  id: string;
  name: string;
  kind: $Enums.DeliveryKind;
  provider: $Enums.DeliveryProvider;
  description: string | null;
  baseFee: string;
  isActive: boolean;
  sortOrder: number;
  pickupLocationId: string | null;
  pickupLocation: { id: string; name: string; address: string | null } | null;
  pickupAddressText: string | null;
  pickupInstructions: string | null;
  pickupHours: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const optionInclude = {
  pickupLocation: { select: { id: true, name: true, address: true } },
} satisfies Prisma.DeliveryOptionInclude;

type OptionRow = {
  id: string;
  name: string;
  kind: $Enums.DeliveryKind;
  provider: $Enums.DeliveryProvider;
  description: string | null;
  baseFee: { toFixed: (n: number) => string };
  isActive: boolean;
  sortOrder: number;
  pickupLocationId: string | null;
  pickupLocation: { id: string; name: string; address: string | null } | null;
  pickupAddressText: string | null;
  pickupInstructions: string | null;
  pickupHours: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function toView(row: OptionRow): DeliveryOptionView {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    provider: row.provider,
    description: row.description,
    baseFee: row.baseFee.toFixed(2),
    isActive: row.isActive,
    sortOrder: row.sortOrder,
    pickupLocationId: row.pickupLocationId,
    pickupLocation: row.pickupLocation,
    pickupAddressText: row.pickupAddressText,
    pickupInstructions: row.pickupInstructions,
    pickupHours: row.pickupHours,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function listDeliveryOptions(storeId: string): Promise<DeliveryOptionView[]> {
  const rows = await getPrismaClient().deliveryOption.findMany({
    where: { storeId },
    include: optionInclude,
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });
  return (rows as unknown as OptionRow[])
    .filter((row) => row.provider !== "SHIPBUBBLE")
    .map(toView);
}

/** Validates a pickup location belongs to the store and returns its address. */
async function getPickupLocationAddress(
  storeId: string,
  pickupLocationId: string | null | undefined,
): Promise<string | null> {
  if (pickupLocationId === null || pickupLocationId === undefined) return null;
  const location = await getPrismaClient().location.findFirst({
    where: { id: pickupLocationId, storeId },
    select: { address: true },
  });
  if (location === null) {
    throw new AppError(404, "NOT_FOUND", "Pickup location not found");
  }
  return location.address;
}

async function requirePickupAddress(
  storeId: string,
  kind: $Enums.DeliveryKind,
  pickupLocationId: string | null | undefined,
  pickupAddressText: string | null | undefined,
): Promise<void> {
  const locationAddress = await getPickupLocationAddress(storeId, pickupLocationId);
  if (kind === "PICKUP" && !(pickupAddressText?.trim() || locationAddress?.trim())) {
    throw new AppError(400, "PICKUP_ADDRESS_REQUIRED", "Add a pickup address or choose a store location with an address");
  }
}

export async function createDeliveryOption(
  storeId: string,
  input: unknown,
  staffMemberId?: string,
): Promise<DeliveryOptionView> {
  const data = validateOrThrow(deliveryOptionCreateSchema, input) as DeliveryOptionCreateInput;
  const prisma = getPrismaClient();

  const clash = await prisma.deliveryOption.findFirst({
    where: { storeId, name: data.name },
    select: { id: true },
  });
  if (clash !== null) {
    throw new AppError(
      409,
      "DELIVERY_OPTION_EXISTS",
      "You already have a delivery option with that name",
    );
  }
  await requirePickupAddress(storeId, data.kind, data.pickupLocationId, data.pickupAddressText);

  const created = await prisma.$transaction(async (tx) => {
    const row = await tx.deliveryOption.create({
      data: {
        storeId,
        name: data.name,
        kind: data.kind,
        provider: "MANUAL",
        description: data.description ?? null,
        baseFee: data.baseFee ?? "0.00",
        isActive: data.isActive ?? true,
        sortOrder: data.sortOrder ?? 0,
        pickupLocationId: data.pickupLocationId ?? null,
        pickupAddressText: data.pickupAddressText ?? null,
        pickupInstructions: data.pickupInstructions ?? null,
        pickupHours: data.pickupHours ?? null,
      },
      include: optionInclude,
    });
    await logStoreActivity(tx, {
      storeId,
      staffMemberId: staffMemberId ?? null,
      action: "settings.deliveryOption.created",
      detail: { deliveryOptionId: row.id, name: row.name, kind: row.kind },
    });
    return row;
  });

  return toView(created as unknown as OptionRow);
}

export async function updateDeliveryOption(
  storeId: string,
  optionId: string,
  input: unknown,
  staffMemberId?: string,
): Promise<DeliveryOptionView> {
  const data = validateOrThrow(deliveryOptionUpdateSchema, input) as DeliveryOptionUpdateInput;
  const prisma = getPrismaClient();

  const existing = await prisma.deliveryOption.findFirst({
    where: { id: optionId, storeId },
    select: {
      id: true,
      kind: true,
      provider: true,
      pickupLocationId: true,
      pickupAddressText: true,
    },
  });
  if (existing === null) {
    throw new AppError(404, "NOT_FOUND", "Delivery option not found");
  }
  if (existing.provider === "SHIPBUBBLE") {
    throw new AppError(409, "SYSTEM_MANAGED_DELIVERY_OPTION", "This delivery option is managed by Brikoh");
  }
  if (data.name !== undefined) {
    const clash = await prisma.deliveryOption.findFirst({
      where: { storeId, name: data.name, id: { not: optionId } },
      select: { id: true },
    });
    if (clash !== null) {
      throw new AppError(
        409,
        "DELIVERY_OPTION_EXISTS",
        "You already have a delivery option with that name",
      );
    }
  }
  const nextKind = data.kind ?? existing.kind;
  const nextPickupLocationId = data.pickupLocationId !== undefined ? data.pickupLocationId : existing.pickupLocationId;
  const nextPickupAddressText = data.pickupAddressText !== undefined ? data.pickupAddressText : existing.pickupAddressText;
  await requirePickupAddress(storeId, nextKind, nextPickupLocationId, nextPickupAddressText);

  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.deliveryOption.update({
      where: { id: optionId },
      data: {
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.kind !== undefined ? { kind: data.kind } : {}),
        ...(data.description !== undefined ? { description: data.description } : {}),
        ...(data.baseFee !== undefined ? { baseFee: data.baseFee } : {}),
        ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
        ...(data.sortOrder !== undefined ? { sortOrder: data.sortOrder } : {}),
        ...(data.pickupLocationId !== undefined
          ? { pickupLocationId: data.pickupLocationId }
          : {}),
        ...(data.pickupAddressText !== undefined
          ? { pickupAddressText: data.pickupAddressText }
          : {}),
        ...(data.pickupInstructions !== undefined ? { pickupInstructions: data.pickupInstructions } : {}),
        ...(data.pickupHours !== undefined ? { pickupHours: data.pickupHours } : {}),
      },
      include: optionInclude,
    });
    await logStoreActivity(tx, {
      storeId,
      staffMemberId: staffMemberId ?? null,
      action: "settings.deliveryOption.updated",
      detail: { deliveryOptionId: optionId, updatedFields: Object.keys(data) },
    });
    return row;
  });

  return toView(updated as unknown as OptionRow);
}

export async function deleteDeliveryOption(
  storeId: string,
  optionId: string,
  staffMemberId?: string,
): Promise<void> {
  const prisma = getPrismaClient();
  const existing = await prisma.deliveryOption.findFirst({
    where: { id: optionId, storeId },
    select: { id: true, provider: true },
  });
  if (existing === null) {
    throw new AppError(404, "NOT_FOUND", "Delivery option not found");
  }
  if (existing.provider === "SHIPBUBBLE") {
    throw new AppError(409, "SYSTEM_MANAGED_DELIVERY_OPTION", "This delivery option is managed by Brikoh");
  }
  await prisma.$transaction(async (tx) => {
    await tx.deliveryOption.delete({ where: { id: optionId } });
    await logStoreActivity(tx, {
      storeId,
      staffMemberId: staffMemberId ?? null,
      action: "settings.deliveryOption.deleted",
      detail: { deliveryOptionId: optionId },
    });
  });
}

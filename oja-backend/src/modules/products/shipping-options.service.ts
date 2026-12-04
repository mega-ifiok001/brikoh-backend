import { AppError } from "../../lib/AppError.js";
import { ShipbubbleApiError, shipbubbleClient } from "../../lib/providers/shipbubble.js";

async function loadCatalog() {
  try {
    return await Promise.all([shipbubbleClient.fetchCategories(), shipbubbleClient.fetchBoxes()]);
  } catch (error) {
    if (error instanceof ShipbubbleApiError) {
      throw new AppError(502, "SHIPBUBBLE_CATALOG_UNAVAILABLE", "Shipbubble product shipping options could not be loaded; try again shortly");
    }
    throw error;
  }
}

export async function getShipbubbleProductOptions() {
  const [categories, boxes] = await loadCatalog();
  return {
    categories: categories.map(({ category_id, category }) => ({ id: category_id, name: category })),
    packageSizes: boxes.map(({ box_size_id, provider_box_size_id, name, length, width, height, max_weight }) => ({
      id: box_size_id,
      providerId: provider_box_size_id,
      name,
      lengthCm: length,
      widthCm: width,
      heightCm: height,
      maxWeightKg: max_weight,
    })),
  };
}

export async function validateShipbubbleProductSelection(
  categoryId: number | null,
  boxSizeId: number | null,
  shippingWeightKg: number | null,
): Promise<void> {
  if (categoryId === null && boxSizeId === null) return;
  if (categoryId === null || boxSizeId === null) {
    throw new AppError(400, "SHIPBUBBLE_PRODUCT_DETAILS_REQUIRED", "Choose both a Shipbubble category and package size, or leave both blank");
  }

  const [categories, boxes] = await loadCatalog();
  if (!categories.some((category) => category.category_id === categoryId)) {
    throw new AppError(400, "SHIPBUBBLE_CATEGORY_INVALID", "Choose a Shipbubble category from the available list");
  }
  const box = boxes.find((item) => item.box_size_id === boxSizeId);
  if (box === undefined) {
    throw new AppError(400, "SHIPBUBBLE_PACKAGE_SIZE_INVALID", "Choose a Shipbubble package size from the available list");
  }
  if (shippingWeightKg !== null && shippingWeightKg > box.max_weight) {
    throw new AppError(400, "SHIPBUBBLE_PACKAGE_WEIGHT_EXCEEDED", `This product weighs more than the selected ${box.name} package allows; choose a larger package`);
  }
}

import { AppError } from "../AppError.js";
import { env } from "../../config/env.js";
import { createHash } from "node:crypto";

const API_BASE = "https://api.shipbubble.com/v1";

export interface ShipbubbleCategory {
  category_id: number;
  category: string;
}

export interface ShipbubbleBox {
  /** Provider ID when present; otherwise a stable Brikoh selection ID. */
  box_size_id: number;
  provider_box_size_id: number | null;
  name: string;
  length: number;
  width: number;
  height: number;
  max_weight: number;
}

export class ShipbubbleApiError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly providerMessage?: string,
    readonly providerErrors: string[] = [],
  ) {
    super(message);
    this.name = "ShipbubbleApiError";
  }
}

export interface ShipbubbleEnvelope<T> {
  status: "success" | "failed";
  message?: string;
  data?: T;
  errors?: string[];
}

/** Server-only Shipbubble REST client. It never logs or returns the API key. */
export class ShipbubbleClient {
  constructor(
    private readonly apiKey = env.SHIPBUBBLE_API_KEY,
    private readonly mode = env.SHIPBUBBLE_MODE,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  assertConfigured(): void {
    if (this.apiKey === undefined) {
      throw new AppError(503, "SHIPBUBBLE_NOT_CONFIGURED", "Shipbubble is not configured on this server");
    }
    const expectedPrefix = this.mode === "sandbox" ? "sb_sandbox_" : "sb_prod_";
    if (!this.apiKey.startsWith(expectedPrefix)) {
      throw new AppError(503, "SHIPBUBBLE_KEY_MODE_MISMATCH", "Shipbubble API key does not match the configured mode");
    }
    if (this.mode === "live" && !env.SHIPBUBBLE_ENABLE_LIVE) {
      throw new AppError(503, "SHIPBUBBLE_LIVE_DISABLED", "Live Shipbubble requests are disabled until billing and operations are approved");
    }
  }

  canQuote(): boolean {
    try {
      this.assertConfigured();
      return true;
    } catch {
      return false;
    }
  }

  fetchCategories(): Promise<ShipbubbleCategory[]> {
    return this.request("/shipping/labels/categories");
  }

  async fetchBoxes(): Promise<ShipbubbleBox[]> {
    const rows = await this.request<Array<{
      box_size_id?: number;
      name?: string;
      length: number | string;
      width: number | string;
      height: number | string;
      max_weight: number | string;
    }>>("/shipping/labels/boxes");
    const boxes = rows.flatMap((row) => {
      const dimensions = [Number(row.length), Number(row.width), Number(row.height), Number(row.max_weight)];
      if (
        typeof row.name !== "string" ||
        row.name.trim() === "" ||
        dimensions.some((value) => !Number.isFinite(value) || value <= 0)
      ) return [];
      return [{
        name: row.name,
        length: dimensions[0]!,
        width: dimensions[1]!,
        height: dimensions[2]!,
        max_weight: dimensions[3]!,
        box_size_id: row.box_size_id,
        provider_box_size_id: row.box_size_id ?? null,
      }];
    });

    // Shipbubble's sandbox currently omits box_size_id from this catalog,
    // although the published response schema includes it. Package rates
    // consume dimensions rather than a box ID, so issue a stable local
    // selection ID derived from the returned box characteristics. When
    // Shipbubble supplies its ID, keep that as the selection ID instead.
    const usedIds = new Set(boxes.flatMap((box) => box.box_size_id === undefined ? [] : [box.box_size_id]));
    const missingIds = boxes
      .filter((box) => box.box_size_id === undefined)
      .sort((a, b) => this.boxFingerprint(a).localeCompare(this.boxFingerprint(b)));
    for (const box of missingIds) {
      const fingerprint = this.boxFingerprint(box);
      let selectionId = Number.parseInt(createHash("sha256").update(fingerprint).digest("hex").slice(0, 7), 16) + 1;
      while (usedIds.has(selectionId)) selectionId = selectionId >= 0x7fffffff ? 1 : selectionId + 1;
      box.box_size_id = selectionId;
      usedIds.add(selectionId);
    }
    return boxes as ShipbubbleBox[];
  }

  private boxFingerprint(box: Omit<ShipbubbleBox, "box_size_id" | "provider_box_size_id"> & { box_size_id?: number; provider_box_size_id?: number | null }): string {
    return [box.name, box.length, box.width, box.height, box.max_weight].join(":").toLowerCase();
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    this.assertConfigured();

    let response: Response;
    try {
      response = await this.fetcher(`${API_BASE}${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: "application/json",
          "Content-Type": "application/json",
          ...init.headers,
        },
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new AppError(502, "SHIPBUBBLE_UNAVAILABLE", "Shipbubble could not be reached; try again shortly");
    }

    const body = (await response.json().catch(() => null)) as ShipbubbleEnvelope<T> | null;
    if (!response.ok || body?.status !== "success" || body.data === undefined) {
      // Keep provider diagnostics server-side so callers do not see account
      // details. The address-validation handler redacts request PII before logging.
      throw new ShipbubbleApiError(
        "Shipbubble request failed",
        response.status,
        typeof body?.message === "string" ? body.message : undefined,
        Array.isArray(body?.errors)
          ? body.errors.filter((item): item is string => typeof item === "string").slice(0, 8)
          : [],
      );
    }
    return body.data;
  }

  validateAddress(input: {
    name: string;
    email: string;
    phone: string;
    address: string;
  }): Promise<{ address_code: number; formatted_address?: string }> {
    return this.request("/shipping/address/validate", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  fetchRates(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request("/shipping/fetch_rates", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  createLabel(input: {
    request_token: string;
    service_code: string;
    courier_id: string | number;
  }): Promise<Record<string, unknown>> {
    return this.request("/shipping/labels", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  cancelLabel(orderId: string): Promise<Record<string, unknown>> {
    return this.request(`/shipping/labels/cancel/${encodeURIComponent(orderId)}`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  }
}

export const shipbubbleClient = new ShipbubbleClient();

# Automatic Shipbubble checkout

Shipbubble is a Brikoh platform integration. Merchants do not create a
Shipbubble option or fill a Shipbubble settings form. When the platform
integration is configured and the store has a Main Branch address, the public
storefront automatically includes a `SHIPBUBBLE` delivery choice. Manual
delivery and pickup choices configured by the merchant remain available.

Brikoh derives the sender contact from the store owner and sender address from
the store's Main Branch. Product `shippingWeightKg` remains ordinary product
shipping information because Shipbubble needs package weight for live rates.
Merchants do not enter length, width, or height for every product. Brikoh
configures small, medium, and large parcel presets once on the backend. The
backend totals product weights and estimates a parcel size (`<= 2 kg` small,
`<= 10 kg` medium, over `10 kg` large by default). Checkout may request a
larger size when needed, but cannot request one smaller than the estimate.

## Customer flow

1. Read `GET /api/public/storefront/:subdomain`; render its `deliveryOptions`.
   Shipbubble appears with `id: "shipbubble"` and `provider: "SHIPBUBBLE"`.
2. After the customer enters delivery details and selects Shipbubble, call
   `POST /api/public/checkout/:subdomain/shipping-rates` with
   `deliveryOptionId: "shipbubble"` and the current cart/address. Optionally
   pass `packageSize: "SMALL" | "MEDIUM" | "LARGE"` to request a larger box
   than the automatic estimate.
3. Show the returned live courier choices and fee. The response includes the
   `packageSize` used and `estimatedWeightKg`. The customer selects a courier.
4. Call `POST /api/public/checkout/:subdomain` with the same cart/address,
   `deliveryOptionId: "shipbubble"`, and the selected `shipbubbleQuoteId`,
   `shipbubbleCourierId`, and `shipbubbleServiceCode`. The backend validates
   that quote and starts payment for the product total plus delivery fee.
5. After payment, the merchant confirms and prepares the order, then calls
   `POST /api/dashboard/orders/:orderId/shipbubble/book`. Shipbubble tracking
   updates arrive through the configured webhook and appear in the customer's
   order status view.

Quotes expire after 15 minutes, are single-use, and are bound to the cart,
destination, and selected parcel preset. The order stores
`shipbubblePackageSize`; the merchant fulfillment response exposes it as
`packageSize`. If cart or address details change, request new rates. If a
product lacks `shippingWeightKg`, Shipbubble rates cannot be calculated; set
that product's weight in kg. If Shipbubble has no rate for a route, manual
delivery and pickup remain available.

## Platform environment

- `SHIPBUBBLE_API_KEY`: Brikoh platform account key; sandbox in integration.
- `SHIPBUBBLE_MODE=sandbox`; live remains blocked unless explicitly approved.
- `SHIPBUBBLE_ENABLE_LIVE=false` until funding, reconciliation, and refund
  handling are agreed.
- `SHIPBUBBLE_DEFAULT_CATEGORY_ID`: category ID from Brikoh's Shipbubble
  account.
- `SHIPBUBBLE_SMALL_LENGTH_CM`, `SHIPBUBBLE_SMALL_WIDTH_CM`,
  `SHIPBUBBLE_SMALL_HEIGHT_CM`: Brikoh's small box dimensions in centimetres.
- `SHIPBUBBLE_MEDIUM_LENGTH_CM`, `SHIPBUBBLE_MEDIUM_WIDTH_CM`,
  `SHIPBUBBLE_MEDIUM_HEIGHT_CM`: Brikoh's medium box dimensions in centimetres.
- `SHIPBUBBLE_LARGE_LENGTH_CM`, `SHIPBUBBLE_LARGE_WIDTH_CM`,
  `SHIPBUBBLE_LARGE_HEIGHT_CM`: Brikoh's large box dimensions in centimetres.
- `SHIPBUBBLE_SMALL_MAX_WEIGHT_KG` and `SHIPBUBBLE_MEDIUM_MAX_WEIGHT_KG`:
  optional automatic-sizing cutoffs (defaults: 2 kg and 10 kg).
- `SHIPBUBBLE_WEBHOOK_SECRET`: random callback URL secret of 32+ characters.

Configure the provider callback as
`https://<api-host>/api/webhooks/shipbubble/<SHIPBUBBLE_WEBHOOK_SECRET>`.
Live prices come from Shipbubble; courier prices are never hardcoded. The
presets describe parcels passed to Shipbubble and should be chosen to match
Brikoh's real packaging. A larger preset must be selected before requesting
rates and charging the customer; changes after payment require a new rate and
an agreed way to collect or absorb any price difference.

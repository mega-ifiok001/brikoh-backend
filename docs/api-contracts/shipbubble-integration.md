# Automatic Shipbubble checkout

Shipbubble is a Brikoh platform integration. Merchants do not create a
Shipbubble option or fill a Shipbubble settings form. When the platform
integration is configured and the store has a Main Branch address, the public
storefront automatically includes a `SHIPBUBBLE` delivery choice. Manual
delivery and pickup choices configured by the merchant remain available.

Brikoh derives the sender contact from the store owner and sender address from
the store's Main Branch. Product `shippingWeightKg` remains ordinary product
shipping information because Shipbubble needs package weight for live rates.
Package category and default box dimensions are configured once by Brikoh in
backend environment variables.

## Customer flow

1. Read `GET /api/public/storefront/:subdomain`; render its `deliveryOptions`.
   Shipbubble appears with `id: "shipbubble"` and `provider: "SHIPBUBBLE"`.
2. After the customer enters delivery details and selects Shipbubble, call
   `POST /api/public/checkout/:subdomain/shipping-rates` with
   `deliveryOptionId: "shipbubble"` and the current cart/address.
3. Show the returned live courier choices and fee. The customer selects one.
4. Call `POST /api/public/checkout/:subdomain` with the same cart/address,
   `deliveryOptionId: "shipbubble"`, and the selected `shipbubbleQuoteId`,
   `shipbubbleCourierId`, and `shipbubbleServiceCode`. The backend validates
   that quote and starts payment for the product total plus delivery fee.
5. After payment, the merchant confirms and prepares the order, then calls
   `POST /api/dashboard/orders/:orderId/shipbubble/book`. Shipbubble tracking
   updates arrive through the configured webhook and appear in the customer's
   order status view.

Quotes expire after 15 minutes, are single-use, and are bound to the cart and
destination. If cart or address details change, request new rates. If a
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
- `SHIPBUBBLE_DEFAULT_PACKAGE_LENGTH_CM`, `...WIDTH_CM`,
  `...HEIGHT_CM`: Brikoh's configured default box dimensions in centimetres.
- `SHIPBUBBLE_WEBHOOK_SECRET`: random callback URL secret of 32+ characters.

Configure the provider callback as
`https://<api-host>/api/webhooks/shipbubble/<SHIPBUBBLE_WEBHOOK_SECRET>`.
Live prices come from Shipbubble; courier prices are never hardcoded. The
platform defaults describe the parcel passed to Shipbubble and should be
chosen to represent the platform's standard package accurately.

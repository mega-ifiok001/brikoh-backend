# Automatic Shipbubble checkout

Shipbubble is a Brikoh platform integration. Merchants do not create a
Shipbubble option or fill a Shipbubble settings form. When the platform
integration is configured and the store has a Main Branch address, the public
storefront automatically includes a `SHIPBUBBLE` delivery choice. Manual
delivery and pickup choices configured by the merchant remain available.

Brikoh derives the sender contact from the store owner and sender address from
the store's Main Branch. Each product stores its `shippingWeightKg`,
Shipbubble `shipbubbleCategoryId`, and `shipbubbleBoxSizeId`. Merchants select
a category and named package size from Shipbubble's catalog when creating or
editing a product; Brikoh obtains the corresponding dimensions from that
catalog, so the merchant does not enter length, width, or height.

For a multi-product cart, all products must have the same Shipbubble category.
Brikoh calculates one parcel with the largest selected length and width, and
stacks selected box heights according to quantity. Missing weights, missing
shipping settings, or mixed categories prevent live rates; manual delivery
and pickup remain available.

The dashboard loads category and package-size choices from
`GET /api/dashboard/products/shipping-options`:

```json
{
  "categories": [{ "id": 20754594, "name": "Light weight items" }],
  "packageSizes": [{
    "id": 44174253,
    "providerId": 44174253,
    "name": "medium box",
    "lengthCm": 20,
    "widthCm": 20,
    "heightCm": 10,
    "maxWeightKg": 20
  }]
}
```

Send the selected `id` values with product create/update as
`shipbubbleCategoryId` and `shipbubbleBoxSizeId`. Use `id` for saving and
validation. `providerId` is the Shipbubble box ID when Shipbubble supplies one;
it can be `null` because the sandbox boxes endpoint currently omits that field.
In that case `id` is a stable Brikoh selection ID tied to the box dimensions;
Shipbubble's rates API receives those dimensions, not a box ID. Product weight
continues to use `shippingWeightKg` in kilograms. The backend validates the
selection and rejects a box that is too small for the product's weight.

## Customer flow

1. Read `GET /api/public/storefront/:subdomain`; render its `deliveryOptions`.
   Shipbubble appears with `id: "shipbubble"` and `provider: "SHIPBUBBLE"`.
2. After the customer enters delivery details and selects Shipbubble, call
   `POST /api/public/checkout/:subdomain/shipping-rates` with
   `deliveryOptionId: "shipbubble"` and the current cart/address.
3. Show the returned live courier choices and fee. The response includes the
   package name (or `Combined parcel`) and `estimatedWeightKg`. The customer
   selects a courier.
4. Call `POST /api/public/checkout/:subdomain` with the same cart/address,
   `deliveryOptionId: "shipbubble"`, and the selected `shipbubbleQuoteId`,
   `shipbubbleCourierId`, and `shipbubbleServiceCode`. The backend validates
   that quote and starts payment for the product total plus delivery fee.
5. After payment, the merchant confirms and prepares the order, then calls
   `POST /api/dashboard/orders/:orderId/shipbubble/book`. Shipbubble tracking
   updates arrive through the configured webhook and appear in the customer's
   order status view.

Quotes expire after 15 minutes, are single-use, and are bound to the cart,
destination, product category, and product package selections. The order stores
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
- `SHIPBUBBLE_WEBHOOK_SECRET`: random callback URL secret of 32+ characters.

Configure the provider callback as
`https://<api-host>/api/webhooks/shipbubble/<SHIPBUBBLE_WEBHOOK_SECRET>`.
Live prices come from Shipbubble; courier prices are never hardcoded. The
Product shipping details should match the packaging merchants will actually
use. Changes to the cart or delivery address require requesting fresh rates.

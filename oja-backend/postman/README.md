# Brikoh Payments Postman collection

Import `Brikoh_Payments.postman_collection.json` into Postman. Start the API locally and set collection variables for `baseUrl`, `merchantEmail`, `merchantPassword`, `storeSubdomain`, and a real dev `productId`.

Run the requests in this order:

1. **Login merchant** — saves the returned access token for authenticated requests.
2. **Get settlement account status**, then **Resolve test bank account and configure merchant subaccount**.
3. If setup fails, use **List Flutterwave NG banks** and **Resolve sandbox bank account directly** to compare Flutterwave's direct result with Brikoh's response. Set `flutterwaveTestSecretKey` in a local Postman environment variable and mark it sensitive. Do not save a live key in the collection.
4. After the merchant account reports `ACTIVE`, try storefront or POS checkout. The app must have `FLUTTERWAVE_ENABLE_MARKETPLACE=true`, valid test credentials, and the new migration applied to a development database.

The starter bank variables use Flutterwave's documented sandbox example (`044`, `0690000031`). Use only sandbox account details supported by your Flutterwave test environment. The idempotency keys are fixed sample UUIDs so you can resend the same request to exercise replay behavior; use different keys for distinct checkout payloads.

The direct Flutterwave folder does not use Brikoh. It helps determine whether a failure occurs in the direct API request or only through the running backend. Never share the Postman environment export if it contains credentials, access tokens, or bank details.

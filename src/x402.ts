// The x402 v2 adapter (Spec #962): puts the Payment guard on Coinbase's @x402/core client, for @x402/fetch and
// @x402/axios. Usage:
//
//   const client = new x402Client();             // register your schemes as usual
//   const fetchWithPay = wrapFetchWithPayment(fetch, withTrustAddGuard(client));
//
// How the real URL reaches the check: @x402/fetch and @x402/axios hand each 402 to the HTTP client's
// onPaymentRequired hooks together with the URL they actually requested (the final one, after redirects), then pass
// that same paymentRequired object to createPaymentPayload, which runs onBeforePaymentCreation. The guard records
// the URL against that request's own paymentRequired object (a WeakMap: per request, so concurrent requests can't
// mix, and freed with the request) and looks it up in onBeforePaymentCreation. The resource URL the seller writes
// into its payment request is never the one checked; a different one only adds a warning.
import { x402HTTPClient, type x402Client } from "@x402/core/client";
import { createPaymentGuard, type GuardOptions, type GuardResult } from "./guard.js";

export type { GuardOptions, GuardResult } from "./guard.js";

/**
 * Adds TrustAdd's Payment guard to an x402 client and returns the HTTP client to pass to `wrapFetchWithPayment` or
 * `wrapAxiosWithPayment`. A refused payment throws before anything is signed; allowed and warned payments go
 * through (see `onDecision` for the reasons).
 *
 * The guard hook is added to `client` itself, so call this once per client: a second call adds a second guard.
 */
export function withTrustAddGuard(client: x402Client, options: GuardOptions = {}): x402HTTPClient {
  const guard = createPaymentGuard(options);
  const requestUrls = new WeakMap<object, string>();

  const http = new x402HTTPClient(client);
  http.onPaymentRequired(async ({ paymentRequired, requestUrl }) => {
    if (typeof requestUrl === "string" && requestUrl) requestUrls.set(paymentRequired, requestUrl);
  });

  client.onBeforePaymentCreation(async ({ paymentRequired, selectedRequirements }) => {
    // v1 requirements name the amount maxAmountRequired; v2 names it amount.
    const req = selectedRequirements as typeof selectedRequirements & { maxAmountRequired?: string };
    const result: GuardResult = await guard.check({
      protocol: "x402",
      url: requestUrls.get(paymentRequired) ?? null,
      claimedUrl: paymentRequired.resource?.url ?? null,
      network: req.network,
      asset: req.asset,
      payTo: req.payTo,
      amount: req.amount ?? req.maxAmountRequired ?? null,
    });
    if (result.decision === "refuse") {
      return { abort: true as const, reason: `TrustAdd refused this payment: ${result.reasons.join(" ")}` };
    }
  });

  return http;
}

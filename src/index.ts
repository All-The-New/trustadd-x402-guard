// @trustadd/x402-guard: the Payment guard core. The adapters are at "@trustadd/x402-guard/x402" (x402 v2) and
// "@trustadd/x402-guard/mpp" (mppx).
export { createPaymentGuard } from "./guard.js";
export type { Decision, EndpointVerdict, GuardOptions, GuardResult, PayeeVerdict, PaymentToCheck } from "./guard.js";
export { VERSION } from "./version.js";

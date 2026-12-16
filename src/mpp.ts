// The MPP adapter (Spec #962, #965): puts the Payment guard on the Tempo MPP client, mppx. Usage:
//
//   import { Mppx, tempo } from "mppx/client";
//   const mppx = Mppx.create(withTrustAddGuard({ methods: [tempo({ account })] }));
//
// It works the same with `Fetch.from(...)` and `Fetch.polyfill(...)`: it takes your mppx config and returns it with
// two things added, an `onChallenge` that runs the guard (returning `false` declines: nothing is paid and the 402
// comes back) and a `fetch` around your own (or the global one).
//
// How the real URL reaches the check: mppx's onChallenge gets only the challenge, never the request. So the guard
// wraps the fetch mppx sends its requests through. When a request answers 402, the wrapper reads that response's
// challenges (with mppx's own parser) and records, per challenge id, the URL that answered: `response.url`, the final
// URL after redirects. onChallenge looks its challenge's id up and takes one use of it, so one request's answer is
// never used for another. If one id answers at different URLs before it is used, the guard can't tell the requests
// apart, so it checks every one of those URLs (up to 5) and the worst answer decides. The challenge's own fields
// (realm, description) are never checked as the URL. A charge split among several wallets gets a Verdict check for
// each of them.
import { Challenge } from "mppx";
import { TtlCache } from "./cache.js";
import { endpointOf } from "./url.js";
import { createPaymentGuard, notify, type GuardOptions, type GuardResult, type PaymentToCheck } from "./guard.js";

export type { GuardOptions, GuardResult } from "./guard.js";

/** mppx's onChallenge hook, as `Mppx.create` and `Fetch.from` take it. */
export type OnChallenge = (
  challenge: Challenge.Challenge,
  helpers: { createCredential: (context?: any) => Promise<string> },
) => Promise<string | undefined | false>;

/** The part of an mppx config (`Mppx.create`, `Fetch.from`, `Fetch.polyfill`) the guard adds to. */
export interface GuardableMppxConfig {
  fetch?: typeof globalThis.fetch;
  onChallenge?: OnChallenge;
}

/** Tempo mainnet, the network of a Tempo challenge that names no chain id (as TrustAdd records them). */
const TEMPO_NETWORK = "eip155:4217";
/** mppx marks its payment-aware fetch with this symbol (`Symbol.for`, so it is shared across copies of mppx). */
const MPPX_FETCH_WRAPPER = Symbol.for("mppx.fetch.wrapper");
const PENDING_TTL_MS = 5 * 60_000;
const PENDING_MAX_ENTRIES = 1000;
/** At most this many URLs are checked for one challenge id (a seller reusing one id can't make the guard fan out). */
const MAX_URLS_PER_CHALLENGE = 5;
/** The URLs that answered 402 with one challenge id, each with how many requests saw it, not yet checked. */
interface Pending { counts: Map<string, number>; overflow: boolean }

/**
 * Adds TrustAdd's Payment guard to an mppx config and returns the config to pass to `Mppx.create`, `Fetch.from` or
 * `Fetch.polyfill`. A refused payment is declined before anything is signed (mppx returns the 402); allowed and
 * warned payments go through (see `onDecision` for the reasons). Your own `onChallenge`, if any, runs after an
 * allowed or warned check and decides how to pay, as before.
 *
 * Pass a plain fetch as `config.fetch` (or none, for the global one), not an mppx payment-aware fetch.
 */
// The config is typed `C & GuardableMppxConfig` (not `C extends GuardableMppxConfig`) and the result `NoInfer<C>` so
// TypeScript infers C from your config, not from what Mppx.create or Fetch.from expects, when the call is inline.
export function withTrustAddGuard<C extends object>(config: C & GuardableMppxConfig, options: GuardOptions = {}): NoInfer<C> {
  const inner = plainFetch(config.fetch);
  // The adapter may run several checks for one challenge and reports one combined decision, so it calls onDecision.
  const guard = createPaymentGuard({ ...options, onDecision: undefined });
  const urlsByChallenge = new TtlCache<Pending>(PENDING_TTL_MS, PENDING_MAX_ENTRIES);
  const userOnChallenge = config.onChallenge;

  const guardedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await inner(input, init);
    if (response.status === 402) record(response, input);
    return response;
  }) as typeof globalThis.fetch;

  function record(response: Response, input: RequestInfo | URL) {
    const url = response.url || requestUrl(input);
    if (!url) return;
    let ids: string[];
    try {
      ids = Challenge.fromResponseList(response).map((c) => c.id);
    } catch {
      return; // Not an MPP 402 (or a malformed one): mppx will not call onChallenge for it.
    }
    for (const id of new Set(ids)) {
      const pending = urlsByChallenge.get(id) ?? { counts: new Map<string, number>(), overflow: false };
      const count = pending.counts.get(url);
      if (count !== undefined) pending.counts.set(url, count + 1);
      else if (pending.counts.size < MAX_URLS_PER_CHALLENGE) pending.counts.set(url, 1);
      else pending.overflow = true;
      urlsByChallenge.set(id, pending);
    }
  }

  /**
   * The URLs that answered with this challenge id. A single URL is taken once per request that saw it, so each
   * answer is used once. Several URLs (one id answering at different URLs before it was used) stay until they
   * expire: the guard can't tell which request is which, so every check of that id covers all of them (up to 5).
   */
  function takeUrls(id: string): { urls: string[]; overflow: boolean } {
    const pending = urlsByChallenge.get(id);
    if (!pending) return { urls: [], overflow: false };
    const urls = [...pending.counts.keys()];
    if (urls.length === 1 && !pending.overflow) {
      const left = pending.counts.get(urls[0])! - 1;
      if (left > 0) pending.counts.set(urls[0], left);
      else urlsByChallenge.delete(id);
    }
    return { urls, overflow: pending.overflow };
  }

  const onChallenge: OnChallenge = async (challenge, helpers) => {
    const { urls, overflow } = takeUrls(challenge.id);
    const primary = (urls.length ? urls : [null]).map((url) => paymentOf(challenge, url));
    const recipients = splitRecipients(challenge, primary[0].payTo);
    const splits = recipients.slice(0, MAX_SPLITS).map((payTo): PaymentToCheck => ({ ...primary[0], payTo, payeeOnly: true }));
    const extra: string[] = [];
    const refusals: string[] = [];
    if (overflow) extra.push(`This payment request answered at more than ${MAX_URLS_PER_CHALLENGE} URLs at once; TrustAdd checked only the first ${MAX_URLS_PER_CHALLENGE}.`);
    if (recipients.length > MAX_SPLITS) {
      // mppx's own servers allow at most 10 splits: more can't be checked in full, and an unchecked recipient could be flagged.
      refusals.push(`The payment is split among ${recipients.length} other recipients, more than the ${MAX_SPLITS} the guard can check, so it was refused unchecked.`);
    }
    const results = await Promise.all([...primary, ...splits].map((p) => guard.check(p)));
    const result = combine(results, primary.length, urls, extra, refusals);
    notify(options.onDecision, result, primary[0]);
    if (result.decision === "refuse") return false;
    return userOnChallenge ? userOnChallenge(challenge, helpers) : undefined;
  };

  return { ...config, fetch: guardedFetch, onChallenge } as C;
}

/** At most this many split recipients get a Verdict check; more only warn. */
const MAX_SPLITS = 10;
const RANK: Record<GuardResult["decision"], number> = { allow: 0, warn: 1, refuse: 2 };

/**
 * One decision from the checks of one challenge: the first `primaryCount` results are the Payment option at each URL
 * that answered (usually one), the rest the Verdicts of split recipients. The worst decision wins; reasons of
 * refusing checks come first. The endpoint and Payee details are those of the worst Payment-option check.
 */
function combine(results: GuardResult[], primaryCount: number, urls: string[], extraWarnings: string[], refusals: string[] = []): GuardResult {
  const base = results.slice(0, primaryCount).reduce((a, b) => (RANK[b.decision] > RANK[a.decision] ? b : a));
  const ordered = [...results].sort((a, b) => RANK[b.decision] - RANK[a.decision]);
  const reasons = [...new Set(ordered.flatMap((r) => r.reasons))];
  let decision = ordered[0].decision;
  if (urls.length > 1) {
    // Named by scheme, host and path only: a query string can hold a token.
    reasons.push(`This payment request answered at ${urls.length} URLs at once (${urls.map((u) => endpointOf(u) ?? "?").join(", ")}) and the guard can't tell which request is which, so TrustAdd checked them all.`);
    if (decision === "allow") decision = "warn";
  }
  if (extraWarnings.length) {
    reasons.push(...extraWarnings);
    if (decision === "allow") decision = "warn";
  }
  if (refusals.length) {
    decision = "refuse";
    reasons.unshift(...refusals);
  }
  return { ...base, decision, reasons: decision === "allow" ? [] : reasons, unavailable: results.some((r) => r.unavailable) };
}

/** What a challenge asks to be paid, as the guard core takes it. */
function paymentOf(challenge: Challenge.Challenge, url: string | null): PaymentToCheck {
  const { request, details } = requestOf(challenge);
  // Only methodDetails.chainId: it is the field mppx's Tempo signer reads, so a seller can't name one chain to the guard
  // and another to the signer.
  const chainId = [details.chainId].find((v) => typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v)));
  const network = chainId !== undefined ? `eip155:${chainId}` : challenge.method === "tempo" ? TEMPO_NETWORK : null;
  const asset = typeof request.currency === "string" ? request.currency : null;
  const payTo = typeof request.recipient === "string" && request.recipient ? request.recipient : null;
  const amount = typeof request.amount === "string" ? request.amount : null;

  let skipEndpoint: string | null = null;
  if (challenge.intent !== "charge") {
    // TrustAdd keeps Endpoint checks for one-time charge payments only (Spec #962, "MPP intents").
    skipEndpoint = `Payment intent not checked: TrustAdd's Endpoint check covers one-time "charge" payments, not "${challenge.intent}", so it was skipped.`;
  } else if (!network || !asset) {
    skipEndpoint = `TrustAdd can't check "${challenge.method}" payments (the challenge names no on-chain network and token), so the Endpoint check was skipped.`;
  }
  return { protocol: "mpp", url, network: network ?? "", asset: asset ?? "", payTo, amount, skipEndpoint };
}

/** The other wallets a Tempo charge pays part of its amount to (`methodDetails.splits`), lowercase and distinct. */
function splitRecipients(challenge: Challenge.Challenge, primary: string | null): string[] {
  const { details } = requestOf(challenge);
  const splits = Array.isArray(details.splits) ? details.splits : [];
  const seen = new Set<string>(primary ? [primary.toLowerCase()] : []);
  const out: string[] = [];
  for (const split of splits) {
    const recipient = isRecord(split) && typeof split.recipient === "string" ? split.recipient : null;
    if (!recipient || seen.has(recipient.toLowerCase())) continue;
    seen.add(recipient.toLowerCase());
    out.push(recipient);
  }
  return out;
}

/** A challenge's request and its methodDetails, as plain records (a seller can send any shape). */
function requestOf(challenge: Challenge.Challenge): { request: Record<string, unknown>; details: Record<string, unknown> } {
  const request = isRecord(challenge.request) ? challenge.request : {};
  return { request, details: isRecord(request.methodDetails) ? request.methodDetails : {} };
}

function plainFetch(fetchImpl: typeof globalThis.fetch | undefined): typeof globalThis.fetch {
  if (fetchImpl) {
    if ((fetchImpl as unknown as Record<symbol, unknown>)[MPPX_FETCH_WRAPPER]) {
      throw new TypeError("withTrustAddGuard: pass a plain fetch as config.fetch, not an mppx payment-aware fetch (the payment would be handled twice).");
    }
    return fetchImpl;
  }
  // The global fetch as it is now, before Mppx.create polyfills it. If an earlier Mppx.create already polyfilled it,
  // use the fetch underneath, as mppx itself does.
  let current = globalThis.fetch;
  while ((current as unknown as Record<symbol, unknown>)[MPPX_FETCH_WRAPPER]) {
    current = (current as unknown as Record<symbol, typeof globalThis.fetch>)[MPPX_FETCH_WRAPPER];
  }
  return current;
}

function requestUrl(input: RequestInfo | URL): string | null {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return typeof input?.url === "string" ? input.url : null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

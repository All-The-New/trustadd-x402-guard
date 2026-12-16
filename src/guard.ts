// The Payment guard core (Spec #962, ADR-0005): asks TrustAdd for the Endpoint check of the exact Payment option and
// the Payee's Verdict, in parallel, and turns the two answers into one decision: allow, warn or refuse.
// No dependency on any payment client; the adapters (./x402.js, ./mpp.js) feed it what the client is about to pay.
import { TtlCache } from "./cache.js";
import { endpointOf, urlToCheck } from "./url.js";
import { VERSION } from "./version.js";

export type Decision = "allow" | "warn" | "refuse";
/** TrustAdd's five Verdict tiers, plus UNKNOWN: the public answer when no Agent owns the wallet (not a tier). */
export type PayeeVerdict = "VERIFIED" | "TRUSTED" | "BUILDING" | "INSUFFICIENT" | "FLAGGED" | "UNKNOWN";
export type EndpointVerdict = "pay" | "caution" | "avoid" | "unknown";

/** What the payment client is about to pay. */
export interface PaymentToCheck {
  protocol: "x402" | "mpp";
  /** The URL the client actually requested (final URL after redirects), or null when the adapter could not see it. */
  url: string | null;
  network: string;
  asset: string;
  /** The Payee: the wallet the payment request asks to be paid, or null when the request names none. */
  payTo: string | null;
  /** Amount in atomic units, as in the payment request. */
  amount?: string | null;
  /** The URL the seller wrote into its payment request. Never checked; a difference from `url` adds a warning. */
  claimedUrl?: string | null;
  /** Set by an adapter to skip the Endpoint check, with the reason to warn (an MPP session payment, for example). */
  skipEndpoint?: string | null;
  /** Check only the Payee's Verdict, with no Endpoint check and no URL warnings (an extra recipient of a split payment). */
  payeeOnly?: boolean;
}

export interface GuardResult {
  decision: Decision;
  /** Why, in plain words: empty for allow; for refuse, the refusal reasons first, then any warnings. */
  reasons: string[];
  /** True when at least one of TrustAdd's two answers was missing (timeout, network error, 5xx, 429). */
  unavailable: boolean;
  payee: { address: string | null; verdict: PayeeVerdict | null; score: number | null; alsoOwnsFlagged: boolean };
  endpoint: {
    verdict: EndpointVerdict | null;
    score: number | null;
    /** The URL sent to TrustAdd (scheme, host and path unless sendQuery), or null when none was checked. */
    checkedUrl: string | null;
    /** True when the request URL had a query string that was not sent, so the answer counts as warn at most. */
    queryStripped: boolean;
  };
}

export interface GuardOptions {
  /** Your free TrustAdd API key (https://trustadd.com/register). Lifts the anonymous daily limit. */
  apiKey?: string;
  /** TrustAdd's address. Defaults to https://trustadd.com. */
  baseUrl?: string;
  /** How long to wait for TrustAdd, in milliseconds. Default 1500. */
  timeoutMs?: number;
  /** What to do when TrustAdd can't answer in time and nothing else refuses. Default "allow" (with a warning). */
  onUnavailable?: "allow" | "refuse";
  /** Refuse a Payee whose Verdict is below this one. UNKNOWN counts as below every Verdict. Default: none. */
  minVerdict?: Exclude<PayeeVerdict, "UNKNOWN" | "FLAGGED">;
  /** Refuse (not just warn) when the Endpoint check answers caution. Default false. */
  refuseOnCaution?: boolean;
  /** Send the request URL's query string to TrustAdd too. Default false: only scheme, host and path are sent. */
  sendQuery?: boolean;
  /** Called with every decision (log it, show it), with copies: changing them changes nothing. An error thrown or rejected here is ignored. */
  onDecision?: (result: GuardResult, payment: PaymentToCheck) => unknown;
  /** The fetch used to call TrustAdd. Defaults to the global fetch. */
  fetch?: typeof fetch;
}

const DEFAULT_BASE_URL = "https://trustadd.com";
const DEFAULT_TIMEOUT_MS = 1500;
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX_ENTRIES = 1000;
const REGISTER_URL = "https://trustadd.com/register";
/** The most of TrustAdd's answer the guard reads; its real answers are a few KB. */
const MAX_BODY_BYTES = 256 * 1024;
/** TrustAdd accepts atomic amounts of at most this many digits (server/routes/endpoint-check.ts). */
const MAX_AMOUNT_DIGITS = 60;
const USER_AGENT = `trustadd-x402-guard/${VERSION}`;
const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/;
const PAYEE_VERDICTS: readonly PayeeVerdict[] = ["VERIFIED", "TRUSTED", "BUILDING", "INSUFFICIENT", "FLAGGED", "UNKNOWN"];
const ENDPOINT_VERDICTS: readonly EndpointVerdict[] = ["pay", "caution", "avoid", "unknown"];
/** Higher is better. UNKNOWN sits below every scored Verdict for minVerdict, above FLAGGED. */
const VERDICT_RANK: Record<PayeeVerdict, number> = { VERIFIED: 5, TRUSTED: 4, BUILDING: 3, INSUFFICIENT: 2, UNKNOWN: 1, FLAGGED: 0 };

interface PayeeAnswer {
  verdict: PayeeVerdict;
  score: number | null;
  alsoOwnsFlagged: boolean;
  /** Why the Verdict call was not made (a non-EVM Payee). */
  skipped?: string;
  /** Set when TrustAdd answered in a degraded state: the Verdict is used, and the answer also counts as unavailable. */
  degraded?: string;
}
interface EndpointAnswer { verdict: EndpointVerdict; score: number | null; reasons: string[] }
/** A call TrustAdd did not answer usefully. */
class Unavailable extends Error {}

export function createPaymentGuard(options: GuardOptions = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const headers: Record<string, string> = { "User-Agent": USER_AGENT, Accept: "application/json" };
  if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
  // Only answers are cached, never failures, so a TrustAdd outage is retried on the next payment.
  const payeeCache = new TtlCache<PayeeAnswer>(CACHE_TTL_MS, CACHE_MAX_ENTRIES);
  const endpointCache = new TtlCache<EndpointAnswer>(CACHE_TTL_MS, CACHE_MAX_ENTRIES);

  /** GETs a TrustAdd route. Returns the status and parsed body; throws Unavailable for a network error or abort. */
  async function get(path: string, signal: AbortSignal): Promise<{ status: number; body: any }> {
    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, { headers, signal });
    } catch {
      throw new Unavailable(signal.aborted ? `TrustAdd did not answer within ${timeoutMs} ms` : "TrustAdd could not be reached");
    }
    return { status: res.status, body: await readJson(res) };
  }

  /** The JSON body, or null when it isn't JSON. Reads at most MAX_BODY_BYTES: a bigger answer counts as no answer. */
  async function readJson(res: Response): Promise<any> {
    try {
      if (typeof res.body?.getReader !== "function") {
        // A custom fetch whose body isn't a web stream (node-fetch, for one): read it whole through its own text().
        const whole = await res.text();
        return whole.length > MAX_BODY_BYTES ? null : JSON.parse(whole);
      }
      const reader = res.body!.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BODY_BYTES) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
      const text = new TextDecoder();
      return JSON.parse(chunks.map((c) => text.decode(c, { stream: true })).join("") + text.decode());
    } catch {
      return null;
    }
  }

  function failure(status: number): Unavailable {
    if (status === 429) {
      return new Unavailable(options.apiKey
        ? "TrustAdd rate limit reached for your API key"
        : `TrustAdd's anonymous rate limit was reached: get a free key at ${REGISTER_URL}`);
    }
    return new Unavailable(`TrustAdd answered HTTP ${status}`);
  }

  async function lookupPayee(payTo: string | null, signal: AbortSignal): Promise<PayeeAnswer> {
    if (payTo === null) {
      return { verdict: "UNKNOWN", score: null, alsoOwnsFlagged: false, skipped: "The payment request names no Payee wallet, so TrustAdd has no Verdict for it (UNKNOWN)." };
    }
    if (!EVM_ADDRESS.test(payTo)) {
      return { verdict: "UNKNOWN", score: null, alsoOwnsFlagged: false, skipped: `Payee ${payTo} is not an EVM address, so TrustAdd has no Verdict for it (UNKNOWN).` };
    }
    const key = payTo.toLowerCase();
    const cached = payeeCache.get(key);
    if (cached) return cached;
    const { status, body } = await get(`/api/v1/trust/${payTo}/exists?role=payee`, signal);
    // Only a recognized Verdict counts as an answer: on 200, on 404 ("no agent", UNKNOWN) and on a degraded 503.
    // Anything else (an error page, a cut-off body) is an outage, never a silent UNKNOWN.
    // `found: false` means UNKNOWN (Spec #962), with or without a verdict field.
    const verdict = body?.found === false && body?.verdict === undefined ? "UNKNOWN" : body?.verdict;
    if (![200, 404, 503].includes(status) || !PAYEE_VERDICTS.includes(verdict)) throw failure(status);
    const answer: PayeeAnswer = {
      verdict: verdict as PayeeVerdict,
      score: typeof body.score === "number" ? body.score : null,
      alsoOwnsFlagged: body.alsoOwnsFlagged === true,
    };
    // A degraded 503 still refuses on FLAGGED, but counts as unavailable and is asked again next time.
    if (status === 503) return { ...answer, degraded: "TrustAdd answered in a degraded state (HTTP 503)" };
    if (signal.aborted) throw new Unavailable(`TrustAdd did not answer within ${timeoutMs} ms`); // too late: never cache
    payeeCache.set(key, answer);
    return answer;
  }

  async function checkEndpoint(p: PaymentToCheck, url: string, signal: AbortSignal): Promise<EndpointAnswer> {
    const q = new URLSearchParams({ url, protocol: p.protocol, network: p.network, asset: p.asset });
    if (p.payTo) q.set("payTo", p.payTo);
    if (p.amount) q.set("amount", p.amount); // already canonical: see canonicalAmount
    const key = q.toString();
    const cached = endpointCache.get(key);
    if (cached) return cached;
    const { status, body } = await get(`/api/v1/endpoint-check?${q}`, signal);
    if (status !== 200 || !ENDPOINT_VERDICTS.includes(body?.verdict)) throw failure(status);
    const reasons = Array.isArray(body.reasons) ? body.reasons.filter((r: unknown): r is string => typeof r === "string") : [];
    const answer = { verdict: body.verdict as EndpointVerdict, score: typeof body.score === "number" ? body.score : null, reasons };
    if (signal.aborted) throw new Unavailable(`TrustAdd did not answer within ${timeoutMs} ms`); // too late: never cache
    endpointCache.set(key, answer);
    return answer;
  }

  async function check(input: PaymentToCheck): Promise<GuardResult> {
    // The seller picks the amount's spelling ("000…0100"), and TrustAdd answers 400 to some spellings the signer
    // accepts: send it in one canonical form, or not at all (with a warning) when it can't be put in that form.
    const amountCheck = canonicalAmount(input.amount);
    const p: PaymentToCheck = { ...input, amount: amountCheck.amount };
    const target = p.skipEndpoint || p.payeeOnly ? null : urlToCheck(p.url, options.sendQuery === true);
    const controller = new AbortController();
    let deadline!: () => void;
    // A hard deadline: a custom fetch that ignores the abort signal still can't hold the payment past timeoutMs.
    const expired = new Promise<never>((_, reject) => {
      deadline = () => reject(new Unavailable(`TrustAdd did not answer within ${timeoutMs} ms`));
    });
    expired.catch(() => {});
    const timer = setTimeout(() => {
      controller.abort();
      deadline();
    }, timeoutMs);
    let settled: [PromiseSettledResult<EndpointAnswer | null>, PromiseSettledResult<PayeeAnswer>];
    try {
      settled = await Promise.allSettled([
        target ? Promise.race([checkEndpoint(p, target.url, controller.signal), expired]) : Promise.resolve(null),
        Promise.race([lookupPayee(p.payTo, controller.signal), expired])]);
    } finally {
      clearTimeout(timer);
    }
    const [endpointResult, payeeResult] = settled;
    const endpoint = endpointResult.status === "fulfilled" ? endpointResult.value : null;
    const payee = payeeResult.status === "fulfilled" ? payeeResult.value : null;
    const failures = [endpointResult, payeeResult]
      .filter((r): r is PromiseRejectedResult => r.status === "rejected")
      .map((r) => (r.reason instanceof Error ? r.reason.message : String(r.reason)));
    const failureLines = [...new Set(failures)];
    if (payee?.degraded) failureLines.push(payee.degraded);

    const refuse: string[] = [];
    const warn: string[] = [];

    // Payee Verdict.
    if (payee) {
      if (payee.verdict === "FLAGGED") {
        refuse.push(`Payee ${p.payTo} is FLAGGED by TrustAdd.`);
      } else if (options.minVerdict && VERDICT_RANK[payee.verdict] < VERDICT_RANK[options.minVerdict]) {
        refuse.push(`Payee ${p.payTo ?? "(none named)"} is ${payee.verdict}, below ${options.minVerdict} (your minVerdict).`);
      } else if (payee.skipped) {
        warn.push(payee.skipped);
      } else if (payee.verdict === "UNKNOWN") {
        warn.push(`Payee ${p.payTo} is UNKNOWN to TrustAdd: no Agent it knows owns this wallet.`);
      } else if (payee.verdict === "INSUFFICIENT") {
        warn.push(`Payee ${p.payTo} is INSUFFICIENT: its Agent has little trust evidence.`);
      }
      if (payee.verdict !== "FLAGGED" && payee.alsoOwnsFlagged) {
        warn.push(`The wallet of Payee ${p.payTo} also owns a FLAGGED Agent.`);
      }
    }

    // Endpoint check.
    if (p.payeeOnly) {
      // Only the Verdict was asked for.
    } else if (p.skipEndpoint) {
      warn.push(p.skipEndpoint);
    } else if (!target) {
      warn.push("The guard could not see the request URL, so the Endpoint check was skipped.");
    } else if (endpoint && target.queryStripped) {
      // The answer may be about a different endpoint (one that differs only by query): never allow or refuse on it.
      warn.push(`Endpoint check answered ${endpoint.verdict} for ${target.url}, but the request URL's query string was not sent, so that answer may not apply (set sendQuery: true to check the full URL).`);
    } else if (endpoint) {
      const line = `Endpoint check answered ${endpoint.verdict}.`;
      if (endpoint.verdict === "avoid") refuse.push(line, ...endpoint.reasons);
      else if (endpoint.verdict === "caution" && options.refuseOnCaution) refuse.push(line, ...endpoint.reasons);
      else if (endpoint.verdict === "caution" || endpoint.verdict === "unknown") warn.push(line, ...endpoint.reasons);
    }

    if (amountCheck.note && !p.payeeOnly && !p.skipEndpoint) warn.push(amountCheck.note);

    // The seller's own URL is never checked (it could name a URL TrustAdd hasn't seen); a difference is worth a warning.
    const claimed = endpointOf(p.claimedUrl);
    const requested = endpointOf(p.url);
    if (target && claimed && claimed !== requested) {
      warn.push(`The payment request names ${claimed}, not the URL requested (${requested}); TrustAdd checked the URL requested.`);
    }

    // Refusal beats unavailability: a red flag in either answer refuses even when the other call failed.
    const unavailable = failureLines.length > 0;
    if (unavailable) {
      const line = `TrustAdd was unavailable (${failureLines.join("; ")}).`;
      if (options.onUnavailable === "refuse") refuse.push(line);
      else warn.push(line);
    }

    const decision: Decision = refuse.length ? "refuse" : warn.length ? "warn" : "allow";
    const result: GuardResult = {
      decision,
      reasons: decision === "refuse" ? [...refuse, ...warn] : warn,
      unavailable,
      payee: payee
        ? { address: p.payTo, verdict: payee.verdict, score: payee.score, alsoOwnsFlagged: payee.alsoOwnsFlagged }
        : { address: p.payTo, verdict: null, score: null, alsoOwnsFlagged: false },
      endpoint: {
        verdict: endpoint?.verdict ?? null,
        score: endpoint?.score ?? null,
        checkedUrl: target?.url ?? null,
        queryStripped: target?.queryStripped ?? false,
      },
    };
    notify(options.onDecision, result, input);
    return result;
  }

  return { check };
}

/**
 * Calls a decision callback with copies, so it can't change what the guard enforces, and ignores an error thrown or
 * rejected by it: a broken logger must never change or block the payment decision.
 */
export function notify(callback: GuardOptions["onDecision"], result: GuardResult, payment: PaymentToCheck): void {
  if (!callback) return;
  try {
    const out = callback(structuredClone(result), structuredClone(payment)) as unknown;
    if (out && typeof (out as Promise<unknown>).then === "function") (out as Promise<unknown>).then(undefined, () => {});
  } catch {
    // ignored
  }
}

/** An atomic amount in one spelling: digits only, no leading zeros, at most 60 digits. Otherwise none, with a note. */
function canonicalAmount(value: unknown): { amount: string | null; note: string | null } {
  if (value === null || value === undefined || value === "") return { amount: null, note: null };
  // A seller's JSON can carry a number: only a safe whole number is taken as written.
  const raw = typeof value === "string" ? value : typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : typeof value === "bigint" && value >= 0n ? String(value) : null;
  if (raw !== null && /^\d+$/.test(raw)) {
    const amount = raw.replace(/^0+(?=\d)/, "");
    if (amount.length <= MAX_AMOUNT_DIGITS) return { amount, note: null };
  }
  return { amount: null, note: "The payment amount is not a plain whole number TrustAdd can compare, so the amount was left out of the Endpoint check." };
}

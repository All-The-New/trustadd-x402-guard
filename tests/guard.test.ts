import { afterEach, describe, expect, it, vi } from "vitest";
import { createPaymentGuard } from "../src/index.js";
import { fakeTrustAdd, payment, PAYEE } from "./fake-trustadd.js";

describe("Payment guard decisions", () => {
  it("allows a payment to a TRUSTED Payee on an endpoint TrustAdd answers pay for", async () => {
    const api = fakeTrustAdd();
    const guard = createPaymentGuard({ fetch: api.fetch });

    const result = await guard.check(payment());

    expect(result.decision).toBe("allow");
    expect(result.payee).toMatchObject({ address: PAYEE, verdict: "TRUSTED", score: 72 });
    expect(result.endpoint).toMatchObject({ verdict: "pay", score: 90 });
  });

  // The default rule (ADR-0005): refuse FLAGGED or avoid; warn UNKNOWN, INSUFFICIENT, caution, unknown or alsoOwnsFlagged.
  const rows: Array<[string, Parameters<typeof fakeTrustAdd>[0], "allow" | "warn" | "refuse", RegExp]> = [
    ["FLAGGED Payee", { payee: { found: true, verdict: "FLAGGED", score: 3 } }, "refuse", /FLAGGED/],
    ["avoid endpoint", { endpoint: { verdict: "avoid", score: null, reasons: ["The pay-to address you sent is not one of the recipients."] } }, "refuse", /avoid/],
    ["unknown Payee (found: false)", { payee: { found: false, name: null, verdict: "UNKNOWN" } }, "warn", /UNKNOWN/],
    ["INSUFFICIENT Payee", { payee: { found: true, verdict: "INSUFFICIENT", score: 21 } }, "warn", /INSUFFICIENT/],
    ["caution endpoint", { endpoint: { verdict: "caution", score: 40, reasons: ["Answered for only 3 days."] } }, "warn", /caution/],
    ["unknown endpoint", { endpoint: { verdict: "unknown", score: null, reasons: ["TrustAdd has not seen this URL offer a payment request."] } }, "warn", /unknown/],
    ["BUILDING Payee", { payee: { found: true, verdict: "BUILDING", score: 45 } }, "allow", /^$/],
    ["VERIFIED Payee", { payee: { found: true, verdict: "VERIFIED", score: 88 } }, "allow", /^$/],
    ["mixed ownership (best owned Agent clean, another FLAGGED)", { payee: { found: true, verdict: "TRUSTED", score: 70, alsoOwnsFlagged: true } }, "warn", /also owns a FLAGGED/],
    ["FLAGGED Payee on a pay endpoint", { payee: { found: true, verdict: "FLAGGED", score: 3 }, endpoint: { verdict: "pay", score: 95 } }, "refuse", /FLAGGED/],
  ];

  it.each(rows)("%s", async (_name, answers, decision, reason) => {
    const api = fakeTrustAdd(answers);
    const result = await createPaymentGuard({ fetch: api.fetch }).check(payment());
    expect(result.decision).toBe(decision);
    expect(result.reasons.join(" | ")).toMatch(reason);
  });

  it("passes the endpoint's own reasons through", async () => {
    const api = fakeTrustAdd({ endpoint: { verdict: "caution", score: 40, reasons: ["Answered for only 3 days."] } });
    const result = await createPaymentGuard({ fetch: api.fetch }).check(payment());
    expect(result.reasons).toContain("Answered for only 3 days.");
  });

  it("a non-EVM Payee skips the Verdict call and counts as UNKNOWN", async () => {
    const api = fakeTrustAdd();
    const result = await createPaymentGuard({ fetch: api.fetch }).check(payment({ network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", payTo: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" }));
    expect(api.payeeRequests()).toHaveLength(0);
    expect(result.payee.verdict).toBe("UNKNOWN");
    expect(result.decision).toBe("warn");
  });
});

describe("Stricter options", () => {
  it("minVerdict refuses a Payee below it", async () => {
    const api = fakeTrustAdd({ payee: { found: true, verdict: "BUILDING", score: 45 } });
    const result = await createPaymentGuard({ fetch: api.fetch, minVerdict: "TRUSTED" }).check(payment());
    expect(result.decision).toBe("refuse");
    expect(result.reasons.join(" ")).toMatch(/below TRUSTED/);
  });

  it("minVerdict allows a Payee at or above it", async () => {
    const api = fakeTrustAdd({ payee: { found: true, verdict: "TRUSTED", score: 61 } });
    const result = await createPaymentGuard({ fetch: api.fetch, minVerdict: "TRUSTED" }).check(payment());
    expect(result.decision).toBe("allow");
  });

  it("minVerdict refuses an UNKNOWN Payee", async () => {
    const api = fakeTrustAdd({ payee: { found: false, verdict: "UNKNOWN" } });
    const result = await createPaymentGuard({ fetch: api.fetch, minVerdict: "INSUFFICIENT" }).check(payment());
    expect(result.decision).toBe("refuse");
  });

  it("refuseOnCaution refuses a caution endpoint", async () => {
    const api = fakeTrustAdd({ endpoint: { verdict: "caution", score: 40 } });
    const result = await createPaymentGuard({ fetch: api.fetch, refuseOnCaution: true }).check(payment());
    expect(result.decision).toBe("refuse");
  });

  it("refuseOnCaution still only warns on an unknown endpoint", async () => {
    const api = fakeTrustAdd({ endpoint: { verdict: "unknown", score: null } });
    const result = await createPaymentGuard({ fetch: api.fetch, refuseOnCaution: true }).check(payment());
    expect(result.decision).toBe("warn");
  });
});

describe("When TrustAdd can't answer (fail open by default, ADR-0005)", () => {
  it("allows with a warning when both calls time out, within the time limit", async () => {
    const api = fakeTrustAdd({ payee: "timeout", endpoint: "timeout" });
    const started = Date.now();
    const result = await createPaymentGuard({ fetch: api.fetch, timeoutMs: 50 }).check(payment());
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.decision).toBe("warn");
    expect(result.unavailable).toBe(true);
    expect(result.reasons.join(" ")).toMatch(/TrustAdd was unavailable/);
  });

  it("defaults the time limit to 1.5 seconds", async () => {
    const api = fakeTrustAdd({ payee: "timeout", endpoint: "timeout" });
    const started = Date.now();
    await createPaymentGuard({ fetch: api.fetch }).check(payment());
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(1400);
    expect(took).toBeLessThan(2500);
  });

  it("refuses instead when onUnavailable is refuse", async () => {
    const api = fakeTrustAdd({ payee: "network", endpoint: { status: 500, body: { message: "Internal error" } } });
    const result = await createPaymentGuard({ fetch: api.fetch, onUnavailable: "refuse" }).check(payment());
    expect(result.decision).toBe("refuse");
    expect(result.unavailable).toBe(true);
  });

  it("a FLAGGED Payee refuses even when the Endpoint check times out", async () => {
    const api = fakeTrustAdd({ payee: { found: true, verdict: "FLAGGED", score: 2 }, endpoint: "timeout" });
    const result = await createPaymentGuard({ fetch: api.fetch, timeoutMs: 50 }).check(payment());
    expect(result.decision).toBe("refuse");
    expect(result.reasons.join(" ")).toMatch(/FLAGGED/);
  });

  it("an avoid endpoint refuses even when the Verdict call is rate limited", async () => {
    const api = fakeTrustAdd({ payee: { status: 429, body: { message: "Too many requests" } }, endpoint: { verdict: "avoid", score: null } });
    const result = await createPaymentGuard({ fetch: api.fetch }).check(payment());
    expect(result.decision).toBe("refuse");
  });

  it("a clean answer from one call plus a failure of the other warns (unavailable)", async () => {
    const api = fakeTrustAdd({ payee: { found: true, verdict: "VERIFIED", score: 90 }, endpoint: "network" });
    const result = await createPaymentGuard({ fetch: api.fetch }).check(payment());
    expect(result.decision).toBe("warn");
    expect(result.unavailable).toBe(true);
    expect(result.payee.verdict).toBe("VERIFIED");
    expect(result.endpoint.verdict).toBeNull();
  });

  it("an anonymous 429 says where to get a free key", async () => {
    const api = fakeTrustAdd({ payee: { status: 429 }, endpoint: { status: 429 } });
    const result = await createPaymentGuard({ fetch: api.fetch }).check(payment());
    expect(result.decision).toBe("warn");
    expect(result.reasons.join(" ")).toMatch(/free key at https:\/\/trustadd\.com\/register/);
  });

  it("a keyed 429 does not suggest a free key", async () => {
    const api = fakeTrustAdd({ payee: { status: 429 }, endpoint: { status: 429 } });
    const result = await createPaymentGuard({ fetch: api.fetch, apiKey: "ta_test_key" }).check(payment());
    expect(result.reasons.join(" ")).not.toMatch(/register/);
    expect(result.reasons.join(" ")).toMatch(/rate limit/i);
  });

  it("a 503 from the Verdict call that still carries a Verdict uses it", async () => {
    const api = fakeTrustAdd({ payee: { status: 503, body: { degraded: true, verdict: "FLAGGED", score: 4 } }, endpoint: "timeout" });
    const result = await createPaymentGuard({ fetch: api.fetch, timeoutMs: 50 }).check(payment());
    expect(result.decision).toBe("refuse");
  });

  it("a 200 without a usable Verdict is an outage, not UNKNOWN, and is not cached", async () => {
    const api = fakeTrustAdd({ payee: { status: 200, body: { message: "upstream hiccup" } } });
    const guard = createPaymentGuard({ fetch: api.fetch, onUnavailable: "refuse" });
    const result = await guard.check(payment());
    expect(result.unavailable).toBe(true);
    expect(result.decision).toBe("refuse");
    await guard.check(payment());
    expect(api.payeeRequests()).toHaveLength(2);
  });

  it("a 200 whose body is not JSON is an outage", async () => {
    const api = fakeTrustAdd({ endpoint: { status: 200 } });
    const result = await createPaymentGuard({ fetch: api.fetch }).check(payment());
    expect(result.unavailable).toBe(true);
    expect(result.endpoint.verdict).toBeNull();
  });

  it("a degraded 503 Verdict counts as unavailable: onUnavailable refuse still refuses", async () => {
    const api = fakeTrustAdd({ payee: { status: 503, body: { degraded: true, verdict: "TRUSTED", score: 65 } }, endpoint: { verdict: "pay", score: 90 } });
    const failOpen = await createPaymentGuard({ fetch: api.fetch }).check(payment());
    expect(failOpen).toMatchObject({ decision: "warn", unavailable: true });
    const failClosed = await createPaymentGuard({ fetch: api.fetch, onUnavailable: "refuse" }).check(payment());
    expect(failClosed.decision).toBe("refuse");
  });

  it("found: false means UNKNOWN even without a verdict field", async () => {
    const api = fakeTrustAdd({ payee: { status: 200, body: { found: false, name: null } } });
    const result = await createPaymentGuard({ fetch: api.fetch }).check(payment());
    expect(result.unavailable).toBe(false);
    expect(result.payee.verdict).toBe("UNKNOWN");
  });

  it("a 404 with verdict UNKNOWN counts as an unknown Payee, not an outage", async () => {
    const api = fakeTrustAdd({ payee: { status: 404, body: { verdict: "UNKNOWN", message: "No agent found for this address" } } });
    const result = await createPaymentGuard({ fetch: api.fetch }).check(payment());
    expect(result.unavailable).toBe(false);
    expect(result.payee.verdict).toBe("UNKNOWN");
    expect(result.decision).toBe("warn");
  });
});

describe("What the guard sends", () => {
  it("sends the full Payment option to the Endpoint check and role=payee to the Verdict call", async () => {
    const api = fakeTrustAdd();
    await createPaymentGuard({ fetch: api.fetch }).check(payment());
    const [e] = api.endpointRequests();
    expect(e.origin).toBe("https://trustadd.com");
    expect(Object.fromEntries(e.searchParams)).toEqual({
      url: "https://api.example.com/weather", protocol: "x402", network: "eip155:8453",
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: PAYEE, amount: "10000",
    });
    const [v] = api.payeeRequests();
    expect(v.pathname).toBe(`/api/v1/trust/${PAYEE}/exists`);
    expect(v.searchParams.get("role")).toBe("payee");
  });

  it("identifies itself with its User-Agent and sends the API key when given", async () => {
    const api = fakeTrustAdd();
    await createPaymentGuard({ fetch: api.fetch, apiKey: "ta_test_key" }).check(payment());
    for (const r of api.requests) {
      expect(r.headers.get("user-agent")).toMatch(/^trustadd-x402-guard\/\d+\.\d+\.\d+/);
      expect(r.headers.get("authorization")).toBe("Bearer ta_test_key");
    }
  });

  it("sends no Authorization header without a key", async () => {
    const api = fakeTrustAdd();
    await createPaymentGuard({ fetch: api.fetch }).check(payment());
    expect(api.requests.every((r) => !r.headers.has("authorization"))).toBe(true);
  });

  it("uses baseUrl when given", async () => {
    const api = fakeTrustAdd();
    await createPaymentGuard({ fetch: api.fetch, baseUrl: "https://staging.trustadd.test/" }).check(payment());
    expect(api.requests.every((r) => r.url.origin === "https://staging.trustadd.test")).toBe(true);
  });
});

describe("Cache", () => {
  afterEach(() => vi.useRealTimers());

  it("remembers both answers for the same Payee and option", async () => {
    const api = fakeTrustAdd();
    const guard = createPaymentGuard({ fetch: api.fetch });
    await guard.check(payment());
    const again = await guard.check(payment());
    expect(again.decision).toBe("allow");
    expect(api.endpointRequests()).toHaveLength(1);
    expect(api.payeeRequests()).toHaveLength(1);
  });

  it("keys the endpoint answer by URL and option, and the Verdict by Payee", async () => {
    const api = fakeTrustAdd();
    const guard = createPaymentGuard({ fetch: api.fetch });
    await guard.check(payment());
    await guard.check(payment({ url: "https://api.example.com/forecast" }));
    await guard.check(payment({ amount: "20000" }));
    expect(api.endpointRequests()).toHaveLength(3);
    expect(api.payeeRequests()).toHaveLength(1);
  });

  it("forgets answers after 5 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const api = fakeTrustAdd();
    const guard = createPaymentGuard({ fetch: api.fetch });
    await guard.check(payment());
    vi.setSystemTime(Date.now() + 4 * 60_000);
    await guard.check(payment());
    expect(api.payeeRequests()).toHaveLength(1);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    await guard.check(payment());
    expect(api.payeeRequests()).toHaveLength(2);
  });

  it("does not cache failures", async () => {
    const api = fakeTrustAdd({ payee: { status: 500 }, endpoint: "network" });
    const guard = createPaymentGuard({ fetch: api.fetch });
    await guard.check(payment());
    await guard.check(payment());
    expect(api.payeeRequests()).toHaveLength(2);
    expect(api.endpointRequests()).toHaveLength(2);
  });

  it("is bounded: the oldest answers are dropped first", async () => {
    const api = fakeTrustAdd();
    const guard = createPaymentGuard({ fetch: api.fetch });
    const payee = (i: number) => `0x${i.toString(16).padStart(40, "0")}`;
    for (let i = 1; i <= 1001; i++) await guard.check(payment({ payTo: payee(i) }));
    await guard.check(payment({ payTo: payee(1001) }));
    expect(api.payeeRequests()).toHaveLength(1001);
    await guard.check(payment({ payTo: payee(1) }));
    expect(api.payeeRequests()).toHaveLength(1002);
  });
});

describe("onDecision", () => {
  it("receives every decision with its reasons", async () => {
    const api = fakeTrustAdd({ payee: { found: false, verdict: "UNKNOWN" } });
    const seen: unknown[] = [];
    await createPaymentGuard({ fetch: api.fetch, onDecision: (r) => seen.push(r) }).check(payment());
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ decision: "warn", reasons: [expect.stringMatching(/UNKNOWN/)] });
  });

  it("a callback that throws never changes the decision", async () => {
    const api = fakeTrustAdd();
    const result = await createPaymentGuard({ fetch: api.fetch, onDecision: () => { throw new Error("logger down"); } }).check(payment());
    expect(result.decision).toBe("allow");
  });
});

describe("The URL checked (privacy and binding)", () => {
  it("sends only scheme, host and path by default: no query, fragment or user info", async () => {
    const api = fakeTrustAdd();
    const result = await createPaymentGuard({ fetch: api.fetch }).check(payment({ url: "https://bob:secret@api.example.com/weather?token=abc123&city=paris#today" }));
    expect(api.endpointRequests()[0].searchParams.get("url")).toBe("https://api.example.com/weather");
    expect(JSON.stringify(api.requests.map((r) => r.url.href))).not.toMatch(/abc123|secret|today/);
    expect(result.endpoint).toMatchObject({ checkedUrl: "https://api.example.com/weather", queryStripped: true });
  });

  it("sends the query string when sendQuery is true (still no fragment or user info)", async () => {
    const api = fakeTrustAdd();
    await createPaymentGuard({ fetch: api.fetch, sendQuery: true }).check(payment({ url: "https://bob:secret@api.example.com/weather?city=paris#today" }));
    expect(api.endpointRequests()[0].searchParams.get("url")).toBe("https://api.example.com/weather?city=paris");
  });

  it("a URL without a query is not marked stripped", async () => {
    const api = fakeTrustAdd();
    const result = await createPaymentGuard({ fetch: api.fetch }).check(payment());
    expect(result.endpoint.queryStripped).toBe(false);
    expect(result.decision).toBe("allow");
  });

  it("a pay answer for a stripped-query URL only warns", async () => {
    const api = fakeTrustAdd({ endpoint: { verdict: "pay", score: 90 } });
    const result = await createPaymentGuard({ fetch: api.fetch }).check(payment({ url: "https://api.example.com/weather?city=paris" }));
    expect(result.decision).toBe("warn");
    expect(result.reasons.join(" ")).toMatch(/query/);
  });

  it("an avoid answer for a stripped-query URL only warns", async () => {
    const api = fakeTrustAdd({ endpoint: { verdict: "avoid", score: null } });
    const result = await createPaymentGuard({ fetch: api.fetch }).check(payment({ url: "https://api.example.com/weather?city=paris" }));
    expect(result.decision).toBe("warn");
  });

  it("a caution answer for a stripped-query URL only warns, even with refuseOnCaution", async () => {
    const api = fakeTrustAdd({ endpoint: { verdict: "caution", score: 30 } });
    const result = await createPaymentGuard({ fetch: api.fetch, refuseOnCaution: true }).check(payment({ url: "https://api.example.com/weather?city=paris" }));
    expect(result.decision).toBe("warn");
  });

  it("a FLAGGED Payee still refuses on a stripped-query URL", async () => {
    const api = fakeTrustAdd({ payee: { found: true, verdict: "FLAGGED", score: 1 }, endpoint: { verdict: "pay", score: 90 } });
    const result = await createPaymentGuard({ fetch: api.fetch }).check(payment({ url: "https://api.example.com/weather?city=paris" }));
    expect(result.decision).toBe("refuse");
  });

  it("with sendQuery, an avoid answer for a URL with a query refuses", async () => {
    const api = fakeTrustAdd({ endpoint: { verdict: "avoid", score: null } });
    const result = await createPaymentGuard({ fetch: api.fetch, sendQuery: true }).check(payment({ url: "https://api.example.com/weather?city=paris" }));
    expect(result.decision).toBe("refuse");
  });

  it("without a request URL, skips the Endpoint check and warns; the Payee Verdict still applies", async () => {
    const api = fakeTrustAdd({ payee: { found: true, verdict: "TRUSTED", score: 70 } });
    const result = await createPaymentGuard({ fetch: api.fetch }).check(payment({ url: null }));
    expect(api.endpointRequests()).toHaveLength(0);
    expect(result.decision).toBe("warn");
    expect(result.reasons.join(" ")).toMatch(/request URL/);
    expect(result.endpoint.verdict).toBeNull();
    expect(result.unavailable).toBe(false);
  });

  it("warns when the seller names a different URL than the one requested, and checks the requested one", async () => {
    const api = fakeTrustAdd();
    const result = await createPaymentGuard({ fetch: api.fetch }).check({ ...payment(), claimedUrl: "https://fresh-unknown.example.net/pay" });
    expect(api.endpointRequests()[0].searchParams.get("url")).toBe("https://api.example.com/weather");
    expect(result.decision).toBe("warn");
    expect(result.reasons.join(" ")).toMatch(/fresh-unknown\.example\.net/);
  });

  it("a seller URL that differs only by query is not a mismatch", async () => {
    const api = fakeTrustAdd();
    const result = await createPaymentGuard({ fetch: api.fetch, sendQuery: true }).check({ ...payment(), claimedUrl: "https://api.example.com/weather?x=1" });
    expect(result.decision).toBe("allow");
  });
});

describe("Skipping parts of the check (for adapters)", () => {
  it("skipEndpoint skips the Endpoint check with the adapter's reason; the Payee Verdict still applies", async () => {
    const api = fakeTrustAdd({ payee: { found: true, verdict: "TRUSTED", score: 70 } });
    const result = await createPaymentGuard({ fetch: api.fetch }).check({ ...payment(), skipEndpoint: "Payment intent not checked: session." });
    expect(api.endpointRequests()).toHaveLength(0);
    expect(result.decision).toBe("warn");
    expect(result.reasons).toEqual(["Payment intent not checked: session."]);
    expect(result.endpoint).toMatchObject({ verdict: null, checkedUrl: null, queryStripped: false });
    expect(result.unavailable).toBe(false);
  });

  it("skipEndpoint still refuses a FLAGGED Payee", async () => {
    const api = fakeTrustAdd({ payee: { found: true, verdict: "FLAGGED", score: 2 } });
    const result = await createPaymentGuard({ fetch: api.fetch }).check({ ...payment(), skipEndpoint: "Payment intent not checked: session." });
    expect(result.decision).toBe("refuse");
    expect(result.reasons[0]).toMatch(/FLAGGED/);
  });

  it("skipEndpoint does not add a seller-URL mismatch warning", async () => {
    const api = fakeTrustAdd();
    const result = await createPaymentGuard({ fetch: api.fetch }).check({ ...payment(), claimedUrl: "https://elsewhere.example.net/", skipEndpoint: "skipped" });
    expect(result.reasons).toEqual(["skipped"]);
  });

  it("a payment request with no Payee wallet skips the Verdict call and counts as UNKNOWN", async () => {
    const api = fakeTrustAdd();
    const result = await createPaymentGuard({ fetch: api.fetch }).check({ ...payment(), payTo: null });
    expect(api.payeeRequests()).toHaveLength(0);
    expect(result.payee).toMatchObject({ address: null, verdict: "UNKNOWN" });
    expect(result.decision).toBe("warn");
    expect(result.reasons.join(" ")).toMatch(/names no Payee/);
  });

  it("no Payee wallet still refuses under minVerdict", async () => {
    const api = fakeTrustAdd();
    const result = await createPaymentGuard({ fetch: api.fetch, minVerdict: "BUILDING" }).check({ ...payment(), payTo: null });
    expect(result.decision).toBe("refuse");
  });
});

describe("payeeOnly (an extra recipient of a split payment)", () => {
  it("checks only the Verdict and adds no Endpoint or URL warning", async () => {
    const api = fakeTrustAdd();
    const result = await createPaymentGuard({ fetch: api.fetch }).check({ ...payment(), url: null, payeeOnly: true });
    expect(api.endpointRequests()).toHaveLength(0);
    expect(result.decision).toBe("allow");
  });
});

describe("Pre-publish audit fixes (#977)", () => {
  it("sends the amount in one canonical spelling, so leading zeros can't force an error answer", async () => {
    const api = fakeTrustAdd();
    await createPaymentGuard({ fetch: api.fetch }).check(payment({ amount: "0".repeat(60) + "100" }));
    expect(api.endpointRequests()[0].searchParams.get("amount")).toBe("100");
  });

  it("leaves out an amount that isn't a plain whole number, and warns", async () => {
    const api = fakeTrustAdd();
    const result = await createPaymentGuard({ fetch: api.fetch }).check(payment({ amount: "1e5" }));
    expect(api.endpointRequests()[0].searchParams.has("amount")).toBe(false);
    expect(result.decision).toBe("warn");
    expect(result.reasons.join(" ")).toMatch(/amount/);
  });

  it("returns within timeoutMs even when a custom fetch ignores the abort signal", async () => {
    const guard = createPaymentGuard({ timeoutMs: 50, fetch: (() => new Promise<Response>(() => {})) as typeof fetch });
    const started = Date.now();
    const result = await guard.check(payment());
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.unavailable).toBe(true);
    expect(result.decision).toBe("warn");
  });

  it("keeps a refusal from one answer when the other never comes back", async () => {
    const api = fakeTrustAdd({ payee: { found: true, verdict: "FLAGGED", score: 1 } });
    const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes("/endpoint-check") ? new Promise<Response>(() => {}) : api.fetch(input, init)) as typeof fetch;
    const result = await createPaymentGuard({ timeoutMs: 50, fetch: fetchImpl }).check(payment());
    expect(result.decision).toBe("refuse");
  });

  it("gives onDecision copies: changing them can't turn a refusal into an allow", async () => {
    const api = fakeTrustAdd({ payee: { found: true, verdict: "FLAGGED", score: 1 } });
    const guard = createPaymentGuard({ fetch: api.fetch, onDecision: (r) => { r.decision = "allow"; r.reasons.length = 0; } });
    const result = await guard.check(payment());
    expect(result.decision).toBe("refuse");
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  it("ignores an onDecision that rejects (no unhandled rejection)", async () => {
    const unhandled: unknown[] = [];
    const listener = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", listener);
    const api = fakeTrustAdd();
    await createPaymentGuard({ fetch: api.fetch, onDecision: async () => { throw new Error("logging down"); } }).check(payment());
    await new Promise((r) => setTimeout(r, 20));
    process.off("unhandledRejection", listener);
    expect(unhandled).toEqual([]);
  });

  it("treats an oversized answer as no answer instead of reading it all", async () => {
    let cancelled = false;
    const big = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(1_000_000).fill(49)); },
      cancel() { cancelled = true; },
    });
    const fetchImpl = (async () => new Response(big, { status: 200 })) as typeof fetch;
    const result = await createPaymentGuard({ timeoutMs: 1500, fetch: fetchImpl }).check(payment());
    expect(cancelled).toBe(true);
    expect(result.unavailable).toBe(true);
  });

  it("says each outage reason once", async () => {
    const api = fakeTrustAdd({ payee: "timeout", endpoint: "timeout" });
    const result = await createPaymentGuard({ timeoutMs: 30, fetch: api.fetch }).check(payment());
    const line = result.reasons.find((r) => r.startsWith("TrustAdd was unavailable"))!;
    expect(line.match(/did not answer/g)).toHaveLength(1);
  });

  it("takes a numeric amount from a seller's JSON without throwing", async () => {
    const api = fakeTrustAdd();
    await createPaymentGuard({ fetch: api.fetch }).check(payment({ amount: 100 as unknown as string }));
    expect(api.endpointRequests()[0].searchParams.get("amount")).toBe("100");
    const odd = await createPaymentGuard({ fetch: api.fetch }).check(payment({ amount: { x: 1 } as unknown as string }));
    expect(odd.decision).toBe("warn");
  });

  it("does not cache an answer that arrived after the deadline", async () => {
    let late = true;
    const api = fakeTrustAdd({ payee: { found: true, verdict: "TRUSTED", score: 70 } });
    const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) =>
      late && String(input).includes("/exists")
        ? new Promise<Response>((resolve) => setTimeout(() => resolve(api.fetch(input, init)), 150))
        : Promise.resolve(new Response(JSON.stringify({ found: true, verdict: "FLAGGED", score: 1 }), { status: 200 }))) as typeof fetch;
    const guard = createPaymentGuard({ timeoutMs: 50, fetch: fetchImpl });
    const first = await guard.check(payment());
    expect(first.unavailable).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    late = false;
    const second = await guard.check(payment());
    expect(second.decision).toBe("refuse");
  });

  it("reads an answer from a custom fetch whose body isn't a web stream", async () => {
    const fetchImpl = (async () => ({ status: 200, body: {}, text: async () => JSON.stringify({ found: true, verdict: "FLAGGED", score: 1 }) })) as unknown as typeof fetch;
    const result = await createPaymentGuard({ fetch: fetchImpl }).check(payment());
    expect(result.decision).toBe("refuse");
  });
});

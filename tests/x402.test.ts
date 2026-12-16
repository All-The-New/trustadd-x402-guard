// The x402 v2 adapter, driven through the real @x402/core client and the real @x402/fetch and @x402/axios wrappers
// against a local paid server. Only TrustAdd is faked (tests/fake-trustadd.ts); the guard reaches it through the
// `fetch` option, never through the payment-wrapped fetch.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import axios from "axios";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { x402Client } from "@x402/core/client";
import { encodePaymentRequiredHeader } from "@x402/core/http";
import type { PaymentRequired } from "@x402/core/types";
import { wrapFetchWithPayment } from "@x402/fetch";
import { wrapAxiosWithPayment } from "@x402/axios";
import { withTrustAddGuard } from "../src/x402.js";
import type { GuardResult } from "../src/index.js";
import { fakeTrustAdd, PAYEE, type FakeTrustAdd } from "./fake-trustadd.js";

const NETWORK = "eip155:8453";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

/** A paid server: every path asks for 0.01 USDC, names `resourceUrl` (or the real URL) as its resource, and serves 200
 * once a PAYMENT-SIGNATURE arrives. /old-* redirects to /new-*. Counts paid requests per path. */
let server: Server;
let origin: string;
let resourceUrl: string | null = null;
let payTo = PAYEE;
const paid: string[] = [];

function handler(req: IncomingMessage, res: ServerResponse) {
  const path = req.url ?? "/";
  if (path.startsWith("/old-")) {
    res.writeHead(302, { location: path.replace("/old-", "/new-") });
    res.end();
    return;
  }
  if (req.headers["payment-signature"]) {
    paid.push(path);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, path }));
    return;
  }
  const paymentRequired: PaymentRequired = {
    x402Version: 2,
    resource: { url: resourceUrl ?? `${origin}${path}` },
    accepts: [{ scheme: "exact", network: NETWORK, asset: USDC, amount: "10000", payTo, maxTimeoutSeconds: 60, extra: {} }],
  };
  res.writeHead(402, { "PAYMENT-REQUIRED": encodePaymentRequiredHeader(paymentRequired), "content-type": "application/json" });
  res.end("{}");
}

beforeAll(async () => {
  server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

/** An x402 client with a stand-in "exact" scheme that "signs" without a wallet. */
function payingClient(): x402Client {
  return x402Client.fromConfig({
    spendControls: false,
    schemes: [{
      network: NETWORK,
      client: { scheme: "exact", createPaymentPayload: async (x402Version: number) => ({ x402Version, payload: { signature: "0xfake" } }) },
    }],
  });
}

function setup(answers: Parameters<typeof fakeTrustAdd>[0] = {}, options: Parameters<typeof withTrustAddGuard>[1] = {}) {
  resourceUrl = null;
  payTo = PAYEE;
  paid.length = 0;
  const api: FakeTrustAdd = fakeTrustAdd(answers);
  const decisions: GuardResult[] = [];
  const http = withTrustAddGuard(payingClient(), { fetch: api.fetch, onDecision: (r) => decisions.push(r), ...options });
  return { api, decisions, http, payFetch: wrapFetchWithPayment(fetch, http) };
}

describe("x402 v2 adapter with @x402/fetch", () => {
  it("lets an allowed payment through", async () => {
    const { payFetch, decisions } = setup();
    const res = await payFetch(`${origin}/weather`);
    expect(res.status).toBe(200);
    expect(paid).toEqual(["/weather"]);
    expect(decisions.map((d) => d.decision)).toEqual(["allow"]);
  });

  it("lets a warned payment through", async () => {
    const { payFetch, decisions } = setup({ payee: { found: false, verdict: "UNKNOWN" } });
    const res = await payFetch(`${origin}/weather`);
    expect(res.status).toBe(200);
    expect(decisions[0].decision).toBe("warn");
  });

  it("aborts a refused payment before anything is signed", async () => {
    const { payFetch } = setup({ payee: { found: true, verdict: "FLAGGED", score: 2 } });
    await expect(payFetch(`${origin}/weather`)).rejects.toThrow(/TrustAdd refused this payment.*FLAGGED/);
    expect(paid).toEqual([]);
  });

  it("checks the full Payment option it is about to pay", async () => {
    const { payFetch, api } = setup();
    await payFetch(`${origin}/weather`);
    const q = Object.fromEntries(api.endpointRequests()[0].searchParams);
    expect(q).toEqual({ url: `${origin}/weather`, protocol: "x402", network: NETWORK, asset: USDC, payTo: PAYEE, amount: "10000" });
    expect(api.payeeRequests()[0].pathname).toBe(`/api/v1/trust/${PAYEE}/exists`);
  });

  it("checks the URL actually requested, not a resource URL the seller names", async () => {
    const { payFetch, api, decisions } = setup();
    resourceUrl = "https://never-seen.example.net/pay";
    await payFetch(`${origin}/weather`);
    expect(api.endpointRequests()[0].searchParams.get("url")).toBe(`${origin}/weather`);
    expect(decisions[0].decision).toBe("warn");
    expect(decisions[0].reasons.join(" ")).toMatch(/never-seen\.example\.net/);
  });

  it("checks the final URL after a redirect", async () => {
    const { payFetch, api } = setup();
    await payFetch(`${origin}/old-weather`);
    expect(api.endpointRequests()[0].searchParams.get("url")).toBe(`${origin}/new-weather`);
  });

  it("binds each check to its own request when two run at once", async () => {
    const { http, payFetch, api } = setup();
    // A second hook holds each request until both have had their 402 read, so both URLs are recorded before either
    // check runs: a guard that kept "the last URL" in one shared variable would check /b twice.
    let release!: () => void;
    const bothArrived = new Promise<void>((resolve) => { release = resolve; });
    let arrived = 0;
    http.onPaymentRequired(async () => {
      if (++arrived === 2) release();
      await bothArrived;
    });
    await Promise.all([payFetch(`${origin}/a`), payFetch(`${origin}/b`)]);
    const urls = api.endpointRequests().map((u) => u.searchParams.get("url")).sort();
    expect(urls).toEqual([`${origin}/a`, `${origin}/b`]);
  });

  it("sends no query string by default, and a stripped-query pay only warns", async () => {
    const { payFetch, api, decisions } = setup({ endpoint: { verdict: "pay", score: 95 } });
    await payFetch(`${origin}/weather?token=s3cret`);
    expect(api.endpointRequests()[0].searchParams.get("url")).toBe(`${origin}/weather`);
    expect(JSON.stringify(api.requests.map((r) => r.url.href))).not.toContain("s3cret");
    expect(decisions[0].decision).toBe("warn");
  });

  it("a stripped-query avoid warns and pays instead of refusing", async () => {
    const { payFetch, decisions } = setup({ endpoint: { verdict: "avoid", score: null } });
    const res = await payFetch(`${origin}/weather?city=paris`);
    expect(res.status).toBe(200);
    expect(decisions[0].decision).toBe("warn");
  });

  it("an avoid answer refuses when the URL had no query", async () => {
    const { payFetch } = setup({ endpoint: { verdict: "avoid", score: null, reasons: ["The pay-to address you sent is not one of the recipients."] } });
    await expect(payFetch(`${origin}/weather`)).rejects.toThrow(/avoid/);
    expect(paid).toEqual([]);
  });

  it("pays with a warning when TrustAdd is down", async () => {
    const { payFetch, decisions } = setup({ payee: "network", endpoint: "network" });
    const res = await payFetch(`${origin}/weather`);
    expect(res.status).toBe(200);
    expect(decisions[0]).toMatchObject({ decision: "warn", unavailable: true });
  });

  it("without the guarded HTTP client the URL is unknown: the Endpoint check is skipped with a warning", async () => {
    resourceUrl = null;
    paid.length = 0;
    const api = fakeTrustAdd();
    const decisions: GuardResult[] = [];
    const client = payingClient();
    withTrustAddGuard(client, { fetch: api.fetch, onDecision: (r) => decisions.push(r) });
    const res = await wrapFetchWithPayment(fetch, client)(`${origin}/weather`);
    expect(res.status).toBe(200);
    expect(api.endpointRequests()).toHaveLength(0);
    expect(decisions[0].decision).toBe("warn");
  });
});

describe("x402 v2 adapter with @x402/axios", () => {
  it("lets an allowed payment through and checks the URL requested", async () => {
    const { http, api, decisions } = setup();
    const res = await wrapAxiosWithPayment(axios.create(), http).get(`${origin}/weather`);
    expect(res.status).toBe(200);
    expect(decisions[0].decision).toBe("allow");
    expect(api.endpointRequests()[0].searchParams.get("url")).toBe(`${origin}/weather`);
  });

  it("aborts a refused payment", async () => {
    const { http } = setup({ endpoint: { verdict: "avoid", score: null } });
    await expect(wrapAxiosWithPayment(axios.create(), http).get(`${origin}/weather`)).rejects.toThrow(/TrustAdd refused/);
    expect(paid).toEqual([]);
  });

  it("checks the final URL after a redirect", async () => {
    const { http, api } = setup();
    await wrapAxiosWithPayment(axios.create(), http).get(`${origin}/old-weather`);
    expect(api.endpointRequests()[0].searchParams.get("url")).toBe(`${origin}/new-weather`);
  });

  it("uses baseURL plus path as the URL requested", async () => {
    const { http, api } = setup();
    await wrapAxiosWithPayment(axios.create({ baseURL: origin }), http).get("/weather");
    expect(api.endpointRequests()[0].searchParams.get("url")).toBe(`${origin}/weather`);
  });
});

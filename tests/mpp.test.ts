// The MPP adapter, driven through the real mppx client (Fetch.from and Mppx.create) against a local paid server that
// sends real MPP challenges. Only TrustAdd is faked (tests/fake-trustadd.ts); the guard reaches it through the
// `fetch` option, never through the payment-aware fetch. The stand-in payment methods use mppx's own Tempo charge
// and session schemas and "sign" without a wallet.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Challenge, Credential, Method } from "mppx";
import { Fetch, Mppx } from "mppx/client";
import { Methods } from "mppx/tempo";
import { withTrustAddGuard } from "../src/mpp.js";
import type { GuardOptions, GuardResult } from "../src/index.js";
import { fakeTrustAdd, PAYEE, type FakeTrustAdd } from "./fake-trustadd.js";

const PATH_USD = "0x20c0000000000000000000000000000000000000";
/** A second recipient a charge can pay part of the amount to (`methodDetails.splits`). */
const SPLIT = "0x2222222222222222222222222222222222222222";

/**
 * A paid MPP server. Every path asks for 0.01 pathUSD to `payTo` on Tempo, in a challenge whose realm names a
 * different host (a seller can write anything there), and serves 200 once a Payment credential arrives.
 * Path words: "session" asks for a session payment; "nochain" leaves out the chain id; "slow" answers its 402 late;
 * "sameid" reuses one challenge id; /old-* redirects to /new-*. Records every paid path.
 */
let server: Server;
let origin: string;
let payTo: string = PAYEE;
let counter = 0;
const paid: string[] = [];

async function handler(req: IncomingMessage, res: ServerResponse) {
  const path = req.url ?? "/";
  if (path.startsWith("/old-")) {
    res.writeHead(302, { location: path.replace("/old-", "/new-") });
    res.end();
    return;
  }
  if (req.headers.authorization?.startsWith("Payment ")) {
    paid.push(path);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, path }));
    return;
  }
  if (path.includes("slow")) await new Promise((resolve) => setTimeout(resolve, 60));
  const session = path.includes("session");
  const challenge = Challenge.from({
    id: path.includes("sameid") ? "same-id" : `challenge-${++counter}`,
    // A session proof is signed for the server's own realm (mppx refuses others); a charge names a spoofed one.
    realm: session ? "127.0.0.1" : "spoofed.example.net",
    method: "tempo",
    intent: session ? "session" : "charge",
    request: session
      ? { amount: "1", currency: PATH_USD, recipient: payTo, unitType: "request" }
      : {
          amount: "10000", currency: PATH_USD, recipient: payTo,
          ...(path.includes("fakechain") ? { chainId: 1 } : {}),
          ...(path.includes("nochain") ? {} : { methodDetails: { chainId: 4217, ...(path.includes("manysplit")
            ? { splits: Array.from({ length: 11 }, (_, i) => ({ amount: "1", recipient: `0x${(i + 1).toString(16).padStart(40, "0")}` })) }
            : path.includes("split") ? { splits: [{ amount: "100", recipient: SPLIT }] } : {}) } }),
        },
  });
  res.writeHead(402, { "WWW-Authenticate": Challenge.serialize(challenge), "content-type": "application/json" });
  res.end("{}");
}

beforeAll(async () => {
  server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

/** Stand-in Tempo methods: real mppx schemas, a fake signature. */
const charge = Method.toClient(Methods.charge, {
  async createCredential({ challenge }) {
    return Credential.serialize({ challenge, payload: { type: "hash", hash: `0x${"ab".repeat(32)}` } });
  },
});
const session = Method.toClient(Methods.session, {
  async createCredential({ challenge }) {
    return Credential.serialize({ challenge, payload: { action: "voucher" } });
  },
});

/** A fetch that holds the first `n` answers until all are in, so no request is checked before the others' 402s arrive. */
function barrierFetch(n: number): typeof fetch {
  let release!: () => void;
  const allIn = new Promise<void>((resolve) => (release = resolve));
  let count = 0;
  return async (input, init) => {
    const res = await fetch(input, init);
    if (++count === n) release();
    if (count <= n) await allIn;
    return res;
  };
}

function setup(answers: Parameters<typeof fakeTrustAdd>[0] = {}, options: GuardOptions = {}) {
  payTo = PAYEE;
  paid.length = 0;
  const api: FakeTrustAdd = fakeTrustAdd(answers);
  const decisions: GuardResult[] = [];
  const guardOptions: GuardOptions = { fetch: api.fetch, onDecision: (r) => decisions.push(r), ...options };
  const payFetch = Fetch.from(withTrustAddGuard({ methods: [charge, session], fetch: globalThis.fetch }, guardOptions));
  return { api, decisions, payFetch };
}

describe("MPP adapter with mppx", () => {
  it("lets an allowed payment through and checks the full Tempo charge option", async () => {
    const { payFetch, decisions, api } = setup();
    const res = await payFetch(`${origin}/weather`);
    expect(res.status).toBe(200);
    expect(paid).toEqual(["/weather"]);
    expect(decisions.map((d) => d.decision)).toEqual(["allow"]);
    const q = api.endpointRequests()[0].searchParams;
    expect(Object.fromEntries(q)).toEqual({
      url: `${origin}/weather`, protocol: "mpp", network: "eip155:4217", asset: PATH_USD, payTo: PAYEE, amount: "10000",
    });
    expect(api.payeeRequests()[0].pathname).toBe(`/api/v1/trust/${PAYEE}/exists`);
  });

  it("declines a refused payment (FLAGGED Payee): nothing is paid and the 402 comes back", async () => {
    const { payFetch, decisions } = setup({ payee: { found: true, verdict: "FLAGGED", score: 2 } });
    const res = await payFetch(`${origin}/weather`);
    expect(res.status).toBe(402);
    expect(paid).toEqual([]);
    expect(decisions[0].decision).toBe("refuse");
    expect(decisions[0].reasons[0]).toMatch(/FLAGGED/);
  });

  it("declines an avoid endpoint", async () => {
    const { payFetch } = setup({ endpoint: { verdict: "avoid", score: null, reasons: ["The pay-to address changed."] } });
    const res = await payFetch(`${origin}/weather`);
    expect(res.status).toBe(402);
    expect(paid).toEqual([]);
  });

  it("pays on warn (an UNKNOWN Payee)", async () => {
    const { payFetch, decisions } = setup({ payee: { found: false, name: null, verdict: "UNKNOWN" } });
    const res = await payFetch(`${origin}/weather`);
    expect(res.status).toBe(200);
    expect(decisions[0].decision).toBe("warn");
  });

  it("a Tempo challenge without a chain id is checked on Tempo mainnet", async () => {
    const { payFetch, api } = setup();
    await payFetch(`${origin}/nochain`);
    expect(api.endpointRequests()[0].searchParams.get("network")).toBe("eip155:4217");
  });

  it("checks the URL requested, never the challenge's realm", async () => {
    const { payFetch, api } = setup();
    await payFetch(`${origin}/weather`);
    expect(api.endpointRequests()[0].searchParams.get("url")).toBe(`${origin}/weather`);
    expect(api.requests.some((r) => r.url.href.includes("spoofed.example.net"))).toBe(false);
  });

  it("checks the final URL after a redirect", async () => {
    const { payFetch, api } = setup();
    const res = await payFetch(`${origin}/old-report`);
    expect(res.status).toBe(200);
    expect(api.endpointRequests()[0].searchParams.get("url")).toBe(`${origin}/new-report`);
  });

  it("sends no query string by default, and a stripped-query pay only warns", async () => {
    const { payFetch, api, decisions } = setup();
    await payFetch(`${origin}/weather?token=secret`);
    expect(api.endpointRequests()[0].searchParams.get("url")).toBe(`${origin}/weather`);
    expect(api.requests.some((r) => r.url.href.includes("secret"))).toBe(false);
    expect(decisions[0].decision).toBe("warn");
  });

  it("a stripped-query avoid only warns (and pays)", async () => {
    const { payFetch } = setup({ endpoint: { verdict: "avoid", score: null } });
    const res = await payFetch(`${origin}/weather?token=secret`);
    expect(res.status).toBe(200);
  });

  it("concurrent requests keep their own URL", async () => {
    const { payFetch, decisions } = setup({
      endpoint: (url) => (url?.endsWith("/slow-bad") ? { verdict: "avoid", score: null } : { verdict: "pay", score: 90 }),
    });
    const [bad, good] = await Promise.all([payFetch(`${origin}/slow-bad`), payFetch(`${origin}/good`)]);
    expect(bad.status).toBe(402);
    expect(good.status).toBe(200);
    expect(paid).toEqual(["/good"]);
    const byUrl = Object.fromEntries(decisions.map((d) => [d.endpoint.checkedUrl, d.decision]));
    expect(byUrl).toEqual({ [`${origin}/slow-bad`]: "refuse", [`${origin}/good`]: "allow" });
  });

  it("one challenge id answering at two URLs at once: the avoid one is never paid", async () => {
    const { payFetch, decisions } = setup({
      endpoint: (url) => (url?.includes("bad") ? { verdict: "avoid", score: null } : { verdict: "pay", score: 90 }),
    });
    const [bad] = await Promise.all([payFetch(`${origin}/slow-sameid-bad`), payFetch(`${origin}/sameid-good`)]);
    expect(bad.status).toBe(402);
    expect(paid).not.toContain("/slow-sameid-bad");
    expect(decisions).toHaveLength(2);
  });

  it("when both 402s arrive before either is checked, every check covers both URLs", async () => {
    payTo = PAYEE;
    paid.length = 0;
    const api = fakeTrustAdd({ endpoint: (url) => (url?.includes("bad") ? { verdict: "avoid", score: null } : { verdict: "pay", score: 90 }) });
    const decisions: GuardResult[] = [];
    const payFetch = Fetch.from(withTrustAddGuard({ methods: [charge], fetch: barrierFetch(2) }, { fetch: api.fetch, onDecision: (r) => decisions.push(r) }));
    const [bad, good] = await Promise.all([payFetch(`${origin}/sameid-bad`), payFetch(`${origin}/sameid-good`)]);
    expect([bad.status, good.status]).toEqual([402, 402]);
    expect(paid).toEqual([]);
    expect(decisions.map((d) => d.decision)).toEqual(["refuse", "refuse"]);
    expect(decisions[0].reasons.join(" ")).toMatch(/answered at 2 URLs/);
  });

  it("checks the Verdict of every split recipient: a FLAGGED one refuses", async () => {
    const { payFetch, decisions, api } = setup({
      payee: (address) => (address.toLowerCase() === SPLIT ? { found: true, verdict: "FLAGGED", score: 1 } : { found: true, verdict: "TRUSTED", score: 72 }),
    });
    const res = await payFetch(`${origin}/split`);
    expect(res.status).toBe(402);
    expect(paid).toEqual([]);
    expect(api.payeeRequests().map((u) => u.pathname.split("/")[4].toLowerCase()).sort()).toEqual([PAYEE, SPLIT]);
    expect(decisions).toHaveLength(1);
    expect(decisions[0].reasons[0]).toContain(SPLIT);
  });

  it("takes the chain only from methodDetails, as the signer does (audit)", async () => {
    const { payFetch, api } = setup();
    await payFetch(`${origin}/nochain-fakechain`);
    expect(api.endpointRequests()[0].searchParams.get("network")).toBe("eip155:4217");
  });

  it("refuses a payment split among more recipients than the guard can check (audit)", async () => {
    const { payFetch, decisions } = setup();
    const res = await payFetch(`${origin}/manysplit`);
    expect(res.status).toBe(402);
    expect(paid).toEqual([]);
    expect(decisions[0].decision).toBe("refuse");
    expect(decisions[0].reasons[0]).toMatch(/split among 11 other recipients/);
  });

  it("clean split recipients pay, and the Endpoint check is asked once", async () => {
    const { payFetch, decisions, api } = setup();
    const res = await payFetch(`${origin}/split`);
    expect(res.status).toBe(200);
    expect(api.endpointRequests()).toHaveLength(1);
    expect(decisions.map((d) => d.decision)).toEqual(["allow"]);
  });
});

describe("Challenge ids shared between requests (outside review)", () => {
  const avoidBad = { endpoint: (url: string | null) => (url?.includes("bad") ? { verdict: "avoid" as const, score: null } : { verdict: "pay" as const, score: 90 }) };

  it("two requests at once to the same avoid URL with one challenge id are both refused", async () => {
    payTo = PAYEE;
    paid.length = 0;
    const api = fakeTrustAdd(avoidBad);
    const decisions: GuardResult[] = [];
    const payFetch = Fetch.from(withTrustAddGuard({ methods: [charge], fetch: barrierFetch(2) }, { fetch: api.fetch, onDecision: (r) => decisions.push(r) }));
    const results = await Promise.all([payFetch(`${origin}/sameid-bad`), payFetch(`${origin}/sameid-bad`)]);
    expect(results.map((r) => r.status)).toEqual([402, 402]);
    expect(decisions.map((d) => d.decision)).toEqual(["refuse", "refuse"]);
  });

  it("the ambiguity warning names URLs without their query strings", async () => {
    payTo = PAYEE;
    const api = fakeTrustAdd();
    const decisions: GuardResult[] = [];
    const payFetch = Fetch.from(withTrustAddGuard({ methods: [charge], fetch: barrierFetch(2) }, { fetch: api.fetch, onDecision: (r) => decisions.push(r) }));
    await Promise.all([payFetch(`${origin}/sameid-a?token=secret`), payFetch(`${origin}/sameid-b`)]);
    const text = decisions.flatMap((d) => d.reasons).join(" ");
    expect(text).toMatch(/answered at 2 URLs/);
    expect(text).not.toContain("secret");
  });

  it("checks at most 5 URLs for one challenge id, and warns when there were more", async () => {
    payTo = PAYEE;
    const api = fakeTrustAdd();
    const decisions: GuardResult[] = [];
    const payFetch = Fetch.from(withTrustAddGuard({ methods: [charge], fetch: barrierFetch(7) }, { fetch: api.fetch, onDecision: (r) => decisions.push(r) }));
    await Promise.all([1, 2, 3, 4, 5, 6, 7].map((i) => payFetch(`${origin}/sameid-${i}`)));
    expect(decisions).toHaveLength(7);
    expect(api.endpointRequests().length).toBeLessThanOrEqual(7 * 5);
    expect(decisions.every((d) => d.decision === "warn" && d.reasons.join(" ").includes("more than 5"))).toBe(true);
  });
});

describe("Session and stream payments", () => {
  it("skips the Endpoint check and warns \"payment intent not checked\"; pays", async () => {
    const { payFetch, decisions, api } = setup();
    const res = await payFetch(`${origin}/session-feed`);
    expect(res.status).toBe(200);
    expect(api.endpointRequests()).toHaveLength(0);
    expect(decisions[0].decision).toBe("warn");
    expect(decisions[0].reasons.join(" ")).toMatch(/payment intent not checked/i);
    expect(decisions[0].reasons.join(" ")).toMatch(/session/);
  });

  it("the Payee Verdict still applies: a FLAGGED Payee declines a session", async () => {
    const { payFetch } = setup({ payee: { found: true, verdict: "FLAGGED", score: 2 } });
    const res = await payFetch(`${origin}/session-feed`);
    expect(res.status).toBe(402);
    expect(paid).toEqual([]);
  });
});

describe("Composing with your own mppx config", () => {
  it("works with Mppx.create (no polyfill)", async () => {
    payTo = PAYEE;
    paid.length = 0;
    const api = fakeTrustAdd({ payee: { found: true, verdict: "FLAGGED", score: 2 } });
    const mppx = Mppx.create(withTrustAddGuard({ methods: [charge], polyfill: false }, { fetch: api.fetch }));
    const res = await mppx.fetch(`${origin}/weather`);
    expect(res.status).toBe(402);
    expect(paid).toEqual([]);
  });

  it("runs your onChallenge after an allowed check and uses its answer", async () => {
    const api = fakeTrustAdd();
    const seen: string[] = [];
    const payFetch = Fetch.from(withTrustAddGuard({
      methods: [charge],
      onChallenge: async (challenge, { createCredential }) => {
        seen.push(challenge.intent);
        return createCredential();
      },
    }, { fetch: api.fetch }));
    paid.length = 0;
    const res = await payFetch(`${origin}/weather`);
    expect(res.status).toBe(200);
    expect(seen).toEqual(["charge"]);
  });

  it("never runs your onChallenge for a refused payment", async () => {
    const api = fakeTrustAdd({ payee: { found: true, verdict: "FLAGGED", score: 2 } });
    let called = false;
    const payFetch = Fetch.from(withTrustAddGuard({
      methods: [charge],
      onChallenge: async () => {
        called = true;
        return undefined;
      },
    }, { fetch: api.fetch }));
    const res = await payFetch(`${origin}/weather`);
    expect(res.status).toBe(402);
    expect(called).toBe(false);
  });

  it("refuses an mppx fetch as the fetch to wrap (it would pay twice)", () => {
    const inner = Fetch.from({ methods: [charge] });
    expect(() => withTrustAddGuard({ methods: [charge], fetch: inner })).toThrow(/plain fetch/);
  });
});

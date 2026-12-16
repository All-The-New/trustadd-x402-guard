// A stand-in for TrustAdd's two public routes, shaped like their real answers
// (server/routes/endpoint-check.ts and server/routes/trust.ts with ?role=payee, Spec #962).
// Each test says how each route should answer; the fake records every request it gets.

export type ExistsAnswer = {
  found: boolean;
  name?: string | null;
  verdict: string;
  score?: number | null;
  alsoOwnsFlagged?: boolean;
};

export type EndpointAnswer = {
  verdict: "pay" | "caution" | "avoid" | "unknown";
  score?: number | null;
  reasons?: string[];
};

/** How a route answers: a JSON body (status 200), a status with a body, "timeout" (never answers) or "network" (fetch throws). */
export type RouteBehavior<T> = T | { status: number; body?: unknown } | "timeout" | "network";

export interface FakeTrustAdd {
  fetch: typeof fetch;
  requests: Array<{ url: URL; headers: Headers }>;
  endpointRequests(): URL[];
  payeeRequests(): URL[];
}

export function fakeTrustAdd(opts: {
  /** One answer for every Payee, or one per Payee address. */
  payee?: RouteBehavior<ExistsAnswer> | ((address: string) => RouteBehavior<ExistsAnswer>);
  /** One answer for every Endpoint check, or one per request (by the URL checked). */
  endpoint?: RouteBehavior<EndpointAnswer> | ((checkedUrl: string | null) => RouteBehavior<EndpointAnswer>);
} = {}): FakeTrustAdd {
  const requests: Array<{ url: URL; headers: Headers }> = [];
  const payee = opts.payee ?? { found: true, name: "Good", verdict: "TRUSTED", score: 72 };
  const endpoint = opts.endpoint ?? { verdict: "pay", score: 90, reasons: ["Seen paying for 30 days."] };

  const answer = (behavior: RouteBehavior<unknown>, signal?: AbortSignal | null): Promise<Response> => {
    if (behavior === "network") return Promise.reject(new TypeError("fetch failed"));
    if (behavior === "timeout") {
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason ?? new DOMException("aborted", "AbortError")));
      });
    }
    if (behavior && typeof behavior === "object" && "status" in behavior && typeof (behavior as { status: unknown }).status === "number") {
      const b = behavior as { status: number; body?: unknown };
      return Promise.resolve(new Response(b.body === undefined ? "" : JSON.stringify(b.body), {
        status: b.status, headers: { "content-type": "application/json" },
      }));
    }
    return Promise.resolve(new Response(JSON.stringify(behavior), { status: 200, headers: { "content-type": "application/json" } }));
  };

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    requests.push({ url, headers: new Headers(init?.headers) });
    if (url.pathname === "/api/v1/endpoint-check") {
      return answer(typeof endpoint === "function" ? endpoint(url.searchParams.get("url")) : endpoint, init?.signal);
    }
    if (/^\/api\/v1\/trust\/[^/]+\/exists$/.test(url.pathname)) {
      return answer(typeof payee === "function" ? payee(url.pathname.split("/")[4]) : payee, init?.signal);
    }
    return new Response(JSON.stringify({ message: "Not found" }), { status: 404 });
  }) as typeof fetch;

  return {
    fetch: fetchImpl,
    requests,
    endpointRequests: () => requests.filter((r) => r.url.pathname === "/api/v1/endpoint-check").map((r) => r.url),
    payeeRequests: () => requests.filter((r) => r.url.pathname.endsWith("/exists")).map((r) => r.url),
  };
}

export const PAYEE = "0x1111111111111111111111111111111111111111";

/** A typical x402 v2 payment on Base: 0.01 USDC to PAYEE. */
export function payment(overrides: Partial<{
  protocol: "x402" | "mpp"; url: string | null; network: string; asset: string; payTo: string; amount: string;
}> = {}) {
  return {
    protocol: "x402" as const,
    url: "https://api.example.com/weather",
    network: "eip155:8453",
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    payTo: PAYEE,
    amount: "10000",
    ...overrides,
  };
}

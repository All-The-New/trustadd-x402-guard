# @trustadd/x402-guard

**Check before you pay.** Just before your agent's x402 or MPP client signs a payment, this guard asks
[TrustAdd](https://trustadd.com) two free questions at once, and then allows, warns or refuses:

1. **Endpoint check:** has TrustAdd seen this URL ask for this exact payment (network, asset, pay-to address, amount)?
2. **Payee Verdict:** is the wallet being paid owned by an ERC-8004 agent, and what is its trust Verdict?

It refuses only clear red flags, and it never breaks your payments when TrustAdd is slow or down.

Docs: [Check before you pay](https://trustadd.com/trust-api#check-before-you-pay) on trustadd.com, and the
[Trust API reference](https://github.com/All-The-New/trustadd/blob/main/docs/trust-api.md#check-before-you-pay).

## Setup (x402 v2: `@x402/fetch` or `@x402/axios`)

```ts
import { withTrustAddGuard } from "@trustadd/x402-guard/x402";

const client = new x402Client(); // register your schemes as usual
const fetchWithPay = wrapFetchWithPayment(fetch, withTrustAddGuard(client));
```

With axios: `wrapAxiosWithPayment(axios.create(), withTrustAddGuard(client))`.

Pass the client that `withTrustAddGuard` returns to the wrapper. That is how the guard sees the URL your agent really
requested. A refused payment throws (`TrustAdd refused this payment: …`) before anything is signed.

The package is ESM. From CommonJS, use `import()` or Node 20.19+ / 22.12+ (which can `require` it).

Requires `@x402/core` 2.34 or later (installed with `@x402/fetch` and `@x402/axios`). No other dependencies.

## Setup (MPP on Tempo: `mppx`)

```ts
import { Mppx, tempo } from "mppx/client";
import { withTrustAddGuard } from "@trustadd/x402-guard/mpp";

const mppx = Mppx.create(withTrustAddGuard({ methods: [tempo({ account })] }));
```

It works the same with `Fetch.from(withTrustAddGuard({ … }))` and `Fetch.polyfill(withTrustAddGuard({ … }))`.
`withTrustAddGuard` takes your mppx config and returns it with two things added: an `onChallenge` that runs the guard,
and a `fetch` around yours (or the global one), which is how the guard sees the URL your agent really requested.

- A refused payment is declined before anything is signed: mppx pays nothing and hands back the 402 response.
- Your own `onChallenge`, if you set one, still runs after an allowed or warned check and decides how to pay.
- Pass a plain `fetch` as `config.fetch` (or none), not an mppx payment-aware fetch.
- Only one-time `charge` payments get an Endpoint check, since those are what TrustAdd records. A `session` (or any
  other intent) skips it with the warning "Payment intent not checked"; the Payee Verdict still applies, so a
  `FLAGGED` Payee is still refused.
- A charge split among several wallets (`methodDetails.splits`) gets a Verdict check for each of them: a
  `FLAGGED` split recipient refuses the payment. More than 10 other recipients is refused unchecked.
- A Tempo challenge with no `methodDetails.chainId` is checked as Tempo mainnet (`eip155:4217`), as TrustAdd records it, even if your
  client is set to sign on another chain. The URL checked is never taken from
  the challenge (its realm or description).
- A `challenge.received` event handler that returns a credential skips `onChallenge` in mppx, and with it the guard.

Requires `mppx` 0.23.4 or later. Both payment libraries are optional peer dependencies: install the one you use.

## What it decides

| TrustAdd answer | Default decision |
|---|---|
| Payee Verdict `FLAGGED` | **refuse** |
| Endpoint check `avoid` (for example, a swapped pay-to address) | **refuse** |
| Payee `UNKNOWN` or `INSUFFICIENT`, endpoint `caution` or `unknown`, or the Payee's wallet also owns a `FLAGGED` agent | **warn** (pays, and says why) |
| TrustAdd doesn't answer within 1.5 seconds, errors, or rate-limits you | **warn** (pays) |
| Anything else (for example a `TRUSTED` Payee on an endpoint that answers `pay`) | **allow** |

A red flag in one answer refuses even if the other call failed. Every decision comes with plain reasons.

## What it can't do

It refuses only what TrustAdd already knows is bad. A brand-new wallet or an endpoint TrustAdd has never seen is only
a warning, and a payment still goes through when TrustAdd is slow, down or rate-limiting you (set
`onUnavailable: "refuse"` or `minVerdict` to be stricter). Use it as one check, not as a guarantee.

## Options

```ts
withTrustAddGuard(client, {
  apiKey: "…",              // your free key from https://trustadd.com/register (raises the daily limit)
  minVerdict: "BUILDING",   // refuse a Payee below this Verdict; UNKNOWN (no agent, or a non-EVM pay-to address)
                            // counts as below every Verdict, so it is refused too
  refuseOnCaution: true,    // refuse an endpoint that answers caution
  onUnavailable: "refuse",  // refuse when TrustAdd can't answer (default "allow", with a warning)
  timeoutMs: 1500,          // how long to wait for TrustAdd
  sendQuery: false,         // see "What is sent"
  onDecision: (result) => console.log(result.decision, result.reasons),
});
```

`result` holds `decision` (`allow`, `warn` or `refuse`), `reasons`, `unavailable`, and the raw answers:
`payee` (`verdict`, `score`, `alsoOwnsFlagged`) and `endpoint` (`verdict`, `score`, `checkedUrl`, `queryStripped`).

Answers are remembered in memory for 5 minutes (failures are not), so a busy agent doesn't spend its quota.
Each check makes up to two lookups. Without a key you get 200 lookups a day (60 a minute) per IP address; a free key
gives 50,000 a day (300 a minute).

## What is sent

Two HTTPS requests to `https://trustadd.com`, with the header `User-Agent: trustadd-x402-guard/<version>` (and your
key as `Authorization: Bearer …` if you set one). Nothing else, and no other telemetry.

- `GET /api/v1/endpoint-check?url=…&protocol=x402&network=…&asset=…&payTo=…&amount=…` (`protocol=mpp` for MPP;
  skipped for an MPP session)
- `GET /api/v1/trust/<payTo>/exists?role=payee` (skipped when the pay-to address is missing or not an EVM address)

**The URL:** by default only its scheme, host and path, for example `https://api.example.com/weather`. The query
string, fragment and any user name or password are never sent, since they can hold tokens or keys. If your endpoints
differ only by query string, set `sendQuery: true` to send the query too. When a query was left out, the endpoint answer
may belong to a different endpoint, so it can only warn: it never allows on a `pay` and never refuses on an `avoid`.
The Payee Verdict still applies.

The URL checked is always the one your client requested (the final URL after redirects), never the URL the seller
writes into its payment request (for x402, if those differ, you get a warning).

## The core, without a payment client

```ts
import { createPaymentGuard } from "@trustadd/x402-guard";

const guard = createPaymentGuard({ apiKey: "…" });
const result = await guard.check({
  protocol: "x402", url: "https://api.example.com/weather",
  network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  payTo: "0x…", amount: "10000",
});
```

## License

MIT

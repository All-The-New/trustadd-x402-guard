// What the guard tells TrustAdd about the URL being paid (Spec #962, "Privacy of the checked URL"): by default only
// scheme, host and path. A query string can hold signed tokens or keys, so it is sent only when the builder opts in;
// a fragment and user info are never sent.

export interface UrlToCheck {
  /** The URL sent to TrustAdd. */
  url: string;
  /** True when the real URL had a query string that was not sent. */
  queryStripped: boolean;
}

/** Returns the URL to send, or null when there is no usable http(s) URL. */
export function urlToCheck(raw: string | null | undefined, sendQuery: boolean): UrlToCheck | null {
  const parsed = parse(raw);
  if (!parsed) return null;
  const hadQuery = parsed.search !== "";
  parsed.username = "";
  parsed.password = "";
  parsed.hash = "";
  if (!sendQuery) parsed.search = "";
  return { url: parsed.href, queryStripped: hadQuery && !sendQuery };
}

/** Scheme, host and path only: for comparing two URLs and for naming a URL in a reason. */
export function endpointOf(raw: string | null | undefined): string | null {
  return urlToCheck(raw, false)?.url ?? null;
}

function parse(raw: string | null | undefined): URL | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" ? u : null;
  } catch {
    return null;
  }
}

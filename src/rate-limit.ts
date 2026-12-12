// X API rate-limit errors arrive in two shapes:
//   "HTTP 429: ..."  and a 403 body with code 88 ("Rate limit exceeded").
// Match those. A bare "rate" would also match "separate" and "generate".
const RATE_LIMIT_PATTERN = /http\s+429\b|rate[_ ]limit|too many/i;

// Check if an error is a rate limit error
export function isRateLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return RATE_LIMIT_PATTERN.test(message);
}

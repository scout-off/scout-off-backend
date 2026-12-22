import type { RequestHandler } from 'express';

/**
 * Default authenticated, non-public responses to `no-store`.
 *
 * Sets `Cache-Control: no-store` and `Pragma: no-cache` when the request is
 * authenticated (JWT bearer token or API key), unless the handler has already
 * set a `Cache-Control` header (public player endpoints use ETags and explicit
 * caching).
 *
 * See OWASP ASVS V8.2.1.
 */
export const noStoreAuthenticated: RequestHandler = (req, res, next) => {
  const authHeader = req.headers?.authorization;
  const hasBearer =
    typeof authHeader === 'string' && /^Bearer\s+\S+/i.test(authHeader);
  const hasApiKey =
    typeof req.headers?.['x-api-key'] === 'string' &&
    req.headers['x-api-key'].trim().length > 0;

  const reqAny = req as unknown as {
    account?: unknown;
    apiKeyId?: unknown;
  };
  const hasAccount = reqAny.account != null;
  const hasApiKeyId = reqAny.apiKeyId != null;

  const authenticated = hasBearer || hasApiKey || hasAccount || hasApiKeyId;

  if (authenticated && !res.getHeader('Cache-Control')) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
  }

  next();
};

export default noStoreAuthenticated;
// e2e/fixtures-https.ts
// Shared constants for the https session-cookie suite
// (e2e/session-cookie-https.spec.ts, playwright.https.config.ts).
//
// Hostnames reach one app process, so each has its own cookie jar. The
// deployment lists two of them with different schemes (a hostname served over
// both would be refused at boot):
//   https://localhost:<TLS_PORT>   the TLS front (e2e/https-front.ts)
//   http://127.0.0.1:<APP_PORT>    the app directly: the plain-http LAN case
//   http://app.parent.test:<APP_PORT>  a plain-http name with a sibling subdomain
// and two it does not list: http://127.0.0.2 and https://unlisted.test (the
// browser maps .test names to 127.0.0.1, see playwright.https.config.ts).
//
// Environment: E2E_HTTPS_APP_PORT / E2E_HTTPS_TLS_PORT move the two ports;
// E2E_HTTPS_EXTERNAL_FRONT=1 means the caller already runs the TLS terminator;
// E2E_HTTPS_ALLOW_SKIP=1 lets the suite skip, instead of fail, without openssl.

export const HTTPS_APP_PORT = process.env.E2E_HTTPS_APP_PORT ?? '4411'
export const HTTPS_TLS_PORT = process.env.E2E_HTTPS_TLS_PORT ?? '4443'

export const PLAIN_BASE = `http://127.0.0.1:${HTTPS_APP_PORT}`
export const TLS_BASE = `https://localhost:${HTTPS_TLS_PORT}`

/** The same app reached by an address the deployment does not list. */
export const UNLISTED_BASE = `http://127.0.0.2:${HTTPS_APP_PORT}`

/** The TLS front reached under a name the deployment does not list. */
export const UNLISTED_TLS_HOST = 'unlisted.test'
export const UNLISTED_TLS_BASE = `https://${UNLISTED_TLS_HOST}:${HTTPS_TLS_PORT}`

/**
 * A plain-http hostname that shares a parent domain with a host the deployment
 * does not control: `evil.parent.test` is a sibling page that plants cookies
 * with `Domain=parent.test`. The browser maps every `*.parent.test` name to
 * 127.0.0.1 (playwright.https.config.ts).
 */
export const SIBLING_PARENT = 'parent.test'
export const SIBLING_APP_BASE = `http://app.${SIBLING_PARENT}:${HTTPS_APP_PORT}`
export const SIBLING_EVIL_BASE = `http://evil.${SIBLING_PARENT}:${HTTPS_APP_PORT}`

/** CLIENT_URL for the app under test: the https host and the plain-http hosts. */
export const HTTPS_CLIENT_URL = `${TLS_BASE},${PLAIN_BASE},${SIBLING_APP_BASE}`

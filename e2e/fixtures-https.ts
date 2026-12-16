// e2e/fixtures-https.ts
// Shared constants for the https session-cookie suite
// (e2e/session-cookie-https.spec.ts, playwright.https.config.ts).
//
// Two hostnames reach one app process, so each has its own cookie jar and the
// deployment lists them with different schemes (a hostname served over both
// would be refused at boot):
//   https://localhost:<TLS_PORT>   the TLS front (e2e/https-front.ts)
//   http://127.0.0.1:<APP_PORT>    the app directly: the plain-http LAN case

export const HTTPS_APP_PORT = process.env.E2E_HTTPS_APP_PORT ?? '4411'
export const HTTPS_TLS_PORT = process.env.E2E_HTTPS_TLS_PORT ?? '4443'

export const PLAIN_BASE = `http://127.0.0.1:${HTTPS_APP_PORT}`
export const TLS_BASE = `https://localhost:${HTTPS_TLS_PORT}`

/** The same app reached by an address the deployment does not list. */
export const UNLISTED_BASE = `http://127.0.0.2:${HTTPS_APP_PORT}`

/** CLIENT_URL for the app under test: the https host and the plain-http host. */
export const HTTPS_CLIENT_URL = `${TLS_BASE},${PLAIN_BASE}`

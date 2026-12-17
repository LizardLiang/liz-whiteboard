// e2e/https-front.ts
// A small TLS front for the https session-cookie spec: a Node https server with
// a throw-away self-signed certificate for `localhost`, forwarding every request
// to the app over plain http with the browser's Host header intact and NO
// X-Forwarded-* header. That is the deployment the cookie rules must hold on
// without TRUSTED_PROXY_IPS. The certificate comes from the `openssl` binary on PATH.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** True when `openssl` can be run, so a certificate can be made. */
export function opensslAvailable(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function selfSignedLocalhost(): { key: Buffer; cert: Buffer } {
  const dir = mkdtempSync(join(tmpdir(), 'lizwb-tls-'))
  try {
    // Its own config, so a Windows openssl with no openssl.cnf still works.
    const config = join(dir, 'req.cnf')
    writeFileSync(
      config,
      [
        '[req]',
        'distinguished_name = dn',
        'x509_extensions = ext',
        'prompt = no',
        '[dn]',
        'CN = localhost',
        '[ext]',
        'subjectAltName = DNS:localhost',
        '',
      ].join('\n'),
    )
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '2',
        '-config',
        config,
        '-keyout',
        join(dir, 'key.pem'),
        '-out',
        join(dir, 'cert.pem'),
      ],
      { stdio: 'ignore', env: { ...process.env, OPENSSL_CONF: config } },
    )
    return {
      key: readFileSync(join(dir, 'key.pem')),
      cert: readFileSync(join(dir, 'cert.pem')),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
/** Start the front; resolves with a function that stops it. */
export async function startHttpsFront(
  listenPort: number,
  appPort: number,
): Promise<() => Promise<void>> {
  const server = createServer(selfSignedLocalhost(), (req, res) => {
    const upstream = httpRequest(
      {
        host: '127.0.0.1',
        port: appPort,
        method: req.method,
        path: req.url,
        headers: req.headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        upstreamRes.pipe(res)
      },
    )
    upstream.on('error', () => {
      res.writeHead(502)
      res.end('Bad Gateway')
    })
    req.pipe(upstream)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(listenPort, '127.0.0.1', resolve)
  })
  return () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    })
}

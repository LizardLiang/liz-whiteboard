// e2e/password-reset-ends-mcp.spec.ts
// A password reset ends app access at once: the production app server, the real
// MCP binary and one database (playwright.mcp-reset.config.ts). Both users sign
// in, connect through /authorize and /token, and call tools. One resets the
// password. Their very next call is refused; the other's still works.
//
// E2E_OLD_SIDE=app|mcp runs the same steps with one side from before token
// versions: nothing may break, and the old token then keeps working as before.
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { signIn } from './helpers'
import type { APIResponse, Browser, BrowserContext } from '@playwright/test'

const APP_URL = 'http://localhost:4810'
const MCP_URL = 'http://localhost:4811/mcp'
const REDIRECT_URI = 'http://127.0.0.1:10000/callback'
const ENFORCED = !process.env.E2E_OLD_SIDE

function person(tag: string) {
  const name = `mcp_${tag}_${randomBytes(4).toString('hex')}`
  return {
    id: randomUUID(),
    name,
    email: `${name}@example.com`,
    password: 'E2eMcpReset123!',
    projectId: randomUUID(),
    whiteboardId: randomUUID(),
  }
}
type Person = ReturnType<typeof person>

async function signedIn(browser: Browser, user: Person) {
  const context = await browser.newContext()
  const page = await context.newPage()
  await signIn(page, user, { base: APP_URL })
  await expect
    .poll(async () => (await context.cookies()).map((c) => c.name))
    .toContain('session_token')
  return { context, page }
}

/** The code grant of the built-in trusted app, which has no approval row. */
async function connect(context: BrowserContext): Promise<string> {
  const verifier = randomBytes(32).toString('base64url')
  const url = new URL('/authorize', APP_URL)
  url.search = new URLSearchParams({
    client_id: 'mcp-claude',
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state: 's',
    scope: 'whiteboard',
  }).toString()
  const redirect = await context.request.get(url.toString(), {
    maxRedirects: 0,
  })
  const code = new URL(redirect.headers().location).searchParams.get('code')
  expect(code).toBeTruthy()
  const res = await context.request.post(`${APP_URL}/token`, {
    form: {
      grant_type: 'authorization_code',
      code: code!,
      client_id: 'mcp-claude',
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    },
  })
  expect(res.status()).toBe(200)
  return ((await res.json()) as { access_token: string }).access_token
}

interface Session {
  context: BrowserContext
  token: string
  sessionId?: string
}

function rpc(session: Session, body: unknown): Promise<APIResponse> {
  return session.context.request.post(MCP_URL, {
    headers: {
      Authorization: `Bearer ${session.token}`,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'X-Liz-Toolsets': 'all',
      ...(session.sessionId ? { 'Mcp-Session-Id': session.sessionId } : {}),
    },
    data: JSON.stringify(body),
  })
}

async function open(context: BrowserContext, token: string): Promise<Session> {
  const session: Session = { context, token }
  const res = await rpc(session, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'e2e', version: '1' },
    },
  })
  expect(res.status()).toBe(200)
  session.sessionId = res.headers()['mcp-session-id']
  await rpc(session, { jsonrpc: '2.0', method: 'notifications/initialized' })
  return session
}

/** A tool call that must reach the tool and succeed. */
async function call(
  session: Session,
  name: string,
  args: Record<string, unknown> = {},
): Promise<string> {
  const res = await rpc(session, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name, arguments: args },
  })
  expect(res.status()).toBe(200)
  const text = await res.text()
  const json = text.startsWith('{') ? text : /^data: (.*)$/m.exec(text)![1]
  const { result } = JSON.parse(json) as {
    result: { isError?: boolean; content: Array<{ text?: string }> }
  }
  const output = result.content.map((c) => c.text ?? '').join('\n')
  expect(result.isError ?? false, `${name}: ${output}`).toBe(false)
  return output
}

/** A read, a socket write and an HTTP write: each path the server has. */
async function work(session: Session, user: Person, tag: string) {
  expect(await call(session, 'list_projects')).toContain(user.projectId)
  await call(session, 'create_table', {
    whiteboardId: user.whiteboardId,
    name: `t_${tag}`,
  })
  await call(session, 'create_canvas_board', {
    projectId: user.projectId,
    name: `c_${tag}`,
  })
}

test('a password reset ends app access at once, for that user only', async ({
  browser,
}) => {
  const owner = person('owner')
  const other = person('other')
  const resetToken = randomBytes(32).toString('hex')
  execFileSync('bun', ['run', 'e2e/seed-mcp-reset.ts'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      SEED: JSON.stringify({
        users: [owner, other],
        resetTokenHash: createHash('sha256').update(resetToken).digest('hex'),
      }),
    },
  })

  const ownerBrowser = await signedIn(browser, owner)
  const otherBrowser = await signedIn(browser, other)
  const mine = await open(
    ownerBrowser.context,
    await connect(ownerBrowser.context),
  )
  const theirs = await open(
    otherBrowser.context,
    await connect(otherBrowser.context),
  )
  await work(mine, owner, 'before')
  await work(theirs, other, 'before')

  const anyone = await browser.newContext()
  const page = await anyone.newPage()
  await page.goto(`${APP_URL}/reset-password?token=${resetToken}`)
  await page.waitForLoadState('networkidle')
  const newPassword = 'E2eMcpReset456!'
  await page.getByRole('textbox', { name: 'New password' }).fill(newPassword)
  await page
    .getByRole('textbox', { name: 'Confirm password' })
    .fill(newPassword)
  await page.getByRole('button', { name: 'Update password' }).click()
  await page.waitForURL(/\/login\?reset=success/)

  // The very next call with the old token.
  const next = await rpc(mine, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'list_projects', arguments: {} },
  })
  expect(next.status()).toBe(ENFORCED ? 401 : 200)
  if (ENFORCED) {
    // The ordinary invalid-token answer, so the client asks to sign in again.
    expect(next.headers()['www-authenticate']).toContain('resource_metadata=')
    const write = await rpc(mine, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'create_table',
        arguments: { whiteboardId: owner.whiteboardId, name: 't_refused' },
      },
    })
    expect(write.status()).toBe(401)
  } else {
    await work(mine, owner, 'old-side')
  }

  // The other user is untouched, and a normal logout keeps their app working.
  await work(theirs, other, 'after')
  await otherBrowser.page.goto(`${APP_URL}/`)
  await otherBrowser.page.waitForLoadState('networkidle')
  await otherBrowser.page.getByRole('button', { name: /log ?out|sign out/i }).click()
  await otherBrowser.page.waitForURL(/\/login/)
  await work(theirs, other, 'after-logout')

  // The owner signs in again and reconnects on the same MCP session: every path
  // works under the new token.
  const again = await signedIn(browser, { ...owner, password: newPassword })
  mine.context = again.context
  mine.token = await connect(again.context)
  await work(mine, owner, 'again')

  await Promise.all(
    [ownerBrowser, otherBrowser, again].map((b) => b.context.close()),
  )
  await anyone.close()
})

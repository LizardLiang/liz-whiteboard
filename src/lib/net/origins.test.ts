// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertConsistentOrigins,
  assertDeploymentOrigins,
  assertDeploymentOriginsOrExit,
  configuredHostScheme,
  configuredOrigins,
  devExposureWarnings,
  hostnameOfHost,
  insecureHostnameEntries,
  isAllowedOriginName,
  isOriginAllowed,
  originScheme,
  unsafeAddressVariables,
} from './origins'

const prod = (extra: Record<string, string> = {}) =>
  ({ NODE_ENV: 'production', ...extra }) as NodeJS.ProcessEnv

describe('originScheme', () => {
  it('reads http and https, and treats null or garbage as unknown', () => {
    expect(originScheme('https://a.example')).toBe('https')
    expect(originScheme('http://192.168.1.2:3000')).toBe('http')
    expect(originScheme('null')).toBeNull()
    expect(originScheme('')).toBeNull()
    expect(originScheme(undefined)).toBeNull()
    expect(originScheme('ftp://a.example')).toBeNull()
  })
})

describe('isOriginAllowed (production)', () => {
  it('refuses a foreign origin even with credentials-capable requests', () => {
    expect(isOriginAllowed('https://evil.example', 'app.example', prod())).toBe(
      false,
    )
  })

  it('accepts the configured CLIENT_URL list (comma separated)', () => {
    const env = prod({
      CLIENT_URL: 'https://a.example, https://b.example:8443/',
    })
    expect(isOriginAllowed('https://a.example', 'x', env)).toBe(true)
    expect(isOriginAllowed('https://b.example:8443', 'x', env)).toBe(true)
    expect(isOriginAllowed('https://c.example', 'x', env)).toBe(false)
  })

  it('accepts the origin that matches the request Host only when that Host is listed', () => {
    const env = prod({ APP_BASE_URL: 'https://app.example' })
    expect(isOriginAllowed('https://app.example', 'app.example', env)).toBe(
      true,
    )
    expect(isOriginAllowed('https://app.example', 'app.example', prod())).toBe(
      false,
    )
  })

  it('does not trust localhost or LAN origins in production', () => {
    expect(
      isOriginAllowed('http://localhost:3000', 'app.example', prod()),
    ).toBe(false)
    expect(
      isOriginAllowed('http://192.168.1.20:3000', 'app.example', prod()),
    ).toBe(false)
  })

  it('allows a request with no Origin and refuses a malformed one', () => {
    expect(isOriginAllowed(undefined, 'app.example', prod())).toBe(true)
    expect(isOriginAllowed('not a url', 'app.example', prod())).toBe(false)
  })
})

describe('isOriginAllowed: Host must be a configured host (DNS rebinding)', () => {
  const configured = prod({ APP_BASE_URL: 'https://board.example.com' })

  it('refuses a rebinding page whose Origin and Host are both the attacker name', () => {
    expect(
      isOriginAllowed('http://evil.test:4391', 'evil.test:4391', configured),
    ).toBe(false)
    expect(isOriginAllowed('https://evil.test', 'evil.test', configured)).toBe(
      false,
    )
  })

  it('still accepts the configured origin and a same-host request on a configured host', () => {
    expect(
      isOriginAllowed('https://board.example.com', 'anything', configured),
    ).toBe(true)
    expect(
      isOriginAllowed(
        'http://board.example.com',
        'board.example.com',
        configured,
      ),
    ).toBe(true)
  })

  it('matches the Host case-insensitively and with its port', () => {
    const withPort = prod({ CLIENT_URL: 'https://board.example.com:8443' })
    expect(
      isOriginAllowed(
        'http://BOARD.example.com:8443',
        'Board.Example.com:8443',
        withPort,
      ),
    ).toBe(true)
    expect(
      isOriginAllowed(
        'http://board.example.com:9',
        'board.example.com:9',
        withPort,
      ),
    ).toBe(false)
  })

  it('keeps the Host match outside production', () => {
    const dev = {
      NODE_ENV: 'development',
      APP_BASE_URL: 'https://board.example.com',
    } as NodeJS.ProcessEnv
    expect(isOriginAllowed('http://evil.test', 'evil.test', dev)).toBe(true)
  })
})

describe('isOriginAllowed (development)', () => {
  const dev = { NODE_ENV: 'development' } as NodeJS.ProcessEnv

  it('allows localhost and LAN origins on any port', () => {
    expect(isOriginAllowed('http://localhost:3000', 'x', dev)).toBe(true)
    expect(isOriginAllowed('http://127.0.0.1:5173', 'x', dev)).toBe(true)
    expect(isOriginAllowed('http://192.168.1.20:3000', 'x', dev)).toBe(true)
    expect(isOriginAllowed('http://10.0.0.5:3000', 'x', dev)).toBe(true)
  })

  it('still refuses a public foreign origin', () => {
    expect(isOriginAllowed('https://evil.example', 'x', dev)).toBe(false)
  })
})

describe('isAllowedOriginName', () => {
  it('is the configured-or-dev rule without the Host match', () => {
    const env = prod({ CLIENT_URL: 'https://a.example' })
    expect(isAllowedOriginName('https://a.example', env)).toBe(true)
    expect(isAllowedOriginName('https://b.example', env)).toBe(false)
    expect(isAllowedOriginName('http://192.168.1.2:3000', env)).toBe(false)
    expect(
      isAllowedOriginName('http://192.168.1.2:3000', {
        NODE_ENV: 'development',
      } as NodeJS.ProcessEnv),
    ).toBe(true)
  })
})

describe('configuredOrigins', () => {
  it('includes APP_BASE_URL and ignores junk entries', () => {
    const origins = configuredOrigins({
      CLIENT_URL: 'nonsense,https://a.example',
      APP_BASE_URL: 'https://pub.example/app',
    } as NodeJS.ProcessEnv)
    expect([...origins].sort()).toEqual([
      'https://a.example',
      'https://pub.example',
    ])
  })
})

describe('hostnameOfHost', () => {
  it('reads the hostname of a Host header, lower case, port dropped', () => {
    expect(hostnameOfHost('Board.Example.com:8443')).toBe('board.example.com')
    expect(hostnameOfHost('192.168.1.20:3000')).toBe('192.168.1.20')
    expect(hostnameOfHost('[::1]:3000')).toBe('[::1]')
  })

  it('is null for a missing or malformed value', () => {
    expect(hostnameOfHost(undefined)).toBeNull()
    expect(hostnameOfHost('')).toBeNull()
    expect(hostnameOfHost('a.example/path')).toBeNull()
    expect(hostnameOfHost('user@a.example')).toBeNull()
    expect(hostnameOfHost('a b')).toBeNull()
  })
})

describe('configuredHostScheme', () => {
  const env = {
    CLIENT_URL: 'https://board.example.com:8443,http://192.168.1.20:3000',
    APP_BASE_URL: 'https://app.example.com',
  } as NodeJS.ProcessEnv

  it('names the scheme the deployment serves a hostname over', () => {
    expect(configuredHostScheme('board.example.com', env)).toBe('https')
    expect(configuredHostScheme('board.example.com:1', env)).toBe('https')
    expect(configuredHostScheme('app.example.com', env)).toBe('https')
    expect(configuredHostScheme('192.168.1.20:3000', env)).toBe('http')
  })

  it('is null for a host the deployment does not list', () => {
    expect(configuredHostScheme('localhost:3000', env)).toBeNull()
    expect(configuredHostScheme(undefined, env)).toBeNull()
    expect(configuredHostScheme('board.example.com', {})).toBeNull()
  })
})

describe('assertConsistentOrigins', () => {
  it('passes one scheme per hostname, and no configuration', () => {
    expect(() =>
      assertConsistentOrigins({
        CLIENT_URL: 'https://a.example:1,https://a.example:2,http://b.example',
      } as NodeJS.ProcessEnv),
    ).not.toThrow()
    expect(() => assertConsistentOrigins({} as NodeJS.ProcessEnv)).not.toThrow()
  })

  it('refuses a hostname listed as both http and https, naming the entries', () => {
    const env = {
      CLIENT_URL: 'https://host.example:8443,http://host.example:3000',
      APP_BASE_URL: 'http://ok.example',
    } as NodeJS.ProcessEnv
    expect(() => assertConsistentOrigins(env)).toThrow(
      /host\.example: CLIENT_URL has https:\/\/host\.example:8443, http:\/\/host\.example:3000/,
    )
  })

  it('names the variable that holds each entry', () => {
    expect(() =>
      assertConsistentOrigins({
        CLIENT_URL: 'http://h.example:3000',
        APP_BASE_URL: 'https://h.example',
      } as NodeJS.ProcessEnv),
    ).toThrow(
      /CLIENT_URL has http:\/\/h\.example:3000; APP_BASE_URL has https:\/\/h\.example/,
    )
  })

  it('a conflicting host still reads as https', () => {
    expect(
      configuredHostScheme('host.example', {
        CLIENT_URL: 'http://host.example,https://host.example',
      } as NodeJS.ProcessEnv),
    ).toBe('https')
  })
})

describe('assertDeploymentOrigins', () => {
  it('refuses a production process with no origin listed, saying what to set', () => {
    expect(() => assertDeploymentOrigins(prod())).toThrow(/APP_BASE_URL/)
    expect(() => assertDeploymentOrigins(prod())).toThrow(/CLIENT_URL/)
    expect(() => assertDeploymentOrigins(prod())).toThrow(/docker run/)
  })

  it('refuses a production process whose only entries are not origins', () => {
    expect(() =>
      assertDeploymentOrigins(prod({ CLIENT_URL: 'localhost:3000' })),
    ).toThrow(/CLIENT_URL/)
  })

  it('passes a production process with an origin listed, in either variable', () => {
    expect(() =>
      assertDeploymentOrigins(prod({ APP_BASE_URL: 'https://a.example' })),
    ).not.toThrow()
    expect(() =>
      assertDeploymentOrigins(prod({ CLIENT_URL: 'http://192.168.1.2:3000' })),
    ).not.toThrow()
  })

  it('does not require a listed origin outside production, but still refuses a mixed hostname', () => {
    expect(() =>
      assertDeploymentOrigins({ NODE_ENV: 'development' } as NodeJS.ProcessEnv),
    ).not.toThrow()
    expect(() =>
      assertDeploymentOrigins({
        NODE_ENV: 'development',
        CLIENT_URL: 'http://h.example,https://h.example',
      } as NodeJS.ProcessEnv),
    ).toThrow(/both http and https/)
  })
})

describe('assertDeploymentOrigins: plain http on a DNS name', () => {
  it.each([
    ['APP_BASE_URL', 'http://board.example.test'],
    ['CLIENT_URL', 'https://ok.example,http://board.example.test:3000'],
    ['PUBLIC_ORIGIN', 'http://board.example.test'],
    ['OAUTH_ISSUER', 'http://board.example.test'],
    ['APP_BASE_URL', 'http://board.local:3000'],
    ['APP_BASE_URL', 'http://board.example.test.'],
  ])(
    'refuses %s=%s in production, naming the entry and both fixes',
    (name, value) => {
      const env = prod({ APP_BASE_URL: 'https://ok.example', [name]: value })
      let message = ''
      try {
        assertDeploymentOrigins(env)
      } catch (error) {
        message = (error as Error).message
      }
      expect(message).toContain('http://board.')
      expect(message).toContain(name)
      expect(message).toContain('https')
      expect(message).toContain('ALLOW_INSECURE_HTTP_HOSTNAMES=1')
      expect(message).toMatch(/sign your users into its own account/)
    },
  )

  it.each([
    'http://192.168.1.2:3000',
    'http://10.0.0.5',
    'http://[fd00::1]:3000',
    'http://[::1]:3000',
    'http://localhost:3000',
    'http://app.localhost:3000',
    'http://127.0.0.1:3000',
    'http://boardserver:3000',
    'https://board.example.test',
  ])('allows %s', (value) => {
    expect(() =>
      assertDeploymentOrigins(prod({ APP_BASE_URL: value })),
    ).not.toThrow()
    expect(insecureHostnameEntries(prod({ APP_BASE_URL: value }))).toEqual([])
  })

  it('does not apply outside production', () => {
    expect(() =>
      assertDeploymentOrigins({
        NODE_ENV: 'development',
        APP_BASE_URL: 'http://board.example.test',
      } as NodeJS.ProcessEnv),
    ).not.toThrow()
  })

  it('starts with the opt-in set, and warns once at boot', () => {
    const env = prod({
      APP_BASE_URL: 'http://board.example.test',
      ALLOW_INSECURE_HTTP_HOSTNAMES: '1',
    })
    expect(() => assertDeploymentOrigins(env)).not.toThrow()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never)
    assertDeploymentOriginsOrExit('server', env)
    expect(exit).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toMatch(
      /\[server\] WARNING:.*APP_BASE_URL=http:\/\/board\.example\.test.*sign your users into its own account/,
    )
    vi.restoreAllMocks()
  })

  it('keeps the password of a user:pw@ entry out of the entry list and out of the userinfo refusal', () => {
    const entry = 'http://admin:s3cret@board.example.test:3000/path'
    expect(insecureHostnameEntries(prod({ APP_BASE_URL: entry }))).toEqual([
      'APP_BASE_URL=http://board.example.test:3000',
    ])
    let refusal = ''
    try {
      assertDeploymentOrigins(prod({ APP_BASE_URL: entry }))
    } catch (error) {
      refusal = (error as Error).message
    }
    expect(refusal).toContain('APP_BASE_URL')
    expect(refusal).not.toContain('s3cret')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never)
    assertDeploymentOriginsOrExit(
      'server',
      prod({ APP_BASE_URL: entry, ALLOW_INSECURE_HTTP_HOSTNAMES: '1' }),
    )
    expect(exit).toHaveBeenCalledWith(1)
    expect(String(error.mock.calls[0][0])).not.toContain('s3cret')
    vi.restoreAllMocks()
  })
  it('returns the entries an opted-in operator accepted', () => {
    expect(
      assertDeploymentOrigins(
        prod({
          APP_BASE_URL: 'http://board.example.test',
          ALLOW_INSECURE_HTTP_HOSTNAMES: '1',
        }),
      ),
    ).toEqual(['APP_BASE_URL=http://board.example.test'])
    expect(
      assertDeploymentOrigins(prod({ APP_BASE_URL: 'https://a.example' })),
    ).toEqual([])
  })

  it('does not warn when nothing is insecure', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    assertDeploymentOriginsOrExit(
      'server',
      prod({
        APP_BASE_URL: 'https://a.example',
        ALLOW_INSECURE_HTTP_HOSTNAMES: '1',
      }),
    )
    expect(warn).not.toHaveBeenCalled()
    vi.restoreAllMocks()
  })
})
describe('a CLIENT_URL entry with no origin', () => {
  it('is dropped, so reading the cookie of a request never throws', () => {
    const env = {
      CLIENT_URL: 'localhost:3000,mailto:x@y,https://ok.example',
    } as NodeJS.ProcessEnv
    expect([...configuredOrigins(env)]).toEqual(['https://ok.example'])
    expect(configuredHostScheme('ok.example', env)).toBe('https')
    expect(() => assertConsistentOrigins(env)).not.toThrow()
  })
})

describe('assertDeploymentOrigins: an address that is not an http(s) URL', () => {
  it.each([
    ['APP_BASE_URL', 'board2.example'],
    ['CLIENT_URL', 'https://ok.example, board2.example'],
    ['CLIENT_URL', 'alice:SEC,@x'],
    ['CLIENT_URL', 'localhost:3000'],
    ['CLIENT_URL', 'mailto:x@y'],
    ['CLIENT_URL', 'alice:SEC/@host'],
    ['CLIENT_URL', 'alice:Zq9@C@x'],
  ])('refuses %s=%s, naming the variable and not the value', (name, value) => {
    for (const env of [prod({ [name]: value }), { [name]: value }]) {
      const boot = () => assertDeploymentOrigins(env)
      expect(boot).toThrow(` has an address that is not a plain URL`)
      // not.toThrow(text) passes when the message lacks that text.
      expect(boot).not.toThrow('board2')
      expect(boot).not.toThrow('SEC')
      expect(boot).not.toThrow('Zq9')
    }
  })

  it('still says neither is set when both are empty or blank', () => {
    expect(() =>
      assertDeploymentOrigins(prod({ APP_BASE_URL: ' ', CLIENT_URL: '' })),
    ).toThrow(/neither is set/)
  })
})
describe('assertDeploymentOrigins: an address that carries a username or password (R17-S3)', () => {
  const ok = { APP_BASE_URL: 'https://a.example' }

  it.each([
    'OAUTH_ISSUER',
    'APP_BASE_URL',
    'CLIENT_URL',
    'PUBLIC_ORIGIN',
    'MCP_RESOURCE_URI',
    'COLLAB_RESOURCE_URI',
  ])(
    'refuses %s with userinfo, naming the variable and never the secret',
    (name) => {
      for (const env of [prod(ok), { ...ok } as NodeJS.ProcessEnv]) {
        let message = ''
        try {
          assertDeploymentOrigins({
            ...env,
            [name]: 'https://admin:hunter2secret@a.example',
          })
        } catch (error) {
          message = (error as Error).message
        }
        expect(message).toContain(name)
        expect(message).not.toContain('hunter2secret')
        expect(message).not.toContain('admin')
      }
    },
  )

  it('finds userinfo in any entry of a list, with a comma in the password, or without a path', () => {
    expect(
      unsafeAddressVariables({
        CLIENT_URL: 'https://a.example, http://u:p@10.0.0.2:3000',
      } as NodeJS.ProcessEnv),
    ).toEqual(['CLIENT_URL'])
    expect(
      unsafeAddressVariables({
        OAUTH_ISSUER: 'https://u:a,b@a.example',
      } as NodeJS.ProcessEnv),
    ).toEqual(['OAUTH_ISSUER'])
    expect(
      unsafeAddressVariables({
        OAUTH_ISSUER: 'https://token@a.example',
      } as NodeJS.ProcessEnv),
    ).toEqual(['OAUTH_ISSUER'])
  })

  it.each([
    'https://edge:Zm9v/YmFy+cXV4@host',
    'https://u:a?b@host',
    'https://u:a#b@host',
    'https://u:80?b@host',
    '//u:p@host',
    'https://u:p\uFF20host',
    'edge:Zm9v@host',
    'u:p@host',
  ])('refuses %s in every address variable, and never prints it', (value) => {
    for (const name of [
      'OAUTH_ISSUER',
      'APP_BASE_URL',
      'CLIENT_URL',
      'PUBLIC_ORIGIN',
      'MCP_RESOURCE_URI',
      'COLLAB_RESOURCE_URI',
    ]) {
      const env = { APP_BASE_URL: 'https://a.example', [name]: value }
      const boot = () => assertDeploymentOrigins(env as NodeJS.ProcessEnv)
      expect(boot).toThrow(name)
      expect(boot).not.toThrow('Zm9v')
      expect(boot).not.toThrow('YmFy')
    }
  })

  it('reads OAUTH_ISSUER and the resource URIs as one value, not a list', () => {
    expect(
      unsafeAddressVariables({
        OAUTH_ISSUER: 'https://a.example/p,q',
      } as NodeJS.ProcessEnv),
    ).toEqual([])
    expect(
      unsafeAddressVariables({
        OAUTH_ISSUER: 'https://a.example/p,https://u:p@h',
        CLIENT_URL: 'https://a.example/p,https://u:p@h',
      } as NodeJS.ProcessEnv),
    ).toEqual(['CLIENT_URL', 'OAUTH_ISSUER'])
  })

  it('refuses an @ or a backslash anywhere, even after a slash (R20-S1)', () => {
    for (const value of [
      'https://a.example/p,q@r',
      'https://a.example/x@y',
      'https://a.example/x\\y',
    ]) {
      expect(
        unsafeAddressVariables({ OAUTH_ISSUER: value } as NodeJS.ProcessEnv),
      ).toEqual(['OAUTH_ISSUER'])
    }
  })

  it('accepts a path @ written as %40, and the shipped address shapes', () => {
    expect(
      unsafeAddressVariables({
        OAUTH_ISSUER: 'https://a.example/x%40y',
        APP_BASE_URL: 'HTTPS://a.example/',
        CLIENT_URL:
          'https://a.example, http://10.0.0.2:3000, http://[::1]:3000,',
        PUBLIC_ORIGIN: 'http://localhost:3000',
      } as NodeJS.ProcessEnv),
    ).toEqual([])
  })

  it.each([
    'https://u:80/x@host',
    'https://Zm9vYmFy/cXV4@board.example.com',
    'https://Zm9vYmFy/cXV4:pw@board.example.com',
    'https://u:80\\x@host',
    'https://Tok\\en@host',
    'https:Zm9vYmFy/cXV4@board.example.com',
    'https://tok/x\uFF20board.example.com',
    'https://tok\uFF3Cx\uFF20board.example.com',
    'http://Zm9vYmFy.ab/cXV4@x.y',
    'Zm9vYmFy/cXV4@board.example.com',
    'ftp://a.example',
    '//a.example',
  ])(
    'refuses %s in every address variable, never prints any of it, and does so before any other check',
    (value) => {
      for (const name of [
        'OAUTH_ISSUER',
        'APP_BASE_URL',
        'CLIENT_URL',
        'PUBLIC_ORIGIN',
        'MCP_RESOURCE_URI',
        'COLLAB_RESOURCE_URI',
      ]) {
        for (const env of [
          { APP_BASE_URL: 'https://a.example', [name]: value },
          {
            NODE_ENV: 'production',
            APP_BASE_URL: 'https://a.example',
            [name]: value,
          },
          { NODE_ENV: 'production', [name]: value },
        ]) {
          let message = ''
          try {
            assertDeploymentOrigins(env as NodeJS.ProcessEnv)
          } catch (error) {
            message = (error as Error).message
          }
          expect(message).toContain(name)
          expect(message).toContain('not a plain URL')
          expect(message).not.toContain(value)
          for (const secret of ['zm9vymfy', 'cxv4', 'u:80', 'tok\\en', '/x']) {
            expect(message.toLowerCase()).not.toContain(secret)
          }
        }
      }
    },
  )
})
describe('assertDeploymentOrigins: the proxy settings', () => {
  const ok = { APP_BASE_URL: 'https://a.example' }

  it('refuses TRUST_PROXY as a hop count in production, naming TRUSTED_PROXY_IPS', () => {
    expect(() =>
      assertDeploymentOrigins(prod({ ...ok, TRUST_PROXY: '1' })),
    ).toThrow(/TRUSTED_PROXY_IPS/)
  })

  it('refuses an unreadable TRUSTED_PROXY_IPS at boot', () => {
    expect(() =>
      assertDeploymentOrigins(prod({ ...ok, TRUSTED_PROXY_IPS: 'caddy' })),
    ).toThrow(/"caddy"/)
  })

  it('refuses a TRUSTED_PROXY_IPS range at boot unless opted in (R20-S3)', () => {
    expect(() =>
      assertDeploymentOrigins(
        prod({ ...ok, TRUSTED_PROXY_IPS: '172.17.0.0/16' }),
      ),
    ).toThrow(/TRUSTED_PROXY_ALLOW_RANGES=1/)
  })

  it('boots with a valid TRUSTED_PROXY_IPS', () => {
    expect(() =>
      assertDeploymentOrigins(prod({ ...ok, TRUSTED_PROXY_IPS: '10.89.0.2' })),
    ).not.toThrow()
  })
})

describe('assertDeploymentOriginsOrExit', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('warns at boot for a TRUSTED_PROXY_IPS range, and for nothing else', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never)
    assertDeploymentOriginsOrExit(
      'server',
      prod({
        APP_BASE_URL: 'https://a.example',
        TRUSTED_PROXY_ALLOW_RANGES: '1',
        STACK_GATEWAY: 'none',
        TRUSTED_PROXY_IPS: '10.89.0.254, 10.89.0.248/29',
      }),
    )
    expect(exit).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toMatch(
      /\[server\] WARNING: TRUSTED_PROXY_IPS entry "10\.89\.0\.248\/29" is a range/,
    )
    warn.mockClear()
    assertDeploymentOriginsOrExit(
      'server',
      prod({
        APP_BASE_URL: 'https://a.example',
        TRUSTED_PROXY_IPS: '10.89.0.254',
      }),
    )
    expect(warn).not.toHaveBeenCalled()
  })

  it('prints the refusal under the tag and exits 1', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never)
    assertDeploymentOriginsOrExit('server', prod())
    expect(exit).toHaveBeenCalledWith(1)
    expect(String(error.mock.calls[0][0])).toMatch(
      /^\[server\] Production needs/,
    )
  })

  it('does nothing for a deployment that lists an origin', () => {
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never)
    assertDeploymentOriginsOrExit(
      'server',
      prod({ APP_BASE_URL: 'https://a.example' }),
    )
    expect(exit).not.toHaveBeenCalled()
  })
})

describe('devExposureWarnings', () => {
  const dev = { NODE_ENV: 'development' } as NodeJS.ProcessEnv

  it('is quiet for a loopback dev server', () => {
    expect(devExposureWarnings({ host: '127.0.0.2' }, dev)).toEqual([])
    expect(devExposureWarnings({ host: 'app.localhost' }, dev)).toEqual([])
    expect(devExposureWarnings({ host: '::1' }, dev)).toEqual([])
    expect(devExposureWarnings({ host: 'localhost' }, dev)).toEqual([])
    expect(devExposureWarnings({ host: '127.0.0.1' }, dev)).toEqual([])
    expect(devExposureWarnings({}, dev)).toEqual([])
  })

  it('warns when bound beyond loopback and no origin is listed', () => {
    const [warning] = devExposureWarnings({ host: '0.0.0.0' }, dev)
    expect(warning).toContain('host 0.0.0.0')
    expect(warning).toContain('CLIENT_URL')
    expect(warning).toContain('not for deployment')
    expect(devExposureWarnings({ host: true }, dev)[0]).toContain('(--host')
    expect(devExposureWarnings({ host: true }, dev)[0]).not.toContain(
      'host true',
    )
  })

  it('warns for Vite allowedHosts even on a loopback bind', () => {
    const [warning] = devExposureWarnings(
      { host: 'localhost', allowedHosts: ['.parent.test'] },
      dev,
    )
    expect(warning).toContain('allowedHosts')
    expect(devExposureWarnings({ allowedHosts: true }, dev)).toHaveLength(1)
    expect(devExposureWarnings({ allowedHosts: [] }, dev)).toEqual([])
    expect(
      devExposureWarnings(
        {
          host: 'localhost',
          allowedHosts: ['localhost', '.localhost', 'app.localhost'],
        },
        dev,
      ),
    ).toEqual([])
  })

  it('is quiet once the deployment lists an address', () => {
    expect(
      devExposureWarnings(
        { host: '0.0.0.0' },
        { ...dev, CLIENT_URL: 'https://dev.parent.test' },
      ),
    ).toEqual([])
  })

  it('warns loudly when NODE_ENV=production runs the dev server', () => {
    const [warning] = devExposureWarnings({}, prod())
    expect(warning).toContain('NODE_ENV=production')
  })
})

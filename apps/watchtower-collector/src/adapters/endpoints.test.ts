import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { CheckError } from '../adapter.js'
import {
  createEndpointAdapters,
  createTlsAdapters,
  PROBE_USER_AGENT,
  PUBLIC_ENDPOINTS,
  PUBLIC_HOSTS,
  type PeerCertificate,
  type PublicEndpoint,
} from './endpoints.js'

// Anonymous probes and the certificates each host presented, captured from WSL2 on 2026-10-16 at
// 15:42 UTC, then rewritten onto example.com. The probe and certificate tests run on that
// synthetic surface; the registry-pinned tests below read the real registry, which hardcodes its domain.
const PROBES = JSON.parse(readFileSync(new URL('../__fixtures__/endpoint-probes-example.json', import.meta.url), 'utf8')) as {
  probes: Record<string, { status: number; location: string | null; latencyMs: number }>
}
const CERTS = JSON.parse(readFileSync(new URL('../__fixtures__/tls-certs-example.json', import.meta.url), 'utf8')) as Record<string, PeerCertificate>

const NOW = Date.parse('2026-10-16T15:42:30Z')

const SURFACE: PublicEndpoint[] = [
  { url: 'https://api.example.com/watchtower/checks', expected: 401 },
  { url: 'https://memory.example.com/mcp', expected: 401 },
  { url: 'https://vault.example.com/mcp', expected: 401 },
  { url: 'https://mail.example.com/', expected: 302, expectedRedirectHost: 'cloudflareaccess.com' },
  { url: 'https://mcp.example.com/email/mcp', expected: 401 },
]

// The answer a registry-derived endpoint with no captured fixture should get: the status the
// registry expects, and for a redirect a Location on Cloudflare Access.
function registryAnswer(url: string): { status: number; location: string | null } | undefined {
  const endpoint = PUBLIC_ENDPOINTS.find((candidate) => candidate.url === url)
  if (!endpoint) return undefined
  return { status: endpoint.expected, location: endpoint.expectedRedirectHost ? 'https://cloudflareaccess.com/cdn-cgi/access/login' : null }
}

function replay(overrides: Record<string, { status: number; location?: string | null }> = {}, delayMs = 0) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    const probe = overrides[url] ?? PROBES.probes[url] ?? registryAnswer(url)
    if (!probe) throw new TypeError(`fetch failed: no fixture for ${url}`)
    if (delayMs > 0) clock += delayMs
    const headers = probe.location ? { location: probe.location } : undefined
    return new Response(null, { status: probe.status, headers })
  }) as typeof fetch
  let clock = NOW
  return { fetchImpl, calls, now: () => clock }
}

function adapter(name: string, options: ReturnType<typeof replay>) {
  const found = createEndpointAdapters(SURFACE, { fetch: options.fetchImpl, now: options.now }).find((candidate) => candidate.key === `endpoint:${name}`)
  if (!found) throw new Error(`no endpoint adapter for ${name}`)
  return found
}

describe('PUBLIC_ENDPOINTS', () => {
  it('is every live registry entry that carries a probe, at the status the registry expects', () => {
    expect(PUBLIC_ENDPOINTS.map((endpoint) => [endpoint.url, endpoint.expected])).toEqual([
      ['https://myargus.cc/', 302],
      ['https://myargus.cc/reader/', 302],
      ['https://myargus.cc/knowledge/', 302],
      ['https://myargus.cc/briefings/', 302],
      ['https://myargus.cc/jobs/', 302],
      ['https://budget.myargus.cc/', 200],
      ['https://stockade.myargus.cc/', 200],
      ['https://ops.myargus.cc/', 302],
      ['https://mail.myargus.cc/', 302],
      ['https://capture.myargus.cc/', 302],
      ['https://taskview.myargus.cc/', 302],
      ['https://jobs-origin.myargus.cc/', 302],
      ['https://api.myargus.cc/watchtower/checks', 401],
      ['https://api.myargus.cc/reader', 404],
      ['https://api.myargus.cc/jobs', 404],
      ['https://api.myargus.cc/budget', 404],
      ['https://mcp.myargus.cc/email/mcp', 401],
      ['https://memory.myargus.cc/mcp', 401],
    ])
  })

  it('expects the Cloudflare Access login on every redirect', () => {
    for (const endpoint of PUBLIC_ENDPOINTS) {
      expect(endpoint.expectedRedirectHost, endpoint.url).toBe(endpoint.expected === 302 ? 'cloudflareaccess.com' : undefined)
    }
  })

  it('never probes a planned, redirect or retired host', () => {
    const hosts = PUBLIC_ENDPOINTS.map((endpoint) => new URL(endpoint.url).host)
    for (const host of ['atto1.myargus.cc', 't3.myargus.cc', 'board.myargus.cc', 'knowledge.myargus.cc', 'read.myargus.cc', 'edms.myargus.cc', 'api.read.myargus.cc', 'vault.myargus.cc']) {
      expect(hosts, host).not.toContain(host)
    }
  })

  it('leaves out the retired watchtower dashboard, which is still live in the registry until argus#45 (argus#66)', () => {
    expect(PUBLIC_ENDPOINTS.map((endpoint) => endpoint.url)).not.toContain('https://watchtower.myargus.cc/')
    expect(PUBLIC_HOSTS).not.toContain('watchtower.myargus.cc')
    expect(createEndpointAdapters(PUBLIC_ENDPOINTS).map((found) => found.key)).not.toContain('endpoint:watchtower.myargus.cc')
  })

  it('lists each host once for the certificate checks', () => {
    expect(PUBLIC_HOSTS).toEqual([
      'myargus.cc',
      'budget.myargus.cc',
      'stockade.myargus.cc',
      'ops.myargus.cc',
      'mail.myargus.cc',
      'capture.myargus.cc',
      'taskview.myargus.cc',
      'jobs-origin.myargus.cc',
      'api.myargus.cc',
      'mcp.myargus.cc',
      'memory.myargus.cc',
    ])
  })
})

describe('endpoint probes', () => {
  it('counts every real endpoint as up, 401s and the Access redirect included', async () => {
    const options = replay()
    for (const found of createEndpointAdapters(PUBLIC_ENDPOINTS, { fetch: options.fetchImpl, now: options.now })) {
      expect((await found.check()).status, found.key).toBe('healthy')
    }
  })

  it('reports the status, redirect host and latency it saw', async () => {
    const result = await adapter('mail.example.com', replay()).check()
    expect(result.detail).toEqual({
      url: 'https://mail.example.com/',
      expected: 302,
      expectedRedirectHost: 'cloudflareaccess.com',
      statusCode: 302,
      redirectHost: 'cloudflareaccess.com',
      latencyMs: 0,
      slowAfterMs: 3000,
    })
  })

  it('probes anonymously, without following redirects, as the probe user agent', async () => {
    const options = replay()
    await adapter('api.example.com', options).check()
    const init = options.calls[0]?.init
    expect(init?.redirect).toBe('manual')
    expect(new Headers(init?.headers).get('user-agent')).toBe(PROBE_USER_AGENT)
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
  })

  it('is down on a 5xx', async () => {
    const result = await adapter('memory.example.com', replay({ 'https://memory.example.com/mcp': { status: 502 } })).check()
    expect(result.status).toBe('down')
    expect(result.detail).toMatchObject({ statusCode: 502 })
  })

  it('is degraded on an answer it did not expect, such as an API open to anonymous requests', async () => {
    expect((await adapter('api.example.com', replay({ 'https://api.example.com/watchtower/checks': { status: 200 } })).check()).status).toBe('degraded')
    expect((await adapter('api.example.com', replay({ 'https://api.example.com/watchtower/checks': { status: 404 } })).check()).status).toBe('degraded')
  })

  it('is degraded when a redirect goes somewhere other than Access', async () => {
    const result = await adapter('mail.example.com', replay({ 'https://mail.example.com/': { status: 302, location: 'https://wrong.example.net/' } })).check()
    expect(result.status).toBe('degraded')
    expect(result.detail).toMatchObject({ redirectHost: 'wrong.example.net' })
  })

  it('is degraded when the answer is right but slow', async () => {
    const result = await adapter('memory.example.com', replay({}, 3500)).check()
    expect(result.status).toBe('degraded')
    expect(result.detail).toMatchObject({ statusCode: 401, latencyMs: 3500 })
  })

  it('records a probe that got no answer as down', async () => {
    const options = replay()
    const failing = createEndpointAdapters([{ url: 'https://nowhere.example.com/', expected: 200 }], { fetch: options.fetchImpl, now: options.now })[0]!
    expect(failing.failureStatus).toBe('down')
    await expect(failing.check()).rejects.toThrow(/nowhere\.example\.com/)
  })

  it('files every probe under the public surface, every 5 minutes', () => {
    const [first] = createEndpointAdapters(PUBLIC_ENDPOINTS)
    expect(first).toMatchObject({ key: 'endpoint:myargus.cc', host: 'myargus.cc', intervalMs: 300_000 })
  })

  it('keys each probe by host, adding the path only where several probes share a host', () => {
    const keys = createEndpointAdapters(PUBLIC_ENDPOINTS).map((found) => found.key)
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys).toEqual(expect.arrayContaining([
      'endpoint:mail.myargus.cc',
      'endpoint:mcp.myargus.cc',
      'endpoint:memory.myargus.cc',
      'endpoint:myargus.cc',
      'endpoint:myargus.cc/reader',
      'endpoint:api.myargus.cc/watchtower/checks',
      'endpoint:api.myargus.cc/jobs',
    ]))
  })
})

describe('TLS certificates', () => {
  const read = async (host: string) => {
    const cert = CERTS[host]
    if (!cert) throw new Error(`no certificate fixture for ${host}`)
    return cert
  }

  function tls(host: string, readCertificate = read, now = NOW) {
    const found = createTlsAdapters([host], { readCertificate, now: () => now })[0]
    if (!found) throw new Error('no tls adapter')
    return found
  }

  it('reads the real certificates as healthy, with days left and the names they cover', async () => {
    const result = await tls('vault.example.com').check()
    expect(result).toEqual({
      status: 'healthy',
      detail: {
        host: 'vault.example.com',
        validFrom: '2026-09-13T03:37:33.000Z',
        validTo: '2026-12-12T04:37:30.000Z',
        daysLeft: 56,
        issuer: 'Google Trust Services WE1',
        subject: 'example.com',
        names: ['example.com', 'vault.example.com', '*.vault.example.com'],
        degradedBelowDays: 21,
        downBelowDays: 7,
      },
    })
    for (const host of Object.keys(CERTS)) expect((await tls(host).check()).status, host).toBe('healthy')
  })

  it('is degraded inside three weeks of expiry, when renewal should already have happened', async () => {
    const result = await tls('vault.example.com', read, Date.parse('2026-11-25T00:00:00Z')).check()
    expect(result.status).toBe('degraded')
    expect(result.detail).toMatchObject({ daysLeft: 17 })
  })

  it('is down inside a week of expiry, and once expired', async () => {
    expect((await tls('vault.example.com', read, Date.parse('2026-12-08T00:00:00Z')).check()).status).toBe('down')
    const expired = await tls('vault.example.com', read, Date.parse('2026-12-20T00:00:00Z')).check()
    expect(expired.status).toBe('down')
    expect(expired.detail).toMatchObject({ daysLeft: -8 })
  })

  it('refuses a certificate whose dates it cannot read', async () => {
    const garbled = async () => ({ ...CERTS['api.example.com']!, valid_to: 'soon' })
    await expect(tls('api.example.com', garbled).check()).rejects.toBeInstanceOf(CheckError)
  })

  it('files certificates under the public surface, every 5 minutes, down when the handshake fails', () => {
    const [first] = createTlsAdapters(['api.example.com'])
    expect(first).toMatchObject({ key: 'tls:api.example.com', host: 'myargus.cc', intervalMs: 300_000, failureStatus: 'down' })
  })
})

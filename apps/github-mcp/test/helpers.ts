import { generateKeyPairSync } from 'node:crypto'
import type { Env, Fetcher } from '../src/env.ts'

export const { privateKey: rsaPrivateKeyPem } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

export const testEnv: Env = {
  PUBLIC_URL: 'https://connector.test',
  OWNER_GITHUB_ID: '4242',
  GITHUB_APP_ID: '99',
  GITHUB_APP_PRIVATE_KEY: rsaPrivateKeyPem,
  GITHUB_OAUTH_CLIENT_ID: 'oauth-client',
  GITHUB_OAUTH_CLIENT_SECRET: 'oauth-secret',
  TOKEN_SECRET: 'test-secret-with-enough-length-0123456789',
}

export type Route = (url: URL, init?: RequestInit) => Response | undefined

export const fakeFetch = (routes: Route[], calls: string[] = []): Fetcher =>
  async (input, init) => {
    calls.push(input)
    const url = new URL(input)
    for (const route of routes) {
      const response = route(url, init)
      if (response) return response
    }
    return new Response(`no fake route for ${input}`, { status: 599 })
  }

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

export const installationRoutes: Route[] = [
  (url) =>
    url.pathname === '/app/installations'
      ? json([
          { id: 1, account: { login: 'deanjstone' } },
          { id: 2, account: { login: 'deanjstone-hl' } },
        ])
      : undefined,
  (url) => (url.pathname.endsWith('/access_tokens') ? json({ token: `inst-${url.pathname.split('/')[3]}` }) : undefined),
  (url) =>
    url.pathname === '/installation/repositories'
      ? json({
          total_count: 3,
          repositories: [
            repoJson('deanjstone-hl', 'argus', false),
            repoJson('deanjstone-hl', 'old', true),
            repoJson('deanjstone', 'notes', false),
          ],
        })
      : undefined,
]

const repoJson = (owner: string, name: string, archived: boolean) => ({
  full_name: `${owner}/${name}`,
  name,
  owner: { login: owner },
  default_branch: 'main',
  archived,
  private: true,
  description: null,
  pushed_at: '2026-12-01T00:00:00Z',
})

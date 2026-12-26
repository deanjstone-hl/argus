import type { Fetcher } from './env.ts'

const API = 'https://api.github.com'
const MAX_PAGES = 10
const encoder = new TextEncoder()

export interface Installation {
  id: number
  accountLogin: string
}

export interface RepoSummary {
  fullName: string
  owner: string
  name: string
  defaultBranch: string
  archived: boolean
  private: boolean
  description: string | null
  pushedAt: string | null
  installationId: number
}

export interface PageResult<T> {
  items: T[]
  partial: boolean
}

const toBase64Url = (bytes: Uint8Array): string => {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const pemToPkcs8Der = (pem: string): Uint8Array => {
  if (pem.includes('BEGIN RSA PRIVATE KEY')) {
    throw new Error('GITHUB_APP_PRIVATE_KEY is PKCS#1; convert it to PKCS#8 (see README)')
  }
  const body = pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '')
  return Uint8Array.from(atob(body), (char) => char.charCodeAt(0))
}

export const createAppJwt = async (appId: string, privateKeyPem: string, nowSeconds: number): Promise<string> => {
  const header = toBase64Url(encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })))
  const payload = toBase64Url(
    encoder.encode(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: appId })),
  )
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToPkcs8Der(privateKeyPem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(`${header}.${payload}`))
  return `${header}.${payload}.${toBase64Url(new Uint8Array(signature))}`
}

const apiHeaders = (token: string): Record<string, string> => ({
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'argus-github-mcp',
})

export const githubGet = async <T>(fetcher: Fetcher, token: string, path: string): Promise<T> => {
  const response = await fetcher(`${API}${path}`, { headers: apiHeaders(token) })
  if (!response.ok) throw new Error(`GitHub ${response.status} for ${path.split('?')[0]}`)
  return (await response.json()) as T
}

export const githubPost = async <T>(fetcher: Fetcher, token: string, path: string): Promise<T> => {
  const response = await fetcher(`${API}${path}`, { method: 'POST', headers: apiHeaders(token) })
  if (!response.ok) throw new Error(`GitHub ${response.status} for ${path.split('?')[0]}`)
  return (await response.json()) as T
}

export const paginate = async <T>(
  fetcher: Fetcher,
  token: string,
  path: string,
  pick: (body: unknown) => T[],
): Promise<PageResult<T>> => {
  const items: T[] = []
  for (let page = 1; page <= MAX_PAGES; page++) {
    const separator = path.includes('?') ? '&' : '?'
    const body = await githubGet<unknown>(fetcher, token, `${path}${separator}per_page=100&page=${page}`)
    const pageItems = pick(body)
    items.push(...pageItems)
    if (pageItems.length < 100) return { items, partial: false }
  }
  return { items, partial: true }
}

export const listInstallations = async (fetcher: Fetcher, appJwt: string): Promise<PageResult<Installation>> =>
  paginate(fetcher, appJwt, '/app/installations', (body) =>
    (body as Array<{ id: number; account: { login: string } }>).map((entry) => ({
      id: entry.id,
      accountLogin: entry.account.login,
    })),
  )

export const createInstallationToken = async (
  fetcher: Fetcher,
  appJwt: string,
  installationId: number,
): Promise<string> => {
  const body = await githubPost<{ token: string }>(
    fetcher,
    appJwt,
    `/app/installations/${installationId}/access_tokens`,
  )
  return body.token
}

interface RawRepo {
  full_name: string
  name: string
  owner: { login: string }
  default_branch: string
  archived: boolean
  private: boolean
  description: string | null
  pushed_at: string | null
}

export const listInstallationRepos = async (
  fetcher: Fetcher,
  installationToken: string,
  installationId: number,
): Promise<PageResult<RepoSummary>> =>
  paginate(fetcher, installationToken, '/installation/repositories', (body) =>
    (body as { repositories: RawRepo[] }).repositories.map((repo) => ({
      fullName: repo.full_name,
      owner: repo.owner.login,
      name: repo.name,
      defaultBranch: repo.default_branch,
      archived: repo.archived,
      private: repo.private,
      description: repo.description,
      pushedAt: repo.pushed_at,
      installationId,
    })),
  )

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export const ALLOWED_REDIRECT_URIS = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
]

export type TokenKind = 'pending' | 'code' | 'access' | 'refresh'

export interface SignedPayload {
  kind: TokenKind
  exp: number
  [claim: string]: unknown
}

const toBase64Url = (bytes: Uint8Array): string => {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const fromBase64Url = (value: string): Uint8Array => {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=')
  const binary = atob(padded)
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

const hmacKey = (secret: string): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])

export const signPayload = async (payload: SignedPayload, secret: string): Promise<string> => {
  const body = toBase64Url(encoder.encode(JSON.stringify(payload)))
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(secret), encoder.encode(body))
  return `${body}.${toBase64Url(new Uint8Array(signature))}`
}

export const verifyPayload = async (
  token: string,
  secret: string,
  kind: TokenKind,
  nowSeconds: number,
): Promise<SignedPayload | null> => {
  const [body, signature, extra] = token.split('.')
  if (!body || !signature || extra !== undefined) return null
  const valid = await crypto.subtle.verify(
    'HMAC',
    await hmacKey(secret),
    fromBase64Url(signature),
    encoder.encode(body),
  )
  if (!valid) return null
  const payload = JSON.parse(decoder.decode(fromBase64Url(body))) as SignedPayload
  if (payload.kind !== kind) return null
  if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) return null
  return payload
}

export const pkceS256Matches = async (verifier: string, challenge: string): Promise<boolean> => {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(verifier))
  return toBase64Url(new Uint8Array(digest)) === challenge
}

export const isOwner = (githubUserId: number | string, ownerGithubId: string): boolean =>
  String(githubUserId) === ownerGithubId.trim() && ownerGithubId.trim() !== ''

export const isAllowedRedirectUri = (redirectUri: string): boolean =>
  ALLOWED_REDIRECT_URIS.includes(redirectUri)

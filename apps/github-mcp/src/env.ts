export interface Env {
  PUBLIC_URL: string
  OWNER_GITHUB_ID: string
  GITHUB_APP_ID: string
  GITHUB_APP_PRIVATE_KEY: string
  GITHUB_OAUTH_CLIENT_ID: string
  GITHUB_OAUTH_CLIENT_SECRET: string
  TOKEN_SECRET: string
  VAULT_REPO?: string
  GLOSSARY_PATH?: string
}

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>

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
  WATCHTOWER_API_URL?: string
  WATCHTOWER_READ_TOKEN?: string
  HUB_API_URL?: string
  HUB_WIDGET_CLIENT_ID?: string
  HUB_WIDGET_CLIENT_SECRET?: string
  HUB_EDGE_SECRET?: string
}

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>

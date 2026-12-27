const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const DEFAULT_LISTEN_HOST = '127.0.0.1';

/**
 * The address the engine listens on. Loopback unless ARGUS_HOST names another
 * address: the engine has no sign-in of its own, so a wider bind is opt-in.
 */
export function listenHostFromEnv(env: NodeJS.ProcessEnv): string {
  const configured = env['ARGUS_HOST']?.trim();
  return configured ? configured : DEFAULT_LISTEN_HOST;
}

/**
 * Whether a Host header names this engine. A DNS name that rebinds to the
 * loopback listener arrives with its own Host header, so only loopback names
 * and ARGUS_ALLOWED_HOSTS pass. A request with no Host header is allowed.
 */
export function isAllowedHost(hostHeader: string | undefined, env: NodeJS.ProcessEnv): boolean {
  if (hostHeader === undefined) return true;
  const host = hostHeader.toLowerCase().replace(/:\d+$/, '');
  const extra = (env['ARGUS_ALLOWED_HOSTS'] ?? '')
    .split(',')
    .map(name => name.trim().toLowerCase())
    .filter(Boolean);
  return [...LOOPBACK_HOSTS, ...extra].includes(host);
}

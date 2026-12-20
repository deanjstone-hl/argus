import type { HostConfig } from './host-report.js'

function vaultFromPath(path: string): HostConfig['vaults'][number] {
  return { name: path.split('/').filter(Boolean).pop() ?? path, path }
}

export function resolveHostConfig(env: NodeJS.ProcessEnv): HostConfig {
  const home = env.HOME ?? ''
  return {
    diskPath: env.HOST_DISK_PATH ?? '/mnt/c',
    localAppData: env.HOST_LOCALAPPDATA ?? `/mnt/c/Users/${env.USER ?? ''}/AppData/Local`,
    units: (env.HOST_UNITS ?? 'agent-engine.service,memory-reconcile.timer')
      .split(',')
      .map((unit) => unit.trim())
      .filter(Boolean),
    heartbeatPath: env.CAIRN_RECONCILE_HEARTBEAT_FILE ?? `${home}/.argus/memory-reconcile-heartbeat.json`,
    vaultHookPath: env.HOST_VAULT_HOOK ?? `${home}/.argus/hooks/vault-staleness.sh`,
    t3StaleHookPath: env.HOST_T3_STALE_HOOK ?? `${home}/.argus/hooks/t3-stale.py`,
    t3Host: env.HOST_T3_HOST ?? 'wsl2',
    vaults: (env.HOST_VAULTS ?? `${home}/cairn,${home}/CORTEX`)
      .split(',')
      .map((path) => path.trim())
      .filter(Boolean)
      .map(vaultFromPath),
  }
}

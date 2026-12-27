import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { runCheck } from './poller.js'
import { createVaultSyncAdapters, evaluateVaultSync, parseVaultList, resolveVaultDirs, resolveVaultSyncHost, resolveWsl2Vaults, runVaultSyncCheck, type VaultSyncDeps } from './kb-sync.js'

vi.mock('./record-check.js', () => ({ recordCheck: vi.fn() }))

// What argus-config's hooks/kb-staleness.sh really printed, 2026-10-16, run
// on a scratch cairn clone holding three commits from 05:00 UTC its origin
// never received.
const UNPUBLISHED = readFileSync(new URL('./__fixtures__/kb-staleness-unpublished.txt', import.meta.url), 'utf8')
const HOOK = '/home/srvr/.argus/hooks/kb-staleness.sh'

function deps(output: string, overrides: Partial<VaultSyncDeps> = {}) {
  const runs: Array<{ hook: string; dir: string }> = []
  const value: VaultSyncDeps = {
    hookPath: HOOK,
    isCheckout: async () => true,
    runHook: async (hook, dir) => {
      runs.push({ hook, dir })
      return output
    },
    ...overrides,
  }
  return { deps: value, runs }
}

describe('parseVaultList', () => {
  it('names each vault by its directory', () => {
    expect(parseVaultList('/home/srvr/cairn, /home/srvr/CORTEX')).toEqual([
      { name: 'cairn', path: '/home/srvr/cairn' },
      { name: 'CORTEX', path: '/home/srvr/CORTEX' },
    ])
  })
})

describe('vault defaults (cairn#314)', () => {
  it('defaults the vault directories to ~/cairn and ~/CORTEX', () => {
    expect(resolveVaultDirs({}, '/home/example')).toBe('/home/example/cairn,/home/example/CORTEX')
  })

  it('lets KB_DIRS override the default', () => {
    expect(resolveVaultDirs({ KB_DIRS: '/p/one,/p/two' }, '/home/example')).toBe('/p/one,/p/two')
  })

  it('keys vault cards under a neutral host label unless VAULT_SYNC_HOST sets one', () => {
    expect(resolveVaultSyncHost({})).toBe('host')
    expect(resolveVaultSyncHost({ VAULT_SYNC_HOST: '  host-a ' })).toBe('host-a')
  })

  it('accepts the old VAULT_DIRS until step 3', () => {
    expect(resolveVaultDirs({ VAULT_DIRS: '/p/one,/p/two' }, '/home/srvr')).toBe('/p/one,/p/two')
  })

  it('prefers KB_DIRS when both names are set', () => {
    expect(resolveVaultDirs({ KB_DIRS: '/kb/one', VAULT_DIRS: '/old/one' }, '/home/srvr')).toBe('/kb/one')
  })

  it('defaults the WSL2 vault names to cairn,CORTEX', () => {
    expect(resolveWsl2Vaults({})).toBe('cairn,CORTEX')
  })

  it('lets HOST_REPORT_WSL2_VAULTS override the default', () => {
    expect(resolveWsl2Vaults({ HOST_REPORT_WSL2_VAULTS: 'cairn' })).toBe('cairn')
  })
})

describe('runVaultSyncCheck', () => {
  it('runs the session-start hook for one vault and keeps the lines it prints', async () => {
    const { deps: value, runs } = deps(UNPUBLISHED)
    const report = await runVaultSyncCheck({ name: 'cairn', path: '/home/srvr/cairn' }, value)
    expect(runs).toEqual([{ hook: HOOK, dir: '/home/srvr/cairn' }])
    expect(report).toEqual({
      name: 'cairn',
      path: '/home/srvr/cairn',
      checkout: true,
      lines: [UNPUBLISHED.trim()],
      error: null,
    })
  })

  it('reports a hook that cannot run, rather than calling the vault fine', async () => {
    const { deps: value } = deps('', { runHook: async () => { throw new Error(`bash: ${HOOK}: No such file or directory`) } })
    const report = await runVaultSyncCheck({ name: 'CORTEX', path: '/home/srvr/CORTEX' }, value)
    expect(report.error).toMatch(/No such file/)
  })

  it('does not run the hook on a directory that is not a checkout', async () => {
    const { deps: value, runs } = deps('', { isCheckout: async () => false })
    const report = await runVaultSyncCheck({ name: 'CORTEX', path: '/home/srvr/CORTEX' }, value)
    expect(runs).toEqual([])
    expect(report.checkout).toBe(false)
  })
})

describe('evaluateVaultSync', () => {
  const base = { name: 'cairn', path: '/home/sample-user/cairn', checkout: true, lines: [], error: null }

  it('is healthy when the hook prints nothing', () => {
    expect(evaluateVaultSync(base)).toEqual({
      status: 'healthy',
      detail: { vault: 'cairn', path: '/home/sample-user/cairn', checkout: true, lines: [] },
    })
  })

  it('is degraded with the hook’s own words when publishing has stopped', () => {
    const result = evaluateVaultSync({ ...base, lines: [UNPUBLISHED.trim()] })
    expect(result.status).toBe('degraded')
    expect(result.detail).toMatchObject({ lines: [UNPUBLISHED.trim()] })
  })

  it('is degraded when the vault is not a git checkout', () => {
    expect(evaluateVaultSync({ ...base, checkout: false }).status).toBe('degraded')
  })

  it('throws a degraded error when the hook could not run', () => {
    expect(() => evaluateVaultSync({ ...base, error: 'hook missing' })).toThrow(/kb-staleness.sh could not run: hook missing/)
  })
})

describe('createVaultSyncAdapters', () => {
  it('makes one <host>:vault:<name> card per vault', async () => {
    const reports = {
      cairn: { name: 'cairn', path: '/p/cairn', checkout: true, lines: [UNPUBLISHED.trim()], error: null },
      CORTEX: { name: 'CORTEX', path: '/p/CORTEX', checkout: true, lines: [], error: null },
    }
    const list = createVaultSyncAdapters('host-a', ['cairn', 'CORTEX'], async (name) => reports[name as keyof typeof reports])
    expect(list.map((adapter) => [adapter.key, adapter.host, adapter.intervalMs])).toEqual([
      ['host-a:vault:cairn', 'host-a', 300_000],
      ['host-a:vault:CORTEX', 'host-a', 300_000],
    ])
    expect((await runCheck(list[0]!)).status).toBe('degraded')
    expect((await runCheck(list[1]!)).status).toBe('healthy')
  })

  it('is degraded for a vault the report does not carry', async () => {
    const [adapter] = createVaultSyncAdapters('host-b', ['cairn'], async () => undefined)
    const result = await runCheck(adapter!)
    expect(result.status).toBe('degraded')
    expect(result.detail).toEqual({ error: 'cairn is not in the kb-sync report' })
  })
})

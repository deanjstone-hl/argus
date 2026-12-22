import { describe, expect, it } from 'vitest'
import { resolveHostConfig } from './config.js'

const HOME = '/home/sample-user'

describe('resolveHostConfig (cairn#314)', () => {
  it('defaults the vaults to ~/cairn and ~/CORTEX', () => {
    const config = resolveHostConfig({ HOME })
    expect(config.vaults).toEqual([
      { name: 'cairn', path: '/home/sample-user/cairn' },
      { name: 'CORTEX', path: '/home/sample-user/CORTEX' },
    ])
  })

  it('reads CAIRN_RECONCILE_HEARTBEAT_FILE', () => {
    const config = resolveHostConfig({ HOME, CAIRN_RECONCILE_HEARTBEAT_FILE: '/tmp/hb.json' })
    expect(config.heartbeatPath).toBe('/tmp/hb.json')
  })

  it('ignores the old CONTEXT_RECONCILE_HEARTBEAT_FILE name', () => {
    const config = resolveHostConfig({ HOME, CONTEXT_RECONCILE_HEARTBEAT_FILE: '/tmp/old.json' })
    expect(config.heartbeatPath).toBe('/home/sample-user/.argus/memory-reconcile-heartbeat.json')
  })

  it('lets HOST_VAULTS override the default', () => {
    const config = resolveHostConfig({ HOME, HOST_VAULTS: '/p/cairn,/p/CORTEX' })
    expect(config.vaults).toEqual([
      { name: 'cairn', path: '/p/cairn' },
      { name: 'CORTEX', path: '/p/CORTEX' },
    ])
  })
})

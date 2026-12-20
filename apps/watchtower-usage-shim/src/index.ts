import { createServer } from './server.js'
import { runCcusage } from './ccusage.js'
import { createHostReporter } from './host-report.js'
import { resolveHostConfig } from './config.js'

const token = process.env.USAGE_SHIM_TOKEN
if (!token) {
  console.error('[usage-shim] USAGE_SHIM_TOKEN not set, refusing to start')
  process.exit(1)
}

const port = Number(process.env.USAGE_SHIM_PORT ?? 8765)

// GET /host: this machine's disk, crash dumps, memory and units for the
// collector's LNV-LGN5 cards (argus#682), and its timers, memory-reconcile
// heartbeat and vault sync for the silent-failure cards (argus#686), and T3
// staleness (argus#1175).
const hostConfig = resolveHostConfig(process.env)

const server = createServer({ token, runCcusage, readHostReport: createHostReporter(hostConfig) })
server.listen(port, () => {
  console.log(`[usage-shim] listening on :${port}`)
})

function shutdown(signal: string): void {
  console.log(`[usage-shim] received ${signal}, shutting down`)
  server.close(() => process.exit(0))
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

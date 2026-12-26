export type AuditResult = 'ok' | 'error' | 'refused'

export interface AuditEntry {
  tool: string
  tier: string
  result: AuditResult
}

export type AuditSink = (line: string) => void

export const writeAuditEntry = (entry: AuditEntry, sink: AuditSink = console.log): void => {
  sink(JSON.stringify({ time: new Date().toISOString(), ...entry }))
}

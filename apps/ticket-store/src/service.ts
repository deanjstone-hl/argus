import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync } from 'node:fs'

import { openIndex } from './index-db.js'

const sendJson = (response: ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(`${JSON.stringify(body)}\n`)
}

/**
 * Read-only index service. GET /health says whether the index exists; GET /rank returns
 * the pick order with each ticket's breakdown. Filing never goes through here, so it
 * keeps working when this service is down: filing writes the files directly.
 */
export const createRankHandler = (dbPath: string) => {
  return (request: IncomingMessage, response: ServerResponse): void => {
    if (request.method !== 'GET') {
      sendJson(response, 405, { error: 'method not allowed' })
      return
    }
    if (request.url === '/health') {
      sendJson(response, existsSync(dbPath) ? 200 : 503, { index: existsSync(dbPath) ? 'present' : 'missing' })
      return
    }
    if (request.url === '/rank') {
      if (!existsSync(dbPath)) {
        sendJson(response, 503, { error: 'index missing; run rebuild' })
        return
      }
      const index = openIndex(dbPath)
      try {
        sendJson(response, 200, index.rank().map((row) => ({ ...row, breakdown: JSON.parse(row.breakdown) })))
      } finally {
        index.close()
      }
      return
    }
    sendJson(response, 404, { error: 'not found' })
  }
}

export const startService = (options: { dbPath: string; host: string; port: number }): Server => {
  const server = createServer(createRankHandler(options.dbPath))
  server.listen(options.port, options.host)
  return server
}

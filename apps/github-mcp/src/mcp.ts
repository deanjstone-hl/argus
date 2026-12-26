import { CONNECTOR_INSTRUCTIONS } from './instructions.ts'
import type { ToolContext, ToolDefinition } from './tools.ts'

const PROTOCOL_VERSION = '2025-06-18'

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

export interface RpcReply {
  status: number
  body?: unknown
}

const rpcError = (id: JsonRpcRequest['id'], code: number, message: string): RpcReply => ({
  status: 200,
  body: { jsonrpc: '2.0', id: id ?? null, error: { code, message } },
})

export const handleRpc = async (
  request: unknown,
  registry: Map<string, ToolDefinition>,
  context: ToolContext,
  audit: (entry: { tool: string; tier: string; result: 'ok' | 'error' | 'refused' }) => void,
): Promise<RpcReply> => {
  if (typeof request !== 'object' || request === null || (request as JsonRpcRequest).jsonrpc !== '2.0') {
    return rpcError(null, -32600, 'invalid JSON-RPC request')
  }
  const rpc = request as JsonRpcRequest
  if (rpc.id === undefined) return { status: 202 }

  switch (rpc.method) {
    case 'initialize':
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: 'argus-github-mcp', version: '0.1.0' },
            instructions: CONNECTOR_INSTRUCTIONS,
          },
        },
      }
    case 'ping':
      return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: {} } }
    case 'tools/list':
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: [...registry.values()].map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
              annotations: { readOnlyHint: tool.tier === 'read-only' },
            })),
          },
        },
      }
    case 'tools/call': {
      const name = typeof rpc.params?.name === 'string' ? rpc.params.name : ''
      const tool = registry.get(name)
      if (!tool) return rpcError(rpc.id, -32602, `unknown tool: ${name}`)
      const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>
      try {
        const outcome = await tool.run(args, context)
        audit({ tool: tool.name, tier: tool.tier, result: 'ok' })
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [{ type: 'text', text: outcome.partial ? `[partial result]\n${outcome.text}` : outcome.text }],
              isError: false,
            },
          },
        }
      } catch (error) {
        audit({ tool: tool.name, tier: tool.tier, result: 'error' })
        const message = error instanceof Error ? error.message : 'tool failed'
        return {
          status: 200,
          body: { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: message }], isError: true } },
        }
      }
    }
    default:
      return rpcError(rpc.id, -32601, `method not found: ${rpc.method}`)
  }
}

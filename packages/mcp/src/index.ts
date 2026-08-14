import type { GraphDb } from '@codegraph/core';

import { buildTools, toolsByName, type ToolDef } from './tools.ts';

export { buildTools, toolsByName, type ToolDef } from './tools.ts';

/**
 * MCP over stdio.
 *
 * Hand-written JSON-RPC rather than the SDK: the whole protocol surface used
 * here is three methods, and a compiled binary should not carry a dependency
 * tree for that.
 */

const PROTOCOL_VERSION = '2025-06-18';
const SERVER_NAME = 'codegraph';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

const PARSE_ERROR = -32700;
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

export interface HandlerOptions {
  db: GraphDb;
  version: string;
  /** Built from the registry so pack vocabulary reaches tool descriptions. */
  tools: readonly ToolDef[];
}

/**
 * Handle one request. Returns null for notifications, which take no response.
 * Exported separately from the transport so it can be tested without pipes.
 */
export function handleRequest(
  request: JsonRpcRequest,
  options: HandlerOptions,
): JsonRpcResponse | null {
  const id = request.id ?? null;
  const respond = (result: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, result });
  const fail = (code: number, message: string): JsonRpcResponse => ({
    jsonrpc: '2.0', id, error: { code, message },
  });

  switch (request.method) {
    case 'initialize':
      return respond({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: options.version },
      });

    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;

    case 'ping':
      return respond({});

    case 'tools/list':
      return respond({
        tools: options.tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      });

    case 'tools/call': {
      const name = String(request.params?.name ?? '');
      const tool = toolsByName(options.tools).get(name);
      if (!tool) return fail(METHOD_NOT_FOUND, `unknown tool "${name}"`);

      const args = (request.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        const value = tool.run(options.db, args);
        return respond({
          content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
          structuredContent: value,
          isError: false,
        });
      } catch (error) {
        // A bad argument is the model's problem to fix, so it comes back as a
        // tool result it can read and retry from, not a protocol error.
        return respond({
          content: [{ type: 'text', text: `error: ${(error as Error).message}` }],
          isError: true,
        });
      }
    }

    default:
      if (request.method.startsWith('notifications/')) return null;
      return fail(METHOD_NOT_FOUND, `unknown method "${request.method}"`);
  }
}

/** Read newline-delimited JSON-RPC from stdin and write responses to stdout. */
export async function serve(options: HandlerOptions): Promise<void> {
  const encoder = new TextEncoder();
  const write = (value: JsonRpcResponse) => {
    process.stdout.write(encoder.encode(`${JSON.stringify(value)}\n`));
  };

  const decoder = new TextDecoder();
  let buffer = '';

  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });

    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.length === 0) continue;

      let request: JsonRpcRequest;
      try {
        request = JSON.parse(line) as JsonRpcRequest;
      } catch {
        write({ jsonrpc: '2.0', id: null, error: { code: PARSE_ERROR, message: 'invalid JSON' } });
        continue;
      }

      try {
        const response = handleRequest(request, options);
        if (response) write(response);
      } catch (error) {
        write({
          jsonrpc: '2.0',
          id: request.id ?? null,
          error: { code: INTERNAL_ERROR, message: (error as Error).message },
        });
      }
    }
  }
}

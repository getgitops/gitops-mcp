import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { GitOpsApiClient } from './api/client.js';
import {
  CORS_HEADERS,
  METADATA_CORS_HEADERS,
  TokenValidator,
  metadataPaths,
  protectedResourceMetadata,
  sendNoContent,
  wwwAuthenticate,
} from './auth.js';
import type { Config } from './config.js';
import type { Logger } from './log.js';
import { createMcpServer } from './server.js';

const MAX_BODY_BYTES = 1024 * 1024;
const BEARER = /^Bearer\s+\S+$/i;

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

const rpcError = (code: number, message: string) => ({
  jsonrpc: '2.0',
  error: { code, message },
  id: null,
});

class BodyTooLarge extends Error {}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge();
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : undefined;
}

export function createHttpServer(config: Config, log: Logger): Server {
  const validator = new TokenValidator();
  const resourceMetadataPaths = metadataPaths(config);

  async function handleMcp(req: IncomingMessage, res: ServerResponse, requestId: string) {
    for (const [name, value] of Object.entries(CORS_HEADERS)) res.setHeader(name, value);
    if (req.method === 'OPTIONS') return sendNoContent(res, {});
    if (req.method !== 'POST') {
      return sendJson(res, 405, rpcError(-32000, 'Method not allowed.'), { Allow: 'POST' });
    }
    // The header value is forwarded as is to the API. It is never stored nor logged.
    const authorization = req.headers.authorization;
    if (!authorization || !BEARER.test(authorization)) {
      return sendJson(
        res,
        401,
        rpcError(
          -32001,
          'Unauthorized: send "Authorization: Bearer <GitOps MCP key>" or connect through OAuth.',
        ),
        { 'WWW-Authenticate': wwwAuthenticate(config) },
      );
    }

    const client = new GitOpsApiClient({
      baseUrl: config.apiUrl,
      authorization,
      timeoutMs: config.apiTimeoutMs,
      onCall: ({ path, status, durationMs }) =>
        log.debug('api call', { requestId, apiPath: path, apiStatus: status, durationMs }),
    });

    const check = await validator.validate(authorization, client);
    if (!check.ok) {
      const headers: Record<string, string> = {};
      if (check.status === 401) headers['WWW-Authenticate'] = wwwAuthenticate(config);
      if (check.retryAfter !== undefined) headers['Retry-After'] = String(check.retryAfter);
      const code = check.status === 401 ? -32001 : check.status === 429 ? -32029 : -32003;
      return sendJson(res, check.status, rpcError(code, check.message), headers);
    }

    let body: unknown;
    try {
      body = await readJson(req);
    } catch (err) {
      return err instanceof BodyTooLarge
        ? sendJson(res, 413, rpcError(-32000, 'Request body too large.'))
        : sendJson(res, 400, rpcError(-32700, 'Parse error: invalid JSON.'));
    }

    const server = createMcpServer({ client, log, requestId });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  return createServer((req, res) => {
    const requestId = randomUUID();
    const started = Date.now();
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    res.on('finish', () => {
      if (path === '/healthz') return;
      log.info('http request', {
        requestId,
        method: req.method ?? '',
        path,
        status: res.statusCode,
        durationMs: Date.now() - started,
      });
    });

    const run = async () => {
      if (path === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
        return sendJson(res, 200, { ok: true });
      }
      if (resourceMetadataPaths.includes(path)) {
        if (req.method === 'OPTIONS') return sendNoContent(res, METADATA_CORS_HEADERS);
        if (req.method === 'GET' || req.method === 'HEAD') {
          return sendJson(res, 200, protectedResourceMetadata(config), {
            ...METADATA_CORS_HEADERS,
            'Cache-Control': 'public, max-age=300',
          });
        }
      }
      if (path === '/mcp') return handleMcp(req, res, requestId);
      sendJson(res, 404, { error: 'Not found' });
    };
    run().catch((err: unknown) => {
      log.error('unhandled error', {
        requestId,
        error: err instanceof Error ? err.name : 'unknown',
      });
      sendJson(res, 500, rpcError(-32603, 'Internal server error'));
    });
  });
}

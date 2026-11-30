import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GitOpsApiClient } from '../src/api/client.js';
import type { Config } from '../src/config.js';
import { createHttpServer } from '../src/http.js';
import { createLogger } from '../src/log.js';
import { VALID_TOKEN, type FakeApi } from './fake-api.js';

export const makeClient = (
  api: FakeApi,
  options: Partial<ConstructorParameters<typeof GitOpsApiClient>[0]> = {},
) =>
  new GitOpsApiClient({
    baseUrl: api.url,
    authorization: `Bearer ${VALID_TOKEN}`,
    backoffMs: 1,
    ...options,
  });

export interface TestMcp {
  url: string;
  logs: string[];
  close(): Promise<void>;
}

/** The real MCP HTTP server pointed at the fake API, capturing every log line. */
export async function startMcp(api: FakeApi, overrides: Partial<Config> = {}): Promise<TestMcp> {
  const logs: string[] = [];
  const config: Config = {
    port: 0,
    apiUrl: api.url,
    authServerUrl: api.url,
    apiTimeoutMs: 5000,
    logLevel: 'debug',
    ...overrides,
  };
  const server: Server = createHttpServer(
    config,
    createLogger('debug', (l) => logs.push(l)),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    logs,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

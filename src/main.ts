import { loadConfig } from './config.js';
import { createHttpServer } from './http.js';
import { createLogger } from './log.js';

const config = loadConfig();
const log = createLogger(config.logLevel);
const server = createHttpServer(config, log);

server.listen(config.port, () => {
  log.info('gitops-mcp listening', { path: `:${config.port}` });
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    log.info('shutting down');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}

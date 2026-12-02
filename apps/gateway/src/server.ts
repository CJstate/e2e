import { readConfig, positiveInteger } from './config.ts';
import { createGateway } from './gateway.ts';

const config = readConfig(process.env);
const port = positiveInteger(process.env, 'PORT', 8787);
const host = process.env.HOST ?? '127.0.0.1';
const server = createGateway(config);
server.listen(port, host, () => console.log(`e2e gateway listening on ${host}:${port}`));

/** Stop accepting traffic and bound shutdown even when an inference stream is still open. */
function shutdown(): void {
  server.close();
  setTimeout(() => server.closeAllConnections(), 5_000).unref();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

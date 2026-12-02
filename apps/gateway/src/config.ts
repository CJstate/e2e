export interface GatewayConfig {
  readonly apiKey: string;
  readonly upstreamURL: URL;
  readonly upstreamKey: string;
  readonly models: readonly string[];
  readonly maxBodyBytes: number;
  readonly maxConcurrent: number;
  readonly timeoutMs: number;
}

/** Read configuration once at startup; importing the gateway opens no connections. */
export function readConfig(env: NodeJS.ProcessEnv): GatewayConfig {
  const upstreamURL = new URL(required(env, 'E2E_GATEWAY_UPSTREAM_URL'));
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(upstreamURL.hostname);
  if ((upstreamURL.protocol !== 'https:' && !(upstreamURL.protocol === 'http:' && loopback)) ||
      upstreamURL.username || upstreamURL.password || upstreamURL.search || upstreamURL.hash) {
    throw new Error('E2E_GATEWAY_UPSTREAM_URL must use HTTPS (or loopback HTTP), with no credentials, query, or fragment');
  }
  upstreamURL.pathname = `${upstreamURL.pathname.replace(/\/+$/, '')}/`;
  const models = [...new Set(required(env, 'E2E_GATEWAY_MODELS').split(',').map((id) => id.trim()).filter(Boolean))];
  if (models.length === 0) throw new Error('E2E_GATEWAY_MODELS must name at least one model');
  return {
    apiKey: required(env, 'E2E_GATEWAY_API_KEY'),
    upstreamKey: required(env, 'E2E_GATEWAY_UPSTREAM_API_KEY'),
    upstreamURL,
    models,
    maxBodyBytes: positiveInteger(env, 'E2E_GATEWAY_MAX_BODY_BYTES', 10 * 1024 * 1024),
    maxConcurrent: positiveInteger(env, 'E2E_GATEWAY_MAX_CONCURRENT', 8),
    timeoutMs: positiveInteger(env, 'E2E_GATEWAY_TIMEOUT_MS', 120_000),
  };
}

/** Require explicit credentials and routing instead of falling back to ambient provider keys. */
function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

/** Reject invalid limits before the server accepts any requests. */
export function positiveInteger(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = env[name] === undefined ? fallback : Number(env[name]);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

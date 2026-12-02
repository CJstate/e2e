# e2e gateway POC

An authenticated OpenAI-compatible inference proxy. Tests run on the user's
machine; the gateway keeps the inference provider's key on the server. This
is a private workspace app, not an npm package or a deployed service.

## Run

From the repository root, install dependencies with `pnpm install`, then set:

```sh
export E2E_GATEWAY_API_KEY='<gateway key issued to the POC customer>'
export E2E_GATEWAY_UPSTREAM_URL='https://openrouter.ai/api/v1'
export E2E_GATEWAY_UPSTREAM_API_KEY='<provider key kept on the server>'
export E2E_GATEWAY_MODELS='openai/gpt-6-luna-fast'
pnpm --filter @e2e-dev/gateway build
pnpm --filter @e2e-dev/gateway start
```

The upstream must support OpenAI Chat Completions. Its URL is the API base
path, including `/v1` where required. The gateway appends `chat/completions`.
Model IDs pass through unchanged. Enable only models the provider supports,
including tools, images, and structured output when your agent needs them.

The server binds to `127.0.0.1:8787`. Set `HOST=0.0.0.0` for a container and
`PORT` for the listener. Put customer traffic behind a TLS reverse proxy.
Upstream URLs require HTTPS, except HTTP on localhost, 127.0.0.1, or ::1 for
local development. Redirects are refused.

## Connect e2e

Install `@ai-sdk/openai-compatible`, `ai`, and `zod` in the test project.
Give it the gateway key and URL, then use this model in `agents.default`:

```ts
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';

const gateway = createOpenAICompatible({
  name: 'e2e-gateway',
  baseURL: 'http://127.0.0.1:8787/v1',
  apiKey: process.env.E2E_GATEWAY_API_KEY,
  supportsStructuredOutputs: true,
});

const agent = { model: gateway.chatModel('openai/gpt-6-luna-fast') };
```

Use the deployment's HTTPS URL for remote access. Set
`supportsStructuredOutputs` only when the chosen upstream model supports it.

## HTTP API

| Method | Path | Behavior |
| --- | --- | --- |
| GET | `/healthz` | Public process liveness, with no configuration details |
| GET | `/v1/models` | List the configured model allowlist |
| POST | `/v1/chat/completions` | Forward JSON or stream SSE from the provider |

Both `/v1` endpoints require `Authorization: Bearer <gateway key>`. The
proxy replaces this key with the provider key and sends no client cookies
or other client headers upstream. It returns no provider cookies or error
bodies. It does not log prompts, responses, or credentials. Audit your TLS
proxy's logging separately.

Chat payloads pass through, including images, tool definitions and results,
JSON schemas, and provider usage. Responses API, embeddings, file uploads,
and other provider endpoints are outside this POC.

## Limits

| Variable | Default | Meaning |
| --- | --- | --- |
| `E2E_GATEWAY_MAX_BODY_BYTES` | `10485760` | Received JSON bytes, including chunked requests |
| `E2E_GATEWAY_MAX_CONCURRENT` | `8` | Requests reading a prompt or waiting for/streaming inference |
| `E2E_GATEWAY_TIMEOUT_MS` | `120000` | Total time to read the body and finish inference |

Oversized requests return 413; capacity exhaustion returns 429 with
`Retry-After: 1`. An upstream 429 stays 429; other upstream failures and
redirects return a generic 502. A timeout before response headers returns
504. A timeout during streaming closes the stream. Disconnecting a client
cancels its upstream request. SIGTERM/SIGINT stop accepting traffic and
allow up to five seconds for in-flight work before closing connections.

The POC uses one shared gateway key and one upstream. It has no customer
accounts, key issuance or rotation API, per-customer quotas, billing,
persistent usage ledger, or failover. The concurrency limit is per process;
it does not cap spend across replicas or prevent sequential paid requests.
Keep access limited to invited POC users until those controls exist.

## Verify

Run `pnpm test:gateway` from the root. The tests start the built server and a
local provider, then use the real AI SDK client to exercise text, tools,
images, usage, streaming, authentication, limits, and cancellation. They
make no paid model calls.

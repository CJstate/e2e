/**
 * Line-delimited JSON protocol between the `e2e session` CLI client and the
 * detached session daemon over a local Unix socket or Windows named pipe.
 * Every request has a dedicated, schema-validated reply variant.
 */

import { z } from 'zod';

export const SESSION_PROTOCOL = 1;

const requestId = z.string().min(1);
const ErrorCategorySchema = z.enum(['configuration', 'infrastructure', 'test', 'internal', 'interrupted']);

export const FactoryRefSchema = z
  .object({
    package: z.string().min(1),
    export: z.string().min(1).optional(),
    options: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const OpenSessionSchema = z
  .object({
    attach: z.string().min(1).optional(),
    cwd: z.string().min(1).optional(),
    target: z.string().min(1).optional(),
    config: z.string().min(1).optional(),
    headed: z.boolean().optional(),
    path: z.string().min(1).optional(),
    test: z.string().min(1).optional(),
    engine: z.union([z.string().min(1), FactoryRefSchema]).optional(),
    app: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const ClientHello = z.object({
  type: z.literal('hello'),
  protocol: z.number().int(),
  version: z.string().min(1),
  token: z.string().min(1),
});

export type ClientHello = z.infer<typeof ClientHello>;

const DaemonHello = z.object({
  type: z.literal('hello'),
  protocol: z.number().int(),
  version: z.string().min(1),
});

export const DaemonRequest = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('open'),
    requestId,
    options: OpenSessionSchema,
  }),
  z.object({
    type: z.literal('list'),
    requestId,
  }),
  z.object({
    type: z.literal('tools'),
    requestId,
    session: z.string().min(1).optional(),
    tool: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal('call'),
    requestId,
    session: z.string().min(1).optional(),
    tool: z.string().min(1),
    args: z.record(z.string(), z.unknown()),
  }),
  z.object({
    type: z.literal('close'),
    requestId,
    session: z.string().min(1).optional(),
    all: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('cancel'),
    requestId,
  }),
]);

export type DaemonRequest = z.infer<typeof DaemonRequest>;

const EngineInfoSchema = z.object({
  name: z.string(),
  version: z.string(),
});

const SessionInfoSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['standalone', 'attached']),
  target: z.string(),
  platform: z.string().optional(),
  engine: EngineInfoSchema.optional(),
  headed: z.boolean(),
  actions: z.number().int().nonnegative(),
  openedAt: z.string(),
  lastActivityAt: z.string(),
  outputDir: z.string().optional(),
});

const ToolContractSchema = z.object({
  name: z.string(),
  description: z.string(),
  signature: z.string(),
  readOnly: z.boolean(),
  project: z.boolean(),
  inputSchema: z.record(z.string(), z.unknown()),
});

const CatalogPayloadSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('list'),
    sessionId: z.string().min(1),
    target: z.string(),
    text: z.string(),
    tools: z.array(ToolContractSchema).readonly(),
  }),
  z.object({
    kind: z.literal('detail'),
    sessionId: z.string().min(1),
    target: z.string(),
    text: z.string(),
    tool: ToolContractSchema,
  }),
  z.object({
    kind: z.literal('attached-list'),
    sessionId: z.string().min(1),
    target: z.string(),
    text: z.string(),
    catalog: z.array(z.string()).readonly(),
  }),
  z.object({
    kind: z.literal('attached-detail'),
    sessionId: z.string().min(1),
    target: z.string(),
    text: z.string(),
    name: z.string(),
  }),
]);

const ToolContentPart = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('image'), data: z.string(), mimeType: z.string() }),
]);

const OpenedReply = z.object({
  type: z.literal('opened'),
  requestId,
  sessionId: z.string().min(1),
  target: z.string(),
  platform: z.string().optional(),
  engine: EngineInfoSchema.optional(),
  headed: z.boolean(),
  outputDir: z.string().optional(),
  text: z.string(),
});

const SessionsReply = z.object({
  type: z.literal('sessions'),
  requestId,
  pid: z.number().int().positive(),
  scope: z.string(),
  sessions: z.array(SessionInfoSchema).readonly(),
});

const CatalogReply = z.object({
  type: z.literal('catalog'),
  requestId,
  catalog: CatalogPayloadSchema,
});

const CalledReply = z.object({
  type: z.literal('called'),
  requestId,
  sessionId: z.string().min(1),
  outputDir: z.string().min(1).optional(),
  errorCode: z.string().optional(),
  errorCategory: ErrorCategorySchema.optional(),
  result: z.object({
    content: z.array(ToolContentPart),
    isError: z.boolean().optional(),
  }),
});

const ClosedReply = z.object({
  type: z.literal('closed'),
  requestId,
  text: z.string(),
});

export const DaemonReply = z.discriminatedUnion('type', [
  DaemonHello,
  z.object({
    type: z.literal('notice'),
    requestId: requestId.optional(),
    level: z.enum(['info', 'warning', 'error']),
    message: z.string(),
  }),
  OpenedReply,
  SessionsReply,
  CatalogReply,
  CalledReply,
  ClosedReply,
  z.object({
    type: z.literal('error'),
    requestId: requestId.optional(),
    category: ErrorCategorySchema,
    code: z.string(),
    message: z.string(),
  }),
]);

export type DaemonReply = z.infer<typeof DaemonReply>;

/** Reply schema per request kind; single source of truth for runtime validation and reply types. */
export const REPLY_SCHEMAS = {
  open: OpenedReply,
  list: SessionsReply,
  tools: CatalogReply,
  call: CalledReply,
  close: ClosedReply,
} as const;

export type RequestKind = keyof typeof REPLY_SCHEMAS;

/** Maps each request kind to its exact typed reply variant. */
export type DaemonReplyMap = {
  readonly [K in RequestKind]: z.infer<(typeof REPLY_SCHEMAS)[K]>;
};

/** Maps each request kind to its exact payload without `requestId`, derived directly from `DaemonRequest`. */
export type DaemonRequestMap = {
  readonly [K in RequestKind]: Omit<Extract<DaemonRequest, { type: K }>, 'requestId'>;
};

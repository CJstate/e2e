/**
 * Gateway-specific phrasing for live sessions. Both `e2e mcp` and `e2e session`
 * drive the same `SessionHost` and tool catalog; only the hints in replies and
 * error messages name the gateway's own commands.
 */

export type SessionGateway = 'mcp' | 'cli';

export interface SessionHints {
  readonly gateway: SessionGateway;
  readonly openName: string;
  readonly closeName: string;
  readonly callExample: (tool: string) => string;
  readonly toolDetailExample: (tool?: string) => string;
  readonly callSyntax: string;
  readonly passSession: (id: string) => string;
  readonly passSessionPrompt: string;
  readonly targetHint: string;
  readonly maxSessionsFlag: (limit: number) => string;
  readonly originConfig: (file: string) => string;
  readonly originEngine: (pkg: string) => string;
  readonly writingGuide: string;
  readonly closeWhenDone: string;
  readonly detachHint: string;
  readonly closeSessionFirst: (id: string) => string;
  readonly missingConfigHint: string;
  readonly rerunTest: (test: string) => string;
  readonly sessionInstruction: string;
}

const MCP_HINTS: SessionHints = {
  gateway: 'mcp',
  openName: 'open_session',
  closeName: 'close_session',
  callExample: (tool) => `call {tool: ${JSON.stringify(tool)}}`,
  toolDetailExample: (tool) => (tool === undefined ? 'tools {tool}' : `tools {tool: ${JSON.stringify(tool)}}`),
  callSyntax: 'call {tool, args}',
  passSession: (id) => `Pass session "${id}" to tools, call, and close_session.`,
  passSessionPrompt: 'pass session to name one',
  targetHint: 'pass target to open_session, or start e2e mcp --target <name>',
  maxSessionsFlag: (limit) => `e2e mcp --max-sessions ${limit}`,
  originConfig: (file) => `config ${file}, read with the e2e mcp server's environment, not your shell's.`,
  originEngine: (pkg) =>
    `no config file: one target on ${pkg}, every other setting at its default. e2e run and open_session {test} need an e2e.config.ts (npx e2e init writes one).`,
  writingGuide: 'Before you write or edit a test, read the writing-tests guide: the resource e2e://guide/writing-tests, or npx e2e guide writing-tests in a shell.',
  closeWhenDone: 'Call close_session when you are done.',
  detachHint: 'Use close_session to detach. The test stays held until you press Enter in its terminal or run npx e2e run --step next.',
  closeSessionFirst: (id) => `close_session ${id} first`,
  missingConfigHint:
    'pass engine to open_session to open a session without one: {engine: "@e2e-dev/web", app: {url: "<app URL>"}}, or {engine: {package: "@e2e-dev/mobile", options: {platform: "ios"}}, app: {bundleId: "<app>"}}',
  rerunTest: (test) => `close_session, then open_session {test: "${test}"}`,
  sessionInstruction: 'Interactive session: a coding agent drives the app over MCP.',
};

const CLI_HINTS: SessionHints = {
  gateway: 'cli',
  openName: 'e2e session open',
  closeName: 'e2e session close',
  callExample: (tool) => `e2e session call ${tool}`,
  toolDetailExample: (tool) => (tool === undefined ? 'e2e session tools <tool>' : `e2e session tools ${tool}`),
  callSyntax: 'e2e session call <tool> [args]',
  passSession: (id) => `Pass --session ${id} to e2e session tools, call, and close.`,
  passSessionPrompt: 'pass --session <id> to name one',
  targetHint: 'pass --target <name> to e2e session open',
  maxSessionsFlag: (limit) => `e2e session open --max-sessions ${limit}`,
  originConfig: (file) => `config ${file}, read with the session daemon's environment.`,
  originEngine: (pkg) =>
    `no config file: one target on ${pkg}, every other setting at its default. e2e run and e2e session open --test need an e2e.config.ts (npx e2e init writes one).`,
  writingGuide: 'Before you write or edit a test, read the writing-tests guide: npx e2e guide writing-tests.',
  closeWhenDone: 'Run e2e session close when you are done.',
  detachHint: 'Use e2e session close to detach. The test stays held until you press Enter in its terminal or run npx e2e run --step next.',
  closeSessionFirst: (id) => `e2e session close --session ${id} first`,
  missingConfigHint:
    'pass --engine to e2e session open to open a session without one: --engine @e2e-dev/web --url <app URL>, or --engine \'{"package":"@e2e-dev/mobile","options":{"platform":"ios"}}\' --bundle-id <app>',
  rerunTest: (test) => `e2e session close, then e2e session open --test ${JSON.stringify(test)}`,
  sessionInstruction: 'Interactive session: driven through the e2e session CLI.',
};

/** Returns the command hints for the given gateway; defaults to MCP. */
export function sessionHints(gateway: SessionGateway = 'mcp'): SessionHints {
  return gateway === 'cli' ? CLI_HINTS : MCP_HINTS;
}

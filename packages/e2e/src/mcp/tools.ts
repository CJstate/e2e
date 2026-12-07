/**
 * The four fixed MCP tools (`open_session`, `tools`, `call`, `close_session`)
 * backed by a shared `SessionHost`, each redacting what it returns.
 */

import { z } from 'zod';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import type { SessionHost } from '../session/host.ts';
import { defineMcpTool, redacting, textResult, type McpToolSpec } from '../session-tools/tools.ts';

/** The `session` argument of every tool that takes one. */
const SESSION_ARGUMENT = 'Session ID from open_session; optional while one session is open';

/** Builds the four fixed MCP tool specs bound to `host`, each redacting its output. */
export function mcpToolSpecs(host: SessionHost): readonly McpToolSpec[] {
  return [openSpec(host), catalogSpec(host), callSpec(host), closeSpec(host)].map(redacting);
}

function openSpec(host: SessionHost): McpToolSpec {
  return defineMcpTool({
    name: 'open_session',
    description: [
      'Open a live session on one target of an e2e project. The reply has the session ID and its tools.',
      "The target's config decides the engine, the app URL or pinned app, and any app command.",
      'In a project without an e2e config file, pass engine and app: {engine: "@e2e-dev/web", app: {url: "http://localhost:3000"}}.',
      'Pass test to run one test first; the session opens on the screen where it passed or failed, and a failure and its line lead the reply.',
      'To use a held test, pass only attach: {attach: "k3f9"}.',
    ].join(' '),
    inputSchema: z.object({
      attach: z.string().min(1).optional().describe('The ID from a pause header; excludes every other argument'),
      target: z.string().min(1).optional().describe('Target name from the config; required when the config declares several'),
      config: z.string().min(1).optional().describe("Path to an e2e config file, absolute or relative to the server's working directory; default: the nearest e2e.config.ts, .mts, .js, or .mjs"),
      headed: z
        .boolean()
        .optional()
        .describe('Show the browser or simulator; pass true when the user wants to watch. Default: headless, unless the server was started with --headed'),
      path: z
        .string()
        .min(1)
        .optional()
        .describe('The page of the app URL to open instead of its root: "/settings/members"'),
      test: z
        .string()
        .min(1)
        .optional()
        .describe('One test to run first, named as npx e2e run takes it: tests/checkout.e2e.ts:12 (the line of its test( call, not a failing line inside it), or a file or name that selects one test. afterEach hooks and fixture teardown run at close_session. To rerun an edited test, close_session and open_session with test again'),
      engine: z
        .union([
          z.string().min(1),
          z
            .object({
              package: z.string().min(1).describe('The package, with a subpath when the factory lives on one: @e2e-dev/testmu/web'),
              export: z.string().min(1).optional().describe('The export to call; default: the default export'),
              options: z
                .record(z.string(), z.unknown())
                .optional()
                .describe('What the factory is called with, as in an e2e.config.ts'),
            })
            .strict(),
        ])
        .optional()
        .describe(
          'Only where the project has no config file: the engine to open on. A package name calls its default export with no options: "@e2e-dev/web". An object passes options, and an option of this same shape is called first and replaced by its result, which is how an engine gets a device or browser provider: {package: "@e2e-dev/mobile", options: {platform: "ios", device: {package: "@e2e-dev/limrun", export: "limrun", options: {region: "eu"}}}}. Excludes target, config, and test',
        ),
      app: z
        .looseObject({
          url: z.string().min(1).optional().describe('The URL the session opens, and the base of relative navigation'),
          bundleId: z.string().min(1).optional().describe('An installed app to launch: its bundle id, package, or display name'),
          appPath: z.string().min(1).optional().describe("A build to install and launch: an .app, .ipa, or .apk, relative to the server's working directory"),
        })
        .optional()
        .describe(
          "With engine: the app under test, with any key of a config target's app, such as launchArguments, permissions, or command. @e2e-dev/web needs url; @e2e-dev/mobile and @e2e-dev/desktop need bundleId or appPath",
        ),
    }).strict(),
    readOnly: false,
    openWorld: true,
    call: async (args, extra) => textResult(await host.open(args, extra.signal)),
  });
}

function catalogSpec(host: SessionHost): McpToolSpec {
  return defineMcpTool({
    name: 'tools',
    description: "List the tools a session runs through call, one line each. With tool, shows that tool's full description and the JSON Schema of its arguments.",
    inputSchema: z.object({
      tool: z.string().min(1).optional().describe('A catalog tool name, for its full contract'),
      session: z.string().min(1).optional().describe(SESSION_ARGUMENT),
    }).strict(),
    readOnly: true,
    openWorld: false,
    call: async (args) => textResult(await host.catalog(args.session, args.tool)),
  });
}

function callSpec(host: SessionHost): McpToolSpec {
  return defineMcpTool({
    name: 'call',
    description:
      'Run one tool of a session by name, with its arguments as an object: call {tool: "tap", args: {target: "n42"}, session: "<id>"}. The arguments may also sit beside tool: call {tool: "tap", target: "n42"}. open_session and tools name the tools and their arguments.',
    inputSchema: z.object({
      tool: z.string().min(1).describe('A tool of the session, e.g. "observe", "tap"'),
      args: z.record(z.string(), z.unknown()).optional().describe("The tool's arguments; omit for a tool without any"),
      session: z.string().min(1).optional().describe(SESSION_ARGUMENT),
    }).catchall(z.unknown()),
    readOnly: false,
    openWorld: true,
    call: ({ tool, args, session, ...beside }, extra) => {
      // Agents often write the tool's arguments beside its name; the tool's own schema still refuses a key it does not declare.
      if (args !== undefined && Object.keys(beside).length > 0) {
        throw new ConfigurationError('INVALID_ARGUMENT', `call ${tool}: pass the tool's arguments in args or beside tool, not both (${Object.keys(beside).join(', ')})`);
      }
      return host.call(session, tool, args ?? beside, extra);
    },
  });
}

function closeSpec(host: SessionHost): McpToolSpec {
  return defineMcpTool({
    name: 'close_session',
    description: 'Close a session: saves a running recording and stops the engine and the app processes started for it. An attached session detaches and leaves its test held.',
    inputSchema: z.object({
      session: z.string().min(1).optional().describe(SESSION_ARGUMENT),
    }).strict(),
    readOnly: false,
    openWorld: true,
    call: async (args) => textResult(await host.close('closed by the agent', args.session)),
  });
}

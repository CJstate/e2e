import type { E2EConfig } from 'e2e';
import { desktop } from '@e2e-dev/desktop';
import { chromium } from 'playwright-core';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import base from './e2e.config.ts';

/**
 * The web content suite: a local page in Chrome for Testing, read and driven
 * through the accessibility tree that the desktop engine asks Chromium to
 * build. The browser is Playwright's (`pnpm --filter @e2e-dev/web exec
 * playwright-core install chromium`); its own profile under `.e2e` lets it run
 * beside a Chrome you have open. `pnpm test:web` runs it into `.e2e/web`.
 */
const executable = chromium.executablePath();
const bundle = path.resolve(executable, '../../..');
const here = import.meta.dirname;

export default {
  ...base,
  projectId: 'dev.e2e.desktop-testbed-web',
  tests: 'tests-web/**/*.e2e.ts',
  targets: [
    {
      name: 'chrome',
      engine: desktop(),
      app: {
        appPath: bundle,
        launchArguments: [
          `--user-data-dir=${path.join(here, '.e2e/web-profile')}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-features=Translate',
          // The masking test reads the capture's scale from this width.
          '--window-size=1000,760',
          pathToFileURL(path.join(here, 'tests-web/page.html')).href,
        ],
      },
    },
  ],
} satisfies E2EConfig;

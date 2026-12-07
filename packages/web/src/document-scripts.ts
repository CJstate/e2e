import type { BrowserContext } from 'playwright-core';
import { CLOSED_SHADOW_ROOTS_INIT_SCRIPT } from './closed-shadow.ts';
import { MODAL_ORDER_INIT_SCRIPT } from './modal-dialogs.ts';

/**
 * Registers the scripts every document of `context` runs before its own, the
 * ones the reader depends on: the record of closed shadow roots and the order
 * modal dialogs were shown in. Anything that reads a page as the engine does
 * (a test harness, the golden observations) opens its context through this,
 * so a script added here reaches it too.
 */
export async function installReaderScripts(context: BrowserContext): Promise<void> {
  await context.addInitScript(CLOSED_SHADOW_ROOTS_INIT_SCRIPT);
  await context.addInitScript(MODAL_ORDER_INIT_SCRIPT);
}

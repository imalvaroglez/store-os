import { test as base, expect } from '@playwright/test';
import { installLoopbackOnlyRoutes, validateEmulatorEnvironment } from '../scripts/firebase-emulator-policy.mjs';
import type { Browser } from '@playwright/test';

validateEmulatorEnvironment();
if (!process.env.NODE_OPTIONS?.includes('firebase-emulator-guard.mjs')) {
  throw new Error('[firebase-emulator-guard] Launch Playwright through scripts/run-emulator-test.sh.');
}

const test = base.extend({
  browser: async ({ browser }, use) => {
    const guardedBrowser = new Proxy(browser, {
      get(target, property, receiver) {
        if (property === 'newContext') {
          return async (...args: Parameters<Browser['newContext']>) => {
            const context = await target.newContext(...args);
            await installLoopbackOnlyRoutes(context, (url) => {
              console.error(`[firebase-emulator-guard] blocked browser request to ${url}`);
            });
            return context;
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await use(guardedBrowser);
  },
});

export { expect, test };
export type { Page, Request } from '@playwright/test';

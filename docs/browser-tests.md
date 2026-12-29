# Coze browser tests

Run from a checkout with dependencies installed by `npm ci`.

```sh
npx playwright install chromium
node --test scripts/test-browser.test.mjs
npm run test:e2e
```

The Playwright configuration starts the editor on `127.0.0.1:15329`. Keep that port free.
The suite uses bundled Chromium and a separate profile. If the executable is missing,
repeat the installation for the Playwright version pinned in the lockfile.

On Windows, launching system browsers with temporary profiles can cause failed logins
and account lockouts. Use `testBrowserLaunchOptions` from `scripts/test-browser.mjs`.
It preserves Chromium's default flags and disables the Windows password probe.
Keep the browser override checks and review launch flags when upgrading Playwright.

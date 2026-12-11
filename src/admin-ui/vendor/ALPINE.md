# Alpine.js (CSP build), vendored

- File: `alpine.csp.min.js`, unmodified `dist/cdn.min.js` of the npm package `@alpinejs/csp`.
- Version: 3.17.6 (source: https://registry.npmjs.org/@alpinejs/csp/-/csp-3.17.6.tgz).
- SHA-256: `4f1fac7f289fcd8ef4d00f8d0d99a002afe0bcc98c8807bc585b0992bf7fc892` (checked by `test/admin-ui/static.test.ts`).
- License: MIT, Copyright (c) Caleb Porzio and contributors (https://github.com/alpinejs/alpine).
- Why the CSP build: it never uses `new Function`/`eval`, so the console's policy can stay `script-src 'self'` without `'unsafe-eval'`.
  Expressions in `index.html` are limited to what that build supports (see https://alpinejs.dev/advanced/csp).

To upgrade: `npm pack @alpinejs/csp@<version>`, copy `dist/cdn.min.js` over the file, update the version and hash here and in the
test, and run the console in a browser (a CSP build that rejects an expression logs an error to the console).

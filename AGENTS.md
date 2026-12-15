# AGENTS.md

Documentation is split by audience: `docs/` is the public, published documentation for users and administrators of the
server (no source paths, module names or contributor workflow there), and `internal-docs/` holds contributor and
maintainer documentation (architecture, local setup, extending, testing, CI and releases, load and abuse testing). This
file stays the dense reference for design constraints; do not copy it into `internal-docs/`.

MCP server for Petriflow, built on [xmcp](https://xmcp.dev) + Fastify. Tools are auto-discovered from
`src/ts/tools/*.tool.ts`. It is meant to run anonymously on the public internet: every input is bounded and every
failure mode has a defined status. Keep that when changing code.

## Commands

- `pnpm dev` — build then run
- `pnpm build` — `xmcp build && tsc -p tsconfig.build.json && pnpm build:ui` (regenerate `.xmcp/`, compile `src/ts` to `dist/ts`,
  generate `src/admin-ui/app.css` with Tailwind; no bundling, no asset copy)
- `pnpm typecheck` — `tsc --noEmit -p tsconfig.test.json` (type-check source, tests, and Vitest config)
- `pnpm test` — run Vitest once (`vitest run`)
- `pnpm start` — run the already-built server (`node --enable-source-maps dist/ts/index.js`)
- `pnpm sync:skills` — copy `src/skills` into the Claude plugin (`--check` only reports drift)
- `pnpm release <version>` — prepare a release (`scripts/release.mjs`): version in `package.json`, `Chart.yaml`,
  `plugin.json` and the image/chart examples in the docs (`VERSION_FILES`), the changelog section, then the checks; `--dry-run`
  only shows the changes. It never commits, tags or pushes (see `internal-docs/ci-and-releases.md`). A new place that names
  the release version needs a rule in `VERSION_FILES` (`test/scripts/release.test.ts` fails without it).

Package manager is pnpm (Node 26.x). `pnpm-workspace.yaml` allows the `libxmljs5` postinstall build and sets
`strictDepBuilds: false` because Vite (a Vitest dependency) carries an optional install script of its own.

## Tests

- Tests live under `test/`, grouped by area: `services/`, `routes/`, `http/`, `logging/`, `telemetry/`, `integration/`,
  `abuse/`, `scripts/`, `helpers/`, `skills/`. Do not add tests under `src/`.
- Use Vitest (`import {expect, test, vi} from "vitest"`); files must match `test/**/*.test.ts` (`vitest.config.mts`).
  `testTimeout` 30 s, `hookTimeout` 60 s, `GROOVY_POOL_SIZE=1` is set for the whole suite (one JVM per test server; the only
  two-daemon test is `test/integration/groovy-pool.integration.test.ts`).
- Two Vitest projects: `unit` (parallel) and `heavy` (`fileParallelism: false`: `test/integration/**`, `test/abuse/**`,
  `test/telemetry/e2e` and `doc-metrics`, `action-validation.groovy*` and `.hardening` tests). A new file that spawns the server
  or a JVM must be added to the `heavy` list in `vitest.config.mts`.
- Environment gates (tests skip themselves without them): `PETRIFLOW_TEST_SERVER_PATH=dist/ts/index.js` (end-to-end tests:
  singleton, shutdown, observability, multi-instance, telemetry e2e, abuse suite), `VALKEY_ADDRESSES=host:port` (Valkey
  store and multi-instance tests; CI uses a `valkey/valkey:8` service), `VALKEY_CLUSTER_ADDRESSES` (optional cluster tests,
  not in CI), `groovy` on `PATH` (real-daemon tests and the annotation corpus).
- Start servers on free ports (port `0` / a helper) and pass `INTERNAL_PORT` too: the default 9090 collides across parallel
  files. Give every spawned server its own `PACKAGE_BATCH_DIR` (temp dir, created lazily), or `/ready` writes into the
  shared `<storage dir>/batches` (the default `PACKAGE_BATCH_DIR`).
- `test/abuse/` attacks the built server and is excluded from the normal run in CI (`--exclude "test/abuse/**"`); there
  is no scheduled workflow, run it by hand against the built server (`pnpm vitest run test/abuse`).
- `scripts/ci-assert-no-skips.mjs <vitest-json-report>` fails CI when a guarded test was skipped. Guarded = path **below
  `test/`** containing `groovy`, `valkey`, `integration`, `multi-instance`, `hardening`, `telemetry`, `abuse`, `readiness`,
  `filesystem` or `application-package`. Exceptions: the Valkey contract's clock-driven tests, and the unprivileged-uid tests
  (`read-only directory`, `unwritable`, `becomes unwritable`) only when the guard itself runs as root.
- `test/telemetry/doc-metrics.test.ts` parses `docs/operations/observability.md` (metric tables, alert queries) against a
  scrape of the built server: change a metric name, unit or label and the doc together.
- Vitest requires Vite internally as a peer dependency; do not add a Vite app config or replace the xmcp + `tsc`
  production build with Vite.
- `tsconfig.test.json` includes both `src/**/*.ts` and `test/**/*.ts`; preserve test type-checking when changing
  TypeScript configuration.
- Keep service tests isolated from network and external processes. Use fake fetchers, temporary filesystem paths, and
  fake subprocesses (`test/helpers/fake-groovy.ts`); only dedicated files may need real Groovy.
- Security-sensitive code (paths, batch ids, multipart, annotations) gets hostile-input tests, not only happy paths.
- Timing-sensitive tests (`test/http/index-import.test.ts`, the shutdown integration test) can fail on a heavily loaded
  machine; re-run them alone before suspecting the code.

## Build pipeline (non-obvious)

- `xmcp build` generates `.xmcp/` (adapter + `import-map.js`). These are generated — never hand-edit.
- Nothing is bundled. `tsc -p tsconfig.build.json` (`module: nodenext`, CommonJS output because `package.json` has no
  `"type": "module"`) emits `dist/ts/**`; `tools/`, `resources/` and `src/middleware.ts` are excluded because xmcp compiles
  them into `.xmcp/adapter`. `index.ts` imports the generated adapter through the Node `imports` alias `#xmcp/adapter` →
  `./.xmcp/adapter/index.js` (declared in `package.json`).
- `tsconfig.test.json` uses `module: preserve` / `moduleResolution: bundler` because tests import `src/` files without
  extensions. A dynamic `import()` in `src/` needs the explicit `.js` extension (nodenext), for example
  `import("./package-batch-valkey.service.js")` in the factory.
- `src/ts/services/core/paths.ts` is the only place that locates files: app root = `APP_ROOT` or the nearest ancestor with
  `package.json`, skipping only the generated `.xmcp/adapter` (xmcp writes `{"type":"commonjs"}` into its `package.json`,
  which once sent the adapter graph to `.xmcp/adapter/src/...`; services whose singleton the main graph creates first hid
  it); groovy/public/snapshot/skills are used in place under `src/`; storage and cache default to `<appRoot>/storage`
  and `<appRoot>/cache.json` (`PETRIFLOW_STORAGE_DIR`, `PETRIFLOW_CACHE_FILE`) and are `path.resolve`d (as is
  `PACKAGE_BATCH_DIR` in `config.service.ts`). Do not use `__dirname` for assets.
- `xmcp.config.ts` keeps `libxmljs5` external and also externalizes `pino` and `semver`, so the process has one copy of
  each. `zod` stays bundled in the adapter because xmcp relies on its own copy.
- `xmcp-env.d.ts` is generated — do not edit. `dist/` is not cleaned by `tsc`; `rm -rf dist` after deleting or renaming
  sources.

## Two module graphs (read before touching shared state)

- The main process (`dist/ts`) and the xmcp adapter (`.xmcp/adapter`, which holds tools, resources and `src/middleware.ts`)
  are separate module graphs with their own copy of every service they import. State shared between them goes through
  `getSingleton(key, factory)` (`singleton-registry.service.ts`, on `globalThis[Symbol.for("netgrif.petriflow.ai.services")]`;
  use stable namespaced keys, no production reset): the version catalog, the logger, the Groovy pool, the request scope, the
  admin control plane and the metric instruments do.
- Therefore `instanceof` on classes from `validation-errors.ts` is false across graphs: use the name-based
  `isValidationUnavailableError()` and `isAbortError()`, and read `statusCode` / `retryAfterSeconds` duck-typed.
- Services and tools must not import `xmcp` (a dev dependency); the middleware (`src/middleware.ts`) is the only file that
  does, and it stays a thin call into `mcp-call.service.ts`.
- `config.service.ts` and `paths.ts` derive from the environment only, so each graph may hold its own copy.

## Configuration

- `src/ts/services/core/config.service.ts` is the only reader of the environment: a zod schema, `loadConfig(env)` (pure; throws
  one aggregated `Invalid configuration:` error, one ` - NAME message` line per problem) and the memoized `getConfig()`.
  Plain integers only, blank = unset, units `*_BYTES` / `*_MS`, `0` accepted only where it has a meaning (`*_PER_CLIENT`,
  `HTTP_CONNECTION_TIMEOUT_MS`, `HTTP_REQUEST_TIMEOUT_MS`, `MAX_REQUESTS_PER_SOCKET`, `SHUTDOWN_DELAY_MS`, ports). Every
  `*_MS` is `ms(min)`: at most 2147483647 (Node timers fire at once above it). `TRUST_PROXY` rejects `/0` ranges and zone
  ids (Fastify throws at boot or never matches).
  `PACKAGE_BATCH_STORE=auto` resolves to `valkey` only when `VALKEY_ADDRESSES` is set, otherwise `filesystem`, never
  `memory`. New settings go into the schema, its test (`test/services/config.service.test.ts`) and
  `docs/getting-started/configuration.md`, never into ad-hoc `process.env` reads.
- `ADMIN_TOKEN` (min 32 characters, blank = unset) is validated here; `summarizeConfig()` reports only `admin.tokenConfigured`.
- Exceptions that read the environment themselves: `feature-flags.service.ts` (`PETRIFLOW_DISABLED_RULES` / `_TOOLS`),
  the telemetry preload (`OTEL_*`, `DEPLOY_ENV`, via `telemetry-env.ts`), `logger.service.ts` (`HOSTNAME`), `paths.ts`.
- `summarizeConfig()` (everything except Valkey username and password, and `groovy.javaOpts`, replaced by `javaOptsLength`) is
  what `config.effective` logs. `services/config-warnings.ts` (`configWarnings`) yields startup warnings (`config.trust_proxy_off`,
  `config.public_request_timeout_off`) that `index.ts` logs.
- `src/ts/startup-guard.ts` is imported by `index.ts` right after the telemetry preload: invalid config → stderr is only the
  aggregated message, exit 1; unusable storage dir (`mkdir -p` + `W_OK`) → one `app.start_failed` JSON line with `code` and
  `storageDir`, exit 1. It exits inside module evaluation, so only entry points import it; a new entry point imports
  `./telemetry/telemetry` then `./startup-guard`.
- `GROOVY_JAVA_OPTS` has no default in config; `DEFAULT_JAVA_OPTS` in `action-validation.service.ts` is the default and
  `-Dgroovy.grape.enable=false` is always appended.

## HTTP layer (`src/ts/http/`)

- Two listeners: **public** (`PORT` 3000: `/mcp`, `/applications/*`, landing page, `/assets/*`; body limit 1 MiB) and
  **internal** (`INTERNAL_PORT` 9090: `/health`, `/ready`, `/metrics` when the Prometheus exporter exists, the admin API
  under `/admin/*` (see "Admin API" below), the sync routes only in REMOTE; body limit 4 KiB, request timeout 30 s).
  `/health`, `/ready`, `/metrics`, `/admin` are 404 on the public port.
  The internal app has an extension list, `internalRoutes` in `index.ts`.
- Startup order in `index.ts`: telemetry import first → `startup-guard` (config + storage dir) → one logger, `config.effective`
  and config warnings → build both apps → runtime init (snapshot or sync) → `warmUp()` in the background → public listen →
  internal listen (both through `http/listen.ts` `listenQuietly`, which swaps out the logger's `info` so Fastify's
  unstructured "Server listening" lines vanish; `app.start` carries the addresses) → `markStarted()`. `index.ts` only runs
  `main()` when it is the entry point (`require.main === module`); importing it starts nothing.
- `readiness.service.ts`: `/ready` checks `started`, `groovy` (warm-up done and `health().ready`), `accepting` (not
  draining) and, for the filesystem batch store only, `batches` (create + remove a probe file in `PACKAGE_BATCH_DIR`, cached
  10 s; events `batch.dir_unwritable` / `batch.dir_writable` on change). Valkey is deliberately not a check.
- `shutdown.ts`: SIGTERM/SIGINT → readiness 503 (`shutdown.draining`) → after `SHUTDOWN_DELAY_MS` stop accepting and drain,
  sweeping idle keep-alive connections every 250 ms (`shutdown.closing`) → bounded by `SHUTDOWN_GRACE_MS` (`shutdown.forced`,
  exit 1) → close services (Groovy pool, telemetry; capped at 2 s, `shutdown.close_services_timeout`) → exit 0. A second signal
  **during the delay** ends it and starts the drain (`shutdown.skip_delay`); a signal while draining forces exit 1;
  `shutdown.duplicate_signal` only after completion. `beginClose()` runs only from `draining`, so a fatal error during the
  delay cannot be revived by the timer. `uncaughtException` / `unhandledRejection` log fatal and exit 1.
- `request-id.ts`: `genReqId` trusts an incoming `X-Request-Id` only if it matches `[A-Za-z0-9._-]{1,128}`; the header is
  set on the raw response in `onRequest`.
- `security-headers.ts`: set on `reply.raw` in `onRequest` because the xmcp adapter hijacks its reply (so `onSend` and
  `setErrorHandler` never run for `/mcp`); `onSend` only adds CSP on HTML and the asset cache header. Do not touch
  `Access-Control-*` there: `/mcp` gets `Access-Control-Allow-Origin: *` from xmcp itself.
- `error-handler.ts`: 5xx → `{status:"error", error:"Internal error", requestId}` (stack only in the log, `http.error`),
  `retry-after` when the error carries `retryAfterSeconds`; 4xx keep their message.
- `server-options.ts`: timeouts from config, `http: {connectionsCheckingInterval: 1000}` (Node checks header/request
  timeouts only that often; default 30 s made slow-loris cut-offs late), `return503OnClosing`, `genReqId`; a numeric
  `TRUST_PROXY` is converted to a function because Fastify 5 fails closed on numbers (recorded `shortcut:` — trusts the peer
  unconditionally; a hop count above the real proxy count lets clients pick their IP).
- `access-log.ts`: one `http.request` line per non-probe request (route template, never the URL); 4xx on an unmatched route is
  `debug`; `onRequestAbort` logs `aborted:true` (and suppresses the later `onResponse` line); `registerClientErrorLog` is a
  second `clientError` listener (observes only; Fastify still answers) logging `http.client_error`, max 10/min, no bytes.
- `OPTIONS /mcp` is a 404 without CORS headers on purpose (xmcp sets `Access-Control-Allow-Origin: *` on actual responses only);
  documented in SECURITY.md. Do not add preflight handling without a decision.

## Admin console (`/admin/` on the internal listener)

- Static files in `src/admin-ui/` (`paths.adminUiDir`; **not** under `src/public`, which the public listener serves whole),
  served in place by `http/admin-ui.ts` (`@fastify/static`, dotfiles ignored) only when the admin API is registered; the image
  copies the folder. Stack: **Alpine.js CSP build** (`@alpinejs/csp`, vendored as `vendor/alpine.csp.min.js`, version and SHA-256
  pinned in `vendor/ALPINE.md` and in `test/admin-ui/static.test.ts`; never a CDN, never the standard build, which needs
  `'unsafe-eval'`) and **Tailwind CSS v4** (devDependencies `tailwindcss` + `@tailwindcss/cli`). `tailwind.css` -> `app.css` is
  generated by `pnpm build:ui` (part of `pnpm build`, so the Docker build stage produces it); `app.css` is gitignored and a
  console without it is unstyled, so run `pnpm build` after editing `index.html` or `tailwind.css`. Dark theme only. No bundler.
- The page lives at `/admin/`, next to the admin API (`/admin/info`, `/admin/status`, ...), and is outside the token guard by
  design. `registerAdminUi` registers **one route per file** (`@fastify/static` with `wildcard: false`, `tailwind.css` and `*.md`
  ignored, so there is no `/admin/*` catch-all) inside its own plugin context, and an `onRoute` hook there sets `config.adminUi`
  on every one of them (and on the `/admin` redirect). `admin-auth.ts` exempts a matched route only by that mark, never by its
  path; every other `/admin*` request is guarded, a path that matches no route included (so the token also hides which routes
  exist), encoded and absolute-form spellings too. `security-headers.ts` uses the same mark to give only the console's files the
  console policy, so the API's JSON keeps `no-store` and no CSP. Never add a wildcard route under `/admin` or a file in
  `src/admin-ui/` named like an API route (a duplicate route fails at startup). Tests: `test/http/admin-ui.test.ts`,
  `test/http/admin-auth.test.ts`.
- `registerSecurityHeaders(app, {adminUi: true})` adds the console policy (`default-src 'none'; script-src 'self'; style-src
  'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`) to the page and
  `no-cache` to everything it serves (a stale module next to a new one breaks the page); API responses keep `no-store`. Never add inline script/style/handlers or another origin; a test
  scans the files.
- `index.html` is the template and `lib/console.js` is the one Alpine component (`Alpine.data("adminConsole")`, registered by
  `app.js`): state, getters that prepare what the page shows, and the actions. Template rules (all enforced by
  `test/admin-ui/static.test.ts`): text only through `x-text` (never `x-html`/`x-init`), no `href`/`src`/`style`/`on*` bound to data,
  only the directives and bound attributes on the test's allow-list, handlers are single method calls, expressions stay within
  the CSP build (no property assignment, arrow functions, template literals), and every name used exists on the component.
  Never use `innerHTML` and friends. The token lives in `sessionStorage` only and goes out as a bearer header, never in a URL.
  `x-show` hides through `requestAnimationFrame`, which does not fire in some embedded/background panels: that is a test
  environment quirk, not a bug.
- The UI reads instances from `/admin/cluster`, decides read-only from `capabilities` (`/admin/info`), and shows the scope
  selector only with a shared control plane. Pure logic is in `lib/logic.js`, the component is plain JS and unit-tested in Node
  against a fake api (`test/admin-ui/console.test.ts`); a new view or action needs a test there. Details in
  `internal-docs/architecture.md`.

## Admin API (`/admin/*` on the internal listener)

- Design and phases: `admin-tooling-design.md` (API, control plane) and `admin-ui-design.md` (phase 3, built: see "Admin console" above). Without
  Valkey the control plane is `LocalControlPlane` (in memory) and `scope=cluster` answers 409 `cluster_scope_unavailable`; with
  `VALKEY_ADDRESSES` it is `ClusterControlPlane` (`cluster-control-plane.service.ts`), installed by `index.ts` with
  `setControlPlane`.
- Cluster control plane: two `LocalControlPlane`s inside, *local* (instance scope) and *shared* (a copy of the state stored in
  Valkey, replaced at every poll by `replace()`); every hot-path read (`isToolDisabled`, `isRuleDisabled`, `maintenance()`,
  `state()`) is the union of both and answers from memory, so Valkey never sits on a request path. `reduceState` /
  `parseDesiredState` (pure, in `admin-state.service.ts`) are the one set of rules for a patch, for the local state and for the
  state read back from Valkey (invalid -> ignored, `admin.state_rejected` once; a missing key -> state stays, a flush never
  lifts a kill switch). A poll (`ADMIN_POLL_INTERVAL_MS`) does: read state, commands, heartbeat; it never throws, logs an outage
  once (`admin.control_plane_error`/`_recovered`, error class only) and keeps the last state. Cluster writes
  (`cluster.updateCluster`) are compare-and-set on one JSON text with up to 10 jittered retries. Commands (`drain`, `resume`,
  `groovy_restart`; target `all` or an instance id) are `<seq>|<json>` members of a sorted set; an instance learns the head at
  its first poll and never runs older commands, and follows the head if it goes back (flush). The store is behind the
  `ClusterBackend` interface (`admin-valkey-backend.ts` + `admin-valkey-scripts.ts`; the connection is
  `valkey-connection.ts`, shared with the batch store); tests use `test/services/cluster-backend.fake.ts`. Keys:
  `<prefix>:{petriflow}:admin:{state,commands,cmdseq,instances,instance:<id>}`. Deadlines are absolute writer-clock times
  (recorded `shortcut:`). Instance id: `ADMIN_INSTANCE_ID` or the host name.
- Auth: `ADMIN_TOKEN` (config, at least 32 printable-ASCII characters without spaces, never in `summarizeConfig()`). Set:
  `registerAdminAuth` (an `onRequest` hook, registered before any route) guards **every** request for the admin API, reads
  included, and the mutating routes are registered. It decides from the matched route (`request.routeOptions.url`) **and** the
  raw and percent-decoded path: the router matches `/%61dmin/info` and an absolute-form target (`GET http://x/admin/…`), so
  classifying on the raw URL alone is a bypass (found in review, regression tests in `test/http/admin-auth.test.ts`). Unset: read routes only; the mutating routes do not exist (404, never "disabled"). Failed auth is logged through
  `allowLog` (10/min), counted, and has no lockout (recorded `shortcut:`). `POST /admin/petriflow/sync` keeps working
  unauthenticated without a token (REMOTE only), as it did before.
- Desired state is **tighten-only**: runtime flags add to the environment floor (`featureFlags`) and never re-enable what the
  environment disabled (409 `locked_by_environment`); the temporary log level may only be more verbose than `LOG_LEVEL`, always
  with a duration (1 min to 24 h) and reverts by itself (`admin-effects.ts`); maintenance has an optional deadline (1 s to 7 d).
  The plane validates shape and limits; the route validates names against `knownToolNames` and the rule list. Runtime state is
  in memory: a restart forgets it.
- Enforcement points read the plane synchronously (`getControlPlane()`): `observeMcpCall` (tool kill switch, outcome
  `disabled`, the tool is **not** hidden from `tools/list`), `ValidationService` (disabled rules, validation maintenance),
  `ActionValidationService.validate` (validation maintenance, at the entry only: a validation already running finishes, so the
  gate is not in `_request`), `limited()` in the packaging routes (packaging maintenance,
  reason `maintenance`, before a slot is taken; `DELETE` of a batch is not limited). `ValidationUnavailableError` from
  maintenance has the message `Validation is in maintenance; retry later` and `unavailableOutcome` maps it to `disabled`.
- Privacy: admin responses and logs never contain a batch id or a client key. `batch-fingerprint.ts` gives `batchRef(id)` (8 hex
  of SHA-256) and `clientRef(key)` (`c-` + 8 hex); `list()` on the stores returns raw entries only to the admin builders. Audit
  (`admin-audit.ts`) logs action, scope, outcome and a count, never names, refs, reasons or bodies.
- Errors from the plane are recognised by name (`isAdminStateError`), not `instanceof` (two module graphs). `/admin/info` shows
  `adminConfigView` (no host paths, no Valkey addresses or key prefix); the hash is over the full summary.
- The batch store is created lazily inside `registerApplicationPackageRoutes`; admin reaches it through
  `packaging-handle.service.ts` (the routes publish `{getStore, peekStore}`): polled `/admin/status` uses `peekStore` (never
  starts a store), `/admin/batches` and the mutating batch routes use `getStore`. `PackageBatchStore.list()` exists in all three stores and the
  Valkey `list` script; the contract test covers it.
- `ActionValidationService.restartDaemons()` recycles daemons without failing a job (idle: now; busy: after its job) and is not a
  fault (no failure count, no `groovy.daemon.restarts`).
- Routes: `scope=cluster` goes through `apply()`/`command()` in `admin.route.ts`; a `ClusterUnavailableError` (matched by name)
  is 503 `cluster_unavailable`; `?instance=` needs scope cluster and an id of `[A-Za-z0-9._-]{1,128}`. `/admin/cluster` lists the
  registry plus this instance's fresh summary, and degrades to this instance when Valkey is down.
- Tests: `test/routes/admin-helpers.ts` builds the internal app with fakes (`cluster: {backend}` for a cluster plane over the
  in-memory backend); `test/services/admin-valkey-backend.test.ts` and `test/integration/admin-cluster.integration.test.ts` need a
  real Valkey and are guarded by `VALKEY_ADDRESSES` like the batch store tests; `test/integration/admin.integration.test.ts` runs the
  built server (kill switch across the adapter graph, maintenance, drain, restart, log level, batches).

## Groovy validation

- `action-validation.service.ts` is a pool of `GROOVY_POOL_SIZE` daemons started lazily or by `warmUp()`; command
  `nice -n 10 groovy Validator.groovy` (plain `groovy` when `nice` is missing); environment is the allow-list `PATH HOME
  JAVA_HOME GROOVY_HOME LANG LC_ALL TMPDIR` plus `JAVA_OPTS`. A daemon prints `{"ready":true}` before the job timer starts.
- Dispatch to the least-loaded daemon, FIFO per daemon; `GROOVY_MAX_QUEUE` counts waiting + running jobs; the `package`
  source may use at most `maxQueue − max(1, 20 %)`; over a cap or on timeout, daemon exit, invalid output or start failure
  the caller gets `ValidationUnavailableError` (503, `retryAfterSeconds` 5). A timeout (SIGTERM, SIGKILL after 2 s) replaces
  only that daemon and fails only its **running** job; waiting jobs are re-dispatched to the least-loaded slot once
  (`MAX_REQUEUES = 1`, then 503). A slot that never became ready counts `failures++` and restarts in the background after
  `min(1 s · 2^(failures−1), 30 s)` (`groovy.daemon.restart_scheduled`; a request that arrives sooner starts it at once).
  `health()` → `{ready, daemons, healthyDaemons, queueLength}`: `ready = healthyDaemons ≥ 1 || some slot has < 3 consecutive
  failed starts` (a warm-up ending with no daemon raises every slot to 3); `close()` is a latch (later requests reject,
  `warmUp()` returns, timers cleared); `inflight()` feeds a metric.
- Abort: a queued job whose `signal` aborts is dropped (`AbortError`); a running job finishes. MCP tools get the signal from
  `currentSignal()` (request scope).
- Input budgets live in `rules/action-validation.rule.ts` (`GROOVY_MAX_ACTION_CHARS`, `_ACTIONS_PER_DOCUMENT`,
  `_REQUEST_CHARS` through `GroovyBudget`), and the tool schemas cap `definition` (`GROOVY_MAX_ACTION_CHARS`) and `xml` (1 MiB);
  violations are error issues naming the variable; busy/timeout is a tool error result `validator busy/unavailable, retry
  later` (`unavailableToolResult()`). An action is compiled with only the functions it can reach (identifier match,
  transitively, original order) and each compile is charged `body + injected chars` to the document and request budgets (the
  64 KiB limit is on the body). `groovy-nesting.ts` `exceedsNesting` (limit 128) runs in the rule and as the backstop in
  `ActionValidationService._request`: deeper code is an ordinary `compile` issue and never reaches a daemon.
- `Validator.groovy` parses the wrapped source without running transformations and rejects every annotation (compile-time
  code execution through `@ASTTest` or `@Grab`; only the exact wrapper `@CompileStatic(extensions=["DynamicTypeCheckingExtension"])`
  on class `ActionScript` is exempt) and calls named `macro`, `buildFromCode`, `buildFromString`, `buildFromSpec`, `GQ`, `GQL`
  (deliberately broad: any receiver); Grape is off, JVM caps are on. The minimal-classpath idea (delete the
  `groovy-macro*`, `astbuilder`, `contracts`, `ginq` jars) was tested and **not applied**: the daemon runs without them, but CI
  and `setup-groovy` test against the full distribution, so the image would ship a classpath no security test ran against, and
  GQ/macro users get a name-guard message rather than a confusing compile error. Apply it in the image and the action together.
  `test/services/action-validation.groovy.test.ts`, `.groovy.corpus.test.ts` (corpus + seeded fuzz) and `.groovy.guard.test.ts`
  run the real daemon (skipped without Groovy; CI asserts they ran). Re-run them on every Groovy bump (green on 5.0.5 and 5.1.0).
  Field-reference regexes start with a lookbehind so they stay linear; keep it.
- `src/groovy/lib/ActionDelegate.groovy` is generated from `netgrif/application-engine` (pinned `NAE_REF` in
  `src/groovy/tools/generate-delegate.groovy`, currently `v7.1.0`); never edit it by hand. Regenerate with
  `groovy src/groovy/tools/generate-delegate.groovy`, or `--source <file>` for a local NAE checkout and `--check` to
  detect drift. Stub classes get explicit no-arg and `Object... args` constructors from the generator, and
  `Validator.groovy` normalizes fully-qualified `com.netgrif.application.engine…` references to the stub simple name;
  keep both when regenerating.

## Application packaging

- `routes/application-package.route.ts`: `/applications/package` (one-shot) and `/applications/package/batches*`. Limits come
  from `getPackageLimits()` (= `getConfig().packaging`); `PACKAGE_LIMITS` is gone. `@fastify/multipart` buffers parts; the
  number of requests in flight is capped per instance (`PACKAGE_MAX_CONCURRENT_UPLOADS`, 503) and per client
  (`PACKAGE_MAX_UPLOADS_PER_CLIENT`, 429; key = `clientKeyOf(request.ip)` from `services/client-key.ts`: IPv4, IPv4-mapped IPv6
  as IPv4, other IPv6 as `/64`; `TRUST_PROXY` matters). `limited()` keeps the slots until `finish`/`close` of `reply.raw`, with
  a wall-clock write deadline `PACKAGE_RESPONSE_TIMEOUT_MS` (destroy the socket, `package.response_timeout`). The multipart
  read has a deadline (`PACKAGE_REQUEST_TIMEOUT_MS`, 408 + `Connection: close`); a client disconnect aborts the read, frees the
  slot and aborts queued Groovy jobs; malformed multipart is a 400. `PACKAGE_MAX_PROCESSES` is enforced one-shot (413), on
  manifest-declared ids (`parseManifestXml(content, maxProcesses)`, 413) and per batch. `complete` checks
  `content.processes.length === batch.processCount` (503 + `batch.content_mismatch`, batch kept) and builds the ZIP in
  memory (not flat; streaming it is a later step). Manifest metadata fields with XML-1.0-illegal characters are a 400.
- All untrusted XML (`validate_process`, manifest and process uploads) goes through `xml-guard.ts` (`assertSafeXml` /
  `parseXmlSafely`; `PARSE_XML_OPTIONS` = no entities, no DTD load, no network): rejects any `<!DOCTYPE`, a start tag with more
  than 256 attributes (libxml2 is quadratic there and parses synchronously), UTF-16/32 and non-UTF-8-compatible `encoding=`.
  `isXmlGuardError` → `rule:"xml"` issue in validation, 400 in packaging. No worker-thread parse: an unknown quadratic path
  would still block the loop (upgrade path: parse in a `worker_thread` with a deadline). `validate_process` returns at most
  200 issues (+ one "N more issues omitted").
- Errors are `PackageError(message, status, retryAfterSeconds?, reason?)`; `sendError` logs `package.rejected` with a closed
  `reason` set and counts the metric. A validator that cannot answer is 503, never "invalid".
- Batch id from the URL is validated with `isValidBatchId` (strict lowercase UUID `8-4-4-4-12`) in the route (404 before any
  store call) and again inside the filesystem store. The id is a bearer capability: never log it (also not through an `err` of a
  disk/Valkey failure), label a metric with it or put it in a span. The stored client key (IPv4 or IPv6 `/64`) lives in
  `meta.json` / the Valkey `client` field for the batch lifetime and is never logged.
- Per-batch Groovy budget is a route-local map (per instance), pruned by the sweep timer and on complete/delete.
- CORS only for `CORS_PACKAGING_ORIGINS` (exact origins; `OPTIONS` 204); otherwise no `Access-Control-*` headers.
- Ingress work, not server work (documented): rate limiting of batch creation and of requests with unknown valid-looking ids
  (one store round trip each; `DELETE` is outside the upload limits). Case-colliding process ids (`app/Foo`, `app/foo`) are two
  processes in memory/Valkey and on a case-sensitive directory, a 409 on a case-insensitive one.
- `app-packaging.service.ts` parses manifest/process XML and builds the ZIP with `fflate`'s streaming `Zip`, one megabyte at a
  time with a turn for the event loop (a one-shot `zipSync` blocks every request for over a second). Processes are written
  under `processes/<appId>/<processId>.xml`; plain or mismatched ids are rejected. `process-identifier.ts` is the shared parser.

### Batch stores

- `package-batch.service.ts`: the async `PackageBatchStore` interface (`create`, `get`, `touch`, `refresh`, `addProcesses`,
  `read`, `delete`, `sweep`, `stats`, `close`), `PackageBatchLimits`, shared helpers, `MemoryBatchStore` (explicit opt-in) and
  `FailureLog(failedEvent, recoveredEvent)` (log a failure when it starts or its cause changes, once on recovery; never per
  request, scrape or sweep tick).
  `package-batch-factory.ts`: `createBatchStore(config, limits)`; the store is built on the first batch request and a failed
  build is retried by the next one (503 meanwhile). Valkey is imported with `await import("./package-batch-valkey.service.js")`
  so `@valkey/valkey-glide` (native) is never loaded without Valkey; keep that file name and the `.js`.
- `package-batch-filesystem.service.ts`: `<PACKAGE_BATCH_DIR>/<uuid>/{meta.json,manifest.xml,processes/<id>.xml}`, dirs 0700,
  files 0600, duplicate detection with write-temp + `link()` (atomic EEXIST; the temp file is always unlinked, also after a
  failed write), idle TTL = `meta.json` mtime, absolute lifetime = `createdAt`. Every global check (batch count, per-client
  quota, retained bytes) runs under one store-wide `CAPACITY_LOCK` together with its write: exact in one process, soft by up to
  one in-flight request per instance on a shared dir. Scans skip vanished entries; ENOENT maps to 404 only for id-based lookups;
  every other disk error is 503 + `Retry-After: 5` + event `batch.store_error` with `{code, syscall}` only (no `err`, no path).
  Needs hard links.
- `package-batch-valkey.service.ts` + `package-batch-valkey-scripts.ts`: keys `<VALKEY_KEY_PREFIX>:{petriflow}:batches`
  (sorted set, score = expiry), `…:batch:<id>` and `…:batch:<id>:p` (hashes). One Lua script per operation, atomic, time from
  server `TIME`; usage (open batches, retained bytes, per-client) is derived from live batches, no counters. Hash TTL = expiry
  + 60 s is only a garbage backstop. Standalone and cluster clients (`VALKEY_MODE`); no Sentinel. Failures → 503 and event
  `package_batch_store_error` with `{errorClass}` only; Valkey down must never affect `/mcp`, one-shot packaging or `/ready`.
  Two connections: `client` (`VALKEY_REQUEST_TIMEOUT_MS`) for small commands, `payloadClient` (max of that and
  `VALKEY_PAYLOAD_TIMEOUT_MS`; the same object when already ≥) for `add`, `create` with a manifest, `read` and the per-process
  `hget`. A `TimeoutError` on `add`/`create` is settled by reading the batch on the same connection (applied → success,
  gone → 404, else 503; `package_batch_timeout_settled`); a timed-out create that ran later leaves one orphan batch until its idle TTL.
- `test/services/package-batch-store.contract.ts` (`describePackageBatchStoreContract`) runs against memory, filesystem and
  Valkey; a new or changed store must pass it. Valkey caller passes `{fakeClock: false}`.

## Logging

- Use `getLogger()` from `services/logger.service`; never `console.log`. There is one pino instance: `createLogger()` builds
  it (fields `service.name`, `service.version`, `deployment.environment`, `host.name`, `pid`; ISO time; text level;
  redaction of `authorization`, `cookie`, `x-api-key`, `set-cookie` at **exact** paths — `req.headers`, `res.headers`, `headers`,
  `busboyOptions.headers`; wildcard paths made every line ~4x slower, so a plugin that logs headers under another key needs a
  path added), it is passed to both Fastify apps as `loggerInstance`, and `getLogger()` returns it from either module graph.
  Do not pass a logger config object to Fastify. `allowLog(key, limit, windowMs)` is the shared per-key log limiter (closed key
  set, ≤ 256 keys).
- Every structured line has an `event` name (taxonomy in `docs/operations/observability.md`; add new events there). Request
  scoped lines carry `reqId`. Privacy rules (tested in `test/logging/privacy.test.ts`): never log request bodies, XML, action
  code, uploaded content, file names, form fields, query strings, raw URLs or batch ids; clip daemon stderr to 500 chars; stack
  traces for 5xx only.
- `services/request-scope.service.ts` (AsyncLocalStorage shared through `getSingleton`): `{reqId, signal, outcome}`;
  `public-server.ts` wraps the `/mcp` handler in `runInScope({reqId})`; the middleware adds the MCP abort signal.
- `src/middleware.ts` is the xmcp `mcp` middleware, compiled into the adapter graph; it delegates to
  `services/mcp-call.service.ts` (`observeMcpCall`): span, `mcp.tool.*` metrics, `mcp.call` log. xmcp answers schema-invalid
  calls and unknown tools before the middleware, so those have no `mcp.call`. Tool names are only logged/labelled when they
  are in `knownToolNames`. Non-ok `mcp.call` lines are limited to 10 per outcome per 10 s (`suppressed` on the next); the
  `x-request-id` fallback uses the same `[A-Za-z0-9._-]{1,128}` pattern as `request-id.ts` (duplicated, keep in sync).

## Telemetry (`src/ts/telemetry/`)

- `telemetry.ts` is loaded by `NODE_OPTIONS=--require /app/dist/ts/telemetry/telemetry.js` (set in the Dockerfile; a runtime
  `NODE_OPTIONS` replaces it) and imported first by `index.ts`. It starts the OpenTelemetry `NodeSDK` only when `OTEL_*` asks
  for an exporter (`telemetry-env.ts`); every SDK `require` is inside that branch so nothing is loaded otherwise (tested).
  Instrumentations: http, `@fastify/otel` (hooks and handler spans off), pino (adds `trace_id`/`span_id`), undici. A failing
  setup logs to stderr and the service continues. Logs signal is forced to `none`; metrics over OTLP are HTTP/JSON only.
  Privacy defaults set there: `OTEL_PROPAGATORS ??= "none"` (a caller's `traceparent` can force sampling; opt in with
  `tracecontext`), `OTEL_NODE_RESOURCE_DETECTORS ??= "serviceinstance,env"`, span `url.path` = route template or `unmatched`,
  client attributes (`url.query`, `server.address`, `client.address`, `user_agent.original`, …) blanked on the HTTP span.
  `telemetry/diag.ts` (`installDiagLogger`) routes SDK diagnostics to `telemetry.diag` (rate limited, clipped; not installed
  when `OTEL_LOG_LEVEL` is set).
- `metrics.ts`: instruments are created on first use (the metrics API has no proxy meter) and cached through `getSingleton`;
  observable gauges are registered once from `index.ts` (`registerObservableMetrics`; the event-loop histogram is created at the
  first collection and read at most every 5 s, so a process without a reader never runs it). Label values come from closed sets
  (tool names from `knownToolNames`, outcomes, reasons, `source`); never user input. `tracing.ts`: `withSpan`, `startSpan`.
  `handle.ts` holds the SDK shutdown and the Prometheus exporter; `prometheus-route.ts` serves `/metrics` on the internal app
  (`OTEL_METRICS_EXPORTER` containing `prometheus`).
- Do not import `xmcp` in services; do not create instruments at import time.

## Tool authoring

Each `src/ts/tools/*.tool.ts` exports `schema` (zod inputs), optional `outputSchema`, `metadata`, and a `default` async
function.

- Tools with an `outputSchema` must return `{ structuredContent: { ... } }` (see `list_actions.tool.ts`,
  `list_examples.tool.ts`). Tools returning plain text return the string directly (see `get_schema.tool.ts`).
- `metadata` comes from `readOnlyTool(name, title, description)` (`services/core/tool-metadata.ts`): it sets
  `annotations` (plural, the only key xmcp reads; another key is dropped silently and the tool is published without
  hints). Its return type is declared so a misspelled key fails `tsc`; `petriflow-singleton.integration.test.ts` checks
  the hints in the real `tools/list`.
- Inputs that reach expensive work get a zod `.max()` (see the validators). Validator tools catch
  `isValidationUnavailableError` and return `unavailableToolResult()`.

## Versioning

- `release-sync.service.ts` fetches paginated GitHub release metadata for `petriflow/petriflow`, caches the version list and
  latest stable version, and synchronizes missing published releases. Release assets are named `petriflow-vX.Y.Z.zip`; the
  archive root contains `petriflow.schema.xsd`, `overview.md`, `actions-definitions.json`, `elements/`, `examples/` and may
  contain `components-definitions.json`.
- `components-definitions.json` (keyed by definition id) is hand-written from `netgrif/components` v7.1.0 and currently
  maintained only in `src/petriflow/snapshot/`. Each definition requires non-empty `names` and `fieldTypes` string arrays,
  non-empty `description` and `whenToUse` strings, and optional `params` (non-empty `name`, `type`, `description`, boolean
  `required`), `examples` (string array), boolean `deprecated`. Optional in release archives (`validateComponentsDefinitions`
  checks it when present); without it `list_components` returns an empty list and `get_component` reports "components are not
  available for version".
- `PETRIFLOW_MODE` defaults to `LOCAL`; REMOTE is opt-in and single-instance. Synchronization runs before listening in REMOTE.
  `POST /admin/petriflow/sync` is registered on the internal app only in REMOTE (LOCAL: 404). Deployment infrastructure keeps
  the internal port private.
- `storage.service.ts` persists release files under `paths.storageDir`; a version becomes available only after a complete
  atomic install. REMOTE installs are immutable; the LOCAL snapshot is the exception:
  `installVersionFromDirectory(..., {replace: true})` swaps a stored copy of the same version when its content differs (the `.complete` marker carries a SHA-256 of the files; identical content is left alone, and losing the install race to another process with the same content is not an error). `getVersionFilePath` is the only
  path-safety check for release files; do not duplicate it.
- `cache.service.ts` is only for cache data (version metadata, used by REMOTE); writes go through a temporary file and a
  rename; a damaged file is ignored (`cache.unreadable`). Release files belong in `storage.service.ts`.
- Tools and resources resolve `"latest"` through the active version catalog. In LOCAL, `src/petriflow/snapshot/` is read in
  place (`paths.snapshotDir`) and startup installs only that version; do not add an implicit fallback — REMOTE never
  substitutes the bundle.

## Services (the rest)

- `petriflow-runtime.service.ts` chooses snapshot install or synchronization; `petriflow-version.service.ts` is the catalog;
  `petriflow-data.service.ts` holds the shared readers for schema, overview, elements, actions, components and examples (tools,
  resources and validation use it, never files directly); `version-completions.service.ts` gives resource-template completion
  from the active catalog (no GitHub fetch).
- `validation.service.ts`: `ValidationService` singleton; `validate(xml, version, {appId, source, signal, budget})` runs
  XML guard + well-formedness → XSD (`libxmljs5`, explicit `PARSE_XML_OPTIONS` for instance and schema) → rules and rethrows
  `ValidationUnavailableError` / `AbortError` from rules; it caps the answer at 200 issues (`valid` is decided before the cap)
  and emits `validation.completed`, the `validation.run` span and the duration metric.
- Small modules added by the hardening release: `xml-guard.ts`, `groovy-nesting.ts`, `client-key.ts`, `config-warnings.ts`,
  `startup-guard.ts`, `http/listen.ts`, `telemetry/diag.ts` (each described where it is used above).
- `app-manifest.service.ts`: pure `manifest.xml` generator; ids must be `<appId>/<processId>`; optional NAE fields (`imports`,
  `dependencies`, `assets`, `app_meta`) are not generated.
- `feature-flags.service.ts`: `PETRIFLOW_DISABLED_RULES` / `_TOOLS`; every tool's `metadata` must use `withToolFeatureFlag(...)`,
  and a new or renamed tool must be added to `knownToolNames` (also the allow-list of metric/log tool names).

## MCP Resources

- Resources are auto-discovered from `src/ts/resources/`; route groups in parentheses set the URI scheme and `[param]`
  segments create templates. Petriflow resources are grouped under `(petriflow)/versions/`. Every dynamic resource handler
  must export a default handler and, for a `{version}` parameter, `complete` from the shared version-completion service.
- Resources and tools call the same Petriflow data service. Structured payloads are JSON text resources.
- A resource handler returns `textResource(uri, metadata, text)` (`services/mcp/resource-content.ts`), never a plain string:
  xmcp turns a string into `{uri, text}` and drops the metadata `mimeType`. `uri` is rebuilt from the handler's
  parameters (xmcp passes them undecoded, so it equals the requested URI). `petriflow-singleton.integration.test.ts`
  reads every resource and checks `uri` and `mimeType`.
- `template.instructions` in `xmcp.config.ts` is sent to every client at `initialize`: keep it short, vendor-neutral and
  naming only tools in `knownToolNames` (the same integration test checks the names).
- `(petriflow)/modeling-principles.ts` is the one static resource besides `versions` (`petriflow://modeling-principles`,
  version-independent); it and the tool `get_modeling_principles` read the text through `modeling-principles.service.ts`.

## Skills (`src/skills/`)

- xmcp 1.14 loads `src/skills/` by default (`paths.skills` is not set in `xmcp.config.ts`) and compiles every file into the
  adapter: each becomes a `skill://<name>/<path>` resource, listed by `skills/list` / `skills/get` (MCP Skills extension).
  `xmcp build` fails when a folder name differs from the frontmatter `name`, `description` is empty or over 1024
  characters, or a file is not addressable. Keep `<` and `>` out of the frontmatter.
- Skills: `create-process` (with `references/modeling-principles.md`), `create-action`, `verify-process`. They came from
  `netgrif/ai-code` and were adapted: served to anonymous clients, so they must not rely on a local NAE, `engine-mcp`,
  another project's `AGENTS.md` or deployment. They name only tools in `knownToolNames`, only skills in `src/skills/`, and
  `validate_process`'s `appId`. Their method (principles, architecture gate, validation as definition of done, the
  `processes/<app_name>/` conventions) is the point; change it only on request.
- `create-process/references/modeling-principles.md` is the single source of the modeling principles: the skill serves it
  as `skill://…`, `get_modeling_principles` and `petriflow://modeling-principles` read it at runtime through
  `paths.skillsDir`, so the image copies `src/skills`. It stands alone (tested in `modeling-principles.service.test.ts`: no
  reference to a skill): it carries a short version of the "Indexed fields" and "Global roles" rules, whose full version
  with the skill's working steps stays in `create-process/SKILL.md`; change both together.
- `test/skills/skill-lint.ts` (`lintSkills(dir, toolNames, {allowedNames})`) checks the frontmatter rules (description a
  single-line plain scalar), every tool-like and skill-like name in the whole text, `references/…` files (code spans and
  links) and NAE/other-project words; `skills.test.ts` runs it on `src/skills`, `skill-lint.test.ts` proves each check on
  hostile fixtures. A backticked XML id that looks like a tool (`validate_order`) goes into `allowedNames`. `test/integration/petriflow-singleton.integration.test.ts` checks the tool,
  the resource and `skills/list` through the built adapter.

- A skill's rules are defaults the user can change: a later instruction of the user always wins (Anthropic Software
  Directory Policy; a plugin version with "rules no request overrides" wording was sent back by the review). Say once what
  a default protects, then follow the user. The lint (`OUTRANKS_THE_USER` in `test/skills/skill-lint.ts`) rejects the
  wording that ranks a skill above the user; a skill also must not claim to own or override another workflow.
- Every `SKILL.md` has a `## Without a workspace` section (enforced by the lint's `requiredSections`): the skills must work
  in a client without files (claude.ai chat). Keep that text vendor-neutral (no product names): the same skills go to
  other vendors' plugins.

## Claude plugin (`plugins/claude/`, `.claude-plugin/marketplace.json`)

- The repository is a marketplace (`petriflow`) with one plugin (`petriflow`, relative source `./plugins/claude`) for
  Claude Code and claude.ai/Cowork, prepared for Anthropic's plugin directory (submitted as plugin path `plugins/claude`,
  tracking `main`). `main` is production, so everything follows `main`; there is no release branch.
- `.mcp.json`: only `petriflow-mcp` → `https://ai.petriflow.org/mcp`, `type: "http"`, no headers, no `${user_config}` (chat
  ignores such URLs). Self-hosters connect their server directly; the plugin is for the public server only. The key is
  `petriflow-mcp` on purpose: it matches the directory connector "Petriflow MCP" (same URL, so a user with both sees one
  set of tools) and differs from the plugin's own name `petriflow`. It also names the plugin's `evals/mocks/<server>/`
  folder and the Claude Code tool prefix `mcp__plugin_petriflow_petriflow-mcp__`.
- `plugins/claude/skills/` is **generated** from `src/skills` by `pnpm sync:skills` (`scripts/sync-skills.mjs`, `TARGETS`
  lists one directory per vendor plugin; add future vendors there). Never edit the copy; after any change in `src/skills`
  run the sync. `test/scripts/claude-plugin.test.ts` fails on drift.
- `plugin.json` `version` = `package.json` version (bumped with the chart in the release commit, tested). No component
  paths in `plugin.json` (default locations only), no `version` in the marketplace entry.
- Directory constraints (tested): regular files only (no symlinks, no submodules), no top-level `bin/` (claude.ai refuses
  the plugin), ≤ 512 files, non-image files < 256 KiB, README ≥ 40 words outside code blocks.
- The directory's automated review rejects text it cannot accept by itself, and it matches words: install steps and `/plugin`
  commands, shell commands (`git hash-object`), downloads, package managers, variables and placeholders (`$NAME`, `${…}`),
  names of settings or agent files, hook names, `--options`, character codes (`&#39;`), address-like code (`window.top`),
  steps that start another agent (a subagent), links that are not plain `[text](target)`. Web addresses are allowed only in
  `README.md`, `.mcp.json` and the link fields of `plugin.json` (elsewhere they can stop an update once the plugin is live).
  Skills ship in the plugin, so `REJECTED_BY_REVIEW` in `test/skills/skill-lint.ts` checks them at the source and
  `claude-plugin.test.ts` checks the whole plugin folder. The plugin README is about the plugin inside Claude (no install
  steps, no self-hosting section): setup steps and self-hosting guidance live in `docs/` and on the landing page.
- `homepage` = `https://ai.petriflow.org/#claude-plugin` and `privacyPolicyUrl` = `https://ai.petriflow.org/#privacy`:
  sections of the landing page `src/public/index.html` (the test checks the ids exist). That page is served by every
  deployment, so the plugin and privacy sections say they are about the public server. The data facts (operator
  NETGRIF, s.r.o., Lithuania/Time4VPS, 30-day logs with client IP, nothing stored but expiring packaging batches, no
  third parties) are given by the operator and appear in both the README "Data and privacy" and the landing page
  `#privacy` (tested): change them only with the operator, in both places, and keep them true when logging or storage
  changes.
- Icon: `.claude-plugin/icon.png`. The directory takes the icon only the first time the plugin is saved in the developer
  portal; a later change does not update the listing.
- With the `claude` CLI installed the test also runs `claude plugin validate` (`--strict` on plugin and marketplace,
  `--profile directory` on the plugin); CI has no CLI and skips those.

## Validation rules

- Semantic rules live in `src/ts/services/validation/rules/*.rule.ts`, each exporting a `ValidationRule`
  (`{ name, description, validate(doc, ctx) }`); register them in `rules/index.ts`. `index.ts` registers only rules enabled by
  the feature-flag service; XML parsing and XSD validation are not feature-flagged.
- `rules/helpers.ts` has shared DOM/XPath helpers (`childText`, `findRootChildren`, `isJavaIdentifier`,
  `JAVA_RESERVED_WORDS`, `GROOVY_RESERVED_WORDS`, `parseInteger`).
- `ValidationContext` carries optional `appId`, `source`, `signal`, `budget`, `stats`; `valid-process-identifier` allows a plain
  root id without `appId` and requires `<appId>/<processId>` with it.
- `validate` receives a libxmljs5 `Document` and may return a `Promise`; `action-validation.rule.ts` is async.

## Native module: libxmljs5 (non-obvious)

- XML/XSD validation uses `libxmljs5`, a **native addon**; it must NOT be bundled (`xmcp.config.ts` externals;
  `allowBuilds.libxmljs5 = true` in `pnpm-workspace.yaml`; build needs `python3 make g++ libxml2-dev`, see the `Dockerfile`
  build stage). The `.node` binary is loaded via `require("libxmljs5")`, so the runtime image keeps `node_modules`.

## Docker and CI

- Build: bootstraps pnpm from the standalone installer using `package.json`'s `packageManager`; keep `--frozen-lockfile` and copy
  `pnpm-workspace.yaml` before install. Builder and runtime share `node:26-alpine` so `libxmljs5` matches the ABI.
- **Groovy pin:** `ARG GROOVY_VERSION=` and `ARG GROOVY_SHA256=` stay at the start of their lines; the composite action
  `.github/actions/setup-groovy` parses them so CI tests against the image's Groovy. Update version and checksum together.
- Runtime contract (comment block in the `Dockerfile`, doc in `docs/operations/deployment-contract.md`): uid:gid `1000:1000`
  numeric, PID 1 `/sbin/tini --`, `CMD node --enable-source-maps dist/ts/index.js`, `STOPSIGNAL SIGTERM`, `EXPOSE 3000 9090`,
  `HOST=0.0.0.0`, `INTERNAL_HOST=0.0.0.0`, `PACKAGE_BATCH_DIR=/app/batches`, `PETRIFLOW_CACHE_FILE=/app/storage/cache.json`,
  `NODE_OPTIONS=--require /app/dist/ts/telemetry/telemetry.js`, `JAVA_HOME=/usr/lib/jvm/default-jvm`. Layout `/app/{package.json,
  node_modules (production only),.xmcp,dist,src/groovy,src/public,src/admin-ui,src/petriflow,src/skills}`; everything resolves through `paths.ts`, so
  the working directory does not matter. No build tools in the runtime stage: the JVM is a **JRE only**
  (`openjdk21-jre-headless`; the Groovy launcher deduces `JAVA_HOME` from `javac`, so the `ENV` is mandatory and `JAVA_HOME` stays
  on the daemon allow-list). Code is **root-owned** (no `--chown`); only `/app/storage` and `/app/batches` belong to 1000.
  `server-config.service.ts` no longer exists (config is `config.service.ts` only).
- Writable paths (verified with `scripts/conformance.sh` under `--read-only`): `/app/storage` mandatory (also a `VOLUME`, which
  is writable even with `--read-only`), `/app/batches` for the filesystem batch store (readiness fails otherwise), `/tmp` and
  `$HOME` optional (JVM runs with `-XX:-UsePerfData`), `cache.json` only in REMOTE.
- `apk add` resolves packages from Alpine repositories at build time; for byte-for-byte reproducibility also pin/snapshot OS
  packages and update them regularly.
- `.github/workflows/ci.yml` (PRs and `main`): setup-groovy, install, build, typecheck, `pnpm test --exclude "test/abuse/**"` with
  `PETRIFLOW_TEST_SERVER_PATH` and `VALKEY_ADDRESSES` (Valkey service container) and a JSON report, then
  `scripts/ci-assert-no-skips.mjs`. `release.yml` validates `vX.Y.Z` tags against `package.json`, repeats those steps, builds the
  image, smoke-tests it on the internal port (`/ready` on 9090), publishes to Docker Hub and creates the GitHub Release
  (needs `DOCKERHUB_IMAGE`, `DOCKERHUB_USERNAME`, `DOCKERHUB_TOKEN`); the bundle README takes the Groovy version from the
  Dockerfile (`sed` on `ARG GROOVY_VERSION=`).
  Known and unchanged: actions pinned by tag not SHA, floating `node:26-alpine`, single `linux/amd64`, no image digest recorded,
  `conformance.sh` not run in CI.
- `scripts/`: `conformance.sh <image>` (container contract, three containers incl. a writable-root one that proves file
  permissions: code not writable by uid 1000, no `javac`), `load.mjs`, `capacity.mjs`, `ci-assert-no-skips.mjs`, `lib.mjs`.

## Helm chart (`charts/petriflow-mcp-chart/`)

- Generic chart for the image, published by `release.yml` as `oci://registry-1.docker.io/<namespace>/petriflow-mcp-chart`
  under the project version (`Chart.yaml` `version` = `appVersion` = `package.json` version; a test enforces it, bump all
  three together). It is named
  `-chart` on purpose: `helm push` names the repository after the chart, and `petriflow-mcp` would overwrite image tags.
  Kubernetes objects are still `petriflow-mcp` (the helper uses a constant, not `.Chart.Name`). Helm 3.8+ compatible; no
  Helm 4-only features.
- No environment data in `values.yaml` or `templates/` (hosts, CIDRs, storage classes, cluster names): a test scans for it.
  The chart holds no user-supplied secret; the one secret it creates is the generated bundled Valkey password.
- Tests: `test/scripts/helm-chart.test.ts`, **offline** (`helm lint` / `helm template` only: no cluster, no registry, no
  `--validate`, no `lookup` dependence). `helm` in the guarded list of `scripts/ci-assert-no-skips.mjs` makes CI fail when the
  binary is missing. A new value goes into `values.yaml`, a test and the Kubernetes section of `docs/operations/deployment.md`.
- The Service publishes port 3000 only; 9090 is pod-only (probes, PodMonitor). Never add it to a Service or Ingress.
- Valkey: `valkey.mode` is `none` / `external` / `bundled`. In the two Valkey modes the chart owns `VALKEY_ADDRESSES`,
  `VALKEY_MODE`, `VALKEY_TLS`, `VALKEY_USERNAME`, `VALKEY_PASSWORD` and fails the render when `env` sets them. The bundled
  Valkey Service is `ClusterIP` with no value to change that; it has no persistence and no HA (`external` is for that).
- The bundled password is generated with `lookup` and kept (`helm.sh/resource-policy: keep`). `lookup` is empty in
  `helm template` and under Argo CD, so the Application needs `ignoreDifferences` on that Secret's `/data` plus
  `RespectIgnoreDifferences=true` (documented). Do not put checksum annotations on pod templates: a random value would
  restart pods on every render.
- Selectors include `app.kubernetes.io/component` (`server` / `valkey`); the two workloads share name and instance.

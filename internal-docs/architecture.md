# Architecture

One Node process with **two Fastify listeners**. xmcp discovers tools and resources from the filesystem and mounts them on
an adapter; services hold the domain logic and are shared through a singleton registry. Validation of Groovy actions runs in
a pool of child JVMs.

## Runtime flow

```text
Startup (src/ts/index.ts, only when run as the entry point)
  -> telemetry preload (no-op without OTEL_* exporters)
  -> startup-guard: getConfig() (one validated read of the environment) and the storage directory check; a bad
     configuration prints the aggregated message and exits 1, an unusable storage directory logs app.start_failed and exits 1
  -> one logger; config.effective and config warnings logged; both Fastify apps built (not listening yet)
  -> PetriflowRuntimeService
       LOCAL (default): PetriflowSnapshotService validates and installs the bundled snapshot
       REMOTE: ReleaseSyncService fetches GitHub releases, StorageService installs each atomically, CacheService keeps metadata
  -> Groovy warm-up starts in the background (readiness stays false until it finishes)
  -> public listener, then internal listener; readiness.markStarted(); app.start logged

Public listener (PORT 3000)               Internal listener (INTERNAL_PORT 9090)
  POST/GET /mcp   -> xmcp adapter           GET /health, GET /ready
  /applications/package* -> packaging       GET /metrics        (Prometheus exporter enabled)
  /, /assets/*    -> landing page           /admin/*  (read routes always; mutating routes only with ADMIN_TOKEN)
                                            POST /admin/petriflow/sync, GET /admin/petriflow/sync/status   (REMOTE only)
                                            /admin/  (the admin console page and its files, next to the admin API)

MCP tool or resource call
  -> xmcp `mcp` middleware (src/middleware.ts): span, metrics, mcp.call log, cancellation signal
  -> PetriflowDataService reads the version from StorageService  /  validators use ValidationService

Shutdown (SIGTERM)
  -> /ready 503 -> SHUTDOWN_DELAY_MS -> stop accepting, drain up to SHUTDOWN_GRACE_MS -> stop Groovy daemons, flush telemetry -> exit
```

## Components

| Path | Responsibility |
|---|---|
| `src/ts/index.ts` | Wiring and startup sequence; imports the generated adapter via `#xmcp/adapter`; no side effect on import (it only runs `main()` as the entry point) |
| `src/ts/startup-guard.ts` | Side-effect module imported right after the telemetry preload: validates the configuration and the storage directory before any service loads, so a bad deployment ends in one readable message and exit 1. Only `index.ts` imports it |
| `src/ts/http/` | The two listeners and everything around them (see below) |
| `src/ts/routes/` | Packaging routes (`application-package.route.ts`), the admin API (`admin.route.ts`) and the admin sync route |
| `src/ts/tools/` | xmcp-discovered MCP tools, one file each |
| `src/ts/resources/` | xmcp-discovered resources; directory names form the URI |
| `src/middleware.ts` | xmcp MCP middleware; compiled into the adapter, not into `dist` |
| `src/ts/services/` | Domain logic, grouped by area: `core/` (config, paths, logging, singleton registry, shared guards), `mcp/`, `petriflow/` (catalog, storage, release sync), `validation/` (rules included), `packaging/` (batch stores), `admin/` (control plane) |
| `src/ts/services/validation/rules/` | Semantic validation rules |
| `src/ts/telemetry/` | OpenTelemetry preload, metrics, spans, Prometheus route |
| `src/petriflow/snapshot/` | Checked-in Petriflow release used by `LOCAL` mode |
| `src/skills/` | Agent skills (`create-process`, `create-action`, `verify-process`), compiled into the adapter by xmcp and served as `skill://` resources; `get_modeling_principles` reads `create-process/references/modeling-principles.md` at runtime |
| `plugins/claude/`, `.claude-plugin/` | Claude plugin (public MCP server + a generated copy of `src/skills`) and the marketplace that lists it; see `AGENTS.md`, "Claude plugin" |
| `src/groovy/` | Groovy daemon and the generated DSL stub |
| `src/public/` | Landing page and assets served at `/` |
| `scripts/` | Conformance, load, capacity and CI helper scripts |
| `test/` | Vitest suites, including `test/abuse/` and the end-to-end tests |

### HTTP layer (`src/ts/http/`)

| File | Role |
|---|---|
| `public-server.ts`, `internal-server.ts` | Build the two Fastify apps. The internal app takes an extension list (`internalRoutes` in `index.ts`) where the Prometheus route is added. |
| `readiness.service.ts` | `/ready` checks: `started`, `groovy`, `accepting` (false while shutting down **or** drained by an operator), plus the optional `batches` check (filesystem store) |
| `admin-auth.ts` | `onRequest` hook for every path under `/admin` when `ADMIN_TOKEN` is set (bearer, SHA-256 digests compared with `timingSafeEqual`); registered before any route |
| `admin-ui.ts` | Serves `src/admin-ui/` at `/admin/` on the internal app, one route per file (`@fastify/static` with `wildcard: false`, the Tailwind source and `*.md` ignored); registered only when the admin API is. Each of its routes carries `config.adminUi`, which is all that `admin-auth.ts` (no token needed) and `security-headers.ts` (console policy) look at; every other `/admin*` path, also a missing one, stays behind the token |
| `shutdown.ts` | The shutdown state machine and the process signal and fatal-error handlers |
| `request-id.ts` | `X-Request-Id`: an incoming value is trusted only if it matches `[A-Za-z0-9._-]{1,128}` |
| `security-headers.ts` | `nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` for API responses, CSP on the landing page, cache headers for assets; in admin-UI mode the strict console policy and `no-cache` for the console files |
| `error-handler.ts` | `{status, error, requestId}` bodies; 5xx are generic and logged with the stack |
| `access-log.ts` | One `http.request` line per request, probes excluded; `onRequestAbort` logs aborted requests; `registerClientErrorLog` logs `http.client_error` (rate limited) |
| `listen.ts` | `listenQuietly`: `app.listen` without Fastify's unstructured "Server listening" lines (the logger's `info` is swapped for a no-op during the call); `index.ts` logs `app.start` |
| `server-options.ts` | Timeouts (including `connectionsCheckingInterval: 1000`), keep-alive, `trustProxy`, body limits |

Headers are set on the raw response in `onRequest`, because the xmcp adapter hijacks its reply and would skip `onSend`.

### Services

| Service | Role |
|---|---|
| `config.service` | The only reader of the environment: zod schema, `loadConfig(env)`, memoized `getConfig()`, `summarizeConfig()` (no Valkey credentials, no JVM options) |
| `config-warnings` | `configWarnings(config)`: startup hints about legal but risky settings (`config.trust_proxy_off`, `config.public_request_timeout_off`) |
| `paths` | App root and derived directories (`storage`, `cache.json`, assets in place); relative values are resolved to absolute |
| `petriflow-runtime.service` | Chooses snapshot install or synchronization at startup |
| `petriflow-version.service` | Active catalog: `listVersions`, `resolveVersion`, `useLocal`/`useRemote` |
| `petriflow-data.service` | Reads schema, overview, elements, actions, components, examples |
| `storage.service` | Versioned, immutable, atomically installed release files |
| `cache.service` | Small file-backed cache for metadata (not release files) |
| `release-sync.service` | GitHub listing, download, ZIP validation, installation |
| `petriflow-snapshot.service` | Validates and installs the bundled snapshot |
| `validation.service` | Guard → XML → XSD → semantic rules pipeline; caps the answer at 200 issues; rethrows validator-unavailable and abort errors |
| `xml-guard` | `assertSafeXml` (linear scan: DOCTYPE, more than 256 attributes per element, UTF-16/32, odd encodings), `PARSE_XML_OPTIONS`, `parseXmlSafely`; every untrusted XML parse in the server uses it |
| `action-validation.service` | Pool of Groovy daemons: queue classes, timeouts, health, warm-up, re-dispatch of waiting jobs, background restarts with backoff, `close()` latch |
| `groovy-nesting` | `exceedsNesting(source)`: the 128-level nesting pre-check, applied in the rule and again as the backstop in the pool's request path |
| `groovy-budget`, `validation-errors` | Per-request Groovy character budget; `ValidationUnavailableError` (503) and name-based type guards |
| `app-manifest.service` | Pure `manifest.xml` generator for cloud NAE application bundles |
| `app-packaging.service` | Upload parsing (through the XML guard), limits (`getPackageLimits()`), streaming ZIP construction, `PackageError` |
| `client-key` | `clientKeyOf(ip)`: IPv4, IPv4-mapped IPv6 as IPv4, other IPv6 as `/64`; the per-client quota key and the stored `client` |
| `process-identifier` | Shared parser for plain and `<appId>/<processId>` process ids |
| `package-batch.service` | The `PackageBatchStore` interface, shared helpers, `MemoryBatchStore`, `isValidBatchId` (strict UUID) and `FailureLog` (log a failure once when it starts, once on recovery) |
| `package-batch-filesystem.service` | Batches as directories (`FilesystemBatchStore`) |
| `package-batch-valkey.service`, `package-batch-valkey-scripts` | Valkey store and its Lua scripts |
| `package-batch-factory` | Builds the configured store; the Valkey module is imported dynamically |
| `request-scope.service` | AsyncLocalStorage with request id, cancellation signal and outcome |
| `mcp-call.service` | Body of the xmcp middleware |
| `feature-flags.service` | Parses disabled rule/tool lists at startup |
| `logger.service` | `createLogger`, the process-shared `getLogger()`, `allowLog(key, limit, windowMs)` (shared rate limiter for log lines) |
| `singleton-registry.service` | Shared instances on `globalThis`, stable across module graphs |
| `admin-state.service` | The control plane: `DesiredState` (runtime kill switches, maintenance, temporary log level, a generation counter), `LocalControlPlane` (in memory), `getControlPlane()`/`setControlPlane()` (a holder in the singleton registry, so the MCP middleware in the adapter graph and the main graph read the same plane). Enforcement points read it synchronously: `mcp-call.service` (tool kill switch, outcome `disabled`), `validation.service` (rules, validation maintenance), `action-validation.service` (validation maintenance), the packaging routes (packaging maintenance). It only holds shape-valid state; the route checks names and the environment floor. The seam for a shared (Valkey) implementation |
| `cluster-control-plane.service` | `ClusterControlPlane`: the control plane when Valkey is configured. Local + shared state, poll loop (state, commands, heartbeat), compare-and-set cluster writes, `ClusterBackend` interface |
| `admin-valkey-backend`, `admin-valkey-scripts`, `valkey-connection` | The Valkey implementation of `ClusterBackend` and its Lua scripts; the shared client connection (also used by the batch store) |
| `admin-effects` | `installLogLevelEffect`: applies the temporary log level to the process logger and reverts it at the deadline |
| `admin-view.service` | `AdminDeps` (everything the admin routes read or drive, injected) and the builders of the read responses; `configHash`, `capabilities` |
| `admin-audit` | `auditAction`: one `admin.action` line and one `admin.actions` count per mutating call, never with its input |
| `batch-fingerprint` | `batchRef`, `clientRef`: the 8-hex SHA-256 references that replace batch ids and client keys in admin output |
| `packaging-handle.service` | How the admin API reaches the lazily created batch store: the packaging routes publish `{getStore}` when registered |

### Two module graphs

The main process and the generated xmcp adapter are separate module graphs: xmcp compiles its own copy of every service
the tools import. State must therefore be shared through the **singleton registry** (`getSingleton`), never through module
variables: the version catalog, the logger, the Groovy pool, the request scope, the control plane, the packaging handle and
the metric instruments all go through it.
A consequence for error handling: `instanceof ValidationUnavailableError` is false across the graphs, so code uses the
name-based `isValidationUnavailableError()` and `isAbortError()`. The xmcp package is a dev dependency, so services never
import `xmcp` itself.

## Data model

Three layers, deliberately separate:

1. **Catalog** — which versions exist and which is latest. `LOCAL` has one entry; `REMOTE` mirrors GitHub releases.
2. **Storage** — immutable files per version, installed atomically.
3. **Cache** — metadata such as the version list, rebuildable at any time.

Tools and resources never read files directly; they go through `PetriflowDataService`, which resolves the version
through the catalog first. That keeps "version exists" and "version's files exist" distinct and produces precise errors.

## The MCP surface

- **Tools** are files in `src/ts/tools/*.tool.ts` exporting `schema`, optional `outputSchema`, `metadata`, and a default
  async function. Tools with an output schema return `{structuredContent: ...}`; text tools return a string.
- **Resources** are files under `src/ts/resources/`; parentheses in a directory name set the URI scheme and `[param]`
  segments become template parameters. Structured payloads are JSON text resources.
- Every tool's `metadata` passes through `withToolFeatureFlag`, and every tool name is listed in
  `knownToolNames` so unknown disabled names can be reported.
- The `mcp` middleware wraps each operation: it opens the `mcp <method> <tool>` span, makes the client's abort signal
  available to the validators, records the tool metrics and logs `mcp.call`. xmcp answers schema-invalid calls and unknown
  tools before the middleware, so those have no `mcp.call`.

## Groovy validation

`action-validation.service` keeps `GROOVY_POOL_SIZE` daemons (`nice -n 10 groovy Validator.groovy`). Jobs go to the
least-loaded daemon (one that is not failing is preferred), one at a time per daemon; the `mcp` and `package` job classes
have separate queue caps; a daemon prints `{"ready":true}` before the job timer starts. A timeout or crash fails only the
**running** job; the daemon's waiting jobs move to another slot once (`MAX_REQUEUES = 1`, so no loop is possible) and a
job displaced twice gets the 503. A slot that never became ready counts a failed start and is restarted in the background
after `min(1 s · 2^(failures−1), 30 s)`; a request that arrives sooner starts it at once. `health().ready` is true when a
daemon runs or some slot has fewer than three consecutive failed starts, so the pool becomes ready again by itself.
`close()` is final (a latch: later requests reject, timers are cleared). The daemon first parses the source and rejects every
annotation and the macro/AST-builder/GINQ call names, runs with Grape off, memory caps and a minimal environment. Input
budgets (size, nesting depth, per-document and per-request characters, with the process functions an action can reach
charged to each compile) are enforced in the `action-validation` rule before the daemon is called. See
`src/groovy/README.md`.

The XML guard and the 200-issue cap are in `validation.service` and `xml-guard`; the constants (`MAX_NESTING_DEPTH` 128,
`MAX_ATTRIBUTES_PER_ELEMENT` 256, `MAX_ISSUES` 200, `MAX_REQUEUES` 1) are not configurable.

## Application packaging

`application-package.route.ts` implements `/applications/package*`: per-instance upload concurrency and per-client
quotas (slots held until the response has been written, bounded by `PACKAGE_RESPONSE_TIMEOUT_MS`), a request deadline on
reading the multipart body, client-disconnect cancellation, CORS for configured origins, and the status mapping in
[Application packaging](../docs/operations/application-packaging.md). Batches live behind the async
`PackageBatchStore` interface with three implementations (memory, filesystem, Valkey); one shared contract suite
(`test/services/package-batch-store.contract.ts`) runs against all of them. The factory builds the store on the first
batch request.

## Logging and telemetry

One pino instance (`getLogger()`) serves both listeners (as Fastify's `loggerInstance`), the services and the adapter
graph. `createLogger` sets the fields every line carries and the redaction list. Events are named (`http.request`,
`mcp.call`, `groovy.*`, `package.*`, `batch.*`, `shutdown.*`, …); see [Observability](../docs/operations/observability.md).

`src/ts/telemetry/telemetry.ts` is loaded with `NODE_OPTIONS=--require` and starts the OpenTelemetry SDK lazily, only when
`OTEL_*` asks for an exporter; the SDK modules are required inside that branch, so nothing is loaded otherwise. It sets the
privacy defaults (`OTEL_PROPAGATORS=none`, resource detectors `serviceinstance,env`, blanked client attributes and the
route template as `url.path` on spans) and `telemetry/diag.ts` routes SDK diagnostics into the log as `telemetry.diag`
(rate limited, never raw payloads). Metric instruments are created on first use and cached in the registry, because the
metrics API does not proxy instruments created before an SDK is registered; the observable gauges, including the event-loop
histogram, start at the first collection.

## Native module and build

`libxmljs5` is a native addon used for XSD validation. It is never bundled: `xmcp.config.ts` marks it external, nothing
else is bundled either, and the runtime image keeps the production `node_modules`. The Docker build compiles it against the
same Node ABI and Alpine base as the runtime stage.

`pnpm build` runs `xmcp build` (generating `.xmcp/`, including the adapter that holds the tools, resources and the
middleware) and then `tsc -p tsconfig.build.json`, which emits CommonJS with source maps to `dist/ts/`. The server starts at
`dist/ts/index.js` and imports the adapter through the Node `imports` alias `#xmcp/adapter`. Nothing is copied:
`src/public`, `src/groovy`, `src/petriflow/snapshot` and `src/skills` are read in place, located by `paths.ts` (app root =
the nearest directory with `package.json` other than the generated `.xmcp/adapter`, which holds xmcp's own
`package.json`; overridable with `APP_ROOT`). `pino` and `semver` are external in the xmcp
bundle so the process has a single copy of each.

## Admin console (`src/admin-ui/`)

Served in place (the Docker image copies the folder). Stack: **Alpine.js, CSP build** and **Tailwind CSS v4**, dark only.

- `index.html` is the template: Alpine directives only (`x-data="adminConsole"`, `x-text`, `x-show`, `x-for`, `x-if`, `x-model`,
  `:attr`, `@click="method(arg)"`). The CSP build never uses `new Function`, so the page's policy stays `script-src 'self'`; the
  price is a restricted expression language (no property assignment, arrow functions or template literals), so every decision
  lives in the component and the template only reads and calls it.
- `lib/console.js` is the component (`createConsole`): state, getters that prepare exactly what the page shows (rows, stats,
  labels), polling (one request set per tick, paused while the tab is hidden, never overlapping with one queued poll when the view
  changes, doubling delay on failure), the actions, the confirm dialog and the toasts. It is plain JS: Node tests drive it with a
  fake api. `app.js` registers it on `alpine:init`; it comes before the Alpine script in the page and both are deferred.
- `lib/logic.js` (formatting, convergence, drift, attention list, version matrix, backoff, error wording) and `lib/api.js` (the only
  code that calls the server: token in `sessionStorage`, bearer header, 401 handling) are shared, tested modules.
- `vendor/alpine.csp.min.js` is the unmodified npm build, pinned by version and SHA-256 (`vendor/ALPINE.md`, checked by the static
  test). `tailwind.css` is the stylesheet source (theme tokens, a few component classes); `pnpm build:ui` writes `app.css`
  (gitignored, generated by `pnpm build` and by the Docker build stage). Without `app.css` the console still works but is unstyled.

Rules: text from the server is shown only through `x-text`; the template binds no `href`/`src`/`style`/`on*`; the instance list comes
from `/admin/cluster` only; read-only mode is decided by `capabilities` from `/admin/info`. Forms never show a value the server
would refuse (`normalizeForms`). Tests: `test/admin-ui/console.test.ts` (component behaviour), `logic.test.ts`, `api.test.ts`,
`static.test.ts` (template and script rules, every name used by the template exists, the Alpine pin),
`test/http/admin-ui.test.ts` (serving, policy, traversal, token exemption) and `test/integration/admin-ui.integration.test.ts` (the
built server, including the generated stylesheet). Quirk: Alpine hides elements through `requestAnimationFrame`; in a browser panel
that never fires it (some embedded or background views) `x-show` updates do not apply, which is an environment problem.

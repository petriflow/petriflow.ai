# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `pnpm release <version>` (`scripts/release.mjs`) prepares a release: it sets the version everywhere a release names it,
  moves the unreleased changelog notes under the new version, runs the release checks and prints the git commands. It never
  commits, tags or pushes.

## [2.1.3] - 2026-12-15

Patch release for the Claude plugin, after the directory's automated text review. The server, its tools and the deployment
contract are unchanged; see the [upgrade notes](docs/operations/releases.md).

### Changed

- The plugin README is about the plugin inside Claude: the "Install" and "Self-hosting" sections are gone (setup steps and
  self-hosting guidance stay in the documentation and on the landing page) and a "Where it works" section describes the
  plugin in Claude Code, Cowork, claude.ai and the desktop app.
- Skills 0.3.2: the skill text has no shell command, no placeholder such as `${…}`, no web address and no step that starts
  another agent. `create-process` writes the actions itself through `create-action` and no longer asks whether to use a
  subagent; the file hash check and the packaging step are described in words. The README section "Deploy order" is now
  "Dependency order": the skill does not deploy anything, the order is the one to validate the processes in and to upload
  them in.
- The skill lint and a test of the whole plugin folder reject the text the directory's automated review rejects.

## [2.1.2] - 2026-12-15

Patch release for the skills and the Claude plugin, after the plugin review. The server, its tools and the deployment
contract are unchanged; see the [upgrade notes](docs/operations/releases.md).

### Changed

- Skills 0.3.1: the rules of `create-process` are now defaults that the user can change. The section "Rules no request
  overrides" became "Defaults": when the user asks to hurry or to skip a step (the architecture approval, validation, the
  schema lookup), the skill says once, in one sentence, what the default protects and then does what the user asks. A
  later instruction of the user always wins over a skill, as the Anthropic Software Directory Policy requires.
- `create-process` no longer claims to own the architecture when another design workflow is active: it applies its steps,
  keeps the design consistent with the modeling principles and, on a conflict, lets the user choose.
- The skill lint rejects wording that ranks a skill above the user.

## [2.1.1] - 2026-12-15

Patch release for the Claude plugin. The server, its tools and the deployment contract are unchanged; see the
[upgrade notes](docs/operations/releases.md).

### Changed

- Claude plugin: the MCP server entry is now named `petriflow-mcp` (it was `petriflow`). The name matches the
  "Petriflow MCP" connector in the Anthropic directory and no longer equals the plugin's own name `petriflow`. The URL is
  the same, so a user who has both the connector and the plugin still sees one set of tools. In Claude Code the tools are
  now prefixed `mcp__plugin_petriflow_petriflow-mcp__`.
- Claude plugin keywords gain `pco` and `process-centric objects`.
- The plugin README, the connection guide and the landing page call the connector "Petriflow MCP".

## [2.1.0] - 2026-12-15

This release brings Petriflow to Claude as a plugin and fixes what the server announces to MCP clients. Nothing changes
in the deployment contract, configuration or tool arguments; see the [upgrade notes](docs/operations/releases.md).

### Added

- Claude plugin `petriflow` in `plugins/claude`: connects the public server `https://ai.petriflow.org/mcp` and installs
  the three skills, in Claude Code, claude.ai chat, the desktop app and Cowork. The repository is its marketplace
  (`/plugin marketplace add petriflow/petriflow.ai`). The plugin is prepared for Anthropic's plugin directory.
- `pnpm sync:skills` copies `src/skills` into the plugin; a test fails when the copy differs.
- Server instructions sent at connect time: look the language up instead of writing XML from memory, validate every
  process and action, follow the skills when the client has them.
- Landing page sections for the Claude plugin (`/#claude-plugin`) and for data and privacy of the public server
  (`/#privacy`).

### Fixed

- Tool annotations were never published: `tools/list` carried only a title equal to the tool name, without
  `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint`, because the tool metadata used the key
  `annotation` that xmcp does not read. Every tool is now announced as read-only with its own title, so clients no longer
  treat the tools as ones that change data.
- `resources/read` returned the content without its `mimeType` (xmcp drops it when a handler returns plain text), so a
  client could not tell the XSD schema from JSON or Markdown. Every resource now answers with its URI and the MIME type it
  is listed with.

### Changed

- Skills 0.3.0: each skill has a "Without a workspace" section and works in a client without files (a chat): processes
  and READMEs are given as complete blocks with their paths, existing processes are pasted by the user, and the XML is
  validated as handed over. The `compatibility` line names the public server, and no wording claims which server
  delivered the skill.

## [2.0.0] - 2026-12-14

This release hardens the server for anonymous use on the public internet. It is a major release: read the **Changed**
section and the [upgrade notes](docs/operations/releases.md) before upgrading from 1.x. Health endpoints, the admin
endpoint, the container user, the log format and the build moved. Tool names, arguments and output shapes are unchanged.

### Documentation

- The published documentation in `docs/` is now written for users and administrators of the server only. Contributor and
  maintainer documentation (architecture, local setup, extending, testing, CI and releases, load and abuse testing) moved
  to `internal-docs/`. The release page is now the "Upgrading" page.

### Security

- The Groovy action validator no longer runs code from the action while compiling. Annotations such as `@ASTTest` and
  `@Grab` execute inside the Groovy compiler, so `validate_action`, `validate_process` and packaging with
  `validate=true` could be used to run commands on the server. Every annotation is now rejected before compilation
  starts (`Annotations are not allowed in Petriflow actions: @Name`). Releases up to and including 1.1.2 are affected;
  upgrade, or keep the validators unreachable from untrusted callers.
- Defence in depth behind that guard: the Groovy JVMs run with Grape (dependency download) disabled, heap, stack and
  metaspace caps and `ExitOnOutOfMemoryError`, at lower priority, and with a minimal environment that holds none of the
  server's secrets. A regression corpus and a seeded fuzz of annotation exploits run against the real daemon.
- The Groovy guard also refuses calls named `macro`, `buildFromCode`, `buildFromString`, `buildFromSpec`, `GQ` and `GQL`
  (the macro, AST-builder and GINQ transformations pick them up by name), and the exemption for the wrapper's own
  `@CompileStatic(extensions=[…])` now matches exactly, so a user-declared `ActionScript` class cannot use it.
- **XML attribute flood fixed.** `validate_process` and the packaging endpoints parsed untrusted XML with libxml2, which takes
  quadratic time for a start tag with many attributes: one document of under 1 MiB (100 000 attributes) froze the whole server
  for about 40 seconds, and a 50 MiB upload was worse. A linear pre-scan now refuses an element with more than 256 attributes
  (namespace declarations count) and any `DOCTYPE` (which also removes the quadratic DTD attribute-default path), as well as
  UTF-16/32 input and non-UTF-8-compatible `encoding=` declarations that would hide the scan; the parse options are explicit
  (no entity substitution, no DTD loading, no network). It is a normal `xml` issue in `validate_process` and a `400` in
  packaging. Releases up to and including 1.1.2 are affected; upgrade, or keep `validate_process` and the packaging endpoints
  unreachable from untrusted callers.
- Validation is bounded: an action or function is limited to 65536 characters, a document to 500 actions and functions, and a
  request or batch to 1 MiB of Groovy source; the tool inputs are capped (`definition` 65536 characters, `xml` 1 MiB);
  at most 100 compiles wait (packaging may use about 80 % so MCP calls keep capacity); a compile longer than 10 s kills and
  replaces its daemon. All limits are environment variables. The process functions an action is compiled with (only the ones
  it can reach) are charged to the budgets on every compile, code nested more than 128 levels is refused before compilation,
  and `validate_process` returns at most 200 issues.
- Telemetry is private by default: a caller's `traceparent`/baggage is ignored (`OTEL_PROPAGATORS=none`; a sampled flag could
  force every request of a caller to be exported), span paths are the route template or `unmatched`, client address, user agent,
  `Host`, query and machine or process attributes are not exported, and SDK diagnostics reach the log only as a rate-limited,
  clipped `telemetry.diag` event.
- Packaging endpoints for anonymous callers: per-client quotas (3 open batches and 2 concurrent requests per client; IPv6
  clients count per `/64`, IPv4-mapped IPv6 as IPv4), upload slots held until the response has been written with a write
  deadline (`PACKAGE_RESPONSE_TIMEOUT_MS`, so a client that never reads the ZIP cannot keep memory and slots), a deadline on
  reading an upload (`408`, `Connection: close`), an absolute batch lifetime of 2 h (touching a batch no longer extends it
  indefinitely), cancellation of queued validation when the client disconnects, batch ids validated as strict lowercase UUIDs
  before they touch a path or a key, `PACKAGE_MAX_PROCESSES` enforced on the one-shot endpoint and on the ids a manifest
  declares (`413`), and `Cache-Control: no-store` on every `/applications/*` response. Batch ids no longer appear in any log
  line, including disk and Valkey errors.
- Slow clients are cut off on time: Node's header and request timeouts are now checked every second instead of every 30 s.
- Two listeners: operational endpoints (`/health`, `/ready`, `/metrics`, `/admin/*`) are no longer on the public port.
- Security headers on every response (`X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control:
  no-store` for API responses) and a Content-Security-Policy on the landing page. Errors answer a generic body with a request
  id; 5xx messages and stack traces never reach the client.
- Logs never contain request bodies, XML, action code, uploaded content, file names, query strings, raw URLs, credentials
  headers or batch ids (tested at `LOG_LEVEL=trace`).
- The container runs as numeric uid:gid `1000:1000` under `tini`; the runtime stage has no build tools and only a Java **JRE**
  (no `javac`), the application code is root-owned and read-only for the server user (only `/app/storage` and `/app/batches`
  are writable by it), and the image is smaller (about 527 MB measured, was about 751 MB).

### Added

- **Modeling guidance for agents.** New tool `get_modeling_principles` and resource `petriflow://modeling-principles`
  (version independent) return the Petriflow modeling principles. The server also serves three skills, `create-process`,
  `create-action` and `verify-process`, as `skill://<name>/…` resources through `skills/list` and `skills/get` (MCP Skills
  extension). They describe the method (principles, architecture check, validation as the definition of done) and only use
  tools this server provides. Tools: 15 (was 14 in 1.1.2).
- **Helm chart** `petriflow-mcp-chart`, published with every release as an OCI artefact at
  `oci://registry-1.docker.io/netgrif/petriflow-mcp-chart` (same version as the image). It follows the deployment contract,
  has an opt-in Ingress, PodDisruptionBudget, NetworkPolicy and PodMonitor, and covers three Valkey setups: none, an
  existing Valkey (`valkey.mode=external`) or one instance inside the release (`valkey.mode=bundled`). See
  [Deployment](docs/operations/deployment.md#kubernetes).
- **Admin API** on the internal port under `/admin/*`, to inspect and control a running instance without a redeploy; see
  [Administration](docs/operations/administration.md). Read routes (`info`, `status`, `versions`, `batches`, `flags`,
  `cluster`) are always there. With the new `ADMIN_TOKEN` (at least 32 characters) every `/admin/*` request needs a bearer
  token and the routes that change something exist: `drain` / `resume`, `groovy/restart` (replaces daemons without failing a
  job), a runtime kill switch for tools and validation rules, packaging and validation maintenance (with an optional
  deadline), a temporary log level that reverts by itself, and listing, deleting, sweeping and purging packaging batches by
  reference (truncated hashes: batch ids and client addresses are never shown). The API only tightens: it never re-enables
  what `PETRIFLOW_DISABLED_*` disabled. Runtime changes live in memory and end on restart. Every change is audited
  (`admin.action`, `admin_actions_total`); new log events `admin.mode`, `admin.auth_failed`, `admin.log_level`,
  `groovy.daemon.recycle`, MCP outcome `disabled` and packaging rejection reason `maintenance`.
- **Cluster administration.** With `VALKEY_ADDRESSES` set the admin control plane is shared: `?scope=cluster` on the kill
  switch, maintenance and log-level routes stores the change in Valkey and every replica applies it within
  `ADMIN_POLL_INTERVAL_MS` (a replica that starts later applies the stored state at once); `drain`, `resume` and
  `groovy/restart` with `scope=cluster` are queued commands that every replica (or the one named by `?instance=`) carries out
  once, and a replica never carries out a command from before it started; `GET /admin/cluster` lists every replica with the
  generation it applied. Valkey being down never affects serving: cluster changes answer `503 cluster_unavailable`, the last
  state stays, and the outage is logged once. New settings `ADMIN_INSTANCE_ID`, `ADMIN_POLL_INTERVAL_MS`,
  `ADMIN_HEARTBEAT_INTERVAL_MS`. See [Administration](docs/operations/administration.md).
- **Admin console** at `/admin/` on the internal port (its own files load without a token, every other path under `/admin` is guarded as before): Overview (with a "needs attention" list and drift detection),
  Instances (drain, resume, Groovy restart), Controls (kill switches, maintenance, temporary log level, how many instances
  applied the stored state), Batches and Versions. Read-only without `ADMIN_TOKEN`; with Valkey it acts on the cluster or on
  one instance. Built with Alpine.js (the CSP build, vendored and pinned, no `unsafe-eval`) and Tailwind CSS (dark theme only, in the Petriflow brand colours, with the Petriflow logo and favicon as local files; `pnpm build` generates the stylesheet), a strict content security policy (no inline script, no
  other origin, no framing), the token kept in the browser tab only. The public port answers `404`. The Docker image copies
  `src/admin-ui`. See [Administration](docs/operations/administration.md#the-admin-console). `PUT /admin/maintenance` accepts `"durationMs": null` to remove a deadline.
- `GET /admin/petriflow/sync/status` (`REMOTE`): the outcome of the last synchronization run of this process. `POST
  /admin/petriflow/sync` is audited, and without `ADMIN_TOKEN` it stays unauthenticated as before.
- Public/internal listener split: public `PORT` (3000) serves `/mcp`, `/applications/*` and the landing page; internal
  `INTERNAL_PORT` (9090, `INTERNAL_HOST`) serves `GET /health` (liveness), `GET /ready` (readiness) and, with the Prometheus
  exporter, `GET /metrics`.
- Readiness: `/ready` is `503` until data is initialised and the Groovy warm-up has finished, while draining, when the Groovy
  validator is unhealthy (for example `groovy` is not installed), and (filesystem batch store) when `PACKAGE_BATCH_DIR` is not
  writable. Valkey is deliberately not a check.
- Graceful shutdown: on `SIGTERM` the server turns not ready at once, keeps listening for `SHUTDOWN_DELAY_MS` (5 s), drains
  in-flight requests for up to `SHUTDOWN_GRACE_MS` (25 s) and stops the Groovy daemons; exit code 0 (1 when forced). A second
  signal during the delay ends the delay and starts the drain; a signal while draining forces exit 1.
- Groovy daemon pool (`GROOVY_POOL_SIZE`, default 2) with a ready handshake, warm-up at startup, per-daemon timeout and
  restart, a queue with separate caps for MCP and packaging callers, and `health()` for readiness. A timeout or crash fails
  only the running job (waiting jobs move once to another daemon); a daemon that fails to start is retried in the background
  after 1 s, 2 s, 4 s … 30 s, and readiness recovers by itself.
- Batch stores behind one interface: filesystem (default; batches live in `PACKAGE_BATCH_DIR`, outside the Node heap, and
  survive a restart on a persistent directory), Valkey (`VALKEY_ADDRESSES`; atomic Lua scripts, global limits and quotas,
  standalone or cluster, TLS and credentials, no Sentinel) and memory (explicit opt-in). `PACKAGE_BATCH_STORE=auto` picks Valkey
  when configured, otherwise the filesystem. With Valkey down only the batch endpoints answer `503`.
- Environment variables, all validated at startup (see Configuration): `INTERNAL_PORT`, `INTERNAL_HOST`, `TRUST_PROXY`,
  `HTTP_CONNECTION_TIMEOUT_MS`, `HTTP_HEADERS_TIMEOUT_MS`, `HTTP_REQUEST_TIMEOUT_MS`, `HTTP_KEEP_ALIVE_TIMEOUT_MS`,
  `MAX_REQUESTS_PER_SOCKET`, `CORS_PACKAGING_ORIGINS`, `SHUTDOWN_DELAY_MS`, `SHUTDOWN_GRACE_MS`, the `PACKAGE_*` limits
  (`PACKAGE_MAX_FILE_BYTES`, `_FILES_PER_REQUEST`, `_FIELD_BYTES`, `_PROCESSES`, `PACKAGE_MAX_BYTES`, `_BATCHES`,
  `_RETAINED_BYTES`, `_CONCURRENT_UPLOADS`, `_BATCHES_PER_CLIENT`, `_UPLOADS_PER_CLIENT`, `PACKAGE_BATCH_IDLE_TTL_MS`,
  `PACKAGE_BATCH_MAX_LIFETIME_MS`, `PACKAGE_REQUEST_TIMEOUT_MS`, `PACKAGE_RESPONSE_TIMEOUT_MS`, `PACKAGE_BATCH_STORE`,
  `PACKAGE_BATCH_DIR`), `VALKEY_*` (including `VALKEY_PAYLOAD_TIMEOUT_MS`), `GROOVY_*`, `DEPLOY_ENV`, `APP_ROOT`,
  `PETRIFLOW_STORAGE_DIR`, `PETRIFLOW_CACHE_FILE`. Every `*_MS` accepts at most 2147483647, `TRUST_PROXY` refuses `/0`
  ranges and IPv6 zone ids, and relative paths are resolved against the working directory.
- Startup warnings: `config.trust_proxy_off` (per-client quotas on, `TRUST_PROXY=false`, non-loopback `HOST`: behind an
  ingress all clients share one quota) and `config.public_request_timeout_off`.
- Access log blind spots covered: aborted requests (`http.request` with `aborted: true`) and requests Node rejects before
  routing (`http.client_error`, rate limited, error code only); a 4xx on a route nobody registered is logged at `debug`.
- Structured logging with a stable event taxonomy (`http.request`, `mcp.call`, `validation.completed`, `groovy.*`,
  `package.*`, `batch.*`, `shutdown.*`, …), a request id on every response (`X-Request-Id`) and in every request-scoped log
  line and error body, and a `config.effective` line at startup.
- OpenTelemetry metrics and traces, off unless an `OTEL_*` exporter is configured (the image preloads the SDK entry point;
  without configuration nothing is loaded): tool, validation, Groovy, packaging and batch metrics, spans for HTTP, MCP calls,
  validation, Groovy jobs and packaging, `trace_id`/`span_id` in logs, and a Prometheus `/metrics` on the internal port.
- `scripts/conformance.sh` (container hardening conformance), `scripts/load.mjs` and `scripts/capacity.mjs` (load and capacity
  measurement), an abuse suite (`test/abuse`, run by hand, not in CI) and a CI assertion that Groovy,
  Valkey, telemetry, hardening and end-to-end tests were not skipped. The test suite runs in two Vitest projects: `unit`, and
  `heavy`, whose server and JVM files run one at a time. The release bundle's README takes the Groovy version from the
  Dockerfile.
- Documentation: deployment contract, scaling, observability and capacity guides; complete configuration reference. A test
  checks the metric tables and alert queries of the observability guide against a scrape of the built server.

### Changed

- **Probes moved.** `GET /health` and the new `GET /ready` answer on the internal port (9090) only; on the public port they
  are `404`. Update health checks, Docker `HEALTHCHECK`s and Kubernetes probes. Publish port 9090 to localhost or the
  orchestrator only, never to the internet.
- **Admin endpoint.** `POST /admin/petriflow/sync` exists only when `PETRIFLOW_MODE=REMOTE` and only on the internal port. In
  `LOCAL` mode there is no such route (`404`; it was `409`).
- Packaging status codes: `429` (with `Retry-After`) when a client exceeds its upload or batch quota, `408` when an upload
  takes longer than `PACKAGE_REQUEST_TIMEOUT_MS` (default 5 min), `400` for a malformed multipart body, `503` with
  `Retry-After` for capacity, validator and storage problems. Batches are no longer in memory only: the default store is the
  filesystem, so a batch survives a restart when `/app/batches` is persistent, and several instances can share batches through
  Valkey. A batch expires 30 min after its last upload and at the latest 2 h after creation.
- The MCP validators answer `validator busy/unavailable, retry later` as an error result instead of leaking internal errors
  when the Groovy pool is busy, timed out or unavailable; packaging with `validate=true` answers `503` (never "invalid").
  Limit violations inside a process are reported as `action-validation` error issues naming the variable.
- Error bodies of Fastify-level errors are now `{status, error, requestId}`; 5xx bodies are generic.
- Logging: JSON lines have a text `level`, ISO `time`, `service.name`, `service.version`, optional `deployment.environment`
  and `host.name`, and an `event` field; the old free-text lines were replaced by events and one `http.request` line per
  request (probes excluded). Fastify's own request lines are off. Update log parsers and alerts that matched message text.
- CORS statement corrected: `/mcp` has always answered `Access-Control-Allow-Origin: *` (sent by xmcp); the packaging
  endpoints send CORS headers only for origins listed in `CORS_PACKAGING_ORIGINS`.
- Container: runs as uid 1000 under `tini` with ports 3000 and 9090 exposed and `INTERNAL_HOST=0.0.0.0`; `/app/batches` is a new
  writable path and `/app/storage` must be writable (mount it explicitly: the image's `VOLUME` is writable even with a
  read-only root). `PETRIFLOW_CACHE_FILE` points into `/app/storage` so `REMOTE` mode works with a read-only root; the JVMs run
  with `-XX:-UsePerfData`, so `/tmp` need not be writable. The orchestrator's termination grace period must exceed
  `SHUTDOWN_DELAY_MS + SHUTDOWN_GRACE_MS` plus a few seconds. Release smoke tests probe `:9090/ready`.
- Build without bundling: `pnpm build` is now `xmcp build && tsc -p tsconfig.build.json` and the server starts with
  `node --enable-source-maps dist/ts/index.js`. esbuild and `build.mjs` are removed. Assets (`src/groovy`, `src/public`,
  `src/petriflow/snapshot`) are read in place, the container and the release tarball mirror the repository layout under
  `/app`, and `storage/` and `cache.json` are resolved from the app root (override with `PETRIFLOW_STORAGE_DIR`,
  `PETRIFLOW_CACHE_FILE`, `APP_ROOT`).
- All environment variables are read and validated once at startup; an invalid value (for example `PORT=abc`) stops the
  server with exit code 1 and one error that lists every problem and nothing else (no stack trace). An unusable storage
  directory also stops startup with one `app.start_failed` line carrying the errno `code`. `config.effective` no longer prints
  `GROOVY_JAVA_OPTS` (only its length).
- **Image: `JAVA_HOME` is set** (`/usr/lib/jvm/default-jvm`) because the Groovy launcher cannot find a JRE-only install
  without it. A custom image or deployment that clears or overrides it must keep it pointing at the JRE.
- **Telemetry defaults.** `OTEL_PROPAGATORS` defaults to `none` (set `tracecontext` to continue a caller's trace behind a
  trusted ingress) and `OTEL_NODE_RESOURCE_DETECTORS` to `serviceinstance,env` (set `host`, `process` or `all` to export machine
  id, OS user and command line again). Metric units and alert queries in the observability guide now match the exported
  names (`http_server_request_duration` in seconds, `mcp_tool_duration` in milliseconds; no unit suffix; series appear on
  first use). The event-loop gauge reads 0 on an idle process and starts at the first collection.
- Valkey: payload-carrying commands (adding processes, creating a batch with a manifest, reading a process) use a second
  connection with the longer `VALKEY_PAYLOAD_TIMEOUT_MS` (15 s) instead of the 500 ms request timeout; a timeout there is
  settled by looking at the batch. Each instance opens two connections.
- Packaging: `complete` builds the ZIP in memory (not flat in memory use) and answers `503` instead of a short archive if a
  store lost data (`batch.content_mismatch`); XML-illegal control characters in manifest fields are refused with `400`;
  upload slots now count until the response was read.
- Packaging limits are configurable (`PACKAGE_*`) with unchanged defaults: 5 MiB per file, 100 files per request, 16 KiB per
  field, 100 processes and 50 MiB per application, 10 open batches, 200 MiB retained, 3 concurrent uploads.
- `LOCAL` startup replaces a stored copy of the snapshot's version with the snapshot files.
- The stripped `ActionDelegate` is compiled once when a Groovy daemon starts instead of for every action, about 4.8
  times faster on the bundled examples with identical results.
- CI runs with Java and Groovy and a Valkey service container, so the security regression tests and the Valkey tests run
  instead of skipping; runtime tarball README updated.
- The default `PACKAGE_BATCH_DIR` is `<storage dir>/batches` instead of the fixed, guessable `<tmp dir>/petriflow-batches`,
  where on a shared machine another user could have created the folder first. The Docker image sets its own path and is not
  affected. Set `PACKAGE_BATCH_DIR` to keep the old location.

### Fixed

- Instances that start at the same time on one shared `/app/storage` volume no longer race when installing the LOCAL snapshot: an identical stored copy is left alone (SHA-256 marker) and losing the install race to the same content is not an error.
- Action validation no longer hangs forever when `groovy` is not installed (the failed start is reported, the server stays
  not ready, and the start is retried on the next request), and no longer freezes the whole server on a long action: the
  field-reference regexes were quadratic on long words.
- A request the Groovy daemon does not answer within the job timeout restarts only that daemon; a deeply nested action
  (`StackOverflowError`) is reported as an error instead of killing the daemon and failing every queued request. Multi-byte
  characters split across output chunks are decoded correctly, and a write error on the daemon's stdin no longer crashes
  the server.
- Packaging no longer blocks the server while zipping and parsing: the ZIP is built in 1 MiB steps with a turn for other
  requests in between, uploaded files are parsed one per turn, and batch files are read from disk in 2 MiB chunks.
- A malformed multipart body (wrong boundary, body cut short) answers `400` instead of `500`.
- Concurrent batch create, delete and complete no longer make a create answer `404`, and an unwritable batch directory is
  reported as `503` with a log event (and a failing `/ready`) instead of a misleading `404`.
- A damaged `cache.json` is ignored instead of stopping startup, and the cache file is written atomically.
- Shutdown no longer waits for idle keep-alive connections, and a fatal error during the shutdown delay can no longer be
  revived by the delay timer.
- The filesystem store enforces its global limits (open batches, per-client quota, retained bytes) exactly inside one process
  (parallel adds to different batches could exceed `PACKAGE_MAX_RETAINED_BYTES`) and no longer leaves temporary files after a
  failed write (for example disk full).
- Store failures (Valkey or disk) are logged once when they start and once on recovery instead of once per request, scrape or
  sweep tick, and never include batch ids or paths.
- The Groovy pool no longer fails the queued jobs of a daemon that died or timed out, becomes ready again by itself after
  failed starts (background restarts with backoff), and a closed pool stays closed.
- Per-client quotas can no longer be multiplied by rotating through the addresses of one IPv6 `/64` or through the
  IPv4-mapped spelling of an IPv4 address.
- A relative `PACKAGE_BATCH_DIR`, `PETRIFLOW_STORAGE_DIR` or `PETRIFLOW_CACHE_FILE` is resolved against the working directory
  (the storage path guard compared unresolved paths).
- `list_examples` returned the process **id** as the example name, but `get_example` opens `<app>/<name>.xml`: 17 of the 48
  bundled examples (for example `covid_testing/address_2`, stored in `address.xml`) could not be fetched under the name the
  list gave. The list now returns the file name.
- A process XML over 1 MiB with `validate=true` in application packaging is refused with a validation error, as the
  `validate_process` tool already did: parsing and the semantic rules run on the event loop, and a 5 MiB document of many
  small elements kept it busy for about 3 seconds (a whole package of them for tens of seconds, enough for a liveness probe
  to fail). The rules also give the event loop a turn between each other now.
- `REMOTE` synchronization had no time limit and no size limit: a GitHub that accepted the connection and never answered
  stalled startup (it runs before the server listens) and every later synchronization. Each request now times out after 30 s
  and an archive over 50 MiB is refused.
- `generate_app_manifest` could return XML that no parser accepts (a control character in the name or description); it now
  refuses such text like the packaging endpoint, with one shared check.
- `list_versions` was titled "Get XSD schema of Petriflow language" (a copy of `get_schema`).

### Removed

- esbuild, `build.mjs` and the bundled build output.
- The public `/health` endpoint (moved to the internal port) and the `409` answer of the sync endpoint in `LOCAL` mode.
- The unused `@xmldom/xmldom` dependency, unused storage helpers (`FileType`, `read`, `write`, `delete`), three duplicate
  release path checks (`StorageService` is the one guard), the `utils` and `schema.service` wrappers, dead XSD severity
  logic, and the free-text log lines replaced by events.
- The direct dependencies `@opentelemetry/exporter-trace-otlp-http` and `@opentelemetry/semantic-conventions` (the SDK brings
  both itself); unused code `StorageService.listInstalledVersions`, `CacheService.delete` and `GroovyBudget.remaining`.
## [1.1.2] - 2026-11-20

### Added

- NAE is upgraded to v7.1.0; the Groovy `ActionDelegate` surface now exposes the group API (`findGroupByIdentifier`,
  `findGroups`, `createGroup`, `deleteGroup`, `saveGroup`, and the group membership methods).

### Changed

- `get_action` accepts the suffixed entries returned by `list_actions` (`choose-1`, `make-on`) in addition to base
  definition names, and returns the requested name.
- The Groovy action validator rewrites fully-qualified `com.netgrif.application.engine…` type references to the
  matching stub, so actions that name NAE classes (such as `MenuItemBody` in menu imports) validate.

### Fixed

- Stub types accept no-arg and variadic constructor calls, so valid actions that pass `i18n(...)` results into NAE
  constructors are no longer rejected.
- Unknown actions and out-of-range alternatives report `Action … not found` instead of a `TypeError`.

## [1.1.1] - 2026-11-17

### Added

- The `valid-process-identifier` semantic rule checks the root process id. Without an application context it accepts a
  plain safe id or `<appId>/<processId>`; with `appId` it requires the matching application prefix.
- `validate_process` accepts an optional `appId` to validate a process in application context.
- The public landing page documents the application packaging endpoints, limits, and examples.

### Changed

- Application packages now write process XMLs under `processes/<appId>/<processId>.xml`, and process ids must be scoped
  to the package application. Provided `manifest.xml` files must carry an `app_id` and scoped `processes` that match the
  uploaded set.
- Uploaded process basenames no longer determine ZIP paths; duplicate process ids remain rejected.

## [1.1.0] - 2026-11-06

### Added

- Application packaging: `POST /applications/package` and its batch endpoints build cloud NAE application ZIPs, and the
  `generate_app_manifest` MCP tool generates `manifest.xml`.
- Optional `validate=true` for one-shot and batch packaging validates uploaded processes against the active Petriflow
  version before packaging.
- `components-definitions.json` in release archives is now validated when present and optional when absent, so
  `list_components` and `get_component` serve it for versions that publish it.
- The LOCAL snapshot install warns when its version is already stored instead of silently keeping the stored files.

### Changed

- `PETRIFLOW_MODE` now defaults to `LOCAL`, using the bundled snapshot without contacting GitHub. `REMOTE` is opt-in
  while `petriflow/petriflow` releases do not publish `petriflow-vX.Y.Z.zip` assets. Set `PETRIFLOW_MODE=REMOTE` to
  keep the previous default behavior; `POST /admin/petriflow/sync` now returns HTTP 409 unless REMOTE is set.
- `list_components` returns an empty list and `get_component` reports that components are not available for versions
  whose archive does not publish component definitions, instead of failing with a missing-file error.
- MCP tool names now use snake_case (`list_versions`, `validate_process`, …) to match the registered identifiers.
- Action validation upgraded to Groovy 5.0.5; the stripped `ActionDelegate` is generated from the pinned NAE source.
- Batch packaging now sweeps expired batches before capacity checks and counts the manifest when enforcing package-size
  limits.
- Dynamic DSL validation now rejects wrong argument counts and concrete type mismatches while still accepting `def`
  arguments.

### Fixed

- Component `params` are validated against the tool output schema.

## [1.0.0] - 2026-11-01

### Added

- MCP server over HTTP with 13 Petriflow tools, 11 resources, process validation, and Groovy action validation.
- LOCAL snapshot mode and REMOTE release synchronization with an admin sync endpoint.
- CI/CD workflows, Docker image, and a runtime bundle published with each GitHub Release.
- Startup feature flags for validation rules and tools.

### Changed

- Runtime upgraded to Node.js 26 and XML validation moved to the native `libxmljs5` module.

# Observability

The server is built to be operated as a service: JSON logs with a stable event taxonomy, request ids, OpenTelemetry
metrics and traces, and probes on a separate internal port. Logs are always on. Metrics and traces cost nothing until an
`OTEL_*` exporter is configured.

## Logs

Logs are [Pino](https://getpino.io) JSON lines on stdout. Every line has:

| Field | Meaning |
|---|---|
| `level` | Text level (`info`, `warn`, …), from `LOG_LEVEL` |
| `time` | ISO-8601 UTC |
| `service.name` | `petriflow-mcp` |
| `service.version` | Server version |
| `deployment.environment` | `DEPLOY_ENV`; omitted when unset |
| `host.name` | `HOSTNAME`; omitted when empty |
| `pid` | Process id |
| `event` | Stable machine-readable name (below) |
| `msg` | Human-readable text |
| `reqId` | Request id, on request-scoped lines |

Alert on `event`, never on `msg`. With OpenTelemetry tracing enabled, lines written inside a span also carry `trace_id`,
`span_id` and `trace_flags`.

The HTTP framework's own "Server listening at …" lines are suppressed (they have no `event` field and would be logged once
per interface); `app.start` is the stable startup line and carries the addresses.

### Request ids

Every response carries `X-Request-Id`. A valid incoming header (up to 128 characters of `[A-Za-z0-9._-]`) is kept,
anything else is replaced by a UUID. The id is the `reqId` of the `http.request` line, of the `mcp.call` line of the same
request, and of the `requestId` in JSON error bodies, so a user can quote the id from a failing response and support can
find every line of that request.

### Access log

One `http.request` line per request on both listeners. `/health`, `/ready` and
`/metrics` are not logged (probes would drown real traffic).

| Field | Meaning |
|---|---|
| `method`, `route`, `status` | `route` is the route template (`/applications/package/batches/:batchId`) or `unmatched`, never the URL |
| `duration_ms` | Time to the response |
| `bytes_in` | `Content-Length` of the request, or 0 |
| `bytes_out` | Bytes written to the socket for this response, headers included |
| `ip` | Client address after `TRUST_PROXY` |
| `user_agent` | First 200 characters |

Level: `info` below 400, `warn` for a 4xx on a matched route, **`debug` for a 4xx on a route nobody registered**
(`route: "unmatched"`: scanner noise would otherwise write one warning per probe), `error` for 5xx. `http.error` (error
level, with `err` and stack) accompanies 5xx responses raised inside the server; the client only sees
`{"status":"error","error":"Internal error","requestId":…}`.

Two blind spots of an `onResponse`-based log are covered separately, because they are exactly the abusive traffic:

- **Aborted requests.** When the client closes the connection before the response is complete (an aborted upload, a
  slow-loris connection cut by a timeout) the `http.request` line is written at `warn` with `aborted: true` instead of
  `status` and `bytes_out`; the request is not logged a second time if its handler still finishes.
- **Requests Node rejects before routing** (malformed request line, oversized headers, header or request timeout) get
  `http.client_error` (`warn`): the error `code` (never the bytes) and `ip`, at most 10 per minute per listener, with
  `suppressed` carrying the number dropped since the previous line. `ECONNRESET` is not logged. The server still
  answers 400, 408 or 431 and closes the socket. There is no metric for these yet.

### Events

| Event | Level | Fields | When |
|---|---|---|---|
| `config.effective` | info | `config` | Startup; the whole configuration without Valkey credentials (`valkey.configured` is a boolean) and without the JVM options (`groovy.javaOptsLength` only: they can carry `-Dname=secret`) |
| `config.unknown_features` | warn | `features` | `PETRIFLOW_DISABLED_*` names that match nothing |
| `config.trust_proxy_off` | warn | – | `TRUST_PROXY=false` while a per-client quota is on and `HOST` is not a loopback address: behind a proxy all clients share one quota |
| `config.public_request_timeout_off` | warn | – | `HTTP_REQUEST_TIMEOUT_MS=0` |
| `runtime.init` | info | `mode` | Data initialisation starts |
| `version.local` | info | `version` | `LOCAL` mode picked the snapshot version |
| `snapshot.installed`, `snapshot.replaced` | info | `version`, `files` | Snapshot copied into storage (`replaced`: a stored copy of the same version with different content was swapped) |
| `snapshot.unchanged` | debug | `version` | The stored copy already has identical content (a restart, or another instance on a shared volume installed it first); nothing is written |
| `release.sync_completed` | info | `discoveredVersions`, `downloadedVersions`, `alreadyInstalledVersions`, `failedVersions` | `REMOTE` synchronization finished |
| `release.install_failed` | warn | `version`, `reason` (≤ 500 chars) | One release could not be installed |
| `runtime.sync_incomplete` | warn | context of the failure | `REMOTE` startup synchronization failed; the server continues |
| `cache.unreadable` | warn | `err`, `file` | A damaged `cache.json` was ignored |
| `app.start` | info | `address`, `port`, `host`, `internalPort`, `internalHost`, `mode`, `cache` | Both listeners are up (`address` is the public one) |
| `app.start_failed` | error | `err` (a listener or data-source failure), or `code` (errno) and `storageDir` (the storage directory is unusable; checked before anything else loads) | Startup failed; the process exits 1. An invalid configuration is the exception: it prints only the aggregated `Invalid configuration:` message on stderr, no log line |
| `http.request` | debug/info/warn/error | see above (`aborted: true` instead of `status`/`bytes_out` for an aborted request) | Every non-probe request |
| `http.client_error` | warn | `code`, `ip`, `suppressed` | Node rejected a request before routing; rate limited, see above |
| `http.error` | error | `err` | A 5xx raised inside the server |
| `mcp.call` | info/debug/warn/error | `mcp.method`, `mcp.tool`, `outcome`, `duration_ms`, `reqId`, `result_bytes`, and for the validators `valid`, `errors`, `warnings` | One per MCP operation (below) |
| `validation.completed` | info | `source` (`mcp`/`package`), `version`, `valid`, `errors`, `warnings`, `actions`, `functions`, `duration_ms` | A validation verdict (also "XML not well-formed"); not for busy, timeout or abort |
| `groovy.daemon.start` | info | `slot`, `command` | A daemon process is spawned |
| `groovy.daemon.ready` | info | `slot`, `startup_ms` | The daemon printed its ready line |
| `groovy.daemon.timeout` | warn | `slot`, `phase` (`job`/`start`), `timeout_ms` | A job or a start exceeded its timeout; the daemon is replaced |
| `groovy.daemon.exit` | error | `slot`, `code`, `reason`, `was_ready` | A daemon was lost for another reason |
| `groovy.daemon.restart` | info | `slot` | A ready daemon was replaced after a fault |
| `groovy.daemon.recycle` | info | `slot` | A daemon was replaced on an operator's request (`POST /admin/groovy/restart`); not a fault, nothing is counted as a restart |
| `groovy.daemon.restart_scheduled` | warn | `slot`, `failures`, `delay_ms` | A daemon failed to start; a background restart is scheduled after `min(1 s · 2^(failures−1), 30 s)`. A request that arrives sooner starts it at once |
| `groovy.daemon.stderr` | warn/debug | `slot`, `line` (≤ 500 chars) | Daemon stderr; warn when it looks like an exception |
| `groovy.daemon.stderr_suppressed` | warn | `slot`, `limit_per_minute` (20) | Stderr rate limit reached; one line per minute window, the rest is dropped |
| `groovy.daemon.protocol` | warn | `slot`, `detail`, `line` (≤ 500 chars) | Unexpected output from a daemon |
| `groovy.queue.busy` | warn | `pending`, `max_queue`, `source`, `suppressed` | A job was refused because the queue is full; at most one line per second, `suppressed` counts the ones skipped |
| `groovy.warmup_failed` | warn | `reason` | The startup warm-up compile failed (no Groovy, for example) |
| `groovy.nice_unavailable` | warn | – | `nice` is missing; Groovy starts without lowering its priority |
| `package.completed` | info | `kind` (`oneshot`/`batch`), `processes`, `bytes`, `validate`, `duration_ms` | A ZIP was built |
| `package.rejected` | warn | `reason`, `status` | A packaging request was turned away |
| `batch.created` | info | `validate`, `manifest` | A batch was created |
| `batch.completed` | info | `processes`, `bytes` | A batch was completed |
| `batch.cancelled` | info | – | A batch was cancelled |
| `batch.expired` | info | `count` | The sweep removed expired batches (inline expirations during a store call are not logged) |
| `package.response_timeout` | warn | – | A packaging response was not written within `PACKAGE_RESPONSE_TIMEOUT_MS`; the socket was destroyed and the slots freed |
| `batch.content_mismatch` | error | `expected`, `found` | `complete` found fewer stored processes than the batch counted (a store lost data); answered 503, the batch is kept |
| `batch.store_unavailable` / `batch.store_started` | error / info | `err` (the connect or import failure; no batch id exists yet) | The store could not start (for example Valkey unreachable at the first batch request) / it started after a failure |
| `batch.store_error` / `batch.store_recovered` | error / info | `code` (errno), `syscall` (**no** `err`, no path) | A filesystem store operation failed (disk full, permissions, …) / works again |
| `package_batch_store_error` / `package_batch_store_recovered` | error / info | `errorClass` (a sanitised class name; no message or stack) for a command failure; `err` for a failed first connection | A Valkey store command or connection failed / works again |
| `package_batch_timeout_settled` | warn | `operation` (`add`/`create`), `applied` | A payload command to Valkey timed out and the batch was read to find out whether it had been applied |
| `batch.sweep_failed` / `batch.sweep_recovered` | error / info | `errorClass` | The periodic sweep failed / works again |
| `batch.meta_damaged` | warn | – | A batch directory had a damaged `meta.json` and was ignored |
| `batch.dir_unwritable`, `batch.dir_writable` | error / info | `code` (errno), `err` | The readiness probe of `PACKAGE_BATCH_DIR` changed state (written once per change) |
| `telemetry.prometheus_unavailable` | warn | – | `OTEL_METRICS_EXPORTER` names `prometheus` but the SDK did not start; `/metrics` is not served |
| `telemetry.diag` | warn/error | `detail` (≤ 200 chars), `error_name`, `error_code`, `suppressed` | The OpenTelemetry SDK or an exporter reported a problem (collector unreachable, export timeout). At most one line per message class per minute; `suppressed` counts the lines dropped in the previous minute. Not emitted when you set `OTEL_LOG_LEVEL` (the SDK then writes its own diagnostics to the console) |
| `admin.mode` | info | `mutating`, `cluster` | Startup: whether the admin API can change anything (`ADMIN_TOKEN` is set) and whether its control plane is shared through Valkey |
| `admin.control_plane_error` / `admin.control_plane_recovered` | error / info | `errorClass` (no message: it can carry addresses) | The shared control plane could not reach Valkey (written once when the outage starts) / reaches it again. The last state stays in force meanwhile |
| `admin.state_rejected` | error | – | The state stored in Valkey is not valid (shape or limits) and is ignored; once until a valid one is read |
| `admin.command` | info | `type`, `seq` | This replica carried out a cluster command (`drain`, `resume`, `groovy_restart`) |
| `admin.command_failed` | warn | `type`, `seq`, `errorClass` | A cluster command failed; the commands after it still run |
| `admin.action` | info | `action`, `scope`, `outcome`, `reqId`, `count` (where it means something) | One per mutating admin call. Never carries names, references, reasons or any other input. `action` is one of `drain`, `resume`, `groovy_restart`, `batch_delete`, `batch_sweep`, `batch_purge`, `flags`, `maintenance`, `log_level`, `sync`; `outcome` one of `ok`, `invalid`, `conflict`, `error` |
| `admin_ui.stylesheet_missing` | warn | – | Startup: the admin console is served without its generated stylesheet `app.css` (the build step was skipped); the console works but is unstyled |
| `admin.auth_failed` | warn | `reason` (`missing`/`invalid`), `suppressed` | An `/admin` request had no or a wrong token; at most 10 lines per minute. The header value is never logged |
| `admin.store_error` | warn | `errorClass` | An admin call could not use the batch store; the class name only, never the message |
| `admin.log_level` | info | `level`, `reverted` | A temporary log level took effect, or the configured level came back |
| `admin.listener_failed` | warn | `errorClass` | A listener of the admin runtime state threw; the change itself was applied |
| `shutdown.draining` | info | `signal`, `delayMs` | `SIGTERM`/`SIGINT` received; readiness is 503 |
| `shutdown.skip_delay` | info | `signal` | A second signal during the delay: the delay ends and the graceful drain starts at once |
| `shutdown.closing` | info | `graceMs` | Listeners stopped; draining |
| `shutdown.forced` | error / warn | `graceMs` or `signal` | Grace elapsed (error), or a signal while draining (warn) |
| `shutdown.duplicate_signal` | info | `signal` | A signal after the shutdown has finished |
| `shutdown.close_services_timeout` | warn | `limitMs` (2000) | Closing the services (Groovy pool, telemetry) took longer than the cap; the process exits anyway |
| `shutdown.close_failed`, `shutdown.close_services_failed`, `shutdown.destroy_failed` | error | `err` | A close step failed |
| `uncaughtException`, `unhandledRejection` | fatal | `err` | The process exits 1 |

**`mcp.call`** is emitted for every MCP operation that reaches the tool layer. Levels: `info` for a successful tool
call, `debug` for other successful methods (`tools/list` and the like are noisy), `warn` for a non-ok outcome, `error`
for a thrown error that is not an abort. Lines with a non-`ok` outcome are limited to 10 per outcome per 10 seconds (a busy validator or a flood of bad calls would otherwise write one warning per request); the first line of the next window carries `suppressed` with the number dropped. The metrics and spans still count every call. `outcome` is one of `ok`, `error`, `rejected_limits`, `busy`, `timeout`,
`aborted`, `disabled` (an operator switched the tool off, or validation is in maintenance). `mcp.tool` is a registered tool name or `unknown`. A request the MCP layer rejects **before** the tool runs
(input schema violations, unknown tool names) has no `mcp.call` line, no tool metric and no span; it is visible only as an
`http.request` line with status 200.

**`package.rejected` reasons** (a closed set, also the metric label): `size`, `count`, `quota`, `busy`, `timeout`, `invalid`,
`validation_unavailable`, `store`, `aborted`, `maintenance` (an operator switched packaging off, 503 with `Retry-After: 30`). 413 maps to `size` (or `count` for the process-count limit), 408 to `timeout`,
429 to `quota`, a client disconnect (499, not delivered) to `aborted`, validator failures to `validation_unavailable`, storage
failures to `store`, other 503s to `busy`; everything else, including a 404 for an unknown batch, is `invalid`.

### Privacy guarantees

Checked on the log output at `LOG_LEVEL=trace`, against the built server:

- Request bodies, process XML, action code, uploaded content, file names, form fields, query strings and raw URLs never
  appear in a log line (the access log uses the route template).
- `Authorization`, `Cookie`, `X-Api-Key` and `Set-Cookie` headers are redacted (`[Redacted]`) at the known paths: `req.headers`,
  `res.headers`, a top-level `headers` and the multipart parser's `busboyOptions.headers`, which is logged at trace level. The
  paths are exact (wildcard redaction made every line about four times slower) and the server logs no headers object of its
  own; headers logged under any other key would not be redacted.
- **Batch ids are never logged** (the id is the bearer capability for the batch).
- Daemon stderr and protocol text, which can echo user code, is clipped to 500 characters and rate limited.
- Stack traces are logged for 5xx errors only; clients never receive them.
- The client address (`ip`) is logged by the access log. Treat it as personal data under your retention rules, and note that
  the batch stores keep the client key (the IPv4 address, or the `/64` prefix of an IPv6 client) for the lifetime of the
  batch: in `meta.json` (filesystem) or the `client` field of the batch hash (Valkey). It is never logged.
- Store errors are logged without paths, keys, messages or stacks (errno `code` and `syscall`, or a sanitised class name), so
  a batch id cannot appear in them; they are written when a failure starts and once on recovery, not per request.
- `GROOVY_JAVA_OPTS` is not printed (`config.effective` carries only its length).
- Telemetry SDK diagnostics reach the log as `telemetry.diag` with a clipped `detail`; raw payloads and stacks are never
  logged.
- Valkey credentials are never logged (`config.effective` omits them).

## Metrics

Metrics use the OpenTelemetry Metrics API and are no-ops until an SDK is started (see [OpenTelemetry](#opentelemetry)). The
first column below is the OpenTelemetry name; the Prometheus exporter turns dots into underscores, adds `_total` to
counters and `_bucket`/`_sum`/`_count` to histograms (`mcp.tool.calls` → `mcp_tool_calls_total`,
`mcp.tool.duration` → `mcp_tool_duration_bucket`). It adds **no unit suffix**: the histogram is `mcp_tool_duration`, not
`mcp_tool_duration_milliseconds`, and `http_server_request_duration`, not `…_seconds`. The Labels column lists the label names
as they appear in the scrape. No metric label carries a batch id, IP, URL, file name or other user input.

**Units differ between the duration histograms**: `http.server.request.duration` is in **seconds**; `mcp.tool.duration` and
`validation.duration` are in **milliseconds** (so a p95 of `0.3` is 300 ms for the first and 0.3 ms for the others).
`/metrics` states the unit of each family in its `# UNIT` line, and the Unit column below matches it.

| Metric | Type | Unit | Labels | Notes |
|---|---|---|---|---|
| `mcp.tool.calls` | counter | `{call}` | `tool`, `outcome` | `tools/call` only; not seen for calls the MCP layer rejects before the tool runs |
| `mcp.tool.duration` | histogram | ms | `tool` | buckets 5 ms … 30 s |
| `validation.duration` | histogram | ms | `source` | `source` is `mcp` or `package`; recorded for process verdicts (`validate_process`, packaging), not for `validate_action` |
| `groovy.queue.length` | gauge | `{job}` | – | jobs waiting plus running |
| `groovy.jobs.inflight` | gauge | `{job}` | – | jobs running now |
| `groovy.job.timeouts` | counter | `{timeout}` | – | job timeouts (not start timeouts) |
| `groovy.daemon.restarts` | counter | `{restart}` | – | daemons replaced after a fault |
| `package.uploads.active` | gauge | `{request}` | – | uploads being buffered, per process |
| `batches.open` | gauge | `{batch}` | – | from the store's `stats()`; 0 until the lazily created store exists |
| `batches.retained.bytes` | gauge | By | – | from the store's `stats()` |
| `package.rejected` | counter | `{request}` | `reason` | same closed set as the log event |
| `package.bytes` | histogram | By | – | built package size; buckets 1 KiB … 50 MiB |
| `admin.actions` | counter | `{action}` | `action`, `outcome` | admin API calls: the mutating actions of the `admin.action` event, and `action="auth"` with `outcome="denied"` for a refused token. Closed sets, no input |
| `nodejs.eventloop.delay.p99` | gauge | ms | – | event loop lag above the 20 ms timer resolution (an idle process reads 0), p99 of the latest window; see below |
| `process.memory.rss` | gauge | By | – | resident set size |
| `build.info` | gauge | 1 | `version` | constant 1 |
| `http.server.request.duration` | histogram | s | `http_request_method`, `url_scheme`, `network_protocol_version`, `http_route`, `http_response_status_code` | from the HTTP instrumentation; `http_route` is the route template, `/*` or absent for unmatched requests, unknown methods are `_OTHER` |

`outcome` values: `ok`, `error`, `rejected_limits`, `busy`, `timeout`, `aborted`, `disabled`. If the batch store cannot answer, the two
`batches.*` gauges are skipped for that collection.

**Series appear on first use.** A counter or histogram has no series until it is first recorded (`groovy_job_timeouts_total`,
`groovy_daemon_restarts_total`, `package_rejected_total` and the others), so an alert on `increase(...)` of a quiet counter
evaluates to nothing, not 0: write `increase(x[10m]) or vector(0)` where an absent series must read as zero.

**Event loop gauge.** `nodejs.eventloop.delay.p99` is read from a Node `monitorEventLoopDelay` histogram. The timer starts
at the first collection (a process with no metrics reader never runs it) and the histogram is read and emptied at most every
5 seconds, whichever reader asks, so an OTLP exporter and Prometheus scrapers see the same value: the p99 of the latest
window, which is between 5 seconds and the longest interval between two collections. A single stall that falls between two
reads of a slow reader can be missed; alert on a sustained value.

## Traces

Spans exist only when a traces exporter is configured. Probes (`/health`, `/ready`, `/metrics`) are not traced.

**Incoming trace context is ignored by default.** The server is meant to be public, and a caller-supplied `traceparent` with
the sampled flag would override your sampling ratio (every request of such a caller is exported) and let any client choose
trace ids in your backend. The default is `OTEL_PROPAGATORS=none`: every request starts its own trace, sampled by
`OTEL_TRACES_SAMPLER`. Set `OTEL_PROPAGATORS=tracecontext` (or `tracecontext,baggage`) only behind an ingress you trust to set
or strip the header; with it, the caller's trace is continued and `parentbased_*` samplers follow the caller's decision. Without
trace-id based request ids, `X-Request-Id` is the correlation key for callers.

| Span | Parent | Attributes |
|---|---|---|
| HTTP server span (`POST`, renamed to the route) | none (see above) | request method, scheme, status code, `http.route`, `url.path` (the route template or `unmatched`) |
| `request` | HTTP server span | `http.route`, `url.path` (the route template or `unmatched`) |
| `mcp <method> [<tool>]` (`mcp tools/call validate_action`, `mcp tools/list`) | `request` | `mcp.method`, `mcp.tool` (registered names only), `outcome`; status ERROR when `outcome=error` |
| `validation.run` | the active span (MCP call or packaging request) | `source`, `version`, `valid`, `errors`, `warnings`, `actions`, `functions` |
| `groovy.job` | the active span at submit time | `source`, `queue_wait_ms`, `duration_ms`, `result` (`ok`, `invalid`, `timeout`, `daemon_exit`, `dropped`, `aborted`), `timeout`; ERROR unless `ok`/`invalid` |
| `package.build` | the active span | `processes`, `bytes` |
| `package.zip` | `package.build` | `entries`, `bytes` |

The trace context does not cross into the JVM. Busy rejections create no `groovy.job` span (they are counted in
`mcp.tool.calls{outcome="busy"}` and the `groovy.queue.busy` log). In `REMOTE` mode outgoing GitHub requests get client
spans. Query strings, `Authorization`, `Cookie`, action code and batch ids do not appear in any exported span.

**What a span never carries.** `url.path` is the route template (`/applications/package/batches/:batchId`) or `unmatched`:
the raw path of a request that matched no route (a scanner's `/wp-admin/…`, anything a client makes up) is never exported.
These attributes are blanked (exported as empty strings) on HTTP server spans: `url.query`, `url.full`, `http.url`,
`http.target`, `server.address` and `server.port` (they derive from the client's `Host` header), `client.address`,
`network.peer.address`, `network.peer.port` and `user_agent.original`. The client address and user agent are still in the
access log (`http.request`); put them in traces only through your own ingress. The resource carries `service.name`,
`service.version`, `service.instance.id`, `deployment.environment` and your `OTEL_RESOURCE_ATTRIBUTES`; it does **not**
carry `host.id`, `host.name`, `process.owner`, `process.command`, `process.command_args` or `process.executable.path`
because the default resource detectors are replaced (see `OTEL_NODE_RESOURCE_DETECTORS` below).

## OpenTelemetry

### How it starts

The image preloads the telemetry module with
`NODE_OPTIONS=--require /app/dist/ts/telemetry/telemetry.js`, and the server also loads it first on startup as a safety net
(loading it twice is harmless). The SDK starts **only if** `OTEL_SDK_DISABLED` is not `true` **and** at least one signal has
an exporter:

- `OTEL_TRACES_EXPORTER` or `OTEL_METRICS_EXPORTER` names an exporter other than `none`, **or**
- `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` is set.

Without that, no OpenTelemetry package is even loaded, so an unconfigured deployment pays nothing. A signal with no
exporter stays off. SDK and exporter errors (a collector that refuses connections or times out) are logged as `telemetry.diag`, at most one line
per message class per minute; otherwise they would be silent. A failing telemetry setup never stops the service: it writes
`telemetry: failed to start OpenTelemetry, continuing without it: …` to stderr. The logs signal is forced to
`OTEL_LOGS_EXPORTER=none` unless you set it; logs stay on stdout and correlate by `trace_id`/`span_id`.

### Variables

| Variable | Use |
|---|---|
| `OTEL_TRACES_EXPORTER` | `otlp`, `console`, `zipkin`, `none` |
| `OTEL_METRICS_EXPORTER` | comma list of `otlp`, `console`, `prometheus`, `none` |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | Collector URL; setting one switches the signal to `otlp` when no exporter is named |
| `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_TIMEOUT` | Headers (a secret) and timeout |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | Traces: `http/protobuf` (default) or `grpc`. **Metrics are always OTLP/HTTP (JSON).** |
| `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG` | Sampling, for example `parentbased_traceidratio` and `0.05` |
| `OTEL_PROPAGATORS` | Default **`none`**: incoming `traceparent`/baggage are ignored (see [Traces](#traces)). `tracecontext` or `tracecontext,baggage` to opt in behind a trusted ingress |
| `OTEL_NODE_RESOURCE_DETECTORS` | Default `serviceinstance,env`. Set `host`, `process` or `all` to also export machine id, OS user and command line |
| `OTEL_METRIC_EXPORT_INTERVAL` | ms, default 60000 |
| `OTEL_METRIC_EXPORT_TIMEOUT` | ms, default 30000, capped at the interval |
| `OTEL_SERVICE_NAME` | Default `petriflow-mcp` |
| `OTEL_RESOURCE_ATTRIBUTES` | Win over the defaults; `DEPLOY_ENV` sets `deployment.environment` |
| `OTEL_SDK_DISABLED`, `OTEL_LOG_LEVEL`, `OTEL_BSP_*` | Switch off, SDK diagnostics on the console (replaces the `telemetry.diag` log line), span processor tuning |

The OTLP metrics exporter is the HTTP one. If your collector only accepts gRPC for metrics, point the metrics at an HTTP
receiver or use Prometheus; `OTEL_EXPORTER_OTLP_PROTOCOL=grpc` affects traces only.

### Prometheus

```bash
OTEL_METRICS_EXPORTER=prometheus      # or otlp,prometheus
```

No extra listener is started: `GET /metrics` is served by the **internal** listener (`INTERNAL_PORT`, default 9090) next to
`/health` and `/ready`, in the Prometheus text format. The public port answers 404 for it. `/metrics` is not access-logged
and not traced. Setting `OTEL_METRICS_EXPORTER=prometheus` alone does not start tracing.

### `NODE_OPTIONS`

A `NODE_OPTIONS` you set at run time (`docker run -e`, Kubernetes `env`) **replaces** the image's value. To keep the
preload, repeat it:

```bash
NODE_OPTIONS="--require /app/dist/ts/telemetry/telemetry.js --max-old-space-size=384"
```

Even without it, the server starts the SDK itself, but the preload is the documented route because it also covers anything
loaded before the server's own startup. The Groovy daemons never inherit `NODE_OPTIONS` (their environment is a short
allow-list).

## Dashboards and alerts

Suggested starting points; thresholds are proposals to tune against your traffic. The alert rules themselves belong to the
deployment repository. The queries use the Prometheus names and labels exactly as `/metrics` exposes them (every name and
label below was checked against a scrape of the running server). `http_server_request_duration` is in seconds, `mcp_tool_duration` in
milliseconds.

| Alert or SLO | Signal | Proposed threshold |
|---|---|---|
| Availability SLO 99.9 % on `/mcp` | `sum(rate(http_server_request_duration_count{http_route="/mcp",http_response_status_code=~"5.."}[5m])) / sum(rate(http_server_request_duration_count{http_route="/mcp"}[5m]))` | burn-rate alerts on a 99.9 % objective |
| 5xx ratio | `sum(rate(http_server_request_duration_count{http_response_status_code=~"5.."}[5m])) / sum(rate(http_server_request_duration_count[5m]))` | > 1 % for 5 min (page) |
| Latency, non-validator tools | `histogram_quantile(0.95, sum by (le) (rate(mcp_tool_duration_bucket{tool!~"validate_.*"}[5m])))` | > 300 ms for 10 min (ticket) |
| Latency, validators | `histogram_quantile(0.95, sum by (le) (rate(mcp_tool_duration_bucket{tool=~"validate_.*"}[5m])))` | > 2000 ms for 10 min (ticket) |
| Readiness flapping | `/ready` transitions (orchestrator) | > 3 changes in 10 min |
| Groovy daemon restarts | `increase(groovy_daemon_restarts_total[10m]) or vector(0)` | > 3 |
| Groovy job timeouts | `increase(groovy_job_timeouts_total[10m]) or vector(0)` | > 5 (ticket) |
| Groovy queue backlog | `groovy_queue_length` | > 50 for 2 min (page); `GROOVY_MAX_QUEUE` defaults to 100 |
| Validator saturation | `increase(mcp_tool_calls_total{outcome="busy"}[5m])` | > 0 for 10 min |
| Event loop | `nodejs_eventloop_delay_p99` | > 200 ms for 5 min |
| Memory | `process_memory_rss` / container limit | > 85 % for 10 min |
| Packaging pressure | `rate(package_rejected_total{reason="busy"}[5m])` rising; `package_rejected_total{reason="store"}` above 0 | ticket; page when store errors persist 5 min |
| Batch storage | `batches_retained_bytes` against `PACKAGE_MAX_RETAINED_BYTES` | > 80 % |
| Restarts | pod restart count (orchestrator) | > 2 in 15 min |
| Version skew | `count(build_info) by (version)` | > 1 version for > 1 h after a rollout |

**Log-based alerts** (events): `groovy.daemon.exit`, `groovy.daemon.restart_scheduled` (repeating), `groovy.warmup_failed`,
`batch.dir_unwritable`, `package_batch_store_error`/`batch.store_error`/`batch.store_unavailable` (an error line without a
later `*_recovered`/`batch.store_started` means the outage continues), `batch.content_mismatch`, `shutdown.forced`,
`shutdown.close_services_timeout`, `config.trust_proxy_off` (once, at startup), and `app.start_failed`. A rising rate of
`http.client_error` or of `http.request` with `aborted:true` points at slow-client or malformed-request traffic.

### Service level objectives

| Objective | Target |
|---|---|
| Availability of `/mcp` | 99.9 % non-5xx |
| p95 latency, discovery and data tools | < 300 ms |
| p95 latency, `validate_action` and `validate_process` | < 2 s |

These are proposals. The measured host numbers in [Capacity](operations/capacity.md) (p95 100–200 ms for reads, about
300 ms for validators at moderate load) leave room for them on adequate CPU, but they were not measured on the release image.

## Known gaps

- Schema-rejected tool calls and unknown tool names never reach the tool layer: no `mcp.call`, no tool metric, no span.
- Batches that expire inside a store call are not logged as `batch.expired`.
- Metrics over OTLP are HTTP/JSON only.
- Counters have no series until they are first incremented (see Metrics).
- `http.client_error` and aborted requests have no metric, only the log lines (the client-error line is limited to 10 per
  minute per listener, in memory).
- Blanked span attributes are exported as empty strings, not removed.
- Only `groovy.job.timeouts` and `groovy.daemon.restarts` were not verified against a scrape (they need a fault to appear).
- Redaction paths are exact: headers logged under a key other than the ones listed under Privacy guarantees are not redacted.

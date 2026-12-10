# Troubleshooting

This page has two parts: [Using the server](#part-1-using-the-server) for people connecting an AI client or calling the
HTTP endpoints, and [Running the server](#part-2-running-the-server) for the administrators who operate it.

Every HTTP response carries an `X-Request-Id` header, and the same value is the `reqId` of the `http.request` and
`mcp.call` log lines and the `requestId` of JSON error bodies. If you use a server run by someone else, quote that id when
you report a failure; if you run the server, search the logs for it (see
[Observability](operations/observability.md#request-ids)).

## Part 1: Using the server

### Clients cannot connect

- Use the exact path `http://host:3000/mcp` (or the HTTPS URL your administrator gave you).
- In Docker, publish the port (`-p 3000:3000`); the image binds `0.0.0.0` internally. The health endpoints are on 9090.
- Behind a proxy, disable response buffering — MCP streams over `GET /mcp`.
- Browser-based MCP clients: `/mcp` answers `Access-Control-Allow-Origin: *` on actual responses, but **`OPTIONS /mcp` is a
  `404` without CORS headers**: the server does not answer CORS preflights for `/mcp`, so a browser page that sends a JSON
  `Content-Type` cannot call it cross-origin. This is deliberate (MCP clients and server-side proxies are the callers);
  browser integrations go through their own backend or a gateway that terminates CORS. The packaging endpoints answer
  their own preflight for the origins listed in `CORS_PACKAGING_ORIGINS`.
- A `413` on `/mcp` means the request body exceeded 1 MiB.
- `/health`, `/ready`, `/metrics` and `/admin/*` are **not** on the public port: a `404` there means you called port 3000
  instead of the internal port.

### Validation reports errors I do not understand

- `rule: "xml"` — the document is not well-formed (the message includes the parser position), or the
  [XML guard](using/validation.md#xml-guard) refused it (`XML was rejected: …`: more than 256 attributes on an element, a
  `DOCTYPE`, UTF-16/32 or a non-UTF-8 `encoding=`).
- `rule: "xsd"` — the document does not match the schema for the requested version. Confirm the version in the document
  matches the `version` argument.
- A named rule — read the rule description in [Validation](using/validation.md) and the `path` field for the location.

An `action-validation` issue that names `GROOVY_MAX_ACTION_CHARS`, `GROOVY_MAX_ACTIONS_PER_DOCUMENT` or
`GROOVY_MAX_REQUEST_CHARS` is a configured size limit, not a compile error; so are `nested more than 128 levels deep` and
`Calling macro is not allowed` (also `buildFromCode`, `buildFromString`, `buildFromSpec`, `GQ`, `GQL`). A final
`N more issues omitted` entry means the 200-issue cap was reached.

If the validators answer `validator busy/unavailable` immediately, see the next section.

### Validator busy

An MCP error `validator busy/unavailable, retry later`, or a packaging `503` with validation, means the Groovy pool could
not answer: the queue was full (`groovy.queue.busy`), a compile exceeded `GROOVY_JOB_TIMEOUT_MS` (`groovy.daemon.timeout`),
or the daemon was lost (`groovy.daemon.exit`). It is never a verdict on your document. Retry shortly. If one document
always times out, it is too expensive to compile. A timeout or crash fails only the job running on that daemon; jobs
waiting behind it are moved to another daemon once, and get the same error only if they are displaced twice.

If you run the server: a persistently full queue means you need more replicas or CPU (see
[Scaling](operations/scaling.md)). If the validators answer `validator busy/unavailable` immediately and `/ready` is 503
with `groovy`, Java or Groovy is not working on the host. Use the published Docker image, which includes both, or set
`PETRIFLOW_DISABLED_RULES=action-validation` to keep `validate_process` usable without Groovy.

### `429`, `503`, `408` from the packaging endpoints

| Status | `Retry-After` | Cause | What to do |
|---|---|---|---|
| `429` | 5 s | This client already has the maximum concurrent packaging requests (`PACKAGE_MAX_UPLOADS_PER_CLIENT`; a request counts until its response was read, up to `PACKAGE_RESPONSE_TIMEOUT_MS`) | Wait for a request to finish; read the response promptly |
| `429` | 30 s | This client has the maximum open batches (`PACKAGE_MAX_BATCHES_PER_CLIENT`) | Complete or `DELETE` an old batch. Behind a proxy without `TRUST_PROXY`, every client shares one address. |
| `503` | 5 s | Too many packaging requests in progress on this instance (`PACKAGE_MAX_CONCURRENT_UPLOADS`) | Retry |
| `503` | 30 s | Open batches or retained bytes are at the limit | Retry; operators may raise `PACKAGE_MAX_BATCHES` / `PACKAGE_MAX_RETAINED_BYTES` |
| `503` | 5 s | The validator is busy or unavailable (`validate=true`), the batch store failed, or a store lost data (`complete`, log `batch.content_mismatch`) | Retry. If it persists, see "Validator busy" above and "Valkey is down" below. |
| `408` | – | The upload took longer than `PACKAGE_REQUEST_TIMEOUT_MS` | Use a faster connection or fewer files |
| `400` | – | Bad request, including `Malformed multipart request`, an XML the [XML guard](using/validation.md#xml-guard) refuses, or XML-illegal control characters in `name`/`version`/`description`/`author`/`title` | Check the form fields and the multipart body |
| `413` | – | A size or count limit, including more than `PACKAGE_MAX_PROCESSES` processes (also as declared by a manifest) | Split the application or ask the operator to raise the limit |
| connection closed without a status | – | A client that did not read the response within `PACKAGE_RESPONSE_TIMEOUT_MS` is cut off (`package.response_timeout`) | Download faster, or ask the operator to raise the variable |
| `404` | – | Unknown, expired or past-lifetime batch (batches expire 30 min after the last upload, 2 h after creation) | Start a new batch |

### A version is listed but its data cannot be read

`list_versions` reflects release metadata, which is independent of downloaded files.

- `REMOTE`: the matching `petriflow-vX.Y.Z.zip` must have been downloaded and installed. Check startup logs or call
  `POST /admin/petriflow/sync`. While `petriflow/petriflow` publishes no assets, versions are listed without data.
- `LOCAL`: only the bundled version is available. Older versions in `storage/` are intentionally rejected.

The error names the missing file, for example `Petriflow file overview.md not found for version 1.0.9`.

### Components are missing for a version

`components-definitions.json` is optional in release archives. `list_components` returns an empty list and
`get_component` reports that components are not available for a version whose archive omits it. The bundled `LOCAL`
snapshot always includes the file; a `REMOTE` version may not.

### `latest` cannot be resolved

- `REMOTE`: the version cache is filled during startup synchronization. If GitHub was unreachable, restore connectivity
  and restart, or call `POST /admin/petriflow/sync`.
- `LOCAL`: `latest` is the bundled snapshot version. If this fails, the snapshot did not install — see
  [The process exits during startup](#the-process-exits-during-startup).

## Part 2: Running the server

Start with the logs: the server writes structured JSON lines to stdout with a stable `event` field, and startup problems
name the failing component. `LOG_LEVEL=debug` adds detail.

### The process exits during startup

Startup fails hard when the configured data source is unusable.

| Log | Cause | Fix |
|---|---|---|
| `Petriflow snapshot directory not found` | `LOCAL` mode, the bundled snapshot is missing from the installation | Use the published Docker image or runtime bundle unmodified |
| `Petriflow snapshot manifest.json not found` | The bundled snapshot is incomplete | Use the published Docker image or runtime bundle unmodified |
| `Invalid Petriflow snapshot manifest` | The snapshot manifest's `version` is not SemVer, or its `releaseDate` is not a date | Use the published Docker image or runtime bundle unmodified |
| `is missing required file …` | The snapshot lacks its schema, overview, actions, elements, or examples | Use the published Docker image or runtime bundle unmodified |
| `Invalid configuration:` followed by ` - NAME message` lines (stderr, nothing else, no stack trace) | One or more environment variables are invalid (for example `PORT=abc`, `LOG_LEVEL=loud`, `PETRIFLOW_MODE=x`, `TRUST_PROXY=0.0.0.0/0`, a `*_MS` above 2147483647, `PACKAGE_BATCH_STORE=valkey` without `VALKEY_ADDRESSES`). Every problem is listed; the process exits with code 1. | Fix each listed variable; see [Configuration](getting-started/configuration.md#how-values-are-read) |
| JSON line `{"event":"app.start_failed","code":"EACCES","storageDir":"…"}` (`code` is the errno: `EACCES`, `EROFS`, `ENOTDIR`, …; no stack trace) | The storage directory (`PETRIFLOW_STORAGE_DIR`, `/app/storage` in the image) cannot be created or is not writable by the server user; exit code 1 | Mount a writable volume, tmpfs or `emptyDir` there |
| `app.start_failed` with an `err` field | A listener could not start (port in use) or the data source failed to initialise | Read `err`; change `PORT` / `INTERNAL_PORT` |
| Groovy daemons exit with code 1, `/ready` never 200, in a custom image | The Groovy launcher found no `JAVA_HOME` (a JRE has no `javac` to deduce it from) | Set `JAVA_HOME` to the JRE directory (the image sets `/usr/lib/jvm/default-jvm`) and do not clear it |

In `REMOTE` mode a failed synchronization is **not** fatal: the server logs a warning and starts with whatever is
already stored.

A missing native `libxmljs5` module is not a concern with the published image or the runtime bundle: both already include
it. The runtime bundle targets Node 26 on Alpine (musl); a glibc host should use the Docker image instead.

### `/ready` answers 503

`GET :9090/ready` (the internal port) names the failing checks:

| `failing` | Meaning | Fix |
|---|---|---|
| `started` | Startup has not finished (data initialising, listeners not both up) | Wait; check the logs for `app.start_failed` |
| `groovy` | The warm-up compile has not finished, or the validator is unhealthy: no daemon is running **and** every slot has failed three starts in a row (typically `groovy` or Java is **not installed or not on `PATH`**, or `JAVA_HOME` is wrong). One failing slot with a healthy sibling never makes the pool unready, and the pool becomes ready again by itself when a background restart succeeds (retries after 1 s, 2 s, 4 s … 30 s: `groovy.daemon.restart_scheduled`) | Use the Docker image, or install Java 21 and Groovy 5.0.5; look for `groovy.warmup_failed`, `groovy.daemon.restart_scheduled` and `groovy.daemon.exit`. A server without Groovy starts but never becomes ready. |
| `accepting` | The process received `SIGTERM` and is draining | Expected during a shutdown |
| `batches` | The filesystem batch store's directory (`PACKAGE_BATCH_DIR`, `/app/batches` in the image) cannot be created or written | Mount a writable volume or tmpfs there; look for `batch.dir_unwritable` (it names the errno). Not checked with Valkey. |

`/health` is liveness only and stays 200 in all of these cases.

### Valkey is down

With `VALKEY_ADDRESSES` set and Valkey unreachable, only the batch endpoints fail: they answer `503` with `Retry-After: 5`
and the logs show `batch.store_unavailable` (first connection) or `package_batch_store_error` (a command failed): one line
when the failure starts and `package_batch_store_recovered` / `batch.store_started` when it ends, not one per request. `/mcp`,
one-shot packaging and `/ready` keep working by design. Check connectivity, TLS (`VALKEY_TLS`), credentials and
`VALKEY_REQUEST_TIMEOUT_MS`. Uploading large processes on a slow link to Valkey: payload commands have their own, longer
timeout (`VALKEY_PAYLOAD_TIMEOUT_MS`); `package_batch_timeout_settled` says whether a timed-out add had been applied.

### A batch directory problem

Batch requests answering `503` with `batch.store_error` and a `code` field (`EACCES`, `EROFS`, `ENOSPC`, `EPERM`) mean the
filesystem store cannot write `PACKAGE_BATCH_DIR`; `EPERM`/`ENOSYS` on a shared volume can mean it lacks hard-link support.
The line carries `code` and `syscall` only (never the path, which would hold a batch id); `batch.store_recovered` follows
when writes work again.

### A snapshot upgrade keeps old files

`LOCAL` startup replaces a stored copy of the bundled snapshot's version with the snapshot files and logs `Petriflow snapshot
replaced the stored copy of the same version`. That is expected after an image upgrade: the snapshot shipped in the image is
the source of truth, so a volume written by an older image never serves stale files.

### `POST /admin/petriflow/sync` returns an error

| Status | Meaning |
|---|---|
| `404` | The route does not exist: the server runs in `LOCAL` mode, or you called the public port (the route is on the internal port, 9090, in `REMOTE` mode only) |
| `503` | Some versions failed (`status: "partial"`) or the run failed (`status: "failed"`) |
| `200` | All discovered versions are installed (`status: "synchronized"`) |

A partial result lists `failedVersions` with a message per release. Retrying is safe: already installed versions are
skipped.

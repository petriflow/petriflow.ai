# Configuration

The server is configured entirely through environment variables. There is no config file. Every variable below is read
and validated once, at startup; the effective values (without Valkey credentials) are logged as the `config.effective`
event.

The **Since** column says when a variable appeared: `1.0` and `1.1` are released versions, `new` means it was added by
the public-deployment hardening release (see the [changelog](https://github.com/petriflow/petriflow.ai/blob/main/CHANGELOG.md)).

## How values are read

- **Plain integers only.** `3000` is valid; `1e3`, `+5`, `-1`, `5s` and `5MB` are not. Sizes are in **bytes** (`*_BYTES`),
  times in **milliseconds** (`*_MS`).
- **Blank means unset.** `FOO=` (or whitespace) is the same as not setting `FOO`, so an empty value in a manifest selects
  the default. Values are trimmed.
- **Enumerations and booleans are case-insensitive.** `LOG_LEVEL=INFO`, `PETRIFLOW_MODE=remote` and `VALKEY_TLS=True` are
  accepted and normalised.
- **`0` is not "off" everywhere.** It is rejected where it makes no sense (file and process limits, pool size, queue,
  job timeout, `SHUTDOWN_GRACE_MS`, header and keep-alive timeouts, Valkey timeout, TTLs) and accepted where it has a
  meaning: `*_PER_CLIENT` (quota off), `HTTP_CONNECTION_TIMEOUT_MS` and `HTTP_REQUEST_TIMEOUT_MS` (no timeout),
  `MAX_REQUESTS_PER_SOCKET` (unlimited), `SHUTDOWN_DELAY_MS` (drain at once) and the ports (`0` = an ephemeral port).
  Each row below says which applies.
- **Milliseconds have an upper bound.** Every `*_MS` variable accepts at most `2147483647` (about 24.8 days): Node timers
  fire after 1 ms when given a larger number, which would turn "very long" into "immediately". The message is
  `must be an integer from <min> to 2147483647`.
- **One aggregated error at startup.** An invalid value never falls back to a default. The server exits with code 1 and
  prints every problem, one per line, and nothing else (no stack trace, no log line):

  ```text
  Invalid configuration:
   - PETRIFLOW_MODE must be LOCAL or REMOTE
   - LOG_LEVEL must be one of fatal, error, warn, info, debug, trace, silent
   - PORT must be an integer from 0 to 65535
  ```

  Cross-field rule: `PACKAGE_BATCH_STORE=valkey` without `VALKEY_ADDRESSES` is an error as well.
- **A storage directory that cannot be written also stops startup**, after the configuration has been accepted: one JSON
  line `{"event":"app.start_failed","code":"EACCES","storageDir":"…"}` on stdout (`code` is the errno) and exit code 1.
  See [`PETRIFLOW_STORAGE_DIR`](#modes-data-and-files).
- **Relative paths** in `PACKAGE_BATCH_DIR`, `PETRIFLOW_STORAGE_DIR` and `PETRIFLOW_CACHE_FILE` are resolved against the
  working directory at startup; the effective values are always absolute.

## Server and HTTP

The server runs two listeners: a **public** one (`/mcp`, `/applications/*`, the landing page) and an **internal** one
(`/health`, `/ready`, `/metrics`, `/admin/*`). See the [deployment contract](operations/deployment-contract.md).

| Variable | Default | Unit / range | Meaning | Since |
|---|---|---|---|---|
| `PORT` | `3000` | 0–65535 | Public listener port. `0` picks a free port. | 1.0 |
| `HOST` | `127.0.0.1` | address | Public bind address. The Docker image sets `0.0.0.0`. | 1.0 |
| `INTERNAL_PORT` | `9090` | 0–65535 | Internal listener port. | new |
| `INTERNAL_HOST` | value of `HOST` | address | Internal bind address. The image sets `0.0.0.0` so the orchestrator can probe; keeping the port off public routes is the deployer's job. | new |
| `TRUST_PROXY` | `false` | see below | How `request.ip` (the per-client quota key and the `ip` log field) is derived. | new |
| `HTTP_CONNECTION_TIMEOUT_MS` | `0` | ms, `0` = none | Socket idle timeout of Node's HTTP server. | new |
| `HTTP_HEADERS_TIMEOUT_MS` | `10000` | ms, ≥ 1 | Time a client has to send the request headers. Clamped to `HTTP_REQUEST_TIMEOUT_MS` when that is non-zero. The server checks connections once per second, so a slow client is cut off within about this value plus 1 s (answer 408). | new |
| `HTTP_REQUEST_TIMEOUT_MS` | value of `PACKAGE_REQUEST_TIMEOUT_MS` (300000) | ms, `0` = none | Node's whole-request timeout on the public listener; it must allow the slowest permitted upload. The internal listener uses a fixed 30 s. `0` logs the warning `config.public_request_timeout_off` at startup: a slow client can then hold a connection and its buffers indefinitely. | new |
| `HTTP_KEEP_ALIVE_TIMEOUT_MS` | `75000` | ms, ≥ 1 | Idle keep-alive connection timeout. Keep it above the load balancer's idle timeout. | new |
| `MAX_REQUESTS_PER_SOCKET` | `0` | count, `0` = unlimited | Requests served per connection before it is closed. | new |
| `CORS_PACKAGING_ORIGINS` | *(empty)* | comma-separated origins | Browser origins allowed to call `/applications/*`. Exact origins only (`https://app.example.com`, optional port; no path, no trailing slash, no `*`). Empty = no CORS headers. | new |

`TRUST_PROXY` accepts `false`, `true`, a **hop count** (`1`; `0` means `false`) or a comma-separated list of IP
addresses, CIDR ranges and the keywords `loopback`, `linklocal`, `uniquelocal`. Prefer a CIDR list. Two
entries are refused at startup because they would trust every address or never match: any `/0` range (`0.0.0.0/0`,
`::/0`; use `TRUST_PROXY=true` if that is what you mean) and IPv6 zone ids (`fe80::1%eth0`).

A hop count trusts the connecting peer unconditionally, so a client that can reach the port directly can spoof its
address. **Count the proxies exactly**: a hop count larger than the real number of
proxies lets a client choose its own `request.ip` with the left-most `X-Forwarded-For` entry and rotate past the
per-client quotas. Without a trusted proxy configured, every client behind an ingress shares the ingress address and
therefore one per-client quota; the server logs the warning `config.trust_proxy_off` at startup when `TRUST_PROXY` is
`false`, a per-client quota is on and `HOST` is not a loopback address.

The per-client key derived from `request.ip` is the IPv4 address (an IPv4-mapped IPv6 address such as
`::ffff:203.0.113.7` counts as that IPv4 address) or, for other IPv6 clients, their `/64` prefix, so a client cannot
rotate through the addresses of its own prefix. The `/64` is fixed, not configurable.

The public listener's body limit is fixed at 1 MiB and applies to ordinary bodies such as `/mcp` requests; multipart
uploads to `/applications/*` are bounded by the packaging limits below. The internal body limit is 4 KiB.

## Shutdown

| Variable | Default | Unit / range | Meaning | Since |
|---|---|---|---|---|
| `SHUTDOWN_DELAY_MS` | `5000` | ms, ≥ 0 | After `SIGTERM`, `/ready` answers 503 at once and the listeners stay open for this long so endpoint removal can propagate. | new |
| `SHUTDOWN_GRACE_MS` | `25000` | ms, ≥ 1 | After the delay, how long in-flight requests may take before the process forces its exit (code 1). | new |

The orchestrator's termination grace period must be larger than the sum of both plus a few seconds. See the timeline in
the [deployment contract](operations/deployment-contract.md#shutdown).

## Application packaging

Details and the status codes these limits produce are in [Application packaging](operations/application-packaging.md).

| Variable | Default | Unit / range | Meaning | Since |
|---|---|---|---|---|
| `PACKAGE_MAX_FILE_BYTES` | `5242880` (5 MiB) | bytes, ≥ 1 | One uploaded file. | new¹ |
| `PACKAGE_MAX_FILES_PER_REQUEST` | `100` | count, ≥ 1 | Files in one multipart request. | new¹ |
| `PACKAGE_MAX_FIELD_BYTES` | `16384` (16 KiB) | bytes, ≥ 1 | One form field. | new¹ |
| `PACKAGE_MAX_PROCESSES` | `100` | count, ≥ 1 | Processes in one application. Enforced on the one-shot endpoint, on the number of ids a manifest declares (also at batch start) and on the processes of a batch; 413 otherwise. | new¹ |
| `PACKAGE_MAX_BYTES` | `52428800` (50 MiB) | bytes, ≥ 1 | One application package, manifest included. | new¹ |
| `PACKAGE_MAX_BATCHES` | `10` | count, ≥ 1 | Open batches. | new¹ |
| `PACKAGE_MAX_RETAINED_BYTES` | `209715200` (200 MiB) | bytes, ≥ 1 | Bytes retained across all open batches. | new¹ |
| `PACKAGE_MAX_CONCURRENT_UPLOADS` | `3` | count, ≥ 1 | Packaging requests in flight at once, **per instance**. A slot is held until the response has been written (or cut off after `PACKAGE_RESPONSE_TIMEOUT_MS`), not only while the upload is read. | new¹ |
| `PACKAGE_BATCH_IDLE_TTL_MS` | `1800000` (30 min) | ms, ≥ 1 | A batch expires this long after its last successful touch. | new¹ |
| `PACKAGE_BATCH_MAX_LIFETIME_MS` | `7200000` (2 h) | ms, ≥ 1 | Absolute lifetime from creation; touching never extends it. | new |
| `PACKAGE_MAX_BATCHES_PER_CLIENT` | `3` | count, `0` = off | Open batches per client (IPv4 address or IPv6 `/64`, see `TRUST_PROXY`). | new |
| `PACKAGE_MAX_UPLOADS_PER_CLIENT` | `2` | count, `0` = off | Concurrent packaging requests per client, per instance; slots are held like `PACKAGE_MAX_CONCURRENT_UPLOADS`. | new |
| `PACKAGE_REQUEST_TIMEOUT_MS` | `300000` (5 min) | ms, ≥ 1 | Deadline for reading one multipart body (408 when exceeded); also the default of `HTTP_REQUEST_TIMEOUT_MS`. | new |
| `PACKAGE_RESPONSE_TIMEOUT_MS` | `120000` (2 min) | ms, ≥ 1 | Wall-clock deadline for writing the response of a packaging request to the client. On expiry the socket is destroyed, the slots are freed and the event `package.response_timeout` is logged. Bounds how long a client that does not read can occupy upload slots and the memory of a finished ZIP. A 50 MiB ZIP needs about 3.5 Mbit/s to fit the default. | new |

¹ The limit existed before as a constant (`PACKAGE_LIMITS`) with the same value; only the variable is new.

### Batch store and Valkey

| Variable | Default | Unit / range | Meaning | Since |
|---|---|---|---|---|
| `PACKAGE_BATCH_STORE` | `auto` | `auto`, `filesystem`, `valkey`, `memory` | Where batches live. `auto` = Valkey when `VALKEY_ADDRESSES` is set, otherwise the filesystem; `auto` never selects `memory`. `memory` is an explicit opt-in (single instance, lost on restart, held in the Node heap). | new |
| `PACKAGE_BATCH_DIR` | `<storage dir>/batches` (`/app/batches` in the image) | path | Directory of the filesystem store (relative values are resolved against the working directory). Must be writable by the server user and support hard links. | new |
| `VALKEY_ADDRESSES` | *(empty)* | comma-separated `host:port` | Valkey endpoints; IPv6 as `[::1]:6379`. Setting it selects the Valkey store under `auto`. | new |
| `VALKEY_MODE` | `standalone` | `standalone`, `cluster` | Client kind. | new |
| `VALKEY_TLS` | `false` | `true`, `false` | TLS to Valkey. | new |
| `VALKEY_USERNAME` | *(unset)* | text | ACL user. Sent only together with `VALKEY_PASSWORD`. | new |
| `VALKEY_PASSWORD` | *(unset)* | secret | Password. Never logged; supply it from a secret. | new |
| `VALKEY_KEY_PREFIX` | `petriflow` | text | Key prefix; keys are `<prefix>:{petriflow}:…`. Give each environment its own prefix on a shared Valkey. | new |
| `VALKEY_REQUEST_TIMEOUT_MS` | `500` | ms, ≥ 1 | Command timeout of the small, metadata-only commands, also the first-connect timeout. | new |
| `VALKEY_PAYLOAD_TIMEOUT_MS` | `15000` | ms, ≥ 1 | Command timeout of the commands that carry a process or the manifest (adding processes, creating a batch with a manifest, reading a process or the manifest back). The client library has no per-command timeout, so these use a second connection whose timeout is the larger of this value and `VALKEY_REQUEST_TIMEOUT_MS`. | new |

With the defaults each instance therefore holds **two** Valkey connections (one when `VALKEY_REQUEST_TIMEOUT_MS` is already
at least `VALKEY_PAYLOAD_TIMEOUT_MS`). A payload command that times out is settled by looking at the batch, so an upload
that did reach Valkey is reported as success (see [Scaling](operations/scaling.md#valkey-operations)).

The Valkey client library is loaded only when the Valkey store is built, on the first batch request, so a deployment
without Valkey never loads it and a slow Valkey never delays startup. See [Scaling](operations/scaling.md).

## Groovy action validation

| Variable | Default | Unit / range | Meaning | Since |
|---|---|---|---|---|
| `GROOVY_POOL_SIZE` | `2` | count, ≥ 1 | Groovy daemons (JVMs). Each uses roughly 250–400 MiB RSS. | new |
| `GROOVY_JOB_TIMEOUT_MS` | `10000` | ms, ≥ 1 | One compile may take this long before its daemon is killed and replaced. Starts after the daemon is ready. | new |
| `GROOVY_MAX_QUEUE` | `100` | count, ≥ 1 | Jobs waiting or running across all daemons; more are refused as "busy". Packaging may use at most `max(1, queue − max(1, 20 % of queue))` so MCP calls keep capacity. | new |
| `GROOVY_MAX_ACTION_CHARS` | `65536` | characters, ≥ 1 | One action or function body; also the input cap of `validate_action`'s `definition`. | new |
| `GROOVY_MAX_REQUEST_CHARS` | `1048576` (1 MiB) | characters, ≥ 1 | Groovy characters per request (one document, one one-shot package, or one batch, per instance). | new |
| `GROOVY_MAX_ACTIONS_PER_DOCUMENT` | `500` | count, ≥ 1 | Actions plus functions in one process document. | new |
| `GROOVY_JAVA_OPTS` | *(built-in)* | JVM options | JVM options of every daemon. The built-in default is `-Xmx256m -Xss512k -XX:MaxMetaspaceSize=192m -XX:+ExitOnOutOfMemoryError -XX:-UsePerfData`; `-Dgroovy.grape.enable=false` is appended whatever you set. Setting it **replaces** the default, so repeat the caps you want. | new |

The `xml` input of `validate_process` is capped at 1 MiB (not configurable). The daemons run with a minimal environment
(`PATH`, `HOME`, `JAVA_HOME`, `GROOVY_HOME`, `LANG`, `LC_ALL`, `TMPDIR`, `JAVA_OPTS`), so none of the variables on this
page, including secrets, reach the JVM.

## Admin API

| Variable | Default | Unit / range | Meaning | Since |
|---|---|---|---|---|
| `ADMIN_TOKEN` | *(unset)* | printable ASCII without spaces, at least 32 characters | Enables the routes of the [admin API](operations/administration.md) that change something and makes **every** `/admin/*` request on the internal port need `Authorization: Bearer <token>`. Unset: the admin API is read-only and those routes do not exist. Never printed: `config.effective` only says whether it is set. | new |
| `ADMIN_INSTANCE_ID` | the host name (the pod name in Kubernetes) | 1 to 128 of `A-Z a-z 0-9 . _ -`, not `all` | How this replica is named in the admin registry and in commands (`?instance=`). Set it when host names are not unique (several containers started with `--hostname`, or processes on one machine). | new |
| `ADMIN_POLL_INTERVAL_MS` | `5000` | ms, ≥ 500 | With `VALKEY_ADDRESSES`: how often a replica reads the shared admin state and commands. A cluster change reaches every replica within this time. | new |
| `ADMIN_HEARTBEAT_INTERVAL_MS` | `10000` | ms, ≥ 1000 | With `VALKEY_ADDRESSES`: how often a replica reports itself to the registry shown by `GET /admin/cluster`. A replica that stops reporting disappears after three times the longer of this and the poll interval. | new |

## Logging, telemetry, identity

| Variable | Default | Unit / range | Meaning | Since |
|---|---|---|---|---|
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` | Pino log level. | 1.0 |
| `DEPLOY_ENV` | *(unset)* | text | Added to every log line as `deployment.environment` and to the OpenTelemetry resource. | new |
| `HOSTNAME` | *(set by the runtime)* | text | Logged as `host.name`; not validated and not part of the config object. | new |

OpenTelemetry is configured with the standard `OTEL_*` variables. They are read separately by the telemetry preload, so
they are not part of the validated configuration above and are not listed in `config.effective`. See [Observability](operations/observability.md#opentelemetry) for the full list, the Prometheus
setup and the `NODE_OPTIONS` note.

## Modes, data and files

| Variable | Default | Meaning | Since |
|---|---|---|---|
| `PETRIFLOW_MODE` | `LOCAL` | `LOCAL` uses the bundled snapshot and makes no outgoing requests; `REMOTE` synchronizes GitHub releases and exposes `POST /admin/petriflow/sync` on the internal port. | 1.1 |
| `APP_ROOT` | the install root, found automatically (`/app` in the image) | Root of the installation: the directory that holds the server's own files, including the bundled validator, landing page and snapshot. Relative storage and cache defaults below are based on it. | new |
| `PETRIFLOW_STORAGE_DIR` | `<app root>/storage` | Where installed Petriflow versions are written. Mandatory writable: the server does not start without it. | new |
| `PETRIFLOW_CACHE_FILE` | `<app root>/cache.json` | Version-list cache; written only in `REMOTE` mode. In a read-only root filesystem point it under a writable path. | new |

`REMOTE` mode is for a single instance; replicated deployments use `LOCAL` (see [Scaling](operations/scaling.md)).

## Disabling features

`PETRIFLOW_DISABLED_RULES` and `PETRIFLOW_DISABLED_TOOLS` are comma-separated lists read once at startup (since 1.0).
They are not part of the validated config object: empty or unset leaves everything enabled, and unknown names produce a
`config.unknown_features` warning and are ignored, so a typo does not silently change behavior.

```bash
# Skip Groovy action compilation in validate_process
PETRIFLOW_DISABLED_RULES=action-validation

# Expose only discovery and validation tools
PETRIFLOW_DISABLED_TOOLS=get_action,get_component,get_element,get_example,list_actions,list_components,list_elements,list_examples
```

Validation rule names: `valid-version`, `unique-ids`, `valid-identifiers`, `valid-process-identifier`,
`unique-action-ids`, `arc-direction`, `arc-connectivity`, `place-tokens`, `action-validation`.

Tool names: `list_versions`, `get_overview`, `get_modeling_principles`, `get_schema`, `list_elements`, `get_element`, `list_actions`,
`get_action`, `list_components`, `get_component`, `list_examples`, `get_example`, `validate_process`, `validate_action`,
`generate_app_manifest`.

Disabling `action-validation` removes the Groovy dependency from `validate_process`; `validate_action` and packaging
with `validate=true` still need Java and Groovy. A server without a working `groovy` binary reports not ready on
`/ready` (see [Troubleshooting](using/troubleshooting.md)), so disable the validators and run without Groovy only
outside an orchestrated deployment.

## Data modes

### LOCAL (default)

Startup validates and installs the bundled snapshot, a single Petriflow version that ships inside the image or runtime
bundle. The server exposes only that SemVer, `latest` resolves to it, and no GitHub request is made.
The internal `POST /admin/petriflow/sync` route does not exist (it answers 404).

A missing or invalid snapshot stops startup. The bundled snapshot is never replaced by a remote release.

### REMOTE

Startup fetches published releases from `petriflow/petriflow`, caches the version list and the latest stable version,
and downloads missing assets named `petriflow-vX.Y.Z.zip`. If GitHub or an asset is unavailable, startup logs the
failure and continues with whatever is already stored; the admin endpoint (internal port) can retry.

REMOTE is opt-in today: `petriflow/petriflow` releases do not publish ZIP assets yet, so a REMOTE server lists versions
but cannot install their data. Set `PETRIFLOW_MODE=REMOTE` only when the upstream assets exist.

## Storage and cache

Both live under the install root (`APP_ROOT`) unless relocated:

| Path | Contents | Recreatable |
|---|---|---|
| `storage/<version>/` | Installed Petriflow release files, marked complete by a `.complete` file | Yes, at every `LOCAL` start |
| `cache.json` | Version list, latest stable version (`REMOTE` only) | Yes |

Versions installed by `REMOTE` synchronization are immutable: synchronization never overwrites or deletes a complete
version directory. `LOCAL` startup is the exception and replaces a stored copy of the snapshot's version with the
snapshot files, so an upgraded image is never served stale data from an old volume. A damaged `cache.json` is ignored
(event `cache.unreadable`) and rebuilt.

## Authentication

The public listener does not authenticate anything: `/mcp` and `/applications/*` are anonymous by design. The only
credential is `ADMIN_TOKEN`, which protects the admin API on the internal listener. The internal listener (`/health`,
`/ready`, `/metrics`, `/admin/*`) must never be reachable from untrusted networks, token or not. Put TLS and rate limiting
at your reverse proxy or ingress. See
[SECURITY.md](https://github.com/petriflow/petriflow.ai/blob/main/SECURITY.md).

## Next

- [Connect a client](getting-started/connect-a-client.md)
- [Deployment contract](operations/deployment-contract.md) — ports, probes, writable paths, sizing
- [Synchronization](operations/synchronization.md) — the admin endpoint and when synchronization runs
- [Administration](operations/administration.md) — inspecting and controlling a running instance

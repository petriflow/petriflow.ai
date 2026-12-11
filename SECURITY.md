# Security Policy

## Supported versions

Security fixes go into the latest release only. Please upgrade before reporting, and say which version you tested.

| Version         | Supported |
|-----------------|-----------|
| Latest release  | Yes       |
| Older releases  | No        |

## Reporting a vulnerability

**Do not open a public issue for a security problem.**

Use GitHub's private reporting: open the repository's **Security** tab, choose **Report a vulnerability**, and describe
the problem there (<https://github.com/petriflow/petriflow.ai/security/advisories/new>). Only the maintainers can see
the report.

Please include:

- the version or commit, and whether the server ran in `LOCAL` or `REMOTE` mode and in Docker or from the bundle;
- the request, tool call, or file that triggers the problem, ideally as a short reproduction;
- what you expected and what happened, and the impact you see.

Please give us a reasonable time to fix the problem before you publish details. We will confirm the report, tell you
when a fix is released, and credit you in the release notes if you want that.

## What is in scope

The server (`src/ts`), the Groovy validator (`src/groovy`), the Docker image, and the release workflow. Examples of
problems we want to hear about:

- running code or commands on the server through a tool call or an HTTP request;
- reading or writing files outside the storage folder (path traversal, unsafe ZIP entries);
- a request that freezes or crashes the server, or makes it use much more memory than the documented limits allow;
- a way to bypass the documented limits of the packaging endpoints;
- secrets or tokens leaking through the image, the workflows, or the logs.

## Security model

Knowing what the server does and does not protect helps you report real problems and deploy it safely. The server is built
to run **anonymously on the public internet**; this section says what is anonymous by design, which layers protect it, and what
the deployer must still do.

### Anonymous by design

The server has **no authentication**, and that is a documented design choice, not a vulnerability. On the **public listener**
(default port 3000) anyone can call every MCP tool at `/mcp`, read the bundled language data, and use the packaging endpoints
under `/applications/*`. Batch ids returned by the packaging endpoints are bearer capabilities: whoever knows an id can
extend, complete or cancel that batch.

The **internal listener** (default port 9090) serves `/health`, `/ready`, `/metrics`, the admin API under `/admin/*` and, in
`REMOTE` mode, `POST /admin/petriflow/sync`. It must never be reachable from untrusted networks. The probes and `/metrics`
are unauthenticated. The admin API is read-only unless `ADMIN_TOKEN` (at least 32 characters) is set; with a token **every**
`/admin/*` request needs it as a bearer token (compared in constant time), and without one the routes that change anything
do not exist. With Valkey the admin state and commands are shared through it: Valkey is treated as a trusted component of the
cluster network (the state is validated on read, but not signed), so keep it unreachable from untrusted networks and give the
server a dedicated ACL user. There is no lockout after failed attempts (it would let anyone who can reach the port keep the operator out),
only a rate-limited log line and a counter. Batch and client references shown by the admin API are truncated SHA-256 hashes;
the one of a client is a hash of an IP address and is personal data. The public port answers `404` for all of these paths.

### Protection layers

| Layer | What it does |
|---|---|
| Annotation and call guard | `validate_action`, `validate_process` and packaging with `validate=true` compile user-supplied Groovy in a Groovy daemon. The code is compiled, never run, but the compiler can run code that an annotation names (`@ASTTest`, `@Grab`). The daemon parses the source first and **rejects every annotation** (only the wrapper's own exact `@CompileStatic(extensions=[…])` is exempt) and calls named `macro`, `buildFromCode`, `buildFromString`, `buildFromSpec`, `GQ` and `GQL` (the macro, AST-builder and GINQ transformations are triggered by name) before compiling. The guard is covered by a regression corpus, a seeded fuzz and targeted guard tests against the real daemon (Groovy 5.0.5, the image's, and 5.1.0). |
| XML guard | Every untrusted XML (`validate_process`, manifest and process uploads) is scanned in linear time before libxml2 sees it: more than 256 attributes on an element (libxml2 is quadratic there and parses on the event loop), any `DOCTYPE`, UTF-16/32 and non-UTF-8-compatible encodings are refused. Parse options turn off entity substitution, DTD loading and network access. |
| Resource bounds | Constant, not configurable: 256 attributes per element, Groovy nesting depth 128, 200 issues per `validate_process` answer, one retry for a job displaced by a dying daemon. Configurable: see the rows below and [Configuration](docs/getting-started/configuration.md). A compile is charged the characters of the process functions it is compiled with. Node's header and request timeouts are checked every second; a response a client does not read is cut off after `PACKAGE_RESPONSE_TIMEOUT_MS`. |
| JVM caps | Each daemon has heap, stack and metaspace caps, exits on out-of-memory, has Grape (dependency download) disabled, runs at lower priority and receives a minimal environment, so server secrets are not in its environment. |
| Pool and budgets | A pool of daemons with one job at a time each; a compile that takes too long kills and replaces its daemon; a bounded queue refuses more work as "busy"; MCP callers keep part of the queue when packaging is busy; queued work of disconnected clients is dropped; per-action, per-document and per-request character limits and tool input caps apply. |
| Packaging limits | Limits on file size, files per request, field size, processes (also as declared by a manifest) and package size, open batches and retained bytes, concurrent requests; per-client quotas (IPv4 address, IPv6 `/64`) for open batches and concurrent requests; slots held until the response has been written; a deadline on reading an upload (a trickling upload is cut off with `408`) and on writing the response; an absolute batch lifetime; all configurable. Batch ids must be strict lowercase UUIDs before they reach a path or a key. |
| Two listeners | Operational and admin endpoints live on a separate port and do not exist on the public one. |
| Admin API | Read-only unless `ADMIN_TOKEN` is set; bearer token on every `/admin/*` request when it is; admin can only tighten (it adds disabled tools and rules, never re-enables what the environment disabled, never lowers the log level below the configured one, and log-level and (with a duration) maintenance changes end by themselves; kill switches and open-ended maintenance last until they are undone or the process restarts); strict, size-capped input; every action audited without its input; batch ids and client addresses are never shown. |
| Response hygiene | Security headers on every response, a Content-Security-Policy on the landing page, `Cache-Control: no-store` on APIs, generic 5xx bodies without messages or stack traces, a request id on every response. |
| Privacy of logs and traces | Logs never contain request bodies, XML, action code, uploaded content, file names, query strings, raw URLs, credential headers, batch ids (not even inside a disk or Valkey error) or the JVM options. The client IP address is logged by the access log; the batch stores keep the client key (IPv4 address, or IPv6 `/64` prefix) for the life of a batch (`meta.json`, or the `client` field in Valkey) and never log it. Exported spans carry the route template (or `unmatched`) as the path and no client address, user agent, `Host`, query or machine and process attributes; incoming `traceparent` is ignored unless you opt in. |
| Process hygiene | The image runs as numeric uid `1000` under `tini`; it has a Java JRE only (no compiler or build tools) and its code is root-owned and read-only for the server user, so code execution as that user cannot persist by editing it. Shutdown drains in-flight requests. |

Even with these layers, validation of untrusted Groovy is the most security-sensitive part of the server, and a bypass of
the annotation guard would let a caller run code as the server user. The remaining layers limit the damage and the deployer's
hardening (below) is what contains it. Releases up to and including 1.1.2 do not have this protection and let a caller run
commands on the server through these entry points, and let one XML document of under 1 MiB (an element with tens of
thousands of attributes) freeze the server for tens of seconds; the fixes are described in the
[changelog](CHANGELOG.md). Upgrade, and until then keep the validators unreachable from untrusted callers (disable them with
`PETRIFLOW_DISABLED_TOOLS=validate_action,validate_process` and `PETRIFLOW_DISABLED_RULES=action-validation`, and do not use
`validate=true`; the packaging endpoints parse uploaded XML too, so keep them unreachable as well).

### What the deployer must still do

The server does not replace infrastructure controls. For a public deployment:

- **TLS and rate limiting at the ingress.** The server has per-client upload and batch quotas, but no general request rate
  limit and no TLS. Add request size and rate limits at the proxy. Set `TRUST_PROXY` to the proxy's address range or the
  **exact** number of proxies so quotas see real client addresses (otherwise all clients behind the proxy share one quota,
  and the server logs `config.trust_proxy_off`; a hop count larger than the real number of proxies lets a client choose its
  own address).
- **Rate-limit the cheap-but-not-free requests.** Batch requests with random, well-formed ids (`POST …/processes`,
  `POST …/complete`, `DELETE`) cost one store round trip each and `DELETE` is outside the upload limits; the creation of
  batches is bounded by quotas but not rate limited. Both are ingress work.
- **Browser access to `/mcp` is not served by the server.** `/mcp` answers `Access-Control-Allow-Origin: *` on actual
  responses (set by the MCP adapter) but does **not** answer CORS preflights: `OPTIONS /mcp` is a `404` without CORS headers.
  This is deliberate: the server is meant to be called by MCP clients and server-side proxies, not directly by third-party
  browser pages, and a page that sends a JSON `Content-Type` cannot call `/mcp` cross-origin (the preflight fails). Browser
  integrations go through their own backend or a gateway that terminates CORS. `/applications/*` has its own allow-list
  (`CORS_PACKAGING_ORIGINS`) and answers its preflight.
- **Trace context.** The server ignores an incoming `traceparent` by default (`OTEL_PROPAGATORS=none`), because a caller's
  sampled flag would force export of its requests and choose trace ids in your backend. Opt in with
  `OTEL_PROPAGATORS=tracecontext` only behind an ingress that sets or strips the header.
- **Never expose the internal port** (`9090`). Allow only the orchestrator's probes and the metrics scraper. The admin
  console (`/admin/`) is served there; its own files hold nothing secret and load without a token (every other path under `/admin`, also one that does not exist, needs the token), but whoever can reach the
  port can try tokens. When you use it, open it through a port-forward or an authenticated tunnel, never through a public
  ingress. The console keeps the token in the browser tab only (`sessionStorage`), sends it only to its own origin, runs under
  a policy that forbids inline script and any other origin (`script-src 'self'`, `frame-ancestors 'none'`), and renders every
  server-supplied string as text.
- **Deny egress.** In `LOCAL` mode the server needs no outbound traffic at all; allow only Valkey and the telemetry collector
  when you use them. This is the main limiter of the blast radius if the Groovy guard were ever bypassed.
- **Run hardened:** read-only root filesystem, numeric non-root user, all capabilities dropped, `no-new-privileges`, no mounted
  secrets or service-account tokens, no container socket. Mount only the writable paths of the
  [deployment contract](docs/operations/deployment-contract.md) (`/app/storage`, `/app/batches`); `scripts/conformance.sh`
  checks an image against this posture (it is not run in CI: run it on the release image). Do not clear `JAVA_HOME` (the
  JRE-only image needs it for Groovy).
- **Set resource limits** (memory and CPU) and a restart policy; the Groovy JVMs dominate memory and burst CPU (see
  [capacity](docs/operations/capacity.md)).
- **Valkey** (if used): a dedicated instance or key prefix, `maxmemory` at least `PACKAGE_MAX_RETAINED_BYTES` plus headroom with
  the `noeviction` policy, an ACL user limited to the key prefix, TLS, and the password supplied from a secret
  ([scaling](docs/operations/scaling.md#valkey-operations)).
- **Do not run `REMOTE` mode** in a public replicated deployment; it is for a single trusted instance.

### Uploads and resource limits

The packaging endpoints buffer uploads in memory while reading them, and the defaults are: 5 MiB per file, 100 files per
request, 16 KiB per field, 100 processes and 50 MiB per application, 10 open batches, 200 MiB retained across batches, 3
concurrent requests per instance (`503` beyond that), 3 open batches and 2 concurrent requests per client (`429`), a 5 minute
read deadline, a 2 minute deadline for writing the response, batches that expire 30 minutes after their last upload and 2
hours after creation. Every value is an environment variable. Batches are stored on disk (or in Valkey), not in the Node
heap. Be aware that `POST …/complete` assembles the ZIP in memory (about one to two times its compressed size, held until
written), so size memory for the number of slots times the package size.

### XML handling

Uploaded and validated XML is parsed with `libxmljs5` after the XML guard (see the table above): a `DOCTYPE`, an element
with more than 256 attributes, UTF-16/32 input and non-UTF-8-compatible encodings are refused. Entities are not substituted,
DTDs are not loaded and nothing is fetched from the network, so a document with an external entity pointing to a local file
produces no file content. libxml2 still parses synchronously on the event loop, with no deadline: only the attribute and DTD
vectors were found to be superlinear within the input caps, and an unknown one would still block the server (the upgrade
path is parsing in a worker thread with a deadline). Process ids and application ids must match
`[A-Za-z0-9][A-Za-z0-9._-]*`, so they are safe as folder and file names inside the generated package; ids that differ only
by case collide when a package is extracted on a case-insensitive file system.

### Release data

- In `LOCAL` mode (the default) the server makes no outgoing requests and serves the checked-in snapshot.
- In `REMOTE` mode it downloads `petriflow-vX.Y.Z.zip` only from `https://github.com/` URLs of the
  `petriflow/petriflow` releases. Archive entries with absolute paths, `..`, backslashes, or drive prefixes are rejected,
  and files are written to a temporary folder and renamed into place.

## Hardening checklist

- Pin an exact image tag; do not run `latest` in production.
- Route only `/mcp`, `/applications/*` and `/` to the internet; keep port 9090 on a private network.
- Terminate TLS and rate-limit at the ingress; set `TRUST_PROXY`.
- Disable what you do not need: `PETRIFLOW_DISABLED_TOOLS` and `PETRIFLOW_DISABLED_RULES` (see the README).
- Read-only root filesystem, uid 1000, no capabilities, egress denied, memory and CPU limits, a restart policy and a
  termination grace period larger than `SHUTDOWN_DELAY_MS + SHUTDOWN_GRACE_MS`.
- Keep `/app/storage` and `/app/batches` writable only by uid 1000.
- Watch the logs and metrics for abuse and undersizing: `groovy.queue.busy`, `groovy.daemon.timeout`, `package.rejected`
  (reasons `quota`, `busy`), `package.response_timeout`, `http.request` with `status` 429 or 5xx or `aborted: true`,
  `http.client_error`, and the alerts proposed in [observability](docs/operations/observability.md).

## Supply chain

Dependencies are pinned by `pnpm-lock.yaml` and installed with `--frozen-lockfile` in the Docker build. The Groovy
download in the Docker image is verified with a pinned SHA-256. Releases are built from `vX.Y.Z` tags by the release
workflow; restrict who may create `v*` tags and require the CI check on `main` (see the README).

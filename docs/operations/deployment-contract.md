# Deployment contract

This page states what the container image **requires** and **exposes**, so a deployment (compose file, Kubernetes
manifests, Nomad job, systemd unit) can be written against it. This repository publishes **no Kubernetes manifests,
charts or alert rules**; they live in a separate deployment repository and follow this contract.

Everything here was checked against the code and, for the container facts, against the image with
[`scripts/conformance.sh`](#conformance-script). Numbers marked *measured* come from one host and are not guarantees; see
[Capacity](operations/capacity.md).

## Image

| Property | Value |
|---|---|
| Name | `netgrif/petriflow-mcp:<version>` (Docker Hub; pin an exact tag, `latest` moves) |
| Base | `node:26-alpine` (musl), a Java 21 **JRE only** (`openjdk21-jre-headless`: no `javac`, `jshell`, `jar`, `jdb`), Groovy 5.0.5 verified by SHA-256 |
| Size | about 527 MB (*measured* once with `podman images`; the image before the JDK was replaced by the JRE and the recursive `chown` layer was removed was 751 MB); not a guarantee |
| User | numeric `1000:1000` (the image's `node` user), so `runAsNonRoot` can be verified without name lookups |
| Ownership | **Code is root-owned and read-only for uid 1000** (`dist/`, `node_modules/`, `.xmcp/`, `src/groovy/` including `Validator.groovy`, `package.json`): code execution as the server user cannot persist by editing them. Only `/app/storage` and `/app/batches` belong to uid 1000 |
| PID 1 | `/sbin/tini --` (forwards `SIGTERM` to Node and reaps the JVM children that run validation) |
| Command | `node --enable-source-maps dist/ts/index.js`, working directory `/app` (the working directory does not matter: paths resolve from the nearest `package.json`) |
| Stop signal | `SIGTERM` |
| Exposed ports | `3000` (public), `9090` (internal) |
| Layout | `/app/{package.json,node_modules,.xmcp,dist,src/groovy,src/public,src/petriflow}` |
| Build tools in the image | none (`g++`, `make`, `python3` exist only in the build stage; no Java compiler either) |

The image sets `NODE_ENV=production`, `JAVA_HOME=/usr/lib/jvm/default-jvm`, `HOST=0.0.0.0`, `INTERNAL_HOST=0.0.0.0`,
`PACKAGE_BATCH_DIR=/app/batches`, `PETRIFLOW_CACHE_FILE=/app/storage/cache.json` and
`NODE_OPTIONS=--require /app/dist/ts/telemetry/telemetry.js` (the OpenTelemetry preload, a no-op unless an `OTEL_*`
exporter is configured). A `NODE_OPTIONS` you supply **replaces** the image's value; repeat the `--require` when you set
it (see [Observability](operations/observability.md#opentelemetry)).

**`JAVA_HOME` is required.** The Groovy launcher deduces `JAVA_HOME` from `javac`, which a JRE does not have; without the
variable both daemons exit with code 1 and `/ready` never becomes 200. `JAVA_HOME` is on the daemons' environment
allow-list, so the image's `ENV` reaches them. A deployer who overrides or clears it must keep it pointing at the JRE.

Supported platform: Linux with musl (the image). The runtime bundle of a release is the same tree and is for Node 26 on
Alpine only.

## Ports and endpoints

| Listener | Port (env) | Bind (env) | Endpoints |
|---|---|---|---|
| **Public** | `3000` (`PORT`) | `0.0.0.0` in the image (`HOST`) | `POST` and `GET /mcp`; `/applications/package*`; landing page `/` and `/assets/*`. Everything else answers a JSON 404. |
| **Internal** | `9090` (`INTERNAL_PORT`) | `0.0.0.0` in the image (`INTERNAL_HOST`) | `GET /health`, `GET /ready`, `GET /metrics` (only with `OTEL_METRICS_EXPORTER` containing `prometheus`), `POST /admin/petriflow/sync` (only with `PETRIFLOW_MODE=REMOTE`). |

- `/health`, `/ready`, `/metrics` and `/admin/*` answer **404 on the public port**. A route that does not exist on a
  listener is a 404, not a 403.
- **Never expose the internal port** to the internet or to untrusted networks. The image binds it to all interfaces so
  that an orchestrator can probe the pod IP; keeping it off the Service, Ingress and load balancer is the deployer's job.
  Allow only the kubelet/health checker and the metrics scraper to reach it.
- Only `/mcp`, `/applications/*` and `/` need to be routed from the internet. Everything on the public port is anonymous by
  design; rate limiting and TLS belong to the ingress.
- Every response carries `X-Request-Id` (an incoming value of up to 128 characters of `[A-Za-z0-9._-]` is echoed, anything
  else is replaced by a UUID). The same id is the `reqId` field of the logs.

## Probes

| Probe | Request | Meaning |
|---|---|---|
| Liveness | `GET :9090/health` | `200 {"status":"ok"}` as long as the event loop answers. It does not look at Groovy, data or Valkey. |
| Readiness | `GET :9090/ready` | `200` when every check passes, otherwise `503`. |

Readiness body:

```json
{"status":"ready","ready":true,"failing":[],"checks":{"started":true,"groovy":true,"accepting":true}}
```

| Check | Fails while |
|---|---|
| `started` | Petriflow data is not initialised or the listeners are not both up yet |
| `groovy` | the warm-up compile has not finished, or the validator is not healthy: no daemon is running **and** every slot has failed three starts in a row (for example **no `groovy` on `PATH`**, or a wrong `JAVA_HOME`). Failed starts are retried in the background (1 s, 2 s, 4 s … 30 s), so the check turns true again by itself when one start succeeds; one failing slot beside a running daemon does not fail it |
| `accepting` | the process is draining after `SIGTERM` |
| `batches` | the effective batch store is the **filesystem** and `PACKAGE_BATCH_DIR` cannot be created or written (a probe file is created and removed, result cached for 10 s). Not evaluated for the Valkey and memory stores. |

**Valkey is deliberately not a readiness check**: a cache outage must not take `/mcp` and one-shot packaging out of
rotation. While Valkey is down only the batch endpoints answer 503 (see [Scaling](operations/scaling.md#failure-isolation)).

Timing: the JVM warm-up is part of readiness. Cold start took about 4 s to `/ready` on a quiet host and about 12 s with two JVMs on a loaded 20-core
host (*measured*); allow a generous startup window (for example `startupProbe` with a failure budget of 60–90 s), then
probe readiness every 5–10 s. Probes are not access-logged and not traced.

## Shutdown

On `SIGTERM` (or `SIGINT`):

1. **t0**: `/ready` answers 503 at once (`shutdown.draining`). Both listeners stay open so endpoint removal can propagate.
2. **t0 + `SHUTDOWN_DELAY_MS`** (default 5 s): the listeners stop accepting; in-flight requests drain (`shutdown.closing`).
   Idle keep-alive connections are dropped every 250 ms so a client that finishes later does not stall the drain.
3. The drain is bounded by **`SHUTDOWN_GRACE_MS`** (default 25 s). When it elapses the process destroys the remaining
   connections and exits **1** (`shutdown.forced`). Otherwise the Groovy daemons are stopped and the process exits **0**.
   Closing the services (Groovy pool, telemetry) is capped at 2 s (`shutdown.close_services_timeout`).

**A second signal during the delay phase ends the delay** (`shutdown.skip_delay`): the graceful drain starts at once and
readiness is flipped only once, so pressing Ctrl-C twice stops a development server without waiting. A signal while
draining forces exit 1. The cost: an orchestrator that sends `SIGTERM` twice skips the endpoint-propagation wait. A signal
after the shutdown has finished is only logged (`shutdown.duplicate_signal`). `uncaughtException` and `unhandledRejection`
log a fatal event and exit 1 (also during the delay; the delay timer cannot revive them).

**The orchestrator's termination grace period must exceed `SHUTDOWN_DELAY_MS + SHUTDOWN_GRACE_MS` plus a few seconds**
(30 s of server time with the defaults, so use at least 35–40 s; the conformance run stopped a container in 5.3 s when idle).
A pre-stop sleep in the pod is not needed: the readiness flip and the delay do that job.

## Writable paths

Run with a read-only root filesystem and mount exactly these. Verified with `--read-only --user 1000:1000 --cap-drop ALL
--security-opt no-new-privileges` in `LOCAL` mode.

| Path | Needed? | Why and what to mount |
|---|---|---|
| `/app/storage` (`PETRIFLOW_STORAGE_DIR`) | **Yes, mandatory** | `LOCAL` startup installs the snapshot there; when the directory cannot be created or written the process exits 1 at startup with one `app.start_failed` line (`code` is the errno, `storageDir` the path), before any other component loads. The image declares it a `VOLUME`, which creates an anonymous **writable** volume even with `--read-only`; mount it explicitly (`emptyDir`/tmpfs is enough for `LOCAL`, a persistent volume only for `REMOTE`). |
| `/app/batches` (`PACKAGE_BATCH_DIR`) | **Yes, for the batch endpoints** (filesystem store) | Batches are stored here. If it is not writable `/ready` fails (`batches`) and batch requests answer 503 `Retry-After: 5` with the log event `batch.store_error`. Use a persistent volume only if batches must survive a restart. Not used with the Valkey store. |
| `/tmp` | No (recommended as tmpfs) | The JVMs run with `-XX:-UsePerfData`, so they write no per-process files there; an empty `/tmp/hsperfdata_node` directory may still appear. |
| `$HOME` (`/home/node`, `~/.groovy`) | No | Groovy and compilation work with a read-only home; nothing is created there. |
| `/app/storage/cache.json` (`PETRIFLOW_CACHE_FILE`) | Only in `REMOTE` mode | Written by release synchronization. The image points it into `/app/storage`, so it works with a read-only root. Not touched in `LOCAL` mode. |

Everything else may be read-only. Content of `/app/storage` and `/app/batches` is safe to lose: `LOCAL` data is rebuilt at
every start and batches are ephemeral by design.

tmpfs ownership: Docker accepts `--tmpfs /app/storage:uid=1000,gid=1000`; Podman rejects `uid=`/`gid=` options, so use
`mode=1777` there. In Kubernetes use an `emptyDir` with `securityContext.fsGroup: 1000`.

## Environment

The complete variable table (defaults, units, validity rules) is in [Configuration](getting-started/configuration.md).
Notes for deployers:

- A deployment sets few variables: `DEPLOY_ENV`, `TRUST_PROXY` (a CIDR list of your ingress), `GROOVY_POOL_SIZE` to match
  the CPU limit, `VALKEY_*` for multi-instance batches, `OTEL_*` for telemetry.
- Secrets (`VALKEY_PASSWORD`, `OTEL_EXPORTER_OTLP_HEADERS`) go in through environment variables from a secret store. They
  are never logged (`config.effective` omits Valkey credentials) and never passed to the Groovy daemons.
- A blank variable counts as unset; an invalid value stops the start with `Invalid configuration:` on stderr (every
  problem listed, no stack trace) and exit code 1 (the container restarts in a loop: alert on it).
- Behind an ingress set `TRUST_PROXY` to your ingress CIDR range or the **exact** hop count. With `false` (the default)
  and a non-loopback `HOST`, the server logs `config.trust_proxy_off`: all clients then share one per-client quota. A hop
  count larger than the real number of proxies lets a client pick its own address (see
  [Configuration](getting-started/configuration.md#server-and-http)).
- Do not clear or override `JAVA_HOME` (see [Image](#image)).

## Network

- **`LOCAL` mode needs no outbound traffic at all.** The conformance run saw no established outbound TCP socket and the
  container became ready and validated actions with `--network none`.
- Optional outbound destinations: the **Valkey** endpoints (`VALKEY_ADDRESSES`) and the **OTLP** endpoint
  (`OTEL_EXPORTER_OTLP_*`). `REMOTE` mode additionally needs `https://api.github.com` and GitHub asset downloads.
- Recommendation: **deny all other egress.** It is the main limiter of the blast radius if the Groovy annotation guard were
  ever bypassed (see [SECURITY.md](https://github.com/petriflow/petriflow.ai/blob/main/SECURITY.md)).

## Sizing

The memory a pod needs is approximately

```text
Node baseline + upload burst + GROOVY_POOL_SIZE × (JVM caps + ~150 MiB overhead) + headroom
```

- **Node baseline**: about 120 MiB idle (*measured*), growing under traffic; the mixed 60 s load peaked at ~400 MiB for Node.
- **Upload burst**: not `×3` of the payload but about **×6 for the first large upload**. A 20 MiB upload grew Node by
  131 MiB (about 6.5× the payload); later concurrent uploads reused the grown heap (+20 MiB each, about ×1). So allow
  about `6 × PACKAGE_MAX_BYTES` for the first concurrent upload and `1 × PACKAGE_MAX_BYTES` for each further one in
  `PACKAGE_MAX_CONCURRENT_UPLOADS`. This is a bounded burst: `PACKAGE_MAX_CONCURRENT_UPLOADS` caps it per instance.
- **JVMs**: default caps are `-Xmx256m` heap plus metaspace and thread stacks. Idle after warm-up two JVMs used about
  490 MiB together; under validation load they grew to about 880 MiB together (+105 MiB each as they reach their heap).
- **CPU**: validation is CPU-bound and bursty: a busy validator used 3–7 cores on average and peaked near 9 cores in
  1-second samples (JIT compiler threads of the JVMs), and throughput saturated at about 60 compiles/s. Set a CPU limit
  deliberately; `nice` lowers the effect of the JVMs on the Node event loop but does not cap CPU.

Measured on a host process tree (Node + 2 JVMs, shared 20-core machine): idle **612 MiB**, steady mixed load peak
**1.29 GiB**. A conservative starting point for the default configuration is a **2 GiB memory limit and 2 CPUs**
(extrapolated from those measurements, not measured as such), then adjust with the load script
([Capacity](operations/capacity.md)). Raising `GROOVY_POOL_SIZE` adds about 440 MiB per JVM under load.
A heap that stays at its peak is not a leak: V8 keeps the grown heap.

## Scaling

`/mcp` and one-shot packaging are stateless and scale by adding replicas; batches need Valkey (or a single instance). See
[Scaling](operations/scaling.md) for what is per instance and what is global, and which metrics to scale on.

## Observability contract

Logs are JSON lines on stdout with a stable event taxonomy, metrics and traces use OpenTelemetry names, and `/metrics` is
served on the internal port when enabled. The log events, metric names, spans and suggested alert thresholds are listed
in [Observability](operations/observability.md).

## Hardening recommendations

Text only; the repository does not ship these manifests.

- Run as non-root with a numeric uid (`runAsUser: 1000`, `runAsNonRoot: true`), `readOnlyRootFilesystem: true`,
  `allowPrivilegeEscalation: false`, drop all capabilities, default seccomp profile.
- No service-account token mounted, no secrets mounted except those listed above, no Docker socket.
- Admission to the internal port limited to the kubelet and the metrics scraper (NetworkPolicy, security group).
- Egress limited to Valkey and the OTLP collector (none at all in `LOCAL` without telemetry).
- Memory and CPU limits and a restart policy; a PodDisruptionBudget for replicated deployments.
- TLS, request-size and **rate limiting at the ingress**: the server has per-client quotas for uploads and batches, but
  no general request rate limit. Also at the ingress: rate limiting of batch creation and of requests with unknown batch
  ids (each costs one store round trip, `DELETE` is outside the upload limits), and a CORS policy if browsers call `/mcp`
  (the server does not answer `OPTIONS /mcp`).
- Do not forward a caller's `traceparent` to the server unless you want it adopted (`OTEL_PROPAGATORS` defaults to `none`).
- Egress rules that deny everything except Valkey and the OTLP collector are the main limiter if a Groovy guard were ever
  bypassed.
- Valkey: dedicated instance or key prefix, `maxmemory` and `noeviction`, an ACL user limited to the prefix (see
  [Scaling](operations/scaling.md#valkey-operations)).

## Conformance script

`bash scripts/conformance.sh <image>` starts the image the way a hardened cluster would and prints PASS or FAIL per check
(exit 1 on any failure). It needs `curl` and either `podman` or `docker` (override with `CONTAINER_RUNTIME`).

```bash
podman build -t petriflow-mcp:local .
bash scripts/conformance.sh localhost/petriflow-mcp:local
```

It starts three containers. The main one runs with `--read-only --user 1000:1000 --cap-drop ALL --security-opt
no-new-privileges`, tmpfs on `/tmp`, `/app/storage` and `/app/batches`, started from `/` instead of `/app`; the second has
`--network none`; the third has a root filesystem that is **not** read-only, so a refused write proves file permissions
rather than `--read-only`: uid 1000 cannot create files in `/app/dist`, `/app/node_modules` or `/app/src/groovy`, cannot
append to `Validator.groovy` or `package.json`, can write `/app/storage` and `/app/batches`, and there is no `javac`,
`jshell`, `jar`, `jdb` or `jlink` (only `java`). The main container checks: public landing page and `/mcp`;
internal `/health` and `/ready` 200; `/health`, `/ready`, `/metrics` and `/admin/petriflow/sync` 404 on the public port;
`validate_action` valid, invalid and an exploit attempt (no file created); one-shot and batch packaging with
`validate=true`; uid 1000 for every process; PID 1 is `tini`; no capabilities and `NoNewPrivs`; the root filesystem stays
unchanged (`diff` empty apart from runtime-injected `/etc` entries); only the documented paths are written; no
EROFS/EACCES in the log; no outbound TCP connection; a second container with `--network none` becomes ready and stops with
exit 0; and the stop time stays within `SHUTDOWN_DELAY_MS + SHUTDOWN_GRACE_MS + 3 s`.

Environment: `CONTAINER_RUNTIME`, `SHUTDOWN_DELAY_MS` (default 5000), `SHUTDOWN_GRACE_MS` (default 25000),
`READY_TIMEOUT` (seconds, default 90). The last run of the hardening release passed all 42 checks (rootless Podman,
*measured* by the author of the image change, on a build made before the last logging edits, which do not touch the image
layout): earlier runs showed `/ready` 200 after 12.5 s on a loaded host and after 3.9 s on a quiet one, and a stop in
5.2–5.3 s with exit 0. Run it once more on the release image. The script is not run in CI (`release.yml` smoke-tests the
image on `/ready` only), and the file is not executable, so call it with `bash`. `REMOTE` mode on a read-only root (the image's `PETRIFLOW_CACHE_FILE`) was not exercised because it needs
the network.

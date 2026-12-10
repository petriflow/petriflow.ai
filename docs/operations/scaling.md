# Scaling

The server scales out by adding replicas, with one stateful exception: **application packaging batches**. This page says
what is stateless, which batch store fits which scenario, which limits are per instance and which are global, and what to
watch when deciding to add a replica.

## What is stateless

| Surface | State | Replicas |
|---|---|---|
| `POST`/`GET /mcp` | None. MCP requests are independent; no sticky sessions. Language data is baked into the image (`LOCAL` mode) and every replica serves identical data. | Any number, any load-balancing policy. |
| `POST /applications/package` (one-shot) | None. The upload is buffered in the request and the ZIP is returned. | Any number. |
| `validate_*` tools and `validate=true` | Per-process Groovy daemons and a per-process queue. | Each replica brings its own pool; capacity grows with replicas. |
| Batch endpoints `/applications/package/batches*` | **Batches** (see below). | Need a shared store. |
| Landing page, `/health`, `/ready`, `/metrics` | None. | Any number. |

Rolling updates are safe: all `LOCAL` instances of one image serve identical data. The orchestrator's termination grace
period must respect the [shutdown timeline](operations/deployment-contract.md#shutdown).

## Batch stores

`PACKAGE_BATCH_STORE=auto` (the default) picks **Valkey when `VALKEY_ADDRESSES` is set, otherwise the filesystem**; it
never picks the in-memory store. The store is created on the first batch request, so startup never waits for Valkey.

| Scenario | Store | Behaviour |
|---|---|---|
| One instance | `filesystem` (default) | Batches are directories under `PACKAGE_BATCH_DIR`: `<batchId>/meta.json`, `manifest.xml` (only if a manifest was uploaded), `processes/<processId>.xml`. Retained bytes are not in the Node heap. Batches survive a restart when the directory is persistent. Limits (open batches, per-client quota, retained bytes) are exact inside the process: every check runs under one store-wide lock together with its write. |
| Several instances, a shared volume | `filesystem` on a shared directory | **Best effort.** Instances see each other's batches, but global limits and per-client quotas are soft: a race can exceed them by one request per racing instance. The volume must support hard links (`link(2)`) and atomic renames; on one without hard links every upload answers 503 with `batch.store_error` (code `EPERM` or `ENOSYS`). |
| Several instances, global limits | `valkey` | Atomic server-side scripts: limits, quotas and duplicate detection are exact across instances. Any instance can create, extend, complete or cancel any batch. |
| Tests, single instance | `memory` (explicit) | Held in the Node heap, lost on restart, not shared. Never selected automatically. |

Batch ids are random UUIDs and act as bearer capabilities: knowing the id is the permission, so ids are never logged and
never used as a metric label or span attribute (disk and Valkey errors are logged without the failing path or key, so an id
cannot leak that way either). Every id from a URL must be a lowercase UUID in the `8-4-4-4-12` shape before it can reach a
path or a Valkey key; anything else is a 404 before a store is touched.

Two facts about what is **stored** per batch: the client key (the IPv4 address, or the `/64` prefix of an IPv6 client) is kept
in `meta.json` (filesystem) or in the `client` field of the batch hash (Valkey) for up to the batch lifetime (2 h by
default), to count the per-client quota. It is never logged. Treat it as personal data under your retention rules.

### Quotas: per instance or global

| Limit | Filesystem, one instance | Filesystem, shared dir | Valkey |
|---|---|---|---|
| `PACKAGE_MAX_BATCHES`, `PACKAGE_MAX_RETAINED_BYTES` | exact | soft (can exceed by one request per instance) | exact, global |
| `PACKAGE_MAX_BATCHES_PER_CLIENT` | exact | soft | exact, global |
| `PACKAGE_MAX_PROCESSES`, `PACKAGE_MAX_BYTES` (per batch) | exact | verified after the write and rolled back | exact |
| Duplicate process id in a batch (409) | exact | exactly one winner (atomic `link`) | exactly one winner |
| `PACKAGE_MAX_CONCURRENT_UPLOADS`, `PACKAGE_MAX_UPLOADS_PER_CLIENT` | per instance | per instance | **per instance** |
| Groovy character budget of a batch (`GROOVY_MAX_REQUEST_CHARS`) | per instance | per instance | **per instance** |

Upload concurrency is about the memory of one process (each upload is buffered, and a finished ZIP is held until it is
written), so it is always per instance. The slot is held until the **response has been written** (or cut off after
`PACKAGE_RESPONSE_TIMEOUT_MS`, 2 min), so a slow reader counts against the limits for up to that long. With several
replicas a client can hold `PACKAGE_MAX_UPLOADS_PER_CLIENT` requests on each. The Groovy budget of a batch is kept in the
memory of the instance that handled the uploads, so a batch validated across `N` instances can spend up to
`GROOVY_MAX_REQUEST_CHARS` on each.

The client identity for per-client quotas is derived from `request.ip`: an IPv4 address, an IPv4-mapped IPv6 address
counted as that IPv4 address, and for other IPv6 clients the `/64` prefix. Behind an ingress `request.ip` is the ingress
address unless `TRUST_PROXY` is set to the ingress CIDR range(s) or the exact hop count (see
[Configuration](getting-started/configuration.md#server-and-http)); without it every client shares one quota, and the
server logs `config.trust_proxy_off` at startup.

### Expiry

A batch expires `PACKAGE_BATCH_IDLE_TTL_MS` (30 min) after its last successful touch, and at the latest
`PACKAGE_BATCH_MAX_LIFETIME_MS` (2 h) after creation; touching never extends the absolute lifetime. `expiresAt` in the
responses is the earlier of both. The filesystem store sweeps every 60 s, on every create and add, and at start (valid
directories are adopted, expired ones removed; directories without a readable `meta.json` are removed after 60 s;
entries whose names are not UUIDs are never touched). The Valkey store takes every timestamp from the Valkey server
(`TIME`), so clock skew between instances does not matter; key TTLs of expiry plus 60 s only garbage-collect what
instances left behind.

## Valkey operations

Valkey is optional and only used for batches. The server uses the official `@valkey/valkey-glide` client, loaded
dynamically only when Valkey is configured.

| Topic | Recommendation |
|---|---|
| Keys | `<VALKEY_KEY_PREFIX>:{petriflow}:batches` (sorted set), `…:batch:<id>` and `…:batch:<id>:p` (hashes). Every key carries the hash tag `{petriflow}`, so all keys are in one cluster slot and the scripts are valid on standalone and cluster. Use a distinct `VALKEY_KEY_PREFIX` per environment on a shared Valkey. |
| `maxmemory` | At least `PACKAGE_MAX_RETAINED_BYTES` plus headroom. One add can send up to `PACKAGE_MAX_BYTES` in a single command: keep `proto-max-bulk-len` at its default (512 MiB) and `client-query-buffer-limit` at 64 MiB or more. |
| Eviction | `maxmemory-policy noeviction`, so a full instance rejects writes (503) instead of dropping live batches. |
| Persistence | Off is fine; batches are ephemeral. |
| ACL | A dedicated user limited to the key prefix (`~<prefix>:*`) that may run scripts (`EVALSHA`, `SCRIPT LOAD`) and the commands the scripts use: `TIME`, `HGET`, `HMGET`, `HSET`, `HEXISTS`, `HKEYS`, `HSTRLEN`, `HINCRBY`, `ZADD`, `ZREM`, `ZRANGE`, `ZRANGEBYSCORE`, `DEL`, `PEXPIRE`. This list comes from reading the scripts; it was not verified against a real ACL file (the tests run as the default user). |
| High availability | **Cluster mode** (`VALKEY_MODE=cluster`) or a managed or proxy endpoint that presents one address. **Sentinel is not supported** by the client. A standalone address with replicas reads from the primary only. |
| TLS and credentials | `VALKEY_TLS=true`; `VALKEY_USERNAME` is only sent together with `VALKEY_PASSWORD`. |
| Timeouts and connections | `VALKEY_REQUEST_TIMEOUT_MS` (default 500) is the timeout of the small commands and the first-connect timeout; raise it for a distant or cross-zone Valkey. Commands that carry XML (adding processes, creating a batch with a manifest, reading a process or the manifest) use a **second connection** with a timeout of at least `VALKEY_PAYLOAD_TIMEOUT_MS` (default 15000), because a 5 MiB payload does not fit a 500 ms budget. Each instance therefore holds two connections (one when the configured request timeout is already at least the payload timeout). |
| Timeouts that fire anyway | A payload command that times out is **settled** by reading the batch on the same connection: an add whose processes are all present is reported as success (and the same upload repeated is a 409), a vanished batch is 404, anything else is 503 `Retry-After: 5` (log `package_batch_timeout_settled`). A timed-out batch creation that ran later leaves one orphan batch that nobody holds the id of; it expires with its idle TTL and counts against the client quota until then. |

Cluster mode was exercised against a real three-primary cluster in a local test; CI runs the standalone Valkey 8 service
container only.

### Cost model

Open batches, retained bytes and a client's open batches are derived from the live batches inside the scripts instead of
being kept as counters (a counter drifts when a key expires behind the scripts' back). The cost is one hash read per open
batch on create and add: negligible at the default `PACKAGE_MAX_BATCHES=10`, but raising it into the thousands would make
every create a millisecond-scale script. The filesystem store has the same shape (it scans every batch directory).

## Failure isolation

| Failure | Effect |
|---|---|
| Valkey down or unreachable | Only `/applications/package/batches*` answer **503 `Retry-After: 5`** (log `batch.store_unavailable` on a failed first connect, `package_batch_store_error` when a command fails; both once per outage, followed by `batch.store_started` / `package_batch_store_recovered` when it works again). `/mcp`, one-shot packaging and `/ready` are unaffected (verified end to end). Reconnection is automatic. Keep `maxmemory-policy noeviction`: if Valkey nevertheless loses a batch's data, `complete` notices that the stored processes do not match the process count and answers 503 (`batch.content_mismatch`) instead of building a short archive, but the batch is gone. |
| Filesystem store directory not writable | Batch endpoints answer 503 and `/ready` fails (`batches`). |
| Groovy daemon timeout or crash | Only the job **running** on that daemon fails (a "validator busy/unavailable" error or a 503). Jobs waiting behind it move once to another daemon (a job displaced a second time gets the 503). The daemon is replaced at once if it had been ready; a daemon that fails to start is retried in the background after 1 s, 2 s, 4 s … up to 30 s. |
| One replica restarts | Its in-flight requests finish within the drain window; with Valkey, batches are unaffected. With the filesystem store on a non-shared volume the batches of that pod are lost unless the volume is persistent. |

Store failures are logged **when they start (or their cause changes) and once on recovery**, not per request, per metrics
scrape or per sweep tick, so a long outage writes a handful of lines. The per-request signal is `package.rejected` with
`reason=store` and the 503 itself.

## REMOTE mode is not for replicas

`PETRIFLOW_MODE=REMOTE` makes every replica download releases from GitHub at startup and write its own `cache.json` and
`storage/`. Run replicated deployments in `LOCAL` mode; use `REMOTE` for a single instance, or for a separate
synchronizing job whose result is baked into an image. Only the internal listener serves `POST /admin/petriflow/sync`.

## Scaling signals

Names are the Prometheus spelling (see [Observability](operations/observability.md#metrics)).

| Signal | Reading |
|---|---|
| CPU of the container | Validators are CPU-bound; this is the primary scale-out signal. |
| `groovy_queue_length` (waiting + running) against `GROOVY_MAX_QUEUE` | Sustained values above half the queue mean the pool is saturated. |
| `increase(mcp_tool_calls_total{outcome="busy"}[5m])` | Callers already receive "validator busy": scale out now. |
| `rate(package_rejected_total{reason="busy"}[5m])` | The upload concurrency cap is being hit. |
| `process_memory_rss` against the limit | Memory pressure from uploads or the JVMs. |
| `nodejs_eventloop_delay_p99` | The Node loop is starving (too many parallel validations on too little CPU). |

Scale down slowly: a stabilization window of at least 5 minutes is sensible because starting a replica costs a JVM warm-up
of several seconds and readiness waits for it.

## Multi-instance test

`test/integration/multi-instance.integration.test.ts` starts two built server processes that share one Valkey (and a third
one pointed at a closed Valkey port) and checks the shared-batch behaviour. It needs a built server and a Valkey:

```bash
pnpm build
podman run -d --rm --name petriflow-valkey -p 6379:6379 docker.io/valkey/valkey:8
PETRIFLOW_TEST_SERVER_PATH=dist/ts/index.js VALKEY_ADDRESSES=127.0.0.1:6379 \
  pnpm vitest run test/integration/multi-instance.integration.test.ts
podman stop petriflow-valkey
```

It verifies that an MCP `initialize` on one instance and `tools/call` on another both work, one-shot packaging on either
instance, a batch created on A, extended on B and completed on A, a parallel add of the same process id from A and B
(exactly one 200 and one 409, five rounds), the per-client quota being global across both instances, unknown and malformed
batch ids answering 404 everywhere, and a third instance with an unreachable Valkey answering 503 on the batch endpoints
while `/mcp`, one-shot packaging, `/health` and `/ready` stay 200. A single-instance filesystem flow runs in the same file
without Valkey.

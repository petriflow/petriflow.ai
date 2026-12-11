# Administration

The internal listener (port `9090`, never public) carries an admin API under `/admin/*`. It lets an operator look at a
running instance and change a few things without a redeploy: take it out of rotation, switch a tool or a validation rule
off, refuse packaging or validation for a while, restart the Groovy validators, clean up packaging batches, and raise the
log level for a short time.

The same things are available in a browser console at `/admin/` on the internal port (see
[The admin console](#the-admin-console)).

Configuration itself is **not** changed through this API. Limits, ports, stores and modes stay in the environment, so your
deployment tooling remains the source of truth.

## Two modes

| `ADMIN_TOKEN` | What you get |
|---|---|
| **Not set** (default) | Read-only: `info`, `status`, `versions`, `batches`, `flags`, `cluster`. They rely on the network isolation of the internal port, like `/metrics`. Every route that changes something **does not exist** (`404`). |
| **Set** (at least 32 characters) | Everything. **Every** `/admin/*` request, reads included, must send `Authorization: Bearer <token>`. `/health`, `/ready` and `/metrics` are not affected. |

```bash
# docker run: publish the internal port to localhost only, and set a token
docker run --rm -p 127.0.0.1:3000:3000 -p 127.0.0.1:9090:9090 \
  -e ADMIN_TOKEN="$(openssl rand -hex 32)" netgrif/petriflow-mcp:latest

# Kubernetes: reach one pod's internal port, never put 9090 on a Service or Ingress
kubectl port-forward pod/<pod> 9090:9090
```

The examples below assume `ADMIN=http://127.0.0.1:9090` and `AUTH="Authorization: Bearer $ADMIN_TOKEN"`. Keep the token in
a secret, rotate it by restarting with a new value, and never expose the internal port to untrusted networks: the token is
an additional barrier, not a replacement for network isolation.

The token must be at least 32 characters of printable ASCII without spaces (anything else cannot be sent in a header, so
the server refuses to start with it). A wrong or missing token is `401` with `WWW-Authenticate: Bearer`. The check covers
every request that reaches an `/admin` route, however its path is written (percent-encoded letters and absolute-form request
targets included). There is no lockout after repeated failures (a lockout
would let anyone who can reach the port keep the operator out); failures are logged (`admin.auth_failed`, at most 10 lines
per minute) and counted (`admin.actions{action="auth",outcome="denied"}`).

## The admin console

Open `http://127.0.0.1:9090/admin/` (through the same `docker run -p 127.0.0.1:9090:9090` or `kubectl port-forward`
as above). It is a small page served by the internal listener only (dark theme only); the public port answers `404` for it.

- **With `ADMIN_TOKEN`** the console asks for the token, keeps it in that browser tab only (`sessionStorage`, gone when the
  tab closes) and sends it as the bearer header. A wrong token returns you to the sign-in. **Sign out** forgets it at once.
- **Without `ADMIN_TOKEN`** it is read-only: a banner says so and there are no action buttons.
- **With Valkey** a selector chooses between *Cluster* (every instance) and *This instance only* for kill switches,
  maintenance and the log level; the instance list comes from the cluster registry, so it never depends on which pod the
  load balancer happens to reach.

| Tab | Shows | Lets you |
|---|---|---|
| Overview | Ready instances, stored state generation, Groovy queue, open batches, maintenance, and a **Needs attention** list (drained or unready instances, instances that have not caught up, drift between instances, Valkey unreachable) | |
| Instances | One row per instance: image, state, Groovy daemons and queue, generation, uptime; details with the configuration hash and the Petriflow data hashes | Drain, resume, restart Groovy (per instance) |
| Controls | Every tool and validation rule with its state (switched off by you, or by the environment, which the console cannot undo), maintenance, log level, and how many instances applied the stored state | Switch tools and rules off or on, switch maintenance on or off with a reason and an end, raise the log level temporarily |
| Batches | Open packaging batches by reference, size, age and time to expiry | Delete a batch, sweep expired ones, purge a client (type the client reference to confirm) |
| Versions | A table of instances by Petriflow version with content hashes, differences marked; in `REMOTE` mode the last synchronization | Synchronize now (`REMOTE`) |

Anything that cannot be taken back, or that reaches every instance, asks for confirmation first; switching on maintenance
for the whole cluster requires typing `maintenance`. The page refreshes itself every few seconds while the tab is visible and
backs off when the server cannot be reached ("Connection lost"). The console has no log viewer and no configuration editor
(see above). It sends no data anywhere except to the server it was loaded from.

## Scope: this instance or the whole cluster

Every route that changes the runtime state (`flags`, `maintenance`, `log-level`, `drain`, `resume`, `groovy/restart`) accepts
`?scope=instance` (the default) or `?scope=cluster`.

| | Without `VALKEY_ADDRESSES` | With `VALKEY_ADDRESSES` |
|---|---|---|
| `scope=instance` | This process only. | This process only. Other replicas never see it. |
| `scope=cluster` | `409 cluster_scope_unavailable`. | Stored in Valkey and applied by **every** replica, from any replica you ask. |
| Where it lives | In memory: a restarted pod forgets it. | Cluster changes in Valkey (no expiry, but lost if Valkey loses its data); instance changes in memory. |

With Valkey, a request through a load balancer can reach any pod and `scope=cluster` still changes all of them. Instance scope
needs the one pod: reach it directly (a headless Service, or a port-forward to that pod).

**How a cluster change spreads.** Each replica polls Valkey every `ADMIN_POLL_INTERVAL_MS` (5 s by default). The replica that
took your request applies the change at once; the others within one poll interval. A replica that starts later applies the
stored state at its first poll, so a new pod does not come up without the kill switch. `GET /admin/cluster` shows which
replicas have caught up (below).

**The two states add up.** What is in force on an instance is what was set for the cluster **plus** what was set on that
instance: a tool is disabled if either disabled it; maintenance is on if either switched it on; the log level is the more
verbose of the two. Switching a tool back on for the cluster does not lift a switch an operator set on one instance.

**One-shot commands.** `drain`, `resume` and `groovy/restart` with `scope=cluster` are *queued*: the answer is
`{"queued": true, "target": "all", "seq": 7}` and every replica carries the command out at its next poll. Add
`?instance=<id>` (an id from `GET /admin/cluster`) to address one replica. A replica that starts after a command was queued
does **not** carry it out ("starts" means: first reaches Valkey; one that cannot reach it at boot skips what was queued until
then). The command log keeps the newest 100 commands and expires an hour after the last one was queued; a replica that was
cut off from Valkey and comes back carries out the commands it missed (up to those 100) in order, so do not leave a stale
`drain` in the log. An instance cannot be named `all` (that word means every instance).

**When Valkey is down.** Nothing that serves requests depends on it: `/mcp`, packaging, validation and `/ready` read the state
the replica already has, and instance-scope changes keep working. A cluster change or command answers
`503 cluster_unavailable` and changes nothing; `GET /admin/cluster` shows this replica with `"degraded": true`. The replica
keeps the last cluster state it applied and picks up again when Valkey is back (one `admin.control_plane_error` line when the
outage starts and one `admin.control_plane_recovered` line when it ends). A stored state that is not valid, or an empty store
(Valkey was flushed), changes nothing on the replicas: an operator's kill switch is never lifted by accident.

Two operators changing the cluster at the same moment are both applied (the store is updated with compare-and-set and the
loser retries). Deadlines (`durationMs`) are absolute times taken from the clock of the replica that set them, so clock skew
between replicas moves a deadline by the skew.

## Reading

| Route | Answers |
|---|---|
| `GET /admin/info` | Instance id (the host name), image version, mode, start time and uptime, Node version, `capabilities` (`auth`, `mutating`, `cluster`), the effective configuration, a 12-digit hash of it, and the startup configuration warnings. The configuration view leaves out credentials, host paths, the addresses and key prefix of Valkey and the batch directory (they are in the `config.effective` startup log); it still shows limits, ports and modes, so without a token keep the internal port private. |
| `GET /admin/status` | What `/ready` checks and which check fails, whether the instance is drained by an operator or by shutdown, the Groovy pool (`healthyDaemons`, `queueLength`, `inflight`), uploads in progress, the batch store's open batches and retained bytes (`null` if it cannot answer, `0` until the store exists: this route is meant for polling and never starts the store), memory, and the generation of the runtime state. |
| `GET /admin/versions` | The Petriflow versions the instance serves: `installed`, `latest`, `prerelease`, `releaseDate`, and a `contentHash` (SHA-256) for the bundled snapshot. In `REMOTE` mode also `lastSync`. Differing hashes between replicas mean they run different data. `lastSync` shows the error text of a failed run, which can name a path on the host: without a token keep the internal port private. |
| `GET /admin/batches` | Open packaging batches (at most 500): a `ref`, application id, process count, size, age, seconds to expiry, whether validation is on, and a `client` reference; plus a summary per client. Unlike `status` it starts the batch store if no batch request has done so yet, so that a replica shows the batches of the shared store. |
| `GET /admin/flags` | Every tool and validation rule with who disabled it (`environment`, `admin`, or nobody), the maintenance state, the configured and effective log level, and unknown names found in `PETRIFLOW_DISABLED_*`. |
| `GET /admin/cluster` | Without Valkey: this instance (`clusterAvailable: false`). With Valkey: every replica that has reported in the last `3 × ADMIN_HEARTBEAT_INTERVAL_MS`, with its version, readiness, drain state, Groovy health, configuration hash, Petriflow versions (with content hashes) and the `appliedGeneration` it has reached, plus `desiredGeneration` (what is stored), `converged` and `total`. The replica you ask is always listed with its current values. A pod that died disappears after about 30 s. When Valkey cannot be reached: this instance with `degraded: true`. |
| `GET /admin/petriflow/sync/status` | `REMOTE` only: the outcome of the last synchronization run of this process, or `{"lastRun": null}`. |

```bash
curl -s -H "$AUTH" $ADMIN/admin/status
```

### References, not ids

A batch id is a bearer capability and a client key is an IP address, so neither is ever shown. A **batch reference** is the
first 8 hex digits of the SHA-256 of the id; a **client reference** is `c-` plus 8 hex digits of the SHA-256 of the client
key (an IPv4 address, or the `/64` of an IPv6 client). References are stable across instances and restarts. They are enough
to act on a batch or a client, but they cannot be turned back into an id. A client reference is a hash of an IP address, and
the IPv4 space is small enough to enumerate: treat it as personal data under your retention rules.

## Changing (needs `ADMIN_TOKEN`)

All bodies are JSON with `Content-Type: application/json`, at most 4 KiB, and strict: an unknown key is a `400`. A rejected
request changes nothing. Send `Content-Type` only with a body: a request that claims JSON but has none (a `POST` or
`DELETE` with the header and no data) is a `400`.

### Take an instance out of rotation

```bash
curl -s -X POST -H "$AUTH" $ADMIN/admin/drain     # {"draining": true}
curl -s -X POST -H "$AUTH" $ADMIN/admin/resume    # {"draining": false}
```

Drain makes `/ready` answer `503` (check `accepting`) so the orchestrator stops sending traffic; the process keeps
running and `/health` stays `200`. Resume reverses it, but it never cancels a shutdown that has started.

### Restart the Groovy validators

```bash
curl -s -X POST -H "$AUTH" $ADMIN/admin/groovy/restart    # {"restarted": 1, "deferred": 1}
```

For a JVM that is wedged or degraded. It never fails a request: an idle daemon is replaced at once, a busy one when its job
has finished, and waiting jobs are then answered by the new daemon. Starting a JVM takes a couple of seconds, so validation
requests wait in the queue meanwhile (and `/ready` stays `200` because the pool counts as startable); do not call it in a loop. It is not counted as a fault (`groovy.daemon.recycle`
is logged, `groovy_daemon_restarts_total` is not touched).

### Kill switch for tools and validation rules

```bash
curl -s -X PUT -H "$AUTH" -H 'Content-Type: application/json' $ADMIN/admin/flags \
  -d '{"tools": {"disable": ["validate_action"]}, "rules": {"disable": ["place-tokens"]}}'
curl -s -X PUT -H "$AUTH" -H 'Content-Type: application/json' $ADMIN/admin/flags \
  -d '{"tools": {"enable": ["validate_action"]}}'
```

- A disabled tool is **not run**: the caller receives an error result `Tool "<name>" is temporarily disabled by the
  operator` and the call is logged and counted with `outcome=disabled`. It stays in the `tools/list` answer; only the call
  is refused.
- A disabled rule is skipped by `validate_process` and by packaging with `validate=true`.
- This **adds to** `PETRIFLOW_DISABLED_TOOLS` and `PETRIFLOW_DISABLED_RULES`; it never re-enables what the environment
  disabled. Asking to enable such a name is `409 locked_by_environment` and nothing is applied; asking to disable one is a
  no-op.
- Names must exist (`400` otherwise).

### Maintenance

```bash
curl -s -X PUT -H "$AUTH" -H 'Content-Type: application/json' $ADMIN/admin/maintenance \
  -d '{"packaging": true, "reason": "moving the batch volume", "durationMs": 1800000}'
curl -s -X PUT -H "$AUTH" -H 'Content-Type: application/json' $ADMIN/admin/maintenance -d '{"packaging": false}'
```

| Area | While it is on |
|---|---|
| `packaging` | Every packaging `POST` (one-shot, batch create, add processes, complete) answers `503` with `Retry-After: 30` and reason `maintenance`, before any upload is read. Cancelling a batch (`DELETE`) still works. |
| `validation` | A **new** `validate_process`, `validate_action` or packaging with `validate=true` is refused (the tools return an error result with `outcome=disabled`, packaging answers `503`). A validation that has already started runs to its end. |

`durationMs` (1 s to 7 days) ends maintenance by itself; without it the current deadline (if any) stays, and `"durationMs": null` removes it (`"reason": ""` removes the reason). A body only changes what it names: `{"validation": true}` leaves `packaging` as it is. With no deadline maintenance lasts until you switch it off or the pod
restarts, so a forgotten switch means a permanent `503` on that pod. The deadline and the reason belong to maintenance as a
whole: when both areas are on they share them, and setting a new `durationMs` moves the deadline for both. A `durationMs` or
`reason` while no area is on is a `400`. `reason` (at most 200 characters, no control characters) is for operators only: it
is shown by `GET /admin/flags` and never sent to clients or written to the log. `/mcp` calls to other tools and `/ready` are
not affected. A long packaging maintenance can outlast the batches that were open when it started.

### Temporary log level

```bash
curl -s -X PUT -H "$AUTH" -H 'Content-Type: application/json' $ADMIN/admin/log-level \
  -d '{"level": "debug", "durationMs": 600000}'
curl -s -X DELETE -H "$AUTH" $ADMIN/admin/log-level
```

Only a level **at least as verbose** as `LOG_LEVEL` is accepted (`400 level_too_quiet` otherwise), always with a duration of
1 minute to 24 hours; the configured level comes back by itself (`admin.log_level` is logged both times). The change applies
to everything that logs after it.

### Packaging batches

```bash
curl -s -X DELETE -H "$AUTH" $ADMIN/admin/batches/<ref>                  # {"removed": 1}
curl -s -X POST   -H "$AUTH" $ADMIN/admin/batches/sweep                  # {"removed": n}
curl -s -X POST   -H "$AUTH" "$ADMIN/admin/batches/purge?client=c-0a1b2c3d"
```

`<ref>` and the client reference come from `GET /admin/batches`. An unknown reference is `404`; a reference shared by two
batches is `409 ambiguous_ref` (nothing is deleted; use another route or wait). `purge` removes every open batch of one client,
the response to a client that fills its quota. If the store cannot answer, these routes are `503`.

### Synchronization

`POST /admin/petriflow/sync` is unchanged (`REMOTE` only, see [Synchronization](operations/synchronization.md)): without a
token it is open like before; with a token it needs it like every `/admin` route.

## Audit and metrics

Every mutating call writes one `admin.action` log line (action, scope, outcome and, where it means something, a count) and
increments `admin_actions_total{action,outcome}`. The line never carries names, references, reasons or any other input, so
the log is safe to ship. See [Observability](operations/observability.md).

## Errors

`400` invalid input (the message says which field), `401` token, `404` unknown route or reference (a mutating route on a
server without a token is also `404`), `409` a conflict that is explained by its message (`cluster_scope_unavailable` without Valkey,
`locked_by_environment`, `ambiguous_ref`), `413` body over 4 KiB, `415` an unsupported media type, `503` the batch store cannot answer (logged as `admin.store_error`
with the error class only), or Valkey cannot be reached for a cluster change (`cluster_unavailable`).
5xx bodies are generic and carry a `requestId` for the log.

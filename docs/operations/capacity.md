# Capacity

How much memory and CPU the server needs, how it was measured, how to re-measure it on your own hardware, and what the
abuse suite proves. The sizing formula that uses these numbers is in the
[deployment contract](operations/deployment-contract.md#sizing).

> **Caveat.** The numbers below were measured on **one host, as a process tree** (Node plus its two Groovy JVMs) on a
> **shared 20-core machine** whose load average was 20–30 from other work. They are evidence for the shape of the curve,
> not guarantees. They were **not** measured on the release container; re-run the scripts with `--container` on your
> image and hardware before fixing production limits.

## Tools

All scripts are dependency-free Node ES modules in `scripts/` and talk HTTP to a running server (or start one themselves).

### `scripts/load.mjs`: load generator

```bash
node scripts/load.mjs --self-test                      # starts dist/ts/index.js and runs every scenario briefly
node scripts/load.mjs --url http://127.0.0.1:3000 --scenario mcp-read --concurrency 8 --duration 10
```

| Scenario | What one unit of work is |
|---|---|
| `mcp-read` | `tools/list` |
| `validators` | alternating `validate_action` and `validate_process` |
| `packaging-oneshot` | `POST /applications/package` with small process files |
| `packaging-batch` | create a batch, add processes, complete it |
| `mixed` | 60 % reads, 25 % validators, 10 % one-shot, 5 % batches |

Options: `--concurrency N` (8), `--duration SECONDS` (10), `--json FILE`, `--payload-kib N` (4), `--files N` (4) and `--xff`,
which sends a different `X-Forwarded-For` per worker. Results are classed `ok` (2xx), `shed` (429 or 503: the server saying
"busy", expected beyond capacity) and `error` (anything else), with requests per second and p50/p95/p99.

### `scripts/capacity.mjs`: memory and CPU under controlled load

```bash
node scripts/capacity.mjs --self-test [--out capacity.json]
node scripts/capacity.mjs --url http://host:3000 --pid 1234                   # a local server and its Groovy children
node scripts/capacity.mjs --url http://host:3000 --container NAME [--runtime podman|docker]
```

Options: `--steady SECONDS` (60), `--upload-mib N` (20), `--phase SECONDS` (8), `--out FILE`. Phases: idle, then 1, 2 and 3
concurrent uploads of `--upload-mib`, then 1, 2, 4 and 8 concurrent `validate_action`, then a steady mixed load. Uploads run
before the validators so their growth is not mixed up with the JVMs warming to their heap size. `--pid` mode reads Node and
its JVM children from `/proc`; `--container` mode samples `podman stats` or `docker stats` of the whole container (its memory
figure includes page cache, so it reads a little higher than RSS).

### Preparing the target

The generators send `X-Forwarded-For` per worker so the per-client quotas do not shed the load being measured. A target
that is not started by `--self-test` needs:

```bash
TRUST_PROXY=1 PACKAGE_MAX_UPLOADS_PER_CLIENT=0 PACKAGE_MAX_BATCHES_PER_CLIENT=0 \
  PACKAGE_MAX_CONCURRENT_UPLOADS=16 node --enable-source-maps dist/ts/index.js
```

(`PACKAGE_MAX_CONCURRENT_UPLOADS` at least the concurrency you test; with the default of 3, packaging scenarios at 8 workers
are mostly answered 503, which shows up as `shed`, not as errors.)

### Re-running with a container

```bash
podman build -t petriflow-mcp:local .
podman run -d --name petriflow-cap -p 3000:3000 \
  -e TRUST_PROXY=1 -e PACKAGE_MAX_UPLOADS_PER_CLIENT=0 -e PACKAGE_MAX_BATCHES_PER_CLIENT=0 \
  -e PACKAGE_MAX_CONCURRENT_UPLOADS=16 localhost/petriflow-mcp:local
node scripts/capacity.mjs --url http://127.0.0.1:3000 --container petriflow-cap --out capacity-container.json
podman rm -f petriflow-cap
```

## Results

Host process tree (Node + 2 Groovy JVMs), 1 core-equivalent is 100 % CPU:

| Phase | Peak RSS (MiB) | Growth in phase (MiB) | Node-only peak (MiB) | CPU mean / peak (%) | Notes |
|---|---|---|---|---|---|
| idle after warm-up | 612 | – | 119 | 0 / 0 | Node 119 + two JVMs ≈ 490 |
| upload 20 MiB × 1 | 744 | 131 | 250 | 127 / 145 | all 200 |
| upload 20 MiB × 2 | 784 | 40 | 290 | 117 / 176 | +20 MiB per upload |
| upload 20 MiB × 3 | 823 | 61 | 330 | 129 / 155 | +20 MiB per upload |
| `validate_action` × 1 | 909 | 106 | 311 | 478 / 690 | 14 calls/s |
| `validate_action` × 2 | 1122 | 212 | 328 | 661 / 900 | 31 calls/s |
| `validate_action` × 4 | 1201 | 73 | 387 | 409 / 536 | 65 calls/s |
| `validate_action` × 8 | 1268 | 67 | 390 | 340 / 440 | 56 calls/s |
| steady mixed, 60 s | 1294 | 26 | 398 | 146 / 346 | 87 req/s, p95 383 ms, p99 1239 ms; 5246 ok, 0 shed, 0 error |

What to take from it:

- **Uploads cost about ×6, not ×3.** The first 20 MiB upload grew Node by 131 MiB (about 6.5× the payload); later uploads
  reused the grown heap (+20 MiB each). Do not size below about `6 × PACKAGE_MAX_BYTES` for the first concurrent upload.
  These numbers predate the review-fix wave: a package slot is now held until the response is written (up to
  `PACKAGE_RESPONSE_TIMEOUT_MS`), and `complete` holds the whole ZIP in memory (see
  [Application packaging](operations/application-packaging.md#limits)), so a slow reader keeps that memory for longer.
- **Validators are bounded by the pool.** The two JVMs grew from about 490 MiB to about 880 MiB together as they reached
  their `-Xmx256m` heaps (about +105 MiB each at the first step); more concurrency only queues. Throughput saturated at
  about 60 compiles per second.
- **CPU is bursty.** A busy validator used 3–7 cores on average and peaked near 9 cores in one-second samples (JIT threads of
  both JVMs). Give the pod a CPU limit and expect throttling, not errors, when it is lower.
- **Steady state is flat.** Under 60 s of mixed load total RSS peaked at 1.29 GiB and grew by 26 MiB during the phase. A heap
  that stays at its peak afterwards is V8 keeping memory it already grew, not a leak (the abuse suite checks a plateau).

### Load generator (`--self-test`, 8 workers, 5 s per scenario)

| Scenario | Requests | req/s | p50 ms | p95 ms | p99 ms | ok | shed | errors |
|---|---|---|---|---|---|---|---|---|
| mcp-read | 512 | 100.3 | 64 | 200 | 301 | 512 | 0 | 0 |
| validators | 352 | 64.7 | 99 | 289 | 351 | 352 | 0 | 0 |
| packaging-oneshot (4 × 4 KiB) | 509 | 101.2 | 73 | 139 | 233 | 509 | 0 | 0 |
| packaging-batch | 206 | 40.1 | 193 | 256 | 330 | 206 | 0 | 0 |
| mixed | 516 | 102 | 33 | 242 | 1068 | 516 | 0 | 0 |

Numbers vary by about 2× with machine load: an earlier, quieter run gave `mcp-read` 171 req/s with p95 100 ms. The
self-test server uses `PACKAGE_MAX_CONCURRENT_UPLOADS=16`.

## Sizing in practice

1. Start from the formula in the [deployment contract](operations/deployment-contract.md#sizing) and a 2 GiB, 2 CPU pod.
2. Set `GROOVY_POOL_SIZE` to about the CPU limit (default 2); each JVM adds roughly 440 MiB under load.
3. Re-run `capacity.mjs --container` on the real image and hardware; read the peak RSS of the busiest phase, not the idle one.
4. Leave 15–20 % headroom under the memory limit; the alert in [Observability](operations/observability.md#dashboards-and-alerts)
   fires at 85 %.
5. Scale out on CPU and `groovy_queue_length` rather than raising the pool far above the core count
   ([Scaling](operations/scaling.md#scaling-signals)).

## Abuse suite

`test/abuse/` starts the built server with small limits and attacks it. It needs a built server and Groovy and is **not**
part of the normal CI test step (it runs several servers with JVM pools and would starve the timing-sensitive tests). There is no
scheduled workflow: run it by hand before a release.

```bash
pnpm build
PETRIFLOW_TEST_SERVER_PATH=dist/ts/index.js pnpm vitest run test/abuse
```

It takes about 30 s on a quiet machine and about 60 s under load. After every scenario it asserts that `/ready` is 200 and
that a second client is unaffected; process memory is read from `/proc` with a slack of 200 MB (250 MB after the flood).

| Scenario | Covers |
|---|---|
| a | A client opens batches up to its quota, gets 429 with `Retry-After`; a second client identity is unaffected; deleting frees the slot |
| b | A one-byte-per-100-ms upload gets 408 at the deadline while it holds the only slot; others get 429/200; the slot is freed |
| c | 100k-character actions, too many functions, an exhausted Groovy budget, and deeply nested or huge sources: refused or answered within the timeout, the pool recovers every time. Pathological nesting (seven bomb shapes) is answered as an ordinary issue in under 2 s without touching a daemon, while a legitimate compile is in flight |
| d | Ten annotation exploit shapes (`@ASTTest` variants, `@Grab`, `@GrabResolver`, `@Field`, `@BaseScript`, …) through `validate_action` and through packaging with `validate=true`: never accepted, no proof file written |
| e | Uploads holding every slot with other requests answered 503 and `Retry-After`, then a 30-client burst: only 200 and 503 |
| f | Abandoned packaging requests: queued Groovy jobs of disconnected clients are dropped, and a follow-up validation answers promptly |
| g | Malformed, oversized and hostile requests, and path-traversal batch ids on every batch route: all 4xx, nothing written outside the batch directory |
| h | Flood of `tools/list` (500 sequential, then 50 parallel × 5 rounds with a validator riding along): latency bounds hold and RSS reaches a plateau |
| h (slow readers) | Clients that read nothing of a finished ZIP keep their upload slots until they leave, others are refused 503, and the slots free up afterwards (the response deadline `PACKAGE_RESPONSE_TIMEOUT_MS` is covered by route tests) |
| i | The live server's batch directory becomes unwritable: `/ready` answers 503 with `failing: ["batches"]`, batch creation answers 503 with `Retry-After`, one-shot packaging still works, and everything recovers when the directory is writable again (skipped when run as root) |

The Groovy annotation corpus and fuzz (`test/services/action-validation.groovy.corpus.test.ts`) run in the normal test
suite and in CI; see `src/groovy/README.md`. Scenarios assume Linux (`/proc`, 127.0.0.x source addresses as extra client
identities). The abuse suite does not cover `REMOTE` mode behaviour on a read-only root; slow-header and slow-body clients
are covered with real sockets in `test/http/slow-client.test.ts` (the connection is cut within about the configured
timeout plus the 1 s checking interval).

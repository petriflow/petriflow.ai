# Capacity

How much memory and CPU the server needs. The sizing formula that uses these numbers is in the
[deployment contract](operations/deployment-contract.md#sizing).

> **Caveat.** The numbers below come from the project's own load tests on **one host, as a process tree** (Node plus its two
> Groovy JVMs) on a **shared 20-core machine** whose load average was 20–30 from other work. They are evidence for the shape
> of the curve, not guarantees. They were **not** measured on the release container; measure your own image and hardware
> (memory and CPU of the whole container under your expected load) before fixing production limits.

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
  These numbers predate a later change: a package slot is now held until the response is written (up to
  `PACKAGE_RESPONSE_TIMEOUT_MS`), and `complete` holds the whole ZIP in memory (see
  [Application packaging](operations/application-packaging.md#limits)), so a slow reader keeps that memory for longer.
- **Validators are bounded by the pool.** The two JVMs grew from about 490 MiB to about 880 MiB together as they reached
  their `-Xmx256m` heaps (about +105 MiB each at the first step); more concurrency only queues. Throughput saturated at
  about 60 compiles per second.
- **CPU is bursty.** A busy validator used 3–7 cores on average and peaked near 9 cores in one-second samples (JIT threads of
  both JVMs). Give the pod a CPU limit and expect throttling, not errors, when it is lower.
- **Steady state is flat.** Under 60 s of mixed load total RSS peaked at 1.29 GiB and grew by 26 MiB during the phase. A heap
  that stays at its peak afterwards is V8 keeping memory it already grew, not a leak.

### Request throughput (8 concurrent clients, 5 s per scenario)

| Scenario | Requests | req/s | p50 ms | p95 ms | p99 ms | ok | shed | errors |
|---|---|---|---|---|---|---|---|---|
| mcp-read | 512 | 100.3 | 64 | 200 | 301 | 512 | 0 | 0 |
| validators | 352 | 64.7 | 99 | 289 | 351 | 352 | 0 | 0 |
| packaging-oneshot (4 × 4 KiB) | 509 | 101.2 | 73 | 139 | 233 | 509 | 0 | 0 |
| packaging-batch | 206 | 40.1 | 193 | 256 | 330 | 206 | 0 | 0 |
| mixed | 516 | 102 | 33 | 242 | 1068 | 516 | 0 | 0 |

Numbers vary by about 2× with machine load: an earlier, quieter run gave `mcp-read` 171 req/s with p95 100 ms. The test
server used `PACKAGE_MAX_CONCURRENT_UPLOADS=16`.

## Sizing in practice

1. Start from the formula in the [deployment contract](operations/deployment-contract.md#sizing) and a 2 GiB, 2 CPU pod.
2. Set `GROOVY_POOL_SIZE` to about the CPU limit (default 2); each JVM adds roughly 440 MiB under load.
3. Measure the real image on your hardware under your expected load; read the peak RSS of the busiest phase, not the idle one.
4. Leave 15–20 % headroom under the memory limit; the alert in [Observability](operations/observability.md#dashboards-and-alerts)
   fires at 85 %.
5. Scale out on CPU and `groovy_queue_length` rather than raising the pool far above the core count
   ([Scaling](operations/scaling.md#scaling-signals)).

# Testing

Tests use [Vitest](https://vitest.dev) in a Node environment. They must run offline. Most tests need no external process;
three kinds start one and **skip themselves when it is missing**: real-Groovy tests (`groovy` on `PATH`), Valkey tests
(`VALKEY_ADDRESSES`), and end-to-end tests that spawn the built server (`PETRIFLOW_TEST_SERVER_PATH`).

## Running

```bash
pnpm build                                  # once: #xmcp/adapter resolves to the generated .xmcp/
pnpm test                                   # whole suite, once (no watch mode)
pnpm vitest run test/services/storage.service.test.ts
pnpm typecheck                              # source and tests

# everything, as CI does it
podman run -d --rm --name petriflow-valkey -p 6379:6379 docker.io/valkey/valkey:8
PETRIFLOW_TEST_SERVER_PATH=dist/ts/index.js VALKEY_ADDRESSES=127.0.0.1:6379 \
  pnpm test --exclude "test/abuse/**"
```

| Variable | Effect |
|---|---|
| `PETRIFLOW_TEST_SERVER_PATH` | Path of the built entry point (`dist/ts/index.js`). Enables the end-to-end tests: singleton, shutdown, observability, multi-instance, telemetry e2e, the Valkey child-process test and the abuse suite. |
| `VALKEY_ADDRESSES` | `host:port` of a Valkey (version 8 in CI). Enables the Valkey batch-store tests and the multi-instance test. |
| `VALKEY_CLUSTER_ADDRESSES` | Optional: a Valkey cluster; adds the cluster-mode tests (not run in CI). |

`vitest.config.mts` sets `testTimeout` to 30 s and `hookTimeout` to 60 s (several tests start servers and JVMs) and
`GROOVY_POOL_SIZE=1` so each test server starts one JVM instead of two (`test/integration/groovy-pool.integration.test.ts`
starts a two-daemon pool on purpose and checks that parallel validations are served and the queue drains). On a heavily
loaded machine, JVM warm-up can still exceed those waits; timing-sensitive tests (for example
`test/http/index-import.test.ts`, `test/http/slow-client.test.ts`, the shutdown integration test) pass when re-run alone.

### Projects: `unit` and `heavy`

The config defines two Vitest projects. **`unit`** is every `test/**/*.test.ts` except the heavy files and runs in
parallel. **`heavy`** runs one file at a time (`fileParallelism: false`) because each file starts real servers or JVMs that
starve each other in parallel: `test/integration/**`, `test/abuse/**`, `test/telemetry/e2e.test.ts`,
`test/telemetry/doc-metrics.test.ts`, `test/services/action-validation.groovy*.test.ts` and
`test/services/action-validation.hardening.test.ts`. A new test file that spawns the server or a JVM belongs in that list in
`vitest.config.mts`. Run a project alone with `pnpm vitest run --project unit` or `--project heavy`.

## Layout

| Directory | Covers |
|---|---|
| `test/services/` | Services, rules, validation, synchronization, Groovy pool (fake daemons and real JVM), batch stores and their contract suite, config |
| `test/routes/` | HTTP routes, including packaging and the admin sync route |
| `test/http/` | Listeners, readiness, shutdown state machine, request ids, headers |
| `test/logging/` | Log events, access log, privacy (nothing sensitive in any line at `trace`) |
| `test/telemetry/` | Metrics, spans, Prometheus route, the zero-overhead guarantee, OTLP end to end, the diag logger, the event-loop gauge, and `doc-metrics.test.ts`, which parses the tables and alert queries of `observability.md` and checks every metric name, unit and label against a scrape of the built server |
| `test/integration/` | Built-server behaviour: singleton registry, shutdown timeline, observability, multi-instance, startup failures (bad config, unusable storage), a two-daemon pool |
| `test/abuse/` | The abuse suite against the built server (run by hand, see [Load and abuse testing](load-and-abuse-testing.md#abuse-suite)) |
| `test/scripts/` | Tests of the CI helper scripts, the release script and of the Helm chart (`helm-chart.test.ts`, offline: `helm lint` and `helm template` only) |
| `test/helpers/` | Shared fakes (for example a fake Groovy daemon) |

Tests never live under `src/`. `tsconfig.test.json` includes both trees, so test code is type-checked with the source.

## Isolation rules

- **No network.** `ReleaseSyncService` accepts an injected `fetcher`; tests pass a fake that returns canned JSON and ZIP
  buffers.
- **No shared filesystem.** Storage, cache and batch tests use `mkdtempSync` directories and remove them in `finally`.
- **Free ports.** Tests that start a server pick a free port (port `0` or a helper); never hard-code 3000 or 9090 because
  parallel files would collide.
- **Fakes first for the Groovy daemon.** Protocol and pool tests use a fake child process (`test/helpers/fake-groovy.ts`);
  only the dedicated real-daemon files (`action-validation.groovy*.test.ts`, the hardening tests) need Groovy.
- **No global state leaks.** Services are constructed per test, or reloaded with `vi.resetModules()` when the singleton
  registry is the subject.
- **Security-sensitive code gets hostile input** (paths, batch ids, multipart bodies, annotations, XML with attribute floods
  or a DOCTYPE, deeply nested Groovy, hostile function names and bodies), not only the happy path.
- **Spawned servers get their own `PACKAGE_BATCH_DIR`** (and storage directory) under a temp dir created lazily, so the
  `/ready` probe never writes into a shared `os.tmpdir()/petriflow-batches` and skipped files leave nothing behind.
- **Fault tests mock the filesystem layer** (`package-batch-filesystem.fault.test.ts` makes `writeFile` fail after 3 bytes)
  rather than filling a disk; Valkey timeout tests use a lossy client or a 30 ms command timeout against the real container.

## Contract suite for batch stores

`test/services/package-batch-store.contract.ts` exports `describePackageBatchStoreContract(name, factory, options)`: about
33 behaviours (create, add, duplicate ids, limits, per-client quotas, TTLs, lifetime, complete, delete, sweep, concurrent
adds, hostile ids). The memory, filesystem and Valkey stores each call it; a new store must pass it. Clock-driven tests are
skipped for stores whose TTL is server-side (`fakeClock: false`, Valkey).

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
without Valkey. For the operational behaviour this covers, see
[Scaling](../docs/operations/scaling.md#batch-stores).

## CI assertion that nothing guarded was skipped

CI writes a JSON report and runs `node scripts/ci-assert-no-skips.mjs vitest-report.json`, which fails if a test in a file
whose path **below `test/`** contains `groovy`, `valkey`, `integration`, `multi-instance`, `hardening`, `telemetry`,
`abuse`, `readiness`, `filesystem` or `application-package` was skipped, or if such a file ran no tests. Exceptions: the
Valkey contract's clock-driven tests, and the tests that need an unprivileged uid (titles containing `read-only directory`,
`unwritable` or `becomes unwritable`), which may skip only when the guard itself runs as root (`CI_ASSERT_AS_ROOT=1|0`
overrides that for the script's own tests). Run
it the same way locally before relying on a green result:

```bash
pnpm test --exclude "test/abuse/**" --reporter=default --reporter=json --outputFile.json=vitest-report.json
node scripts/ci-assert-no-skips.mjs vitest-report.json
```

## Common patterns

A storage-backed data service:

```ts
const storage = new StorageService(mkdtempSync(path.join(os.tmpdir(), "petriflow-")));
storage.installVersion("1.2.3", {
  "petriflow.schema.xsd": "<schema />",
  "overview.md": "# Overview",
  "actions-definitions.json": "{}",
  "elements/place.xsd": "<place />",
  "examples/simple.xml": "<process />",
});
```

A fake release archive uses `fflate` directly:

```ts
const archive = zipSync({
  "petriflow.schema.xsd": strToU8("<schema />"),
  "overview.md": strToU8("Overview"),
  "actions-definitions.json": strToU8("{}"),
  "elements/place.xsd": strToU8("<element />"),
  "examples/simple.xml": strToU8("<process />"),
});
```

## What to cover

When you change behaviour, the test should fail without the change:

- **Tools and resources** — the data path they call, including an unknown version.
- **Validation rules** — one case that passes and one that trips the rule, plus the issue's `rule` name.
- **Archive handling** — required files, optional `components-definitions.json`, malformed JSON, path traversal.
- **Startup** — `LOCAL` install failure, `REMOTE` sync failure that still starts, and already-installed versions.

A regression test for a bug is written first and watched failing; a test that passes before the fix proves nothing.

## Conventions

- `describe` for a unit, `test` with a sentence describing behaviour.
- Assert on real values, not on mock interactions, unless the interaction is the contract.
- Prefer building the real service over stubbing it; inject the smallest dependency that needs a fake.
- Keep fixtures minimal — a few files, not a copy of the snapshot.

## CI

The pipeline is `Groovy setup → build → typecheck → test (with a Valkey service and the built server) → no-skips assertion`.
Build is first because it generates the adapter; a green local `pnpm typecheck` without a build is not reproducible in CI.
The abuse suite is not part of CI; run it by hand (see [Load and abuse testing](load-and-abuse-testing.md#abuse-suite)).
See [CI and releases](ci-and-releases.md).

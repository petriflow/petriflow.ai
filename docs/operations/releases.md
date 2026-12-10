# Releases

The project follows semantic versioning and publishes one artifact per tag: a Docker image, a runtime bundle, and a
GitHub Release. Documentation is published separately from the same repository.

## Versioning

`package.json` holds the version. A release is a `vX.Y.Z` tag that matches it exactly; the workflow rejects a tag whose
version differs, so a mistaken tag fails before anything is published.

- **Major** — breaking changes to tool names, arguments, or output shape
- **Minor** — new tools, resources, or rules
- **Patch** — fixes that keep every interface stable

Prereleases use a SemVer suffix such as `v1.1.0-rc.1`. They publish an image tag but do not move `latest`.

## Continuous integration

`.github/workflows/ci.yml` runs on pull requests and pushes to `main`, on `ubuntu-latest` with a `valkey/valkey:8` service
container:

1. Set up Java 21 and Groovy (the composite action `.github/actions/setup-groovy`)
2. Install dependencies with `--frozen-lockfile`
3. Build (`xmcp build` + `tsc`)
4. Typecheck (`tsc --noEmit` over source and tests)
5. Test: `pnpm test --exclude "test/abuse/**"` with `PETRIFLOW_TEST_SERVER_PATH=dist/ts/index.js` and
   `VALKEY_ADDRESSES=127.0.0.1:6379`, writing a JSON report
6. Assert nothing guarded was skipped: `node scripts/ci-assert-no-skips.mjs vitest-report.json`

The build runs before typecheck and tests because the generated `.xmcp/` adapter must exist for both.

**Why the no-skips assertion.** The Groovy security tests, the Valkey tests and the end-to-end tests skip themselves when
their tool is missing (so a laptop without Groovy still runs the suite). In CI a skipped security test would turn the run
green while proving nothing. `ci-assert-no-skips.mjs` reads the report and fails when a test in a file whose path **below
`test/`** matches `groovy`, `valkey`, `integration`, `multi-instance`, `hardening`, `telemetry`, `abuse`, `readiness`,
`filesystem` or `application-package` was skipped (the checkout directory's own name does not count), or when a guarded file
ran no tests at all. Two exceptions by design: the clock-driven tests of the Valkey batch-store contract, which Valkey
makes unnecessary because it tells the time itself (the rest of that group must pass), and the tests that need an
unprivileged uid (`read-only directory`, `unwritable`, `becomes unwritable`: chmod does not stop root), which may skip
only when the guard itself runs as root, that is, in the same job as the tests.

**Setup-groovy action.** It reads `ARG GROOVY_VERSION=` and `ARG GROOVY_SHA256=` from the `Dockerfile` and installs that
Groovy after checking the SHA-256, so tests run against the version of the image. Keep both `ARG` lines at the start of a
line, or the action fails loudly.

**Abuse suite.** There is no scheduled workflow for it. Run `pnpm vitest run test/abuse` by hand against the built server
(see [Capacity](operations/capacity.md#abuse-suite)); it is excluded from the normal test step because it starts several
servers with JVM pools.

**Test projects.** `vitest.config.mts` defines two projects: `unit` (everything under `test/`) and `heavy` (integration,
abuse, telemetry end-to-end and doc-metrics, and the real-Groovy files), which runs **one file at a time** so JVM start-ups
do not starve each other. `GROOVY_POOL_SIZE=1` is set for the suite; one integration test starts a two-daemon pool on
purpose. See [Testing](development/testing.md).

Not run in CI: the container conformance script (`scripts/conformance.sh`, run it against a release candidate image),
cluster-mode Valkey tests (`VALKEY_CLUSTER_ADDRESSES`) and the load and capacity scripts.

## Cutting a release

1. Set the version in `package.json` and update `CHANGELOG.md`.
2. Commit and push to `main`.
3. Tag and push:

   ```bash
   git tag v1.0.1
   git push origin v1.0.1
   ```

4. Watch the **Release** workflow.

It performs the same Groovy and Valkey setup and the same build, typecheck, test and no-skips steps, then:

- validates that the tag matches `package.json` and that `DOCKERHUB_IMAGE` is configured
- builds the image and smoke-tests it: start the container with both ports published to localhost, poll `/ready` on the
  internal port 9090 (it waits for the Groovy warm-up), fail on timeout
- packages the runtime bundle from the image's `/app` (its `README.txt` takes the Groovy version from the Dockerfile's
  `ARG GROOVY_VERSION=`, so it cannot drift)
- pushes the image, and also `latest` for stable versions
- creates the GitHub Release with generated notes and the bundle attached

Known limits of the pipeline, a recommendation rather than a change in this release: workflow actions are pinned by tag,
not by commit SHA; the image is built from the floating `node:26-alpine` tag for `linux/amd64` only; the image digest is
not recorded; the conformance script is not run (run `bash scripts/conformance.sh <image>` on the release candidate).

## Repository settings

| Setting | Value |
|---|---|
| Variable `DOCKERHUB_IMAGE` | `netgrif/petriflow-mcp` or your image path |
| Secret `DOCKERHUB_USERNAME` | Docker Hub user that can push |
| Secret `DOCKERHUB_TOKEN` | Access token for that user |
| Branch protection | Require the CI check on `main` |
| Tag ruleset | Restrict `v*` creation to maintainers |

Missing settings fail the workflow early, before the image is built.

## Artifacts

| Artifact | Where | Contents |
|---|---|---|
| Docker image | `DOCKERHUB_IMAGE:X.Y.Z`, plus `latest` for stable | Application (root-owned, read-only for the server user), production `node_modules`, a Java 21 **JRE** (no compiler) with `JAVA_HOME` set, Groovy 5.0.5, `tini`, bundled snapshot; uid 1000, ports 3000 and 9090 |
| Runtime bundle | GitHub Release asset `petriflow-mcp-vX.Y.Z-linux-alpine-node26.tar.gz` | `/app` from the image, including `dist/ts/index.js`, `.xmcp/`, `src/` assets and `node_modules` |
| Release notes | GitHub Release | Generated from merged pull requests |

The bundle targets Node 26 on Alpine (musl) and needs `libxml2`; the image is the supported artifact because it also
provides Java and Groovy.

## Documentation

The site in `docs/` is plain static files served by Docsify — no build step and no generated output. Publish the
directory with any static host, or point GitHub Pages at `docs/` on the default branch. `.nojekyll` keeps Pages from
running Jekyll over the files.

## Upgrade notes

Deployments pin an image tag. When upgrading:

- Check the release notes for renamed or removed tools and arguments.
- `PETRIFLOW_MODE` is `LOCAL` by default; a deployment that previously relied on the `REMOTE` default must set it
  explicitly. In `REMOTE`, `POST /admin/petriflow/sync` is on the internal port (9090) now.
- Probes moved: `/health` and `/ready` are served on the internal port only. Update health checks and probes.
- The container runs as uid 1000 under `tini`, and `/app/batches` is a new writable path. Termination grace periods
  must exceed `SHUTDOWN_DELAY_MS + SHUTDOWN_GRACE_MS` (30 s by default) plus a few seconds. See the
  [deployment contract](operations/deployment-contract.md).
- Keep the `storage/` volume; it is additive and never rewritten by an upgrade.
- From the hardening release on: invalid configuration stops the process with one aggregated message (every `*_MS`
  variable is capped at 2147483647; `TRUST_PROXY` rejects `/0` ranges and zone ids); relative paths are resolved against
  the working directory; `OTEL_PROPAGATORS` defaults to `none` (a caller's `traceparent` is ignored unless you opt in);
  the image no longer contains a JDK, its code is root-owned, and a custom image must keep `JAVA_HOME` pointing at the
  JRE; set `TRUST_PROXY` for your ingress (see the changelog's *Unreleased* section for the full list).

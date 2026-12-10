# Upgrading

The project follows semantic versioning and publishes one artifact set per release tag: a Docker image, a runtime bundle,
and a GitHub Release with notes.

## Versioning

A release is a `vX.Y.Z` tag.

- **Major** — breaking changes to tool names, arguments, or output shape
- **Minor** — new tools, resources, or rules
- **Patch** — fixes that keep every interface stable

Prereleases use a SemVer suffix such as `v1.1.0-rc.1`. They publish an image tag but do not move `latest`.

## Release artifacts

| Artifact | Where | Contents |
|---|---|---|
| Docker image | `netgrif/petriflow-mcp:X.Y.Z`, plus `latest` for stable | Application (root-owned, read-only for the server user), production `node_modules`, a Java 21 **JRE** (no compiler) with `JAVA_HOME` set, Groovy 5.0.5, `tini`, bundled snapshot; uid 1000, ports 3000 and 9090 |
| Runtime bundle | GitHub Release asset `petriflow-mcp-vX.Y.Z-linux-alpine-node26.tar.gz` | `/app` from the image, including the compiled server, bundled assets and `node_modules` |
| Release notes | GitHub Release | Generated from merged pull requests |

The bundle targets Node 26 on Alpine (musl) and needs `libxml2`; the image is the supported artifact because it also
provides Java and Groovy. See [Installation](getting-started/installation.md).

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

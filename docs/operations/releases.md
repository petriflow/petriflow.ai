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
  JRE; set `TRUST_PROXY` for your ingress (see the 2.0.0 section of the changelog for the full list).

### Upgrading from 2.1.2 to 2.1.3

No action is needed for a server deployment: nothing changed in the server, its configuration or its tools. The served
skills changed (0.3.2): `create-process` no longer asks whether the actions should be written by a subagent (it writes
them itself through `create-action`), and the skills describe the git hash check and the application packaging in words
instead of naming a command and an HTTP request. The application README written by `create-process` has a section
"Dependency order" instead of "Deploy order"; READMEs written earlier keep the old heading; it holds the same list, and the skills read the README as text.

### Upgrading from 2.1.1 to 2.1.2

No action is needed for a server deployment: nothing changed in the server, its configuration or its tools. The served
skills changed (0.3.1): `create-process` treats its rules as defaults, so an agent follows a user who asks to skip the
architecture approval or the validation, after saying once what the step protects. Claude plugin users get the new
skills with plugin version 2.1.2.

### Upgrading from 2.1.0 to 2.1.1

No action is needed for a server deployment: nothing changed in the server, its configuration or its tools. The Claude
plugin names its MCP server `petriflow-mcp` now (it was `petriflow`), so Claude Code tool names changed from
`mcp__plugin_petriflow_petriflow__…` to `mcp__plugin_petriflow_petriflow-mcp__…`. Update permission rules you wrote for the
old names.

### Upgrading from 2.0 to 2.1

No action is needed: the deployment contract, configuration, tool names and arguments are unchanged. What clients notice:

- **Tool annotations:** every tool is now announced as read-only (`readOnlyHint`) with its own title. Clients that asked
  for confirmation before each call because the hints were missing stop doing so.
- **Resources:** `resources/read` returns the MIME type of each resource (`application/xml`, `application/json`,
  `text/markdown`).
- **Instructions:** the server sends short usage instructions when a client connects.
- **Skills 0.3.0:** the skills also work in clients without files, such as a chat.
- **Claude plugin:** Claude users can install Petriflow as a plugin; see
  [Connect a client](getting-started/connect-a-client.md#claude-plugin). It connects the public server.

### Upgrading from 1.x to 2.0

2.0.0 is the hardening release. Tool names, arguments and output shapes did not change, but the deployment contract did:

- **Probes:** `/health` and `/ready` are on the internal port 9090 only (404 on port 3000). Update Docker health checks and
  Kubernetes probes, and never publish 9090 to the internet.
- **Container:** the image runs as uid:gid `1000:1000` under `tini`. Mount a writable `/app/storage` and a writable
  `/app/batches`; the application code is read-only for the server user. Set the termination grace period above
  `SHUTDOWN_DELAY_MS + SHUTDOWN_GRACE_MS` (30 s by default) plus a few seconds.
- **Ingress:** set `TRUST_PROXY` to your proxy's address range or its exact hop count, otherwise all clients behind the
  proxy share one packaging quota. Add TLS and request rate limits at the ingress.
- **Logs:** lines have a text `level`, an ISO `time` and an `event` field; update parsers and alerts that matched message
  text.
- **Configuration:** all variables are validated at startup and an invalid value stops the process; `OTEL_PROPAGATORS`
  defaults to `none`; the default `PACKAGE_BATCH_DIR` moved into the storage directory (the image sets its own path).
- **Security:** releases up to 1.1.2 allowed code execution through the Groovy validators and a freeze through crafted XML;
  upgrade as soon as possible (see [SECURITY.md](https://github.com/petriflow/petriflow.ai/blob/main/SECURITY.md)).
- **New, optional:** the admin API and console (`ADMIN_TOKEN`), the Valkey batch store and the
  [Helm chart](operations/deployment.md#kubernetes).

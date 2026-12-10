# Installation

Three ways to run the server, in order of preference: the published Docker image, the standalone runtime bundle, or a
local build. All of them serve the same HTTP API and need no Petriflow download in the default mode.

## Docker (recommended)

```bash
docker run --rm \
  -p 127.0.0.1:3000:3000 \
  -p 127.0.0.1:9090:9090 \
  -v petriflow-storage:/app/storage \
  netgrif/petriflow-mcp:1.1.2
```

The image already contains the bundled Petriflow release, a Java 21 JRE (no compiler), and Groovy 5.0.5, so every tool
works without extra packages. It sets `HOST=0.0.0.0` and `INTERNAL_HOST=0.0.0.0` internally so the published ports are
reachable, and `JAVA_HOME` so Groovy finds the JRE (do not clear it).

| Flag | Why |
|---|---|
| `-p 127.0.0.1:3000:3000` | The public port: MCP endpoint, application packaging, landing page |
| `-p 127.0.0.1:9090:9090` | The internal port: `/health`, `/ready`, `/metrics`. **Publish it to localhost only, never publicly.** |
| `-v petriflow-storage:/app/storage` | A mandatory writable path; keeps installed Petriflow versions across container replacement |

Check that it is up (the validators warm up first, so readiness takes a few seconds):

```bash
curl http://127.0.0.1:9090/health   # {"status":"ok"}                   liveness
curl http://127.0.0.1:9090/ready    # {"status":"ready","ready":true,…}  readiness (503 while starting)
```

The image runs as uid 1000 under `tini` (its code is root-owned and read-only for that user), and a stop waits for in-flight
requests (up to about 30 s; a second `Ctrl-C` or `SIGTERM` during the first 5 s skips the wait). An invalid environment
variable stops the container with `Invalid configuration:` and exit code 1. For a hardened run and a production setup, see
[Deployment](operations/deployment.md).

Use a version tag in production (`1.1.2`), not `latest`. Stable releases also publish `latest`; prereleases do not.

## Runtime bundle

Each GitHub release attaches `petriflow-mcp-vX.Y.Z-linux-alpine-node26.tar.gz`, the application files and production
`node_modules` from the image's `/app` directory.

```bash
tar -xzf petriflow-mcp-v1.1.2-linux-alpine-node26.tar.gz -C /opt/petriflow-mcp
cd /opt/petriflow-mcp
node --enable-source-maps dist/ts/index.js
```

The bundle targets **Node.js 26 on Alpine Linux (musl)** and needs `libxml2` on the system. Action validation
additionally needs **Java 21** and **Groovy 5.0.5** on `PATH` (with a JRE that has no `javac`, set `JAVA_HOME` to it, as the
image does); without them the validators answer "validator
busy/unavailable" and `/ready` stays `503` (the server starts but never reports ready), while the other tools are
unaffected. The Docker image is the supported artifact because it already provides this environment.

## From source

Requirements:

- Node.js 26 (the `engines` field pins `^26.0.0`)
- pnpm 12.16.1 (declared in `packageManager`)
- Build toolchain for the `libxmljs5` native module: `python3`, `make`, `g++`, and `libxml2-dev`

```bash
pnpm install
pnpm build      # xmcp build + tsc (no bundling)
pnpm start      # node --enable-source-maps dist/ts/index.js
```

`pnpm dev` runs `build` and then `start` in one step. The server listens on `127.0.0.1:3000` (public) and
`127.0.0.1:9090` (internal) by default; `PORT`, `HOST`, `INTERNAL_PORT` and `INTERNAL_HOST` change that.

The build regenerates `.xmcp/` and compiles `src/ts` to `dist/ts/`. Nothing is bundled and no assets are copied: the
server reads `src/public`, `src/groovy`, and `src/petriflow/snapshot` in place, so run it from a tree that keeps this
layout (`package.json`, `.xmcp`, `dist`, `src`, `node_modules`) — the working directory does not matter.

## Verifying an installation

1. `GET http://127.0.0.1:9090/health` returns `{"status":"ok"}` and `GET /ready` returns `200` (the internal port, not
   the MCP port).
2. `GET /mcp` and `POST /mcp` accept MCP requests; connect a client as described in
   [Connect a client](getting-started/connect-a-client.md).
3. `list_versions` returns the bundled release in `LOCAL` mode, or the synchronized catalog in `REMOTE` mode.

If the process exits during startup, the output names the failing component — most often an invalid environment
variable (`Invalid configuration:` with one line per problem), a read-only `/app/storage`, or a missing or invalid
snapshot in `LOCAL` mode. See [Troubleshooting](using/troubleshooting.md).

## Next

- [Configuration](getting-started/configuration.md) — modes, storage, feature flags
- [Deployment](operations/deployment.md) — ports, volumes, reverse proxy, probes
- [Deployment contract](operations/deployment-contract.md) — what the image requires and exposes

# petriflow.ai

An [MCP](https://modelcontextprotocol.io) server for [Petriflow](https://github.com/petriflow/petriflow), built
with [xmcp](https://xmcp.dev) + Fastify. It exposes Petriflow tools to MCP-compatible AI clients over HTTP.

See the [documentation](docs/README.md) for using and running the server. Contributor and maintainer guides are in
[internal-docs](internal-docs/README.md).

**Use it with Claude:** this repository is also a Claude plugin marketplace. The [Petriflow plugin](plugins/claude/README.md)
connects the public server `https://ai.petriflow.org/mcp` and installs the skills, in Claude Code
(`/plugin marketplace add petriflow/petriflow.ai`, then `/plugin install petriflow@petriflow`) and in claude.ai
(**Customize › Plugins › Add marketplace**).

## Getting Started

Requires Node.js 26 and pnpm 12.16.1. Action validation needs Java 21 and Groovy 5.0.5 on `PATH` (the Docker image has
both).

```bash
pnpm install
pnpm dev        # build then run
```

The server runs two listeners:

| Port | Default bind | Serves |
|---|---|---|
| **3000** (`PORT`) public | `127.0.0.1` (`HOST`) | `/mcp`, `/applications/package*`, the landing page |
| **9090** (`INTERNAL_PORT`) internal | same as `HOST` (`INTERNAL_HOST`) | `/health` (liveness), `/ready` (readiness), `/metrics` (when enabled), `/admin/*` (`REMOTE` mode only) |

MCP clients connect to `http://localhost:3000/mcp`. **Never expose the internal port publicly.** The server uses the
bundled Petriflow snapshot by default (`LOCAL`) and makes no GitHub requests; set `PETRIFLOW_MODE=REMOTE` to synchronize
releases instead. All settings are environment variables: see [Configuration](docs/getting-started/configuration.md).

With Docker (the image sets `HOST=0.0.0.0` and `INTERNAL_HOST=0.0.0.0`; publish the internal port to localhost only):

```bash
docker run --rm -p 127.0.0.1:3000:3000 -p 127.0.0.1:9090:9090 \
  -v petriflow-storage:/app/storage netgrif/petriflow-mcp:2.1.3
curl http://127.0.0.1:9090/ready
```

## Commands

- `pnpm dev` — build then run the server
- `pnpm build` — `xmcp build && tsc -p tsconfig.build.json` (regenerates `.xmcp/`, then compiles `src/ts` to `dist/ts`;
  nothing is bundled and no assets are copied — `src/public`, `src/groovy` and `src/petriflow/snapshot` are used in place)
- `pnpm typecheck` — type-check source and test files
- `pnpm test` — run Vitest once (no watch mode; the `unit` project in parallel, the `heavy` server and JVM files one at a
  time); `PETRIFLOW_TEST_SERVER_PATH=dist/ts/index.js` and `VALKEY_ADDRESSES` enable the end-to-end and Valkey tests (see
  [Testing](internal-docs/testing.md))
- `pnpm start` — run the already-built server (`node --enable-source-maps dist/ts/index.js`)

## Project Structure

- `src/ts/index.ts` — entry point: both listeners, startup and shutdown wiring
- `src/ts/startup-guard.ts` — validates the configuration and the storage directory before anything else loads (one
  readable message, exit 1)
- `src/ts/http/` — public and internal Fastify apps, readiness, shutdown, request ids, security headers, error handler,
  access log, quiet `listen`
- `src/ts/routes/` — application-packaging routes and the admin sync route
- `src/ts/tools/` — MCP tool definitions, auto-discovered from `*.tool.ts`
- `src/ts/resources/` — MCP resources and resource templates
- `src/ts/services/` — configuration, paths, cache, storage, release synchronization, Petriflow data, validation, the
  Groovy daemon pool, packaging, batch stores (memory, filesystem, Valkey), logging
- `src/ts/services/validation/rules/` — semantic validation rules
- `src/ts/telemetry/` — OpenTelemetry preload, metrics, spans, the Prometheus route
- `src/middleware.ts` — xmcp MCP middleware (compiled into the adapter)
- `src/groovy/` — Groovy action-validation daemon (see `src/groovy/README.md`)
- `src/public/` — landing page and assets
- `scripts/` — container conformance, load and capacity scripts, CI helpers
- `test/` — Vitest suites: `services`, `routes`, `http`, `logging`, `telemetry`, `integration`, `abuse`

### Tools

Each `src/ts/tools/*.tool.ts` exports a `schema` (zod inputs), optional `outputSchema`, `metadata`, and a `default`
function.

Current tools:

| Tool               | Purpose                                                                             |
|--------------------|-------------------------------------------------------------------------------------|
| `list_versions`    | List available Petriflow versions (flags the latest)                                |
| `get_schema`       | Get the full XSD schema for a version                                               |
| `get_overview`     | Show the Petriflow language overview                                                |
| `list_actions`     | List available action functions                                                     |
| `get_action`       | Get the definition of one action                                                    |
| `list_components`  | List field components (`<component><name>`) with when to use each                   |
| `get_component`    | Get the definition and configuration properties of one component                    |
| `list_elements`    | List Petriflow elements                                                             |
| `get_element`      | Get the XSD schema of one element                                                   |
| `list_examples`    | List example processes                                                              |
| `get_example`      | Get the content of one example process                                              |
| `validate_process` | Validate a process XML against its schema and semantic rules                        |
| `validate_action`  | Validate a Petriflow action (Groovy code) by compiling it against the Petriflow DSL |
| `generate_app_manifest` | Generate a `manifest.xml` for an application bundle deployed to cloud NAE      |

Tools with an `outputSchema` return `{ structuredContent: { ... } }`; the rest return plain text. When the Groovy validator
is busy or unavailable, the validator tools return an error result `validator busy/unavailable, retry later`.

### Resources and release synchronization

Resources mirror the version, schema, overview, element, action, component, and example data exposed by the tools.
Versioned resource templates use URIs such as `petriflow://versions/{version}/schema` and complete versions from the
active catalog, including `latest`.

In `LOCAL` mode (the default), the server installs the single checked-in snapshot from `src/petriflow/snapshot/` and
makes no GitHub requests. In `REMOTE` mode, startup checks releases from `petriflow/petriflow` and installs missing
assets named `petriflow-vX.Y.Z.zip`; `POST /admin/petriflow/sync` exists only in `REMOTE` mode and only on the internal
port (in `LOCAL` mode there is no such route). Releases installed by `REMOTE` synchronization are immutable; in `LOCAL`
mode the checked-in snapshot replaces a stored copy of the same version at startup. `REMOTE` is opt-in while
`petriflow/petriflow` releases do not publish ZIP assets yet, and it is meant for a single instance. See
[Synchronization](docs/operations/synchronization.md).

## Validation

`validate_process` runs a pipeline in `src/ts/services/validation/validation.service.ts`:

1. XML guard and well-formedness (more than 256 attributes on an element, a `DOCTYPE`, UTF-16/32 are refused)
2. XSD schema validation (via the native `libxmljs5` module)
3. registered semantic rules

At most 200 issues are returned.

Semantic rules live in `src/ts/services/validation/rules/*.rule.ts` and are registered in `src/ts/services/validation/rules/index.ts`. Each
rule exports `{ name, description, validate(doc, ctx) }` and returns `ValidationIssue[]` (or a `Promise` of one).

The `action-validation` rule compiles every `<action>` and every `<function>` in the process against the Petriflow DSL
(via a pool of Groovy daemons), checks that `f.*`/`t.*` references resolve, and warns about unused functions.
`validate_action` compiles a single action. Action code is only compiled, never run, and the validator rejects every
annotation in it (`@ASTTest`, `@Grab`, …) because annotations can run code inside the compiler, plus calls named `macro`,
`buildFromCode`, `buildFromString`, `buildFromSpec`, `GQ` and `GQL`; code nested more than 128 levels is refused. Input
sizes, queue length and compile time are limited (`GROOVY_*` variables); see [Validation](docs/using/validation.md) and
`src/groovy/README.md`.

> `libxmljs5` is a native addon and must be compiled on install and present at runtime (see `Dockerfile`). The
> `action-validation` rule additionally requires Java and Groovy at runtime; a server without a working `groovy` starts
> but never becomes ready.

### Configuring validation rules and tools

All semantic validation rules and MCP tools are enabled by default. Disable selected features at server startup with
comma-separated names:

```bash
PETRIFLOW_DISABLED_RULES=action-validation
PETRIFLOW_DISABLED_TOOLS=get_overview,validate_action
```

Rule names match their rule `name`; tool names match XMCP `metadata.name`. Unknown names produce startup warnings and are
ignored. XML well-formedness and XSD validation remain enabled regardless of the semantic-rule flags.

## Application packaging

`POST /applications/package` builds a cloud NAE application ZIP from `multipart/form-data`; the batch endpoints under
`/applications/package/batches` do it incrementally (create, add processes, complete, cancel). `validate=true` validates
every process first (invalid → `422`, validator unavailable → `503`). The endpoints are anonymous by design and bounded by
size limits, per-client quotas, request and response deadlines and a concurrency cap (slots are held until the response has
been written); batches live in the filesystem store by default and in Valkey when `VALKEY_ADDRESSES` is set, so they are not
"in memory only". Responses use `400`, `404`, `408`, `409`, `413`, `422`, `429` and `503` (with `Retry-After`). Packaging CORS
is off unless `CORS_PACKAGING_ORIGINS` lists origins; `/mcp` itself answers `Access-Control-Allow-Origin: *` on actual
responses but does not answer `OPTIONS` preflights (browser pages cannot call it cross-origin; see SECURITY.md). Full contract:
[Application packaging](docs/operations/application-packaging.md).

## Security and public deployment

The server has **no authentication** and compiles user-supplied Groovy. It is designed to be run anonymously on the
internet behind an ingress that provides TLS and rate limiting: the Groovy annotation and call guard, an XML guard, JVM
caps, a daemon pool with budgets, packaging limits and quotas, two separate listeners, security headers, privacy-preserving
logs and traces and a root-owned, JRE-only image are built in.
What the deployer must still do — keep the internal port private, deny egress, run read-only as uid 1000, set resource
limits — is in [SECURITY.md](SECURITY.md) and the [deployment contract](docs/operations/deployment-contract.md). Report
vulnerabilities privately as described in SECURITY.md.

## Documentation

- [Configuration](docs/getting-started/configuration.md) — every environment variable
- [Deployment](docs/operations/deployment.md) and the [deployment contract](docs/operations/deployment-contract.md) —
  ports, probes, shutdown, writable paths, sizing, conformance script
- [Scaling](docs/operations/scaling.md) — replicas, batch stores, Valkey
- [Observability](docs/operations/observability.md) — logs, metrics, traces, alerts
- [Capacity](docs/operations/capacity.md) — measurements and sizing
- [Application packaging](docs/operations/application-packaging.md) — endpoints, limits, errors
- [Upgrading](docs/operations/releases.md) — versioning, artifacts, upgrade notes
- [Troubleshooting](docs/using/troubleshooting.md)

## Contributing and releases

Contributor and maintainer guides (architecture, local setup, testing, CI, the release process and repository settings)
are in [internal-docs](internal-docs/README.md). Releases are published by pushing a `vX.Y.Z` tag; see
[CI and releases](internal-docs/ci-and-releases.md).

## Release artifacts

Each release publishes a Docker image and a runtime bundle. The attached `.tar.gz` mirrors the application files and production `node_modules` from the image's `/app` directory.
Run it from the extracted bundle directory with `node --enable-source-maps dist/ts/index.js`. It targets Node.js 26 on
Alpine Linux (musl) and requires `libxml2`; action validation additionally requires Java 21 and Groovy 5.0.5. The Docker
image is the recommended deployment artifact because it includes the runtime environment.

## Learn More

- [Petriflow](https://github.com/petriflow/petriflow)
- [xmcp Documentation](https://xmcp.dev/docs)
- [Model Context Protocol](https://modelcontextprotocol.io)

## License

Licensed under the [Apache License 2.0](./LICENSE.txt).

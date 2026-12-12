# Petriflow MCP Server

An [MCP](https://modelcontextprotocol.io) server that gives AI clients the Petriflow language: the XSD schema, elements,
actions, field components, annotated example processes, and two validators. One Node process serves everything over
HTTP, so any MCP-capable client can model, inspect, and check Petriflow processes without reading the source repository.

The server ships with a complete Petriflow release bundled in the image, which means it works offline out of the box.

## At a glance

| | |
|---|---|
| **Transport** | MCP over HTTP at `POST /mcp` (Streamable HTTP), same path for `GET` |
| **Ports** | `3000` public (`/mcp`, `/applications/*`, landing page); `9090` internal (`/health`, `/ready`, `/metrics`, `/admin/*`), never public |
| **Data modes** | `LOCAL` — bundled snapshot (default). `REMOTE` — synchronized GitHub releases |
| **Tools** | 14, for discovery, language data, validation, and application packaging |
| **Resources** | 11 templates over `petriflow://versions/...` |
| **Validation** | XML well-formedness, XSD, 9 semantic rules, and Groovy action compilation |
| **Runtime** | Node.js 26; Java 21 and Groovy 5.0.5 for action validation (all included in the Docker image) |

## Quick start

The published image already contains the bundled Petriflow release:

```bash
docker run --rm -p 127.0.0.1:3000:3000 -p 127.0.0.1:9090:9090 \
  -v petriflow-storage:/app/storage \
  netgrif/petriflow-mcp:latest
```

The server is ready when `GET http://127.0.0.1:9090/ready` returns `200` (the internal port; allow a few seconds for the
validators to warm up), and MCP clients connect to `http://localhost:3000/mcp`. Nothing is downloaded at startup in the
default mode. Publish port 9090 to localhost only.

## Where to go next

### Using the server

For people connecting an AI client.

| I want to… | Read |
|---|---|
| Point Claude, VS Code, or Cursor at the server | [Connect a client](getting-started/connect-a-client.md) |
| Look up a tool's inputs and output | [Tools](using/tools.md) |
| Read Petriflow data as MCP resources | [Resources](using/resources.md) |
| Give an agent playbooks for designing and checking processes | [Skills](using/skills.md) |
| Know what `validate_process` checks | [Validation](using/validation.md) |
| Understand `latest`, catalogs, and immutability | [Versions and modes](using/versions-and-modes.md) |
| Package a cloud NAE application bundle | [Application packaging](operations/application-packaging.md) |

### Running the server

For people who install, configure and operate it.

| I want to… | Read |
|---|---|
| Install the server (Docker or runtime bundle) | [Installation](getting-started/installation.md) |
| Understand the environment variables and modes | [Configuration](getting-started/configuration.md) |
| Deploy it properly (ports, volumes, proxy) | [Deployment](operations/deployment.md) |
| Deploy on Kubernetes (chart, values) | [Kubernetes](operations/deployment.md#kubernetes) |
| Write manifests against the image | [Deployment contract](operations/deployment-contract.md) |
| Run several replicas, choose a batch store | [Scaling](operations/scaling.md) |
| Inspect and control a running instance (drain, kill switch, maintenance, batches) | [Administration](operations/administration.md) |
| Read logs, metrics and traces, set alerts | [Observability](operations/observability.md) |
| Size memory and CPU | [Capacity](operations/capacity.md) |
| Keep release data up to date | [Synchronization](operations/synchronization.md) |
| Move to a new release | [Upgrading](operations/releases.md) |
| Diagnose a 429, a 503 or a failing `/ready` | [Troubleshooting](using/troubleshooting.md) |
| Understand the exposure of a public deployment | [SECURITY.md](https://github.com/petriflow/petriflow.ai/blob/main/SECURITY.md) |

## Related projects

- [Petriflow](https://github.com/petriflow/petriflow) — the language and its releases
- [xmcp](https://xmcp.dev) — the MCP framework the server is built on
- [Model Context Protocol](https://modelcontextprotocol.io) — the protocol specification

## License

Apache License 2.0. See [LICENSE.txt](https://github.com/petriflow/petriflow.ai/blob/main/LICENSE.txt).

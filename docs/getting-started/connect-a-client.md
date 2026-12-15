# Connect a client

The server speaks MCP over HTTP on a single endpoint:

```
http://localhost:3000/mcp
```

`POST` carries client requests and `GET` opens the server-to-client stream. There is no separate port, no stdio process
and no authentication. `/mcp` is the only public MCP endpoint: `/health` and `/ready` are not served on this port (see
below).

## Before you connect

If you run the server yourself, check that it is ready:

```bash
curl http://localhost:9090/ready
# {"status":"ready","ready":true,"failing":[],"checks":{"started":true,"groovy":true,"accepting":true}}
```

Health and readiness are served on the **internal** port (9090), not on the MCP port. The administrator publishes it only
to localhost or the orchestrator, so a remote client cannot call it. If the check fails, fix the server first; see
[Installation](getting-started/installation.md). A `503` with `failing: ["groovy"]` just means the validators are still
warming up. If readiness is fine but your client cannot connect, the client is usually pointed at the wrong path (it must
end in `/mcp`, not `/`) or at the internal port.

## Client configuration

Configuration formats differ between clients. These are the current shapes for the common ones.

### Claude (plugin)

For Claude there is a plugin that connects the public server `https://ai.petriflow.org/mcp` and installs the three
[skills](using/skills.md) in one step. It works in Claude Code, in claude.ai chat, in the Claude desktop app and in
Cowork.

- **Claude Code:**

  ```
  /plugin marketplace add petriflow/petriflow.ai
  /plugin install petriflow@petriflow
  ```

- **claude.ai and the desktop app:** open **Customize › Plugins**, choose **Add marketplace**, enter
  `petriflow/petriflow.ai` and add the **Petriflow** plugin. Then open the plugin and connect the **Petriflow MCP**
  connector under **Connectors**; it needs no sign-in.

The plugin always uses the public server. To use your own deployment with Claude, first uninstall (or disable) the
plugin: while it is installed, its public server stays connected next to yours. Then configure your server directly
(Claude Code: `claude mcp add --transport http petriflow https://your-host/mcp`); the skills then come from the server
itself. Claude Code shows skills from an MCP server from v2.1.332 (public beta; on v2.1.331 some servers do not list
them). Older versions connect and get the tools but no skills; the same knowledge is then available through
[tools](using/skills.md#clients-without-skills-support).
The plugin follows the released version of this project.

### VS Code

`.vscode/mcp.json` in a workspace, or the user-level equivalent:

```json
{
  "servers": {
    "petriflow": {
      "type": "http",
      "url": "http://localhost:3000/mcp"
    }
  }
}
```

### Cursor

`~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "petriflow": {
      "url": "http://localhost:3000/mcp"
    }
  }
}
```

### Clients with stdio only

Claude Desktop and other stdio-only clients reach a remote HTTP server through the `mcp-remote` bridge:

```json
{
  "mcpServers": {
    "petriflow": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://localhost:3000/mcp"]
    }
  }
}
```

Some clients name the transport `streamable-http` instead of `http`. Both describe the same endpoint; use whichever
your client's documentation lists.

## What the client sees

After connecting, the client lists 15 tools, 10 resource templates, the resources `petriflow://versions` and
`petriflow://modeling-principles` next to the files of the 3 [skills](using/skills.md) (`skill://…`), and, if it supports
MCP skills, the skills themselves. A sensible first conversation:

1. `list_versions`: confirm which Petriflow release is active.
2. `get_overview`: load the language concepts before modelling.
3. `get_schema`: fetch the full XSD when precise element structure matters.
4. `validate_process`: check a process you just wrote.

The server sends tool descriptions and resource titles to the client, so the model can pick tools without extra
prompting. At connect time it also sends short instructions: look the language up instead of writing XML from memory,
validate every process and action, and follow the skills when the client has them. Every tool is marked read-only. Full details are in [Tools](using/tools.md), [Resources](using/resources.md) and [Skills](using/skills.md).

## Remote and containerised servers

Replace `localhost:3000` with the reachable host and port. In Docker the image binds `0.0.0.0:3000`, so `-p 3000:3000`
is enough for local use (publish port 9090 only to `127.0.0.1`, if at all). Behind a proxy, forward `/mcp` unchanged and
keep streaming responses unbuffered.

**CORS.** `/mcp` answers actual responses with `Access-Control-Allow-Origin: *` (without credentials) but does **not**
answer CORS preflights: `OPTIONS /mcp` is a `404` without CORS headers. A browser page that sends a JSON `Content-Type`
therefore cannot call `/mcp` cross-origin. This is deliberate: the server is meant to be called by MCP clients and
server-side proxies. A browser integration goes through its own backend or a gateway that terminates CORS. The
application-packaging endpoints (`/applications/*`) send no CORS headers unless the administrator lists the calling origin
in `CORS_PACKAGING_ORIGINS`, and then they answer their own preflight.

**Busy server.** A validator call can return an error result `validator busy/unavailable, retry later` when the server is
saturated; retry after a short pause. Application packaging answers `429` or `503` with a `Retry-After` header in the same
situation. Every response carries an `X-Request-Id` header; quote it when reporting a problem.

## Security note

There is no authentication: a public deployment is anonymous by design. Anyone who can reach `/mcp` can read the bundled
language data and call the validators; the server defends itself with input limits, quotas and deadlines (see
[SECURITY.md](https://github.com/petriflow/petriflow.ai/blob/main/SECURITY.md)). Do not send secrets in tool inputs. In
`REMOTE` mode an admin endpoint exists on the internal port only, and it must never be reachable from untrusted networks.

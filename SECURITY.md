# Security Policy

## Supported versions

Security fixes go into the latest release only. Please upgrade before reporting, and say which version you tested.

| Version         | Supported |
|-----------------|-----------|
| Latest release  | Yes       |
| Older releases  | No        |

## Reporting a vulnerability

**Do not open a public issue for a security problem.**

Use GitHub's private reporting: open the repository's **Security** tab, choose **Report a vulnerability**, and describe
the problem there (<https://github.com/petriflow/petriflow.ai/security/advisories/new>). Only the maintainers can see
the report.

Please include:

- the version or commit, and whether the server ran in `LOCAL` or `REMOTE` mode and in Docker or from the bundle;
- the request, tool call, or file that triggers the problem, ideally as a short reproduction;
- what you expected and what happened, and the impact you see.

Please give us a reasonable time to fix the problem before you publish details. We will confirm the report, tell you
when a fix is released, and credit you in the release notes if you want that.

## What is in scope

The server (`src/ts`), the Groovy validator (`src/groovy`), the Docker image, and the release workflow. Examples of
problems we want to hear about:

- running code or commands on the server through a tool call or an HTTP request;
- reading or writing files outside the storage folder (path traversal, unsafe ZIP entries);
- a request that freezes or crashes the server, or makes it use much more memory than the documented limits allow;
- a way to bypass the documented limits of the packaging endpoints;
- secrets or tokens leaking through the image, the workflows, or the logs.

## Security model

Knowing what the server does and does not protect helps you report real problems and deploy it safely.

### No authentication

The server has **no authentication**. Anyone who can reach it can call every tool, read the bundled language data, use
the packaging endpoints under `/applications/package`, and (in `REMOTE` mode) call `POST /admin/petriflow/sync`.
This is a documented design choice, not a vulnerability:

- Bind to loopback (the default is `127.0.0.1`, for example `-p 127.0.0.1:3000:3000` with Docker) and put an
  authenticated reverse proxy in front of `/mcp`, `/applications/package` and `/admin/petriflow/sync`.
- Do not expose the container port to an untrusted network as it is.

### Untrusted action code

`validate_action`, `validate_process`, and packaging with `validate=true` compile user-supplied Groovy in a Groovy
daemon. The code is compiled, never run, but the Groovy compiler can run code that an annotation names (`@ASTTest`,
`@Grab`). The daemon therefore parses the source first and **rejects every annotation** before compiling. Releases up
to and including 1.1.2 do not have this protection and let a caller run commands on the server through these entry
points; the fix is in the release after 1.1.2. Upgrade, and until then keep the validators unreachable from untrusted
callers (disable them with `PETRIFLOW_DISABLED_TOOLS=validate_action,validate_process` and
`PETRIFLOW_DISABLED_RULES=action-validation`, and do not use `validate=true`).

Even with this protection:

- The daemon runs as the same user as the server. Run the container as the non-root `node` user (the image does) and
  avoid mounting secrets or the Docker socket into it.
- Limit what the container can reach on the network if it handles callers you do not trust.
- A request the daemon does not answer within 30 seconds restarts it, and at most 100 requests may wait.

### Uploads and resource limits

The packaging endpoints buffer uploads in memory. They enforce 5 MiB per file, 100 files per request, 16 KiB per
field, 100 processes and 50 MiB per application, 10 open batches, 200 MiB retained across batches, and 3 uploads
buffered at the same time (more get `503`). Batches live in memory, are not shared between replicas, and expire after
30 minutes. A proxy should add its own request size and rate limits.

### XML handling

Uploaded and validated XML is parsed with `libxmljs5`. External entities are not loaded: a document with an external
entity pointing to a local file produces no file content. Process ids and application ids must match
`[A-Za-z0-9][A-Za-z0-9._-]*`, so they are safe as folder and file names inside the generated package.

### Release data

- In `LOCAL` mode (the default) the server makes no outgoing requests and serves the checked-in snapshot.
- In `REMOTE` mode it downloads `petriflow-vX.Y.Z.zip` only from `https://github.com/` URLs of the
  `petriflow/petriflow` releases. Archive entries with absolute paths, `..`, backslashes, or drive prefixes are rejected,
  and files are written to a temporary folder and renamed into place.

## Hardening checklist

- Pin an exact image tag; do not run `latest` in production.
- Keep the port on loopback and require authentication at the proxy.
- Disable what you do not need: `PETRIFLOW_DISABLED_TOOLS` and `PETRIFLOW_DISABLED_RULES` (see the README).
- Set resource limits on the container (memory and CPU) and a restart policy.
- Keep `/app/storage` writable only by the `node` user.
- Watch the logs for `Groovy validator did not answer` and `Too many uploads in progress`: they show abuse or an
  undersized deployment.

## Supply chain

Dependencies are pinned by `pnpm-lock.yaml` and installed with `--frozen-lockfile` in the Docker build. The Groovy
download in the Docker image is verified with a pinned SHA-256. Releases are built from `vX.Y.Z` tags by the release
workflow; restrict who may create `v*` tags and require the CI check on `main` (see the README).

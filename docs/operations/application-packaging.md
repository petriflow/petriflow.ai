# Application packaging

The server can package Petriflow process XMLs and a cloud NAE `manifest.xml` into an application ZIP. The
`generate_app_manifest` MCP tool produces the manifest alone; the HTTP endpoints below build the complete bundle. See
[Tools](using/tools.md) for the tool inputs.

The endpoints live on the **public** listener (default port 3000), are **anonymous by design**, and are protected by
limits, per-client quotas and deadlines rather than by authentication. Put TLS and request rate limiting in front of them.
Every limit on this page can be changed; see [Configuration](getting-started/configuration.md#application-packaging).

## One-shot package

`POST /applications/package` accepts `multipart/form-data`:

| Part | Required | Meaning |
|---|---|---|
| `appId` | yes | Unique application identifier (`app_id`) |
| `name` | yes | Application display name |
| `version` | yes | Application version, for example `1.1.0` |
| `description` | no | Application description |
| `author` | no | Application author |
| `title` | no | Case title; defaults to `name` |
| `validate` | no | `true` validates every uploaded process before packaging; invalid processes return `422`. Only `true` or `false` are accepted (otherwise `400`). |
| process XML files | yes | One or more process XMLs; each root `<id>` must be `<appId>/<processId>` |

When `manifest.xml` is uploaded, `appId`, `name`, `version`, and the optional metadata fields are ignored; the manifest
supplies them.

A file named `manifest.xml` is used verbatim. Its `app_id` names the application folder, and every `processes` value
must be scoped to that same application. Otherwise the manifest is generated from the fields and the `<id>` inside each
process XML. Generated manifests omit the optional NAE `imports`, `dependencies`, `assets`, and `app_meta` fields.
The response is `application/zip` (`Content-Disposition: attachment; filename="<appId>.zip"`) with `manifest.xml` at the
root and processes under `processes/<appId>/<processId>.xml`.

Process ids use the form `<appId>/<processId>`: the app part and the process part start with a letter or digit and
contain only letters, digits, dots, underscores, or hyphens. A plain process id, or an id scoped to a different
application, is rejected. When `manifest.xml` is supplied, the uploaded process set must match the manifest's
`processes` list exactly; a batch checks this when it is completed. A mismatch message lists at most 20 ids per list
followed by `… and N more`.

Ids are compared case-sensitively. `app/Foo` and `app/foo` are two processes in the memory and Valkey stores and in a
filesystem store on a case-sensitive `PACKAGE_BATCH_DIR`; on a case-insensitive directory the second one is a `409`. The
two entries would also collide when the ZIP is extracted on macOS or Windows, so avoid ids that differ only by case.

**XML metadata fields** (`name`, `version`, `description`, `author`, `title`) are written into the manifest, so a value with
a character that XML 1.0 cannot represent (control characters other than tab, line feed and carriage return, U+FFFE,
U+FFFF) is refused with `400`, naming the field, instead of being stripped.

**XML safety.** Every uploaded XML (the manifest and each process, one-shot and batch) goes through the same
[XML guard](using/validation.md#xml-guard) as `validate_process` before it is parsed: a `DOCTYPE`, a start tag with more
than 256 attributes, UTF-16/UTF-32 input and a non-UTF-8-compatible `encoding=` declaration are refused with `400` and a
message that names the problem and the file (never echoing its content).

## Batches

Use a batch for incremental uploads. `validate=true` works on both the one-shot endpoint and batches.

| Endpoint | Purpose |
|---|---|
| `POST /applications/package/batches` | Start a batch with manifest fields or `manifest.xml`, plus optional `validate=true`. `201` with `{batchId, processCount, validate, expiresAt}`. |
| `POST /applications/package/batches/{batchId}/processes` | Add one or more process XMLs scoped to the batch application. With `validate=true`, invalid processes return `422` with issues and are not added. `200` with the same body as above. |
| `POST /applications/package/batches/{batchId}/complete` | Return the ZIP and delete the batch. |
| `DELETE /applications/package/batches/{batchId}` | Cancel the batch. `204`. |

With `validate=true` on either endpoint, each uploaded process is validated against the active latest Petriflow
version, and the batch application id is passed to `valid-process-identifier`. One-shot validation failures return
`422` with `status: "invalid"` and the issue list, without a `batchId`. Without validation, a batch rejects an unscoped
or mismatched process id during upload, and a one-shot request rejects it while building the package.

**Batch ids are bearer capabilities.** A batch id is a random UUID, and knowing it is the only permission needed to extend,
complete or cancel the batch. Do not log or share it. The server never logs a batch id (not even inside a disk or Valkey
error), never uses it as a metric label, and never exports it in a span (the path attribute is the route template). An id
that is not a strict lowercase UUID (`8-4-4-4-12`, hex digits) is a `404` before it can reach a file path or a Valkey key.

Unknown ids are cheap but not free: `POST …/processes`, `POST …/complete` and `DELETE` with a random, well-formed UUID cost
one store round trip each, and `DELETE` is not behind the upload limits. Rate limiting these, and the creation of
batches, is **ingress work** (see [SECURITY.md](https://github.com/petriflow/petriflow.ai/blob/main/SECURITY.md)).

### Where batches live

| Store | Used when | Properties |
|---|---|---|
| Filesystem | default (no `VALKEY_ADDRESSES`) | Directories under `PACKAGE_BATCH_DIR` (`/app/batches` in the image). Uploaded bytes are kept on disk, not in memory; batches survive a restart when the directory is persistent; shared between instances only on a shared volume and then best effort. The batch's metadata file holds the client key (the IPv4 address, or the `/64` prefix of an IPv6 client) for the batch lifetime. Directory `0700`, files `0600`. A failed write (for example disk full) leaves no temporary file behind. |
| Valkey | `VALKEY_ADDRESSES` set | Shared by all instances, global limits are exact. |
| Memory | `PACKAGE_BATCH_STORE=memory` | Explicit opt-in, lost on restart, not shared. |

The store is created on the first batch request, so a slow or unreachable Valkey never delays startup and never affects
one-shot packaging. See [Scaling](operations/scaling.md) for which limits are per instance and which are global.

### Lifetime

A batch expires `PACKAGE_BATCH_IDLE_TTL_MS` (default 30 min) after its last successful upload, and no later than
`PACKAGE_BATCH_MAX_LIFETIME_MS` (default 2 h) after creation: touching a batch never extends the absolute lifetime, so a
client cannot pin a slot forever. `expiresAt` is the earlier of the two. A batch that was live when an upload started keeps
its place even if validation outlasts the idle window. Expired batches are swept every 60 s and on create and add.

## Limits

Every limit is an environment variable; the defaults are below and are described in
[Configuration](getting-started/configuration.md#application-packaging).

| Limit | Variable | Default |
|---|---|---|
| One file | `PACKAGE_MAX_FILE_BYTES` | 5 MiB |
| Files per request | `PACKAGE_MAX_FILES_PER_REQUEST` | 100 |
| One form field | `PACKAGE_MAX_FIELD_BYTES` | 16 KiB |
| Processes per application | `PACKAGE_MAX_PROCESSES` | 100 |
| Package size, manifest included | `PACKAGE_MAX_BYTES` | 50 MiB |
| Open batches | `PACKAGE_MAX_BATCHES` | 10 |
| Bytes retained across batches | `PACKAGE_MAX_RETAINED_BYTES` | 200 MiB |
| Packaging requests in flight (per instance) | `PACKAGE_MAX_CONCURRENT_UPLOADS` | 3 |
| Open batches per client | `PACKAGE_MAX_BATCHES_PER_CLIENT` | 3 (`0` = off) |
| Packaging requests in flight per client (per instance) | `PACKAGE_MAX_UPLOADS_PER_CLIENT` | 2 (`0` = off) |
| Reading one multipart body | `PACKAGE_REQUEST_TIMEOUT_MS` | 5 min |
| Writing the response to the client | `PACKAGE_RESPONSE_TIMEOUT_MS` | 2 min |
| Batch idle TTL | `PACKAGE_BATCH_IDLE_TTL_MS` | 30 min |
| Batch absolute lifetime | `PACKAGE_BATCH_MAX_LIFETIME_MS` | 2 h |
| Groovy characters per request or batch | `GROOVY_MAX_REQUEST_CHARS` | 1 MiB |

`PACKAGE_MAX_PROCESSES` is enforced everywhere a process can enter: the one-shot endpoint, the number of ids a manifest
declares (also when a batch starts: a 5 MiB manifest could otherwise declare hundreds of thousands) and the processes of
a batch; each answers `413` (`Application package exceeds the process limit`).

Uploads are buffered in memory while they are read, which is why concurrency is capped. The per-client quotas use a client
key derived from the client's IP address (IPv4 address, IPv4-mapped IPv6 as IPv4, other IPv6 per `/64`): set `TRUST_PROXY`
to match your ingress, or every client behind it shares one quota. The request deadline covers reading the body only (not
validation or zipping); when it expires the read is abandoned, the buffers are dropped and the slot is freed. A client
that disconnects frees its slot the same way and cancels its queued Groovy jobs.

**Slots are held until the response has been written.** A ZIP queued for a client that does not read it is still memory,
so a request keeps its global and per-client slot until the response has been fully sent or the connection closes. Writing the
response is bounded by `PACKAGE_RESPONSE_TIMEOUT_MS` (wall clock, default 2 min): on expiry the socket is destroyed, the
slots are freed and `package.response_timeout` is logged. A slow reader therefore counts against the upload limits for up
to two minutes, and a legitimate client on a link slower than about 3.5 Mbit/s cannot download a 50 MiB package in time;
raise the variable for such clients.

**`complete` is not flat in memory.** The ZIP is assembled in one buffer: the process sources are read from the store one
at a time (batch files in 2 MiB chunks), but the compressed archive is built in memory, about one to two times its size
transiently, and held until it has been written, for as long as the request holds its slot (at most the response
timeout). With the defaults (three slots, at most `PACKAGE_MAX_BYTES` per package) budget accordingly; streaming the ZIP
into the response is a possible later step. `complete` also compares the number of stored processes with the batch's
process count and answers `503` (log `batch.content_mismatch`, the batch is **not** deleted) if a store lost data, instead of
delivering a short ZIP.

## Errors

Error bodies are JSON `{"status": "error" | "not_found" | "invalid", "error": "…"}`. Every `/applications/*` response carries
`Cache-Control: no-store` and `X-Request-Id`.

| Status | Meaning | Headers |
|---|---|---|
| `400` | Invalid request: missing or bad field (including XML-illegal control characters in a metadata field), no files, `validate` not `true`/`false`, a manifest or process that does not parse or is refused by the XML guard, a malformed multipart body (wrong boundary, body cut short: `Malformed multipart request`) | |
| `404` | Unknown, expired or past-lifetime batch, or a batch id that is not a UUID | |
| `408` | The multipart body took longer than `PACKAGE_REQUEST_TIMEOUT_MS` | `Connection: close` |
| `409` | Duplicate process id | |
| `413` | A size or count limit was exceeded (file, field, files per request, processes in the upload or declared by a manifest, package size) | |
| `422` | Validation failed (`validate=true`), with the issue list | |
| `429` | The client has too many concurrent requests | `Retry-After: 5` |
| `429` | The client has too many open batches | `Retry-After: 30` |
| `503` | Too many packaging requests in progress on this instance | `Retry-After: 5` |
| `503` | Open batches or retained bytes are full | `Retry-After: 30` |
| `503` | The validator is busy, timed out or unavailable | `Retry-After: 5` |
| `503` | The batch store failed or cannot start (Valkey down, disk full, directory not writable), or a store lost data (`complete` found fewer processes than the batch counted) | `Retry-After: 5` |
| `503` | Any other validator exception | none |

A client that disconnects gets no answer (the request is logged as `package.rejected` with reason `aborted`). Every
rejection is logged as `package.rejected` and counted in the `package.rejected` metric with a
closed `reason` label; see [Observability](operations/observability.md).

### Validation: 422 versus 503

`validate=true` runs every process through the same validators as `validate_process` with the **latest** Petriflow version
and the application context, under the [Groovy limits](getting-started/configuration.md#groovy-action-validation):

- **`422`** means the validator gave a verdict: the process is invalid. That includes limit violations that are reported as
  validation issues: an action longer than `GROOVY_MAX_ACTION_CHARS`, more than `GROOVY_MAX_ACTIONS_PER_DOCUMENT` actions
  and functions, or a request or batch that spent `GROOVY_MAX_REQUEST_CHARS` (each issue names the variable). The batch
  budget is kept per instance and dropped when the batch ends.
- **`503`** means no verdict is possible: the Groovy queue is full, a job timed out, or the daemon is not available. The
  process is **not** judged invalid; retry after `Retry-After`. Packaging may use at most about 80 % of the Groovy queue, so
  interactive MCP calls keep capacity.

Without `validate=true`, packaging does not touch Groovy at all.

## CORS

The packaging endpoints send **no CORS headers by default**, so browsers refuse cross-origin calls. Set
`CORS_PACKAGING_ORIGINS` to a comma-separated list of exact origins (for example `https://app.example.com`) to allow them:
matching `Origin` values get `Access-Control-Allow-Origin: <origin>`, `Vary: Origin` and
`Access-Control-Expose-Headers: Content-Disposition, Retry-After`, and `OPTIONS` preflights answer `204` with
`POST, DELETE, OPTIONS`, `Content-Type` and `Access-Control-Max-Age: 600`. `*` is rejected at startup. This setting does not
touch `/mcp`, whose responses always carry `Access-Control-Allow-Origin: *`.

The endpoints are not authenticated. Protect them at the ingress or reverse proxy, as you do for `/mcp`.

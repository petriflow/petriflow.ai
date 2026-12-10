# Deployment

The server is one container with **two ports**: a public one for clients and an internal one for probes, metrics and
admin. Everything a deployer needs to rely on (image facts, probes, shutdown timing, writable paths, sizing) is in the
[deployment contract](operations/deployment-contract.md); this page shows how to apply it with Docker and a reverse proxy.
For Kubernetes manifests, see the deployment repository; this repository publishes none.

## Container

```bash
docker run -d --name petriflow-mcp \
  --restart unless-stopped \
  --stop-timeout 40 \
  -p 127.0.0.1:3000:3000 \
  -p 127.0.0.1:9090:9090 \
  -v petriflow-storage:/app/storage \
  netgrif/petriflow-mcp:1.1.2
```

| Setting | Value | Note |
|---|---|---|
| Image | `netgrif/petriflow-mcp:<version>` | Pin a version; `latest` moves |
| Public port | `3000` | `/mcp`, `/applications/*`, landing page. Publish it to the proxy. |
| Internal port | `9090` | `/health`, `/ready`, `/metrics`. **Publish it to localhost only, never to the internet.** |
| Volume | `/app/storage` | Mandatory writable path; the image declares it a volume |
| Batches | `/app/batches` | `PACKAGE_BATCH_DIR`; add a volume only if batches must survive a restart |
| User | `1000:1000` | Volumes must be writable by it. The application code in the image is root-owned and read-only for this user |
| `JAVA_HOME` | `/usr/lib/jvm/default-jvm` (set by the image) | The image has a JRE only; the Groovy launcher needs this variable. Do not clear it |
| Stop timeout | at least 35 s | Larger than `SHUTDOWN_DELAY_MS + SHUTDOWN_GRACE_MS` (5 s + 25 s by default) plus a few seconds |

The image sets `HOST=0.0.0.0` and `INTERNAL_HOST=0.0.0.0`, so the container's ports are reachable from outside the
container; what is reachable from outside the host is decided by `-p`. The port bindings above (`127.0.0.1:…`) keep both on
loopback, with a reverse proxy publishing the public one.

### Hardened run

```bash
docker run -d --name petriflow-mcp \
  --read-only --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges \
  --memory 2g --cpus 2 --stop-timeout 40 \
  --tmpfs /tmp:rw,mode=1777 \
  --tmpfs /app/storage:rw,uid=1000,gid=1000 \
  --tmpfs /app/batches:rw,uid=1000,gid=1000 \
  -p 127.0.0.1:3000:3000 -p 127.0.0.1:9090:9090 \
  -e DEPLOY_ENV=production \
  netgrif/petriflow-mcp:1.1.2
```

In `LOCAL` mode `/app/storage` is rebuilt at every start, so a tmpfs is enough. Podman does not accept `uid=`/`gid=` on
tmpfs; use `mode=1777` there. A [conformance script](https://github.com/petriflow/petriflow.ai/blob/main/scripts/conformance.sh)
published with the project runs this posture against an image; see the
[deployment contract](operations/deployment-contract.md#conformance-script).

## Health and readiness

Both live on the **internal** port; the public port answers 404 for them.

- `GET :9090/health` is liveness: `{"status":"ok"}` while the event loop answers. It does not look at Groovy or data.
- `GET :9090/ready` is readiness: `200` only when the data is initialised, the Groovy warm-up has finished and the validator
  is healthy (at least one daemon running, or a slot that has not yet failed three starts in a row), the process is not draining and (filesystem batch store) `PACKAGE_BATCH_DIR` is writable. Otherwise `503` with
  the failing checks, for example `{"status":"not_ready","failing":["groovy"],…}`. Valkey is not a check.

Allow a generous startup window: the two JVMs warm up before the first `/ready` 200 (about 4 s on a quiet host and 12 s on a loaded
one were measured). A container without a working `groovy` never becomes ready.

```yaml
healthcheck:
  test: ["CMD", "wget", "-qO-", "http://127.0.0.1:9090/ready"]
  interval: 10s
  timeout: 5s
  retries: 3
  start_period: 60s
```

Docker Compose equivalent:

```yaml
services:
  petriflow-mcp:
    image: netgrif/petriflow-mcp:1.1.2
    ports:
      - "127.0.0.1:3000:3000"   # public: put the reverse proxy in front of it
      - "127.0.0.1:9090:9090"   # internal: probes and metrics, never public
    volumes: ["petriflow-storage:/app/storage"]
    stop_grace_period: 40s
    environment:
      PETRIFLOW_MODE: LOCAL
      LOG_LEVEL: info
      DEPLOY_ENV: production
      TRUST_PROXY: "172.16.0.0/12"     # the proxy's network, so per-client quotas see real client addresses
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:9090/ready"]
      interval: 10s
      start_period: 60s
volumes:
  petriflow-storage:
```

## Reverse proxy

Only `/mcp`, `/applications/*` and `/` (the landing page and its `/assets/`) belong on the public side. **Do not proxy
`/health`, `/ready`, `/metrics` or `/admin`**: they do not exist on the public port, and the internal port must stay private.

```nginx
# Public: MCP stream (GET /mcp is long-lived), packaging uploads, landing page.
location /mcp {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Request-Id $request_id;
    proxy_buffering off;
    proxy_read_timeout 3600s;
}
location /applications/ {
    client_max_body_size 55m;               # a little above PACKAGE_MAX_BYTES (50 MiB)
    proxy_request_buffering off;            # stream uploads; the server enforces its own deadline
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 330s;                # above PACKAGE_REQUEST_TIMEOUT_MS
}
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

Set `TRUST_PROXY` to the proxy's address range (or the exact number of proxies) so `X-Forwarded-For` is honoured (per-client
quotas and the `ip` log field). Without it the server logs `config.trust_proxy_off` at startup and every client shares one
quota; a hop count above the real number of proxies lets a client choose its own address. Add **TLS and request rate
limiting at the proxy** (for example `limit_req` on `/mcp` and `/applications/`): the server has per-client upload and batch
quotas, but no general rate limit, and `/mcp` is anonymous. Rate limiting of batch creation and of batch requests with
unknown ids is also the proxy's job. Behind a proxy keep the keep-alive timeout of the server (`HTTP_KEEP_ALIVE_TIMEOUT_MS`,
75 s) above the proxy's upstream idle timeout. A client that does not read a finished package is cut off after
`PACKAGE_RESPONSE_TIMEOUT_MS` (2 min), so a client behind a slow link may need a larger value.

CORS: `/mcp` responses carry `Access-Control-Allow-Origin: *` from the server itself, but `OPTIONS /mcp` is a 404 without CORS
headers: preflights are not answered, so browser pages that send a JSON `Content-Type` cannot call `/mcp` cross-origin
(deliberate; MCP clients and server-side proxies are the callers). A browser integration goes through its own backend or a
gateway that terminates CORS. The packaging endpoints send no CORS headers unless `CORS_PACKAGING_ORIGINS` lists the
calling origin, and then they answer their own preflight.

Trace context: the server ignores an incoming `traceparent` by default (`OTEL_PROPAGATORS=none`). Opt in with
`OTEL_PROPAGATORS=tracecontext` only behind a proxy that sets or strips the header.

## Resources

- **Memory** — the JVMs used for action validation dominate: start from a 2 GiB limit for the default two-JVM pool and
  see the [sizing formula](operations/deployment-contract.md#sizing).
- **CPU** — validation is CPU-bound and bursty; start from 2 CPUs and match `GROOVY_POOL_SIZE` to the limit.
- **Disk** — the bundled snapshot is a few megabytes; `REMOTE` storage grows with each installed version; batches need up to
  `PACKAGE_MAX_RETAINED_BYTES` (200 MiB) when the filesystem store is used.

## Scaling

`/mcp` and one-shot packaging scale by adding replicas; batches need Valkey (or one instance). Do not run `REMOTE` mode in
replicas. See [Scaling](operations/scaling.md).

## Logs and metrics

Pino JSON on stdout with a stable `event` field and a request id on every request. See
[Observability](operations/observability.md) for the events, the metrics (Prometheus on the internal port when enabled) and
suggested alerts.

## Upgrades

1. Read the release notes (the changelog) for the new tag.
2. Pull the image and replace the container with the same volumes. Stopping takes up to the shutdown timeline; in-flight
   requests finish first.
3. Wait for `/ready` on the internal port, then call `list_versions` from a client to confirm the expected language version.

`REMOTE` installs are immutable, so an upgrade adds data rather than rewriting it. `LOCAL` deployments always use the
image's snapshot and replace a stored copy of the same version at startup when its content differs (logged as `snapshot.replaced`; an identical copy is left alone, so replicas that share one `/app/storage` volume do not delete each other's copy); `storage/` may
still hold other versions from an earlier `REMOTE` run, which `LOCAL` ignores. Batches in the filesystem store are lost on
replacement unless `/app/batches` is a persistent volume.

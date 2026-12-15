# Deployment

The server is one container with **two ports**: a public one for clients and an internal one for probes, metrics and
admin. Everything a deployer needs to rely on (image facts, probes, shutdown timing, writable paths, sizing) is in the
[deployment contract](operations/deployment-contract.md); this page shows how to apply it with Docker and a reverse proxy.
For Kubernetes, install the chart published as `oci://registry-1.docker.io/netgrif/petriflow-mcp-chart` (see
[Kubernetes](#kubernetes)); environment-specific values live in your own deployment repository.

## Container

```bash
docker run -d --name petriflow-mcp \
  --restart unless-stopped \
  --stop-timeout 40 \
  -p 127.0.0.1:3000:3000 \
  -p 127.0.0.1:9090:9090 \
  -v petriflow-storage:/app/storage \
  netgrif/petriflow-mcp:2.1.0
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
  netgrif/petriflow-mcp:2.1.0
```

In `LOCAL` mode `/app/storage` is rebuilt at every start, so a tmpfs is enough. Podman does not accept `uid=`/`gid=` on
tmpfs; use `mode=1777` there. A [conformance script](https://github.com/petriflow/petriflow.ai/blob/main/scripts/conformance.sh)
published with the project runs this posture against an image; see the
[deployment contract](operations/deployment-contract.md#conformance-script).

## Kubernetes

The project publishes a Helm chart that follows the [deployment contract](operations/deployment-contract.md): read-only
root filesystem, uid 1000, probes on the internal port, a 40 s termination grace period, and writable `emptyDir` volumes for
`/app/storage`, `/app/batches` and `/tmp`. It contains no environment data (hosts, CIDRs, storage classes, secrets): those
come from your values. Helm 3.8 or newer is needed for OCI charts.

```bash
helm install petriflow-mcp oci://registry-1.docker.io/netgrif/petriflow-mcp-chart \
  --version 2.1.0 --namespace petriflow --create-namespace -f values.yaml
```

The chart version equals the server version, and `image.tag` follows it, so upgrading the chart upgrades the server. Use
the release name `petriflow-mcp`: the objects are named after it.

| Value | Default | Meaning |
|---|---|---|
| `image.tag` | chart version | Pin a different image build |
| `replicaCount` | `1` | More than one needs Valkey (`valkey.mode` other than `none`) |
| `env` | `[]` | Environment variables as `{name, value}` (see [Configuration](getting-started/configuration.md)) |
| `envFrom` | `[]` | Config maps or Secrets to load as environment |
| `resources` | 500m / 1 Gi requested, 2 CPU / 2 Gi limit, 2 Gi ephemeral storage requested | Match `GROOVY_POOL_SIZE` to the CPU limit |
| `storage.sizeLimit`, `batches.sizeLimit`, `tmp.sizeLimit` | `256Mi`, `1Gi`, `256Mi` | Size of the `emptyDir` volumes; raise `batches` together with `PACKAGE_MAX_RETAINED_BYTES` |
| `terminationGracePeriodSeconds` | `40` | Must exceed `SHUTDOWN_DELAY_MS + SHUTDOWN_GRACE_MS` |
| `ingress.*` | disabled | See [Ingress](#ingress) |
| `podDisruptionBudget.enabled` | `false` | A budget of `minAvailable: 1` blocks node drains with a single replica |
| `networkPolicy.enabled` | `false` | Denies all ingress and egress until you add rules |
| `podMonitor.enabled` | `false` | Prometheus Operator `PodMonitor` on the internal port (needs `OTEL_METRICS_EXPORTER=prometheus` in `env`) |
| `valkey.mode` | `none` | `none`, `external` or `bundled`; see [Valkey](#valkey) |
| `valkey.external.*` | empty | `addresses`, `clusterMode`, `tls`, `username`, `passwordSecret` |
| `valkey.bundled.*` | `maxmemory: 320mb`, `auth.enabled: true`, 256 Mi / 512 Mi memory, image `valkey/valkey:8` | Size, password handling and image of the bundled instance; keep `maxmemory` at or above `PACKAGE_MAX_RETAINED_BYTES` and below the memory limit |

### Ingress

The Ingress is opt-in (`ingress.enabled`) and has no default class, host or TLS. It routes to the public port only; the
internal port never appears in it. A host without `paths` routes `/`, which is enough: the public port answers 404 for
everything it does not serve.

```yaml
ingress:
  enabled: true
  className: nginx
  annotations:
    # /mcp can stream and uploads are large: keep the proxy from buffering or timing out
    nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
    nginx.ingress.kubernetes.io/proxy-send-timeout: "3600"
    nginx.ingress.kubernetes.io/proxy-buffering: "off"
    nginx.ingress.kubernetes.io/proxy-body-size: "55m"   # above PACKAGE_MAX_BYTES (50 MiB)
  hosts:
    - host: mcp.example.org
  tls:
    - secretName: mcp-tls
      hosts: [mcp.example.org]
env:
  - name: TRUST_PROXY
    value: "10.0.0.0/8"   # your ingress controller's address range
```

Other ingress controllers have their own equivalents of the annotations. TLS and rate limiting belong to the ingress (see
the [hardening list](operations/deployment-contract.md#hardening-recommendations)); set `TRUST_PROXY`, otherwise every
client shares one quota.

### Valkey

Batch endpoints need a shared store as soon as there is more than one replica (see [Scaling](operations/scaling.md)). Three
setups:

- **`none`** (default): the filesystem batch store in an `emptyDir`. One replica; batches are lost when the pod is replaced.
- **`external`**: connect to a Valkey you run. Set `valkey.external.addresses` (`["host:6379"]`), `clusterMode` for a
  cluster, `tls`, `username`, and `passwordSecret.name` / `key` for a Secret you own. High availability is this mode's job.
- **`bundled`**: one Valkey instance in the same release. It is reachable **only inside the cluster** (a `ClusterIP`
  Service, never published), keeps everything in memory (`noeviction`, no persistence, no high availability) and
  authenticates with a password. The chart generates that password once, keeps it across upgrades (the Secret
  `<release>-valkey` survives `helm uninstall`) and reuses it through Helm's `lookup`. Use
  `valkey.bundled.auth.existingSecret` for your own Secret, or `auth.enabled: false` to turn authentication off (then
  enable the `networkPolicy`). To rotate the generated password, see [Rotating the password](#rotating-the-generated-password).

In both Valkey modes the chart sets `VALKEY_ADDRESSES`, `VALKEY_MODE`, `VALKEY_TLS`, `VALKEY_USERNAME` and
`VALKEY_PASSWORD` itself and refuses an `env` list that sets them; set `VALKEY_KEY_PREFIX` and the timeouts in `env`.

**Argo CD** renders charts without access to the cluster, so `lookup` finds nothing and a generated password would change
on every render. Tell Argo to keep what the cluster holds:

```yaml
spec:
  ignoreDifferences:
    - group: ""
      kind: Secret
      name: petriflow-mcp-valkey   # <release>-valkey
      jsonPointers: [/data]
  syncPolicy:
    syncOptions:
      - RespectIgnoreDifferences=true
```

#### Rotating the generated password

Deleting the Secret is not enough: nothing recreates it until the chart is rendered again, and both workloads need it to
start. Recreate it **before** restarting either workload (a pod restarted in between stays in
`CreateContainerConfigError`). With the release name `petriflow-mcp`:

1. Delete the Secret: `kubectl -n petriflow delete secret petriflow-mcp-valkey`. The running pods keep serving with the old
   password in their environment; only the batch endpoints answer 503 once Valkey restarts.
2. Render the chart again so a new random password is created:
   - Helm: run the same `helm upgrade` (or `helm install`) command as before. The chart finds no Secret and generates one.
   - Argo CD: sync the Application (`argocd app sync petriflow-mcp`, or wait for automated self-heal). `ignoreDifferences`
     only protects an existing Secret; a missing one is created.
3. Check that the Secret exists again, then restart Valkey first and the server after it:
   `kubectl -n petriflow rollout restart deployment/petriflow-mcp-valkey` and
   `kubectl -n petriflow rollout restart deployment/petriflow-mcp`.

Restarting Valkey drops the batches it holds (they are ephemeral). With `valkey.bundled.auth.existingSecret`, rotate the
Secret you own and restart both workloads.

### What the chart deliberately does not do

- The Service exposes port 3000 only. Port 9090 (probes, metrics, admin API) is pod-only; scrape it with the `PodMonitor`.
- It holds no secret that you supply. Pass such values with `envFrom` or `passwordSecret` from a Secret you own; the only
  secret the chart creates is the generated password of the bundled Valkey.
- With `networkPolicy.enabled` it denies everything and adds only the server and bundled Valkey rules between each other;
  allow the ingress controller, Prometheus, DNS and any external Valkey or OTLP endpoint in `networkPolicy.ingress` and
  `networkPolicy.egress`.

### Argo CD

Install the chart as a multi-source Application (Argo CD 2.6 or newer): the chart from the OCI repository
(`repoURL: registry-1.docker.io/netgrif`, `chart: petriflow-mcp-chart`, `targetRevision` the version) and the values from
your git repository through `ref: values` and `$values/path/to/values.yaml`. Register the Docker Hub repository in Argo CD
as a Helm repository with OCI enabled.

Anonymous pulls from Docker Hub are rate limited per source address; authenticate if you pull often. This also applies to
the `valkey/valkey` image of the bundled mode.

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
    image: netgrif/petriflow-mcp:2.1.0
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

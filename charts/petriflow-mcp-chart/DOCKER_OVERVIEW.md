# Docker Hub texts for `netgrif/petriflow-mcp-chart`

Two texts for the repository page on Docker Hub. Docker Hub does not read this file: paste each part into the matching
field (Repository → General). It is excluded from the packaged chart through `.helmignore`.

## Description

The field has a limit of 100 characters (this text has 99).

```text
Helm chart for the Petriflow MCP server: validate and package Petriflow apps from AI clients on K8s
```

## Overview

Paste everything below this line into the "Repository overview" field (Markdown, limit 25 000 characters).

---

# Petriflow MCP server: Helm chart

Helm chart for [`netgrif/petriflow-mcp`](https://hub.docker.com/r/netgrif/petriflow-mcp), an
[MCP](https://modelcontextprotocol.io) server for [Petriflow](https://github.com/petriflow/petriflow). It gives
MCP-compatible AI clients (Claude, Copilot, Cursor and others) the Petriflow schema, elements, actions, components and
examples, validates process XML and Groovy actions, and packages processes into an application ZIP.

The chart follows the server's deployment contract: read-only root filesystem, uid/gid 1000, all capabilities dropped,
probes on the internal port, graceful shutdown. It contains no environment data (hosts, CIDRs, storage classes, secrets):
those come from your own values.

## Quick start

Helm 3.8 or newer is needed for OCI charts.

```bash
helm install petriflow-mcp oci://registry-1.docker.io/netgrif/petriflow-mcp-chart \
  --version 2.0.0 --namespace petriflow --create-namespace
```

The chart version equals the server version, and `image.tag` defaults to the chart's `appVersion`, so upgrading the chart
upgrades the server. Use the release name `petriflow-mcp`: the Kubernetes objects are named after it.

MCP clients connect to `http://<service>:3000/mcp`. Without an ingress, try it locally:

```bash
kubectl -n petriflow port-forward svc/petriflow-mcp 3000:3000
curl -s localhost:3000/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## What you get

- **Deployment and Service.** One pod, port 3000 (`/mcp`, `/applications/*`) published by the Service. The internal port
  9090 (`/health`, `/ready`, `/metrics`, `/admin`) is pod-only and is never added to a Service or an Ingress.
- **Hardened pod.** `runAsNonRoot` (1000:1000), `readOnlyRootFilesystem`, `ALL` capabilities dropped, `RuntimeDefault`
  seccomp, `emptyDir` volumes for `/app/storage`, `/app/batches` and `/tmp`, a 40 s termination grace period.
- **Probes.** Startup and readiness on `/ready`, liveness on `/health`, both on the internal port. Readiness waits for the
  Groovy warm-up.
- **Opt-in extras:** `ingress`, `podDisruptionBudget`, `networkPolicy` (deny-all until you add rules) and `podMonitor`
  (Prometheus Operator).
- **Valkey for packaging batches**, three modes through `valkey.mode`:

  | Mode | Meaning |
  |---|---|
  | `none` (default) | No Valkey. Batches live on the filesystem; use one replica. |
  | `external` | Connect to an existing Valkey (`valkey.external.addresses`, optional TLS, cluster mode and a password from your own Secret). |
  | `bundled` | One Valkey instance inside the release: cluster-internal only, no persistence, no HA. |

  With Valkey several replicas share batches. Valkey being down only affects the batch endpoints; `/mcp` keeps working.

## Common configuration

All server settings are environment variables passed through `env` / `envFrom`.

```yaml
# values.yaml
replicaCount: 2

env:
  - name: DEPLOY_ENV
    value: production
  - name: TRUST_PROXY
    value: "10.0.0.0/8"        # your ingress range, so per-client quotas see real client addresses
  - name: GROOVY_POOL_SIZE
    value: "2"                  # keep in step with the CPU limit

valkey:
  mode: bundled

ingress:
  enabled: true
  className: nginx
  annotations:
    nginx.ingress.kubernetes.io/proxy-body-size: "55m"   # above PACKAGE_MAX_BYTES (50 MiB)
  hosts:
    - host: mcp.example.org
      paths:
        - path: /
          pathType: Prefix
  tls:
    - secretName: mcp-tls
      hosts: [mcp.example.org]
```

```bash
helm upgrade --install petriflow-mcp oci://registry-1.docker.io/netgrif/petriflow-mcp-chart \
  --version 2.0.0 -n petriflow -f values.yaml
```

| Value | Default | Meaning |
|---|---|---|
| `image.repository` / `image.tag` | `netgrif/petriflow-mcp` / chart `appVersion` | Pin another build only if you must |
| `replicaCount` | `1` | More than one needs `valkey.mode` other than `none` |
| `env`, `envFrom` | `[]` | Server configuration, for example `ADMIN_TOKEN`, `PETRIFLOW_DISABLED_TOOLS`, `OTEL_*` |
| `resources` | 500m / 1Gi requests, 2 CPU / 2Gi limits | JVM validators are CPU-bound |
| `storage.sizeLimit`, `batches.sizeLimit`, `tmp.sizeLimit` | 256Mi, 1Gi, 256Mi | `emptyDir` limits; raise `batches` together with `PACKAGE_MAX_RETAINED_BYTES` |
| `ingress.*` | disabled | Host, TLS and annotations from your values |
| `networkPolicy.*` | disabled | When enabled with empty lists it denies all traffic: add your rules |
| `podMonitor.*` | disabled | Scrapes `/metrics` on the internal port |
| `valkey.mode` | `none` | `none`, `external` or `bundled` |

The chart owns `VALKEY_ADDRESSES`, `VALKEY_MODE`, `VALKEY_TLS`, `VALKEY_USERNAME` and `VALKEY_PASSWORD` in the two Valkey
modes and refuses an `env` list that sets them.

## Before you go to production

- **Public internet:** the server has per-client packaging quotas but no general rate limit and no TLS. Add TLS and request
  rate and size limits at the ingress, and set `TRUST_PROXY` to your proxy range or its exact hop count.
- **Never publish port 9090.** It carries probes, metrics and the admin API. Set `ADMIN_TOKEN` (at least 32 characters) to
  enable the mutating admin routes.
- **Bundled Valkey password:** it is generated once and kept (`helm.sh/resource-policy: keep`) using Helm's `lookup`.
  `lookup` is empty in `helm template` and under Argo CD, so an Argo CD Application needs `ignoreDifferences` on that Secret's
  `/data` plus `RespectIgnoreDifferences=true`. Or use `valkey.bundled.auth.existingSecret`.
- **Upgrading from 1.x:** probes moved to the internal port and the container runs as uid 1000; see the upgrade notes
  linked below.

## Links

- Container image: [`netgrif/petriflow-mcp`](https://hub.docker.com/r/netgrif/petriflow-mcp)
- Deployment guide and chart values: https://github.com/petriflow/petriflow.ai/blob/main/docs/operations/deployment.md
- Upgrade notes: https://github.com/petriflow/petriflow.ai/blob/main/docs/operations/releases.md
- Security policy: https://github.com/petriflow/petriflow.ai/blob/main/SECURITY.md
- Source, issues and changelog: https://github.com/petriflow/petriflow.ai
- Petriflow language: https://github.com/petriflow/petriflow

License: Apache-2.0.

# Synchronization

In `REMOTE` mode the server keeps a local mirror of published Petriflow releases. Synchronization is the only part of
the server that talks to GitHub, and it never runs in `LOCAL` mode.

## When it runs

- **At startup**, before the server starts listening. Failures are logged and do not stop the process; already stored
  versions remain available.
- **On demand**, through `POST /admin/petriflow/sync` on the **internal listener** (port 9090 by default). This is the retry
  path after a network failure or after upstream publishes a release.

Runs are serialized: concurrent calls share one in-flight synchronization instead of downloading twice.

## The admin endpoint

The route exists only when `PETRIFLOW_MODE=REMOTE` and only on the internal listener; the public port and a `LOCAL` server
answer `404`. Without `ADMIN_TOKEN` it is unauthenticated, so the internal port must never be reachable from untrusted
networks; with `ADMIN_TOKEN` set it needs `Authorization: Bearer <token>` like every [admin](operations/administration.md)
route, and each call is audited (`admin.action`, action `sync`). `GET /admin/petriflow/sync/status` returns the outcome of
the last run of this process (`{"lastRun": null}` before the first).

```bash
curl -X POST http://localhost:9090/admin/petriflow/sync
```

`REMOTE` mode is meant for a single instance: with replicas, every replica would download the same releases and write its
own `cache.json` and `storage/` ([Scaling](operations/scaling.md#remote-mode-is-not-for-replicas)).

| Status | Body `status` | Meaning |
|---|---|---|
| `200` | `synchronized` | Every discovered version is installed |
| `503` | `partial` | Some versions failed; the rest installed |
| `503` | `failed` | The run itself failed, for example GitHub is unreachable |

A report lists what happened:

```json
{
  "status": "partial",
  "discoveredVersions": 10,
  "downloadedVersions": ["1.0.9"],
  "alreadyInstalledVersions": ["1.0.8"],
  "failedVersions": [
    {"version": "1.0.7", "message": "Release asset petriflow-v1.0.7.zip not found"}
  ]
}
```

A `LOCAL` server has no such route (`404`; before this release it answered `409`).

Retrying is always safe: installed versions are skipped, so a retry only re-attempts what failed or is new.

## What a release must contain

Synchronization downloads an asset named exactly `petriflow-vX.Y.Z.zip` from the `petriflow/petriflow` release and checks
it before installing. An archive that is malformed or incomplete fails that version's install with a message naming the
file and field, and the version is reported in `failedVersions`. Versions are installed completely or not at all, and an
installed version is immutable, so a bad archive is not repaired by a later run: upstream must publish a corrected
release.

## Upstream status

`petriflow/petriflow` releases currently publish **no assets**. A `REMOTE` server therefore discovers versions, records
each one in `failedVersions` with `Release asset petriflow-vX.Y.Z.zip not found`, and serves no data for them. That is
why `LOCAL` is the default; switch to `REMOTE` once the archives are published.

## Storage growth

Every installed version stays until an operator removes it. To reclaim space, stop the server and delete a version
directory; the next synchronization will not re-download it unless the release is still listed and the version is
missing from `storage/`. Removing a version that clients still request turns its tools into "not found" errors.

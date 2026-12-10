# Versions and modes

Petriflow changes between releases: elements gain attributes, actions gain signatures. The server therefore serves
**versioned** data, and every versioned tool and resource takes a `version` argument. This page explains which versions
you can ask for and how the server decides.

## The version catalog

The catalog is the list of versions the server will answer for. It depends on the mode the administrator runs the server
in:

| Mode | Catalog |
|---|---|
| `LOCAL` (default) | Exactly one version — the bundled snapshot |
| `REMOTE` | Every published `petriflow/petriflow` release, plus `latest` |

`list_versions` returns the catalog:

```json
{
  "versions": [
    {
      "version": "1.0.9",
      "releaseDate": "2026-07-30",
      "prerelease": false,
      "latest": true
    }
  ]
}
```

## Resolving `latest`

`latest` means the latest **stable** release. Prereleases and drafts are excluded, so a `2.0.0-rc.1` release never
silently becomes the default. `latest` is resolved against the catalog, so you do not need to call `list_versions`
first.

In `LOCAL` mode `latest` is the bundled snapshot version. In `REMOTE` mode it is computed from GitHub release metadata
and cached.

## Unknown versions

A version that is not in the catalog fails the call. The server does not fall back to a nearby version or to the bundled
snapshot, because silently answering for the wrong language version would be worse than an error.

In `LOCAL` mode this includes versions that are on disk from an earlier `REMOTE` run: only the snapshot version is
offered, and others are rejected even though their files are present.

## How data is stored

This section is mainly for administrators. The server keeps each Petriflow version as a directory in its storage
directory (`/app/storage` in the Docker image):

```text
storage/
  1.0.9/
    .complete                 # written last, marks the install as usable
    petriflow.schema.xsd
    overview.md
    actions-definitions.json
    components-definitions.json   # optional
    elements/*.xsd
    examples/<app>/...
```

Installs are atomic: files are written to a temporary directory and renamed into place, and `.complete` is written only
after every file exists. A version therefore never appears half-installed.

Versions installed by synchronization are **immutable**: synchronization never overwrites or deletes them, and a version
that needs to change gets a new SemVer. The one exception is the `LOCAL` snapshot. At startup it replaces a stored copy of
the same version, because the snapshot bundled with the server is the source of truth in that mode.

## Choosing a mode

Use `LOCAL` unless you specifically need older releases:

- **`LOCAL`**: reproducible, offline, one language version, no GitHub dependency. The right default for a pinned
  deployment.
- **`REMOTE`**: exposes every published release and keeps adding new ones. It requires upstream release assets; until
  `petriflow/petriflow` publishes `petriflow-vX.Y.Z.zip`, a `REMOTE` server lists versions but cannot install their data.

You can run both modes in different deployments of the same image; the mode is set per process.

## Pinning a version

Pin the server image and the language version together. `netgrif/petriflow-mcp:1.1.2` carries one specific snapshot, so
tool behaviour does not change under a running deployment. Upgrade deliberately: pull a new image tag, read its
[upgrade notes](operations/releases.md), and restart.

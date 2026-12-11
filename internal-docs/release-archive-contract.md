# Release archive contract

What `REMOTE` mode synchronization expects of a Petriflow release, and how an archive is validated and installed. The
operator-facing behaviour (when it runs, the admin endpoint, storage growth) is on the public
[Synchronization](../docs/operations/synchronization.md) page. The code is `src/ts/services/petriflow/release-sync.service.ts` and
`src/ts/services/petriflow/storage.service.ts`.

## The release archive contract

Synchronization downloads an asset named exactly `petriflow-vX.Y.Z.zip` from the `petriflow/petriflow` release. The
archive root is flat — no top-level directory.

Required files:

| Path | Rule |
|---|---|
| `petriflow.schema.xsd` | Non-empty |
| `overview.md` | Non-empty |
| `actions-definitions.json` | Non-empty, valid JSON object |
| `elements/*.xsd` | At least one |
| `examples/*.xml` | At least one |

Optional file:

| Path | Rule |
|---|---|
| `components-definitions.json` | When present: JSON object keyed by component id |

Each component definition requires non-empty `names` and `fieldTypes` string arrays plus non-empty `description` and
`whenToUse` strings. `params` is optional; each entry needs non-empty `name`, `type`, and `description` strings and a
boolean `required`. `examples` is an optional array of strings, `deprecated` an optional boolean.

A malformed archive fails the whole version install with a message naming the file and field. Because installed versions
are immutable, a bad archive is not repaired by a later run — upstream must publish a corrected release.

## Validation and installation

1. The ZIP is extracted in memory; every entry path is checked for traversal (`..`, absolute paths, drive letters,
   backslashes).
2. The contract above is validated, including JSON shape.
3. Files are written to a temporary directory, then renamed into `storage/<version>/`.
4. `.complete` is written last; only then does the version become readable.

Versions are never partially visible, and an existing complete version is never overwritten.

The bundled `LOCAL` snapshot (`src/petriflow/snapshot/`) carries `manifest.json` plus the same files a release archive
carries; see [Local setup](local-setup.md#working-with-the-snapshot). `components-definitions.json` is currently maintained
only in the snapshot (hand-written from `netgrif/components` v7.1.0); without it `list_components` returns an empty list.
Tests for archive handling build fake archives with `fflate` and an injected fetcher; see [Testing](testing.md).

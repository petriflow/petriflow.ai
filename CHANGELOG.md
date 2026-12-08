# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security

- The Groovy action validator no longer runs code from the action while compiling. Annotations such as `@ASTTest` and
  `@Grab` execute inside the Groovy compiler, so `validate_action`, `validate_process` and packaging with
  `validate=true` could be used to run commands on the server. Every annotation is now rejected before compilation
  starts (`Annotations are not allowed in Petriflow actions: @Name`).

### Fixed

- Action validation no longer hangs forever when `groovy` is not installed (the failed start is now reported and
  retried on the next request), and no longer freezes the whole server on a long action: the field-reference regexes
  were quadratic on long words.
- A request the Groovy daemon does not answer within 30 seconds restarts the daemon; at most 100 requests may wait. A
  deeply nested action (`StackOverflowError`) is reported as an error instead of killing the daemon and failing every
  queued request. Multi-byte characters split across output chunks are decoded correctly, and a write error on the
  daemon's stdin no longer crashes the server.
- `LOCAL` startup replaces a stored copy of the snapshot's version with the snapshot files. An upgraded image used with
  an old `/app/storage` volume kept serving the old files, for example no `components-definitions.json`, so
  `list_components` was empty.
- Packaging no longer blocks the server while zipping and parsing: the ZIP is built in 1 MiB steps with a turn for
  other requests in between, and uploaded files are parsed one per turn. At most 3 uploads are buffered at once;
  further ones get `503`.
- A damaged `cache.json` is ignored instead of stopping startup, and the cache file is written atomically.

### Changed

- The stripped `ActionDelegate` is compiled once when the Groovy daemon starts instead of for every action, about 4.8
  times faster on the bundled examples with identical results.
- Removed the unused `@xmldom/xmldom` dependency, unused storage helpers (`FileType`, `read`, `write`, `delete`),
  three duplicate release path checks (`StorageService` is the one guard), the `utils` and `schema.service` wrappers,
  and dead XSD severity logic.

## [1.1.2] - 2026-11-20

### Added

- NAE is upgraded to v7.1.0; the Groovy `ActionDelegate` surface now exposes the group API (`findGroupByIdentifier`,
  `findGroups`, `createGroup`, `deleteGroup`, `saveGroup`, and the group membership methods).

### Changed

- `get_action` accepts the suffixed entries returned by `list_actions` (`choose-1`, `make-on`) in addition to base
  definition names, and returns the requested name.
- The Groovy action validator rewrites fully-qualified `com.netgrif.application.engine…` type references to the
  matching stub, so actions that name NAE classes (such as `MenuItemBody` in menu imports) validate.

### Fixed

- Stub types accept no-arg and variadic constructor calls, so valid actions that pass `i18n(...)` results into NAE
  constructors are no longer rejected.
- Unknown actions and out-of-range alternatives report `Action … not found` instead of a `TypeError`.

## [1.1.1] - 2026-11-17

### Added

- The `valid-process-identifier` semantic rule checks the root process id. Without an application context it accepts a
  plain safe id or `<appId>/<processId>`; with `appId` it requires the matching application prefix.
- `validate_process` accepts an optional `appId` to validate a process in application context.
- The public landing page documents the application packaging endpoints, limits, and examples.

### Changed

- Application packages now write process XMLs under `processes/<appId>/<processId>.xml`, and process ids must be scoped
  to the package application. Provided `manifest.xml` files must carry an `app_id` and scoped `processes` that match the
  uploaded set.
- Uploaded process basenames no longer determine ZIP paths; duplicate process ids remain rejected.

## [1.1.0] - 2026-11-06

### Added

- Application packaging: `POST /applications/package` and its batch endpoints build cloud NAE application ZIPs, and the
  `generate_app_manifest` MCP tool generates `manifest.xml`.
- Optional `validate=true` for one-shot and batch packaging validates uploaded processes against the active Petriflow
  version before packaging.
- `components-definitions.json` in release archives is now validated when present and optional when absent, so
  `list_components` and `get_component` serve it for versions that publish it.
- The LOCAL snapshot install warns when its version is already stored instead of silently keeping the stored files.

### Changed

- `PETRIFLOW_MODE` now defaults to `LOCAL`, using the bundled snapshot without contacting GitHub. `REMOTE` is opt-in
  while `petriflow/petriflow` releases do not publish `petriflow-vX.Y.Z.zip` assets. Set `PETRIFLOW_MODE=REMOTE` to
  keep the previous default behavior; `POST /admin/petriflow/sync` now returns HTTP 409 unless REMOTE is set.
- `list_components` returns an empty list and `get_component` reports that components are not available for versions
  whose archive does not publish component definitions, instead of failing with a missing-file error.
- MCP tool names now use snake_case (`list_versions`, `validate_process`, …) to match the registered identifiers.
- Action validation upgraded to Groovy 5.0.5; the stripped `ActionDelegate` is generated from the pinned NAE source.
- Batch packaging now sweeps expired batches before capacity checks and counts the manifest when enforcing package-size
  limits.
- Dynamic DSL validation now rejects wrong argument counts and concrete type mismatches while still accepting `def`
  arguments.

### Fixed

- Component `params` are validated against the tool output schema.

## [1.0.0] - 2026-11-01

### Added

- MCP server over HTTP with 13 Petriflow tools, 11 resources, process validation, and Groovy action validation.
- LOCAL snapshot mode and REMOTE release synchronization with an admin sync endpoint.
- CI/CD workflows, Docker image, and a runtime bundle published with each GitHub Release.
- Startup feature flags for validation rules and tools.

### Changed

- Runtime upgraded to Node.js 26 and XML validation moved to the native `libxmljs5` module.

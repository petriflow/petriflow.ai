# Internal documentation

Documentation for contributors and maintainers of the Petriflow MCP server. It is not part of the published
documentation: the public, user and administrator documentation is in [`../docs`](../docs/README.md) and is served
online. Nothing in this folder is needed to use or run the server.

These pages are plain Markdown with relative links, so any Markdown-based portal can serve them without extra
configuration.

## Guides

| I want to… | Read |
|---|---|
| Understand how the server is put together | [Architecture](architecture.md) |
| Set up a checkout, build and run it | [Local setup](local-setup.md) |
| Add a tool, a resource, a validation rule or a setting | [Extending the server](extending.md) |
| Run and write tests | [Testing](testing.md) |
| Know what CI runs, cut a release, set up the repository | [CI and releases](ci-and-releases.md) |
| Measure load, memory and abuse resistance | [Load and abuse testing](load-and-abuse-testing.md) |
| Know what a Petriflow release archive must contain | [Release archive contract](release-archive-contract.md) |

## Related

- [`AGENTS.md`](../AGENTS.md) is the dense reference for the design constraints (module graphs, limits, privacy rules,
  build pipeline). It is the file coding agents read; these guides explain the same code to people and do not repeat it.
- [`SECURITY.md`](../SECURITY.md) is the security policy and the exposure of a public deployment.
- [`CHANGELOG.md`](../CHANGELOG.md) records released changes.

## Keeping the two documentation sets apart

- `docs/` is published. It describes behavior from the point of view of someone connecting to or running the server:
  no source paths, module names, test commands or contributor workflow.
- `internal-docs/` is where source-level knowledge goes.
- `docs/operations/observability.md` stays in `docs/` and is parsed by `test/telemetry/doc-metrics.test.ts`; change a
  metric name, unit or label and that page together.
- The repository may be readable by the public: do not put credentials, private hostnames or private infrastructure
  details in this folder.

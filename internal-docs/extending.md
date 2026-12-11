# Extending the server

Three extension points: tools, resources, and validation rules. Tools and resources are discovered from the
filesystem, so adding a file is enough — apart from the feature-flag name list for tools. Validation rules are not
auto-discovered: add each new rule to the `rules` array in `src/ts/services/validation/rules/index.ts` so it is registered at
startup.

## Add a tool

Create `src/ts/tools/my_tool.tool.ts`:

```ts
import {z} from "zod";
import {InferSchema} from "xmcp";
import petriflowDataService from "../services/petriflow-data.service";
import {withToolFeatureFlag} from "../services/feature-flags.service";

export const schema = {
  version: z.string().describe("Version of the schema"),
};

export const outputSchema = {
  elements: z.array(z.object({
    name: z.string().describe("Name of the element"),
    description: z.string().describe("Description of the element"),
  })).describe("List of elements"),
};

export const metadata = withToolFeatureFlag({
  name: "my_tool",
  description: "What the tool does, in one sentence",
  annotation: {
    title: "Short human-readable title",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
});

export default async function myTool({version}: InferSchema<typeof schema>) {
  return {structuredContent: {elements: petriflowDataService.listElements(version)}};
}
```

Rules:

- **Return convention.** With an `outputSchema`, return `{structuredContent: {...}}`. Without one, return a string.
- **Metadata.** Always wrap with `withToolFeatureFlag`, so the tool can be disabled by name.
- **Feature flags.** Add the name to `knownToolNames` in `src/ts/services/core/feature-flags.service.ts`; otherwise
  disabling it is reported as an unknown name.
- **Data access.** Go through `PetriflowDataService` rather than reading files; it resolves versions and produces the
  right errors.
- **Validation.** Add a test under `test/services/` or `test/routes/` that exercises the real code.

Tool names are snake_case and become the MCP tool identifiers, so treat them as public API: renaming one is a breaking
change.

## Add a resource

Resources live under `src/ts/resources/`. The directory path becomes the URI:

- `(petriflow)/versions/` → scheme `petriflow://versions/...` (parentheses are not part of the URI)
- `[version]/` → `{version}` template parameter

A resource file exports `schema`, `metadata` (`name`, `title`, `description`, `mimeType`), and a default handler that
returns a string. Any resource with a `{version}` parameter must also export `complete`, using the shared
`versionCompletions` service so suggestions stay local:

```ts
export const complete = versionCompletions;
```

Structured payloads are returned as JSON text, matching the equivalent tool.

## Add a validation rule

Create `src/ts/services/validation/rules/my-check.rule.ts`:

```ts
import type {ValidationRule, ValidationIssue} from "../validation.service";
import {findRootChildren} from "./helpers";

export const myCheckRule: ValidationRule = {
  name: "my-check",
  description: "One sentence describing what this rejects.",

  validate(doc) {
    const issues: ValidationIssue[] = [];

    for (const transition of findRootChildren(doc, "transition")) {
      if (!transition.attr("id")) {
        issues.push({
          rule: this.name,
          severity: "error",
          message: "Transition is missing an id.",
        });
      }
    }

    return issues;
  },
};
```

Register the named export in the `rules` array in `src/ts/services/validation/rules/index.ts`. Rules receive a `libxmljs5` document
and may return a promise; the service awaits every rule.

- Use the shared helpers in `rules/helpers.ts` (`childText`, `findRootChildren`, `isJavaIdentifier`,
  `JAVA_RESERVED_WORDS`, `GROOVY_RESERVED_WORDS`, `parseInteger`) instead of re-implementing DOM walks.
- The rule name is the identifier clients see in `issues[].rule`, so keep it stable and add it to the documentation in
  [Validation](../docs/using/validation.md).
- Rules are enabled by default and can be disabled with `PETRIFLOW_DISABLED_RULES`.

## Application packaging endpoints

`src/ts/routes/application-package.route.ts` registers the HTTP packaging API. It parses multipart uploads with
`@fastify/multipart`, delegates XML parsing and ZIP creation to `app-packaging.service.ts`, and keeps open batches in a
`PackageBatchStore` (`package-batch.service.ts` defines the async interface and the memory store;
`package-batch-filesystem.service.ts` and `package-batch-valkey.service.ts` implement the others;
`package-batch-factory.ts` picks one from `PACKAGE_BATCH_STORE`). Limits come from `getPackageLimits()` (the
`PACKAGE_*` environment variables) and can be overridden through the route options in tests.

`POST /applications/package` is one-shot. The batch routes start with manifest data, accept process XMLs one or more at
a time, and finish with a ZIP. Both the one-shot endpoint and a batch can set `validate=true`; each uploaded process is
then checked by `ValidationService` against the active latest Petriflow version and rejected with `422` when invalid.
Packaging always uses application context: process ids must be `<appId>/<processId>` and are written under
`processes/<appId>/`. `process-identifier.ts` holds the shared parser.

Rules for changes here:

- A validator that cannot answer is a `503` (`PackageError`), never an "invalid" verdict; classify with
  `isValidationUnavailableError()`, not `instanceof` (two module graphs).
- A batch id is a bearer capability: validate it with `isValidBatchId` (strict lowercase UUID) before it touches a path or
  a key, and never log it, not even inside an error: store code logs `{code, syscall}` or a sanitised class name, never an
  `err` object, and goes through `FailureLog` so an outage writes one line, not one per request.
- Every rejection goes through `sendError`, which logs `package.rejected` with a closed `reason` and counts the metric.
- Untrusted XML is parsed with `parseXmlSafely` (the XML guard), never with a bare `parseXml`; map `isXmlGuardError` to a
  4xx with the guard's message (it never echoes the input).
- Work that holds a packaging slot is released when the response has finished, not when the handler returns (`limited()`).
- Per-client keys come from `clientKeyOf(request.ip)`.
- A new store implements the whole `PackageBatchStore` interface and must pass the contract suite in
  `test/services/package-batch-store.contract.ts`.

See [Application packaging](../docs/operations/application-packaging.md) for the endpoint contract and limits.

## Add an environment variable

Add it to the schema in `src/ts/services/core/config.service.ts` (units: `*_BYTES` bytes, `*_MS` milliseconds, plain integers;
`*_MS` variables use `ms(min)`, which also caps them at 2147483647; decide what `0` means), to
`test/services/config.service.test.ts`, and to the tables in [Configuration](../docs/getting-started/configuration.md). Read it
through `getConfig()`; never from `process.env` directly. A setting that is legal but risky on a public server can add a
startup warning in `config-warnings.ts`.

## Updating documentation

Two documentation trees, two audiences:

- **`docs/`** is the public user and administrator documentation, published online. It describes behaviour, settings and
  operations for people who connect a client or run the server without cloning the repository. **Rules: no source paths,
  module or service names, scripts, test files or build commands there.** Anything that needs source knowledge does not
  belong in `docs/`.
- **`internal-docs/`** is for contributors and maintainers (architecture, local setup, extending, testing, CI and
  releases, load and abuse testing, the release archive contract). Plain Markdown with relative links; links to public
  pages point into `../docs/`. [`AGENTS.md`](../AGENTS.md) remains the dense list of design constraints; do not copy it
  here.

A new tool, resource, or rule is user-visible. Update the matching page under `docs/` in the same change —
`docs/using/tools.md`, `docs/using/resources.md`, or `docs/using/validation.md` — plus the environment-variable lists in
`docs/getting-started/configuration.md` if the surface changed. Write it for the public reader: what it does and how to
use it, not how it is implemented; implementation notes go in `internal-docs/`.

`docs/operations/observability.md` is parsed by `test/telemetry/doc-metrics.test.ts` (metric tables and alert queries are
checked against a scrape of the built server). Change a metric name, unit or label and that page together, and keep the
table and alert-query formatting intact.

## Conventions

- One exported default per file, named after the file.
- Descriptions are user-facing text: say what the thing does, not how it is implemented.
- Never log with `console`; use `getLogger()` and give every structured line an `event` name (see
  [Observability](../docs/operations/observability.md#events)). Never log request bodies, XML, action code, file names, query
  strings or batch ids. A line that an attacker can trigger per request is rate limited (`allowLog`) or logged on state
  change only (`FailureLog`).
- A new entry point imports `./telemetry/telemetry` first and `./startup-guard` second.
- Services never import `xmcp` (a dev dependency); share state between the main process and the adapter through
  `getSingleton`.
- Keep services free of Fastify types so they stay testable without a server.

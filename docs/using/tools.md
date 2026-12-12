# Tools

The server offers fifteen MCP tools. Every tool that reads language data takes a `version` argument: either a concrete
SemVer such as `1.0.9`, or `latest`, which resolves through the active version catalog. See
[Versions and modes](using/versions-and-modes.md). The one exception is `get_modeling_principles`, whose text does not
depend on the version.

## Discovery

| Tool | Inputs | Returns |
|---|---|---|
| `list_versions` | — | Every known release: `version`, `releaseDate`, `prerelease`, `latest` |
| `get_overview` | `version` | The language overview as Markdown: concepts, modelling guidance |
| `get_schema` | `version` | The complete Petriflow XSD as XML text |
| `get_modeling_principles` | — | Principles for designing processes and applications as Markdown: atomic transitions, one case per runtime element, cohesion, communication between cases, patterns, review checklist |

Start with `get_overview` if the model is new to Petriflow: it explains the language before any XML is written. Use
`get_schema` when you need the authoritative element and attribute structure. Read `get_modeling_principles` before
designing an application with more than one actor or entity; the `create-process` [skill](using/skills.md) relies on
it.

## Language data

### Elements

| Tool | Inputs | Returns |
|---|---|---|
| `list_elements` | `version` | `name` and `description` for every Petriflow element |
| `get_element` | `version`, `name` | The element's XSD definition |

Element names are the XSD file names: `data`, `transition`, `place`, `arc`, `role`, `function`, `mapping`, `i18n`,
`transaction`, `caseEvents`, `processEvents`, `document`.

### Actions

| Tool | Inputs | Returns |
|---|---|---|
| `list_actions` | `version` | Action functions with `name`, `signature`, `description` |
| `get_action` | `version`, `name` | The full action definition |

`list_actions` flattens alternatives and DSL chains into callable entries, so one definition can appear several times
with suffixed names (`choose-0`, `chain-then`). `get_action` accepts two kinds of name:

- the base top-level definition name (`choose`, `chain`), which returns the full definition including all alternatives;
- one of the suffixed entries, which returns that single alternative or DSL chain entry.

### Field components

| Tool | Inputs | Returns |
|---|---|---|
| `list_components` | `version` | Component ids with `names`, `fieldTypes`, `description`, `whenToUse` |
| `get_component` | `version`, `name` | The full definition, including `params` and `examples` |

A component id such as `button-style` is the key you pass to `get_component`; `names` are the values that go inside
`<component><name>`. Components are only available for versions whose release publishes `components-definitions.json`:
the bundled snapshot always does, older release archives may not. For a version without that file, `list_components`
returns an empty list and `get_component` reports that components are not available for that version.

### Examples

| Tool | Inputs | Returns |
|---|---|---|
| `list_examples` | `version` | Example processes with `name`, `app`, `description` |
| `get_example` | `version`, `app`, `example` | The annotated example process XML |

Examples are grouped by application directory, which is why `get_example` needs both `app` and `example`. They are
complete, working processes, so they are the best starting point for a new model.

## Validation

| Tool | Inputs | Returns |
|---|---|---|
| `validate_process` | `version`, `xml`, optional `appId` | `valid` plus a list of `issues` |
| `validate_action` | `definition` | `valid` plus a list of `issues` |

Both return structured content in this shape:

```json
{
  "valid": false,
  "issues": [
    {
      "rule": "arc-connectivity",
      "severity": "error",
      "message": "Arc references unknown place 'p9'",
      "path": "/process/arc[3]",
      "line": 42,
      "column": 7
    }
  ]
}
```

`validate_process` runs well-formedness, XSD, and semantic rules; see [Validation](using/validation.md) for the full
pipeline and rule list. Pass `appId` to validate the process in an application context, where its root id must be
`<appId>/<processId>`. `validate_action` compiles Groovy against the Petriflow DSL and needs Java 21 and Groovy on the
host; both are included in the Docker image.

**Input caps.** `validate_action`'s `definition` is limited to 65536 characters (`GROOVY_MAX_ACTION_CHARS`) and
`validate_process`'s `xml` to 1 MiB (1 048 576 characters). A longer input is refused before the tool runs, with an
input-validation error rather than a validation result.

**Bounded answers.** `validate_process` returns at most 200 issues, followed by one `N more issues omitted` entry. It
refuses the following as an `xml` issue (not a tool error): a document with a `DOCTYPE`, a start tag with more than 256
attributes, UTF-16/32 encoding, or a non-UTF-8-compatible `encoding=` declaration (see
[XML guard](using/validation.md#xml-guard)). Groovy nested more than 128 levels deep, or containing calls named `macro`,
`buildFromCode`, `buildFromString`, `buildFromSpec`, `GQ` or `GQL`, is reported as a compile issue and never executed.

**Validator busy.** When the Groovy validator cannot answer (queue full, a compile timed out, no daemon available), the
call returns an MCP error result (`isError: true`) with the text `validator busy/unavailable, retry later`, not a
`valid: false` verdict. Retry after a short pause. Limits inside a process (too many actions, an action that is too long)
are different: they come back as `action-validation` error issues, see [Validation](using/validation.md#limits).

## Application packaging

| Tool | Inputs | Returns |
|---|---|---|
| `generate_app_manifest` | `appId`, `name`, `version`, `processes` (optional `description`, `author`, `title`) | A cloud NAE `manifest.xml` as XML text |

`processes` lists ids in the form `<appId>/<processId>`; every prefix must match `appId`, and each id must match the
root `<id>` inside the packaged process XML. `title` defaults to `name`; optional fields are omitted when empty. The
generated manifest omits the optional NAE `imports`, `dependencies`, `assets`, and `app_meta` fields. To build the
complete application ZIP, use the [packaging endpoints](operations/application-packaging.md).

## Calling conventions

- Versions are matched against the active catalog; an unknown version fails the call rather than falling back.
- `latest` resolves to the latest **stable** release, so prereleases never become the default.
- Tools are read-only and idempotent; none of them writes to storage or changes server state.
- Output is structured MCP content, so clients can render tables instead of raw text.

## Disabling tools

Administrators can remove tools at startup with `PETRIFLOW_DISABLED_TOOLS`, for example to expose a read-only subset to
clients, or to drop `validate_action` where Groovy is unavailable. If a tool you expect is missing, the server may have
it disabled. See [Configuration](getting-started/configuration.md#disabling-features).

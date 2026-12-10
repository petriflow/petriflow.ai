# Validation

Two validators answer different questions: `validate_process` checks a process document, `validate_action` checks
Groovy action code. Both return the same shape — a boolean and a list of issues.

## Process validation

`validate_process(version, xml, appId?)` runs three stages in order. It returns immediately if the XML is not well-formed;
otherwise it runs XSD validation and then the semantic rules, even when XSD errors are found:

1. **Well-formedness** — the XML parses. Issues carry `rule: "xml"`.
2. **XSD** — the document matches the Petriflow schema for that version, validated with `libxmljs5`. Issues carry
   `rule: "xsd"`.
3. **Semantic rules** — the checks below run against the parsed document. Issues carry the rule name.

```json
{
  "valid": false,
  "issues": [
    {
      "rule": "xsd",
      "severity": "error",
      "message": "Element 'place': This element is not expected.",
      "path": "/process/transition[2]/place",
      "line": 27,
      "column": 9
    }
  ]
}
```

`path`, `line`, and `column` are best-effort locations. Treat them as hints, not a parser contract.

At most **200 issues** are returned. When there are more, the list ends with one entry (`rule: "validation"`) that says
`N more issues omitted`; its severity is `error` when an omitted issue was an error. `valid` is decided from all issues
before the cap, so it stays `false`. Fix the reported ones and validate again.

### XML guard

Before the parser sees an uploaded document, a linear scan refuses input that is cheap to send and expensive to parse
(libxml2 takes quadratic time for a start tag with many attributes, and it parses synchronously, so one such document would
freeze the server). The refusal is an ordinary error issue with `rule: "xml"` and a message starting `XML was rejected:`:

| Refused | Message (shape) |
|---|---|
| A start tag with more than **256 attributes** (namespace declarations count) | `An element near line N has more than 256 attributes; the limit is 256 per element` |
| Any `<!DOCTYPE` declaration (no Petriflow document has one; it also removes entity and DTD attribute-default tricks) | `DOCTYPE declarations are not allowed in Petriflow XML` |
| An `encoding=` declaration that is not UTF-8 compatible (UTF-8, ASCII, Latin-1, ISO-8859-x and Windows-125x are accepted), and, for uploaded files, UTF-16/UTF-32 bytes (they would hide `<` from the scan) | `The XML encoding "…" is not supported; use UTF-8` |

The message never echoes the input (apart from a clipped encoding name). The same guard runs on every XML that
[application packaging](operations/application-packaging.md) parses, where it is a `400`. Entities are never substituted, DTDs are never loaded and the parser never touches the
network (explicit parse options for the instance and the schema).

### Semantic rules

| Rule | Checks |
|---|---|
| `valid-version` | The document version is a valid semantic version |
| `unique-ids` | Transition and place ids are unique |
| `valid-identifiers` | Element and action ids are Java-style identifiers and not reserved words |
| `valid-process-identifier` | The root process id is a plain identifier, or `<appId>/<processId>` when validated for an application |
| `unique-action-ids` | Every action has a unique `id` |
| `arc-direction` | No arc connects two transitions or two places |
| `arc-connectivity` | Every arc references an existing transition and place |
| `place-tokens` | Place tokens are a non-negative integer |
| `action-validation` | Actions and custom functions compile against the DSL, and field/transition references resolve |

`valid-process-identifier` checks the root `<document>/<id>`. Without an application context, a plain id such as
`invoice` passes, and a scoped id such as `Objednavky/user_ASK` must still be well-formed. When `validate_process` is
called with `appId`, the id must be scoped to that exact application; packaging enables this context when
`validate=true`.

Accepted ids start with a letter or digit and contain only letters, digits, dots, underscores, or hyphens. This is
narrower than a Java identifier: leading `_` or `$` and non-ASCII characters are rejected.

`action-validation` is asynchronous: it drives a pool of persistent Groovy subprocesses, so it is the slowest stage and the
only one that needs an external runtime. It is also where the [limits](#limits) below apply. The other rules are pure DOM checks.

### Disabling rules

`PETRIFLOW_DISABLED_RULES=action-validation` skips Groovy compilation, which is the usual choice when the host has no
JVM. Unknown rule names are warned about and ignored. XML parsing and XSD validation are not feature-flagged and always
run.

## Action validation

`validate_action(definition)` compiles a Groovy action or function body against the Petriflow DSL and reports compile
errors with line and column positions. It needs **Java 21** and **Groovy 5.0.5** on `PATH` — both ship in the Docker
image. Outside the image, a missing runtime makes the validators answer "validator busy/unavailable" and the server
reports not ready on `/ready`.

Use it for the body of a `<function>` or an action `definition`, not for the enclosing XML.

### Safety

Action code is only compiled, never run, but the Groovy compiler itself can run code that an annotation names. The
validator therefore rejects **every annotation** with `Annotations are not allowed in Petriflow actions: @Name`
(only the wrapper's own `@CompileStatic(extensions=["DynamicTypeCheckingExtension"])` is exempt, and only when it matches
exactly). It also rejects calls named `macro`, `buildFromCode`, `buildFromString`, `buildFromSpec`, `GQ` and `GQL`
(`Calling X is not allowed in Petriflow actions`): the Groovy macro, AST-builder and GINQ transformations are picked up by
those names and re-run code at compile time. This is deliberately broad: a method called `macro(...)` on any receiver is
refused (a property named `macro` is fine). Petriflow actions do not need any of this. Behind these guards, the JVMs run
with the Grape dependency downloader switched off, a heap cap, a stack cap and a metaspace cap, at lower priority, and
with an environment that holds none of the server's secrets. Details are in `src/groovy/README.md`.

Code **nested more than 128 levels** (brackets, blocks, generic types or `"${…}"` templates) is refused before compilation
as an ordinary error issue (`… is nested more than 128 levels deep`), in `validate_action`, process actions and
functions alike: the Groovy parser's recursion would otherwise cost far more than the character limits suggest.

### Limits

The server is built to be called by anonymous clients, so validation is bounded. Limits are configurable (see
[Configuration](getting-started/configuration.md#groovy-action-validation)):

| Limit | Default | What you see |
|---|---|---|
| Characters in one action or function (`GROOVY_MAX_ACTION_CHARS`) | 65536 | `validate_action`: an MCP input-validation error for a longer `definition`. In a process: an error issue naming the limit; that action is not compiled. |
| Actions plus functions in one process (`GROOVY_MAX_ACTIONS_PER_DOCUMENT`) | 500 | One error issue; nothing in the document is compiled |
| Groovy characters per request (`GROOVY_MAX_REQUEST_CHARS`) | 1 MiB | An error issue for the item that would exceed it; applies per document and across a packaging request or batch. Every compile is charged its own characters **plus those of the process functions it is compiled with** (see below) |
| Issues returned by `validate_process` | 200 (fixed) | The first 200, then `N more issues omitted` |
| Attributes per XML element | 256 (fixed) | An `xml` error issue, see [XML guard](#xml-guard) |
| Nesting depth of Groovy code | 128 (fixed) | An error issue naming the action or function |
| `xml` input of `validate_process` | 1 MiB (fixed) | An MCP input-validation error |
| One compile (`GROOVY_JOB_TIMEOUT_MS`) | 10 s | "validator busy/unavailable"; the stuck daemon is killed and replaced |
| Queued compiles (`GROOVY_MAX_QUEUE`) | 100 | "validator busy/unavailable" |

These limits are reported as **validation issues** in processes (the result is `valid: false`), so a very large process is
refused with a clear message rather than slowing the server down. Daemons are a pool (`GROOVY_POOL_SIZE`, default 2); a
timeout restarts only the daemon that timed out, and only the job that was **running** on it fails: jobs waiting behind
it are moved (once) to another daemon.

**Which functions are compiled with an action.** An action can call the process's `<function>` definitions as bare
functions, so each action is compiled together with the functions it can reach: those whose name appears in the action,
and, transitively, those whose name appears in the body of a reached function (in document order). Functions the action
does not mention are not compiled with it (they cannot change whether it compiles), which keeps a process with many large
functions and many actions from multiplying the compile cost. The characters of the reached functions count against the
budget each time, and the budget message says how many of them are functions. A function called only through a computed
name (`this."$name"()`) is not injected. Every function body is also compiled on its own.

### "Validator busy/unavailable"

When the validator cannot answer at all — the queue is full, a compile timed out, or no daemon is available — the MCP
tools return an **error result** (`isError: true`) with the text `validator busy/unavailable, retry later`, and packaging
with `validate=true` answers `503` with a `Retry-After` header. This is never a verdict: the document was not judged
invalid. Retry after a short pause. If it persists, see [Troubleshooting](using/troubleshooting.md).

## Reading the results

- `valid: true` with an empty `issues` list means the document passed every enabled stage.
- `valid: true` with warnings is possible: warnings never invalidate a document.
- `valid: false` means at least one error was reported; fix errors before warnings.
- Issues from one rule do not suppress another's, so a single response can mix XSD and semantic findings.

Validation is stateless. The server keeps no per-document state between calls, and repeated calls with the same input
return the same result.

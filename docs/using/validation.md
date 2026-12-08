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

`action-validation` is asynchronous: it drives a persistent Groovy subprocess, so it is the slowest stage and the only
one that needs an external runtime. The other rules are pure DOM checks.

### Disabling rules

`PETRIFLOW_DISABLED_RULES=action-validation` skips Groovy compilation, which is the usual choice when the host has no
JVM. Unknown rule names are warned about and ignored. XML parsing and XSD validation are not feature-flagged and always
run.

## Action validation

`validate_action(definition)` compiles a Groovy action or function body against the Petriflow DSL and reports compile
errors with line and column positions. It needs **Java 21** and **Groovy 5.0.5** on `PATH` — both ship in the Docker
image. Outside the image, a missing runtime surfaces as a tool error, not a validation issue.

Use it for the body of a `<function>` or an action `definition`, not for the enclosing XML.

Action code is only compiled, never run, but the Groovy compiler itself can run code that an annotation names. The
validator therefore rejects **every annotation** with `Annotations are not allowed in Petriflow actions: @Name`.
Petriflow actions do not need them. A request the daemon does not answer within 30 seconds fails and the daemon is
restarted; when more than 100 requests are already waiting, new ones are refused with a "busy" error.

## Reading the results

- `valid: true` with an empty `issues` list means the document passed every enabled stage.
- `valid: true` with warnings is possible: warnings never invalidate a document.
- `valid: false` means at least one error was reported; fix errors before warnings.
- Issues from one rule do not suppress another's, so a single response can mix XSD and semantic findings.

Validation is stateless. The server keeps no per-document state between calls, and repeated calls with the same input
return the same result.

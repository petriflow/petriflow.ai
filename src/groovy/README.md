# Groovy Action Validation

This directory contains the Groovy side of the `validate_action` MCP tool. It
validates a single Petriflow action (a Groovy code snippet) by compiling it —
**compile-only, never executed** — against the Petriflow DSL. Compiling can run code, so annotations are rejected
(see [Annotations are rejected](#annotations-are-rejected)).

## Overview

Petriflow actions are Groovy code embedded in process XML as
`<action id="..."><![CDATA[ ... ]]></action>`. They use:

- **Field/transition references** — `c_active: f.c_active;` (a labeled statement
  declaring a local variable bound to a field) and `transition: t.transitionId;`.
- **DSL methods** — `change`, `changeCaseProperty`, `make`, `findCases`, etc.,
  which live on the NAE `ActionDelegate` class.
- **Custom functions** — process-specific functions defined in `<function>`
  elements and injected into the delegate at runtime.

Because Groovy runs on the JVM, validation happens in a **pool of persistent Groovy
daemons** spawned by the Node server, avoiding per-call JVM startup cost (see
[Daemon pool and limits](#daemon-pool-and-limits)). The stripped `ActionDelegate` is compiled once when a daemon
starts, so each request compiles only its own wrapper.

## Files

| File | Role |
|---|---|
| `Validator.groovy` | The daemon. Reads newline-delimited JSON on stdin, compiles each action, writes one JSON result per request to stdout. |
| `lib/ActionDelegate.groovy` | **Generated.** A stripped `ActionDelegate` exposing the full DSL method surface (signatures only) plus stub domain types. No Spring/NAE runtime dependencies. |
| `lib/DynamicTypeCheckingExtension.groovy` | A `TypeCheckingExtension` that relaxes static checking for the dynamic parts of the DSL while keeping DSL method names strict. |
| `tools/generate-delegate.groovy` | Regenerates `lib/ActionDelegate.groovy` from the pinned NAE source, or from a local NAE checkout. |

## How validation works

### 1. Field-reference normalization (Node side)

The Node service (`src/ts/services/validation/action-validation.service.ts`) rewrites
Petriflow field/transition references into typed local declarations before
sending the code to the daemon:

```groovy
c_active: f.c_active;              ->  Field c_active = null
transition: t.transitionId;        ->  Transition transition = null
```

The comma-separated multi-reference form is handled too:

```groovy
condition: f.conditionId,          ->  Field condition = null
text: f.textId,                    ->  Field text = null
transition: t.transitionId;        ->  Transition transition = null
```

This is done with a regex because the format is strict, and because `f`/`t` are
used *only* for Petriflow references (they never appear in the compiled Groovy).

### 2. NAE type-reference normalization (Groovy side)

The stripped delegate keeps its stub domain types in the default package, while
action code may reference them by their full NAE name:

```groovy
new com.netgrif.application.engine.objects.workflow.domain.menu.MenuItemBody(...)
```

`Validator.groovy` rewrites such `com.netgrif.application.engine…` references to
the stub simple name (`MenuItemBody`) when the delegate declares that class.
Only NAE types that have a stub are rewritten, so an unknown NAE class still
fails with `unable to resolve class`. Line numbers are preserved; columns on a
rewritten line shift with the shorter name.

### 3. Static compilation (Groovy side)

The daemon wraps the normalized code in a statically-compiled class that extends
the stripped `ActionDelegate`:

```groovy
@CompileStatic(extensions = [DynamicTypeCheckingExtension])
class ActionScript extends ActionDelegate {
    void run() {
        // normalized action code
    }
}
```

Compiling to `Phases.CLASS_GENERATION` gives two things for free:

- **Syntax errors** are caught by the parser.
- **Undefined DSL methods** (typos like `chage` instead of `change`) are caught
  by static type checking, because the method must resolve against
  `ActionDelegate`.

### Annotations are rejected

The Groovy compiler runs code while it compiles: an annotation such as `@groovy.transform.ASTTest` or `@Grab` names an
AST transformation that executes inside the compiler, before any compile error is reported. "Compile-only" is therefore
not enough to make untrusted action text safe. Before compiling, the daemon only **parses** the wrapped source
(`SourceUnit.parse()` and `convert()` build the AST and run no transformation) and walks it: every annotation is
reported as `Annotations are not allowed in Petriflow actions: @Name`, except the `@CompileStatic` that the wrapper
puts on `ActionScript` (and only when its members are exactly `extensions = ["DynamicTypeCheckingExtension"]`, so a class
the user declares as `ActionScript` cannot borrow the exemption). The walk covers classes, methods, fields, local variables, closure, `for` and method
parameters, anonymous inner classes, and annotated imports, so breaking out of the wrapper's `run()` method with
`}` does not help. The same walk rejects calls named `macro`, `buildFromCode`, `buildFromString`, `buildFromSpec`, `GQ` and
`GQL` (`Calling macro is not allowed in Petriflow actions`): the groovy-macro, groovy-astbuilder and groovy-ginq global
transformations re-extract and re-parse source text at compile time, which the annotation walk does not see. The
compiler runs only when nothing was rejected.

The Node side refuses, before dispatch, code nested more than 128 levels deep (brackets, blocks, generic type arguments,
`"${"` templates) as an ordinary error issue: such input costs the parser 8 to 15 s and then an `OutOfMemoryError` that
kills the daemon (`src/ts/services/validation/groovy-nesting.ts`).

`test/services/action-validation.groovy.guard.test.ts` adds the `macro`/AstBuilder/GQ calls (including the non-BMP
crash case), the exact-wrapper rule, annotations on catch parameters and casts, and hostile function names and bodies
sent through `validateWithFunctions`/`validateFunction` (the `methodFromClosure` string surgery).

`test/services/action-validation.groovy.test.ts` starts the real daemon and proves, with a payload that writes a file,
that none of these routes executes code. `test/services/action-validation.groovy.corpus.test.ts` is the regression
corpus: `@Grab`/`@GrabResolver`/`@GrabConfig`/`@GrabExclude`, `@TypeChecked`/`@CompileStatic` with `extensions=`,
`@BaseScript`, `@Field`, annotated (static, star) imports, the fully qualified name, a short name after
`import groovy.transform.*`, an aliased import, annotations after comments, `macro` calls and static-import tricks,
plus a seeded (fixed seed) mutation fuzz of 200 sources that must write no proof file, be refused by the guard, and
leave the daemon answering. Text that only *mentions* an annotation inside a string or comment is valid and compiles.
Re-run the corpus on every Groovy version bump (the Groovy version and its SHA-256 are pinned in the `Dockerfile`).
Groovy 5 does not decode `\u` escapes outside string literals, so an escaped `@` is a syntax error, not an annotation.

Two more barriers sit behind the guard:

- The daemon runs with `-Dgroovy.grape.enable=false` (always appended, whatever `GROOVY_JAVA_OPTS` says). With Grape
  off, `@Grab` is a silent no-op: it resolves nothing and downloads nothing. `action-validation.hardening.test.ts` shows
  that with Grape on the same script tries to resolve and fails.
- The daemon gets a minimal environment (`PATH`, `HOME`, `JAVA_HOME`, `GROOVY_HOME`, `LANG`, `LC_ALL`, `TMPDIR`,
  `JAVA_OPTS`), so a bypass would not find the server's secrets (for example `VALKEY_PASSWORD`) in its environment.

### 4. Dynamic type-checking extension

The DSL is dynamically typed: `field.value` is `Object` and is indexed
(`value[0]`), iterated (`value.collect { ... }`), and passed around freely.
Plain `@CompileStatic` would reject these as false positives.

`DynamicTypeCheckingExtension` relaxes checking for everything that is **not**
the `ActionDelegate`/`ActionScript` itself:

- `handleMissingMethod` — allows method calls on `Object` and stub domain types
  (returns a synthetic `Object`-returning method). On the delegate, an unknown
  name is still reported, and a known DSL method is accepted only when the
  argument count matches an overload and any mismatch comes from dynamically
  typed arguments (for example `assignTask(findTask { ... })`). Wrong arity or
  concrete type mismatches such as `assignTask()` or `assignTask(42)` stay errors.
- `handleUnresolvedProperty` — allows property access on `Object` and stub types
  (typed as `Object`), but not on the delegate.
- `onMethodSelection` — drops the direct-call target for synthetic methods so
  code generation emits a dynamic dispatch instead of a static call to a
  non-existent method.

The stub domain types (`Field`, `Case`, `Task`, …) carry the commonly-accessed
properties (`value`, `stringId`, `importId`, …) and a `getAt` method so that
`field.value[0]` type-checks.

## Daemon pool and limits

`src/ts/services/validation/action-validation.service.ts` runs `GROOVY_POOL_SIZE` (default 2) daemons, each roughly 250-400 MB
of RSS, so size the container for them.

- **Start**: lazily, on the first job bound to a daemon (`warmUp()` starts all of them and compiles one trivial action on
  each; the server should call it at startup, before reporting ready). The command is `nice -n 10 groovy Validator.groovy` (priority
  below the Node event loop; if `nice` is missing, plain `groovy`). JVM options come from `GROOVY_JAVA_OPTS`, default
  `-Xmx256m -Xss512k -XX:MaxMetaspaceSize=192m -XX:+ExitOnOutOfMemoryError -XX:-UsePerfData`, plus the Grape flag above.
- **Dispatch**: each job goes to the least-loaded daemon (ties prefer one that is already running); every daemon handles
  one job at a time, FIFO.
- **Timeout**: a daemon that does not answer a job within `GROOVY_JOB_TIMEOUT_MS` gets `SIGTERM` and, if it is still
  alive after 2 s, `SIGKILL`. Only that daemon restarts, and only the job that was **running** on it fails. Jobs waiting
  behind it move to the least-loaded slot (the replacement of the dying slot included); a job is moved at most once
  (`MAX_REQUEUES = 1`), so a job displaced a second time gets the 503 and no loop is possible. Aborting a moved job still works.
- **Queue and fairness**: at most `GROOVY_MAX_QUEUE` jobs (waiting + running, all daemons). Jobs from the `package`
  source (application packaging) may use at most `maxQueue - max(1, 20% of maxQueue)` of them, so interactive `mcp` calls
  keep capacity. Over a cap the job is refused at once.
- **Cancellation**: `validate*(..., {signal})`. A job still waiting when the signal aborts is removed from its queue and
  rejected with a `DOMException` named `AbortError` (`isAbortError()` in `validation-errors.ts`); an already aborted
  signal is rejected without queueing. A running job is not interrupted and keeps its daemon.
- **Failures**: busy, timeout, daemon exit/crash, invalid daemon output, and "cannot start" are all
  `ValidationUnavailableError` (HTTP 503 / MCP tool error). Compile errors in the user's code are ordinary results.
  A daemon that crashes or times out is replaced in the background.
- **Restarts**: a daemon that was ready and dies is replaced at once. A slot that fails to start (start timeout, `error`
  event, early exit, a synchronous `spawn` failure) counts a failure and is restarted in the background after
  `min(1 s · 2^(failures−1), 30 s)` (log `groovy.daemon.restart_scheduled`; the timer is unref'd); a request that arrives
  sooner starts it at once and cancels the timer. New requests prefer a slot that is not failing.
- **Health**: `health()` returns `{ready, daemons, healthyDaemons, queueLength}`. `ready` is
  `healthyDaemons ≥ 1 || some slot has fewer than three consecutive failed starts`, so it is false only when no daemon runs
  and every slot failed three starts in a row; the retries continue (capped at 30 s) and the pool turns ready by itself when
  one start succeeds. One bad slot beside a healthy one never makes the pool unready. If `warmUp()` ends with no healthy
  daemon, every slot is raised to three failures (not ready at once).
- **Close**: `close()` is final: later requests reject ("closed"), `warmUp()` returns at once, nothing is started and the
  backoff timers are cleared.
- **Input budgets** (`src/ts/services/validation/rules/action-validation.rule.ts`, before the daemon): an action or function longer
  than `GROOVY_MAX_ACTION_CHARS`, a document with more than `GROOVY_MAX_ACTIONS_PER_DOCUMENT` actions and functions, or
  characters beyond `GROOVY_MAX_REQUEST_CHARS` (per document, and per request through a shared `GroovyBudget`) become
  error issues naming the limit; the daemon is not called for the offending item. Each action is compiled with only the
  process functions it can reach (an identifier of a function appears in the action or, transitively, in the body of a
  reached function; document order is kept), and every compile is charged `action chars + chars of the injected functions`
  against both budgets (the per-action limit applies to the action body only); the budget message says how many of the
  characters are functions. Charging all functions per action would reject legitimate large processes, and an unreferenced
  function cannot change whether an action compiles. A function called only through a computed name (`this."$name"()`) is
  not injected. One daemon request per document (a protocol change) was not done: it would shift the line numbers. The MCP
  tools also cap their input (`definition` at `GROOVY_MAX_ACTION_CHARS`, `xml` at 1 MiB).

## Regenerating the stripped delegate

`lib/ActionDelegate.groovy` is generated from the original NAE `ActionDelegate`,
which is **not** part of this project. The generator downloads it from the NAE
repository at the ref pinned in `NAE_REF`:

```bash
# Pinned ref (NAE_REPO / NAE_REF / NAE_PATH in the script)
groovy src/groovy/tools/generate-delegate.groovy

# Another ref, or a different path inside that ref
groovy src/groovy/tools/generate-delegate.groovy --ref master --path src/main/groovy/com/netgrif/application/engine/petrinet/domain/dataset/logic/action/ActionDelegate.groovy

# Local NAE checkout (wins over the download)
groovy src/groovy/tools/generate-delegate.groovy --source /path/to/application-engine/src/main/groovy/com/netgrif/application/engine/petrinet/domain/dataset/logic/action/ActionDelegate.groovy

# Fail instead of writing when the checked-in file is out of date
groovy src/groovy/tools/generate-delegate.groovy --check
```

Other flags: `--out <file>` (defaults to `src/groovy/lib/ActionDelegate.groovy`)
and `--help`. The generated header records the source ref, path, and SHA-256, so
the checked-in artifact can be traced back to an exact NAE revision.

To move to a newer NAE, change `NAE_REF` and `NAE_PATH` together, regenerate, run
`--check`, review the diff, and commit the script constants with the generated
file. `--check` needs network and Groovy, so it is not part of the build; the
generated file stays checked in and the build never downloads NAE.

The generator:

- Extracts every public method signature (name, parameters, return type) from the
  original, replacing bodies with `null`.
- Replaces default parameter values with `null` (so `change(field)` still matches
  `change(Field, Case = null, Optional = null)`).
- Emits stub types for every NAE domain class referenced by the signatures or by
  the delegate's context fields, including generic arguments such as
  `Optional<Task>` and `List<EventOutcome>`. Stubs are empty: the generated class
  is only used for compilation, so no implementation is copied.
- Gives every stub an explicit no-arg and `Object... args` constructor. Valid
  actions pass dynamically typed values (for example the result of `i18n(...)`)
  into NAE constructors, so an exact constructor signature would reject correct
  code under `@CompileStatic`.
- Emits typed result classes for the DSL chains (`change(...).value { ... }`,
  `changeCaseProperty(...).about { ... }`, `make(...).on(...).when { ... }`, …).
- Emits the delegate's non-static fields — the DSL context (`useCase`, `task`,
  `params`, …) and the injected NAE services action code can reference (`async`,
  `workflowService`, `userService`, …) — plus the closure-valued fields
  (`visible`, `editable`, `transitions`, …).
- Adds imports for JDK types the NAE signatures use unqualified and Groovy does
  not import by default (`java.time.*`, `java.util.stream.Stream`).

## Protocol

The daemon speaks newline-delimited JSON over stdio.

Three request shapes are accepted:

**Validate an action (standalone):**

```json
{"source": "Field c_active = null\nchange c_active value { true }"}
```

**Validate an action with injected process functions:**

```json
{"source": "Field h = null\nlog_entry(h, \"hi\")",
 "functions": [{"name": "log_entry", "body": "{ def a, def b -> change a value { b } }"}]}
```

**Validate a standalone function body (a Groovy closure):**

```json
{"function": "{ def u -> u.fullName }"}
```

Response (stdout):

```json
{"ok": true}
```

or

```json
{"ok": false, "issues": [{"rule": "compile", "severity": "error", "line": 2, "column": 1, "message": "..."}]}
```

Before it reads its first request the daemon prints `{"ready":true}` (its delegate is compiled by then). The Node side
starts the job timeout only after that line, so a cold start never counts against a job.

Line/column numbers are reported relative to the original action/function source
(the wrapper preamble is subtracted). The daemon never exits because of a bad request:
any `Throwable` while compiling (for example a `StackOverflowError` on a deeply nested
expression) becomes an error issue. The Node side additionally kills and replaces a daemon that
does not answer within `GROOVY_JOB_TIMEOUT_MS` (default 10 s). An `OutOfMemoryError` is not caught: the JVM runs
with `-XX:+ExitOnOutOfMemoryError` and exits (it prints `Terminating due to java.lang.OutOfMemoryError` on stdout, which
the Node side treats as a lost daemon).

### Function injection

Process `<function>` bodies are Groovy closures (`{ def a, def b -> ... }`). To
make them resolvable under `@CompileStatic`, the daemon rewrites each closure
header into a method signature (`def <name>(def a, def b) { ... }`) before
compiling. The closure parameter names are preserved; parameter *types* are
`def` (dynamically typed), matching NAE's dynamic dispatch.

## Known limitations

- **Custom delegate methods** — methods added by a customized `ActionDelegate`
  (e.g. `usersWithRole`, `assignTask` from a custom `CustomActionDelegate`) are
  neither base DSL methods nor process `<function>`s, so they are reported as
  undefined. This is inherent to validating without the deployment's full
  classpath.
- **Dynamic property access inside functions** — function bodies with `def`
  parameters access properties dynamically (e.g. `u.fullName`); these are allowed
  (typed `Object`), so typos in those properties are not caught. DSL method-name
  typos are still caught.
- **Field existence** — `validate_action` (standalone) does not check field
  existence; the `action-validation` rule does (it has the process's `<data>` and
  `<transition>` declarations).
- **Closure-shared variables** — reusing a `def` variable inside a closure for
  values of different types (for example `def c = findCase { ... }` followed by
  `c.getFieldValue(...)`) can still produce Groovy's "closure shared variable"
  error. That diagnostic comes from `@CompileStatic`'s variable analysis rather
  than from method resolution, so the extension cannot relax it.
- **Properties missing from stubs (Groovy 4 only)** — under Groovy 4, reading a
  property the stripped stubs do not declare fails with
  `Access to <Type>#<property> is forbidden` (for example
  `useCase.processIdentifier`, `userService.loggedOrSystem`,
  `field.value.path`). The runtime image ships Groovy 5.0.5, which accepts the
  same code; a local Groovy 4 environment still reports it.
- **Nesting scan** — the 128-level pre-check ignores slashy-string and `$/ /$` syntax (a regex with an unbalanced bracket
  counts one level) and treats `<` as a generic only after a word and before a type-name shape. Sequential, not nested,
  heavy input (for example thousands of anonymous classes) is not covered by it and still relies on the job timeout.
- **Multi-line functions** — `actionLineOffset` assumes one line per injected function, so a multi-line function body
  shifts the reported line of an action issue (legacy behaviour, not changed).
- **Minimal classpath not applied** — the Groovy distribution carries `groovy-macro`, `groovy-macro-library`,
  `groovy-astbuilder`, `groovy-contracts` and `groovy-ginq`. The daemon runs without them (tested by deleting the jars: ready,
  valid/invalid answers, exploits refused), which would remove the global transformations from the classpath altogether and
  make the call-name guard a second barrier. It was **not applied**: CI and the `setup-groovy` action test against the full
  distribution, so only pruning both together would keep the security tests honest, and a GQ or macro user would otherwise
  see a confusing compile error instead of the guard's message. The gain is attack surface, not size (36.8 MB to 36.5 MB).
- **Unstubbed NAE classes** — a fully-qualified reference to an NAE class that
  the stripped delegate does not declare (for example `MenuItemView`) is still
  reported as `unable to resolve class`. Extend the delegate surface by
  regenerating from a newer NAE release.

## Requirements

- A JVM (OpenJDK 21) and Groovy (5.0.x) on `PATH`. The `Dockerfile` installs both
  into the runtime image: a JRE only (`openjdk21-jre-headless`) with `JAVA_HOME=/usr/lib/jvm/default-jvm`, because the
  Groovy launcher deduces `JAVA_HOME` from `javac` and refuses to start on a JRE without the variable. `JAVA_HOME` is on the
  daemon's environment allow-list. The corpus and guard tests pass on Groovy 5.0.5 (the pin) and 5.1.0.

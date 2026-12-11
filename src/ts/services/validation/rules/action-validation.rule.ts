import type {ValidationRule, ValidationIssue} from "../validation.service";
import {findLocal, childText} from "./helpers";
import actionValidationService, {extractFieldRefs, normalizeFieldRefs, CompiledFunction} from "../action-validation.service";
import {getConfig} from "../../core/config.service";
import {GroovyBudget} from "../groovy-budget";
import {exceedsNesting, MAX_NESTING_DEPTH} from "../groovy-nesting";

/**
 * Validates every Petriflow action (and every custom `<function>`) in a process
 * by compiling its Groovy code against the Petriflow DSL.
 *
 * Because the whole process is available here, this rule also:
 *   - checks that every `f.field` / `t.transition` reference resolves to a
 *     declared `<data>` / `<transition>` element;
 *   - injects the process `<function>` definitions an action can reach (by name, transitively), so bare (non-DSL)
 *     calls resolve;
 *   - validates the `<function>` bodies themselves.
 *
 * This is the "semantic rule" counterpart to the standalone `validate_action`
 * tool. It runs asynchronously (the Groovy daemon is a JVM subprocess).
 *
 * Input budgets (`GROOVY_MAX_*`) are checked here, before the daemon: an action or
 * function that is too large or nested too deeply, a document with too many of them,
 * or a request that has spent its character budget becomes an ordinary error issue
 * and the daemon is not called for it. The functions injected into an action are
 * compiled with it every time, so their characters are charged per action. Daemon busy/timeout/abort errors are not caught: they propagate.
 */
export const actionValidationRule: ValidationRule = {
  name: "action-validation",
  description: "Compile every action and custom function against the Petriflow DSL, and verify field/transition references.",

  async validate(doc, ctx) {
    const issues: ValidationIssue[] = [];
    const limits = getConfig().groovy;
    const compileOptions = {source: ctx.source, signal: ctx.signal};

    // --- Gather process context ---
    const fieldIds = new Set(
      [...findLocal(doc, "data")].map((d: any) => childText(d, "id")).filter(Boolean)
    );
    const transitionIds = new Set(
      [...findLocal(doc, "transition")].map((t: any) => childText(t, "id")).filter(Boolean)
    );

    const functionNodes: any[] = [...findLocal(doc, "function")];
    const actionNodes: any[] = [...findLocal(doc, "action")];

    if (ctx.stats) {
      ctx.stats.actions = actionNodes.length;
      ctx.stats.functions = functionNodes.length;
    }
    const total = actionNodes.length + functionNodes.length;
    if (total > limits.maxActionsPerDocument) {
      issues.push({
        rule: this.name,
        severity: "error",
        message: `The process has ${total} actions and functions; the limit is ${limits.maxActionsPerDocument} per document (GROOVY_MAX_ACTIONS_PER_DOCUMENT). None of them was compiled.`,
      });
      return issues;
    }

    // Every compiled character is paid for once, from this document's budget and from the request's shared one.
    const documentBudget = new GroovyBudget(limits.maxRequestChars);
    /** `body` is the code itself; `injected` is what else is compiled with it (the functions an action can call). */
    const admit = (what: string, path: string, body: string, injected = 0): boolean => {
      const chars = body.length + injected;
      let reason: string | undefined;
      if (body.length > limits.maxActionChars) {
        reason = `is too large: ${body.length} characters, the limit is ${limits.maxActionChars} (GROOVY_MAX_ACTION_CHARS)`;
      } else if (exceedsNesting(body)) {
        reason = `is nested more than ${MAX_NESTING_DEPTH} levels deep (brackets, blocks, generic types or string templates)`;
      } else {
        for (const budget of [documentBudget, ctx.budget]) {
          if (budget && !budget.tryConsume(chars)) {
            reason = `would exceed the Groovy budget of ${budget.maxChars} characters per request (GROOVY_MAX_REQUEST_CHARS): ${budget.used} already used, ${chars} more needed${injected ? ` (${injected} of them are the functions compiled with it)` : ""}`;
            break;
          }
        }
      }
      if (reason) issues.push({rule: this.name, severity: "error", message: `${what} ${reason}. It was not compiled.`, path});
      return reason === undefined;
    };

    const functions: CompiledFunction[] = [];
    const compilableFunctions = new Set<any>();
    for (const fn of functionNodes) {
      const name = fn.attr("name")?.value()?.trim();
      const body = fn.text()?.trim();
      if (!name || !body) continue;
      if (!admit(`Function "${name}"`, `<function name="${name}">`, body)) continue;
      functions.push({name, body});
      compilableFunctions.add(fn);
    }

    // Which functions each function calls, by name; an action then gets the closure of what its own code mentions.
    const functionNames = new Set(functions.map(fn => fn.name));
    const calls = new Map(functions.map(fn => [fn.name, mentioned(fn.body, functionNames)]));
    const reachable = (body: string): CompiledFunction[] => {
      const wanted = new Set<string>();
      const todo = [...mentioned(body, functionNames)];
      for (let name = todo.pop(); name !== undefined; name = todo.pop()) {
        if (wanted.has(name)) continue;
        wanted.add(name);
        todo.push(...calls.get(name)!);
      }
      return functions.filter(fn => wanted.has(fn.name));
    };

    // --- Validate each action ---
    for (const action of actionNodes) {
      const id = action.attr("id")?.value()?.trim() ?? "";
      const path = `<action id="${id}">`;
      const body = action.text() ?? "";
      const injected = body.length <= limits.maxActionChars ? reachable(body) : [];
      if (!admit(`Action ${id ? `"${id}"` : ""}`.trimEnd(), path, body, injected.reduce((sum, fn) => sum + fn.body.length, 0))) continue;

      // 1. Field/transition existence check (Node side).
      for (const ref of extractFieldRefs(body)) {
        const declared = ref.kind === "f" ? fieldIds : transitionIds;
        if (!declared.has(ref.id)) {
          issues.push({
            rule: this.name,
            severity: "error",
            message: `Unknown ${ref.kind === "f" ? "field" : "transition"} "${ref.id}" referenced in action ${id ? `"${id}"` : ""}. No <${ref.kind === "f" ? "data" : "transition"}> with this id exists in the process.`,
            path
          });
        }
      }

      // 2. Compile the action with injected functions.
      const normalized = normalizeFieldRefs(body);
      const result = await actionValidationService.validateWithFunctions(normalized, injected, compileOptions);

      for (const issue of result.issues) {
        issues.push({
          rule: this.name,
          severity: issue.severity,
          message: `Action ${id ? `"${id}"` : ""} does not compile: ${issue.message}`,
          path,
          line: issue.line,
          column: issue.column
        });
      }
    }

    // --- Validate each function body in isolation ---
    for (let i = 0; i < functionNodes.length; i++) {
      const fn = functionNodes[i];
      const name = fn.attr("name")?.value()?.trim() ?? i.toString();
      const body = fn.text()?.trim();
      if (!body || !compilableFunctions.has(fn)) {
        continue;
      }

      const result = await actionValidationService.validateFunction(body, compileOptions);
      for (const issue of result.issues) {
        issues.push({
          rule: this.name,
          severity: issue.severity,
          message: `Function "${name}" does not compile: ${issue.message}`,
          path: `<function name="${name}">`,
          line: issue.line,
          column: issue.column
        });
      }
    }

    // --- Warn about unused functions (best practice) ---
    const allActionBodies = actionNodes.map((a: any) => a.text() ?? "").join("\n");
    for (const fn of functions) {
      // Bare call detection: look for `fnName(` that is not a property access
      // (`x.fnName(`) and not already part of a longer identifier.
      const re = new RegExp(`(?<![\\w.])${escapeRegExp(fn.name)}\\s*\\(`);
      if (!re.test(allActionBodies)) {
        issues.push({
          rule: this.name,
          severity: "warning",
          message: `Function "${fn.name}" is defined but never called from any action.`,
          path: `<function name="${fn.name}">`
        });
      }
    }

    return issues;
  }
};

/** The names from `names` that occur as identifiers in `code` (a superset of the ones it calls: that is safe). */
function mentioned(code: string, names: Set<string>): string[] {
  return [...new Set(code.match(/[A-Za-z_$][\w$]*/g))].filter(token => names.has(token));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

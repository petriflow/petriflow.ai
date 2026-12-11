import {parseXml} from "libxmljs5";
import petriflowDataService from "../petriflow/petriflow-data.service";
import type {Span} from "@opentelemetry/api";
import {getLogger} from "../core/logger.service";
import {withSpan} from "../../telemetry/tracing";
import {recordValidation} from "../../telemetry/metrics";
import {getSingleton} from "../core/singleton-registry.service";
import type {GroovyBudget} from "./groovy-budget";
import {getControlPlane} from "../admin/admin-state.service";
import {yieldToEventLoop} from "../core/event-loop";
import {isAbortError, isValidationUnavailableError, maintenanceError} from "./validation-errors";
import {assertSafeXml, isXmlGuardError, PARSE_XML_OPTIONS} from "../core/xml-guard";

/**
 * Largest XML document that is validated: the same cap as the `validate_process` tool's `xml` input. Parsing and the
 * semantic rules run on the event loop, and a 5 MiB document of many small elements keeps it busy for seconds (measured:
 * about 3 s of rules alone), during which no request and no health probe is answered.
 */
export const MAX_VALIDATED_XML_BYTES = 1_048_576;

/** A response with thousands of issues (15k seen for one large document) is useless to a client and costs megabytes. */
const MAX_ISSUES = 200;

export type ValidationSeverity = "error" | "warning";

export interface ValidationIssue {
  /** Identifier of the rule (or "xsd") that produced this issue. */
  rule: string;
  /** Severity of the issue. */
  severity: ValidationSeverity;
  /** Human-readable description, detailed enough to locate and fix the problem. */
  message: string;
  /** Optional XPath-like location of the offending element (e.g. "document/transition[3]"). */
  path?: string;
  /** 1-based line number in the input XML, when available. */
  line?: number;
  /** 1-based column number in the input XML, when available. */
  column?: number;
}

export interface ValidationResult {
  /** True when the input is both well-formed and passes all checks. */
  valid: boolean;
  issues: ValidationIssue[];
}

/** Context passed to each rule. */
export interface ValidationContext {
  /** The resolved version that was validated against. */
  version: string;
  /** Well-formed input XML as a string. */
  xml: string;
  /** Application id when validating a process in an application context. */
  appId?: string;
  /** Which caller class the work counts against; only used for queueing decisions in the Groovy rule. */
  source?: ValidationSource;
  /** Cancels queued work when the caller disconnects. */
  signal?: AbortSignal;
  /** Groovy characters this request may still spend, shared across its documents. */
  budget?: GroovyBudget;
  /** Filled in by the action-validation rule for the `validation.completed` event. */
  stats?: {actions: number; functions: number};
}

export type ValidationSource = "mcp" | "package";

export interface ValidationOptions {
  /** Application id; enables application-scoped process id checks. */
  appId?: string;
  /** Caller class: interactive MCP call or application packaging. */
  source?: ValidationSource;
  /** Aborted when the caller goes away. */
  signal?: AbortSignal;
  /** Shared Groovy character budget of the whole request. */
  budget?: GroovyBudget;
}

/**
 * A single semantic validation rule.
 *
 * Implement `validate` to inspect the parsed DOM and return zero or more issues.
 * Rules run once the document is well-formed, even when it failed the XSD check, so
 * that one report lists every problem. They must therefore not assume a valid shape;
 * a rule that throws is reported as an issue and the remaining rules still run, except for
 * `ValidationUnavailableError` and `AbortError`, which propagate to the caller.
 */
export interface ValidationRule {
  /** Unique rule identifier, used to label produced issues. */
  name: string;
  /** Human-readable description of what this rule checks. */
  description: string;
  /**
   * Inspects the parsed DOM and returns zero or more issues.
   *
   * May return a Promise to support asynchronous checks (e.g. the Groovy action
   * compilation rules). Synchronous rules return a plain array, which the
   * service awaits transparently.
   */
  validate(doc: ReturnType<typeof parseXml>, ctx: ValidationContext): ValidationIssue[] | Promise<ValidationIssue[]>;
}

/** Keeps the first {@link MAX_ISSUES}; a last entry counts the rest. `valid` was decided before, from all issues. */
function capIssues(result: ValidationResult): ValidationResult {
  if (result.issues.length <= MAX_ISSUES) return result;
  const omitted = result.issues.slice(MAX_ISSUES);
  const hasError = omitted.some(issue => issue.severity === "error");
  return {
    valid: result.valid,
    issues: [...result.issues.slice(0, MAX_ISSUES), {
      rule: "validation",
      severity: hasError ? "error" : "warning",
      message: `${omitted.length} more issues omitted (only the first ${MAX_ISSUES} are returned). Fix these and validate again.`,
    }],
  };
}

export class ValidationService {
  private readonly _rules = new Map<string, ValidationRule>();

  /**
   * Registers a validation rule. Later registrations with the same name override
   * earlier ones.
   */
  registerRule(rule: ValidationRule): void {
    this._rules.set(rule.name, rule);
  }

  /** Registers multiple rules at once. */
  registerRules(rules: ValidationRule[]): void {
    for (const rule of rules) {
      this.registerRule(rule);
    }
  }

  /** Returns the rules currently registered, in registration order. */
  rules(): ValidationRule[] {
    return Array.from(this._rules.values());
  }

  /**
   * Validates the given XML against the Petriflow schema of the specified version
   * and runs all registered semantic rules.
   *
   * @param xml raw process XML string
   * @param version Petriflow version whose cached schema should be used
   * @param options optional validation context; `appId` enables application-scoped checks
   * @returns a result whose `valid` is false if any issue (error severity) was found
   */
  validate(xml: string, version: string, options: ValidationOptions = {}): Promise<ValidationResult> {
    // Operator maintenance (admin API): refuse before any work is done.
    if (getControlPlane().maintenance().validation) return Promise.reject(maintenanceError());
    // The tool counts characters and the upload route bytes; whoever calls, nothing bigger than this reaches the parser.
    if (Buffer.byteLength(xml, "utf8") > MAX_VALIDATED_XML_BYTES) {
      return Promise.resolve({
        valid: false,
        issues: [{rule: "xml", severity: "error", message: "The XML is larger than 1 MiB and is not validated; validate it in parts."}],
      });
    }
    return withSpan("validation.run", {source: options.source ?? "mcp", version}, (span) => this.run(xml, version, options, span));
  }

  private async run(xml: string, version: string, options: ValidationOptions, span: Span): Promise<ValidationResult> {
    const started = process.hrtime.bigint();
    const stats = {actions: 0, functions: 0};
    const completed = (result: ValidationResult): ValidationResult => {
      const count = (severity: ValidationSeverity) => result.issues.filter(i => i.severity === severity).length;
      const durationMs = Math.round(Number(process.hrtime.bigint() - started) / 1e4) / 100;
      recordValidation(options.source ?? "mcp", durationMs);
      span.setAttributes({valid: result.valid, errors: count("error"), warnings: count("warning"), ...stats});
      getLogger().info({
        event: "validation.completed",
        source: options.source ?? "mcp",
        version,
        valid: result.valid,
        errors: count("error"),
        warnings: count("warning"),
        ...stats,
        duration_ms: durationMs,
      }, "Validation completed");
      return capIssues(result);
    };
    const issues: ValidationIssue[] = [];

    // --- 1. Well-formedness ---
    let doc: ReturnType<typeof parseXml>;
    try {
      // libxml2 parses synchronously and is quadratic in the attributes of one tag: refuse such input before it runs.
      assertSafeXml(xml);
      doc = parseXml(xml, PARSE_XML_OPTIONS);
    } catch (err) {
      const e = err as {message?: string; line?: number; column?: number};
      issues.push({
        rule: "xml",
        severity: "error",
        message: isXmlGuardError(err) ? `XML was rejected: ${e.message}` : `XML is not well-formed: ${e.message ?? "unknown parse error"}`,
        line: e.line ?? undefined,
        column: e.column ?? undefined
      });
      return completed({valid: false, issues});
    }

    // --- 2. XSD schema validation ---
    const xsd = petriflowDataService.getSchemaXsd(version);
    const schemaDoc = parseXml(xsd, PARSE_XML_OPTIONS);
    doc.validate(schemaDoc);

    for (const e of doc.validationErrors) {
      issues.push({
        rule: "xsd",
        severity: "error",
        message: this.describeXsdError(e as {message?: string; code?: number; line?: number; column?: number}),
        line: e.line ?? undefined,
        column: e.column ?? undefined
      });
    }

    // --- 3. Semantic rules ---
    const ctx: ValidationContext = {
      version, xml, appId: options.appId, source: options.source, signal: options.signal, budget: options.budget, stats,
    };
    const plane = getControlPlane();
    for (const rule of this._rules.values()) {
      if (plane.isRuleDisabled(rule.name)) continue; // switched off by an operator
      // Most rules are synchronous XPath walks over the whole document: give other requests a turn between them.
      await yieldToEventLoop();
      let ruleIssues: ValidationIssue[];
      try {
        ruleIssues = await rule.validate(doc, ctx);
      } catch (err) {
        // The validator being busy or the caller leaving says nothing about the document: never report it as invalid.
        if (isValidationUnavailableError(err) || isAbortError(err)) throw err;
        ruleIssues = [{
          rule: rule.name,
          severity: "error",
          message: `Rule "${rule.name}" threw while validating: ${(err as Error).message}`
        }];
      }
      issues.push(...ruleIssues);
    }

    const valid = !issues.some(i => i.severity === "error");

    return completed({valid, issues});
  }

  private describeXsdError(e: {message?: string; code?: number; line?: number; column?: number}): string {
    const message = e.message?.trim() || `schema validation error (code ${e.code ?? -1})`;
    const location = this.formatLocation(e.line, e.column);
    return location ? `${message} at ${location}` : message;
  }

  private formatLocation(line?: number, column?: number): string {
    if (line == null) {
      return "";
    }
    return column ? `line ${line}, column ${column}` : `line ${line}`;
  }
}

const validationService = getSingleton("netgrif.petriflow.ai/validation", () => new ValidationService());
export default validationService;

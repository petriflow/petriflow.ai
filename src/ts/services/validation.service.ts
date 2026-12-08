import {parseXml} from "libxmljs5";
import petriflowDataService from "./petriflow-data.service";
import {getLogger} from "./logger.service";
import {getSingleton} from "./singleton-registry.service";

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
}

export interface ValidationOptions {
  /** Application id; enables application-scoped process id checks. */
  appId?: string;
}

/**
 * A single semantic validation rule.
 *
 * Implement `validate` to inspect the parsed DOM and return zero or more issues.
 * Rules run once the document is well-formed, even when it failed the XSD check, so
 * that one report lists every problem. They must therefore not assume a valid shape;
 * a rule that throws is reported as an issue and the remaining rules still run.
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
  async validate(xml: string, version: string, options: ValidationOptions = {}): Promise<ValidationResult> {
    const issues: ValidationIssue[] = [];

    // --- 1. Well-formedness ---
    let doc: ReturnType<typeof parseXml>;
    try {
      doc = parseXml(xml);
    } catch (err) {
      const e = err as {message?: string; line?: number; column?: number};
      issues.push({
        rule: "xml",
        severity: "error",
        message: `XML is not well-formed: ${e.message ?? "unknown parse error"}`,
        line: e.line ?? undefined,
        column: e.column ?? undefined
      });
      return {valid: false, issues};
    }

    // --- 2. XSD schema validation ---
    const xsd = petriflowDataService.getSchemaXsd(version);
    const schemaDoc = parseXml(xsd);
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
    const ctx: ValidationContext = {version, xml, appId: options.appId};
    for (const rule of this._rules.values()) {
      let ruleIssues: ValidationIssue[];
      try {
        ruleIssues = await rule.validate(doc, ctx);
      } catch (err) {
        ruleIssues = [{
          rule: rule.name,
          severity: "error",
          message: `Rule "${rule.name}" threw while validating: ${(err as Error).message}`
        }];
      }
      issues.push(...ruleIssues);
    }

    const valid = !issues.some(i => i.severity === "error");

    getLogger().info(`Validation of version ${version}: ${valid ? "valid" : "invalid"} (${issues.length} issue(s))`);
    return {valid, issues};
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

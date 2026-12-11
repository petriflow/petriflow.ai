import {spawnSync} from "node:child_process";
import {existsSync, mkdtempSync, rmSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterAll, beforeAll, describe, expect, test} from "vitest";
import {ActionValidationService, extractFieldRefs, normalizeFieldRefs} from "../../src/ts/services/validation/action-validation.service";

// Runs the real Validator.groovy daemon; skipped where Groovy is not installed.
const hasGroovy = spawnSync("groovy", ["--version"]).status === 0;

describe.skipIf(!hasGroovy)("real Groovy validator daemon", () => {
  const service = new ActionValidationService();
  let dir: string;
  let counter = 0;

  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "petriflow-groovy-"));
  });
  afterAll(() => {
    service.close();
    rmSync(dir, {recursive: true, force: true});
  });

  // Every test writes to its own file, so one leaked run cannot hide another.
  const freshProof = () => path.join(dir, `proof-${counter++}.txt`);
  const payload = (target: string) => `new File("${target}").text = "ran"`;

  test("accepts a valid action", async () => {
    const result = await service.validate("a: f.a;\nchange a value { 1 }");
    expect(result).toEqual({valid: true, issues: []});
  }, 60_000);

  test("reports an undefined DSL method", async () => {
    const result = await service.validate("a: f.a;\nchage a value { 1 }");
    expect(result.valid).toBe(false);
    expect(result.issues[0].message).toContain("chage");
  }, 60_000);

  test("never runs code through an annotation on a local variable", async () => {
    const proof = freshProof();
    const result = await service.validate(`@groovy.transform.ASTTest(value={ ${payload(proof)} })\ndef x = 1`);
    expect(existsSync(proof)).toBe(false);
    expect(result.valid).toBe(false);
    expect(result.issues[0].message).toContain("Annotations are not allowed");
  }, 60_000);

  test("never runs code through an annotation on a class that breaks out of the wrapper", async () => {
    const proof = freshProof();
    const source = `}\n}\n@groovy.transform.ASTTest(value={ ${payload(proof)} })\nclass Evil {\n void m() {`;
    const result = await service.validate(source);
    expect(existsSync(proof)).toBe(false);
    expect(result.valid).toBe(false);
  }, 60_000);

  test("never runs code through an annotation on a method that breaks out of the run method", async () => {
    const proof = freshProof();
    const source = `}\n@groovy.transform.ASTTest(value={ ${payload(proof)} })\nvoid evil() {`;
    const result = await service.validate(source);
    expect(existsSync(proof)).toBe(false);
    expect(result.valid).toBe(false);
  }, 60_000);

  test("never runs code through an annotation on a closure parameter", async () => {
    const proof = freshProof();
    const result = await service.validate(`def c = { @groovy.transform.ASTTest(value={ ${payload(proof)} }) x -> x }`);
    expect(existsSync(proof)).toBe(false);
    expect(result.valid).toBe(false);
  }, 60_000);

  test("never runs code through an annotation in a process function", async () => {
    const proof = freshProof();
    const result = await service.validateFunction(`{ def u -> @groovy.transform.ASTTest(value={ ${payload(proof)} }) def x = u }`);
    expect(existsSync(proof)).toBe(false);
    expect(result.valid).toBe(false);
  }, 60_000);

  test.each([
    ["an anonymous inner class", (p: string) => `def o = new Object() { @groovy.transform.ASTTest(value={ ${payload(p)} }) void m() {} }`],
    ["a for loop variable", (p: string) => `for (@groovy.transform.ASTTest(value={ ${payload(p)} }) def i in [1]) { }`],
    ["an import after breaking out of the wrapper", (p: string) => `}\n}\n@groovy.transform.ASTTest(value={ ${payload(p)} })\nimport java.util.List\nclass Evil {\n void m() {`],
  ])("never runs code through an annotation on %s", async (_name, build) => {
    const proof = freshProof();
    const result = await service.validate(build(proof));
    expect(existsSync(proof)).toBe(false);
    expect(result.valid).toBe(false);
  }, 60_000);

  test("never runs code through an annotation on a catch parameter", async () => {
    // Groovy drops annotations on catch parameters; the point is that nothing runs.
    const proof = freshProof();
    await service.validate(`try { } catch (@groovy.transform.ASTTest(value={ ${payload(proof)} }) Exception e) { }`);
    expect(existsSync(proof)).toBe(false);
  }, 60_000);

  test("rejects @Grab instead of resolving it", async () => {
    const result = await service.validate("@Grab('org.example:missing:1.0')\ndef x = 1");
    expect(result.valid).toBe(false);
    expect(result.issues[0].message).toContain("Annotations are not allowed");
    const onImport = await service.validate("}\n}\n@Grab('org.example:missing:1.0')\nimport java.util.List\nclass Evil {\n void m() {");
    expect(onImport.valid).toBe(false);
    expect(onImport.issues.map(issue => issue.message).join("\n")).not.toContain("grabbing");
  }, 60_000);

  test("reports the line of a rejected annotation relative to the action source", async () => {
    const result = await service.validate("def a = 1\ndef b = 2\n@Deprecated def c = 3");
    expect(result.issues[0].line).toBe(3);
  }, 60_000);

  test("keeps reporting ordinary syntax errors", async () => {
    const result = await service.validate("def a = 1\ndef b = (");
    expect(result.valid).toBe(false);
    expect(result.issues[0].message).toContain("Unexpected input");
  }, 60_000);

  test("answers a deeply nested action with an error and keeps serving", async () => {
    const depth = 3000;
    const nested = await service.validate(`def x = ${"(".repeat(depth)}1${")".repeat(depth)}`);
    expect(nested.valid).toBe(false);
    expect(await service.validate("def y = 1")).toEqual({valid: true, issues: []});
  }, 60_000);

  test("accepts a valid standalone function body", async () => {
    const result = await service.validateFunction("{ def u -> u.fullName }");
    expect(result).toEqual({valid: true, issues: []});
  }, 60_000);
});

describe("field reference regexes", () => {
  test("stay linear on a long word without a colon", () => {
    const source = "a".repeat(2_000_000);
    const start = Date.now();
    expect(extractFieldRefs(source)).toEqual([]);
    expect(normalizeFieldRefs(source)).toBe(source);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  test("stay linear on long whitespace runs", () => {
    const source = `a${" ".repeat(2_000_000)}b`;
    const start = Date.now();
    extractFieldRefs(source);
    normalizeFieldRefs(source);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  test("still find references", () => {
    expect(extractFieldRefs("c_active: f.c_active;\n t: t.go,")).toEqual([
      {name: "c_active", kind: "f", id: "c_active"},
      {name: "t", kind: "t", id: "go"},
    ]);
    expect(normalizeFieldRefs("c_active: f.c_active; x: t.go;")).toBe("Field c_active = null\n Transition x = null\n");
  });
});

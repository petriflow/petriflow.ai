import {spawnSync} from "node:child_process";
import {existsSync, mkdtempSync, rmSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterAll, beforeAll, describe, expect, test} from "vitest";
import {ActionValidationService} from "../../src/ts/services/validation/action-validation.service";

/**
 * Further guard cases from the W4 review (R1: M1, M2, M3 and the function-injection path), on the real daemon.
 * Skipped where Groovy is not installed. Groovy used for the last run is recorded in the W4-G2 report.
 */
const hasGroovy = spawnSync("groovy", ["--version"]).status === 0;

describe.skipIf(!hasGroovy)("Validator.groovy guard, second corpus (real Groovy daemon)", () => {
  const service = new ActionValidationService({poolSize: 1, timeoutMs: 60_000});
  let dir: string;
  let counter = 0;

  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "petriflow-guard-"));
  });
  afterAll(() => {
    service.close();
    rmSync(dir, {recursive: true, force: true});
  });

  const freshProof = () => path.join(dir, `proof-${counter++}.txt`);
  const run = (target: string) => `new File("${target}").text = "ran"`;
  const astTest = (target: string) => `@groovy.transform.ASTTest(value={ ${run(target)} })`;
  const messages = (result: {issues: Array<{message: string}>}) => result.issues.map(issue => issue.message).join("\n");

  describe("M1: calls that re-parse source text at compile time", () => {
    test.each([
      ["macro", "def tree = macro { 1 + 1 }"],
      ["macro with a phase", "def tree = macro(org.codehaus.groovy.control.CompilePhase.CONVERSION, true) { 1 }"],
      ["a qualified macro call", "def tree = org.codehaus.groovy.macro.methods.MacroGroovyMethods.macro { 1 }"],
      ["buildFromString", `def nodes = new org.codehaus.groovy.ast.builder.AstBuilder().buildFromString("1 + 1")`],
      ["buildFromCode", `def nodes = new org.codehaus.groovy.ast.builder.AstBuilder().buildFromCode { 1 + 1 }`],
      ["buildFromSpec", `def nodes = new org.codehaus.groovy.ast.builder.AstBuilder().buildFromSpec { block { } }`],
      ["GQ", "def r = GQ { from n in [1, 2] select n }"],
    ])("rejects %s with an ordinary issue", async (_name, source) => {
      const result = await service.validate(source);
      expect(result.valid).toBe(false);
      expect(messages(result)).toContain("is not allowed in Petriflow actions");
      expect(messages(result)).not.toMatch(/BUG!|Unexpected error/);
      expect(result.issues[0].line).toBe(1);
    }, 60_000);

    test("a macro call written after a breakout or inside a function is rejected too", async () => {
      expect((await service.validate("}\n}\nclass Evil {\n void m() { macro { 1 } }")).valid).toBe(false);
      const fn = await service.validateFunction("{ x -> macro { x } }");
      expect(fn.valid).toBe(false);
      expect(messages(fn)).toContain("is not allowed");
      const injected = await service.validateWithFunctions("def a = 1", [{name: "m", body: "{ -> macro { 1 } }"}]);
      expect(injected.valid).toBe(false);
    }, 60_000);

    test("non-BMP characters on the same line (R1 crash case) give an ordinary error and never hang", async () => {
      const started = Date.now();
      for (const source of [
        `def s = "😀😀😀"; def t = macro { s }`,
        `def s = '𝔘𝔫𝔦'; macro { 1 }`,
        `😀 macro { 1 }`,
      ]) {
        const result = await service.validate(source);
        expect(result.valid).toBe(false);
        expect(messages(result)).not.toMatch(/BUG!|Closures must start/);
      }
      // ... and astral characters in ordinary code are fine.
      expect(await service.validate(`def s = "😀 ok 𝔘"\ndef n = s.length()`)).toEqual({valid: true, issues: []});
      expect(Date.now() - started).toBeLessThan(30_000);
    }, 60_000);

    test("a method that is merely called macro on something else is also refused (documented over-rejection)", async () => {
      expect((await service.validate("def x = [macro: 1]\nx.macro")).valid).toBe(true); // a property, not a call
      expect((await service.validate("def o = new Object()\no.macro(1)")).valid).toBe(false);
    }, 60_000);
  });

  describe("M2: the wrapper exemption is exact", () => {
    test.each([
      ["a user class named ActionScript with extensions", (p: string) => `}\n}\nimport groovy.transform.CompileStatic\n@CompileStatic(extensions=['${p}.groovy'])\nclass ActionScript {\n void m() {`],
      ["a user class named ActionScript with the wrapper's own extension plus another", () => `}\n}\n@groovy.transform.CompileStatic(extensions=["DynamicTypeCheckingExtension", "/etc/passwd"])\nclass ActionScript {\n void m() {`],
      ["a user class named ActionScript with a plain @CompileStatic", () => `}\n}\n@groovy.transform.CompileStatic\nclass ActionScript {\n void m() {`],
      ["a user class named ActionScript with other members", () => `}\n}\n@groovy.transform.CompileStatic(extensions=["DynamicTypeCheckingExtension"], value=groovy.transform.TypeCheckingMode.SKIP)\nclass ActionScript {\n void m() {`],
    ])("rejects %s", async (_name, build) => {
      const proof = freshProof();
      const result = await service.validate(build(proof));
      expect(existsSync(proof)).toBe(false);
      expect(result.valid).toBe(false);
      expect(messages(result)).toContain("Annotations are not allowed");
    }, 60_000);

    test("the wrapper's own annotation is still accepted", async () => {
      expect(await service.validate("def ok = 1")).toEqual({valid: true, issues: []});
    }, 60_000);
  });

  describe("M3: type-use positions the AST visitor does not reach (not exploitable, behaviour pinned)", () => {
    test("an annotation on a catch parameter is dropped by the parser: nothing runs and the code is accepted", async () => {
      const proof = freshProof();
      const result = await service.validate(`try { } catch (${astTest(proof)} Exception e) { }`);
      expect(existsSync(proof)).toBe(false);
      expect(result.valid).toBe(true);
    }, 60_000);

    test("a type-use annotation in a cast does not compile (the compiler's own error), and nothing runs", async () => {
      const proof = freshProof();
      const result = await service.validate(`def s = (${astTest(proof)} String) "a"`);
      expect(existsSync(proof)).toBe(false);
      expect(result.valid).toBe(false);
    }, 60_000);
  });

  describe("hostile function names and bodies reach the string surgery of methodFromClosure", () => {
    const hostile: Array<[string, (p: string) => {name: string; body: string}]> = [
      ["a name that closes the method and declares an annotated class", (p) => ({name: `evil() { }\n}\n${astTest(p)}\nclass Evil {\n def y`, body: "{ -> 1 }"})],
      ["a name with an annotation before the method", (p) => ({name: `${astTest(p)} evil`, body: "{ -> 1 }"})],
      ["a body that breaks out of the method", (p) => ({name: "f", body: `{ -> 1 }\n}\n${astTest(p)}\nclass Evil {\n void m() {` })],
      ["a body whose parameter list holds an annotation", (p) => ({name: "f", body: `{ ${astTest(p)} def x -> x }`})],
      ["a body with an annotated declaration", (p) => ({name: "f", body: `{ -> ${astTest(p)} def x = 1 }`})],
      ["a body without braces that breaks out", (p) => ({name: "f", body: `1 }\n}\n${astTest(p)}\nclass Evil {\n void m() {`})],
      ["a body with an arrow inside a string before the real arrow", (p) => ({name: "f", body: `{ "->" ; ${astTest(p)} def x = 1 -> x }`})],
    ];

    test.each(hostile)("validateWithFunctions with %s runs nothing", async (_name, build) => {
      const proof = freshProof();
      const result = await service.validateWithFunctions("def a = 1", [build(proof)]);
      expect(existsSync(proof)).toBe(false);
      expect(result.valid).toBe(false);
    }, 60_000);

    // validateFunction takes only a body, so the cases that attack the name do not apply.
    test.each(hostile.filter(([name]) => !name.startsWith("a name")))("validateFunction with %s runs nothing", async (_name, build) => {
      const proof = freshProof();
      const result = await service.validateFunction(build(proof).body);
      expect(existsSync(proof)).toBe(false);
      expect(result.valid).toBe(false);
    }, 60_000);

    test("a hostile function is rejected even when the action does not call it", async () => {
      const proof = freshProof();
      const result = await service.validateWithFunctions("def a = 1", [{name: "ok", body: "{ -> 1 }"}, {name: "f", body: `{ -> ${astTest(proof)} def x = 1 }`}]);
      expect(existsSync(proof)).toBe(false);
      expect(messages(result)).toContain("Annotations are not allowed");
    }, 60_000);

    test("benign functions still resolve calls in the action", async () => {
      expect(await service.validateWithFunctions("def r = twice(2)", [{name: "twice", body: "{ int x -> x * 2 }"}])).toEqual({valid: true, issues: []});
    }, 60_000);
  });
});

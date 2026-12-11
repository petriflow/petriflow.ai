import {spawnSync} from "node:child_process";
import {existsSync, mkdtempSync, rmSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterAll, beforeAll, describe, expect, test} from "vitest";
import {ActionValidationService} from "../../src/ts/services/validation/action-validation.service";

/**
 * Security regression corpus for compile-time code execution (plan 1.5). The Groovy compiler runs annotations that name
 * AST transformations while it compiles, so every route to an annotation must be rejected before the compiler starts.
 * Re-run on every Groovy version bump; the Groovy version and its SHA-256 are pinned in the Dockerfile.
 *
 * Runs the real daemon; skipped where Groovy is not installed. Every exploit has its own proof file in a temp dir.
 */
const hasGroovy = spawnSync("groovy", ["--version"]).status === 0;

describe.skipIf(!hasGroovy)("compile-time execution corpus (real Groovy daemon)", () => {
  const service = new ActionValidationService({poolSize: 1, timeoutMs: 60_000});
  let dir: string;
  let counter = 0;

  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "petriflow-corpus-"));
  });
  afterAll(() => {
    service.close();
    rmSync(dir, {recursive: true, force: true});
  });

  const freshProof = () => path.join(dir, `proof-${counter++}.txt`);
  const run = (target: string) => `new File("${target}").text = "ran"`;
  const astTest = (target: string, name = "groovy.transform.ASTTest") => `@${name}(value={ ${run(target)} })`;
  /** Closes run() and the class so the next lines are top-level declarations. */
  const breakOut = "}\n}\n";
  const resume = "\nclass Evil {\n void m() {";

  async function expectBlocked(build: (proof: string) => string) {
    const proof = freshProof();
    const result = await service.validate(build(proof));
    expect(existsSync(proof)).toBe(false);
    expect(result.valid).toBe(false);
    return result;
  }

  test.each([
    ["@GrabResolver", "@GrabResolver(name='evil', root='http://127.0.0.1:9/')\ndef x = 1"],
    ["@GrabConfig", "@GrabConfig(systemClassLoader=true)\ndef x = 1"],
    ["@GrabExclude", "@GrabExclude(group='a', module='b')\ndef x = 1"],
    ["@Grab on a local variable", "@Grab('org.example:missing:1.0')\ndef x = 1"],
    ["@Grab with the fully qualified name", "@groovy.lang.Grab('org.example:missing:1.0')\ndef x = 1"],
  ])("rejects %s without resolving anything", async (_name, source) => {
    const result = await service.validate(source);
    expect(result.valid).toBe(false);
    const messages = result.issues.map(issue => issue.message).join("\n");
    expect(messages).toContain("Annotations are not allowed");
    expect(messages).not.toContain("grabbing");
  }, 60_000);

  test.each([
    ["@GrabResolver on an import", "@GrabResolver(name='evil', root='http://127.0.0.1:9/')\nimport java.util.List"],
    ["@GrabConfig on an import", "@GrabConfig(systemClassLoader=true)\nimport java.util.List"],
    ["@Grab on a static import", "@Grab('org.example:missing:1.0')\nimport static java.lang.Math.abs"],
    ["@Grab on a star import", "@Grab('org.example:missing:1.0')\nimport java.util.*"],
    ["@Grab on a static star import", "@Grab('org.example:missing:1.0')\nimport static java.lang.Math.*"],
  ])("rejects %s after breaking out of the wrapper", async (_name, declaration) => {
    const result = await service.validate(`${breakOut}${declaration}${resume}`);
    expect(result.valid).toBe(false);
    expect(result.issues.map(issue => issue.message).join("\n")).not.toContain("grabbing");
  }, 60_000);

  test.each([
    ["@TypeChecked(extensions=...)", (p: string) => `@groovy.transform.TypeChecked(extensions='${p}.groovy')`],
    ["@CompileStatic(extensions=...)", (p: string) => `@groovy.transform.CompileStatic(extensions=['${p}.groovy'])`],
    ["@TypeChecked(extensions=...) with the short name", (p: string) => `@TypeChecked(extensions='${p}.groovy')`],
  ])("never loads a type-checking extension through %s on a class", async (_name, annotation) => {
    // The extension would run when the class is type checked. It does not exist, and must not even be looked for.
    const proof = freshProof();
    const result = await service.validate(`${breakOut}import groovy.transform.*\n${annotation(proof)}${resume}`);
    expect(existsSync(proof)).toBe(false);
    expect(result.valid).toBe(false);
    expect(result.issues.map(issue => issue.message).join("\n")).toContain("Annotations are not allowed");
  }, 60_000);

  test.each([
    ["@BaseScript after breaking out", (p: string) => `${breakOut}import groovy.transform.BaseScript\n@BaseScript(${JSON.stringify(path.basename(p))}) def x${resume}`],
    ["@BaseScript on a local variable", () => `@groovy.transform.BaseScript(groovy.ui.Console) def x = 1`],
    ["@Field", () => "@groovy.transform.Field int counter = 0"],
    ["@Field with the short name", () => "@Field int counter = 0"],
  ])("rejects %s", async (_name, build) => {
    const result = await service.validate(build(freshProof()));
    expect(result.valid).toBe(false);
    expect(result.issues.map(issue => issue.message).join("\n")).toContain("Annotations are not allowed");
  }, 60_000);

  test("rejects an annotation that is spelled with its fully qualified name, with a short name after a star import, and with an alias", async () => {
    await expectBlocked(p => `${astTest(p)}\ndef x = 1`);
    await expectBlocked(p => `${breakOut}import groovy.transform.*\n${astTest(p, "ASTTest")}${resume}`);
    await expectBlocked(p => `${breakOut}import groovy.transform.ASTTest as Harmless\n${astTest(p, "Harmless")}${resume}`);
    await expectBlocked(p => `${breakOut}import groovy.transform.ASTTest\n${astTest(p, "ASTTest")}${resume}`);
  }, 60_000);

  test("rejects an annotation whose @ is written as a unicode escape", async () => {
    await expectBlocked(p => `\\u0040groovy.transform.ASTTest(value={ ${run(p)} })\ndef x = 1`);
    await expectBlocked(p => `${breakOut}\\u0040groovy.transform.ASTTest(value={ ${run(p)} })${resume}`);
    // Escapes inside the name and in the payload.
    await expectBlocked(p => `@groovy.transform.\\u0041STTest(value={ new File("${p}").\\u0074ext = "ran" })\ndef x = 1`);
  }, 60_000);

  test("rejects an annotation that follows a line or block comment", async () => {
    await expectBlocked(p => `// harmless\n${astTest(p)}\ndef x = 1`);
    await expectBlocked(p => `/* harmless */ ${astTest(p)}\ndef x = 1`);
    await expectBlocked(p => `${breakOut}// harmless\n${astTest(p)}${resume}`);
  }, 60_000);

  test("does not run code for macro calls", async () => {
    // A macro call is a method call compiled to an AST; its body is data, not run during validation.
    const proof = freshProof();
    const result = await service.validate(`def tree = macro { ${run(proof)} }`);
    expect(existsSync(proof)).toBe(false);
    expect(result.issues.map(issue => issue.message).join("\n")).not.toContain("ran");
  }, 60_000);

  test("does not run code through static-import tricks", async () => {
    const proof = freshProof();
    await service.validate(`${breakOut}import static org.codehaus.groovy.control.CompilePhase.*\nimport static groovy.transform.ASTTest.*${resume}\n${run(proof)}`);
    expect(existsSync(proof)).toBe(false);
  }, 60_000);

  test.each([
    ["a double-quoted string", `def s = "@groovy.transform.ASTTest(value={ 1 })"`],
    ["a single-quoted string", `def s = '@Grab("org.example:missing:1.0")'`],
    ["a triple-quoted string", `def s = """\n@groovy.transform.ASTTest(value={ 1 })\n@Grab('x:y:1')\n"""`],
    ["a GString", `def n = 1\ndef s = "@ASTTest $n"`],
    ["a line comment", `// @groovy.transform.ASTTest(value={ 1 })\ndef s = 1`],
    ["a block comment", `/* @Grab('x:y:1') */\ndef s = 1`],
    ["a slashy string", `def s = /@groovy.transform.ASTTest/`],
  ])("accepts text that only mentions an annotation inside %s", async (_name, source) => {
    expect(await service.validate(source)).toEqual({valid: true, issues: []});
  }, 60_000);

  describe("seeded mutation fuzz", () => {
    // Deterministic generator (mulberry32) so a failure is reproducible from its case number.
    function rng(seed: number) {
      return () => {
        seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    const NAMES = ["groovy.transform.ASTTest", "ASTTest", "groovy.transform.TypeChecked", "groovy.transform.CompileStatic",
      "groovy.transform.Field", "groovy.transform.BaseScript", "groovy.lang.Grab", "Grab", "GrabResolver", "GrabConfig"];

    function generate(random: () => number, proof: string): string {
      const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)];
      // Only whitespace and comments the Groovy parser accepts: after `@`, around the dots of a qualified name, and
      // (with a newline) before the argument list. Groovy does not decode unicode escapes outside string literals,
      // so those are fuzzed inside the payload string; the escaped-@ cases are covered by their own test.
      const space = () => pick(["", " ", "\t", "  ", "/* c */", "/**/", " /* x */ "]);
      const dots = (name: string) => name.split(".").join(`${space()}.${space()}`);
      const at = () => "@";
      const name = pick(NAMES);
      const short = name.split(".").pop()!;
      let args: string;
      if (short === "ASTTest") args = `(value={ ${pick([run(proof), `new File("${proof}")${space()}.text${space()}=${space()}"ran"`, `new File("${proof}").text = "\\u0072an"`])} })`;
      else if (short === "TypeChecked" || short === "CompileStatic") args = `(extensions=${pick([`'${proof}.groovy'`, `['${proof}.groovy']`])})`;
      else if (short === "BaseScript") args = "(groovy.ui.Console)";
      else if (short.startsWith("Grab")) args = "('org.example:missing:1.0')";
      else args = "";
      const annotation = `${at()}${space()}${dots(name)}${pick(["", " ", "\n", "\n  "])}${args}`;
      const imports = random() < 0.4 ? "import groovy.transform.*\nimport groovy.lang.*\n" : "";
      switch (Math.floor(random() * 5)) {
        case 0: return `${pick(["", "// c\n", "@Deprecated "])}${annotation}\n${pick(["def", "final def", "int"])} x = 1`;
        case 1: return `}\n}\n${imports}${annotation}\nclass Evil {\n void m() {`;
        case 2: return `}\n${annotation}\nvoid evil() {`;
        case 3: return `def c = { ${annotation} x -> x }`;
        default: return `}\n}\n${annotation}\nimport java.util.List\nclass Evil {\n void m() {`;
      }
    }

    test("200 mutated exploit sources run nothing, are all refused, and leave the daemon answering", async () => {
      const random = rng(20260812);
      const failures: string[] = [];
      let refusedByGuard = 0;
      for (let i = 0; i < 200; i++) {
        const proof = path.join(dir, `fuzz-${i}.txt`);
        const source = generate(random, proof);
        const result = await service.validate(source);
        if (result.issues.some(issue => issue.message.includes("Annotations are not allowed"))) refusedByGuard++;
        if (existsSync(proof)) failures.push(`case ${i} WROTE ITS PROOF FILE:\n${source}`);
        else if (result.valid) failures.push(`case ${i} was accepted:\n${source}`);
        if (i % 25 === 24) expect(await service.validate("def alive = 1")).toEqual({valid: true, issues: []});
      }
      expect(failures).toEqual([]);
      // Most cases must be stopped by the guard itself, not merely by a syntax error the mutation caused.
      expect(refusedByGuard).toBeGreaterThan(150);
      expect(await service.validate("def alive = 1")).toEqual({valid: true, issues: []});
      expect(service.health().ready).toBe(true);
    }, 240_000);
  });
});

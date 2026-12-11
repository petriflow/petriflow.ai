import {describe, expect, test} from "vitest";
import {exceedsNesting, MAX_NESTING_DEPTH} from "../../src/ts/services/validation/groovy-nesting";

const deep = (open: string, close: string, n: number, body = "") => open.repeat(n) + body + close.repeat(n);

describe("exceedsNesting", () => {
  test.each([
    ["30000 nested list literals (R1: 8 s then OOM)", `def x = ${deep("[", "]", 30_000)}`],
    ["5000 nested if blocks (R1: 14 s then OOM)", deep("if (true) { ", "}", 5000)],
    ["8000 nested generics (R1: 15 s)", `${deep("Map<", ">", 8000, "String")} x`],
    ["3000 nested GString expressions (R1: 2.5 s)", `def x = ${"\"${".repeat(3000)}1${"}\"".repeat(3000)}`],
    ["parentheses", `def x = ${deep("(", ")", 10_000, "1")}`],
    ["closures", `def x = ${deep("{ -> ", " }", 8000, "1")}`],
    ["unclosed brackets", "[".repeat(5000)],
  ])("rejects %s", (_name, source) => {
    const started = Date.now();
    expect(exceedsNesting(source)).toBe(true);
    expect(Date.now() - started).toBeLessThan(200);
  });

  test("accepts the limit and rejects one more", () => {
    expect(exceedsNesting(deep("[", "]", MAX_NESTING_DEPTH))).toBe(false);
    expect(exceedsNesting(deep("[", "]", MAX_NESTING_DEPTH + 1))).toBe(true);
  });

  test("accepts typical Petriflow code", () => {
    const code = `
      def total = 0
      data.items.value.each { item ->
        if (item.count > 0 && (item.price < 100 || item.vip)) {
          total += [item.count, item.price].inject(1) { a, b -> a * b }
        }
      }
      change status value { "Total: \${total} (\${items.collect { it.name }.join(', ')})" }
      Map<String, List<Integer>> grouped = [:]
      for (int i=0;i<10;i++) { grouped.get("k" + i, []).add(i) }
    `;
    expect(exceedsNesting(code)).toBe(false);
  });

  test("brackets inside strings, comments and char literals are not code", () => {
    const text = "(".repeat(MAX_NESTING_DEPTH * 3);
    expect(exceedsNesting(`def a = '${text}'`)).toBe(false);
    expect(exceedsNesting(`def a = "${text}"`)).toBe(false);
    expect(exceedsNesting(`def a = '''\n${text}\n'''`)).toBe(false);
    expect(exceedsNesting(`def a = """\n${text}\n"""`)).toBe(false);
    expect(exceedsNesting(`// ${text}\ndef a = 1`)).toBe(false);
    expect(exceedsNesting(`/* ${text} */ def a = 1`)).toBe(false);
    expect(exceedsNesting(`def a = 'it\\'s ${text}'`)).toBe(false);
    // ... and a string that really ends does not hide what follows it
    expect(exceedsNesting(`def a = 'x' + ${deep("[", "]", MAX_NESTING_DEPTH + 1)}`)).toBe(true);
  });

  test("comparisons without spaces are not generics", () => {
    const comparisons = Array.from({length: 500}, (_, i) => `def c${i} = a<b\n`).join("");
    expect(exceedsNesting(comparisons)).toBe(false);
    expect(exceedsNesting("if (i<10 && j>3) { }")).toBe(false);
    expect(exceedsNesting("def f = { x -> x }")).toBe(false);
  });

  test("a long flat source and a source with 1 MB of pathological chars stay fast", () => {
    for (const source of ["a".repeat(1_000_000), "\"${".repeat(300_000), "'".repeat(1_000_000), "/*".repeat(500_000), "\\".repeat(1_000_000)]) {
      const started = Date.now();
      exceedsNesting(source);
      expect(Date.now() - started).toBeLessThan(2000); // measures 5 to 20 ms; a quadratic scan would take minutes
    }
  });
});

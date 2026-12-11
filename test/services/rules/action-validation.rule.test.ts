import {parseXml} from "libxmljs5";
import {beforeEach, expect, test, vi} from "vitest";
import {actionValidationRule} from "../../../src/ts/services/validation/rules/action-validation.rule";
import {GroovyBudget} from "../../../src/ts/services/validation/groovy-budget";
import {ValidationUnavailableError} from "../../../src/ts/services/validation/validation-errors";

const mocks = vi.hoisted(() => ({
  validateWithFunctions: vi.fn(),
  validateFunction: vi.fn(),
  limits: {} as Record<string, number>,
}));

vi.mock("../../../src/ts/services/core/config.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/ts/services/core/config.service")>();
  return {...actual, getConfig: () => ({...actual.getConfig(), groovy: {...actual.getConfig().groovy, ...mocks.limits}})};
});

vi.mock("../../../src/ts/services/validation/action-validation.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/ts/services/validation/action-validation.service")>();
  return {
    ...actual,
    default: {
      validateWithFunctions: mocks.validateWithFunctions,
      validateFunction: mocks.validateFunction,
    },
  };
});

beforeEach(() => {
  mocks.limits = {};
  mocks.validateWithFunctions.mockReset().mockResolvedValue({valid: true, issues: []});
  mocks.validateFunction.mockReset().mockResolvedValue({valid: true, issues: []});
});

test("checks action references, passes process functions to compilation, and warns on unused functions", async () => {
  const xml = `
    <document>
      <data><id>knownField</id></data>
      <transition><id>knownTransition</id></transition>
      <function name="helper">return 1</function>
      <function name="unused">return 2</function>
      <action id="save">f: f.knownField; t: t.knownTransition; helper()</action>
    </document>
  `;
  const issues = await actionValidationRule.validate(parseXml(xml), {version: "1.2.3", xml});

  expect(mocks.validateWithFunctions).toHaveBeenCalledWith(
    expect.stringContaining("Field f = null"),
    [{name: "helper", body: "return 1"}], // `unused` is not referenced, so it is not compiled into this action
    {source: undefined, signal: undefined},
  );
  expect(mocks.validateFunction).toHaveBeenCalledTimes(2);
  expect(issues).toEqual([
    expect.objectContaining({
      rule: "action-validation",
      severity: "warning",
      message: 'Function "unused" is defined but never called from any action.',
    }),
  ]);
});

test("reports unknown field references and compiler diagnostics with locations", async () => {
  mocks.validateWithFunctions.mockResolvedValue({
    valid: false,
    issues: [{rule: "compile", severity: "error", message: "unknown method", line: 3, column: 5}],
  });
  const xml = `
    <document>
      <action id="bad">value: f.missingField;</action>
    </document>
  `;

  const issues = await actionValidationRule.validate(parseXml(xml), {version: "1.2.3", xml});

  expect(issues).toHaveLength(2);
  expect(issues[0]).toMatchObject({
    rule: "action-validation",
    severity: "error",
    message: expect.stringContaining('Unknown field "missingField"'),
    path: '<action id="bad">',
  });
  expect(issues[1]).toMatchObject({
    severity: "error",
    message: expect.stringContaining('Action "bad" does not compile: unknown method'),
    path: '<action id="bad">',
    line: 3,
    column: 5,
  });
});

const run = (xml: string, extra: Record<string, unknown> = {}) =>
  actionValidationRule.validate(parseXml(xml), {version: "1.2.3", xml, ...extra});
const doc = (...children: string[]) => `<document>${children.join("")}</document>`;
const action = (id: string, body: string) => `<action id="${id}">${body}</action>`;

test("passes the caller class and abort signal to the compiler", async () => {
  const signal = new AbortController().signal;
  await run(doc(action("a", "x = 1")), {source: "package", signal});
  expect(mocks.validateWithFunctions).toHaveBeenCalledWith("x = 1", [], {source: "package", signal});
});

test("lets an infrastructure failure of the compiler escape instead of turning it into an issue", async () => {
  mocks.validateWithFunctions.mockRejectedValue(new ValidationUnavailableError("busy"));
  await expect(run(doc(action("a", "x = 1")))).rejects.toBeInstanceOf(ValidationUnavailableError);
});

test("accepts an action of exactly the size limit and rejects one character more, without calling the daemon", async () => {
  mocks.limits = {maxActionChars: 10};
  expect(await run(doc(action("ok", "x".repeat(10))))).toEqual([]);
  expect(mocks.validateWithFunctions).toHaveBeenCalledTimes(1);

  mocks.validateWithFunctions.mockClear();
  const issues = await run(doc(action("big", "x".repeat(11))));
  expect(mocks.validateWithFunctions).not.toHaveBeenCalled();
  expect(issues).toHaveLength(1);
  expect(issues[0]).toMatchObject({rule: "action-validation", severity: "error", path: '<action id="big">'});
  expect(issues[0].message).toContain('Action "big"');
  expect(issues[0].message).toContain("11 characters");
  expect(issues[0].message).toContain("limit is 10");
  expect(issues[0].message).toContain("GROOVY_MAX_ACTION_CHARS");
});

test("applies the size limit to function bodies, compiles neither alone nor injects an oversized function", async () => {
  mocks.limits = {maxActionChars: 10};
  const issues = await run(doc(`<function name="huge">${"y".repeat(11)}</function>`, action("a", "huge()")));
  expect(mocks.validateFunction).not.toHaveBeenCalled();
  expect(mocks.validateWithFunctions).toHaveBeenCalledWith("huge()", [], expect.anything());
  expect(issues.find(i => i.path === '<function name="huge">')).toMatchObject({
    severity: "error", message: expect.stringContaining("11 characters"),
  });
});

test("accepts exactly the limit of actions and functions per document, and rejects one more without any daemon call", async () => {
  mocks.limits = {maxActionsPerDocument: 3};
  expect(await run(doc(action("a", "1"), action("b", "2"), `<function name="f">3</function>`))).toEqual(
    [expect.objectContaining({severity: "warning"})],
  );
  expect(mocks.validateWithFunctions).toHaveBeenCalledTimes(2);

  mocks.validateWithFunctions.mockClear();
  mocks.validateFunction.mockClear();
  const issues = await run(doc(action("a", "1"), action("b", "2"), action("c", "3"), `<function name="f">4</function>`));
  expect(mocks.validateWithFunctions).not.toHaveBeenCalled();
  expect(mocks.validateFunction).not.toHaveBeenCalled();
  expect(issues).toHaveLength(1);
  expect(issues[0]).toMatchObject({rule: "action-validation", severity: "error"});
  expect(issues[0].message).toContain("4 actions and functions");
  expect(issues[0].message).toContain("limit is 3");
  expect(issues[0].message).toContain("GROOVY_MAX_ACTIONS_PER_DOCUMENT");
});

test("stops compiling once the request's character budget is spent, per document and shared", async () => {
  mocks.limits = {maxRequestChars: 25, maxActionChars: 100};
  // 10 + 10 = 20 fit; the third action (10 more) is 30 > 25.
  const issues = await run(doc(action("a", "x".repeat(10)), action("b", "x".repeat(10)), action("c", "x".repeat(10))));
  expect(mocks.validateWithFunctions).toHaveBeenCalledTimes(2);
  expect(issues).toHaveLength(1);
  expect(issues[0]).toMatchObject({severity: "error", path: '<action id="c">'});
  expect(issues[0].message).toContain("25 characters");
  expect(issues[0].message).toContain("GROOVY_MAX_REQUEST_CHARS");

  // The budget is exactly used up by 25 characters, one more is refused.
  mocks.validateWithFunctions.mockClear();
  expect(await run(doc(action("a", "x".repeat(25))))).toEqual([]);
  expect((await run(doc(action("a", "x".repeat(26))))).length).toBe(1);
});

test("spends a shared budget across documents of one request", async () => {
  mocks.limits = {maxActionChars: 100};
  const budget = new GroovyBudget(15);
  expect(await run(doc(action("a", "x".repeat(10))), {budget})).toEqual([]);
  expect(budget.used).toBe(10);
  mocks.validateWithFunctions.mockClear();
  const issues = await run(doc(action("a", "x".repeat(10))), {budget});
  expect(mocks.validateWithFunctions).not.toHaveBeenCalled();
  expect(issues[0].message).toContain("15 characters");
});

const chars = (calls: unknown[][]) => calls.reduce<number>((sum, [source, functions]) =>
  sum + (source as string).length + (functions as Array<{body: string}>).reduce((n, fn) => n + fn.body.length, 0), 0);

test("I1: each action is compiled with only the functions it can reach, transitively, in definition order", async () => {
  await run(doc(
    `<function name="outer">{ x -> inner(x) }</function>`,
    `<function name="unrelated">{ -> 1 }</function>`,
    `<function name="inner">{ x -> x }</function>`,
    action("a", "outer(1)"), action("b", "plain()"), action("c", "other.unrelated(2); unrelated"),
  ));
  const injected = mocks.validateWithFunctions.mock.calls.map(call => (call[1] as Array<{name: string}>).map(fn => fn.name));
  expect(injected).toEqual([["outer", "inner"], [], ["unrelated"]]);
});

test("I1: the R1 scenario (490 actions, 400 KB of functions) is refused by the budget after a couple of compiles, not run 490 times", async () => {
  const functions = Array.from({length: 7}, (_, i) => `<function name="f${i}">{ x -> ${"1 + ".repeat(14_000)}x } // ${i}</function>`);
  const calls = Array.from({length: 490}, (_, i) => action(`a${i}`, `f${i % 7}(1) + f${(i + 1) % 7}(2) + f${(i + 2) % 7}(3) + f${(i + 3) % 7}(4)`));
  const limits = {maxActionChars: 64 * 1024, maxRequestChars: 1024 * 1024, maxActionsPerDocument: 500};
  mocks.limits = limits;

  const issues = await run(doc(...functions, ...calls));

  const spent = chars(mocks.validateWithFunctions.mock.calls) + mocks.validateFunction.mock.calls.reduce((n, [body]) => n + (body as string).length, 0);
  expect(spent).toBeLessThanOrEqual(limits.maxRequestChars);
  expect(mocks.validateWithFunctions.mock.calls.length).toBeLessThan(10);
  const refused = issues.filter(i => i.severity === "error" && i.message.includes("GROOVY_MAX_REQUEST_CHARS"));
  expect(refused.length).toBeGreaterThan(480);
});

test("I1: injected function characters are charged per compile against the shared request budget", async () => {
  mocks.limits = {maxRequestChars: 100, maxActionChars: 100};
  const budget = new GroovyBudget(100);
  // function 30 (validated alone) + action 5 + its injected function 30 = 65 per first action; the second needs 35 more.
  const issues = await run(doc(`<function name="f">${"x".repeat(30)}</function>`, action("a", "f(1)  "), action("b", "f(2)  ")), {budget});
  expect(budget.used).toBeLessThanOrEqual(100);
  expect(mocks.validateWithFunctions).toHaveBeenCalledTimes(1);
  expect(issues.find(i => i.path === '<action id="b">')?.message).toContain("GROOVY_MAX_REQUEST_CHARS");
});

test("I2: code nested too deeply is an ordinary error issue and is never compiled or injected", async () => {
  const bomb = `[`.repeat(30_000) + `]`.repeat(30_000);
  const issues = await run(doc(
    `<function name="deep">{ -> ${bomb} }</function>`, `<function name="fine">{ -> 1 }</function>`,
    action("a", `def x = ${bomb}`), action("b", "fine()"),
  ), {});
  expect(mocks.validateFunction.mock.calls.map(call => call[0])).toEqual(["{ -> 1 }"]);
  expect(mocks.validateWithFunctions).toHaveBeenCalledTimes(1);
  expect(mocks.validateWithFunctions).toHaveBeenCalledWith("fine()", [{name: "fine", body: "{ -> 1 }"}], expect.anything());
  const nested = issues.filter(i => i.severity === "error" && /nested more than/.test(i.message));
  expect(nested.map(i => i.path)).toEqual(['<function name="deep">', '<action id="a">']);
});

import {randomUUID} from "node:crypto";
import {beforeEach, expect, test, vi} from "vitest";

const {getSchemaXsd} = vi.hoisted(() => ({getSchemaXsd: vi.fn()}));

vi.mock("../../src/ts/services/petriflow/petriflow-data.service", () => ({default: {getSchemaXsd}}));

import {ValidationService, type ValidationContext} from "../../src/ts/services/validation/validation.service";
import {GroovyBudget} from "../../src/ts/services/validation/groovy-budget";
import {abortError, ValidationUnavailableError} from "../../src/ts/services/validation/validation-errors";

const schema = `
  <xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">
    <xs:element name="document">
      <xs:complexType>
        <xs:sequence>
          <xs:element name="value" type="xs:string" minOccurs="0" />
        </xs:sequence>
      </xs:complexType>
    </xs:element>
  </xs:schema>
`;

beforeEach(() => {
  getSchemaXsd.mockReset().mockReturnValue(schema);
});

test("rejects malformed XML without loading an XSD or running semantic rules", async () => {
  const service = new ValidationService();
  const validateRule = vi.fn(() => []);
  service.registerRule({name: "test-rule", description: "test", validate: validateRule});

  const result = await service.validate("<document>", "1.2.3");

  expect(result.valid).toBe(false);
  expect(result.issues[0]).toMatchObject({rule: "xml", severity: "error"});
  expect(getSchemaXsd).not.toHaveBeenCalled();
  expect(validateRule).not.toHaveBeenCalled();
});

test("validates against the version schema and awaits rules in registration order", async () => {
  const service = new ValidationService();
  const order: string[] = [];
  service.registerRules([
    {
      name: "first",
      description: "first rule",
      validate: async (_doc, context) => {
        order.push(`first:${context.version}`);
        return [{rule: "first", severity: "warning", message: "review"}];
      },
    },
    {
      name: "second",
      description: "second rule",
      validate: (_doc, context) => {
        order.push(`second:${context.xml}`);
        return [];
      },
    },
  ]);

  const xml = "<document><value>ok</value></document>";
  const result = await service.validate(xml, "1.2.3");

  expect(getSchemaXsd).toHaveBeenCalledWith("1.2.3");
  expect(order).toEqual(["first:1.2.3", `second:${xml}`]);
  expect(result).toEqual({
    valid: true,
    issues: [{rule: "first", severity: "warning", message: "review"}],
  });
});

test("returns XSD errors and converts a thrown rule into an issue while continuing", async () => {
  const service = new ValidationService();
  const laterRule = vi.fn(() => []);
  service.registerRules([
    {name: "throws", description: "throws", validate: () => { throw new Error("broken rule"); }},
    {name: "later", description: "later", validate: laterRule},
  ]);

  const result = await service.validate("<document><unknown /></document>", "1.2.3");

  expect(result.valid).toBe(false);
  expect(result.issues.some((issue) => issue.rule === "xsd" && issue.severity === "error")).toBe(true);
  expect(result.issues).toContainEqual(expect.objectContaining({
    rule: "throws",
    severity: "error",
    message: 'Rule "throws" threw while validating: broken rule',
  }));
  expect(laterRule).toHaveBeenCalledOnce();
});

test("passes the application context to semantic rules", async () => {
  const service = new ValidationService();
  const seen: Array<string | undefined> = [];
  service.registerRule({
    name: "context",
    description: "records appId",
    validate: (_doc, context) => {
      seen.push(context.appId);
      return [];
    },
  });

  await service.validate("<document><value>ok</value></document>", "1.2.3", {appId: "app"});

  expect(seen).toEqual(["app"]);
});

test("passes source, abort signal and Groovy budget through to semantic rules", async () => {
  const service = new ValidationService();
  let seen: ValidationContext | undefined;
  service.registerRule({name: "spy", description: "spy", validate: (_doc, context) => { seen = context; return []; }});
  const signal = new AbortController().signal;
  const budget = new GroovyBudget(100);

  await service.validate("<document/>", "1.2.3", {source: "package", signal, budget});

  expect(seen).toMatchObject({source: "package", signal, budget});
  await service.validate("<document/>", "1.2.3");
  expect(seen?.source).toBeUndefined();
});

test("shares registered rules across default validation service module reloads", async () => {
  const firstModule = await import("../../src/ts/services/validation/validation.service");
  const first = firstModule.default;
  const ruleName = `registry-${randomUUID()}`;
  first.registerRule({name: ruleName, description: "registry test", validate: () => []});

  vi.resetModules();
  const reloadedModule = await import("../../src/ts/services/validation/validation.service");

  expect(reloadedModule.default).toBe(first);
  expect(reloadedModule.default.rules().map(({name}) => name)).toContain(ruleName);
});

test("rethrows infrastructure failures and aborts from a rule instead of reporting them as an invalid process", async () => {
  for (const failure of [new ValidationUnavailableError("busy"), abortError()]) {
    const service = new ValidationService();
    service.registerRule({name: "boom", description: "throws", validate: () => { throw failure; }});
    service.registerRule({name: "after", description: "must not matter", validate: () => []});
    await expect(service.validate("<document/>", "1.2.3")).rejects.toBe(failure);
  }
});

test("rethrows from an async rule too, while other rule exceptions stay error issues", async () => {
  const service = new ValidationService();
  service.registerRule({name: "async-busy", description: "d", validate: async () => { throw new ValidationUnavailableError("busy"); }});
  await expect(service.validate("<document/>", "1.2.3")).rejects.toBeInstanceOf(ValidationUnavailableError);

  const plain = new ValidationService();
  plain.registerRule({name: "plain", description: "d", validate: () => { throw new Error("oops"); }});
  const result = await plain.validate("<document/>", "1.2.3");
  expect(result.valid).toBe(false);
  expect(result.issues.at(-1)).toMatchObject({rule: "plain", message: expect.stringContaining("oops")});
});

test("rethrows an unavailable-validator error from another module copy as well", async () => {
  class OtherCopy extends Error { override name = "ValidationUnavailableError"; }
  const service = new ValidationService();
  service.registerRule({name: "other", description: "d", validate: () => { throw new OtherCopy("busy"); }});
  await expect(service.validate("<document/>", "1.2.3")).rejects.toBeInstanceOf(OtherCopy);
});

test("C1: a start tag with thousands of attributes is a normal xml issue answered in milliseconds, not a 30 s parse", async () => {
  const service = new ValidationService();
  const rule = vi.fn(() => []);
  service.registerRule({name: "never", description: "d", validate: rule});
  const xml = `<document ${Array.from({length: 100_000}, (_, i) => `a${i}=''`).join(" ")}/>`;

  const started = Date.now();
  const result = await service.validate(xml, "1.2.3");

  expect(Date.now() - started).toBeLessThan(1000);
  expect(result.valid).toBe(false);
  expect(result.issues).toEqual([expect.objectContaining({rule: "xml", severity: "error", message: expect.stringContaining("256")})]);
  expect(getSchemaXsd).not.toHaveBeenCalled();
  expect(rule).not.toHaveBeenCalled();
});

test("a DOCTYPE is refused as an xml issue; entities are never expanded", async () => {
  const service = new ValidationService();
  const result = await service.validate(`<!DOCTYPE document [<!ENTITY x SYSTEM "file:///etc/passwd">]><document><value>&x;</value></document>`, "1.2.3");
  expect(result.valid).toBe(false);
  expect(result.issues).toEqual([expect.objectContaining({rule: "xml", severity: "error", message: expect.stringContaining("DOCTYPE")})]);
});

test("M4: at most 200 issues are returned, with a final entry counting the rest; the result stays invalid", async () => {
  const service = new ValidationService();
  service.registerRule({
    name: "noisy", description: "d",
    validate: () => Array.from({length: 500}, (_, i) => ({rule: "noisy", severity: i < 450 ? "warning" as const : "error" as const, message: `issue ${i}`})),
  });
  const result = await service.validate("<document/>", "1.2.3");

  expect(result.valid).toBe(false); // errors exist, though all of them are past the cap
  expect(result.issues).toHaveLength(201);
  expect(result.issues[199]).toMatchObject({message: "issue 199"});
  expect(result.issues[200]).toMatchObject({severity: "error", message: expect.stringContaining("300 more issues omitted")});
});

test("M4: a valid result with only a few warnings is untouched", async () => {
  const service = new ValidationService();
  service.registerRule({name: "warn", description: "d", validate: () => [{rule: "warn", severity: "warning", message: "w"}]});
  const result = await service.validate("<document/>", "1.2.3");
  expect(result).toEqual({valid: true, issues: [{rule: "warn", severity: "warning", message: "w"}]});
});

test("a document over the size limit is refused here too, whoever called: the tool counts characters, not bytes", async () => {
  const service = new ValidationService();
  const rule = vi.fn(() => []);
  service.registerRule({name: "r", description: "r", validate: rule});
  // 600 000 characters of 2 bytes each: under the tool's 1 048 576-character limit, over 1 MiB in bytes.
  const xml = `<document><!--${"é".repeat(600_000)}--></document>`;
  const result = await service.validate(xml, "1.2.3");
  expect(result.valid).toBe(false);
  expect(result.issues).toEqual([expect.objectContaining({rule: "xml", severity: "error", message: expect.stringContaining("1 MiB")})]);
  expect(rule).not.toHaveBeenCalled();
  expect(getSchemaXsd).not.toHaveBeenCalled();
});

test("the event loop gets a turn between rules, so one big document cannot starve other requests", async () => {
  const service = new ValidationService();
  const seen: string[] = [];
  let turnTaken = false;
  setImmediate(() => { turnTaken = true; });
  service.registerRules([
    {name: "first", description: "sync", validate: () => { seen.push(`first:${turnTaken}`); return []; }},
    {name: "second", description: "sync", validate: () => { seen.push(`second:${turnTaken}`); return []; }},
  ]);

  await service.validate("<document/>", "1.2.3");

  // Rules that return synchronously used to be awaited in one go, with no turn for the event loop at all: a timer callback
  // queued before the run has to have fired by the time the second rule starts.
  expect(seen).toHaveLength(2);
  expect(seen[1]).toBe("second:true");
});

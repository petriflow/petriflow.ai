import {afterEach, beforeEach, expect, test, vi} from "vitest";

const mocks = vi.hoisted(() => ({validateWithFunctions: vi.fn(), validateFunction: vi.fn()}));

vi.mock("../../src/ts/services/petriflow/petriflow-data.service", () => ({
  default: {getSchemaXsd: () => `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:element name="document" type="xs:anyType"/></xs:schema>`},
}));
vi.mock("../../src/ts/services/validation/action-validation.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/ts/services/validation/action-validation.service")>();
  return {...actual, default: {validateWithFunctions: mocks.validateWithFunctions, validateFunction: mocks.validateFunction}};
});

import {ValidationService} from "../../src/ts/services/validation/validation.service";
import {actionValidationRule} from "../../src/ts/services/validation/rules/action-validation.rule";
import {createLogger, getLogger, setLogger} from "../../src/ts/services/core/logger.service";
import {ValidationUnavailableError} from "../../src/ts/services/validation/validation-errors";
import {LogCapture} from "./capture";

let out: LogCapture;
const previous = getLogger();
beforeEach(() => {
  out = new LogCapture();
  setLogger(createLogger({destination: out, level: "debug"}));
  mocks.validateWithFunctions.mockReset().mockResolvedValue({valid: true, issues: []});
  mocks.validateFunction.mockReset().mockResolvedValue({valid: true, issues: []});
});
afterEach(() => setLogger(previous));

const xml = `<document>
  <function name="helper">return 1</function>
  <function name="unused">return 2</function>
  <action id="a1">helper()</action>
  <action id="a2">helper()</action>
  <action id="a3">helper()</action>
</document>`;

test("one validation.completed event replaces the overlapping info lines", async () => {
  const service = new ValidationService();
  service.registerRule(actionValidationRule);
  await service.validate(xml, "1.2.3", {source: "package"});
  expect(out.lines.filter((line) => line.level === "info")).toHaveLength(1);
  const [event] = out.events("validation.completed");
  expect(event).toMatchObject({
    level: "info", source: "package", version: "1.2.3", valid: true, errors: 0, warnings: 1, actions: 3, functions: 2,
  });
  expect(event.duration_ms).toBeGreaterThanOrEqual(0);
});

test("source defaults to mcp and malformed XML is reported with zero counts", async () => {
  const service = new ValidationService();
  await service.validate("<document>", "1.2.3");
  expect(out.events("validation.completed")[0]).toMatchObject({source: "mcp", valid: false, errors: 1, actions: 0, functions: 0});
});

test("an unavailable validator emits no validation.completed (it is not a verdict)", async () => {
  const service = new ValidationService();
  service.registerRule(actionValidationRule);
  mocks.validateWithFunctions.mockRejectedValue(new ValidationUnavailableError("Groovy validator is busy; retry later"));
  await expect(service.validate(xml, "1.2.3")).rejects.toThrow(/busy/);
  expect(out.events("validation.completed")).toEqual([]);
});

test("the document content never reaches the log", async () => {
  const service = new ValidationService();
  service.registerRule(actionValidationRule);
  mocks.validateWithFunctions.mockResolvedValue({valid: false, issues: [{severity: "error", message: "boom"}]});
  await service.validate(`<document><action id="a">XMLSECRET()</action></document>`, "1.2.3");
  expect(out.raw.join("\n")).not.toContain("XMLSECRET");
});

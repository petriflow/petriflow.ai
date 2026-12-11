import {diag} from "@opentelemetry/api";
import {afterEach, beforeEach, expect, test, vi} from "vitest";
import {createLogger, getLogger, setLogger} from "../../src/ts/services/core/logger.service";
import {installDiagLogger} from "../../src/ts/telemetry/diag";
import {LogCapture} from "../logging/capture";

let out: LogCapture;
const previous = getLogger();
beforeEach(() => {
  out = new LogCapture();
  setLogger(createLogger({destination: out, level: "debug"}));
  installDiagLogger();
  vi.useFakeTimers({toFake: ["Date"]});
});
afterEach(() => {
  vi.useRealTimers();
  diag.disable();
  setLogger(previous);
});

test("SDK errors and warnings reach the application log as telemetry.diag", () => {
  diag.error("PeriodicExportingMetricReader: metrics export failed (error Error: connect ECONNREFUSED)", Object.assign(new Error("x"), {code: "ECONNREFUSED"}));
  diag.warn("Unsupported thing");
  const lines = out.events("telemetry.diag");
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatchObject({level: "error", error_name: "Error", error_code: "ECONNREFUSED"});
  expect(lines[1]).toMatchObject({level: "warn", detail: "Unsupported thing"});
});

test("info, debug and verbose diagnostics are dropped", () => {
  diag.info("noise");
  diag.debug("noise");
  diag.verbose("noise");
  expect(out.events("telemetry.diag")).toEqual([]);
});

test("a message class is logged once a minute, the next line says how many were dropped", () => {
  vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
  for (let attempt = 1; attempt <= 50; attempt++) diag.error(`export failed (attempt ${attempt})`);
  expect(out.events("telemetry.diag")).toHaveLength(1);
  diag.error("another problem entirely");
  expect(out.events("telemetry.diag")).toHaveLength(2);

  vi.setSystemTime(new Date("2030-01-01T00:01:01Z"));
  diag.error("export failed (attempt 51)");
  const lines = out.events("telemetry.diag");
  expect(lines).toHaveLength(3);
  expect(lines[2].suppressed).toBe(49);
});

test("the text is clipped and an exception dump is reduced to name and message (no stack, no payload)", () => {
  diag.error(JSON.stringify({name: "OTLPExporterError", message: "Bad Request", stack: "STACKSECRET at /srv/x.js", data: "BODYSECRET"}));
  diag.warn("x".repeat(5000));
  const [first, second] = out.events("telemetry.diag");
  expect(first.detail).toBe("OTLPExporterError: Bad Request");
  expect(out.raw[0]).not.toContain("STACKSECRET");
  expect(out.raw[0]).not.toContain("BODYSECRET");
  expect(second.detail).toHaveLength(200);
});

test("a flood of distinct message classes cannot grow the limiter without bound", () => {
  for (let i = 0; i < 2000; i++) diag.warn(`unique problem ${"a".repeat(i % 50)}-${String.fromCharCode(97 + (i % 26))}${i % 7}`);
  expect(out.events("telemetry.diag").length).toBeLessThanOrEqual(300);
});

import {spawnSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterAll, expect, test} from "vitest";

const dir = mkdtempSync(path.join(os.tmpdir(), "petriflow-noskips-"));
afterAll(() => rmSync(dir, {recursive: true, force: true}));

type Result = {status: string; title: string; fullName: string};
const file = (name: string, ...tests: Result[]) => ({name: `/repo/test/${name}`, assertionResults: tests});
const result = (status: string, title: string, group = "suite"): Result => ({status, title, fullName: `${group} ${title}`});

function run(...files: ReturnType<typeof file>[]) {
  return runAs({root: false}, ...files);
}

/** `root` stands for the uid the guard runs under (the same one the tests ran under in CI). */
function runAs(options: {root: boolean}, ...files: ReturnType<typeof file>[]) {
  const report = path.join(dir, `report-${Math.random()}.json`);
  writeFileSync(report, JSON.stringify({testResults: files}));
  const outcome = spawnSync(process.execPath, [path.resolve("scripts/ci-assert-no-skips.mjs"), report], {
    encoding: "utf8", env: {...process.env, CI_ASSERT_AS_ROOT: options.root ? "1" : "0"},
  });
  return {code: outcome.status, stderr: outcome.stderr};
}

test("passes when every guarded test ran, ignoring skips in other files", () => {
  expect(run(
    file("services/action-validation.groovy.test.ts", result("passed", "blocks annotations")),
    file("services/other.test.ts", result("skipped", "not guarded")),
  ).code).toBe(0);
});

test("fails when a Groovy, Valkey or integration test was skipped", () => {
  for (const name of ["services/action-validation.groovy.test.ts", "services/package-batch-valkey.test.ts",
    "integration/multi-instance.integration.test.ts", "integration/petriflow-singleton.integration.test.ts"]) {
    const outcome = run(file(name, result("passed", "a"), result("skipped", "b")));
    expect(outcome.code, name).toBe(1);
    expect(outcome.stderr).toContain("suite b");
  }
});

test("fails when the Helm chart tests were skipped (helm missing on the runner)", () => {
  const outcome = run(file("scripts/helm-chart.test.ts", result("passed", "a"), result("skipped", "b")));
  expect(outcome.code).toBe(1);
  expect(outcome.stderr).toContain("suite b");
});

test("fails when a guarded file ran no tests, or the report has no guarded file", () => {
  expect(run(file("services/action-validation.groovy.test.ts")).code).toBe(1);
  expect(run(file("services/other.test.ts", result("passed", "x"))).code).toBe(1);
});

test("allows the Valkey contract's clock tests to skip, but not the whole contract or other tests", () => {
  const contract = "valkey store valkey batch store contract";
  const clock = result("skipped", "touch slides the expiry window and ignores missing or expired batches", contract);
  const real = result("passed", "creates a batch with metadata and no processes", contract);
  expect(run(file("services/package-batch-valkey.test.ts", real, clock)).code).toBe(0);
  const listClock = result("skipped", "list() leaves out expired batches and is ordered by creation time", contract);
  expect(run(file("services/package-batch-valkey.test.ts", real, listClock)).code).toBe(0);

  const wholesale = result("skipped", "creates a batch with metadata and no processes", contract);
  const out = run(file("services/package-batch-valkey.test.ts", wholesale, clock));
  expect(out.code).toBe(1);
  expect(out.stderr).toContain("whole");

  expect(run(file("services/package-batch-valkey.test.ts", real, clock, result("skipped", "two stores racing"))).code).toBe(1);
  // a skipped non-clock contract test is not by design
  expect(run(file("services/package-batch-valkey.test.ts", real, result("skipped", "deletes live batches and reports missing ones", contract))).code).toBe(1);
});

test("also guards the hardening, telemetry e2e, abuse and root-sensitive files", () => {
  for (const name of ["services/action-validation.hardening.test.ts", "telemetry/e2e.test.ts", "abuse/flood.abuse.test.ts",
    "http/readiness.test.ts", "routes/application-package.route.test.ts", "services/package-batch-filesystem.test.ts"]) {
    const outcome = run(file(name, result("passed", "a"), result("skipped", "b")));
    expect(outcome.code, name).toBe(1);
  }
});

test("matches the path below test/, not the checkout directory", () => {
  const outcome = runAs({root: false}, {name: "/home/ci/groovy-integration/repo/test/services/other.test.ts", assertionResults: [result("skipped", "x")]});
  expect(outcome.stderr).toContain("no Groovy, Valkey");
  expect(outcome.code).toBe(1); // nothing guarded in the report, but the file is not treated as guarded
  expect(outcome.stderr).not.toContain("skipped: suite x");
});

test("the unwritable-directory tests may only be skipped when the tests ran as root", () => {
  const skipped = file("http/readiness.test.ts", result("passed", "a"),
    result("skipped", "a read-only directory fails readiness with failing:[batches]"));
  expect(runAs({root: false}, skipped).code).toBe(1);
  expect(runAs({root: true}, skipped).code).toBe(0);
  const other = file("http/readiness.test.ts", result("passed", "a"), result("skipped", "something else"));
  expect(runAs({root: true}, other).code).toBe(1);
});

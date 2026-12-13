#!/usr/bin/env node
// Fails when a test that must run in CI was skipped: a missing Groovy, Valkey or built server would otherwise turn
// the security regression tests green by silently skipping them.
// Usage: node scripts/ci-assert-no-skips.mjs <vitest --reporter=json report>
import {readFileSync} from "node:fs";

// Matched against the path below test/, so a checkout directory called "groovy-integration" does not guard every file.
// "helm" is the chart test, which skips itself when the helm binary is missing.
const GUARDED_FILES = /groovy|valkey|integration|multi-instance|hardening|telemetry|abuse|readiness|filesystem|application-package|helm/i;
// Tests that need an unprivileged uid (chmod does not stop root) skip themselves under root. That is acceptable only when
// the guard itself runs as root, i.e. the same CI job; CI_ASSERT_AS_ROOT overrides the uid for the script's own test.
const ROOT_ONLY = /read-only directory|unwritable|becomes unwritable/;
const runsAsRoot = () => process.env.CI_ASSERT_AS_ROOT ? process.env.CI_ASSERT_AS_ROOT === "1" : process.getuid?.() === 0;
const belowTest = name => name.replace(/^.*[\\/]test[\\/]/, "");
// The Valkey contract suite skips its clock-driven tests by design (Valkey tells the time itself); its other tests must run.
const BY_DESIGN = [{file: /package-batch-valkey/, title: /valkey batch store contract/}];
const NOT_RUN = new Set(["skipped", "pending", "todo", "disabled"]);

/** Problems found in a vitest JSON report; empty when every guarded test ran. */
export function findSkips(report) {
  const problems = [];
  let guardedFiles = 0;
  for (const file of report.testResults ?? []) {
    if (!GUARDED_FILES.test(belowTest(file.name))) continue;
    guardedFiles++;
    const tests = file.assertionResults ?? [];
    for (const rule of BY_DESIGN.filter(({file: pattern}) => pattern.test(file.name))) {
      const group = tests.filter(test => rule.title.test(test.fullName));
      if (group.length > 0 && !group.some(test => test.status === "passed")) {
        problems.push(`${file.name}: the whole "${rule.title.source}" group was skipped`);
      }
    }
    for (const test of tests) {
      if (!NOT_RUN.has(test.status)) continue;
      const allowed = test.status === "skipped" && (
        (isClockTest(test.title) && BY_DESIGN.some(rule => rule.file.test(file.name) && rule.title.test(test.fullName)))
        || (runsAsRoot() && ROOT_ONLY.test(test.fullName)));
      if (!allowed) problems.push(`${file.name}: ${test.status}: ${test.fullName}`);
    }
    if (tests.length === 0) problems.push(`${file.name}: no tests ran (the file was skipped or failed to load)`);
  }
  if (guardedFiles === 0) problems.push("no Groovy, Valkey or integration test file in the report");
  return problems;
}

// Titles of the contract tests that only make sense with a fake clock (see describePackageBatchStoreContract).
const CLOCK_TITLES = /expiry window|expires batches|reports unknown and expired|expired batch cannot|sweeps expired|touch slides|refresh keeps|absolute lifetime|sweep removes batches past|stop counting against|leaves out expired batches/;
const isClockTest = title => CLOCK_TITLES.test(title);

if (import.meta.url === `file://${process.argv[1]}`) {
  const problems = findSkips(JSON.parse(readFileSync(process.argv[2], "utf8")));
  if (problems.length > 0) {
    const shown = problems.slice(0, 20);
    const more = problems.length > shown.length ? `\n ... and ${problems.length - shown.length} more` : "";
    console.error(`Tests that must run in CI did not:\n - ${shown.join("\n - ")}${more}`);
    process.exit(1);
  }
  console.log("No guarded (Groovy, Valkey, integration, telemetry, abuse) test was skipped.");
}

import {defineConfig} from "vitest/config";

// Tests that start real servers or JVMs (Groovy daemons). Run in parallel they starve each other on a small CI runner or a
// busy laptop (a JVM warm-up then takes longer than the readiness waits), so they run one file at a time in their own project.
const heavy = [
  "test/integration/**/*.test.ts",
  "test/abuse/**/*.test.ts",
  "test/telemetry/e2e.test.ts",
  "test/telemetry/doc-metrics.test.ts",
  "test/services/action-validation.groovy*.test.ts",
  "test/services/action-validation.hardening.test.ts",
];

export default defineConfig({
  test: {
    environment: "node",
    // Several tests start real servers and JVMs; give them room on a busy CI runner or laptop.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // One Groovy daemon per test server is enough and halves the JVM load of the suite (the default pool is 2).
    env: {GROOVY_POOL_SIZE: "1"},
    projects: [
      {extends: true, test: {name: "unit", include: ["test/**/*.test.ts"], exclude: heavy}},
      {extends: true, test: {name: "heavy", include: heavy, fileParallelism: false}},
    ],
  },
});

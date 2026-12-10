import {afterAll, beforeAll, describe, expect, test} from "vitest";
import {isReady, mcpRpc, percentile, skipAbuse, sleep, startServer, validateAction, type AbuseServer} from "./helpers";

// V8 keeps its grown heap after a burst of 250 parallel requests (observed +120..155 MB, then a plateau).
const RSS_SLACK_KB = 250_000;

async function timed(run: () => Promise<unknown>): Promise<number> {
  const started = performance.now();
  await run();
  return performance.now() - started;
}

function summarize(label: string, samples: number[], wallMs: number) {
  const sorted = [...samples].sort((a, b) => a - b);
  const stats = {
    n: sorted.length, rps: Math.round((sorted.length / wallMs) * 1000),
    p50: Math.round(percentile(sorted, 50)), p95: Math.round(percentile(sorted, 95)), p99: Math.round(percentile(sorted, 99)),
  };
  console.info(`[abuse] ${label}: ${JSON.stringify(stats)} (ms)`);
  return stats;
}

describe.skipIf(skipAbuse)("abuse: request flood on /mcp", () => {
  let server: AbuseServer;
  let baselineRss = 0;

  beforeAll(async () => {
    server = await startServer();
    await validateAction(server, "def warm = 1");
    baselineRss = server.rssKb();
  }, 60_000);
  afterAll(async () => {
    await server?.stop();
  });

  test("h) 500 sequential tools/list calls keep a sane p95", async () => {
    const samples: number[] = [];
    const started = performance.now();
    for (let i = 0; i < 500; i++) {
      samples.push(await timed(async () => {
        const response = await mcpRpc(server, "tools/list", {}, i);
        expect(response.result.tools.length).toBeGreaterThan(5);
      }));
    }
    const stats = summarize("tools/list sequential", samples, performance.now() - started);
    // Generous bounds: a CI machine is slow; the real numbers are printed above and recorded in the report.
    expect(stats.p95).toBeLessThan(500);
    expect(await isReady(server)).toBe(true);
  }, 120_000);

  test("h) 50 parallel clients x 5 rounds of tools/list, with a validator caller riding along", async () => {
    const samples: number[] = [];
    const validatorSamples: number[] = [];
    const started = performance.now();
    for (let round = 0; round < 5; round++) {
      const rpc = Array.from({length: 50}, (_, i) => timed(async () => {
        const response = await mcpRpc(server, "tools/list", {}, round * 100 + i);
        expect(response.result.tools.length).toBeGreaterThan(5);
      }).then((ms) => samples.push(ms)));
      const validator = timed(() => validateAction(server, "def x = 1")).then((ms) => validatorSamples.push(ms));
      await Promise.all([...rpc, validator]);
    }
    const stats = summarize("tools/list 50 parallel", samples, performance.now() - started);
    const validatorStats = summarize("validate_action during the flood", validatorSamples, performance.now() - started);
    expect(stats.p95).toBeLessThan(5_000);
    expect(validatorStats.p95).toBeLessThan(5_000);
    expect(await isReady(server)).toBe(true);
  }, 120_000);

  test("memory plateaus: the same flood again does not grow the server further", async () => {
    await sleep(500);
    const afterFirst = server.rssKb();
    for (let round = 0; round < 5; round++) {
      await Promise.all(Array.from({length: 50}, (_, i) => mcpRpc(server, "tools/list", {}, round * 100 + i)));
    }
    await sleep(500);
    const afterSecond = server.rssKb();
    console.info(`[abuse] flood server RSS: baseline ${baselineRss} KiB, after flood ${afterFirst} KiB, after a second flood ${afterSecond} KiB`);
    // A leak would add the first flood's growth again; a plateau adds little.
    expect(afterSecond).toBeLessThan(afterFirst + 60_000);
    expect(afterSecond).toBeLessThan(baselineRss + RSS_SLACK_KB);
  }, 60_000);
});

#!/usr/bin/env node
// Plain-Node load generator for the Petriflow MCP server (no dependencies).
//
//   node scripts/load.mjs --url http://127.0.0.1:3000 --scenario mcp-read --concurrency 8 --duration 10
//   node scripts/load.mjs --self-test            # starts dist/ts/index.js itself and runs every scenario briefly
//
// Scenarios: mcp-read | validators | packaging-oneshot | packaging-batch | mixed
// Options:   --concurrency N (default 8)  --duration SECONDS (default 10)  --json FILE
//            --xff            send a different X-Forwarded-For per worker (server needs TRUST_PROXY=1) so per-client
//                             quotas do not make one load generator look like one abusive client
//            --payload-kib N  size of each uploaded process in the packaging scenarios (default 4)
//            --files N        process files per packaging request (default 4)
// Outcome classes: ok (2xx), shed (429/503, the server saying "busy": expected beyond capacity), error (anything else).
import {pathToFileURL} from "node:url";
import {mcpCall, packageForm, parseArgs, percentile, processXml, startLocalServer} from "./lib.mjs";

const SAMPLE_ACTION = "def total = 0\nfor (int i = 0; i < 10; i++) { total += i }\nreturn total";

/** One unit of work: resolves to the HTTP status of its slowest/failing step (0 = network error). */
function scenarios(url, {payloadKib, files}) {
  const identity = (worker) => ({"x-forwarded-for": `10.${(worker >> 8) & 255}.${worker & 255}.1`});
  const processes = (prefix) => Array.from({length: files}, (_, i) =>
    [`${prefix}-${i}`, processXml(`${prefix}-${i}`, payloadKib * 1024)]);
  const worst = (statuses) => statuses.find((s) => s >= 300 || s === 0) ?? statuses[0];

  const mcpRead = async (headers) => {
    const list = await mcpCall(url, "tools/list", {}, headers);
    return list.status;
  };
  const validators = async (headers, n) => {
    const call = n % 2 === 0
      ? await mcpCall(url, "tools/call", {name: "validate_action", arguments: {definition: SAMPLE_ACTION}}, headers)
      : await mcpCall(url, "tools/call", {name: "validate_process", arguments: {version: "latest", xml: processXml(`v${n}`)}}, headers);
    // A tool error ("validator busy") arrives as HTTP 200 with isError; count it as shed.
    return call.status === 200 && call.body.includes('"isError":true') ? 503 : call.status;
  };
  const oneshot = async (headers, n) => {
    const response = await fetch(`${url}/applications/package`, {method: "POST", headers, body: packageForm({processes: processes(`o${n}`)})});
    await response.arrayBuffer();
    return response.status;
  };
  const batch = async (headers, n) => {
    const base = `${url}/applications/package/batches`;
    const created = await fetch(base, {method: "POST", headers, body: packageForm({processes: []})});
    const info = await created.json().catch(() => ({}));
    if (created.status !== 201) return created.status;
    const added = await fetch(`${base}/${info.batchId}/processes`, {method: "POST", headers, body: packageForm({processes: processes(`b${n}`)})});
    await added.arrayBuffer();
    const done = await fetch(`${base}/${info.batchId}/complete`, {method: "POST", headers});
    await done.arrayBuffer();
    if (added.status !== 200) await fetch(`${base}/${info.batchId}`, {method: "DELETE", headers}).then((r) => r.arrayBuffer()).catch(() => {});
    return worst([added.status, done.status]);
  };
  const mixed = (headers, n) => {
    const roll = n % 20; // 60% read, 25% validators, 10% one-shot, 5% batch
    if (roll < 12) return mcpRead(headers, n);
    if (roll < 17) return validators(headers, n);
    if (roll < 19) return oneshot(headers, n);
    return batch(headers, n);
  };
  return {"mcp-read": mcpRead, validators, "packaging-oneshot": oneshot, "packaging-batch": batch, mixed, identity};
}

/** Runs `scenario` with `concurrency` workers for `duration` seconds and returns the statistics. */
export async function runScenario({url, scenario, concurrency = 8, duration = 10, xff = false, payloadKib = 4, files = 4}) {
  const table = scenarios(url, {payloadKib, files});
  const work = table[scenario];
  if (!work || scenario === "identity") throw new Error(`unknown scenario "${scenario}"`);

  const latencies = [];
  const classes = {ok: 0, shed: 0, error: 0};
  const statuses = {};
  const deadline = Date.now() + duration * 1000;
  let counter = 0;
  const started = performance.now();
  await Promise.all(Array.from({length: concurrency}, async (_, worker) => {
    const headers = xff ? table.identity(worker + 1) : {};
    while (Date.now() < deadline) {
      const t0 = performance.now();
      let status;
      try { status = await work(headers, counter++); } catch { status = 0; }
      latencies.push(performance.now() - t0);
      statuses[status] = (statuses[status] ?? 0) + 1;
      classes[status >= 200 && status < 300 ? "ok" : status === 429 || status === 503 ? "shed" : "error"]++;
    }
  }));
  const wallMs = performance.now() - started;
  const sorted = latencies.sort((a, b) => a - b);
  return {
    scenario, concurrency, durationSeconds: Math.round(wallMs / 100) / 10, requests: sorted.length,
    reqPerSec: Math.round((sorted.length / wallMs) * 10000) / 10,
    p50Ms: Math.round(percentile(sorted, 50)), p95Ms: Math.round(percentile(sorted, 95)), p99Ms: Math.round(percentile(sorted, 99)),
    ...classes, statuses,
  };
}

export function markdownTable(results) {
  const rows = results.map((r) => `| ${r.scenario} | ${r.concurrency} | ${r.requests} | ${r.reqPerSec} | ${r.p50Ms} | ${r.p95Ms} | ${r.p99Ms} | ${r.ok} | ${r.shed} | ${r.error} |`);
  return [
    "| scenario | conc | requests | req/s | p50 ms | p95 ms | p99 ms | ok | shed (429/503) | errors |",
    "|---|---|---|---|---|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const common = {
    concurrency: Number(args.concurrency ?? 8), duration: Number(args.duration ?? 10), xff: Boolean(args.xff),
    payloadKib: Number(args["payload-kib"] ?? 4), files: Number(args.files ?? 4),
  };
  let server;
  let url = args.url;
  let names = [args.scenario ?? "mcp-read"];
  if (args["self-test"]) {
    server = await startLocalServer();
    url = server.url;
    common.xff = true;
    common.duration = Number(args.duration ?? 5);
    names = ["mcp-read", "validators", "packaging-oneshot", "packaging-batch", "mixed"];
  }
  if (!url) { console.error("usage: load.mjs --url <base url> --scenario <name> [--concurrency N --duration S --json FILE] | --self-test"); process.exit(2); }

  try {
    const results = [];
    for (const scenario of names) {
      const result = await runScenario({url, scenario, ...common});
      results.push(result);
      console.error(`${scenario}: ${result.reqPerSec} req/s, p95 ${result.p95Ms} ms, ${result.error} errors`);
    }
    console.log(markdownTable(results));
    if (typeof args.json === "string") {
      const {writeFileSync} = await import("node:fs");
      writeFileSync(args.json, `${JSON.stringify({url, results}, null, 2)}\n`);
    }
    if (results.some((r) => r.error > 0)) process.exitCode = 1;
  } finally {
    await server?.stop();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

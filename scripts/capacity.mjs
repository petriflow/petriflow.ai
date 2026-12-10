#!/usr/bin/env node
// Measures peak memory and CPU of a running Petriflow server under controlled load, to fill the sizing formula
// of docs/operations/deployment-contract.md. Copy the results into docs/operations/capacity.md by hand; how the numbers
// are produced is described in internal-docs/load-and-abuse-testing.md.
//
//   node scripts/capacity.mjs --self-test [--out capacity.json]           spawn dist/ts/index.js and measure it
//   node scripts/capacity.mjs --url http://host:3000 --pid 1234 [--out f]   an already running local server (process tree)
//   node scripts/capacity.mjs --url http://host:3000 --container NAME [--runtime podman|docker] [--out f]
//
// Options: --steady SECONDS (default 60)   --upload-mib N (default 20)   --phase SECONDS (default 8)
// The target must run with TRUST_PROXY=1 and PACKAGE_MAX_UPLOADS_PER_CLIENT=0 (and PACKAGE_MAX_CONCURRENT_UPLOADS >= 3):
// the generator sends X-Forwarded-For per worker so the per-client quotas do not shed the load being measured.
// Phases:  idle -> M concurrent uploads of --upload-mib (1,2,3) -> N concurrent validate_action (1,2,4,8) -> steady mixed load.
// Uploads run before the validators so their growth is not mixed up with the Groovy JVMs warming to their heap size;
// "growth in phase" is the peak minus the first sample of the phase (heaps that were already grown by an earlier phase do not count again).
// "pid" mode measures Node plus its Groovy JVM children from /proc; "container" mode measures the whole container cgroup.
import {execFileSync} from "node:child_process";
import {writeFileSync} from "node:fs";
import {containerSampler, parseArgs, pidSampler, processXml, sleep, startLocalServer, startSampling, mcpCall, packageForm} from "./lib.mjs";
import {runScenario} from "./load.mjs";

const MiB = 1024 * 1024;
const fmt = (n, digits = 0) => n.toFixed(digits);

/** `files` process documents, together about `mib` MiB, each below the 5 MiB per-file default. */
function uploadBody(mib, tag) {
  const files = Math.ceil(mib / 4.5);
  const pad = Math.floor((mib * MiB) / files) - 400;
  return () => packageForm({processes: Array.from({length: files}, (_, i) => [`${tag}-${i}`, processXml(`${tag}-${i}`, pad)])});
}

async function uploads(url, concurrency, rounds, mib) {
  const statuses = {};
  for (let round = 0; round < rounds; round++) {
    await Promise.all(Array.from({length: concurrency}, async (_, worker) => {
      const response = await fetch(`${url}/applications/package`, {
        method: "POST", headers: {"x-forwarded-for": `10.9.${round}.${worker + 1}`}, body: uploadBody(mib, `u${round}-${worker}`)(),
      });
      await response.arrayBuffer();
      statuses[response.status] = (statuses[response.status] ?? 0) + 1;
    }));
  }
  return statuses;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const phaseSeconds = Number(args.phase ?? 8);
  const steadySeconds = Number(args.steady ?? 60);
  const uploadMib = Number(args["upload-mib"] ?? 20);

  let server;
  let url = args.url;
  let sample;
  let target;
  if (args["self-test"]) {
    server = await startLocalServer();
    url = server.url;
    sample = pidSampler(server.pid);
    target = `local process tree of pid ${server.pid} (Node + Groovy JVMs)`;
  } else if (args.container) {
    const runtime = args.runtime ?? (commandExists("podman") ? "podman" : "docker");
    sample = containerSampler(runtime, args.container);
    target = `container ${args.container} via ${runtime} stats`;
  } else if (args.pid) {
    sample = pidSampler(Number(args.pid));
    target = `local process tree of pid ${args.pid}`;
  }
  if (!url || !sample) {
    console.error("usage: capacity.mjs --self-test | --url URL (--pid PID | --container NAME) [--out FILE] [--steady S] [--upload-mib N]");
    process.exit(2);
  }

  const rows = [];
  /** Runs `work` while sampling; peaks are absolute, "delta" is relative to the idle phase. */
  const phase = async (name, work) => {
    const sampling = startSampling(sample, 500);
    const t0 = Date.now();
    let detail;
    let stats;
    // Stopping in a finally: when `work` throws the sampling loop must not keep running until the process exits.
    try { detail = await work(); } finally { stats = await sampling.stop(); }
    const row = {phase: name, seconds: Math.round((Date.now() - t0) / 100) / 10, ...stats, detail};
    rows.push(row);
    console.error(`${name}: peak ${fmt(row.rssPeakMb)} MiB, cpu mean ${fmt(row.cpuMeanPercent)}% peak ${fmt(row.cpuPeakPercent)}%`);
    return row;
  };

  try {
    // Warm up: the first compile and the first parse pay one-off JIT/class loading costs that are not per-call costs.
    await mcpCall(url, "tools/call", {name: "validate_action", arguments: {definition: "def warm = 1"}});
    await sleep(1000);

    const idle = await phase("idle", () => sleep(3000));

    for (const m of [1, 2, 3]) {
      await phase(`upload ${uploadMib} MiB x${m}`, async () => {
        const statuses = await uploads(url, m, 3, uploadMib);
        return {statuses};
      });
    }

    const action = Array.from({length: 40}, (_, i) => `def v${i} = ${i} * 2\nif (v${i} > 10) { v${i} += 1 }`).join("\n");
    for (const n of [1, 2, 4, 8]) {
      await phase(`validate_action x${n}`, async () => {
        const deadline = Date.now() + phaseSeconds * 1000;
        let calls = 0;
        await Promise.all(Array.from({length: n}, async () => {
          while (Date.now() < deadline) {
            await mcpCall(url, "tools/call", {name: "validate_action", arguments: {definition: action}});
            calls++;
          }
        }));
        return {calls, perSecond: Math.round(calls / phaseSeconds)};
      });
    }

    await phase(`steady mixed ${steadySeconds}s`, async () => {
      const result = await runScenario({url, scenario: "mixed", concurrency: 8, duration: steadySeconds, xff: true});
      return {reqPerSec: result.reqPerSec, p95Ms: result.p95Ms, p99Ms: result.p99Ms, ok: result.ok, shed: result.shed, error: result.error};
    });
  } finally {
    await server?.stop();
  }

  const idleMb = rows[0].rssPeakMb;
  const lines = [
    `Target: ${target}. Idle (after warm-up): ${fmt(idleMb)} MiB.`,
    "",
    "| phase | peak RSS MiB | growth in phase MiB | per unit MiB | Node-only peak MiB | Node-only growth MiB | CPU mean % | CPU peak % | notes |",
    "|---|---|---|---|---|---|---|---|---|",
  ];
  for (const row of rows) {
    const unit = /x(\d+)$/.exec(row.phase)?.[1];
    const growth = row.rssPeakMb - row.rssStartMb;
    const nodeGrowth = row.nodeRssPeakMb - row.nodeRssStartMb;
    const isLoad = row.phase !== "idle";
    const node = row.nodeRssPeakMb > 0;
    lines.push(`| ${row.phase} | ${fmt(row.rssPeakMb)} | ${isLoad ? fmt(growth) : "-"} | ${unit && isLoad ? fmt(growth / Number(unit)) : "-"} | ${node ? fmt(row.nodeRssPeakMb) : "n/a"} | ${node && isLoad ? fmt(nodeGrowth) : "n/a"} | ${fmt(row.cpuMeanPercent)} | ${fmt(row.cpuPeakPercent)} | ${row.detail ? JSON.stringify(row.detail) : ""} |`);
  }
  console.log(lines.join("\n"));
  console.log("\nCPU % is of one core (200 % = two cores busy). Memory is resident set, sampled every 500 ms (Node-only columns exist in pid/self-test mode): a peak shorter than that can be missed.");
  if (typeof args.out === "string") writeFileSync(args.out, `${JSON.stringify({target, uploadMib, rows}, null, 2)}\n`);
}

function commandExists(name) {
  try { execFileSync(name, ["--version"], {stdio: "ignore"}); return true; } catch { return false; }
}

await main();

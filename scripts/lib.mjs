// Shared helpers of scripts/load.mjs and scripts/capacity.mjs. Plain Node, no dependencies.
import {execFile, spawn} from "node:child_process";
import {mkdtempSync, readdirSync, readFileSync, rmSync} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {promisify} from "node:util";

const execFileAsync = promisify(execFile);

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `--key value` / `--flag` command line into an object; numbers stay strings, callers convert. */
export function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) args[key] = true;
    else { args[key] = next; i++; }
  }
  return args;
}

export function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

export async function getFreePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const {port} = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * Starts the built server (`dist/ts/index.js`) for a self-test. Per-client quotas are off and one proxy hop is trusted,
 * so a load generator that sends X-Forwarded-For looks like many clients.
 */
export async function startLocalServer({serverPath = "dist/ts/index.js", env = {}} = {}) {
  const port = await getFreePort();
  const internalPort = await getFreePort();
  const root = mkdtempSync(path.join(os.tmpdir(), "petriflow-load-"));
  const child = spawn(process.execPath, [path.resolve(serverPath)], {
    env: {
      ...process.env,
      HOST: "127.0.0.1", PORT: String(port), INTERNAL_HOST: "127.0.0.1", INTERNAL_PORT: String(internalPort),
      PETRIFLOW_MODE: "LOCAL", LOG_LEVEL: "silent", TRUST_PROXY: "1",
      PACKAGE_MAX_UPLOADS_PER_CLIENT: "0", PACKAGE_MAX_BATCHES_PER_CLIENT: "0", PACKAGE_MAX_BATCHES: "50", PACKAGE_MAX_CONCURRENT_UPLOADS: "16",
      PACKAGE_BATCH_DIR: path.join(root, "batches"),
      PETRIFLOW_STORAGE_DIR: path.join(root, "storage"), PETRIFLOW_CACHE_FILE: path.join(root, "cache.json"),
      SHUTDOWN_DELAY_MS: "0", SHUTDOWN_GRACE_MS: "3000",
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const server = {
    url: `http://127.0.0.1:${port}`, internalUrl: `http://127.0.0.1:${internalPort}`, pid: child.pid,
    async stop() {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        let timer;
        await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(resolve, 8000); })]);
        clearTimeout(timer); // a pending 8 s timer would delay the process exit after a clean stop
        child.kill("SIGKILL");
      }
      rmSync(root, {recursive: true, force: true});
    },
  };
  for (let attempt = 0; attempt < 300; attempt++) {
    if (child.exitCode !== null) {
      rmSync(root, {recursive: true, force: true});
      throw new Error(`server exited early: ${stderr}`);
    }
    try {
      if ((await fetch(`${server.internalUrl}/ready`)).status === 200) return server;
    } catch { /* starting */ }
    await sleep(100);
  }
  await server.stop();
  throw new Error(`server did not become ready: ${stderr}`);
}

// ---- request builders ----

/** A valid process document; `padBytes` of XML comment make it as large as an upload test needs. */
export function processXml(id, padBytes = 0) {
  const pad = padBytes > 0 ? `<!-- ${"x".repeat(padBytes)} -->` : "";
  return `<document><id>app/${id}</id><version>1.0.0</version><initials>ABC</initials><title>T</title>` +
    `<transition><id>t1</id><x>0</x><y>0</y><label>T</label></transition>${pad}</document>`;
}

export function packageForm({processes, validate = false}) {
  const form = new FormData();
  for (const [key, value] of Object.entries({appId: "app", name: "App", version: "1.0.0", validate: String(validate)})) form.append(key, value);
  for (const [name, xml] of processes) form.append("files", new Blob([xml], {type: "application/xml"}), `${name}.xml`);
  return form;
}

let rpcId = 0;
export async function mcpCall(url, method, params, headers = {}) {
  const response = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: {accept: "application/json, text/event-stream", "content-type": "application/json", ...headers},
    body: JSON.stringify({jsonrpc: "2.0", id: ++rpcId, method, params}),
  });
  const body = await response.text();
  return {status: response.status, body};
}

// ---- resource sampling ----

const CLK_TCK = 100; // sysconf(_SC_CLK_TCK) is 100 on every Linux the CI and the image use

function readProcTable() {
  const table = new Map();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      // The command name is in parentheses and may contain spaces: split after the last ")".
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const status = readFileSync(`/proc/${entry}/status`, "utf8");
      table.set(Number(entry), {
        ppid: Number(fields[1]), ticks: Number(fields[11]) + Number(fields[12]),
        rssKb: Number(/^VmRSS:\s+(\d+) kB/m.exec(status)?.[1] ?? 0), name: /^Name:\s+(\S+)/m.exec(status)?.[1] ?? "",
      });
    } catch { /* the process exited while we read it */ }
  }
  return table;
}

/** Node plus all its descendants (the Groovy JVMs are the bulk of the memory), read from /proc. */
export function pidSampler(rootPid) {
  return async () => {
    const table = readProcTable();
    const tree = [];
    const visit = (pid) => {
      const proc = table.get(pid);
      if (!proc) return;
      tree.push({pid, ...proc});
      for (const [child, info] of table) if (info.ppid === pid) visit(child);
    };
    visit(rootPid);
    const node = tree.find((proc) => proc.pid === rootPid);
    return {
      at: Date.now(),
      rssKb: tree.reduce((sum, proc) => sum + proc.rssKb, 0),
      nodeRssKb: node?.rssKb ?? 0,
      cpuSeconds: tree.reduce((sum, proc) => sum + proc.ticks, 0) / CLK_TCK,
    };
  };
}

const UNITS = {b: 1, kb: 1e3, mb: 1e6, gb: 1e9, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3};
function parseBytes(text) {
  const match = /^([\d.]+)\s*([A-Za-z]+)$/.exec(text.trim());
  return match ? Number(match[1]) * (UNITS[match[2].toLowerCase()] ?? 1) : 0;
}

/** Whole container (cgroup) through `podman|docker stats`; CPU is the runtime's own percentage of one core. */
export function containerSampler(runtime, name) {
  return async () => {
    const {stdout} = await execFileAsync(runtime, ["stats", "--no-stream", "--format", "{{.MemUsage}}|{{.CPUPerc}}", name]);
    const [memory, cpu] = stdout.trim().split("|");
    const rssKb = parseBytes(memory.split("/")[0]) / 1024;
    return {at: Date.now(), rssKb, nodeRssKb: 0, cpuPercent: Number.parseFloat(cpu)};
  };
}

/** Samples every `intervalMs` until `stop()`; returns peaks and the mean CPU in percent of one core. */
export function startSampling(sample, intervalMs = 500) {
  const samples = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      try { samples.push(await sample()); } catch { /* the target may be briefly unreadable */ }
      await sleep(intervalMs);
    }
  })();
  return {
    async stop() {
      running = false;
      await loop;
      const rss = samples.map((s) => s.rssKb);
      let cpuPeak = 0;
      let cpuMean = 0;
      const intervals = [];
      for (let i = 1; i < samples.length; i++) {
        const dt = (samples[i].at - samples[i - 1].at) / 1000;
        const percent = samples[i].cpuPercent ?? ((samples[i].cpuSeconds - samples[i - 1].cpuSeconds) / dt) * 100;
        if (Number.isFinite(percent)) intervals.push(percent);
      }
      if (intervals.length) { cpuPeak = Math.max(...intervals); cpuMean = intervals.reduce((a, b) => a + b, 0) / intervals.length; }
      return {
        samples: samples.length, rssStartMb: samples.length ? samples[0].rssKb / 1024 : 0, nodeRssStartMb: (samples[0]?.nodeRssKb ?? 0) / 1024, rssPeakMb: rss.length ? Math.max(...rss) / 1024 : 0, rssEndMb: rss.length ? rss[rss.length - 1] / 1024 : 0,
        nodeRssPeakMb: Math.max(0, ...samples.map((s) => s.nodeRssKb)) / 1024, cpuPeakPercent: cpuPeak, cpuMeanPercent: cpuMean,
      };
    },
  };
}

import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {expect, test} from "vitest";

/**
 * The metric tables and alert queries in docs/operations/observability.md must name series the built server really exposes:
 * scrape /metrics after some traffic and check every documented name, unit and label (an alert on a name that does not
 * exist never fires). Needs `PETRIFLOW_TEST_SERVER_PATH=dist/ts/index.js` and Groovy (validate_process).
 */
const serverPath = process.env.PETRIFLOW_TEST_SERVER_PATH;
const hasGroovy = spawnSync("groovy", ["--version"]).status === 0;
const doc = readFileSync(path.resolve(__dirname, "../../docs/operations/observability.md"), "utf8");

/** Counters and histograms only get a series when first recorded; these need a fault we do not provoke here. */
const NEEDS_A_FAULT = new Set(["groovy.job.timeouts", "groovy.daemon.restarts"]);
const PROMQL_WORDS = new Set(["histogram_quantile", "label_replace", "label_join"]);

interface DocMetric {name: string; type: string; unit: string; labels: string[]; prom: string}

function section(title: string): string {
  const start = doc.indexOf(`\n## ${title}`);
  const end = doc.indexOf("\n## ", start + 1);
  return doc.slice(start, end === -1 ? undefined : end);
}
const rows = (text: string) => text.split("\n").filter((line) => line.startsWith("| ") && !line.startsWith("| ---") && !line.startsWith("|---")).slice(1)
  .map((line) => line.split(/(?<!\\)\|/).slice(1, -1).map((cell) => cell.trim()));
const ticks = (cell: string) => [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1]);

function docMetrics(): DocMetric[] {
  return rows(section("Metrics")).map(([metric, type, unit, labels]) => {
    const name = ticks(metric)[0];
    const base = name.replace(/\./g, "_");
    return {name, type, unit: ticks(unit)[0] ?? unit, labels: ticks(labels), prom: type === "counter" ? `${base}_total` : base};
  });
}

function parseScrape(body: string) {
  const labels = new Map<string, Set<string>>();
  const units = new Map<string, string>();
  for (const line of body.split("\n")) {
    const unit = /^# UNIT (\S+) (\S+)/.exec(line);
    if (unit) units.set(unit[1], unit[2]);
    const series = /^([a-zA-Z_:][a-zA-Z0-9_:]*)\{([^}]*)\}/.exec(line) ?? /^([a-zA-Z_:][a-zA-Z0-9_:]*) /.exec(line);
    if (!series || line.startsWith("#")) continue;
    const set = labels.get(series[1]) ?? new Set<string>();
    for (const key of (series[2] ?? "").matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)=/g)) set.add(key[1]);
    labels.set(series[1], set);
  }
  return {labels, units};
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const {port} = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function scrapeAfterTraffic(): Promise<string> {
  const [port, internalPort] = [await freePort(), await freePort()];
  const dir = mkdtempSync(path.join(os.tmpdir(), "petriflow-docmetrics-"));
  const child: ChildProcess = spawn(process.execPath, [path.resolve(serverPath!)], {
    env: {
      ...process.env, HOST: "127.0.0.1", PORT: String(port), INTERNAL_HOST: "127.0.0.1", INTERNAL_PORT: String(internalPort),
      PETRIFLOW_MODE: "LOCAL", GROOVY_POOL_SIZE: "1", LOG_LEVEL: "warn", SHUTDOWN_DELAY_MS: "0",
      PETRIFLOW_STORAGE_DIR: path.join(dir, "storage"), PETRIFLOW_CACHE_FILE: path.join(dir, "cache.json"), PACKAGE_BATCH_DIR: path.join(dir, "batches"),
      OTEL_METRICS_EXPORTER: "prometheus", OTEL_TRACES_EXPORTER: "none",
      ADMIN_TOKEN: "doc-metrics-admin-token-0123456789abcdef",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr?.on("data", (chunk) => { output += chunk.toString(); });
  const base = `http://127.0.0.1:${port}`;
  const call = (name: string, args: Record<string, unknown>) => fetch(`${base}/mcp`, {
    method: "POST",
    headers: {accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-06-18"},
    body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "tools/call", params: {name, arguments: args}}),
  }).then((response) => response.text());
  try {
    for (let attempt = 0; ; attempt++) {
      if (child.exitCode !== null || attempt > 1200) throw new Error(`server not ready: ${output}`);
      try { if ((await fetch(`http://127.0.0.1:${internalPort}/ready`)).ok) break; } catch { /* starting */ }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await call("list_versions", {});
    await call("validate_process", {xml: "<document/>", version: "latest"});
    await fetch(`${base}/applications/package`, {method: "POST"}); // rejected: package.rejected
    const form = new FormData();
    form.set("appId", "app");
    form.set("name", "App");
    form.set("version", "1.0.0");
    form.append("files", new Blob(["<document><id>app/p</id></document>"], {type: "application/xml"}), "p.xml");
    const built = await fetch(`${base}/applications/package`, {method: "POST", body: form});
    expect(built.status, "a package is built (package.bytes)").toBe(200);
    await built.arrayBuffer();
    // An admin action, so admin.actions has a series (a harmless one: nothing is changed).
    const swept = await fetch(`http://127.0.0.1:${internalPort}/admin/batches/sweep`, {
      method: "POST", headers: {authorization: "Bearer doc-metrics-admin-token-0123456789abcdef"},
    });
    expect(swept.status, "an admin action is counted (admin.actions)").toBe(200);
    const scrape = await fetch(`http://127.0.0.1:${internalPort}/metrics`);
    expect(scrape.status).toBe(200);
    return await scrape.text();
  } finally {
    child.kill("SIGTERM");
    await Promise.race([new Promise<void>((resolve) => child.once("exit", () => resolve())), new Promise<void>((resolve) => setTimeout(resolve, 5000))]);
    child.kill("SIGKILL");
    rmSync(dir, {recursive: true, force: true});
  }
}

test("the documentation tables parse into something checkable", () => {
  const metrics = docMetrics();
  expect(metrics.length).toBeGreaterThanOrEqual(16);
  expect(metrics.find((metric) => metric.name === "http.server.request.duration")?.labels).toContain("http_response_status_code");
  expect(rows(section("Dashboards and alerts")).length).toBeGreaterThanOrEqual(10);
});

test.skipIf(!serverPath || !hasGroovy)("every metric, unit, label and alert query in observability.md exists in the real /metrics output", async () => {
  const {labels, units} = parseScrape(await scrapeAfterTraffic());
  const documented = docMetrics();
  const known = new Set<string>(labels.keys());
  for (const metric of documented) {
    if (NEEDS_A_FAULT.has(metric.name)) { known.add(metric.prom); continue; }
    // A histogram's series are <name>_bucket/_sum/_count; counters and gauges carry the bare name.
    const series = metric.type === "histogram" ? `${metric.prom}_count` : metric.prom;
    expect(labels.has(series), `${metric.name} is exposed as ${series}`).toBe(true);
    expect(units.get(metric.prom), `unit of ${metric.name}`).toBe(metric.unit);
    for (const label of metric.labels) expect(labels.get(series)?.has(label), `${metric.name} has label ${label}`).toBe(true);
  }

  // Alert signals: every metric name in a query exists, every selector label exists on the selected series.
  for (const [alert, signal] of rows(section("Dashboards and alerts"))) {
    for (const query of ticks(signal)) {
      const bare = query.replace(/"[^"]*"/g, '""');
      for (const [, name, selector] of bare.matchAll(/([a-z][a-z0-9_]*)\{([^}]*)\}/g)) {
        expect(known.has(name), `${alert}: unknown metric ${name}`).toBe(true);
        const present = labels.get(name);
        if (!present) continue; // documented as needing a fault: nothing to compare yet
        for (const [, label] of selector.matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:=~|!~|!=|=)/g)) expect(present.has(label), `${alert}: ${name} has no label ${label}`).toBe(true);
      }
      const withoutSelectors = bare.replace(/\{[^}]*\}/g, "");
      const names = [...withoutSelectors.replace(/\bby\s*\([^)]*\)/g, "").matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g)].map((match) => match[0]).filter((name) => !PROMQL_WORDS.has(name));
      for (const name of names) expect(known.has(name), `${alert}: unknown metric ${name}`).toBe(true);
      for (const [, list] of withoutSelectors.matchAll(/\bby\s*\(([^)]*)\)/g)) {
        for (const label of list.split(",").map((entry) => entry.trim()).filter(Boolean)) {
          expect([...labels.values()].some((set) => set.has(label)), `${alert}: no series has label ${label}`).toBe(true);
        }
      }
    }
  }
}, 180_000);

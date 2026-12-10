import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {expect, test} from "vitest";

/**
 * Against the built server (`PETRIFLOW_TEST_SERVER_PATH=dist/ts/index.js`): the SDK is preloaded with
 * `NODE_OPTIONS=--require .../telemetry.js`, spans and metrics go to a fake OTLP/HTTP collector in this process.
 */
const serverPath = process.env.PETRIFLOW_TEST_SERVER_PATH;
const hasGroovy = spawnSync("groovy", ["--version"]).status === 0;
const telemetryPath = serverPath ? path.join(path.dirname(path.resolve(serverPath)), "telemetry", "telemetry.js") : "";

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const {port} = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface OtlpSpan {name: string; traceId: string; spanId: string; parentSpanId?: string; kind: number; attributes: Array<{key: string; value: Record<string, any>}>}

async function collector() {
  const spans: OtlpSpan[] = [];
  const metrics: any[] = [];
  const resources: Array<Array<{key: string; value: Record<string, any>}>> = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      for (const rs of body.resourceSpans ?? []) {
        resources.push(rs.resource?.attributes ?? []);
        for (const scope of rs.scopeSpans ?? []) spans.push(...scope.spans);
      }
      for (const rm of body.resourceMetrics ?? []) for (const scope of rm.scopeMetrics ?? []) metrics.push(...scope.metrics);
      response.writeHead(200, {"content-type": "application/json"}).end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    spans, metrics, resources,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

const attr = (span: OtlpSpan, key: string) => {
  const value = span.attributes.find((a) => a.key === key)?.value;
  return value && (value.stringValue ?? value.intValue ?? value.boolValue ?? value.doubleValue);
};
const waitFor = async (predicate: () => boolean, ms = 10_000) => {
  for (const start = Date.now(); Date.now() - start < ms;) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

test.skipIf(!serverPath)("with no OTEL_* env the preload loads no OpenTelemetry package at all", () => {
  const probe = "console.log(JSON.stringify(Object.keys(require.cache).filter((k) => k.includes('@opentelemetry') || k.includes('@fastify/otel'))))";
  const run = (env: Record<string, string>) => spawnSync(process.execPath, ["--require", telemetryPath, "-e", probe], {
    env: {PATH: process.env.PATH ?? "", ...env}, encoding: "utf8",
  });
  const idle = run({});
  expect(idle.status, idle.stderr).toBe(0);
  expect(JSON.parse(idle.stdout)).toEqual([]);

  // Switched off or "none" is just as cheap.
  for (const env of [{OTEL_SDK_DISABLED: "true", OTEL_TRACES_EXPORTER: "console"}, {OTEL_SDK_DISABLED: "false", OTEL_TRACES_EXPORTER: "none"}]) {
    expect(JSON.parse(run(env).stdout)).toEqual([]);
  }

  // Control: the same probe does load the SDK when asked to.
  const active = run({OTEL_TRACES_EXPORTER: "console"});
  expect(active.status, active.stderr).toBe(0);
  expect(JSON.parse(active.stdout).some((file: string) => file.includes("@opentelemetry/sdk-node"))).toBe(true);
}, 30_000);

async function withTelemetryServer(env: Record<string, string>, run: (ctx: {baseUrl: string; output: () => string; collector: Awaited<ReturnType<typeof collector>>}) => Promise<void>) {
  const [port, internalPort] = [await freePort(), await freePort()];
  const dir = mkdtempSync(path.join(os.tmpdir(), "petriflow-otel-"));
  const sink = await collector();
  const child: ChildProcess = spawn(process.execPath, [path.resolve(serverPath!)], {
    env: {
      ...process.env, HOST: "127.0.0.1", PORT: String(port), INTERNAL_HOST: "127.0.0.1", INTERNAL_PORT: String(internalPort),
      PETRIFLOW_MODE: "LOCAL", GROOVY_POOL_SIZE: "1", LOG_LEVEL: "info", SHUTDOWN_DELAY_MS: "0", DEPLOY_ENV: "otel-e2e",
      PETRIFLOW_STORAGE_DIR: path.join(dir, "storage"), PETRIFLOW_CACHE_FILE: path.join(dir, "cache.json"), PACKAGE_BATCH_DIR: path.join(dir, "batches"),
      NODE_OPTIONS: `--require ${telemetryPath}`,
      OTEL_EXPORTER_OTLP_ENDPOINT: sink.url, OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      OTEL_BSP_SCHEDULE_DELAY: "100", OTEL_METRIC_EXPORT_INTERVAL: "500", ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr?.on("data", (chunk) => { output += chunk.toString(); });
  try {
    for (let attempt = 0; ; attempt++) {
      if (child.exitCode !== null) throw new Error(`server exited: ${output}`);
      if (attempt > 1200) throw new Error(`server not ready: ${output}`);
      try {
        if ((await fetch(`http://127.0.0.1:${internalPort}/ready`)).ok) break;
      } catch { /* starting */ }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await run({baseUrl: `http://127.0.0.1:${port}`, output: () => output, collector: sink});
  } finally {
    child.kill("SIGTERM");
    await Promise.race([new Promise<void>((resolve) => child.once("exit", () => resolve())), new Promise<void>((resolve) => setTimeout(resolve, 5000))]);
    child.kill("SIGKILL");
    await sink.close();
    rmSync(dir, {recursive: true, force: true});
  }
}

/** A GET with exact control over the headers (fetch refuses to set Host and User-Agent freely). */
const rawGet = (baseUrl: string, urlPath: string, headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
  const url = new URL(baseUrl);
  http.get({host: url.hostname, port: url.port, path: urlPath, headers}, (response) => { response.resume(); response.on("end", () => resolve(response.statusCode ?? 0)); }).on("error", reject);
});

const rpc = (baseUrl: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}) =>
  fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-06-18", ...headers},
    body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "tools/call", params: {name, arguments: args}}),
  }).then((response) => response.text());

test.skipIf(!serverPath || !hasGroovy)("a tool call is one trace: POST /mcp -> mcp tools/call -> groovy.job, with log correlation", async () => {
  await withTelemetryServer({}, async ({baseUrl, output, collector: sink}) => {
    const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    await rpc(baseUrl, "list_versions", {}, {traceparent, "x-request-id": "otel-1"});
    await rpc(baseUrl, "validate_action", {definition: "int x = 1"});
    await rawGet(baseUrl, "/nope/PATHSECRET?token=QUERYSECRET", {authorization: "Bearer HEADERSECRET", cookie: "sid=COOKIESECRET", host: "hostsecret.example", "user-agent": "UASECRET"});
    await fetch(`${baseUrl}/applications/package/batches/BATCHSECRET/complete`, {method: "POST"});
    await waitFor(() => sink.spans.some((span) => span.name === "groovy.job") && sink.spans.some((span) => span.name.startsWith("mcp tools/call list_versions")));

    // An anonymous caller's traceparent is not honoured by default (OTEL_PROPAGATORS=none): the trace id is the server's own.
    const listCall = sink.spans.find((span) => span.name === "mcp tools/call list_versions")!;
    expect(listCall.traceId).not.toBe("0af7651916cd43dd8448eb211c80319c");
    // Parent chain: Fastify "request" span (http.route=/mcp) under the http server span "POST".
    const chain: OtlpSpan[] = [];
    for (let parent = sink.spans.find((span) => span.spanId === listCall.parentSpanId); parent; parent = sink.spans.find((span) => span.spanId === parent!.parentSpanId)) {
      chain.push(parent);
    }
    expect(chain.map((span) => span.name)[0], "no handler/hook spans in between").toBe("request");
    expect(attr(chain[0], "http.route")).toBe("/mcp");
    expect(chain.some((span) => span.name.startsWith("POST"))).toBe(true);
    expect(chain.length).toBeLessThanOrEqual(2);
    expect(attr(listCall, "mcp.tool")).toBe("list_versions");

    const validate = sink.spans.find((span) => span.name === "mcp tools/call validate_action")!;
    const job = sink.spans.find((span) => span.name === "groovy.job")!;
    expect(job.traceId).toBe(validate.traceId);
    expect(job.parentSpanId).toBe(validate.spanId);
    expect(attr(job, "result")).toBe("ok");
    expect(attr(job, "source")).toBe("mcp");

    // Hook spans are off, probes are not traced, and no user content is in any attribute.
    expect(sink.spans.filter((span) => /hook|onRequest|preHandler|onSend/i.test(span.name))).toEqual([]);
    expect(sink.spans.filter((span) => attr(span, "http.target") === "/ready" || attr(span, "url.path") === "/ready")).toEqual([]);
    expect(JSON.stringify(sink.spans)).not.toContain("int x = 1");
    // Query strings, credentials, the raw path of a 404 and the Host header are not exported (route templates only).
    for (const secret of ["QUERYSECRET", "HEADERSECRET", "COOKIESECRET", "BATCHSECRET", "PATHSECRET", "hostsecret", "UASECRET"]) {
      expect(JSON.stringify(sink.spans), secret).not.toContain(secret);
    }
    // Client identity is not exported either.
    for (const span of sink.spans) {
      for (const key of ["client.address", "network.peer.address", "user_agent.original", "server.address"]) expect(attr(span, key) || "", `${span.name} ${key}`).toBe("");
    }
    const notFound = sink.spans.filter((span) => attr(span, "http.response.status_code") === 404 || attr(span, "http.response.status_code") === "404");
    // The made-up path is exported as "unmatched"; the unknown batch id (a 404 of a real route) as the route template.
    expect(notFound.map((span) => attr(span, "url.path")).sort()).toEqual([
      "/applications/package/batches/:batchId/complete", "/applications/package/batches/:batchId/complete", "unmatched", "unmatched",
    ]);

    // Resource attributes.
    const resource = Object.fromEntries(sink.resources[0].map((a) => [a.key, a.value.stringValue]));
    expect(resource).toMatchObject({"service.name": "petriflow-mcp", "deployment.environment": "otel-e2e"});
    expect(resource["service.version"]).toBeTruthy();
    // Host and process identity (machine id, OS user, command line) is not exported by default.
    for (const key of ["host.id", "process.owner", "process.command_args", "process.command", "process.executable.path"]) {
      expect(sink.resources[0].map((a) => a.key), key).not.toContain(key);
    }

    // Log correlation: the access/mcp lines of the traced request carry its trace id.
    const lines = output().split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
    const correlated = lines.find((line) => line.event === "mcp.call" && line["mcp.tool"] === "list_versions");
    expect(correlated?.trace_id).toBe(listCall.traceId);
    expect(correlated?.span_id).toMatch(/^[0-9a-f]{16}$/);
  });
}, 120_000);

const TRACEPARENT = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
const sampleNothing = {OTEL_TRACES_SAMPLER: "parentbased_traceidratio", OTEL_TRACES_SAMPLER_ARG: "0"};

test.skipIf(!serverPath)("by default a hostile traceparent cannot force sampling: ratio 0 exports no span", async () => {
  await withTelemetryServer(sampleNothing, async ({baseUrl, collector: sink}) => {
    for (let i = 0; i < 3; i++) await rpc(baseUrl, "list_versions", {}, {traceparent: TRACEPARENT});
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(sink.spans).toEqual([]);
  });
}, 120_000);

test.skipIf(!serverPath)("OTEL_PROPAGATORS=tracecontext opts in: the caller's trace is continued", async () => {
  await withTelemetryServer({...sampleNothing, OTEL_PROPAGATORS: "tracecontext"}, async ({baseUrl, collector: sink}) => {
    await rpc(baseUrl, "list_versions", {}, {traceparent: TRACEPARENT});
    await waitFor(() => sink.spans.some((span) => span.name === "mcp tools/call list_versions"));
    expect(sink.spans.find((span) => span.name === "mcp tools/call list_versions")?.traceId).toBe("0af7651916cd43dd8448eb211c80319c");
  });
}, 120_000);

test.skipIf(!serverPath)("an unreachable collector is reported as telemetry.diag, rate limited, and never breaks requests", async () => {
  const dead = await freePort();
  await withTelemetryServer({OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${dead}`}, async ({baseUrl, output}) => {
    expect(await rpc(baseUrl, "list_versions", {})).toContain("versions");
    const diagLines = () => output().split("\n").filter((line) => line.includes('"event":"telemetry.diag"')).map((line) => JSON.parse(line));
    await waitFor(() => diagLines().length > 0, 15_000);
    // Metrics export every 500 ms and spans every 100 ms: without the limit this would be dozens of lines.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const lines = diagLines();
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThanOrEqual(4);
    expect(lines[0]).toMatchObject({level: expect.stringMatching(/warn|error/), event: "telemetry.diag"});
    expect(lines[0].detail.length).toBeLessThanOrEqual(200);
  });
}, 120_000);

test.skipIf(!serverPath)("metrics are exported over OTLP with the documented names", async () => {
  await withTelemetryServer({OTEL_TRACES_EXPORTER: "none"}, async ({baseUrl, collector: sink}) => {
    await rpc(baseUrl, "list_versions", {});
    await waitFor(() => sink.metrics.some((metric) => metric.name === "mcp.tool.calls"), 15_000);
    const names = new Set(sink.metrics.map((metric) => metric.name));
    for (const expected of ["mcp.tool.calls", "mcp.tool.duration", "groovy.queue.length", "groovy.jobs.inflight", "process.memory.rss",
      "nodejs.eventloop.delay.p99", "build.info", "package.uploads.active", "batches.open"]) {
      expect(names, expected).toContain(expected);
    }
    expect(sink.spans).toEqual([]);
  });
}, 120_000);

test.skipIf(!serverPath)("OTEL_METRICS_EXPORTER=prometheus serves /metrics on the internal port only", async () => {
  const [port, internalPort] = [await freePort(), await freePort()];
  const dir = mkdtempSync(path.join(os.tmpdir(), "petriflow-prom-"));
  const child = spawn(process.execPath, [path.resolve(serverPath!)], {
    env: {
      ...process.env, HOST: "127.0.0.1", PORT: String(port), INTERNAL_HOST: "127.0.0.1", INTERNAL_PORT: String(internalPort),
      PETRIFLOW_MODE: "LOCAL", GROOVY_POOL_SIZE: "1", LOG_LEVEL: "info", SHUTDOWN_DELAY_MS: "0",
      PETRIFLOW_STORAGE_DIR: path.join(dir, "storage"), PETRIFLOW_CACHE_FILE: path.join(dir, "cache.json"), PACKAGE_BATCH_DIR: path.join(dir, "batches"),
      // No preload here on purpose: index.ts imports telemetry first, so the SDK also starts with a plain `node dist/ts/index.js`.
      OTEL_METRICS_EXPORTER: "prometheus",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr?.on("data", (chunk) => { output += chunk.toString(); });
  try {
    for (let attempt = 0; ; attempt++) {
      if (child.exitCode !== null || attempt > 1200) throw new Error(`server not up: ${output}`);
      try { if ((await fetch(`http://127.0.0.1:${internalPort}/health`)).ok) break; } catch { /* starting */ }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await rpc(`http://127.0.0.1:${port}`, "list_versions", {});
    const scrape = await fetch(`http://127.0.0.1:${internalPort}/metrics`);
    expect(scrape.status).toBe(200);
    const body = await scrape.text();
    expect(body).toMatch(/mcp_tool_calls\S*\{[^}]*tool="list_versions"[^}]*\} 1/);
    expect(body).toContain("groovy_queue_length");
    expect((await fetch(`http://127.0.0.1:${port}/metrics`)).status).toBe(404);
    expect(output).not.toContain('"event":"http.request","method":"GET","route":"/metrics"');
  } finally {
    child.kill("SIGTERM");
    await Promise.race([new Promise<void>((resolve) => child.once("exit", () => resolve())), new Promise<void>((resolve) => setTimeout(resolve, 5000))]);
    child.kill("SIGKILL");
    rmSync(dir, {recursive: true, force: true});
  }
}, 120_000);

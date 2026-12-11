import {afterEach, beforeEach, expect, test, vi} from "vitest";
import {ApiError} from "../../src/admin-ui/lib/api.js";
import {createConsole} from "../../src/admin-ui/lib/console.js";

const HOSTILE = `<img src=x onerror=alert(1)><script>alert(2)</script>" onmouseover="alert(3)`;
const pod = (id: string, extra: Record<string, unknown> = {}) => ({
  id, version: "1.2.1", mode: "REMOTE", ready: true, draining: false, uptimeSeconds: 90, groovy: {healthy: 1, daemons: 1, queue: 0},
  appliedGeneration: 2, configHash: "abcdef123456", versions: [{version: "1.2.0", contentHash: "h120"}], ...extra,
});
const flagsData = (extra: Record<string, unknown> = {}) => ({
  tools: [{name: "validate_process", disabledBy: null}, {name: "get_schema", disabledBy: "environment"}],
  rules: [{name: "r1", disabledBy: "admin"}],
  maintenance: {packaging: false, validation: false},
  logLevel: {configured: "info", effective: "info"}, ...extra,
});
const clusterData = (instances = [pod("pod-a"), pod("pod-b")]) => ({desiredGeneration: 2, instances});
const infoData = (caps = {auth: true, mutating: true, cluster: true}) => ({instance: {version: "1.2.1"}, capabilities: caps, config: {packaging: {maxBatches: 100}}});
const httpError = (status: number, body: unknown = {}) => new ApiError("http", status, body);

function fakeApi(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const track = (name: string, result: unknown) => vi.fn(async (...args: unknown[]) => { calls.push(`${name}${args.length ? " " + JSON.stringify(args) : ""}`); return typeof result === "function" ? (result as (...a: unknown[]) => unknown)(...args) : result; });
  const api: Record<string, any> = {
    hasToken: vi.fn(() => false), setToken: vi.fn(), clearToken: vi.fn(),
    info: track("info", infoData()), status: track("status", {batches: {open: 1, retainedBytes: 10}}), cluster: track("cluster", clusterData()),
    flags: track("flags", flagsData()), versions: track("versions", {mode: "REMOTE", source: "remote"}),
    batches: track("batches", {store: "valkey", open: 0, retainedBytes: 0, truncated: false, batches: [], clients: []}),
    putFlags: track("putFlags", {}), putMaintenance: track("putMaintenance", {}), putLogLevel: track("putLogLevel", {}), clearLogLevel: track("clearLogLevel", {}),
    drain: track("drain", {}), resume: track("resume", {}), restartGroovy: track("restartGroovy", {}), deleteBatch: track("deleteBatch", {removed: 1}),
    sweepBatches: track("sweepBatches", {removed: 3}), purgeClient: track("purgeClient", {removed: 2}), sync: track("sync", {}),
    ...overrides,
  };
  return {api, calls};
}

async function ready(overrides: Record<string, unknown> = {}, caps?: {auth: boolean; mutating: boolean; cluster: boolean}) {
  const {api, calls} = fakeApi({...(caps ? {info: vi.fn(async () => infoData(caps))} : {}), ...overrides});
  const vm = createConsole({api: () => api as never}) as any;
  await vm.start();
  await vi.advanceTimersByTimeAsync(0);
  calls.length = 0;
  return {vm, api, calls};
}
/** Answers the confirm dialog that the action opens. */
async function answerDialog(vm: any, answer: boolean, typed?: string) {
  await vi.advanceTimersByTimeAsync(0);
  expect(vm.dialog.open).toBe(true);
  if (typed !== undefined) vm.dialog.typed = typed;
  vm.answer(answer);
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

test("start: reads capabilities, picks the scope, and loads the first view", async () => {
  const {vm, api} = await ready();
  expect(vm.phase).toBe("ready");
  expect(vm.capabilities).toEqual({auth: true, mutating: true, cluster: true});
  expect(vm.scope).toBe("cluster");
  expect(api.cluster).toHaveBeenCalled();
  expect(vm.cluster.instances).toHaveLength(2);

  const single = await ready({}, {auth: false, mutating: false, cluster: false});
  expect(single.vm.scope).toBe("instance");
  expect(single.vm.readOnly).toBe(true);
  expect(single.vm.showScope).toBe(false);
});

test("start: a 401 asks for the token, an unreachable server says so", async () => {
  const unauthorized = createConsole({api: () => fakeApi({info: async () => { throw new ApiError("unauthorized", 401, null); }}).api as never}) as any;
  await unauthorized.start();
  expect(unauthorized.phase).toBe("login");
  const down = createConsole({api: () => fakeApi({info: async () => { throw new ApiError("network", 0, null); }}).api as never}) as any;
  await down.start();
  expect(down.phase).toBe("unreachable");
});

test("sign in keeps the token only while it works, and clears the typed text", async () => {
  const {api} = fakeApi();
  const vm = createConsole({api: () => api as never}) as any;
  vm.phase = "login";
  vm.tokenInput = "  secret-token-value  ";
  await vm.signIn();
  expect(api.setToken).toHaveBeenCalledWith("secret-token-value");
  expect(vm.phase).toBe("ready");
  expect(vm.tokenInput).toBe("");

  const bad = fakeApi({info: async () => { throw new ApiError("unauthorized", 401, null); }}).api;
  const vm2 = createConsole({api: () => bad as never}) as any;
  vm2.tokenInput = "wrong";
  await vm2.signIn();
  expect(bad.clearToken).toHaveBeenCalled();
  expect(vm2.phase).toBe("login");
  expect(vm2.loginError).toBe("The token was not accepted.");
  vm2.tokenInput = "  ";
  await vm2.signIn();
  expect(vm2.loginError).toBe("Enter the token.");
});

test("data that has not arrived is 'loading'; an error answer is an error, not loading", async () => {
  const gate: {release?: () => void} = {};
  const {api} = fakeApi({flags: () => new Promise((resolve) => { gate.release = () => resolve(flagsData()); })});
  const vm = createConsole({api: () => api as never}) as any;
  await vm.start();
  vm.setView("controls");
  expect(vm.loading).toBe(true);
  gate.release!();
  await vi.advanceTimersByTimeAsync(0);
  expect(vm.loading).toBe(false);

  const failing = fakeApi({batches: async () => { throw httpError(503, {error: "Batch store unavailable"}); }}).api;
  const vm2 = createConsole({api: () => failing as never}) as any;
  await vm2.start();
  vm2.setView("batches");
  await vi.advanceTimersByTimeAsync(0);
  expect(vm2.loading).toBe(false);
  expect(vm2.batchInfo).toBeNull();
  expect(vm2.failures).toBe(0);
});

test("polling: failures count up and back off; an answer resets; a network error keeps the last data", async () => {
  const {vm, api} = await ready();
  api.info.mockRejectedValue(new ApiError("network", 0, null));
  for (const name of ["info", "cluster", "status", "flags"]) api[name].mockRejectedValue(new ApiError("network", 0, null));
  await vm.pollNow();
  expect(vm.failures).toBe(1);
  expect(vm.connectionLost).toBe(true);
  expect(vm.cluster.instances).toHaveLength(2); // still there
  await vm.pollNow();
  expect(vm.failures).toBe(2);
  api.cluster.mockResolvedValue(clusterData());
  api.status.mockResolvedValue({});
  api.flags.mockResolvedValue(flagsData());
  api.info.mockResolvedValue(infoData());
  await vm.pollNow();
  expect(vm.failures).toBe(0);
});

test("switching view while a poll runs queues one more poll for the new view", async () => {
  const gate: {release?: () => void} = {};
  const {api} = fakeApi({status: () => new Promise((resolve) => { gate.release = () => resolve({}); })});
  const vm = createConsole({api: () => api as never}) as any;
  await vm.start(); // overview poll is waiting for status
  vm.setView("batches");
  expect(api.batches).not.toHaveBeenCalled();
  gate.release!();
  await vi.advanceTimersByTimeAsync(0);
  expect(api.batches).toHaveBeenCalledTimes(1);
  expect(vm.batchInfo.store).toBe("valkey");
});

test("an action in a cluster is queued for one instance; without Valkey it runs here; resume needs no confirmation", async () => {
  const {vm, api} = await ready();
  const p = vm.instanceAction("pod-b", "drain");
  await answerDialog(vm, true);
  await p;
  expect(api.drain).toHaveBeenCalledWith("?scope=cluster&instance=pod-b");
  await vm.instanceAction("pod-b", "resume");
  expect(api.resume).toHaveBeenCalledWith("?scope=cluster&instance=pod-b");
  const cancelled = vm.instanceAction("pod-a", "restart");
  await answerDialog(vm, false);
  await cancelled;
  expect(api.restartGroovy).not.toHaveBeenCalled();

  const alone = await ready({}, {auth: true, mutating: true, cluster: false});
  const q = alone.vm.instanceAction("solo", "drain");
  await answerDialog(alone.vm, true);
  await q;
  expect(alone.api.drain).toHaveBeenCalledWith("");
});

test("kill switch: the body names the tool or rule, switching off asks first, an environment lock cannot be switched on", async () => {
  const {vm, api} = await ready();
  vm.setView("controls");
  await vi.advanceTimersByTimeAsync(0);
  const tool = vm.toolRows.find((r: any) => r.name === "validate_process");
  const p = vm.toggleFlag(tool);
  await answerDialog(vm, true);
  await p;
  expect(api.putFlags).toHaveBeenCalledWith("?scope=cluster", {tools: {disable: ["validate_process"]}});
  const rule = vm.ruleRows.find((r: any) => r.name === "r1");
  expect(rule.off).toBe(true);
  await vm.toggleFlag(rule);
  expect(api.putFlags).toHaveBeenLastCalledWith("?scope=cluster", {rules: {enable: ["r1"]}});
  const locked = vm.toolRows.find((r: any) => r.name === "get_schema");
  expect(locked.locked).toBe(true);
  api.putFlags.mockClear();
  await vm.toggleFlag(locked);
  expect(api.putFlags).not.toHaveBeenCalled();
});

test("a change made in the other scope is reported instead of looking done", async () => {
  const {vm, api} = await ready();
  vm.setView("controls");
  await vi.advanceTimersByTimeAsync(0);
  vm.scope = "instance";
  const rule = vm.ruleRows.find((r: any) => r.name === "r1"); // switched off cluster-wide
  await vm.toggleFlag(rule); // the server still reports it off after the instance-level "enable"
  expect(api.putFlags).toHaveBeenCalledWith("", {rules: {enable: ["r1"]}});
  expect(vm.toasts.some((t: any) => t.tone === "err" && t.text.includes("other scope"))).toBe(true);
});

test("maintenance: only ticked areas are switched on, a blank reason clears the old one, 'No end' removes the deadline", async () => {
  const {vm, api} = await ready();
  vm.setView("controls");
  await vi.advanceTimersByTimeAsync(0);
  vm.maintenance.packaging = false;
  vm.maintenance.validation = true;
  vm.maintenance.reason = "  disk move ";
  vm.maintenance.durationMs = "none";
  const p = vm.applyMaintenance();
  await vi.advanceTimersByTimeAsync(0);
  expect(vm.dialog.requireText).toBe("maintenance"); // the whole cluster: type the word
  expect(vm.confirmDisabled).toBe(true);
  await answerDialog(vm, true, "maintenance");
  await p;
  expect(api.putMaintenance).toHaveBeenCalledWith("?scope=cluster", {reason: "disk move", durationMs: null, validation: true});

  vm.maintenance.reason = "";
  vm.maintenance.durationMs = "3600000";
  vm.scope = "instance";
  const q = vm.applyMaintenance();
  await vi.advanceTimersByTimeAsync(0);
  expect(vm.dialog.requireText).toBe("");
  vm.answer(true);
  await q;
  expect(api.putMaintenance).toHaveBeenLastCalledWith("", {reason: "", durationMs: 3_600_000, validation: true});

  vm.maintenance.validation = false;
  await vm.applyMaintenance();
  expect(vm.toasts.at(-1).text).toBe("Choose packaging, validation or both.");
  await vm.clearMaintenance();
  expect(api.putMaintenance).toHaveBeenLastCalledWith("", {packaging: false, validation: false});
});

test("log level: the form always shows a level the server would accept, and that is what is sent", async () => {
  const {vm, api} = await ready({flags: async () => flagsData({logLevel: {configured: "trace", effective: "trace"}})});
  vm.setView("controls");
  await vi.advanceTimersByTimeAsync(0);
  expect(vm.logLevels).toEqual(["trace"]);
  expect(vm.logForm.level).toBe("trace");
  await vm.applyLogLevel();
  expect(api.putLogLevel).toHaveBeenCalledWith("?scope=cluster", {level: "trace", durationMs: 900_000});
  await vm.clearLogLevel();
  expect(api.clearLogLevel).toHaveBeenCalledWith("?scope=cluster");
});

test("batches: the purge target is always one of the clients, deleting asks, purging needs the client typed", async () => {
  const batches = {store: "valkey", open: 1, retainedBytes: 5, truncated: false, clients: [{client: "c-0a1b2c3d", batches: 1, retainedBytes: 5}],
    batches: [{ref: "ab12cd34", appId: "app", client: "c-0a1b2c3d", processCount: 1, retainedBytes: 5, ageSeconds: 1, expiresInSeconds: 60, validate: true}]};
  const {vm, api} = await ready({batches: async () => batches});
  vm.purgeTarget = "c-gone";
  vm.setView("batches");
  await vi.advanceTimersByTimeAsync(0);
  expect(vm.purgeTarget).toBe("c-0a1b2c3d");
  const del = vm.deleteBatch("ab12cd34");
  await answerDialog(vm, true);
  await del;
  expect(api.deleteBatch).toHaveBeenCalledWith("ab12cd34");
  const purge = vm.purge();
  await vi.advanceTimersByTimeAsync(0);
  expect(vm.dialog.requireText).toBe("c-0a1b2c3d");
  expect(vm.confirmDisabled).toBe(true);
  vm.dialog.typed = " c-0a1b2c3d ";
  expect(vm.confirmDisabled).toBe(false);
  vm.answer(true);
  await purge;
  expect(api.purgeClient).toHaveBeenCalledWith("c-0a1b2c3d");
  await vm.sweepBatches();
  expect(vm.toasts.at(-1).text).toBe("3 expired batches removed.");
});

test("a failed action shows the explained error and never throws", async () => {
  const {vm} = await ready({putFlags: async () => { throw httpError(409, {error: "locked_by_environment"}); }});
  vm.setView("controls");
  await vi.advanceTimersByTimeAsync(0);
  await vm.toggleFlag(vm.ruleRows.find((r: any) => r.name === "r1"));
  expect(vm.toasts.at(-1)).toMatchObject({tone: "err"});
  expect(vm.toasts.at(-1).text).toContain("configuration");
});

test("signing out, or a 401, forgets the data and closes an open dialog as 'no'", async () => {
  const {vm, api} = await ready();
  const p = vm.instanceAction("pod-a", "drain");
  await vi.advanceTimersByTimeAsync(0);
  expect(vm.dialog.open).toBe(true);
  vm.signOut();
  await p;
  expect(api.drain).not.toHaveBeenCalled();
  expect(api.clearToken).toHaveBeenCalled();
  expect(vm.dialog.open).toBe(false);
  expect(vm.phase).toBe("login");
  expect(vm.cluster).toBeUndefined();
  expect(vm.flags).toBeUndefined();

  const again = await ready();
  again.vm.unauthorized();
  expect(again.vm.phase).toBe("login");
  expect(again.vm.cluster).toBeUndefined();
});

test("what the views show is prepared here: stats, attention, rows, matrix", async () => {
  const cluster = {desiredGeneration: 3, instances: [pod("pod-a", {appliedGeneration: 3}), pod("pod-b", {draining: true, ready: false, appliedGeneration: 2, version: "1.2.0"})]};
  const {vm} = await ready({cluster: async () => cluster, flags: async () => flagsData({maintenance: {packaging: true, validation: false}})});
  vm.setView("controls");
  await vi.advanceTimersByTimeAsync(0);
  vm.setView("overview");
  await vi.advanceTimersByTimeAsync(0);
  const labels = vm.overviewStats.map((s: any) => s.label);
  expect(labels).toEqual(["Ready", "Stored state", "Groovy queue", "Open batches", "Maintenance"]);
  expect(vm.overviewStats[0]).toMatchObject({value: "1 / 2", sub: "1 draining"});
  expect(vm.overviewStats[4].value).toBe("on");
  expect(vm.attention.some((a: any) => a.instance === "pod-b" && a.text.startsWith("drained"))).toBe(true);
  expect(vm.driftNotes.length).toBeGreaterThan(0);

  const row = vm.instanceRows.find((r: any) => r.id === "pod-b");
  expect(row).toMatchObject({state: "draining", stateTone: "warn", groovy: "1/1", uptime: "1m", warn: true, canResume: true});
  vm.toggleDetails("pod-b");
  expect(vm.isOpen("pod-b")).toBe(true);
  expect(row.data[0].text).toContain("1.2.0");

  const pods = vm.versionMatrix;
  expect(pods.cols.map((c: any) => c.version)).toEqual(["1.2.0"]);
  expect(pods.rows[0].cells[0]).toMatchObject({missing: false});
});

test("server text comes through unchanged (it is the template's job to show it as text)", async () => {
  const {vm} = await ready({
    cluster: async () => clusterData([pod(HOSTILE)]),
    flags: async () => flagsData({tools: [{name: HOSTILE, disabledBy: null}], maintenance: {packaging: true, validation: false, reason: HOSTILE}}),
  });
  vm.setView("controls");
  await vi.advanceTimersByTimeAsync(0);
  expect(vm.toolRows[0].name).toBe(HOSTILE);
  expect(vm.maintenanceView.reason).toBe(HOSTILE);
  expect(vm.instanceRows[0].id).toBe(HOSTILE);
});

test("the scope selector and the action buttons follow the capabilities", async () => {
  const cluster = await ready();
  expect(cluster.vm.showScope).toBe(true);
  expect(cluster.vm.canWrite).toBe(true);
  const readOnly = await ready({}, {auth: false, mutating: false, cluster: true});
  expect(readOnly.vm.showScope).toBe(false);
  expect(readOnly.vm.canWrite).toBe(false);
  expect(readOnly.vm.scopeNote).toBeNull();
});

test("a change made while a poll is running waits for fresh data, so it does not report a stale state as a failure", async () => {
  // The first flags() answer (still the old state) is slow and was requested before the change; the change then asks for a poll.
  const gate: {release?: () => void} = {};
  let firstCall = true;
  const stale = flagsData({tools: [{name: "validate_process", disabledBy: null}]});
  const fresh = flagsData({tools: [{name: "validate_process", disabledBy: "admin"}]});
  const {vm, api} = await ready({flags: () => {
    if (firstCall) { firstCall = false; return new Promise((resolve) => { gate.release = () => resolve(stale); }); }
    return Promise.resolve(fresh);
  }});
  vm.setView("controls"); // starts the slow poll
  await vi.advanceTimersByTimeAsync(0);
  expect(gate.release).toBeDefined();
  const row = {kind: "tool", name: "validate_process", off: false, locked: false};
  const done = vm.toggleFlag(row);
  await answerDialog(vm, true);
  await vi.advanceTimersByTimeAsync(0);
  gate.release!(); // the old answer arrives, then the queued poll fetches the new state
  await done;
  expect(api.putFlags).toHaveBeenCalled();
  expect(vm.toasts.filter((t: any) => t.tone === "err")).toEqual([]);
  expect(vm.toolRows.find((r: any) => r.name === "validate_process").off).toBe(true);
});

test("a session that ends during a poll leaves nothing queued for the next one", async () => {
  const gate: {release?: () => void} = {};
  const cluster = vi.fn(() => new Promise((resolve) => { gate.release = () => resolve(clusterData()); }));
  const {vm} = await ready({cluster});
  vm.setView("instances");
  await vi.advanceTimersByTimeAsync(0);
  vm.setView("versions"); // queues a second fetch
  vm.signOut();
  gate.release!();
  await vi.advanceTimersByTimeAsync(0);
  cluster.mockClear();
  await vm.signIn.call(Object.assign(vm, {tokenInput: "t".repeat(40)}));
  await vi.advanceTimersByTimeAsync(0);
  expect(cluster.mock.calls.length).toBeLessThanOrEqual(1);
});

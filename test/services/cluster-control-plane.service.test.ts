import {afterEach, beforeEach, describe, expect, test, vi} from "vitest";
import {createLogger, getLogger, setLogger} from "../../src/ts/services/core/logger.service";
import {
  ClusterControlPlane, type ClusterControlPlaneOptions,
} from "../../src/ts/services/admin/cluster-control-plane.service";
import {AdminStateError, ClusterUnavailableError, type ClusterCommand} from "../../src/ts/services/admin/admin-state.service";
import {LogCapture} from "../logging/capture";
import {FakeClusterBackend} from "./cluster-backend.fake";

let out: LogCapture;
const previousLogger = getLogger();
beforeEach(() => {
  out = new LogCapture();
  setLogger(createLogger({destination: out, level: "debug"}));
});
afterEach(() => setLogger(previousLogger));

const REPORT = {
  version: "9.9.9", mode: "LOCAL", ready: true, draining: false, uptimeSeconds: 5,
  groovy: {healthy: 2, daemons: 2, queue: 0}, configHash: "abc123abc123", versions: [{version: "1.2.3"}],
};

function node(backend: FakeClusterBackend, id: string, extra: Partial<ClusterControlPlaneOptions> = {}) {
  const executed: ClusterCommand[] = [];
  let clock = 1_000_000;
  const plane = new ClusterControlPlane({
    connect: async () => backend.connection(),
    instanceId: id,
    pollIntervalMs: 5_000,
    heartbeatIntervalMs: 10_000,
    report: async () => REPORT,
    onCommand: (command) => { executed.push(command); },
    now: () => clock,
    ...extra,
  });
  return {plane, executed, advance: (ms: number) => { clock += ms; }};
}

describe("what the plane reports to the rest of the process", () => {
  test("is cluster capable and offers the cluster operations", () => {
    const {plane} = node(new FakeClusterBackend(), "a");
    expect(plane.kind).toBe("valkey");
    expect(plane.clusterCapable).toBe(true);
    expect(plane.cluster).toBeDefined();
  });

  test("an instance change is local: other instances never see it", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a").plane;
    const b = node(backend, "b").plane;
    await a.update({disabledTools: {add: ["list_versions"]}});
    await b.sync();
    expect(a.isToolDisabled("list_versions")).toBe(true);
    expect(b.isToolDisabled("list_versions")).toBe(false);
    expect(backend.state).toBeNull();
  });

  test("local and shared state add up: tools, rules, maintenance (either area) and the more verbose log level", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a").plane;
    await a.update({disabledTools: {add: ["get_schema"]}, maintenance: {packaging: true, reason: "local reason"}, logLevel: {level: "info", durationMs: 60_000}});
    await a.cluster!.updateCluster({
      disabledTools: {add: ["list_versions"]}, disabledRules: {add: ["place-tokens"]},
      maintenance: {validation: true, reason: "shared reason"}, logLevel: {level: "debug", durationMs: 120_000},
    });

    expect(a.state().disabledTools).toEqual(["get_schema", "list_versions"]);
    expect(a.isToolDisabled("get_schema") && a.isToolDisabled("list_versions")).toBe(true);
    expect(a.isRuleDisabled("place-tokens")).toBe(true);
    expect(a.maintenance()).toEqual({packaging: true, validation: true, reason: "local reason"});
    expect(a.state().logLevel?.level).toBe("debug");
    expect(a.state().generation).toBe(1); // the shared generation: instance changes do not move it
  });

  test("the deadline of merged maintenance is the latest one, and none if one source has no deadline", async () => {
    const backend = new FakeClusterBackend();
    const {plane, advance} = node(backend, "a");
    await plane.update({maintenance: {packaging: true, durationMs: 60_000}});
    await plane.cluster!.updateCluster({maintenance: {validation: true, durationMs: 120_000}});
    expect(plane.state().maintenance.until).toBe(1_000_000 + 120_000);
    await plane.cluster!.updateCluster({maintenance: {durationMs: null}});
    expect(plane.state().maintenance.until).toBeUndefined();
    advance(200_000);
    expect(plane.maintenance()).toEqual({packaging: false, validation: true});
  });
});

describe("cluster writes", () => {
  test("updateCluster stores the new state, applies it here at once and the others on their next poll", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a").plane;
    const b = node(backend, "b").plane;
    const heard = vi.fn();
    b.subscribe(heard);

    const state = await a.cluster!.updateCluster({disabledTools: {add: ["list_versions"]}});

    expect(state.generation).toBe(1);
    expect(a.isToolDisabled("list_versions")).toBe(true);
    expect(JSON.parse(backend.state!)).toMatchObject({generation: 1, disabledTools: ["list_versions"]});
    expect(b.isToolDisabled("list_versions")).toBe(false);

    await b.sync();
    expect(b.isToolDisabled("list_versions")).toBe(true);
    expect(heard).toHaveBeenCalledTimes(1);
    await b.sync(); // nothing new
    expect(heard).toHaveBeenCalledTimes(1);
  });

  test("two admins writing at the same moment are both applied and the generation counts both", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a").plane;
    const b = node(backend, "b").plane;
    await Promise.all([
      a.cluster!.updateCluster({disabledTools: {add: ["get_schema"]}}),
      b.cluster!.updateCluster({disabledRules: {add: ["arc-direction"]}}),
    ]);
    expect(JSON.parse(backend.state!)).toMatchObject({generation: 2, disabledTools: ["get_schema"], disabledRules: ["arc-direction"]});
  });

  test("a lost race is retried on top of what the winner wrote", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a").plane;
    await a.cluster!.updateCluster({disabledTools: {add: ["get_schema"]}});
    backend.casConflicts = 2;
    const state = await a.cluster!.updateCluster({disabledTools: {add: ["list_versions"]}});
    expect(state.generation).toBe(2);
    expect(backend.calls.filter(call => call === "compareAndSetState")).toHaveLength(4); // 1 + 3 for the second write
  });

  test("giving up after repeated lost races is reported as unavailable and changes nothing", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a").plane;
    backend.casConflicts = 100;
    await expect(a.cluster!.updateCluster({disabledTools: {add: ["get_schema"]}})).rejects.toBeInstanceOf(ClusterUnavailableError);
    expect(a.isToolDisabled("get_schema")).toBe(false);
  });

  test("a patch the rules refuse never reaches the store", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a").plane;
    await expect(a.cluster!.updateCluster({disabledTools: {add: ["no/slash"]}})).rejects.toBeInstanceOf(AdminStateError);
    await expect(a.cluster!.updateCluster({maintenance: {durationMs: 5_000}})).rejects.toBeInstanceOf(AdminStateError);
    expect(backend.state).toBeNull();
    expect(backend.calls).not.toContain("compareAndSetState");
  });

  test("with the store down a cluster write is unavailable, the local state is untouched and local changes still work", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a").plane;
    backend.down = true;
    const error = await a.cluster!.updateCluster({disabledTools: {add: ["get_schema"]}}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClusterUnavailableError);
    expect(a.isToolDisabled("get_schema")).toBe(false);
    await a.update({disabledTools: {add: ["list_versions"]}});
    expect(a.isToolDisabled("list_versions")).toBe(true);
    expect(out.raw.join("\n")).not.toContain("10.0.0.5");
  });

  test("an unreadable stored state is replaced by the next valid write, and instances apply it", async () => {
    const backend = new FakeClusterBackend();
    backend.state = "{not json";
    const a = node(backend, "a").plane;
    await a.sync();
    expect(a.state().generation).toBe(0);
    const state = await a.cluster!.updateCluster({disabledTools: {add: ["get_schema"]}});
    expect(state.generation).toBe(1);
    expect(a.isToolDisabled("get_schema")).toBe(true);
  });
});

describe("polling", () => {
  test("a new instance applies the stored state at its first poll", async () => {
    const backend = new FakeClusterBackend();
    await node(backend, "a").plane.cluster!.updateCluster({disabledTools: {add: ["list_versions"]}, maintenance: {packaging: true}});
    const late = node(backend, "late").plane;
    expect(late.isToolDisabled("list_versions")).toBe(false);
    await late.sync();
    expect(late.isToolDisabled("list_versions")).toBe(true);
    expect(late.maintenance().packaging).toBe(true);
  });

  test("a stored state that is not valid is ignored and logged once, not on every poll", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a").plane;
    await a.cluster!.updateCluster({disabledTools: {add: ["get_schema"]}});
    backend.state = JSON.stringify({generation: 2, updatedAt: 1, disabledTools: ["a/b"], disabledRules: [], maintenance: {packaging: false, validation: false}});
    await a.sync();
    await a.sync();
    expect(a.isToolDisabled("get_schema")).toBe(true); // the last good state stays
    expect(out.events("admin.state_rejected")).toHaveLength(1);
    expect(out.raw.join("\n")).not.toContain("a/b");
  });

  test("a stored state that disappears (a flushed store) does not lift anything", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a").plane;
    await a.cluster!.updateCluster({disabledTools: {add: ["get_schema"]}});
    backend.state = null;
    await a.sync();
    expect(a.isToolDisabled("get_schema")).toBe(true);
  });

  test("an outage is logged once when it starts and once when it ends, the state stays, and sync never throws", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a").plane;
    await a.cluster!.updateCluster({disabledTools: {add: ["get_schema"]}});

    backend.down = true;
    await a.sync();
    await a.sync();
    await a.sync();
    expect(out.events("admin.control_plane_error")).toHaveLength(1);
    expect(out.events("admin.control_plane_error")[0]).toMatchObject({level: "error", errorClass: "ClosingError"});
    expect(a.isToolDisabled("get_schema")).toBe(true);

    backend.down = false;
    await a.sync();
    await a.sync();
    expect(out.events("admin.control_plane_recovered")).toHaveLength(1);
    expect(out.raw.join("\n")).not.toContain("10.0.0.5");
  });

  test("a store that cannot be connected to is tried again at the next poll", async () => {
    const backend = new FakeClusterBackend();
    let attempts = 0;
    const {plane} = node(backend, "a", {connect: async () => { if (++attempts < 3) throw new Error("no route"); return backend.connection(); }});
    await plane.sync();
    await plane.sync();
    expect(plane.state().generation).toBe(0);
    await plane.cluster!.updateCluster({disabledTools: {add: ["get_schema"]}});
    expect(attempts).toBe(3);
    expect(out.events("admin.control_plane_error")).toHaveLength(1);
  });
});

describe("commands", () => {
  test("a command for everyone runs once on every instance, however often they poll", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a");
    const b = node(backend, "b");
    await a.plane.sync();
    await b.plane.sync();

    const {seq} = await a.plane.cluster!.sendCommand({type: "groovy_restart", target: "all"});
    expect(seq).toBe(1);
    await a.plane.sync(); await a.plane.sync();
    await b.plane.sync(); await b.plane.sync();

    expect(a.executed).toEqual([{type: "groovy_restart", target: "all"}]);
    expect(b.executed).toEqual([{type: "groovy_restart", target: "all"}]);
    expect(out.events("admin.command")).toHaveLength(2);
  });

  test("a command for one instance runs only there", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a");
    const b = node(backend, "b");
    await a.plane.sync(); await b.plane.sync();
    await a.plane.cluster!.sendCommand({type: "drain", target: "b"});
    await a.plane.sync(); await b.plane.sync();
    expect(a.executed).toEqual([]);
    expect(b.executed).toEqual([{type: "drain", target: "b"}]);
  });

  test("an instance that starts later does not run commands issued before it started", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a");
    await a.plane.sync();
    await a.plane.cluster!.sendCommand({type: "drain", target: "all"});
    await a.plane.cluster!.sendCommand({type: "groovy_restart", target: "all"});

    const late = node(backend, "late");
    await late.plane.sync();
    await late.plane.sync();
    expect(late.executed).toEqual([]);

    await a.plane.cluster!.sendCommand({type: "resume", target: "all"});
    await late.plane.sync();
    expect(late.executed).toEqual([{type: "resume", target: "all"}]);
  });

  test("when the store is flushed and its command numbers start again, new commands still run", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a");
    await a.plane.sync();
    await a.plane.cluster!.sendCommand({type: "drain", target: "all"});
    await a.plane.cluster!.sendCommand({type: "resume", target: "all"});
    await a.plane.sync();
    expect(a.executed).toHaveLength(2);

    backend.commands = [];
    backend.seq = 0; // flushed
    await a.plane.sync();
    await a.plane.cluster!.sendCommand({type: "groovy_restart", target: "all"});
    await a.plane.sync();
    expect(a.executed.map(command => command.type)).toEqual(["drain", "resume", "groovy_restart"]);
  });

  test("the first command after a flush is not lost: the replica reads the new log from its start", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a");
    await a.plane.sync();
    for (let i = 0; i < 3; i++) await a.plane.cluster!.sendCommand({type: "resume", target: "all"});
    await a.plane.sync();
    a.executed.length = 0;

    backend.commands = []; backend.seq = 0; // flushed ...
    await a.plane.cluster!.sendCommand({type: "drain", target: "all"}); // ... and a command arrives before this replica polls
    await a.plane.sync();
    expect(a.executed).toEqual([{type: "drain", target: "all"}]);
  });

  test("garbage in the command log is skipped, the commands after it still run, and a failing command does not stop the rest", async () => {
    const backend = new FakeClusterBackend();
    const executed: ClusterCommand[] = [];
    const {plane} = node(backend, "a", {onCommand: (command) => { executed.push(command); if (command.type === "drain") throw new Error("boom 10.0.0.5"); }});
    await plane.sync();
    backend.commands.push({seq: ++backend.seq, command: "{nope"});
    backend.commands.push({seq: ++backend.seq, command: JSON.stringify({type: "format_disk", target: "all"})});
    backend.commands.push({seq: ++backend.seq, command: JSON.stringify({type: "drain", target: "all"})});
    backend.commands.push({seq: ++backend.seq, command: JSON.stringify({type: "resume", target: "all"})});
    await plane.sync();
    expect(executed.map(command => command.type)).toEqual(["drain", "resume"]);
    expect(out.events("admin.command_failed")).toHaveLength(1);
    expect(out.raw.join("\n")).not.toContain("10.0.0.5");
  });

  test("an instance id in a command is checked, so a hostile value cannot be sent", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a").plane;
    for (const target of ["", "a b", "../x", "x".repeat(129), "a\nb"]) {
      await expect(a.cluster!.sendCommand({type: "drain", target})).rejects.toBeInstanceOf(AdminStateError);
    }
    expect(backend.commands).toEqual([]);
  });

  test("with the store down a command is unavailable", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a").plane;
    backend.down = true;
    await expect(a.cluster!.sendCommand({type: "drain", target: "all"})).rejects.toBeInstanceOf(ClusterUnavailableError);
  });
});

describe("state changes that must not be missed or undone", () => {
  test("a stored state rewritten with the same generation (a flushed store, a repaired document) is applied", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a").plane;
    await a.cluster!.updateCluster({disabledTools: {add: ["get_schema"]}});
    expect(a.isToolDisabled("get_schema")).toBe(true);

    // Valkey lost its data; an operator wrote a different state, which started again at generation 1.
    backend.state = JSON.stringify({...JSON.parse(backend.state!), disabledTools: ["list_versions"]});

    const heard = vi.fn();
    a.subscribe(heard);
    await a.sync();
    expect(a.isToolDisabled("get_schema")).toBe(false);
    expect(a.isToolDisabled("list_versions")).toBe(true);
    expect(heard).toHaveBeenCalled();
  });

  test("a poll that read the state before a write and finishes after it does not put the old state back", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a").plane;
    await a.cluster!.updateCluster({disabledTools: {add: ["get_schema"]}}); // generation 1

    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let first = true;
    backend.onReadState = async () => { if (first) { first = false; await held; } };
    const poll = a.sync(); // reads generation 1 and waits
    backend.onReadState = undefined;

    await a.cluster!.updateCluster({disabledTools: {add: ["list_versions"]}}); // generation 2, applied at once
    release();
    await poll;

    expect(a.state().generation).toBe(2);
    expect(a.isToolDisabled("list_versions")).toBe(true);
  });
});

describe("registry", () => {
  test("a report outlives at least three polls, whichever interval is longer", async () => {
    const backend = new FakeClusterBackend();
    const {plane} = node(backend, "a", {pollIntervalMs: 30_000, heartbeatIntervalMs: 10_000});
    await plane.sync();
    expect(backend.ttls).toEqual([90_000]);
  });

  test("each poll that is due writes this instance's report with the generation it applied", async () => {
    const backend = new FakeClusterBackend();
    const {plane, advance} = node(backend, "pod-a");
    await plane.cluster!.updateCluster({disabledTools: {add: ["get_schema"]}});
    await plane.sync();
    expect(JSON.parse(backend.heartbeats.get("pod-a")!)).toMatchObject({id: "pod-a", ...REPORT, appliedGeneration: 1});

    backend.calls.length = 0;
    advance(5_000);
    await plane.sync(); // not due yet (10 s)
    expect(backend.calls).not.toContain("heartbeat");
    advance(5_000);
    await plane.sync();
    expect(backend.calls).toContain("heartbeat");
  });

  test("instances() lists every report, sorted by id, and skips entries that are not reports", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "b-pod");
    const b = node(backend, "a-pod");
    await a.plane.sync(); await b.plane.sync();
    backend.heartbeats.set("junk", "{nope");
    backend.heartbeats.set("also-junk", JSON.stringify({id: 5}));
    const list = await a.plane.cluster!.instances();
    expect(list.map(entry => entry.id)).toEqual(["a-pod", "b-pod"]);
  });

  test("desiredGeneration reads what is stored", async () => {
    const backend = new FakeClusterBackend();
    const a = node(backend, "a").plane;
    expect(await a.cluster!.desiredGeneration()).toBe(0);
    await a.cluster!.updateCluster({disabledTools: {add: ["get_schema"]}});
    expect(await a.cluster!.desiredGeneration()).toBe(1);
    backend.down = true;
    await expect(a.cluster!.desiredGeneration()).rejects.toBeInstanceOf(ClusterUnavailableError);
  });
});

describe("lifecycle", () => {
  test("start polls at the interval, an overlapping poll is skipped, and close stops everything and closes the store", async () => {
    vi.useFakeTimers();
    try {
      const backend = new FakeClusterBackend();
      const {plane} = node(backend, "a", {pollIntervalMs: 1_000, now: () => Date.now()});
      plane.start();
      await vi.advanceTimersByTimeAsync(3_500);
      const polls = backend.calls.filter(call => call === "readState").length;
      expect(polls).toBeGreaterThanOrEqual(3);

      await plane.close();
      backend.calls.length = 0;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(backend.calls.filter(call => call === "readState")).toHaveLength(0);
      expect(backend.calls).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("close does not wait for a poll that is stuck, and the poll failing afterwards is not reported as an outage", async () => {
    const backend = new FakeClusterBackend();
    const {plane} = node(backend, "a");
    backend.onReadState = () => new Promise<void>(() => undefined); // never answers
    void plane.sync();
    await new Promise(resolve => setTimeout(resolve, 10));
    await Promise.race([plane.close(), new Promise((_resolve, reject) => setTimeout(() => reject(new Error("close waited")), 500))]);
    expect(backend.calls).toContain("close");
    expect(out.events("admin.control_plane_error")).toHaveLength(0);
  });

  test("a poll that fails after close is not logged", async () => {
    const backend = new FakeClusterBackend();
    const {plane} = node(backend, "a");
    let fail!: () => void;
    backend.onReadState = () => new Promise<void>((_resolve, reject) => { fail = () => reject(new Error("socket closed")); });
    void plane.sync();
    await new Promise(resolve => setTimeout(resolve, 10));
    await plane.close();
    fail();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(out.events("admin.control_plane_error")).toHaveLength(0);
  });

  test("close is safe to call twice and before start", async () => {
    const backend = new FakeClusterBackend();
    const {plane} = node(backend, "a");
    await plane.close();
    await plane.close();
  });
});

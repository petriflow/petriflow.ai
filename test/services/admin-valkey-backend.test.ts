import {randomUUID} from "node:crypto";
import {afterAll, afterEach, describe, expect, test} from "vitest";
import {connectAdminBackend} from "../../src/ts/services/admin/admin-valkey-backend";
import {ClusterControlPlane} from "../../src/ts/services/admin/cluster-control-plane.service";
import type {ClusterBackend} from "../../src/ts/services/admin/cluster-control-plane.service";
import {loadConfig} from "../../src/ts/services/core/config.service";
import {createLogger, getLogger, setLogger} from "../../src/ts/services/core/logger.service";
import {LogCapture} from "../logging/capture";

/** Needs a real Valkey (`VALKEY_ADDRESSES=host:port`); the CI service container provides one. */
const addresses = process.env.VALKEY_ADDRESSES;
const hasValkey = Boolean(addresses);

const open: ClusterBackend[] = [];
async function backend(prefix: string): Promise<ClusterBackend> {
  const config = loadConfig({VALKEY_ADDRESSES: addresses!, VALKEY_KEY_PREFIX: prefix}).valkey;
  const connected = await connectAdminBackend(config);
  open.push(connected);
  return connected;
}
afterEach(async () => { await Promise.all(open.splice(0).map(entry => entry.close())); });

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe.skipIf(!hasValkey)("the admin control plane's Valkey store", () => {
  const prefixes: string[] = [];
  const fresh = () => { const prefix = `admintest-${randomUUID()}`; prefixes.push(prefix); return prefix; };
  afterAll(() => undefined);

  test("the state starts empty and is written by compare-and-set only when it is still what the writer saw", async () => {
    const store = await backend(fresh());
    expect(await store.readState()).toBeNull();

    expect(await store.compareAndSetState(null, '{"generation":1}')).toBe(true);
    expect(await store.readState()).toBe('{"generation":1}');

    expect(await store.compareAndSetState(null, '{"generation":9}')).toBe(false); // somebody wrote first
    expect(await store.compareAndSetState('{"generation":0}', '{"generation":9}')).toBe(false);
    expect(await store.compareAndSetState('{"generation":1}', '{"generation":2}')).toBe(true);
    expect(await store.readState()).toBe('{"generation":2}');
  });

  test("text with unicode, quotes and a bar survives a round trip", async () => {
    const store = await backend(fresh());
    const text = JSON.stringify({reason: 'ľščťž "quoted" | bar \\ slash'});
    await store.compareAndSetState(null, text);
    expect(await store.readState()).toBe(text);
  });

  test("two stores with different prefixes do not see each other", async () => {
    const [a, b] = [await backend(fresh()), await backend(fresh())];
    await a.compareAndSetState(null, "x");
    expect(await b.readState()).toBeNull();
  });

  test("a report is listed while it is alive and disappears when its time is up", async () => {
    const store = await backend(fresh());
    await store.heartbeat("pod-a", JSON.stringify({id: "pod-a"}), 60_000);
    await store.heartbeat("pod-b", JSON.stringify({id: "pod-b"}), 400);
    expect((await store.instances()).map(text => JSON.parse(text).id).sort()).toEqual(["pod-a", "pod-b"]);

    await sleep(700);
    expect((await store.instances()).map(text => JSON.parse(text).id)).toEqual(["pod-a"]);

    await store.heartbeat("pod-a", JSON.stringify({id: "pod-a", again: true}), 60_000);
    const [only] = await store.instances();
    expect(JSON.parse(only)).toMatchObject({again: true}); // a new report replaces the old one
  });

  test("commands get increasing numbers, are returned oldest first and only when newer", async () => {
    const store = await backend(fresh());
    expect(await store.commandHead()).toBe(0);
    expect(await store.commandsSince(0)).toEqual([]);

    const first = await store.addCommand(JSON.stringify({type: "drain", target: "all"}));
    const second = await store.addCommand('{"type":"resume","target":"a|b"}'); // a bar inside the JSON
    expect([first, second]).toEqual([1, 2]);
    expect(await store.commandHead()).toBe(2);

    expect((await store.commandsSince(0)).map(entry => entry.seq)).toEqual([1, 2]);
    expect(await store.commandsSince(1)).toEqual([{seq: 2, command: '{"type":"resume","target":"a|b"}'}]);
    expect(await store.commandsSince(2)).toEqual([]);
  });

  test("only the newest 100 commands are kept, but the numbers keep counting", async () => {
    const store = await backend(fresh());
    for (let i = 0; i < 105; i++) await store.addCommand(JSON.stringify({type: "drain", target: "all", i}));
    const kept = await store.commandsSince(0);
    expect(kept).toHaveLength(100);
    expect(kept[0].seq).toBe(6);
    expect(kept.at(-1)!.seq).toBe(105);
    expect(await store.commandHead()).toBe(105);
  });

  test("two control planes writing at the same moment lose nothing: every change is in the final state", async () => {
    const prefix = fresh();
    const logs = new LogCapture();
    const previous = getLogger();
    setLogger(createLogger({destination: logs, level: "warn"}));
    try {
      const make = (id: string) => new ClusterControlPlane({
        connect: () => backend(prefix), instanceId: id, pollIntervalMs: 60_000, heartbeatIntervalMs: 60_000,
        report: () => ({version: "1", mode: "LOCAL", ready: true, draining: false, uptimeSeconds: 1, groovy: {healthy: 1, daemons: 1, queue: 0}, configHash: "h", versions: []}),
        onCommand: () => undefined,
      });
      const a = make("a");
      const b = make("b");
      await Promise.all([
        ...Array.from({length: 8}, (_u, i) => a.cluster.updateCluster({disabledTools: {add: [`tool_a${i}`]}})),
        ...Array.from({length: 8}, (_u, i) => b.cluster.updateCluster({disabledRules: {add: [`rule_b${i}`]}})),
      ]);
      expect(await a.cluster.desiredGeneration()).toBe(16);

      await a.sync(); await b.sync();
      for (const plane of [a, b]) {
        expect(plane.state().disabledTools).toHaveLength(8);
        expect(plane.state().disabledRules).toHaveLength(8);
        expect(plane.appliedGeneration()).toBe(16);
      }
      const seen = await a.cluster.instances();
      expect(seen.map(entry => entry.id)).toEqual(["a", "b"]);
      expect(seen.every(entry => entry.appliedGeneration === 16)).toBe(true);
      await Promise.all([a.close(), b.close()]);
    } finally {
      setLogger(previous);
    }
  });
});

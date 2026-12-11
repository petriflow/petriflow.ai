import {describe, expect, test, vi} from "vitest";
import {
  AdminStateError,
  getControlPlane,
  LocalControlPlane,
  setControlPlane,
} from "../../src/ts/services/admin/admin-state.service";

function plane(start = 1_000) {
  let now = start;
  return {plane: new LocalControlPlane({now: () => now}), advance: (ms: number) => { now += ms; }, now: () => now};
}

describe("initial state", () => {
  test("is empty at generation 0", () => {
    const {plane: p} = plane();
    expect(p.kind).toBe("local");
    expect(p.clusterCapable).toBe(false);
    expect(p.state()).toMatchObject({
      generation: 0, disabledTools: [], disabledRules: [], maintenance: {packaging: false, validation: false},
    });
    expect(p.state().logLevel).toBeUndefined();
    expect(p.isToolDisabled("list_versions")).toBe(false);
    expect(p.isRuleDisabled("place-tokens")).toBe(false);
    expect(p.maintenance()).toEqual({packaging: false, validation: false});
  });
});

describe("kill switches", () => {
  test("add and remove are idempotent, sorted and collapse duplicates", async () => {
    const {plane: p} = plane();
    await p.update({disabledTools: {add: ["validate_process", "list_versions", "validate_process"]}});
    expect(p.state().disabledTools).toEqual(["list_versions", "validate_process"]);
    expect(p.isToolDisabled("list_versions")).toBe(true);

    await p.update({disabledTools: {add: ["list_versions"], remove: ["validate_process", "never_added"]}});
    expect(p.state().disabledTools).toEqual(["list_versions"]);
    expect(p.isToolDisabled("validate_process")).toBe(false);
  });

  test("rules are tracked separately from tools", async () => {
    const {plane: p} = plane();
    await p.update({disabledRules: {add: ["place-tokens"]}});
    expect(p.isRuleDisabled("place-tokens")).toBe(true);
    expect(p.isToolDisabled("place-tokens")).toBe(false);
    expect(p.state().disabledRules).toEqual(["place-tokens"]);
  });
});

describe("generation", () => {
  test("goes up by one per update and two concurrent updates are both applied", async () => {
    const {plane: p} = plane();
    await Promise.all([
      p.update({disabledTools: {add: ["get_schema"]}}),
      p.update({disabledRules: {add: ["arc-direction"]}}),
    ]);
    expect(p.state().generation).toBe(2);
    expect(p.state().disabledTools).toEqual(["get_schema"]);
    expect(p.state().disabledRules).toEqual(["arc-direction"]);
    expect((await p.update({})).generation).toBe(3);
  });

  test("updatedAt follows the clock", async () => {
    const {plane: p, advance} = plane(5_000);
    advance(250);
    expect((await p.update({disabledTools: {add: ["get_schema"]}})).updatedAt).toBe(5_250);
  });
});

describe("maintenance", () => {
  test("is switched per area and keeps the reason", async () => {
    const {plane: p} = plane();
    await p.update({maintenance: {packaging: true, reason: "storage move"}});
    expect(p.maintenance()).toEqual({packaging: true, validation: false, reason: "storage move"});
    await p.update({maintenance: {validation: true}});
    expect(p.maintenance()).toEqual({packaging: true, validation: true, reason: "storage move"});
  });

  test("clearing both areas clears the reason and the deadline", async () => {
    const {plane: p} = plane();
    await p.update({maintenance: {packaging: true, validation: true, reason: "x", durationMs: 5_000}});
    await p.update({maintenance: {packaging: false, validation: false}});
    expect(p.state().maintenance).toEqual({packaging: false, validation: false});
  });

  test("a duration ends it exactly at `until`", async () => {
    const {plane: p, advance} = plane(10_000);
    await p.update({maintenance: {packaging: true, reason: "short", durationMs: 2_000}});
    expect(p.state().maintenance.until).toBe(12_000);
    advance(1_999);
    expect(p.maintenance().packaging).toBe(true);
    advance(1);
    expect(p.maintenance()).toEqual({packaging: false, validation: false});
    expect(p.state().maintenance).toEqual({packaging: false, validation: false});
  });

  test("a duration or reason with no area switched on is refused instead of silently doing nothing", async () => {
    const {plane: p} = plane();
    await expect(p.update({maintenance: {durationMs: 5_000}})).rejects.toBeInstanceOf(AdminStateError);
    await expect(p.update({maintenance: {reason: "why"}})).rejects.toBeInstanceOf(AdminStateError);
    await expect(p.update({maintenance: {packaging: false, durationMs: 5_000}})).rejects.toBeInstanceOf(AdminStateError);
    expect(p.state().generation).toBe(0);
    // Clearing is still fine, and so is setting them together with an area.
    await p.update({maintenance: {reason: null, durationMs: null}});
    await p.update({maintenance: {packaging: true, reason: "why", durationMs: 5_000}});
    expect(p.maintenance()).toEqual({packaging: true, validation: false, reason: "why"});
  });

  test("the deadline is shared by every area that is on: setting a new one moves it for all", async () => {
    const {plane: p, advance} = plane(0);
    await p.update({maintenance: {packaging: true, durationMs: 60_000}});
    advance(10_000);
    await p.update({maintenance: {validation: true}}); // no new duration: the existing deadline stays
    expect(p.state().maintenance.until).toBe(60_000);
    await p.update({maintenance: {durationMs: 120_000}});
    expect(p.state().maintenance.until).toBe(130_000);
  });

  test("an error of another class with the same name is recognised across module graphs", async () => {
    const {isAdminStateError} = await import("../../src/ts/services/admin/admin-state.service");
    const foreign = Object.assign(new Error("x"), {name: "AdminStateError"});
    expect(isAdminStateError(foreign)).toBe(true);
    expect(isAdminStateError(new Error("x"))).toBe(false);
    expect(isAdminStateError("AdminStateError")).toBe(false);
  });

  test("durationMs null removes a deadline", async () => {
    const {plane: p, advance} = plane();
    await p.update({maintenance: {packaging: true, durationMs: 1_000}});
    await p.update({maintenance: {durationMs: null}});
    advance(60_000);
    expect(p.maintenance().packaging).toBe(true);
  });
});

describe("log level", () => {
  test("is set with a mandatory duration and ends at the deadline", async () => {
    const {plane: p, advance} = plane(0);
    await p.update({logLevel: {level: "debug", durationMs: 60_000}});
    expect(p.state().logLevel).toEqual({level: "debug", until: 60_000});
    advance(59_999);
    expect(p.state().logLevel).toBeDefined();
    advance(1);
    expect(p.state().logLevel).toBeUndefined();
  });

  test("null clears it", async () => {
    const {plane: p} = plane();
    await p.update({logLevel: {level: "trace", durationMs: 120_000}});
    await p.update({logLevel: null});
    expect(p.state().logLevel).toBeUndefined();
  });
});

describe("invalid patches are refused and change nothing", () => {
  const cases: Array<[string, Parameters<LocalControlPlane["update"]>[0]]> = [
    ["a name with a slash", {disabledTools: {add: ["a/b"]}}],
    ["an empty name", {disabledTools: {add: [""]}}],
    ["a name of 65 characters", {disabledRules: {add: ["x".repeat(65)]}}],
    ["65 names", {disabledTools: {add: Array.from({length: 65}, (_u, i) => `t${i}`)}}],
    ["a reason of 201 characters", {maintenance: {packaging: true, reason: "r".repeat(201)}}],
    ["a reason with a control character", {maintenance: {packaging: true, reason: "a\u0000b"}}],
    ["a reason with a newline", {maintenance: {packaging: true, reason: "a\nb"}}],
    ["a maintenance duration of 0", {maintenance: {packaging: true, durationMs: 0}}],
    ["a maintenance duration over 7 days", {maintenance: {packaging: true, durationMs: 604_800_001}}],
    ["a fractional duration", {maintenance: {packaging: true, durationMs: 1.5}}],
    ["a log level duration under a minute", {logLevel: {level: "debug", durationMs: 59_999}}],
    ["a log level duration over a day", {logLevel: {level: "debug", durationMs: 86_400_001}}],
    ["an unknown log level", {logLevel: {level: "silent" as never, durationMs: 60_000}}],
  ];

  test.each(cases)("%s", async (_name, patch) => {
    const {plane: p} = plane();
    await p.update({disabledTools: {add: ["get_schema"]}});
    const before = p.state();
    await expect(p.update(patch)).rejects.toBeInstanceOf(AdminStateError);
    expect(p.state()).toEqual(before);
  });
});

describe("subscribe", () => {
  test("listeners hear every update until they unsubscribe", async () => {
    const {plane: p} = plane();
    const listener = vi.fn();
    const off = p.subscribe(listener);
    await p.update({disabledTools: {add: ["get_schema"]}});
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0]).toMatchObject({generation: 1});
    off();
    await p.update({disabledTools: {add: ["get_action"]}});
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test("a listener that throws does not stop the update or the other listeners", async () => {
    const {plane: p} = plane();
    const good = vi.fn();
    p.subscribe(() => { throw new Error("boom"); });
    p.subscribe(good);
    await expect(p.update({disabledTools: {add: ["get_schema"]}})).resolves.toMatchObject({generation: 1});
    expect(good).toHaveBeenCalled();
  });
});

describe("the process-wide plane", () => {
  test("getControlPlane returns one object and setControlPlane replaces it", () => {
    const original = getControlPlane();
    expect(getControlPlane()).toBe(original);
    const replacement = new LocalControlPlane();
    setControlPlane(replacement);
    expect(getControlPlane()).toBe(replacement);
    setControlPlane(original);
    expect(getControlPlane()).toBe(original);
  });
});

describe("reduceState and parseDesiredState (the rules shared by the local and the cluster state)", () => {
  test("reduceState is pure: the input is not touched and the result is one generation later", async () => {
    const {emptyState, reduceState} = await import("../../src/ts/services/admin/admin-state.service");
    const before = emptyState(100);
    const snapshot = JSON.stringify(before);
    const after = reduceState(before, {disabledTools: {add: ["b", "a"]}, maintenance: {packaging: true, durationMs: 5_000}}, 200);
    expect(JSON.stringify(before)).toBe(snapshot);
    expect(after).toMatchObject({generation: 1, updatedAt: 200, disabledTools: ["a", "b"], maintenance: {packaging: true, until: 5_200}});
  });

  test("reduceState refuses what a patch may not do, with the same error as the local plane", async () => {
    const {emptyState, reduceState, AdminStateError} = await import("../../src/ts/services/admin/admin-state.service");
    expect(() => reduceState(emptyState(0), {maintenance: {durationMs: 5_000}}, 0)).toThrow(AdminStateError);
    expect(() => reduceState(emptyState(0), {disabledTools: {add: ["no/slash"]}}, 0)).toThrow(AdminStateError);
  });

  test("parseDesiredState accepts what reduceState produces and normalises it", async () => {
    const {emptyState, reduceState, parseDesiredState} = await import("../../src/ts/services/admin/admin-state.service");
    const state = reduceState(emptyState(0), {
      disabledTools: {add: ["x"]}, maintenance: {validation: true, reason: "r", durationMs: 2_000}, logLevel: {level: "debug", durationMs: 60_000},
    }, 10);
    expect(parseDesiredState(JSON.parse(JSON.stringify(state)))).toEqual(state);
    expect(parseDesiredState({...state, disabledTools: ["b", "a", "a"]})?.disabledTools).toEqual(["a", "b"]);
  });

  test.each([
    ["null", null],
    ["a string", "state"],
    ["no generation", {updatedAt: 1, disabledTools: [], disabledRules: [], maintenance: {packaging: false, validation: false}}],
    ["a negative generation", {generation: -1, updatedAt: 1, disabledTools: [], disabledRules: [], maintenance: {packaging: false, validation: false}}],
    ["a fractional generation", {generation: 1.5, updatedAt: 1, disabledTools: [], disabledRules: [], maintenance: {packaging: false, validation: false}}],
    ["a tool name with a slash", {generation: 1, updatedAt: 1, disabledTools: ["a/b"], disabledRules: [], maintenance: {packaging: false, validation: false}}],
    ["65 rules", {generation: 1, updatedAt: 1, disabledTools: [], disabledRules: Array.from({length: 65}, (_u, i) => `r${i}`), maintenance: {packaging: false, validation: false}}],
    ["maintenance flags that are not booleans", {generation: 1, updatedAt: 1, disabledTools: [], disabledRules: [], maintenance: {packaging: "yes", validation: false}}],
    ["a reason with a control character", {generation: 1, updatedAt: 1, disabledTools: [], disabledRules: [], maintenance: {packaging: true, validation: false, reason: "a\u0000b"}}],
    ["an unknown log level", {generation: 1, updatedAt: 1, disabledTools: [], disabledRules: [], maintenance: {packaging: false, validation: false}, logLevel: {level: "silent", until: 5}}],
  ])("parseDesiredState refuses %s", async (_name, value) => {
    const {parseDesiredState} = await import("../../src/ts/services/admin/admin-state.service");
    expect(parseDesiredState(value)).toBeUndefined();
  });

  test("parseDesiredState refuses a deadline further away than a patch could have set", async () => {
    const {parseDesiredState} = await import("../../src/ts/services/admin/admin-state.service");
    const base = {generation: 1, updatedAt: 1_000, disabledTools: [], disabledRules: []};
    const week = 7 * 24 * 3_600_000;
    const day = 24 * 3_600_000;
    expect(parseDesiredState({...base, maintenance: {packaging: true, validation: false, until: 1_000 + week}})).toBeDefined();
    expect(parseDesiredState({...base, maintenance: {packaging: true, validation: false, until: 1_001 + week}})).toBeUndefined();
    expect(parseDesiredState({...base, maintenance: {packaging: false, validation: false}, logLevel: {level: "debug", until: 1_000 + day}})).toBeDefined();
    expect(parseDesiredState({...base, maintenance: {packaging: false, validation: false}, logLevel: {level: "debug", until: 1_001 + day}})).toBeUndefined();
    expect(parseDesiredState({...base, maintenance: {packaging: false, validation: false}, logLevel: {level: "debug", until: 9e15}})).toBeUndefined();
  });

  test("replace takes over a state, tells listeners when the generation changed and not otherwise", async () => {
    const {emptyState, reduceState} = await import("../../src/ts/services/admin/admin-state.service");
    const {plane: p} = plane();
    const listener = vi.fn();
    p.subscribe(listener);

    const next = reduceState(emptyState(0), {disabledTools: {add: ["list_versions"]}}, 5);
    p.replace(next);
    expect(p.isToolDisabled("list_versions")).toBe(true);
    expect(p.appliedGeneration()).toBe(1);
    expect(listener).toHaveBeenCalledTimes(1);

    p.replace({...next}); // the same state again (the next poll found nothing new)
    expect(listener).toHaveBeenCalledTimes(1);

    p.replace({...next, disabledTools: ["get_schema"]}); // same generation, different content (a rewritten store)
    expect(listener).toHaveBeenCalledTimes(2);
    expect(p.isToolDisabled("get_schema")).toBe(true);
  });
});

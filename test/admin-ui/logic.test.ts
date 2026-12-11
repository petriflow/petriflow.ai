import {expect, test} from "vitest";
import {
  allowedLogLevels, attentionItems, backoffDelay, capabilitiesFrom, convergence, describeError, detectDrift, formatBytes, formatDuration,
  instancesOf, LOG_LEVELS, scopeQuery, secondsSince, shortHash, versionMatrix,
} from "../../src/admin-ui/lib/logic.js";

const instance = (id: string, extra: Record<string, unknown> = {}) => ({
  id, version: "1.2.1", mode: "LOCAL", ready: true, draining: false, uptimeSeconds: 60,
  groovy: {healthy: 2, daemons: 2, queue: 1}, appliedGeneration: 3, configHash: "aaaaaaaaaaaa",
  versions: [{version: "1.1.0", contentHash: "h110"}, {version: "1.2.0", contentHash: "h120"}], ...extra,
});

test("sizes and durations are short and never throw on odd input", () => {
  expect(formatBytes(0)).toBe("0 B");
  expect(formatBytes(1023)).toBe("1023 B");
  expect(formatBytes(1536)).toBe("1.5 KiB");
  expect(formatBytes(5 * 1024 * 1024)).toBe("5 MiB");
  expect(formatBytes(250 * 1024 * 1024)).toBe("250 MiB");
  expect(formatBytes(-1)).toBe("–");
  expect(formatBytes(NaN)).toBe("–");
  expect(formatBytes(2 ** 60)).toMatch(/TiB$/);
  expect(formatDuration(5)).toBe("5s");
  expect(formatDuration(125)).toBe("2m");
  expect(formatDuration(3 * 3600 + 120)).toBe("3h 2m");
  expect(formatDuration(3 * 86400 + 4 * 3600)).toBe("3d 4h");
  expect(formatDuration(-3)).toBe("–");
  expect(shortHash("abcdef1234567890")).toBe("abcdef12");
  expect(shortHash(null)).toBe("–");
  expect(shortHash("")).toBe("–");
  expect(secondsSince(1_000, 6_400)).toBe(5);
  expect(secondsSince(undefined, 6_400)).toBeNull();
});

test("the poll delay doubles with every failure and stops at a minute", () => {
  expect([0, 1, 2, 3, 4, 5, 10].map(failures => backoffDelay(5_000, failures))).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
  expect(backoffDelay(15_000, -2)).toBe(15_000);
});

test("an action is sent for the cluster or for this instance, and an instance id is encoded", () => {
  expect(scopeQuery("instance")).toBe("");
  expect(scopeQuery("instance", "pod-a")).toBe("");
  expect(scopeQuery("cluster")).toBe("?scope=cluster");
  expect(scopeQuery("cluster", "pod-a")).toBe("?scope=cluster&instance=pod-a");
  expect(scopeQuery("cluster", "a&scope=instance")).toBe("?scope=cluster&instance=a%26scope%3Dinstance");
});

test("capabilities default to nothing when the server says nothing", () => {
  expect(capabilitiesFrom({capabilities: {auth: true, mutating: true, cluster: false}})).toEqual({auth: true, mutating: true, cluster: false});
  expect(capabilitiesFrom(undefined)).toEqual({auth: false, mutating: false, cluster: false});
  expect(capabilitiesFrom({capabilities: {mutating: "yes"}}).mutating).toBe(true);
});

test("instancesOf gives every view the same safe shape, whatever the server sent", () => {
  const [a] = instancesOf({instances: [{id: 7, ready: 1}]});
  expect(a).toMatchObject({id: "7", ready: true, draining: false, uptimeSeconds: 0, groovy: {healthy: 0, daemons: 0, queue: 0}, versions: []});
  expect(instancesOf(undefined)).toEqual([]);
});

test("convergence counts the instances that have the stored generation", () => {
  const cluster = {desiredGeneration: 5, instances: [instance("a", {appliedGeneration: 5}), instance("b", {appliedGeneration: 5}), instance("c", {appliedGeneration: 4})]};
  expect(convergence(cluster)).toEqual({desired: 5, converged: 2, total: 3, pending: ["c"], percent: 67});
  expect(convergence({desiredGeneration: 0, instances: []})).toMatchObject({total: 0, converged: 0, percent: 100});
  // without a stored generation (no Valkey) the highest one is the target
  expect(convergence({instances: [instance("a", {appliedGeneration: 2}), instance("b", {appliedGeneration: 1})]})).toMatchObject({desired: 2, pending: ["b"]});
});

test("drift names the odd instance out and what it differs in", () => {
  const pods = instancesOf({instances: [instance("a"), instance("b"), instance("c"), instance("d", {version: "1.2.0", configHash: "bbbbbbbbbbbb"})]});
  const drift = detectDrift(pods);
  expect(drift.map(finding => finding.field)).toEqual(["image", "config"]);
  expect(drift[0]).toMatchObject({ids: ["d"], message: "d runs image 1.2.0, the other 3 run 1.2.1"});
  expect(drift[1].ids).toEqual(["d"]);
  expect(detectDrift(instancesOf({instances: [instance("a"), instance("b")]}))).toEqual([]);
  expect(detectDrift([])).toEqual([]);
  expect(detectDrift(undefined as never)).toEqual([]);
});

test("an even split is reported without picking a side", () => {
  const pods = instancesOf({instances: [instance("a"), instance("b", {version: "1.2.0"})]});
  expect(detectDrift(pods)[0].message).toBe("Instances do not agree on the image version");
});

test("different Petriflow data under one version counts as drift", () => {
  const pods = instancesOf({instances: [
    instance("a"), instance("b"),
    instance("c", {versions: [{version: "1.1.0", contentHash: "h110"}, {version: "1.2.0", contentHash: "CHANGED"}]}),
  ]});
  expect(detectDrift(pods).map(finding => finding.field)).toEqual(["data"]);
});

test("the version matrix has a cell per instance and version and marks the versions that disagree", () => {
  const pods = instancesOf({instances: [
    instance("a"), instance("b", {versions: [{version: "1.1.0", contentHash: "h110"}]}),
    instance("c", {versions: [{version: "1.1.0", contentHash: "OTHER"}, {version: "1.2.0", contentHash: "h120"}]}),
  ]});
  const matrix = versionMatrix(pods);
  expect(matrix.versions).toEqual(["1.1.0", "1.2.0"]);
  expect(matrix.rows[1].cells["1.2.0"]).toEqual({present: false, hash: null});
  expect(matrix.rows[0].cells["1.1.0"]).toEqual({present: true, hash: "h110"});
  expect(matrix.drift).toEqual({"1.1.0": true, "1.2.0": true});
  expect(versionMatrix([]).versions).toEqual([]);
  expect(versionMatrix(instancesOf({instances: [instance("a"), instance("b")]})).drift).toEqual({"1.1.0": false, "1.2.0": false});
});

test("versions are sorted as numbers, not as text", () => {
  const pods = instancesOf({instances: [instance("a", {versions: [{version: "1.10.0"}, {version: "1.9.0"}, {version: "1.2.0"}]})]});
  expect(versionMatrix(pods).versions).toEqual(["1.2.0", "1.9.0", "1.10.0"]);
});

test("the attention list covers drains, unready instances, lag, drift, degraded store and maintenance", () => {
  const cluster = {
    desiredGeneration: 4, degraded: true,
    instances: [instance("a", {appliedGeneration: 4}), instance("b", {draining: true, ready: false, appliedGeneration: 3}), instance("c", {ready: false, appliedGeneration: 4}),
      instance("d", {groovy: {healthy: 0, daemons: 2, queue: 0}, appliedGeneration: 4, version: "1.2.0"})],
  };
  const items = attentionItems({cluster, flags: {maintenance: {packaging: true, validation: false}}});
  const text = items.map(item => `${item.level}:${item.instance}:${item.text}`).join("\n");
  expect(text).toContain("warning::Valkey cannot be reached");
  expect(text).toContain("warning:b:drained");
  expect(text).toContain("error:c:not ready");
  expect(text).toContain("error:d:no Groovy validator is running");
  expect(text).toContain("info:b:applied generation 3, stored 4");
  expect(text).toContain("drift:");
  expect(text).toContain("maintenance is on for packaging (no end set)");
  expect(items.some(item => item.instance === "b" && item.text === "not ready")).toBe(false); // a drained instance is not also "not ready"
  expect(attentionItems({cluster: {instances: [instance("a")]}, flags: {maintenance: {packaging: false, validation: false}}})).toEqual([]);
});

test("only levels at least as verbose as the configured one are offered", () => {
  expect(allowedLogLevels("info")).toEqual(["trace", "debug", "info"]);
  expect(allowedLogLevels("trace")).toEqual(["trace"]);
  expect(allowedLogLevels("silent")).toEqual(LOG_LEVELS);
  expect(allowedLogLevels("error")).toEqual(["trace", "debug", "info", "warn", "error"]);
});

test("errors are explained in a sentence, and an odd server text is clipped", () => {
  expect(describeError(503, {error: "cluster_unavailable"})).toContain("Valkey");
  expect(describeError(409, {error: "locked_by_environment"})).toContain("configuration");
  expect(describeError(409, {error: "ambiguous_ref"})).toContain("same short reference");
  expect(describeError(400, {error: "level_too_quiet"})).toContain("quieter");
  expect(describeError(401, null)).toBe("The token was not accepted.");
  expect(describeError(404, {})).toContain("Not found");
  expect(describeError(500, {error: "Internal error"})).toContain("request id");
  expect(describeError(400, {error: "x".repeat(500)}).length).toBeLessThanOrEqual(200);
  expect(describeError(418, undefined)).toBe("The request failed (418).");
  expect(describeError(503, {status: "partial", failedVersions: ["1.0.0"]})).toContain("Some versions");
  expect(describeError(503, {status: "failed", error: "GitHub is down"})).toBe("Synchronization failed: GitHub is down");
  expect(describeError(503, {status: "failed"})).toBe("Synchronization failed.");
});

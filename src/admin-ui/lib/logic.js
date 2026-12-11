// Everything the console decides that is not about the DOM: formatting, drift, convergence, backoff, error wording.
// Pure functions, tested in Node.

export const POLL_FAST_MS = 5_000;
export const POLL_SLOW_MS = 15_000;
export const POLL_MAX_MS = 60_000;

export const DURATIONS = [
  {label: "15 minutes", ms: 15 * 60_000},
  {label: "1 hour", ms: 3_600_000},
  {label: "4 hours", ms: 4 * 3_600_000},
  {label: "24 hours", ms: 24 * 3_600_000},
  {label: "7 days", ms: 7 * 24 * 3_600_000},
];
/** The log level may last 24 hours at most. */
export const LOG_DURATIONS = DURATIONS.filter((d) => d.ms <= 24 * 3_600_000);
/** From the most verbose; a level is offered only when it is at least as verbose as the configured one. */
export const LOG_LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"];

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "–";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value >= 100 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`;
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "–";
  const s = Math.floor(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const hours = Math.floor(m / 60);
  if (hours < 24) return `${hours}h ${m % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export const shortHash = (hash, length = 8) => (typeof hash === "string" && hash ? hash.slice(0, length) : "–");

/** Poll interval after `failures` errors in a row: the base, doubled each time, never above a minute. */
export const backoffDelay = (baseMs, failures, maxMs = POLL_MAX_MS) => Math.min(baseMs * 2 ** Math.max(0, failures), maxMs);

export const secondsSince = (then, now) => (typeof then === "number" ? Math.max(0, Math.round((now - then) / 1000)) : null);

/** `?scope=cluster&instance=<id>` for an action in a cluster, nothing for this instance. */
export function scopeQuery(scope, instance) {
  if (scope !== "cluster") return "";
  return `?scope=cluster${instance ? `&instance=${encodeURIComponent(instance)}` : ""}`;
}

/** What the server says it can do. Without a token it is read-only; a 401 on the probe means a token is needed. */
export function capabilitiesFrom(info) {
  const c = info?.capabilities ?? {};
  return {auth: Boolean(c.auth), mutating: Boolean(c.mutating), cluster: Boolean(c.cluster)};
}

/** The instances of a `/admin/cluster` answer, in a shape every view can rely on. */
export function instancesOf(cluster) {
  return (cluster?.instances ?? []).map((i) => ({
    id: String(i.id),
    version: String(i.version ?? ""),
    mode: String(i.mode ?? ""),
    ready: Boolean(i.ready),
    draining: Boolean(i.draining),
    uptimeSeconds: Number(i.uptimeSeconds ?? 0),
    groovy: {healthy: Number(i.groovy?.healthy ?? 0), daemons: Number(i.groovy?.daemons ?? 0), queue: Number(i.groovy?.queue ?? 0)},
    appliedGeneration: Number(i.appliedGeneration ?? 0),
    configHash: String(i.configHash ?? ""),
    versions: Array.isArray(i.versions) ? i.versions.map((v) => ({version: String(v.version), contentHash: v.contentHash ? String(v.contentHash) : null})) : [],
  }));
}

/** How many instances have caught up with the stored state. */
export function convergence(cluster) {
  const instances = instancesOf(cluster);
  const desired = Number.isFinite(cluster?.desiredGeneration) ? cluster.desiredGeneration : Math.max(0, ...instances.map((i) => i.appliedGeneration));
  const pending = instances.filter((i) => i.appliedGeneration !== desired).map((i) => i.id);
  const total = instances.length;
  const done = total - pending.length;
  return {desired, converged: done, total, pending, percent: total === 0 ? 100 : Math.round((done / total) * 100)};
}

function groupBy(instances, valueOf) {
  const groups = new Map();
  for (const instance of instances) {
    const key = valueOf(instance);
    groups.set(key, [...(groups.get(key) ?? []), instance]);
  }
  return groups;
}

const versionsKey = (instance) => JSON.stringify([...instance.versions].sort((a, b) => a.version.localeCompare(b.version)).map((v) => [v.version, v.contentHash]));

/** Where instances differ: the image, the configuration, the Petriflow data. The most common value is "normal"; the rest are named. */
export function detectDrift(instancesInput) {
  const instances = Array.isArray(instancesInput) ? instancesInput : [];
  const findings = [];
  const fields = [
    ["image", (i) => i.version, "the image version"],
    ["config", (i) => i.configHash, "the configuration"],
    ["data", versionsKey, "the Petriflow data"],
  ];
  for (const [field, valueOf, label] of fields) {
    const groups = [...groupBy(instances, valueOf).entries()].sort((a, b) => b[1].length - a[1].length);
    if (groups.length < 2) continue;
    const [normalValue, normal] = groups[0];
    const odd = groups.slice(1).flatMap(([, members]) => members.map((m) => m.id));
    const clear = groups[1][1].length < normal.length; // one group is the majority
    let message = `Instances do not agree on ${label}`;
    if (clear) {
      const others = normal.length === 1 ? "the other" : `the other ${normal.length}`;
      message = field === "image"
        ? `${odd.join(", ")} ${odd.length === 1 ? "runs" : "run"} image ${groups[1][0]}, ${others} ${normal.length === 1 ? "runs" : "run"} ${normalValue}`
        : `${odd.join(", ")} ${odd.length === 1 ? "differs" : "differ"} from ${others} in ${label}`;
    }
    findings.push({field, ids: odd, message});
  }
  return findings;
}

/** Items for the "Needs attention" table. Levels: error, warning, info. */
export function attentionItems({cluster, flags}) {
  const instances = instancesOf(cluster);
  const items = [];
  if (cluster?.degraded) items.push({level: "warning", instance: "", text: "Valkey cannot be reached: only this instance is shown"});
  for (const i of instances) {
    if (i.draining) items.push({level: "warning", instance: i.id, text: "drained: not receiving traffic"});
    else if (!i.ready) items.push({level: "error", instance: i.id, text: "not ready"});
    if (i.groovy.daemons > 0 && i.groovy.healthy === 0) items.push({level: "error", instance: i.id, text: "no Groovy validator is running"});
  }
  const state = convergence(cluster);
  for (const id of state.pending) {
    const i = instances.find((x) => x.id === id);
    items.push({level: "info", instance: id, text: `applied generation ${i.appliedGeneration}, stored ${state.desired}`});
  }
  for (const drift of detectDrift(instances)) items.push({level: "warning", instance: drift.ids.join(", "), text: `drift: ${drift.message}`});
  const m = flags?.maintenance;
  if (m?.packaging || m?.validation) {
    const areas = [m.packaging && "packaging", m.validation && "validation"].filter(Boolean).join(" and ");
    items.push({level: "info", instance: "", text: `maintenance is on for ${areas}${m.until ? ` until ${new Date(m.until).toLocaleTimeString()}` : " (no end set)"}`});
  }
  return items;
}

/** Instances x Petriflow versions, with the content hash in each cell and the versions whose hashes disagree. */
export function versionMatrix(instancesInput) {
  const instances = Array.isArray(instancesInput) ? instancesInput : [];
  const versions = [...new Set(instances.flatMap((i) => i.versions.map((v) => v.version)))].sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));
  const rows = instances.map((i) => ({
    id: i.id,
    cells: Object.fromEntries(versions.map((version) => {
      const found = i.versions.find((v) => v.version === version);
      return [version, found ? {present: true, hash: found.contentHash} : {present: false, hash: null}];
    })),
  }));
  const drift = Object.fromEntries(versions.map((version) => {
    const cells = rows.map((r) => r.cells[version]);
    const distinct = new Set(cells.filter((c) => c.present).map((c) => c.hash));
    return [version, distinct.size > 1 || cells.some((c) => !c.present) && cells.some((c) => c.present)];
  }));
  return {versions, rows, drift};
}

/** The log levels an operator may ask for: at least as verbose as the configured one. */
export function allowedLogLevels(configured) {
  const floor = LOG_LEVELS.indexOf(configured);
  return floor === -1 ? [...LOG_LEVELS] : LOG_LEVELS.filter((_level, index) => index <= floor);
}

const MESSAGES = {
  cluster_unavailable: "The shared store (Valkey) cannot be reached. Nothing was changed.",
  cluster_scope_unavailable: "This server has no shared control plane, so changes can only apply to this instance.",
  locked_by_environment: "That tool or rule is switched off by the server's configuration and cannot be switched on here.",
  ambiguous_ref: "Two batches have the same short reference, so nothing was deleted.",
  level_too_quiet: "That level is quieter than the configured one. Choose a more verbose level.",
  Unauthorized: "The token was not accepted.",
};

/** A sentence for an error body from the API (`{status, error}`); never trusts the text to be short. */
export function describeError(status, body) {
  const text = typeof body?.error === "string" ? body.error : "";
  if (MESSAGES[text]) return MESSAGES[text];
  // The synchronization route answers {status: "partial" | "failed", error?} with a 503.
  if (body?.status === "partial") return "Some versions could not be synchronized. The server log has the details.";
  if (body?.status === "failed") return `Synchronization failed${text ? `: ${text.slice(0, 160)}` : "."}`;
  if (status === 401) return MESSAGES.Unauthorized;
  if (status === 404) return "Not found, or already gone.";
  if (status === 413) return "The request was too large.";
  if (status === 503) return text === "Batch store unavailable" ? "The batch store cannot be reached." : "The server is not able to do that right now. Try again in a moment.";
  if (status >= 500) return "The server had a problem. Check its log with the request id.";
  return text ? text.slice(0, 200) : `The request failed (${status}).`;
}


/** Order of the views in the navigation. */
export const VIEWS = ["overview", "instances", "controls", "batches", "versions"];
export const POLL_FOR = {overview: POLL_FAST_MS, instances: POLL_FAST_MS, controls: POLL_FAST_MS, batches: POLL_SLOW_MS, versions: POLL_SLOW_MS};

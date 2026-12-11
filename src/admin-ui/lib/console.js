// The admin console as one Alpine component: state, what the page shows (getters), and what the buttons do (methods).
// `index.html` only reads and calls this object, with expressions the Alpine CSP build accepts (property reads, method calls,
// comparisons, ternaries; no property assignment, no arrow functions). Everything that decides something lives here, as plain
// JavaScript that Node tests run against a fake api. Text from the server is handed to the template unchanged and shown with
// `x-text`, which sets text content; `x-html` is never used (a test scans for it).

import {
  allowedLogLevels, attentionItems, backoffDelay, capabilitiesFrom, convergence, describeError, detectDrift, DURATIONS, formatBytes,
  formatDuration, instancesOf, LOG_DURATIONS, POLL_FOR, scopeQuery, secondsSince, shortHash, versionMatrix, VIEWS,
} from "./logic.js";

const NO_END = "none";
const TITLES = {overview: "Overview", instances: "Instances", controls: "Controls", batches: "Batches", versions: "Versions"};
const NAV = VIEWS.map((id) => ({id, title: TITLES[id]}));
const LEVEL_LABEL = {error: "problem", warning: "check", info: "note"};
const LEVEL_TONE = {error: "err", warning: "warn", info: "info"};
const DURATION_OPTIONS = DURATIONS.map((d) => ({value: String(d.ms), label: d.label}));
const LOG_DURATION_OPTIONS = LOG_DURATIONS.map((d) => ({value: String(d.ms), label: d.label}));

/** The state key and api method each view reads: a key that is `undefined` has not arrived yet, `null` means the server refused. */
const WANTED = {
  overview: [["info", "info"], ["cluster", "cluster"], ["status", "status"], ["flags", "flags"]],
  instances: [["cluster", "cluster"]],
  controls: [["cluster", "cluster"], ["flags", "flags"]],
  batches: [["batchInfo", "batches"]],
  versions: [["cluster", "cluster"], ["versionInfo", "versions"]],
};

const errorText = (e) => (e?.kind === "network" ? "No answer from the server." : describeError(e?.status, e?.body));

/**
 * @param {{api: (onUnauthorized: () => void) => object, hash?: () => string, replaceHash?: (view: string) => void}} deps
 *   `api` builds the api client; the component hands it what to do on a 401.
 */
export function createConsole({api: makeApi, hash = () => "", replaceHash = () => {}}) {
  // Not part of the reactive state: timers and in-flight bookkeeping.
  let timer;
  let current = null; // the poll cycle that is running now (a fetch, plus one more when the view changed meanwhile)
  let queued = false;
  let resolveDialog = null;
  let toastId = 0;
  let self; // the object Alpine hands to methods (reactive); the plain object until init() runs
  const api = makeApi(() => self.unauthorized());

  const vm = {
    // ---- state ----
    phase: "loading", // loading | login | unreachable | ready
    view: "overview",
    scope: "cluster",
    capabilities: {auth: false, mutating: false, cluster: false},
    info: undefined, cluster: undefined, status: undefined, flags: undefined, versionInfo: undefined, batchInfo: undefined,
    failures: 0,
    updatedAt: null,
    clock: Date.now(),
    tokenInput: "",
    loginError: "",
    expanded: {},
    maintenance: {packaging: true, validation: false, reason: "", durationMs: DURATION_OPTIONS[1].value},
    logForm: {level: "debug", durationMs: LOG_DURATION_OPTIONS[0].value},
    purgeTarget: "",
    dialog: {open: false, title: "", body: "", confirmLabel: "Confirm", danger: false, requireText: "", typed: ""},
    toasts: [],

    // ---- lifecycle ----
    init() {
      self = this;
      document.addEventListener("visibilitychange", () => { if (document.hidden) self.stop(); else self.pollNow(); });
      window.addEventListener("hashchange", () => { const wanted = hash().replace(/^#\//, ""); if (VIEWS.includes(wanted) && wanted !== self.view) self.setView(wanted); });
      setInterval(() => { self.clock = Date.now(); }, 1_000);
      const first = hash().replace(/^#\//, "");
      if (VIEWS.includes(first)) this.view = first;
      return this.start();
    },

    async start() {
      this.phase = "loading";
      try {
        this.begin(await api.info());
      } catch (e) {
        this.phase = e?.kind === "unauthorized" ? "login" : "unreachable";
      }
    },

    begin(info) {
      this.info = info;
      this.capabilities = capabilitiesFrom(info);
      if (!this.capabilities.cluster) this.scope = "instance";
      this.phase = "ready";
      this.loginError = "";
      this.tokenInput = "";
      this.pollNow();
    },

    async signIn() {
      const value = this.tokenInput.trim();
      if (!value) { this.loginError = "Enter the token."; return; }
      api.setToken(value);
      try {
        this.begin(await api.info());
      } catch (e) {
        api.clearToken();
        this.loginError = e?.kind === "unauthorized" ? "The token was not accepted." : "Cannot reach the server.";
        this.phase = "login";
      }
    },

    signOut() {
      api.clearToken();
      this.endSession();
      this.loginError = "";
    },

    /** The server refused the token (it was changed, or this one was wrong). */
    unauthorized() {
      this.endSession();
      this.loginError = "";
    },

    /** Nothing of the last session stays in memory, and a question that is still open is answered "no". */
    endSession() {
      this.answer(false);
      this.stop();
      Object.assign(this, {
        phase: "login", info: undefined, cluster: undefined, status: undefined, flags: undefined, versionInfo: undefined, batchInfo: undefined,
        expanded: {}, failures: 0, updatedAt: null, tokenInput: "",
      });
    },

    // ---- polling ----
    stop() { clearTimeout(timer); timer = undefined; },

    /**
     * Fetches what the current view shows. A caller that arrives while a poll is running gets that poll's promise, which also
     * covers one more fetch for the view that is open by then: when it resolves, the data is newer than the call.
     */
    poll() {
      if (this.phase !== "ready") return Promise.resolve();
      if (current) { queued = true; return current; }
      current = this.pollCycle().finally(() => { current = null; });
      return current;
    },

    async pollCycle() {
      do {
        queued = false;
        await this.fetchOnce();
      } while (queued && this.phase === "ready");
      queued = false;
    },

    async fetchOnce() {
      const wanted = WANTED[this.view];
      const results = await Promise.allSettled(wanted.map(([, method]) => api[method]()));
      if (this.phase !== "ready") return; // signed out meanwhile
      let answered = 0;
      results.forEach((result, index) => {
        const key = wanted[index][0];
        if (result.status === "fulfilled") { this[key] = result.value; answered++; }
        else if (result.reason?.kind === "http") { this[key] = null; answered++; } // the server answered with an error: show that
      });
      this.failures = answered === 0 ? this.failures + 1 : 0;
      if (answered > 0) { this.updatedAt = Date.now(); this.clock = Date.now(); }
      this.normalizeForms();
    },

    schedule() {
      this.stop();
      if ((typeof document !== "undefined" && document.hidden) || this.phase !== "ready") return;
      timer = setTimeout(async () => {
        try { await self.poll(); } finally { self.schedule(); }
      }, backoffDelay(POLL_FOR[this.view], this.failures));
    },

    async pollNow() { this.stop(); await this.poll(); this.schedule(); },

    /** A form must never show a value the server would refuse: fall back to the first valid one when the data changes. */
    normalizeForms() {
      const levels = this.logLevels;
      if (levels.length > 0 && !levels.includes(this.logForm.level)) this.logForm.level = levels[0];
      const clients = this.clientOptions;
      if (clients.length > 0 && !clients.includes(this.purgeTarget)) this.purgeTarget = clients[0];
      if (clients.length === 0) this.purgeTarget = "";
    },

    // ---- navigation ----
    setView(view) {
      if (!VIEWS.includes(view)) return;
      this.view = view;
      replaceHash(view);
      this.pollNow();
    },
    toggleDetails(id) { this.expanded = {...this.expanded, [id]: !this.expanded[id]}; },
    isOpen(id) { return Boolean(this.expanded[id]); },
    retry() { return this.start(); },

    // ---- feedback ----
    toast(text, tone = "ok") {
      const id = ++toastId;
      this.toasts = [...this.toasts, {id, text, tone}];
      setTimeout(() => { self.toasts = self.toasts.filter((t) => t.id !== id); }, tone === "err" ? 9_000 : 5_000);
    },

    /** Asks before something that cannot be taken back, or that reaches every instance. Resolves true only on "confirm". */
    ask({title, body, confirmLabel = "Confirm", danger = false, requireText = ""}) {
      this.answer(false);
      this.dialog = {open: true, title, body, confirmLabel, danger, requireText, typed: ""};
      return new Promise((resolve) => { resolveDialog = resolve; });
    },
    answer(yes) {
      if (!resolveDialog) return;
      if (yes && this.confirmDisabled) return; // the word has not been typed yet: stay open
      const resolve = resolveDialog;
      resolveDialog = null;
      this.dialog = {...this.dialog, open: false, typed: ""};
      resolve(Boolean(yes));
    },
    /** Keeps the native <dialog> in step with `dialog.open` (called from x-effect, so it re-runs when that changes). */
    syncDialog(element) {
      if (this.dialog.open && !element.open) element.showModal();
      else if (!this.dialog.open && element.open) element.close();
    },
    get confirmDisabled() { return Boolean(this.dialog.requireText) && this.dialog.typed.trim() !== this.dialog.requireText; },

    /** Runs a change, shows what happened, refreshes. Errors are shown, never thrown. Resolves whether it worked. */
    async run(done, work) {
      let ok = false;
      try {
        const result = await work();
        ok = true;
        this.toast(typeof done === "function" ? done(result) : done, "ok");
        await this.pollNow();
      } catch (e) {
        if (!ok && e?.kind !== "unauthorized") this.toast(errorText(e), "err");
      }
      return ok;
    },
    query() { return this.capabilities.cluster ? scopeQuery(this.scope) : ""; },
    wide() { return this.capabilities.cluster && this.scope === "cluster"; },

    // ---- actions ----
    async instanceAction(id, kind) {
      const cluster = this.capabilities.cluster;
      const q = cluster ? scopeQuery("cluster", id) : "";
      if (kind === "drain" && !await this.ask({title: `Drain ${id}?`, body: "It stops receiving traffic (readiness fails) but keeps running. You can resume it.", confirmLabel: "Drain"})) return;
      if (kind === "restart" && !await this.ask({title: `Restart Groovy on ${id}?`, body: "Validators are replaced one by one; running validations finish and queued ones wait a few seconds.", confirmLabel: "Restart"})) return;
      const call = {drain: () => api.drain(q), resume: () => api.resume(q), restart: () => api.restartGroovy(q)}[kind];
      const word = {drain: "Drain", resume: "Resume", restart: "Groovy restart"}[kind];
      await this.run(cluster ? `${word} queued for ${id}: it takes effect within a few seconds.` : `${word} done.`, call);
    },

    async toggleFlag(row) {
      if (row.locked) return;
      if (!row.off && !await this.ask({
        title: `Switch off ${row.name}?`, danger: true, confirmLabel: "Switch off",
        body: `The ${row.kind} stops working ${this.wide() ? "on every instance" : "on this instance"}. Calls to a tool get an error until it is switched on again.`,
      })) return;
      const verb = row.off ? "enable" : "disable";
      const body = row.kind === "tool" ? {tools: {[verb]: [row.name]}} : {rules: {[verb]: [row.name]}};
      const ok = await this.run(`${row.name} is ${row.off ? "on" : "off"}.`, () => api.putFlags(this.query(), body));
      const entry = (this.flags?.[row.kind === "tool" ? "tools" : "rules"] ?? []).find((e) => e.name === row.name);
      if (ok && entry && (entry.disabledBy != null) !== !row.off) {
        this.toast(`${row.name} is still ${row.off ? "off" : "on"}: it was switched ${row.off ? "off" : "on"} in the other scope (the whole cluster or this instance only).`, "err");
      }
    },

    toggleArea(area) { this.maintenance[area] = !this.maintenance[area]; },
    async applyMaintenance() {
      const f = this.maintenance;
      if (!f.packaging && !f.validation) { this.toast("Choose packaging, validation or both.", "err"); return; }
      const wide = this.wide();
      const areas = [f.packaging && "packaging", f.validation && "validation"].filter(Boolean).join(" and ");
      if (!await this.ask({
        title: "Switch on maintenance?", danger: true, confirmLabel: "Switch on", requireText: wide ? "maintenance" : "",
        body: `New ${areas} requests are refused ${wide ? "on every instance" : "on this instance"}. An area that is already in maintenance stays so. Work that is already running finishes.`,
      })) return;
      // Only the ticked areas are switched on (the API merges: an area left out keeps its state). A blank reason clears the old
      // one and "No end" removes an old deadline, so what the form shows is what ends up stored.
      const body = {reason: f.reason.trim(), durationMs: f.durationMs === NO_END ? null : Number(f.durationMs)};
      if (f.packaging) body.packaging = true;
      if (f.validation) body.validation = true;
      await this.run("Maintenance is on.", () => api.putMaintenance(this.query(), body));
    },
    async clearMaintenance() {
      const ok = await this.run("Maintenance is off.", () => api.putMaintenance(this.query(), {packaging: false, validation: false}));
      const m = this.flags?.maintenance;
      if (ok && (m?.packaging || m?.validation)) this.toast("Maintenance is still on: it was switched on in the other scope (the whole cluster or this instance only).", "err");
    },
    async applyLogLevel() {
      const level = this.logLevels.includes(this.logForm.level) ? this.logForm.level : this.logLevels[0];
      await this.run(`Log level ${level} is on for a while.`, () => api.putLogLevel(this.query(), {level, durationMs: Number(this.logForm.durationMs)}));
    },
    async clearLogLevel() {
      await this.run("Log level is back to the configured one.", () => api.clearLogLevel(this.query()));
    },

    async deleteBatch(ref) {
      if (!await this.ask({title: `Delete batch ${ref}?`, danger: true, confirmLabel: "Delete", body: "The uploaded files of this batch are removed. Its owner has to start again."})) return;
      await this.run("Batch deleted.", () => api.deleteBatch(ref));
    },
    async sweepBatches() {
      await this.run((r) => `${r?.removed ?? 0} expired batches removed.`, () => api.sweepBatches());
    },
    async purge() {
      const client = this.purgeTarget;
      if (!client) return;
      if (!await this.ask({title: `Purge all batches of ${client}?`, danger: true, confirmLabel: "Purge", requireText: client, body: "Every open batch of this client is removed."})) return;
      await this.run((r) => `${r?.removed ?? 0} batches removed.`, () => api.purgeClient(client));
    },
    async syncNow() {
      await this.run("Synchronization finished.", () => api.sync());
    },

    // ---- what the page shows: general ----
    get isLoading() { return this.phase === "loading"; },
    get isLogin() { return this.phase === "login"; },
    get isUnreachable() { return this.phase === "unreachable"; },
    get isReady() { return this.phase === "ready"; },
    get canWrite() { return this.capabilities.mutating; },
    get readOnly() { return !this.capabilities.mutating; },
    get hasAuth() { return this.capabilities.auth; },
    get clustered() { return this.capabilities.cluster; },
    get showScope() { return this.capabilities.cluster && this.capabilities.mutating; },
    get clusterOptionLabel() {
      const count = this.cluster?.instances?.length;
      return `Cluster${count ? ` (${count} instances)` : ""}`;
    },
    get nav() { return NAV; },
    get versionLabel() { return this.info?.instance?.version ? `v${this.info.instance.version}` : ""; },
    get connectionLost() { return this.failures > 0; },
    get updatedLabel() {
      if (!this.updatedAt) return "Connecting…";
      return `Updated ${secondsSince(this.updatedAt, this.clock) ?? 0}s ago`;
    },
    /** The data of the current view has not arrived yet. */
    get loading() { return WANTED[this.view].some(([key]) => this[key] === undefined); },
    get flagsFailed() { return this.flags === null; },
    get batchesFailed() { return this.batchInfo === null; },
    get durationOptions() { return DURATION_OPTIONS; },
    get logDurationOptions() { return LOG_DURATION_OPTIONS; },
    isView(view) { return this.view === view; },

    // ---- overview ----
    get instances() { return instancesOf(this.cluster); },
    get conv() { return convergence(this.cluster); },
    get driftNotes() { return detectDrift(this.instances).map((d) => d.message); },
    get degraded() { return Boolean(this.cluster?.degraded); },
    get overviewStats() {
      const list = this.instances;
      const c = this.conv;
      const draining = list.filter((i) => i.draining).length;
      const queue = list.reduce((sum, i) => sum + i.groovy.queue, 0);
      const healthy = list.reduce((sum, i) => sum + i.groovy.healthy, 0);
      const daemons = list.reduce((sum, i) => sum + i.groovy.daemons, 0);
      const batches = this.status?.batches;
      const max = this.info?.config?.packaging?.maxBatches;
      const m = this.flags?.maintenance ?? {packaging: false, validation: false};
      const switches = (this.flags?.tools ?? []).filter((t) => t.disabledBy).length + (this.flags?.rules ?? []).filter((r) => r.disabledBy).length;
      return [
        {label: "Ready", value: `${list.filter((i) => i.ready).length} / ${list.length}`, sub: draining > 0 ? `${draining} draining` : "none draining"},
        {label: "Stored state", value: `gen ${c.desired}`, sub: `applied ${c.converged} / ${c.total}`},
        {label: "Groovy queue", value: String(queue), sub: `${healthy} of ${daemons} daemons running`},
        {label: "Open batches", value: batches ? String(batches.open) : "–",
          sub: batches ? `${max ? `of ${max} · ` : ""}${formatBytes(batches.retainedBytes)} (this instance)` : "store not reachable"},
        {label: "Maintenance", value: m.packaging || m.validation ? "on" : "off", sub: switches > 0 ? `${switches} switched off` : "no kill switches"},
      ];
    },
    get attention() {
      return attentionItems({cluster: this.cluster, flags: this.flags}).map((item, index) => ({
        key: index, level: LEVEL_LABEL[item.level], tone: LEVEL_TONE[item.level], instance: item.instance || "–", text: item.text,
      }));
    },

    // ---- instances ----
    get instanceRows() {
      const list = this.instances;
      const odd = new Set(detectDrift(list).flatMap((d) => d.ids));
      return list.map((i) => ({
        id: i.id, version: i.version,
        state: i.draining ? "draining" : i.ready ? "ready" : "not ready",
        stateTone: i.draining ? "warn" : i.ready ? "ok" : "err",
        groovy: `${i.groovy.healthy}/${i.groovy.daemons}`, queue: String(i.groovy.queue), gen: String(i.appliedGeneration),
        uptime: formatDuration(i.uptimeSeconds), warn: i.draining || odd.has(i.id), canResume: i.draining,
        mode: i.mode, config: shortHash(i.configHash, 12),
        data: i.versions.map((v) => ({key: v.version, text: `${v.version} ${shortHash(v.contentHash, 6)}`})),
      }));
    },

    // ---- controls ----
    flagRows(kind, list) {
      return (list ?? []).map((entry) => {
        const locked = entry.disabledBy === "environment";
        const off = Boolean(entry.disabledBy);
        return {
          key: `${kind}:${entry.name}`, kind, name: entry.name, off, locked,
          status: locked ? "off · by environment" : off ? "off" : "on", tone: locked ? "warn" : off ? "err" : "ok",
          action: off ? "Switch on" : "Switch off", primary: off,
          hint: locked ? "Switched off by the server's configuration" : "",
        };
      });
    },
    get toolRows() { return this.flagRows("tool", this.flags?.tools); },
    get ruleRows() { return this.flagRows("rule", this.flags?.rules); },
    get scopeNote() {
      if (!this.capabilities.mutating || !this.capabilities.cluster) return null;
      return this.scope === "cluster"
        ? {tone: "info", text: "Changes below apply to every instance (the whole cluster)."}
        : {tone: "warn", text: "Changes below apply to this instance only. Other instances do not see them."};
    },
    get convergenceView() {
      if (!this.capabilities.cluster || !this.cluster || this.cluster.degraded) return null;
      const c = this.conv;
      const done = c.converged === c.total;
      return {
        title: `Cluster state · generation ${c.desired}`, percent: String(c.percent), done,
        text: done ? `All ${c.total} instances are up to date.` : `Applied on ${c.converged} of ${c.total}; waiting for ${c.pending.join(", ")}.`,
      };
    },
    get maintenanceView() {
      const m = this.flags?.maintenance ?? {packaging: false, validation: false};
      const on = Boolean(m.packaging || m.validation);
      const areas = [m.packaging && "packaging", m.validation && "validation"].filter(Boolean).join(" and ");
      return {
        on, areas, reason: m.reason ?? "", until: m.until ? new Date(m.until).toLocaleString() : "",
        text: on ? areas : "Packaging and validation are running normally.",
      };
    },
    get logLevels() { return allowedLogLevels(this.flags?.logLevel?.configured); },
    get logView() {
      const l = this.flags?.logLevel;
      if (!l) return null;
      const raised = Boolean(l.until && l.effective !== l.configured);
      return {text: `Configured ${l.configured} · in force ${l.effective}${raised ? ` · until ${new Date(l.until).toLocaleTimeString()}` : ""}`, raised};
    },

    // ---- batches ----
    get clientOptions() { return (this.batchInfo?.clients ?? []).map((c) => c.client); },
    get clientChoices() { return (this.batchInfo?.clients ?? []).map((c) => ({value: c.client, label: `${c.client} · ${c.batches} batch${c.batches === 1 ? "" : "es"}`})); },
    get batchSummary() {
      const b = this.batchInfo;
      if (!b) return "";
      return `Store: ${b.store} · ${b.open} open · ${formatBytes(b.retainedBytes)} retained${b.truncated ? ` · showing the first ${b.batches.length}` : ""}`;
    },
    get batchRows() {
      return (this.batchInfo?.batches ?? []).map((b) => ({
        ref: b.ref, app: b.appId, client: b.client ?? "–", processes: String(b.processCount), size: formatBytes(b.retainedBytes),
        age: formatDuration(b.ageSeconds), expires: formatDuration(b.expiresInSeconds), validate: b.validate ? "yes" : "no",
      }));
    },

    // ---- versions ----
    get versionMatrix() {
      const m = versionMatrix(this.instances);
      return {
        cols: m.versions.map((version) => ({version, label: `${version}${m.drift[version] ? " ⚠" : ""}`})),
        rows: m.rows.map((row) => ({
          id: row.id,
          cells: m.versions.map((version) => {
            const cell = row.cells[version];
            return {key: version, text: cell.present ? shortHash(cell.hash, 6) : "missing", missing: !cell.present};
          }),
          warn: m.versions.some((v) => m.drift[v] && !row.cells[v].present),
        })),
        disagree: m.versions.filter((v) => m.drift[v]),
      };
    },
    get versionsIntro() {
      const v = this.versionInfo;
      return `Mode ${v?.mode ?? "?"} · data source: ${v?.source ?? "?"}. Content hashes (SHA-256, first 6 characters); different hashes under one version mean different data.`;
    },
    get isRemote() { return this.versionInfo?.mode === "REMOTE"; },
    get lastSync() {
      const last = this.versionInfo?.lastSync;
      if (!last) return null;
      return {status: last.status, tone: last.status === "synchronized" ? "ok" : "warn", at: String(last.at ?? ""), error: last.error ? ` · ${String(last.error).slice(0, 200)}` : ""};
    },
  };
  self = vm;
  return vm;
}

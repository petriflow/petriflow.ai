import type {FastifyInstance, FastifyReply, FastifyRequest} from "fastify";
import {z} from "zod";
import {
  isAdminStateError,
  isClusterUnavailableError,
  RUNTIME_LOG_LEVELS,
  type ClusterCommand,
  type RuntimeLogLevel,
  type StatePatch,
} from "../services/admin/admin-state.service";
import {auditAction, type AdminActionName, type AdminOutcome} from "../services/admin/admin-audit";
import {
  AdminStoreError,
  buildBatches,
  buildCluster,
  buildFlags,
  buildInfo,
  buildStatus,
  buildVersions,
  errorClassOf,
  type AdminDeps,
} from "../services/admin/admin-view.service";
import {batchRef, clientRef, isBatchRef, isClientRef} from "../services/admin/batch-fingerprint";
import type {PackageBatchStore} from "../services/packaging/package-batch.service";

type Scope = "instance" | "cluster";

/** The same shape the control plane accepts in a command: a host name or pod name. */
const INSTANCE_ID = /^(?!all$)[A-Za-z0-9._-]{1,128}$/;

const nameList = z.object({
  disable: z.array(z.string().max(64)).max(64).optional(),
  enable: z.array(z.string().max(64)).max(64).optional(),
}).strict();
const flagsBody = z.object({tools: nameList.optional(), rules: nameList.optional()}).strict();
const maintenanceBody = z.object({
  packaging: z.boolean().optional(),
  validation: z.boolean().optional(),
  reason: z.string().max(200).optional(),
  /** `null` removes the deadline (the console's "No end"). */
  durationMs: z.number().nullable().optional(),
}).strict();
const logLevelBody = z.object({level: z.enum(RUNTIME_LOG_LEVELS), durationMs: z.number()}).strict();

/** Most verbose last; the configured `silent` is below everything. */
const verbosity = (level: string): number => RUNTIME_LOG_LEVELS.indexOf(level as RuntimeLogLevel);

/**
 * The admin API on the internal listener (`/admin/*`). The read routes are always there: without ADMIN_TOKEN they rely on
 * the network isolation of the internal port like `/metrics` does, with it the auth hook covers them. The mutating routes
 * exist only when ADMIN_TOKEN is set, so a server without a token has nothing that can change it.
 */
export function registerAdminRoutes(app: FastifyInstance, deps: AdminDeps): void {
  app.get("/admin/info", async () => buildInfo(deps));
  app.get("/admin/status", async () => buildStatus(deps));
  app.get("/admin/versions", async () => buildVersions(deps));
  app.get("/admin/flags", async () => buildFlags(deps));
  app.get("/admin/cluster", async () => buildCluster(deps));

  app.get("/admin/batches", async (request, reply) => {
    try {
      return await buildBatches(deps);
    } catch (error) {
      if (error instanceof AdminStoreError) {
        request.log.warn({event: "admin.store_error", errorClass: error.errorClass}, "Admin could not read the batch store");
        return reply.code(503).send({status: "error", error: error.message});
      }
      throw error;
    }
  });

  if (deps.config.admin.token) registerMutatingRoutes(app, deps);
}

/** Answers and audits in one place, so no route can do one without the other. */
function responder(request: FastifyRequest, reply: FastifyReply, action: AdminActionName, scope: Scope) {
  const finish = (outcome: AdminOutcome, status: number, body: unknown, count?: number) => {
    auditAction(request.log, {action, scope, outcome, ...(count !== undefined ? {count} : {})});
    return reply.code(status).send(body);
  };
  return {
    ok: (body: unknown, count?: number) => finish("ok", 200, body, count),
    invalid: (error: string, status = 400) => finish("invalid", status, {status: "error", error}),
    conflict: (error: string) => finish("conflict", 409, {status: "error", error}),
    unavailable: () => finish("error", 503, {status: "error", error: "Batch store unavailable"}),
    clusterUnavailable: () => finish("error", 503, {status: "error", error: "cluster_unavailable"}),
  };
}

/** `?scope=instance|cluster`, default instance. `cluster` needs a control plane that reaches every instance. */
function scopeOf(request: FastifyRequest, deps: AdminDeps): Scope | {error: string; status: 400 | 409} {
  const raw = (request.query as Record<string, unknown> | undefined)?.scope;
  if (raw === undefined || raw === "") return "instance";
  if (raw !== "instance" && raw !== "cluster") return {error: "scope must be instance or cluster", status: 400};
  if (raw === "cluster" && !deps.controlPlane.clusterCapable) return {error: "cluster_scope_unavailable", status: 409};
  return raw;
}

function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  const where = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
  return `${where}${issue.message}`;
}

function registerMutatingRoutes(app: FastifyInstance, deps: AdminDeps): void {
  /** Runs `handler` for an accepted scope, or answers the refusal. */
  const scoped = (action: AdminActionName, handler: (r: ReturnType<typeof responder>, request: FastifyRequest, scope: Scope) => Promise<unknown> | unknown) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const scope = scopeOf(request, deps);
      if (typeof scope !== "string") {
        const answer = responder(request, reply, action, "instance");
        return scope.status === 409 ? answer.conflict(scope.error) : answer.invalid(scope.error);
      }
      return handler(responder(request, reply, action, scope), request, scope);
    };

  /** The store, created if need be (a mutating call is an explicit act). A failure is logged by class, never by message. */
  const storeOrNull = async (request: FastifyRequest): Promise<PackageBatchStore | null> => {
    try {
      return (await deps.getStore()) ?? null;
    } catch (error) {
      logStoreError(request, error);
      return null;
    }
  };
  const logStoreError = (request: FastifyRequest, error: unknown) =>
    request.log.warn({event: "admin.store_error", errorClass: errorClassOf(error)}, "Admin could not use the batch store");

  /** A state change for this instance, or (scope cluster) for every instance through the shared store. */
  const apply = (scope: Scope, patch: StatePatch) =>
    scope === "cluster" ? deps.controlPlane.cluster!.updateCluster(patch) : deps.controlPlane.update(patch);

  /** The answer for an error from {@link apply} or a command: refused input is a 400, an unreachable store a 503, the rest is a bug. */
  const stateError = (answer: ReturnType<typeof responder>, error: unknown) => {
    if (isAdminStateError(error)) return answer.invalid(error.message);
    if (isClusterUnavailableError(error)) return answer.clusterUnavailable();
    throw error;
  };

  /**
   * drain, resume and restart: on this instance at once, or (scope cluster) a command every instance, or the one named by
   * `?instance=`, carries out at its next poll. The answer says it is queued, not done.
   */
  const command = (action: AdminActionName, type: ClusterCommand["type"], local: () => unknown) =>
    scoped(action, async (answer, request, scope) => {
      const instance = (request.query as Record<string, unknown> | undefined)?.instance;
      if (scope !== "cluster") {
        if (instance !== undefined) return answer.invalid("instance needs scope=cluster");
        return answer.ok(local());
      }
      if (instance !== undefined && (typeof instance !== "string" || !INSTANCE_ID.test(instance))) {
        return answer.invalid("instance must be an instance id: 1 to 128 letters, digits, '.', '_' or '-'");
      }
      const target = (instance as string | undefined) ?? "all";
      try {
        const {seq} = await deps.controlPlane.cluster!.sendCommand({type, target});
        return answer.ok({queued: true, target, seq});
      } catch (error) {
        return stateError(answer, error);
      }
    });

  app.post("/admin/drain", command("drain", "drain", () => { deps.readiness.setAdminDrain(true); return {draining: true}; }));
  app.post("/admin/resume", command("resume", "resume", () => { deps.readiness.setAdminDrain(false); return {draining: false}; }));
  app.post("/admin/groovy/restart", command("groovy_restart", "groovy_restart", () => deps.groovy.restartDaemons()));

  // ---- batches: act on the store, which is shared by definition, so there is no scope ----

  app.delete("/admin/batches/:ref", async (request, reply) => {
    const answer = responder(request, reply, "batch_delete", "instance");
    const {ref} = request.params as {ref: string};
    if (!isBatchRef(ref)) return answer.invalid("ref must be 8 lower-case hex digits");
    const store = await storeOrNull(request);
    if (!store) return answer.unavailable();
    try {
      const matches = (await store.list()).filter((entry) => batchRef(entry.id) === ref);
      if (matches.length === 0) return answer.invalid("Batch not found", 404);
      if (matches.length > 1) return answer.conflict("ambiguous_ref");
      if (!await store.delete(matches[0].id)) return answer.invalid("Batch not found", 404);
      return answer.ok({removed: 1}, 1);
    } catch (error) {
      logStoreError(request, error);
      return answer.unavailable();
    }
  });

  app.post("/admin/batches/sweep", async (request, reply) => {
    const answer = responder(request, reply, "batch_sweep", "instance");
    const store = await storeOrNull(request);
    if (!store) return answer.unavailable();
    try {
      const removed = await store.sweep();
      return answer.ok({removed}, removed);
    } catch (error) {
      logStoreError(request, error);
      return answer.unavailable();
    }
  });

  app.post("/admin/batches/purge", async (request, reply) => {
    const answer = responder(request, reply, "batch_purge", "instance");
    const client = (request.query as Record<string, unknown> | undefined)?.client;
    if (typeof client !== "string" || !isClientRef(client)) return answer.invalid("client must be a client reference such as c-0a1b2c3d");
    const store = await storeOrNull(request);
    if (!store) return answer.unavailable();
    try {
      let removed = 0;
      for (const entry of await store.list()) {
        if (entry.clientKey !== undefined && clientRef(entry.clientKey) === client && await store.delete(entry.id)) removed++;
      }
      return answer.ok({removed}, removed);
    } catch (error) {
      logStoreError(request, error);
      return answer.unavailable();
    }
  });

  // ---- runtime state ----

  app.put("/admin/flags", scoped("flags", async (answer, request, scope) => {
    const parsed = flagsBody.safeParse(request.body);
    if (!parsed.success) return answer.invalid(firstIssue(parsed.error));
    const {tools, rules} = parsed.data;
    const named = (list?: {disable?: string[]; enable?: string[]}) => (list?.disable?.length ?? 0) + (list?.enable?.length ?? 0);
    if (named(tools) + named(rules) === 0) return answer.invalid("nothing to change: name at least one tool or rule");

    type Plan = {ok: true; add: string[]; remove: string[]} | {ok: false; refuse: () => unknown};
    const plan = (kind: string, list: {disable?: string[]; enable?: string[]} | undefined, known: Set<string>, enabledByEnvironment: (name: string) => boolean): Plan => {
      const disable = list?.disable ?? [];
      const enable = list?.enable ?? [];
      if ([...disable, ...enable].some((name) => !known.has(name))) return {ok: false, refuse: () => answer.invalid(`unknown ${kind} name`)};
      if (disable.some((name) => enable.includes(name))) return {ok: false, refuse: () => answer.invalid("a name cannot be in both disable and enable")};
      if (enable.some((name) => !enabledByEnvironment(name))) return {ok: false, refuse: () => answer.conflict("locked_by_environment")};
      // Disabling what the environment already disabled changes nothing.
      return {ok: true, add: disable.filter(enabledByEnvironment), remove: enable};
    };
    const toolPlan = plan("tool", tools, new Set(deps.knownTools), (name) => deps.flags.isToolEnabled(name));
    const rulePlan = plan("rule", rules, new Set(deps.ruleNames()), (name) => deps.flags.isRuleEnabled(name));
    if (!toolPlan.ok) return toolPlan.refuse();
    if (!rulePlan.ok) return rulePlan.refuse();

    try {
      await apply(scope, {
        disabledTools: {add: toolPlan.add, remove: toolPlan.remove},
        disabledRules: {add: rulePlan.add, remove: rulePlan.remove},
      });
    } catch (error) {
      return stateError(answer, error);
    }
    return answer.ok(buildFlags(deps));
  }));

  app.put("/admin/maintenance", scoped("maintenance", async (answer, request, scope) => {
    const parsed = maintenanceBody.safeParse(request.body);
    if (!parsed.success) return answer.invalid(firstIssue(parsed.error));
    if (Object.keys(parsed.data).length === 0) return answer.invalid("nothing to change: set packaging, validation, reason or durationMs");
    try {
      const state = await apply(scope, {maintenance: parsed.data});
      return answer.ok({generation: state.generation, maintenance: state.maintenance});
    } catch (error) {
      return stateError(answer, error);
    }
  }));

  app.put("/admin/log-level", scoped("log_level", async (answer, request, scope) => {
    const parsed = logLevelBody.safeParse(request.body);
    if (!parsed.success) return answer.invalid(firstIssue(parsed.error));
    // Observe more, never less: a level quieter than the configured one could hide what the operator is there to see.
    if (verbosity(parsed.data.level) < verbosity(deps.config.log.level)) return answer.invalid("level_too_quiet");
    try {
      const state = await apply(scope, {logLevel: parsed.data});
      return answer.ok({generation: state.generation, logLevel: buildFlags(deps).logLevel});
    } catch (error) {
      return stateError(answer, error);
    }
  }));

  app.delete("/admin/log-level", scoped("log_level", async (answer, _request, scope) => {
    try {
      const state = await apply(scope, {logLevel: null});
      return answer.ok({generation: state.generation, logLevel: buildFlags(deps).logLevel});
    } catch (error) {
      return stateError(answer, error);
    }
  }));
}

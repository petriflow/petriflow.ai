import type {FastifyInstance} from "fastify";
import {auditAction} from "../services/admin/admin-audit";
import releaseSyncService, {type ReleaseSyncService} from "../services/petriflow/release-sync.service";

/** Registered on the internal listener, and only in REMOTE mode (see http/internal-server.ts). */
export function registerPetriflowSyncRoute(
  app: FastifyInstance,
  service: Pick<ReleaseSyncService, "sync"> & Partial<Pick<ReleaseSyncService, "lastRun">> = releaseSyncService,
): void {
  const lastRun = service.lastRun;
  if (lastRun) app.get("/admin/petriflow/sync/status", async () => ({lastRun: lastRun.call(service) ?? null}));

  app.post("/admin/petriflow/sync", async (request, reply) => {
    try {
      const report = await service.sync();
      const partial = report.failedVersions.length > 0;
      auditAction(request.log, {action: "sync", scope: "instance", outcome: partial ? "error" : "ok"});
      return reply.code(partial ? 503 : 200).send({
        status: partial ? "partial" : "synchronized",
        ...report,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      auditAction(request.log, {action: "sync", scope: "instance", outcome: "error"});
      return reply.code(503).send({status: "failed", error: message});
    }
  });
}

import Fastify from "fastify";
import {expect, test} from "vitest";
import type {SyncReport} from "../../src/ts/services/petriflow/release-sync.service";
import {registerPetriflowSyncRoute} from "../../src/ts/routes/petriflow-sync.route";

const completeReport: SyncReport = {
  discoveredVersions: 1,
  downloadedVersions: ["1.2.3"],
  alreadyInstalledVersions: [],
  failedVersions: [],
};

test("POST sync returns the report from the shared release synchronizer", async () => {
  const app = Fastify({logger: false});
  let calls = 0;
  registerPetriflowSyncRoute(app, {
    sync: async () => {
      calls++;
      return completeReport;
    },
  });

  const response = await app.inject({method: "POST", url: "/admin/petriflow/sync"});
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({status: "synchronized", ...completeReport});
  expect(calls).toBe(1);
  await app.close();
});

test("POST sync reports partial release failures with HTTP 503", async () => {
  const app = Fastify({logger: false});
  registerPetriflowSyncRoute(app, {
    sync: async () => ({
      ...completeReport,
      downloadedVersions: [],
      failedVersions: [{version: "1.2.3", message: "asset missing"}],
    }),
  });

  const response = await app.inject({method: "POST", url: "/admin/petriflow/sync"});
  expect(response.statusCode).toBe(503);
  expect(response.json().status).toBe("partial");
  expect(response.json().failedVersions).toEqual([{version: "1.2.3", message: "asset missing"}]);
  await app.close();
});

test("POST sync is audited: ok when everything installed, error when partial or failed", async () => {
  const {LogCapture} = await import("../logging/capture");
  const {createLogger} = await import("../../src/ts/services/core/logger.service");
  const outcomes: string[] = [];
  for (const sync of [
    async () => completeReport,
    async () => ({...completeReport, failedVersions: [{version: "1.2.3", message: "asset missing"}]}),
    async () => { throw new Error("github unreachable"); },
  ]) {
    const out = new LogCapture();
    const app = Fastify({loggerInstance: createLogger({destination: out, level: "debug"})});
    registerPetriflowSyncRoute(app, {sync});
    await app.inject({method: "POST", url: "/admin/petriflow/sync"});
    const [line] = out.events("admin.action");
    expect(line).toMatchObject({action: "sync", scope: "instance"});
    expect(JSON.stringify(line)).not.toContain("asset missing");
    expect(JSON.stringify(line)).not.toContain("github unreachable");
    outcomes.push(line.outcome);
    await app.close();
  }
  expect(outcomes).toEqual(["ok", "error", "error"]);
});

test("POST sync answers 503 with the failure message when the synchronizer throws", async () => {
  const app = Fastify({logger: false});
  registerPetriflowSyncRoute(app, {sync: async () => { throw new Error("github unreachable"); }});

  const response = await app.inject({method: "POST", url: "/admin/petriflow/sync"});
  expect(response.statusCode).toBe(503);
  expect(response.json()).toEqual({status: "failed", error: "github unreachable"});
  await app.close();
});

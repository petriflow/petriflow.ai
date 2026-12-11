import Fastify, {type FastifyInstance} from "fastify";
import {afterEach, beforeEach, expect, test} from "vitest";
import {requestLogging} from "../../src/ts/http/access-log";
import {registerApplicationPackageRoutes} from "../../src/ts/routes/application-package.route";
import {getControlPlane, LocalControlPlane, setControlPlane} from "../../src/ts/services/admin/admin-state.service";
import {createLogger} from "../../src/ts/services/core/logger.service";
import {MemoryBatchStore} from "../../src/ts/services/packaging/package-batch.service";
import {multipartBody, type MultipartPart} from "../routes/multipart.helper";
import {LogCapture} from "./capture";

const LIMITS = {
  maxProcesses: 100, maxPackageBytes: 50 * 1024 * 1024, maxBatches: 10, maxRetainedBytes: 200 * 1024 * 1024,
  idleTtlMs: 30 * 60_000, maxLifetimeMs: 2 * 60 * 60_000, maxBatchesPerClient: 0,
};

const previousPlane = getControlPlane();
const apps: FastifyInstance[] = [];
beforeEach(() => setControlPlane(new LocalControlPlane()));
afterEach(async () => {
  setControlPlane(previousPlane);
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function setup() {
  const out = new LogCapture();
  const app = Fastify({loggerInstance: createLogger({destination: out, level: "debug"}), logController: requestLogging()});
  apps.push(app);
  const store = new MemoryBatchStore(LIMITS);
  registerApplicationPackageRoutes(app, store, {
    sweepIntervalMs: 0, batchStore: "memory", maxUploadsPerClient: 0, maxBatchesPerClient: 0,
  });
  await app.ready();
  return {app, out, store};
}

const post = (app: FastifyInstance, url: string, parts: MultipartPart[]) => {
  const body = multipartBody(parts);
  return app.inject({method: "POST", url, payload: body.payload, headers: {"content-type": body.contentType}});
};
const meta = [{name: "appId", value: "app"}, {name: "name", value: "App"}, {name: "version", value: "1.0.0"}];
const proc = (id: string): MultipartPart => ({name: "files", filename: `${id}.xml`, content: `<document><id>app/${id}</id></document>`});

test("packaging maintenance refuses every packaging POST with 503, Retry-After and reason=maintenance", async () => {
  const {app, out, store} = await setup();
  const batch = await store.create({metadata: {appId: "app", name: "App", version: "1"}});
  await getControlPlane().update({maintenance: {packaging: true, reason: "SECRET-REASON"}});

  const attempts = [
    post(app, "/applications/package", [...meta, proc("a")]),
    post(app, "/applications/package/batches", [...meta]),
    post(app, `/applications/package/batches/${batch.id}/processes`, [proc("a")]),
    app.inject({method: "POST", url: `/applications/package/batches/${batch.id}/complete`}),
  ];
  for (const response of await Promise.all(attempts)) {
    expect(response.statusCode).toBe(503);
    expect(response.headers["retry-after"]).toBe("30");
    expect(response.json()).toEqual({status: "error", error: "Packaging is in maintenance; retry later"});
    expect(response.body).not.toContain("SECRET-REASON");
  }
  const rejected = out.events("package.rejected");
  expect(rejected).toHaveLength(4);
  for (const line of rejected) expect(line).toMatchObject({reason: "maintenance", status: 503});
  expect(out.raw.join("\n")).not.toContain("SECRET-REASON");
});

test("cancelling a batch still works during maintenance", async () => {
  const {app, store} = await setup();
  const batch = await store.create({metadata: {appId: "app", name: "App", version: "1"}});
  await getControlPlane().update({maintenance: {packaging: true}});
  const response = await app.inject({method: "DELETE", url: `/applications/package/batches/${batch.id}`});
  expect(response.statusCode).toBe(204);
});

test("validation maintenance alone does not stop packaging without validation", async () => {
  const {app} = await setup();
  await getControlPlane().update({maintenance: {validation: true}});
  expect((await post(app, "/applications/package", [...meta, proc("a")])).statusCode).toBe(200);
});

test("packaging works again when maintenance is switched off", async () => {
  const {app} = await setup();
  await getControlPlane().update({maintenance: {packaging: true}});
  expect((await post(app, "/applications/package", [...meta, proc("a")])).statusCode).toBe(503);
  await getControlPlane().update({maintenance: {packaging: false}});
  expect((await post(app, "/applications/package", [...meta, proc("a")])).statusCode).toBe(200);
});

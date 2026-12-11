import Fastify, {type FastifyInstance} from "fastify";
import {requestLogging} from "../../src/ts/http/access-log";
import {afterEach, expect, test} from "vitest";
import {registerApplicationPackageRoutes, type ApplicationPackageRouteOptions} from "../../src/ts/routes/application-package.route";
import {MemoryBatchStore} from "../../src/ts/services/packaging/package-batch.service";
import {ValidationUnavailableError} from "../../src/ts/services/validation/validation-errors";
import {createLogger} from "../../src/ts/services/core/logger.service";
import {multipartBody, type MultipartPart} from "../routes/multipart.helper";
import {LogCapture} from "./capture";

const LIMITS = {
  maxProcesses: 100, maxPackageBytes: 50 * 1024 * 1024, maxBatches: 10, maxRetainedBytes: 200 * 1024 * 1024,
  idleTtlMs: 30 * 60_000, maxLifetimeMs: 2 * 60 * 60_000, maxBatchesPerClient: 0,
};

const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

async function setup(options: ApplicationPackageRouteOptions = {}) {
  const out = new LogCapture();
  const app = Fastify({loggerInstance: createLogger({destination: out, level: "debug"}), logController: requestLogging()});
  apps.push(app);
  registerApplicationPackageRoutes(app, new MemoryBatchStore(LIMITS), {
    sweepIntervalMs: 0, batchStore: "memory", maxUploadsPerClient: 0, maxBatchesPerClient: 0, ...options,
  });
  await app.ready();
  return {app, out};
}

const post = (app: FastifyInstance, url: string, parts: MultipartPart[]) => {
  const body = multipartBody(parts);
  return app.inject({method: "POST", url, payload: body.payload, headers: {"content-type": body.contentType}});
};
const meta = [{name: "appId", value: "app"}, {name: "name", value: "App"}, {name: "version", value: "1.0.0"}];
const proc = (id: string): MultipartPart => ({name: "files", filename: `${id}.xml`, content: `<document><id>app/${id}</id></document>`});

test("a one-shot package logs package.completed", async () => {
  const {app, out} = await setup();
  const response = await post(app, "/applications/package", [...meta, proc("alpha"), proc("beta")]);
  expect(response.statusCode).toBe(200);
  expect(out.events("package.completed")[0]).toMatchObject({
    level: "info", kind: "oneshot", processes: 2, bytes: response.rawPayload.length, validate: false,
  });
  expect(out.events("package.completed")[0].duration_ms).toBeGreaterThanOrEqual(0);
});

test("a 400 is package.rejected reason=invalid", async () => {
  const {app, out} = await setup();
  const response = await post(app, "/applications/package", [...meta]);
  expect(response.statusCode).toBe(400);
  expect(out.events("package.rejected")[0]).toMatchObject({level: "warn", reason: "invalid", status: 400});
});

test("a validation verdict of invalid is package.rejected reason=invalid (422)", async () => {
  const {app, out} = await setup({validateProcess: async () => ({valid: false, issues: [{rule: "x", severity: "error", message: "m"}]})});
  const response = await post(app, "/applications/package", [...meta, {name: "validate", value: "true"}, proc("alpha")]);
  expect(response.statusCode).toBe(422);
  expect(out.events("package.rejected")[0]).toMatchObject({reason: "invalid", status: 422});
});

test("an unavailable validator is reason=validation_unavailable", async () => {
  const {app, out} = await setup({validateProcess: async () => { throw new ValidationUnavailableError("busy"); }});
  const response = await post(app, "/applications/package", [...meta, {name: "validate", value: "true"}, proc("alpha")]);
  expect(response.statusCode).toBe(503);
  expect(out.events("package.rejected")[0]).toMatchObject({reason: "validation_unavailable", status: 503});
});

test("an oversized upload is reason=size", async () => {
  const {app, out} = await setup({maxPackageBytes: 10});
  const response = await post(app, "/applications/package", [...meta, proc("alpha")]);
  expect(response.statusCode).toBe(413);
  expect(out.events("package.rejected")[0]).toMatchObject({reason: "size", status: 413});
});

test("too many concurrent uploads is reason=busy, per-client limit is reason=quota", async () => {
  const {app, out} = await setup({maxConcurrentUploads: 1, maxUploadsPerClient: 1, validateProcess: () => new Promise(() => undefined)});
  const first = post(app, "/applications/package", [...meta, {name: "validate", value: "true"}, proc("a")]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect((await post(app, "/applications/package", [...meta, proc("b")])).statusCode).toBe(503);
  expect(out.events("package.rejected")[0]).toMatchObject({reason: "busy", status: 503});
  void first;
});

test("batch lifecycle: created, completed (with package.completed), cancelled", async () => {
  const {app, out} = await setup();
  const created = await post(app, "/applications/package/batches", [...meta]);
  expect(created.statusCode).toBe(201);
  const {batchId} = created.json();
  expect(out.events("batch.created")[0]).toMatchObject({level: "info", validate: false});
  await post(app, `/applications/package/batches/${batchId}/processes`, [proc("alpha")]);
  const done = await app.inject({method: "POST", url: `/applications/package/batches/${batchId}/complete`});
  expect(done.statusCode).toBe(200);
  expect(out.events("batch.completed")[0]).toMatchObject({processes: 1});
  expect(out.events("package.completed").at(-1)).toMatchObject({kind: "batch", processes: 1, bytes: done.rawPayload.length});

  const second = (await post(app, "/applications/package/batches", [...meta])).json();
  expect((await app.inject({method: "DELETE", url: `/applications/package/batches/${second.batchId}`})).statusCode).toBe(204);
  expect(out.events("batch.cancelled")).toHaveLength(1);
  // The batch id is the capability to read the batch; it must not be logged.
  expect(out.raw.join("\n")).not.toContain(batchId);
  expect(out.raw.join("\n")).not.toContain(second.batchId);
});

test("an expired batch is logged by the sweep as batch.expired with a count", async () => {
  let now = 1_000_000;
  const out = new LogCapture();
  const app = Fastify({loggerInstance: createLogger({destination: out, level: "debug"}), logController: requestLogging()});
  apps.push(app);
  const store = new MemoryBatchStore({...LIMITS, idleTtlMs: 10}, {now: () => now});
  registerApplicationPackageRoutes(app, store, {sweepIntervalMs: 20, batchStore: "memory", maxUploadsPerClient: 0, maxBatchesPerClient: 0});
  await app.ready();
  await post(app, "/applications/package/batches", [...meta]);
  now += 1000;
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(out.events("batch.expired")[0]).toMatchObject({level: "info", count: 1});
});

test("the per-client upload limit is reason=quota", async () => {
  const {app, out} = await setup({maxConcurrentUploads: 5, maxUploadsPerClient: 1, validateProcess: () => new Promise(() => undefined)});
  void post(app, "/applications/package", [...meta, {name: "validate", value: "true"}, proc("a")]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect((await post(app, "/applications/package", [...meta, proc("b")])).statusCode).toBe(429);
  expect(out.events("package.rejected")[0]).toMatchObject({reason: "quota", status: 429});
});

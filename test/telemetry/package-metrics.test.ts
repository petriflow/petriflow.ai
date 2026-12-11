import Fastify, {type FastifyInstance} from "fastify";
import {afterEach, expect, test} from "vitest";
import {installMetricsSdk, points} from "./metrics-harness";
import {registerApplicationPackageRoutes} from "../../src/ts/routes/application-package.route";
import {MemoryBatchStore} from "../../src/ts/services/packaging/package-batch.service";
import {registerObservableMetrics} from "../../src/ts/telemetry/metrics";
import {multipartBody, type MultipartPart} from "../routes/multipart.helper";

const sdk = installMetricsSdk();
const LIMITS = {
  maxProcesses: 100, maxPackageBytes: 50 * 1024 * 1024, maxBatches: 10, maxRetainedBytes: 200 * 1024 * 1024,
  idleTtlMs: 30 * 60_000, maxLifetimeMs: 2 * 60 * 60_000, maxBatchesPerClient: 0,
};
const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

async function setup(validate?: () => Promise<never>) {
  const app = Fastify({logger: false});
  apps.push(app);
  registerApplicationPackageRoutes(app, new MemoryBatchStore(LIMITS), {
    sweepIntervalMs: 0, batchStore: "memory", maxUploadsPerClient: 0, maxBatchesPerClient: 0, maxConcurrentUploads: 1,
    ...(validate ? {validateProcess: validate} : {}),
  });
  await app.ready();
  return app;
}
const post = (app: FastifyInstance, url: string, parts: MultipartPart[]) => {
  const body = multipartBody(parts);
  return app.inject({method: "POST", url, payload: body.payload, headers: {"content-type": body.contentType}});
};
const meta = [{name: "appId", value: "app"}, {name: "name", value: "App"}, {name: "version", value: "1.0.0"}];
const proc = (id: string): MultipartPart => ({name: "files", filename: `${id}.xml`, content: `<document><id>app/${id}</id></document>`});

test("package size is recorded and rejections are counted by reason", async () => {
  const app = await setup();
  const ok = await post(app, "/applications/package", [...meta, proc("a")]);
  await post(app, "/applications/package", [...meta]);
  const all = await sdk.collect();
  const bytes = all.find((metric) => metric.descriptor.name === "package.bytes")!;
  expect((bytes.dataPoints[0].value as {sum: number}).sum).toBe(ok.rawPayload.length);
  expect(points(all, "package.rejected")).toEqual([{attributes: {reason: "invalid"}, value: 1}]);
});

test("the observable gauges see the route's batches and active uploads", async () => {
  const app = await setup(() => new Promise<never>(() => undefined));
  registerObservableMetrics("0.0.0");
  await post(app, "/applications/package/batches", [...meta]);
  void post(app, "/applications/package", [...meta, {name: "validate", value: "true"}, proc("slow")]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const all = await sdk.collect();
  expect(points(all, "batches.open")[0].value).toBe(1);
  expect(points(all, "package.uploads.active")[0].value).toBe(1);
});

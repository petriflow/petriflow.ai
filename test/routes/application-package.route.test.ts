import {chmod, mkdir, mkdtemp, rm} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type {AddressInfo} from "node:net";
import Fastify, {type FastifyInstance} from "fastify";
import {randomBytes} from "node:crypto";
import {expect, test, vi} from "vitest";
import {strFromU8, unzipSync} from "fflate";
import {registerApplicationPackageRoutes, type ApplicationPackageRouteOptions} from "../../src/ts/routes/application-package.route";
import {createLogger, getLogger, setLogger} from "../../src/ts/services/core/logger.service";
import {LogCapture} from "../logging/capture";
import {MemoryBatchStore, type PackageBatchLimits} from "../../src/ts/services/packaging/package-batch.service";
import {PackageError} from "../../src/ts/services/packaging/app-packaging.service";
import {GroovyBudget} from "../../src/ts/services/validation/groovy-budget";
import {ValidationUnavailableError} from "../../src/ts/services/validation/validation-errors";
import type {ValidationResult} from "../../src/ts/services/validation/validation.service";
import {multipartBody, type MultipartField, type MultipartPart} from "./multipart.helper";

type Validator = NonNullable<ApplicationPackageRouteOptions["validateProcess"]>;

interface TestAppOptions {
  now?: () => number;
  ttlMs?: number;
  maxLifetimeMs?: number;
  maxProcesses?: number;
  maxPackageBytes?: number;
  maxFileBytes?: number;
  maxFieldBytes?: number;
  maxBatches?: number;
  maxConcurrentUploads?: number;
  maxUploadsPerClient?: number;
  maxBatchesPerClient?: number;
  maxRequestChars?: number;
  requestTimeoutMs?: number;
  responseTimeoutMs?: number;
  maxFilesPerRequest?: number;
  corsOrigins?: string[];
  validateProcess?: Validator;
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const LIMITS: PackageBatchLimits = {
  maxProcesses: 100,
  maxPackageBytes: 50 * 1024 * 1024,
  maxBatches: 10,
  maxRetainedBytes: 200 * 1024 * 1024,
  idleTtlMs: 30 * 60_000,
  maxLifetimeMs: 2 * 60 * 60_000,
  maxBatchesPerClient: 0,
};

function routeOptions(options: TestAppOptions): ApplicationPackageRouteOptions {
  return {
    sweepIntervalMs: 0,
    batchStore: "memory",
    maxFileBytes: options.maxFileBytes,
    maxFieldBytes: options.maxFieldBytes,
    maxProcesses: options.maxProcesses,
    maxPackageBytes: options.maxPackageBytes,
    maxBatches: options.maxBatches,
    maxConcurrentUploads: options.maxConcurrentUploads,
    maxUploadsPerClient: options.maxUploadsPerClient ?? 0,
    maxBatchesPerClient: options.maxBatchesPerClient ?? 0,
    maxRequestChars: options.maxRequestChars,
    requestTimeoutMs: options.requestTimeoutMs,
    responseTimeoutMs: options.responseTimeoutMs,
    maxFilesPerRequest: options.maxFilesPerRequest,
    corsOrigins: options.corsOrigins ?? [],
    validateProcess: options.validateProcess,
  };
}

async function createApp(options: TestAppOptions = {}) {
  const app = Fastify({logger: false});
  let sequence = 0;
  const store = new MemoryBatchStore({
    ...LIMITS,
    ...(options.ttlMs !== undefined && {idleTtlMs: options.ttlMs}),
    ...(options.maxLifetimeMs !== undefined && {maxLifetimeMs: options.maxLifetimeMs}),
    ...(options.maxProcesses !== undefined && {maxProcesses: options.maxProcesses}),
    ...(options.maxPackageBytes !== undefined && {maxPackageBytes: options.maxPackageBytes}),
    ...(options.maxBatches !== undefined && {maxBatches: options.maxBatches}),
    ...(options.maxBatchesPerClient !== undefined && {maxBatchesPerClient: options.maxBatchesPerClient}),
  }, {now: options.now, createId: () => uuid(++sequence)});
  registerApplicationPackageRoutes(app, store, routeOptions(options));
  await app.ready();
  return {app, store};
}

async function createAppWithRouteOptionsOnly(options: TestAppOptions = {}) {
  const app = Fastify({logger: false});
  registerApplicationPackageRoutes(app, undefined, routeOptions(options));
  await app.ready();
  return {app};
}

async function processIds(store: MemoryBatchStore, id: string) {
  return (await store.read(id))?.processes.map(process => process.id);
}

async function postMultipart(app: FastifyInstance, url: string, parts: MultipartPart[]) {
  const body = multipartBody(parts);
  return app.inject({
    method: "POST",
    url,
    payload: body.payload,
    headers: {"content-type": body.contentType},
  });
}

function metadataParts(overrides: Partial<Record<"appId" | "name" | "version", string>> = {}): MultipartField[] {
  const values = {appId: "app", name: "App", version: "1.0.0", ...overrides};
  return Object.entries(values).map(([name, value]) => ({name, value}));
}

function processPart(id: string, filename?: string): MultipartPart {
  const scoped = id.includes("/") ? id : `app/${id}`;
  const local = scoped.split("/").pop()!;
  return {name: "files", filename: filename ?? `${local}.xml`, content: `<document><id>${scoped}</id></document>`};
}

function manifestXml(appId: string, processes: string[] = [`${appId}/process`]): string {
  return `<cases>
\t<case>
\t\t<dataField type="text"><id>app_id</id><value>${appId}</value><version>1</version></dataField>
\t\t<dataField type="caseRef">
\t\t\t<id>processes</id>
\t\t\t<allowedNets>${processes.map(process => `<value>${process}</value>`).join("")}</allowedNets>
\t\t\t<version>1</version>
\t\t</dataField>
\t</case>
</cases>
`;
}

function invalidValidator(issues = [{rule: "xsd", severity: "error" as const, message: "bad"}]): Validator {
  return async () => ({valid: false, issues});
}

test("packages metadata and process XMLs in one request", async () => {
  const {app} = await createApp();

  const response = await postMultipart(app, "/applications/package", [
    ...metadataParts(),
    processPart("alpha"),
    processPart("beta"),
  ]);

  expect(response.statusCode).toBe(200);
  expect(response.headers["content-type"]).toContain("application/zip");
  expect(response.headers["content-disposition"]).toBe('attachment; filename="app.zip"');

  const entries = unzipSync(response.rawPayload);
  expect(Object.keys(entries).sort()).toEqual(["manifest.xml", "processes/app/alpha.xml", "processes/app/beta.xml"]);
  const manifest = strFromU8(entries["manifest.xml"]);
  expect(manifest).toContain("<value>app/alpha</value>");
  expect(manifest).toContain("<value>app/beta</value>");

  await app.close();
});

test("uses an uploaded manifest verbatim and ignores metadata", async () => {
  const {app} = await createApp();
  const manifest = manifestXml("app", ["app/alpha"]);

  const response = await postMultipart(app, "/applications/package", [
    ...metadataParts({appId: "ignored"}),
    {name: "files", filename: "manifest.xml", content: manifest},
    processPart("alpha"),
  ]);

  expect(response.statusCode).toBe(200);
  expect(response.headers["content-disposition"]).toBe('attachment; filename="app.zip"');
  expect(strFromU8(unzipSync(response.rawPayload)["manifest.xml"])).toBe(manifest);

  await app.close();
});

test("validates processes when the one-shot flag is enabled", async () => {
  const {app} = await createApp({validateProcess: invalidValidator()});

  const response = await postMultipart(app, "/applications/package", [
    ...metadataParts(),
    {name: "validate", value: "true"},
    processPart("alpha"),
  ]);

  expect(response.statusCode).toBe(422);
  expect(response.json()).toMatchObject({
    status: "invalid",
    issues: [{filename: "alpha.xml", id: "app/alpha", rule: "xsd", severity: "error"}],
  });

  await app.close();
});

test("packages one-shot requests that pass validation", async () => {
  const validator: Validator = async () => ({
    valid: true,
    issues: [{rule: "style", severity: "warning", message: "minor"}],
  });
  const {app} = await createApp({validateProcess: validator});

  const response = await postMultipart(app, "/applications/package", [
    ...metadataParts(),
    {name: "validate", value: "true"},
    processPart("alpha"),
  ]);

  expect(response.statusCode).toBe(200);
  expect(Object.keys(unzipSync(response.rawPayload))).toContain("processes/app/alpha.xml");

  await app.close();
});

test("does not validate one-shot requests unless the flag is enabled", async () => {
  let calls = 0;
  const validator: Validator = async () => {
    calls++;
    return {valid: false, issues: []};
  };
  const {app} = await createApp({validateProcess: validator});

  const withoutFlag = await postMultipart(app, "/applications/package", [
    ...metadataParts(),
    processPart("alpha"),
  ]);
  expect(withoutFlag.statusCode).toBe(200);

  const explicitlyOff = await postMultipart(app, "/applications/package", [
    ...metadataParts(),
    {name: "validate", value: "false"},
    processPart("alpha"),
  ]);
  expect(explicitlyOff.statusCode).toBe(200);
  expect(calls).toBe(0);

  await app.close();
});

test("passes the application id to the validator in both modes", async () => {
  const seen: Array<string | undefined> = [];
  const validator: Validator = async (_xml, {appId}) => {
    seen.push(appId);
    return {valid: true, issues: []};
  };
  const {app} = await createApp({validateProcess: validator});

  const oneShot = await postMultipart(app, "/applications/package", [
    ...metadataParts(),
    {name: "validate", value: "true"},
    processPart("alpha"),
  ]);
  expect(oneShot.statusCode).toBe(200);

  const started = await postMultipart(app, "/applications/package/batches", [
    ...metadataParts(),
    {name: "validate", value: "true"},
  ]);
  const {batchId} = started.json();
  const upload = await postMultipart(app, `/applications/package/batches/${batchId}/processes`, [processPart("alpha")]);
  expect(upload.statusCode).toBe(200);

  expect(seen).toEqual(["app", "app"]);

  await app.close();
});

test("rejects an invalid application id in metadata", async () => {
  const {app} = await createApp();

  const response = await postMultipart(app, "/applications/package", [
    ...metadataParts({appId: "../app"}),
    processPart("alpha"),
  ]);

  expect(response.statusCode).toBe(400);
  expect(response.json().error).toContain("Application id");

  await app.close();
});

test("rejects an unscoped process id when batch validation is off", async () => {
  const {app, store} = await createApp();

  const started = await postMultipart(app, "/applications/package/batches", metadataParts());
  const {batchId} = started.json();

  const upload = await postMultipart(app, `/applications/package/batches/${batchId}/processes`, [
    {name: "files", filename: "alpha.xml", content: "<document><id>alpha</id></document>"},
  ]);

  expect(upload.statusCode).toBe(400);
  expect(upload.json().error).toContain("must have the form");
  expect(await processIds(store, batchId)).toEqual([]);

  await app.close();
});

test("enforces scoped ids even when validation reports valid without the rule", async () => {
  const {app, store} = await createApp({
    validateProcess: async () => ({valid: true, issues: []}),
  });

  const started = await postMultipart(app, "/applications/package/batches", [
    ...metadataParts(),
    {name: "validate", value: "true"},
  ]);
  const {batchId} = started.json();

  const upload = await postMultipart(app, `/applications/package/batches/${batchId}/processes`, [
    {name: "files", filename: "alpha.xml", content: "<document><id>alpha</id></document>"},
  ]);

  expect(upload.statusCode).toBe(400);
  expect(upload.json().error).toContain("must have the form");
  expect(await processIds(store, batchId)).toEqual([]);

  await app.close();
});

test("rejects a provided manifest that does not declare the uploaded processes", async () => {
  const {app} = await createApp();

  const response = await postMultipart(app, "/applications/package", [
    {name: "files", filename: "manifest.xml", content: manifestXml("app", ["app/alpha", "app/missing"])},
    processPart("alpha"),
  ]);

  expect(response.statusCode).toBe(400);
  expect(response.json().error).toContain("do not match");

  await app.close();
});

test("rejects multipart fields that exceed the field limit", async () => {
  const {app} = await createApp({maxFieldBytes: 16});

  const response = await postMultipart(app, "/applications/package", [
    {name: "appId", value: "a".repeat(32)},
    {name: "name", value: "App"},
    {name: "version", value: "1.0.0"},
    processPart("alpha"),
  ]);

  expect(response.statusCode).toBe(413);
  expect(response.json().error).toContain("exceeds");

  await app.close();
});

test("rejects missing metadata, malformed XML, non-XML files, and duplicate ids", async () => {
  const {app} = await createApp();

  const missing = await postMultipart(app, "/applications/package", [processPart("alpha")]);
  expect(missing.statusCode).toBe(400);
  expect(missing.json().status).toBe("error");

  const malformed = await postMultipart(app, "/applications/package", [
    ...metadataParts(),
    {name: "files", filename: "bad.xml", content: "<document>"},
  ]);
  expect(malformed.statusCode).toBe(400);

  const nonXml = await postMultipart(app, "/applications/package", [
    ...metadataParts(),
    {name: "files", filename: "notes.txt", content: "<document><id>a</id></document>"},
  ]);
  expect(nonXml.statusCode).toBe(400);

  const duplicate = await postMultipart(app, "/applications/package", [
    ...metadataParts(),
    processPart("same", "a.xml"),
    processPart("same", "b.xml"),
  ]);
  expect(duplicate.statusCode).toBe(409);

  await app.close();
});

test("runs a batch from start through uploads to a finished zip", async () => {
  const {app} = await createApp();

  const started = await postMultipart(app, "/applications/package/batches", metadataParts());
  expect(started.statusCode).toBe(201);
  const {batchId, processCount, validate} = started.json();
  expect(batchId).toBe(uuid(1));
  expect(processCount).toBe(0);
  expect(validate).toBe(false);

  const first = await postMultipart(app, `/applications/package/batches/${batchId}/processes`, [processPart("alpha")]);
  expect(first.statusCode).toBe(200);
  expect(first.json()).toMatchObject({batchId, processCount: 1, validate: false});

  const second = await postMultipart(app, `/applications/package/batches/${batchId}/processes`, [processPart("beta")]);
  expect(second.json().processCount).toBe(2);

  const completed = await app.inject({
    method: "POST",
    url: `/applications/package/batches/${batchId}/complete`,
  });
  expect(completed.statusCode).toBe(200);
  expect(Object.keys(unzipSync(completed.rawPayload)).sort())
    .toEqual(["manifest.xml", "processes/app/alpha.xml", "processes/app/beta.xml"]);

  const again = await app.inject({
    method: "POST",
    url: `/applications/package/batches/${batchId}/complete`,
  });
  expect(again.statusCode).toBe(404);
  expect(again.json().status).toBe("not_found");

  await app.close();
});

test("reports unknown batches and deletes live ones", async () => {
  const {app} = await createApp();

  expect((await postMultipart(app, "/applications/package/batches/missing/processes", [processPart("a")])).statusCode)
    .toBe(404);
  expect((await app.inject({method: "POST", url: "/applications/package/batches/missing/complete"})).statusCode)
    .toBe(404);
  expect((await app.inject({method: "DELETE", url: "/applications/package/batches/missing"})).statusCode)
    .toBe(404);

  const started = await postMultipart(app, "/applications/package/batches", metadataParts());
  const {batchId} = started.json();
  expect((await app.inject({method: "DELETE", url: `/applications/package/batches/${batchId}`})).statusCode)
    .toBe(204);
  expect((await app.inject({method: "DELETE", url: `/applications/package/batches/${batchId}`})).statusCode)
    .toBe(404);

  await app.close();
});

test("rejects manifest files at batch start and process files after start", async () => {
  const {app} = await createApp();

  const started = await postMultipart(app, "/applications/package/batches", [
    ...metadataParts(),
    processPart("alpha"),
  ]);
  expect(started.statusCode).toBe(400);

  const withManifest = await postMultipart(app, "/applications/package/batches", [
    {name: "files", filename: "manifest.xml", content: manifestXml("app", ["app/alpha"])},
  ]);
  const batchId = withManifest.json().batchId;

  const manifestUpload = await postMultipart(app, `/applications/package/batches/${batchId}/processes`, [
    {name: "files", filename: "manifest.xml", content: manifestXml("app", ["app/alpha"])},
  ]);
  expect(manifestUpload.statusCode).toBe(400);

  await app.close();
});

test("expires batches for uploads and completion", async () => {
  let now = 1_000;
  const {app} = await createApp({ttlMs: 100, now: () => now});

  const started = await postMultipart(app, "/applications/package/batches", metadataParts());
  const {batchId} = started.json();
  now += 101;

  expect((await postMultipart(app, `/applications/package/batches/${batchId}/processes`, [processPart("a")])).statusCode)
    .toBe(404);
  expect((await app.inject({method: "POST", url: `/applications/package/batches/${batchId}/complete`})).statusCode)
    .toBe(404);

  await app.close();
});

test("keeps a batch alive when validation outlasts the TTL", async () => {
  let now = 1_000;
  const validator: Validator = async () => {
    now += 101;
    return {valid: true, issues: []};
  };
  const {app} = await createApp({ttlMs: 100, now: () => now, validateProcess: validator});

  const started = await postMultipart(app, "/applications/package/batches", [
    ...metadataParts(),
    {name: "validate", value: "true"},
  ]);
  const {batchId} = started.json();

  const upload = await postMultipart(app, `/applications/package/batches/${batchId}/processes`, [processPart("alpha")]);
  expect(upload.statusCode).toBe(200);

  await app.close();
});

test("completes a batch that started with an uploaded manifest", async () => {
  const {app} = await createApp();
  const manifest = manifestXml("app", ["app/alpha"]);

  const started = await postMultipart(app, "/applications/package/batches", [
    {name: "files", filename: "manifest.xml", content: manifest},
  ]);
  const {batchId} = started.json();
  await postMultipart(app, `/applications/package/batches/${batchId}/processes`, [processPart("alpha")]);

  const completed = await app.inject({method: "POST", url: `/applications/package/batches/${batchId}/complete`});
  expect(completed.statusCode).toBe(200);
  expect(strFromU8(unzipSync(completed.rawPayload)["manifest.xml"])).toBe(manifest);
  expect(Object.keys(unzipSync(completed.rawPayload))).toContain("processes/app/alpha.xml");

  await app.close();
});

test("caps the number of open batches", async () => {
  const {app} = await createApp({maxBatches: 1});

  expect((await postMultipart(app, "/applications/package/batches", metadataParts())).statusCode).toBe(201);
  expect((await postMultipart(app, "/applications/package/batches", metadataParts())).statusCode).toBe(503);

  await app.close();
});

test("applies route limits to the default batch store", async () => {
  const {app} = await createAppWithRouteOptionsOnly({maxPackageBytes: 100});

  const started = await postMultipart(app, "/applications/package/batches", metadataParts());
  const {batchId} = started.json();
  expect((await postMultipart(app, `/applications/package/batches/${batchId}/processes`, [processPart("alpha")])).statusCode)
    .toBe(413);

  await app.close();
});

test("enforces per-file and aggregate upload limits", async () => {
  const perFile = await createApp({maxFileBytes: 10});
  const fileTooLarge = await postMultipart(perFile.app, "/applications/package", [
    ...metadataParts(),
    {name: "files", filename: "a.xml", content: "<document><id>a</id></document>"},
  ]);
  expect(fileTooLarge.statusCode).toBe(413);
  await perFile.app.close();

  const aggregate = await createApp({maxPackageBytes: 20});
  const totalTooLarge = await postMultipart(aggregate.app, "/applications/package", [
    ...metadataParts(),
    processPart("alpha"),
    processPart("beta"),
  ]);
  expect(totalTooLarge.statusCode).toBe(413);
  await aggregate.app.close();
});

test("validates processes when the batch flag is enabled", async () => {
  const {app, store} = await createApp({validateProcess: invalidValidator()});

  const started = await postMultipart(app, "/applications/package/batches", [
    ...metadataParts(),
    {name: "validate", value: "true"},
  ]);
  expect(started.json().validate).toBe(true);
  const {batchId} = started.json();

  const upload = await postMultipart(app, `/applications/package/batches/${batchId}/processes`, [processPart("alpha")]);
  expect(upload.statusCode).toBe(422);
  expect(upload.json()).toMatchObject({
    status: "invalid",
    batchId,
    issues: [{filename: "alpha.xml", id: "app/alpha", rule: "xsd", severity: "error"}],
  });
  expect(await processIds(store, batchId)).toEqual([]);

  await app.close();
});

test("rejects a multi-file upload atomically when one process is invalid", async () => {
  const validator: Validator = async xml => xml.includes("bad")
    ? {valid: false, issues: [{rule: "test", severity: "error", message: "bad process"}]}
    : {valid: true, issues: []};
  const {app, store} = await createApp({validateProcess: validator});

  const started = await postMultipart(app, "/applications/package/batches", [
    ...metadataParts(),
    {name: "validate", value: "true"},
  ]);
  const {batchId} = started.json();

  const upload = await postMultipart(app, `/applications/package/batches/${batchId}/processes`, [
    processPart("good"),
    processPart("bad"),
  ]);
  expect(upload.statusCode).toBe(422);
  expect(await processIds(store, batchId)).toEqual([]);

  await app.close();
});

test("does not call the validator when the batch flag is off", async () => {
  let calls = 0;
  const validator: Validator = async () => {
    calls++;
    return {valid: false, issues: []};
  };
  const {app} = await createApp({validateProcess: validator});

  const started = await postMultipart(app, "/applications/package/batches", metadataParts());
  const {batchId, validate} = started.json();
  expect(validate).toBe(false);

  const upload = await postMultipart(app, `/applications/package/batches/${batchId}/processes`, [processPart("alpha")]);
  expect(upload.statusCode).toBe(200);
  expect(calls).toBe(0);

  await app.close();
});

test("adds processes that pass validation, including warnings", async () => {
  const validator: Validator = async () => ({
    valid: true,
    issues: [{rule: "style", severity: "warning", message: "minor"}],
  });
  const {app, store} = await createApp({validateProcess: validator});

  const started = await postMultipart(app, "/applications/package/batches", [
    ...metadataParts(),
    {name: "validate", value: "true"},
  ]);
  const {batchId} = started.json();

  const upload = await postMultipart(app, `/applications/package/batches/${batchId}/processes`, [processPart("alpha")]);
  expect(upload.statusCode).toBe(200);
  expect(await processIds(store, batchId)).toHaveLength(1);

  await app.close();
});

test("rejects an invalid validate flag and reports validator failures", async () => {
  const {app} = await createApp();

  const invalidBatchFlag = await postMultipart(app, "/applications/package/batches", [
    ...metadataParts(),
    {name: "validate", value: "maybe"},
  ]);
  expect(invalidBatchFlag.statusCode).toBe(400);

  const invalidOneShotFlag = await postMultipart(app, "/applications/package", [
    ...metadataParts(),
    {name: "validate", value: "maybe"},
    processPart("alpha"),
  ]);
  expect(invalidOneShotFlag.statusCode).toBe(400);

  const failing = await createApp({
    validateProcess: async () => {
      throw new Error("no Petriflow version available");
    },
  });
  const started = await postMultipart(failing.app, "/applications/package/batches", [
    ...metadataParts(),
    {name: "validate", value: "true"},
  ]);
  const {batchId} = started.json();
  const upload = await postMultipart(failing.app, `/applications/package/batches/${batchId}/processes`, [processPart("alpha")]);
  expect(upload.statusCode).toBe(503);
  expect(upload.json().error).toContain("no Petriflow version available");

  const oneShot = await postMultipart(failing.app, "/applications/package", [
    ...metadataParts(),
    {name: "validate", value: "true"},
    processPart("alpha"),
  ]);
  expect(oneShot.statusCode).toBe(503);
  expect(oneShot.json().error).toContain("no Petriflow version available");

  await app.close();
  await failing.app.close();
});

test("refuses uploads beyond the concurrency limit and frees the slot when a request ends", async () => {
  const waiting: Array<() => void> = [];
  let hold = true;
  const validator: Validator = () => hold
    ? new Promise(resolve => waiting.push(() => resolve({valid: true, issues: []})))
    : Promise.resolve({valid: true, issues: []});
  const {app} = await createApp({validateProcess: validator, maxConcurrentUploads: 2});
  const upload = () => postMultipart(app, "/applications/package", [
    ...metadataParts(),
    {name: "validate", value: "true"},
    processPart("alpha"),
  ]);

  const first = upload();
  const second = upload();
  while (waiting.length < 2) await new Promise(resolve => setTimeout(resolve, 2));

  const refused = await upload();
  expect(refused.statusCode).toBe(503);
  expect(refused.json().error).toMatch(/too many uploads/i);
  expect(waiting).toHaveLength(2);

  hold = false;
  waiting.forEach(release => release());
  expect((await first).statusCode).toBe(200);
  expect((await second).statusCode).toBe(200);
  expect((await upload()).statusCode).toBe(200);

  await app.close();
});

test("frees the upload slot when a request fails", async () => {
  const {app} = await createApp({maxConcurrentUploads: 1});

  for (let attempt = 0; attempt < 3; attempt++) {
    const failed = await postMultipart(app, "/applications/package", [...metadataParts(), {name: "files", filename: "bad.xml", content: "<document>"}]);
    expect(failed.statusCode).toBe(400);
  }
  expect((await postMultipart(app, "/applications/package", [...metadataParts(), processPart("alpha")])).statusCode).toBe(200);

  await app.close();
});

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(condition: () => boolean) {
  for (let i = 0; i < 500 && !condition(); i++) await wait(5);
  expect(condition()).toBe(true);
}

/** Validator that holds every call until released, recording what it was given. */
function gatedValidator() {
  const calls: Array<Parameters<Validator>[1]> = [];
  const gates: Array<() => void> = [];
  let hold = true;
  const validator: Validator = (_xml, options) => {
    calls.push(options);
    return hold
      ? new Promise(resolve => gates.push(() => resolve({valid: true, issues: []})))
      : Promise.resolve({valid: true, issues: []});
  };
  return {
    validator,
    calls,
    release() {
      hold = false;
      gates.splice(0).forEach(open => open());
    },
  };
}

const validated = (...parts: MultipartPart[]) => [...metadataParts(), {name: "validate", value: "true"}, ...parts];

async function postFrom(app: FastifyInstance, url: string, parts: MultipartPart[], remoteAddress: string) {
  const body = multipartBody(parts);
  return app.inject({
    method: "POST", url, payload: body.payload, remoteAddress, headers: {"content-type": body.contentType},
  });
}

test("passes the package source, the abort signal and one Groovy budget per one-shot request to the validator", async () => {
  const seen: Array<Parameters<Validator>[1]> = [];
  const {app} = await createApp({
    maxRequestChars: 1234,
    validateProcess: async (_xml, options) => {
      seen.push(options);
      return {valid: true, issues: []};
    },
  });

  await postMultipart(app, "/applications/package", validated(processPart("alpha"), processPart("beta")));
  await postMultipart(app, "/applications/package", validated(processPart("alpha")));

  expect(seen).toHaveLength(3);
  expect(seen.every(options => options?.source === "package" && options.appId === "app")).toBe(true);
  expect(seen.every(options => options?.signal instanceof AbortSignal)).toBe(true);
  expect(seen[0]!.budget).toBeInstanceOf(GroovyBudget);
  expect(seen[0]!.budget!.maxChars).toBe(1234);
  expect(seen[1]!.budget).toBe(seen[0]!.budget);
  expect(seen[2]!.budget).not.toBe(seen[0]!.budget);

  await app.close();
});

test("a batch shares one Groovy budget across its uploads and gives another batch its own", async () => {
  const budgets: Array<GroovyBudget | undefined> = [];
  const {app} = await createApp({
    validateProcess: async (_xml, options) => {
      budgets.push(options?.budget);
      return {valid: true, issues: []};
    },
  });
  const start = async () => (await postMultipart(app, "/applications/package/batches", validated())).json().batchId;
  const first = await start();
  const second = await start();

  await postMultipart(app, `/applications/package/batches/${first}/processes`, [processPart("a")]);
  await postMultipart(app, `/applications/package/batches/${first}/processes`, [processPart("b")]);
  await postMultipart(app, `/applications/package/batches/${second}/processes`, [processPart("a")]);

  expect(budgets[1]).toBe(budgets[0]);
  expect(budgets[2]).not.toBe(budgets[0]);
  expect(budgets[0]).toBeInstanceOf(GroovyBudget);

  await app.close();
});

test("answers 503 with Retry-After when the validator is unavailable, and 503 without it for other failures", async () => {
  const {app} = await createApp({
    validateProcess: async xml => {
      throw xml.includes("app/busy")
        ? new ValidationUnavailableError("Validator is busy; retry later", 7)
        : new Error("no Petriflow version available");
    },
  });

  const busy = await postMultipart(app, "/applications/package", validated(processPart("busy")));
  expect(busy.statusCode).toBe(503);
  expect(busy.headers["retry-after"]).toBe("7");
  expect(busy.json()).toMatchObject({status: "error", error: expect.stringContaining("Validator is busy")});

  const batchStart = await postMultipart(app, "/applications/package/batches", validated());
  const batchBusy = await postMultipart(app, `/applications/package/batches/${batchStart.json().batchId}/processes`, [processPart("busy")]);
  expect(batchBusy.statusCode).toBe(503);
  expect(batchBusy.headers["retry-after"]).toBe("7");

  const other = await postMultipart(app, "/applications/package", validated(processPart("other")));
  expect(other.statusCode).toBe(503);
  expect(other.headers["retry-after"]).toBeUndefined();
  expect(other.json().error).toContain("no Petriflow version available");

  await app.close();
});

test("limits concurrent uploads per client, lets another client in, and frees the slot afterwards", async () => {
  const gate = gatedValidator();
  const {app} = await createApp({validateProcess: gate.validator, maxUploadsPerClient: 2, maxConcurrentUploads: 10});
  const upload = (ip: string) => postFrom(app, "/applications/package", validated(processPart("alpha")), ip);

  const held = [upload("10.0.0.1"), upload("10.0.0.1")];
  await until(() => gate.calls.length === 2);

  const refused = await upload("10.0.0.1");
  expect(refused.statusCode).toBe(429);
  expect(refused.headers["retry-after"]).toBeDefined();
  expect(refused.json().error).toMatch(/too many uploads/i);

  const other = upload("10.0.0.2");
  await until(() => gate.calls.length === 3);

  gate.release();
  expect((await Promise.all([...held, other])).map(response => response.statusCode)).toEqual([200, 200, 200]);
  expect((await upload("10.0.0.1")).statusCode).toBe(200);

  await app.close();
});

test("frees the per-client slot when a request fails", async () => {
  const {app} = await createApp({maxUploadsPerClient: 1});
  for (let attempt = 0; attempt < 3; attempt++) {
    const failed = await postFrom(app, "/applications/package",
      [...metadataParts(), {name: "files", filename: "bad.xml", content: "<document>"}], "10.0.0.1");
    expect(failed.statusCode).toBe(400);
  }
  expect((await postFrom(app, "/applications/package", [...metadataParts(), processPart("alpha")], "10.0.0.1")).statusCode).toBe(200);

  await app.close();
});

test("a per-client upload limit of 0 disables the quota", async () => {
  const gate = gatedValidator();
  const {app} = await createApp({validateProcess: gate.validator, maxUploadsPerClient: 0, maxConcurrentUploads: 10});
  const uploads = Array.from({length: 5}, () => postFrom(app, "/applications/package", validated(processPart("a")), "10.0.0.1"));
  await until(() => gate.calls.length === 5);
  gate.release();
  expect((await Promise.all(uploads)).every(response => response.statusCode === 200)).toBe(true);

  await app.close();
});

test("limits open batches per client with 429 and frees the quota on delete", async () => {
  const {app} = await createApp({maxBatchesPerClient: 1});
  const start = (ip: string) => postFrom(app, "/applications/package/batches", metadataParts(), ip);

  const first = await start("10.0.0.1");
  expect(first.statusCode).toBe(201);
  const refused = await start("10.0.0.1");
  expect(refused.statusCode).toBe(429);
  expect(refused.headers["retry-after"]).toBeDefined();
  expect((await start("10.0.0.2")).statusCode).toBe(201);

  await app.inject({method: "DELETE", url: `/applications/package/batches/${first.json().batchId}`});
  expect((await start("10.0.0.1")).statusCode).toBe(201);

  await app.close();
});

test("ends a batch at its absolute lifetime even when it is touched all the time", async () => {
  let now = 1_000;
  const {app} = await createApp({ttlMs: 100, maxLifetimeMs: 250, now: () => now});
  const {batchId} = (await postMultipart(app, "/applications/package/batches", metadataParts())).json();

  for (const alpha of ["a", "b", "c", "d"]) {
    now += 80; // every upload lands inside the 100 ms idle window; the fourth is past createdAt + 250
    const upload = await postMultipart(app, `/applications/package/batches/${batchId}/processes`, [processPart(alpha)]);
    expect(upload.statusCode).toBe(alpha === "d" ? 404 : 200);
  }

  await app.close();
});

test("sends Cache-Control: no-store on every batch response", async () => {
  const {app} = await createApp({maxBatchesPerClient: 1, validateProcess: invalidValidator()});
  const responses = [];

  const created = await postMultipart(app, "/applications/package/batches", [...metadataParts(), {name: "validate", value: "true"}]);
  const {batchId} = created.json();
  responses.push(created);
  responses.push(await postMultipart(app, "/applications/package/batches", metadataParts())); // 429
  responses.push(await postMultipart(app, `/applications/package/batches/${batchId}/processes`, [processPart("a")])); // 422
  responses.push(await postMultipart(app, `/applications/package/batches/${uuid(99)}/processes`, [processPart("a")])); // 404
  responses.push(await app.inject({method: "POST", url: `/applications/package/batches/${batchId}/complete`})); // 400 empty
  responses.push(await app.inject({method: "DELETE", url: `/applications/package/batches/${batchId}`}));
  responses.push(await app.inject({method: "DELETE", url: `/applications/package/batches/${batchId}`}));

  expect(responses.map(response => response.statusCode)).toEqual([201, 429, 422, 404, 400, 204, 404]);
  for (const response of responses) {
    expect(response.headers["cache-control"]).toBe("no-store");
  }

  await app.close();
});

test("answers 404 for a malformed batch id without asking the store", async () => {
  const {app, store} = await createApp();
  const get = vi.spyOn(store, "get");
  const touch = vi.spyOn(store, "touch");
  const del = vi.spyOn(store, "delete");

  for (const id of ["..", "..%2f..%2fetc", "missing", "x".repeat(90), "%00", "00000000-0000-4000-8000-00000000000G"]) {
    expect((await postMultipart(app, `/applications/package/batches/${id}/processes`, [processPart("a")])).statusCode, id).toBe(404);
    expect((await app.inject({method: "POST", url: `/applications/package/batches/${id}/complete`})).statusCode, id).toBe(404);
    expect((await app.inject({method: "DELETE", url: `/applications/package/batches/${id}`})).statusCode, id).toBe(404);
  }
  expect(get).not.toHaveBeenCalled();
  expect(touch).not.toHaveBeenCalled();
  expect(del).not.toHaveBeenCalled();

  await app.close();
});

test("a store that cannot serve answers 503 with Retry-After", async () => {
  const {app, store} = await createApp();
  vi.spyOn(store, "create").mockRejectedValue(new PackageError("Packaging storage is unavailable; retry later", 503, 5));

  const response = await postMultipart(app, "/applications/package/batches", metadataParts());
  expect(response.statusCode).toBe(503);
  expect(response.headers["retry-after"]).toBe("5");
  expect(response.json().error).toContain("unavailable");

  await app.close();
});

test("builds the default store on the first batch request and answers 503 when that fails, while one-shot keeps working", async () => {
  // A Valkey store that cannot start (whatever VALKEY_ADDRESSES says): registering must not block or throw.
  vi.doMock("../../src/ts/services/packaging/package-batch-valkey.service", () => ({
    createValkeyBatchStore: async () => { throw new Error("secret internal detail"); },
  }));
  const app = Fastify({logger: false});
  registerApplicationPackageRoutes(app, undefined, {...routeOptions({}), batchStore: "valkey"});
  await app.ready();

  const batch = await postMultipart(app, "/applications/package/batches", metadataParts());
  expect(batch.statusCode).toBe(503);
  expect(batch.headers["retry-after"]).toBeDefined();
  expect(batch.json().error).not.toContain("secret internal detail"); // internals stay in the log

  const oneShot = await postMultipart(app, "/applications/package", [...metadataParts(), processPart("alpha")]);
  expect(oneShot.statusCode).toBe(200);

  await app.close();
  vi.doUnmock("../../src/ts/services/packaging/package-batch-valkey.service");
});

test("closes the store when the server closes", async () => {
  const {app, store} = await createApp();
  const close = vi.spyOn(store, "close");
  await app.close();
  expect(close).toHaveBeenCalledTimes(1);
});

test("sweeps the store on the configured interval and stops when the server closes", async () => {
  vi.useFakeTimers();
  try {
    const app = Fastify({logger: false});
    const store = new MemoryBatchStore(LIMITS);
    const sweep = vi.spyOn(store, "sweep");
    registerApplicationPackageRoutes(app, store, {...routeOptions({}), sweepIntervalMs: 1_000});
    await app.ready();

    await vi.advanceTimersByTimeAsync(3_500);
    expect(sweep).toHaveBeenCalledTimes(3);
    await app.close();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sweep).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

test("allows CORS only for the configured origins on /applications/*", async () => {
  const {app} = await createApp({corsOrigins: ["https://ui.example.com"]});

  const allowed = await postMultipart(app, "/applications/package", [...metadataParts(), processPart("a")]);
  expect(allowed.headers["access-control-allow-origin"]).toBeUndefined(); // no Origin header sent

  const body = multipartBody([...metadataParts(), processPart("a")]);
  const send = (origin: string) => app.inject({
    method: "POST", url: "/applications/package", payload: body.payload,
    headers: {"content-type": body.contentType, origin},
  });
  const ok = await send("https://ui.example.com");
  expect(ok.statusCode).toBe(200);
  expect(ok.headers["access-control-allow-origin"]).toBe("https://ui.example.com");
  expect(ok.headers.vary).toContain("Origin");
  expect(ok.headers["access-control-expose-headers"]).toContain("Content-Disposition");

  const other = await send("https://evil.example.com");
  expect(other.headers["access-control-allow-origin"]).toBeUndefined();

  const preflight = await app.inject({
    method: "OPTIONS", url: "/applications/package/batches/x/processes",
    headers: {origin: "https://ui.example.com", "access-control-request-method": "POST"},
  });
  expect(preflight.statusCode).toBe(204);
  expect(preflight.headers["access-control-allow-origin"]).toBe("https://ui.example.com");
  expect(preflight.headers["access-control-allow-methods"]).toContain("POST");
  expect(preflight.headers["access-control-allow-headers"]?.toString().toLowerCase()).toContain("content-type");

  const badPreflight = await app.inject({
    method: "OPTIONS", url: "/applications/package", headers: {origin: "https://evil.example.com"},
  });
  expect(badPreflight.headers["access-control-allow-origin"]).toBeUndefined();

  await app.close();
});

test("sets no CORS headers and no OPTIONS route when no origin is configured", async () => {
  const {app} = await createApp();
  const response = await app.inject({
    method: "OPTIONS", url: "/applications/package", headers: {origin: "https://ui.example.com"},
  });
  expect(response.statusCode).toBe(404);
  expect(response.headers["access-control-allow-origin"]).toBeUndefined();
  await app.close();
});

async function listen(options: TestAppOptions) {
  const {app, store} = await createApp(options);
  await app.listen({port: 0, host: "127.0.0.1"});
  return {app, store, port: (app.server.address() as AddressInfo).port};
}

test("aborts a trickling upload after the request timeout with 408 and frees the slot", async () => {
  const {app, port} = await listen({requestTimeoutMs: 150, maxConcurrentUploads: 1});
  const body = multipartBody([...metadataParts(), processPart("alpha")]);

  const status = await new Promise<{code: number; connection?: string}>((resolve, reject) => {
    const request = http.request({
      port, host: "127.0.0.1", method: "POST", path: "/applications/package",
      headers: {"content-type": body.contentType, "content-length": String(body.payload.length)},
    }, response => {
      response.resume();
      response.on("end", () => resolve({code: response.statusCode!, connection: response.headers.connection}));
    });
    request.on("error", reject);
    request.write(body.payload.subarray(0, 40)); // then stall, never finishing the body
  });

  expect(status.code).toBe(408);
  expect(status.connection).toBe("close");

  // the single slot is free again
  const next = await postMultipart(app, "/applications/package", [...metadataParts(), processPart("alpha")]);
  expect(next.statusCode).toBe(200);
  await app.close();
}, 10_000);

test("a client that disconnects aborts validation and frees its slot", async () => {
  const seen: AbortSignal[] = [];
  const {app, port} = await listen({
    maxConcurrentUploads: 1,
    validateProcess: (_xml, options) => new Promise((_resolve, reject) => {
      seen.push(options!.signal!);
      options!.signal!.addEventListener("abort", () => reject(new Error("aborted")));
    }),
  });
  const body = multipartBody(validated(processPart("alpha")));

  const request = http.request({
    port, host: "127.0.0.1", method: "POST", path: "/applications/package",
    headers: {"content-type": body.contentType, "content-length": String(body.payload.length)},
  });
  request.on("error", () => undefined);
  request.end(body.payload);
  await until(() => seen.length === 1);
  expect(seen[0].aborted).toBe(false);

  request.destroy();
  await until(() => seen[0].aborted);

  // slot released: a second upload is accepted instead of getting 503
  const after = await postMultipart(app, "/applications/package", [...metadataParts(), processPart("alpha")]);
  expect(after.statusCode).toBe(200);
  await app.close();
}, 10_000);

test("recognises an unavailable-validator error that comes from another module copy (the xmcp adapter bundle has its own class)", async () => {
  class ValidationUnavailableError extends Error {
    readonly statusCode = 503;
    constructor(message: string, readonly retryAfterSeconds = 9) {
      super(message);
      this.name = "ValidationUnavailableError";
    }
  }
  const {app} = await createApp({
    validateProcess: async () => { throw new ValidationUnavailableError("busy in another copy"); },
  });

  const response = await postMultipart(app, "/applications/package", validated(processPart("alpha")));

  expect(response.statusCode).toBe(503);
  expect(response.headers["retry-after"]).toBe("9");
  expect(response.json().error).toContain("busy in another copy");

  await app.close();
});

test.each([
  ["a wrong boundary", (body: Buffer) => ({payload: body, contentType: "multipart/form-data; boundary=nope"})],
  ["no boundary", (body: Buffer) => ({payload: body, contentType: "multipart/form-data"})],
  ["a body cut short", (body: Buffer, type: string) => ({payload: body.subarray(0, body.length - 20), contentType: type})],
  ["a body cut inside a file", (body: Buffer, type: string) => ({payload: body.subarray(0, body.length - 150), contentType: type})],
])("answers 400 Malformed multipart request for %s on every upload endpoint", async (_name, mangle) => {
  const {app, store} = await createApp();
  const {id} = await store.create({metadata: {appId: "app", name: "App", version: "1"}});
  const good = multipartBody([...metadataParts(), processPart("alpha")]);
  for (const url of ["/applications/package", "/applications/package/batches", `/applications/package/batches/${id}/processes`]) {
    const {payload, contentType} = mangle(good.payload, good.contentType);
    const response = await app.inject({method: "POST", url, payload, headers: {"content-type": contentType}});
    expect(response.statusCode, url).toBe(400);
    expect(response.json()).toEqual({status: "error", error: "Malformed multipart request"});
  }
});

test("a validator failure is still a 503, not mapped to a malformed multipart 400", async () => {
  const {app} = await createApp({validateProcess: async () => { throw new Error("boom"); }});
  const body = multipartBody([...metadataParts(), {name: "validate", value: "true"}, processPart("alpha")]);
  const response = await app.inject({method: "POST", url: "/applications/package", payload: body.payload, headers: {"content-type": body.contentType}});
  expect(response.statusCode).toBe(503);
});

test.skipIf(process.getuid?.() === 0)("an unwritable PACKAGE_BATCH_DIR answers 503 with Retry-After and logs the errno, never 404", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "petriflow-route-ro-"));
  const batchDir = path.join(dir, "batches");
  await mkdir(batchDir);
  await chmod(batchDir, 0o500);
  const events: Array<Record<string, unknown>> = [];
  const error = vi.spyOn(getLogger(), "error").mockImplementation(((event: Record<string, unknown>) => { events.push(event); }) as never);
  const app = Fastify({logger: false});
  registerApplicationPackageRoutes(app, undefined, {...routeOptions({}), batchStore: "filesystem", batchDir});
  await app.ready();
  try {
    const body = multipartBody(metadataParts());
    const response = await app.inject({method: "POST", url: "/applications/package/batches", payload: body.payload, headers: {"content-type": body.contentType}});
    expect(response.statusCode).toBe(503);
    expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
    expect(events).toContainEqual(expect.objectContaining({event: "batch.store_error", code: "EACCES"}));
  } finally {
    error.mockRestore();
    await app.close();
    await chmod(batchDir, 0o700);
    await rm(dir, {recursive: true, force: true});
  }
});

// ---- W4-P2 findings -------------------------------------------------------------------------------------------

test("I-3: the one-shot endpoint enforces PACKAGE_MAX_PROCESSES with 413", async () => {
  const {app} = await createApp({maxProcesses: 2, maxFilesPerRequest: 50});

  const over = await postMultipart(app, "/applications/package", [
    ...metadataParts(), processPart("a"), processPart("b"), processPart("c"),
  ]);
  expect(over.statusCode).toBe(413);
  expect(over.json().error).toMatch(/process limit/);

  const ok = await postMultipart(app, "/applications/package", [...metadataParts(), processPart("a"), processPart("b")]);
  expect(ok.statusCode).toBe(200);
  await app.close();
});

test("I-3: a manifest that declares more processes than the limit is refused, in one-shot and batch start", async () => {
  const {app} = await createApp({maxProcesses: 2});
  const ids = Array.from({length: 500}, (_, i) => `app/p${i}`);
  const manifest = {name: "files", filename: "manifest.xml", content: manifestXml("app", ids)};

  const oneShot = await postMultipart(app, "/applications/package", [manifest, processPart("p0")]);
  expect(oneShot.statusCode).toBe(413);
  const batch = await postMultipart(app, "/applications/package/batches", [manifest]);
  expect(batch.statusCode).toBe(413);
  await app.close();
});

test("I-3: the mismatch message lists at most a few ids, however many the manifest declares", async () => {
  const {app} = await createApp({maxProcesses: 1000});
  const ids = Array.from({length: 500}, (_, i) => `app/declared${i}`);
  const response = await postMultipart(app, "/applications/package", [
    {name: "files", filename: "manifest.xml", content: manifestXml("app", ids)}, processPart("other"),
  ]);
  expect(response.statusCode).toBe(400);
  expect(response.payload.length).toBeLessThan(2_000);
  expect(response.json().error).toMatch(/more/);
  await app.close();
});

test("I-5: an IPv4-mapped address and the plain IPv4 address share one upload quota and one batch quota", async () => {
  const gate = gatedValidator();
  const {app} = await createApp({validateProcess: gate.validator, maxUploadsPerClient: 1, maxConcurrentUploads: 10, maxBatchesPerClient: 1});
  const held = postFrom(app, "/applications/package", validated(processPart("alpha")), "1.2.3.4");
  await until(() => gate.calls.length === 1);
  expect((await postFrom(app, "/applications/package", validated(processPart("alpha")), "::ffff:1.2.3.4")).statusCode).toBe(429);
  gate.release();
  await held;

  expect((await postFrom(app, "/applications/package/batches", metadataParts(), "1.2.3.4")).statusCode).toBe(201);
  expect((await postFrom(app, "/applications/package/batches", metadataParts(), "::ffff:1.2.3.4")).statusCode).toBe(429);
  await app.close();
});

test("I-5: two addresses of one IPv6 /64 share the quotas, another /64 has its own", async () => {
  const gate = gatedValidator();
  const {app} = await createApp({validateProcess: gate.validator, maxUploadsPerClient: 1, maxConcurrentUploads: 10, maxBatchesPerClient: 1});
  const held = postFrom(app, "/applications/package", validated(processPart("alpha")), "2001:db8:1:2::1");
  await until(() => gate.calls.length === 1);
  expect((await postFrom(app, "/applications/package", validated(processPart("alpha")), "2001:db8:1:2:dead:beef::9")).statusCode).toBe(429);
  const elsewhere = postFrom(app, "/applications/package", validated(processPart("alpha")), "2001:db8:1:3::1");
  await until(() => gate.calls.length === 2);
  gate.release();
  await Promise.all([held, elsewhere]);

  expect((await postFrom(app, "/applications/package/batches", metadataParts(), "2001:db8:1:2::1")).statusCode).toBe(201);
  expect((await postFrom(app, "/applications/package/batches", metadataParts(), "2001:db8:1:2:ffff::1")).statusCode).toBe(429);
  expect((await postFrom(app, "/applications/package/batches", metadataParts(), "2001:db8:1:3::1")).statusCode).toBe(201);
  await app.close();
});

test("M-1: completing a batch whose store lost processes is a 503, not a short ZIP", async () => {
  const limits = {...LIMITS, maxBatchesPerClient: 0};
  const inner = new MemoryBatchStore(limits, {createId: () => uuid(1)});
  const lossy = Object.create(inner) as MemoryBatchStore;
  lossy.read = async id => {
    const content = await inner.read(id);
    return content && {...content, processes: content.processes.slice(1)};
  };
  const app = Fastify({logger: false});
  registerApplicationPackageRoutes(app, lossy, routeOptions({}));
  await app.ready();

  const {batchId} = (await postMultipart(app, "/applications/package/batches", metadataParts())).json();
  await postMultipart(app, `/applications/package/batches/${batchId}/processes`, [processPart("a"), processPart("b")]);
  const response = await app.inject({method: "POST", url: `/applications/package/batches/${batchId}/complete`});

  expect(response.statusCode).toBe(503);
  expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
  expect(await inner.get(batchId)).toBeDefined(); // nothing was deleted
  await app.close();
});

test.each([["name", "\u0001bad"], ["version", "1\u0000"], ["description", "a\u000Bb"], ["author", "x\uFFFFy"], ["title", "t\u001F"]])(
  "M-3: a control character in %s is a 400 and never reaches manifest.xml", async (field, value) => {
    const {app} = await createApp();
    const fields = metadataParts().filter(part => part.name !== field);
    const response = await postMultipart(app, "/applications/package", [...fields, {name: field, value}, processPart("a")]);
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain(field);
    const batch = await postMultipart(app, "/applications/package/batches", [...fields, {name: field, value}]);
    expect(batch.statusCode).toBe(400);
    await app.close();
  });

test("M-3: tab, newline and non-ASCII text in metadata are still fine", async () => {
  const {app} = await createApp();
  const fields = metadataParts().filter(part => part.name !== "description");
  const response = await postMultipart(app, "/applications/package", [
    ...fields, {name: "description", value: "line one\nline\ttwo — ünï"}, processPart("a"),
  ]);
  expect(response.statusCode).toBe(200);
  await app.close();
});

/** A one-shot request whose ZIP (~23 MiB, incompressible) fills every socket buffer when the reader pauses. */
async function bigOneShot(port: number, onResponse: (response: http.IncomingMessage) => void) {
  // Five files of ~6 MiB: libxml2 refuses a single document of more than about 10 MB, and many small elements
  // instead of one text node keep each of them parseable.
  const file = (n: number): MultipartPart => ({
    name: "files", filename: `big${n}.xml`,
    content: `<document><id>app/big${n}</id>${randomBytes(4.5 * 1024 * 1024).toString("base64").replace(/.{1000}/g, chunk => `<f>${chunk}</f>`)}</document>`,
  });
  const body = multipartBody([...metadataParts(), ...[0, 1, 2, 3, 4].map(file)]);
  return new Promise<void>((resolve, reject) => {
    const request = http.request({
      port, host: "127.0.0.1", method: "POST", path: "/applications/package", agent: false,
      headers: {"content-type": body.contentType, "content-length": String(body.payload.length)},
    }, response => { onResponse(response); resolve(); });
    request.on("error", reject);
    request.end(body.payload);
  });
}
const BIG = {maxFileBytes: 40 * 1024 * 1024, maxPackageBytes: 40 * 1024 * 1024, maxConcurrentUploads: 1, maxUploadsPerClient: 1};

test("I-4: the upload and client slots stay taken until a slow reader has drained the response", async () => {
  const {app, port} = await listen({...BIG, responseTimeoutMs: 60_000});
  let held!: http.IncomingMessage;
  await bigOneShot(port, response => { held = response; response.pause(); });
  expect(held.statusCode).toBe(200);
  expect(Number(held.headers["content-length"])).toBeGreaterThan(12 * 1024 * 1024);
  await wait(300); // the server has finished the handler and is stuck writing to a reader that does not read

  const refused = await postMultipart(app, "/applications/package", [...metadataParts(), processPart("a")]);
  expect(refused.statusCode).toBe(503);

  let received = 0;
  held.on("data", chunk => { received += chunk.length; });
  held.resume();
  await new Promise(resolve => held.on("end", resolve));
  expect(received).toBeGreaterThan(10 * 1024 * 1024);

  const after = await postMultipart(app, "/applications/package", [...metadataParts(), processPart("a")]);
  expect(after.statusCode).toBe(200);
  await app.close();
}, 60_000);

test("I-4: a reader that never reads is cut off at the response deadline and the slots are freed", async () => {
  const {app, port} = await listen({...BIG, responseTimeoutMs: 400});
  let held!: http.IncomingMessage;
  await bigOneShot(port, response => { held = response; response.pause(); response.on("error", () => undefined); });
  const small = () => postMultipart(app, "/applications/package", [...metadataParts(), processPart("a")]);

  expect((await small()).statusCode).toBe(503);
  let status = 503;
  for (let attempt = 0; attempt < 60 && status === 503; attempt++) {
    await wait(100);
    status = (await small()).statusCode;
  }
  expect(status).toBe(200);
  held.destroy();
  await app.close();
}, 60_000);

test("M-7: a failing sweep logs once when it starts failing and once when it recovers, not on every tick", async () => {
  const store = new MemoryBatchStore(LIMITS);
  let failing = true;
  store.sweep = async () => {
    if (failing) throw new PackageError("Packaging storage is unavailable; retry later", 503, 5);
    return 0;
  };
  const out = new LogCapture();
  const previous = getLogger();
  setLogger(createLogger({destination: out, level: "trace"}));
  const app = Fastify({logger: false});
  registerApplicationPackageRoutes(app, store, {...routeOptions({}), sweepIntervalMs: 20});
  await app.ready();
  try {
    await wait(250);
    expect(out.events("batch.sweep_failed")).toHaveLength(1);
    failing = false;
    await wait(100);
    expect(out.events("batch.sweep_recovered")).toHaveLength(1);
    expect(out.events("batch.sweep_failed")).toHaveLength(1);
  } finally {
    setLogger(previous);
    await app.close();
  }
});

test("validate=true refuses a process file over 1 MiB instead of freezing the server with it, and does not call the validator", async () => {
  const validateProcess = vi.fn<Validator>(async () => ({valid: true, issues: []}));
  const {app} = await createApp({validateProcess});
  const big = {name: "files", filename: "big.xml", content: `<document><id>app/big</id><!--${"x".repeat(1_100_000)}--></document>`};

  const response = await postMultipart(app, "/applications/package", [...metadataParts(), {name: "validate", value: "true"}, big, processPart("small")]);

  expect(response.statusCode).toBe(422);
  const issues = response.json().issues as Array<{filename: string; severity: string; message: string}>;
  expect(issues).toHaveLength(1);
  expect(issues[0]).toMatchObject({filename: "big.xml", severity: "error"});
  expect(issues[0].message).toContain("1 MiB");
  expect(validateProcess).toHaveBeenCalledTimes(1); // the small file only
});

test("a process file over 1 MiB is still packaged when it is not validated", async () => {
  const {app} = await createApp();
  const big = {name: "files", filename: "big.xml", content: `<document><id>app/big</id><!--${"x".repeat(1_100_000)}--></document>`};
  expect((await postMultipart(app, "/applications/package", [...metadataParts(), big])).statusCode).toBe(200);
});

test("metadata with a character XML cannot carry is a 400 that names the field", async () => {
  const {app} = await createApp();
  const response = await postMultipart(app, "/applications/package", [
    ...metadataParts(), {name: "author", value: "bad\u0007name"}, processPart("a"),
  ]);
  expect(response.statusCode).toBe(400);
  expect(response.json().error).toBe("Field author contains characters that are not allowed in XML");
});

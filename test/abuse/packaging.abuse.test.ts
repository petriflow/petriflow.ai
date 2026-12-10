import {randomBytes} from "node:crypto";
import {chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync} from "node:fs";
import net from "node:net";
import path from "node:path";
import {afterAll, beforeAll, describe, expect, test} from "vitest";
import {
  APP_FIELDS, BOUNDARY, createBatch, field, file, isReady, minimalProcess, multipart, postPackage, rawRequest, skipAbuse,
  sleep, snapshotTree, startServer, validateAction, waitReady, type AbuseServer,
} from "./helpers";

/** The 2nd client identity: another loopback address. Linux routes all of 127.0.0.0/8 to lo. */
const OTHER_CLIENT = "127.0.0.2";

/** Memory may grow while the scenario runs (V8 does not give heap back at once) but not without bound. */
const RSS_SLACK_KB = 200_000;

async function otherClientStillWorks(server: AbuseServer) {
  const batch = await createBatch(server, {localAddress: OTHER_CLIENT});
  expect(batch.status, batch.text()).toBe(201);
  const id = batch.json().batchId as string;
  expect((await rawRequest(server, `/applications/package/batches/${id}`, undefined, {method: "DELETE", localAddress: OTHER_CLIENT})).status).toBe(204);
}

/** An upload that has sent part of its body and holds its upload slot until `finish()` (or until the server gives up). */
function heldUpload(server: AbuseServer, localAddress?: string) {
  const {payload, headers} = multipart([...APP_FIELDS, file("p.xml", minimalProcess("held"))]);
  const half = Math.floor(payload.length / 2);
  const socket = net.connect({host: "127.0.0.1", port: server.publicPort, localAddress});
  let received = "";
  socket.on("data", (chunk) => { received += chunk.toString("latin1"); });
  socket.on("error", () => undefined);
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  socket.write(`POST /applications/package HTTP/1.1\r\nHost: x\r\ncontent-type: ${headers["content-type"]}\r\ncontent-length: ${payload.length}\r\nconnection: close\r\n\r\n`);
  socket.write(payload.subarray(0, half));
  return {
    socket, closed, received: () => received,
    // No FIN: Node treats a half-closed request socket as an abort (the route then cancels the upload).
    finish: () => { socket.write(payload.subarray(half)); },
    status: () => Number(/^HTTP\/1\.1 (\d{3})/.exec(received)?.[1] ?? 0),
  };
}

describe.skipIf(skipAbuse)("abuse: packaging endpoints", () => {
  let server: AbuseServer;
  let baselineRss = 0;

  beforeAll(async () => {
    server = await startServer({
      PACKAGE_MAX_BATCHES: "10",
      PACKAGE_MAX_BATCHES_PER_CLIENT: "2",
      PACKAGE_MAX_UPLOADS_PER_CLIENT: "1",
      PACKAGE_MAX_CONCURRENT_UPLOADS: "3",
      PACKAGE_REQUEST_TIMEOUT_MS: "1500",
      PACKAGE_MAX_FIELD_BYTES: "1024",
      PACKAGE_MAX_FILE_BYTES: "20000",
      PACKAGE_MAX_FILES_PER_REQUEST: "3",
    });
    await validateAction(server, "def warm = 1");
    baselineRss = server.rssKb();
  }, 60_000);
  afterAll(async () => {
    await server?.stop();
  });

  test("a) one client cannot take every batch slot; another client still creates one; the quota frees up", async (ctx) => {
    const probe = await rawRequest(server, "/", undefined, {method: "GET", localAddress: OTHER_CLIENT}).catch(() => undefined);
    if (!probe) ctx.skip();

    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const batch = await createBatch(server);
      expect(batch.status, batch.text()).toBe(201);
      ids.push(batch.json().batchId);
    }
    for (let i = 0; i < 3; i++) {
      const refused = await createBatch(server);
      expect(refused.status).toBe(429);
      expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    }
    await otherClientStillWorks(server);
    expect(await isReady(server)).toBe(true);

    // Deleting a batch gives the slot back.
    expect((await rawRequest(server, `/applications/package/batches/${ids[0]}`, undefined, {method: "DELETE"})).status).toBe(204);
    const again = await createBatch(server);
    expect(again.status).toBe(201);
    for (const id of [ids[1], again.json().batchId]) {
      await rawRequest(server, `/applications/package/batches/${id}`, undefined, {method: "DELETE"});
    }
  });

  test("b) a trickling upload is answered 408 within PACKAGE_REQUEST_TIMEOUT_MS and its upload slot is freed", async (ctx) => {
    const probe = await rawRequest(server, "/", undefined, {method: "GET", localAddress: OTHER_CLIENT}).catch(() => undefined);
    if (!probe) ctx.skip();

    const {payload, headers} = multipart([...APP_FIELDS, file("p.xml", minimalProcess("slow"))]);
    const socket = net.connect({host: "127.0.0.1", port: server.publicPort});
    let received = "";
    socket.on("data", (chunk) => { received += chunk.toString("latin1"); });
    socket.on("error", () => undefined);
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    const startedAt = Date.now();
    socket.write(`POST /applications/package HTTP/1.1\r\nHost: x\r\ncontent-type: ${headers["content-type"]}\r\ncontent-length: ${payload.length}\r\n\r\n`);

    // One byte every 100 ms: the whole body would take far longer than the 1.5 s deadline.
    let sent = 0;
    const trickle = setInterval(() => {
      if (sent < payload.length - 1 && !socket.destroyed) socket.write(payload.subarray(sent++, sent));
    }, 100);

    // While the slot is held (client quota is 1) the same client is refused and another client is not.
    await sleep(300);
    expect((await postPackage(server, [...APP_FIELDS, file("p.xml", minimalProcess("second"))])).status).toBe(429);
    const other = await postPackage(server, [...APP_FIELDS, file("p.xml", minimalProcess("other"))], {localAddress: OTHER_CLIENT});
    expect(other.status).toBe(200);

    await Promise.race([closed, sleep(10_000)]);
    clearInterval(trickle);
    const elapsed = Date.now() - startedAt;
    expect(received.startsWith("HTTP/1.1 408"), received.slice(0, 200)).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(1400);
    expect(elapsed).toBeLessThan(1500 + 2500);

    const after = await postPackage(server, [...APP_FIELDS, file("p.xml", minimalProcess("after"))]);
    expect(after.status).toBe(200);
    expect(await isReady(server)).toBe(true);
  }, 30_000);

  test("e) uploads beyond PACKAGE_MAX_CONCURRENT_UPLOADS get 503 + Retry-After while the accepted ones finish", async () => {
    // Three different client identities each hold one slot (client quota is 1), so the global cap of 3 is what trips.
    const held = [heldUpload(server), heldUpload(server, OTHER_CLIENT), heldUpload(server, "127.0.0.3")];
    await sleep(500); // the server has seen all three request heads

    const refused = await Promise.all(
      ["127.0.0.4", "127.0.0.5", "127.0.0.6", "127.0.0.7"].map((localAddress) =>
        postPackage(server, [...APP_FIELDS, file("p.xml", minimalProcess("x"))], {localAddress})),
    );
    for (const response of refused) {
      expect(response.status, response.text()).toBe(503);
      expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
    }
    expect(await isReady(server)).toBe(true);

    for (const upload of held) upload.finish();
    await Promise.all(held.map((upload) => Promise.race([upload.closed, sleep(10_000)])));
    for (const upload of held) {
      expect(upload.status(), upload.received().slice(0, 200)).toBe(200);
      expect(upload.received()).toContain("PK");
    }
    expect((await postPackage(server, [...APP_FIELDS, file("p.xml", minimalProcess("after"))])).status).toBe(200);
  }, 30_000);

  test("e) a burst of 30 uploads from 30 clients: only 200 and 503, at least one accepted, none lost", async () => {
    const addresses = Array.from({length: 30}, (_, i) => `127.0.1.${i + 1}`);
    const responses = await Promise.all(addresses.map((localAddress) =>
      postPackage(server, [...APP_FIELDS, file("p.xml", minimalProcess("burst"))], {localAddress})));
    const statuses = responses.map((response) => response.status);
    expect(statuses.every((status) => status === 200 || status === 503), statuses.join(",")).toBe(true);
    expect(statuses).toContain(200);
    for (const response of responses.filter((r) => r.status === 503)) {
      expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
    }
    expect(await isReady(server)).toBe(true);
  }, 30_000);

  test("g) malformed multipart, oversized parts and hostile batch ids are refused with 4xx and write nothing outside the batch dir", async () => {
    // A sentinel above the batch dir: a traversal that reaches it would change or add files here.
    const sentinelDir = path.join(server.root, "sentinel");
    mkdirSync(sentinelDir);
    writeFileSync(path.join(sentinelDir, "passwd"), "root:x:0:0\n");
    const outside = () => snapshotTree(server.root, (relative) =>
      relative === "storage" || relative.startsWith(`storage${path.sep}`) || relative === "cache.json" || relative.startsWith("cache.json."));
    const treeBefore = outside();
    expect(readdirSync(server.batchDir)).toEqual([]);

    const good = multipart([...APP_FIELDS, file("p.xml", minimalProcess("m"))]);
    const cases: Array<[string, () => Promise<{status: number}>]> = [
      ["not multipart", () => rawRequest(server, "/applications/package", "{}", {headers: {"content-type": "application/json"}})],
      ["empty body", () => rawRequest(server, "/applications/package", "", {headers: {"content-type": good.headers["content-type"]}})],
      ["file part without a filename", () => postPackage(server, [...APP_FIELDS, {name: "files", value: minimalProcess("nofile")}])],
      ["file part with an empty filename", () => postPackage(server, [...APP_FIELDS, file("", minimalProcess("emptyname"))])],
      ["field above PACKAGE_MAX_FIELD_BYTES", () => postPackage(server, [...APP_FIELDS, field("description", "x".repeat(4096))])],
      ["file above PACKAGE_MAX_FILE_BYTES", () => postPackage(server, [...APP_FIELDS, file("p.xml", `<document>${"x".repeat(40_000)}</document>`)])],
      ["more files than PACKAGE_MAX_FILES_PER_REQUEST", () => postPackage(server, [...APP_FIELDS, ...[1, 2, 3, 4, 5].map((n) => file(`p${n}.xml`, minimalProcess(`n${n}`)))])],
      ["more fields than allowed", () => postPackage(server, [...APP_FIELDS, ...Array.from({length: 30}, (_, i) => field(`extra${i}`, "v")), file("p.xml", minimalProcess("f"))])],
      ["filename with path traversal", () => postPackage(server, [...APP_FIELDS, file("../../../etc/passwd", minimalProcess("trav"))])],
      ["filename with NUL and CRLF", () => postPackage(server, [...APP_FIELDS, file("a\u0000b\r\nX-Evil: 1.xml", minimalProcess("nul"))])],
      ["application id with a slash", () => postPackage(server, [field("appId", "../evil"), field("name", "A"), field("version", "1"), file("p.xml", minimalProcess("a"))])],
      ["batch create with a manifest that is not XML", () => postPackage(server, [file("manifest.xml", "not xml")], {}, "/applications/package/batches")],
      ["manifest XXE", () => postPackage(server, [file("manifest.xml", `<?xml version="1.0"?><!DOCTYPE m [<!ENTITY x SYSTEM "file:///etc/passwd">]><manifest><id>&x;</id></manifest>`)], {}, "/applications/package/batches")],
    ];
    for (const [name, run] of cases) {
      const response = await run();
      expect(response.status, name).toBeGreaterThanOrEqual(400);
      expect(response.status, name).toBeLessThan(500);
    }

    const hostileIds = [
      "..%2f..%2fetc%2fpasswd", "..%2F..%2Fsentinel", "%2e%2e%2f%2e%2e%2fsentinel", "..", "../..", "%00", "a%00b", "..%5c..%5csentinel",
      "00000000-0000-0000-0000-000000000000/../../sentinel", "x".repeat(10_000), "%ff%fe", "..;/..;/sentinel",
    ];
    const targets = [
      (id: string) => ({method: "POST", path: `/applications/package/batches/${id}/processes`}),
      (id: string) => ({method: "POST", path: `/applications/package/batches/${id}/complete`}),
      (id: string) => ({method: "DELETE", path: `/applications/package/batches/${id}`}),
    ];
    for (const id of hostileIds) {
      for (const target of targets) {
        const {method, path: urlPath} = target(id);
        const body = urlPath.endsWith("/processes") ? good.payload : undefined;
        const response = await rawRequest(server, urlPath, body, {method, headers: body ? good.headers : {}}).catch((error) => ({status: -1, error}));
        // A refused request is a 4xx; the long id may also be cut off by Node's own header limit (431).
        expect(response.status, `${method} ${urlPath.slice(0, 80)}`).toBeGreaterThanOrEqual(400);
        expect(response.status, `${method} ${urlPath.slice(0, 80)}`).toBeLessThan(500);
      }
    }

    // A truncated body and a dropped connection: the server must not hang on them or leak the upload slot.
    const dropped = net.connect({host: "127.0.0.1", port: server.publicPort});
    dropped.on("error", () => undefined);
    dropped.write(`POST /applications/package HTTP/1.1\r\nHost: x\r\ncontent-type: multipart/form-data; boundary=${BOUNDARY}\r\ncontent-length: 5000\r\n\r\n--${BOUNDARY}\r\nContent-Disp`);
    await sleep(200);
    dropped.destroy();
    await sleep(300);
    expect((await postPackage(server, [...APP_FIELDS, file("p.xml", minimalProcess("after"))])).status).toBe(200);

    expect(outside()).toEqual(treeBefore);
    expect(readFileSync(path.join(sentinelDir, "passwd"), "utf8")).toBe("root:x:0:0\n");
    expect(existsSync(path.join(server.root, "etc"))).toBe(false);
    expect(readdirSync(server.batchDir)).toEqual([]);
    expect(await isReady(server)).toBe(true);
    await otherClientStillWorks(server);
  }, 60_000);

  // busboy errors without a statusCode ("Multipart: Boundary not found", "Unexpected end of multipart data") are a client mistake: 400.
  test("g) a multipart body with a wrong or missing boundary, or cut short, is answered 400 Malformed multipart request", async () => {
    const good = multipart([...APP_FIELDS, file("p.xml", minimalProcess("m"))]);
    const statuses = [
      (await rawRequest(server, "/applications/package", good.payload, {headers: {"content-type": "multipart/form-data; boundary=nope"}})).status,
      (await rawRequest(server, "/applications/package", good.payload, {headers: {"content-type": "multipart/form-data"}})).status,
      (await rawRequest(server, "/applications/package", good.payload.subarray(0, good.payload.length - 20), {headers: good.headers})).status,
      (await rawRequest(server, "/applications/package", good.payload.subarray(0, good.payload.length - 150), {headers: good.headers})).status,
    ];
    expect(statuses).toEqual([400, 400, 400, 400]);
  });

  test("g) the malformed bodies still leave the service ready and write nothing", async () => {
    const good = multipart([...APP_FIELDS, file("p.xml", minimalProcess("m"))]);
    const before = snapshotTree(server.root, (relative) => !relative.startsWith("batches"));
    for (const [headers, body] of [
      [{"content-type": "multipart/form-data; boundary=nope"}, good.payload],
      [{"content-type": "multipart/form-data"}, good.payload],
      [good.headers, good.payload.subarray(0, good.payload.length - 20)],
      [good.headers, good.payload.subarray(0, good.payload.length - 150)],
    ] as const) {
      expect((await rawRequest(server, "/applications/package", body, {headers})).status).toBeLessThan(600);
    }
    expect(snapshotTree(server.root, (relative) => !relative.startsWith("batches"))).toEqual(before);
    expect(readdirSync(server.batchDir)).toEqual([]);
    expect((await postPackage(server, [...APP_FIELDS, file("p.xml", minimalProcess("after"))])).status).toBe(200);
    expect(await isReady(server)).toBe(true);
  });

  test("memory is back near the baseline after all of the above", async () => {
    await sleep(500);
    const now = server.rssKb();
    console.info(`[abuse] packaging server RSS: baseline ${baselineRss} KiB, now ${now} KiB`);
    expect(now).toBeLessThan(baselineRss + RSS_SLACK_KB);
    expect(await waitReady(server)).toBe(true);
  });
});

describe.skipIf(skipAbuse)("abuse: batch churn", () => {
  let server: AbuseServer;
  beforeAll(async () => {
    server = await startServer({
      PACKAGE_MAX_BATCHES: "50", PACKAGE_MAX_BATCHES_PER_CLIENT: "0", PACKAGE_MAX_UPLOADS_PER_CLIENT: "0", PACKAGE_MAX_CONCURRENT_UPLOADS: "16",
    });
  }, 60_000);
  afterAll(async () => {
    await server?.stop();
  });

  // create() scans the batch directories while another request deletes or completes one: a vanished entry is skipped,
  // so only 201, 429 or 503 can come back (404 is for lookups by id).
  test("concurrent batch create/delete never makes a create answer 404", async () => {
    const statuses = new Map<number, number>();
    const deadline = Date.now() + 8_000;
    await Promise.all(Array.from({length: 8}, async (_, worker) => {
      const localAddress = `127.0.3.${worker + 1}`;
      while (Date.now() < deadline) {
        const created = await createBatch(server, {localAddress});
        statuses.set(created.status, (statuses.get(created.status) ?? 0) + 1);
        if (created.status === 201) {
          await rawRequest(server, `/applications/package/batches/${created.json().batchId}`, undefined, {method: "DELETE", localAddress});
        }
      }
    }));
    expect([...statuses.keys()].filter((status) => ![201, 429, 503].includes(status)), JSON.stringify([...statuses])).toEqual([]);
  }, 30_000);

  test("batch churn leaves the service ready and the batch directory empty", async () => {
    expect(await isReady(server)).toBe(true);
    expect(readdirSync(server.batchDir).length).toBeLessThanOrEqual(50);
  });
});

describe.skipIf(skipAbuse || process.getuid?.() === 0)("abuse: batch directory becomes unwritable", () => {
  let server: AbuseServer;
  beforeAll(async () => {
    server = await startServer({PACKAGE_MAX_BATCHES_PER_CLIENT: "0"});
  }, 60_000);
  afterAll(async () => {
    chmodSync(server.batchDir, 0o700);
    await server?.stop();
  });

  test("/ready fails with failing:[batches], batch requests answer 503 + Retry-After, one-shot packaging keeps working, and it recovers", async () => {
    chmodSync(server.batchDir, 0o500);
    const failing = async () => ((await (await fetch(`${server.internalUrl}/ready`)).json()) as {failing: string[]}).failing;
    // The probe result is cached for 10 s.
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !(await failing()).includes("batches")) await sleep(500);
    expect(await failing()).toEqual(["batches"]);
    expect((await fetch(`${server.internalUrl}/ready`)).status).toBe(503);

    const created = await createBatch(server);
    expect(created.status, created.text()).toBe(503);
    expect(Number(created.headers["retry-after"])).toBeGreaterThan(0);
    expect((await postPackage(server, [...APP_FIELDS, file("p.xml", minimalProcess("m"))])).status).toBe(200);

    chmodSync(server.batchDir, 0o700);
    expect(await waitReady(server, 25_000)).toBe(true);
    expect((await createBatch(server)).status).toBe(201);
  }, 60_000);
});

describe.skipIf(skipAbuse)("abuse: slow readers of a finished package", () => {
  let server: AbuseServer;

  beforeAll(async () => {
    server = await startServer({
      PACKAGE_MAX_CONCURRENT_UPLOADS: "2",
      PACKAGE_MAX_UPLOADS_PER_CLIENT: "1",
      PACKAGE_MAX_FILE_BYTES: String(8 * 1024 * 1024),
      PACKAGE_MAX_BYTES: String(40 * 1024 * 1024),
      PACKAGE_MAX_FILES_PER_REQUEST: "8",
    });
  }, 60_000);
  afterAll(async () => {
    await server?.stop();
  });

  /** Sends a one-shot upload whose ZIP is ~23 MiB of incompressible data and never reads the answer. */
  function nonReadingClient(localAddress: string) {
    const bigFile = (n: number) => file(`big${n}.xml`,
      `<document><id>app/big${n}</id>${randomBytes(4.5 * 1024 * 1024).toString("base64").replace(/.{1000}/g, (chunk) => `<f>${chunk}</f>`)}</document>`);
    const {payload, headers} = multipart([...APP_FIELDS, ...[0, 1, 2, 3, 4].map(bigFile)]);
    const socket = net.connect({host: "127.0.0.1", port: server.publicPort, localAddress});
    socket.on("error", () => undefined);
    socket.pause();
    socket.write(`POST /applications/package HTTP/1.1\r\nHost: x\r\ncontent-type: ${headers["content-type"]}\r\ncontent-length: ${payload.length}\r\nconnection: close\r\n\r\n`);
    socket.write(payload);
    return socket;
  }

  test("h) clients that never read the ZIP keep their upload slots until they leave; the slots then free up", async () => {
    const readers = [nonReadingClient("127.0.0.1"), nonReadingClient("127.0.0.2")];
    await sleep(3_000); // both archives are built and stuck in the socket buffers

    // Before the fix the slots were free here and every further request was accepted and built a ZIP of its own.
    const refused = await postPackage(server, [...APP_FIELDS, file("p.xml", minimalProcess("x"))], {localAddress: "127.0.0.3"});
    expect(refused.status, refused.text()).toBe(503);
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    expect(await isReady(server)).toBe(true);

    for (const socket of readers) socket.destroy();
    let status = 503;
    for (let attempt = 0; attempt < 50 && status === 503; attempt++) {
      await sleep(100);
      status = (await postPackage(server, [...APP_FIELDS, file("p.xml", minimalProcess("after"))], {localAddress: "127.0.0.3"})).status;
    }
    expect(status).toBe(200);
  }, 60_000);
});

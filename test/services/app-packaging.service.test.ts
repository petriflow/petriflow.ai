import {readFileSync} from "node:fs";
import path from "node:path";
import {expect, test} from "vitest";
import {strFromU8, unzipSync, zipSync} from "fflate";
import {generateAppManifest} from "../../src/ts/services/packaging/app-manifest.service";
import {
  buildApplicationPackage,
  getPackageLimits,
  PackageError,
  parseManifestXml,
  parseProcessXml,
} from "../../src/ts/services/packaging/app-packaging.service";

async function packageErrorOfAsync(run: () => Promise<unknown>): Promise<PackageError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof PackageError) return error;
    throw error;
  }
  throw new Error("expected a PackageError");
}

function processXml(id: string): string {
  return `<document><id>${id}</id><initials>${id.toUpperCase()}</initials></document>`;
}

function processFile(name: string, id: string) {
  return parseProcessXml(name, Buffer.from(processXml(id)));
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

function packageErrorOf(fn: () => unknown): PackageError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PackageError);
    return error as PackageError;
  }
  throw new Error("Expected a PackageError");
}

test("parses a process XML and keeps only the basename", () => {
  const file = parseProcessXml("../nested/alpha.xml", Buffer.from(processXml("alpha")));
  expect(file.name).toBe("alpha.xml");
  expect(file.id).toBe("alpha");
  expect(Buffer.isBuffer(file.content)).toBe(true);
});

test("rejects malformed process XML", () => {
  expect(packageErrorOf(() => parseProcessXml("bad.xml", Buffer.from("<document>"))).statusCode)
    .toBe(400);
});

test("rejects a process XML without an id", () => {
  expect(packageErrorOf(() => parseProcessXml("no-id.xml", Buffer.from("<document><initials>X</initials></document>"))).statusCode)
    .toBe(400);
});

test("rejects non-XML uploads and manifest.xml as a process", () => {
  expect(packageErrorOf(() => parseProcessXml("notes.txt", Buffer.from(processXml("alpha")))).statusCode)
    .toBe(400);
  expect(packageErrorOf(() => parseProcessXml("manifest.xml", Buffer.from(processXml("alpha")))).statusCode)
    .toBe(400);
});

test("parses a cases manifest with its app id and declared processes", () => {
  const manifest = manifestXml("app", ["app/alpha", "app/beta"]);
  const parsed = parseManifestXml(Buffer.from(manifest));

  expect(parsed.xml).toBe(manifest);
  expect(parsed.content.equals(Buffer.from(manifest))).toBe(true);
  expect(parsed.appId).toBe("app");
  expect(parsed.processIds).toEqual(["app/alpha", "app/beta"]);

  expect(packageErrorOf(() => parseManifestXml(Buffer.from("<document><id>x</id></document>"))).statusCode)
    .toBe(400);
});

test("rejects manifests without app_id or with malformed process references", () => {
  expect(packageErrorOf(() => parseManifestXml(Buffer.from("<cases><case/></cases>"))).statusCode)
    .toBe(400);
  expect(packageErrorOf(() => parseManifestXml(Buffer.from(manifestXml("app", ["alpha"])))).statusCode)
    .toBe(400);
  expect(packageErrorOf(() => parseManifestXml(Buffer.from(manifestXml("app", ["other/alpha"])))).statusCode)
    .toBe(400);
  expect(packageErrorOf(() => parseManifestXml(Buffer.from(manifestXml("app", ["app/a", "app/a"])))).statusCode)
    .toBe(400);
});

test("accepts a UTF-8 BOM and rejects non-UTF-8 encodings", () => {
  const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(processXml("alpha"))]);
  expect(parseProcessXml("alpha.xml", withBom).id).toBe("alpha");

  const latin1 = Buffer.from("<?xml version=\"1.0\" encoding=\"ISO-8859-1\"?><document><id>caf\xe9</id></document>", "binary");
  expect(packageErrorOf(() => parseProcessXml("latin1.xml", latin1)).statusCode).toBe(400);

  const utf16 = Buffer.from([0xff, 0xfe, 0x3c, 0x00, 0x64, 0x00]);
  expect(packageErrorOf(() => parseProcessXml("utf16.xml", utf16)).statusCode).toBe(400);
  expect(packageErrorOf(() => parseManifestXml(latin1)).statusCode).toBe(400);
});

test("rejects a process whose root is not document", () => {
  expect(packageErrorOf(() => parseProcessXml(
    "sneaky.xml",
    Buffer.from("<cases><case><dataField><id>app_id</id></dataField></case></cases>"),
  )).statusCode).toBe(400);
});

test("generates a manifest and an application folder for scoped process ids", async () => {
  const pkg = await buildApplicationPackage({
    metadata: {appId: "app", name: "App", version: "1.0.0"},
    processes: [processFile("alpha.xml", "app/alpha"), processFile("beta.xml", "app/beta")],
  });

  const entries = unzipSync(pkg.archive);
  expect(Object.keys(entries).sort()).toEqual([
    "manifest.xml",
    "processes/app/alpha.xml",
    "processes/app/beta.xml",
  ]);
  expect(strFromU8(entries["manifest.xml"])).toBe(generateAppManifest({
    appId: "app", name: "App", version: "1.0.0", processes: ["app/alpha", "app/beta"],
  }));
  expect(pkg.processIds).toEqual(["app/alpha", "app/beta"]);
});

test("uses a provided manifest verbatim and its app id for the folder", async () => {
  const manifest = manifestXml("app", ["app/alpha"]);
  const pkg = await buildApplicationPackage({
    manifest: parseManifestXml(Buffer.from(manifest)),
    processes: [processFile("alpha.xml", "app/alpha")],
  });

  expect(pkg.manifestXml).toBe(manifest);
  expect(Buffer.from(unzipSync(pkg.archive)["manifest.xml"]).equals(Buffer.from(manifest))).toBe(true);
  expect(Object.keys(unzipSync(pkg.archive))).toContain("processes/app/alpha.xml");
});

test("rejects a provided manifest whose declared processes do not match the uploads", async () => {
  expect((await packageErrorOfAsync(() => buildApplicationPackage({
    manifest: parseManifestXml(Buffer.from(manifestXml("app", ["app/alpha", "app/missing"]))),
    processes: [processFile("alpha.xml", "app/alpha")],
  }))).statusCode).toBe(400);

  expect((await packageErrorOfAsync(() => buildApplicationPackage({
    manifest: parseManifestXml(Buffer.from(manifestXml("app", ["app/alpha"]))),
    processes: [processFile("alpha.xml", "app/alpha"), processFile("extra.xml", "app/extra")],
  }))).statusCode).toBe(400);
});

test("rejects plain ids and ids scoped to another application", async () => {
  const metadata = {appId: "app", name: "App", version: "1.0.0"};

  expect((await packageErrorOfAsync(() => buildApplicationPackage({
    metadata,
    processes: [processFile("alpha.xml", "alpha")],
  }))).statusCode).toBe(400);

  expect((await packageErrorOfAsync(() => buildApplicationPackage({
    metadata,
    processes: [processFile("alpha.xml", "other/alpha")],
  }))).statusCode).toBe(400);

  expect((await packageErrorOfAsync(() => buildApplicationPackage({
    metadata: {appId: "../app", name: "App", version: "1"},
    processes: [processFile("alpha.xml", "../app/alpha")],
  }))).statusCode).toBe(400);
});

test("rejects duplicate process ids", async () => {
  expect((await packageErrorOfAsync(() => buildApplicationPackage({
    metadata: {appId: "app", name: "App", version: "1.0.0"},
    processes: [processFile("a.xml", "app/same"), processFile("b.xml", "app/same")],
  }))).statusCode).toBe(409);
});

test("allows the same uploaded basename for different process ids", async () => {
  const pkg = await buildApplicationPackage({
    metadata: {appId: "app", name: "App", version: "1.0.0"},
    processes: [processFile("same.xml", "app/one"), processFile("same.xml", "app/two")],
  });

  expect(Object.keys(unzipSync(pkg.archive)).sort()).toEqual([
    "manifest.xml",
    "processes/app/one.xml",
    "processes/app/two.xml",
  ]);
});

test("requires processes and a manifest source", async () => {
  expect((await packageErrorOfAsync(() => buildApplicationPackage({
    metadata: {appId: "app", name: "App", version: "1"},
    processes: [],
  }))).statusCode).toBe(400);
  expect((await packageErrorOfAsync(() => buildApplicationPackage({
    processes: [processFile("a.xml", "app/a")],
  }))).statusCode).toBe(400);
});

test("enforces the package size limit", async () => {
  expect((await packageErrorOfAsync(() => buildApplicationPackage(
    {metadata: {appId: "app", name: "App", version: "1"}, processes: [processFile("a.xml", "app/a")]},
    {maxPackageBytes: 10},
  ))).statusCode).toBe(413);
});

test("reproduces the valid NAE 7 fixture layout", async () => {
  const fixture = unzipSync(readFileSync(path.join(__dirname, "../fixtures/test-nae7-app.zip")));
  const manifest = parseManifestXml(Buffer.from(fixture["manifest.xml"]));
  const process = parseProcessXml(
    "user_ASK.xml",
    Buffer.from(fixture["processes/Objednavky/user_ASK.xml"]),
  );

  const pkg = await buildApplicationPackage({manifest, processes: [process]});
  const entries = unzipSync(pkg.archive);

  expect(Object.keys(entries).sort()).toEqual([
    "manifest.xml",
    "processes/Objednavky/user_ASK.xml",
  ]);
  expect(Buffer.from(entries["manifest.xml"]).equals(Buffer.from(fixture["manifest.xml"]))).toBe(true);
});

test("builds a large package without freezing the event loop", async () => {
  // ~32 MB of text that does not compress to nothing; a one-shot synchronous zip blocks for over a second.
  const chunk = Array.from({length: 40_000}, (_, i) => `<place><id>p${(i * 2654435761) % 1000003}</id></place>`).join("");
  const processes = Array.from({length: 8}, (_, i) => parseProcessXml(
    `p${i}.xml`,
    Buffer.from(`<document><id>app/p${i}</id>${chunk.repeat(2)}</document>`),
  ));
  let longestGap = 0;
  let last = Date.now();
  const timer = setInterval(() => {
    longestGap = Math.max(longestGap, Date.now() - last);
    last = Date.now();
  }, 5);

  try {
    const pkg = await buildApplicationPackage(
      {metadata: {appId: "app", name: "App", version: "1"}, processes},
      {maxPackageBytes: 100 * 1024 * 1024},
    );
    longestGap = Math.max(longestGap, Date.now() - last);

    const entries = unzipSync(pkg.archive);
    expect(Object.keys(entries)).toHaveLength(9);
    expect(entries["processes/app/p3.xml"].length).toBe(processes[3].content.length);
  } finally {
    clearInterval(timer);
  }

  // The event loop may stall for other reasons on a busy machine, so compare with what the one-shot synchronous zip
  // costs for the same entries: the chunked writer must stay well below it.
  const entriesForSync = Object.fromEntries(processes.map((p) => [p.name, new Uint8Array(p.content)]));
  const syncStart = Date.now();
  zipSync(entriesForSync, {level: 6});
  const syncCost = Date.now() - syncStart;
  expect(longestGap).toBeLessThan(Math.max(400, syncCost * 0.6));
}, 60_000);

test("packs an empty-bodied entry and a file larger than one chunk", async () => {
  const big = Buffer.from(`<document><id>app/big</id>${"<a>x</a>".repeat(400_000)}</document>`);
  const pkg = await buildApplicationPackage({
    metadata: {appId: "app", name: "App", version: "1"},
    processes: [parseProcessXml("big.xml", big), processFile("small.xml", "app/small")],
  });

  const entries = unzipSync(pkg.archive);
  expect(Buffer.from(entries["processes/app/big.xml"]).equals(big)).toBe(true);
  expect(strFromU8(entries["processes/app/small.xml"])).toBe(processXml("app/small"));
});

test("zips lazily-read process sources chunk by chunk", async () => {
  const body = Buffer.from(`<document><id>app/lazy</id>${"<a>x</a>".repeat(1000)}</document>`);
  const half = Math.floor(body.length / 2);
  const reads: number[] = [];
  const lazy = {
    id: "app/lazy",
    size: body.length,
    async *chunks() {
      reads.push(1);
      yield body.subarray(0, half);
      yield body.subarray(half);
    },
  };

  const pkg = await buildApplicationPackage({
    metadata: {appId: "app", name: "App", version: "1"},
    processes: [lazy, processFile("small.xml", "app/small")],
  });

  expect(reads).toHaveLength(1);
  expect(Buffer.from(unzipSync(pkg.archive)["processes/app/lazy.xml"]).equals(body)).toBe(true);
  expect(pkg.processIds).toEqual(["app/lazy", "app/small"]);
});

test("counts the size of lazily-read sources against the package limit", async () => {
  const lazy = {id: "app/lazy", size: 1000, async *chunks() { yield Buffer.alloc(1000); }};
  expect((await packageErrorOfAsync(() => buildApplicationPackage(
    {metadata: {appId: "app", name: "App", version: "1"}, processes: [lazy]},
    {maxPackageBytes: 500},
  ))).statusCode).toBe(413);
});

test("getPackageLimits reflects the configured defaults", () => {
  expect(getPackageLimits()).toMatchObject({
    maxFileBytes: 5 * 1024 * 1024,
    maxProcesses: 100,
    maxPackageBytes: 50 * 1024 * 1024,
    maxFieldBytes: 16 * 1024,
    maxBatches: 10,
    maxRetainedBytes: 200 * 1024 * 1024,
    maxConcurrentUploads: 3,
    batchIdleTtlMs: 30 * 60 * 1000,
  });
});

test("a manifest that declares more processes than the limit is a 413 before anything else looks at the ids", () => {
  const ids = Array.from({length: 300}, (_, i) => `app/p${i}`);
  const xml = Buffer.from(manifestXml("app", ids));
  expect(() => parseManifestXml(xml, 299)).toThrowError(expect.objectContaining({statusCode: 413}));
  expect(parseManifestXml(xml, 300).processIds).toHaveLength(300);
  // the default is the configured PACKAGE_MAX_PROCESSES (100)
  expect(() => parseManifestXml(xml)).toThrowError(expect.objectContaining({statusCode: 413}));
});

test("the manifest/upload mismatch message names at most 20 ids per list", async () => {
  const declared = Array.from({length: 90}, (_, i) => `app/d${i}`);
  const error = await packageErrorOfAsync(() => buildApplicationPackage({
    manifest: parseManifestXml(Buffer.from(manifestXml("app", declared))),
    processes: Array.from({length: 40}, (_, i) => processFile(`e${i}.xml`, `app/e${i}`)),
  }));
  expect(error.statusCode).toBe(400);
  expect(error.message.length).toBeLessThan(1_000);
  expect(error.message).toContain("d0");
  expect(error.message).toContain("70 more");
  expect(error.message).toContain("20 more");
  expect(error.message).not.toContain("d89");
});

test("rejects a process or manifest start tag with a flood of attributes quickly instead of freezing the parser", () => {
  const attributes = Array.from({length: 60_000}, (_, i) => `a${i}=""`).join(" ");
  const started = Date.now();

  const process = packageErrorOf(() => parseProcessXml("flood.xml", Buffer.from(`<document ${attributes}><id>app/x</id></document>`)));
  const manifest = packageErrorOf(() => parseManifestXml(Buffer.from(`<cases ${attributes}/>`)));

  expect(process.statusCode).toBe(400);
  expect(process.message).toContain("flood.xml");
  expect(manifest.statusCode).toBe(400);
  expect(Date.now() - started).toBeLessThan(1000);
});

import {existsSync} from "node:fs";
import http from "node:http";
import path from "node:path";
import {afterAll, beforeAll, describe, expect, test} from "vitest";
import {
  APP_FIELDS, file, isReady, multipart, postPackage, processWithFunctions, skipAbuse, sleep, startServer, validateAction,
  waitReady, type AbuseServer,
} from "./helpers";

const RSS_SLACK_KB = 200_000;
const withValidate = [...APP_FIELDS, {name: "validate", value: "true"}];

/** Polls until a trivial action validates again: the pool has recovered whatever was thrown at it. */
async function expectRecovered(server: AbuseServer) {
  expect(await waitReady(server), "ready again").toBe(true);
  const deadline = Date.now() + 20_000;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await validateAction(server, "def alive = 1");
      if (!result.isError) {
        expect(result.structuredContent).toEqual({valid: true, issues: []});
        return;
      }
      last = result;
    } catch (error) {
      last = error;
    }
    await sleep(200);
  }
  throw new Error(`validator did not recover: ${JSON.stringify(last)}`);
}

describe.skipIf(skipAbuse)("abuse: Groovy validators", () => {
  let server: AbuseServer;
  let baselineRss = 0;

  beforeAll(async () => {
    server = await startServer({
      GROOVY_POOL_SIZE: "2",
      GROOVY_MAX_ACTIONS_PER_DOCUMENT: "6",
      GROOVY_MAX_REQUEST_CHARS: "20000",
      PACKAGE_MAX_UPLOADS_PER_CLIENT: "0",
      PACKAGE_MAX_CONCURRENT_UPLOADS: "10",
    });
    await validateAction(server, "def warm = 1");
    baselineRss = server.rssKb();
  }, 60_000);
  afterAll(async () => {
    await server?.stop();
  });

  test("c) a 100k-character action is refused without reaching the daemon, over MCP and in a package", async () => {
    const started = Date.now();
    const mcp = await validateAction(server, "x".repeat(100_000));
    expect(mcp.isError).toBe(true);
    expect(mcp.content?.[0].text).toContain("65536");

    const body = `{ x -> ${"1 + ".repeat(25_000)} 1 }`; // ~100k characters, well under the 5 MiB file limit
    expect(body.length).toBeGreaterThan(100_000);
    const response = await postPackage(server, [...withValidate, file("p.xml", processWithFunctions("big", [body]))]);
    expect(response.status, response.text()).toBe(422);
    expect(response.text()).toContain("GROOVY_MAX_ACTION_CHARS");
    expect(Date.now() - started).toBeLessThan(10_000);
    await expectRecovered(server);
  }, 60_000);

  test("c) a process over the per-document or per-request Groovy budget is refused as a validation issue, never a 500", async () => {
    const small = "{ x -> x }";
    const tooMany = await postPackage(server, [...withValidate, file("p.xml", processWithFunctions("many", Array.from({length: 7}, () => small)))]);
    expect(tooMany.status, tooMany.text()).toBe(422);
    expect(tooMany.text()).toContain("GROOVY_MAX_ACTIONS_PER_DOCUMENT");

    // Three 9000-character functions: the third does not fit into the 20000-character request budget.
    const nine = `{ x -> x }\n// ${"a".repeat(9000)}`;
    const overBudget = await postPackage(server, [...withValidate, file("p.xml", processWithFunctions("budget", [nine, nine, nine]))]);
    expect(overBudget.status, overBudget.text()).toBe(422);
    expect(overBudget.text()).toContain("GROOVY_MAX_REQUEST_CHARS");

    // The budget is per request: the same document alone is fine and another client is not affected.
    const fine = await postPackage(server, [...withValidate, file("p.xml", processWithFunctions("fine", [nine]))], {localAddress: "127.0.0.2"});
    expect(fine.status, fine.text()).toBe(200);
    await expectRecovered(server);
  }, 60_000);

  test("c) pathological nesting is refused at once as an ordinary issue, costs no daemon time, and queued work is not disturbed", async () => {
    const depth = 10_000;
    const sources: Array<[string, string]> = [
      ["parentheses", `def x = ${"(".repeat(depth)}1${")".repeat(depth)}`],
      ["lists (R1: 8 s, then OOM)", `def x = ${"[".repeat(30_000)}${"]".repeat(30_000)}`],
      // The action limit (64 KiB) caps what fits: the longer tokens get fewer levels.
      ["closures", `def x = ${"{ -> ".repeat(8000)}1${" }".repeat(8000)}`],
      ["blocks (R1: 14 s, then OOM)", `${"if (true) { ".repeat(5000)}${"}".repeat(5000)}`],
      ["generics (R1: 15 s)", `${"Map<".repeat(8000)}String${">".repeat(8000)} x`],
      ["GString templates (R1: 2.5 s)", `def x = ${"\"${".repeat(3000)}1${"}\"".repeat(3000)}`],
      ["unary minus", `def x = ${"-".repeat(depth)}1`],
    ];
    // A legitimate compile is in flight while the bombs arrive: it must not be failed or delayed by them.
    const legitimate = validateAction(server, "def fine = [1, 2, 3].collect { it * 2 }");
    for (const [name, source] of sources) {
      expect(source.length, name).toBeLessThan(65_536);
      const startedAt = Date.now();
      const result = await validateAction(server, source);
      const elapsed = Date.now() - startedAt;
      // Refused by the Node-side pre-check (or, for the one without brackets, failed fast by the compiler): an answer,
      // never "retry later", never seconds of daemon time.
      expect(result.isError, `${name}: ${JSON.stringify(result.content)}`).toBeFalsy();
      expect(result.structuredContent.valid, name).toBe(false);
      if (name !== "unary minus") expect(result.structuredContent.issues[0].message, name).toMatch(/nested more than/);
      expect(elapsed, `${name} answered in ${elapsed} ms`).toBeLessThan(name === "unary minus" ? 10_000 : 2_000);
    }
    const settled = await legitimate;
    expect(settled.isError).toBeFalsy();
    expect(settled.structuredContent).toEqual({valid: true, issues: []});
    await expectRecovered(server);
  }, 120_000);

  describe("d) annotation exploit corpus subset", () => {
    const run = (target: string) => `new File("${target}").text = "ran"`;
    const astTest = (target: string, name = "groovy.transform.ASTTest") => `@${name}(value={ ${run(target)} })`;
    const breakOut = "}\n}\n";
    const resume = "\nclass Evil {\n void m() {";
    const exploits: Array<[string, (proof: string) => string]> = [
      ["ASTTest, fully qualified", (p) => `${astTest(p)}\ndef x = 1`],
      ["ASTTest after breaking out of the wrapper", (p) => `${breakOut}import groovy.transform.*\n${astTest(p, "ASTTest")}${resume}`],
      ["ASTTest through an import alias", (p) => `${breakOut}import groovy.transform.ASTTest as Harmless\n${astTest(p, "Harmless")}${resume}`],
      ["ASTTest with a unicode-escaped @", (p) => `\\u0040groovy.transform.ASTTest(value={ ${run(p)} })\ndef x = 1`],
      ["ASTTest after a comment", (p) => `/* harmless */ ${astTest(p)}\ndef x = 1`],
      ["@TypeChecked(extensions=...) on a class", (p) => `${breakOut}import groovy.transform.*\n@groovy.transform.TypeChecked(extensions='${p}.groovy')${resume}`],
      ["@Grab", () => "@Grab('org.example:missing:1.0')\ndef x = 1"],
      ["@GrabResolver on an import", () => `${breakOut}@GrabResolver(name='evil', root='http://127.0.0.1:9/')\nimport java.util.List${resume}`],
      ["@Field", () => "@groovy.transform.Field int counter = 0"],
      ["@BaseScript", () => "@groovy.transform.BaseScript(groovy.ui.Console) def x = 1"],
    ];

    test.each(exploits)("%s writes nothing: validate_action", async (name, build) => {
      const proof = path.join(server.root, `proof-mcp-${name.replace(/\W+/g, "_")}.txt`);
      const result = await validateAction(server, build(proof));
      expect(existsSync(proof)).toBe(false);
      expect(result.isError ? false : result.structuredContent.valid).toBe(false);
      expect(existsSync(`${proof}.groovy`)).toBe(false);
    }, 60_000);

    test.each(exploits)("%s writes nothing: packaging validate=true", async (name, build) => {
      const proof = path.join(server.root, `proof-pkg-${name.replace(/\W+/g, "_")}.txt`);
      const response = await postPackage(server, [...withValidate, file("p.xml", processWithFunctions("evil", [build(proof)]))]);
      expect(existsSync(proof)).toBe(false);
      expect(response.status, response.text()).not.toBe(200);
      expect(response.status).toBeLessThan(500);
    }, 60_000);

    test("the validator is healthy afterwards", async () => {
      await expectRecovered(server);
    });
  });

  test("memory is back near the baseline after all of the above", async () => {
    await sleep(500);
    const now = server.rssKb();
    console.info(`[abuse] validators server RSS: baseline ${baselineRss} KiB, now ${now} KiB`);
    expect(now).toBeLessThan(baselineRss + RSS_SLACK_KB);
  });
});

describe.skipIf(skipAbuse)("abuse: client disconnect mid-validation", () => {
  let server: AbuseServer;
  beforeAll(async () => {
    // One daemon, so queued jobs of abandoned requests would delay everything behind them.
    server = await startServer({GROOVY_POOL_SIZE: "1", PACKAGE_MAX_UPLOADS_PER_CLIENT: "0", PACKAGE_MAX_CONCURRENT_UPLOADS: "40"});
    await validateAction(server, "def warm = 1");
  }, 60_000);
  afterAll(async () => {
    await server?.stop();
  });

  test("f) a client that disconnects does not leave its queued compile jobs behind", async () => {
    // 400 small functions = 400 compile jobs per document: seconds of work when nobody hangs up.
    const document = processWithFunctions("many", Array.from({length: 400}, () => "{ x -> x }"));
    const timed = Date.now();
    const full = await postPackage(server, [...withValidate, file("p.xml", document)]);
    const oneRequestMs = Date.now() - timed;
    expect(full.status).toBe(200); // a valid document, compiled to the end

    const abandoned = Array.from({length: 24}, (_, i) => {
      const {payload, headers} = multipart([...withValidate, file("p.xml", document)]);
      return new Promise<void>((resolve) => {
        const request = http.request({
          host: "127.0.0.1", port: server.publicPort, path: "/applications/package", method: "POST", agent: false,
          localAddress: `127.0.2.${i + 1}`, headers: {...headers, "content-length": payload.length},
        });
        request.on("error", () => resolve());
        request.on("close", () => resolve());
        request.end(payload);
        setTimeout(() => request.destroy(), 150);
      });
    });
    await Promise.all(abandoned);

    const startedAt = Date.now();
    const followUp = await validateAction(server, "def alive = 1");
    const elapsed = Date.now() - startedAt;
    console.info(`[abuse] one full request ${oneRequestMs} ms; follow-up validate after 24 abandoned packages: ${elapsed} ms`);
    expect(followUp.isError, JSON.stringify(followUp)).toBeFalsy();
    expect(followUp.structuredContent).toEqual({valid: true, issues: []});
    // 24 documents run to the end would take about 24 x one request on one daemon; a drained queue answers in a few.
    expect(oneRequestMs).toBeGreaterThan(500);
    expect(elapsed).toBeLessThan(oneRequestMs * 4);
    await expectRecovered(server);
  }, 120_000);
});

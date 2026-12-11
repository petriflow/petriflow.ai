import {afterEach, expect, test} from "vitest";
import type {FastifyInstance} from "fastify";
import {buildPublicApp} from "../../src/ts/http/public-server";
import {VALID_REQUEST_ID} from "../../src/ts/http/request-id";
import {createLogger} from "../../src/ts/services/core/logger.service";
import {LogCapture} from "../logging/capture";
import {hijackingMcpHandler, testConfig} from "./helpers";

const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

function build(level: string) {
  const out = new LogCapture();
  const app = buildPublicApp({config: testConfig(), mcpHandler: hijackingMcpHandler, logger: createLogger({destination: out, level})});
  apps.push(app);
  return {app, out};
}

test("scanner 404s (no route matched) are debug lines: invisible at info, still there at debug", async () => {
  const quiet = build("info");
  for (const url of ["/wp-login.php", "/.env", "/nope/a", "/nope/b"]) await quiet.app.inject({url});
  expect(quiet.out.events("http.request")).toEqual([]);

  const verbose = build("debug");
  await verbose.app.inject({url: "/wp-login.php"});
  expect(verbose.out.events("http.request")).toMatchObject([{level: "debug", status: 404, route: "unmatched"}]);
});

test("a 404 from a matched route stays a warn line, and unmatched 5xx would stay errors", async () => {
  const {app, out} = build("info");
  await app.inject({method: "DELETE", url: "/applications/package/batches/00000000-0000-0000-0000-000000000000"});
  expect(out.events("http.request")).toMatchObject([{level: "warn", status: 404, route: "/applications/package/batches/:batchId"}]);
});

test("VALID_REQUEST_ID is the one request-id pattern, exported for reuse", () => {
  expect(VALID_REQUEST_ID.test("abc-123_X.y")).toBe(true);
  expect(VALID_REQUEST_ID.test("a".repeat(128))).toBe(true);
  for (const bad of ["", "a".repeat(129), "a b", "a\r\nb", "a/b", "é"]) expect(VALID_REQUEST_ID.test(bad), bad).toBe(false);
});

import {readFileSync} from "node:fs";
import path from "node:path";
import {expect, test} from "vitest";
import {createLogger} from "../../src/ts/services/core/logger.service";
import {paths} from "../../src/ts/services/core/paths";
import {LogCapture} from "./capture";

const version = JSON.parse(readFileSync(path.join(paths.appRoot, "package.json"), "utf8")).version;

test("a log line has a text level, an ISO time and the service identity", () => {
  const out = new LogCapture();
  createLogger({destination: out, level: "info", deployEnv: "staging", hostname: "pod-7"}).info({event: "x.y"}, "hello");
  const [line] = out.lines;
  expect(line).toMatchObject({
    level: "info",
    msg: "hello",
    event: "x.y",
    "service.name": "petriflow-mcp",
    "service.version": version,
    "deployment.environment": "staging",
    "host.name": "pod-7",
    pid: process.pid,
  });
  expect(new Date(line.time).toISOString()).toBe(line.time);
});

test("deployment.environment and host.name are omitted when unknown", () => {
  const out = new LogCapture();
  createLogger({destination: out, level: "info", hostname: ""}).info("x");
  expect(out.lines[0]).not.toHaveProperty("deployment.environment");
  expect(out.lines[0]).not.toHaveProperty("host.name");
});

test("the level comes from the options", () => {
  const out = new LogCapture();
  const log = createLogger({destination: out, level: "warn"});
  log.info("hidden");
  log.warn("shown");
  expect(out.lines.map((line) => line.msg)).toEqual(["shown"]);
});

test.each([
  ["req.headers.authorization", {req: {headers: {authorization: "Bearer SECRET"}}}],
  ["req.headers.cookie", {req: {headers: {cookie: "sid=SECRET"}}}],
  ["req.headers['x-api-key']", {req: {headers: {"x-api-key": "SECRET"}}}],
  ["res.headers['set-cookie']", {res: {headers: {"set-cookie": "sid=SECRET"}}}],
  ["headers.authorization", {headers: {authorization: "Bearer SECRET"}}],
  ["headers.cookie", {headers: {cookie: "sid=SECRET"}}],
  ["headers['x-api-key']", {headers: {"x-api-key": "SECRET"}}],
  ["headers['set-cookie']", {headers: {"set-cookie": "sid=SECRET"}}],
  // @fastify/multipart traces its busboy options, which carry the request headers.
  ["busboyOptions.headers.authorization", {busboyOptions: {headers: {authorization: "Bearer SECRET"}}}],
  ["busboyOptions.headers.cookie", {busboyOptions: {headers: {cookie: "sid=SECRET"}}}],
  ["busboyOptions.headers['x-api-key']", {busboyOptions: {limits: {}, headers: {"x-api-key": "SECRET"}}}],
])("credentials are redacted (%s)", (_name, payload) => {
  const out = new LogCapture();
  createLogger({destination: out, level: "info"}).info(payload, "x");
  expect(out.raw.join("\n")).not.toContain("SECRET");
});

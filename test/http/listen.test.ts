import {afterEach, expect, test} from "vitest";
import type {FastifyInstance} from "fastify";
import {listenQuietly} from "../../src/ts/http/listen";
import {buildPublicApp} from "../../src/ts/http/public-server";
import {createLogger} from "../../src/ts/services/core/logger.service";
import {LogCapture} from "../logging/capture";
import {hijackingMcpHandler, testConfig} from "./helpers";

const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

function build() {
  const out = new LogCapture();
  const app = buildPublicApp({config: testConfig(), mcpHandler: hijackingMcpHandler, logger: createLogger({destination: out, level: "info"})});
  apps.push(app);
  return {app, out};
}

test("Fastify's own listen announces every interface in unstructured lines (why listenQuietly exists)", async () => {
  const {app, out} = build();
  await app.listen({port: 0, host: "127.0.0.1"});
  expect(out.lines.filter((line) => !line.event).length).toBeGreaterThan(0);
});

test("listenQuietly listens, returns the address, and writes no line without an event", async () => {
  const {app, out} = build();
  const address = await listenQuietly(app, {port: 0, host: "127.0.0.1"});
  expect(address).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect((await fetch(`${address}/`)).status).toBe(200);
  expect(out.lines.filter((line) => !line.event)).toEqual([]);
  // The logger is restored: later info lines of the app still come out.
  app.log.info({event: "after.listen"}, "x");
  expect(out.events("after.listen")).toHaveLength(1);
});

test("listenQuietly rejects like listen when the port is taken, and restores the logger", async () => {
  const first = build();
  const address = await listenQuietly(first.app, {port: 0, host: "127.0.0.1"});
  const second = build();
  await expect(listenQuietly(second.app, {port: Number(new URL(address).port), host: "127.0.0.1"})).rejects.toMatchObject({code: "EADDRINUSE"});
  second.app.log.info({event: "after.failure"}, "x");
  expect(second.out.events("after.failure")).toHaveLength(1);
});

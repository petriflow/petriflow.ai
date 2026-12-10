import Fastify from "fastify";
import {expect, test} from "vitest";
import {genReqId, registerRequestId} from "../../src/ts/http/request-id";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const req = (value?: string | string[]) => ({headers: {"x-request-id": value}}) as never;

test("keeps a well-formed incoming request id", () => {
  expect(genReqId(req("abc-123_DEF.4"))).toBe("abc-123_DEF.4");
  expect(genReqId(req("a".repeat(128)))).toBe("a".repeat(128));
});

test.each([
  ["missing", undefined],
  ["too long", "a".repeat(129)],
  ["CRLF injection", "abc\r\nSet-Cookie: x=1"],
  ["space", "a b"],
  ["non-ascii", "řetězec"],
  ["empty", ""],
  ["duplicated header", ["a", "b"]],
])("replaces a hostile or missing request id (%s)", (_name, value) => {
  expect(genReqId(req(value as string | undefined))).toMatch(UUID);
});

test("every response carries X-Request-Id, including 404s", async () => {
  const app = Fastify({logger: false, genReqId, requestIdHeader: false});
  registerRequestId(app);
  app.get("/x", async () => ({}));
  const ok = await app.inject({url: "/x", headers: {"x-request-id": "mine-1"}});
  expect(ok.headers["x-request-id"]).toBe("mine-1");
  const missing = await app.inject({url: "/nope"});
  expect(missing.statusCode).toBe(404);
  expect(missing.headers["x-request-id"]).toMatch(UUID);
  await app.close();
});

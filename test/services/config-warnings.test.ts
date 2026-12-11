import {expect, test} from "vitest";
import {configWarnings} from "../../src/ts/services/core/config-warnings";
import {loadConfig} from "../../src/ts/services/core/config.service";

const events = (env: NodeJS.ProcessEnv) => configWarnings(loadConfig(env)).map((warning) => warning.event);

test("warns when per-client quotas are on but the client IP cannot be told (TRUST_PROXY=false on a non-loopback bind)", () => {
  expect(events({HOST: "0.0.0.0"})).toContain("config.trust_proxy_off");
  expect(events({HOST: "10.1.2.3", TRUST_PROXY: "false"})).toContain("config.trust_proxy_off");
});

test("stays quiet on loopback, with trusted proxies, or with the per-client quotas off", () => {
  expect(events({})).not.toContain("config.trust_proxy_off");
  expect(events({HOST: "127.0.0.1"})).not.toContain("config.trust_proxy_off");
  expect(events({HOST: "::1"})).not.toContain("config.trust_proxy_off");
  expect(events({HOST: "localhost"})).not.toContain("config.trust_proxy_off");
  expect(events({HOST: "0.0.0.0", TRUST_PROXY: "1"})).not.toContain("config.trust_proxy_off");
  expect(events({HOST: "0.0.0.0", TRUST_PROXY: "true"})).not.toContain("config.trust_proxy_off");
  expect(events({HOST: "0.0.0.0", PACKAGE_MAX_BATCHES_PER_CLIENT: "0", PACKAGE_MAX_UPLOADS_PER_CLIENT: "0"})).not.toContain("config.trust_proxy_off");
});

test("warns when the public request timeout is switched off", () => {
  expect(events({HTTP_REQUEST_TIMEOUT_MS: "0"})).toContain("config.public_request_timeout_off");
  expect(events({})).not.toContain("config.public_request_timeout_off");
});

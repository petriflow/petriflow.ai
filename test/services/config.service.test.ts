import os from "node:os";
import path from "node:path";
import {expect, test, vi} from "vitest";
import {loadConfig} from "../../src/ts/services/core/config.service";

const MiB = 1024 * 1024;

test("every variable has the documented default", () => {
  const config = loadConfig({});
  expect({...config, paths: undefined}).toEqual({
    mode: "LOCAL",
    deployEnv: undefined,
    http: {
      port: 3000,
      host: "127.0.0.1",
      internalPort: 9090,
      internalHost: "127.0.0.1",
      trustProxy: false,
      connectionTimeoutMs: 0,
      headersTimeoutMs: 10_000,
      requestTimeoutMs: 300_000,
      keepAliveTimeoutMs: 75_000,
      maxRequestsPerSocket: 0,
      corsPackagingOrigins: [],
    },
    shutdown: {delayMs: 5_000, graceMs: 25_000},
    packaging: {
      maxFileBytes: 5 * MiB,
      maxFilesPerRequest: 100,
      maxFieldBytes: 16 * 1024,
      maxProcesses: 100,
      maxPackageBytes: 50 * MiB,
      maxBatches: 10,
      maxRetainedBytes: 200 * MiB,
      maxConcurrentUploads: 3,
      batchIdleTtlMs: 30 * 60_000,
      batchMaxLifetimeMs: 2 * 60 * 60_000,
      maxBatchesPerClient: 3,
      maxUploadsPerClient: 2,
      requestTimeoutMs: 300_000,
      responseTimeoutMs: 120_000,
      batchStore: "filesystem",
      batchDir: path.join(config.paths.storageDir, "batches"),
    },
    valkey: {
      addresses: [],
      mode: "standalone",
      tls: false,
      username: undefined,
      password: undefined,
      keyPrefix: "petriflow",
      requestTimeoutMs: 500,
      payloadTimeoutMs: 15_000,
    },
    groovy: {
      poolSize: 2,
      jobTimeoutMs: 10_000,
      maxQueue: 100,
      maxActionChars: 65_536,
      maxRequestChars: MiB,
      maxActionsPerDocument: 500,
      javaOpts: undefined,
    },
    admin: {token: undefined, instanceId: expect.stringMatching(/^[A-Za-z0-9._-]{1,128}$/), pollIntervalMs: 5_000, heartbeatIntervalMs: 10_000},
    log: {level: "info"},
    paths: undefined,
  });
  expect(config.paths.storageDir).toMatch(/storage$/);
});

test("ADMIN_TOKEN is optional, needs at least 32 characters and blank means unset", () => {
  expect(loadConfig({}).admin.token).toBeUndefined();
  expect(loadConfig({ADMIN_TOKEN: "  "}).admin.token).toBeUndefined();
  expect(loadConfig({ADMIN_TOKEN: "a".repeat(32)}).admin.token).toBe("a".repeat(32));
  expect(() => loadConfig({ADMIN_TOKEN: "a".repeat(31)}))
    .toThrow("Invalid configuration:\n - ADMIN_TOKEN must be at least 32 characters");
});

test("ADMIN_TOKEN must be printable ASCII without spaces, or it could never be sent as a bearer token", () => {
  expect(() => loadConfig({ADMIN_TOKEN: `${"a".repeat(20)} ${"b".repeat(20)}`})).toThrow("ADMIN_TOKEN must contain only printable ASCII");
  expect(() => loadConfig({ADMIN_TOKEN: `${"a".repeat(40)}é`})).toThrow("ADMIN_TOKEN must contain only printable ASCII");
  expect(loadConfig({ADMIN_TOKEN: "Aa0!~-_.=+/".repeat(4)}).admin.token).toHaveLength(44);
});

test("summarizeConfig never prints the admin token, only whether it is set", async () => {
  const {summarizeConfig} = await import("../../src/ts/services/core/config.service");
  const token = "SECRETTOKEN".padEnd(40, "x");
  const text = JSON.stringify(summarizeConfig(loadConfig({ADMIN_TOKEN: token})));
  expect(text).not.toContain(token);
  expect(text).not.toContain('"token"');
  expect(summarizeConfig(loadConfig({ADMIN_TOKEN: token})).admin).toMatchObject({tokenConfigured: true, pollIntervalMs: 5_000, heartbeatIntervalMs: 10_000});
  expect(summarizeConfig(loadConfig({})).admin).toMatchObject({tokenConfigured: false, pollIntervalMs: 5_000, heartbeatIntervalMs: 10_000});
});

test("overrides are read, trimmed and typed", () => {
  const config = loadConfig({
    PETRIFLOW_MODE: " remote ",
    PORT: "8080",
    HOST: "0.0.0.0",
    INTERNAL_PORT: "9191",
    SHUTDOWN_DELAY_MS: "1000",
    SHUTDOWN_GRACE_MS: "2000",
    PACKAGE_MAX_FILE_BYTES: "1024",
    PACKAGE_MAX_BATCHES: " 7 ",
    PACKAGE_BATCH_DIR: "/data/batches",
    PACKAGE_BATCH_STORE: "memory",
    GROOVY_POOL_SIZE: "4",
    GROOVY_JAVA_OPTS: "-Xmx64m -Dfoo=bar",
    LOG_LEVEL: "debug",
    DEPLOY_ENV: "staging",
    HTTP_KEEP_ALIVE_TIMEOUT_MS: "90000",
    MAX_REQUESTS_PER_SOCKET: "1000",
    VALKEY_USERNAME: "u",
    VALKEY_PASSWORD: "secret",
    VALKEY_TLS: "true",
    VALKEY_KEY_PREFIX: "pf",
    VALKEY_REQUEST_TIMEOUT_MS: "250",
  });
  expect(config.mode).toBe("REMOTE");
  expect(config.http).toMatchObject({port: 8080, host: "0.0.0.0", internalPort: 9191, internalHost: "0.0.0.0", keepAliveTimeoutMs: 90_000, maxRequestsPerSocket: 1000});
  expect(config.shutdown).toEqual({delayMs: 1000, graceMs: 2000});
  expect(config.packaging).toMatchObject({maxFileBytes: 1024, maxBatches: 7, batchDir: "/data/batches", batchStore: "memory"});
  expect(config.groovy).toMatchObject({poolSize: 4, javaOpts: "-Xmx64m -Dfoo=bar"});
  expect(config.log.level).toBe("debug");
  expect(config.deployEnv).toBe("staging");
  expect(config.valkey).toMatchObject({username: "u", password: "secret", tls: true, keyPrefix: "pf", requestTimeoutMs: 250});
});

test("blank values fall back to the default", () => {
  const config = loadConfig({PORT: "", HOST: "  ", PACKAGE_MAX_BATCHES: " ", VALKEY_ADDRESSES: "", GROOVY_JAVA_OPTS: ""});
  expect(config.http.port).toBe(3000);
  expect(config.http.host).toBe("127.0.0.1");
  expect(config.packaging.maxBatches).toBe(10);
  expect(config.valkey.addresses).toEqual([]);
  expect(config.groovy.javaOpts).toBeUndefined();
});

test("INTERNAL_HOST follows HOST unless set", () => {
  expect(loadConfig({HOST: "0.0.0.0"}).http.internalHost).toBe("0.0.0.0");
  expect(loadConfig({HOST: "0.0.0.0", INTERNAL_HOST: "127.0.0.1"}).http.internalHost).toBe("127.0.0.1");
});

test("the HTTP request timeout follows the packaging timeout unless set", () => {
  expect(loadConfig({PACKAGE_REQUEST_TIMEOUT_MS: "60000"}).http.requestTimeoutMs).toBe(60_000);
  const config = loadConfig({PACKAGE_REQUEST_TIMEOUT_MS: "60000", HTTP_REQUEST_TIMEOUT_MS: "1000"});
  expect(config.http.requestTimeoutMs).toBe(1000);
  expect(config.packaging.requestTimeoutMs).toBe(60_000);
});

test("0 switches off the options that allow it", () => {
  const config = loadConfig({
    PACKAGE_MAX_BATCHES_PER_CLIENT: "0",
    PACKAGE_MAX_UPLOADS_PER_CLIENT: "0",
    HTTP_CONNECTION_TIMEOUT_MS: "0",
    MAX_REQUESTS_PER_SOCKET: "0",
    SHUTDOWN_DELAY_MS: "0",
  });
  expect(config.packaging.maxBatchesPerClient).toBe(0);
  expect(config.packaging.maxUploadsPerClient).toBe(0);
  expect(config.http.connectionTimeoutMs).toBe(0);
  expect(config.shutdown.delayMs).toBe(0);
});

test("limits that cannot be disabled reject 0", () => {
  for (const name of ["PACKAGE_MAX_FILE_BYTES", "PACKAGE_MAX_PROCESSES", "PACKAGE_MAX_CONCURRENT_UPLOADS", "GROOVY_POOL_SIZE", "GROOVY_JOB_TIMEOUT_MS", "GROOVY_MAX_QUEUE", "SHUTDOWN_GRACE_MS"]) {
    expect(() => loadConfig({[name]: "0"}), name).toThrow(new RegExp(`${name} must be`));
  }
});

test("invalid values abort with one readable aggregated error", () => {
  let message = "";
  try {
    loadConfig({PORT: "abc", PACKAGE_MAX_BATCHES: "-1", PETRIFLOW_MODE: "offline", LOG_LEVEL: "loud", GROOVY_POOL_SIZE: "1.5", VALKEY_TLS: "maybe"});
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toMatch(/^Invalid configuration/);
  expect(message).toContain("PORT must be an integer");
  expect(message).toContain("PACKAGE_MAX_BATCHES must be");
  expect(message).toContain("PETRIFLOW_MODE must be LOCAL or REMOTE");
  expect(message).toContain("LOG_LEVEL must be one of");
  expect(message).toContain("GROOVY_POOL_SIZE must be");
  expect(message).toContain("VALKEY_TLS must be true or false");
});

test("rejects numbers written in other forms and out-of-range ports", () => {
  for (const value of ["1e3", "0x10", "10 000", "+5", "1.0", "99999999999999999999"]) {
    expect(() => loadConfig({PACKAGE_MAX_BATCHES: value}), value).toThrow(/PACKAGE_MAX_BATCHES/);
  }
  expect(() => loadConfig({PORT: "65536"})).toThrow(/PORT must be/);
  expect(() => loadConfig({INTERNAL_PORT: "70000"})).toThrow(/INTERNAL_PORT must be/);
  expect(loadConfig({PORT: "0"}).http.port).toBe(0);
});

test("PACKAGE_BATCH_STORE=auto picks valkey only when addresses are configured, never memory", () => {
  expect(loadConfig({PACKAGE_BATCH_STORE: "auto"}).packaging.batchStore).toBe("filesystem");
  expect(loadConfig({}).packaging.batchStore).toBe("filesystem");
  expect(loadConfig({VALKEY_ADDRESSES: "valkey:6379"}).packaging.batchStore).toBe("valkey");
  expect(loadConfig({PACKAGE_BATCH_STORE: "auto", VALKEY_ADDRESSES: "valkey:6379"}).packaging.batchStore).toBe("valkey");
  expect(loadConfig({PACKAGE_BATCH_STORE: "filesystem", VALKEY_ADDRESSES: "valkey:6379"}).packaging.batchStore).toBe("filesystem");
  expect(loadConfig({PACKAGE_BATCH_STORE: "memory"}).packaging.batchStore).toBe("memory");
});

test("an explicit valkey store needs addresses; unknown stores are rejected", () => {
  expect(() => loadConfig({PACKAGE_BATCH_STORE: "valkey"})).toThrow(/PACKAGE_BATCH_STORE=valkey requires VALKEY_ADDRESSES/);
  expect(() => loadConfig({PACKAGE_BATCH_STORE: "redis"})).toThrow(/PACKAGE_BATCH_STORE must be one of/);
});

test("VALKEY_ADDRESSES parses comma-separated host:port pairs", () => {
  expect(loadConfig({VALKEY_ADDRESSES: "a:6379, b.example.com:7000 ,[::1]:6380"}).valkey.addresses).toEqual([
    {host: "a", port: 6379},
    {host: "b.example.com", port: 7000},
    {host: "::1", port: 6380},
  ]);
  expect(() => loadConfig({VALKEY_ADDRESSES: "a"})).toThrow(/VALKEY_ADDRESSES/);
  expect(() => loadConfig({VALKEY_ADDRESSES: "a:6379,b:abc"})).toThrow(/VALKEY_ADDRESSES/);
  expect(() => loadConfig({VALKEY_ADDRESSES: "a:70000"})).toThrow(/VALKEY_ADDRESSES/);
  expect(() => loadConfig({VALKEY_ADDRESSES: ":6379"})).toThrow(/VALKEY_ADDRESSES/);
});

test("VALKEY_MODE accepts standalone and cluster only", () => {
  expect(loadConfig({VALKEY_MODE: "cluster"}).valkey.mode).toBe("cluster");
  expect(() => loadConfig({VALKEY_MODE: "sentinel"})).toThrow(/VALKEY_MODE must be/);
});

test("TRUST_PROXY accepts a boolean, a hop count, or a list of addresses and ranges", () => {
  expect(loadConfig({}).http.trustProxy).toBe(false);
  expect(loadConfig({TRUST_PROXY: "false"}).http.trustProxy).toBe(false);
  expect(loadConfig({TRUST_PROXY: "0"}).http.trustProxy).toBe(false);
  expect(loadConfig({TRUST_PROXY: "true"}).http.trustProxy).toBe(true);
  expect(loadConfig({TRUST_PROXY: "2"}).http.trustProxy).toBe(2);
  expect(loadConfig({TRUST_PROXY: "10.0.0.0/8, 192.168.1.5,fd00::/8,loopback"}).http.trustProxy)
    .toEqual(["10.0.0.0/8", "192.168.1.5", "fd00::/8", "loopback"]);
  for (const bad of ["10.0.0.0/33", "not-an-ip", "10.0.0.0/8,,", "1.2.3.4/x", "-1"]) {
    expect(() => loadConfig({TRUST_PROXY: bad}), bad).toThrow(/TRUST_PROXY/);
  }
});

test("CORS_PACKAGING_ORIGINS is a list of origins, empty by default", () => {
  expect(loadConfig({CORS_PACKAGING_ORIGINS: "https://a.example.com, http://localhost:5173"}).http.corsPackagingOrigins)
    .toEqual(["https://a.example.com", "http://localhost:5173"]);
  for (const bad of ["*", "a.example.com", "https://a.example.com/path", "ftp://x"]) {
    expect(() => loadConfig({CORS_PACKAGING_ORIGINS: bad}), bad).toThrow(/CORS_PACKAGING_ORIGINS/);
  }
});

test("path overrides flow into config.paths", () => {
  const config = loadConfig({APP_ROOT: "/srv/app", PETRIFLOW_STORAGE_DIR: "/data/s", PETRIFLOW_CACHE_FILE: "/data/c.json"});
  expect(config.paths).toMatchObject({appRoot: "/srv/app", storageDir: "/data/s", cacheFile: "/data/c.json"});
});

test("getConfig reads the environment once and memoizes", async () => {
  vi.resetModules();
  vi.stubEnv("PORT", "4321");
  try {
    const {getConfig} = await import("../../src/ts/services/core/config.service");
    const first = getConfig();
    expect(first.http.port).toBe(4321);
    vi.stubEnv("PORT", "1");
    expect(getConfig()).toBe(first);
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});

test("summarizeConfig logs the effective settings without credentials", async () => {
  const {summarizeConfig} = await import("../../src/ts/services/core/config.service");
  const summary = summarizeConfig(loadConfig({
    VALKEY_ADDRESSES: "valkey.internal:6379", VALKEY_USERNAME: "USERSECRET", VALKEY_PASSWORD: "PASSSECRET", DEPLOY_ENV: "prod",
  }));
  const text = JSON.stringify(summary);
  expect(text).not.toContain("USERSECRET");
  expect(text).not.toContain("PASSSECRET");
  expect(summary).toMatchObject({
    mode: "LOCAL", deployEnv: "prod", http: {port: 3000, internalPort: 9090},
    packaging: {batchStore: "valkey"}, valkey: {configured: true, mode: "standalone"}, groovy: {poolSize: 2},
  });
});

test("TRUST_PROXY rejects a /0 range (Fastify refuses it at boot) and zone ids (they never match)", () => {
  for (const bad of ["0.0.0.0/0", "::/0", "1.2.3.4/0", "10.0.0.0/8,0.0.0.0/00", "fe80::1%eth0"]) {
    expect(() => loadConfig({TRUST_PROXY: bad}), bad).toThrow(/TRUST_PROXY.*TRUST_PROXY=true|TRUST_PROXY.*zone/s);
  }
  expect(() => loadConfig({TRUST_PROXY: "0.0.0.0/0"})).toThrow(/use TRUST_PROXY=true/);
  expect(loadConfig({TRUST_PROXY: "0.0.0.0/1,::/1"}).http.trustProxy).toEqual(["0.0.0.0/1", "::/1"]);
});

const MS_VARIABLES = [
  "HTTP_CONNECTION_TIMEOUT_MS", "HTTP_HEADERS_TIMEOUT_MS", "HTTP_REQUEST_TIMEOUT_MS", "HTTP_KEEP_ALIVE_TIMEOUT_MS",
  "SHUTDOWN_DELAY_MS", "SHUTDOWN_GRACE_MS", "PACKAGE_BATCH_IDLE_TTL_MS", "PACKAGE_BATCH_MAX_LIFETIME_MS",
  "PACKAGE_REQUEST_TIMEOUT_MS", "VALKEY_REQUEST_TIMEOUT_MS", "GROOVY_JOB_TIMEOUT_MS",
];

test.each(MS_VARIABLES)("%s stops at 2147483647 (a Node timer cannot honour more)", (name) => {
  expect(() => loadConfig({[name]: "2147483647"}), name).not.toThrow();
  expect(() => loadConfig({[name]: "2147483648"}), name).toThrow(new RegExp(`${name} must be an integer from \\d to 2147483647`));
  expect(() => loadConfig({[name]: "3000000000"}), name).toThrow(new RegExp(name));
});

test("relative storage, cache and batch paths are resolved against the working directory", () => {
  const config = loadConfig({PETRIFLOW_STORAGE_DIR: "../x/storage", PETRIFLOW_CACHE_FILE: "c/cache.json", PACKAGE_BATCH_DIR: "b"});
  expect(config.paths.storageDir).toBe(path.resolve("../x/storage"));
  expect(config.paths.cacheFile).toBe(path.resolve("c/cache.json"));
  expect(config.packaging.batchDir).toBe(path.resolve("b"));
  expect(loadConfig({PACKAGE_BATCH_DIR: "/data/batches"}).packaging.batchDir).toBe("/data/batches");
});

test("summarizeConfig never prints the JVM options, only whether they are set", async () => {
  const {summarizeConfig} = await import("../../src/ts/services/core/config.service");
  const text = JSON.stringify(summarizeConfig(loadConfig({GROOVY_JAVA_OPTS: "-Xmx64m -Dtoken=JAVASECRET"})));
  expect(text).not.toContain("JAVASECRET");
  expect(summarizeConfig(loadConfig({GROOVY_JAVA_OPTS: "-Xmx64m"})).groovy).toMatchObject({javaOptsLength: 7});
  expect(summarizeConfig(loadConfig({})).groovy).toMatchObject({javaOptsLength: 0});
});

test("the packaging response timeout and the Valkey payload timeout are configurable", () => {
  const config = loadConfig({PACKAGE_RESPONSE_TIMEOUT_MS: "45000", VALKEY_PAYLOAD_TIMEOUT_MS: "30000"});

  expect(config.packaging.responseTimeoutMs).toBe(45_000);
  expect(config.valkey.payloadTimeoutMs).toBe(30_000);
  expect(() => loadConfig({PACKAGE_RESPONSE_TIMEOUT_MS: "0"})).toThrow(/PACKAGE_RESPONSE_TIMEOUT_MS/);
  expect(() => loadConfig({VALKEY_PAYLOAD_TIMEOUT_MS: "3000000000"})).toThrow(/VALKEY_PAYLOAD_TIMEOUT_MS/);
});

test("batches default to a folder inside the storage directory, never to a fixed name in the shared temp directory", () => {
  const config = loadConfig({PETRIFLOW_STORAGE_DIR: "/srv/petriflow/storage"});
  expect(config.packaging.batchDir).toBe(path.join("/srv/petriflow/storage", "batches"));
  expect(config.packaging.batchDir.startsWith(os.tmpdir())).toBe(false);
  expect(loadConfig({PETRIFLOW_STORAGE_DIR: "/srv/s", PACKAGE_BATCH_DIR: "/data/b"}).packaging.batchDir).toBe("/data/b");
});

test("the admin poll and heartbeat intervals are configurable, in milliseconds, with lower bounds", () => {
  const config = loadConfig({ADMIN_POLL_INTERVAL_MS: "1000", ADMIN_HEARTBEAT_INTERVAL_MS: "2500"});
  expect(config.admin).toMatchObject({pollIntervalMs: 1_000, heartbeatIntervalMs: 2_500});
  expect(() => loadConfig({ADMIN_POLL_INTERVAL_MS: "499"})).toThrow("ADMIN_POLL_INTERVAL_MS must be an integer from 500 to 2147483647");
  expect(() => loadConfig({ADMIN_HEARTBEAT_INTERVAL_MS: "999"})).toThrow("ADMIN_HEARTBEAT_INTERVAL_MS must be an integer from 1000 to 2147483647");
  expect(() => loadConfig({ADMIN_POLL_INTERVAL_MS: "5s"})).toThrow("ADMIN_POLL_INTERVAL_MS");
});

test("the instance id is the host name unless set, and must fit the id alphabet", () => {
  expect(loadConfig({ADMIN_INSTANCE_ID: "pod-7.zone_a"}).admin.instanceId).toBe("pod-7.zone_a");
  expect(loadConfig({}).admin.instanceId).toMatch(/^[A-Za-z0-9._-]{1,128}$/);
  expect(() => loadConfig({ADMIN_INSTANCE_ID: "has space"})).toThrow("ADMIN_INSTANCE_ID must be 1 to 128");
  expect(() => loadConfig({ADMIN_INSTANCE_ID: "all"})).toThrow("ADMIN_INSTANCE_ID");
  expect(() => loadConfig({ADMIN_INSTANCE_ID: "x".repeat(129)})).toThrow("ADMIN_INSTANCE_ID");
});

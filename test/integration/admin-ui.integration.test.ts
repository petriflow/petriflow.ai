import {spawn, type ChildProcess} from "node:child_process";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {afterAll, beforeAll, expect, test} from "vitest";

/** The admin console on the built server: served from the internal port with its policy, absent on the public port, and the files in the image layout are the real ones. */
const serverPath = process.env.PETRIFLOW_TEST_SERVER_PATH;
const enabled = Boolean(serverPath);
const TOKEN = "integration-admin-token-0123456789abcdef";

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const {port} = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

let root: string;
let child: ChildProcess;
let publicBase: string;
let internal: string;

beforeAll(async () => {
  if (!enabled) return;
  root = mkdtempSync(path.join(os.tmpdir(), "petriflow-admin-ui-it-"));
  const [port, internalPort] = [await freePort(), await freePort()];
  child = spawn(process.execPath, [path.resolve(serverPath!)], {
    env: {
      ...process.env, HOST: "127.0.0.1", PORT: String(port), INTERNAL_HOST: "127.0.0.1", INTERNAL_PORT: String(internalPort),
      PETRIFLOW_MODE: "LOCAL", GROOVY_POOL_SIZE: "1", SHUTDOWN_DELAY_MS: "0", ADMIN_TOKEN: TOKEN, VALKEY_ADDRESSES: "",
      PETRIFLOW_STORAGE_DIR: path.join(root, "storage"), PETRIFLOW_CACHE_FILE: path.join(root, "cache.json"),
      PACKAGE_BATCH_DIR: path.join(root, "batches"), PACKAGE_BATCH_STORE: "filesystem",
    },
    stdio: "ignore",
  });
  publicBase = `http://127.0.0.1:${port}`;
  internal = `http://127.0.0.1:${internalPort}`;
  for (let attempt = 0; ; attempt++) {
    if (child.exitCode !== null || attempt > 1200) throw new Error("server not ready");
    try { if ((await fetch(`${internal}/health`)).ok) break; } catch { /* starting */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
});
afterAll(async () => {
  if (!enabled) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => { child.once("exit", () => resolve()); setTimeout(resolve, 5000); });
  child.kill("SIGKILL");
  rmSync(root, {recursive: true, force: true});
});

test.skipIf(!enabled)("the built server serves the real console on the internal port, outside the token", async () => {
  const page = await fetch(`${internal}/admin/`);
  expect(page.status).toBe(200);
  expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
  expect(page.headers.get("content-security-policy")).not.toContain("unsafe");
  expect(await page.text()).toBe(readFileSync(path.resolve("src/admin-ui/index.html"), "utf8"));
  for (const file of ["app.js", "lib/api.js", "lib/console.js", "lib/logic.js", "vendor/alpine.csp.min.js"]) {
    expect((await fetch(`${internal}/admin/${file}`)).status, file).toBe(200);
  }
  // the vendored Alpine is served byte for byte
  const alpine = Buffer.from(await (await fetch(`${internal}/admin/vendor/alpine.csp.min.js`)).arrayBuffer());
  expect(alpine.equals(readFileSync(path.resolve("src/admin-ui/vendor/alpine.csp.min.js")))).toBe(true);
  expect((await fetch(`${internal}/admin/info`)).status).toBe(401);
  expect((await fetch(`${internal}/admin/info`, {headers: {authorization: `Bearer ${TOKEN}`}})).status).toBe(200);
});

test.skipIf(!enabled)("the logo and the favicon are served from the console's own origin, byte for byte", async () => {
  for (const [file, type] of [["logo.png", "image/png"], ["favicon.ico", /icon/]] as const) {
    const response = await fetch(`${internal}/admin/assets/${file}`);
    expect(response.status, file).toBe(200);
    expect(response.headers.get("content-type"), file).toMatch(type);
    expect(response.headers.get("cache-control")).toBe("no-cache");
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(bytes.equals(readFileSync(path.resolve(`src/admin-ui/assets/${file}`))), file).toBe(true);
  }
});

test.skipIf(!enabled)("the stylesheet that `pnpm build` generates is served, dark only, and loads nothing", async () => {
  const response = await fetch(`${internal}/admin/app.css`);
  expect(response.status, "app.css missing: run `pnpm build` (it runs the Tailwind step)").toBe(200);
  expect(response.headers.get("content-type")).toContain("text/css");
  const css = await response.text();
  expect(css.length).toBeGreaterThan(5_000);
  expect(css).not.toMatch(/prefers-color-scheme|url\(|@import/i);
  expect(css).toMatch(/#0aa8ff/i); // the Petriflow blue and pink, not the earlier purple and teal
  expect(css).toMatch(/#ff1578/i);
  expect(css).not.toMatch(/#a78bfa|#2dd4bf/i);
  // the classes the page uses were generated (not a stale or empty file)
  for (const selector of [".btn", ".pill", ".tbl", ".dlg", ".max-w-275", ".size-10", ".min-w-45", "bg-warnbg\\/50"]) expect(css, selector).toContain(selector);
});

test.skipIf(!enabled)("the public port has no console", async () => {
  for (const url of ["/admin/", "/admin/app.js", "/admin"]) expect((await fetch(`${publicBase}${url}`)).status, url).toBe(404);
});

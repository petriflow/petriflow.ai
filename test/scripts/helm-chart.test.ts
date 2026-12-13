import {spawnSync} from "node:child_process";
import {readdirSync, readFileSync, statSync} from "node:fs";
import {join} from "node:path";
import {describe, expect, test} from "vitest";

const helmAvailable = spawnSync("helm", ["version"], {encoding: "utf8"}).status === 0;
const CHART = "charts/petriflow-mcp-chart";
const RELEASE = "petriflow-mcp";

// Offline only: helm template/lint/package never contact a cluster or a registry here.
function render(...args: string[]): string {
  const run = spawnSync("helm", ["template", RELEASE, CHART, "--set", "image.tag=test", ...args], {encoding: "utf8"});
  expect(run.status, run.stderr).toBe(0);
  return run.stdout;
}

function renderFails(...args: string[]): string {
  const run = spawnSync("helm", ["template", RELEASE, CHART, "--set", "image.tag=test", ...args], {encoding: "utf8"});
  expect(run.status, "render was expected to fail").not.toBe(0);
  return run.stderr;
}

describe.skipIf(!helmAvailable)("petriflow-mcp chart", () => {
  test("lints", () => {
    const run = spawnSync("helm", ["lint", CHART], {encoding: "utf8"});
    expect(run.status, run.stdout + run.stderr).toBe(0);
  });

  test("workload renders the contract", () => {
    const deployment = render("--show-only", "templates/deployment.yaml");
    expect(deployment).toContain("app.kubernetes.io/name: petriflow-mcp");
    expect(deployment).toContain("app.kubernetes.io/component: server");
    expect(deployment).toContain("containerPort: 3000");
    expect(deployment).toContain("containerPort: 9090");
    expect(deployment).toContain("readOnlyRootFilesystem: true");
    expect(deployment).toContain("runAsUser: 1000");
    expect(deployment).toContain("automountServiceAccountToken: false");
    expect(deployment).toContain("terminationGracePeriodSeconds: 40");
    expect(deployment).toContain("mountPath: /app/storage");
    expect(deployment).toContain("mountPath: /app/batches");
    expect(deployment).toContain("mountPath: /tmp");
    expect(deployment).toContain("ephemeral-storage");
  });

  test("probes use the internal port and give the JVMs time to warm up", () => {
    const deployment = render("--show-only", "templates/deployment.yaml");
    expect(deployment).toMatch(/startupProbe:\s+httpGet:\s+path: \/ready\s+port: metrics/);
    expect(deployment).toMatch(/readinessProbe:\s+httpGet:\s+path: \/ready\s+port: metrics/);
    expect(deployment).toMatch(/livenessProbe:\s+httpGet:\s+path: \/health\s+port: metrics/);
    const budget = /startupProbe:[\s\S]*?failureThreshold: (\d+)\s+periodSeconds: (\d+)/.exec(deployment);
    expect(budget, "startupProbe needs failureThreshold then periodSeconds").not.toBeNull();
    expect(Number(budget![1]) * Number(budget![2])).toBeGreaterThanOrEqual(60);
  });

  test("liveness survives a CPU-saturated validator", () => {
    // Throttled containers answer /health slowly; a 1 s timeout and 3 misses would restart a busy pod.
    const deployment = render("--show-only", "templates/deployment.yaml");
    const live = /livenessProbe:[\s\S]*?periodSeconds: (\d+)\s+timeoutSeconds: (\d+)\s+failureThreshold: (\d+)/.exec(deployment);
    expect(live, "livenessProbe needs periodSeconds, timeoutSeconds, failureThreshold in that order").not.toBeNull();
    expect(Number(live![2])).toBeGreaterThanOrEqual(3);
    expect(Number(live![1]) * Number(live![3])).toBeGreaterThanOrEqual(120);
  });

  test("service publishes only the public port", () => {
    const service = render("--show-only", "templates/service.yaml");
    expect(service).toContain("port: 3000");
    expect(service).not.toContain("9090");
    expect(service.match(/- name:/g) ?? []).toHaveLength(1);
  });

  // One project version: package.json holds it, the chart repeats it, and a release publishes both under that number.
  test("chart version and appVersion equal the package version", () => {
    const {version} = JSON.parse(readFileSync("package.json", "utf8")) as {version: string};
    const chart = readFileSync(join(CHART, "Chart.yaml"), "utf8");
    expect(/^version: (\S+)$/m.exec(chart)?.[1]).toBe(version);
    expect(/^appVersion: "?([^"\s]+)"?$/m.exec(chart)?.[1]).toBe(version);
  });

  test("image tag defaults to the package version", () => {
    const {version} = JSON.parse(readFileSync("package.json", "utf8")) as {version: string};
    const run = spawnSync("helm", ["template", RELEASE, CHART, "--set", "image.tag="], {encoding: "utf8"});
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain(`image: "netgrif/petriflow-mcp:${version}"`);
  });

  test("renders only the workload and service by default", () => {
    const all = render();
    expect(all).not.toContain("kind: Ingress");
    expect(all).not.toContain("kind: NetworkPolicy");
    expect(all).not.toContain("kind: PodDisruptionBudget");
    expect(all).not.toContain("kind: PodMonitor");
    // The pod needs no Kubernetes API access: no ServiceAccount of its own, and no token mounted from the default one.
    expect(all).not.toContain("kind: ServiceAccount");
    expect(all).not.toContain("serviceAccountName");
    expect(all).toContain("automountServiceAccountToken: false");
  });

  test("ingress passes annotations and hosts through", () => {
    const ingress = render("--show-only", "templates/ingress.yaml",
      "--set", "ingress.enabled=true",
      "--set", "ingress.className=nginx",
      "--set", "ingress.hosts[0].host=mcp.example.test",
      "--set", "ingress.hosts[0].paths[0].path=/",
      "--set", "ingress.hosts[0].paths[0].pathType=Prefix",
      // --set-string: plain --set would turn 3600 into a number and render it without quotes.
      "--set-string", "ingress.annotations.nginx\\.ingress\\.kubernetes\\.io/proxy-read-timeout=3600");
    expect(ingress).toContain("mcp.example.test");
    expect(ingress).toContain("nginx.ingress.kubernetes.io/proxy-read-timeout: \"3600\"");
    expect(ingress).toContain("ingressClassName: nginx");
    expect(ingress).toMatch(/port:\s+name: http/);
    expect(ingress).not.toContain("9090");
  });

  test("ingress routes a host without paths to the public port only", () => {
    const ingress = render("--show-only", "templates/ingress.yaml",
      "--set", "ingress.enabled=true",
      "--set", "ingress.hosts[0].host=mcp.example.test",
      "--set", "ingress.tls[0].secretName=mcp-tls",
      "--set", "ingress.tls[0].hosts[0]=mcp.example.test");
    expect(ingress).toMatch(/path: \/\s+pathType: Prefix/);
    expect(ingress).toMatch(/port:\s+name: http/);
    expect(ingress).toContain("secretName: mcp-tls");
    expect(ingress).not.toContain("ingressClassName"); // empty className: the cluster default applies
    expect(ingress).not.toContain("metrics");
    expect(ingress).not.toContain("9090");
  });

  test("ingress without hosts fails the render", () => {
    expect(renderFails("--set", "ingress.enabled=true")).toMatch(/ingress\.hosts/);
  });

  test("pod disruption budget selects the workload", () => {
    const pdb = render("--show-only", "templates/pdb.yaml", "--set", "podDisruptionBudget.enabled=true");
    expect(pdb).toContain("kind: PodDisruptionBudget");
    expect(pdb).toContain("apiVersion: policy/v1");
    expect(pdb).toContain("minAvailable: 1");
    expect(pdb).toContain("app.kubernetes.io/name: petriflow-mcp");
  });

  test("network policy denies ingress and egress unless rules are given", () => {
    const empty = render("--show-only", "templates/networkpolicy.yaml", "--set", "networkPolicy.enabled=true");
    expect(empty).toContain("kind: NetworkPolicy");
    // An empty egress list alone would leave egress open: both types must be declared.
    expect(empty).toMatch(/policyTypes:\s+- Ingress\s+- Egress/);
    expect(empty).toContain("app.kubernetes.io/name: petriflow-mcp");

    const withRule = render("--show-only", "templates/networkpolicy.yaml",
      "--set", "networkPolicy.enabled=true",
      "--set", "networkPolicy.ingress[0].ports[0].port=3000");
    expect(withRule).toContain("port: 3000");
    expect(withRule).toMatch(/policyTypes:\s+- Ingress\s+- Egress/);
  });

  test("pod monitor scrapes the internal port", () => {
    const monitor = render("--show-only", "templates/podmonitor.yaml", "--set", "podMonitor.enabled=true");
    expect(monitor).toContain("kind: PodMonitor");
    expect(monitor).toContain("port: metrics");
    expect(monitor).not.toContain("kind: ServiceMonitor");
  });

  test("valkey mode none (default) configures nothing", () => {
    const all = render();
    expect(all).not.toContain("VALKEY_");
    expect(all).not.toContain("-valkey");
  });

  test("external valkey is wired through env and a secretKeyRef", () => {
    const all = render(
      "--set", "valkey.mode=external",
      "--set", "valkey.external.addresses[0]=valkey-a.example.test:6379",
      "--set", "valkey.external.addresses[1]=valkey-b.example.test:6379",
      "--set", "valkey.external.clusterMode=true",
      "--set", "valkey.external.tls=true",
      "--set", "valkey.external.username=petriflow",
      "--set", "valkey.external.passwordSecret.name=my-valkey",
      "--set", "valkey.external.passwordSecret.key=pw");
    expect(all).toMatch(/name: VALKEY_ADDRESSES\s+value: "valkey-a\.example\.test:6379,valkey-b\.example\.test:6379"/);
    expect(all).toMatch(/name: VALKEY_MODE\s+value: "cluster"/);
    expect(all).toMatch(/name: VALKEY_TLS\s+value: "true"/);
    expect(all).toMatch(/name: VALKEY_USERNAME\s+value: "petriflow"/);
    expect(all).toMatch(/name: VALKEY_PASSWORD\s+valueFrom:\s+secretKeyRef:\s+name: my-valkey\s+key: pw/);
    expect(all).not.toContain("kind: Secret"); // the chart never creates the external password
    expect(all).not.toContain("petriflow-mcp-valkey"); // and renders no Valkey object
    // Compare as a set: the order of documents is Helm's install order, not a contract of this chart.
    expect([...(all.match(/^kind: .*$/gm) ?? [])].sort())
      .toEqual(["kind: Deployment", "kind: Service"]);
  });

  test("valkey misconfiguration fails the render", () => {
    expect(renderFails("--set", "valkey.mode=sentinel")).toMatch(/valkey\.mode/);
    expect(renderFails("--set", "valkey.mode=external")).toMatch(/valkey\.external\.addresses/);
    expect(renderFails("--set", "valkey.mode=external",
      "--set", "valkey.external.addresses[0]=v:6379",
      "--set", "env[0].name=VALKEY_ADDRESSES", "--set", "env[0].value=other:6379")).toMatch(/VALKEY_ADDRESSES/);
    // with mode none the user's env is theirs alone
    render("--set", "env[0].name=VALKEY_ADDRESSES", "--set", "env[0].value=other:6379");
  });

  test("bundled valkey is a cluster-internal single instance", () => {
    const all = render("--set", "valkey.mode=bundled");
    const service = render("--show-only", "templates/valkey-service.yaml", "--set", "valkey.mode=bundled");
    expect(service).toContain("type: ClusterIP");
    expect(service).toContain("port: 6379");
    expect(service.match(/- name:/g) ?? []).toHaveLength(1);
    // there is no value that could change the type
    expect(render("--show-only", "templates/valkey-service.yaml", "--set", "valkey.mode=bundled",
      "--set", "valkey.bundled.service.type=NodePort", "--set", "valkey.service.type=LoadBalancer"))
      .not.toMatch(/NodePort|LoadBalancer/);
    expect(all).not.toContain("kind: Ingress");

    const valkey = render("--show-only", "templates/valkey-deployment.yaml", "--set", "valkey.mode=bundled");
    expect(valkey).toContain("replicas: 1");
    expect(valkey).toContain("--maxmemory-policy");
    expect(valkey).toContain("noeviction");
    expect(valkey).toContain("--appendonly");
    expect(valkey).toContain("readOnlyRootFilesystem: true");
    expect(valkey).toContain("automountServiceAccountToken: false");
    expect(valkey).toContain("mountPath: /data");
    expect(valkey).not.toContain("--protected-mode"); // auth is on by default

    // server side: address and password reference, never the password value
    const deployment = render("--show-only", "templates/deployment.yaml", "--set", "valkey.mode=bundled");
    expect(deployment).toMatch(/name: VALKEY_ADDRESSES\s+value: "petriflow-mcp-valkey:6379"/);
    // The bundled Valkey speaks plain text; an explicit env entry beats a VALKEY_TLS=true that envFrom might bring.
    expect(deployment).toMatch(/name: VALKEY_TLS\s+value: "false"/);
    expect(deployment).toMatch(/name: VALKEY_PASSWORD\s+valueFrom:\s+secretKeyRef:\s+name: petriflow-mcp-valkey\s+key: password/);
    expect(valkey).toMatch(/name: VALKEY_PASSWORD\s+valueFrom:\s+secretKeyRef:\s+name: petriflow-mcp-valkey/);
    expect(valkey).toContain("$(VALKEY_PASSWORD)");
  });

  test("bundled valkey keeps its own name when the server name is at the 63 character limit", () => {
    const long = "p".repeat(63);
    const nameOf = (file: string, ...args: string[]) =>
      /^metadata:\s+name: (\S+)/m.exec(render("--show-only", file, "--set", `fullnameOverride=${long}`, ...args))?.[1];
    const server = nameOf("templates/service.yaml");
    const valkey = nameOf("templates/valkey-service.yaml", "--set", "valkey.mode=bundled");
    expect(server).toBe(long);
    expect(valkey).toMatch(/-valkey$/);
    expect(valkey!.length).toBeLessThanOrEqual(63);
    expect(valkey).not.toBe(server); // same kind and name would make the two Services overwrite each other
  });

  test("bundled valkey data volume size is configurable", () => {
    const size = (...args: string[]) => /emptyDir:\s+sizeLimit: (\S+)/.exec(
      render("--show-only", "templates/valkey-deployment.yaml", "--set", "valkey.mode=bundled", ...args))?.[1];
    expect(size()).toBe("64Mi");
    expect(size("--set", "valkey.bundled.dataSizeLimit=128Mi")).toBe("128Mi");
  });

  test("bundled valkey password: generated, supplied, or switched off explicitly", () => {
    const generated = render("--show-only", "templates/valkey-secret.yaml", "--set", "valkey.mode=bundled");
    expect(generated).toContain("kind: Secret");
    expect(generated).toContain("helm.sh/resource-policy: keep");
    expect(generated).toMatch(/password: \S{20,}/); // offline `lookup` is empty: a fresh random value
    // The password is only ever a secretKeyRef: its decoded value appears in the Secret document and nowhere else.
    const docs = render("--set", "valkey.mode=bundled").split(/^---$/m);
    const secretDoc = docs.find(doc => doc.includes("kind: Secret"))!;
    const password = Buffer.from(/password: "?([^"\s]+)"?/.exec(secretDoc)![1], "base64").toString("utf8");
    expect(password).toMatch(/^[A-Za-z0-9]{32}$/);
    for (const doc of docs.filter(doc => doc !== secretDoc)) expect(doc).not.toContain(password);

    const supplied = render("--set", "valkey.mode=bundled", "--set", "valkey.bundled.auth.existingSecret=mine",
      "--set", "valkey.bundled.auth.secretKey=pw");
    expect(supplied).not.toContain("kind: Secret");
    expect(supplied).toMatch(/name: VALKEY_PASSWORD\s+valueFrom:\s+secretKeyRef:\s+name: mine\s+key: pw/);

    const open = render("--set", "valkey.mode=bundled", "--set", "valkey.bundled.auth.enabled=false");
    expect(open).not.toContain("kind: Secret");
    expect(open).not.toContain("VALKEY_PASSWORD");
    expect(open).toContain("--protected-mode");
  });

  test("network policy lets only the server reach bundled valkey", () => {
    const policies = render("--set", "valkey.mode=bundled", "--set", "networkPolicy.enabled=true");
    const valkeyPolicy = render("--show-only", "templates/valkey-networkpolicy.yaml",
      "--set", "valkey.mode=bundled", "--set", "networkPolicy.enabled=true");
    expect(valkeyPolicy).toMatch(/policyTypes:\s+- Ingress\s+- Egress/);
    expect(valkeyPolicy).toContain("port: 6379");
    expect(valkeyPolicy).toContain("app.kubernetes.io/component: valkey");
    expect(valkeyPolicy).toContain("app.kubernetes.io/component: server"); // the only allowed source
    // the server's own policy gains an egress rule to the Valkey pods
    expect(policies).toMatch(/egress:\s+- to:\s+- podSelector:\s+matchLabels:[\s\S]*?component: valkey[\s\S]*?port: 6379/);
    // no policy without the switch, and none for external or none
    expect(render("--set", "valkey.mode=bundled")).not.toContain("kind: NetworkPolicy");
    expect(render("--set", "valkey.mode=external", "--set", "valkey.external.addresses[0]=v:6379",
      "--set", "networkPolicy.enabled=true")).not.toContain("component: valkey");
  });

  // Guard test: passes from the start, pins the anti-goal (no environment data in the public chart) for every later edit.
  test("the public chart holds no environment data", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (name === "values.yaml" || path.includes("/templates/")) files.push(path);
      }
    };
    walk(CHART);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text, `${file}: CIDR`).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\/\d{1,2}\b/);
      expect(text, `${file}: storage class`).not.toMatch(/storageClass(Name)?:\s*\S+/);
      expect(text, `${file}: cluster-internal hostname`).not.toMatch(/\.svc\.cluster\.local|\.internal\b/);
    }
  });
});

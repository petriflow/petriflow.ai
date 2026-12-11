import type {Script} from "@valkey/valkey-glide";
import type {ClusterBackend} from "./cluster-control-plane.service";
import type {Config} from "../core/config.service";
import {ADMIN_SCRIPTS} from "./admin-valkey-scripts";
import {connectValkey} from "../core/valkey-connection";

/** The part of the SDK client this uses, so tests can pass a fake and both client kinds fit. */
export interface AdminValkeyClient {
  invokeScript(script: Script, options?: {keys?: string[]; args?: string[]}): Promise<unknown>;
  get(key: string): Promise<string | Uint8Array | null | undefined>;
  close(): void;
}

/** Same hash tag as the batch store: every key of this deployment is in one cluster slot. */
const HASH_TAG = "{petriflow}";

const asText = (value: unknown): string => typeof value === "string" ? value : Buffer.from(value as Uint8Array).toString("utf8");

/** The cluster control plane's store in Valkey. Every call is one command or one script; failures reject for the plane to handle. */
export class ValkeyClusterBackend implements ClusterBackend {
  private readonly base: string;

  constructor(
    private readonly client: AdminValkeyClient,
    private readonly scripts: Record<keyof typeof ADMIN_SCRIPTS, Script>,
    keyPrefix: string,
  ) {
    this.base = `${keyPrefix}:${HASH_TAG}:admin:`;
  }

  private key(name: string): string {
    return this.base + name;
  }

  async readState(): Promise<string | null> {
    const value = await this.client.get(this.key("state"));
    return value === null || value === undefined ? null : asText(value);
  }

  async compareAndSetState(expected: string | null, next: string): Promise<boolean> {
    const reply = await this.client.invokeScript(this.scripts.cas, {keys: [this.key("state")], args: [expected ?? "", next]});
    return Number(reply) === 1;
  }

  async heartbeat(id: string, report: string, ttlMs: number): Promise<void> {
    await this.client.invokeScript(this.scripts.heartbeat, {
      keys: [this.key("instances"), this.key(`instance:${id}`)],
      args: [String(ttlMs), report, id],
    });
  }

  async instances(): Promise<string[]> {
    const reply = await this.client.invokeScript(this.scripts.instances, {keys: [this.key("instances")], args: [this.key("instance:")]});
    return (Array.isArray(reply) ? reply : []).map(asText);
  }

  async addCommand(command: string): Promise<number> {
    const reply = await this.client.invokeScript(this.scripts.commandAdd, {keys: [this.key("commands"), this.key("cmdseq")], args: [command]});
    return Number(reply);
  }

  async commandsSince(seq: number): Promise<Array<{seq: number; command: string}>> {
    const reply = await this.client.invokeScript(this.scripts.commandsSince, {keys: [this.key("commands")], args: [String(seq)]});
    const entries: Array<{seq: number; command: string}> = [];
    for (const member of Array.isArray(reply) ? reply : []) {
      const text = asText(member);
      const bar = text.indexOf("|");
      const number = Number(text.slice(0, bar));
      if (bar > 0 && Number.isSafeInteger(number)) entries.push({seq: number, command: text.slice(bar + 1)});
    }
    return entries;
  }

  async commandHead(): Promise<number> {
    return Number(await this.client.invokeScript(this.scripts.commandHead, {keys: [this.key("cmdseq")], args: []}));
  }

  async close(): Promise<void> {
    for (const script of Object.values(this.scripts)) script.release();
    this.client.close();
  }
}

/**
 * Connects to Valkey and returns the backend. The SDK is imported here and only here (a deployment without Valkey never
 * loads the native module). Rejects when the first connection cannot be made; the control plane tries again at its next poll.
 */
export async function connectAdminBackend(config: Config["valkey"]): Promise<ClusterBackend> {
  const glide = await import("@valkey/valkey-glide");
  const client = await connectValkey(glide, config);
  const scripts = Object.fromEntries(
    Object.entries(ADMIN_SCRIPTS).map(([name, source]) => [name, new glide.Script(source)]),
  ) as Record<keyof typeof ADMIN_SCRIPTS, Script>;
  return new ValkeyClusterBackend(client as unknown as AdminValkeyClient, scripts, config.keyPrefix);
}

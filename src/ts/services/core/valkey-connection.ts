import type {Config} from "./config.service";

/** The SDK is a native module: it is imported dynamically (`await import("@valkey/valkey-glide")`) and only when Valkey is used. */
export type GlideModule = typeof import("@valkey/valkey-glide");

const CLIENT_NAME = "petriflow-mcp";

/**
 * Opens one client for the configured Valkey (standalone or cluster). `requestTimeoutMs` is the timeout of its commands; the
 * first connection must succeed within `VALKEY_REQUEST_TIMEOUT_MS` whatever that is, so a Valkey that is down fails fast.
 * Rejects when the first connection cannot be made; once connected the SDK reconnects by itself.
 */
export function connectValkey(glide: GlideModule, config: Config["valkey"], requestTimeoutMs: number = config.requestTimeoutMs) {
  const options = {
    addresses: config.addresses.map(({host, port}) => ({host, port})),
    useTLS: config.tls,
    credentials: config.password === undefined ? undefined : {username: config.username, password: config.password},
    requestTimeout: requestTimeoutMs,
    clientName: CLIENT_NAME,
    advancedConfiguration: {connectionTimeout: config.requestTimeoutMs},
  };
  return config.mode === "cluster"
    ? glide.GlideClusterClient.createClient(options)
    : glide.GlideClient.createClient(options);
}

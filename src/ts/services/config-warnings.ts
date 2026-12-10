import type {Config} from "./config.service";

export interface ConfigWarning {
  event: string;
  message: string;
}

const LOOPBACK_HOSTS = /^(localhost|::1|\[::1\]|127(\.\d{1,3}){3})$/i;

/** Startup hints about settings that are legal but usually a mistake on an internet-facing server. */
export function configWarnings(config: Config): ConfigWarning[] {
  const warnings: ConfigWarning[] = [];
  const {http, packaging} = config;
  const perClientQuota = packaging.maxBatchesPerClient > 0 || packaging.maxUploadsPerClient > 0;
  if (http.trustProxy === false && perClientQuota && !LOOPBACK_HOSTS.test(http.host)) {
    warnings.push({
      event: "config.trust_proxy_off",
      message: "TRUST_PROXY is off while per-client quotas are on: behind a proxy or ingress every client shares the proxy's IP "
        + "and the quotas apply to all of them together. Set TRUST_PROXY (hop count, CIDR list or true) to match your proxies.",
    });
  }
  if (http.requestTimeoutMs === 0) {
    warnings.push({
      event: "config.public_request_timeout_off",
      message: "HTTP_REQUEST_TIMEOUT_MS=0 disables the request timeout: a slow client can hold a connection and its buffers indefinitely.",
    });
  }
  return warnings;
}

// The only place that talks to the server. The token lives in sessionStorage (gone with the tab) and goes out as a bearer
// header; it is never put in a URL. A 401 clears it and tells the app to show the login again.

const TOKEN_KEY = "petriflow-admin-token";

export class ApiError extends Error {
  constructor(kind, status, body) {
    super(kind);
    this.name = "ApiError";
    /** `network` (no answer), `unauthorized`, or `http`. */
    this.kind = kind;
    this.status = status;
    this.body = body;
  }
}

/** sessionStorage, or a copy in memory when the browser blocks it (the token then lives until the page is reloaded). */
function defaultStorage() {
  try {
    sessionStorage.getItem(TOKEN_KEY);
    return sessionStorage;
  } catch {
    const map = new Map();
    return {getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k)};
  }
}

export function createApi({fetchImpl = (...args) => fetch(...args), storage = defaultStorage(), onUnauthorized = () => {}} = {}) {
  const token = () => storage.getItem(TOKEN_KEY) ?? "";

  async function request(method, path, body) {
    const headers = {accept: "application/json"};
    if (token()) headers.authorization = `Bearer ${token()}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    let response;
    try {
      response = await fetchImpl(path, {method, headers, ...(body !== undefined ? {body: JSON.stringify(body)} : {}), cache: "no-store"});
    } catch {
      throw new ApiError("network", 0, null);
    }
    let data = null;
    let text;
    try {
      text = await response.text();
    } catch {
      throw new ApiError("network", 0, null);
    }
    if (text) {
      try { data = JSON.parse(text); } catch { data = null; }
    }
    if (response.status === 401) {
      storage.removeItem(TOKEN_KEY);
      onUnauthorized();
      throw new ApiError("unauthorized", 401, data);
    }
    if (!response.ok) throw new ApiError("http", response.status, data);
    return data;
  }

  const get = (path) => request("GET", path);
  return {
    setToken: (value) => storage.setItem(TOKEN_KEY, value),
    clearToken: () => storage.removeItem(TOKEN_KEY),

    info: () => get("/admin/info"),
    status: () => get("/admin/status"),
    cluster: () => get("/admin/cluster"),
    flags: () => get("/admin/flags"),
    versions: () => get("/admin/versions"),
    batches: () => get("/admin/batches"),

    putFlags: (query, body) => request("PUT", `/admin/flags${query}`, body),
    putMaintenance: (query, body) => request("PUT", `/admin/maintenance${query}`, body),
    putLogLevel: (query, body) => request("PUT", `/admin/log-level${query}`, body),
    clearLogLevel: (query) => request("DELETE", `/admin/log-level${query}`),
    drain: (query) => request("POST", `/admin/drain${query}`),
    resume: (query) => request("POST", `/admin/resume${query}`),
    restartGroovy: (query) => request("POST", `/admin/groovy/restart${query}`),
    deleteBatch: (ref) => request("DELETE", `/admin/batches/${encodeURIComponent(ref)}`),
    sweepBatches: () => request("POST", "/admin/batches/sweep"),
    purgeClient: (client) => request("POST", `/admin/batches/purge?client=${encodeURIComponent(client)}`),
    sync: () => request("POST", "/admin/petriflow/sync"),
  };
}

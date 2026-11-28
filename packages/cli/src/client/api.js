import { request } from "node:http";

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export async function apiRequest(server, path, options = {}) {
  const headers = { accept: "application/json" };
  if (server.token) headers.authorization = `Bearer ${server.token}`;

  let body;
  if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers["content-type"] = "application/json";
  }

  let response;
  try {
    response = await fetch(`${server.url}${path}`, {
      method: options.method ?? "GET",
      headers,
      body,
      signal: options.stream ? undefined : AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(`could not reach ${server.url}: ${error.message}`);
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    let message = text;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed.error === "string") message = parsed.error;
    } catch {
      // Keep the raw response text.
    }
    throw new ApiError(response.status, message || `HTTP ${response.status}`);
  }

  if (options.stream) return response;

  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

export function adminRequest(socketPath, method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = {};
    if (payload !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(payload);
    }

    const req = request({ socketPath, path, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = null;
        }

        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(parsed);
          return;
        }

        reject(new ApiError(res.statusCode, parsed?.error || text || `HTTP ${res.statusCode}`));
      });
    });

    req.on("error", (error) => {
      reject(new Error(`could not reach the local admin socket: ${error.message}`));
    });
    req.setTimeout(10_000, () => {
      req.destroy(new Error("admin request timed out"));
    });
    req.end(payload);
  });
}

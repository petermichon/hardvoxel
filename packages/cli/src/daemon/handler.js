import { createTokenRecord, hasScope, parseBearerToken, verifyToken } from "./auth.js";
import { SecretError, createSecretStore } from "./secrets.js";
import { validateConfig } from "../config.js";

const MAX_BODY_BYTES = 1024 * 1024;
const ALLOWED_SCOPES = new Set(["deploy", "read"]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJson(req) {
  let size = 0;
  const chunks = [];

  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, "request body is too large");
    }
    chunks.push(chunk);
  }

  if (size === 0) throw new HttpError(400, "request body is required");

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "request body must be valid JSON");
  }
}

function domainConflict(state, project, spec) {
  const desired = new Set();
  for (const service of Object.values(spec.services ?? {})) {
    if (service.domain) desired.add(service.domain);
  }
  if (desired.size === 0) return null;

  for (const record of state.listProjects()) {
    if (record.project === project || record.stopped_at) continue;

    for (const service of Object.values(record.spec.services ?? {})) {
      if (service.domain && desired.has(service.domain)) {
        return { domain: service.domain, project: record.project };
      }
    }
  }

  return null;
}

function audit(state, event) {
  try {
    state.recordAudit(event);
  } catch (error) {
    console.error(`hardvoxel-daemon: could not write audit event: ${error.message}`);
  }
}

function failAuth(state, limiter, address, detail) {
  const blocked = limiter.fail(address);
  audit(state, { action: "auth.failure", target: address, detail });
  if (blocked) {
    audit(state, {
      action: "auth.rate_limited",
      target: address,
      detail: "too many failed authentication attempts",
    });
  }
}

function requireToken(req, state, scope, limiter) {
  const address = clientAddress(req);
  if (limiter.blocked(address)) {
    throw new HttpError(429, "too many failed authentication attempts");
  }

  const token = parseBearerToken(req.headers.authorization);
  if (!token) {
    failAuth(state, limiter, address, "missing token");
    throw new HttpError(401, "missing bearer token");
  }

  const record = state.findToken(token.id);
  if (!record || !verifyToken(record, token.secret)) {
    failAuth(state, limiter, address, "invalid token");
    throw new HttpError(401, "invalid token");
  }

  limiter.reset(address);

  if (scope && !hasScope(record, scope)) {
    audit(state, {
      actor: record.name,
      action: "auth.denied",
      target: address,
      detail: `missing scope: ${scope}`,
    });
    throw new HttpError(403, `token lacks the ${scope} scope`);
  }

  state.touchToken(record.id);
  return record;
}

function clientAddress(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) {
    return forwarded.split(",")[0].trim();
  }
  return req.socket.remoteAddress || "unknown";
}

function createAuthLimiter({ maxFailures = 10, windowMs = 60_000 } = {}) {
  const failures = new Map();

  return {
    blocked(key) {
      const entry = failures.get(key);
      if (!entry) return false;
      if (Date.now() - entry.startedAt > windowMs) {
        failures.delete(key);
        return false;
      }
      return entry.count >= maxFailures;
    },
    fail(key) {
      const now = Date.now();
      const entry = failures.get(key);
      if (!entry || now - entry.startedAt > windowMs) {
        failures.set(key, { startedAt: now, count: 1 });
        return maxFailures === 1;
      }
      entry.count += 1;
      return entry.count === maxFailures;
    },
    reset(key) {
      failures.delete(key);
    },
  };
}

function decodePart(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, "invalid URL encoding");
  }
}

async function handleAdmin(req, res, parts, state, secretStore, runtime) {
  if (req.method === "POST" && parts.join("/") === "v1/admin/tokens") {
    const body = await readJson(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HttpError(400, "request body must be a JSON object");
    }

    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 64) {
      throw new HttpError(400, "name is required and must be at most 64 characters");
    }

    const rawScopes = body.scopes ?? ["deploy", "read"];
    if (!Array.isArray(rawScopes) || rawScopes.length === 0) {
      throw new HttpError(400, "scopes must be a non-empty array");
    }
    for (const scope of rawScopes) {
      if (typeof scope !== "string" || !ALLOWED_SCOPES.has(scope)) {
        throw new HttpError(400, "scopes may only contain deploy and read");
      }
    }
    const scopes = [...new Set(rawScopes)];

    const expiresInDays = body.expires_in_days === undefined ? 90 : body.expires_in_days;
    if (
      expiresInDays !== null &&
      (!Number.isInteger(expiresInDays) || expiresInDays < 1)
    ) {
      throw new HttpError(400, "expires_in_days must be a positive integer or null");
    }

    const record = createTokenRecord({ name, scopes, expiresInDays });
    state.createToken(record);
    audit(state, {
      actor: "local-admin",
      action: "token.create",
      target: record.name,
      detail: record.id,
    });

    return sendJson(res, 201, {
      id: record.id,
      token: record.token,
      name: record.name,
      scopes: record.scopes,
      expires_at: record.expiresAt,
    });
  }

  if (
    req.method === "POST" &&
    parts.length === 5 &&
    parts[0] === "v1" &&
    parts[1] === "admin" &&
    parts[2] === "tokens" &&
    parts[4] === "rotate"
  ) {
    const id = decodePart(parts[3]);
    if (!/^[a-f0-9]{16}$/.test(id)) throw new HttpError(400, "invalid token id");

    const existing = state.findToken(id);
    if (!existing) throw new HttpError(404, "token not found");
    if (existing.revoked_at) throw new HttpError(400, "token is already revoked");

    const body = await readJson(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HttpError(400, "request body must be a JSON object");
    }

    const expiresInDays = body.expires_in_days === undefined ? 90 : body.expires_in_days;
    if (
      expiresInDays !== null &&
      (!Number.isInteger(expiresInDays) || expiresInDays < 1)
    ) {
      throw new HttpError(400, "expires_in_days must be a positive integer or null");
    }

    let scopes;
    try {
      scopes = JSON.parse(existing.scopes);
    } catch {
      throw new HttpError(500, "stored token scopes are invalid");
    }

    const record = createTokenRecord({ name: existing.name, scopes, expiresInDays });
    state.createToken(record);
    state.revokeToken(id);
    audit(state, {
      actor: "local-admin",
      action: "token.rotate",
      target: existing.name,
      detail: `${record.id} <- ${id}`,
    });

    return sendJson(res, 201, {
      id: record.id,
      token: record.token,
      name: record.name,
      scopes: record.scopes,
      expires_at: record.expiresAt,
    });
  }

  if (req.method === "GET" && parts.join("/") === "v1/admin/tokens") {
    return sendJson(res, 200, { tokens: state.listTokens() });
  }

  if (
    req.method === "DELETE" &&
    parts.length === 4 &&
    parts[0] === "v1" &&
    parts[1] === "admin" &&
    parts[2] === "tokens"
  ) {
    const id = decodePart(parts[3]);
    if (!/^[a-f0-9]{16}$/.test(id)) throw new HttpError(400, "invalid token id");
    if (!state.findToken(id)) throw new HttpError(404, "token not found");
    state.revokeToken(id);
    audit(state, {
      actor: "local-admin",
      action: "token.revoke",
      target: id,
    });
    return sendJson(res, 200, { revoked: true });
  }

  if (req.method === "GET" && parts.join("/") === "v1/admin/audit") {
    const url = new URL(req.url || "/", "http://localhost");
    const limit = url.searchParams.get("limit") ?? 100;
    return sendJson(res, 200, { events: state.listAudit(limit) });
  }

  if (
    req.method === "GET" &&
    parts.length === 4 &&
    parts[0] === "v1" &&
    parts[1] === "admin" &&
    parts[2] === "secrets"
  ) {
    const project = decodePart(parts[3]);
    return sendJson(res, 200, { secrets: secretStore.list(project) });
  }

  if (
    req.method === "PUT" &&
    parts.length === 5 &&
    parts[0] === "v1" &&
    parts[1] === "admin" &&
    parts[2] === "secrets"
  ) {
    const project = decodePart(parts[3]);
    const name = decodePart(parts[4]);
    const body = await readJson(req);
    if (!body || typeof body !== "object" || typeof body.value !== "string") {
      throw new HttpError(400, "value is required");
    }

    const result = secretStore.set(project, name, body.value);
    audit(state, { actor: "local-admin", action: "secret.set", target: `${project}/${name}` });
    return sendJson(res, 200, { saved: true, name: result.name });
  }

  if (
    req.method === "DELETE" &&
    parts.length === 5 &&
    parts[0] === "v1" &&
    parts[1] === "admin" &&
    parts[2] === "secrets"
  ) {
    const project = decodePart(parts[3]);
    const name = decodePart(parts[4]);
    secretStore.remove(project, name);
    audit(state, {
      actor: "local-admin",
      action: "secret.remove",
      target: `${project}/${name}`,
    });
    return sendJson(res, 200, { removed: true });
  }

  if (
    req.method === "DELETE" &&
    parts.length === 6 &&
    parts[0] === "v1" &&
    parts[1] === "admin" &&
    parts[2] === "projects" &&
    parts[4] === "volumes"
  ) {
    const project = decodePart(parts[3]);
    const name = decodePart(parts[5]);
    if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name)) {
      throw new HttpError(400, "invalid volume name");
    }

    const record = state.getProject(project);
    if (!record) throw new HttpError(404, "project not found");

    const specs = [record.spec, state.latestSucceededDeployment(project)?.spec].filter(Boolean);
    const referenced = new Set();
    for (const spec of specs) {
      for (const service of Object.values(spec.services ?? {})) {
        for (const volume of service.volumes ?? []) {
          referenced.add(volume.split(":")[0]);
        }
      }
    }

    if (!referenced.has(name)) {
      throw new HttpError(409, "volume is not referenced by this project");
    }
    if (!runtime || typeof runtime.removeVolume !== "function") {
      throw new HttpError(500, "runtime is not configured");
    }

    try {
      await runtime.removeVolume(name);
    } catch (error) {
      if (error?.code === "not_found") throw new HttpError(404, "volume not found");
      if (error?.code === "conflict") throw new HttpError(409, "volume is still in use");
      throw error;
    }

    audit(state, { actor: "local-admin", action: "volume.remove", target: `${project}/${name}` });
    return sendJson(res, 200, { project, name, removed: true });
  }

  throw new HttpError(404, "not found");
}

async function handleApi(req, res, parts, state, deployer, runtime, limiter, controlHost) {
  const auth = (scope) => requireToken(req, state, scope, limiter);
  if (
    req.method === "POST" &&
    parts.length === 4 &&
    parts[0] === "v1" &&
    parts[1] === "projects" &&
    parts[3] === "apply"
  ) {
    const token = auth("deploy");
    const project = decodePart(parts[2]);
    const body = await readJson(req);

    let spec;
    try {
      spec = validateConfig(body, "request body", { mode: "daemon", controlHost });
    } catch (error) {
      throw new HttpError(400, error.message);
    }

    if (spec.project !== project) {
      throw new HttpError(
        400,
        `spec project "${spec.project}" does not match path project "${project}"`,
      );
    }

    const conflict = domainConflict(state, project, spec);
    if (conflict) {
      throw new HttpError(
        409,
        `domain "${conflict.domain}" is already used by project "${conflict.project}"`,
      );
    }

    const deployment = state.applyProject(project, spec);
    audit(state, {
      actor: token.name,
      action: "deployment.apply",
      target: project,
      detail: deployment.id,
    });

    if (!deployer) throw new HttpError(500, "deployer is not configured");
    Promise.resolve()
      .then(() => deployer.deploy(project, spec, deployment.id))
      .catch((error) => {
        console.error(`hardvoxel-daemon: deployment ${deployment.id} failed: ${error.message}`);
      });

    return sendJson(res, 202, {
      deployment_id: deployment.id,
      project,
      status: deployment.status,
    });
  }

  if (req.method === "GET" && parts.length === 2 && parts[0] === "v1" && parts[1] === "projects") {
    auth("read");
    return sendJson(res, 200, { projects: state.listProjects() });
  }

  if (req.method === "GET" && parts.length === 3 && parts[0] === "v1" && parts[1] === "projects") {
    auth("read");
    const project = decodePart(parts[2]);
    const record = state.getProject(project);
    if (!record) throw new HttpError(404, "project not found");
    return sendJson(res, 200, record);
  }

  if (
    req.method === "GET" &&
    parts.length === 4 &&
    parts[0] === "v1" &&
    parts[1] === "projects" &&
    parts[3] === "deployments"
  ) {
    auth("read");
    const project = decodePart(parts[2]);
    return sendJson(res, 200, { deployments: state.listDeployments(project) });
  }

  if (req.method === "GET" && parts.length === 3 && parts[0] === "v1" && parts[1] === "deployments") {
    auth("read");
    const id = decodePart(parts[2]);
    const deployment = state.getDeployment(id);
    if (!deployment) throw new HttpError(404, "deployment not found");
    return sendJson(res, 200, deployment);
  }

  if (req.method === "POST" && parts.length === 4 && parts[0] === "v1" && parts[1] === "projects") {
    const action = parts[3];
    const project = decodePart(parts[2]);

    if (action === "rollback") {
      const token = auth("deploy");
      if (!state.getProject(project)) throw new HttpError(404, "project not found");

      const body = await readJson(req);
      const deploymentId = body?.deployment_id;
      if (typeof deploymentId !== "string" || !deploymentId) {
        throw new HttpError(400, "deployment_id is required");
      }

      const target = state.getDeployment(deploymentId);
      if (!target || target.project !== project) {
        throw new HttpError(404, "deployment not found");
      }
      if (target.status !== "succeeded") {
        throw new HttpError(400, "only succeeded deployments can be rolled back");
      }

      const conflict = domainConflict(state, project, target.spec);
      if (conflict) {
        throw new HttpError(
          409,
          `domain "${conflict.domain}" is already used by project "${conflict.project}"`,
        );
      }
      if (!deployer) throw new HttpError(500, "deployer is not configured");

      const deployment = state.createDeployment(project, target.spec);
      audit(state, {
        actor: token.name,
        action: "deployment.rollback",
        target: project,
        detail: `${deployment.id} <- ${deploymentId}`,
      });
      Promise.resolve()
        .then(() =>
          deployer.deploy(project, target.spec, deployment.id, {
            images: target.image_digests ?? {},
          }),
        )
        .catch((error) => {
          console.error(
            `hardvoxel-daemon: rollback deployment ${deployment.id} failed: ${error.message}`,
          );
        });

      return sendJson(res, 202, {
        deployment_id: deployment.id,
        project,
        status: deployment.status,
      });
    }

    if (action === "stop") {
      const token = auth("deploy");
      if (!state.getProject(project)) throw new HttpError(404, "project not found");
      if (!deployer || typeof deployer.stop !== "function") {
        throw new HttpError(500, "deployer is not configured");
      }

      await deployer.stop(project);
      audit(state, { actor: token.name, action: "project.stop", target: project });
      return sendJson(res, 200, { project, stopped: true });
    }
  }

  if (req.method === "DELETE" && parts.length === 3 && parts[0] === "v1" && parts[1] === "projects") {
    const token = auth("deploy");
    const project = decodePart(parts[2]);
    if (!state.getProject(project)) throw new HttpError(404, "project not found");
    if (!deployer || typeof deployer.down !== "function") {
      throw new HttpError(500, "deployer is not configured");
    }

    await deployer.down(project);
    audit(state, { actor: token.name, action: "project.down", target: project });
    return sendJson(res, 200, { project, removed: true });
  }

  if (
    req.method === "GET" &&
    parts.length === 4 &&
    parts[0] === "v1" &&
    parts[1] === "projects" &&
    parts[3] === "logs"
  ) {
    auth("read");
    const project = decodePart(parts[2]);
    const url = new URL(req.url || "/", "http://localhost");
    const service = url.searchParams.get("service");
    if (!service) throw new HttpError(400, "service query parameter is required");

    const record = state.getProject(project);
    if (!record) throw new HttpError(404, "project not found");

    const containers = await runtime.listContainers(project);
    const container = containers
      .filter(
        (item) =>
          item.Config?.Labels?.["hardvoxel.service"] === service &&
          item.State?.Running !== false,
      )
      .sort((left, right) =>
        String(right.Created ?? "").localeCompare(String(left.Created ?? "")),
      )[0];

    if (!container) {
      throw new HttpError(404, `no running container for service "${service}"`);
    }

    const follow = ["1", "true"].includes(url.searchParams.get("follow") ?? "");
    const requestedTail = Number(url.searchParams.get("tail") ?? 200);
    const tail = Number.isInteger(requestedTail) && requestedTail > 0
      ? Math.min(requestedTail, 10_000)
      : 200;

    await streamLogs(res, runtime, container.Id, { follow, tail });
    return;
  }

  throw new HttpError(404, "not found");
}

function streamLogs(res, runtime, id, options) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = runtime.logs(id, options);
    } catch (error) {
      reject(error);
      return;
    }

    let started = false;
    let settled = false;

    const cleanup = () => {
      res.off("close", onClose);
      child.off("error", onError);
      child.off("close", onChildClose);
    };

    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };

    const onClose = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // The process may already have exited.
      }
    };

    const onError = (error) => {
      if (!started) finish(error);
      else res.destroy();
    };

    const onChildClose = () => {
      if (started) finish();
      else finish(new Error("logs process exited before producing output"));
    };

    child.once("spawn", () => {
      started = true;
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      child.stdout?.pipe(res);
      child.stderr?.pipe(res);
    });

    child.once("error", onError);
    child.once("close", onChildClose);
    res.once("close", onClose);
  });
}

export function createHandler({
  state,
  version,
  admin = false,
  deployer,
  runtime,
  secretRoot = "/var/lib/hardvoxel/secrets",
  controlHost = null,
}) {
  const limiter = createAuthLimiter();
  const secretStore = createSecretStore(secretRoot);

  return async function handler(req, res) {
    try {
      const url = new URL(req.url || "/", "http://localhost");
      const parts = url.pathname.split("/").filter(Boolean);

      if (
        req.method === "GET" &&
        parts.length === 2 &&
        parts[0] === "v1" &&
        parts[1] === "health"
      ) {
        return sendJson(res, 200, { status: "ok", version });
      }

      if (admin) return await handleAdmin(req, res, parts, state, secretStore, runtime);
      return await handleApi(req, res, parts, state, deployer, runtime, limiter, controlHost);
    } catch (error) {
      if (error instanceof HttpError) {
        const headers = error.status === 401 ? { "www-authenticate": "Bearer" } : {};
        return sendJson(res, error.status, { error: error.message }, headers);
      }

      if (error instanceof SecretError) {
        return sendJson(res, error.status, { error: error.message });
      }

      console.error("hardvoxel-daemon:", error);
      return sendJson(res, 500, { error: "internal error" });
    }
  };
}

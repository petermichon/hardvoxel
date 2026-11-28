import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDaemon } from "../src/daemon/server.js";

const spec = {
  version: 1,
  project: "my-app",
  services: {
    web: {
      image: "nginx:1.27-alpine",
      domain: "app.example.com",
      port: 80,
    },
  },
};

let dir;
let daemon;
let deployCalls;
let reconcileCalls;
let stopCalls;
let downCalls;
let removedVolumes;

function fakeRuntime() {
  return {
    async removeVolume(name) {
      removedVolumes.push(name);
    },
  };
}

function fakeDeployer() {
  return {
    async deploy(...args) {
      deployCalls.push(args);
    },
    async reconcile() {
      reconcileCalls += 1;
    },
    async stop(project) {
      stopCalls.push(project);
    },
    async down(project) {
      downCalls.push(project);
    },
  };
}

function unixRequest(socketPath, method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = {};
    if (payload) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(payload);
    }

    const req = request({ socketPath, path, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
      });
    });

    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function apiRequest(port, method, path, options = {}) {
  const headers = {};
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.token) headers.authorization = `Bearer ${options.token}`;

  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });

  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function createToken(scopes = ["deploy", "read"]) {
  const response = await unixRequest(daemon.adminSocket, "POST", "/v1/admin/tokens", {
    name: "test",
    scopes,
  });
  expect(response.status).toBe(201);
  return response.body.token;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "hardvoxel-daemon-"));
  deployCalls = [];
  reconcileCalls = 0;
  stopCalls = [];
  downCalls = [];
  removedVolumes = [];
  daemon = await createDaemon({
    statePath: join(dir, "state.db"),
    adminSocket: join(dir, "admin.sock"),
    secretRoot: join(dir, "secrets"),
    controlHost: "deploy.example.com",
    apiHost: "127.0.0.1",
    apiPort: 0,
    deployer: fakeDeployer(),
    runtime: fakeRuntime(),
  });
  await daemon.start();
});

afterEach(async () => {
  if (daemon) await daemon.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  daemon = undefined;
  dir = undefined;
});

describe("daemon skeleton", () => {
  test("serves health without a token", async () => {
    const response = await apiRequest(daemon.apiPort(), "GET", "/v1/health");
    expect(response.status).toBe(200);
    expect(response.body.status).toBe("ok");
  });

  test("reconciles routes on start", () => {
    expect(reconcileCalls).toBe(1);
  });

  test("rejects apply without a token", async () => {
    const response = await apiRequest(daemon.apiPort(), "POST", "/v1/projects/my-app/apply", {
      body: spec,
    });
    expect(response.status).toBe(401);
  });

  test("applies a spec and records a deployment", async () => {
    const token = await createToken();

    const applied = await apiRequest(daemon.apiPort(), "POST", "/v1/projects/my-app/apply", {
      token,
      body: spec,
    });
    expect(applied.status).toBe(202);
    expect(applied.body.project).toBe("my-app");
    expect(applied.body.status).toBe("pending");
    expect(applied.body.deployment_id).toBeString();
    expect(deployCalls).toHaveLength(1);
    expect(deployCalls[0][0]).toBe("my-app");

    const project = await apiRequest(daemon.apiPort(), "GET", "/v1/projects/my-app", { token });
    expect(project.status).toBe(200);
    expect(project.body.project).toBe("my-app");
    expect(project.body.spec.services.web.image).toBe("nginx:1.27-alpine");

    const deployment = await apiRequest(
      daemon.apiPort(),
      "GET",
      `/v1/deployments/${applied.body.deployment_id}`,
      { token },
    );
    expect(deployment.status).toBe(200);
    expect(deployment.body.status).toBe("pending");
    expect(deployment.body.spec.project).toBe("my-app");
  });

  test("lists projects for the read scope", async () => {
    const token = await createToken();
    const applied = await apiRequest(daemon.apiPort(), "POST", "/v1/projects/my-app/apply", {
      token,
      body: spec,
    });
    expect(applied.status).toBe(202);

    const listed = await apiRequest(daemon.apiPort(), "GET", "/v1/projects", { token });
    expect(listed.status).toBe(200);
    expect(listed.body.projects).toHaveLength(1);
    expect(listed.body.projects[0].project).toBe("my-app");
  });

  test("rejects apply with a read-only token", async () => {
    const token = await createToken(["read"]);
    const response = await apiRequest(daemon.apiPort(), "POST", "/v1/projects/my-app/apply", {
      token,
      body: spec,
    });
    expect(response.status).toBe(403);
  });

  test("rejects an invalid spec", async () => {
    const token = await createToken();
    const response = await apiRequest(daemon.apiPort(), "POST", "/v1/projects/my-app/apply", {
      token,
      body: { project: "my-app", services: {} },
    });
    expect(response.status).toBe(400);
  });

  test("rejects a spec for a different project", async () => {
    const token = await createToken();
    const response = await apiRequest(daemon.apiPort(), "POST", "/v1/projects/my-app/apply", {
      token,
      body: { ...spec, project: "other-app" },
    });
    expect(response.status).toBe(400);
  });

  test("rejects an app domain that equals the control-plane host", async () => {
    const token = await createToken();
    const response = await apiRequest(daemon.apiPort(), "POST", "/v1/projects/my-app/apply", {
      token,
      body: {
        ...spec,
        services: { web: { ...spec.services.web, domain: "deploy.example.com" } },
      },
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/control-plane hostname/);
  });

  test("rejects a domain already used by another project", async () => {
    const token = await createToken();
    const first = await apiRequest(daemon.apiPort(), "POST", "/v1/projects/my-app/apply", {
      token,
      body: spec,
    });
    expect(first.status).toBe(202);

    const second = await apiRequest(daemon.apiPort(), "POST", "/v1/projects/other-app/apply", {
      token,
      body: { ...spec, project: "other-app" },
    });
    expect(second.status).toBe(409);
    expect(second.body.error).toMatch(/already used by project "my-app"/);
  });

  test("rate limits repeated invalid tokens", async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await apiRequest(daemon.apiPort(), "GET", "/v1/projects", {
        token: "hv_0000000000000000_bad",
      });
      expect(response.status).toBe(401);
    }

    const blocked = await apiRequest(daemon.apiPort(), "GET", "/v1/projects", {
      token: "hv_0000000000000000_bad",
    });
    expect(blocked.status).toBe(429);

    const stillBlocked = await apiRequest(daemon.apiPort(), "GET", "/v1/projects", {
      token: "hv_0000000000000000_bad",
    });
    expect(stillBlocked.status).toBe(429);

    const audit = await unixRequest(daemon.adminSocket, "GET", "/v1/admin/audit");
    expect(audit.status).toBe(200);
    expect(audit.body.events.some((event) => event.action === "auth.failure")).toBe(true);
    expect(
      audit.body.events.filter((event) => event.action === "auth.rate_limited"),
    ).toHaveLength(1);
  });

  test("records deployment and token audit events", async () => {
    const token = await createToken();
    await apiRequest(daemon.apiPort(), "POST", "/v1/projects/my-app/apply", {
      token,
      body: spec,
    });

    const audit = await unixRequest(daemon.adminSocket, "GET", "/v1/admin/audit");
    expect(audit.status).toBe(200);

    expect(
      audit.body.events.some(
        (event) => event.action === "token.create" && event.actor === "local-admin",
      ),
    ).toBe(true);
    expect(
      audit.body.events.some(
        (event) => event.action === "deployment.apply" && event.actor === "test",
      ),
    ).toBe(true);
  });

  test("rejects an unknown token", async () => {
    const response = await apiRequest(daemon.apiPort(), "GET", "/v1/projects/my-app", {
      token: "hv_0000000000000000_nope",
    });
    expect(response.status).toBe(401);
  });

  test("lists and revokes tokens over the admin socket", async () => {
    const token = await createToken();

    const listed = await unixRequest(daemon.adminSocket, "GET", "/v1/admin/tokens");
    expect(listed.status).toBe(200);
    expect(listed.body.tokens).toHaveLength(1);
    expect(listed.body.tokens[0].name).toBe("test");

    const revoked = await unixRequest(
      daemon.adminSocket,
      "DELETE",
      `/v1/admin/tokens/${listed.body.tokens[0].id}`,
    );
    expect(revoked.status).toBe(200);

    const after = await apiRequest(daemon.apiPort(), "GET", "/v1/projects/my-app", { token });
    expect(after.status).toBe(401);
  });

  test("rotates a token and revokes the previous value", async () => {
    const token = await createToken();
    const listed = await unixRequest(daemon.adminSocket, "GET", "/v1/admin/tokens");
    const id = listed.body.tokens[0].id;

    const rotated = await unixRequest(
      daemon.adminSocket,
      "POST",
      `/v1/admin/tokens/${id}/rotate`,
      { expires_in_days: 30 },
    );
    expect(rotated.status).toBe(201);
    expect(rotated.body.name).toBe("test");
    expect(rotated.body.scopes).toEqual(["deploy", "read"]);
    expect(rotated.body.token).not.toBe(token);

    const old = await apiRequest(daemon.apiPort(), "GET", "/v1/projects", { token });
    expect(old.status).toBe(401);

    const next = await apiRequest(daemon.apiPort(), "GET", "/v1/projects", {
      token: rotated.body.token,
    });
    expect(next.status).toBe(200);

    const audit = await unixRequest(daemon.adminSocket, "GET", "/v1/admin/audit");
    expect(audit.body.events.some((event) => event.action === "token.rotate")).toBe(true);
  });

  test("stops a project", async () => {
    const token = await createToken();
    await apiRequest(daemon.apiPort(), "POST", "/v1/projects/my-app/apply", {
      token,
      body: spec,
    });

    const response = await apiRequest(daemon.apiPort(), "POST", "/v1/projects/my-app/stop", {
      token,
    });
    expect(response.status).toBe(200);
    expect(response.body.stopped).toBe(true);
    expect(stopCalls).toEqual(["my-app"]);
  });

  test("removes a project", async () => {
    const token = await createToken();
    await apiRequest(daemon.apiPort(), "POST", "/v1/projects/my-app/apply", {
      token,
      body: spec,
    });

    const response = await apiRequest(daemon.apiPort(), "DELETE", "/v1/projects/my-app", {
      token,
    });
    expect(response.status).toBe(200);
    expect(response.body.removed).toBe(true);
    expect(downCalls).toEqual(["my-app"]);
  });

  test("creates a new deployment from a succeeded snapshot on rollback", async () => {
    const token = await createToken();
    const applied = await apiRequest(daemon.apiPort(), "POST", "/v1/projects/my-app/apply", {
      token,
      body: spec,
    });
    expect(applied.status).toBe(202);
    daemon.state.updateDeployment(applied.body.deployment_id, "succeeded");
    daemon.state.setDeploymentDigests(applied.body.deployment_id, {
      web: "nginx@sha256:abc",
    });

    const rolled = await apiRequest(
      daemon.apiPort(),
      "POST",
      "/v1/projects/my-app/rollback",
      {
        token,
        body: { deployment_id: applied.body.deployment_id },
      },
    );

    expect(rolled.status).toBe(202);
    expect(rolled.body.deployment_id).not.toBe(applied.body.deployment_id);
    expect(deployCalls).toHaveLength(2);
    expect(deployCalls[1][3]).toEqual({ images: { web: "nginx@sha256:abc" } });
  });

  test("rejects rollback to a deployment that did not succeed", async () => {
    const token = await createToken();
    const applied = await apiRequest(daemon.apiPort(), "POST", "/v1/projects/my-app/apply", {
      token,
      body: spec,
    });

    const rolled = await apiRequest(
      daemon.apiPort(),
      "POST",
      "/v1/projects/my-app/rollback",
      {
        token,
        body: { deployment_id: applied.body.deployment_id },
      },
    );

    expect(rolled.status).toBe(400);
  });

  test("stores, lists, and removes secrets over the admin socket", async () => {
    const saved = await unixRequest(
      daemon.adminSocket,
      "PUT",
      "/v1/admin/secrets/my-app/db_password",
      { value: "s3cret" },
    );
    expect(saved.status).toBe(200);

    const path = join(dir, "secrets", "my-app", "db_password");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).toBe("s3cret");

    const listed = await unixRequest(
      daemon.adminSocket,
      "GET",
      "/v1/admin/secrets/my-app",
    );
    expect(listed.status).toBe(200);
    expect(listed.body.secrets.map((secret) => secret.name)).toEqual(["db_password"]);

    const removed = await unixRequest(
      daemon.adminSocket,
      "DELETE",
      "/v1/admin/secrets/my-app/db_password",
    );
    expect(removed.status).toBe(200);

    const after = await unixRequest(
      daemon.adminSocket,
      "GET",
      "/v1/admin/secrets/my-app",
    );
    expect(after.body.secrets).toEqual([]);
  });

  test("deletes a referenced volume over the admin socket", async () => {
    const token = await createToken();
    await apiRequest(daemon.apiPort(), "POST", "/v1/projects/my-app/apply", {
      token,
      body: {
        ...spec,
        services: {
          web: { ...spec.services.web, volumes: ["data:/data"] },
        },
      },
    });

    const removed = await unixRequest(
      daemon.adminSocket,
      "DELETE",
      "/v1/admin/projects/my-app/volumes/data",
    );
    expect(removed.status).toBe(200);
    expect(removedVolumes).toEqual(["data"]);

    const rejected = await unixRequest(
      daemon.adminSocket,
      "DELETE",
      "/v1/admin/projects/my-app/volumes/other",
    );
    expect(rejected.status).toBe(409);

    const audit = await unixRequest(daemon.adminSocket, "GET", "/v1/admin/audit");
    expect(
      audit.body.events.some(
        (event) => event.action === "volume.remove" && event.target === "my-app/data",
      ),
    ).toBe(true);
  });

  test("keeps the applied spec across a restart", async () => {
    const token = await createToken();
    const applied = await apiRequest(daemon.apiPort(), "POST", "/v1/projects/my-app/apply", {
      token,
      body: spec,
    });
    expect(applied.status).toBe(202);

    await daemon.close();
    daemon = await createDaemon({
      statePath: join(dir, "state.db"),
      adminSocket: join(dir, "admin.sock"),
      secretRoot: join(dir, "secrets"),
      controlHost: "deploy.example.com",
      apiHost: "127.0.0.1",
      apiPort: 0,
      deployer: fakeDeployer(),
    });
    await daemon.start();

    const project = await apiRequest(daemon.apiPort(), "GET", "/v1/projects/my-app", { token });
    expect(project.status).toBe(200);
    expect(project.body.spec.services.web.image).toBe("nginx:1.27-alpine");
  });
});

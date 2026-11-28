import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { adminRequest, apiRequest, ApiError } from "../src/client/api.js";
import {
  normalizeUrl,
  readCliConfig,
  resolveServer,
  writeCliConfig,
} from "../src/client/config.js";
import { main, parseArgs } from "../src/main.js";

let dir;
let savedUrl;
let savedToken;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hardvoxel-cli-"));
  process.env.HARDVOXEL_CONFIG = join(dir, "config.json");
  savedUrl = process.env.HARDVOXEL_URL;
  savedToken = process.env.HARDVOXEL_TOKEN;
});

afterEach(() => {
  if (savedUrl === undefined) delete process.env.HARDVOXEL_URL;
  else process.env.HARDVOXEL_URL = savedUrl;
  if (savedToken === undefined) delete process.env.HARDVOXEL_TOKEN;
  else process.env.HARDVOXEL_TOKEN = savedToken;
  delete process.env.HARDVOXEL_CONFIG;
  rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function listen(server, socketPath) {
  return new Promise((resolve) => {
    if (socketPath) server.listen(socketPath, resolve);
    else server.listen(0, "127.0.0.1", resolve);
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

describe("CLI config", () => {
  test("normalizes URLs", () => {
    expect(normalizeUrl("deploy.example.com")).toBe("https://deploy.example.com");
    expect(normalizeUrl("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787");
    expect(() => normalizeUrl("ftp://example.com")).toThrow(/http or https/);
  });

  test("writes a private config and resolves a server", () => {
    writeCliConfig({
      default: "prod",
      servers: {
        prod: { url: "https://deploy.example.com", token: "hv_test", ssh: "root@host" },
      },
    });

    const path = process.env.HARDVOXEL_CONFIG;
    expect(statSync(path).mode & 0o777).toBe(0o600);

    const config = readCliConfig();
    expect(resolveServer(config)).toEqual({
      name: "prod",
      url: "https://deploy.example.com",
      token: "hv_test",
      ssh: "root@host",
    });
  });

  test("does not print tokens from server list --json", async () => {
    writeCliConfig({
      default: "prod",
      servers: {
        prod: { url: "https://deploy.example.com", token: "hv_secret" },
      },
    });

    const lines = [];
    const spy = spyOn(console, "log").mockImplementation((line) => lines.push(String(line)));
    try {
      await main(["server", "list", "--json"]);
    } finally {
      spy.mockRestore();
    }

    const output = lines.join("\n");
    expect(output).toContain("https://deploy.example.com");
    expect(output).not.toContain("hv_secret");
  });
});

describe("API client", () => {
  test("sends bearer tokens and parses JSON", async () => {
    let authorization;
    const server = createServer((req, res) => {
      authorization = req.headers.authorization;
      json(res, 200, { projects: [] });
    });
    await listen(server);

    try {
      const result = await apiRequest(
        { url: `http://127.0.0.1:${server.address().port}`, token: "hv_test" },
        "/v1/projects",
      );
      expect(result).toEqual({ projects: [] });
      expect(authorization).toBe("Bearer hv_test");
    } finally {
      await close(server);
    }
  });

  test("turns an error response into ApiError", async () => {
    const server = createServer((req, res) => json(res, 401, { error: "invalid token" }));
    await listen(server);

    try {
      await expect(
        apiRequest({ url: `http://127.0.0.1:${server.address().port}`, token: "bad" }, "/v1/projects"),
      ).rejects.toMatchObject({ status: 401, message: "invalid token" });
    } finally {
      await close(server);
    }
  });

  test("calls the local admin socket", async () => {
    const socketPath = join(dir, "admin.sock");
    const server = createServer((req, res) => {
      expect(req.method).toBe("POST");
      expect(req.url).toBe("/v1/admin/tokens");
      json(res, 201, { token: "hv_created", name: "test", scopes: ["deploy"] });
    });
    await listen(server, socketPath);

    try {
      const result = await adminRequest(socketPath, "POST", "/v1/admin/tokens", {
        name: "test",
      });
      expect(result.token).toBe("hv_created");
    } finally {
      await close(server);
    }
  });
});

describe("CLI arguments", () => {
  test("parses global flags", () => {
    const { flags, positional } = parseArgs([
      "up",
      "--json",
      "--server",
      "prod",
      "--config",
      "custom.json",
    ]);
    expect(positional).toEqual(["up"]);
    expect(flags.json).toBe(true);
    expect(flags.server).toBe("prod");
    expect(flags.config).toBe("custom.json");
  });

  test("parses admin token flags", () => {
    const { flags, positional } = parseArgs([
      "admin",
      "token",
      "create",
      "--name",
      "laptop",
      "--scopes",
      "deploy,read",
      "--expires-in-days",
      "none",
    ]);
    expect(positional).toEqual(["admin", "token", "create"]);
    expect(flags.name).toBe("laptop");
    expect(flags.scopes).toBe("deploy,read");
    expect(flags.expiresInDays).toBe(null);
  });

  test("parses --no-expiry", () => {
    const { flags } = parseArgs(["admin", "token", "create", "--name", "ci", "--no-expiry"]);
    expect(flags.expiresInDays).toBe(null);
    expect(flags.noExpiry).toBe(true);
  });
});

describe("CLI up and status", () => {
  test("applies a config and waits for the deployment", async () => {
    const server = createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/projects/my-app/apply") {
        json(res, 202, { deployment_id: "d1", project: "my-app", status: "pending" });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/deployments/d1") {
        json(res, 200, {
          id: "d1",
          project: "my-app",
          status: "succeeded",
          created_at: "2026-01-01T00:00:00.000Z",
          error: null,
        });
        return;
      }
      json(res, 404, { error: "not found" });
    });
    await listen(server);

    const configPath = join(dir, "hardvoxel.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        project: "my-app",
        services: { web: { image: "nginx:1.27-alpine" } },
      }),
    );

    process.env.HARDVOXEL_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.HARDVOXEL_TOKEN = "hv_test";

    try {
      await main(["up", "--config", configPath, "--json"]);
    } finally {
      await close(server);
    }
  });

  test("removes a project", async () => {
    const server = createServer((req, res) => {
      if (req.method === "DELETE" && req.url === "/v1/projects/my-app") {
        json(res, 200, { project: "my-app", removed: true });
        return;
      }
      json(res, 404, { error: "not found" });
    });
    await listen(server);

    process.env.HARDVOXEL_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.HARDVOXEL_TOKEN = "hv_test";

    try {
      await main(["down", "my-app", "--json"]);
    } finally {
      await close(server);
    }
  });

  test("rolls back to a succeeded deployment", async () => {
    const server = createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/projects/my-app/rollback") {
        json(res, 202, { deployment_id: "d2", project: "my-app", status: "pending" });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/deployments/d2") {
        json(res, 200, {
          id: "d2",
          project: "my-app",
          status: "succeeded",
          created_at: "2026-01-01T00:00:00.000Z",
          error: null,
        });
        return;
      }
      json(res, 404, { error: "not found" });
    });
    await listen(server);

    process.env.HARDVOXEL_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.HARDVOXEL_TOKEN = "hv_test";

    try {
      await main(["rollback", "d1", "--project", "my-app", "--json"]);
    } finally {
      await close(server);
    }
  });

  test("prints status as JSON", async () => {
    const server = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/projects/my-app") {
        json(res, 200, {
          project: "my-app",
          spec: {
            version: 1,
            project: "my-app",
            services: { web: { image: "nginx:1.27-alpine", domain: null, strategy: "rolling" } },
          },
          spec_hash: "abc",
          updated_at: "2026-01-01T00:00:00.000Z",
        });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/projects/my-app/deployments") {
        json(res, 200, {
          deployments: [
            {
              id: "d1",
              project: "my-app",
              status: "succeeded",
              created_at: "2026-01-01T00:00:00.000Z",
              error: null,
            },
          ],
        });
        return;
      }
      json(res, 404, { error: "not found" });
    });
    await listen(server);

    process.env.HARDVOXEL_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.HARDVOXEL_TOKEN = "hv_test";

    try {
      await main(["status", "my-app", "--json"]);
    } finally {
      await close(server);
    }
  });
});

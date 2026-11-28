import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildAppRoute, createCaddyIngress } from "../src/daemon/ingress.js";

describe("buildAppRoute", () => {
  test("builds a host route set for Caddy", () => {
    expect(
      buildAppRoute([{ host: "app.example.com", upstream: "10.0.0.2:80" }], "hardvoxel-apps"),
    ).toEqual({
      "@id": "hardvoxel-apps",
      handle: [
        {
          handler: "subroute",
          routes: [
            {
              match: [{ host: ["app.example.com"] }],
              handle: [
                {
                  handler: "reverse_proxy",
                  upstreams: [{ dial: "10.0.0.2:80" }],
                },
              ],
            },
            {
              handle: [{ handler: "static_response", status_code: 404 }],
            },
          ],
        },
      ],
    });
  });
});

describe("createCaddyIngress", () => {
  test("posts the app route set to the Caddy admin API", async () => {
    const calls = [];
    const ingress = createCaddyIngress({
      adminUrl: "http://caddy:2019/",
      routeId: "hardvoxel-apps",
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return { ok: true, status: 200, text: async () => "" };
      },
    });

    await ingress.setRoutes([{ host: "app.example.com", upstream: "10.0.0.2:80" }]);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://caddy:2019/id/hardvoxel-apps");
    expect(calls[0].options.method).toBe("PATCH");
    expect(JSON.parse(calls[0].options.body)).toEqual(
      buildAppRoute([{ host: "app.example.com", upstream: "10.0.0.2:80" }], "hardvoxel-apps"),
    );
  });

  test("rejects a non-success response", async () => {
    const ingress = createCaddyIngress({
      fetchImpl: async () => ({ ok: false, status: 500, text: async () => "boom" }),
    });

    await expect(ingress.setRoutes([])).rejects.toThrow(/500/);
  });

  test("posts the app route set over a Unix socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hardvoxel-ingress-"));
    const socketPath = join(dir, "admin.sock");
    const calls = [];

    const server = createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        calls.push({
          method: req.method,
          url: req.url,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(200);
        res.end();
      });
    });

    await new Promise((resolve) => server.listen(socketPath, resolve));

    try {
      const ingress = createCaddyIngress({ adminSocket: socketPath, routeId: "hardvoxel-apps" });
      await ingress.setRoutes([{ host: "app.example.com", upstream: "10.0.0.2:80" }]);

      expect(calls).toHaveLength(1);
      expect(calls[0].method).toBe("PATCH");
      expect(calls[0].url).toBe("/id/hardvoxel-apps");
      expect(JSON.parse(calls[0].body)).toEqual(
        buildAppRoute([{ host: "app.example.com", upstream: "10.0.0.2:80" }], "hardvoxel-apps"),
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { describe, expect, test } from "bun:test";

import { parseArgs } from "../src/daemon/main.js";

describe("daemon arguments", () => {
  test("parses a Unix-socket Caddy admin address", () => {
    const options = parseArgs([
      "--state",
      "/tmp/state.db",
      "--admin-socket",
      "/tmp/admin.sock",
      "--caddy-admin",
      "unix//run/hardvoxel-caddy/admin.sock",
    ]);

    expect(options.caddyAdminSocket).toBe("/run/hardvoxel-caddy/admin.sock");
    expect(options.caddyAdminUrl).toBe(null);
  });

  test("parses an HTTP Caddy admin URL", () => {
    const options = parseArgs(["--caddy-admin", "http://127.0.0.1:2019"]);

    expect(options.caddyAdminUrl).toBe("http://127.0.0.1:2019");
    expect(options.caddyAdminSocket).toBe(null);
  });
});

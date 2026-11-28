import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = fileURLToPath(new URL("../../..", import.meta.url));

test("installer is syntactically valid", () => {
  const result = spawnSync("bash", ["-n", "install.sh"], { cwd: root, encoding: "utf8" });
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
});

test("installer pins and verifies both binaries", () => {
  const script = readFileSync(join(root, "install.sh"), "utf8");
  const nodeSha = script.match(/NODE_SHA_X64="([a-f0-9]+)"/)?.[1];
  const caddySha = script.match(/CADDY_SHA_AMD64="([a-f0-9]+)"/)?.[1];

  expect(nodeSha).toHaveLength(64);
  expect(caddySha).toHaveLength(128);
  expect(script).toContain("sha256sum -c");
  expect(script).toContain("sha512sum -c");
});

test("Caddy bootstrap has the static control and app routes", () => {
  const config = JSON.parse(readFileSync(join(root, "deploy/caddy/caddy.example.json"), "utf8"));
  const routes = config.apps.http.servers.srv0.routes;

  expect(routes.map((route) => route["@id"])).toEqual([
    "hardvoxel-control",
    "hardvoxel-apps",
  ]);
  expect(config.admin.listen).toBe("unix//run/hardvoxel-caddy/admin.sock");
});

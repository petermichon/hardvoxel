import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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

test("installer supports versioned releases and in-place upgrades", () => {
  const script = readFileSync(join(root, "install.sh"), "utf8");

  expect(script).toContain("--upgrade");
  expect(script).toContain('RELEASES_DIR="${INSTALL_ROOT}/releases"');
  expect(script).toContain('CURRENT_LINK="${INSTALL_ROOT}/current"');
  expect(script).toContain("/opt/hardvoxel/current/bin/hardvoxel.js");
  expect(script).toContain("VACUUM INTO");
  expect(script).toContain("restore_state");
  expect(script).toContain("switch_release");
  expect(script).toContain("HARDVOXEL_SHA256");
});

test("release helpers create, migrate, and switch releases", () => {
  const dir = mkdtempSync(join(tmpdir(), "hardvoxel-installer-"));

  try {
    const testScript = `
set -euo pipefail
source "$1/install.sh"

INSTALL_ROOT="$2/opt"
RELEASES_DIR="$INSTALL_ROOT/releases"
CURRENT_LINK="$INSTALL_ROOT/current"
APP_DIR="$INSTALL_ROOT/app"
SOURCE_DIR="$2/source"
TMP="$2/tmp"
RELEASE_VERSION="1.2.3"
SOURCE_REF="local"
UPGRADE=1

mkdir -p "$SOURCE_DIR/packages/cli/bin" "$SOURCE_DIR/packages/cli/src" "$TMP"
printf '#!/usr/bin/env node\\n' >"$SOURCE_DIR/packages/cli/bin/hardvoxel.js"
printf '{"name":"@hardvoxel/cli","version":"1.2.3"}\\n' >"$SOURCE_DIR/packages/cli/package.json"

install_release
test -f "$RELEASE_DIR/package.json"
test -f "$RELEASE_DIR/bin/hardvoxel.js"
test -f "$RELEASE_DIR/release.json"

mkdir -p "$APP_DIR/bin"
printf 'legacy\\n' >"$APP_DIR/bin/hardvoxel.js"

prepare_current
test -L "$CURRENT_LINK"
test ! -d "$APP_DIR"
test -d "$PREVIOUS_RELEASE"

switch_release "$RELEASE_DIR"
test "$(readlink -f "$CURRENT_LINK")" = "$(readlink -f "$RELEASE_DIR")"

test "$(sanitize_release_name 'feature/foo bar')" = "feature-foo-bar"

STATE_DIR="$2/state"
NODE_DIR="$2/node"
ADMIN_GROUP="hardvoxel"
mkdir -p "$STATE_DIR" "$NODE_DIR/bin"
ln -sf "$(command -v node)" "$NODE_DIR/bin/node"
systemctl() { return 0; }
chown() { return 0; }
export -f systemctl chown

cat >"$2/seed.mjs" <<'JS'
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[2]);
db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT)");
db.prepare("INSERT INTO t (value) VALUES (?)").run("kept");
db.close();
JS
"$NODE_DIR/bin/node" "$2/seed.mjs" "$STATE_DIR/state.db"

backup_state
test -f "$BACKUP_DIR/state.db"

cat >"$2/mutate.mjs" <<'JS'
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[2]);
db.exec("DROP TABLE t");
db.close();
JS
"$NODE_DIR/bin/node" "$2/mutate.mjs" "$STATE_DIR/state.db"

restore_state
test -f "$STATE_DIR/state.db"

cat >"$2/check.mjs" <<'JS'
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[2]);
const row = db.prepare("SELECT value FROM t").get();
process.stdout.write(row?.value ?? "");
db.close();
JS
test "$("$NODE_DIR/bin/node" "$2/check.mjs" "$STATE_DIR/state.db")" = "kept"

CONFIG_DIR="$2/config"
mkdir -p "$CONFIG_DIR"
cat >"$CONFIG_DIR/caddy.json" <<'JSON'
{
  "apps": {
    "http": {
      "servers": {
        "srv0": {
          "routes": [
            { "@id": "hardvoxel-control", "match": [{ "host": ["deploy.example.com"] }] }
          ]
        }
      }
    }
  }
}
JSON
CONTROL_HOST=""
write_control_host
test "$(cat "$CONFIG_DIR/control-host")" = "deploy.example.com"
`;

    const result = spawnSync("bash", ["-c", testScript, "bash", root, dir], {
      encoding: "utf8",
    });

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

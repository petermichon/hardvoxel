import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { StateStore } from "../src/daemon/state.js";

const spec = {
  version: 1,
  project: "my-app",
  services: { web: { image: "nginx:1.27-alpine" } },
};

let dir;
let state;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hardvoxel-state-"));
  state = new StateStore(join(dir, "state.db"));
});

afterEach(() => {
  state.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("schema migrations", () => {
  test("records the current schema version", () => {
    const version = state.db
      .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
      .get();
    expect(version.value).toBe("2");
  });

  test("refuses a database written by a newer release", () => {
    const path = join(dir, "newer.db");
    const newer = new StateStore(path);
    newer.db.prepare("UPDATE meta SET value = '99' WHERE key = 'schema_version'").run();
    newer.close();

    expect(() => new StateStore(path)).toThrow(/newer than this release/);
  });
});

describe("deployment retention", () => {  test("prunes the oldest finished deployments beyond the keep count", () => {
    const first = state.applyProject("my-app", spec);
    state.updateDeployment(first.id, "succeeded");
    const second = state.applyProject("my-app", spec);
    state.updateDeployment(second.id, "succeeded");
    const third = state.applyProject("my-app", spec);

    const future = Date.now() + 31 * 86_400_000;
    const removed = state.pruneDeployments("my-app", { keep: 2, maxAgeDays: 30, now: future });

    expect(removed).toBe(1);
    expect(state.getDeployment(first.id)).toBeNull();
    expect(state.getDeployment(second.id)).not.toBeNull();
    expect(state.getDeployment(third.id)).not.toBeNull();
  });

  test("never prunes an unfinished deployment", () => {
    const pending = state.applyProject("my-app", spec);
    const first = state.applyProject("my-app", spec);
    state.updateDeployment(first.id, "succeeded");
    const second = state.applyProject("my-app", spec);
    state.updateDeployment(second.id, "succeeded");

    const future = Date.now() + 31 * 86_400_000;
    const removed = state.pruneDeployments("my-app", { keep: 2, maxAgeDays: 30, now: future });

    expect(removed).toBe(0);
    expect(state.getDeployment(pending.id)).not.toBeNull();
  });

  test("keeps finished deployments inside the age window", () => {
    const first = state.applyProject("my-app", spec);
    state.updateDeployment(first.id, "succeeded");
    const second = state.applyProject("my-app", spec);
    state.updateDeployment(second.id, "succeeded");

    const removed = state.pruneDeployments("my-app", { keep: 1, maxAgeDays: 30 });

    expect(removed).toBe(0);
    expect(state.getDeployment(first.id)).not.toBeNull();
  });
});

describe("audit retention", () => {
  test("keeps the newest events up to the limit", () => {
    state.recordAudit({ action: "first" });
    state.recordAudit({ action: "second" });
    state.recordAudit({ action: "third" });

    state.pruneAudit({ keep: 2 });

    expect(state.listAudit().map((event) => event.action)).toEqual(["third", "second"]);
  });

  test("drops events older than the age window", () => {
    state.recordAudit({ action: "old" });

    const future = Date.now() + 91 * 86_400_000;
    state.pruneAudit({ keep: 100, maxAgeDays: 90, now: future });

    expect(state.listAudit()).toEqual([]);
  });
});

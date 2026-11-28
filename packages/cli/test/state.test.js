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

describe("deployment retention", () => {
  test("prunes the oldest finished deployments beyond the keep count", () => {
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

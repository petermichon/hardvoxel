import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDeployer } from "../src/daemon/deployer.js";
import { containerName } from "../src/daemon/runtime.js";
import { StateStore } from "../src/daemon/state.js";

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
let state;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hardvoxel-deployer-"));
  state = new StateStore(join(dir, "state.db"));
});

afterEach(() => {
  state.close();
  rmSync(dir, { recursive: true, force: true });
});

function fakeRuntime({ containers = [], ip = "10.0.0.2", containersByProject = null } = {}) {
  const events = [];

  return {
    events,
    async ensureNetwork(project) {
      events.push(["ensureNetwork", project]);
    },
    async pull(image) {
      events.push(["pull", image]);
    },
    async imageDigest(image) {
      events.push(["imageDigest", image]);
      return `sha256:${image}`;
    },
    async create(container) {
      events.push(["create", container]);
      return `id-${container.name}`;
    },
    async start(id) {
      events.push(["start", id]);
    },
    async stop(id) {
      events.push(["stop", id]);
      const container = containers.find((item) => item.Id === id);
      if (container) container.State = { ...container.State, Running: false };
    },
    async remove(id) {
      events.push(["remove", id]);
      const index = containers.findIndex((item) => item.Id === id);
      if (index >= 0) containers.splice(index, 1);
    },
    async removeNetwork(project) {
      events.push(["removeNetwork", project]);
    },
    async inspect(id) {
      events.push(["inspect", id]);
      return {
        Id: id,
        State: { Running: true },
        NetworkSettings: {
          Networks: { "hv-my-app": { IPAddress: ip } },
          Ports: { "80/tcp": [{ HostIp: "127.0.0.1", HostPort: "18080" }] },
        },
      };
    },
    async listContainers(project) {
      events.push(["listContainers", project]);
      return containersByProject ? (containersByProject[project] ?? []) : containers;
    },
  };
}

function fakeIngress() {
  const events = [];
  return {
    events,
    async setRoutes(routes) {
      events.push(["routes", routes]);
    },
  };
}

function makeDeployer(runtime, ingress, healthCheck = async () => {}) {
  return createDeployer({
    state,
    runtime,
    ingress,
    secretRoot: join(dir, "secrets"),
    secretRunRoot: join(dir, "run"),
    healthCheck,
    logger: { warn: () => {} },
  });
}

describe("deployer", () => {
  test("deploys a service, routes it, and removes the old container", async () => {
    const old = {
      Id: "old-id",
      Name: "/hv-my-app-web-old",
      Config: { Labels: { "hardvoxel.service": "web" } },
    };
    const runtime = fakeRuntime({ containers: [old] });
    const ingress = fakeIngress();
    const deployer = makeDeployer(runtime, ingress);

    const { id } = state.applyProject("my-app", spec);
    await deployer.deploy("my-app", spec, id);

    const deployment = state.getDeployment(id);
    expect(deployment.status).toBe("succeeded");
    expect(deployment.image_digests).toEqual({ web: "sha256:nginx:1.27-alpine" });

    expect(ingress.events).toEqual([
      ["routes", [{ host: "app.example.com", upstream: "127.0.0.1:18080" }]],
    ]);

    expect(runtime.events.map(([name]) => name)).toEqual([
      "ensureNetwork",
      "listContainers",
      "pull",
      "imageDigest",
      "create",
      "start",
      "inspect",
      "listContainers",
      "stop",
      "remove",
    ]);
    expect(runtime.events.at(-1)).toEqual(["remove", "old-id"]);

    const create = runtime.events.find(([name]) => name === "create")[1];
    expect(create.labels["hardvoxel.project"]).toBe("my-app");
    expect(create.labels["hardvoxel.service"]).toBe("web");
    expect(create.aliases).toEqual(["hv-my-app-web"]);
    expect(create.ports).toContain("127.0.0.1::80");
  });

  test("keeps routes for other projects when deploying", async () => {
    const otherSpec = {
      version: 1,
      project: "other-app",
      services: {
        web: { image: "nginx:1.27-alpine", domain: "other.example.com", port: 80 },
      },
    };
    const otherDeployment = state.applyProject("other-app", otherSpec);
    state.updateDeployment(otherDeployment.id, "succeeded");

    const otherContainer = {
      Id: "other-id",
      Name: "/hv-other-app-web-old",
      Created: "2026-01-01T00:00:00.000Z",
      State: { Running: true },
      Config: {
        Labels: {
          "hardvoxel.service": "web",
          "hardvoxel.deployment": otherDeployment.id,
        },
      },
      NetworkSettings: {
        Ports: { "80/tcp": [{ HostIp: "127.0.0.1", HostPort: "19090" }] },
      },
    };

    const runtime = fakeRuntime({ containersByProject: { "other-app": [otherContainer] } });
    const ingress = fakeIngress();
    const deployer = makeDeployer(runtime, ingress);

    const { id } = state.applyProject("my-app", spec);
    await deployer.deploy("my-app", spec, id);

    expect(ingress.events).toEqual([
      [
        "routes",
        [
          { host: "app.example.com", upstream: "127.0.0.1:18080" },
          { host: "other.example.com", upstream: "127.0.0.1:19090" },
        ],
      ],
    ]);
  });

  test("does not route to a container from an unfinished deployment", async () => {
    const otherSpec = {
      version: 1,
      project: "other-app",
      services: {
        web: { image: "nginx:1.27-alpine", domain: "other.example.com", port: 80 },
      },
    };
    const otherDeployment = state.applyProject("other-app", otherSpec);

    const otherContainer = {
      Id: "other-id",
      Name: "/hv-other-app-web-new",
      Created: "2026-01-01T00:00:00.000Z",
      State: { Running: true },
      Config: {
        Labels: {
          "hardvoxel.service": "web",
          "hardvoxel.deployment": otherDeployment.id,
        },
      },
      NetworkSettings: {
        Ports: { "80/tcp": [{ HostIp: "127.0.0.1", HostPort: "19090" }] },
      },
    };

    const runtime = fakeRuntime({ containersByProject: { "other-app": [otherContainer] } });
    const ingress = fakeIngress();
    const deployer = makeDeployer(runtime, ingress);

    const { id } = state.applyProject("my-app", spec);
    await deployer.deploy("my-app", spec, id);

    expect(ingress.events).toEqual([
      ["routes", [{ host: "app.example.com", upstream: "127.0.0.1:18080" }]],
    ]);
  });

  test("drain waits for an in-flight deployment", async () => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });

    const runtime = fakeRuntime();
    const deployer = makeDeployer(runtime, null, async () => {
      await gate;
    });

    const { id } = state.applyProject("my-app", spec);
    const deployment = deployer.deploy("my-app", spec, id);
    const drained = deployer.drain({ timeoutMs: 1_000 });

    release();
    await deployment;

    expect(await drained).toBe(true);
  });

  test("uses pinned image digests when provided", async () => {
    const runtime = fakeRuntime();
    const deployer = makeDeployer(runtime, null);

    const { id } = state.applyProject("my-app", spec);
    await deployer.deploy("my-app", spec, id, {
      images: { web: "nginx@sha256:abc" },
    });

    expect(runtime.events).toContainEqual(["pull", "nginx@sha256:abc"]);
    const create = runtime.events.find(([name]) => name === "create")[1];
    expect(create.image).toBe("nginx@sha256:abc");
  });

  test("removes the new container and keeps the old one when health fails", async () => {
    const old = {
      Id: "old-id",
      Name: "/hv-my-app-web-old",
      Config: { Labels: { "hardvoxel.service": "web" } },
    };
    const runtime = fakeRuntime({ containers: [old] });
    const deployer = makeDeployer(runtime, null, async () => {
      throw new Error("unhealthy");
    });

    const { id } = state.applyProject("my-app", spec);
    await expect(deployer.deploy("my-app", spec, id)).rejects.toThrow("unhealthy");

    const deployment = state.getDeployment(id);
    expect(deployment.status).toBe("failed");
    expect(deployment.error).toContain("unhealthy");

    const removed = runtime.events.filter(([name]) => name === "remove");
    expect(removed).toHaveLength(1);
    expect(removed[0][1]).not.toBe("old-id");
  });

  test("stops the old container first for recreate and restarts it on failure", async () => {
    const old = {
      Id: "old-id",
      Name: "/hv-my-app-web-old",
      Config: { Labels: { "hardvoxel.service": "web" } },
    };
    const runtime = fakeRuntime({ containers: [old] });
    const recreateSpec = {
      ...spec,
      services: {
        web: {
          ...spec.services.web,
          volumes: ["data:/data"],
          strategy: "recreate",
        },
      },
    };
    const deployer = makeDeployer(runtime, null, async () => {
      throw new Error("unhealthy");
    });

    const { id } = state.applyProject("my-app", recreateSpec);
    await expect(deployer.deploy("my-app", recreateSpec, id)).rejects.toThrow("unhealthy");

    const names = runtime.events.map(([name]) => name);
    expect(names.indexOf("stop")).toBeLessThan(names.indexOf("create"));
    expect(runtime.events).toContainEqual(["start", "old-id"]);
    expect(state.getDeployment(id).status).toBe("failed");
  });

  test("fails before creating a container when a secret is missing", async () => {
    const secretSpec = {
      ...spec,
      services: {
        web: { ...spec.services.web, secrets: ["db_password"] },
      },
    };
    const runtime = fakeRuntime();
    const deployer = makeDeployer(runtime, null);

    const { id } = state.applyProject("my-app", secretSpec);
    await expect(deployer.deploy("my-app", secretSpec, id)).rejects.toThrow(/db_password/);

    expect(state.getDeployment(id).status).toBe("failed");
    expect(runtime.events.some(([name]) => name === "create")).toBe(false);
    expect(existsSync(join(dir, "run", containerName("my-app", "web", id)))).toBe(false);
  });

  test("injects env secrets and mounts secret files", async () => {
    const secretDir = join(dir, "secrets", "my-app");
    mkdirSync(secretDir, { recursive: true });
    writeFileSync(join(secretDir, "db_password"), "s3cret");

    const secretSpec = {
      ...spec,
      services: {
        web: {
          ...spec.services.web,
          secrets: ["db_password"],
          env_from_secrets: { DB_PASSWORD: "db_password" },
        },
      },
    };
    const runtime = fakeRuntime();
    const deployer = makeDeployer(runtime, null);

    const { id } = state.applyProject("my-app", secretSpec);
    await deployer.deploy("my-app", secretSpec, id);

    const create = runtime.events.find(([name]) => name === "create")[1];
    expect(create.env.DB_PASSWORD).toBe("s3cret");
    expect(create.mounts).toHaveLength(1);
    expect(create.mounts[0].target).toBe("/run/secrets/db_password");
    expect(create.mounts[0].source.endsWith("db_password")).toBe(true);
  });

  test("recovers failed containers and restarts the last successful deployment", async () => {
    const succeeded = state.applyProject("my-app", spec);
    state.updateDeployment(succeeded.id, "succeeded");
    const failed = state.applyProject("my-app", spec);
    state.updateDeployment(failed.id, "failed", "interrupted");

    const runtime = fakeRuntime({
      containers: [
        {
          Id: "old-id",
          Name: "/hv-my-app-web-old",
          State: { Running: false },
          Config: {
            Labels: {
              "hardvoxel.service": "web",
              "hardvoxel.deployment": succeeded.id,
            },
          },
        },
        {
          Id: "bad-id",
          Name: "/hv-my-app-web-bad",
          State: { Running: true },
          Config: {
            Labels: {
              "hardvoxel.service": "web",
              "hardvoxel.deployment": failed.id,
            },
          },
        },
      ],
    });
    const deployer = makeDeployer(runtime, null);

    await deployer.recover();

    expect(runtime.events).toContainEqual(["stop", "bad-id"]);
    expect(runtime.events).toContainEqual(["remove", "bad-id"]);
    expect(runtime.events).toContainEqual(["start", "old-id"]);
    expect(runtime.events).not.toContainEqual(["remove", "old-id"]);
  });

  test("does not restart a project that was explicitly stopped", async () => {
    const succeeded = state.applyProject("my-app", spec);
    state.updateDeployment(succeeded.id, "succeeded");
    state.markProjectStopped("my-app");

    const runtime = fakeRuntime({
      containers: [
        {
          Id: "old-id",
          Name: "/hv-my-app-web-old",
          State: { Running: false },
          Config: {
            Labels: {
              "hardvoxel.service": "web",
              "hardvoxel.deployment": succeeded.id,
            },
          },
        },
      ],
    });
    const deployer = makeDeployer(runtime, null);

    await deployer.recover();

    expect(runtime.events).not.toContainEqual(["start", "old-id"]);
  });

  test("stops a project and clears its routes", async () => {
    const container = {
      Id: "old-id",
      Name: "/hv-my-app-web-old",
      State: { Running: true },
      Created: "2026-01-01T00:00:00Z",
      Config: { Labels: { "hardvoxel.service": "web" } },
      NetworkSettings: {
        Networks: { "hv-my-app": { IPAddress: "10.0.0.4" } },
        Ports: { "80/tcp": [{ HostIp: "127.0.0.1", HostPort: "18081" }] },
      },
    };
    const runtime = fakeRuntime({ containers: [container] });
    const ingress = fakeIngress();
    const deployer = makeDeployer(runtime, ingress);

    const deployment = state.applyProject("my-app", spec);
    state.updateDeployment(deployment.id, "succeeded");
    await deployer.stop("my-app");

    expect(runtime.events).toContainEqual(["stop", "old-id"]);
    expect(state.getProject("my-app").stopped_at).toBeString();
    expect(ingress.events.at(-1)).toEqual(["routes", []]);
  });

  test("removes a project's containers, network, and routes", async () => {
    const container = {
      Id: "old-id",
      Name: "/hv-my-app-web-old",
      State: { Running: true },
      Created: "2026-01-01T00:00:00Z",
      Config: { Labels: { "hardvoxel.service": "web" } },
      NetworkSettings: {
        Networks: { "hv-my-app": { IPAddress: "10.0.0.4" } },
        Ports: { "80/tcp": [{ HostIp: "127.0.0.1", HostPort: "18081" }] },
      },
    };
    const runtime = fakeRuntime({ containers: [container] });
    const ingress = fakeIngress();
    const deployer = makeDeployer(runtime, ingress);

    const deployment = state.applyProject("my-app", spec);
    state.updateDeployment(deployment.id, "succeeded");
    await deployer.down("my-app");

    expect(runtime.events).toContainEqual(["stop", "old-id"]);
    expect(runtime.events).toContainEqual(["remove", "old-id"]);
    expect(runtime.events).toContainEqual(["removeNetwork", "my-app"]);
    expect(state.getProject("my-app").stopped_at).toBeString();
    expect(ingress.events.at(-1)).toEqual(["routes", []]);
  });

  test("reconciles routes from the newest running container per service", async () => {
    const runtime = fakeRuntime({
      containers: [
        {
          Id: "new-id",
          Created: "2026-01-02T00:00:00Z",
          State: { Running: true },
          Config: { Labels: { "hardvoxel.service": "web" } },
          NetworkSettings: {
            Networks: { "hv-my-app": { IPAddress: "10.0.0.5" } },
            Ports: { "80/tcp": [{ HostIp: "127.0.0.1", HostPort: "18080" }] },
          },
        },
        {
          Id: "old-id",
          Created: "2026-01-01T00:00:00Z",
          State: { Running: true },
          Config: { Labels: { "hardvoxel.service": "web" } },
          NetworkSettings: {
            Networks: { "hv-my-app": { IPAddress: "10.0.0.4" } },
            Ports: { "80/tcp": [{ HostIp: "127.0.0.1", HostPort: "18081" }] },
          },
        },
      ],
    });
    const ingress = fakeIngress();
    const deployer = makeDeployer(runtime, ingress);

    const deployment = state.applyProject("my-app", spec);
    state.updateDeployment(deployment.id, "succeeded");
    await deployer.reconcile();

    expect(ingress.events).toEqual([
      ["routes", [{ host: "app.example.com", upstream: "127.0.0.1:18080" }]],
    ]);
  });

  test("uses the last successful spec after a failed deploy", async () => {
    const oldSpec = {
      ...spec,
      services: {
        web: { ...spec.services.web, domain: "old.example.com" },
      },
    };
    const succeeded = state.applyProject("my-app", oldSpec);
    state.updateDeployment(succeeded.id, "succeeded");

    const failed = state.applyProject("my-app", {
      ...spec,
      services: {
        web: { ...spec.services.web, domain: "new.example.com" },
      },
    });
    state.updateDeployment(failed.id, "failed", "image did not start");

    const runtime = fakeRuntime({
      containers: [
        {
          Id: "old-id",
          Created: "2026-01-01T00:00:00Z",
          State: { Running: true },
          Config: { Labels: { "hardvoxel.service": "web" } },
          NetworkSettings: {
            Ports: { "80/tcp": [{ HostIp: "127.0.0.1", HostPort: "18080" }] },
          },
        },
      ],
    });
    const ingress = fakeIngress();
    const deployer = makeDeployer(runtime, ingress);

    await deployer.reconcile();

    expect(ingress.events).toEqual([
      ["routes", [{ host: "old.example.com", upstream: "127.0.0.1:18080" }]],
    ]);
  });
});

import {
  chmodSync,
  chownSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { request } from "node:http";
import { join } from "node:path";

import { containerName, networkAlias, networkName } from "./runtime.js";

export class DeployError extends Error {
  constructor(message) {
    super(message);
    this.name = "DeployError";
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stripContainerName(name) {
  return String(name ?? "").replace(/^\//, "");
}

function secretPath(root, project, name) {
  return join(root, project, name);
}

function readSecret(root, project, name) {
  try {
    return readFileSync(secretPath(root, project, name), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new DeployError(`secret "${name}" was not found for project "${project}"`);
    }
    throw error;
  }
}

function prepareSecretMounts({ secretRoot, secretRunRoot, project, service, name }) {
  const mounts = [];

  for (const secret of service.secrets ?? []) {
    const source = secretPath(secretRoot, project, secret);
    let info;
    try {
      info = statSync(source);
    } catch (error) {
      if (error.code === "ENOENT") {
        throw new DeployError(`secret "${secret}" was not found for project "${project}"`);
      }
      throw error;
    }
    if (!info.isFile()) throw new DeployError(`secret "${secret}" is not a file`);

    const directory = join(secretRunRoot, name);
    const copy = join(directory, secret);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    copyFileSync(source, copy);
    chmodSync(copy, 0o400);

    if (process.getuid?.() === 0) {
      chownSync(copy, service.uid ?? 0, service.gid ?? 0);
    }

    mounts.push({ source: copy, target: `/run/secrets/${secret}`, readOnly: true });
  }

  return mounts;
}

function readEnvSecrets({ secretRoot, project, service }) {
  const env = {};
  for (const [key, secret] of Object.entries(service.env_from_secrets ?? {})) {
    env[key] = readSecret(secretRoot, project, secret);
  }
  return env;
}

function cleanupSecretCopies(secretRunRoot, name) {
  if (!name) return;
  rmSync(join(secretRunRoot, name), { recursive: true, force: true });
}

function containerIp(info, network) {
  const networks = info?.NetworkSettings?.Networks ?? {};
  const entry = networks[network] ?? Object.values(networks)[0];
  return entry?.IPAddress || null;
}

function publishedPort(info, containerPort) {
  const bindings = info?.NetworkSettings?.Ports?.[`${containerPort}/tcp`];
  if (!Array.isArray(bindings) || bindings.length === 0) return null;
  return bindings.find((binding) => binding.HostPort)?.HostPort ?? null;
}

function newestByService(containers) {
  const result = new Map();
  for (const container of containers) {
    if (container.State?.Running === false) continue;
    const service = container.Config?.Labels?.["hardvoxel.service"];
    if (!service) continue;
    const previous = result.get(service);
    if (!previous || String(container.Created ?? "") > String(previous.Created ?? "")) {
      result.set(service, container);
    }
  }
  return result;
}

function probeHealth(url, { host = null, timeoutMs = 3_000 } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const hostname =
      parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
        ? parsed.hostname.slice(1, -1)
        : parsed.hostname;

    const req = request(
      {
        host: hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        headers: host ? { host } : {},
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );

    req.on("timeout", () => req.destroy(new Error("health check timed out")));
    req.on("error", reject);
    req.end();
  });
}

export async function waitForHealth({ runtime, id, service, network }) {
  const info = await runtime.inspect(id);
  const health = service.healthcheck;

  if (health) {
    const port = health.port ?? service.port ?? 80;
    const timeoutMs = health.timeout * 1000;
    const intervalMs = health.interval * 1000;
    const deadline =
      Date.now() + (health.start_period + health.interval * (health.retries + 1)) * 1000;

    let lastError = null;

    while (Date.now() < deadline) {
      const current = await runtime.inspect(id);
      if (current.State?.Running === false || current.State?.Status === "exited") {
        throw new DeployError("container exited before becoming healthy");
      }

      const ip = containerIp(current, network);
      const hostPort = publishedPort(current, port);
      if (ip || hostPort) {
        const host = ip?.includes(":") ? `[${ip}]` : ip;
        const target = hostPort ? `127.0.0.1:${hostPort}` : `${host}:${port}`;
        const url = `http://${target}${health.path}`;
        try {
          const status = await probeHealth(url, {
            host: service.domain ?? null,
            timeoutMs,
          });
          if (status >= 200 && status < 400) return;
          lastError = new Error(`health check returned ${status}`);
        } catch (error) {
          lastError = error;
        }
      }

      await delay(intervalMs);
    }

    throw new DeployError(
      `health check timed out for ${health.path}${lastError ? `: ${lastError.message}` : ""}`,
    );
  }

  if (info.State?.Health?.Status) {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const current = await runtime.inspect(id);
      const status = current.State?.Health?.Status;
      if (status === "healthy") return;
      if (status === "unhealthy") {
        throw new DeployError("container health check reported unhealthy");
      }
      await delay(1000);
    }
    throw new DeployError("container health check timed out");
  }

  await delay(1000);
  const current = await runtime.inspect(id);
  if (current.State?.Running !== true) throw new DeployError("container is not running");
}

export function createDeployer(options) {
  const {
    state,
    runtime,
    ingress = null,
    secretRoot = "/var/lib/hardvoxel/secrets",
    secretRunRoot = "/var/lib/hardvoxel/run/secrets",
    healthCheck = waitForHealth,
    deploymentRetention = { keep: 10, maxAgeDays: 30 },
    logger = console,
  } = options;

  if (!state || !runtime) throw new Error("state and runtime are required");

  function pruneDeployments(project) {
    try {
      state.pruneDeployments(project, deploymentRetention);
    } catch (error) {
      logger.warn(`could not prune deployments for ${project}: ${error.message}`);
    }
  }

  const queues = new Map();
  let routeLock = Promise.resolve();

  function withRouteLock(task) {
    const run = routeLock.catch(() => {}).then(task);
    routeLock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function enqueue(project, task) {
    const previous = queues.get(project) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(task);
    const tail = run
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (queues.get(project) === tail) queues.delete(project);
      });
    queues.set(project, tail);
    return run;
  }

  async function deploy(project, spec, deploymentId, { images = {} } = {}) {
    return enqueue(project, async () => {
      state.updateDeployment(deploymentId, "running");

      const prepared = [];
      const digests = {};
      const stopped = [];
      let existing = [];
      let currentName = null;

      try {
        await runtime.ensureNetwork(project);
        existing = await runtime.listContainers(project);

        for (const [serviceName, service] of Object.entries(spec.services)) {
          const pinned = images[serviceName];
          const image = pinned && pinned.includes("@") ? pinned : service.image;

          await runtime.pull(image);
          const digest = await runtime.imageDigest(image);
          if (digest) digests[serviceName] = digest;

          const strategy =
            service.strategy ?? ((service.volumes?.length ?? 0) > 0 ? "recreate" : "rolling");

          if (strategy === "recreate") {
            const oldForService = existing.filter(
              (container) =>
                container.Config?.Labels?.["hardvoxel.service"] === serviceName,
            );
            for (const old of oldForService) {
              if (old.State?.Running === false) continue;
              await runtime.stop(old.Id);
              stopped.push(old);
            }
          }

          const name = containerName(project, serviceName, deploymentId);
          currentName = name;
          const mounts = prepareSecretMounts({
            secretRoot,
            secretRunRoot,
            project,
            service,
            name,
          });
          const env = {
            ...service.env,
            ...readEnvSecrets({ secretRoot, project, service }),
          };

          const loopbackPorts = new Set();
          if (service.domain && service.port) loopbackPorts.add(service.port);
          if (service.healthcheck) {
            loopbackPorts.add(service.healthcheck.port ?? service.port ?? 80);
          }

          const id = await runtime.create({
            name,
            image,
            network: networkName(project),
            aliases: [networkAlias(project, serviceName)],
            labels: {
              "hardvoxel.project": project,
              "hardvoxel.service": serviceName,
              "hardvoxel.deployment": deploymentId,
            },
            env,
            volumes: service.volumes ?? [],
            ports: [
              ...(service.ports ?? []),
              ...[...loopbackPorts].map((port) => `127.0.0.1::${port}`),
            ],
            restart: service.restart ?? "unless-stopped",
            resources: service.resources ?? null,
            mounts,
          });

          prepared.push({ id, name, serviceName });
          currentName = null;
          await runtime.start(id);
          await healthCheck({
            runtime,
            id,
            service,
            network: networkName(project),
            logger,
          });
        }

        state.setDeploymentDigests(deploymentId, digests);

        if (ingress) {
          const overrides = new Map();
          for (const item of prepared) {
            const service = spec.services[item.serviceName];
            if (!service.domain) continue;

            const info = await runtime.inspect(item.id);
            const hostPort = publishedPort(info, service.port);
            if (!hostPort) throw new DeployError(`no loopback port found for ${item.name}`);
            overrides.set(`${project}/${item.serviceName}`, {
              host: service.domain,
              upstream: `127.0.0.1:${hostPort}`,
            });
          }

          await withRouteLock(async () => {
            const routes = await collectRoutes({
              projectSpecs: new Map([[project, spec]]),
              overrides,
            });
            await ingress.setRoutes(routes);
          });
        }

        for (const old of existing) {
          if (prepared.some((item) => item.id === old.Id)) continue;

          if (old.State?.Running !== false) {
            try {
              await runtime.stop(old.Id);
            } catch (error) {
              logger.warn(
                `could not stop old container ${old.Id}; leaving it running: ${error.message}`,
              );
              continue;
            }
          }

          try {
            await runtime.remove(old.Id);
            cleanupSecretCopies(secretRunRoot, stripContainerName(old.Name));
          } catch (error) {
            logger.warn(`could not remove old container ${old.Id}: ${error.message}`);
          }
        }

        state.updateDeployment(deploymentId, "succeeded");
        try {
          state.markProjectStarted(project);
        } catch (error) {
          logger.warn(`could not clear stopped state for ${project}: ${error.message}`);
        }
        pruneDeployments(project);
      } catch (error) {
        for (const item of prepared) {
          try {
            await runtime.remove(item.id);
          } catch {
            // Keep the original deployment error.
          }
          cleanupSecretCopies(secretRunRoot, item.name);
        }
        if (currentName) cleanupSecretCopies(secretRunRoot, currentName);

        for (const old of stopped) {
          try {
            await runtime.start(old.Id);
          } catch {
            // Best-effort recovery; the deployment is already failed.
          }
        }

        if (ingress) {
          try {
            await reconcileRoutes();
          } catch (reconcileError) {
            logger.warn(`could not restore routes after a failed deploy: ${reconcileError.message}`);
          }
        }

        state.updateDeployment(deploymentId, "failed", error.message);
        pruneDeployments(project);
        throw error;
      }
    });
  }

  function containerIsRoutable(container) {
    const deploymentId = container.Config?.Labels?.["hardvoxel.deployment"];
    if (!deploymentId) return true;

    const deployment = state.getDeployment(deploymentId);
    return !deployment || deployment.status === "succeeded";
  }

  async function collectRoutes({ projectSpecs = new Map(), overrides = new Map() } = {}) {
    const routes = [];
    const hosts = new Set();

    for (const record of state.listProjects()) {
      const spec =
        projectSpecs.get(record.project) ?? state.latestSucceededDeployment(record.project)?.spec;
      if (!spec) continue;

      const containers = (await runtime.listContainers(record.project)).filter(
        containerIsRoutable,
      );
      const byService = newestByService(containers);

      for (const [serviceName, service] of Object.entries(spec.services)) {
        if (!service.domain) continue;
        if (hosts.has(service.domain)) {
          throw new DeployError(`domain "${service.domain}" is claimed by more than one project`);
        }

        const override = overrides.get(`${record.project}/${serviceName}`);
        if (override) {
          hosts.add(service.domain);
          routes.push(override);
          continue;
        }

        const container = byService.get(serviceName);
        if (!container) continue;

        const hostPort = publishedPort(container, service.port);
        if (hostPort) {
          hosts.add(service.domain);
          routes.push({ host: service.domain, upstream: `127.0.0.1:${hostPort}` });
        }
      }
    }

    return routes;
  }

  async function reconcileRoutes() {
    if (!ingress) return;

    await withRouteLock(async () => {
      await ingress.setRoutes(await collectRoutes());
    });
  }

  async function reconcile() {
    if (queues.size > 0) return;
    await reconcileRoutes();
  }

  async function recover() {
    for (const record of state.listProjects()) {
      let containers;
      try {
        containers = await runtime.listContainers(record.project);
      } catch (error) {
        logger.warn(`could not inspect containers for ${record.project}: ${error.message}`);
        continue;
      }

      for (const container of containers) {
        const deploymentId = container.Config?.Labels?.["hardvoxel.deployment"];
        if (!deploymentId) continue;

        const deployment = state.getDeployment(deploymentId);
        if (!deployment || deployment.status !== "failed") continue;

        try {
          if (container.State?.Running !== false) {
            await runtime.stop(container.Id);
          }
          await runtime.remove(container.Id);
          cleanupSecretCopies(secretRunRoot, stripContainerName(container.Name));
          logger.warn(
            `removed container ${stripContainerName(container.Name)} from a failed deployment`,
          );
        } catch (error) {
          logger.warn(`could not remove failed container ${container.Id}: ${error.message}`);
        }
      }

      if (record.stopped_at) continue;
      const latest = state.latestSucceededDeployment(record.project);
      if (!latest) continue;

      for (const container of containers) {
        if (container.Config?.Labels?.["hardvoxel.deployment"] !== latest.id) continue;
        if (container.State?.Running !== false) continue;

        try {
          await runtime.start(container.Id);
        } catch (error) {
          logger.warn(`could not restart container ${container.Id}: ${error.message}`);
        }
      }
    }
  }

  async function stop(project) {
    return enqueue(project, async () => {
      const containers = await runtime.listContainers(project);
      for (const container of containers) {
        if (container.State?.Running === false) continue;
        await runtime.stop(container.Id);
      }

      state.markProjectStopped(project);

      try {
        await reconcileRoutes();
      } catch (error) {
        logger.warn(`could not reconcile routes after stop: ${error.message}`);
      }
    });
  }

  async function down(project) {
    return enqueue(project, async () => {
      const containers = await runtime.listContainers(project);
      for (const container of containers) {
        if (container.State?.Running !== false) {
          try {
            await runtime.stop(container.Id);
          } catch (error) {
            logger.warn(`could not stop container ${container.Id}: ${error.message}`);
          }
        }

        await runtime.remove(container.Id);
        cleanupSecretCopies(secretRunRoot, stripContainerName(container.Name));
      }

      await runtime.removeNetwork(project);
      state.markProjectStopped(project);

      try {
        await reconcileRoutes();
      } catch (error) {
        logger.warn(`could not reconcile routes after down: ${error.message}`);
      }
    });
  }

  async function drain({ timeoutMs = 20_000 } = {}) {
    if (queues.size === 0) return true;

    const pending = Promise.allSettled([...queues.values()]).then(() => true);
    const timeout = delay(timeoutMs).then(() => false);
    return Promise.race([pending, timeout]);
  }

  return { deploy, reconcile, stop, down, drain, recover };
}

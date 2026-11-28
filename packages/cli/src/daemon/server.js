import { readFileSync } from "node:fs";
import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import { dirname } from "node:path";

import { createHandler } from "./handler.js";
import { createDeployer } from "./deployer.js";
import { createCaddyIngress } from "./ingress.js";
import { createRuntime } from "./runtime.js";
import { StateStore } from "./state.js";

const pkg = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
);

export const VERSION = pkg.version;

function readControlHost() {
  try {
    return readFileSync("/etc/hardvoxel/control-host", "utf8").trim() || null;
  } catch {
    return null;
  }
}

function listen(server, target, host) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };

    server.once("error", onError);
    server.once("listening", onListening);

    if (host) server.listen(target, host);
    else server.listen(target);
  });
}

function closeServer(server, { graceMs = 5_000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!server.listening) return resolve();

    const timer = setTimeout(() => server.closeAllConnections?.(), graceMs);
    timer.unref?.();

    server.close((error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    });
    server.closeIdleConnections?.();
  });
}

export async function createDaemon(options = {}) {
  const statePath = options.statePath ?? "/var/lib/hardvoxel/state.db";
  const apiHost = options.apiHost ?? "127.0.0.1";
  const apiPort = options.apiPort ?? 8787;
  const adminSocket = options.adminSocket ?? "/run/hardvoxel/admin.sock";
  const reconcileIntervalMs = options.reconcileIntervalMs ?? 0;
  const secretRoot = options.secretRoot ?? "/var/lib/hardvoxel/secrets";
  const controlHost = options.controlHost ?? readControlHost();
  const version = options.version ?? VERSION;

  const state = new StateStore(statePath);
  const runtime = options.runtime ?? createRuntime();
  const ingress =
    options.ingress ??
    (options.caddyAdminUrl || options.caddyAdminSocket
      ? createCaddyIngress({
          adminUrl: options.caddyAdminUrl,
          adminSocket: options.caddyAdminSocket,
          fetchImpl: options.fetchImpl,
        })
      : null);
  const deployer =
    options.deployer ??
    createDeployer({
      state,
      runtime,
      ingress,
      secretRoot,
      secretRunRoot: options.secretRunRoot,
      healthCheck: options.healthCheck,
      logger: options.logger,
    });

  const serverOptions = {
    requestTimeout: 30_000,
    headersTimeout: 10_000,
    keepAliveTimeout: 5_000,
  };

  const apiServer = createServer(
    serverOptions,
    createHandler({
      state,
      version,
      admin: false,
      deployer,
      runtime,
      secretRoot,
      controlHost,
    }),
  );
  const adminServer = createServer(
    serverOptions,
    createHandler({
      state,
      version,
      admin: true,
      deployer,
      runtime,
      secretRoot,
      controlHost,
    }),
  );

  let closed = false;
  let reconcileTimer = null;

  async function start() {
    try {
      state.markInterruptedDeployments();
      if (typeof deployer.recover === "function") {
        try {
          await deployer.recover();
        } catch (error) {
          console.warn(`hardvoxel-daemon: deployment recovery failed: ${error.message}`);
        }
      }

      try {
        state.pruneAudit();
      } catch (error) {
        console.warn(`hardvoxel-daemon: audit prune failed: ${error.message}`);
      }

      if (typeof deployer.reconcile === "function") {
        try {
          await deployer.reconcile();
        } catch (error) {
          console.warn(`hardvoxel-daemon: route reconcile failed: ${error.message}`);
        }
      }

      await listen(apiServer, apiPort, apiHost);

      mkdirSync(dirname(adminSocket), { recursive: true, mode: 0o750 });
      try {
        unlinkSync(adminSocket);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }

      await listen(adminServer, adminSocket);
      chmodSync(adminSocket, 0o660);

      if (reconcileIntervalMs > 0 && typeof deployer.reconcile === "function") {
        reconcileTimer = setInterval(() => {
          deployer.reconcile().catch((error) => {
            console.warn(
              `hardvoxel-daemon: periodic route reconcile failed: ${error.message}`,
            );
          });
        }, reconcileIntervalMs);
        reconcileTimer.unref?.();
      }
    } catch (error) {
      await close();
      throw error;
    }
  }

  async function close() {
    if (closed) return;
    closed = true;

    if (reconcileTimer) {
      clearInterval(reconcileTimer);
      reconcileTimer = null;
    }

    await Promise.all([closeServer(apiServer), closeServer(adminServer)]);

    if (typeof deployer.drain === "function") {
      const drained = await deployer.drain({ timeoutMs: 20_000 });
      if (!drained) {
        console.warn("hardvoxel-daemon: deployments still running at shutdown");
      }
    }

    try {
      unlinkSync(adminSocket);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    state.close();
  }

  return {
    state,
    runtime,
    ingress,
    deployer,
    apiServer,
    adminServer,
    adminSocket,
    start,
    close,
    apiPort: () => {
      const address = apiServer.address();
      return address && typeof address === "object" ? address.port : null;
    },
  };
}

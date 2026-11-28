import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { down as localDown, logs as localLogs, status as localStatus, up as localUp } from "./commands.js";
import { loadConfig } from "./config.js";
import { ApiError, adminRequest, apiRequest } from "./client/api.js";
import {
  cliConfigPath,
  normalizeUrl,
  readCliConfig,
  resolveServer,
  writeCliConfig,
} from "./client/config.js";
import { promptHidden, readStdin } from "./client/prompt.js";

const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const VERSION = pkg.version;
const DEFAULT_ADMIN_SOCKET = "/run/hardvoxel/admin.sock";

const HELP = `hardvoxel — single-server container platform

Usage:
  hardvoxel login <url> [--server <name>] [--ssh <user@host>]
  hardvoxel up [--config <file>] [--server <name>] [--json]
  hardvoxel status [project] [--server <name>] [--json]
  hardvoxel deployments [project] [--server <name>] [--json]
  hardvoxel logs <service> [--project <name>] [--no-follow] [--server <name>]
  hardvoxel down [project] [--server <name>] [--json]
  hardvoxel stop [project] [--server <name>] [--json]
  hardvoxel rollback <deployment-id> [--project <name>] [--server <name>] [--json]
  hardvoxel server list
  hardvoxel admin token create --name <name> [--scopes deploy,read] [--no-expiry]
  hardvoxel admin token rotate <id> [--no-expiry]
  hardvoxel admin token list
  hardvoxel admin token revoke <id>
  hardvoxel admin audit [--limit 100]
  hardvoxel admin volume rm <name> --project <name> --yes
  hardvoxel secret set <name> [--project <name>]
  hardvoxel secret list [--project <name>]
  hardvoxel secret rm <name> [--project <name>]
  hardvoxel --local up|down|status|logs
  hardvoxel help
  hardvoxel version

Options:
  -c, --config <file>       Config file for up (default: hardvoxel.json)
  --server <name>           Saved server to use
  --json                    Machine-readable output
  --project <name>          Project for logs/status
  --follow / --no-follow    Follow logs (default: follow)
  --ssh <target>            SSH target for admin commands
  --admin-socket <path>     Local admin socket (default: ${DEFAULT_ADMIN_SOCKET})
  --token-stdin             Read the login token from stdin
  -h, --help                Show this message
  --version                 Show the version
`;

function needValue(argv, index, flag) {
  const value = argv[index];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${flag} needs a value`);
  }
  return value;
}

function parseExpiry(value) {
  if (value === "none") return null;
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1) {
    throw new Error("--expires-in-days must be a positive integer or none");
  }
  return days;
}

function parseLimit(value) {
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new Error("--limit must be an integer between 1 and 1000");
  }
  return limit;
}

function tokenStatus(token) {
  if (token.revoked_at) return "revoked";
  if (!token.expires_at) return "never";
  const remaining = Date.parse(token.expires_at) - Date.now();
  if (remaining <= 0) return "expired";
  const days = Math.ceil(remaining / 86_400_000);
  return days <= 14 ? `expires in ${days}d` : "active";
}

function printToken(result, verb) {
  console.log(`Token ${verb}: ${result.token}`);
  console.log(`Name:   ${result.name}`);
  console.log(`Scopes: ${result.scopes.join(", ")}`);
  console.log(`Expires: ${result.expires_at ?? "never"}`);
  console.log("Store it now; it is shown once.");
  if (!result.expires_at) console.warn("warning: this token does not expire");
}

export function parseArgs(argv) {
  const flags = {
    config: "hardvoxel.json",
    server: null,
    json: false,
    local: false,
    follow: true,
    project: null,
    ssh: null,
    name: null,
    scopes: "deploy,read",
    expiresInDays: 90,
    noExpiry: false,
    limit: 100,
    tokenStdin: false,
    yes: false,
    adminSocket: DEFAULT_ADMIN_SOCKET,
    help: false,
    version: false,
  };
  const positional = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "-h" || arg === "--help") flags.help = true;
    else if (arg === "--version") flags.version = true;
    else if (arg === "-c" || arg === "--config") flags.config = needValue(argv, ++index, arg);
    else if (arg.startsWith("--config=")) flags.config = arg.slice("--config=".length);
    else if (arg === "--server") flags.server = needValue(argv, ++index, arg);
    else if (arg.startsWith("--server=")) flags.server = arg.slice("--server=".length);
    else if (arg === "--json") flags.json = true;
    else if (arg === "--local") flags.local = true;
    else if (arg === "--follow") flags.follow = true;
    else if (arg === "--no-follow") flags.follow = false;
    else if (arg === "--project") flags.project = needValue(argv, ++index, arg);
    else if (arg.startsWith("--project=")) flags.project = arg.slice("--project=".length);
    else if (arg === "--ssh") flags.ssh = needValue(argv, ++index, arg);
    else if (arg.startsWith("--ssh=")) flags.ssh = arg.slice("--ssh=".length);
    else if (arg === "--name") flags.name = needValue(argv, ++index, arg);
    else if (arg.startsWith("--name=")) flags.name = arg.slice("--name=".length);
    else if (arg === "--scopes") flags.scopes = needValue(argv, ++index, arg);
    else if (arg.startsWith("--scopes=")) flags.scopes = arg.slice("--scopes=".length);
    else if (arg === "--expires-in-days") flags.expiresInDays = parseExpiry(needValue(argv, ++index, arg));
    else if (arg.startsWith("--expires-in-days=")) flags.expiresInDays = parseExpiry(arg.slice("--expires-in-days=".length));
    else if (arg === "--no-expiry") flags.noExpiry = true;
    else if (arg === "--limit") flags.limit = parseLimit(needValue(argv, ++index, arg));
    else if (arg.startsWith("--limit=")) flags.limit = parseLimit(arg.slice("--limit=".length));
    else if (arg === "--token-stdin") flags.tokenStdin = true;
    else if (arg === "--yes" || arg === "-y") flags.yes = true;
    else if (arg === "--admin-socket") flags.adminSocket = needValue(argv, ++index, arg);
    else if (arg.startsWith("--admin-socket=")) flags.adminSocket = arg.slice("--admin-socket=".length);
    else if (arg.startsWith("-")) throw new Error(`unknown option "${arg}". Run "hardvoxel help".`);
    else positional.push(arg);
  }

  if (flags.noExpiry) flags.expiresInDays = null;

  return { flags, positional };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadProject(flags, project) {
  if (project) return project;
  if (flags.project) return flags.project;
  return loadConfig(process.cwd(), flags.config).project;
}

function parseScopes(value) {
  const scopes = value
    .split(",")
    .map((scope) => scope.trim())
    .filter(Boolean);
  if (scopes.length === 0) throw new Error("--scopes cannot be empty");
  for (const scope of scopes) {
    if (scope !== "deploy" && scope !== "read") {
      throw new Error('scopes may only contain "deploy" and "read"');
    }
  }
  return [...new Set(scopes)];
}

async function login(url, flags) {
  if (!url) throw new Error("usage: hardvoxel login <url>");

  const normalized = normalizeUrl(url);
  const token = flags.tokenStdin
    ? (await readStdin()).trim()
    : (await promptHidden("Token: ")).trim();

  if (!token) throw new Error("a token is required");

  const server = {
    url: normalized,
    token,
    ssh: flags.ssh ?? null,
  };

  try {
    await apiRequest(server, "/v1/projects");
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      throw new Error("the token was rejected; create one with hardvoxel admin token create");
    }
    if (!(error instanceof ApiError) || error.status !== 403) throw error;
  }

  const name = flags.server ?? "default";
  const config = readCliConfig();
  const existing = config.servers[name] ?? {};
  config.servers[name] = {
    url: normalized,
    token,
    ssh: flags.ssh ?? existing.ssh ?? null,
  };
  config.default = name;
  writeCliConfig(config);

  if (flags.json) {
    console.log(JSON.stringify({ server: name, url: normalized }, null, 2));
  } else {
    console.log(`Saved "${name}" → ${normalized}`);
    console.log(`Config: ${cliConfigPath()}`);
  }
}

async function waitForDeployment(server, deploymentId, json, successVerb = "Deployed") {
  const deadline = Date.now() + 15 * 60 * 1000;
  let lastStatus = null;

  for (;;) {
    const deployment = await apiRequest(server, `/v1/deployments/${deploymentId}`);

    if (deployment.status !== lastStatus) {
      if (!json) console.log(`  ${deployment.status}`);
      lastStatus = deployment.status;
    }

    if (deployment.status === "succeeded") {
      if (json) console.log(JSON.stringify(deployment, null, 2));
      else console.log(`${successVerb} ${deployment.project}`);
      return deployment;
    }

    if (deployment.status === "failed") {
      if (json) console.log(JSON.stringify(deployment, null, 2));
      throw new Error(deployment.error || "deployment failed");
    }

    if (Date.now() > deadline) throw new Error("deployment timed out");
    await sleep(1000);
  }
}

async function up(flags) {
  const config = loadConfig(process.cwd(), flags.config, { mode: "daemon" });
  const server = resolveServer(readCliConfig(), flags.server);

  if (!flags.json) console.log(`Deploying ${config.project} to ${server.url}`);

  const applied = await apiRequest(
    server,
    `/v1/projects/${encodeURIComponent(config.project)}/apply`,
    { method: "POST", body: config },
  );

  await waitForDeployment(server, applied.deployment_id, flags.json);
}

function printStatus(server, record, deployments) {
  console.log(`${record.project}  ${server.url}`);
  if (record.stopped_at) {
    console.log(`  state       stopped  ${record.stopped_at}`);
  }
  const latest = deployments.deployments?.[0];
  if (latest) {
    console.log(
      `  deployment  ${latest.id}  ${latest.status}  ${latest.created_at}${latest.error ? `  ${latest.error}` : ""}`,
    );
  } else {
    console.log("  deployment  none");
  }

  for (const [name, service] of Object.entries(record.spec.services)) {
    const domain = service.domain ?? "-";
    console.log(
      `  service     ${name.padEnd(12)} ${service.image}  ${domain}  ${service.strategy}`,
    );
  }
}

async function status(project, flags) {
  const name = loadProject(flags, project);
  const server = resolveServer(readCliConfig(), flags.server);

  const record = await apiRequest(server, `/v1/projects/${encodeURIComponent(name)}`);
  const deployments = await apiRequest(
    server,
    `/v1/projects/${encodeURIComponent(name)}/deployments`,
  );

  if (flags.json) {
    console.log(JSON.stringify({ ...record, deployments: deployments.deployments }, null, 2));
    return;
  }

  printStatus(server, record, deployments);
}

async function deployments(project, flags) {
  const name = loadProject(flags, project);
  const server = resolveServer(readCliConfig(), flags.server);
  const result = await apiRequest(
    server,
    `/v1/projects/${encodeURIComponent(name)}/deployments`,
  );

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (result.deployments.length === 0) {
    console.log(`no deployments for ${name}`);
    return;
  }

  console.log("ID                                    STATUS     CREATED");
  for (const deployment of result.deployments) {
    console.log(
      `${deployment.id}  ${deployment.status.padEnd(9)}  ${deployment.created_at}`,
    );
  }
}

async function down(project, flags) {
  const name = loadProject(flags, project);
  const server = resolveServer(readCliConfig(), flags.server);
  const result = await apiRequest(server, `/v1/projects/${encodeURIComponent(name)}`, {
    method: "DELETE",
  });

  if (flags.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`Stopped ${name} and removed its containers`);
}

async function stop(project, flags) {
  const name = loadProject(flags, project);
  const server = resolveServer(readCliConfig(), flags.server);
  const result = await apiRequest(
    server,
    `/v1/projects/${encodeURIComponent(name)}/stop`,
    { method: "POST" },
  );

  if (flags.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`Stopped ${name}`);
}

async function rollback(deploymentId, flags) {
  if (!deploymentId) {
    throw new Error("usage: hardvoxel rollback <deployment-id>");
  }

  const name = loadProject(flags, null);
  const server = resolveServer(readCliConfig(), flags.server);

  const applied = await apiRequest(
    server,
    `/v1/projects/${encodeURIComponent(name)}/rollback`,
    { method: "POST", body: { deployment_id: deploymentId } },
  );

  await waitForDeployment(server, applied.deployment_id, flags.json, "Rolled back");
}

async function logs(service, flags) {
  if (!service) throw new Error("usage: hardvoxel logs <service>");

  const project = loadProject(flags, null);
  const server = resolveServer(readCliConfig(), flags.server);
  const query = new URLSearchParams({
    service,
    follow: flags.follow ? "1" : "0",
    tail: "200",
  });

  const response = await apiRequest(
    server,
    `/v1/projects/${encodeURIComponent(project)}/logs?${query}`,
    { stream: true },
  );

  if (!response.body) throw new Error("the server returned no log stream");
  await pipeline(Readable.fromWeb(response.body), process.stdout);
}

async function secret(args, flags) {
  const [action, name] = args;
  if (!["set", "list", "rm"].includes(action)) {
    throw new Error("usage: hardvoxel secret set|list|rm");
  }
  if (!existsSync(flags.adminSocket)) {
    throw new Error(
      `secret commands run on the server; local admin socket not found at ${flags.adminSocket}`,
    );
  }

  const project = loadProject(flags, null);
  const base = `/v1/admin/secrets/${encodeURIComponent(project)}`;

  if (action === "set") {
    if (!name) throw new Error("usage: hardvoxel secret set <name>");
    const value = await promptHidden(`Secret ${name}: `, { trim: false });
    if (!value) throw new Error("secret value is required");

    const result = await adminRequest(
      flags.adminSocket,
      "PUT",
      `${base}/${encodeURIComponent(name)}`,
      { value },
    );
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else console.log(`Saved ${name} for ${project}`);
    return;
  }

  if (action === "list") {
    const result = await adminRequest(flags.adminSocket, "GET", base);
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (result.secrets.length === 0) {
      console.log(`no secrets for ${project}`);
      return;
    }
    console.log("NAME                 UPDATED");
    for (const secret of result.secrets) {
      console.log(`${secret.name.padEnd(20)} ${secret.updated_at}`);
    }
    return;
  }

  if (!name) throw new Error("usage: hardvoxel secret rm <name>");
  const result = await adminRequest(
    flags.adminSocket,
    "DELETE",
    `${base}/${encodeURIComponent(name)}`,
  );
  if (flags.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`Removed ${name} from ${project}`);
}

async function admin(args, flags) {
  const [section, action, ...rest] = args;
  const config = readCliConfig();
  const configured = flags.server
    ? config.servers[flags.server]
    : config.servers[config.default];
  const ssh = flags.ssh ?? configured?.ssh ?? process.env.HARDVOXEL_SSH ?? null;
  const hasLocalSocket = existsSync(flags.adminSocket);

  if (section === "audit") {
    if (ssh && !hasLocalSocket) {
      const remote = ["admin", "audit", "--limit", String(flags.limit)];
      if (flags.json) remote.push("--json");

      const result = spawnSync("ssh", [ssh, "hardvoxel", ...remote], {
        stdio: "inherit",
      });
      if (result.error) throw new Error(`could not run ssh: ${result.error.message}`);
      if (result.status !== 0) {
        throw new Error(`remote admin command failed with exit code ${result.status}`);
      }
      return;
    }

    if (!hasLocalSocket) {
      throw new Error(
        `admin commands need the local admin socket at ${flags.adminSocket} or --ssh <target>`,
      );
    }

    const result = await adminRequest(
      flags.adminSocket,
      "GET",
      `/v1/admin/audit?limit=${flags.limit}`,
    );

    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    console.log("CREATED                     ACTOR         ACTION                 TARGET");
    for (const event of result.events) {
      console.log(
        `${event.created_at}  ${(event.actor ?? "-").padEnd(12)} ${event.action.padEnd(22)} ${event.target ?? "-"}`,
      );
    }
    return;
  }

  if (section === "volume") {
    if (action !== "rm") throw new Error("usage: hardvoxel admin volume rm <name>");
    const name = rest[0];
    if (!name) throw new Error("usage: hardvoxel admin volume rm <name> --project <name> --yes");
    if (!flags.project) throw new Error("--project is required");
    if (!flags.yes) throw new Error("--yes is required to delete a volume");

    if (ssh && !hasLocalSocket) {
      const remote = [
        "admin",
        "volume",
        "rm",
        name,
        "--project",
        flags.project,
        "--yes",
      ];
      if (flags.json) remote.push("--json");

      const result = spawnSync("ssh", [ssh, "hardvoxel", ...remote], { stdio: "inherit" });
      if (result.error) throw new Error(`could not run ssh: ${result.error.message}`);
      if (result.status !== 0) {
        throw new Error(`remote admin command failed with exit code ${result.status}`);
      }
      return;
    }

    if (!hasLocalSocket) {
      throw new Error(
        `admin commands need the local admin socket at ${flags.adminSocket} or --ssh <target>`,
      );
    }

    const result = await adminRequest(
      flags.adminSocket,
      "DELETE",
      `/v1/admin/projects/${encodeURIComponent(flags.project)}/volumes/${encodeURIComponent(name)}`,
    );
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`Deleted volume ${name} from ${flags.project}`);
    return;
  }

  if (section !== "token" || !["create", "list", "revoke", "rotate"].includes(action)) {
    throw new Error("usage: hardvoxel admin token create|rotate|list|revoke|audit");
  }

  if (ssh && !hasLocalSocket) {
    const remote = ["admin", "token", action];
    if (action === "create") {
      if (!flags.name) throw new Error("--name is required");
      remote.push("--name", flags.name);
      remote.push("--scopes", flags.scopes);
      remote.push(
        "--expires-in-days",
        flags.expiresInDays === null ? "none" : String(flags.expiresInDays),
      );
    }
    if (action === "rotate") {
      if (!rest[0]) throw new Error("usage: hardvoxel admin token rotate <id>");
      remote.push(rest[0]);
      remote.push(
        "--expires-in-days",
        flags.expiresInDays === null ? "none" : String(flags.expiresInDays),
      );
    }
    if (action === "revoke") {
      if (!rest[0]) throw new Error("usage: hardvoxel admin token revoke <id>");
      remote.push(rest[0]);
    }
    if (flags.json) remote.push("--json");

    const result = spawnSync("ssh", [ssh, "hardvoxel", ...remote], {
      stdio: "inherit",
    });
    if (result.error) throw new Error(`could not run ssh: ${result.error.message}`);
    if (result.status !== 0) {
      throw new Error(`remote admin command failed with exit code ${result.status}`);
    }
    return;
  }

  if (!hasLocalSocket) {
    throw new Error(
      `admin commands need the local admin socket at ${flags.adminSocket} or --ssh <target>`,
    );
  }

  if (action === "create") {
    if (!flags.name) throw new Error("--name is required");
    const result = await adminRequest(flags.adminSocket, "POST", "/v1/admin/tokens", {
      name: flags.name,
      scopes: parseScopes(flags.scopes),
      expires_in_days: flags.expiresInDays,
    });

    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    printToken(result, "created");
    return;
  }

  if (action === "rotate") {
    if (!rest[0]) throw new Error("usage: hardvoxel admin token rotate <id>");
    const result = await adminRequest(
      flags.adminSocket,
      "POST",
      `/v1/admin/tokens/${encodeURIComponent(rest[0])}/rotate`,
      { expires_in_days: flags.expiresInDays },
    );

    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    printToken(result, "rotated");
    return;
  }

  if (action === "list") {
    const result = await adminRequest(flags.adminSocket, "GET", "/v1/admin/tokens");
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    console.log(
      "ID                NAME                 SCOPES          EXPIRES     STATUS         LAST USED",
    );
    for (const token of result.tokens) {
      const expires = token.expires_at ? token.expires_at.slice(0, 10) : "never";
      console.log(
        `${token.id}  ${token.name.padEnd(20)} ${token.scopes.join(",").padEnd(15)} ${expires.padEnd(11)} ${tokenStatus(token).padEnd(14)} ${token.last_used_at ?? "-"}`,
      );
    }

    const expiring = result.tokens.filter((token) => tokenStatus(token).startsWith("expires"));
    if (expiring.length > 0) {
      console.log(
        `\nwarning: ${expiring.map((token) => `${token.name} (${tokenStatus(token)})`).join(", ")}. Run "hardvoxel admin token rotate <id>".`,
      );
    }
    return;
  }

  if (!rest[0]) throw new Error("usage: hardvoxel admin token revoke <id>");
  const result = await adminRequest(
    flags.adminSocket,
    "DELETE",
    `/v1/admin/tokens/${encodeURIComponent(rest[0])}`,
  );

  if (flags.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`Revoked ${rest[0]}`);
}

function serverCommand(args, flags) {
  const [action, name] = args;
  const config = readCliConfig();

  if (action === "list" || !action) {
    if (flags.json) {
      const servers = Object.fromEntries(
        Object.entries(config.servers).map(([key, server]) => [
          key,
          { url: server.url, ssh: server.ssh ?? null },
        ]),
      );
      console.log(JSON.stringify({ default: config.default, servers }, null, 2));
      return;
    }
    const names = Object.keys(config.servers);
    if (names.length === 0) {
      console.log("no servers configured. Run hardvoxel login <url>.");
      return;
    }
    for (const key of names) {
      const marker = key === config.default ? "*" : " ";
      console.log(`${marker} ${key}  ${config.servers[key].url}`);
    }
    return;
  }

  if (action === "use") {
    if (!name) throw new Error("usage: hardvoxel server use <name>");
    if (!config.servers[name]) throw new Error(`unknown server "${name}"`);
    config.default = name;
    writeCliConfig(config);
    console.log(`Using "${name}"`);
    return;
  }

  if (action === "remove") {
    if (!name) throw new Error("usage: hardvoxel server remove <name>");
    if (!config.servers[name]) throw new Error(`unknown server "${name}"`);
    delete config.servers[name];
    if (config.default === name) {
      config.default = Object.keys(config.servers)[0] ?? null;
    }
    writeCliConfig(config);
    console.log(`Removed "${name}"`);
    return;
  }

  throw new Error("usage: hardvoxel server list|use|remove");
}

function runLocal(command, rest, flags) {
  const config = loadConfig(process.cwd(), flags.config);
  switch (command) {
    case "up":
      localUp(config);
      return;
    case "down":
      localDown(config);
      return;
    case "status":
      localStatus(config);
      return;
    case "logs":
      localLogs(config, rest[0]);
      return;
    default:
      throw new Error("--local supports up, down, status, and logs");
  }
}

export async function main(argv) {
  const { flags, positional } = parseArgs(argv);

  if (flags.version) {
    console.log(VERSION);
    return;
  }

  if (flags.help || positional.length === 0) {
    console.log(HELP);
    return;
  }

  const [command, ...rest] = positional;

  if (command === "help") {
    console.log(HELP);
    return;
  }
  if (command === "version") {
    console.log(VERSION);
    return;
  }
  if (flags.local) {
    runLocal(command, rest, flags);
    return;
  }

  switch (command) {
    case "login":
      await login(rest[0], flags);
      return;
    case "up":
      await up(flags);
      return;
    case "status":
      await status(rest[0], flags);
      return;
    case "deployments":
      await deployments(rest[0], flags);
      return;
    case "logs":
      await logs(rest[0], flags);
      return;
    case "down":
      await down(rest[0], flags);
      return;
    case "stop":
      await stop(rest[0], flags);
      return;
    case "rollback":
      await rollback(rest[0], flags);
      return;
    case "admin":
      await admin(rest, flags);
      return;
    case "secret":
      await secret(rest, flags);
      return;
    case "server":
      serverCommand(rest, flags);
      return;
    default:
      throw new Error(`unknown command "${command}". Run "hardvoxel help".`);
  }
}

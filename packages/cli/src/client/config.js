import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function cliConfigPath() {
  if (process.env.HARDVOXEL_CONFIG) return process.env.HARDVOXEL_CONFIG;
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "hardvoxel", "config.json");
}

export function normalizeUrl(value) {
  const raw = /^[a-z]+:\/\//i.test(value) ? value : `https://${value}`;
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("server URL must use http or https");
  }
  return url.toString().replace(/\/$/, "");
}

export function readCliConfig() {
  const path = cliConfigPath();
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { default: null, servers: {} };
    throw error;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`invalid CLI config: ${path}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`invalid CLI config: ${path}`);
  }
  if (parsed.servers !== undefined) {
    if (!parsed.servers || typeof parsed.servers !== "object" || Array.isArray(parsed.servers)) {
      throw new Error(`invalid servers in CLI config: ${path}`);
    }
  }

  return {
    default: typeof parsed.default === "string" ? parsed.default : null,
    servers: parsed.servers ?? {},
  };
}

export function writeCliConfig(config) {
  const path = cliConfigPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
}

export function resolveServer(config, name) {
  const envUrl = process.env.HARDVOXEL_URL;
  const envToken = process.env.HARDVOXEL_TOKEN;
  if (envUrl && envToken) {
    return {
      name: "env",
      url: normalizeUrl(envUrl),
      token: envToken,
      ssh: process.env.HARDVOXEL_SSH || null,
    };
  }

  const key = name ?? config.default;
  if (!key) {
    throw new Error('no server configured. Run "hardvoxel login <url>".');
  }

  const server = config.servers[key];
  if (!server) {
    throw new Error(`unknown server "${key}". Run "hardvoxel server list".`);
  }
  if (typeof server.url !== "string" || typeof server.token !== "string") {
    throw new Error(`server "${key}" is missing a URL or token`);
  }

  return {
    name: key,
    url: normalizeUrl(server.url),
    token: server.token,
    ssh: typeof server.ssh === "string" ? server.ssh : null,
  };
}

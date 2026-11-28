import {
  chmodSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const PROJECT_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SECRET_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const MAX_SECRET_BYTES = 64 * 1024;

export class SecretError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "SecretError";
    this.status = status;
  }
}

function projectDir(root, project) {
  if (!PROJECT_RE.test(project)) {
    throw new SecretError(400, `invalid project name "${project}"`);
  }
  return join(root, project);
}

function secretPath(root, project, name) {
  if (!SECRET_RE.test(name)) {
    throw new SecretError(
      400,
      `invalid secret name "${name}"; use lowercase letters, digits, "_" or "-"`,
    );
  }
  return join(projectDir(root, project), name);
}

export function createSecretStore(root) {
  return {
    list(project) {
      const directory = projectDir(root, project);

      let entries;
      try {
        entries = readdirSync(directory, { withFileTypes: true });
      } catch (error) {
        if (error.code === "ENOENT") return [];
        throw error;
      }

      return entries
        .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
        .map((entry) => {
          const path = join(directory, entry.name);
          const info = statSync(path);
          return {
            name: entry.name,
            size: info.size,
            updated_at: info.mtime.toISOString(),
          };
        })
        .sort((left, right) => left.name.localeCompare(right.name));
    },

    set(project, name, value) {
      if (typeof value !== "string" || value.length === 0) {
        throw new SecretError(400, "secret value is required");
      }
      if (Buffer.byteLength(value, "utf8") > MAX_SECRET_BYTES) {
        throw new SecretError(400, "secret value is too large");
      }

      const directory = projectDir(root, project);
      const path = secretPath(root, project, name);
      mkdirSync(directory, { recursive: true, mode: 0o700 });

      const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(temporary, value, { mode: 0o600 });
      renameSync(temporary, path);
      chmodSync(path, 0o600);

      return { name, size: Buffer.byteLength(value, "utf8") };
    },

    remove(project, name) {
      const path = secretPath(root, project, name);
      try {
        unlinkSync(path);
      } catch (error) {
        if (error.code === "ENOENT") throw new SecretError(404, "secret not found");
        throw error;
      }
    },
  };
}

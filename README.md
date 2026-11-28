# Hardvoxel

Hardvoxel is an open-source CLI for deploying prebuilt OCI images to your own Docker host.

It is **not** a hosted service. There is no pricing, paid plan, or support commitment.

Status: **alpha**. The current release is a thin CLI that targets one Docker host. The v1 target is
a single-server appliance with a local daemon, an HTTPS control plane, and an embedded Caddy
ingress; see [ARCHITECTURE.md](ARCHITECTURE.md). Multi-server capacity pooling is later.

## What it does

- Reads a `hardvoxel.json` file.
- Pulls the images you specify.
- Runs the containers with ports, environment variables, volumes, and a restart policy.
- Gives you `up`, `down`, `status`, and `logs`.

It is a small wrapper around the Docker CLI. It does not build images, manage a cluster,
provision servers, or terminate TLS.

## Requirements

- Node.js 22 or newer (Node.js 24 or newer for the daemon)
- Docker Engine, running locally
- Bun for the workspace scripts

Podman works for local development: `HARDVOXEL_DOCKER=podman node packages/cli/bin/hardvoxel.js up`.

## Quickstart

```bash
git clone https://github.com/petermichon/hardvoxel.git
cd hardvoxel
bun install
```

Create a `hardvoxel.json` next to where you run the command:

```json
{
  "project": "my-app",
  "services": {
    "web": {
      "image": "nginx:1.27-alpine",
      "ports": ["8080:80"],
      "restart": "unless-stopped"
    }
  }
}
```

Then:

```bash
node packages/cli/bin/hardvoxel.js --local up
```

Open <http://localhost:8080>.

`--local` uses the alpha direct-to-Docker path. The v1 control plane uses `login` and then `up`
without `--local`.

## Server install (v1 preview)

On a fresh Linux server with rootful Docker or Podman:

```bash
curl -fsSL https://raw.githubusercontent.com/petermichon/hardvoxel/main/install.sh |
  sudo bash -s -- --control-host deploy.example.com
```

The installer downloads pinned Node.js and Caddy builds, verifies checksums, installs the daemon,
CLI, systemd units, and the Caddy bootstrap, then starts both services.

Point `deploy.example.com` at the server and open ports 80 and 443 before relying on TLS. Then
create the first token:

```bash
sudo hardvoxel admin token create --name laptop
```

For production, pin a release ref:

```bash
curl -fsSL https://raw.githubusercontent.com/petermichon/hardvoxel/main/install.sh |
  sudo env HARDVOXEL_REF=v1.0.0 bash -s -- --control-host deploy.example.com
```

Set `HARDVOXEL_SHA256` to the archive checksum for a fully pinned download.

To upgrade an existing install, rerun the installer with `--upgrade`:

```bash
curl -fsSL https://raw.githubusercontent.com/petermichon/hardvoxel/main/install.sh |
  sudo env HARDVOXEL_REF=v1.1.0 bash -s -- --upgrade
```

An upgrade installs a new versioned release under `/opt/hardvoxel/releases`, backs up the SQLite
state, switches the `current` symlink, and restarts only the daemon. Caddy and the application
containers keep serving traffic. If the new daemon does not become healthy, the installer switches
back to the previous release and restores the state backup. Use `--upgrade-binaries` to also update
Node.js and Caddy; that restarts Caddy and briefly interrupts ingress.

## Daemon (v1 target)

The daemon stores applied specs, deploys containers with a health gate, and exposes the control API.
Caddy supervision, the HTTPS CLI, and in-place upgrades are in place; fresh-server real-domain TLS
verification is still pending.

```bash
node packages/cli/bin/hardvoxel-daemon.js \
  --state /tmp/hardvoxel/state.db \
  --api 127.0.0.1:8787 \
  --admin-socket /tmp/hardvoxel/admin.sock
```

Create the first token over the local admin socket:

```bash
curl --unix-socket /tmp/hardvoxel/admin.sock \
  -X POST http://localhost/v1/admin/tokens \
  -H 'content-type: application/json' \
  -d '{"name":"laptop","scopes":["deploy","read"]}'
```

Then, from the project directory:

```bash
node packages/cli/bin/hardvoxel.js login https://deploy.example.com
node packages/cli/bin/hardvoxel.js up
node packages/cli/bin/hardvoxel.js status
node packages/cli/bin/hardvoxel.js logs web
node packages/cli/bin/hardvoxel.js secret set db_password
node packages/cli/bin/hardvoxel.js secret list
node packages/cli/bin/hardvoxel.js rollback <deployment-id>
node packages/cli/bin/hardvoxel.js stop
node packages/cli/bin/hardvoxel.js down
```

For Caddy, systemd units, and the control-plane bootstrap, see
[`deploy/caddy/README.md`](deploy/caddy/README.md).

## Documentation

- Site: <https://hardvoxel.com>
- Docs: <https://hardvoxel.com/docs>

## Development

```bash
bun install
bun run dev          # site
bun test             # site + CLI tests
bun run check        # site typecheck
bun run lint
bun run build
bun run format:check
packages/cli/test/e2e.sh   # real Podman/Docker + Caddy smoke test
```

## Layout

```text
web/                 # TanStack Start site
packages/cli/        # the hardvoxel CLI
package.json         # workspace root
```

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md). By contributing, you agree to the Developer Certificate
of Origin in [DCO](DCO).

## Licence

Apache-2.0. See [LICENSE](LICENSE).

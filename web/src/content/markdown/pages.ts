export const pageMarkdown: Record<string, string> = {
  "/": `# Hardvoxel

Hardvoxel is an open-source appliance for running prebuilt OCI images on a Linux server you control. One config, one command, HTTPS, and automatic TLS.

## What it does

- Installs a Go daemon and CLI, and embedded Caddy on one server.
- Reads hardvoxel.json and deploys prebuilt images with domains, secrets, health checks, and volumes.
- Pulls the image, starts it without a route, waits for health, switches the Caddy route, and drains the old container.
- Keeps deployment snapshots and rolls back by creating a new current deployment.
- Upgrades in place: a new versioned release, a SQLite backup, and a daemon-only restart.

## What it is not

- Not a hosted service, paid plan, or support contract.
- Not a build pipeline. You build and push the image.
- Not Kubernetes or a multi-server scheduler. V1 targets one server.
- Not a bring-your-own-proxy product. Caddy is the ingress.

## Links

- Docs: https://hardvoxel.com/docs
- Features: https://hardvoxel.com/features
`,

  "/docs": `# Docs

Hardvoxel is a single-server appliance for prebuilt OCI images. Install the daemon and embedded Caddy once, then deploy over HTTPS from your project repository.

V1 preview. The core deploy, rollback, secrets, and upgrade paths are tested. Fresh-server TLS and migration verification are still in progress.

## Requirements

- A dedicated Linux server, amd64 or arm64.
- Rootful Docker Engine or rootful Podman.
- A control-plane DNS name, such as deploy.example.com.
- Ports 80 and 443 reachable from the internet.

The installer installs pinned Hardvoxel and Caddy releases, verifies their checksums, and owns ports 80 and 443. Do not run another reverse proxy on the same host.

## Install

Point the control-plane hostname at the server, then run:

~~~sh
curl -fsSL https://raw.githubusercontent.com/petermichon/hardvoxel/main/install.sh |
  sudo env HARDVOXEL_VERSION=0.1.0 bash -s -- --control-host deploy.example.com
~~~

Create the first token on the server:

~~~sh
sudo hardvoxel admin token create --name laptop
~~~

The token is shown once. The installer records the control-plane hostname and starts the daemon and Caddy. App hostnames and the control-plane hostname must all resolve to this server before TLS can be issued.

## Deploy a project

Keep a hardvoxel.json in the project repository:

~~~json
{
  "version": 1,
  "project": "my-app",
  "services": {
    "web": {
      "image": "ghcr.io/example/my-app:1.4.0",
      "domain": "app.example.com",
      "port": 3000,
      "healthcheck": {
        "path": "/health",
        "interval": 5,
        "timeout": 3,
        "retries": 3
      }
    }
  }
}
~~~

From your laptop:

~~~sh
hardvoxel login https://deploy.example.com
hardvoxel up
hardvoxel status
~~~

Hardvoxel pulls the image, starts the container without a route, waits for the health check, switches the Caddy route, drains the previous container, and then removes it. A failed health check leaves the previous version serving.

If the spec is unchanged and the current deployment succeeded, up returns without redeploying. Use --force to pull and redeploy anyway, including when the config uses a moving tag such as latest.

## Commands

- login <url>: store a server URL and token locally.
- up [--force]: apply hardvoxel.json; skip unchanged, or force a redeploy.
- status: show the project and latest deployment.
- deployments: list deployment snapshots.
- logs <service>: follow one service's logs.
- rollback <id>: deploy an older snapshot as the new current version.
- stop: stop the project's containers and keep its state.
- down: stop and remove the project's containers and network.
- secret set|list|rm: manage local project secrets on the server.
- admin token|audit|volume: manage tokens, audit events, and volumes.

## Configuration

- version: optional schema version, currently 1.
- project: required; lowercase letters, digits, and dashes.
- services: required; at least one service.
- image: required; a prebuilt OCI image reference.
- domain: optional app hostname served by Caddy with automatic TLS.
- port: container HTTP port for ingress; required with domain.
- ports: optional host binds such as "8080:80"; loopback by default.
- env: optional object of string, number, or boolean values.
- secrets: optional project-scoped secret names mounted at /run/secrets.
- volumes: optional named volumes such as "data:/data".
- healthcheck: optional HTTP path, port, interval, timeout, and retries.
- resources: optional CPU and memory limits.
- strategy: optional rolling or recreate; defaults by volume use.

## Secrets

Secrets are files on the server, not database rows. Set them locally on the server over its admin socket:

~~~sh
sudo hardvoxel secret set db_password --project my-app
sudo hardvoxel secret list --project my-app
~~~

Reference a secret from the config. It is mounted read-only at /run/secrets/db_password:

~~~json
"secrets": ["db_password"]
"env_from_secrets": { "DB_PASSWORD": "db_password" }
~~~

Existing containers keep their copy until they are redeployed. V1 has no secret versioning; rollback resolves the current secret values.

## Upgrades

Rerun the installer with a pinned ref. It installs a new versioned release, backs up SQLite, switches the current release, and restarts only the daemon. Caddy and the application containers keep serving traffic.

~~~sh
curl -fsSL https://raw.githubusercontent.com/petermichon/hardvoxel/main/install.sh |
  sudo env HARDVOXEL_VERSION=0.2.0 bash -s -- --upgrade
~~~

If the new daemon does not become healthy, the installer switches back to the previous release and restores the state backup. Use --upgrade-binaries to update Caddy too; that restarts Caddy and briefly interrupts ingress.

## What it does not do

- No builds. You build and push the image.
- No multi-server pooling yet. V1 targets one server.
- No hosted service, account, or paid plan.
- No Kubernetes or external ingress integration.
- No automatic updates. Upgrades are an explicit operator action.

## Links

- Features: https://hardvoxel.com/features
- About: https://hardvoxel.com/about
`,

  "/features": `# Features

Hardvoxel is small on purpose.

- Open source: read it, run it, change it.
- Prebuilt images: pull from Docker Hub, GHCR, or any OCI registry.
- One config: images, domains, secrets, health checks, and volumes in hardvoxel.json.
- HTTPS control plane: a local daemon deploys over a bearer-token API.
- Embedded ingress: Caddy owns 80/443 and obtains TLS certificates.
- Safe replacement: health gate, route switch, drain, rollback, and in-place upgrades.
- No cluster: one server, no scheduler to operate.

It does not build images, manage a cluster, or host your workload.

## Links

- Docs: https://hardvoxel.com/docs
- About: https://hardvoxel.com/about
`,

  "/about": `# About Hardvoxel

Hardvoxel is a personal, non-commercial open-source project for running prebuilt OCI images on a Linux server you control.

## What it does

It installs a local daemon and embedded Caddy. The daemon pulls images, deploys containers, checks health, switches routes, and keeps deployment snapshots. The CLI talks to the daemon over HTTPS.

## Project

- Status: v1 preview, open source
- Email: hello@hardvoxel.com
- Hosting provider: OVH SAS, Roubaix, France

The publisher's identification details are on file with the host under Article 1-1 II of the LCEN.

## Roadmap

- Now: single-server appliance with HTTPS, TLS, secrets, rollback, and upgrades.
- Next: fresh-server TLS and migration verification, then the first tagged release.
- Later: multi-server capacity pooling across machines.

## Links

- Docs: https://hardvoxel.com/docs
- Security: https://hardvoxel.com/security
`,

  "/security": `# Security

Hardvoxel is a single-server appliance. A local daemon owns the container runtime, embedded Caddy owns ports 80 and 443, and the CLI talks to the daemon over HTTPS with a bearer token.

## What runs on the server

- hardvoxel-daemon runs as root because it talks to Docker or Podman.
- hardvoxel-caddy runs as an unprivileged user with only low-port binding.
- SQLite stores deployment state, token hashes, and audit events.
- App ingress and health checks use loopback-only ports by default; public ports are explicit.

## Tokens and audit

Tokens have the form hv_<id>_<secret>, are hashed at rest, scoped, expiring, revocable, and shown once. Failed authentication is rate-limited. Authentication failures, token changes, deployments, and volume deletion are audited. Token and secret management stay on the local admin socket.

## Secrets

Secret values are 0600 files under /var/lib/hardvoxel/secrets. Containers receive read-only 0400 copies at /run/secrets/<name>. Values are not stored in SQLite, deployment snapshots, or logs. Use full-disk encryption and keep backups encrypted.

## What you control

- Images and registries.
- Domains, DNS, firewall rules, and certificates.
- The container runtime, host, and network.
- Secrets, backups, upgrades, and the rollback window.

## Docker is your boundary

Container isolation, image trust, and host hardening are Docker and operating-system concerns. The daemon has the effective privileges of the Docker socket.

## Report a vulnerability

Do not open a public issue. Email hello@hardvoxel.com with a description, the affected commit, and a reproduction if possible.

## Links

- Docs: https://hardvoxel.com/docs
- Legal: https://hardvoxel.com/legal
`,

  "/legal": `# Legal

Hardvoxel is a personal, non-commercial open-source project.

## Publisher

Under Article 1-1 II of the LCEN, the publisher's identification details have been communicated to the host and are not published on the site. The host may disclose them to a judicial authority.

## Host

OVH SAS, 2 rue Kellermann, 59100 Roubaix, France. +33 9 72 10 10 07.

## Contact

hello@hardvoxel.com

## Links

- Privacy: https://hardvoxel.com/privacy
- Terms: https://hardvoxel.com/terms
`,

  "/privacy": `# Privacy

This site is documentation for an open-source project. It does not have accounts, a newsletter, advertising, or tracking cookies.

## Controller

The publisher is the data controller. Contact hello@hardvoxel.com.

## Server logs

The host may process the IP address, request headers, timestamp, and requested URL for security and availability. Legal basis: legitimate interest. Retention: up to 30 days.

## Your rights

You can request access, correction, erasure, restriction, or objection, and request portability where it applies. Email hello@hardvoxel.com. You can also complain to the CNIL.

## Links

- Legal: https://hardvoxel.com/legal
- Terms: https://hardvoxel.com/terms
`,

  "/terms": `# Terms

This site documents an open-source project. It does not sell a product or provide a hosted service.

## Licence

The software is open source. Your use of the software is governed by its licence, not by this page.

## No warranty

The documentation and software are provided as is, without warranty of any kind. See the repository licence for the full disclaimer.

## Links

- Legal: https://hardvoxel.com/legal
- Privacy: https://hardvoxel.com/privacy
`,
};

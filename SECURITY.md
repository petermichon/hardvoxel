# Security policy

## Supported versions

Hardvoxel is v1 preview software. Security fixes are applied to the latest commit on `main` and to
the latest tagged release.

## Reporting a vulnerability

Do not open a public issue.

Email `hello@hardvoxel.com` with:

- a description of the issue;
- the affected version or commit;
- a minimal reproduction, if possible;
- any suggested fix.

You will get an acknowledgement within a few days. Please give time for a fix before public
disclosure.

## Scope

Hardvoxel installs a root-level daemon that owns the Docker or Podman socket, a local admin Unix
socket, and a loopback HTTPS API proxied by Caddy. The CLI talks to the daemon over HTTPS with a
bearer token. Secrets are files on the host and are copied read-only into containers.

In scope: the daemon, CLI, installer, token handling, route management, secret handling, and the
systemd/Caddy integration in this repository.

Out of scope: Docker, Podman, Caddy, the host operating system, and third-party container images.
Report those to their respective projects.

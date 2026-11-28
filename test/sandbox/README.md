# Offline ACME sandbox

This starts a local ACME environment that mimics the public certificate flow without contacting
Let's Encrypt.

- **Pebble** — Let's Encrypt's ACME test server.
- **Caddy** — running on the host with the `pebble` TLS profile.
- **Hardvoxel daemon** — normal Go daemon, loopback API.
- **nginx** — demo project served at `app.test`.

Pebble validates a real HTTP-01 challenge by resolving `app.test` to the host gateway and fetching
the challenge from Caddy. Caddy then serves the issued certificate.

## Requirements

- Linux with Podman or Docker.
- Go toolchain and `make` if `dist/` is not already built.
- `curl`, `python3`, `ss`, `tar`, and `install`.
- Ports `14000`, `15000`, `18080`, `18443`, and `5002` free.

## Run

```bash
test/sandbox/run.sh
```

The sandbox stays running and prints the URLs. Add the hosts entries it prints to use a browser:

```text
127.0.0.1 app.test deploy.test
```

Trust the generated root certificate in the browser, or use `curl --cacert`.

For a one-shot verification that tears everything down:

```bash
test/sandbox/run.sh --check
```

Expected output: `sandbox ok`.

## What it verifies

- Caddy’s ACME client configuration.
- Pebble certificate issuance through HTTP-01.
- Caddy’s automatic TLS for app hostnames added through the Hardvoxel route API.
- HTTPS routing to a deployed container.
- The control-plane HTTPS route.
- HTTP-to-HTTPS redirects.
- The generated certificate chain.

## Notes

- Pebble is a test CA only. Never use its roots or keys outside the sandbox.
- The sandbox keeps its temp files on `Ctrl-C` only if `HARDVOXEL_SANDBOX_KEEP=1` is set.
- Caddy is downloaded and checksum-verified if `HARDVOXEL_CADDY` is not set.
- The app certificate root is fetched from Pebble’s management API and written to the temp
  directory.

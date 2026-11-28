# Caddy bootstrap

Caddy is the data plane. It owns ports 80/443 and proxies both app traffic and the Hardvoxel
control plane.

## Files

- `caddy.example.json` — bootstrap config. Replace `deploy.example.com` with your control-plane
  hostname before installing.
- `../systemd/hardvoxel-caddy.service` — Caddy service.
- `../systemd/hardvoxel-daemon.service` — daemon service.

## Install

Caddy must be installed as `/usr/local/bin/caddy`. Adjust the unit if your binary is elsewhere.

```bash
sudo groupadd --system hardvoxel
sudo useradd --system --gid hardvoxel --home-dir /var/lib/hardvoxel-caddy \
  --shell /usr/sbin/nologin hardvoxel
sudo install -d -m 0755 /etc/hardvoxel
sudo install -m 0644 deploy/caddy/caddy.example.json /etc/hardvoxel/caddy.json
sudo editor /etc/hardvoxel/caddy.json   # replace deploy.example.com
```

Point the control-plane hostname at the server, then:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now hardvoxel-caddy hardvoxel-daemon
```

## Layout

```text
/etc/hardvoxel/caddy.json                 static bootstrap config
/run/hardvoxel-caddy/admin.sock           Caddy admin API
/run/hardvoxel/admin.sock                 Hardvoxel admin API
/var/lib/hardvoxel-caddy/                 certificates and Caddy data
/var/lib/hardvoxel/                       daemon state, secrets, deployment data
```

The control-plane route is static. The daemon manages only the `hardvoxel-apps` route set through
Caddy's `@id` admin API. A bad app deploy cannot remove the control-plane route.

## DNS

- The control-plane hostname must resolve to the server.
- App hostnames must resolve to the server.
- The control-plane hostname must be different from every app hostname.

Caddy obtains certificates automatically over HTTP-01 once DNS is correct.

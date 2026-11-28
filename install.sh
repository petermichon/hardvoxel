#!/usr/bin/env bash
set -euo pipefail

NODE_VERSION="24.22.3"
CADDY_VERSION="2.11.9"

NODE_SHA_X64="4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb"
NODE_SHA_ARM64="6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c"
CADDY_SHA_AMD64="0e85544340290a16ce4bfb76fe7d65e9de1bf3a6e67f5ccfff30b30d27ea4c73e078077b7bf3e58ae60b6b12e44327705287059c775bca5782e8ee85ea7edd75"
CADDY_SHA_ARM64="9e5e76d7888542924de2c25353ae87c5f77e2a22c5b1198633cae13688922282e05383d142599205c88d8d80eee5e967d291214d7abce4835329a191b20dd6e0"

INSTALL_ROOT="/opt/hardvoxel"
NODE_DIR="${INSTALL_ROOT}/node"
APP_DIR="${INSTALL_ROOT}/app"
STATE_DIR="/var/lib/hardvoxel"
CADDY_STATE_DIR="/var/lib/hardvoxel-caddy"
CONFIG_DIR="/etc/hardvoxel"
SYSTEMD_DIR="/etc/systemd/system"
ADMIN_GROUP="hardvoxel"

CONTROL_HOST=""
RUNTIME=""
UNINSTALL=0
PURGE=0
ASSUME_YES=0
TMP=""

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd || pwd)"

usage() {
  cat <<'EOF'
Hardvoxel installer

Usage:
  sudo ./install.sh --control-host deploy.example.com [options]
  sudo ./install.sh --uninstall [--purge --yes]

Options:
  --control-host <host>   Control-plane DNS name (required for install)
  --runtime <name>        docker or podman (default: auto-detect)
  --uninstall             Stop and remove Hardvoxel services and binaries
  --purge                 With --uninstall, remove state, config, and data
  --yes, -y               Non-interactive confirmation
  -h, --help              Show this message

Environment:
  HARDVOXEL_REF           Git ref to install when not running from a checkout
                          (default: main; pin a tag for production)
EOF
}

log() {
  printf '\n==> %s\n' "$*"
}

warn() {
  printf 'warning: %s\n' "$*" >&2
}

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

parse_args() {
  while (($#)); do
    case "$1" in
      --control-host)
        [[ $# -ge 2 ]] || die "--control-host needs a value"
        CONTROL_HOST="$2"
        shift 2
        ;;
      --control-host=*)
        CONTROL_HOST="${1#*=}"
        shift
        ;;
      --runtime)
        [[ $# -ge 2 ]] || die "--runtime needs a value"
        RUNTIME="$2"
        shift 2
        ;;
      --runtime=*)
        RUNTIME="${1#*=}"
        shift
        ;;
      --uninstall)
        UNINSTALL=1
        shift
        ;;
      --purge)
        PURGE=1
        shift
        ;;
      --yes | -y)
        ASSUME_YES=1
        shift
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      *)
        die "unknown option: $1"
        ;;
    esac
  done

  if [[ $PURGE -eq 1 && $UNINSTALL -eq 0 ]]; then
    die "--purge is only valid with --uninstall"
  fi
  if [[ $PURGE -eq 1 && $ASSUME_YES -ne 1 ]]; then
    die "--purge requires --yes"
  fi
  if [[ $UNINSTALL -eq 0 ]]; then
    [[ -n "$CONTROL_HOST" ]] || die "--control-host is required"
    CONTROL_HOST="${CONTROL_HOST,,}"
    CONTROL_HOST="${CONTROL_HOST%.}"
  fi
  if [[ -n "$RUNTIME" && "$RUNTIME" != "docker" && "$RUNTIME" != "podman" ]]; then
    die "--runtime must be docker or podman"
  fi
}

require_root() {
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    die "run as root (sudo ./install.sh ...)"
  fi
}

require_commands() {
  local command
  for command in systemctl journalctl curl tar sha256sum sha512sum xz getent install timeout awk grep sed groupadd useradd mktemp seq date; do
    command -v "$command" >/dev/null 2>&1 || die "missing required command: $command"
  done
}

detect_arch() {
  case "$(uname -m)" in
    x86_64 | amd64)
      NODE_ARCH="x64"
      CADDY_ARCH="amd64"
      NODE_SHA="$NODE_SHA_X64"
      CADDY_SHA="$CADDY_SHA_AMD64"
      ;;
    aarch64 | arm64)
      NODE_ARCH="arm64"
      CADDY_ARCH="arm64"
      NODE_SHA="$NODE_SHA_ARM64"
      CADDY_SHA="$CADDY_SHA_ARM64"
      ;;
    *)
      die "unsupported architecture: $(uname -m)"
      ;;
  esac
}

check_os() {
  [[ "$(uname -s)" == "Linux" ]] || die "Hardvoxel installs on Linux only"
  require_commands
}

check_runtime() {
  if [[ -z "$RUNTIME" ]]; then
    if command -v docker >/dev/null 2>&1 && timeout 5 docker info >/dev/null 2>&1; then
      RUNTIME="docker"
    elif command -v podman >/dev/null 2>&1 && timeout 10 podman info >/dev/null 2>&1; then
      RUNTIME="podman"
    else
      die "Docker Engine or rootful Podman is required. Install one and rerun."
    fi
  fi

  if ! timeout 10 "$RUNTIME" info >/dev/null 2>&1; then
    die "$RUNTIME is installed but not usable as root"
  fi
}

stop_existing() {
  if [[ -f "${SYSTEMD_DIR}/hardvoxel-daemon.service" || -f "${SYSTEMD_DIR}/hardvoxel-caddy.service" ]]; then
    log "Stopping existing Hardvoxel services"
    systemctl stop hardvoxel-daemon.service hardvoxel-caddy.service 2>/dev/null || true
  fi
}

check_ports() {
  if ! command -v ss >/dev/null 2>&1; then
    warn "ss is not available; cannot check whether ports 80/443/8787 are free"
    return
  fi

  if ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq ':(80|443|8787)$'; then
    die "ports 80, 443, or 8787 are already in use. Stop the other service and rerun."
  fi
}

check_dns() {
  [[ "$CONTROL_HOST" == *.* ]] || die "control host must be a DNS name, not a single label"
  [[ "$CONTROL_HOST" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] ||
    die "control host is not a valid DNS name"

  if ! getent ahosts "$CONTROL_HOST" >/dev/null 2>&1; then
    warn "$CONTROL_HOST does not resolve yet; Caddy will not be able to issue TLS until it does"
  fi
}

download() {
  local url="$1"
  local destination="$2"
  curl -fL --proto '=https' --tlsv1.2 --retry 3 --retry-delay 2 \
    --connect-timeout 15 -o "$destination" "$url"
}

verify_sha() {
  local file="$1"
  local expected="$2"
  printf '%s  %s\n' "$expected" "$file" | sha256sum -c - >/dev/null
}

verify_sha512() {
  local file="$1"
  local expected="$2"
  printf '%s  %s\n' "$expected" "$file" | sha512sum -c - >/dev/null
}

install_user() {
  if ! getent group "$ADMIN_GROUP" >/dev/null 2>&1; then
    groupadd --system "$ADMIN_GROUP"
  fi

  if ! id -u "$ADMIN_GROUP" >/dev/null 2>&1; then
    local nologin
    nologin="$(command -v nologin || echo /usr/sbin/nologin)"
    useradd --system --gid "$ADMIN_GROUP" --home-dir "$CADDY_STATE_DIR" \
      --shell "$nologin" "$ADMIN_GROUP"
  fi

  if [[ -n "${SUDO_USER:-}" && "${SUDO_USER}" != "root" ]]; then
    if command -v usermod >/dev/null 2>&1; then
      usermod -aG "$ADMIN_GROUP" "$SUDO_USER"
      warn "added ${SUDO_USER} to the ${ADMIN_GROUP} group; log out and back in to use the admin socket"
    else
      warn "add ${SUDO_USER} to the ${ADMIN_GROUP} group manually to use the admin socket"
    fi
  fi
}

install_dirs() {
  install -d -o root -g "$ADMIN_GROUP" -m 0700 "$STATE_DIR"
  install -d -o "$ADMIN_GROUP" -g "$ADMIN_GROUP" -m 0700 "$CADDY_STATE_DIR"
  install -d -o root -g root -m 0755 "$CONFIG_DIR"
  install -d -o root -g "$ADMIN_GROUP" -m 0750 /run/hardvoxel
  install -d -o "$ADMIN_GROUP" -g "$ADMIN_GROUP" -m 0750 /run/hardvoxel-caddy
  install -d -m 0755 "$INSTALL_ROOT"
}

install_node() {
  if [[ -x "${NODE_DIR}/bin/node" ]] &&
    "${NODE_DIR}/bin/node" --version 2>/dev/null | grep -qx "v${NODE_VERSION}"; then
    log "Node.js v${NODE_VERSION} already installed"
    return
  fi

  log "Installing Node.js v${NODE_VERSION}"
  local archive="${TMP}/node.tar.xz"
  download "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" "$archive"
  verify_sha "$archive" "$NODE_SHA"

  rm -rf "${TMP}/node"
  mkdir -p "${TMP}/node"
  tar -xJf "$archive" -C "${TMP}/node" --strip-components=1

  rm -rf "$NODE_DIR"
  mv "${TMP}/node" "$NODE_DIR"
  "${NODE_DIR}/bin/node" --version
}

install_caddy() {
  if [[ -x /usr/local/bin/caddy ]] &&
    /usr/local/bin/caddy version 2>/dev/null | grep -q "v${CADDY_VERSION}"; then
    log "Caddy v${CADDY_VERSION} already installed"
    return
  fi

  log "Installing Caddy v${CADDY_VERSION}"
  local archive="${TMP}/caddy.tar.gz"
  download "https://github.com/caddyserver/caddy/releases/download/v${CADDY_VERSION}/caddy_${CADDY_VERSION}_linux_${CADDY_ARCH}.tar.gz" "$archive"
  verify_sha512 "$archive" "$CADDY_SHA"

  rm -rf "${TMP}/caddy"
  mkdir -p "${TMP}/caddy"
  tar -xzf "$archive" -C "${TMP}/caddy"
  install -m 0755 "${TMP}/caddy/caddy" /usr/local/bin/caddy
  /usr/local/bin/caddy version
}

install_source() {
  local source
  if [[ -f "${SCRIPT_DIR}/packages/cli/bin/hardvoxel.js" ]]; then
    source="$SCRIPT_DIR"
    log "Installing Hardvoxel from ${source}"
  else
    local ref="${HARDVOXEL_REF:-main}"
    [[ "$ref" =~ ^[A-Za-z0-9._/-]+$ ]] || die "HARDVOXEL_REF contains invalid characters"
    log "Downloading Hardvoxel (${ref})"
    local archive="${TMP}/hardvoxel.tar.gz"
    download "https://github.com/petermichon/hardvoxel/archive/${ref}.tar.gz" "$archive"
    rm -rf "${TMP}/hardvoxel"
    mkdir -p "${TMP}/hardvoxel"
    tar -xzf "$archive" -C "${TMP}/hardvoxel" --strip-components=1
    source="${TMP}/hardvoxel"
  fi

  [[ -f "${source}/packages/cli/bin/hardvoxel.js" ]] || die "source is missing packages/cli"
  SOURCE_DIR="$source"

  rm -rf "$APP_DIR"
  install -d -m 0755 "$APP_DIR"
  cp -a "${source}/packages/cli/bin" "$APP_DIR/"
  cp -a "${source}/packages/cli/src" "$APP_DIR/"
  cp -a "${source}/packages/cli/package.json" "$APP_DIR/"
  if [[ -f "${source}/packages/cli/README.md" ]]; then
    cp -a "${source}/packages/cli/README.md" "$APP_DIR/"
  fi
}

install_wrappers() {
  log "Installing CLI wrappers"
  cat >/usr/local/bin/hardvoxel <<'EOF'
#!/bin/sh
exec /opt/hardvoxel/node/bin/node /opt/hardvoxel/app/bin/hardvoxel.js "$@"
EOF
  chmod 0755 /usr/local/bin/hardvoxel

  cat >/usr/local/bin/hardvoxel-daemon <<'EOF'
#!/bin/sh
exec /opt/hardvoxel/node/bin/node /opt/hardvoxel/app/bin/hardvoxel-daemon.js "$@"
EOF
  chmod 0755 /usr/local/bin/hardvoxel-daemon

  hardvoxel version
}

install_units() {
  log "Installing systemd units"
  install -m 0644 "${SOURCE_DIR}/deploy/systemd/hardvoxel-daemon.service" "$SYSTEMD_DIR/"
  install -m 0644 "${SOURCE_DIR}/deploy/systemd/hardvoxel-caddy.service" "$SYSTEMD_DIR/"
  systemctl daemon-reload
}

write_env() {
  printf 'HARDVOXEL_DOCKER=%s\n' "$RUNTIME" >"${CONFIG_DIR}/daemon.env"
  chmod 0644 "${CONFIG_DIR}/daemon.env"
}

render_caddy() {
  log "Writing Caddy bootstrap config"
  if [[ -f "${CONFIG_DIR}/caddy.json" ]]; then
    cp -a "${CONFIG_DIR}/caddy.json" "${CONFIG_DIR}/caddy.json.bak.$(date +%s)"
  fi

  install -m 0644 "${SOURCE_DIR}/deploy/caddy/caddy.example.json" "${CONFIG_DIR}/caddy.json"
  sed -i "s/deploy\\.example\\.com/${CONTROL_HOST}/g" "${CONFIG_DIR}/caddy.json"

  rm -f "${CADDY_STATE_DIR}/caddy/autosave.json" \
    "${CADDY_STATE_DIR}/.config/caddy/autosave.json"

  if command -v runuser >/dev/null 2>&1; then
    runuser -u "$ADMIN_GROUP" -- env \
      XDG_DATA_HOME="$CADDY_STATE_DIR" \
      XDG_CONFIG_HOME="$CADDY_STATE_DIR" \
      /usr/local/bin/caddy validate --config "${CONFIG_DIR}/caddy.json"
  else
    warn "runuser is not available; skipping Caddy config validation"
  fi
}

start_services() {
  log "Starting services"
  systemctl enable hardvoxel-caddy.service hardvoxel-daemon.service >/dev/null
  rm -f /run/hardvoxel-caddy/admin.sock /run/hardvoxel/admin.sock
  systemctl restart hardvoxel-caddy.service

  local attempt
  for attempt in $(seq 1 30); do
    [[ -S /run/hardvoxel-caddy/admin.sock ]] && break
    sleep 0.5
  done
  if [[ ! -S /run/hardvoxel-caddy/admin.sock ]]; then
    journalctl -u hardvoxel-caddy.service -n 50 --no-pager >&2 || true
    die "Caddy did not start"
  fi

  systemctl restart hardvoxel-daemon.service
  for attempt in $(seq 1 30); do
    if curl -fsS http://127.0.0.1:8787/v1/health >/dev/null 2>&1; then
      break
    fi
    sleep 0.5
  done
  if ! curl -fsS http://127.0.0.1:8787/v1/health >/dev/null 2>&1; then
    journalctl -u hardvoxel-daemon.service -n 50 --no-pager >&2 || true
    die "hardvoxel-daemon did not start"
  fi
}

summary() {
  cat <<EOF

Hardvoxel is installed.

Control plane: https://${CONTROL_HOST}
Runtime:       ${RUNTIME}
State:         ${STATE_DIR}
Caddy data:    ${CADDY_STATE_DIR}

Next, on this server:

  hardvoxel admin token create --name laptop

Then, from your project directory:

  hardvoxel login https://${CONTROL_HOST}
  hardvoxel up

Make sure ${CONTROL_HOST} and your app hostnames point at this server, and that
ports 80 and 443 are open in the firewall. Caddy will issue TLS once DNS is correct.
EOF
}

uninstall_hardvoxel() {
  require_root
  log "Stopping and disabling services"
  systemctl disable --now hardvoxel-daemon.service hardvoxel-caddy.service 2>/dev/null || true

  local runtime=""
  if command -v docker >/dev/null 2>&1 && timeout 5 docker info >/dev/null 2>&1; then
    runtime="docker"
  elif command -v podman >/dev/null 2>&1 && timeout 10 podman info >/dev/null 2>&1; then
    runtime="podman"
  fi

  if [[ -n "$runtime" ]]; then
    log "Removing Hardvoxel containers and networks"
    local containers
    containers="$("$runtime" ps -aq --filter label=hardvoxel.project 2>/dev/null || true)"
    if [[ -n "$containers" ]]; then
      # Word splitting is intentional: these are container IDs.
      "$runtime" rm -f $containers >/dev/null 2>&1 || true
    fi

    local networks network
    networks="$("$runtime" network ls -q --filter label=hardvoxel.project 2>/dev/null || true)"
    for network in $networks; do
      "$runtime" network rm "$network" >/dev/null 2>&1 || true
    done
  else
    warn "could not detect a usable container runtime; containers were not removed"
  fi

  rm -f "${SYSTEMD_DIR}/hardvoxel-daemon.service" "${SYSTEMD_DIR}/hardvoxel-caddy.service"
  systemctl daemon-reload
  rm -f /usr/local/bin/hardvoxel /usr/local/bin/hardvoxel-daemon
  rm -rf "$INSTALL_ROOT" /run/hardvoxel /run/hardvoxel-caddy

  if [[ $PURGE -eq 1 ]]; then
    log "Removing state, config, and Caddy data"
    rm -rf "$STATE_DIR" "$CADDY_STATE_DIR" "$CONFIG_DIR"
    rm -f /usr/local/bin/caddy
  fi

  echo
  echo "Hardvoxel services and binaries removed."
  if [[ $PURGE -eq 0 ]]; then
    echo "State and configuration were preserved. Use --purge --yes to remove them."
  fi
}

main() {
  parse_args "$@"

  if [[ $UNINSTALL -eq 1 ]]; then
    uninstall_hardvoxel
    return
  fi

  require_root
  check_os
  detect_arch
  check_runtime
  stop_existing
  check_ports
  check_dns

  TMP="$(mktemp -d /tmp/hardvoxel-install.XXXXXX)"
  trap 'rm -rf "$TMP"' EXIT

  install_user
  install_dirs
  install_node
  install_caddy
  install_source
  install_wrappers
  install_units
  write_env
  render_caddy
  start_services
  summary
}

main "$@"

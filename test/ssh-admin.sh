#!/usr/bin/env bash
set -euo pipefail

# Real SSH admin integration test.
#
# Starts a self-contained "remote host" container with sshd, the hardvoxel
# daemon, and the admin socket inside it. The test host only uses the normal
# `hardvoxel admin --ssh` path, so no host admin socket crosses a container
# boundary (which SELinux correctly denies).

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE="$(mktemp -d /tmp/hardvoxel-ssh.XXXXXX)"
CONTAINER="${HARDVOXEL_DOCKER:-}"
if [[ -z "$CONTAINER" ]]; then
  if command -v podman >/dev/null 2>&1; then
    CONTAINER=podman
  elif command -v docker >/dev/null 2>&1; then
    CONTAINER=docker
  else
    echo "error: Podman or Docker is required" >&2
    exit 1
  fi
fi
SSH_PORT="${HARDVOXEL_SSH_PORT:-22222}"
IMAGE="hardvoxel-ssh-test"
CONTAINER_NAME="hardvoxel-ssh-test"
CLI="${HARDVOXEL_CLI:-$ROOT/dist/hardvoxel}"
DAEMON="${HARDVOXEL_DAEMON:-$ROOT/dist/hardvoxel-daemon}"

cleanup() {
  local status=$?
  set +e
  if [[ $status -ne 0 && -n "$(command -v "$CONTAINER" 2>/dev/null)" ]]; then
    echo "--- container log ---" >&2
    "$CONTAINER" logs "$CONTAINER_NAME" 2>&1 | tail -40 >&2
  fi
  "$CONTAINER" rm -f "$CONTAINER_NAME" >/dev/null 2>&1
  "$CONTAINER" rmi -f "$IMAGE" >/dev/null 2>&1
  if [[ "${HARDVOXEL_SSH_KEEP:-0}" == "1" ]]; then
    echo "ssh test files kept at $BASE"
  else
    rm -rf "$BASE"
  fi
  exit $status
}
trap cleanup EXIT

need() {
  command -v "$1" >/dev/null 2>&1 || { echo "error: missing $1" >&2; exit 1; }
}

need ssh
need ssh-keygen
need python3
need ss
need "$CONTAINER"

if [[ ! -x "$CLI" || ! -x "$DAEMON" ]]; then
  command -v make >/dev/null 2>&1 || { echo "error: make is required" >&2; exit 1; }
  make -C "$ROOT" build
fi

if ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq ":${SSH_PORT}$"; then
  echo "error: SSH test port $SSH_PORT is already in use" >&2
  exit 1
fi

mkdir -p "$BASE/context"
ssh-keygen -q -t ed25519 -N "" -f "$BASE/key"
install -m 0644 "$BASE/key.pub" "$BASE/context/authorized_keys"
install -m 0755 "$CLI" "$BASE/context/hardvoxel"
install -m 0755 "$DAEMON" "$BASE/context/hardvoxel-daemon"

cat >"$BASE/context/start.sh" <<'EOF'
#!/bin/sh
set -eu
/usr/local/bin/hardvoxel-daemon \
  --state /var/lib/hardvoxel/state.db \
  --api 127.0.0.1:8787 \
  --admin-socket /run/hardvoxel/admin.sock \
  --secret-root /var/lib/hardvoxel/secrets \
  --secret-run-root /var/lib/hardvoxel/run/secrets \
  --reconcile-interval 0 >/var/log/hardvoxel-daemon.log 2>&1 &
for _ in $(seq 1 50); do
  [ -S /run/hardvoxel/admin.sock ] && break
  sleep 0.1
done
exec /usr/sbin/sshd -D -e
EOF

cat >"$BASE/context/Dockerfile" <<'EOF'
FROM docker.io/library/alpine:3.20
RUN apk add --no-cache openssh \
  && ssh-keygen -A \
  && mkdir -p /run/hardvoxel /var/lib/hardvoxel/secrets /var/lib/hardvoxel/run/secrets /root/.ssh \
  && chmod 700 /root/.ssh \
  && echo "PermitRootLogin yes" >>/etc/ssh/sshd_config \
  && echo "PasswordAuthentication no" >>/etc/ssh/sshd_config
COPY hardvoxel hardvoxel-daemon /usr/local/bin/
COPY authorized_keys /root/.ssh/authorized_keys
COPY start.sh /usr/local/bin/start.sh
RUN chmod 600 /root/.ssh/authorized_keys \
  && chmod 755 /usr/local/bin/hardvoxel /usr/local/bin/hardvoxel-daemon /usr/local/bin/start.sh
EXPOSE 22
CMD ["/usr/local/bin/start.sh"]
EOF

"$CONTAINER" build -t "$IMAGE" "$BASE/context" >/dev/null
"$CONTAINER" run -d --name "$CONTAINER_NAME" \
  -p "127.0.0.1:$SSH_PORT:22" \
  "$IMAGE" >/dev/null

SSH_TARGET="-p $SSH_PORT -i $BASE/key -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR root@127.0.0.1"
# shellcheck disable=SC2086
for _ in $(seq 1 100); do
  ssh $SSH_TARGET true >/dev/null 2>&1 && break
  sleep 0.2
done
# shellcheck disable=SC2086
ssh $SSH_TARGET true >/dev/null 2>&1 || {
  echo "error: test sshd did not start" >&2
  exit 1
}

# The remote daemon creates its own admin socket inside the container.
# shellcheck disable=SC2086
for _ in $(seq 1 50); do
  ssh $SSH_TARGET test -S /run/hardvoxel/admin.sock && break
  sleep 0.2
done
# shellcheck disable=SC2086
ssh $SSH_TARGET test -S /run/hardvoxel/admin.sock || {
  "$CONTAINER" exec "$CONTAINER_NAME" cat /var/log/hardvoxel-daemon.log >&2 || true
  echo "error: remote admin socket did not start" >&2
  exit 1
}

# shellcheck disable=SC2086
TOKEN_JSON="$(ssh $SSH_TARGET hardvoxel admin token create --name ssh-test --json)"
TOKEN_ID="$(printf '%s' "$TOKEN_JSON" |
  python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')"
[[ -n "$TOKEN_ID" ]] || { echo "error: token id missing" >&2; exit 1; }

"$CLI" admin token list --ssh "$SSH_TARGET" --json | grep -q "$TOKEN_ID"
"$CLI" admin audit --ssh "$SSH_TARGET" --json | grep -q 'token.create'
"$CLI" admin token revoke --ssh "$SSH_TARGET" "$TOKEN_ID" --json >/dev/null
"$CLI" admin token list --ssh "$SSH_TARGET" --json | grep -q '"revoked_at"'

printf 's3cret\n' | "$CLI" secret set db_password --project my-app --ssh "$SSH_TARGET" >/dev/null
"$CLI" secret list --project my-app --ssh "$SSH_TARGET" --json | grep -q 'db_password'
"$CLI" secret rm db_password --project my-app --ssh "$SSH_TARGET" >/dev/null
echo "ssh admin ok"

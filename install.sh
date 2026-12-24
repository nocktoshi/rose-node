#!/bin/sh
# Run rose-node on a VPS.
#   curl -fsSL https://raw.githubusercontent.com/nocktoshi/rose-node/main/install.sh | sudo sh
#
# This pulls the published image. The index stays in /var/lib/rose-node.

set -eu

IMAGE="${ROSE_NODE_IMAGE:-ghcr.io/nocktoshi/rose-node:latest}"
NAME="${ROSE_NODE_NAME:-rose-node}"
DASHBOARD_PORT="${ROSE_NODE_DASHBOARD_PORT:-8787}"
GRPC_PORT="${ROSE_NODE_GRPC_PORT:-50051}"
BIND="${ROSE_NODE_BIND:-127.0.0.1}"
DATA="${ROSE_NODE_DATA:-/var/lib/rose-node}"
SCRIPT_URL="${ROSE_NODE_SCRIPT_URL:-https://raw.githubusercontent.com/nocktoshi/rose-node/main/scripts/rose-node}"

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this as root: curl -fsSL https://raw.githubusercontent.com/nocktoshi/rose-node/main/install.sh | sudo sh" >&2
  exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "Installing Docker..."
  curl -fsSL https://get.docker.com | sh
fi

mkdir -p "$DATA"

echo "Pulling ${IMAGE}..."
if ! docker pull "$IMAGE"; then
  echo "Could not pull ${IMAGE}." >&2
  echo "Set ROSE_NODE_IMAGE if you were given a different name." >&2
  exit 1
fi

docker run -d \
  --name "$NAME" \
  --restart unless-stopped \
  -p "${BIND}:${DASHBOARD_PORT}:8787" \
  -p "${BIND}:${GRPC_PORT}:50051" \
  -v "${DATA}:/data" \
  "$IMAGE" >/dev/null

echo "Installing rose-node command..."
if [ -f "$(dirname "$0")/scripts/rose-node" ]; then
  cp "$(dirname "$0")/scripts/rose-node" /usr/local/bin/rose-node
else
  curl -fsSL "$SCRIPT_URL" -o /usr/local/bin/rose-node
fi
chmod 755 /usr/local/bin/rose-node

echo "🌹 Starting rose-node..."
i=0
while [ "$i" -lt 60 ]; do
  if command -v curl >/dev/null 2>&1; then
    curl -fsS "http://${BIND}:${DASHBOARD_PORT}/" >/dev/null 2>&1 && break
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O /dev/null "http://${BIND}:${DASHBOARD_PORT}/" && break
  else
    docker inspect -f '{{.State.Running}}' "$NAME" | grep -qx true && break
  fi
  i=$((i + 1))
  sleep 1
done

if [ "$i" -eq 60 ]; then
  echo "The container started, but the dashboard did not answer." >&2
  docker logs "$NAME" >&2 || true
  exit 1
fi

echo "🌹 🌹 🌹 rose-node started! 🌹 🌹 🌹 "
echo "  dashboard: http://${BIND}:${DASHBOARD_PORT}"
echo "  grpc:      ${BIND}:${GRPC_PORT}"
echo "  data:      ${DATA}"
echo "  rose-node status"
echo "  rose-node start"
echo "  rose-node update"
echo "Run \`rose-node update\` to pull a newer image. The index is kept."

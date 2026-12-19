#!/usr/bin/env bash
set -euo pipefail

# Sets up a local WAHA (WhatsApp HTTP API) Docker container for use with
# signalk-meshtastic's "Message <number> <text>" command and incoming WhatsApp
# message forwarding (via polling — no webhook or listening port required).

CONTAINER_NAME="${WAHA_CONTAINER_NAME:-signalk-waha}"
PORT="${WAHA_PORT:-3080}"
DATA_DIR="${WAHA_DATA_DIR:-${HOME}/.signalk-waha}"

if [ -n "${WAHA_IMAGE:-}" ]; then
  IMAGE="${WAHA_IMAGE}"
else
  case "$(uname -m)" in
    aarch64|arm64) IMAGE="devlikeapro/waha:gows-arm" ;;
    *) IMAGE="devlikeapro/waha:gows" ;;
  esac
fi

random_hex() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 16
  else
    head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

if ! command -v docker >/dev/null 2>&1; then
  echo "Error: docker is not installed. Install Docker first: https://docs.docker.com/engine/install/" >&2
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "Error: cannot reach the Docker daemon. Make sure Docker is running and your user has permission to use it." >&2
  exit 1
fi

mkdir -p "${DATA_DIR}/sessions"

# Reuse previously generated API key so re-running the script doesn't break an
# already configured plugin.
SECRETS_FILE="${DATA_DIR}/signalk-secrets.env"
if [ -f "${SECRETS_FILE}" ]; then
  # shellcheck disable=SC1090
  . "${SECRETS_FILE}"
fi
API_KEY="${WAHA_API_KEY:-${SAVED_API_KEY:-$(random_hex)}}"
umask 077
printf 'SAVED_API_KEY=%s\n' "${API_KEY}" > "${SECRETS_FILE}"

if docker ps -a --format '{{.Names}}' | grep -qx "${CONTAINER_NAME}"; then
  echo "Replacing existing container '${CONTAINER_NAME}' (session data in ${DATA_DIR}/sessions is preserved)..."
  docker rm -f "${CONTAINER_NAME}" >/dev/null
fi

echo "Pulling ${IMAGE}..."
docker pull "${IMAGE}"

echo "Starting ${CONTAINER_NAME} on port ${PORT}..."
docker run -d \
  --name "${CONTAINER_NAME}" \
  --restart unless-stopped \
  -p "${PORT}:3000" \
  -e "WAHA_API_KEY=${API_KEY}" \
  -e "WAHA_DASHBOARD_USERNAME=admin" \
  -e "WAHA_DASHBOARD_PASSWORD=${API_KEY}" \
  -e "WHATSAPP_DEFAULT_ENGINE=GOWS" \
  -e "WHATSAPP_START_SESSION=default" \
  -v "${DATA_DIR}/sessions:/app/.sessions" \
  "${IMAGE}" >/dev/null

echo -n "Waiting for WAHA to start"
READY=0
for _ in $(seq 1 30); do
  if curl -fsS -H "X-Api-Key: ${API_KEY}" "http://localhost:${PORT}/api/sessions" >/dev/null 2>&1; then
    READY=1
    break
  fi
  echo -n "."
  sleep 1
done
echo ""
if [ "${READY}" -ne 1 ]; then
  echo "Warning: WAHA did not respond yet. Check: docker logs ${CONTAINER_NAME}" >&2
fi

HOST_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
HOST_IP="${HOST_IP:-localhost}"

cat <<EOF

WAHA is running!

1. Pair your dedicated WhatsApp number:
   Open http://${HOST_IP}:${PORT}/dashboard
   Login: username "admin", password "${API_KEY}" (same as the API key below).
   On the dedicated phone: WhatsApp -> Settings -> Linked Devices -> Link a Device,
   then scan the QR code for the "default" session.

2. In Signal K, configure signalk-meshtastic -> WhatsApp message command:
   WAHA base URL:       http://${HOST_IP}:${PORT}
   WAHA API key:        ${API_KEY}
   WAHA session name:   default
   Forward incoming:    enabled (polls every 120s by default)

API key is saved in ${SECRETS_FILE} and reused on re-runs.
Logs:  docker logs -f ${CONTAINER_NAME}
Stop:  docker stop ${CONTAINER_NAME}
EOF

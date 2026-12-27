#!/usr/bin/env bash
# OpenHW Campus Box — One-Click / Guided Installer (Ubuntu / Debian / Raspberry Pi OS / macOS)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
OS_NAME="$(uname -s)"

echo "=========================================="
echo "  OpenHW Campus Box Guided Installer"
echo "=========================================="

# 1. Check Node.js (>= 18)
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 18+ is required." >&2
  if [[ "$OS_NAME" == "Linux" ]]; then
    echo "Install on Ubuntu/Debian/Pi OS: curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs" >&2
  elif [[ "$OS_NAME" == "Darwin" ]]; then
    echo "Install on macOS: brew install node" >&2
  fi
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if (( NODE_MAJOR < 18 )); then
  echo "Error: Node.js >= 18 is required (found $(node -v))." >&2
  exit 1
fi

# 2. Detect Docker Compose vs Native Node mode
INSTALL_MODE="docker"
if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  echo "Docker Compose not detected. Falling back to native Node.js backend mode."
  INSTALL_MODE="native"
fi

# 3. Optional Avahi mDNS setup on Linux (openhw.local)
if [[ "$OS_NAME" == "Linux" ]] && command -v apt-get >/dev/null 2>&1; then
  if ! dpkg -s avahi-daemon >/dev/null 2>&1; then
    read -r -p "Install avahi-daemon so students can use https://openhw.local? [Y/n]: " install_avahi || true
    if [[ ! "${install_avahi:-y}" =~ ^[Nn]$ ]]; then
      sudo apt-get update && sudo apt-get install -y avahi-daemon
    fi
  fi
  if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files | grep -q avahi-daemon; then
    sudo cp "${SCRIPT_DIR}/avahi/openhw.service" /etc/avahi/services/openhw.service 2>/dev/null || true
    sudo systemctl enable --now avahi-daemon || true
  fi
fi

# 4. Run interactive setup wizard (writes .env + projector-join.html + prints QR)
cd "${SCRIPT_DIR}"
node "${SCRIPT_DIR}/setup-wizard.mjs" "$@"

# 5. Start services
if [[ "$INSTALL_MODE" == "docker" ]]; then
  echo "Starting OpenHW Campus Box via Docker Compose..."
  docker compose -f "${SCRIPT_DIR}/docker-compose.yml" up -d

  if [[ "$OS_NAME" == "Linux" ]] && command -v systemctl >/dev/null 2>&1; then
    read -r -p "Install systemd service (openhw-campus.service) to auto-start on boot? [Y/n]: " install_svc || true
    if [[ ! "${install_svc:-y}" =~ ^[Nn]$ ]]; then
      TMP_SVC="$(mktemp "${SCRIPT_DIR}/.openhw-campus.service.XXXXXX")"
      sed "s|/opt/openhw-campus-box|${SCRIPT_DIR}|g" "${SCRIPT_DIR}/systemd/openhw-campus.service" > "${TMP_SVC}"
      sudo cp "${TMP_SVC}" /etc/systemd/system/openhw-campus.service
      rm -f "${TMP_SVC}"
      sudo systemctl daemon-reload
      sudo systemctl enable openhw-campus.service
      echo "Installed & enabled openhw-campus.service."
    fi
  fi
else
  echo "Starting OpenHW backend in native Node mode..."
  if [[ ! -d "${BACKEND_DIR}/node_modules" ]]; then
    (cd "${BACKEND_DIR}" && npm ci --omit=dev)
  fi
  cp "${SCRIPT_DIR}/.env" "${BACKEND_DIR}/.env"
  (cd "${BACKEND_DIR}" && nohup npm start > "${SCRIPT_DIR}/campus-backend.log" 2>&1 &)
  echo "Backend started in background (log: ${SCRIPT_DIR}/campus-backend.log)."
fi

echo ""
echo "Setup complete! Open ${SCRIPT_DIR}/projector-join.html on the classroom projector."

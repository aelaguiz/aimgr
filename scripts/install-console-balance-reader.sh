#!/usr/bin/env bash
set -euo pipefail

LABEL="com.aimgr.console-balance"
DOMAIN="gui/$(id -u)"
AGENTS_DIR="${HOME}/Library/LaunchAgents"
PLIST_PATH="${AGENTS_DIR}/${LABEL}.plist"
LOG_DIR="${HOME}/.aimgr/logs"
AIM="${HOME}/.local/bin/aim"

if [[ $# -gt 1 || ( $# -eq 1 && "$1" != "--status" && "$1" != "--uninstall" ) ]]; then
  printf 'Usage: bash scripts/install-console-balance-reader.sh [--status|--uninstall]\n' >&2
  exit 2
fi
if [[ "$(uname -s)" != "Darwin" ]]; then
  printf 'The Console balance reader installer supports macOS only.\n' >&2
  exit 1
fi

case "${1:-}" in
  --status)
    launchctl print "${DOMAIN}/${LABEL}"
    exit
    ;;
  --uninstall)
    launchctl bootout "${DOMAIN}/${LABEL}" >/dev/null 2>&1 || true
    rm -f "${PLIST_PATH}"
    printf 'Removed %s\n' "${PLIST_PATH}"
    exit
    ;;
esac

if [[ ! -x "${AIM}" ]]; then
  printf 'Missing AIM wrapper at %s\n' "${AIM}" >&2
  exit 1
fi

umask 077
mkdir -p "${AGENTS_DIR}" "${LOG_DIR}"
TEMP_PLIST="$(mktemp "${PLIST_PATH}.tmp.XXXXXX")"
trap 'rm -f "${TEMP_PLIST}"' EXIT

cat >"${TEMP_PLIST}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${LABEL}</string>
    <key>ProgramArguments</key>
    <array>
      <!-- Anthropic only: reading AI Studio opened BrowserOS windows on Amir's screen every 15 minutes (December 11, 2026). -->
      <string>${AIM}</string>
      <string>keys</string>
      <string>balance</string>
      <string>anthropic</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>StartInterval</key>
    <integer>900</integer>
    <key>StandardOutPath</key>
    <string>${LOG_DIR}/console-balance.log</string>
    <key>StandardErrorPath</key>
    <string>${LOG_DIR}/console-balance.log</string>
  </dict>
</plist>
EOF

plutil -lint "${TEMP_PLIST}" >/dev/null
launchctl bootout "${DOMAIN}/${LABEL}" >/dev/null 2>&1 || true
mv -f "${TEMP_PLIST}" "${PLIST_PATH}"
launchctl bootstrap "${DOMAIN}" "${PLIST_PATH}"
printf 'Installed %s\n' "${PLIST_PATH}"

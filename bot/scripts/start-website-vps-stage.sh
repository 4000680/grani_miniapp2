#!/usr/bin/env bash
set -euo pipefail

if [[ $EUID -ne 0 || $(hostname -s) != smiling-aqua ]]; then
  echo 'Run this script as root on the Moscow VPS (smiling-aqua).' >&2
  exit 1
fi

app=/opt/grani-website-api-stage
node=/opt/grani-node/bin/node
test -x "$node"
test -r "$app/bot/src/website-vps.js"
test -d "$app/node_modules"

umask 077
read -rsp 'Ключ AvtoVinCod: ' avc_token </dev/tty
printf '\n'
if [[ ! "$avc_token" =~ ^[A-Za-z0-9._~+/-]+=*$ ]]; then
  echo 'Ключ пуст или содержит неожиданные символы.' >&2
  exit 1
fi
printf 'AVC_TOKEN=%s\n' "$avc_token" | install -m 600 /dev/stdin /etc/grani-website-api.env
unset avc_token

install -m 644 /dev/stdin /etc/systemd/system/grani-website-api.service <<'UNIT'
[Unit]
Description=Grani website API
After=network-online.target
Wants=network-online.target

[Service]
DynamicUser=yes
StateDirectory=grani-website-api
WorkingDirectory=/opt/grani-website-api-stage
EnvironmentFile=/etc/grani-website-api.env
Environment=WEBSITE_FTS_DB=/var/lib/grani-website-api/fts.sqlite
Environment=WEBSITE_PORT=8791
ExecStart=/opt/grani-node/bin/node bot/src/website-vps.js
Restart=on-failure

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl restart grani-website-api
systemctl is-active grani-website-api

base=http://127.0.0.1:8791/api/website
origin='Origin: https://grani-br.ru'
pdf=$(curl -sS --max-time 10 --retry 3 --retry-connrefused -o /dev/null -w '%{http_code}' \
  -X OPTIONS -H "$origin" "$base/util/document")
vin=$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' \
  -H "$origin" -H 'Content-Type: application/json' --data '{}' "$base/fts")
printf 'PDF API: %s\nVIN API: %s\n' "$pdf" "$vin"
[[ "$pdf" == 204 && "$vin" == 400 ]]

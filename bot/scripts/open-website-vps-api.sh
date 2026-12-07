#!/usr/bin/env bash
set -euo pipefail

[[ $EUID -eq 0 && $(hostname -s) == smiling-aqua ]]
systemctl is-active --quiet grani-website-api
config=/etc/nginx/sites-available/grani-website-api
backup=$(mktemp /root/grani-website-api-nginx.XXXXXX)
cp -- "$config" "$backup"
if python3 - "$config" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
content = path.read_text()
restriction = "        allow 127.0.0.1;\n        deny all;\n"
if content.count(restriction) != 1:
    raise SystemExit("Expected staging access restriction was not found")
path.write_text(content.replace(restriction, "", 1))
PY
then
  if ! nginx -t || ! systemctl reload nginx; then
    cp -- "$backup" "$config"
    nginx -t && systemctl reload nginx
    exit 1
  fi
else
  exit 1
fi

echo 'Website API: открыт HTTPS для маршрутов сайта.'

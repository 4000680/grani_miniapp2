#!/usr/bin/env bash
set -euo pipefail

[[ $EUID -eq 0 && $(hostname -s) == smiling-aqua ]]
config=/etc/nginx/sites-available/grani-website-api
backup=$(mktemp /root/grani-website-api-nginx.XXXXXX)
cp -- "$config" "$backup"
python3 - "$config" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
content = path.read_text()
old = "util/(document|declaration)"
new = "util/(options|manual|document|declaration)"
if content.count(old) == 1:
    path.write_text(content.replace(old, new, 1))
elif content.count(new) != 1:
    raise SystemExit("Expected nginx route was not found")
PY
if ! nginx -t || ! systemctl reload nginx; then
  cp -- "$backup" "$config"
  nginx -t && systemctl reload nginx
  exit 1
fi

systemctl restart grani-website-api
domain=website-api.grani-br.ru
curl -fsS --max-time 12 --retry 3 --retry-all-errors --resolve "$domain:443:127.0.0.1" \
  -H 'Origin: https://grani-br.ru' "https://$domain/api/website/util/options" |
python3 -c 'import json,sys; assert json.load(sys.stdin)["rows"]; print("Справочник: OK")'
curl -fsS --max-time 12 --resolve "$domain:443:127.0.0.1" \
  -H 'Origin: https://grani-br.ru' -H 'Content-Type: application/json' \
  --data '{"category":"M1","hybridType":"combustion","year":"2025","ccm":"2000","engineKw":"205.94"}' \
  "https://$domain/api/website/util/manual" |
python3 -c 'import json,sys; r=json.load(sys.stdin); assert r["vehicle"]["totalKw"]==205.94; print("Ручной расчёт: OK,", r["results"][0]["fees"][0]["amount"], "руб.")'

#!/usr/bin/env bash
set -euo pipefail

domain=website-api.grani-br.ru
vps_ip=45.86.75.17
if [[ $EUID -ne 0 || $(hostname -s) != smiling-aqua ]]; then
  echo 'Run this script as root on the Moscow VPS (smiling-aqua).' >&2
  exit 1
fi

if ! getent ahostsv4 "$domain" | awk 'NR==1 {print $1}' | grep -Fxq "$vps_ip"; then
  echo "DNS пока не показывает $vps_ip для $domain." >&2
  exit 1
fi

systemctl is-active --quiet grani-website-api
python3 - <<'PY'
import json
from pathlib import Path
from urllib.request import Request, urlopen

name, token = Path('/etc/grani-website-api.env').read_text().strip().split('=', 1)
if name != 'AVC_TOKEN' or not token:
    raise SystemExit('AvtoVinCod: ключ отсутствует')
req = Request('https://api.avtovincod.ru/customs-fts?vin=X7TEST00000000001',
              headers={'Authorization': f'Bearer {token}'})
with urlopen(req, timeout=30) as response:
    result = json.load(response)
    if response.status != 200 or result.get('success') != 1 or result.get('testMode') is not True:
        raise SystemExit('AvtoVinCod: тестовый ответ не подтверждён')
print('AvtoVinCod: testMode OK')
PY

config=/etc/nginx/sites-available/grani-website-api
if [[ ! -e "$config" ]]; then
  cat > "$config" <<'NGINX'
server {
    listen 80;
    server_name website-api.grani-br.ru;
    location ^~ /.well-known/acme-challenge/ { root /var/www/letsencrypt; }
    location / { return 404; }
}
NGINX
fi
ln -sfn "$config" /etc/nginx/sites-enabled/grani-website-api
nginx -t
systemctl reload nginx

certbot certonly --non-interactive --keep-until-expiring \
  --webroot -w /var/www/letsencrypt -d "$domain"

if ! grep -Fq 'listen 443 ssl;' "$config"; then
  cat >> "$config" <<'NGINX'

server {
    listen 443 ssl;
    server_name website-api.grani-br.ru;
    ssl_certificate /etc/letsencrypt/live/website-api.grani-br.ru/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/website-api.grani-br.ru/privkey.pem;
    client_max_body_size 6m;
    proxy_read_timeout 100s;

    location ~ ^/api/website/(fts|util/(document|declaration))$ {
        allow 127.0.0.1;
        deny all;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_pass http://127.0.0.1:8791;
    }

    location / { return 404; }
}
NGINX
fi
nginx -t
systemctl reload nginx
systemctl enable grani-website-api

status=$(curl -sS --max-time 10 --resolve "$domain:443:127.0.0.1" \
  -X OPTIONS -H 'Origin: https://grani-br.ru' \
  -o /dev/null -w '%{http_code}' "https://$domain/api/website/util/document")
printf 'PDF API через HTTPS: %s\n' "$status"
[[ "$status" == 204 ]]

#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
domain=website-api.grani-br.ru
curl -fsS --max-time 25 --resolve "$domain:443:127.0.0.1" \
  -H 'Origin: https://grani-br.ru' \
  -F "file=@$root/bot/test/fixtures/website-vps-synthetic-sbkts.pdf;type=application/pdf" \
  "https://$domain/api/website/util/document" |
python3 -c '
import json, sys

result = json.load(sys.stdin)
vehicle = result["vehicle"]
fees = [fee["amount"] for row in result["results"] for fee in row["fees"]]
if vehicle["model"] != "TEST MODEL" or vehicle["totalKw"] != 241 or not fees or min(fees) <= 0:
    raise SystemExit("Synthetic SBKTS: unexpected calculation result")
print("СБКТС через HTTPS: OK,", vehicle["totalKw"], "кВт")
'

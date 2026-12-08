#!/usr/bin/env python3
from pathlib import Path
from urllib.request import Request, urlopen
import json
import os
import stat
import tempfile

old_api = b"https://grani-miniapp2.4000680.workers.dev/api/website/util/"
new_api = b"https://website-api.grani-br.ru/api/website/util/"
old_icon = b'<link rel="icon" type="image/png" sizes="120x120" href="/favicon.png">'
new_icon = b'<link rel="icon" type="image/png" sizes="180x180" href="/grani-icon-180.png">'
old_base = b"const api = '" + old_api + b"';"
new_base = b"const api = '" + new_api + b"';"
old_fetch = (b"        const targetApi = ['document', 'declaration'].includes(mode) ? '"
             + new_api + b"' : api;\n      const response = await fetch(targetApi + mode, init);")
new_fetch = b"        const response = await fetch(api + mode, init);"
replacements = [(old_base, new_base), (old_fetch, new_fetch), (old_icon, new_icon)]

root = Path.home() / "grani-br/public_html"
candidates = []
for name in ("index.html", "index.htm"):
    path = root / name
    if path.is_file() and not path.is_symlink():
        data = path.read_bytes()
        if all(data.count(old) == 1 for old, _ in replacements):
            candidates.append((path, data))
if len(candidates) != 1:
    raise SystemExit("Ожидаемая версия главной страницы не найдена. Файлы не изменены.")
page, original = candidates[0]

with urlopen("https://grani-br.ru/grani-icon-180.png", timeout=12) as response:
    if response.read(8) != b"\x89PNG\r\n\x1a\n":
        raise SystemExit("Файл иконки недоступен.")
origin = {"Origin": "https://grani-br.ru"}
with urlopen(Request(new_api.decode() + "options", headers=origin), timeout=12) as response:
    if response.headers.get("Access-Control-Allow-Origin") != origin["Origin"] or not json.load(response)["rows"]:
        raise SystemExit("Справочник московского API недоступен.")
payload = dict(category="M1", hybridType="combustion", year="2025", ccm="2000", engineKw="205.94")
request = Request(new_api.decode() + "manual", data=json.dumps(payload).encode(),
                  headers={**origin, "Content-Type": "application/json"})
with urlopen(request, timeout=12) as response:
    result = json.load(response)
    if response.headers.get("Access-Control-Allow-Origin") != origin["Origin"] or result["vehicle"]["totalKw"] != 205.94 or not result["results"][0]["fees"][0]["amount"] > 0:
        raise SystemExit("Московский API не вернул ожидаемый расчёт.")

updated = original
for old, new in replacements:
    updated = updated.replace(old, new, 1)
backups = Path.home() / "grani-website-backups"
backups.mkdir(mode=0o700, exist_ok=True)
with tempfile.NamedTemporaryFile(dir=backups, prefix="index-", suffix=".html", delete=False) as backup:
    backup.write(original)
with tempfile.NamedTemporaryFile(dir=root, prefix=".grani-api-", delete=False) as pending:
    pending.write(updated)
    pending_path = Path(pending.name)
try:
    if page.read_bytes() != original:
        raise SystemExit("Страница изменилась во время настройки. Публикация остановлена.")
    pending_path.chmod(stat.S_IMODE(page.stat().st_mode))
    os.replace(pending_path, page)
finally:
    if pending_path.exists():
        pending_path.unlink()
print("Ручной расчёт и фирменная иконка опубликованы:", page)
print("Резервная копия:", backup.name)

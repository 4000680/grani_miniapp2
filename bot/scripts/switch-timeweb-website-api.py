#!/usr/bin/env python3
from pathlib import Path
from urllib.request import Request, urlopen
import os
import shutil
import stat
import tempfile

old_base = b"https://grani-miniapp2.4000680.workers.dev/api/website/"
new_base = b"https://website-api.grani-br.ru/api/website/"
old_fts = b'data-endpoint="' + old_base + b'fts"'
new_fts = b'data-endpoint="' + new_base + b'fts"'
old_fetch = b"const response = await fetch(api + mode, init);"
new_fetch = (
    b"const targetApi = ['document', 'declaration'].includes(mode) ? '"
    + new_base
    + b"util/' : api;\n      const response = await fetch(targetApi + mode, init);"
)
root = Path.home() / "grani-br" / "public_html"
candidates = []
for name in ("index.html", "index.htm"):
    path = root / name
    if path.is_file() and not path.is_symlink():
        data = path.read_bytes()
        if data.count(old_fts) == 1 and data.count(old_fetch) == 1:
            candidates.append((path, data))
if len(candidates) != 1:
    raise SystemExit("Could not identify exactly one original page with both API routes.")
page, original = candidates[0]

for route in ("fts", "util/document", "util/declaration"):
    request = Request(new_base.decode() + route, method="OPTIONS",
                      headers={"Origin": "https://grani-br.ru"})
    with urlopen(request, timeout=12) as response:
        if response.status != 204 or response.headers.get("Access-Control-Allow-Origin") != "https://grani-br.ru":
            raise SystemExit("Moscow API is not ready: " + route)

updated = original.replace(old_fts, new_fts, 1).replace(old_fetch, new_fetch, 1)
backups = Path.home() / "grani-website-backups"
backups.mkdir(mode=0o700, exist_ok=True)
with tempfile.NamedTemporaryFile(dir=backups, prefix="index-", suffix=".html", delete=False) as backup:
    backup.write(original)
with tempfile.NamedTemporaryFile(dir=root, prefix=".grani-api-", delete=False) as pending:
    pending.write(updated)
    pending_path = Path(pending.name)
try:
    if page.read_bytes() != original:
        raise SystemExit("The page changed during publication. Aborted.")
    pending_path.chmod(stat.S_IMODE(page.stat().st_mode))
    os.replace(pending_path, page)
finally:
    if pending_path.exists():
        pending_path.unlink()
print("Обновлён файл:", page)
print("Резервная копия:", backup.name)

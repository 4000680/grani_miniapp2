#!/usr/bin/env bash
set +x
set -euo pipefail

if (( EUID != 0 )); then
  echo 'Запустите установку от root на VPS.' >&2
  exit 1
fi

package_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
service_dir=/opt/grani-contracts
dropin_dir=/etc/systemd/system/grani-contracts.service.d
dropin="$dropin_dir/95-paddle-pilot.conf"
test -f "$service_dir/server.py"
test -f /etc/grani-contracts.env
systemctl is-active --quiet grani-contracts
command -v pdftoppm >/dev/null

if ! /usr/bin/python3 -m venv --help >/dev/null 2>&1 || ! dpkg-query -W -f='${db:Status-Status}' python3-venv 2>/dev/null | grep -qx installed; then
  apt-get install -y python3-venv
fi
if ! ldconfig -p | grep 'libGL\.so\.1' >/dev/null; then
  apt-get install -y libgl1
fi

pilot=$(mktemp -d "$service_dir/paddle-pilot.XXXXXXXX")
chmod 0755 "$pilot"
install -m 0644 "$package_dir/paddle_passport.py" "$package_dir/server_paddle.py" "$pilot/"
/usr/bin/python3 -m venv "$pilot/venv"
"$pilot/venv/bin/pip" install --disable-pip-version-check 'paddlepaddle==3.2.0' 'paddleocr==3.3.1' 'Pillow>=10,<13'

echo 'Загружаем модели PaddleOCR и проверяем запуск на пустом изображении.'
PADDLE_PDX_CACHE_HOME="$pilot/cache" "$pilot/venv/bin/python" "$pilot/paddle_passport.py" --download
mv -- "$pilot/cache/official_models" "$pilot/models"
chmod -R a+rX "$pilot/models"

mkdir -p "$dropin_dir"
if [[ -f "$dropin" ]]; then
  cp -p "$dropin" "$pilot/previous.conf"
fi
cat > "$dropin.new" <<EOF
[Service]
ExecStart=
ExecStart=$pilot/venv/bin/python $pilot/server_paddle.py
Environment=PADDLE_PDX_CACHE_HOME=/tmp/grani-paddle-pilot
Environment=PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK=True
EOF
mv -f "$dropin.new" "$dropin"

if systemctl daemon-reload && systemctl restart grani-contracts; then
  . /etc/grani-contracts.env
  for attempt in {1..10}; do
    status=$(curl --noproxy '*' --max-time 2 -s -o /dev/null -w '%{http_code}' \
      --header @<(printf 'Authorization: Bearer %s\n' "$CONTRACT_SERVICE_TOKEN") \
      --data-binary 'test invalid image' http://127.0.0.1:8789/ocr-paddle || true)
    if [[ $status == 422 ]] && systemctl is-active --quiet grani-contracts; then
      echo 'Тестовый PaddleOCR подключён.'
      exit 0
    fi
    sleep 1
  done
fi

echo 'Проверка маршрута не прошла. Восстанавливаем прежнюю службу.' >&2
if [[ -f "$pilot/previous.conf" ]]; then
  install -m 0644 "$pilot/previous.conf" "$dropin"
else
  rm -f "$dropin"
fi
systemctl daemon-reload
systemctl restart grani-contracts
exit 1

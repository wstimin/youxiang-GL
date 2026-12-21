#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
if [ ! -e .env ]; then
  port=${1:-17891}
  case "$port" in ''|*[!0-9]*) echo 'Invalid port' >&2; exit 1 ;; esac
  [ "$port" -ge 1024 ] && [ "$port" -le 65535 ]
  printf 'CODEMAIL_PORT=%s\n' "$port" > .env
fi
sh scripts/init.sh baota
docker compose -f docker-compose.yml up -d --wait --wait-timeout 180
echo "请在宝塔中为下方本机地址配置 HTTPS 反向代理，再访问域名完成安装。"
docker compose -f docker-compose.yml port web 3000
echo "初次安装码位于 $(pwd)/config/app.env 中的 SETUP_KEY，请勿公开。"

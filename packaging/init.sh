#!/bin/sh
set -eu
umask 077
mode=${1:-1panel}
[ -f docker-compose.yml ] && [ -f .env ] || { echo 'Run in the installed project directory' >&2; exit 1; }
mkdir -p config backups
chmod 700 config
if [ ! -e config/app.env ] && [ ! -e config/db.env ]; then
  [ ! -e data/PG_VERSION ] || { echo 'Restore the original configuration first' >&2; exit 1; }
  command -v openssl >/dev/null
  password=$(openssl rand -hex 24)
  key=$(openssl rand -hex 32)
  pepper=$(openssl rand -hex 32)
  setup=$(openssl rand -hex 24)
  cat > config/db.env <<EOF
POSTGRES_DB=codevault
POSTGRES_USER=codevault
POSTGRES_PASSWORD=$password
PGPASSWORD=$password
EOF
  cat > config/app.env <<EOF
DATABASE_URL=postgresql://codevault:$password@db:5432/codevault
MASTER_KEY_HEX=$key
TOKEN_PEPPER_HEX=$pepper
SETUP_KEY=$setup
INSTALL_MODE=$mode
CHECK_RELEASES=1
TRUST_PROXY=1
EOF
fi
test -s config/app.env && test -s config/db.env || exit 1
grep -qx "INSTALL_MODE=$mode" config/app.env
chmod 600 config/db.env config/app.env .env
sh scripts/install-maintenance.sh "$mode"

#!/bin/sh
set -eu

REPOSITORY="wstimin/youxiang-GL"
IMAGE_REPOSITORY="wstimin/youxiang-gl"
BRANCH="main"
INSTALL_DIR="${INSTALL_DIR:-/opt/icloud-hq}"
RAW_BASE="https://raw.githubusercontent.com/${REPOSITORY}/${BRANCH}"
COMPOSE_FILE="compose.production.yaml"

say() {
  printf '%s\n' "$*"
}

fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

prompt() {
  label="$1"
  default_value="${2:-}"
  if [ -n "$default_value" ]; then
    printf '%s [%s]: ' "$label" "$default_value" >/dev/tty
  else
    printf '%s: ' "$label" >/dev/tty
  fi
  IFS= read -r answer </dev/tty
  if [ -z "$answer" ]; then answer="$default_value"; fi
  REPLY="$answer"
}

prompt_secret() {
  label="$1"
  printf '%s: ' "$label" >/dev/tty
  stty -echo </dev/tty
  IFS= read -r answer </dev/tty
  stty echo </dev/tty
  printf '\n' >/dev/tty
  REPLY="$answer"
}

require_root() {
  if [ "$(id -u)" -ne 0 ]; then
    if command -v sudo >/dev/null 2>&1; then
      exec sudo -E sh "$0" "$@"
    fi
    fail "Run this script as root."
  fi
}

install_docker() {
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    return
  fi
  command -v curl >/dev/null 2>&1 || {
    if command -v apt-get >/dev/null 2>&1; then
      apt-get update
      apt-get install -y ca-certificates curl
    else
      fail "Install curl and Docker, then run this script again."
    fi
  }
  say "Installing Docker Engine..."
  installer="$(mktemp)"
  curl -fsSL https://get.docker.com -o "$installer"
  sh "$installer"
  rm -f "$installer"
  docker compose version >/dev/null 2>&1 || fail "Docker Compose plugin is unavailable."
}

download_runtime_files() {
  mkdir -p "$INSTALL_DIR"
  mkdir -p "${INSTALL_DIR}/backups"
  if [ -f "${INSTALL_DIR}/.env" ]; then
    mkdir -p "${INSTALL_DIR}/recovery-config"
    chmod 700 "${INSTALL_DIR}/recovery-config"
    config_dir="$(mktemp -d "${INSTALL_DIR}/recovery-config/config-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXXXX")"
    for file in .env "$COMPOSE_FILE" Caddyfile backup.sh; do
      if [ -f "${INSTALL_DIR}/$file" ]; then cp "${INSTALL_DIR}/$file" "$config_dir/"; fi
    done
    chmod 600 "$config_dir/.env"
  fi
  staging="$(mktemp -d "${INSTALL_DIR}/.runtime.XXXXXXXX")"
  curl -fsSL "${RAW_BASE}/${COMPOSE_FILE}" -o "$staging/$COMPOSE_FILE"
  curl -fsSL "${RAW_BASE}/Caddyfile" -o "$staging/Caddyfile"
  curl -fsSL "${RAW_BASE}/scripts/backup.sh" -o "$staging/backup.sh"
  for file in maintenance.cjs install-maintenance.sh codemail-maintenance.service codemail-maintenance.timer; do
    curl -fsSL "${RAW_BASE}/scripts/$file" -o "$staging/$file"
    test -s "$staging/$file"
  done
  sh -n "$staging/install-maintenance.sh"
  sh -n "$staging/backup.sh"
  for file in "$COMPOSE_FILE" Caddyfile backup.sh; do
    test -s "$staging/$file"
  done
  for file in "$COMPOSE_FILE" Caddyfile backup.sh maintenance.cjs install-maintenance.sh codemail-maintenance.service codemail-maintenance.timer; do
    mv "$staging/$file" "${INSTALL_DIR}/$file"
  done
  rmdir "$staging"
  chmod 700 "${INSTALL_DIR}/backup.sh"
}

create_environment() {
  env_file="${INSTALL_DIR}/.env"
  if [ -f "$env_file" ]; then
    say "Existing .env found; preserving configuration and secrets."
    return
  fi

  new_install=1
  prompt "Public domain, for example code.example.com"
  DOMAIN="$REPLY"
  prompt "Let's Encrypt email"
  ACME_EMAIL="$REPLY"
  prompt "Initial administrator email"
  ADMIN_EMAIL="$REPLY"
  prompt_secret "Initial administrator password (at least 8 characters)"
  ADMIN_PASSWORD="$REPLY"
  prompt "Administrator IP allowlist, comma-separated; leave blank for any IP"
  ADMIN_ALLOWED_IPS="$REPLY"

  printf '%s' "$DOMAIN" | grep -Eq '^[A-Za-z0-9.-]+$' || fail "Invalid domain."
  printf '%s' "$ACME_EMAIL" | grep -Eq '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' || fail "Invalid certificate email."
  printf '%s' "$ADMIN_EMAIL" | grep -Eq '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' || fail "Invalid administrator email."
  [ "${#ADMIN_PASSWORD}" -ge 8 ] || fail "Administrator password must contain at least 8 characters."
  printf '%s' "$ADMIN_PASSWORD" | grep -Eq '^[A-Za-z0-9._~-]+$' || fail "Initial password may only contain letters, numbers, dot, underscore, tilde, and hyphen."
  if [ -n "$ADMIN_ALLOWED_IPS" ]; then
    printf '%s\n' "$ADMIN_ALLOWED_IPS" | grep -Eq '^[A-Fa-f0-9:.,[:space:]]+$' || fail "Invalid administrator IP allowlist."
  fi

  command -v openssl >/dev/null 2>&1 || fail "OpenSSL is required to generate secrets."
  umask 077
  cat > "$env_file" <<EOF
DOMAIN=${DOMAIN}
ACME_EMAIL=${ACME_EMAIL}
ADMIN_EMAIL=${ADMIN_EMAIL}
ADMIN_PASSWORD=${ADMIN_PASSWORD}
MASTER_KEY_HEX=$(openssl rand -hex 32)
TOKEN_PEPPER_HEX=$(openssl rand -hex 32)
POSTGRES_DB=codevault
POSTGRES_USER=codevault
POSTGRES_PASSWORD=$(openssl rand -hex 24)
APP_IMAGE=ghcr.io/${IMAGE_REPOSITORY}:latest
SESSION_HOURS=12
CODE_TTL_MINUTES=10
MAIL_RETENTION_DAYS=7
MAIL_PAGE_SIZE=20
IMAP_POLL_SECONDS=15
PUBLIC_MAIL_REFRESH_SECONDS=60
CHECK_RELEASES=1
MAX_MESSAGE_BYTES=1048576
MAX_BODY_CHARS=200000
QUERY_LIMIT_PER_10_MINUTES=30
BATCH_QUERY_LIMIT_PER_10_MINUTES=50
LOGIN_LIMIT_PER_15_MINUTES=10
QUERY_FAILURE_LIMIT_PER_15_MINUTES=8
LOGIN_FAILURE_LIMIT_PER_15_MINUTES=5
UNMATCHED_RETENTION_DAYS=14
AUDIT_RETENTION_DAYS=90
BACKUP_INTERVAL_HOURS=24
BACKUP_RETENTION_DAYS=14
TRUST_PROXY=1
ADMIN_ALLOWED_IPS=${ADMIN_ALLOWED_IPS}
EOF
  chmod 600 "$env_file"
}

deploy() {
  cd "$INSTALL_DIR"
  rollback_image="ghcr.io/${IMAGE_REPOSITORY}:rollback"
  current_image="$(sed -n 's/^APP_IMAGE=//p' .env)"
  [ -n "$current_image" ] || current_image="ghcr.io/${IMAGE_REPOSITORY}:latest"

  if [ -n "${config_dir:-}" ] || [ -n "$(docker compose -f "$COMPOSE_FILE" ps -aq db)" ]; then
    say "Creating a pre-update database backup..."
    docker compose -f "$COMPOSE_FILE" run --rm backup sh /usr/local/bin/backup.sh once || fail "Backup failed. Deployment stopped before pulling images."
  fi
  rollback_ready=no
  running="$(docker compose -f "$COMPOSE_FILE" ps -q web)"
  if [ -n "$running" ]; then current_image="$(docker inspect --format '{{.Image}}' "$running")"; fi
  if docker image inspect "$current_image" >/dev/null 2>&1; then
    docker tag "$current_image" "$rollback_image"
    rollback_ready=yes
    if [ -n "${config_dir:-}" ]; then
      docker image inspect --format '{{.Id}}' "$current_image" > "$config_dir/image-id"
    fi
  fi

  say "Pulling the latest application image..."
  if ! docker compose -f "$COMPOSE_FILE" pull; then
    fail "Unable to pull the container image. Confirm that the GHCR package is public and the GitHub Actions build has completed."
  fi
  ready=no
  if docker compose -f "$COMPOSE_FILE" up -d --remove-orphans; then
    say "Waiting for the web service health check, database and mail worker..."
    attempts=0
    while [ "$attempts" -lt 24 ]; do
      worker="$(docker compose -f "$COMPOSE_FILE" ps -q worker)"
      started="$(docker inspect --format '{{.State.StartedAt}}' "$worker" 2>/dev/null || true)"
      if [ -n "$started" ] && docker compose -f "$COMPOSE_FILE" exec -T web node -e '
        fetch("http://127.0.0.1:3000/health", {signal: AbortSignal.timeout(4000)})
          .then(r => r.json()).then(s => {
            const fresh = Date.parse(s.heartbeat) >= Date.parse(process.argv[1]);
            if (!s.ok || s.database !== "ok" || !fresh || !["running", "idle"].includes(s.worker)) process.exit(1);
          }).catch(() => process.exit(1))' "$started"; then
        ready=yes
        break
      fi
      attempts=$((attempts + 1))
      sleep 5
    done
  fi
  if [ "$ready" != yes ]; then
    if [ "$rollback_ready" = yes ] && [ "${ROLLBACK_COMPATIBLE:-no}" = yes ]; then
      APP_IMAGE="$rollback_image" docker compose -f "$COMPOSE_FILE" up -d --force-recreate --pull never web worker
      fail "Health check failed. Restored previous image. Verify mail sync and database health."
    fi
    fail "Deployment failed. Verify database compatibility before restoring the previous image and configuration."
  fi
  docker compose -f "$COMPOSE_FILE" ps
}

main() {
  require_root "$@"
  install_docker
  download_runtime_files
  create_environment
  deploy
  if ! (cd "$INSTALL_DIR" && sh ./install-maintenance.sh linux); then
    say "Warning: 后台更新服务未连接，请检查 systemd、Node.js 和 Docker Compose 后在安装目录执行 sh ./install-maintenance.sh linux。"
  fi
  say ""
  say "Deployment complete."
  say "Public page: https://$(sed -n 's/^DOMAIN=//p' "${INSTALL_DIR}/.env")/"
  if [ "${new_install:-0}" = 1 ]; then
    say "Administrator: https://$(sed -n 's/^DOMAIN=//p' "${INSTALL_DIR}/.env")/admin/login"
  else
    say "Administrator login path preserved. To view it in the installation directory run docker compose -f $COMPOSE_FILE exec -T web node src/login-entry.js show"
  fi
  say "Run this same script again whenever you want to update to the latest image."
}

main "$@"

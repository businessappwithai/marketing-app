#!/usr/bin/env bash
# Deploys the AppWithAI jobs stack on a fresh Ubuntu/Debian server.
#
# Run it FROM YOUR OWN MACHINE (it executes on the server over SSH):
#
#   ssh root@SERVER 'DOMAIN=jobs.example.com ACME_EMAIL=you@example.com bash -s' < scripts/deploy.sh
#
# or as a sudo user (sudo drops SSH_CLIENT, so pass it through for the editor allowlist):
#   ssh you@SERVER 'sudo SSH_CLIENT="$SSH_CLIENT" DOMAIN=jobs.example.com ACME_EMAIL=you@example.com bash -s' < scripts/deploy.sh
#
# Variables (only DOMAIN and ACME_EMAIL are required):
#   DOMAIN            DNS name pointing at this server (Caddy gets the HTTPS certificate for it)
#   ACME_EMAIL        e-mail for Let's Encrypt notices
#   OWNER_EMAIL       n8n owner login (default: ACME_EMAIL)
#   EDITOR_IPS        IPs/CIDRs allowed to open the n8n editor (default: the IP you SSH from)
#   OPENCLAW_MODEL    default openai/gpt-5.6-luna
#   APP_DIR           default /opt/appwithai-jobs
#   REPO_URL, BRANCH  default https://github.com/businessappwithai/marketing-app.git, main
#
# Safe to re-run: it updates the code, keeps the existing .env and secrets, and restarts the stack.
# Secrets are generated ON THE SERVER and written to $APP_DIR/.env and /root/appwithai-credentials.txt
# (both mode 600). Nothing secret is printed, and the OpenAI key is never passed on a command line:
# you add it to the server's .env yourself afterwards (see the summary at the end).
set -euo pipefail

DOMAIN="${DOMAIN:-}"
ACME_EMAIL="${ACME_EMAIL:-}"
OWNER_EMAIL="${OWNER_EMAIL:-$ACME_EMAIL}"
OPENCLAW_MODEL="${OPENCLAW_MODEL:-openai/gpt-5.6-luna}"
APP_DIR="${APP_DIR:-/opt/appwithai-jobs}"
REPO_URL="${REPO_URL:-https://github.com/businessappwithai/marketing-app.git}"
BRANCH="${BRANCH:-main}"
CRED_FILE=/root/appwithai-credentials.txt

log() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------- preflight
[ "$(id -u)" -eq 0 ] || die "run as root (ssh root@… or 'sudo … bash -s')"
[ -n "$DOMAIN" ] || die "set DOMAIN=your.domain (a DNS name pointing at this server)"
[ -n "$ACME_EMAIL" ] || die "set ACME_EMAIL=you@example.com"
[ -r /etc/os-release ] || die "cannot detect the OS"
. /etc/os-release
case "${ID}:${ID_LIKE:-}" in
  ubuntu:*|debian:*|*:*debian*) ;;
  *) die "this script supports Ubuntu/Debian; found ${PRETTY_NAME:-$ID}" ;;
esac

if [ -z "${EDITOR_IPS:-}" ]; then
  src_ip="${SSH_CLIENT:-}"; src_ip="${src_ip%% *}"
  [ -n "$src_ip" ] || die "set EDITOR_IPS (could not detect your IP from SSH_CLIENT)"
  case "$src_ip" in *:*) EDITOR_IPS="$src_ip/128" ;; *) EDITOR_IPS="$src_ip/32" ;; esac
fi

mem_mb=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
disk_gb=$(df -BG --output=avail / | tail -1 | tr -dc 0-9)
log "Server: ${PRETTY_NAME}, ${mem_mb} MB RAM, ${disk_gb} GB free disk, $(nproc) vCPU"
[ "$mem_mb" -ge 3500 ] || echo "WARNING: less than 4 GB RAM; the stack needs ~2.6 GB idle and 3–4 GB under load."
[ "$disk_gb" -ge 12 ] || die "need at least 12 GB free disk (images are ~6 GB)"

server_ip=$(curl -fsS4 --max-time 10 https://api.ipify.org || true)
dns_ip=$(getent ahostsv4 "$DOMAIN" | awk 'NR==1 {print $1}' || true)
if [ -n "$server_ip" ] && [ "$dns_ip" != "$server_ip" ]; then
  echo "WARNING: $DOMAIN resolves to '${dns_ip:-nothing}', this server is $server_ip."
  echo "         HTTPS certificates will fail until the DNS A record points here (Caddy keeps retrying)."
fi

# ---------------------------------------------------------------- packages + Docker
log "Installing base packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl git openssl gnupg >/dev/null

if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  log "Installing Docker Engine + Compose plugin (official apt repository)"
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/${ID}/gpg" -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${ID} ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
fi
systemctl enable --now docker >/dev/null 2>&1 || true
docker compose version

# ---------------------------------------------------------------- firewall
if command -v ufw >/dev/null 2>&1 && grep -q "Status: active" <<<"$(ufw status)"; then
  log "ufw is active: allowing 80/tcp and 443/tcp (SSH stays as configured)"
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
fi

# ---------------------------------------------------------------- code
log "Fetching $REPO_URL ($BRANCH) into $APP_DIR"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" fetch -q origin "$BRANCH"
  git -C "$APP_DIR" checkout -q "$BRANCH"
  git -C "$APP_DIR" reset -q --hard "origin/$BRANCH"
else
  git clone -q --branch "$BRANCH" "$REPO_URL" "$APP_DIR"
fi
cd "$APP_DIR"
git log --oneline -1
# The OpenClaw gateway runs as uid 1000 and must read its (non-secret) config.
chmod 755 openclaw && chmod 644 openclaw/openclaw.json5

# ---------------------------------------------------------------- .env
setenv() { # setenv KEY VALUE: replace or append a line in .env (value written literally)
  local k="$1" v="$2"
  if grep -q "^${k}=" .env; then
    K="$k" V="$v" awk 'BEGIN{k=ENVIRON["K"]; v=ENVIRON["V"]} index($0, k"=")==1 {print k"="v; next} {print}' .env > .env.tmp
    mv .env.tmp .env
  else
    printf '%s=%s\n' "$k" "$v" >> .env
  fi
}

if [ -f .env ]; then
  log "Keeping the existing .env (secrets unchanged)"
else
  log "Creating .env with generated secrets"
  umask 077
  cp .env.example .env
  owner_pw="$(openssl rand -base64 18 | tr -d '/+=')Aa1"
  admin_pw="$(openssl rand -base64 18 | tr -d '/+=')"
  admin_hash=$(docker run --rm caddy:2 caddy hash-password --plaintext "$admin_pw")
  setenv N8N_HOST "$DOMAIN"
  setenv ACME_EMAIL "$ACME_EMAIL"
  setenv N8N_ENCRYPTION_KEY "$(openssl rand -hex 32)"
  setenv N8N_OWNER_EMAIL "$OWNER_EMAIL"
  setenv N8N_OWNER_PASSWORD "$owner_pw"
  setenv N8N_ALLOWED_EDITOR_IPS "$EDITOR_IPS"
  setenv N8N_EDITOR_BASIC_AUTH_USER admin
  setenv N8N_EDITOR_BASIC_AUTH_HASH "${admin_hash//\$/\$\$}"   # compose needs $$ for a literal $
  setenv POSTGRES_PASSWORD "$(openssl rand -hex 24)"
  setenv OPENCLAW_GATEWAY_TOKEN "$(openssl rand -hex 32)"
  setenv OPENCLAW_MODEL "$OPENCLAW_MODEL"
  cat > "$CRED_FILE" <<EOF
AppWithAI jobs stack — created $(date -u +%FT%TZ)
Editor URL:        https://$DOMAIN/   (allowed from: $EDITOR_IPS)
Editor basic auth: admin / $admin_pw
n8n owner login:   $OWNER_EMAIL / $owner_pw
Also back up:      N8N_ENCRYPTION_KEY in $APP_DIR/.env (needed to restore credentials)
EOF
  chmod 600 "$CRED_FILE"
  umask 022
fi
chmod 600 .env

# ---------------------------------------------------------------- start
log "Pulling images (~6 GB on first run)"
docker compose pull -q
log "Starting the stack"
docker compose up -d --remove-orphans

log "Waiting for n8n-bootstrap (owner, credential, Data Tables, workflows)"
for _ in $(seq 1 90); do
  state=$(docker compose ps -a --format '{{.Service}} {{.State}} {{.ExitCode}}' | awk '$1=="n8n-bootstrap" {print $2" "$3}')
  case "$state" in exited\ 0) echo "bootstrap: done"; break ;; exited\ *) docker compose logs --tail 30 n8n-bootstrap; die "n8n-bootstrap failed" ;; esac
  sleep 10
done

log "Service status"
docker compose ps -a --format 'table {{.Service}}\t{{.Status}}'
if curl -fsS --max-time 15 "https://$DOMAIN/healthz" >/dev/null 2>&1; then
  echo "https://$DOMAIN/healthz: OK (HTTPS certificate issued)"
else
  echo "https://$DOMAIN/healthz not reachable yet: check DNS, ports 80/443, and 'docker compose logs caddy'."
fi

openai_set=no
grep -q '^OPENAI_API_KEY=.\+' .env && openai_set=yes
cat <<EOF

================================================================
Deployed to $APP_DIR
Logins:  /root/appwithai-credentials.txt on this server (cat it over SSH; do not share it)
OpenAI key set: $openai_set
Next steps:
  1. Add the OpenAI key on the server (never in Discord or chat):
       sudo nano $APP_DIR/.env          # OPENAI_API_KEY=...
       cd $APP_DIR && sudo docker compose up -d openclaw
  2. In n8n (https://$DOMAIN/): add the Discord, mailbox and other credentials (README step 4),
     fill the 'settings' Data Table, then: cd $APP_DIR && sudo docker compose run --rm n8n-bootstrap
  3. Back up $APP_DIR/.env (it holds N8N_ENCRYPTION_KEY) somewhere safe.
Update later by re-running this same command.
================================================================
EOF

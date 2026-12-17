#!/usr/bin/env bash
# Fails if anything that looks like a real credential is committed in workflows, config or docs.
# Credentials belong in n8n's encrypted credential store only (docs/architecture/08-security-credentials.md).
set -euo pipefail
cd "$(dirname "$0")/.."

paths=(n8n config openclaw docs docker-compose.yml .env.example caddy)
patterns=(
  'Bot [A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{20,}'   # Discord bot token
  '[MN][A-Za-z0-9_-]{23,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}'   # Discord token shape
  'xox[abpr]-[A-Za-z0-9-]{10,}'                                     # Slack
  'gh[pousr]_[A-Za-z0-9]{30,}'                                       # GitHub
  'AKIA[0-9A-Z]{16}'                                                 # AWS
  'AIza[0-9A-Za-z_-]{35}'                                            # Google API key
  'ya29\.[0-9A-Za-z_-]{20,}'                                         # Google OAuth access token
  '1//[0-9A-Za-z_-]{30,}'                                            # Google refresh token
  'sk-[A-Za-z0-9_-]{20,}'                                            # LLM provider keys
  '-----BEGIN [A-Z ]*PRIVATE KEY-----'
  '"(access_token|refresh_token|client_secret)"\s*:\s*"[^"=][^"]{8,}"'
  'Bearer [A-Za-z0-9._~+/-]{24,}'
)

found=0
for p in "${patterns[@]}"; do
  if grep -rInE --exclude-dir=node_modules --exclude-dir=test -e "$p" "${paths[@]}" 2>/dev/null; then
    found=1
  fi
done

if [ -f .env ] && git ls-files --error-unmatch .env >/dev/null 2>&1; then
  echo ".env is tracked by git" >&2
  found=1
fi

if [ "$found" -ne 0 ]; then
  echo "✗ possible secret(s) found — move them to n8n credentials" >&2
  exit 1
fi
echo "✓ no secrets found"

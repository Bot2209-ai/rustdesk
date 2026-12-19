#!/usr/bin/env bash
# Usage: bash setup.sh <your-server-hostname> <your-public-key>
set -euo pipefail
HOST="${1:?hostname, e.g. remote.example.com}"
KEY="${2:?public key from id_ed25519.pub}"
cd "$(dirname "$0")"

printf 'SAS_HOST=%s\nSAS_KEY=%s\n' "$HOST" "$KEY" > .env
mkdir -p data caddy-data

# Oracle Ubuntu images block new ports in iptables by default.
for p in 80 443; do
  sudo iptables -C INPUT -p tcp --dport "$p" -j ACCEPT 2>/dev/null || sudo iptables -I INPUT 5 -p tcp --dport "$p" -j ACCEPT
done
if command -v netfilter-persistent >/dev/null; then sudo netfilter-persistent save; fi

if docker compose version >/dev/null 2>&1; then DC="docker compose"; else DC="docker-compose"; fi
sudo $DC up -d
sleep 15
echo
echo "Accounts server is starting at https://$HOST/_admin/"
echo "First admin login (change the password right away):"
sudo docker logs sas-accounts 2>&1 | grep -i -E "admin.*(password|pwd)|password" | tail -3 || true

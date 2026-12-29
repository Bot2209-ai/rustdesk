#!/usr/bin/env bash
# Installs or updates the accounts server. Safe to run again.
# Usage: bash setup.sh <your-server-hostname> <your-email>
set -euo pipefail
HOST="${1:?hostname, e.g. remote.example.com}"
EMAIL="${2:?your email, used for the first admin login}"
[[ "$HOST" =~ ^[A-Za-z0-9.-]+$ ]] || { echo "Not a valid hostname: $HOST"; exit 1; }
[[ "$EMAIL" == *@*.* ]] || { echo "Not a valid email: $EMAIL"; exit 1; }
cd "$(dirname "$0")"

touch .env
chmod 600 .env
add() { grep -q "^$1=" .env || printf '%s=%s\n' "$1" "$2" >> .env; }
add SAS_HOST "$HOST"
add PUBLIC_URL "https://$HOST"
add ADMIN_EMAIL "$EMAIL"
for k in STRIPE_WEBHOOK_SECRET STRIPE_PORTAL PAY_LINK_PRO PAY_LINK_TEAM PAY_LINK_MSP RESEND_API_KEY MAIL_FROM; do add "$k" ""; done
mkdir -p accounts-data caddy-data

if docker compose version >/dev/null 2>&1; then DC="docker compose"; else DC="docker-compose"; fi

# Oracle Ubuntu images block new ports in iptables by default.
for p in 80 443; do
  sudo iptables -C INPUT -p tcp --dport "$p" -j ACCEPT 2>/dev/null || sudo iptables -I INPUT 5 -p tcp --dport "$p" -j ACCEPT
done
if command -v netfilter-persistent >/dev/null; then sudo netfilter-persistent save; fi

sudo $DC up -d --force-recreate api
for _ in $(seq 60); do curl -fsS http://127.0.0.1:21114/health >/dev/null 2>&1 && break; sleep 1; done
curl -fsS http://127.0.0.1:21114/health >/dev/null || { sudo docker logs --tail 30 sas-accounts; echo "The accounts server did not start."; exit 1; }

ours=$(sudo docker ps -q --filter name=^sas-caddy$)
if [ -n "$ours" ] || ! sudo ss -ltnH '( sport = :80 or sport = :443 )' | grep -q .; then
  sudo $DC --profile caddy up -d
elif command -v nginx >/dev/null; then
  # Another site (such as ERPNext) already uses nginx here: add our own entry
  # next to it and leave the others alone.
  site=/etc/nginx/conf.d/sas-remote.conf
  if [ ! -f "$site" ]; then
    sudo tee "$site" >/dev/null <<NGINX
server {
    listen 80;
    server_name $HOST;
    location / {
        proxy_pass http://127.0.0.1:21114;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$remote_addr;
    }
}
NGINX
    if sudo nginx -t; then sudo systemctl reload nginx; else sudo rm "$site"; echo "nginx refused the new entry, so it was removed. Your other sites are unchanged."; exit 1; fi
  fi
  if ! sudo grep -q ssl_certificate "$site"; then
    if command -v certbot >/dev/null; then sudo certbot --nginx -d "$HOST"; else echo "Last step for HTTPS: sudo apt install -y certbot python3-certbot-nginx && sudo certbot --nginx -d $HOST"; fi
  fi
else
  echo "Something else uses port 80 or 443. Point it at http://127.0.0.1:21114 for $HOST."
fi

echo
echo "Web console: https://$HOST/"
sudo docker logs sas-accounts 2>&1 | grep "First admin login" | tail -1 || true
echo "Sign in with that password, then change it under Account."

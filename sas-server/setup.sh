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
add PUBLIC_URL "https://$HOST:8050"
add ADMIN_EMAIL "$EMAIL"
for k in STRIPE_WEBHOOK_SECRET STRIPE_PORTAL PAY_LINK_PRO PAY_LINK_TEAM PAY_LINK_MSP RESEND_API_KEY MAIL_FROM; do add "$k" ""; done
mkdir -p accounts-data caddy-data

if docker compose version >/dev/null 2>&1; then DC="docker compose"; else DC="docker-compose"; fi

ours=$(sudo docker ps -q --filter name=^sas-caddy$)
busy() { sudo ss -ltnH "( sport = :$1 )" | grep -q .; }
if [ -z "$ours" ] && busy 8050; then echo "Port 8050 is already in use on this server. Nothing was changed."; exit 1; fi

# The certificate authority always checks port 80, so when another program owns that
# port it has to pass the check on to us at 127.0.0.1:8051.
if ! grep -q '^ACME_BIND=' .env; then
  if busy 80; then add ACME_BIND 127.0.0.1:8051; else add ACME_BIND 80; fi
fi

# Oracle Ubuntu images block new ports in iptables by default.
for p in 80 8050; do
  sudo iptables -C INPUT -p tcp --dport "$p" -j ACCEPT 2>/dev/null || sudo iptables -I INPUT -p tcp --dport "$p" -j ACCEPT
done
if command -v netfilter-persistent >/dev/null; then sudo netfilter-persistent save; fi

sudo $DC up -d --force-recreate api
for _ in $(seq 60); do curl -fsS http://127.0.0.1:21114/health >/dev/null 2>&1 && break; sleep 1; done
curl -fsS http://127.0.0.1:21114/health >/dev/null || { sudo docker logs --tail 30 sas-accounts; echo "The accounts server did not start."; exit 1; }

# Shown on the first run only, and before anything below can stop the script.
if sudo docker logs sas-accounts 2>&1 | grep "First admin login"; then
  echo "Keep that password: it is not shown again. Change it under Account after you sign in."
fi

if ! grep -q '^ACME_BIND=80$' .env; then
  if command -v nginx >/dev/null; then
    # Add a small entry for this hostname and leave the other sites alone.
    site=/etc/nginx/conf.d/sas-remote.conf
    if [ ! -f "$site" ]; then
      sudo tee "$site" >/dev/null <<NGINX
server {
    listen 80;
    server_name $HOST;
    location /.well-known/acme-challenge/ {
        proxy_pass http://127.0.0.1:8051;
        proxy_set_header Host \$host;
    }
    location / {
        return 301 https://$HOST:8050\$request_uri;
    }
}
NGINX
      if sudo nginx -t; then sudo systemctl reload nginx; else sudo rm "$site"; echo "nginx refused the new entry, so it was removed. Your other sites are unchanged."; exit 1; fi
    fi
  else
    echo "Another program uses port 80. Make it pass http://$HOST/.well-known/acme-challenge/ to http://127.0.0.1:8051 so the certificate can be issued."
  fi
fi
sudo $DC up -d --force-recreate caddy

echo "Waiting for the HTTPS certificate (up to 2 minutes)..."
https_ok() { curl -fsS --max-time 5 --resolve "$HOST:8050:127.0.0.1" "https://$HOST:8050/health" >/dev/null 2>&1; }
for _ in $(seq 60); do https_ok && break; sleep 2; done
if ! https_ok; then
  sudo docker logs --tail 15 sas-caddy
  echo "There is no HTTPS certificate yet. Check that $HOST points to this server and that port 80 is open in Oracle's security list, then run this again."
  exit 1
fi

echo
echo "Web console: https://$HOST:8050/"

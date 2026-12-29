# SAS Remote accounts server

Sign-in, plans, device limits, address books, session history, central settings and the web console. It is one Node.js program with a SQLite database and no packages to install.

## Install or update

The web console and the app use `https://<host>:8050`. Point the hostname at the server and open TCP port 8050 in the cloud firewall, then run the commands below. Port 80 must be reachable too, because the certificate authority always checks there. Another program may keep using it.

```bash
mkdir -p ~/sas-accounts && cd ~/sas-accounts
curl -fsSL https://github.com/Bot2209-ai/rustdesk/archive/refs/heads/master.tar.gz | tar xz --strip-components=2 --wildcards '*/sas-server/*'
bash setup.sh remote.example.com you@example.com
```

The script gets a free certificate that renews itself, and prints the first admin password. Port 443 is not used. If nginx already runs on port 80 (ERPNext uses it), the script adds a small entry for this hostname that passes on the certificate check, and does not change the others. If a different program has port 80, the script says what to pass on.

It replaces the earlier `rustdesk-api` container. That one's data stays in `data/` and is not imported.

## Plans

| | Free | Pro | Team | MSP |
| --- | --- | --- | --- | --- |
| Computers reachable unattended | 3 | 100 | no limit | no limit |
| People | 1 | 1 | as many as paid for | 3 plus extras |
| Address book | 3 entries | no limit | no limit | no limit |
| 2FA, web console | yes | yes | yes | yes |
| Session history, central settings, scripted setup | | yes | yes | yes |
| People, groups, shared address books | | | yes | yes |

Limits live in `accounts/plans.js`. Going over the limit after a downgrade switches off the newest computers and people. Nothing is deleted.

The app allows a permanent password only on a computer that is on an account and within its limit. Live sessions (one-time password or Accept) are never limited. If this server is down, computers that were allowed keep working for 7 days.

## Stripe

1. Give each price a lookup key: `pro_...`, `team_...`, `msp_...`, and `msp_extra_...` for extra MSP technicians.
2. Create a payment link per plan. Put the links in `.env` as `PAY_LINK_PRO`, `PAY_LINK_TEAM`, `PAY_LINK_MSP`, and the customer portal login link as `STRIPE_PORTAL`.
3. Add a webhook to `https://<host>:8050/stripe/webhook` for `checkout.session.completed` and `customer.subscription.created`, `.updated`, `.deleted`. Put its secret in `.env` as `STRIPE_WEBHOOK_SECRET`.
4. Run `setup.sh` again.

Send customers to the web console to pay. It adds their account to the payment link. Payments made elsewhere appear under Customers, where you can link them by email.

## Password reset emails

Set `RESEND_API_KEY` and `MAIL_FROM` in `.env`. Until then, reset a customer's password from the Customers page.

## Backups

A copy of the database is saved daily in `accounts-data/backup` (last 7 days). Copy that folder and `accounts-data/secret.key` off the server. Saved passwords and 2FA can't be read without the key.

## Tests

`cd accounts && npm test`

// Stripe webhook: switches plans on and off when people pay or cancel.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { now } from './db.js';
import { fail, text } from './core.js';
import { isPlan } from './plans.js';

export function verifySignature(raw, header, secret, at = now()) {
  const parts = text(header, 2000).split(',').map((p) => p.split('='));
  const t = Number(parts.find(([k]) => k === 't')?.[1]);
  if (!t || Math.abs(at - t) > 300) return false;
  const want = createHmac('sha256', secret).update(`${t}.`).update(raw).digest();
  return parts.some(([k, v]) => {
    const got = k === 'v1' ? Buffer.from(v ?? '', 'hex') : Buffer.alloc(0);
    return got.length === want.length && timingSafeEqual(got, want);
  });
}

// A price says which plan it is through metadata `plan` (on the price or the
// subscription) or its lookup key, for example "team" or "team_annual".
const planKey = (...names) => {
  for (const n of names) {
    const k = text(n).toLowerCase().split(/[_\s-]/)[0];
    if (isPlan(k) && k !== 'free') return k;
  }
  return null;
};
const isExtra = (p) => text(p?.metadata?.plan ?? p?.lookup_key).toLowerCase().replaceAll('_', '-').startsWith('msp-extra');

export function readSubscription(o) {
  const items = o.items?.data ?? [];
  const main = items.find((i) => !isExtra(i.price) && planKey(i.price?.metadata?.plan, i.price?.lookup_key, i.price?.nickname));
  const plan = planKey(o.metadata?.plan, main?.price?.metadata?.plan, main?.price?.lookup_key, main?.price?.nickname);
  const count = (list) => list.reduce((n, i) => n + (i.quantity ?? 1), 0);
  const extra = count(items.filter((i) => isExtra(i.price)));
  const base = count(items.filter((i) => !isExtra(i.price))) || 1;
  return { plan, seats: plan === 'msp' ? 3 * base + extra : base };
}

export function handleStripe(core, event) {
  const { db } = core;
  const o = event?.data?.object;
  if (!o) fail(400, 'Not a Stripe event');
  const at = Number(event.created) || now();
  const ensure = (id) => db.run('INSERT OR IGNORE INTO subscriptions(id, created_at) VALUES(?,?)', id, now());

  if (event.type === 'checkout.session.completed' && o.mode === 'subscription' && o.subscription) {
    // The console adds the account id to the payment link, so we know who paid.
    const id = text(o.subscription);
    const org = db.get('SELECT id FROM orgs WHERE id = ?', text(o.client_reference_id));
    db.tx(() => {
      ensure(id);
      db.run(
        `UPDATE subscriptions SET org_id = COALESCE(?, org_id), customer = ?, email = ?, plan = COALESCE(plan, ?),
         status = COALESCE(status, 'active') WHERE id = ?`,
        org?.id ?? null, text(o.customer), text(o.customer_details?.email), planKey(o.metadata?.plan), id);
    });
  } else if (/^customer\.subscription\.(created|updated|deleted)$/.test(event.type)) {
    const { plan, seats } = readSubscription(o);
    db.tx(() => {
      ensure(text(o.id));
      // Stripe can deliver events out of order; an older one never wins.
      db.run(
        `UPDATE subscriptions SET customer = ?, plan = COALESCE(?, plan), seats = ?, status = ?, event_at = ?
         WHERE id = ? AND event_at <= ?`,
        text(o.customer), plan, seats, event.type.endsWith('deleted') ? 'canceled' : text(o.status), at, text(o.id), at);
    });
  }
}

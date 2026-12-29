// Accounts, plans and device limits. Everything the HTTP layers share.
import { checkPassword, hashPassword, newId, newToken, now, sha256 } from './db.js';
import { PAID_STATUSES, PLANS, SETTINGS, isPlan } from './plans.js';

export class ApiError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export const fail = (status, message, code) => {
  throw new ApiError(status, message, code);
};

const TOKEN_DAYS = { app: 180, web: 7, deploy: 365 };
export const ONLINE_SECS = 60;
const EMAIL = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;

export const text = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function createCore({ db, sendMail = null, publicUrl = '' }) {
  // ---- plans ---------------------------------------------------------------
  function planOf(orgId) {
    const org = db.get('SELECT * FROM orgs WHERE id = ?', orgId);
    if (!org) fail(404, 'Account not found');
    let plan = 'free';
    let seats = 0;
    let source = 'free';
    let status = '';
    if (isPlan(org.manual_plan ?? '')) {
      plan = org.manual_plan;
      seats = org.manual_seats ?? 0;
      source = 'manual';
    } else {
      const subs = db.all('SELECT * FROM subscriptions WHERE org_id = ? ORDER BY created_at DESC', orgId);
      const sub = subs.find((s) => PAID_STATUSES.includes(s.status) && isPlan(s.plan ?? ''));
      if (sub) {
        plan = sub.plan;
        seats = sub.seats ?? 0;
        source = 'stripe';
        status = sub.status;
      }
    }
    const p = PLANS[plan];
    return { ...p, id: plan, seats: p.sharing ? Math.max(p.seats, seats) : p.seats, source, status, disabled: !!org.disabled };
  }

  const need = (plan, feature, label) => plan[feature] || fail(403, `${label} is part of a higher plan. Upgrade to use it.`, 'plan');

  // People and computers over the limit (after a downgrade) are switched off
  // newest first. Nothing is deleted, so upgrading brings them straight back.
  const hasSeat = (user, plan) =>
    db.get('SELECT COUNT(*) n FROM users WHERE org_id = ? AND (owner > ? OR (owner = ? AND rowid < (SELECT rowid FROM users WHERE id = ?)))',
      user.org_id, user.owner, user.owner, user.id).n < plan.seats;

  const deviceAllowed = (device, plan) =>
    !plan.disabled && (!plan.devices ||
      db.get('SELECT COUNT(*) n FROM devices WHERE org_id = ? AND rowid < (SELECT rowid FROM devices WHERE guid = ?)',
        device.org_id, device.guid).n < plan.devices);

  const deviceCount = (orgId) => db.get('SELECT COUNT(*) n FROM devices WHERE org_id = ?', orgId).n;

  // ---- people --------------------------------------------------------------
  const cleanEmail = (email) => {
    const e = text(email, 200).toLowerCase();
    return EMAIL.test(e) ? e : fail(400, 'Enter a valid email address');
  };
  const cleanPassword = (p) =>
    typeof p === 'string' && p.length >= 10 && p.length <= 200 ? p : fail(400, 'Use a password of at least 10 characters');

  async function createUser({ email, password, name = '', orgId, owner = 0, admin = 0, allDevices = 1 }) {
    email = cleanEmail(email);
    const hash = await hashPassword(cleanPassword(password));
    return db.tx(() => {
      if (db.get('SELECT 1 FROM users WHERE email = ?', email)) fail(409, 'That email already has an account');
      if (!orgId) {
        orgId = newId();
        owner = 1;
        db.run('INSERT INTO orgs(id, name, created_at) VALUES(?,?,?)', orgId, text(name) || email, now());
      } else {
        const plan = planOf(orgId);
        if (db.get('SELECT COUNT(*) n FROM users WHERE org_id = ?', orgId).n >= plan.seats) {
          fail(403, `Your plan covers ${plan.seats} ${plan.seats === 1 ? 'person' : 'people'}. Upgrade to add more.`, 'seats');
        }
      }
      const id = newId();
      db.run('INSERT INTO users(id, org_id, email, name, password, owner, admin, all_devices, created_at) VALUES(?,?,?,?,?,?,?,?,?)',
        id, orgId, email, text(name), hash, owner ? 1 : 0, admin ? 1 : 0, allDevices ? 1 : 0, now());
      return db.get('SELECT * FROM users WHERE id = ?', id);
    });
  }

  function checkActive(user) {
    const plan = planOf(user.org_id);
    if (user.disabled || plan.disabled) fail(401, 'This account is switched off');
    if (!hasSeat(user, plan)) fail(401, 'Your plan no longer covers this person. Ask the account owner to upgrade.');
    return plan;
  }

  // A made-up hash keeps the reply time the same for unknown emails.
  const decoy = hashPassword(newToken());
  async function checkLogin(email, password) {
    const user = db.get('SELECT * FROM users WHERE email = ?', text(email).toLowerCase());
    const ok = await checkPassword(typeof password === 'string' ? password.slice(0, 200) : '', user?.password ?? (await decoy));
    if (!user || !ok) fail(401, 'Wrong email or password');
    checkActive(user);
    return user;
  }

  async function setPassword(userId, password, keepToken = '') {
    const hash = await hashPassword(cleanPassword(password));
    db.tx(() => {
      db.run('UPDATE users SET password = ? WHERE id = ?', hash, userId);
      db.run('DELETE FROM tokens WHERE user_id = ? AND hash <> ?', userId, keepToken ? sha256(keepToken) : '');
    });
  }

  function issueToken(userId, kind, { label = '', secs = TOKEN_DAYS[kind] * 86400 } = {}) {
    const token = newToken();
    db.run('INSERT INTO tokens(hash, user_id, kind, label, created_at, expires_at) VALUES(?,?,?,?,?,?)',
      sha256(token), userId, kind, text(label, 100), now(), now() + secs);
    return token;
  }

  // Returns { user, plan } or throws 401.
  function auth(token, ...kinds) {
    const row = token && db.get('SELECT * FROM tokens WHERE hash = ? AND expires_at > ?', sha256(token), now());
    if (!row || !kinds.includes(row.kind)) fail(401, 'Please sign in again');
    const user = db.get('SELECT * FROM users WHERE id = ?', row.user_id);
    return { user, plan: checkActive(user) };
  }
  const revoke = (token) => db.run('DELETE FROM tokens WHERE hash = ?', sha256(token));

  // Takes a one-use token (2FA step, password reset) and returns its user.
  function redeem(token, kind) {
    const row = db.get('DELETE FROM tokens WHERE hash = ? AND kind = ? AND expires_at > ? RETURNING user_id', sha256(text(token)), kind, now());
    return row && db.get('SELECT * FROM users WHERE id = ?', row.user_id);
  }

  async function startReset(email) {
    if (!sendMail) fail(501, 'Password reset by email is not set up. Contact support.');
    const user = db.get('SELECT * FROM users WHERE email = ?', text(email).toLowerCase());
    if (!user) return;
    const token = issueToken(user.id, 'reset', { secs: 3600 });
    await sendMail(user.email, 'Reset your SAS Remote password',
      `Open this link within 1 hour to choose a new password:\n\n${publicUrl}/#reset=${token}\n\nIf you didn't ask for this, ignore this email.`);
  }

  // ---- computers -----------------------------------------------------------
  // `uuid` is the computer's own hardware id, which only the app on that
  // computer sends. It works as the computer's password for these calls.
  function findDevice(id, uuid) {
    id = text(id, 100);
    uuid = text(uuid, 300);
    if (!id || !uuid) return null;
    const exact = db.get('SELECT * FROM devices WHERE id = ? AND uuid = ?', id, uuid);
    if (exact) return exact;
    // Same computer with a new ID. Copies of one disk image share a uuid, so
    // only follow the change when the old ID has gone quiet.
    const same = db.all('SELECT * FROM devices WHERE uuid = ?', uuid);
    if (same.length === 1 && Math.max(lastSeen(same[0]), same[0].claimed_at) < now() - 600) {
      db.run('UPDATE devices SET id = ? WHERE guid = ?', id, same[0].guid);
      return { ...same[0], id };
    }
    return null;
  }

  function claimDevice(user, plan, { id, uuid, name = '', note, group } = {}) {
    id = text(id, 100);
    uuid = text(uuid, 300);
    if (!id || !uuid) fail(400, 'Missing computer ID');
    return db.tx(() => {
      let d = findDevice(id, uuid);
      if (d && d.org_id === user.org_id) {
        if (!deviceAllowed(d, plan)) fail(403, limitMessage(plan), 'limit');
      } else {
        if (plan.devices && deviceCount(user.org_id) >= plan.devices) fail(403, limitMessage(plan), 'limit');
        // The app on this computer is asking, so it can move between accounts.
        if (d) db.run('DELETE FROM devices WHERE guid = ?', d.guid);
        d = { guid: newId() };
        db.run('INSERT INTO devices(guid, id, uuid, org_id, claimed_by, claimed_at, name) VALUES(?,?,?,?,?,?,?)',
          d.guid, id, uuid, user.org_id, user.id, now(), text(name));
      }
      if (note !== undefined) db.run('UPDATE devices SET note = ? WHERE guid = ?', text(note, 500), d.guid);
      if (group) {
        const g = db.get('SELECT id FROM groups WHERE org_id = ? AND name = ?', user.org_id, text(group));
        if (!g) fail(400, `There is no group called "${text(group)}"`);
        db.run('UPDATE devices SET group_id = ? WHERE guid = ?', g.id, d.guid);
      }
      return db.get('SELECT * FROM devices WHERE guid = ?', d.guid);
    });
  }

  const limitMessage = (plan) =>
    `You've used all ${plan.devices} computers on the ${plan.name} plan. Remove one or upgrade.`;

  function unattendedStatus(id, uuid) {
    const d = findDevice(id, uuid);
    if (!d) return { allowed: false, reason: 'not_added' };
    markSeen(d);
    return deviceAllowed(d, planOf(d.org_id)) ? { allowed: true } : { allowed: false, reason: 'limit' };
  }

  // Heartbeats arrive every few seconds, so keep them in memory and save once
  // a minute.
  const seen = new Map();
  const markSeen = (d) => seen.set(d.guid, now());
  const lastSeen = (d) => Math.max(seen.get(d.guid) ?? 0, d.last_seen);
  function flushSeen() {
    if (!seen.size) return;
    db.tx(() => {
      for (const [guid, at] of seen) db.run('UPDATE devices SET last_seen = ? WHERE guid = ?', at, guid);
    });
    seen.clear();
  }

  // Owners see every computer. Others see all, or only their groups.
  function visibleDevices(user, plan) {
    const rows = db.all(
      `SELECT d.*, g.name group_name, u.email added_by FROM devices d
       LEFT JOIN groups g ON g.id = d.group_id LEFT JOIN users u ON u.id = d.claimed_by
       WHERE d.org_id = ? ORDER BY d.rowid`, user.org_id);
    const mine = new Set(db.all('SELECT group_id FROM group_users WHERE user_id = ?', user.id).map((r) => r.group_id));
    return rows
      .map((d, i) => ({ ...d, allowed: !plan.devices || i < plan.devices, last_seen: lastSeen(d) }))
      .filter((d) => user.owner || user.all_devices || mine.has(d.group_id));
  }

  // ---- central settings ----------------------------------------------------
  function cleanSettings(input) {
    const out = {};
    for (const [k, v] of Object.entries(input ?? {})) {
      if (v === '' || v === null) continue;
      if (!Object.hasOwn(SETTINGS, k) || !SETTINGS[k].includes(v)) fail(400, `Unknown setting: ${text(k, 60)}`);
      out[k] = v;
    }
    return out;
  }

  function settingsFor(device, plan) {
    if (!plan.settings) return {};
    const org = db.get('SELECT settings FROM orgs WHERE id = ?', device.org_id);
    const group = device.group_id && db.get('SELECT settings FROM groups WHERE id = ?', device.group_id);
    return { ...JSON.parse(org.settings), ...(group ? JSON.parse(group.settings) : {}) };
  }

  // The app sends back the version number it last applied. Reply with settings
  // only when that differs. A setting that is no longer managed is sent as ''
  // which returns it to the app's default.
  function heartbeat({ id, uuid, modified_at: applied }) {
    const d = findDevice(id, uuid);
    if (!d) return {};
    markSeen(d);
    const reply = d.info ? {} : { sysinfo: true };
    const settings = settingsFor(d, planOf(d.org_id));
    const keys = Object.keys(settings).sort();
    const version = keys.length ? parseInt(sha256(JSON.stringify(keys.map((k) => [k, settings[k]]))).slice(0, 8), 16) + 1 : 0;
    const managed = JSON.parse(d.managed);
    if (version === (Number(applied) || 0)) {
      if (managed.length !== keys.length) db.run('UPDATE devices SET managed = ? WHERE guid = ?', JSON.stringify(keys), d.guid);
      return reply;
    }
    const all = [...new Set([...managed, ...keys])].filter((k) => Object.hasOwn(SETTINGS, k));
    db.run('UPDATE devices SET managed = ? WHERE guid = ?', JSON.stringify(all), d.guid);
    return { ...reply, modified_at: version, strategy: { config_options: Object.fromEntries(all.map((k) => [k, settings[k] ?? ''])) } };
  }

  return {
    db, need, planOf, hasSeat, deviceCount, createUser, checkLogin, setPassword, issueToken, auth, revoke, redeem, startReset,
    canReset: !!sendMail, findDevice, claimDevice, unattendedStatus, flushSeen, visibleDevices, cleanSettings, heartbeat, cleanEmail,
  };
}

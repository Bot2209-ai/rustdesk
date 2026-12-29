// The API behind the web console (public/).
import { checkPassword, newId, newToken, now } from './db.js';
import { ONLINE_SECS, fail, text } from './core.js';
import { PLANS, SETTINGS, isPlan } from './plans.js';
import * as totp from './totp.js';

export function consoleRoutes(core, limits, { payLinks = {}, portal = '', signups = true } = {}) {
  const { db } = core;
  const me = (c) => core.auth(c.cookie, 'web');
  const owner = (c) => {
    const s = me(c);
    return s.user.owner ? s : fail(403, 'Only the account owner can do this');
  };
  const sharing = (c) => {
    const s = owner(c);
    core.need(s.plan, 'sharing', 'Sharing with a team');
    return s;
  };
  const admin = (c) => {
    const s = me(c);
    return s.user.admin ? s : fail(403, 'Admins only');
  };
  const signIn = (c, user) => {
    c.setCookie(core.issueToken(user.id, 'web'));
    return { ok: true };
  };
  const sure = async (user, password) => {
    limits.hit(`confirm:${user.id}`, 10, 900);
    if (!(await checkPassword(text(password), user.password))) fail(403, 'Wrong password');
  };
  const inOrg = (table, key, id, orgId, label) =>
    db.get(`SELECT * FROM ${table} WHERE ${key} = ? AND org_id = ?`, text(id), orgId) ?? fail(404, `${label} not found`);
  const sharedBook = (guid, orgId) => {
    const ab = inOrg('abs', 'guid', guid, orgId, 'Address book');
    return ab.owner_id ? fail(404, 'Address book not found') : ab;
  };

  function upgradeLinks(org, email) {
    const out = {};
    for (const [plan, url] of Object.entries(payLinks)) {
      if (!url) continue;
      const u = new URL(url);
      u.searchParams.set('client_reference_id', org);
      u.searchParams.set('prefilled_email', email);
      out[plan] = u.href;
    }
    return out;
  }

  return {
    'GET /console/api/config': () => ({ signups, reset: core.canReset, plans: PLANS, settings: SETTINGS }),
    'POST /console/api/signup': async (c) => {
      if (!signups) fail(403, 'Sign-up is closed');
      limits.hit(`signup:${c.ip}`, 5, 3600);
      return signIn(c, await core.createUser({ email: c.body.email, password: c.body.password, name: c.body.name }));
    },
    'POST /console/api/login': async (c) => {
      limits.hit(`login:${c.ip}`, 30, 900);
      limits.hit(`login:${text(c.body.email).toLowerCase()}`, 10, 900);
      const user = await core.checkLogin(c.body.email, c.body.password);
      if (user.totp) {
        if (!c.body.code) return { code_required: true };
        const step = totp.verify(db.unseal(user.totp), text(c.body.code), user.totp_last);
        if (!step) fail(401, 'Wrong code');
        db.run('UPDATE users SET totp_last = ? WHERE id = ?', step, user.id);
      }
      return signIn(c, user);
    },
    'POST /console/api/logout': (c) => {
      if (c.cookie) core.revoke(c.cookie);
      c.setCookie('');
      return { ok: true };
    },
    'POST /console/api/forgot': async (c) => {
      limits.hit(`forgot:${c.ip}`, 5, 3600);
      limits.hit(`forgot:${text(c.body.email).toLowerCase()}`, 3, 3600);
      // Sent in the background so the reply time doesn't show who has an account.
      const sent = core.startReset(c.body.email);
      if (!core.canReset) await sent;
      sent.catch((e) => console.error('reset email failed:', e.message));
      return { ok: true };
    },
    'POST /console/api/reset': async (c) => {
      limits.hit(`reset:${c.ip}`, 10, 3600);
      if (text(c.body.password).length < 10) fail(400, 'Use a password of at least 10 characters');
      const user = core.redeem(c.body.token, 'reset') ?? fail(400, 'This link has expired. Ask for a new one.');
      await core.setPassword(user.id, c.body.password);
      return { ok: true };
    },
    'GET /console/api/me': (c) => {
      const { user, plan } = me(c);
      return {
        email: user.email, name: user.name, owner: !!user.owner, admin: !!user.admin, two_factor: !!user.totp,
        plan, devices: core.deviceCount(user.org_id),
        people: db.get('SELECT COUNT(*) n FROM users WHERE org_id = ?', user.org_id).n,
        upgrade: user.owner ? upgradeLinks(user.org_id, user.email) : {},
        portal: user.owner && plan.source === 'stripe' ? portal : '',
      };
    },
    'POST /console/api/password': async (c) => {
      const { user } = me(c);
      await sure(user, c.body.current);
      await core.setPassword(user.id, c.body.password, c.cookie);
      return { ok: true };
    },
    'POST /console/api/2fa/setup': (c) => {
      const { user } = me(c);
      if (user.totp) fail(409, 'Two-step sign-in is already on');
      const secret = totp.newSecret();
      db.run('UPDATE users SET totp_pending = ? WHERE id = ?', db.seal(secret), user.id);
      return { secret, url: `otpauth://totp/SAS%20Remote:${encodeURIComponent(user.email)}?secret=${secret}&issuer=SAS%20Remote` };
    },
    'POST /console/api/2fa/enable': (c) => {
      const { user } = me(c);
      limits.hit(`confirm:${user.id}`, 10, 900);
      const step = user.totp_pending && totp.verify(db.unseal(user.totp_pending), text(c.body.code));
      if (!step) fail(400, 'Wrong code. Check the time on your phone and try again.');
      db.run('UPDATE users SET totp = totp_pending, totp_pending = NULL, totp_last = ? WHERE id = ?', step, user.id);
      return { ok: true };
    },
    'POST /console/api/2fa/disable': async (c) => {
      const { user } = me(c);
      await sure(user, c.body.password);
      db.run('UPDATE users SET totp = NULL, totp_pending = NULL WHERE id = ?', user.id);
      return { ok: true };
    },
    'DELETE /console/api/account': async (c) => {
      const { user, plan } = owner(c);
      await sure(user, c.body.password);
      if (plan.source === 'stripe') fail(409, 'Cancel your paid plan first, then delete the account');
      db.run('DELETE FROM orgs WHERE id = ?', user.org_id);
      c.setCookie('');
      return { ok: true };
    },

    // ---- computers ----
    'GET /console/api/devices': (c) => {
      const { user, plan } = me(c);
      return core.visibleDevices(user, plan).map((d) => {
        const i = JSON.parse(d.info ?? '{}');
        return {
          guid: d.guid, id: d.id, name: d.name || i.hostname || '', os: i.os ?? '', version: i.version ?? '', note: d.note,
          group: d.group_id, added_by: d.added_by, added_at: d.claimed_at, last_seen: d.last_seen,
          online: d.last_seen > now() - ONLINE_SECS, allowed: d.allowed,
        };
      });
    },
    'PATCH /console/api/devices/:id': (c) => {
      const { user } = owner(c);
      const d = inOrg('devices', 'guid', c.params.id, user.org_id, 'Computer');
      const group = c.body.group === undefined ? d.group_id : c.body.group ? inOrg('groups', 'id', c.body.group, user.org_id, 'Group').id : null;
      db.run('UPDATE devices SET name = ?, note = ?, group_id = ? WHERE guid = ?',
        c.body.name === undefined ? d.name : text(c.body.name), c.body.note === undefined ? d.note : text(c.body.note, 500), group, d.guid);
      return { ok: true };
    },
    'DELETE /console/api/devices/:id': (c) => {
      const { user } = owner(c);
      db.run('DELETE FROM devices WHERE guid = ?', inOrg('devices', 'guid', c.params.id, user.org_id, 'Computer').guid);
      return { ok: true };
    },

    // ---- groups and settings ----
    'GET /console/api/groups': (c) => {
      const { user } = owner(c);
      return {
        settings: JSON.parse(db.get('SELECT settings FROM orgs WHERE id = ?', user.org_id).settings),
        groups: db.all('SELECT * FROM groups WHERE org_id = ? ORDER BY name', user.org_id).map((g) => ({
          id: g.id, name: g.name, settings: JSON.parse(g.settings),
          people: db.all('SELECT user_id FROM group_users WHERE group_id = ?', g.id).map((r) => r.user_id),
        })),
      };
    },
    'POST /console/api/groups': (c) => {
      const { user } = sharing(c);
      const name = text(c.body.name, 60) || fail(400, 'Give the group a name');
      if (db.get('SELECT 1 FROM groups WHERE org_id = ? AND name = ?', user.org_id, name)) fail(409, 'You already have a group with that name');
      const id = newId();
      db.run('INSERT INTO groups(id, org_id, name) VALUES(?,?,?)', id, user.org_id, name);
      return { id };
    },
    'DELETE /console/api/groups/:id': (c) => {
      const { user } = owner(c);
      db.run('DELETE FROM groups WHERE id = ?', inOrg('groups', 'id', c.params.id, user.org_id, 'Group').id);
      return { ok: true };
    },
    'PUT /console/api/groups/:id/people': (c) => {
      const { user } = sharing(c);
      const g = inOrg('groups', 'id', c.params.id, user.org_id, 'Group');
      const people = (Array.isArray(c.body.people) ? c.body.people : []).map((p) => inOrg('users', 'id', p, user.org_id, 'Person').id);
      db.tx(() => {
        db.run('DELETE FROM group_users WHERE group_id = ?', g.id);
        for (const p of people) db.run('INSERT OR IGNORE INTO group_users(group_id, user_id) VALUES(?,?)', g.id, p);
      });
      return { ok: true };
    },
    'PUT /console/api/settings': (c) => {
      const { user, plan } = owner(c);
      core.need(plan, 'settings', 'Central settings');
      const settings = JSON.stringify(core.cleanSettings(c.body.settings));
      if (c.body.group) {
        db.run('UPDATE groups SET settings = ? WHERE id = ?', settings, inOrg('groups', 'id', c.body.group, user.org_id, 'Group').id);
      } else {
        db.run('UPDATE orgs SET settings = ? WHERE id = ?', settings, user.org_id);
      }
      return { ok: true };
    },

    // ---- people ----
    'GET /console/api/people': (c) => {
      const { user, plan } = owner(c);
      return db.all('SELECT * FROM users WHERE org_id = ? ORDER BY owner DESC, rowid', user.org_id).map((u) => ({
        id: u.id, email: u.email, name: u.name, owner: !!u.owner, two_factor: !!u.totp, all_devices: !!u.all_devices,
        disabled: !!u.disabled, covered: core.hasSeat(u, plan),
      }));
    },
    'POST /console/api/people': async (c) => {
      const { user } = sharing(c);
      const password = newToken().slice(0, 16);
      await core.createUser({ email: c.body.email, name: c.body.name, password, orgId: user.org_id, allDevices: c.body.all_devices !== false });
      return { password };
    },
    'PATCH /console/api/people/:id': (c) => {
      const { user } = owner(c);
      const p = inOrg('users', 'id', c.params.id, user.org_id, 'Person');
      if (p.owner) fail(400, "The owner's access can't be changed");
      const pick = (k) => (typeof c.body[k] === 'boolean' ? Number(c.body[k]) : p[k]);
      db.run('UPDATE users SET all_devices = ?, disabled = ? WHERE id = ?', pick('all_devices'), pick('disabled'), p.id);
      return { ok: true };
    },
    'POST /console/api/people/:id/password': async (c) => {
      const { user } = owner(c);
      const p = inOrg('users', 'id', c.params.id, user.org_id, 'Person');
      if (p.owner) fail(400, 'Change your own password under Account');
      const password = newToken().slice(0, 16);
      await core.setPassword(p.id, password);
      return { password };
    },
    'DELETE /console/api/people/:id': (c) => {
      const { user } = owner(c);
      const p = inOrg('users', 'id', c.params.id, user.org_id, 'Person');
      if (p.owner) fail(400, "The owner can't be removed");
      db.run('DELETE FROM users WHERE id = ?', p.id);
      return { ok: true };
    },

    // ---- shared address books ----
    'GET /console/api/books': (c) => {
      const { user } = owner(c);
      return db.all('SELECT * FROM abs WHERE org_id = ? AND owner_id IS NULL ORDER BY name', user.org_id).map((a) => ({
        guid: a.guid, name: a.name, computers: db.get('SELECT COUNT(*) n FROM ab_peers WHERE ab = ?', a.guid).n,
        rules: Object.fromEntries(db.all('SELECT * FROM ab_rules WHERE ab = ?', a.guid).map((r) => [r.user_id, r.rule])),
      }));
    },
    'POST /console/api/books': (c) => {
      const { user } = sharing(c);
      const name = text(c.body.name, 60) || fail(400, 'Give the address book a name');
      if (db.get('SELECT 1 FROM abs WHERE org_id = ? AND owner_id IS NULL AND name = ?', user.org_id, name)) fail(409, 'You already have an address book with that name');
      const guid = newId();
      db.run('INSERT INTO abs(guid, org_id, name) VALUES(?,?,?)', guid, user.org_id, name);
      return { guid };
    },
    'PUT /console/api/books/:id/rules': (c) => {
      const { user } = sharing(c);
      const ab = sharedBook(c.params.id, user.org_id);
      const rules = Object.entries(c.body.rules ?? {}).filter(([, r]) => r).map(([id, r]) =>
        [inOrg('users', 'id', id, user.org_id, 'Person').id, [1, 2, 3].includes(r) ? r : fail(400, 'Unknown access level')]);
      db.tx(() => {
        db.run('DELETE FROM ab_rules WHERE ab = ?', ab.guid);
        for (const [id, r] of rules) db.run('INSERT INTO ab_rules(ab, user_id, rule) VALUES(?,?,?)', ab.guid, id, r);
      });
      return { ok: true };
    },
    'DELETE /console/api/books/:id': (c) => {
      const { user } = owner(c);
      db.run('DELETE FROM abs WHERE guid = ?', sharedBook(c.params.id, user.org_id).guid);
      return { ok: true };
    },

    // ---- history ----
    'GET /console/api/history': (c) => {
      const { user, plan } = owner(c);
      core.need(plan, 'audit', 'Session history');
      const kind = c.query.get('kind') || 'sessions';
      const before = Number(c.query.get('before')) || Number.MAX_SAFE_INTEGER;
      const rows = kind === 'sessions'
        ? db.all(`SELECT seq, device_id, ip, peer_id, peer_name, type, auth, started_at, authed_at, ended_at FROM sessions
                  WHERE org_id = ? AND seq < ? ORDER BY seq DESC LIMIT 100`, user.org_id, before)
        : db.all('SELECT seq, device_id, type, peer_id, detail, at FROM events WHERE org_id = ? AND kind = ? AND seq < ? ORDER BY seq DESC LIMIT 100',
          user.org_id, text(kind, 10), before).map((r) => ({ ...r, detail: JSON.parse(r.detail) }));
      return rows;
    },

    // ---- setup tokens for scripted installs ----
    'GET /console/api/tokens': (c) => {
      const { user } = owner(c);
      return db.all("SELECT substr(hash, 1, 12) id, label, created_at, expires_at FROM tokens WHERE user_id = ? AND kind = 'deploy' ORDER BY created_at", user.id);
    },
    'POST /console/api/tokens': (c) => {
      const { user, plan } = owner(c);
      core.need(plan, 'settings', 'Scripted setup');
      return { token: core.issueToken(user.id, 'deploy', { label: c.body.label }) };
    },
    'DELETE /console/api/tokens/:id': (c) => {
      const { user } = owner(c);
      db.run("DELETE FROM tokens WHERE user_id = ? AND kind = 'deploy' AND substr(hash, 1, 12) = ?", user.id, text(c.params.id, 12));
      return { ok: true };
    },

    // ---- your own customer list ----
    'GET /console/api/admin/orgs': (c) => {
      admin(c);
      const q = `%${text(c.query.get('q')).replace(/[%_\\]/g, '\\$&')}%`;
      return {
        orgs: db.all(
          `SELECT o.id, o.name, o.created_at, u.email FROM orgs o JOIN users u ON u.org_id = o.id AND u.owner = 1
           WHERE u.email LIKE ? ESCAPE '\\' ORDER BY o.created_at DESC LIMIT 200`, q).map((o) => {
          const p = core.planOf(o.id);
          return { ...o, plan: p.id, source: p.source, seats: p.seats, disabled: p.disabled, devices: core.deviceCount(o.id) };
        }),
        unmatched: db.all('SELECT id, email, plan, status FROM subscriptions WHERE org_id IS NULL ORDER BY created_at DESC LIMIT 100'),
      };
    },
    'PATCH /console/api/admin/orgs/:id': (c) => {
      const { user } = admin(c);
      const o = db.get('SELECT * FROM orgs WHERE id = ?', text(c.params.id)) ?? fail(404, 'Account not found');
      const b = c.body;
      if (b.disabled && o.id === user.org_id) fail(400, "You can't switch off your own account");
      // plan: a plan name sets it by hand; '' goes back to what they pay for.
      if (b.plan !== undefined && b.plan !== '' && !isPlan(b.plan)) fail(400, 'Unknown plan');
      db.run('UPDATE orgs SET manual_plan = ?, manual_seats = ?, disabled = ? WHERE id = ?',
        b.plan === undefined ? o.manual_plan : b.plan || null,
        b.seats === undefined ? o.manual_seats : Math.min(Math.max(Number(b.seats) | 0, 1), 10000),
        b.disabled === undefined ? o.disabled : Number(!!b.disabled), o.id);
      return { ok: true };
    },
    'POST /console/api/admin/orgs/:id/password': async (c) => {
      admin(c);
      const u = db.get('SELECT id FROM users WHERE org_id = ? AND owner = 1', text(c.params.id)) ?? fail(404, 'Account not found');
      const password = newToken().slice(0, 16);
      await core.setPassword(u.id, password);
      return { password };
    },
    'POST /console/api/admin/subscriptions/:id': (c) => {
      admin(c);
      const u = db.get('SELECT org_id FROM users WHERE email = ? AND owner = 1', text(c.body.email).toLowerCase()) ?? fail(404, 'No account owner has that email');
      db.run('UPDATE subscriptions SET org_id = ? WHERE id = ?', u.org_id, text(c.params.id));
      return { ok: true };
    },
  };
}

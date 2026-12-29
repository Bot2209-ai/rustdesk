// The API the SAS Remote apps call. Paths and shapes are fixed by the client
// code (flutter/lib/models/*.dart, src/hbbs_http/sync.rs).
import { newId, now } from './db.js';
import { ONLINE_SECS, fail, text } from './core.js';
import * as totp from './totp.js';

const PEER_FIELDS = ['hash', 'password', 'username', 'hostname', 'platform', 'alias', 'tags', 'forceAlwaysRelay',
  'rdpPort', 'rdpUsername', 'loginName', 'note', 'same_server'];
const SECRET_FIELDS = ['hash', 'password'];
const RULE = { read: 1, write: 2, full: 3 };

export function appRoutes(core, limits) {
  const { db } = core;
  const signedIn = (c) => core.auth(c.bearer, 'app');
  const userPayload = (u) => ({
    name: u.email, display_name: u.name, email: u.email, note: '', status: 1, info: {}, is_admin: !!u.owner,
  });
  const page = (c, rows) => {
    const size = Math.min(Math.max(Number(c.query.get('pageSize')) || 100, 1), 100);
    const at = Math.max(Number(c.query.get('current')) || 1, 1);
    return { total: rows.length, data: rows.slice((at - 1) * size, at * size) };
  };

  async function login(c) {
    const b = c.body;
    if (b.type === 'email_code') {
      // Second step: the 6-digit code from the authenticator app.
      const user = core.redeem(b.secret, 'tfa');
      if (!user) fail(401, 'This took too long. Please sign in again.');
      limits.hit(`tfa:${user.id}`, 10, 900);
      const step = user.totp && totp.verify(db.unseal(user.totp), text(b.tfaCode ?? b.verificationCode), user.totp_last);
      if (!step) {
        // Give the same dialog another try. The limit above stops guessing.
        db.run('INSERT INTO tokens(hash, user_id, kind, created_at, expires_at) VALUES(?,?,?,?,?)',
          c.sha256(text(b.secret)), user.id, 'tfa', now(), now() + 300);
        fail(401, 'Wrong code');
      }
      db.run('UPDATE users SET totp_last = ? WHERE id = ?', step, user.id);
      return finish(user, b);
    }
    limits.hit(`login:${c.ip}`, 30, 900);
    limits.hit(`login:${text(b.username).toLowerCase()}`, 10, 900);
    const user = await core.checkLogin(b.username, b.password);
    if (user.totp) {
      return { type: 'email_check', tfa_type: 'tfa_check', secret: core.issueToken(user.id, 'tfa', { secs: 300 }), user: userPayload(user) };
    }
    return finish(user, b);
  }
  const finish = (user, b) => ({
    type: 'access_token', access_token: core.issueToken(user.id, 'app', { label: b.deviceInfo?.name }), user: userPayload(user),
  });

  // ---- address books ----
  function book(c, level) {
    const { user, plan } = signedIn(c);
    const guid = c.params.guid ?? c.query.get('ab');
    const ab = db.get('SELECT * FROM abs WHERE guid = ? AND org_id = ?', text(guid), user.org_id);
    const rule = !ab ? 0
      : ab.owner_id ? (ab.owner_id === user.id ? RULE.full : 0)
        : !plan.sharing ? 0
          : user.owner ? RULE.full
            : db.get('SELECT rule FROM ab_rules WHERE ab = ? AND user_id = ?', ab.guid, user.id)?.rule ?? 0;
    if (!rule) fail(404, 'Address book not found');
    if (rule < level) fail(403, 'You can view this address book but not change it');
    return { ab, plan };
  }
  function personal(user) {
    db.run('INSERT OR IGNORE INTO abs(guid, org_id, owner_id, name) VALUES(?,?,?,?)', newId(), user.org_id, user.id, 'My address book');
    return db.get('SELECT guid FROM abs WHERE owner_id = ?', user.id).guid;
  }
  function peerData(body, old = {}) {
    const out = { ...old };
    for (const f of PEER_FIELDS) {
      if (body[f] === undefined) continue;
      if (f === 'tags') out.tags = Array.isArray(body.tags) ? body.tags.slice(0, 50).map((t) => text(t, 100)) : [];
      else if (f === 'same_server') out[f] = body[f] === true;
      else if (SECRET_FIELDS.includes(f)) out[f] = body[f] ? db.seal(String(body[f]).slice(0, 500)) : '';
      else out[f] = String(body[f] ?? '').slice(0, 500);
    }
    return JSON.stringify(out);
  }
  function readPeer(row) {
    const p = { id: row.id, ...JSON.parse(row.data) };
    for (const f of SECRET_FIELDS) if (p[f]) p[f] = db.unseal(p[f]);
    return p;
  }
  function eachPeerTags(ab, change) {
    for (const row of db.all('SELECT * FROM ab_peers WHERE ab = ?', ab)) {
      const d = JSON.parse(row.data);
      const tags = change(d.tags ?? []);
      if (tags) db.run('UPDATE ab_peers SET data = ? WHERE ab = ? AND id = ?', JSON.stringify({ ...d, tags }), ab, row.id);
    }
  }
  const list = (b) => (Array.isArray(b) ? b.slice(0, 1000).map((x) => text(x, 100)) : fail(400, 'Expected a list'));
  const color = (v) => (Number.isSafeInteger(v) ? v : 0);

  // ---- audit ----
  const nonces = new Map();
  function audited(c) {
    const b = c.body;
    const d = core.findDevice(b.id, b.uuid);
    if (!d || !core.planOf(d.org_id).audit) return null;
    limits.hit(`audit:${d.guid}`, 600, 60);
    // The app resends a record when it didn't get our reply.
    const t = now();
    for (const [n, at] of nonces) if (at < t - 300) nonces.delete(n); else break;
    if (b.nonce) {
      const key = `${d.guid}:${text(b.nonce, 64)}`;
      if (nonces.has(key)) return null;
      nonces.set(key, t);
    }
    return d;
  }
  const int = (v) => (Number.isSafeInteger(v) ? v : null);

  return {
    'POST /api/login': login,
    'GET /api/login-options': () => [],
    'POST /api/currentUser': (c) => userPayload(signedIn(c).user),
    'POST /api/logout': (c) => (c.bearer && core.revoke(c.bearer), ''),

    // Unattended access: add this computer to the account, and ask if it may
    // accept its permanent password.
    'POST /api/sas/unattended/claim': (c) => {
      const { user, plan } = signedIn(c);
      core.claimDevice(user, plan, { id: c.body.id, uuid: c.body.uuid });
      return { allowed: true };
    },
    'POST /api/sas/unattended/status': (c) => core.unattendedStatus(c.body.id, c.body.uuid),
    // `--assign --token`, for setting up many computers from a script.
    'POST /api/devices/cli': (c) => {
      const { user, plan } = core.auth(c.bearer, 'deploy');
      const b = c.body;
      core.claimDevice(user, plan, { id: b.id, uuid: b.uuid, name: b.device_name, note: b.note, group: b.device_group_name });
      return '';
    },
    'POST /api/devices/deploy': () => ({ result: 'NOT_ENABLED' }),

    'POST /api/heartbeat': (c) => core.heartbeat(c.body),
    'POST /api/sysinfo_ver': () => '1',
    'POST /api/sysinfo': (c) => {
      const b = c.body;
      const d = core.findDevice(b.id, b.uuid);
      // Computers that aren't on anyone's account are not stored.
      if (d) {
        const info = { hostname: text(b.hostname), username: text(b.username), os: text(b.os), version: text(b.version, 40), cpu: text(b.cpu), memory: text(b.memory, 40) };
        db.run('UPDATE devices SET info = ? WHERE guid = ?', JSON.stringify(info), d.guid);
      }
      return 'SYSINFO_UPDATED';
    },

    'POST /api/ab/settings': (c) => ({ max_peer_one_ab: signedIn(c).plan.addressBook }),
    'POST /api/ab/personal': (c) => ({ guid: personal(signedIn(c).user) }),
    'POST /api/ab/shared/profiles': (c) => {
      const { user, plan } = signedIn(c);
      if (!plan.sharing) return { total: 0, data: [] };
      return page(c, db.all(
        `SELECT a.guid, a.name, a.note, ? owner, CASE WHEN ? THEN 3 ELSE r.rule END rule FROM abs a
         LEFT JOIN ab_rules r ON r.ab = a.guid AND r.user_id = ?
         WHERE a.org_id = ? AND a.owner_id IS NULL AND (? OR r.rule IS NOT NULL) ORDER BY a.name`,
        '', user.owner, user.id, user.org_id, user.owner));
    },
    'POST /api/ab/peers': (c) => {
      const { ab } = book(c, RULE.read);
      return page(c, db.all('SELECT * FROM ab_peers WHERE ab = ? ORDER BY rowid', ab.guid).map(readPeer));
    },
    'POST /api/ab/peer/add/:guid': (c) => {
      const { ab, plan } = book(c, RULE.write);
      const id = text(c.body.id, 100) || fail(400, 'Missing ID');
      const n = db.get('SELECT COUNT(*) n FROM ab_peers WHERE ab = ?', ab.guid).n;
      if (n >= (plan.addressBook || 10000)) fail(403, `The ${plan.name} plan saves up to ${plan.addressBook || 10000} computers here. Upgrade for more.`, 'plan');
      db.run('INSERT OR REPLACE INTO ab_peers(ab, id, data) VALUES(?,?,?)', ab.guid, id, peerData(c.body));
      return '';
    },
    'PUT /api/ab/peer/update/:guid': (c) => {
      const { ab } = book(c, RULE.write);
      const row = db.get('SELECT * FROM ab_peers WHERE ab = ? AND id = ?', ab.guid, text(c.body.id, 100)) ?? fail(404, 'ID does not exist');
      db.run('UPDATE ab_peers SET data = ? WHERE ab = ? AND id = ?', peerData(c.body, JSON.parse(row.data)), ab.guid, row.id);
      return '';
    },
    'DELETE /api/ab/peer/:guid': (c) => {
      const { ab } = book(c, RULE.write);
      for (const id of list(c.body)) db.run('DELETE FROM ab_peers WHERE ab = ? AND id = ?', ab.guid, id);
      return '';
    },
    'POST /api/ab/tags/:guid': (c) => db.all('SELECT name, color FROM ab_tags WHERE ab = ? ORDER BY rowid', book(c, RULE.read).ab.guid),
    'POST /api/ab/tag/add/:guid': (c) => {
      const { ab } = book(c, RULE.write);
      const name = text(c.body.name, 100) || fail(400, 'Missing name');
      if (db.get('SELECT COUNT(*) n FROM ab_tags WHERE ab = ?', ab.guid).n >= 500) fail(403, 'Too many tags');
      db.run('INSERT OR REPLACE INTO ab_tags(ab, name, color) VALUES(?,?,?)', ab.guid, name, color(c.body.color));
      return '';
    },
    'PUT /api/ab/tag/rename/:guid': (c) => {
      const { ab } = book(c, RULE.write);
      const from = text(c.body.old, 100);
      const to = text(c.body.new, 100) || fail(400, 'Missing name');
      db.tx(() => {
        if (db.get('SELECT 1 FROM ab_tags WHERE ab = ? AND name = ?', ab.guid, to)) fail(409, `Tag ${to} already exists`);
        db.run('UPDATE ab_tags SET name = ? WHERE ab = ? AND name = ?', to, ab.guid, from);
        eachPeerTags(ab.guid, (t) => t.includes(from) && t.map((x) => (x === from ? to : x)));
      });
      return '';
    },
    'PUT /api/ab/tag/update/:guid': (c) => {
      const { ab } = book(c, RULE.write);
      db.run('UPDATE ab_tags SET color = ? WHERE ab = ? AND name = ?', color(c.body.color), ab.guid, text(c.body.name, 100));
      return '';
    },
    'DELETE /api/ab/tag/:guid': (c) => {
      const { ab } = book(c, RULE.write);
      const names = list(c.body);
      db.tx(() => {
        for (const n of names) db.run('DELETE FROM ab_tags WHERE ab = ? AND name = ?', ab.guid, n);
        eachPeerTags(ab.guid, (t) => t.some((x) => names.includes(x)) && t.filter((x) => !names.includes(x)));
      });
      return '';
    },

    // The app's "Accessible devices" tab.
    'GET /api/device-group/accessible': (c) => {
      const { user, plan } = signedIn(c);
      return page(c, [...new Set(core.visibleDevices(user, plan).map((d) => d.group_name).filter(Boolean))].sort().map((name) => ({ name })));
    },
    'GET /api/users': (c) => {
      const { user } = signedIn(c);
      return page(c, (user.owner ? db.all('SELECT * FROM users WHERE org_id = ? AND disabled = 0 ORDER BY rowid', user.org_id) : [user]).map(userPayload));
    },
    'GET /api/peers': (c) => {
      const { user, plan } = signedIn(c);
      return page(c, core.visibleDevices(user, plan).map((d) => {
        const i = JSON.parse(d.info ?? '{}');
        return {
          id: d.id, status: d.last_seen > now() - ONLINE_SECS ? 1 : 0, user: d.added_by ?? '', user_name: d.added_by ?? '',
          device_group_name: d.group_name ?? '', note: d.note,
          info: { username: i.username ?? '', os: i.os ?? '', device_name: d.name || i.hostname || '' },
        };
      }));
    },

    // Audit records. An empty reply tells the app the record is stored.
    'POST /api/audit/conn': (c) => {
      const b = c.body;
      const d = audited(c);
      const conn = int(b.conn_id);
      if (!d || conn === null) return '';
      const open = db.get('SELECT seq FROM sessions WHERE device_guid = ? AND conn_id = ? AND ended_at IS NULL ORDER BY seq DESC', d.guid, conn);
      if (b.action === 'new') {
        // The app restarts its counter, so an old record can still look open.
        if (open) db.run('UPDATE sessions SET ended_at = ? WHERE seq = ?', now(), open.seq);
        db.run('INSERT INTO sessions(org_id, device_guid, device_id, conn_id, ip, started_at) VALUES(?,?,?,?,?,?)',
          d.org_id, d.guid, d.id, conn, text(b.ip, 64), now());
      } else if (open && b.action === 'close') {
        db.run('UPDATE sessions SET ended_at = ? WHERE seq = ?', now(), open.seq);
      } else if (open && Array.isArray(b.peer)) {
        db.run('UPDATE sessions SET peer_id = ?, peer_name = ?, type = ?, auth = ?, authed_at = ? WHERE seq = ?',
          text(b.peer[0], 100), text(b.peer[1]), int(b.type), int(b.primary_auth), now(), open.seq);
      }
      return '';
    },
    'POST /api/audit/file': (c) => {
      const b = c.body;
      const d = audited(c);
      if (d) {
        db.run('INSERT INTO events(org_id, device_id, kind, type, peer_id, detail, at) VALUES(?,?,?,?,?,?,?)',
          d.org_id, d.id, 'file', int(b.type), text(b.peer_id, 100), JSON.stringify({ path: text(b.path, 500), info: text(b.info, 4000) }), now());
      }
      return '';
    },
    'POST /api/audit/alarm': (c) => {
      const b = c.body;
      const d = audited(c);
      if (d) {
        db.run('INSERT INTO events(org_id, device_id, kind, type, detail, at) VALUES(?,?,?,?,?,?)',
          d.org_id, d.id, 'alarm', int(b.typ), JSON.stringify({ info: text(b.info, 2000) }), now());
      }
      return '';
    },
  };
}

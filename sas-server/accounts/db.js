import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS orgs (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL,
  manual_plan TEXT, manual_seats INTEGER, disabled INTEGER NOT NULL DEFAULT 0,
  settings TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  email TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '', password TEXT NOT NULL,
  owner INTEGER NOT NULL DEFAULT 0, admin INTEGER NOT NULL DEFAULT 0,
  all_devices INTEGER NOT NULL DEFAULT 1, disabled INTEGER NOT NULL DEFAULT 0,
  totp TEXT, totp_pending TEXT, totp_last INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS users_org ON users(org_id);
CREATE TABLE IF NOT EXISTS tokens (
  hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tokens_user ON tokens(user_id);
CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name TEXT NOT NULL, settings TEXT NOT NULL DEFAULT '{}', UNIQUE(org_id, name)
);
CREATE TABLE IF NOT EXISTS group_users (
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY(group_id, user_id)
);
CREATE TABLE IF NOT EXISTS devices (
  guid TEXT PRIMARY KEY, id TEXT NOT NULL, uuid TEXT NOT NULL,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  claimed_by TEXT REFERENCES users(id) ON DELETE SET NULL, claimed_at INTEGER NOT NULL,
  group_id TEXT REFERENCES groups(id) ON DELETE SET NULL,
  name TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', info TEXT,
  managed TEXT NOT NULL DEFAULT '[]', last_seen INTEGER NOT NULL DEFAULT 0, UNIQUE(id, uuid)
);
CREATE INDEX IF NOT EXISTS devices_org ON devices(org_id, claimed_at);
CREATE INDEX IF NOT EXISTS devices_uuid ON devices(uuid);
CREATE TABLE IF NOT EXISTS abs (
  guid TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  owner_id TEXT REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, note TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS abs_personal ON abs(owner_id) WHERE owner_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS ab_rules (
  ab TEXT NOT NULL REFERENCES abs(guid) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, rule INTEGER NOT NULL, PRIMARY KEY(ab, user_id)
);
CREATE TABLE IF NOT EXISTS ab_peers (
  ab TEXT NOT NULL REFERENCES abs(guid) ON DELETE CASCADE, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(ab, id)
);
CREATE TABLE IF NOT EXISTS ab_tags (
  ab TEXT NOT NULL REFERENCES abs(guid) ON DELETE CASCADE, name TEXT NOT NULL, color INTEGER NOT NULL, PRIMARY KEY(ab, name)
);
CREATE TABLE IF NOT EXISTS sessions (
  seq INTEGER PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_guid TEXT, device_id TEXT NOT NULL, conn_id INTEGER NOT NULL, ip TEXT NOT NULL DEFAULT '',
  peer_id TEXT NOT NULL DEFAULT '', peer_name TEXT NOT NULL DEFAULT '', type INTEGER, auth INTEGER,
  started_at INTEGER NOT NULL, authed_at INTEGER, ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS sessions_org ON sessions(org_id, started_at);
CREATE INDEX IF NOT EXISTS sessions_open ON sessions(device_guid, conn_id, ended_at);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL, kind TEXT NOT NULL, type INTEGER, peer_id TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_org ON events(org_id, at);
CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY, org_id TEXT REFERENCES orgs(id) ON DELETE SET NULL, customer TEXT, email TEXT,
  plan TEXT, seats INTEGER, status TEXT, event_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS subscriptions_org ON subscriptions(org_id);
`;

export const now = () => Math.floor(Date.now() / 1000);
export const newId = () => randomUUID();
export const newToken = () => randomBytes(32).toString('base64url');
export const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, 32);
  return `${salt.toString('hex')}:${key.toString('hex')}`;
}

export async function checkPassword(password, stored) {
  const [salt, key] = stored.split(':');
  const got = await scryptAsync(password, Buffer.from(salt, 'hex'), 32);
  return timingSafeEqual(got, Buffer.from(key, 'hex'));
}

export function openDb(dir) {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'accounts.db'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  db.exec(SCHEMA);
  const cache = new Map();
  const stmt = (sql) => {
    let s = cache.get(sql);
    if (!s) cache.set(sql, (s = db.prepare(sql)));
    return s;
  };

  // Saved computer passwords and 2FA secrets are encrypted at rest.
  const keyFile = join(dir, 'secret.key');
  if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  const key = readFileSync(keyFile);

  return {
    get: (sql, ...a) => stmt(sql).get(...a),
    all: (sql, ...a) => stmt(sql).all(...a),
    run: (sql, ...a) => stmt(sql).run(...a),
    tx(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const r = fn();
        db.exec('COMMIT');
        return r;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    seal(text) {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
    },
    unseal(b64) {
      const b = Buffer.from(b64, 'base64');
      const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
    },
    // One copy a day, last 7 kept.
    backup() {
      const out = join(dir, 'backup');
      mkdirSync(out, { recursive: true });
      const file = join(out, `accounts-${new Date().toISOString().slice(0, 10)}.db`);
      if (existsSync(file)) return;
      db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
      const old = readdirSync(out).filter((f) => /^accounts-.*\.db$/.test(f)).sort().slice(0, -7);
      for (const f of old) unlinkSync(join(out, f));
    },
    close: () => db.close(),
  };
}

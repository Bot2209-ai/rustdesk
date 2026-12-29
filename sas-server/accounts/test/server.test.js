import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { start } from '../server.js';
import { codeAt, verify } from '../totp.js';

const PASSWORD = 'correct horse battery';
const HOOK = 'whsec_test';
let app;
let base;
let dir;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sas-'));
  app = await start({ DATA_DIR: dir, PORT: '0', TRUST_PROXY: '1', STRIPE_WEBHOOK_SECRET: HOOK, PUBLIC_URL: 'https://remote.example.com', PAY_LINK_PRO: 'https://buy.example.com/pro' });
  base = `http://127.0.0.1:${app.port}`;
});
after(async () => {
  await app.stop();
  rmSync(dir, { recursive: true });
});

let ip = 0;
async function call(method, path, body, { token, cookie, headers = {}, from = `10.0.${ip >> 8}.${ip++ & 255}` } = {}) {
  const r = await fetch(base + path, {
    method, body: method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body ?? {}),
    headers: { 'content-type': 'application/json', 'x-forwarded-for': from, ...(token && { authorization: `Bearer ${token}` }), ...(cookie && { cookie }), ...headers },
  });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { /* bare text */ }
  return { status: r.status, text, json, cookie: r.headers.get('set-cookie')?.split(';')[0], rawCookie: r.headers.get('set-cookie') };
}
const web = (method, path, body, cookie) => call(method, `/console/api/${path}`, body, { cookie });
let n = 0;
async function newAccount() {
  const email = `user${++n}@example.com`;
  const r = await web('POST', 'signup', { email, password: PASSWORD, name: `User ${n}` });
  assert.equal(r.status, 200, r.text);
  return { email, cookie: r.cookie, org: app.db.get('SELECT org_id FROM users WHERE email = ?', email).org_id };
}
const appLogin = async (email, password = PASSWORD) =>
  (await call('POST', '/api/login', { username: email, password, id: '1', uuid: 'u', type: 'account' })).json.access_token;
const claim = (token, id, uuid = `uuid-${id}`) => call('POST', '/api/sas/unattended/claim', { id, uuid }, { token });
const status = async (id, uuid = `uuid-${id}`) => (await call('POST', '/api/sas/unattended/status', { id, uuid })).json;
const setPlan = (org, plan, seats = null) => app.db.run('UPDATE orgs SET manual_plan = ?, manual_seats = ? WHERE id = ?', plan, seats, org);

test('free plan allows 3 unattended computers and refuses the 4th', async () => {
  const a = await newAccount();
  const token = await appLogin(a.email);
  assert.deepEqual(await status('f1'), { allowed: false, reason: 'not_added' });
  for (const id of ['f1', 'f2', 'f3']) assert.equal((await claim(token, id)).status, 200);
  const fourth = await claim(token, 'f4');
  assert.equal(fourth.status, 403);
  assert.equal(fourth.json.code, 'limit');
  assert.equal((await claim(token, 'f1')).status, 200, 'claiming again is harmless');
  assert.equal((await status('f1')).allowed, true);
  assert.equal((await status('f4')).allowed, false);
  assert.equal((await status('f1', 'someone-else')).allowed, false, 'the ID alone is not enough');

  const list = (await web('GET', 'devices', null, a.cookie)).json;
  await web('DELETE', `devices/${list[0].guid}`, {}, a.cookie);
  assert.equal((await claim(token, 'f4')).status, 200, 'removing one makes room');
  assert.equal((await status('f1')).allowed, false);
});

test('limit holds when many computers are added at once', async () => {
  const a = await newAccount();
  const token = await appLogin(a.email);
  const r = await Promise.all(Array.from({ length: 12 }, (_, i) => claim(token, `race${i}`)));
  assert.equal(r.filter((x) => x.status === 200).length, 3);
});

test('claiming needs a signed-in account', async () => {
  assert.equal((await claim('nope', 'x1')).status, 401);
  assert.equal((await claim(undefined, 'x1')).status, 401);
});

test('downgrade keeps the oldest computers and restores the rest on upgrade', async () => {
  const a = await newAccount();
  setPlan(a.org, 'pro');
  const token = await appLogin(a.email);
  for (let i = 1; i <= 5; i++) assert.equal((await claim(token, `d${i}`)).status, 200);
  setPlan(a.org, null);
  assert.equal((await status('d3')).allowed, true);
  assert.deepEqual(await status('d4'), { allowed: false, reason: 'limit' });
  setPlan(a.org, 'pro');
  assert.equal((await status('d4')).allowed, true);
});

test('a computer whose ID changes stays on the account, a clone does not', async () => {
  const a = await newAccount();
  await claim(await appLogin(a.email), 'old', 'same-uuid');
  assert.equal((await status('clone', 'same-uuid')).allowed, false);
  app.core.flushSeen();
  app.db.run("UPDATE devices SET last_seen = 1, claimed_at = 1 WHERE uuid = 'same-uuid'");
  assert.equal((await status('new', 'same-uuid')).allowed, true);
  assert.equal((await status('old', 'same-uuid')).allowed, false);
});

const hook = (event, at = Math.floor(Date.now() / 1000), secret = HOOK) => {
  const body = JSON.stringify(event);
  return call('POST', '/stripe/webhook', body, { headers: { 'stripe-signature': `t=${at},v1=${createHmac('sha256', secret).update(`${at}.${body}`).digest('hex')}` } });
};
const sub = (id, type, created, over = {}) => ({
  type: `customer.subscription.${type}`, created,
  data: { object: { id, customer: 'cus', status: 'active', items: { data: [{ quantity: 1, price: { lookup_key: 'pro_annual' } }] }, ...over } },
});
const plan = async (a) => (await web('GET', 'me', null, a.cookie)).json.plan;

test('Stripe turns plans on and off, in any order', async () => {
  const a = await newAccount();
  assert.equal((await hook(sub('s1', 'created', 100), undefined, 'wrong')).status, 400);
  assert.equal((await hook(sub('s1', 'created', 100), 1000)).status, 400, 'old signatures are refused');
  // The subscription event can arrive before we know whose it is.
  assert.equal((await hook(sub('s1', 'created', 100))).status, 200);
  assert.equal((await plan(a)).id, 'free');
  await hook({ type: 'checkout.session.completed', created: 99, data: { object: { mode: 'subscription', subscription: 's1', client_reference_id: a.org, customer: 'cus' } } });
  assert.equal((await plan(a)).id, 'pro');
  await hook(sub('s1', 'updated', 200, { items: { data: [{ quantity: 4, price: { metadata: { plan: 'team' } } }] } }));
  await hook(sub('s1', 'updated', 150));
  let p = await plan(a);
  assert.deepEqual([p.id, p.seats], ['team', 4], 'a late older event is ignored');
  await hook(sub('s1', 'updated', 300, { status: 'past_due', items: { data: [{ quantity: 1, price: { lookup_key: 'msp_annual' } }, { quantity: 2, price: { lookup_key: 'msp_extra_annual' } }] } }));
  p = await plan(a);
  assert.deepEqual([p.id, p.seats, p.status], ['msp', 5, 'past_due']);
  await hook(sub('s1', 'deleted', 400));
  assert.equal((await plan(a)).id, 'free');
});

test('upgrade links carry the account so payments find it', async () => {
  const a = await newAccount();
  const { upgrade } = (await web('GET', 'me', null, a.cookie)).json;
  assert.equal(new URL(upgrade.pro).searchParams.get('client_reference_id'), a.org);
  assert.equal(upgrade.team, undefined);
});

test('two-step sign-in in the app and the console', async () => {
  assert.equal(codeAt('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1), '287082', 'RFC 6238 example');
  assert.equal(verify('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', '287082', 1, 59000), 0, 'a code works once');
  const a = await newAccount();
  const { secret } = (await web('POST', '2fa/setup', {}, a.cookie)).json;
  const step = () => Math.floor(Date.now() / 30000);
  assert.equal((await web('POST', '2fa/enable', { code: '000000' }, a.cookie)).status, 400);
  assert.equal((await web('POST', '2fa/enable', { code: codeAt(secret, step() - 1) }, a.cookie)).status, 200);

  const first = (await call('POST', '/api/login', { username: a.email, password: PASSWORD, type: 'account' })).json;
  assert.equal(first.access_token, undefined);
  assert.deepEqual([first.type, first.tfa_type], ['email_check', 'tfa_check']);
  const second = (tfaCode) => call('POST', '/api/login', { username: a.email, secret: first.secret, tfaCode, verificationCode: tfaCode, type: 'email_code' });
  assert.equal((await second('123')).status, 401);
  const ok = await second(codeAt(secret, step()));
  assert.equal(ok.json.type, 'access_token');
  assert.equal((await call('POST', '/api/currentUser', {}, { token: ok.json.access_token })).json.name, a.email);
  assert.equal((await call('POST', '/api/currentUser', {}, { token: first.secret })).status, 401, 'the halfway token is not a login');

  assert.equal((await web('POST', 'login', { email: a.email, password: PASSWORD })).json.code_required, true);
  assert.equal((await web('POST', 'login', { email: a.email, password: PASSWORD, code: codeAt(secret, step()) })).status, 401, 'used code');
  assert.equal((await web('POST', 'login', { email: a.email, password: PASSWORD, code: codeAt(secret, step() + 1) })).status, 200);
});

test('address book: free limit, tags, secrets encrypted, private to its owner', async () => {
  const a = await newAccount();
  const b = await newAccount();
  const [ta, tb] = [await appLogin(a.email), await appLogin(b.email)];
  const post = (path, body, token = ta) => call('POST', path, body, { token });
  assert.equal((await post('/api/ab/settings')).json.max_peer_one_ab, 3);
  const { guid } = (await post('/api/ab/personal')).json;
  assert.equal((await post('/api/ab/personal')).json.guid, guid);
  assert.equal((await post(`/api/ab/peer/add/${guid}`, { id: '11', hash: 'secret-hash', alias: 'Reception', tags: ['shop'] })).text, '');
  await post(`/api/ab/tag/add/${guid}`, { name: 'shop', color: 4278190080 });
  await call('PUT', `/api/ab/tag/rename/${guid}`, { old: 'shop', new: 'store' }, { token: ta });
  const peers = (await post(`/api/ab/peers?current=1&pageSize=100&ab=${guid}`)).json;
  assert.equal(peers.total, 1);
  assert.deepEqual([peers.data[0].hash, peers.data[0].alias, peers.data[0].tags], ['secret-hash', 'Reception', ['store']]);
  assert.deepEqual((await post(`/api/ab/tags/${guid}`)).json, [{ name: 'store', color: 4278190080 }]);
  assert.ok(!app.db.get('SELECT data FROM ab_peers WHERE ab = ?', guid).data.includes('secret-hash'));
  for (const id of ['12', '13']) await post(`/api/ab/peer/add/${guid}`, { id });
  assert.equal((await post(`/api/ab/peer/add/${guid}`, { id: '14' })).status, 403);
  assert.equal((await call('DELETE', `/api/ab/peer/${guid}`, ['12', '13'], { token: ta })).text, '');
  assert.equal((await post(`/api/ab/peers?ab=${guid}`)).json.total, 1);
  assert.equal((await post(`/api/ab/peers?ab=${guid}`, {}, tb)).status, 404);
  assert.equal((await post(`/api/ab/peer/add/${guid}`, { id: '9' }, tb)).status, 404);
});

test('team: seats, groups, shared address books', async () => {
  const a = await newAccount();
  assert.equal((await web('POST', 'people', { email: 'early@example.com' }, a.cookie)).status, 403);
  setPlan(a.org, 'team', 3);
  const add = async (email) => (await web('POST', 'people', { email, name: 'T', all_devices: false }, a.cookie));
  const pw = (await add('tech1@example.com')).json.password;
  const pw2 = (await add('tech2@example.com')).json.password;
  assert.equal((await add('tech3@example.com')).json.code, 'seats');
  const [owner, tech] = [await appLogin(a.email), await appLogin('tech1@example.com', pw)];
  await claim(owner, 't1');
  await claim(owner, 't2');
  const peers = async (token) => (await call('GET', '/api/peers?current=1&pageSize=100&accessible=&status=1', null, { token })).json.data.map((d) => d.id);
  assert.deepEqual(await peers(owner), ['t1', 't2']);
  assert.deepEqual(await peers(tech), []);
  const people = (await web('GET', 'people', null, a.cookie)).json;
  const tid = people.find((p) => p.email === 'tech1@example.com').id;
  const { id: group } = (await web('POST', 'groups', { name: 'Shop' }, a.cookie)).json;
  const devices = (await web('GET', 'devices', null, a.cookie)).json;
  await web('PATCH', `devices/${devices[0].guid}`, { group }, a.cookie);
  await web('PUT', `groups/${group}/people`, { people: [tid] }, a.cookie);
  assert.deepEqual(await peers(tech), ['t1']);
  assert.deepEqual((await call('GET', '/api/device-group/accessible', null, { token: tech })).json.data, [{ name: 'Shop' }]);

  const { guid } = (await web('POST', 'books', { name: 'Clients' }, a.cookie)).json;
  const profiles = async () => (await call('POST', '/api/ab/shared/profiles', {}, { token: tech })).json.data;
  assert.deepEqual(await profiles(), []);
  await web('PUT', `books/${guid}/rules`, { rules: { [tid]: 1 } }, a.cookie);
  assert.equal((await profiles())[0].rule, 1);
  const addPeer = () => call('POST', `/api/ab/peer/add/${guid}`, { id: '5' }, { token: tech });
  assert.equal((await addPeer()).status, 403);
  await web('PUT', `books/${guid}/rules`, { rules: { [tid]: 2 } }, a.cookie);
  assert.equal((await addPeer()).status, 200);

  const techWeb = (await web('POST', 'login', { email: 'tech1@example.com', password: pw })).cookie;
  for (const p of ['people', 'groups', 'books', 'history', 'tokens']) assert.equal((await web('GET', p, null, techWeb)).status, 403, p);

  setPlan(a.org, 'team', 2);
  assert.equal((await call('POST', '/api/currentUser', {}, { token: tech })).status, 200);
  assert.equal(await appLogin('tech2@example.com', pw2), undefined, 'newest person loses the seat');
});

test('one account can never touch another', async () => {
  const a = await newAccount();
  const b = await newAccount();
  setPlan(a.org, 'team', 5);
  setPlan(b.org, 'team', 5);
  await claim(await appLogin(a.email), 'own1');
  const device = (await web('GET', 'devices', null, a.cookie)).json[0].guid;
  const { id: group } = (await web('POST', 'groups', { name: 'G' }, a.cookie)).json;
  const { guid } = (await web('POST', 'books', { name: 'B' }, a.cookie)).json;
  await web('POST', 'people', { email: 'victim@example.com' }, a.cookie);
  const person = (await web('GET', 'people', null, a.cookie)).json[1].id;
  const tries = [['PATCH', `devices/${device}`, { name: 'x' }], ['DELETE', `devices/${device}`], ['DELETE', `groups/${group}`], ['PUT', `groups/${group}/people`, { people: [] }],
    ['PUT', 'settings', { group, settings: {} }], ['PUT', `books/${guid}/rules`, { rules: {} }], ['DELETE', `books/${guid}`], ['PATCH', `people/${person}`, { disabled: true }],
    ['POST', `people/${person}/password`], ['DELETE', `people/${person}`]];
  for (const [m, p, body] of tries) assert.equal((await web(m, p, body, b.cookie)).status, 404, `${m} ${p}`);
  for (const [m, p] of [['GET', 'admin/orgs'], ['PATCH', `admin/orgs/${a.org}`], ['POST', `admin/orgs/${a.org}/password`]]) assert.equal((await web(m, p, {}, b.cookie)).status, 403);
});

test('central settings reach the computer once, and clear when removed', async () => {
  const a = await newAccount();
  await claim(await appLogin(a.email), 'set1');
  const beat = async (modified_at = 0, id = 'set1') => (await call('POST', '/api/heartbeat', { id, uuid: `uuid-${id}`, modified_at })).json;
  assert.deepEqual(await beat(), { sysinfo: true });
  assert.equal((await call('POST', '/api/sysinfo', { id: 'set1', uuid: 'uuid-set1', hostname: 'PC', os: 'Windows / 11' })).text, 'SYSINFO_UPDATED');
  assert.deepEqual(await beat(), {});
  assert.equal((await web('PUT', 'settings', { settings: { 'enable-audio': 'N' } }, a.cookie)).status, 403, 'not on Free');
  setPlan(a.org, 'pro');
  for (const bad of [{ 'custom-rendezvous-server': 'evil' }, { 'enable-audio': 'maybe' }, { constructor: 'Y' }]) {
    assert.equal((await web('PUT', 'settings', { settings: bad }, a.cookie)).status, 400);
  }
  await web('PUT', 'settings', { settings: { 'enable-audio': 'N', 'enable-terminal': '' } }, a.cookie);
  const r = await beat();
  assert.deepEqual(r.strategy.config_options, { 'enable-audio': 'N' });
  assert.deepEqual(await beat(r.modified_at), {});
  await web('PUT', 'settings', { settings: {} }, a.cookie);
  const cleared = await beat(r.modified_at);
  assert.deepEqual([cleared.modified_at, cleared.strategy.config_options], [0, { 'enable-audio': '' }]);
  assert.deepEqual((await beat(r.modified_at)).strategy, cleared.strategy, 'sent again if the reply was lost');
  assert.deepEqual(await beat(0), {});
  assert.deepEqual(await beat(0, 'unknown'), {});
});

test('session history records who, how and how long; duplicates and strangers ignored', async () => {
  const a = await newAccount();
  setPlan(a.org, 'pro');
  await claim(await appLogin(a.email), 'h1');
  const audit = (kind, body, uuid = 'uuid-h1') => call('POST', `/api/audit/${kind}`, { id: 'h1', uuid, conn_id: 7, ...body });
  assert.equal((await audit('conn', { action: 'new', ip: '1.2.3.4', nonce: 'a' })).text, '');
  await audit('conn', { action: 'new', ip: '1.2.3.4', nonce: 'a' });
  await audit('conn', { action: 'new', ip: '6.6.6.6', nonce: 'z' }, 'wrong');
  await audit('conn', { peer: ['555', 'Dana'], type: 0, primary_auth: 3, nonce: 'b' });
  await audit('conn', { action: 'close', nonce: 'c' });
  await audit('file', { peer_id: '555', type: 0, path: 'C:\\x', info: '{"num":2}', nonce: 'd' });
  await audit('alarm', { typ: 1, info: '{"ip":"9.9.9.9"}', nonce: 'e' });
  const rows = (await web('GET', 'history', null, a.cookie)).json;
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].ip, rows[0].peer_name, rows[0].auth, rows[0].ended_at > 0], ['1.2.3.4', 'Dana', 3, true]);
  assert.equal((await web('GET', 'history?kind=file', null, a.cookie)).json[0].detail.path, 'C:\\x');
  assert.equal((await web('GET', 'history?kind=alarm', null, a.cookie)).json[0].type, 1);
});

test('scripted setup token adds computers but is not a login', async () => {
  const a = await newAccount();
  setPlan(a.org, 'pro');
  const { token } = (await web('POST', 'tokens', { label: 'x' }, a.cookie)).json;
  assert.equal((await call('POST', '/api/devices/cli', { id: 'c1', uuid: 'uuid-c1', device_name: 'Till 1' }, { token })).text, '');
  assert.equal((await status('c1')).allowed, true);
  assert.equal((await call('POST', '/api/ab/personal', {}, { token })).status, 401);
  assert.equal((await web('GET', 'me', null, `sas=${token}`)).status, 401);
});

test('admin sees customers, sets plans, switches accounts off', async () => {
  const boss = await newAccount();
  app.db.run('UPDATE users SET admin = 1 WHERE email = ?', boss.email);
  const a = await newAccount();
  const token = await appLogin(a.email);
  await claim(token, 'ad1');
  const found = (await web('GET', `admin/orgs?q=${encodeURIComponent(a.email)}`, null, boss.cookie)).json.orgs;
  assert.equal(found.length, 1);
  assert.equal((await web('GET', 'admin/orgs?q=%25', null, boss.cookie)).json.orgs.length, 0, 'wildcards are plain text');
  await web('PATCH', `admin/orgs/${a.org}`, { plan: 'team', seats: 4 }, boss.cookie);
  assert.equal((await plan(a)).seats, 4);
  await web('PATCH', `admin/orgs/${a.org}`, { disabled: true }, boss.cookie);
  assert.equal((await status('ad1')).allowed, false);
  assert.equal((await call('POST', '/api/currentUser', {}, { token })).status, 401);
});

test('sign-in safety', async () => {
  const a = await newAccount();
  const r = await web('POST', 'login', { email: a.email.toUpperCase(), password: PASSWORD });
  assert.match(r.rawCookie, /HttpOnly; SameSite=Strict; .*Secure/);
  assert.equal((await web('POST', 'signup', { email: a.email, password: PASSWORD })).status, 409);
  assert.equal((await web('POST', 'signup', { email: 'short@example.com', password: 'short' })).status, 400);
  assert.equal((await call('POST', '/console/api/logout', '{}', { cookie: a.cookie, headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await call('POST', '/api/login', '{bad')).status, 400);
  assert.equal((await call('POST', '/api/login', 'x'.repeat(600 * 1024))).status, 413);
  const token = await appLogin(a.email);
  assert.equal((await web('POST', 'password', { current: 'wrong', password: 'a new password' }, a.cookie)).status, 403);
  assert.equal((await web('POST', 'password', { current: PASSWORD, password: 'a new password' }, a.cookie)).status, 200);
  assert.equal((await call('POST', '/api/currentUser', {}, { token })).status, 401, 'other sign-ins end');
  assert.equal((await web('GET', 'me', null, a.cookie)).status, 200, 'this one stays');
  let last;
  for (let i = 0; i < 11; i++) last = await web('POST', 'login', { email: a.email, password: 'guess' });
  assert.equal(last.status, 429);
});

test('account deletion removes everything', async () => {
  const a = await newAccount();
  await claim(await appLogin(a.email), 'del1');
  assert.equal((await web('DELETE', 'account', { password: 'wrong' }, a.cookie)).status, 403);
  assert.equal((await web('DELETE', 'account', { password: PASSWORD }, a.cookie)).status, 200);
  for (const t of ['users', 'devices', 'orgs']) assert.equal(app.db.get(`SELECT COUNT(*) n FROM ${t} WHERE ${t === 'orgs' ? 'id' : 'org_id'} = ?`, a.org).n, 0);
});

test('daily backup and page delivery', async () => {
  app.upkeep();
  app.upkeep();
  assert.equal(readdirSync(join(dir, 'backup')).length, 1);
  for (const p of ['/', '/console.js', '/console.css', '/health']) assert.equal((await call('GET', p)).status, 200);
  assert.equal((await call('GET', '/../db.js')).status, 404);
  assert.deepEqual((await call('GET', '/api/login-options')).json, []);
});

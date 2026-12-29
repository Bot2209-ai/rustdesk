// SAS Remote accounts server. Needs only Node.js, no packages to install.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { appRoutes } from './app-api.js';
import { consoleRoutes } from './console-api.js';
import { ApiError, createCore } from './core.js';
import { newToken, now, openDb, sha256 } from './db.js';
import { handleStripe, verifySignature } from './stripe.js';

const MAX_BODY = 512 * 1024;
const HISTORY_DAYS = 365;

function createLimits() {
  const hits = new Map();
  return {
    hit(key, max, secs) {
      const t = now();
      const h = hits.get(key);
      if (!h || h.until <= t) return void hits.set(key, { n: 1, until: t + secs });
      if (++h.n > max) throw new ApiError(429, 'Too many tries. Please wait a few minutes.');
    },
    sweep() {
      const t = now();
      for (const [k, h] of hits) if (h.until <= t) hits.delete(k);
    },
  };
}

function compile(routes) {
  return Object.entries(routes).map(([key, fn]) => {
    const [method, path] = key.split(' ');
    const names = [];
    const re = new RegExp(`^${path.replace(/[.]/g, '\\.').replace(/:(\w+)/g, (_, n) => (names.push(n), '([^/]+)'))}$`);
    return { method, re, names, fn };
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (d) => {
      size += d.length;
      if (size > MAX_BODY) {
        reject(new ApiError(413, 'Request is too large'));
        req.pause();
      } else parts.push(d);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

function resendMailer(key, from) {
  return async (to, subject, body) => {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, to, subject, text: body }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error(`mail service replied ${r.status}`);
  };
}

export async function start(env = process.env) {
  const db = openDb(env.DATA_DIR || './data');
  const publicUrl = (env.PUBLIC_URL || '').replace(/\/+$/, '');
  const sendMail = env.RESEND_API_KEY && env.MAIL_FROM ? resendMailer(env.RESEND_API_KEY, env.MAIL_FROM) : null;
  const core = createCore({ db, sendMail, publicUrl });
  const limits = createLimits();
  const routes = compile({
    ...appRoutes(core, limits),
    ...consoleRoutes(core, limits, {
      signups: env.SIGNUPS !== 'off',
      portal: env.STRIPE_PORTAL || '',
      payLinks: { pro: env.PAY_LINK_PRO, team: env.PAY_LINK_TEAM, msp: env.PAY_LINK_MSP },
    }),
  });
  const here = (f) => readFileSync(fileURLToPath(new URL(`./public/${f}`, import.meta.url)));
  const files = {
    '/': ['text/html; charset=utf-8', here('index.html')],
    '/console.js': ['text/javascript; charset=utf-8', here('console.js')],
    '/console.css': ['text/css; charset=utf-8', here('console.css')],
  };
  const secure = publicUrl.startsWith('https:');

  if (env.ADMIN_EMAIL && !db.get('SELECT 1 FROM users WHERE admin = 1')) {
    const password = newToken().slice(0, 20);
    await core.createUser({ email: env.ADMIN_EMAIL, password, name: 'Admin', admin: 1 });
    console.log(`First admin login: ${env.ADMIN_EMAIL} password: ${password}`);
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'GET' && Object.hasOwn(files, path)) {
      res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
      return send(res, 200, files[path][1], files[path][0]);
    }
    if (path === '/health') return send(res, 200, 'ok', 'text/plain');

    if (path === '/stripe/webhook' && req.method === 'POST') {
      if (!env.STRIPE_WEBHOOK_SECRET) throw new ApiError(501, 'Stripe is not set up');
      const raw = await readBody(req);
      if (!verifySignature(raw, req.headers['stripe-signature'], env.STRIPE_WEBHOOK_SECRET)) throw new ApiError(400, 'Bad signature');
      handleStripe(core, parse(raw));
      return send(res, 200, '');
    }

    const route = routes.map((r) => r.method === req.method && [r, path.match(r.re)]).find((x) => x && x[1]);
    if (!route) throw new ApiError(404, 'Not found');
    const [r, m] = route;
    const isConsole = path.startsWith('/console/');
    // Browsers can't send this header from another site without permission, so
    // it stops other websites from acting with the console's cookie.
    if (isConsole && req.method !== 'GET' && !(req.headers['content-type'] ?? '').startsWith('application/json')) {
      throw new ApiError(415, 'Send JSON');
    }
    const forwarded = (req.headers['x-forwarded-for'] ?? '').split(',').pop().trim();
    const ctx = {
      sha256,
      ip: (env.TRUST_PROXY === '1' && forwarded) || req.socket.remoteAddress,
      query: url.searchParams,
      params: Object.fromEntries(r.names.map((n, i) => [n, decode(m[i + 1])])),
      bearer: (req.headers.authorization ?? '').replace(/^Bearer /, ''),
      cookie: /(?:^|;\s*)sas=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1] ?? '',
      setCookie: (v) => res.setHeader('Set-Cookie',
        `sas=${v}; Path=/console; HttpOnly; SameSite=Strict; Max-Age=${v ? 604800 : 0}${secure ? '; Secure' : ''}`),
      body: req.method === 'GET' ? {} : parse(await readBody(req)),
    };
    const out = await r.fn(ctx);
    // Some app calls expect a bare word or an empty reply instead of JSON.
    if (typeof out === 'string') return send(res, 200, out, 'text/plain');
    return send(res, 200, JSON.stringify(out), 'application/json');
  }

  const parse = (raw) => {
    if (!raw.length) return {};
    try {
      return JSON.parse(raw.toString('utf8')) ?? {};
    } catch {
      throw new ApiError(400, 'Invalid JSON');
    }
  };
  const decode = (s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      throw new ApiError(400, 'Invalid address');
    }
  };
  const send = (res, status, body, type = 'text/plain') => {
    res.writeHead(status, { 'Content-Type': type });
    res.end(body);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      const known = e instanceof ApiError;
      if (!known) console.error(`${req.method} ${req.url.split('?')[0]}:`, e);
      if (e.status === 413) res.setHeader('Connection', 'close');
      if (!res.headersSent) send(res, known ? e.status : 500, JSON.stringify({ error: known ? e.message : 'Something went wrong', code: e.code }), 'application/json');
    });
  });

  const upkeep = () => {
    limits.sweep();
    core.flushSeen();
    const old = now() - HISTORY_DAYS * 86400;
    db.run('DELETE FROM sessions WHERE started_at < ?', old);
    db.run('DELETE FROM events WHERE at < ?', old);
    db.run('DELETE FROM tokens WHERE expires_at < ?', now());
    db.backup();
  };
  const timer = setInterval(() => {
    try {
      upkeep();
    } catch (e) {
      console.error('upkeep:', e);
    }
  }, 60_000);

  await new Promise((ok) => server.listen(Number(env.PORT ?? 21114), ok));
  return {
    core, db, server, upkeep, port: server.address().port,
    async stop() {
      clearInterval(timer);
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
      core.flushSeen();
      db.close();
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = await start();
  console.log(`Accounts server listening on ${app.port}`);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => app.stop().then(() => process.exit(0)));
}

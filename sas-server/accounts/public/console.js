const $ = (s) => document.querySelector(s);
const app = $('#app');
const dialog = $('#dialog');
let config;
let me;

// ---- helpers ----
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat(9).filter((x) => x !== null && x !== undefined && x !== false));
  return el;
}

async function api(method, path, body) {
  const r = await fetch(`/console/api/${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  }).catch(() => { throw new Error("Can't reach the server. Check your internet connection and try again."); });
  const out = await r.json().catch(() => ({}));
  if (r.ok) return out;
  if (r.status === 401 && me) {
    me = null;
    signIn(out.error);
  }
  throw new Error(out.error || 'Something went wrong. Try again.');
}

function toast(message) {
  const t = $('#toast');
  t.textContent = message;
  t.classList.add('on');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('on'), 3500);
}

const act = (fn, done) => async (e) => {
  const b = e?.currentTarget;
  if (b) b.disabled = true;
  try {
    await fn(e);
    if (done) toast(done);
  } catch (err) {
    toast(err.message);
  } finally {
    if (b) b.disabled = false;
  }
};

let fieldId = 0;
function field(label, props = {}) {
  const id = `f${++fieldId}`;
  const input = h('input', { id, required: true, ...props });
  return [h('label', { htmlFor: id }, label), input];
}

function form(fields, button, submit, extra) {
  const error = h('p', { className: 'error', role: 'alert' });
  const go = h('button', { className: 'main', type: 'submit' }, button);
  const f = h('form', {
    async onsubmit(e) {
      e.preventDefault();
      error.textContent = '';
      go.disabled = true;
      try {
        await submit(Object.fromEntries(new FormData(f)));
      } catch (err) {
        error.textContent = err.message;
      } finally {
        go.disabled = false;
      }
    },
  }, fields, error, h('p'), h('div', { className: 'row' }, go, extra));
  return f;
}

function ask(title, ...content) {
  dialog.replaceChildren(h('h2', {}, title), ...content);
  dialog.showModal();
}
const cancel = () => h('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel');
function confirmThen(title, detail, label, fn) {
  ask(title, h('p', { className: 'muted' }, detail), h('div', { className: 'row' },
    h('button', { className: 'bad', onclick: act(async () => { if ((await fn()) !== 'keep open') dialog.close(); }) }, label), cancel()));
}
function showOnce(title, detail, value) {
  ask(title, h('p', { className: 'muted' }, detail), h('p', {}, h('code', {}, value)), h('div', { className: 'row' },
    h('button', { className: 'main', onclick: act(() => navigator.clipboard.writeText(value), 'Copied') }, 'Copy'),
    h('button', { onclick: () => dialog.close() }, 'Done')));
}

function table(heads, rows) {
  return h('table', {}, h('thead', {}, h('tr', {}, heads.map((x) => h('th', { scope: 'col' }, x)))),
    h('tbody', {}, rows.map((cells) => h('tr', {}, cells.map((c, i) =>
      h('td', { 'data-label': heads[i], className: i === 0 ? 'first' : heads[i] === '' ? 'end' : '' }, c))))));
}
const tag = (label, kind = '') => h('span', { className: `tag ${kind}` }, label);
const when = (t) => (t ? new Date(t * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : 'Never');
const upsell = (what) => h('div', { className: 'card' }, h('h2', {}, `${what} is part of a higher plan`),
  h('p', { className: 'muted' }, `You're on the ${me.plan.name} plan.`), h('a', { className: 'btn main', href: '#plan' }, 'See plans'));

// ---- signing in ----
const card = (...x) => app.replaceChildren(h('div', { className: 'auth' }, h('div', { className: 'card' }, ...x)));

function signIn(message) {
  const login = async (d) => {
    const r = await api('POST', 'login', d);
    if (r.code_required) return askCode(d);
    await load();
  };
  card(h('h1', {}, 'Sign in to SAS Remote'), message && h('p', { className: 'error' }, message),
    form([field('Email', { name: 'email', type: 'email', autocomplete: 'username' }), field('Password', { name: 'password', type: 'password', autocomplete: 'current-password' })],
      'Sign in', login, config.reset && h('button', { type: 'button', className: 'plain', onclick: forgot }, 'Forgot password?')),
    config.signups && h('p', { className: 'small' }, 'New here? ', h('button', { className: 'plain', onclick: signUp }, 'Create a free account')));
}
function askCode(d) {
  card(h('h1', {}, 'Enter your code'), h('p', { className: 'muted' }, 'Open your authenticator app and type the 6-digit code.'),
    form([field('Code', { name: 'code', inputMode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9]{6}', maxLength: 6 })], 'Sign in',
      async ({ code }) => { await api('POST', 'login', { ...d, code }); await load(); },
      h('button', { type: 'button', onclick: () => signIn() }, 'Back')));
}
function signUp() {
  card(h('h1', {}, 'Create your free account'), h('p', { className: 'muted' }, `Reach up to ${config.plans.free.devices} computers when nobody is there. No card needed.`),
    form([field('Your name or company', { name: 'name', autocomplete: 'organization' }), field('Email', { name: 'email', type: 'email', autocomplete: 'username' }),
      field('Password (10 characters or more)', { name: 'password', type: 'password', minLength: 10, autocomplete: 'new-password' })],
    'Create account', async (d) => { await api('POST', 'signup', d); await load(); }, h('button', { type: 'button', onclick: () => signIn() }, 'Back')));
}
function forgot() {
  card(h('h1', {}, 'Reset your password'), form([field('Email', { name: 'email', type: 'email', autocomplete: 'username' })], 'Send link',
    async (d) => { await api('POST', 'forgot', d); signIn(); toast('If that email has an account, a link is on its way'); },
    h('button', { type: 'button', onclick: () => signIn() }, 'Back')));
}
function resetWith(token) {
  card(h('h1', {}, 'Choose a new password'), form([field('New password (10 characters or more)', { name: 'password', type: 'password', minLength: 10, autocomplete: 'new-password' })], 'Save password',
    async (d) => { await api('POST', 'reset', { ...d, token }); location.hash = ''; signIn(); toast('Password saved. Sign in with it now.'); }));
}

// ---- pages ----
async function computers() {
  const [list, g] = await Promise.all([api('GET', 'devices'), me.owner && me.plan.sharing ? api('GET', 'groups') : { groups: [] }]);
  const over = list.filter((d) => !d.allowed).length;
  const rename = (d) => ask('Edit computer', form([field('Name', { name: 'name', value: d.name, required: false }), field('Note', { name: 'note', value: d.note, required: false })], 'Save',
    async (v) => { await api('PATCH', `devices/${d.guid}`, v); dialog.close(); render(); }, cancel()));
  const heads = ['Computer', 'ID', 'Status', ...(g.groups.length ? ['Group'] : []), 'Last seen', ''];
  return [
    h('h1', {}, 'Computers'),
    h('p', { className: 'muted' }, me.plan.devices ? `${me.devices} of ${me.plan.devices} used. ` : `${me.devices} added. `, 'These are the computers you can reach when nobody is there.'),
    over > 0 && h('p', { className: 'notice' }, `${over} ${over === 1 ? 'computer is' : 'computers are'} over your plan's limit and can't be reached unattended. Remove some or `, h('a', { href: '#plan' }, 'upgrade'), '.'),
    list.length ? h('div', { className: 'card' }, table(heads, list.map((d) => [
      h('strong', {}, d.name || d.id), d.id,
      !d.allowed ? tag('Over limit', 'bad') : d.online ? tag('Online', 'good') : tag('Offline'),
      ...(g.groups.length ? [h('select', { 'aria-label': `Group for ${d.name || d.id}`, onchange: act((e) => api('PATCH', `devices/${d.guid}`, { group: e.target.value }), 'Saved') },
        h('option', { value: '' }, 'No group'), g.groups.map((x) => h('option', { value: x.id, selected: x.id === d.group }, x.name)))] : []),
      when(d.last_seen),
      me.owner && h('div', { className: 'row' }, h('button', { onclick: () => rename(d) }, 'Edit'), h('button', { className: 'bad', onclick: () =>
        confirmThen(`Remove ${d.name || d.id}?`, "You won't be able to reach it with its permanent password. You can add it again from the app on that computer.", 'Remove computer',
          async () => { await api('DELETE', `devices/${d.guid}`); await load(); }) }, 'Remove')),
    ])))
      : h('div', { className: 'card' }, h('h2', {}, 'Add your first computer'), h('p', { className: 'muted' }, 'On the computer you want to reach, open SAS Remote, sign in with this account and set a permanent password. It appears here straight away.')),
  ];
}

const SETTING_LABELS = {
  'enable-keyboard': 'Keyboard and mouse control', 'enable-clipboard': 'Copy and paste', 'enable-file-transfer': 'File transfer', 'enable-audio': 'Hear sound',
  'enable-camera': 'View camera', 'enable-terminal': 'Terminal', 'enable-tunnel': 'TCP tunneling', 'enable-remote-restart': 'Remote restart',
  'enable-record-session': 'Recording', 'enable-block-input': "Block the other person's keyboard and mouse", 'enable-privacy-mode': 'Privacy mode', 'enable-remote-printer': 'Remote printing',
  'allow-remote-config-modification': 'Change SAS Remote settings during a session', 'allow-auto-disconnect': 'Disconnect when idle', 'auto-disconnect-timeout': 'Idle time before disconnecting',
  'approve-mode': 'How sessions are accepted',
};
const VALUE_LABELS = { Y: 'Allow', N: 'Block', password: 'With a password', click: 'By clicking Accept', 'password-click': 'Password or Accept' };
const valueLabel = (k, v) => (k === 'auto-disconnect-timeout' ? `${v} minutes` : k === 'allow-auto-disconnect' ? (v === 'Y' ? 'On' : 'Off') : VALUE_LABELS[v]);

function settingsForm(current, group, unset) {
  const rows = Object.entries(config.settings).map(([k, values]) => {
    const id = `s-${group ?? 'all'}-${k}`;
    return h('div', { className: 'setting' }, h('label', { htmlFor: id }, SETTING_LABELS[k] ?? k),
      h('select', { id, name: k }, h('option', { value: '' }, unset), values.map((v) => h('option', { value: v, selected: current[k] === v }, valueLabel(k, v)))));
  });
  return form(rows, 'Save settings', async (settings) => {
    await api('PUT', 'settings', { settings, group });
    toast('Saved. Online computers pick this up within a minute.');
  });
}

async function settings() {
  const head = [h('h1', {}, 'Settings for your computers'), h('p', { className: 'muted' }, 'Choose what is allowed on every computer you manage. Anything left as "Not managed" stays as it is on each computer.')];
  if (!me.plan.settings) return [...head, upsell('Central settings')];
  const { settings: all, groups } = await api('GET', 'groups');
  const tokens = await api('GET', 'tokens');
  return [...head, h('div', { className: 'card' }, h('h2', {}, 'All computers'), settingsForm(all, null, 'Not managed')),
    groups.map((g) => h('details', { className: 'card' }, h('summary', {}, h('strong', {}, g.name), ' group'), h('p', { className: 'muted small' }, 'These win over the settings for all computers.'), settingsForm(g.settings, g.id, 'Same as all computers'))),
    h('div', { className: 'card' }, h('h2', {}, 'Set up many computers with a script'),
      h('p', { className: 'muted' }, 'Create a setup token, then run this as administrator on each computer after installing SAS Remote:'),
      h('p', {}, h('code', {}, 'sasremote.exe --assign --token YOUR_TOKEN')),
      tokens.map((t) => h('div', { className: 'row between' }, h('span', {}, `${t.label || 'Setup token'}, valid until ${when(t.expires_at)}`),
        h('button', { className: 'bad', onclick: act(async () => { await api('DELETE', `tokens/${t.id}`); render(); }) }, 'Delete'))),
      h('button', { onclick: act(async () => { const r = await api('POST', 'tokens', { label: `Created ${new Date().toLocaleDateString()}` }); await render(); showOnce('Your setup token', "Copy it now. You won't see it again. Anyone with it can add computers to your account.", r.token); }) }, 'Create setup token')),
  ];
}

async function team() {
  const head = [h('h1', {}, 'Team'), h('p', { className: 'muted' }, 'Add technicians, choose which computers they see, and share address books.')];
  if (!me.plan.sharing) return [...head, upsell('Working as a team')];
  const [people, { groups }, books] = await Promise.all([api('GET', 'people'), api('GET', 'groups'), api('GET', 'books')]);
  const others = people.filter((p) => !p.owner);
  const reload = async () => { await load(); };
  const small = (label, fn) => form([field(label, { name: 'name', maxLength: 60 })], 'Add', async (d) => { await fn(d); render(); });
  return [...head,
    h('div', { className: 'card' }, h('h2', {}, `People (${people.length} of ${me.plan.seats})`),
      table(['Person', 'Sees', 'Status', ''], people.map((p) => [
        h('span', {}, h('strong', {}, p.name || p.email), p.name && h('span', { className: 'muted' }, ` ${p.email}`)),
        p.owner ? 'All computers' : h('select', { 'aria-label': `What ${p.email} sees`, onchange: act((e) => api('PATCH', `people/${p.id}`, { all_devices: e.target.value === 'all' }), 'Saved') },
          h('option', { value: 'all', selected: p.all_devices }, 'All computers'), h('option', { value: 'groups', selected: !p.all_devices }, 'Only their groups')),
        p.owner ? tag('Owner') : p.disabled ? tag('Off', 'bad') : p.covered ? tag('Active', 'good') : tag('Over limit', 'bad'),
        !p.owner && h('div', { className: 'row' },
          h('button', { onclick: act(async () => { await api('PATCH', `people/${p.id}`, { disabled: !p.disabled }); render(); }) }, p.disabled ? 'Turn on' : 'Turn off'),
          h('button', { onclick: act(async () => { const r = await api('POST', `people/${p.id}/password`); showOnce('New password', `Send this to ${p.email}. They can change it after signing in.`, r.password); }) }, 'New password'),
          h('button', { className: 'bad', onclick: () => confirmThen(`Remove ${p.email}?`, 'They are signed out everywhere and lose their address book.', 'Remove person', async () => { await api('DELETE', `people/${p.id}`); await reload(); }) }, 'Remove')),
      ])),
      h('button', { className: 'main', onclick: () => ask('Add a person', form([field('Name', { name: 'name' }), field('Email', { name: 'email', type: 'email' })], 'Add person',
        async (d) => { const r = await api('POST', 'people', d); await reload(); showOnce('Person added', `Send this password to ${d.email}. They can change it after signing in.`, r.password); }, cancel())) }, 'Add person')),
    h('div', { className: 'card' }, h('h2', {}, 'Computer groups'), h('p', { className: 'muted' }, 'Put computers in groups on the Computers page, then tick who can see each group.'),
      groups.map((g) => h('div', { className: 'setting' }, h('div', {}, h('strong', {}, g.name),
        others.map((p) => h('label', { className: 'check' }, h('input', { type: 'checkbox', checked: g.people.includes(p.id), onchange: act(async (e) => {
          g.people = e.target.checked ? [...g.people, p.id] : g.people.filter((x) => x !== p.id);
          await api('PUT', `groups/${g.id}/people`, { people: g.people });
        }, 'Saved') }), p.name || p.email))),
      h('button', { className: 'bad', onclick: () => confirmThen(`Delete the group ${g.name}?`, 'Its computers stay on your account.', 'Delete group', async () => { await api('DELETE', `groups/${g.id}`); render(); }) }, 'Delete'))),
      small('New group name', (d) => api('POST', 'groups', d))),
    h('div', { className: 'card' }, h('h2', {}, 'Shared address books'), h('p', { className: 'muted' }, 'They appear in the Address Book tab of the app. You always have full access.'),
      books.map((b) => h('div', { className: 'setting' }, h('div', {}, h('strong', {}, b.name), h('span', { className: 'muted' }, ` ${b.computers} saved`),
        others.map((p) => h('div', { className: 'row' }, h('span', {}, p.name || p.email), h('select', { 'aria-label': `${p.email} in ${b.name}`, onchange: act(async (e) => {
          b.rules[p.id] = Number(e.target.value);
          await api('PUT', `books/${b.guid}/rules`, { rules: b.rules });
        }, 'Saved') }, ['No access', 'Can view', 'Can edit', 'Full control'].map((l, i) => h('option', { value: i, selected: (b.rules[p.id] ?? 0) === i }, l)))))),
      h('button', { className: 'bad', onclick: () => confirmThen(`Delete the address book ${b.name}?`, `This deletes its ${b.computers} saved computers for everyone.`, 'Delete address book', async () => { await api('DELETE', `books/${b.guid}`); render(); }) }, 'Delete'))),
      small('New address book name', (d) => api('POST', 'books', d))),
  ];
}

const TYPES = ['Remote control', 'File transfer', 'Port forwarding', 'Camera', 'Terminal'];
const AUTHS = { 1: 'Accepted by click', 2: 'One-time password', 3: 'Permanent password', 4: 'Switched sides' };
const ALARMS = { 0: 'Blocked by IP allowlist', 1: 'More than 30 wrong passwords', 2: '6 wrong passwords in a minute', 6: 'Too many tries from one network', 7: 'Too many terminal sign-in tries', 8: 'Too many terminal sign-ins at once', 9: 'Session tried something it was not allowed to do', 10: 'Blocked by ID allowlist' };
const lasted = (s) => (s < 60 ? `${s} sec` : s < 3600 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);

async function history() {
  const head = [h('h1', {}, 'Session history'), h('p', { className: 'muted' }, 'Who connected to your computers, when and how. Kept for 1 year.')];
  if (!me.plan.audit) return [...head, upsell('Session history')];
  const kinds = { sessions: 'Sessions', file: 'File transfers', alarm: 'Warnings' };
  const box = h('div', { className: 'card' });
  const inner = (d) => { try { return JSON.parse(d.info); } catch { return {}; } };
  const views = {
    sessions: [['Computer', 'From', 'What', 'Signed in with', 'Started', 'Lasted'], (r) => [
      h('strong', {}, r.device_id), r.peer_id ? `${r.peer_name || r.peer_id} (${r.peer_id})` : r.ip, r.authed_at ? TYPES[r.type] ?? 'Session' : tag('Not let in', 'bad'),
      AUTHS[r.auth] ?? '', when(r.started_at), r.ended_at ? lasted(r.ended_at - r.started_at) : tag('Still open', 'good')]],
    file: [['Computer', 'From', 'What', 'Files', 'When'], (r) => { const i = inner(r.detail); return [
      h('strong', {}, r.device_id), i.name ? `${i.name} (${r.peer_id})` : r.peer_id, r.type === 0 ? 'Sent from this computer' : 'Received by this computer',
      `${i.num ?? 0} in ${r.detail.path}`, when(r.at)]; }],
    alarm: [['Computer', 'What happened', 'From', 'When'], (r) => { const i = inner(r.detail); return [h('strong', {}, r.device_id), ALARMS[r.type] ?? 'Warning', [i.name, i.id, i.ip].filter(Boolean).join(', '), when(r.at)]; }],
  };
  async function show(kind, rows = []) {
    const more = await api('GET', `history?kind=${kind}${rows.length ? `&before=${rows.at(-1).seq}` : ''}`);
    rows = [...rows, ...more];
    const [heads, map] = views[kind];
    box.replaceChildren(...[h('div', { className: 'row' }, Object.entries(kinds).map(([k, l]) => h('button', { className: k === kind ? 'main' : '', 'aria-pressed': String(k === kind), onclick: act(() => show(k)) }, l))),
      rows.length ? table(heads, rows.map(map)) : h('p', { className: 'muted' }, h('br'), 'Nothing here yet.'),
      more.length === 100 && h('button', { onclick: act(() => show(kind, rows)) }, 'Show older')].filter(Boolean));
  }
  await show('sessions');
  return [...head, box];
}

const PLAN_TEXT = {
  free: 'For helping friends, family and small offices.', pro: 'Session history, central settings and a full address book.',
  team: 'Everything in Pro, plus people, groups and shared address books.', msp: 'Everything in Team, plus an app with your own name and logo.',
};
async function plan() {
  const p = me.plan;
  return [h('h1', {}, `You're on the ${p.name} plan`),
    h('p', { className: 'muted' }, `${p.devices ? `Up to ${p.devices} computers` : 'No computer limit (fair use)'}, ${p.seats} ${p.seats === 1 ? 'person' : 'people'}. Live sessions are unlimited on every plan.`),
    p.status === 'past_due' && h('p', { className: 'notice' }, "Your last payment didn't go through. Update your card to keep this plan."),
    me.portal && h('a', { className: 'btn main', href: me.portal }, 'Manage billing'),
    me.owner && Object.entries(config.plans).filter(([k]) => k !== 'free' && k !== p.id).map(([k, x]) => h('div', { className: 'card row between' },
      h('div', {}, h('h2', {}, x.name), h('p', { className: 'muted' }, `${PLAN_TEXT[k]} ${x.devices ? `Up to ${x.devices} computers.` : 'No computer limit (fair use).'}`)),
      p.source === 'stripe' ? null : me.upgrade[k] ? h('a', { className: 'btn main', href: me.upgrade[k] }, `Choose ${x.name}`) : tag('Opening soon')))];
}

async function account() {
  const pass = (title, label, fn) => ask(title, form([field('Your password', { name: 'password', type: 'password', autocomplete: 'current-password' })], label, async (d) => { await fn(d); dialog.close(); }, cancel()));
  async function setup2fa() {
    const { secret, url } = await api('POST', '2fa/setup');
    ask('Turn on two-step sign-in', h('p', {}, 'Add this key to an authenticator app such as Google Authenticator:'), h('p', {}, h('code', {}, secret)),
      h('p', { className: 'small' }, h('a', { href: url }, 'On your phone? Open it in your authenticator app')),
      form([field('6-digit code from the app', { name: 'code', inputMode: 'numeric', autocomplete: 'one-time-code', maxLength: 6 })], 'Turn on', async (d) => { await api('POST', '2fa/enable', d); dialog.close(); await load(); toast('Two-step sign-in is on'); }, cancel()));
  }
  return [h('h1', {}, 'Account'), h('p', { className: 'muted' }, me.email),
    h('div', { className: 'card' }, h('h2', {}, 'Two-step sign-in (2FA)'), h('p', { className: 'muted' }, 'Asks for a code from your phone when you sign in, so a stolen password is not enough.'),
      me.two_factor ? h('div', { className: 'row' }, tag('On', 'good'), h('button', { onclick: () => pass('Turn off two-step sign-in?', 'Turn off', async (d) => { await api('POST', '2fa/disable', d); await load(); }) }, 'Turn off'))
        : h('button', { className: 'main', onclick: act(setup2fa) }, 'Turn on')),
    h('div', { className: 'card' }, h('h2', {}, 'Change password'), form([field('Current password', { name: 'current', type: 'password', autocomplete: 'current-password' }),
      field('New password (10 characters or more)', { name: 'password', type: 'password', minLength: 10, autocomplete: 'new-password' })], 'Save password',
    async (d) => { await api('POST', 'password', d); toast('Password saved. Your other devices are signed out.'); render(); })),
    me.owner && h('div', { className: 'card' }, h('h2', {}, 'Delete account'), h('p', { className: 'muted' }, 'Deletes your computers, address books, history and team for good.'),
      h('button', { className: 'bad', onclick: () => pass('Delete your account for good?', 'Delete account', async (d) => { await api('DELETE', 'account', d); me = null; signIn(); toast('Your account is deleted'); }) }, 'Delete account')),
  ];
}

let search = '';
async function customers() {
  const { orgs, unmatched } = await api('GET', `admin/orgs?q=${encodeURIComponent(search)}`);
  const edit = (o) => {
    const id = `f${++fieldId}`;
    ask(o.email, form([h('label', { htmlFor: id }, 'Plan'), h('select', { id, name: 'plan' }, h('option', { value: '' }, 'What they pay for'),
      Object.entries(config.plans).map(([k, p]) => h('option', { value: k, selected: o.source === 'manual' && o.plan === k }, `${p.name} (set by hand)`))),
    field('People (Team and MSP)', { name: 'seats', type: 'number', min: 1, value: o.seats })], 'Save', async (d) => { await api('PATCH', `admin/orgs/${o.id}`, { ...d, seats: Number(d.seats) }); dialog.close(); render(); }, cancel()));
  };
  return [h('h1', {}, 'Customers'),
    unmatched.length > 0 && h('div', { className: 'card' }, h('h2', {}, 'Payments without an account'), h('p', { className: 'muted' }, 'These people paid before signing in. Type the email of their SAS Remote account to link it.'),
      unmatched.map((s) => h('div', {}, `${s.email || s.id}: ${s.plan ?? 'unknown plan'} (${s.status ?? 'waiting'})`, form([field('Account email', { name: 'email', type: 'email', value: s.email ?? '' })], 'Link',
        async (d) => { await api('POST', `admin/subscriptions/${encodeURIComponent(s.id)}`, d); render(); })))),
    form([field('Find by email', { name: 'q', value: search, required: false })], 'Search', async (d) => { search = d.q; await render(); }),
    h('div', { className: 'card' }, orgs.length ? table(['Customer', 'Plan', 'Computers', 'Joined', ''], orgs.map((o) => [
      h('strong', {}, o.email), h('span', {}, tag(config.plans[o.plan].name, o.plan === 'free' ? '' : 'good'), o.disabled && tag('Off', 'bad')), String(o.devices), when(o.created_at),
      h('div', { className: 'row' }, h('button', { onclick: () => edit(o) }, 'Change plan'),
        h('button', { onclick: () => confirmThen(`New password for ${o.email}?`, 'Their old password stops working and they are signed out everywhere.', 'Create new password', async () => { const r = await api('POST', `admin/orgs/${o.id}/password`); showOnce('New password', `Send this to ${o.email}.`, r.password); return 'keep open'; }) }, 'New password'),
        h('button', { className: 'bad', onclick: () => (o.disabled ? act(async () => { await api('PATCH', `admin/orgs/${o.id}`, { disabled: false }); render(); })() : confirmThen(`Turn off ${o.email}?`, 'Nobody on this account can sign in or reach its computers unattended until you turn it back on.', 'Turn off account', async () => { await api('PATCH', `admin/orgs/${o.id}`, { disabled: true }); render(); })) }, o.disabled ? 'Turn on' : 'Turn off')),
    ])) : h('p', { className: 'muted' }, 'No customers match.'))];
}

// ---- shell ----
const pages = () => ({
  computers: ['Computers', computers],
  ...(me.owner ? { team: ['Team', team], settings: ['Settings', settings], history: ['History', history], plan: ['Plan', plan] } : {}),
  account: ['Account', account],
  ...(me.admin ? { customers: ['Customers', customers] } : {}),
});

let turn = 0;
async function render() {
  if (!me) return;
  const mine = ++turn;
  const all = pages();
  const key = Object.hasOwn(all, location.hash.slice(1)) ? location.hash.slice(1) : 'computers';
  const main = h('main', {}, h('p', { className: 'wait' }, 'Loading…'));
  if (!app.querySelector('header')) app.replaceChildren(h('header'), main);
  app.querySelector('header').replaceChildren(
    h('div', { className: 'bar' }, h('strong', {}, 'SAS Remote'), h('button', { className: 'plain', onclick: act(async () => { await api('POST', 'logout'); me = null; signIn(); }) }, 'Sign out')),
    h('nav', { 'aria-label': 'Main' }, Object.entries(all).map(([k, [label]]) => h('a', { href: `#${k}`, 'aria-current': k === key ? 'page' : null }, label))));
  try {
    const content = await all[key][1]();
    if (mine === turn && me) app.querySelector('main').replaceChildren(...content.flat(9).filter(Boolean));
  } catch (e) {
    if (mine === turn && me) app.querySelector('main').replaceChildren(h('p', { className: 'error' }, e.message), h('button', { onclick: render }, 'Try again'));
  }
}

async function load() {
  me = await api('GET', 'me');
  await render();
}

async function boot() {
  try {
    config = await api('GET', 'config');
  } catch (e) {
    app.replaceChildren(h('p', { className: 'wait' }, e.message));
    return;
  }
  if (location.hash.startsWith('#reset=')) return resetWith(location.hash.slice(7));
  try {
    await load();
  } catch {
    if (location.hash === '#signup' && config.signups) signUp();
    else signIn();
  }
}

addEventListener('hashchange', render);
boot();

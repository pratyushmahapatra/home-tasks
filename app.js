// home-tasks: zero-dependency Node server (same pattern as the worldcup app)
// API + static PWA + JSON file store. Plain Node.js (18+), no npm install.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const SEC = require('./sec.js');
process.on('unhandledRejection', e => console.error('[unhandledRejection] ' + (e && e.stack || e)));

const PORT = process.env.PORT || 8080;
const HOST = process.env.BIND_HOST || '127.0.0.1';   // loopback by default; put a TLS reverse proxy in front (see README)
const BASE = process.env.BASE_PATH || ''; // e.g. '/tasks' behind a reverse proxy
const DATA_DIR = path.join(__dirname, 'data');
const STORE = path.join(DATA_DIR, 'store.json');
const PUB = path.join(__dirname, 'public');

// This app is built for a two-person household. Customize the two people via env vars
// (or just edit profiles directly in data/store.json after first boot).
const DEFAULT_PROFILES = [
  { id: 'person1', name: process.env.PERSON1_NAME || 'Person 1', emoji: process.env.PERSON1_EMOJI || '🙂' },
  { id: 'person2', name: process.env.PERSON2_NAME || 'Person 2', emoji: process.env.PERSON2_EMOJI || '😀' }
];
const PROFILE_IDS = DEFAULT_PROFILES.map(p => p.id);

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
if (!fs.existsSync(STORE)) {
  SEC.writeAtomic(STORE, JSON.stringify({
    profiles: DEFAULT_PROFILES,
    tasks: [],
    seq: 1
  }, null, 2));
}

function load() { const db = JSON.parse(fs.readFileSync(STORE, 'utf8')); if (!db.shopping) db.shopping = []; if (!db.wishlist) db.wishlist = []; if (!db.notes) db.notes = []; return db; }
function save(db) {
  SEC.writeAtomic(STORE, JSON.stringify(db, null, 2));   // temp file + rename, mode 0600, one rolling .prev copy
}

// --- auth -----------------------------------------------------------------
// Shared household password (env HT_PASSWORD, plain or a `node sec.js hash` string). Login is throttled per client; each login gets a random
// session token (only its hash is stored server-side) in an HttpOnly cookie that expires after 30 idle days.
const PASSWORD = process.env.HT_PASSWORD || '';
if (!PASSWORD || /change-?me/i.test(PASSWORD)) { console.error('FATAL: set HT_PASSWORD to a real secret — refusing to start without credentials'); process.exit(1); }
const AUTH = SEC.createAuth({ file: path.join(DATA_DIR, 'sessions.json'), cookie: 'ht_auth', base: BASE || '/', password: PASSWORD, secure: process.env.HT_COOKIE_INSECURE !== '1' });
const authed = req => AUTH.authed(req);

// --- recurrence -----------------------------------------------------------
// a real calendar date as YYYY-MM-DD (rejects 2026-13-45 and the like)
function validDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s));
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}
// task.repeat = { unit: 'day'|'week'|'month'|'year', n: number } or null
function rollForward(dueStr, repeat) {
  const d = new Date(dueStr + 'T00:00:00');
  if (isNaN(d)) return dueStr;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  let guard = 0;
  do {
    if (++guard > 20000) break;   // can never spin forever, whatever is in the store
    if (repeat.unit === 'day') d.setDate(d.getDate() + repeat.n);
    else if (repeat.unit === 'week') d.setDate(d.getDate() + 7 * repeat.n);
    else if (repeat.unit === 'month') d.setMonth(d.getMonth() + repeat.n);
    else if (repeat.unit === 'year') d.setFullYear(d.getFullYear() + repeat.n);
  } while (d <= today); // skip past missed cycles so a stale chore lands in the future
  try { const out = d.toISOString().slice(0, 10); return /^\d{4}-\d{2}-\d{2}$/.test(out) ? out : dueStr; } catch (e) { return dueStr; }
}

// surface date: renewals appear leadDays before due; chores/todos on due date
function surfaceDate(t) {
  if (!t.leadDays) return t.due;
  const d = new Date(t.due + 'T00:00:00');
  if (isNaN(d)) return t.due;
  d.setDate(d.getDate() - t.leadDays);
  return d.toISOString().slice(0, 10);
}

// --- api ------------------------------------------------------------------
const routes = {
  'POST /api/login': async (req, res, body) => {
    const r = await AUTH.login(req, body.password);
    res.writeHead(r.status, Object.assign({ 'Content-Type': 'application/json' }, SEC.SECURITY_HEADERS, r.headers || {}));
    res.end(JSON.stringify(r.body));
  },
  'POST /api/logout': (req, res) => {
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, SEC.SECURITY_HEADERS, AUTH.logout(req)));
    res.end(JSON.stringify({ ok: true }));
  },
  'GET /api/state': (req, res) => {
    const db = load();
    json(res, 200, { profiles: db.profiles, tasks: db.tasks.map(t => ({ ...t, surfaces: surfaceDate(t) })), shopping: db.shopping, wishlist: db.wishlist, notes: db.notes });
  },
  'POST /api/tasks': (req, res, body) => {
    const db = load();
    const t = {
      id: db.seq++,
      title: String(body.title || '').slice(0, 200),
      type: ['chore', 'renewal', 'todo'].includes(body.type) ? body.type : 'todo',
      assignee: [...PROFILE_IDS, 'both'].includes(body.assignee) ? body.assignee : 'both',
      due: validDate(body.due) ? String(body.due) : new Date().toISOString().slice(0, 10),
      repeat: body.repeat && ['day', 'week', 'month', 'year'].includes(body.repeat.unit) && Number.isInteger(body.repeat.n) && body.repeat.n > 0 ? { unit: body.repeat.unit, n: Math.min(body.repeat.n, 60) } : null,
      leadDays: Math.max(0, Math.min(Number(body.leadDays) || 0, 365)),
      history: []
    };
    if (!t.title) return json(res, 400, { error: 'title required' });
    db.tasks.push(t); save(db); json(res, 201, t);
  },
  'POST /api/tasks/:id/complete': (req, res, body, id) => {
    const db = load();
    const t = db.tasks.find(x => x.id === Number(id));
    if (!t) return json(res, 404, { error: 'not found' });
    t.history.push({ hid: db.seq++, by: PROFILE_IDS.includes(body.by) ? body.by : 'unknown', at: new Date().toISOString(), wasDue: t.due });
    if (t.repeat) t.due = rollForward(t.due, t.repeat);
    else t.done = true;
    save(db); json(res, 200, t);
  },
  // undo only pops the LAST history entry, so due-date rollback stays consistent — an older
  // entry can't be undone without invalidating every rollForward that happened after it
  'POST /api/tasks/:id/undo': (req, res, body, id) => {
    const db = load();
    const t = db.tasks.find(x => x.id === Number(id));
    if (!t) return json(res, 404, { error: 'not found' });
    const h = t.history.pop();
    if (!h) return json(res, 400, { error: 'nothing to undo' });
    if (t.repeat) t.due = h.wasDue;
    else t.done = false;
    save(db); json(res, 200, t);
  },
  'POST /api/tasks/:id/delete': (req, res, body, id) => {
    const db = load();
    const i = db.tasks.findIndex(x => x.id === Number(id));
    if (i === -1) return json(res, 404, { error: 'not found' });
    db.tasks.splice(i, 1); save(db); json(res, 200, { ok: true });
  },
  // shopping list: lightweight quick-add, grouped by store on the client
  'POST /api/shopping': (req, res, body) => {
    const db = load();
    const item = String(body.item || '').trim().slice(0, 120);
    if (!item) return json(res, 400, { error: 'item required' });
    const s = {
      id: db.seq++, item,
      store: String(body.store || 'Other').trim().slice(0, 40) || 'Other',
      by: PROFILE_IDS.includes(body.by) ? body.by : 'unknown', done: false, at: new Date().toISOString()
    };
    db.shopping.push(s); save(db); json(res, 201, s);
  },
  'POST /api/shopping/:id/toggle': (req, res, body, id) => {
    const db = load();
    const s = db.shopping.find(x => x.id === Number(id));
    if (!s) return json(res, 404, { error: 'not found' });
    s.done = !s.done; save(db); json(res, 200, s);
  },
  'POST /api/shopping/:id/delete': (req, res, body, id) => {
    const db = load();
    const i = db.shopping.findIndex(x => x.id === Number(id));
    if (i === -1) return json(res, 404, { error: 'not found' });
    db.shopping.splice(i, 1); save(db); json(res, 200, { ok: true });
  },
  // remove all checked-off ("got it") items, optionally only for one store
  'POST /api/shopping/clear': (req, res, body) => {
    const db = load();
    const store = body.store ? String(body.store) : null;
    const before = db.shopping.length;
    db.shopping = db.shopping.filter(s => !(s.done && (!store || s.store === store)));
    save(db); json(res, 200, { removed: before - db.shopping.length });
  },
  // wishlist: shared "want to buy" list with a price tag, optionally attributed to a person
  'POST /api/wishlist': (req, res, body) => {
    const db = load();
    const item = String(body.item || '').trim().slice(0, 120);
    if (!item) return json(res, 400, { error: 'item required' });
    const cost = Math.min(1e9, Math.max(0, Number(body.cost) || 0));
    const w = {
      id: db.seq++, item, cost,
      link: String(body.link || '').trim().slice(0, 300) || null,
      forWho: [...PROFILE_IDS, 'both'].includes(body.forWho) ? body.forWho : 'both',
      by: PROFILE_IDS.includes(body.by) ? body.by : 'unknown', done: false, at: new Date().toISOString()
    };
    db.wishlist.push(w); save(db); json(res, 201, w);
  },
  'POST /api/wishlist/:id/toggle': (req, res, body, id) => {
    const db = load();
    const w = db.wishlist.find(x => x.id === Number(id));
    if (!w) return json(res, 404, { error: 'not found' });
    w.done = !w.done; save(db); json(res, 200, w);
  },
  'POST /api/wishlist/:id/delete': (req, res, body, id) => {
    const db = load();
    const i = db.wishlist.findIndex(x => x.id === Number(id));
    if (i === -1) return json(res, 404, { error: 'not found' });
    db.wishlist.splice(i, 1); save(db); json(res, 200, { ok: true });
  },
  // correct who actually gets credit for a completion — separate from undo since it doesn't
  // touch due dates, so any past entry can be edited, not just the latest
  // notes: free-form shared notes (not tasks). Anyone can edit/delete; we record who last edited.
  'POST /api/notes': (req, res, body) => {
    const db = load();
    const text = String(body.text || '').trim().slice(0, 5000);
    if (!text) return json(res, 400, { error: 'text required' });
    const n = { id: db.seq++, text, by: PROFILE_IDS.includes(body.by) ? body.by : 'unknown', at: new Date().toISOString() };
    db.notes.push(n); save(db); json(res, 201, n);
  },
  'POST /api/notes/:id/edit': (req, res, body, id) => {
    const db = load();
    const n = db.notes.find(x => x.id === Number(id));
    if (!n) return json(res, 404, { error: 'not found' });
    const text = String(body.text || '').trim().slice(0, 5000);
    if (!text) return json(res, 400, { error: 'text required' });
    n.text = text; n.editedBy = PROFILE_IDS.includes(body.by) ? body.by : 'unknown'; n.editedAt = new Date().toISOString();
    save(db); json(res, 200, n);
  },
  'POST /api/notes/:id/delete': (req, res, body, id) => {
    const db = load();
    const i = db.notes.findIndex(x => x.id === Number(id));
    if (i === -1) return json(res, 404, { error: 'not found' });
    db.notes.splice(i, 1); save(db); json(res, 200, { ok: true });
  },
  'POST /api/tasks/:id/history/:hid/by': (req, res, body, id, hid) => {
    const db = load();
    const t = db.tasks.find(x => x.id === Number(id));
    if (!t) return json(res, 404, { error: 'not found' });
    const h = t.history.find(x => x.hid === Number(hid));
    if (!h) return json(res, 404, { error: 'not found' });
    if (!PROFILE_IDS.includes(body.by)) return json(res, 400, { error: 'bad by' });
    h.by = body.by; save(db); json(res, 200, h);
  },
  // for the morning-digest agent: what's due/surfaced today or overdue, per person
  'GET /api/digest': (req, res) => {
    const db = load();
    const today = new Date().toISOString().slice(0, 10);
    const due = db.tasks.filter(t => !t.done && surfaceDate(t) <= today);
    json(res, 200, {
      date: today,
      [PROFILE_IDS[0]]: due.filter(t => t.assignee !== PROFILE_IDS[1]),
      [PROFILE_IDS[1]]: due.filter(t => t.assignee !== PROFILE_IDS[0])
    });
  }
};

function json(res, code, obj) {
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json' }, SEC.SECURITY_HEADERS));
  res.end(JSON.stringify(obj));
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

http.createServer((req, res) => {
  let url = req.url.split('?')[0];
  if (BASE && url === BASE) { // /tasks -> /tasks/ so relative asset URLs resolve
    res.writeHead(301, { Location: BASE + '/' });
    return res.end();
  }
  if (BASE && url.startsWith(BASE)) url = url.slice(BASE.length) || '/';

  // api with one :id param pattern (tasks + shopping), plus the one nested history/:hid route
  const m = url.match(/^\/api\/(tasks|shopping|wishlist|notes)\/(\d+)\/(complete|undo|toggle|delete|edit)$/);
  const mh = !m && url.match(/^\/api\/tasks\/(\d+)\/history\/(\d+)\/by$/);
  const key = m ? `${req.method} /api/${m[1]}/:id/${m[3]}` : mh ? `${req.method} /api/tasks/:id/history/:hid/by` : `${req.method} ${url}`;
  const ids = m ? [m[2]] : mh ? [mh[1], mh[2]] : [];
  if (routes[key]) {
    if (key !== 'POST /api/login' && !authed(req)) return json(res, 401, { error: 'auth required' });
    let raw = ''; const cap = key === 'POST /api/login' ? 4096 : 1e6;   // login is reachable without a session: small cap
    req.on('data', c => { raw += c; if (raw.length > cap) req.destroy(); });
    req.on('end', () => {
      let body = {};
      try { body = raw ? SEC.parseBody(raw) : {}; } catch { return json(res, 400, { error: 'bad json' }); }
      if (!body || typeof body !== 'object') body = {};
      Promise.resolve().then(() => routes[key](req, res, body, ...ids))
        .catch(e => { console.error(e); try { json(res, 500, { error: 'server error' }); } catch (x) { } });
    });
    return;
  }

  // static
  let file = url === '/' ? '/index.html' : url;
  const fp = path.join(PUB, path.normalize(file).replace(/^([.][.][\/\\])+/, ''));
  if (!fp.startsWith(PUB)) { res.writeHead(403); return res.end(); }
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, Object.assign({ 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' }, SEC.SECURITY_HEADERS));
    res.end(data);
  });
}).listen(PORT, HOST, () => console.log(`home-tasks listening on ${HOST}:${PORT} base='${BASE}'`));

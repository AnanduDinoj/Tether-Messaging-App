// Tether: no dependencies. Needs Node 24+.
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const crypto = require('node:crypto'), { promisify } = require('node:util');
const { pipeline } = require('node:stream/promises'), { Transform } = require('node:stream');
const { DatabaseSync } = require('node:sqlite');
const scrypt = promisify(crypto.scrypt);
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data'), FILES = path.join(DATA, 'files');
const MAX = 25 * 1024 * 1024, SECURE = process.env.SECURE === '1';
const TYPES = ['image/jpeg','image/png','image/gif','image/webp','video/mp4','video/webm','video/quicktime'];
fs.mkdirSync(FILES, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'tether.db'));
db.exec(`CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE, salt BLOB, hash BLOB);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user INTEGER, expires INTEGER);
CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, root TEXT, sender INTEGER, recipient INTEGER, text TEXT,
 file TEXT, mime TEXT, fwd INTEGER, life INTEGER, created INTEGER, expires INTEGER, origin TEXT);
CREATE TABLE IF NOT EXISTS reads(user INTEGER, other INTEGER, at INTEGER, PRIMARY KEY(user, other));`);
const one = (q, ...a) => db.prepare(q).get(...a), all = (q, ...a) => db.prepare(q).all(...a), run = (q, ...a) => db.prepare(q).run(...a);
const rand = () => crypto.randomBytes(24).toString('hex');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const fail = (status, message) => Object.assign(new Error(message), { status });
const alive = m => m && (!m.expires || m.expires > Date.now());

function remove(rows) {
  for (const m of rows) {
    run('DELETE FROM messages WHERE id=?', m.id);
    if (m.file && !one('SELECT 1 FROM messages WHERE file=?', m.file)) fs.rm(path.join(FILES, m.file), { force: true }, () => {});
  }
}
setInterval(() => {
  remove(all('SELECT * FROM messages WHERE expires>0 AND expires<=?', Date.now()));
  run('DELETE FROM sessions WHERE expires<=?', Date.now());
}, 2000);

const tries = new Map();
setInterval(() => tries.clear(), 15 * 60 * 1000);

async function body(req) {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 4096) throw fail(413, 'Request too large'); }
  try { return JSON.parse(s || '{}') || {}; } catch { throw fail(400, 'Bad request'); }
}
const cookie = (token, age) => `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${SECURE ? '; Secure' : ''}`;
function userId(to, me) {
  const u = one('SELECT id FROM users WHERE id=?', Number(to) || 0);
  if (!u || u.id === me) throw fail(400, 'Choose a recipient');
  return u.id;
}
const insert = m => run('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', m.id, m.root, m.sender, m.recipient, m.text,
  m.file, m.mime, m.fwd, m.life, m.created, m.expires, m.origin);

async function handle(req, res) {
  const url = new URL(req.url, 'http://x'), p = url.pathname, method = req.method;
  const json = (data, headers = {}) => { res.writeHead(200, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(data)); };
  const statics = { '/': ['index.html','text/html'], '/app.js': ['app.js','text/javascript'], '/style.css': ['style.css','text/css'] };
  if (method === 'GET' && statics[p]) {
    res.writeHead(200, { 'content-type': statics[p][1] + '; charset=utf-8' });
    return res.end(fs.readFileSync(path.join(__dirname, 'public', statics[p][0])));
  }
  // Custom header blocks cross-site requests.
  if (method !== 'GET' && req.headers['x-tether'] !== '1') throw fail(403, 'Forbidden');

  if (method === 'POST' && (p === '/api/register' || p === '/api/login')) {
    const { name, password } = await body(req);
    const signup = p === '/api/register';
    const key = req.socket.remoteAddress + (signup ? '' : '|' + String(name).toLowerCase());
    const n = tries.get(key) || 0;
    if (n >= (signup ? 100 : 10)) throw fail(429, 'Too many attempts. Try again in 15 minutes.');
    tries.set(key, n + 1);
    if (!/^[a-z0-9_]{3,20}$/i.test(name) || typeof password !== 'string' || password.length < 8)
      throw fail(400, 'Use a 3–20 character username and a password of 8 or more characters');
    let u = one('SELECT * FROM users WHERE name=?', name);
    if (p === '/api/register') {
      const salt = crypto.randomBytes(16), hash = await scrypt(password, salt, 64);
      try { u = { id: run('INSERT INTO users(name,salt,hash) VALUES(?,?,?)', name, salt, hash).lastInsertRowid }; }
      catch { throw fail(409, 'That username is taken'); }
    } else if (!u || !crypto.timingSafeEqual(await scrypt(password, u.salt, 64), u.hash)) throw fail(401, 'Wrong username or password');
    if (!signup) tries.delete(key);
    const token = rand();
    run('INSERT INTO sessions VALUES(?,?,?)', sha(token), u.id, Date.now() + 7 * 864e5);
    return json({}, { 'set-cookie': cookie(token, 604800) });
  }

  const token = /(?:^|; )sid=([a-f0-9]+)/.exec(req.headers.cookie || '')?.[1];
  const me = token && one('SELECT u.id,u.name FROM sessions s JOIN users u ON u.id=s.user WHERE s.token=? AND s.expires>?', sha(token), Date.now());
  if (!me) throw fail(401, 'Sign in first');

  if (method === 'POST' && p === '/api/logout') {
    run('DELETE FROM sessions WHERE token=?', sha(token));
    return json({}, { 'set-cookie': cookie('', 0) });
  }
  if (method === 'GET' && p === '/api/users') return json({ me, users: all(`SELECT u.id, u.name, (SELECT COUNT(*) FROM messages m WHERE m.sender=u.id AND m.recipient=?
    AND (m.expires=0 OR m.expires>?) AND m.created>COALESCE((SELECT at FROM reads WHERE user=? AND other=u.id),0)) AS unread
    FROM users u WHERE u.id<>? ORDER BY u.name`, me.id, Date.now(), me.id, me.id) });

  if (method === 'GET' && p === '/api/messages') {
    const other = Number(url.searchParams.get('with')) || 0;
    const rows = all('SELECT * FROM messages WHERE (sender=? AND recipient=?) OR (sender=? AND recipient=?) ORDER BY created', me.id, other, other, me.id);
    run('INSERT OR REPLACE INTO reads VALUES(?,?,?)', me.id, other, Date.now());
    return json({ now: Date.now(), messages: rows.filter(alive).map(m => {
      const mine = m.sender === me.id, locked = !mine && m.life > 0 && !m.expires;
      return { id: m.id, mine, locked, text: locked ? '' : m.text, mime: m.mime, fwd: !!m.fwd, life: m.life, expires: m.expires, origin: m.origin };
    }) });
  }

  if (method === 'POST' && p === '/api/send') {
    let meta;
    try { meta = JSON.parse(decodeURIComponent(req.headers['x-meta'])); } catch { throw fail(400, 'Bad request'); }
    const recipient = userId(meta.to, me.id), text = String(meta.text || '').slice(0, 4000);
    const life = [0,30,300,3600,86400,604800].includes(meta.life) ? meta.life : 0;
    let file = null, mime = null;
    if (meta.hasFile) {
      mime = req.headers['content-type'];
      if (!TYPES.includes(mime)) throw fail(415, 'That file type is not supported');
      file = rand();
      let size = 0;
      const limit = new Transform({ transform(c, _, done) { size += c.length; done(size > MAX ? fail(413, 'Files must be under 25 MB') : null, c); } });
      try { await pipeline(req, limit, fs.createWriteStream(path.join(FILES, file))); }
      catch (e) { fs.rmSync(path.join(FILES, file), { force: true }); throw e; }
    } else if (!text) throw fail(400, 'Write a message or pick a file');
    const id = rand(), now = Date.now();
    insert({ id, root: id, sender: me.id, recipient, text, file, mime, fwd: meta.fwd ? 1 : 0, life, created: now,
      expires: life && meta.start === 'send' ? now + life * 1000 : 0, origin: null });
    return json({});
  }

  const [, action, id] = /^\/(api\/open|api\/forward|api\/delete|media)\/([a-f0-9]+)$/.exec(p) || [];
  const m = id && one('SELECT * FROM messages WHERE id=?', id);
  if (!alive(m) || (m.sender !== me.id && m.recipient !== me.id)) throw fail(404, 'Not available');
  const locked = m.recipient === me.id && m.life > 0 && !m.expires;

  if (method === 'POST' && action === 'api/open' && m.recipient === me.id) {
    if (locked) run('UPDATE messages SET expires=? WHERE id=?', Date.now() + m.life * 1000, id);
    return json({});
  }
  if (method === 'POST' && action === 'api/forward') {
    if (m.recipient !== me.id || !m.fwd || locked) throw fail(403, 'This message cannot be forwarded');
    const recipient = userId((await body(req)).to, me.id);
    if (!alive(one('SELECT * FROM messages WHERE id=?', id))) throw fail(404, 'Not available');
    const origin = m.origin || one('SELECT name FROM users WHERE id=?', m.sender).name;
    insert({ ...m, id: rand(), sender: me.id, recipient, created: Date.now(), origin });
    return json({});
  }
  if (method === 'POST' && action === 'api/delete') {
    if (m.sender !== me.id) throw fail(403, 'Only the sender can delete this');
    // Deleting an original also removes every forwarded copy.
    remove(m.root === m.id ? all('SELECT * FROM messages WHERE root=?', m.id) : [m]);
    return json({});
  }
  if (method === 'GET' && action === 'media' && m.file && !locked) {
    const full = path.join(FILES, m.file), size = fs.statSync(full).size;
    const r = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const start = r ? Number(r[1]) : 0, end = r && r[2] ? Math.min(Number(r[2]), size - 1) : size - 1;
    if (start > end) throw fail(416, 'Bad range');
    res.writeHead(r ? 206 : 200, { 'content-type': m.mime, 'content-length': end - start + 1, 'accept-ranges': 'bytes',
      ...(r && { 'content-range': `bytes ${start}-${end}/${size}` }) });
    return pipeline(fs.createReadStream(full, { start, end }), res);
  }
  throw fail(404, 'Not found');
}

http.createServer((req, res) => {
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('content-security-policy', "default-src 'self'; frame-ancestors 'none'");
  handle(req, res).catch(e => {
    if (res.headersSent) return res.destroy();
    if (!e.status) console.error(e);
    res.writeHead(e.status || 500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: e.status ? e.message : 'Something went wrong' }));
  });
}).listen(process.env.PORT || 3000, () => console.log('Tether running on http://localhost:' + (process.env.PORT || 3000)));

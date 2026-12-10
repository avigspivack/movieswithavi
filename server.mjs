// Movies with Avi — static server + featherweight analytics
import fs from 'node:fs';
import express from 'express';
import Database from 'better-sqlite3';
import { createHash, timingSafeEqual } from 'node:crypto';
import path from 'node:path';

const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || './analytics.db'; // on Railway set DB_PATH=/data/analytics.db (volume)
// Trim the stored key: a trailing newline/space pasted into the host's env var
// would otherwise never match the (already-trimmed) key typed in the admin UI.
const ADMIN_KEY_RAW = process.env.ADMIN_KEY || '';
const ADMIN_KEY = ADMIN_KEY_RAW.trim();

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS pageviews (
  id INTEGER PRIMARY KEY, day TEXT NOT NULL, path TEXT NOT NULL, visitor TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reactions (
  slug TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS searches (
  id INTEGER PRIMARY KEY, day TEXT NOT NULL, term TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS subscribers (
  email TEXT PRIMARY KEY,
  name  TEXT,
  source TEXT,           -- where they signed up: 'review' | 'homepage'
  day   TEXT NOT NULL,
  ts    INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS pv_day ON pageviews(day);
CREATE INDEX IF NOT EXISTS pv_path ON pageviews(path);
CREATE INDEX IF NOT EXISTS s_term ON searches(term);
`);

const app = express();

// Admin auth. The key travels in an x-admin-key header (or a JSON body field),
// never the query string, so it stays out of Railway's request logs and browser
// history. Compared in constant time so it cannot be probed by response timing,
// and repeated wrong guesses from one address are locked out for a while.
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS = 10;
const adminFails = new Map(); // ip -> { n, since }

// The last x-forwarded-for entry is the one Railway's proxy added. Earlier
// entries come from the client and could be faked to dodge the lockout.
function clientIp(req) {
  const hops = String(req.headers['x-forwarded-for'] || '').split(',').map(h => h.trim()).filter(Boolean);
  return hops.length ? hops[hops.length - 1] : (req.socket.remoteAddress || '');
}

function keyMatches(supplied) {
  if (!ADMIN_KEY || typeof supplied !== 'string') return false;
  const a = Buffer.from(supplied.trim());
  const b = Buffer.from(ADMIN_KEY);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Returns true when the request carries the admin key. Otherwise sends the
// 401 (or 429 when locked out) itself, using `wrongMsg` as the error text.
function requireAdmin(req, res, wrongMsg = 'unauthorized') {
  const ip = clientIp(req);
  const now = Date.now();
  const f = adminFails.get(ip);
  if (f && now - f.since > FAIL_WINDOW_MS) adminFails.delete(ip);
  const fails = adminFails.get(ip);
  if (fails && fails.n >= MAX_FAILS) {
    res.status(429).json({ error: 'Too many wrong keys. Try again in 15 minutes.' });
    return false;
  }
  if (keyMatches(req.headers['x-admin-key'] ?? req.body?.key)) {
    adminFails.delete(ip);
    return true;
  }
  if (fails) fails.n++; else adminFails.set(ip, { n: 1, since: now });
  res.status(401).json({ error: wrongMsg });
  return false;
}
// Keep a tight body limit everywhere EXCEPT /api/publish, which carries poster images.
const smallJson = express.json({ limit: '2kb' });
app.use((req, res, next) => {
  if (req.path === '/api/publish') return next();   // handled by its own 12mb parser below
  smallJson(req, res, next);
});
const GH_TOKEN = process.env.GITHUB_TOKEN || '';
const GH_REPO = process.env.GITHUB_REPO || '';
const GH_BRANCH = process.env.GITHUB_BRANCH || 'main';

// Commit one file to the repo via the GitHub Contents API.
// Updates the file if it already exists (re-publish = fix a typo).
async function ghPut(path, base64Content, message) {
  const url = `https://api.github.com/repos/${GH_REPO}/contents/${path}`;
  const headers = {
    Authorization: `Bearer ${GH_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };
  // If the file exists we need its sha to overwrite it
  let sha;
  const probe = await fetch(`${url}?ref=${GH_BRANCH}`, { headers });
  if (probe.ok) sha = (await probe.json()).sha;

  const r = await fetch(url, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ message, content: base64Content, branch: GH_BRANCH, ...(sha && { sha }) }),
  });
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    throw new Error(`GitHub said ${r.status} for ${path}: ${detail.slice(0, 200)}`);
  }
}


// Write several files (and optionally delete some) in ONE commit, so a publish
// triggers exactly one Railway build instead of two racing ones.
async function ghCommitAll({ files = [], deletions = [], message }) {
  const api = `https://api.github.com/repos/${GH_REPO}`;
  const H = {
    Authorization: `Bearer ${GH_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };
  const call = async (url, opts = {}) => {
    const r = await fetch(url, { headers: H, ...opts });
    if (!r.ok) throw new Error(`GitHub ${r.status} on ${url.replace(api, '')}: ${(await r.text()).slice(0, 160)}`);
    return r.json();
  };

  // 1. where the branch currently points
  const ref = await call(`${api}/git/ref/heads/${GH_BRANCH}`);
  const parent = ref.object.sha;
  const parentCommit = await call(`${api}/git/commits/${parent}`);

  // 2. upload each file as a blob
  const tree = [];
  for (const f of files) {
    const blob = await call(`${api}/git/blobs`, {
      method: 'POST',
      body: JSON.stringify({ content: f.contentBase64, encoding: 'base64' }),
    });
    tree.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
  }
  // deletions are expressed as a null sha
  for (const p of deletions) tree.push({ path: p, mode: '100644', type: 'blob', sha: null });

  // 3. new tree -> 4. new commit -> 5. move the branch
  const newTree = await call(`${api}/git/trees`, {
    method: 'POST',
    body: JSON.stringify({ base_tree: parentCommit.tree.sha, tree }),
  });
  const commit = await call(`${api}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({ message, tree: newTree.sha, parents: [parent] }),
  });
  await call(`${api}/git/refs/heads/${GH_BRANCH}`, {
    method: 'PATCH',
    body: JSON.stringify({ sha: commit.sha }),
  });
  return commit.sha;
}

const yq = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`; // yaml-safe quote
const ylist = (a) => `[${a.map(yq).join(', ')}]`;

app.post('/api/publish', express.json({ limit: '12mb' }), async (req, res) => {
  try {
    const b = req.body || {};
    if (!GH_TOKEN || !GH_REPO) return res.status(500).json({ error: 'GITHUB_TOKEN / GITHUB_REPO not set on the server.' });
    if (!requireAdmin(req, res, 'Wrong admin key.')) return;

    const slug = String(b.slug || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
    if (!slug || !b.title) return res.status(400).json({ error: 'Missing title.' });
    if (!b.draft && (!b.oneLine || !b.deets || !Number.isFinite(Number(b.ratingNum)))) return res.status(400).json({ error: 'Publishing needs a rating, summary, and Deets (drafts can be title-only).' });

    const num = Number(b.ratingNum);
    const hasRating = Number.isFinite(num);
    const fm = [
      '---',
      `title: ${yq(b.title)}`,
      `date: ${b.date || new Date().toISOString().slice(0, 10)}`,
      hasRating ? `rating: ${yq(b.ratingText ? `${num}/4 (aka ${b.ratingText})` : (b.rating || `${num}/4`))}` : null,
      hasRating ? `ratingNum: ${num}` : null,
      b.ratingText ? `ratingText: ${yq(b.ratingText)}` : null,
      b.oneLine ? `oneLine: ${yq(b.oneLine)}` : null,
      b.perfectFor ? `perfectFor: ${yq(b.perfectFor)}` : null,
      b.whereToWatch ? `whereToWatch: ${yq(b.whereToWatch)}` : null,
      b.foodPairing ? `foodPairing: ${yq(b.foodPairing)}` : null,
      b.trivia ? `trivia: ${yq(b.trivia)}` : null,
      `categories: ${ylist(Array.isArray(b.categories) ? b.categories : [])}`,
      // Tags aren't authored anymore, but preserve any an existing review carries
      // (passed through by the editor) so its recommender signal survives a re-save.
      (Array.isArray(b.tags) && b.tags.length) ? `tags: ${ylist(b.tags)}` : null,
      b.posterBase64 ? `image: ${yq(`/posters/${slug}.${b.posterExt || 'jpg'}`)}` : (b.imagePath ? `image: ${yq(b.imagePath)}` : null),
      '---',
      '',
    ].filter(Boolean).join('\n');

    // blank line after the closing --- so the body is cleanly separated
    const md = fm + '\n' + String(b.deets || '').trim() + '\n';
    const mdB64 = Buffer.from(md, 'utf8').toString('base64');

    const mdPath = b.draft ? `drafts/${slug}.md` : `src/content/reviews/${slug}.md`;
    const files = [{ path: mdPath, contentBase64: mdB64 }];
    if (b.posterBase64) {
      const ext = /^(jpg|jpeg|png|webp)$/.test(b.posterExt) ? b.posterExt : 'jpg';
      files.push({ path: `public/posters/${slug}.${ext}`, contentBase64: b.posterBase64 });
    }
    // a draft that just went live: drop the old copy in the same commit
    const deletions = (okAdminPath(b.previousPath) && b.previousPath !== mdPath) ? [b.previousPath] : [];

    await ghCommitAll({
      files,
      deletions,
      message: b.draft ? `Draft: ${b.title}` : `Review: ${b.title}`,
    });

    res.json({ ok: true, path: mdPath });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Publish failed.' });
  }
});



// ---------- admin: list & read reviews/drafts ----------

async function ghGetJson(p) {
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${p}?ref=${GH_BRANCH}`, {
    headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GitHub said ${r.status} listing ${p}`);
  return r.json();
}

async function ghDelete(p, message) {
  const f = await ghGetJson(p);
  if (!f || !f.sha) return; // already gone
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${p}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, sha: f.sha, branch: GH_BRANCH }),
  });
  if (!r.ok) throw new Error(`GitHub said ${r.status} deleting ${p}`);
}

const okAdminPath = (p) => typeof p === 'string' && p.endsWith('.md') && !p.includes('..') &&
  (p.startsWith('src/content/reviews/') || p.startsWith('drafts/'));

app.get('/api/admin/list', async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const [pub, dr] = await Promise.all([ghGetJson('src/content/reviews'), ghGetJson('drafts')]);
    const slim = (arr) => (Array.isArray(arr) ? arr : []).filter(f => f.name.endsWith('.md'))
      .map(f => ({ name: f.name.replace(/\.md$/, ''), path: f.path }));
    res.json({ published: slim(pub), drafts: slim(dr) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/file', async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const p = req.query.path;
    if (!okAdminPath(p)) return res.status(400).json({ error: 'bad path' });
    const f = await ghGetJson(p);
    if (!f || !f.content) return res.status(404).json({ error: 'not found' });
    res.json({ path: p, raw: Buffer.from(f.content, 'base64').toString('utf8') });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Delete a draft or published review (and its poster) in one commit.
app.post('/api/admin/delete', async (req, res) => {
  try {
    const b = req.body || {};
    if (!GH_TOKEN || !GH_REPO) return res.status(500).json({ error: 'GITHUB_TOKEN / GITHUB_REPO not set on the server.' });
    if (!requireAdmin(req, res, 'Wrong admin key.')) return;
    const p = b.path;
    if (!okAdminPath(p)) return res.status(400).json({ error: 'bad path' });

    const f = await ghGetJson(p);
    if (!f || !f.sha) return res.status(404).json({ error: 'That review is already gone.' });

    const deletions = [p];
    // If the review references a poster under /posters/, sweep it up in the same commit.
    const raw = f.content ? Buffer.from(f.content, 'base64').toString('utf8') : '';
    const m = raw.match(/^image:\s*(.+)$/m);
    if (m) {
      const img = m[1].trim().replace(/^["']|["']$/g, '');
      if (img.startsWith('/posters/') && !img.includes('..')) {
        const posterPath = `public${img}`;
        if (await ghGetJson(posterPath)) deletions.push(posterPath);
      }
    }

    await ghCommitAll({ deletions, message: `Delete: ${p.replace(/^.*\//, '').replace(/\.md$/, '')}` });
    res.json({ ok: true, deleted: deletions });
  } catch (e) { res.status(500).json({ error: e.message || 'Delete failed.' }); }
});

const today = () => new Date().toISOString().slice(0, 10);
// daily-rotating anonymous visitor id: hash of ip+ua+day, raw ip never stored
const visitorId = (req) => createHash('sha256')
  .update((req.headers['x-forwarded-for'] || req.ip || '') + '|' + (req.headers['user-agent'] || '') + '|' + today())
  .digest('hex').slice(0, 16);

app.post('/api/track', (req, res) => {
  try {
    const { type, path: p, term } = req.body || {};
    if (type === 'pageview' && typeof p === 'string' && p.length < 200) {
      db.prepare('INSERT INTO pageviews (day, path, visitor, ts) VALUES (?,?,?,?)')
        .run(today(), p.split('?')[0], visitorId(req), Date.now());
    } else if (type === 'search' && typeof term === 'string' && term.trim()) {
      db.prepare('INSERT INTO searches (day, term, ts) VALUES (?,?,?)')
        .run(today(), term.trim().toLowerCase().slice(0, 80), Date.now());
    }
  } catch {}
  res.status(204).end();
});

app.get('/api/stats', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const days = Math.min(365, parseInt(req.query.days) || 30);
  const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  res.json({
    daily: db.prepare(`SELECT day, COUNT(*) views, COUNT(DISTINCT visitor) visitors
      FROM pageviews WHERE day >= ? GROUP BY day ORDER BY day`).all(since),
    topPages: db.prepare(`SELECT path, COUNT(*) views FROM pageviews
      WHERE day >= ? AND path LIKE '/reviews/%' GROUP BY path ORDER BY views DESC LIMIT 20`).all(since),
    topReactions: db.prepare(`SELECT slug, count FROM reactions ORDER BY count DESC LIMIT 12`).all(),
    totalReactions: db.prepare('SELECT COALESCE(SUM(count),0) n FROM reactions').get().n,
    topSearches: db.prepare(`SELECT term, COUNT(*) count FROM searches
      WHERE day >= ? GROUP BY term ORDER BY count DESC LIMIT 20`).all(since),
    totalSubscribers: db.prepare('SELECT COUNT(*) n FROM subscribers').get().n,
    totals: {
      views: db.prepare('SELECT COUNT(*) n FROM pageviews WHERE day >= ?').get(since).n,
      searches: db.prepare('SELECT COUNT(*) n FROM searches WHERE day >= ?').get(since).n,
    },
  });
});


// ---------- reactions (public: 🍿 taps) ----------
const reactGet = db.prepare('SELECT count FROM reactions WHERE slug = ?');
const reactUp = db.prepare(`INSERT INTO reactions (slug, count) VALUES (?, 1)
  ON CONFLICT(slug) DO UPDATE SET count = count + 1`);
const cleanSlug = s => typeof s === 'string' && /^[a-z0-9-]{1,120}$/.test(s);

app.get('/api/reactions', (req, res) => {
  const slugs = String(req.query.slugs || '').split(',').filter(cleanSlug).slice(0, 300);
  const out = {};
  for (const sl of slugs) out[sl] = reactGet.get(sl)?.count || 0;
  res.json(out);
});

app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ error: 'That poster is too large — try a smaller image.' });
  }
  next(err);
});

app.post('/api/react', (req, res) => {
  try {
    const sl = req.body?.slug;
    if (!cleanSlug(sl)) return res.status(400).json({ error: 'bad slug' });
    const n = Math.min(20, Math.max(1, parseInt(req.body?.n) || 1)); // allow burst taps, capped
    for (let i = 0; i < n; i++) reactUp.run(sl);
    res.json({ slug: sl, count: reactGet.get(sl).count });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


// ---------- subscribers (public: email capture) ----------
// One row per email. Signing up again just refreshes the name/source — no dupes.
const subUpsert = db.prepare(`INSERT INTO subscribers (email, name, source, day, ts)
  VALUES (@email, @name, @source, @day, @ts)
  ON CONFLICT(email) DO UPDATE SET
    name   = COALESCE(NULLIF(excluded.name, ''), subscribers.name),
    source = excluded.source`);
// Deliberately simple + permissive: one @, a dot in the domain, no spaces.
const validEmail = (s) => typeof s === 'string' && s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
const okSource = (s) => s === 'review' || s === 'homepage';

app.post('/api/subscribe', (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!validEmail(email)) return res.status(400).json({ error: "That email doesn't look right." });
    const name = String(req.body?.name || '').trim().slice(0, 80);
    const source = okSource(req.body?.source) ? req.body.source : 'homepage';
    subUpsert.run({ email, name, source, day: today(), ts: Date.now() });

    // ── Buttondown handoff ────────────────────────────────────────────
    // Local row stays the source of truth; mirror the signup into Buttondown
    // (the newsletter sender) when a key is configured. Fire-and-forget so it
    // never blocks or fails the reader's success response.
    if (process.env.BUTTONDOWN_KEY) {
      fetch('https://api.buttondown.email/v1/subscribers', {
        method: 'POST',
        headers: { Authorization: `Token ${process.env.BUTTONDOWN_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email_address: email, metadata: { name } }),
      }).catch(() => {});
    }
    // ──────────────────────────────────────────────────────────────────

    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/subscribers', (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.json({
    count: db.prepare('SELECT COUNT(*) n FROM subscribers').get().n,
    subscribers: db.prepare('SELECT email, name, source, day FROM subscribers ORDER BY ts DESC').all(),
  });
});


// ---------- taxonomy: distinct categories & tags in use (for autocomplete) ----------
let _taxCache = null, _taxAt = 0;
app.get('/api/taxonomy', (req, res) => {
  try {
    if (_taxCache && Date.now() - _taxAt < 60000) return res.json(_taxCache);
    const raw = fs.readFileSync(path.resolve('dist/library.json'), 'utf8');
    const lib = JSON.parse(raw);
    const cats = new Map(), tags = new Map(); // lowercase -> canonical form + count
    const add = (m, v) => { if (!v) return; const k = String(v).trim(); if (!k) return;
      const lk = k.toLowerCase(); const e = m.get(lk); m.set(lk, { name: e?.name || k, n: (e?.n || 0) + 1 }); };
    for (const r of lib) { (r.categories || []).forEach(c => add(cats, c)); (r.tags || []).forEach(t => add(tags, t)); }
    const sortByUse = m => [...m.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)).map(e => e.name);
    _taxCache = { categories: sortByUse(cats), tags: sortByUse(tags) };
    _taxAt = Date.now();
    res.json(_taxCache);
  } catch (e) { res.json({ categories: [], tags: [] }); } // never block publishing if this fails
});

app.use(express.static(path.resolve('dist'), { extensions: ['html'] }));
app.use((req, res) => res.status(404).sendFile(path.resolve('dist/404.html'), () => res.end('Not found')));

const server = app.listen(PORT, () => {
  console.log(`movieswithavi serving on :${PORT}, db at ${DB_PATH}`);
  // Admin-auth diagnostics (never logs the key itself — only its presence/length).
  if (!ADMIN_KEY) {
    console.log('admin: ADMIN_KEY is NOT set on this server — every admin login will fail. Set it in the host env and redeploy.');
  } else {
    console.log(`admin: ADMIN_KEY loaded (length ${ADMIN_KEY.length}).`);
    if (ADMIN_KEY_RAW !== ADMIN_KEY) console.log('admin: heads-up — the stored ADMIN_KEY had surrounding whitespace; trimmed it so logins match.');
  }
});

// --- graceful shutdown -------------------------------------------------
// Railway sends SIGTERM when a new deploy takes over. Without this, Node dies
// abruptly with a non-zero exit code and the dashboard reports it as a crash.
// Finish in-flight requests, close SQLite cleanly, then exit 0.
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received — shutting down cleanly`);

  // stop accepting new connections; wait for open ones to finish
  server.close(() => {
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch {}
    try { db.close(); } catch {}
    console.log('closed database, goodbye');
    process.exit(0);
  });

  // don't hang forever if a connection is stuck
  setTimeout(() => {
    try { db.close(); } catch {}
    console.log('forced shutdown after timeout');
    process.exit(0);
  }, 8000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// A late error shouldn't look like a crash either — log it and leave cleanly.
process.on('uncaughtException', (err) => {
  console.error('uncaught exception:', err);
  shutdown('uncaughtException');
});
process.on('unhandledRejection', (reason) => {
  console.error('unhandled rejection:', reason);
});

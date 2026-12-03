require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
  console.error('JWT_SECRET must be a random secret of at least 32 characters.');
  process.exit(1);
}
const app = express();
const port = Number(process.env.PORT || 3000);
const dbPath = process.env.DATABASE_PATH || path.join(__dirname, 'data', 'watchly.sqlite');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS user_data (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    state_json TEXT NOT NULL,
    study_minutes REAL NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

const allowedOrigins = (process.env.FRONTEND_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error('Origin not allowed by server CORS policy.'));
  }
}));
app.use(express.json({ limit: '1mb' }));
app.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false }));

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false });
function issueToken(user) {
  return jwt.sign({ sub: String(user.id), username: user.username }, process.env.JWT_SECRET, { expiresIn: '12h', issuer: 'watchly-server' });
}
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  try {
    if (!token) throw new Error('Missing token');
    req.auth = jwt.verify(token, process.env.JWT_SECRET, { issuer: 'watchly-server' });
    next();
  } catch {
    res.status(401).json({ error: 'Please sign in again.' });
  }
}
function validUsername(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_]{3,20}$/.test(value);
}
function validPassword(value) {
  return typeof value === 'string' && value.length >= 10 && value.length <= 128;
}
function totalMinutesFromState(state) {
  const map = state && state.dailyMinutes && typeof state.dailyMinutes === 'object' ? state.dailyMinutes : {};
  return Object.values(map).reduce((sum, value) => sum + Math.max(0, Number(value) || 0), 0);
}

app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'watchly-api' }));

app.post('/api/auth/register', authLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  if (!validUsername(username)) return res.status(400).json({ error: 'Username must be 3–20 characters: letters, numbers or underscore.' });
  if (!validPassword(password)) return res.status(400).json({ error: 'Password must be 10–128 characters.' });
  try {
    const hash = await bcrypt.hash(password, 12);
    const result = db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run(username, hash);
    const user = { id: result.lastInsertRowid, username };
    return res.status(201).json({ token: issueToken(user), user: { username } });
  } catch (error) {
    if (String(error.message).includes('UNIQUE')) return res.status(409).json({ error: 'That username is already taken.' });
    return res.status(500).json({ error: 'Could not create account.' });
  }
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string') return res.status(400).json({ error: 'Enter your username and password.' });
  const user = db.prepare('SELECT id, username, password_hash FROM users WHERE username = ? COLLATE NOCASE').get(username);
  if (!user || !(await bcrypt.compare(password, user.password_hash))) return res.status(401).json({ error: 'Incorrect username or password.' });
  return res.json({ token: issueToken(user), user: { username: user.username } });
});

app.get('/api/sync', requireAuth, (req, res) => {
  const row = db.prepare('SELECT state_json, updated_at FROM user_data WHERE user_id = ?').get(Number(req.auth.sub));
  if (!row) return res.json({ state: null, updatedAt: null });
  try {
    return res.json({ state: JSON.parse(row.state_json), updatedAt: row.updated_at });
  } catch {
    return res.status(500).json({ error: 'Stored backup could not be read.' });
  }
});

app.put('/api/sync', requireAuth, (req, res) => {
  const state = req.body && req.body.state;
  if (!state || typeof state !== 'object' || Array.isArray(state)) return res.status(400).json({ error: 'A valid study state is required.' });
  const serialized = JSON.stringify(state);
  if (Buffer.byteLength(serialized, 'utf8') > 900 * 1024) return res.status(413).json({ error: 'Backup is too large (maximum 900 KB).' });
  const minutes = totalMinutesFromState(state);
  db.prepare(`
    INSERT INTO user_data (user_id, state_json, study_minutes, updated_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id) DO UPDATE SET
      state_json = excluded.state_json,
      study_minutes = excluded.study_minutes,
      updated_at = CURRENT_TIMESTAMP
  `).run(Number(req.auth.sub), serialized, minutes);
  res.json({ ok: true, studyMinutes: minutes, updatedAt: new Date().toISOString() });
});

app.get('/api/leaderboard', (_req, res) => {
  const rows = db.prepare(`
    SELECT users.username AS username, user_data.study_minutes AS minutes
    FROM user_data JOIN users ON users.id = user_data.user_id
    WHERE user_data.study_minutes > 0
    ORDER BY user_data.study_minutes DESC
    LIMIT 25
  `).all();
  res.json({ entries: rows.map(row => ({ username: row.username, hours: Number((row.minutes / 60).toFixed(1)) })) });
});

const medicalSearchLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false });
app.post('/api/ai/medical-search', medicalSearchLimiter, async (req, res) => {
  const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
  if (query.length < 2 || query.length > 500) return res.status(400).json({ error: 'Search must be 2–500 characters.' });
  if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'Live search is not configured yet. Add GEMINI_API_KEY to the Watchly server environment.' });
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  try {
    const prompt = `You are the concise study assistant inside Watchly, used mainly by an MBBS student. Answer the user's actual query, not just medical terms. If it is medical, explain accurately in simple student-friendly English and include a short everyday Urdu meaning only when it helps explain a term. If it is not medical, answer it directly and briefly. Do not pretend to have searched the web or provide fabricated citations. If the question needs current facts, clearly say that live web verification is not available. If uncertain, say so. Return ONLY valid JSON with keys: concise (1-3 short sentences), flow (array of 2-5 short steps; use a simple logical sequence, or an empty array if steps do not fit), takeaway (one short useful point). Query: ${query}`;
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.2 } })
    });
    const data = await response.json();
    if (!response.ok) return res.status(502).json({ error: data.error?.message || 'Search provider returned an error.' });
    const raw = data.candidates?.[0]?.content?.parts?.map(part => part.text || '').join('').trim();
    if (!raw) return res.status(502).json({ error: 'No answer was returned. Please try a different query.' });
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return res.status(502).json({ error: 'The answer could not be formatted. Please try again.' }); }
    res.json({
      concise: String(parsed.concise || '').slice(0, 1800),
      flow: Array.isArray(parsed.flow) ? parsed.flow.slice(0, 5).map(step => String(step).slice(0, 120)) : [],
      takeaway: String(parsed.takeaway || '').slice(0, 400),
      model
    });
  } catch {
    res.status(502).json({ error: 'Could not reach the search provider. Please try again.' });
  }
});

app.use((err, _req, res, _next) => {
  if (err && err.message && err.message.includes('Origin not allowed')) return res.status(403).json({ error: 'Origin not allowed.' });
  res.status(500).json({ error: 'Unexpected server error.' });
});
app.listen(port, () => console.log(`Watchly API listening on port ${port}`));

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
  console.error('JWT_SECRET must be a random secret of at least 32 characters.');
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is required. Connect a PostgreSQL database (for example, Supabase).');
  process.exit(1);
}

const app = express();
const port = Number(process.env.PORT || 3000);
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === 'false' ? false : { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      username VARCHAR(20) NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS user_data (
      user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      state_json JSONB NOT NULL,
      study_minutes DOUBLE PRECISION NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      version BIGINT NOT NULL DEFAULT 1
    );
    ALTER TABLE user_data ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 1;
    CREATE INDEX IF NOT EXISTS user_data_leaderboard_idx ON user_data (study_minutes DESC);
  `);
}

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
  return Object.values(map).reduce((sum, value) => { const minutes = Number(value); return sum + (Number.isFinite(minutes) ? Math.max(0, minutes) : 0); }, 0);
}

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, service: 'watchly-api', database: 'connected' });
  } catch {
    res.status(503).json({ ok: false, service: 'watchly-api', database: 'unavailable' });
  }
});

app.post('/api/auth/register', authLimiter, async (req, res) => {
  const { username: rawUsername, password } = req.body || {};
  if (!validUsername(rawUsername)) return res.status(400).json({ error: 'Username must be 3–20 characters: letters, numbers or underscore.' });
  if (!validPassword(password)) return res.status(400).json({ error: 'Password must be 10–128 characters.' });
  const username = rawUsername.toLowerCase();
  try {
    const hash = await bcrypt.hash(password, 12);
    const result = await pool.query(
      'INSERT INTO users (username, password_hash) VALUES ($1, $2) RETURNING id, username',
      [username, hash]
    );
    const user = result.rows[0];
    return res.status(201).json({ token: issueToken(user), user: { username: user.username } });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That username is already taken.' });
    console.error('Register failed:', error.message);
    return res.status(500).json({ error: 'Could not create account.' });
  }
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  const { username: rawUsername, password } = req.body || {};
  if (typeof rawUsername !== 'string' || typeof password !== 'string') return res.status(400).json({ error: 'Enter your username and password.' });
  const username = rawUsername.trim().toLowerCase();
  try {
    const result = await pool.query('SELECT id, username, password_hash FROM users WHERE username = $1', [username]);
    const user = result.rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) return res.status(401).json({ error: 'Incorrect username or password.' });
    return res.json({ token: issueToken(user), user: { username: user.username } });
  } catch (error) {
    console.error('Login failed:', error.message);
    return res.status(500).json({ error: 'Could not sign in.' });
  }
});

app.get('/api/sync', requireAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT state_json, updated_at, version FROM user_data WHERE user_id = $1', [req.auth.sub]);
    if (!result.rowCount) return res.json({ state: null, updatedAt: null, version: 0 });
    return res.json({ state: result.rows[0].state_json, updatedAt: result.rows[0].updated_at, version: Number(result.rows[0].version) || 1 });
  } catch (error) {
    console.error('Sync read failed:', error.message);
    return res.status(500).json({ error: 'Could not read your cloud backup.' });
  }
});

app.put('/api/sync', requireAuth, async (req, res) => {
  const state = req.body && req.body.state;
  if (!state || typeof state !== 'object' || Array.isArray(state)) return res.status(400).json({ error: 'A valid study state is required.' });
  const serialized = JSON.stringify(state);
  if (Buffer.byteLength(serialized, 'utf8') > 900 * 1024) return res.status(413).json({ error: 'Backup is too large (maximum 900 KB).' });
  const minutes = totalMinutesFromState(state);
  try {
    // Simple last-write save: the client fetches and merges the latest backup
    // immediately before this request. Avoid rejecting a valid save because
    // another tab advanced the version between its read and write.
    const result = await pool.query(`
      INSERT INTO user_data (user_id, state_json, study_minutes, updated_at, version)
      VALUES ($1, $2::jsonb, $3, NOW(), 1)
      ON CONFLICT (user_id) DO UPDATE SET
        state_json = EXCLUDED.state_json,
        study_minutes = EXCLUDED.study_minutes,
        updated_at = NOW(),
        version = user_data.version + 1
      RETURNING updated_at, version
    `, [req.auth.sub, serialized, minutes]);
    res.json({ ok: true, studyMinutes: minutes, updatedAt: result.rows[0].updated_at, version: Number(result.rows[0].version) || 1 });
  } catch (error) {
    console.error('Sync write failed:', error.message);
    res.status(500).json({ error: 'Could not save your cloud backup.' });
  }
});

app.get('/api/leaderboard', async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT users.username, user_data.study_minutes AS minutes,
             CASE WHEN user_data.state_json->>'studyXp' ~ '^[0-9]+([.][0-9]+)?$' THEN (user_data.state_json->>'studyXp')::numeric ELSE 0 END AS xp,
             CASE WHEN jsonb_typeof(user_data.state_json->'sessionHistory') = 'array' THEN jsonb_array_length(user_data.state_json->'sessionHistory') ELSE 0 END AS sessions
      FROM users
      LEFT JOIN user_data ON users.id = user_data.user_id
      ORDER BY COALESCE(user_data.study_minutes, 0) DESC, users.username ASC
      LIMIT 25
    `);
    res.json({ entries: result.rows.map(row => ({ username: row.username, hours: Number((Number(row.minutes) / 60).toFixed(1)), xp: Math.max(0, Math.floor(Number(row.xp) || 0)), sessions: Math.max(0, Number(row.sessions) || 0) })) });
  } catch (error) {
    console.error('Leaderboard failed:', error.message);
    res.status(500).json({ error: 'Could not load the leaderboard.' });
  }
});


// Period-specific boards use the synced per-day ledger (YYYY-MM-DD), not lifetime totals.
app.get('/api/leaderboard/window', async (req, res) => {
  const period = req.query.period === '3days' ? '3days' : req.query.period === 'today' ? 'today' : '';
  const dateKey = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : '';
  if (!period || !dateKey) return res.status(400).json({ error: 'A valid period and local date are required.' });
  const endDate = new Date(dateKey + 'T12:00:00Z');
  if (!Number.isFinite(endDate.getTime()) || endDate.toISOString().slice(0,10) !== dateKey) return res.status(400).json({ error: 'Invalid date.' });
  const startDate = new Date(endDate);
  if (period === '3days') startDate.setUTCDate(startDate.getUTCDate() - 2);
  const startKey = startDate.toISOString().slice(0,10);
  try {
    const result = await pool.query(`
      SELECT users.username,
        COALESCE((
          SELECT SUM(CASE WHEN (entry.value)::text ~ '^[0-9]+([.][0-9]+)?({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false });
const suggestionLimiter = rateLimit({ windowMs: 60 * 1000, limit: 45, standardHeaders: true, legacyHeaders: false });

app.get('/api/ai/suggestions', suggestionLimiter, async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
  if (query.length < 2) return res.json({ suggestions: [] });
  try {
    const url = new URL('https://suggestqueries.google.com/complete/search');
    url.searchParams.set('client', 'firefox');
    url.searchParams.set('q', query);
    const response = await fetch(url, { headers: { 'Accept': 'application/json' }, signal: AbortSignal.timeout(4000) });
    if (!response.ok) return res.json({ suggestions: [] });
    const payload = await response.json();
    const suggestions = Array.isArray(payload?.[1])
      ? [...new Set(payload[1].filter(item => typeof item === 'string').map(item => item.trim()).filter(Boolean))].slice(0, 7)
      : [];
    return res.json({ suggestions });
  } catch {
    return res.json({ suggestions: [] });
  }
});

app.post('/api/ai/medical-search', medicalSearchLimiter, async (req, res) => {
  const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
  if (query.length < 2 || query.length > 500) return res.status(400).json({ error: 'Search must be 2–500 characters.' });
  if (!process.env.GROQ_API_KEY) return res.status(503).json({ error: 'Medical AI is not configured yet. Add GROQ_API_KEY to the Watchly server environment.' });

  const model = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
  try {
    const systemPrompt = `You are Watchly AI, a concise MBBS study assistant. Answer only what the user asked, in the fewest words that remain clear and accurate. Use simple, natural student-friendly English and a clean, attractive structure. No greetings, introductions, filler, repetition, long paragraphs, or unnecessary background. For a medical term, give a very short meaning; add an everyday Urdu equivalent in brackets when useful. For mechanisms, show only 2-3 essential steps. For comparisons, use a tiny contrast. Use a flow only when it genuinely improves understanding; otherwise return an empty flow. Keep exam pearls only when useful. Preserve essential clinical warnings and uncertainty; never sacrifice safety or accuracy for brevity. Do not invent facts or references, and never claim to have searched the web. If current verification is needed, say briefly that live web verification is unavailable. Return ONLY valid JSON with exactly these keys: concise (usually 1-2 short sentences, ideally under 30 words), flow (0-3 very short steps, or []), takeaway (one short useful exam pearl, or an empty string). Avoid repeating the same information across fields.`;
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: query }
        ],
        response_format: { type: 'json_object' },
        temperature: 0.2,
        max_completion_tokens: 450
      }),
      signal: AbortSignal.timeout(30000)
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error('Groq medical search failed:', response.status, data.error?.message || 'Unknown provider error');
      if (response.status === 429) return res.status(429).json({ error: 'Watchly AI has reached Groq’s free usage limit for now. Please wait and try again later.' });
      if (response.status === 401 || response.status === 403) return res.status(502).json({ error: 'The Groq API key was rejected. Check GROQ_API_KEY in the Watchly server settings.' });
      return res.status(502).json({ error: 'The AI provider could not complete this search. Please try again shortly.' });
    }

    const raw = data.choices?.[0]?.message?.content?.trim();
    if (!raw) return res.status(502).json({ error: 'No answer was returned. Please try a different query.' });
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return res.status(502).json({ error: 'The answer could not be formatted. Please try again.' }); }
    res.json({
      concise: String(parsed.concise || '').slice(0, 1800),
      flow: Array.isArray(parsed.flow) ? parsed.flow.slice(0, 3).map(step => String(step).slice(0, 100)) : [],
      takeaway: String(parsed.takeaway || '').slice(0, 400),
      model
    });
  } catch (error) {
    console.error('Groq request failed:', error.message);
    return res.status(502).json({ error: 'Could not reach the AI provider. Please try again.' });
  }
});

app.use((err, _req, res, _next) => {
  if (err && err.message && err.message.includes('Origin not allowed')) return res.status(403).json({ error: 'Origin not allowed.' });
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body contains invalid JSON.' });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body is too large.' });
  console.error('Unhandled request error:', err.message);
  res.status(500).json({ error: 'Unexpected server error.' });
});

initializeDatabase()
  .then(() => app.listen(port, () => console.log(`Watchly API listening on port ${port}`)))
  .catch(error => {
    console.error('Database initialization failed:', error.message);
    process.exit(1);
  });

process.on('SIGTERM', async () => { await pool.end(); process.exit(0); });
 THEN GREATEST(0, (entry.value)::text::numeric) ELSE 0 END)
          FROM jsonb_each(user_data.state_json->'dailyMinutes') AS entry
          WHERE entry.key >= $1 AND entry.key <= $2
        ), 0) AS minutes,
        CASE WHEN jsonb_typeof(user_data.state_json->'sessionHistory') = 'array' THEN
          (SELECT COUNT(*) FROM jsonb_array_elements(user_data.state_json->'sessionHistory') AS session
           WHERE session->>'startedAt' IS NOT NULL
             AND (session->>'startedAt')::timestamptz::date >= $1::date
             AND (session->>'startedAt')::timestamptz::date <= $2::date)
          ELSE 0 END AS sessions,
        CASE WHEN jsonb_typeof(user_data.state_json->'sessionHistory') = 'array' THEN
          (SELECT COALESCE(SUM(CASE WHEN (session->>'xp') ~ '^[0-9]+([.][0-9]+)?({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false });
const suggestionLimiter = rateLimit({ windowMs: 60 * 1000, limit: 45, standardHeaders: true, legacyHeaders: false });

app.get('/api/ai/suggestions', suggestionLimiter, async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
  if (query.length < 2) return res.json({ suggestions: [] });
  try {
    const url = new URL('https://suggestqueries.google.com/complete/search');
    url.searchParams.set('client', 'firefox');
    url.searchParams.set('q', query);
    const response = await fetch(url, { headers: { 'Accept': 'application/json' }, signal: AbortSignal.timeout(4000) });
    if (!response.ok) return res.json({ suggestions: [] });
    const payload = await response.json();
    const suggestions = Array.isArray(payload?.[1])
      ? [...new Set(payload[1].filter(item => typeof item === 'string').map(item => item.trim()).filter(Boolean))].slice(0, 7)
      : [];
    return res.json({ suggestions });
  } catch {
    return res.json({ suggestions: [] });
  }
});

app.post('/api/ai/medical-search', medicalSearchLimiter, async (req, res) => {
  const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
  if (query.length < 2 || query.length > 500) return res.status(400).json({ error: 'Search must be 2–500 characters.' });
  if (!process.env.GROQ_API_KEY) return res.status(503).json({ error: 'Medical AI is not configured yet. Add GROQ_API_KEY to the Watchly server environment.' });

  const model = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
  try {
    const systemPrompt = `You are Watchly AI, a concise MBBS study assistant. Answer only what the user asked, in the fewest words that remain clear and accurate. Use simple, natural student-friendly English and a clean, attractive structure. No greetings, introductions, filler, repetition, long paragraphs, or unnecessary background. For a medical term, give a very short meaning; add an everyday Urdu equivalent in brackets when useful. For mechanisms, show only 2-3 essential steps. For comparisons, use a tiny contrast. Use a flow only when it genuinely improves understanding; otherwise return an empty flow. Keep exam pearls only when useful. Preserve essential clinical warnings and uncertainty; never sacrifice safety or accuracy for brevity. Do not invent facts or references, and never claim to have searched the web. If current verification is needed, say briefly that live web verification is unavailable. Return ONLY valid JSON with exactly these keys: concise (usually 1-2 short sentences, ideally under 30 words), flow (0-3 very short steps, or []), takeaway (one short useful exam pearl, or an empty string). Avoid repeating the same information across fields.`;
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: query }
        ],
        response_format: { type: 'json_object' },
        temperature: 0.2,
        max_completion_tokens: 450
      }),
      signal: AbortSignal.timeout(30000)
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error('Groq medical search failed:', response.status, data.error?.message || 'Unknown provider error');
      if (response.status === 429) return res.status(429).json({ error: 'Watchly AI has reached Groq’s free usage limit for now. Please wait and try again later.' });
      if (response.status === 401 || response.status === 403) return res.status(502).json({ error: 'The Groq API key was rejected. Check GROQ_API_KEY in the Watchly server settings.' });
      return res.status(502).json({ error: 'The AI provider could not complete this search. Please try again shortly.' });
    }

    const raw = data.choices?.[0]?.message?.content?.trim();
    if (!raw) return res.status(502).json({ error: 'No answer was returned. Please try a different query.' });
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return res.status(502).json({ error: 'The answer could not be formatted. Please try again.' }); }
    res.json({
      concise: String(parsed.concise || '').slice(0, 1800),
      flow: Array.isArray(parsed.flow) ? parsed.flow.slice(0, 3).map(step => String(step).slice(0, 100)) : [],
      takeaway: String(parsed.takeaway || '').slice(0, 400),
      model
    });
  } catch (error) {
    console.error('Groq request failed:', error.message);
    return res.status(502).json({ error: 'Could not reach the AI provider. Please try again.' });
  }
});

app.use((err, _req, res, _next) => {
  if (err && err.message && err.message.includes('Origin not allowed')) return res.status(403).json({ error: 'Origin not allowed.' });
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body contains invalid JSON.' });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body is too large.' });
  console.error('Unhandled request error:', err.message);
  res.status(500).json({ error: 'Unexpected server error.' });
});

initializeDatabase()
  .then(() => app.listen(port, () => console.log(`Watchly API listening on port ${port}`)))
  .catch(error => {
    console.error('Database initialization failed:', error.message);
    process.exit(1);
  });

process.on('SIGTERM', async () => { await pool.end(); process.exit(0); });
 THEN (session->>'xp')::numeric ELSE 0 END),0)
           FROM jsonb_array_elements(user_data.state_json->'sessionHistory') AS session
           WHERE session->>'startedAt' IS NOT NULL
             AND (session->>'startedAt')::timestamptz::date >= $1::date
             AND (session->>'startedAt')::timestamptz::date <= $2::date)
          ELSE 0 END AS xp
      FROM users LEFT JOIN user_data ON users.id = user_data.user_id
      ORDER BY minutes DESC, users.username ASC LIMIT 25
    `, [startKey, dateKey]);
    res.json({ period, startDate: startKey, endDate: dateKey, entries: result.rows.map(row => ({
      username: row.username, hours: Number((Number(row.minutes) / 60).toFixed(1)),
      xp: Math.max(0, Math.floor(Number(row.xp) || 0)), sessions: Math.max(0, Number(row.sessions) || 0)
    })) });
  } catch (error) {
    console.error('Period leaderboard failed:', error.message);
    res.status(500).json({ error: 'Could not load this leaderboard.' });
  }
});

const medicalSearchLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false });
const suggestionLimiter = rateLimit({ windowMs: 60 * 1000, limit: 45, standardHeaders: true, legacyHeaders: false });

app.get('/api/ai/suggestions', suggestionLimiter, async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
  if (query.length < 2) return res.json({ suggestions: [] });
  try {
    const url = new URL('https://suggestqueries.google.com/complete/search');
    url.searchParams.set('client', 'firefox');
    url.searchParams.set('q', query);
    const response = await fetch(url, { headers: { 'Accept': 'application/json' }, signal: AbortSignal.timeout(4000) });
    if (!response.ok) return res.json({ suggestions: [] });
    const payload = await response.json();
    const suggestions = Array.isArray(payload?.[1])
      ? [...new Set(payload[1].filter(item => typeof item === 'string').map(item => item.trim()).filter(Boolean))].slice(0, 7)
      : [];
    return res.json({ suggestions });
  } catch {
    return res.json({ suggestions: [] });
  }
});

app.post('/api/ai/medical-search', medicalSearchLimiter, async (req, res) => {
  const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
  if (query.length < 2 || query.length > 500) return res.status(400).json({ error: 'Search must be 2–500 characters.' });
  if (!process.env.GROQ_API_KEY) return res.status(503).json({ error: 'Medical AI is not configured yet. Add GROQ_API_KEY to the Watchly server environment.' });

  const model = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
  try {
    const systemPrompt = `You are Watchly AI, a concise MBBS study assistant. Answer only what the user asked, in the fewest words that remain clear and accurate. Use simple, natural student-friendly English and a clean, attractive structure. No greetings, introductions, filler, repetition, long paragraphs, or unnecessary background. For a medical term, give a very short meaning; add an everyday Urdu equivalent in brackets when useful. For mechanisms, show only 2-3 essential steps. For comparisons, use a tiny contrast. Use a flow only when it genuinely improves understanding; otherwise return an empty flow. Keep exam pearls only when useful. Preserve essential clinical warnings and uncertainty; never sacrifice safety or accuracy for brevity. Do not invent facts or references, and never claim to have searched the web. If current verification is needed, say briefly that live web verification is unavailable. Return ONLY valid JSON with exactly these keys: concise (usually 1-2 short sentences, ideally under 30 words), flow (0-3 very short steps, or []), takeaway (one short useful exam pearl, or an empty string). Avoid repeating the same information across fields.`;
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: query }
        ],
        response_format: { type: 'json_object' },
        temperature: 0.2,
        max_completion_tokens: 450
      }),
      signal: AbortSignal.timeout(30000)
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error('Groq medical search failed:', response.status, data.error?.message || 'Unknown provider error');
      if (response.status === 429) return res.status(429).json({ error: 'Watchly AI has reached Groq’s free usage limit for now. Please wait and try again later.' });
      if (response.status === 401 || response.status === 403) return res.status(502).json({ error: 'The Groq API key was rejected. Check GROQ_API_KEY in the Watchly server settings.' });
      return res.status(502).json({ error: 'The AI provider could not complete this search. Please try again shortly.' });
    }

    const raw = data.choices?.[0]?.message?.content?.trim();
    if (!raw) return res.status(502).json({ error: 'No answer was returned. Please try a different query.' });
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return res.status(502).json({ error: 'The answer could not be formatted. Please try again.' }); }
    res.json({
      concise: String(parsed.concise || '').slice(0, 1800),
      flow: Array.isArray(parsed.flow) ? parsed.flow.slice(0, 3).map(step => String(step).slice(0, 100)) : [],
      takeaway: String(parsed.takeaway || '').slice(0, 400),
      model
    });
  } catch (error) {
    console.error('Groq request failed:', error.message);
    return res.status(502).json({ error: 'Could not reach the AI provider. Please try again.' });
  }
});

app.use((err, _req, res, _next) => {
  if (err && err.message && err.message.includes('Origin not allowed')) return res.status(403).json({ error: 'Origin not allowed.' });
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body contains invalid JSON.' });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body is too large.' });
  console.error('Unhandled request error:', err.message);
  res.status(500).json({ error: 'Unexpected server error.' });
});

initializeDatabase()
  .then(() => app.listen(port, () => console.log(`Watchly API listening on port ${port}`)))
  .catch(error => {
    console.error('Database initialization failed:', error.message);
    process.exit(1);
  });

process.on('SIGTERM', async () => { await pool.end(); process.exit(0); });

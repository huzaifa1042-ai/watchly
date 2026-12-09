const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'frontend', 'index.html'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server', 'server.js'), 'utf8');

function extractFunction(name, nextName) {
  const start = html.indexOf(`function ${name}(`);
  const end = html.indexOf(`\n    function ${nextName}`, start);
  assert.notEqual(start, -1, `Missing ${name}`);
  assert.notEqual(end, -1, `Missing boundary after ${name}`);
  return html.slice(start, end);
}

const mergeCloudState = new Function('structuredClone', 'toDateKey', `${extractFunction('mergeCloudState', 'updateAccountModalState')}; return mergeCloudState;`)(structuredClone, date => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-'));

test('cloud merge keeps the highest monotonic counters from either device', () => {
  const merged = mergeCloudState(
    { dailyMinutes: { '2026-12-01': 45 }, totalSubjectMinutes: { ent: 60 }, subjectMcqs: { ent: 12 }, totalMcqs: 12, studyXp: 80 },
    { dailyMinutes: { '2026-12-01': 30, '2026-12-02': 20 }, totalSubjectMinutes: { ent: 40, oph: 10 }, subjectMcqs: { ent: 15, oph: 2 }, totalMcqs: 17, studyXp: 70 }
  );
  assert.deepEqual(merged.dailyMinutes, { '2026-12-01': 45, '2026-12-02': 20 });
  assert.deepEqual(merged.totalSubjectMinutes, { ent: 60, oph: 10 });
  assert.deepEqual(merged.subjectMcqs, { ent: 15, oph: 2 });
  assert.equal(merged.totalMcqs, 17);
  assert.equal(merged.studyXp, 80);
});

test('cloud merge unions and deduplicates completed sessions and event records', () => {
  const first = { startedAt: '2026-12-01T10:00:00Z', endedAt: '2026-12-01T11:00:00Z', subjectId: 'ent', minutes: 60 };
  const second = { startedAt: '2026-12-01T12:00:00Z', endedAt: '2026-12-01T12:30:00Z', subjectId: 'oph', minutes: 30 };
  const event = { id: 'event-1', at: '2026-12-01T10:00:00Z', type: 'started' };
  const merged = mergeCloudState(
    { sessionHistory: [first], sessionEvents: [event], plantedTrees: [{ id: 'tree-1' }] },
    { sessionHistory: [first, second], sessionEvents: [event, { id: 'event-2', at: '2026-12-01T12:00:00Z', type: 'started' }], plantedTrees: [{ id: 'tree-1' }, { id: 'tree-2' }] }
  );
  assert.equal(merged.sessionHistory.length, 2);
  assert.equal(merged.sessionEvents.length, 2);
  assert.equal(merged.plantedTrees.length, 2);
});

test('cloud merge preserves report notes from both devices without duplicate entries', () => {
  const merged = mergeCloudState(
    { journalEntries: [{ date: 'Dec 1, 2026 10:00 AM', note: 'Read ENT' }], absenceNotes: [{ from: 'a', to: 'b', reason: 'Travel' }] },
    { journalEntries: [{ date: 'Dec 1, 2026 10:00 AM', note: 'Read ENT' }, { date: 'Dec 2, 2026 10:00 AM', note: 'Review eyes' }], absenceNotes: [{ from: 'a', to: 'b', reason: 'Travel' }, { from: 'c', to: 'd', reason: 'Appointment' }] }
  );
  assert.equal(merged.journalEntries.length, 2);
  assert.equal(merged.absenceNotes.length, 2);
});

test('same-day aggregate minutes use max semantics to avoid double-counting', () => {
  const merged = mergeCloudState(
    { dailyMinutes: { '2026-12-01': 50 } },
    { dailyMinutes: { '2026-12-01': 35 } }
  );
  assert.equal(merged.dailyMinutes['2026-12-01'], 50);
});

test('timer recovery persists countdown state and checkpoints active study time', () => {
  assert.match(html, /timerRemainingSeconds:\s*null/);
  assert.match(html, /state\.timerRemainingSeconds = remainingSeconds/);
  assert.match(html, /Page reloaded; offline time excluded/);
  assert.match(html, /state\.activeSessionElapsedMs = getActiveSessionElapsedMs\(\)/);
  assert.match(html, /window\.addEventListener\('pagehide',[\s\S]*?pauseTimer\(\{ eventType: 'paused', reason: 'Page hidden or reloaded' \}\);[\s\S]*?\}\);/);
});

test('API reports malformed and oversized JSON request bodies accurately', () => {
  assert.match(server, /err\.type === 'entity\.parse\.failed'[\s\S]*?res\.status\(400\)/);
  assert.match(server, /err\.type === 'entity\.too\.large'[\s\S]*?res\.status\(413\)/);
});

test('cloud sync uses optimistic versions and retries conflicts', () => {
  assert.match(server, /version BIGINT NOT NULL DEFAULT 1/);
  assert.match(server, /SELECT \$1, \$2::jsonb, \$3, NOW\(\), 1\s+WHERE \$4 = 0/);
  assert.match(server, /user_data\.version = \$4/);
  assert.match(server, /Number\.isSafeInteger\(expectedVersion\)/);
  assert.match(server, /A valid cloud backup version is required/);
  assert.doesNotMatch(server, /\$4::bigint IS NULL/);
  assert.match(server, /res\.status\(409\)/);
  assert.match(html, /error\.status !== 409/);
  assert.match(html, /version: Number\.isSafeInteger\(remote\.version\)/);
});

test('browser auth session is tab-scoped and expires with the API token', () => {
  assert.match(html, /sessionStorage\.setItem\(CLOUD_SESSION_KEY/);
  assert.match(html, /CLOUD_SESSION_MAX_AGE_MS = 12 \* 60 \* 60 \* 1000/);
  assert.match(server, /expiresIn: '12h'/);
});

test('frontend keeps accessible live status and reduced-motion support', () => {
  assert.match(html, /id="accountStatusMsg" role="status" aria-live="polite"/);
  assert.match(html, /id="leaderboardStatus" role="status" aria-live="polite"/);
  assert.match(html, /prefers-reduced-motion: reduce/);
  assert.match(html, /:focus-visible/);
});


test('Watchly Mini switches between compact and expanded views with icon-only timer control', () => {
  assert.match(html, /id="openWatchlyMiniBtn"/);
  assert.match(html, /documentPictureInPicture\.requestWindow\(\{width:210,height:116\}\)/);
  assert.match(html, /id="miniTimer"/);
  assert.match(html, /id="miniAction"/);
  assert.match(html, /id="miniToggle"/);
  assert.match(html, /id="miniClock"/);
  assert.match(html, /id="miniMode"/);
  assert.match(html, /id="miniProgress"/);
  assert.match(html, /startPauseBtn\.click\(\)/);
  assert.match(html, /miniShell\.classList\.toggle\('compact'\)/);
  assert.match(html, /action\.innerHTML = isRunning/);
  assert.match(html, /watchlyMiniWindow\.addEventListener\('pagehide'/);
});

test('progress analytics include compact study trend and mastery radar charts', () => {
  assert.match(html, /id="ccStudyTrendChart"/);
  assert.match(html, /id="ccMasteryRadar"/);
  assert.match(html, /function renderProgressCharts\(\)/);
  assert.match(html, /renderProgressCharts\(\);/);
  assert.match(html, /Mastery radar/);
});


test('main-screen ambient background remains visible without overpowering the clock', () => {
  assert.match(html, /#ambient3dCanvas\s*\{[\s\S]*?opacity: 0\.70/);
  assert.match(html, /body\.break-mode #ambient3dCanvas\s*\{\s*opacity: 0\.48/);
  assert.match(html, /rgba\(215, 184, 243, 0\.095\)/);
  assert.match(html, /onBreak \? 0\.075 : 0\.115/);
});


test('ambient animation pauses in hidden tabs and respects reduced-motion preferences', () => {
  assert.match(html, /const prefersReducedMotion = window\.matchMedia\('\(prefers-reduced-motion: reduce\)'\)/);
  assert.match(html, /if \(document\.hidden \|\| animationFrameId !== null\) return/);
  assert.match(html, /document\.addEventListener\('visibilitychange', refreshAmbientMotion\)/);
  assert.match(html, /if \(!prefersReducedMotion\.matches\) scheduleAmbientFrame\(\)/);
  assert.match(html, /length: isSmallScreen \? 18 : 42/);
  assert.doesNotMatch(html, /requestAnimationFrame\(render3D\)/);
});

test('low-frequency clock and mini-window refreshes avoid unnecessary half-second polling', () => {
  assert.match(html, /setInterval\(updateDigitalClock, 1000\)/);
  assert.match(html, /watchlyMiniInterval=setInterval\(updateWatchlyMiniWindow,1000\)/);
});


test('pagehide freezes the timer and checkpoints focus time through the shared pause path', () => {
  assert.match(html, /window\.addEventListener\('pagehide', \(\) => \{[\s\S]*?remainingSeconds = Math\.max\(0, Math\.ceil\(\(endTimestamp - Date\.now\(\)\) \/ 1000\)\);[\s\S]*?pauseTimer\(\{ eventType: 'paused', reason: 'Page hidden or reloaded' \}\);[\s\S]*?\}\);/);
  assert.match(html, /function pauseTimer\(options = \{\}\)[\s\S]*?clearInterval\(timerInterval\);[\s\S]*?timerInterval = null;/);
});


test('small-phone profile metrics reflow without changing desktop layout', () => {
  assert.match(html, /@media \(max-width: 380px\)[\s\S]*?#cc-overview \.grid\.grid-cols-3\.gap-2\.mb-4\s*\{\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(html, /#cc-overview \.grid\.grid-cols-3\.gap-2\.mb-4 > :last-child\s*\{\s*grid-column: 1 \/ -1/);
});


test('multi-device merge adds distinct same-day sessions instead of taking only the larger aggregate', () => {
  const remoteSession = { id: 'remote-1', startedAt: '2026-12-08T08:00:00Z', endedAt: '2026-12-08T08:30:00Z', subjectId: 'ent', minutes: 30, xp: 40 };
  const localSession = { id: 'local-1', startedAt: '2026-12-08T09:00:00Z', endedAt: '2026-12-08T09:20:00Z', subjectId: 'ent', minutes: 20, xp: 25 };
  const merged = mergeCloudState(
    { dailyMinutes: { '2026-12-08': 50 }, totalSubjectMinutes: { ent: 80 }, studyXp: 100, sessionHistory: [remoteSession] },
    { dailyMinutes: { '2026-12-08': 40 }, totalSubjectMinutes: { ent: 70 }, studyXp: 85, sessionHistory: [localSession] }
  );
  assert.equal(merged.dailyMinutes['2026-12-08'], 70);
  assert.equal(merged.totalSubjectMinutes.ent, 100);
  assert.equal(merged.studyXp, 125);
  assert.equal(merged.sessionHistory.length, 2);
});

test('account switching saves the old account snapshot before loading the next account', () => {
  const activate = html.slice(html.indexOf('function activateLocalAccount'), html.indexOf('async function authenticateAccount'));
  assert.match(activate, /accountPrefix \+ previousOwner/);
  assert.match(activate, /state = saved \? JSON\.parse\(saved\) : structuredClone\(defaultState\)/);
  assert.ok(activate.indexOf('localStorage.setItem(ownerKey, normalized)') > activate.indexOf('state = saved'));
  assert.match(html, /watchly\.local\.owner\.v1/);
  assert.match(html, /watchly\.local\.account\./);
});

test('sync prevents overlapping writes, retries version conflicts, and refreshes leaderboard after save', () => {
  assert.match(html, /if \(syncPromise\)[\s\S]*?A sync is already running/);
  assert.match(html, /attempt < 8/);
  assert.match(html, /await loadGlobalLeaderboard\(\{ silent: true \}\)/);
  assert.match(html, /if \(error\.status !== 409 \|\| attempt === 7\) throw error/);
});

test('leaderboard includes newly registered accounts even before their first sync', () => {
  assert.match(server, /FROM users\s+LEFT JOIN user_data ON users\.id = user_data\.user_id/);
  assert.match(server, /ORDER BY COALESCE\(user_data\.study_minutes, 0\) DESC/);
});


test('existing authenticated browsers are assigned their current account during migration', () => {
  assert.match(html, /if \(!localStorage\.getItem\('watchly\.local\.owner\.v1'\)\)[\s\S]*?savedSession\.user\.username\.trim\(\)\.toLowerCase\(\)/);
});

test('automatic cloud backup runs after focus sessions and uses a six-hour safety interval', () => {
  assert.match(html, /setTimeout\(\(\) => runAutomaticSyncIfDue\(true\), 1500\)/);
  assert.match(html, /lastAutomaticSyncAt >= 6 \* 60 \* 60 \* 1000/);
  assert.match(html, /now\.getHours\(\) === 23/);
});

test('leaderboard shows a local countdown and refreshes hourly', () => {
  assert.match(html, /id="leaderboardNextUpdate"/);
  assert.match(html, /leaderboardNextUpdateAt = Date\.now\(\) \+ 60 \* 60 \* 1000/);
  assert.match(html, /setInterval\(\(\) => \{[\s\S]*?loadGlobalLeaderboard\(\{ silent: true \}\)/);
});

test('cloud sync is serialized across browser tabs for the same account', () => {
  assert.match(html, /navigator\.locks\.request\(lockName, \{ mode: 'exclusive' \}, task\)/);
  assert.match(html, /watchly-cloud-sync-/);
  assert.match(html, /A Watchly tab or device updated your backup/);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'frontend', 'index.html'), 'utf8');

test('leaderboard renderer includes compact podium identities and highlights the signed-in user', () => {
  assert.match(html, /leaderboard-avatar/);
  assert.match(html, /leaderboard-you-tag/);
  assert.match(html, /currentUsername/);
  assert.match(html, /leaderboard-row-bar/);
  assert.match(html, /RUNNER UP/);
  assert.match(html, /THIRD PLACE/);
});

test('leaderboard keeps relative score bars bounded and uses textContent for account names', () => {
  assert.match(html, /Math\.max\(3, Math\.min\(100,/);
  assert.match(html, /name\.textContent = entry\.username/);
  assert.match(html, /nameLine\.textContent = entry\.username/);
});

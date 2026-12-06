# Watchly — Study & Focus Dashboard

Watchly is a local-first study dashboard with an optional shared online account, cloud backup and global leaderboard.

## Project structure
- `frontend/` — static app hosted on GitHub Pages.
- `server/` — Node.js API for accounts, cloud sync and leaderboard.

## Enable cross-device accounts and leaderboard (free-tier setup)

The API uses PostgreSQL. Use Supabase for the database and Render for the Node.js API. Both providers have free tiers; free-tier limits and availability can change. Render free web services may sleep when idle, so the first request after inactivity can take longer.

### 1. Create the database
1. Create a free project at [Supabase](https://supabase.com/).
2. Open **Project Settings → Database** and copy a PostgreSQL connection string. Prefer the **Session pooler** connection string for a server host if your direct connection is not IPv4-compatible.
3. Keep the database password private. Do not put it in frontend files or share it in chat.

### 2. Deploy the API
1. Open [Render](https://render.com/) and choose **New → Blueprint**.
2. Connect `huzaifa1042-ai/watchly` and select the repository's `render.yaml`.
3. When prompted, set `DATABASE_URL` to the Supabase PostgreSQL connection string. Render generates `JWT_SECRET` automatically.
4. Apply the blueprint and wait for the service to finish deploying.
5. Open `https://YOUR-RENDER-SERVICE.onrender.com/api/health`. It should return `ok: true` and `database: "connected"`.
6. To enable Medical Search, create a key at [Groq Console](https://console.groq.com/keys) and add it to the Render service as `GROQ_API_KEY`. Keep the key in the server environment only; never add it to `frontend/` or commit it. The default model is `openai/gpt-oss-120b`; optionally set `GROQ_MODEL` to another Groq-supported model.

### 3. Connect the frontend
After the API is deployed, set `apiBaseUrl` in `frontend/config.js` to the Render service origin (no trailing `/api`), then commit and wait for GitHub Pages to redeploy:
```js
window.STANDBY_CONFIG = {
  apiBaseUrl: "https://YOUR-RENDER-SERVICE.onrender.com"
};
```

### 4. Use Watchly on both devices
1. On your main device, open **Statistics → Account / Sync**, create your Watchly username and password, then choose **Sync this device**.
2. On the other device/browser, open Watchly, sign in using the same account, and choose **Sync this device**.
3. Your cloud backup is shared between devices. The Global Board lists accounts after they have synced study data.
4. Your friend should create a separate account and sync their own device to appear as a separate leaderboard entry.

Use a unique Watchly password (at least 10 characters); do not reuse an important password. The API does not currently offer email verification or password reset.

## Important sync behaviour
- Sync is currently manual: use **Sync this device** after studying on a device and again on the other device to transfer the latest data.
- Use the same account on your own devices. Your friend uses a different account.
- Local-first data remains in each browser. The first sync merges the device's current data with the cloud backup; subsequent syncs merge daily and subject totals by taking the higher value to avoid accidental double-counting. This means same-day study from two devices is not added together automatically.
- Keep a separate backup using **Export Backup** before the first cloud sync.
- Never publish database credentials, JWT secrets, API keys or private backups.

## Maintenance and recovery notes

- The Pomodoro countdown and active focus-time checkpoints are saved locally. After a reload, an unfinished timer is restored in a paused state; time while the browser is closed is not counted.
- Cloud sync uses version-checked writes. If another device updates the backup during a sync, Watchly fetches the newer version, merges the available records, and retries instead of silently replacing the newer backup.
- Daily aggregate minutes continue to use the higher value when merging devices. This avoids accidental double-counting, but it also means study completed on two devices on the same date is not automatically added together. Completed session records are merged separately.
- Browser sign-in is retained in `sessionStorage` for up to 12 hours, matching the API JWT lifetime. It survives reloads in the same tab but is cleared when that tab's session ends. Because browser storage is readable by same-origin JavaScript, this is not equivalent to an HttpOnly cookie.
- Automated checks run in GitHub Actions: frontend and backend JavaScript syntax checks plus regression tests for sync merging, timer recovery, session expiry and accessibility. Live PostgreSQL multi-device integration and visual device/browser testing should still be performed before production rollout.

Run the regression tests locally with Node.js 20 or newer:
```bash
node --test tests/*.test.cjs
node --check server/server.js
```

## Local use
Open `frontend/index.html` in a modern browser. Without an API URL, Watchly remains in local-only mode.

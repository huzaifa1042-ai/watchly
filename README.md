# Watchly — Study & Focus Dashboard

Watchly is a study/focus dashboard with a clock, focus timer, statistics, account sync and a global leaderboard. The main dashboard layout is preserved from the supplied design.

## Project structure

- `frontend/` — static app. Deploy the **contents** of this folder to a static host.
- `server/` — optional Node.js API for accounts, manual cloud sync, leaderboard and rate-limited server-side AI study search.

## Run locally

Open `frontend/index.html` in a modern browser. Watchly works in local-only mode using browser storage. Use Statistics → Export Backup to download a JSON backup.

## Enable accounts, cloud sync, leaderboard and AI search

The backend is separate from the static frontend. A Render Blueprint is included at the repository root (`render.yaml`) to configure the API, health check, generated JWT secret and persistent SQLite disk. In Render, create a **Blueprint** from this repository and review the service before applying it. The blueprint uses a paid Starter web service plus a persistent disk; do not deploy it unless you are comfortable with the hosting charges shown by Render.

1. Deploy the `server` folder to a Node.js host running Node 20 or newer.
2. Configure environment variables using `server/.env.example`:
   - `JWT_SECRET`: random secret of at least 32 characters.
   - `FRONTEND_ORIGIN`: exact HTTPS origin of your deployed frontend.
   - `DATABASE_PATH`: location on a persistent disk/volume.
   - `GEMINI_API_KEY`: needed to enable Watchly's AI study search. Keep this secret on the server only.
   - `GEMINI_MODEL`: optional; defaults to `gemini-2.5-flash`.
3. Run `npm install`, then `npm start` from the server directory.
4. Check `https://YOUR-API-HOST/api/health`; it should return an `ok: true` response.
5. Set `apiBaseUrl` in `frontend/config.js` to your API origin (do not append `/api`):
   ```js
   window.STANDBY_CONFIG = { apiBaseUrl: "https://YOUR-API-HOST" };
   ```
6. Deploy only the contents of `frontend/` to the static host.
7. In Watchly, open Statistics → Account / Sync, create an account or sign in, then choose **Sync this device**. The Global Board displays real users who have synced data.

## Important deployment notes

- Use HTTPS for both frontend and API.
- Use persistent disk storage for SQLite. Ephemeral filesystems may erase accounts and backups after a restart or redeploy.
- Set `FRONTEND_ORIGIN` to the exact deployed frontend origin. Include any custom domain as another comma-separated origin.
- Cloud sync is manual, not automatic. The merge uses the higher value for overlapping daily totals to reduce accidental double-counting; minutes studied on two devices on the same date may therefore not add together.
- The API does not provide password reset or email verification. Do not reuse a password from another important account.
- The AI study-search endpoint is rate-limited and can answer open-ended study questions in Watchly's concise answer / flow / takeaway format. It uses the Gemini API; it is not a guaranteed live web-search engine and may not know breaking or newly published information.

## Security and limitations

This is a starter backend, not a fully audited production identity platform. JWT access tokens are held in sessionStorage for the current browser tab session. Use a trusted host, persistent storage, strong secrets and HTTPS. Never publish `.env`, database files, API keys or private backups.

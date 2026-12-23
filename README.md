# TeamHub — Private Trip Manager

A shared, real-time daily trip manager for logistics & transport teams. Built with **Node.js 22**, **built-in SQLite (`node:sqlite`)**, **Express**, **WebSockets**, real file/voice uploads, private passcode auth, and **PWA** installability.

## What's Included

- **First-run private workspace setup** — No default demo passcode shown on the login screen. Create your workspace name and private passcode (min 6 chars, hashed with `scrypt` + random salt).
- **Real-time multi-user sync** — Every trip creation, notepad edit, chat message, photo/video, voice note, and alert syncs instantaneously across all connected team phones and desktops over WebSockets (`/ws`).
- **Conflict-safe 14-field trip notepad** — Concurrent field edits merge atomically on the server so two teammates editing different fields on the same trip never overwrite each other. `Balance` auto-calculates from `Total hire - Advance - Mamul`.
- **Real photos, videos & voice notes** — Stored on disk inside `DATA_DIR/uploads/` (max 25 MB each) and served only to authenticated team members. Voice notes record real audio via `MediaRecorder`.
- **Server-side incomplete-trip reminders** — Runs on the server (default every 4 hours) so reminders still trigger even when tabs are closed, plus a manual **Remind Now** button.
- **PWA installable** — Open on Android/iOS and tap **Add to Home Screen** for a full-screen mobile app experience.
- **JSON backup export & restore** — Download or restore full team backups anytime from **Team Settings**.

## Run Locally

Requires **Node.js 22.5+**.

```bash
npm install
npm start
```

Open `http://localhost:8080`. On first visit, complete the **Set Up Team Workspace** screen to create your private passcode.

Optional environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | HTTP/WebSocket port |
| `DATA_DIR` | `./data` | Directory for `teamhub.db` and `uploads/` |
| `TEAM_PASSCODE` | *(unset)* | Optional initial passcode (used only if none is saved yet) |
| `WORKSPACE_NAME` | `TeamHub` | Optional initial workspace name |
| `FORCE_SECURE_COOKIES` | `0` | Set to `1` behind HTTPS (already set in `render.yaml`) |

## Deploy to Render (Recommended — Persistent SQLite & Media Disk)

1. Push this repo to **GitHub**.
2. In [Render](https://render.com), click **New → Blueprint** and select the repo.
3. Render reads `render.yaml` and automatically provisions the Docker service + a persistent disk at `/app/data`.
4. Open the generated `https://...onrender.com` URL and complete first-time setup with your private team passcode.
5. Share that URL and passcode with your team. Each member can tap **Add to Home Screen** on their phone.

> **Why Render / Railway / Fly.io instead of Vercel/Netlify?**  
> Vercel and Netlify are serverless platforms that do not keep persistent local SQLite databases, uploaded media files, or long-lived WebSocket connections between requests.

## Deploy with Docker (VPS / Railway / Fly.io)

```bash
docker build -t teamhub .
docker run -d \
  --name teamhub \
  -p 8080:8080 \
  -v teamhub-data:/app/data \
  --restart unless-stopped \
  teamhub
```

Put HTTPS in front of port `8080` (Caddy, Nginx, Cloudflare Tunnel, Railway, or Fly.io) so microphone recording (`MediaRecorder`), PWA install, and secure cookies work on mobile browsers.

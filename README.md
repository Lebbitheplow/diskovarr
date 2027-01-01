<div align="center">

<img src="docs/banner.png" width="840" alt="Diskovarr — personalized media discovery & management for Plex and Jellyfin">

<br>

[![Version](https://img.shields.io/github/v/release/Lebbitheplow/diskovarr?style=for-the-badge&labelColor=0f0f0f&color=e5a00d&label=release)](https://github.com/Lebbitheplow/diskovarr/releases)
[![Docker Pulls](https://img.shields.io/docker/pulls/lebbi/diskovarr?style=for-the-badge&logo=docker&logoColor=white&label=docker%20pulls&labelColor=0f0f0f&color=e5a00d)](https://hub.docker.com/r/lebbi/diskovarr)
[![License](https://img.shields.io/badge/license-MIT-e5a00d?style=for-the-badge&labelColor=0f0f0f)](#license)
[![Stars](https://img.shields.io/github/stars/Lebbitheplow/diskovarr?style=for-the-badge&logo=github&logoColor=white&labelColor=0f0f0f&color=e5a00d)](https://github.com/Lebbitheplow/diskovarr/stargazers)

**Discover what to watch next · Review and rate content · Request missing titles · Automate your library**

<sub><a href="#why-diskovarr">Why</a> · <a href="#features">Features</a> · <a href="#notifications">Notifications</a> · <a href="#requirements">Requirements</a> · <a href="#installation">Installation</a> · <a href="#configuration">Configuration</a></sub>

<br>

<img src="docs/screenshots/home.png" width="900" alt="Diskovarr home screen">

</div>

> **v2.0.0 — React Edition** is now the default release. The user-facing UI has been fully rewritten as a React SPA backed by the existing Express API. Existing Docker users can upgrade with a single `docker compose pull && docker compose up -d` — **all SQLite data, sessions, watch history, and admin settings are preserved**. See [Upgrading from v1.x](#upgrading-from-v1x) for details.

---

## Why Diskovarr

Diskovarr is the central hub for discovering, managing, and automating your media library — on **Plex, Jellyfin, or both side by side**. It learns what you enjoy from your watch history, surfaces personalized recommendations, and gives you the tools to request, review, and automate content acquisition and retention.

<table>
<tr>
<td width="33%" valign="top" align="center">
<img src="docs/icons/discovery.svg" width="42" alt=""><br><br>
<b>Personalized Discovery</b><br>
<sub>Recommendations scored from your Plex (Tautulli) and Jellyfin watch history across genre, director, cast, studio, decade, and star ratings.</sub>
</td>
<td width="33%" valign="top" align="center">
<img src="docs/icons/reviews.svg" width="42" alt=""><br><br>
<b>Reviews &amp; Social</b><br>
<sub>Rate and review any title, engage with other users, and share review cards that sync back to your Plex profile.</sub>
</td>
<td width="33%" valign="top" align="center">
<img src="docs/icons/requests.svg" width="42" alt=""><br><br>
<b>Requests &amp; Acquisition</b><br>
<sub>Request missing content with full queue management, and connect any Overseerr-compatible tool in your stack.</sub>
</td>
</tr>
<tr>
<td width="33%" valign="top" align="center">
<img src="docs/icons/automation.svg" width="42" alt=""><br><br>
<b>Automation &amp; Monitoring</b><br>
<sub>Auto-request, auto-delete, and monitoring profiles automate the full content lifecycle without manual work.</sub>
</td>
<td width="33%" valign="top" align="center">
<img src="docs/icons/admin.svg" width="42" alt=""><br><br>
<b>Administration</b><br>
<sub>Per-user settings, multi-channel notifications, broadcasts, and every integration configured from the UI.</sub>
</td>
<td width="33%" valign="top" align="center">
<img src="docs/icons/notifications.svg" width="42" alt=""><br><br>
<b>Notifications</b><br>
<sub>Delivery via Discord, Telegram, Slack, Pushover, Email, and more — bundled, deduplicated, and per-user.</sub>
</td>
</tr>
</table>

### <img src="docs/icons/discovery.svg" width="20" alt=""> Personalized Discovery

* **Smart recommendations** — scored from your Plex (via Tautulli) and Jellyfin watch history across genre, director, cast, studio, decade, and star ratings
* **Plex and Jellyfin side by side** — run either server or both; a nav toggle switches which library you are browsing, and linked accounts share one combined watch profile
* **Personalized feeds** — four curated carousels (Top Picks, Movies, TV Shows, Anime) that adapt as you watch
* **Recommendation context** — every suggestion includes reason tags so you understand why a title made the cut
* **Blacklists** — exclude genres, franchises, or specific titles to refine what surfaces in your feeds

### <img src="docs/icons/reviews.svg" width="20" alt=""> Reviews &amp; Social

* **Ratings and reviews** — rate and write reviews for any title in your library
* **Social engagement** — comment on and react to other users' reviews
* **Shareable review cards** — generate share-ready cards with open graph images
* **Plex sync** — ratings sync back to your Plex profile

### <img src="docs/icons/requests.svg" width="20" alt=""> Requests &amp; Acquisition

* **Request workflows** — request missing content with full queue management, approvals, and status tracking
* **Overseerr-compatible API** — connect Agregarr, DUMB, Homarr, and any Overseerr-compatible tool
* **DUMB/Riven integration** — browse Torrentio results, check Real-Debrid cache status, and inject torrents directly
* **YouTube series via Tuberr** — search TVDB-only web series, request them with a "Download via YouTube" option, and let Sonarr grab episodes through yt-dlp (see [Tuberr](#tuberr-youtube-series-through-sonarr))
* **Auto-request automation** — set profiles that automatically request content matching your criteria

### <img src="docs/icons/automation.svg" width="20" alt=""> Automation &amp; Monitoring

* **Auto-request profiles** — define rules that automatically request content from your watchlist, recommendations, or other sources
* **Auto-delete profiles** — set criteria-based deletion rules for content no longer needed, limited to the library folders you pick. Titles from Riven are removed from the debrid account too, and Plex's trash is emptied afterwards
* **Monitoring profiles** — track specific content, genres, or franchises and trigger actions when conditions are met
* **Library lifecycle management** — automate the full content lifecycle from discovery through acquisition to removal

### <img src="docs/icons/admin.svg" width="20" alt=""> Administration

* **User management** — per-user settings, request limits, auto-approve overrides, and bulk actions
* **Notifications** — multi-channel delivery via Discord, Pushover, Telegram, Slack, Email, and more
* **Broadcasts** — compose rich-text announcements to all users from the admin panel
* **Connection management** — configure all integrations from the UI with no file edits or restarts

---

## Features

### <img src="docs/icons/discovery.svg" width="20" alt=""> Diskovarr (Home)
Personalized recommendations in four carousels — **Top Picks, Movies, TV Shows, Anime** — scored from your Tautulli watch history. Each section is a paginated 2-row carousel with a ↺ shuffle button. Scores factor in genre, director, cast, studio, decade, and star ratings. Cards show reason tags ("Because you like Sci-Fi", "Directed by X") and open a full detail modal with poster, Rotten Tomatoes scores, cast/director credits, and watchlist/dismiss actions.

### <img src="docs/icons/requests.svg" width="20" alt=""> Requests
Content not yet in your Plex library, scored by the same preference engine. Requires a free TMDB API key and at least one request service (Overseerr, Radarr, or Sonarr). Cards show why each title was recommended; the Request button routes to whichever service is enabled. Unreleased titles are automatically excluded. When a requested title appears in the library, the requester gets a bell notification plus optional Discord and Pushover delivery, and the title is added to their watchlist unless they unticked that box in the request dialog.

### <img src="docs/icons/filter.svg" width="20" alt=""> Filter (Diskovarr View)
Full library browser with filters for type, decade, genre, minimum rating, and sort order. Watched items are always included and shown with a green checkmark badge on their poster.

### <img src="docs/icons/watchlist.svg" width="20" alt=""> Watchlist
Syncs to the native **Plex.tv Watchlist** by default. Server owners can switch to **Playlist mode** (a private server-side playlist) — useful when the Plex Watchlist triggers download automation like pd_zurg.

### <img src="docs/icons/queue.svg" width="20" alt=""> Queue
Request queue for all users. Users view and manage their own requests. Admins and elevated users can approve, deny (with optional note), edit, or delete any request. Filter tabs include All, Pending, Requested, Approved, Available (requests whose content has arrived in the library), and Denied. Column headers are clickable to sort by title, user, type, age, or status. **v2.0.0** adds server-side search and user/date-range filters across the full result set, plus bulk-select checkboxes for batch actions. Admins can set per-user request limits and auto-approve overrides.

### <img src="docs/icons/issues.svg" width="20" alt=""> Issues
Report problems with library items directly from any detail modal — broken file, wrong metadata, audio sync, etc. TV shows include a scope selector: Entire Series, Specific Season, or Specific Episode. Submitted issues appear at `/issues`; admins resolve or close them with an optional note delivered back to the reporter as a notification. **v2.0.0** adds the same server-side search, filtering, and bulk-select tooling as the Queue page.

### <img src="docs/icons/reviews.svg" width="20" alt=""> Reviews
Write reviews and assign star ratings for any title in your library. Review the work of other users with threaded comments and reactions. Share standout reviews with generated open graph cards that render beautifully in chat apps and social feeds. Your ratings sync back to Plex, and your review history is available for browsing at any time.

### <img src="docs/icons/history.svg" width="20" alt=""> Watch History
Your watch history syncs from Tautulli and powers every recommendation Diskovarr makes. Browse what you've watched, track viewing statistics, and see how your preferences shape your personalized feeds. The more you watch, the better Diskovarr understands what you'll enjoy next.

### <img src="docs/icons/blacklists.svg" width="20" alt=""> Blacklists
Fine-tune your recommendations by blacklisting genres, franchises, or specific titles you never want to see again. Blacklisted content is excluded from your recommendation feeds, request suggestions, and automated profiles, ensuring your discovery experience stays relevant.

### <img src="docs/icons/automation.svg" width="20" alt=""> Automations
Set and forget your library management. Create auto-request profiles that automatically request content matching your criteria, auto-delete profiles that remove content no longer needed, and monitoring profiles that watch for specific conditions and trigger actions. Automations give admins full lifecycle control over content acquisition and retention without manual intervention.

### <img src="docs/icons/settings.svg" width="20" alt=""> User Settings
Each user can configure: region, language, notification preferences (per event type), personal Discord User ID or Pushover key, auto-request-from-watchlist options, blacklist preferences, review settings, and personal monitoring profiles.

### <img src="docs/icons/admin.svg" width="20" alt=""> Admin Panel
Two-tab panel at `/admin`:

- **Settings** — library sync controls, per-user watch sync, cache management, server owner, watchlist/playlist mode, theme color (8 presets + color wheel), app public URL, and full per-user settings with action buttons (re-sync, clear watched, clear dismissals, clear requests)
- **Connections** — configure Plex, Jellyfin, Tautulli, TMDB, Overseerr, Radarr, Sonarr, and DUMB/Riven with masked API key fields, test buttons, and slide toggles — no file edits or restarts needed
- **DUMB/Riven torrent browser** — search any title, browse Torrentio results with Real-Debrid cache status, and inject a torrent directly into Riven from the admin panel. Includes a season selector for TV shows and manual magnet paste fallback.
- **Guided DUMB setup (Admin → Setup)** — a five-step wizard that installs and wires a [DUMB Traktless](https://github.com/Lebbitheplow/DUMB-traktless) stack: detects a running DUMB (or writes the compose file and starts the container when Docker is reachable), validates your AllDebrid key (or Real-Debrid, with a fewer-results warning; RD is served by Zurg instead of Decypharr), lets you pick extra apps (Zilean, Sonarr, Radarr, Prowlarr, Seerr, Tautulli, Riven UI), then has DUMB install everything, feed Riven your TMDB key (TVDB uses Riven's bundled key) and Plex, provision the Riven ↔ Diskovarr request bridge, and push the new URLs/API keys into Connections. Finally it adds the symlink library folders to your Plex movie/TV libraries with debrid-friendly scan settings (no preview thumbnails, TV intro/credits detection off, partial scans on, auto-empty-trash off) — or prints exact instructions if you'd rather do it by hand. Needs the Traktless fork's `/diskovarr/provision` API.
- **DUMB request polling** — enable in Admin → Connections → DUMB/Riven → DUMB Integration. Riven (inside DUMB) connects to Diskovarr as its Overseerr source with your Diskovarr URL and the **DUMB bridge key**, a separate 68-character key Diskovarr keeps for DUMB; the guided setup (Admin → Setup) hands it to DUMB, which puts it in Riven's Overseerr settings. Riven rejects keys of any other length, so the 64-character Compat Key (Admin → General) works for other Overseerr clients but not for Riven. In Pull mode Riven polls `/api/v1/request?filter=approved`, and requests are marked available once the content reaches your library. In Push mode Diskovarr pushes IMDB IDs directly to Riven on approval (original behaviour).
- **Overseerr-compatible API** — Diskovarr exposes a full Overseerr-compatible API at `/api/v1/`. Any app that supports Overseerr — including **Agregarr**, **DUMB**, and **Homarr** — can connect using your Diskovarr URL and the Compat Key from Admin → General (Riven inside DUMB uses the DUMB bridge key instead, see above). Agregarr service accounts are created automatically; their requests appear in the queue with a bot badge. v2.0.0 significantly expanded this compatibility surface (40+ new endpoints).
- **Overseerr API: permissions** — new service accounts get Overseerr's default permission (Request) unless the app sets its own. As in Overseerr, a request is refused with 403 when the account making it lacks Request (or Request Movies / Request Series for that type); with an app key plus `X-API-User`, that is the impersonated account. Auto-Approve or Manage Requests alone don't count, and an app key without `X-API-User` acts as admin. Upgrading grants Request once to existing accounts that had no permissions. Whether a request is auto-approved still follows Diskovarr's own auto-approve settings, not the account's permissions.
- **Overseerr API: media ids** — `media.id` is not the TMDB id: it is 1,000,000,000 + the TMDB id for movies and 1,500,000,000 + the TMDB id for shows, so it can never be mistaken for a request id or name the wrong type. `media.tmdbId` still carries the TMDB id, and `/movie/:id`, `/tv/:id` and `POST /request` still take TMDB ids. The `/media/:id` routes and `POST /issue` accept either form; a bare TMDB id shared by a movie and a show needs `?mediaType=movie|tv`. `DELETE /request/:id` with a media id deletes every request for that title (needs Manage Requests). With the DUMB bridge key, a plain id only deletes a request DUMB filed itself, so the TMDB ids older Riven versions stored can't remove anyone else's request. `GET /request` returns up to 10,000 requests per page, enough for Riven's single `take=10000` poll. **Before upgrading:** the page used to stop at 1,000 requests, so Riven may never have seen older approved requests. Its first poll after the upgrade sees every approved request that isn't in your library yet, and Riven starts scraping and downloading any it hasn't picked up before, possibly hundreds at once. Filter the Queue to Approved and delete stale requests first (for example, ones left behind by retired Agregarr service accounts).
- **Broadcast notifications (v2.0.0)** — a rich-text editor in the admin panel lets you compose announcements with bold, italic, strikethrough, and inline code. Markdown is automatically stripped or translated per-channel for Discord and Pushover.
- **Automation management** — create, edit, and monitor auto-request profiles, auto-delete profiles, and content monitoring rules from the admin panel. Configure triggers, criteria, and action targets without touching configuration files.

<div align="center">
<img src="docs/screenshots/admin.png" width="760" alt="Admin panel — General settings and theme color">
</div>

---

## Notifications

Configure from **Admin → Notifications**. Multiple events of the same type within an hour are bundled into a single message ("Dune approved and 2 other titles"), with the first title's poster embedded full-width. External sends are skipped if the user already read the bell notification in-app.

<div align="center">

![Discord](https://img.shields.io/badge/Discord-5865F2?style=flat-square&logo=discord&logoColor=white)
![Telegram](https://img.shields.io/badge/Telegram-26A5E4?style=flat-square&logo=telegram&logoColor=white)
![Slack](https://img.shields.io/badge/Slack-4A154B?style=flat-square&logo=slack&logoColor=white)
![Pushover](https://img.shields.io/badge/Pushover-249DF1?style=flat-square&logoColor=white)
![Pushbullet](https://img.shields.io/badge/Pushbullet-4AB367?style=flat-square&logo=pushbullet&logoColor=white)
![Email](https://img.shields.io/badge/Email-e5a00d?style=flat-square&logo=maildotru&logoColor=white)
![ntfy](https://img.shields.io/badge/ntfy-338574?style=flat-square&logo=ntfy&logoColor=white)
![Gotify](https://img.shields.io/badge/Gotify-17A2B8?style=flat-square&logo=gotify&logoColor=white)
![WebPush](https://img.shields.io/badge/WebPush-6b7280?style=flat-square)
![Webhook](https://img.shields.io/badge/Webhook-6b7280?style=flat-square)

</div>

**Discord** — two modes:
- *Webhook* — posts to a shared channel; users can optionally add a personal webhook for private delivery
- *Bot Token* — DMs each user directly; users enter their Discord User ID in their settings; an optional toggle also mirrors admin-type events to a shared channel webhook

**Pushover** — enter your Pushover app token and user/group key; per-user keys can be set in each user's settings for individual delivery.

**Additional channels** — Telegram, Pushbullet, Email, WebPush, Webhook, Slack, Ntfy, and Gotify are also supported for broad notification coverage.

**Event types:** request pending · auto-approved · approved · denied · available in library · processing failed · issue reported · issue status updated · automation triggered · monitoring alert

> v2.0.0 adds Plex Server-Sent Events (SSE) for recently-added media detection, complementing the WebSocket sync introduced in v1.17.11.

---

## Requirements

Diskovarr integrates with your existing media stack to deliver personalized discovery, request management, and library automation. At minimum you need **one media server — Plex (with Tautulli for watch history) or Jellyfin**. Optional integrations extend the platform into content acquisition, collection management, and torrent automation.

- **[Docker](https://docs.docker.com/get-docker/)** (recommended) or Node.js ≥ 23.4.0
- **[Plex Media Server](https://www.plex.tv/media-server-downloads/)** — local network access required (optional if you run Jellyfin)
- **[Tautulli](https://github.com/Tautulli/Tautulli)** — provides Plex watch history used for preference scoring; required only for Plex
- **[Jellyfin](https://jellyfin.org/)** — optional alternative or addition to Plex; watch history comes from the Jellyfin API directly, so Tautulli is not needed
- Optional: free [TMDB API key](https://www.themoviedb.org/settings/api) to enable the Requests tab
- Optional request routing: **[Overseerr](https://github.com/sct/overseerr)** · **[Radarr](https://github.com/Radarr/Radarr)** · **[Sonarr](https://github.com/Sonarr/Sonarr)**
- Optional collection management: **[Agregarr](https://github.com/agregarr/agregarr)**
- Optional torrent management: **[DUMB](https://github.com/I-am-PUID-0/DUMB)** (Riven + Real-Debrid) — torrent browser and request polling

> Diskovarr is designed for a single media server (or one Plex plus one Jellyfin server) and its users. Plex users must be members of your configured Plex server — the app verifies membership during OAuth sign-in. Jellyfin users sign in with their Jellyfin username and password against your configured server.

---

## Installation

### Upgrading from v1.x

If you already run Diskovarr v1.x via Docker, the v2.0.0 upgrade is a drop-in:

```bash
docker compose pull && docker compose up -d
# or, for a plain `docker run` deployment:
docker pull lebbi/diskovarr:latest && docker restart diskovarr
```

The image name (`lebbi/diskovarr`), the exposed port (`3232`), and the persistent data volume (`/app/data`) are unchanged. Your SQLite database, sessions, watch history, and all admin settings are preserved. No `.env` changes are required.

A few things to know:

- **`PLEX_SERVER_NAME` is now optional.** The server name is auto-fetched from the Plex API. Leaving the variable in your `.env` or `docker-compose.yml` is harmless.
- **First load may be slow.** v2.0.0 introduces a new `discover_pool_cache` table that starts empty after upgrade; the home page may take 30–120 seconds to populate recommendations the first time, then is instant.
- **Sign in once.** The session cookie name changed; some users may need to sign in again after the first upgrade.
- **New optional env vars** — `TMDB_API_KEY` (Requests tab), `RIVEN_SETTINGS_PATH` (DUMB/Riven), and `APP_URL` (Plex OAuth callback URL when running behind a reverse proxy) are all optional. Set them only if you want the corresponding features.

### <img src="docs/icons/install.svg" width="20" alt=""> Docker Hub (easiest)

```bash
docker pull lebbi/diskovarr:latest

docker run -d --name diskovarr \
  -p 3232:3232 \
  -v $(pwd)/data:/app/data \
  -e SESSION_SECRET=changeme \
  -e ADMIN_PASSWORD=changeme \
  -e PLEX_URL=http://your-plex-ip:32400 \
  -e PLEX_TOKEN=your_plex_token \
  lebbi/diskovarr:latest
```

**Update:** `docker pull lebbi/diskovarr:latest && docker restart diskovarr`

### <img src="docs/icons/install.svg" width="20" alt=""> Docker Compose (recommended for production)

```bash
curl -o docker-compose.yml https://raw.githubusercontent.com/Lebbitheplow/diskovarr/master/docker-compose.yml
# Edit environment variables in docker-compose.yml
docker compose up -d
```

**Update:** `docker compose pull && docker compose up -d`

Open `http://your-server:3232`. The library syncs from your media server on first startup (30–60 seconds). Subsequent starts load from the local cache instantly.

> The `./data` volume contains the SQLite databases — don't delete it between updates.

### <img src="docs/icons/stack.svg" width="20" alt=""> Bare Metal (Node.js)

v2.0.0 is a two-package layout: the React frontend at the repo root and the Express server under `server/`. Build the frontend once, then run the server.

```bash
git clone https://github.com/Lebbitheplow/diskovarr
cd diskovarr

# Install dependencies (frontend + backend)
npm install
cd server && npm install && cd ..

# Configure the backend
cp server/.env.example server/.env
# Edit server/.env and fill in your media server credentials

# Build the React frontend
npm run build

# Start the server
cd server && node server.js
```

The app listens on `http://localhost:3232`.

<details>
<summary>Run as a systemd service</summary>

```ini
[Unit]
Description=Diskovarr
After=network.target

[Service]
Type=simple
User=your-user
WorkingDirectory=/path/to/diskovarr/server
ExecStart=/usr/bin/node server.js
Restart=on-failure
RestartSec=5
EnvironmentFile=/path/to/diskovarr/server/.env
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now diskovarr
```
</details>

### <img src="docs/icons/config.svg" width="20" alt=""> Jellyfin

Diskovarr runs against Jellyfin as an alternative to Plex, or alongside it. Configure it in *Admin → Connections → Jellyfin*: the server address, an API key (**Jellyfin → Dashboard → API Keys**), then **Test** and flip the toggle. The first save pulls the library and every user's watch data immediately. After that, new items arrive in real time over Jellyfin's notification socket, a light poll every 10 minutes catches anything the socket missed, the whole library re-syncs every 6 hours, and user watch data mirrors every 15 minutes.

What you get:

* **Library sync** — movies and shows from Jellyfin Movies, Shows and mixed "Movies and Shows" libraries land in the same library the Plex sync fills, tagged `source = jellyfin`. Pick which libraries sync in *Admin → General → Synced Libraries*. A new episode refreshes its show, so a request for a missing season completes when the episodes arrive. Libraries deleted in Jellyfin drop out at the next full sync. Posters and user avatars proxy through Diskovarr, so a LAN-only Jellyfin server is never exposed to the browser.
* **Sign in with Jellyfin** — the login page gains a username/password form (Jellyfin has no OAuth or central account service). Only the providers you have configured are shown, so a Jellyfin-only install never mentions Plex.
* **Watch history without Tautulli** — the admin API key mirrors every user's played items, in-progress items and likes. Jellyfin's core API keeps only each title's played state and latest play date, not a log of every play, so Diskovarr builds per-play history from two sources:
  * its **live session tracker**, which records each play while Diskovarr is running (real playing time, with pauses and seeks excluded);
  * the **[Playback Reporting](https://github.com/jellyfin/jellyfin-plugin-playbackreporting)** plugin, if installed, which also supplies past plays.

  Without either, a title's history is one entry at its latest play date, with its runtime as the duration. Older rewatches and abandoned plays can't be reconstructed, which affects Wrapped and Popular. *Wrapped → Refresh Jellyfin history* (admin) runs the sync now and reports which kind of history the server provides.
* **Favorites as the watchlist** — Jellyfin Favorites mirror both ways with the Diskovarr watchlist. Favorites can only hold titles already on the server, so watchlist auto-requests, which need a cloud watchlist, stay Plex-only.
* **Ratings** — review ratings sync back as a like (3.5★ and up) or dislike (2★ and below); ratings in between clear it. Jellyfin likes and dislikes feed recommendations. Jellyfin has no star ratings, so exact ratings live only in Diskovarr.
* **Account linking** — users connect their Plex and Jellyfin accounts from *Settings → Media Server Accounts* (one Jellyfin account per Plex account). Signing in with either account then lands in the same profile, and the two histories merge into one preference model, so what you watch on one server improves recommendations on the other. Unlinking takes effect in every signed-in browser at once.
* **Source toggle** — with both servers configured, a **Plex / Jellyfin** switch appears in the navigation bar. Recommendations, popular rows, search, and in-library availability follow the selection, which is remembered per user.
* **Play on device and Watch Together** — both work with Jellyfin clients that accept remote control.
* **Collections** — monitored lists and category packs can mirror to Jellyfin collections (BoxSets), with summary, item order (list order, oldest release first, or title), library order, and pack artwork. The Wrapped "top titles" playlist can be created on either server.

`JELLYFIN_URL`, `JELLYFIN_EXTERNAL_URL`, and `JELLYFIN_API_KEY` can also be set as environment variables; the values saved in Admin → Connections take precedence. The server address is for API calls and may use a Docker service name. Set **Browser URL** to the address users can open, including any base path, for Play links. Without a Browser URL, Play links are hidden; the internal API address is never used as a browser destination.

Still Plex-only:

* the Plex.tv Watchlist and watchlist auto-requests;
* collection options a shared BoxSet can't express: Home/Recommended promotion, home position, the per-viewer "unwatched only" filter, newest-first orders, and the episode-level *New Episodes* category;
* the DUMB setup wizard's library provisioning (add the Riven folders to Jellyfin by hand).

### <img src="docs/icons/tuberr.svg" width="20" alt=""> Tuberr (YouTube series through Sonarr)

Tuberr is an optional companion service (in `tuberr/`) that lets Sonarr search and download YouTube web series — shows that have TVDB entries but no torrent/usenet releases. It presents itself to Sonarr as a **Torznab indexer** plus a **qBittorrent-compatible download client**, and downloads the actual videos with `yt-dlp`. Sonarr handles naming/import as usual, so files land in your library with proper `Series - SxxEyy - Title` names.

How it fits together:

1. You request a TV show in Diskovarr and pick **Download via: YouTube** (plus the source channel).
2. Diskovarr adds the series to Sonarr with the `yt` tag and registers a series↔channel mapping in Tuberr.
3. Tuberr matches TVDB episodes to channel videos (title/date/number/duration scoring, YouTube Data API). Review or correct matches via **Manage Series** in *Admin → Connections → YouTube (Tuberr)*.
4. Sonarr searches its `yt`-tagged indexer (Tuberr), grabs the fake "release", hands it to the Tuberr download client, yt-dlp downloads the video, and Sonarr imports it.

Setup — **Docker (zero extra steps)**: Tuberr is bundled in the Diskovarr image and starts with the container, pairing itself in Admin → Connections automatically (disable with `TUBERR_ENABLED=false`). Expose port 9832 so Sonarr can reach it, and mount a downloads dir Sonarr also sees (set `TUBERR_DOWNLOADS_DIR` to that path — same-path mounts in both containers avoid remote path mappings). Then the whole setup is: set the Tuberr address to a LAN IP Sonarr can reach, paste a YouTube API key, click **Set up Sonarr** (creates the tagged indexer + download client in Sonarr for you), and flip the toggle.

**Bare metal**: Diskovarr supervises the bundled `tuberr/` instance itself — it starts Tuberr when the YouTube toggle is on, stops it when the toggle is off, restarts it with backoff if it crashes, and shuts it down with the server. You only need to install its dependencies once:

```bash
cd tuberr && npm install
# then enable YouTube (Tuberr) in Admin → Connections — Diskovarr launches it on port 9832
# the API key is generated on first boot and saved to tuberr/data/api_key.txt (owner-only; it is not logged)
```

Set `TUBERR_DOWNLOADS_DIR` in the Diskovarr server's environment (the child process inherits it). Supervision is skipped when `TUBERR_URL` points at an external instance, or when `TUBERR_MANAGED=0`.

The same key authenticates Diskovarr, Sonarr's Torznab indexer, and Sonarr's qBittorrent download client (as its password). You only need to fetch it from `api_key.txt` once — after pairing Diskovarr, the Connections page can reveal and copy it, and **Set up Sonarr** handles the Sonarr side (the ⓘ icon on the YouTube section has the full step-by-step). **Regenerate key** (in the ⓘ panel of the YouTube section) rotates it in Tuberr and Diskovarr and re-runs **Set up Sonarr**, so both Sonarr entries pick up the new key.

Requirements: Node ≥ 23.4 and a free YouTube Data API v3 key. **yt-dlp is self-managed** — Tuberr downloads the official standalone binary into `data/bin/` on first start and self-updates it daily (distro packages go stale and get 403'd by YouTube). Set `YTDLP_PATH` only if you want to manage your own binary. Mappings also refresh themselves every 6 hours (new TVDB episodes + new channel uploads are re-matched automatically), so monitored series pick up new episodes through Sonarr's regular RSS sync with no manual steps.

In **Sonarr** (both tagged `yt` so only YouTube series use them):
* *Settings → Download Clients → add qBittorrent*: host/port of Tuberr (9832), username `tuberr`, password = Tuberr's API key, category `tv-youtube`, tag `yt`. (Tuberr's download API rejects any other credentials. Older Tuberr builds accepted anything, so a hand-made client entry needs this password after upgrading — the entry created by **Set up Sonarr** is updated automatically.)
* *Settings → Indexers → add Torznab*: URL `http://tuberr-host:9832/torznab`, API key = Tuberr's key, tag `yt`.

In **Diskovarr** (*Admin → Connections → YouTube (Tuberr)*): Tuberr address + API key, your YouTube Data API key, then flip the toggle. The toggle gates everything — TVDB search results, the YouTube downloader option, and the Manage Series view — so admins who don't want it can leave it off. Sonarr credentials and the YouTube key are pushed to Tuberr automatically when you save.

<details>
<summary>Run Tuberr as a standalone systemd service</summary>

Only needed if you run Tuberr on a **different host** from Diskovarr, or you have set `TUBERR_MANAGED=0`. If Diskovarr is supervising the bundled instance (the default on bare metal), leave this unit disabled — two copies will fight over port 9832.

```ini
[Unit]
Description=Tuberr - YouTube downloader for Sonarr
After=network.target

[Service]
Type=simple
User=your-user
WorkingDirectory=/path/to/diskovarr/tuberr
ExecStart=/usr/bin/node server.js
Environment="TUBERR_DOWNLOADS_DIR=/path/sonarr/can/read"
Restart=on-failure
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```
</details>

### <img src="docs/icons/install.svg" width="20" alt=""> Build the Docker image locally

```bash
docker build -t diskovarr:dev .
docker run --rm -p 3232:3232 \
  -v $(pwd)/data:/app/data \
  --env-file server/.env \
  diskovarr:dev
```

The root `Dockerfile` is a multi-stage build: stage 1 builds the React frontend with Vite, stage 2 bundles the build into the Express server runtime. The published `lebbi/diskovarr:latest` image is built the same way on a `v*` git tag via GitHub Actions.

---

## Configuration

All runtime settings are read by the Express server from environment variables. Bare-metal installs read them from `server/.env`; Docker users typically set them via `environment:` in `docker-compose.yml`. See `server/.env.example` for an annotated template.

### <img src="docs/icons/config.svg" width="20" alt=""> Required

| Variable | Description |
|---|---|
| `PLEX_URL` | Local URL of your Plex server, e.g. `http://192.168.1.x:32400` (omit for a Jellyfin-only install) |
| `PLEX_TOKEN` | Plex admin token — used for library fetching and poster proxy |
| `PLEX_SERVER_ID` | Plex machine identifier (`http://your-plex:32400/identity` → `machineIdentifier`) |
| `ADMIN_PASSWORD` | Password for the `/admin` panel |
| `SESSION_SECRET` | Long random string used to sign session cookies (at least 32 chars recommended) |

### <img src="docs/icons/settings.svg" width="20" alt=""> Optional

| Variable | Description |
|---|---|
| `PLEX_SERVER_NAME` | Display name for the OAuth sign-in flow. Auto-fetched from Plex if omitted. |
| `TAUTULLI_URL` | Tautulli URL (can also be set in Admin → Connections) |
| `TAUTULLI_API_KEY` | Tautulli API key |
| `PLEX_MOVIES_SECTION_ID` | Movies library section ID (default: `1`) |
| `PLEX_TV_SECTION_ID` | TV/Anime library section ID (default: `2`) |
| `PORT` | Port to listen on (default: `3232`) |
| `TMDB_API_KEY` | TMDB API key for metadata; enables the Requests tab |
| `RIVEN_SETTINGS_PATH` | Path to Riven `settings.json`; enables DUMB/Riven integration (default: `/opt/riven/settings.json`) |
| `JELLYFIN_URL` | Jellyfin server URL, e.g. `http://192.168.1.x:8096` (can also be set in Admin → Connections) |
| `JELLYFIN_EXTERNAL_URL` | Browser-reachable Jellyfin URL for Play links, e.g. `https://jellyfin.example.com`; leave unset to hide Play links |
| `JELLYFIN_API_KEY` | Jellyfin API key (Jellyfin → Dashboard → API Keys) — used for library sync and mirroring every user's watch data |
| `APP_URL` | Public URL of your Diskovarr instance — used for the Plex OAuth callback when running behind a reverse proxy. Auto-detected if omitted. |
| `TRUST_PROXY` | Which reverse proxies may set `X-Forwarded-For`/`X-Forwarded-Proto` (client IP for rate limiting, HTTPS detection for secure cookies). Accepts Express's `trust proxy` formats: a hop count, `true`/`false`, or comma-separated IPs/CIDRs and the `loopback`, `linklocal`, `uniquelocal` presets. Default `loopback, linklocal, uniquelocal` — a proxy on the same host, LAN or Docker network. Use your proxy's address (or e.g. add `100.64.0.0/10` for Tailscale) if it connects from elsewhere; `true` lets any client spoof its IP and is not recommended. |

> **Tip:** Plex, Jellyfin, Tautulli, TMDB, Overseerr, Radarr, Sonarr, and DUMB/Riven can all be configured or updated from **Admin → Connections** without touching any files or restarting.

---

## License

MIT

<div align="center"><sub>Built for the Plex and Jellyfin communities · <a href="https://github.com/Lebbitheplow/diskovarr">github.com/Lebbitheplow/diskovarr</a></sub></div>

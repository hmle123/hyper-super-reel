# Halloween Party Reel Kit

This repo holds the workflow that made the Halloween wall-projector reel. It is a silent loop of about 2h40m, cut from feature films with hard cuts only.
It is a fork of [HyperEdit](https://github.com/kevinbadi/hyperedit), an open-source AI video editor, with these additions:

- **A footage pipeline** (`scripts/footage.js`): it normalizes every film to mp4, finds 1–20 s candidate moments from shot cuts, motion and colour, has **Jev** score each one against a written brief, picks the best clips up to a target length, orders them for visual flow and renders the result.
- **An MCP server** (`scripts/mcp-server.js`): Claude runs the whole pipeline as tools: `footage_plan` → `footage_status` → `footage_build`.
- **A download airlock** (`tools/airlock/`): anything downloaded lands in a quarantine folder. There it is checked by its content (not its extension), scanned, probed and converted to mp4, and only then moved into your library.
- **Beat-synced edits** (`scripts/beatsync.js`): give it a playlist and any footage and it makes a real music edit. Similar songs are blended into one another, cuts follow the beat, and movie moments with their own sound bridge into the next song's drop. See *Beat-synced edits* below.
- **Recipes** (`recipes/`): the brief, settings and full clip list for both versions of the 2026 reel.

> **Easiest way to set up:** install [Claude Code](https://claude.com/claude-code), clone this repo, open a terminal in it, run `claude`, and say **"set me up for the Halloween reel"**.
> Claude follows `docs/halloween/CLAUDE-SETUP.md` and walks you through everything below, one step at a time.

---

## How the reel was made

```
films in FOOTAGE_DIR
  └─ normalize ─────── any container/codec → h264/aac .mp4 (originals untouched)
  └─ analyze ───────── one ffmpeg pass at 4 fps: scene cuts, motion, saturation, brightness
                       → candidate windows of 1–20 s (skips opening credits / end credits)
  └─ energy prefilter  cheap colour + motion score so Jev only sees promising moments
  └─ Jev scoring ───── first frame, last frame and one frame every 5 s of each candidate,
                       plus the numbers, judged against the brief; also flags sex/nudity
  └─ select ────────── best clips up to the target length, max 35% from any one film,
                       optional pins ("always include Blade 310–420 s")
  └─ order for flow ── fingerprints each cut so consecutive clips match visually; loop-closing
  └─ render ────────── 1920×1080, 30 fps, crop to fill, silent, hard cuts
```

- **v1** (`recipes/halloween-2026-v1.json`): 120 min, 760 clips. Party brief: raves, casinos, carnivals, neon, costumes, funny moments.
- **v2** (`recipes/halloween-2026-v2.json`): 163 min, 1012 clips. This is the final reel. It added more films and a second "refine" pass that favoured fake blood, kitschy practical effects, fast motion and saturated colour (`BRIEF_V3` in `scripts/footage.js`).

The clip timestamps in the recipes only line up with the exact source files they were cut from. Treat the recipes as a reference for briefs and settings, not as something to replay on other copies.

---

## Requirements

macOS on Apple Silicon or Intel. Rendering uses VideoToolbox and falls back to libx264, so Linux works too, but the airlock's scheduler is macOS-only.

| Tool | Install |
|---|---|
| Homebrew | https://brew.sh |
| Node 20+ | `brew install node` |
| ffmpeg + ffprobe | `brew install ffmpeg` |
| Python 3.9+ | `brew install python` |
| GitHub CLI | `brew install gh` then `gh auth login` |
| ClamAV (optional, used by the airlock if present) | `brew install clamav` (then set up `freshclam`) |
| librosa (for beat-synced edits) | `bash tools/music/setup.sh` (makes a private Python environment in `tools/music/.venv`) |

```bash
gh repo clone hmle123/hyper-super-reel && cd hyper-super-reel
npm install --legacy-peer-deps
cp .dev.vars.example .dev.vars   # then fill it in (see below)
```

## Getting a Jev key

Jev is TypeSafe's System One API: it returns fast, typed judgments (choice / yes-no / score) over images and data. It is the part that decides which moments make the reel.

1. Go to **https://console.typesafe.ai/keys**, sign up and create an API key.
2. Open `.dev.vars` in a text editor and paste it after `TYPESAFE_API_KEY=`. Do this yourself. Don't paste keys into a chat.
3. Check it works:
   ```bash
   node --env-file=.dev.vars --input-type=module -e "import {askJev,noul} from './scripts/jev.js'; const r = await askJev({scene:'a vampire rave with strobe lights'}, {party: noul('Is this a party scene?')}); console.log('Jev OK in', r.latencyMs, 'ms')"
   ```

Without a key, scoring falls back to colour and motion only, and the picks get noticeably worse.

## Connecting the MCP server

**Claude Code** (run from the repo folder):
```bash
claude mcp add hyperedit -- node "$(pwd)/scripts/mcp-server.js"
```
**Claude Desktop**: add this to `~/Library/Application Support/Claude/claude_desktop_config.json`, then restart the app:
```json
{ "mcpServers": { "hyperedit": { "command": "node", "args": ["/full/path/to/hyper-super-reel/scripts/mcp-server.js"] } } }
```
The server reads keys from `.dev.vars` by itself.

---

## Firefox setup (download browser)

Use a hardened Firefox profile as the only browser that downloads source files, and point its downloads at the airlock. Nothing it downloads reaches your library until the airlock has checked it.

**Holden's reference:** the browser and ad-blocker setup follows the [r/Piracy megathread](https://www.reddit.com/r/Piracy/wiki/megathread/). Read its browser and ad-blocking sections alongside the steps below. If the two disagree, keep whichever is stricter. And whatever you download, it still goes through the airlock.

1. **Install Firefox** from https://www.mozilla.org/firefox/ (or `brew install --cask firefox`).
2. **Make a separate profile.** Open `about:profiles`, choose *Create a New Profile*, name it `airlock`, and launch it. Keep your normal logins and accounts out of this profile.
3. **Privacy & Security** (Settings → Privacy & Security):
   - Enhanced Tracking Protection: **Strict**
   - HTTPS-Only Mode: **Enable in all windows**
   - DNS over HTTPS: **Max Protection** (Cloudflare or NextDNS)
   - Passwords: turn off *Ask to save passwords*
   - Firefox Data Collection: untick everything
4. **Install one extension: uBlock Origin.** Get it from https://addons.mozilla.org/firefox/addon/ublock-origin/ (author Raymond Hill, with Mozilla's *Recommended* badge). Avoid copycat ad blockers.
   In its dashboard → *Filter lists*, keep the malware and phishing lists turned on, and also enable *AdGuard URL Tracking Protection* and the *Annoyances* lists.
   Don't install other extensions in this profile.
5. **Downloads** (Settings → General → Files and Applications):
   - *Save files to* → `~/torrent-gate/firefox airlock`
   - In the Applications list, set anything executable or installable (`.dmg`, `.pkg`, `.zip`, `.exe`, `.app`) to **Always ask**. Never open a download directly from the browser.
6. **Rules of thumb:** a "video" that arrives as `.exe`, `.scr`, `.dmg`, `.zip` or `.rar`, or that asks you to install a codec or player, is malware. The airlock rejects these anyway, but don't open them yourself either.

### Torrent client

Use **qBittorrent** from the official site https://www.qbittorrent.org. It is open source and has no ads; avoid the "pro" lookalike clients.
- Tools → Options → Downloads → *Default Save Path*: `~/torrent-gate/firefox airlock`
- Same page, *Excluded file names*: `*.exe`, `*.scr`, `*.bat`, `*.cmd`, `*.lnk`, `*.dmg`, `*.pkg`, `*.app`, `*.js`, `*.vbs`, `*.msi`
- Tick *Keep incomplete torrents in* a separate folder, so the airlock only sees finished files.

## The airlock

```bash
bash tools/airlock/install.sh
```
This creates `~/torrent-gate/` and installs a background job that runs every 5 minutes. For each finished file in `firefox airlock/`:

| Check | Result if it fails |
|---|---|
| Magic bytes say executable / script | → `rejected/` |
| Archive, unknown type, or extension ≠ content | → `held/` for manual review |
| ClamAV (if installed) flags it | → `rejected/` |
| ffprobe: container mismatch, no real video stream, < 1 s | → `held/` |
| All good | remuxed or transcoded to mp4, verified, → `library/Video/`; original → `processed/` |

Nothing is ever deleted, and every decision is logged to `~/torrent-gate/logs/decisions.jsonl`. To run it by hand: `python3 -I ~/torrent-gate/verify_and_convert.py --root ~/torrent-gate --min-age 0`. Uninstall the job with `bash tools/airlock/install.sh --uninstall`.

## Where footage comes from

This repo ships no films. Bring footage you have the right to use:

- **Your own discs.** Rip DVDs and Blu-rays you own with [MakeMKV](https://www.makemkv.com). Whether this is allowed depends on your country's private-copy rules.
- **Films you've bought** as DRM-free files.
- **Public-domain films.** The [Internet Archive's Feature Films collection](https://archive.org/details/feature_films) offers a `.torrent` on every item, so they go through qBittorrent and the airlock like anything else. Good Halloween picks: *Night of the Living Dead* (1968), *Carnival of Souls* (1962), *House on Haunted Hill* (1959), *The Little Shop of Horrors* (1960), *The Last Man on Earth* (1964), *Nosferatu* (1922), *Häxan* (1922).

Move verified films from `~/torrent-gate/library/Video/` into your `FOOTAGE_DIR`.

## Making a reel

With the MCP connected, ask Claude in plain English, for example *"make a 90-minute silent party reel from my footage folder, heavy on neon and costumes"*. Under the hood:

1. `footage_list`: see what's in `FOOTAGE_DIR` and what needs converting.
2. `footage_plan` with `{ targetMinutes, brief }` (plus optional `pins`, `maxShareOneMovie`, `refine`) → returns a `jobId`. The first run on a new library takes a while (one analysis pass per film), and later runs are cached.
3. `footage_status` with `{ jobId }`: poll until it's done.
4. `footage_build` with `{ render: true, fit: "crop", audio: false }`: writes `~/Movies/hyperedit/party-loop-<planId>.mp4`.
   To also load the cut into the editor UI, run `npm run ffmpeg-server` and `npm run dev` first. To render only, pass `loadIntoUI: false`.

`jev_search_media` finds specific moments in an analyzed library ("everyone dancing", "a funny argument"), which is useful for choosing `pins`.

## Beat-synced edits

This mode works like an edit maker: drop songs in a folder, point it at any footage library, and it cuts a music video.

```
songs (MUSIC_DIR, a folder, a file list or an .m3u playlist)
  └─ analyze ─────── BPM, beat grid, bars, per-beat energy, drops, key (Camelot), timbre   [librosa]
  └─ group ───────── 3–5 songs that blend (tempo within 8%, compatible keys, similar energy)
                      each group runs at one tempo; songs are tempo-matched (pitch kept) and
                      crossfaded over 16 beats on 4-bar phrase boundaries
footage (FOOTAGE_DIR, analyzed and Jev-scored against the brief as for the reel)
  └─ hit frames ──── the exact frame of each impact: motion or flash spike + loudness jump
  └─ Jev ─────────── "is there a visual impact here?" and "is this a standout movie moment?"
edit
  └─ cuts follow the music: every bar when it's quiet, every beat when it's loud,
     half-beats for 2 bars after a drop; never shorter than 0.33 s
  └─ each cut gets the clip that best fits: brief score + footage energy matched to the music's
     energy; on accents (drops, big downbeats) impacts are lined up so the hit lands on the beat
  └─ between groups: the music fades over 2 bars while a movie moment plays with its own sound
     (shootout, explosion, a great line, a needle drop); its hit frame lands exactly on the
     next group's drop, and the next group starts mid-song on that drop
  └─ render: frame-exact cuts, music mixed and normalised to -14 LUFS, film audio muted except moments
```

Ask Claude in plain English, for example *"make an edit from my Edit Music folder, about a minute per song, vertical, heavy on fights and neon"*. Under the hood:

1. `music_list`: analyzes the songs and shows BPM, key, drops and the proposed groups.
2. `beat_plan` with `{ dir | files | playlist, order, maxSongSeconds, brief, rhythm, aspect, moments, openWithMoment }` → poll `footage_status`.
   - `order: "keep"` keeps your playlist order and only starts a new group where songs can't be blended. `"auto"` (the default) regroups by similarity.
   - `moments: [{ movie: "Heat", hit: 5123.4, lead: 7 }]` hand-picks the bridge moments. `hit` is the second in the film of the gunshot, explosion or last word of the line. Find them with `jev_search_media`.
   - `aspect`: `16:9` (default), `9:16`, `1:1` or `4:5`.
3. `beat_build` with `{ planId }`: writes `~/Movies/hyperedit/beat-<id>.mp4`.

Song analysis is cached in `~/.clipwise/music/`, and hit frames and Jev judgments in `~/.clipwise/footage/`, so re-planning with a different brief or song order is quick.

---

## About the editor (upstream HyperEdit)

HyperEdit/ClipWise is an AI video editor (React 19, Remotion, a local FFmpeg server and a Cloudflare Worker). It was built by [kevinbadi](https://github.com/kevinbadi/hyperedit) on [Mocha](https://getmocha.com). See `CLAUDE.md` for its architecture.

```bash
npm install --legacy-peer-deps
npm run ffmpeg-server   # terminal 1, port 3333
npm run dev             # terminal 2
```

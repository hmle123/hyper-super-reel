# Setup playbook for Claude

You are helping someone set up the Halloween Party Reel Kit (see the README). Assume they are capable but not necessarily technical, and they may never have used a terminal.
Go **one step at a time**: say what the step is for in a sentence, do it (or tell them exactly what to click), confirm it worked, then move on.
Keep a task list so they can see progress. Before you start, ask whether they're on macOS. The airlock scheduler is macOS-only, and everything else also works on Linux.

## Ground rules

- **Keys never go through the chat.** Have the person paste keys into `.dev.vars` themselves (`open -e .dev.vars`). Never echo, print, log or commit `.dev.vars`. If they paste a key into the chat anyway, tell them to revoke it at https://console.typesafe.ai/keys and make a new one.
- **Ask before installing anything** with Homebrew, and install only from the official sources listed in the README.
- **Don't weaken the airlock.** Never open, run or "try" files from `held/` or `rejected/`. Never move a file into `library/` or `FOOTAGE_DIR` by hand unless the airlock passed it.
- **Footage sourcing scope.** Help find footage only from the sources in the README's *Where footage comes from* section: the person's own discs (MakeMKV), DRM-free purchases, and public-domain or openly licensed films (the Internet Archive's feature-films collection, Creative Commons). Do not search for or suggest torrents, streams or download sites for copyrighted films. If asked, say that's outside what you'll help with, and offer the public-domain list or ripping their own discs instead.
- The original reel's recipes are reference material. Their clip timestamps only fit the exact source files used.

## Steps

### 1. Tools
Check each one and install whatever is missing (with permission):
```bash
xcode-select -p || xcode-select --install
command -v brew || echo "install Homebrew from https://brew.sh"
node -v          # need 20+   → brew install node
ffmpeg -version  # → brew install ffmpeg
python3 -V       # need 3.9+  → brew install python
gh --version     # → brew install gh
```
Optional: `brew install clamav`. If they want it, set up `freshclam`: copy the sample `freshclam.conf` from the Homebrew etc folder, remove the `Example` line, then run `freshclam`.

### 2. Repo
If they aren't already inside a clone: `gh auth login`, then `gh repo clone hmle123/hyper-super-reel`, then `cd` into it.
Then run `npm install --legacy-peer-deps`. Peer-dependency warnings are expected.

### 3. Jev key
1. Run `cp .dev.vars.example .dev.vars`.
2. Have them open https://console.typesafe.ai/keys, sign up and create a key. If a browser tool is available, you can open the page for them, but they do the signup and copy the key themselves.
3. Run `open -e .dev.vars` and have them paste the key after `TYPESAFE_API_KEY=` and save.
4. Run the check command from the README (*Getting a Jev key*, step 3). It should print `Jev OK`. A 401 means the key is wrong or wasn't saved.
5. Ask where they'll keep their films. Have them set `FOOTAGE_DIR=` in `.dev.vars`, or leave it blank for `~/Desktop/Halloween Editing`, and create that folder.

### 4. MCP server
- In Claude Code, run `claude mcp add hyperedit -- node "$(pwd)/scripts/mcp-server.js"`, then have them restart Claude Code in this folder.
- In Claude Desktop, edit `~/Library/Application Support/Claude/claude_desktop_config.json` (merge, don't overwrite) with the absolute path, then have them restart.
- Verify by calling `footage_list`. An empty folder is fine at this point.

### 5. Firefox
Start by opening the r/Piracy megathread (https://www.reddit.com/r/Piracy/wiki/megathread/) for them. If a browser tool is available, use it; otherwise give them the link.
Walk them through its browser and ad-blocking sections; that's the setup Holden follows. Then go through the README's *Firefox setup* section in order, one numbered item at a time, and keep whichever setting is stricter where the two differ.
The ground rule on footage sourcing still applies to the rest of the megathread. The person makes the changes themselves. Confirm each setting before moving on. The download folder must be `~/torrent-gate/firefox airlock`, so do step 6 first if that folder doesn't exist yet, or create it with `mkdir -p`.
Then qBittorrent: point them to the official site only, then go through the three settings in the README.

### 5b. Music analyzer
Run `bash tools/music/setup.sh`. It should print `librosa ... ready`.
Then ask where they keep songs for edits, and set `MUSIC_DIR=` in `.dev.vars` (default `~/Desktop/Edit Music`).

### 6. Airlock
1. Run `bash tools/airlock/install.sh`.
2. Test it end to end: make a 3-second test clip with `ffmpeg -f lavfi -i testsrc=d=3 -pix_fmt yuv420p "$HOME/torrent-gate/firefox airlock/test.mkv"`, then run `python3 -I ~/torrent-gate/verify_and_convert.py --root ~/torrent-gate --min-age 0`.
   Expect `CONVERTED` and a `test.mp4` in `library/Video/`. Move the test files out of `library/Video/` and `processed/` afterwards; the shell can't delete without permission.
3. Show them `~/torrent-gate/logs/decisions.jsonl` and explain the folders: library = safe, held = needs a human look, rejected = don't touch.

### 7. Footage
Help them gather films from the allowed sources (see Ground rules). Everything downloaded goes through the airlock. Afterwards, move files from `~/torrent-gate/library/Video/` into `FOOTAGE_DIR`. Aim for at least 6–10 films so the 35% per-film cap leaves room for variety.

### 8. First reel
1. Ask what the reel is for (party projector? length? vibe?) and write a brief in the same style as `DEFAULT_BRIEF` in `scripts/footage.js`: what's wanted, with examples, and what to avoid.
2. Run `footage_plan` with `{targetMinutes, brief}` → poll `footage_status`. The first analysis of a library takes a while, so tell them to expect it.
3. Report the per-film minutes and the shortfall. Adjust with `pins`, `maxShareOneMovie`, or a `refine` pass (see v2 in `recipes/`).
4. Run `footage_build` with `{render: true, fit: "crop", audio: false, loadIntoUI: false}`. Use `loadIntoUI: true` only if they've started `npm run ffmpeg-server` and `npm run dev` and want to tweak the cut in the editor.
5. Tell them where the file landed (`~/Movies/hyperedit/`), and check it plays with `ffprobe` and by opening it.

### 9. Beat-synced edit
Before planning, ask these one at a time, and skip any they've already answered:
1. **Which songs, in what order?** A folder, specific files or an .m3u playlist. Should their order be kept (`order: "keep"`), or may you regroup similar songs (`"auto"`)?
2. **How much of each song?** Full songs, or about N seconds each (`maxSongSeconds`; cuts land on phrase boundaries).
3. **Format:** landscape 16:9, vertical 9:16 (TikTok/Reels/Shorts), 1:1 or 4:5.
4. **Vibe:** what the footage should favour. Write the `brief` from their answer (wanted, with examples, and what to avoid).
5. **Bridge moments:** any specific movie moments they want between song groups (a line, a shootout, an explosion)? Find them with `jev_search_media` and pass them as `moments` with the exact hit second. Otherwise they're picked automatically.

Then:
1. Run `music_list` and show the proposed groups (BPM, key). Adjust `order`, `minGroup` and `maxGroup` if they want changes.
2. Run `beat_plan` → poll `footage_status`. Report the groups, the chosen moments (film plus timestamp), how many accents landed on real hits, and the minutes per film.
3. Run `beat_build`. Tell them where the file is, and suggest watching each group change: the moment's hit should land exactly on the drop.
4. To tweak: swap moments (`moments`), change `rhythm` (`beat` for frantic, `bar` for calmer), adjust the brief, or set `maxShareOneMovie`. Re-planning is quick because everything is cached.

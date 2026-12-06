#!/usr/bin/env node
// HyperEdit MCP server (stdio, zero dependencies).
// A thin wrapper over the local FFmpeg server (default http://localhost:3333),
// so Claude Desktop can drive the same sessions the browser UI uses.
// Start `npm run ffmpeg-server` first. Override with HYPEREDIT_URL.
import { readdirSync, statSync, existsSync, openAsBlob, createWriteStream } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, basename, dirname } from 'node:path';
import { mkdirSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Load keys from the repo's .dev.vars (same file the FFmpeg server uses) before footage/jev read process.env.
try {
  const envFile = join(dirname(fileURLToPath(import.meta.url)), '..', '.dev.vars');
  if (existsSync(envFile)) {
    for (const line of readFileSync(envFile, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && m[2] && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
} catch { /* optional */ }
const F = await import('./footage.js');
const B = await import('./beatsync.js');

const BASE = (process.env.HYPEREDIT_URL || 'http://localhost:3333').replace(/\/$/, '');
const SESSIONS_DIR = join(tmpdir(), 'hyperedit-ffmpeg', 'sessions');

// ---------- HTTP helpers ----------
async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${data.error || text.slice(0, 300)}`);
  return data;
}

function latestSessionId() {
  if (!existsSync(SESSIONS_DIR)) return null;
  const dirs = readdirSync(SESSIONS_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => ({ id: d.name, t: statSync(join(SESSIONS_DIR, d.name)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  return dirs[0]?.id || null;
}

function sid(args) {
  const id = args.sessionId || latestSessionId();
  if (!id) throw new Error('No session. Call create_session first, or pass sessionId.');
  return id;
}

const S = (extra = {}, required = []) => ({
  type: 'object',
  properties: {
    sessionId: { type: 'string', description: 'Session id. Defaults to the most recently modified session (usually the one open in the UI).' },
    ...extra,
  },
  required,
});

async function uploadAsset(sessionId, path) {
  const form = new FormData();
  form.append('file', await openAsBlob(path), basename(path));
  const res = await fetch(`${BASE}/session/${sessionId}/assets`, { method: 'POST', body: form });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`upload -> ${res.status}: ${data.error || ''}`);
  return data;
}

const reloadUi = sessionId => api('POST', '/ui/reload', { sessionId });

// Long-running work runs as a background job; poll with footage_status.
const jobs = new Map();
function startJob(kind, fn) {
  const id = randomUUID().slice(0, 8);
  const job = { id, kind, status: 'running', step: 'starting', startedAt: Date.now(), result: null, error: null };
  jobs.set(id, job);
  fn(step => { job.step = step; }).then(r => { job.status = 'done'; job.result = r; job.step = 'done'; })
    .catch(e => { job.status = 'error'; job.error = e.message; });
  return { jobId: id, note: 'Running in the background. Poll footage_status with this jobId.' };
}

// ---------- Tools ----------
const tools = [
  {
    name: 'status',
    description: 'Check the FFmpeg server is up and show the default session.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => ({
      server: BASE, health: await api('GET', '/health'), defaultSessionId: latestSessionId(), footageDir: F.footageDir(),
      keys: Object.fromEntries(['TYPESAFE_API_KEY', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'FAL_API_KEY', 'GIPHY_API_KEY', 'OPENAI_API_KEY'].map(k => [k, !!process.env[k]])),
    }),
  },
  {
    name: 'list_sessions',
    description: 'List session ids on disk, newest first.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      if (!existsSync(SESSIONS_DIR)) return [];
      return readdirSync(SESSIONS_DIR, { withFileTypes: true }).filter(d => d.isDirectory())
        .map(d => ({ id: d.name, modified: new Date(statSync(join(SESSIONS_DIR, d.name)).mtimeMs).toISOString() }))
        .sort((a, b) => b.modified.localeCompare(a.modified));
    },
  },
  {
    name: 'create_session',
    description: 'Create a new empty editing session. Note: the browser UI keeps its own session id in localStorage; use list_sessions/default to target the one the UI uses.',
    inputSchema: { type: 'object', properties: {} },
    run: () => api('POST', '/session/create', {}),
  },
  {
    name: 'list_assets',
    description: 'List assets (videos, images, audio) in a session.',
    inputSchema: S(),
    run: a => api('GET', `/session/${sid(a)}/assets`),
  },
  {
    name: 'import_file',
    description: 'Upload a local file (absolute path) into the session as an asset.',
    inputSchema: S({ path: { type: 'string', description: 'Absolute path to a video/image/audio file.' } }, ['path']),
    run: async a => {
      if (!existsSync(a.path)) throw new Error(`File not found: ${a.path}`);
      let path = a.path, converted = null;
      if (/\.(mp4|mov|mkv|avi|webm|m4v|wmv|flv|mpe?g|ts|m2ts|3gp|ogv)$/i.test(path)) {
        const n = await F.normalize(path);       // checks real streams; only converts if needed
        path = n.path; converted = n.action;
      }
      const data = await uploadAsset(sid(a), path);
      return { ...data, uploadedFrom: path, format: converted };
    },
  },
  {
    name: 'delete_asset',
    description: 'Delete an asset from the session.',
    inputSchema: S({ assetId: { type: 'string' } }, ['assetId']),
    run: a => api('DELETE', `/session/${sid(a)}/assets/${a.assetId}`),
  },
  {
    name: 'get_project',
    description: 'Get the saved timeline: tracks, clips, settings. Tracks: T1 captions, V3/V2 overlays, V1 base video, A1/A2 audio. Note: the browser UI holds live state and only saves explicitly; reload the UI after set_project.',
    inputSchema: S(),
    run: a => api('GET', `/session/${sid(a)}/project`),
  },
  {
    name: 'set_project',
    description: 'Overwrite parts of the saved timeline. Pass full `clips` array (and optionally `tracks`, `settings`). Read get_project first and modify, do not guess clip shape. Reload the UI afterwards; the UI will overwrite this if it saves.',
    inputSchema: S({
      clips: { type: 'array', items: { type: 'object' } },
      tracks: { type: 'array', items: { type: 'object' } },
      settings: { type: 'object' },
    }),
    run: a => { const { sessionId, ...rest } = a; return api('PUT', `/session/${sid(a)}/project`, rest); },
  },
  {
    name: 'render',
    description: 'Render the saved timeline to a video file. Returns the server-side file path.',
    inputSchema: S({ preview: { type: 'boolean', description: 'Faster low-quality preview render.' } }),
    run: a => api('POST', `/session/${sid(a)}/render`, { preview: a.preview === true }),
  },
  {
    name: 'save_render',
    description: 'Copy the latest render to a destination path (default ~/Movies/hyperedit/).',
    inputSchema: S({ preview: { type: 'boolean' }, outputPath: { type: 'string' } }),
    run: async a => {
      const id = sid(a);
      const type = a.preview ? 'preview' : 'export';
      const out = a.outputPath || join(homedir(), 'Movies', 'hyperedit', `${id.slice(0, 8)}-${type}.mp4`);
      mkdirSync(dirname(out), { recursive: true });
      const res = await fetch(`${BASE}/session/${id}/renders/${type}`);
      if (!res.ok) throw new Error(`No ${type} render yet (${res.status}). Call render first.`);
      await pipeline(Readable.fromWeb(res.body), createWriteStream(out));
      return { saved: out };
    },
  },
  {
    name: 'process_asset',
    description: 'Apply FFmpeg to an asset (replaces it with a new processed asset). `command` is the FFmpeg arguments using the literal names input.mp4 and output.mp4, WITHOUT a leading "ffmpeg", e.g. "-i input.mp4 -t 5 -c:v libx264 -c:a aac output.mp4".',
    inputSchema: S({ assetId: { type: 'string' }, command: { type: 'string' } }, ['assetId', 'command']),
    run: a => api('POST', `/session/${sid(a)}/process-asset`, { assetId: a.assetId, command: a.command }),
  },
  {
    name: 'extract_audio',
    description: 'Split a video asset into muted video + separate audio asset.',
    inputSchema: S({ assetId: { type: 'string' } }, ['assetId']),
    run: a => api('POST', `/session/${sid(a)}/extract-audio`, { assetId: a.assetId }),
  },
  {
    name: 'create_gif',
    description: 'Create an animated GIF asset from an IMAGE asset with a motion effect.',
    inputSchema: S({ sourceAssetId: { type: 'string' }, effect: { type: 'string', enum: ['pulse', 'zoom', 'rotate', 'bounce', 'fade'] },
      duration: { type: 'number' }, fps: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } }, ['sourceAssetId']),
    run: a => { const { sessionId, ...b } = a; return api('POST', `/session/${sid(a)}/create-gif`, b); },
  },
  {
    name: 'giphy_search',
    description: 'Search GIPHY (needs GIPHY_API_KEY).',
    inputSchema: S({ query: { type: 'string' }, limit: { type: 'number' } }, ['query']),
    run: a => api('GET', `/session/${sid(a)}/giphy/search?q=${encodeURIComponent(a.query)}&limit=${a.limit || 10}`),
  },
  {
    name: 'giphy_add',
    description: 'Add a GIPHY gif (by URL from giphy_search) to the session as an asset.',
    inputSchema: S({ gifUrl: { type: 'string' }, title: { type: 'string' } }, ['gifUrl']),
    run: a => api('POST', `/session/${sid(a)}/giphy/add`, { gifUrl: a.gifUrl, title: a.title }),
  },
  {
    name: 'render_motion_graphic',
    description: 'Render a static Remotion motion-graphic template to an asset.',
    inputSchema: S({
      templateId: { type: 'string' }, props: { type: 'object' }, duration: { type: 'number' },
      fps: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' },
    }, ['templateId']),
    run: a => { const { sessionId, ...b } = a; return api('POST', `/session/${sid(a)}/render-motion-graphic`, b); },
  },
  {
    name: 'generate_animation',
    description: 'AI-generate a Remotion animation from a description (needs GEMINI_API_KEY).',
    inputSchema: S({
      description: { type: 'string' }, videoAssetId: { type: 'string' }, startTime: { type: 'number' },
      endTime: { type: 'number' }, attachedAssetIds: { type: 'array', items: { type: 'string' } }, durationSeconds: { type: 'number' },
    }, ['description']),
    run: a => { const { sessionId, ...b } = a; return api('POST', `/session/${sid(a)}/generate-animation`, b); },
  },
  {
    name: 'edit_animation',
    description: 'Edit an existing AI-generated animation asset with a prompt (needs GEMINI_API_KEY).',
    inputSchema: S({ assetId: { type: 'string' }, editPrompt: { type: 'string' } }, ['assetId', 'editPrompt']),
    run: a => { const { sessionId, ...b } = a; return api('POST', `/session/${sid(a)}/edit-animation`, b); },
  },
  {
    name: 'generate_video',
    description: 'Image-to-video via fal.ai (needs FAL_API_KEY).',
    inputSchema: S({ prompt: { type: 'string' }, imageAssetId: { type: 'string' }, duration: { type: 'number' } }, ['prompt']),
    run: a => { const { sessionId, ...b } = a; return api('POST', `/session/${sid(a)}/generate-video`, b); },
  },
  {
    name: 'restyle_video',
    description: 'Video-to-video style transfer via fal.ai (needs FAL_API_KEY).',
    inputSchema: S({ prompt: { type: 'string' }, videoAssetId: { type: 'string' } }, ['prompt', 'videoAssetId']),
    run: a => { const { sessionId, ...b } = a; return api('POST', `/session/${sid(a)}/restyle-video`, b); },
  },
  {
    name: 'remove_video_background',
    description: 'Remove a video background via fal.ai (needs FAL_API_KEY).',
    inputSchema: S({ videoAssetId: { type: 'string' } }, ['videoAssetId']),
    run: a => api('POST', `/session/${sid(a)}/remove-video-bg`, { videoAssetId: a.videoAssetId }),
  },
  {
    name: 'shorts_start',
    description: 'Start a Shorts job: find viral moments in a talking video and cut vertical clips (needs Whisper + ANTHROPIC_API_KEY). Returns jobId; poll with shorts_status.',
    inputSchema: S({
      assetId: { type: 'string' }, count: { type: 'number' }, ratio: { type: 'string', enum: ['9:16', '4:5', '1:1'] },
      minDuration: { type: 'number' }, maxDuration: { type: 'number' }, hook: { type: 'boolean' },
      cropPosition: { type: 'string', enum: ['left', 'center', 'right'] },
    }),
    run: a => { const { sessionId, ...b } = a; return api('POST', `/session/${sid(a)}/shorts/start`, b); },
  },
  {
    name: 'shorts_status',
    description: 'Poll a Shorts job.',
    inputSchema: S({ jobId: { type: 'string' } }, ['jobId']),
    run: a => api('GET', `/session/${sid(a)}/shorts/status/${a.jobId}`),
  },

  // ----- Footage (Halloween Editing folder) -----
  {
    name: 'reload_ui',
    description: 'Reload the open editor tab so it shows the session\'s saved timeline. Call this at the END of an editing session (after set_project / footage_build). Points the tab at the given session first.',
    inputSchema: S(),
    run: async a => ({ ...(await reloadUi(sid(a))), note: 'The open tab reloads within ~2s. Unsaved manual edits in the tab are discarded.' }),
  },
  {
    name: 'footage_list',
    description: `List the videos in the footage folder (default ${F.footageDir()}, override with FOOTAGE_DIR) with their real codecs, and which need conversion to mp4.`,
    inputSchema: { type: 'object', properties: { dir: { type: 'string' } } },
    run: a => F.listFootage(a.dir || F.footageDir()),
  },
  {
    name: 'footage_normalize',
    description: 'Convert every video in the footage folder to h264/aac .mp4 where needed (mkv/avi/mov/etc). Decided from the real streams, not the extension; originals are untouched. Background job.',
    inputSchema: { type: 'object', properties: { dir: { type: 'string' } } },
    run: a => startJob('normalize', async set => {
      const files = F.walkVideos(a.dir || F.footageDir()); const out = [];
      for (let i = 0; i < files.length; i++) { set(`[${i + 1}/${files.length}] ${basename(files[i])}`); out.push(await F.normalize(files[i])); }
      return out;
    }),
  },
  {
    name: 'footage_analyze',
    description: 'Normalize every video in the footage folder to mp4 and find candidate moments (cached). No Jev/API calls. Run this first; footage_plan does it too if skipped.',
    inputSchema: { type: 'object', properties: { dir: { type: 'string' }, force: { type: 'boolean' } } },
    run: a => startJob('analyze', async set => {
      const movies = await F.prepareLibrary(a.dir || F.footageDir(), { onStatus: set, force: a.force });
      return { movies: movies.length, candidates: movies.reduce((n, m) => n + m.candidates, 0), perMovie: movies.map(m => ({ movie: m.movie, minutes: +(m.duration / 60).toFixed(0), candidates: m.candidates, converted: m.action })) };
    }),
  },
  {
    name: 'footage_plan',
    description: 'Build the party-reel edit plan from the footage folder: normalize -> find candidate moments (1-20s) -> Jev scores them against the brief and discards the rest -> pick the best up to the target length -> order for visual flow (hard cuts, loop-closing). Background job; result is saved as a plan for footage_build. Jev sees the first frame, last frame and a frame every 5s of each candidate, plus audio/motion numbers (set TYPESAFE_API_KEY; JEV_VISION_MODEL overrides the vision model, default jev-preview).',
    inputSchema: { type: 'object', properties: {
      dir: { type: 'string' }, targetMinutes: { type: 'number', description: 'Default 120.' },
      brief: { type: 'string', description: 'What to keep. Default: fun, upbeat party moments and jokes.' },
      maxShareOneMovie: { type: 'number', description: 'Max fraction of the reel from one movie (default 0.35, only applies with >2 movies).' },
      minScore: { type: 'number', description: 'Quality floor on Jev score 0-1 (default 0.2).' },
      maxSexual: { type: 'number', description: 'Drop clips whose Jev sex/nudity probability exceeds this (default 0.12).' },
      vision: { type: 'boolean', description: 'Send first/last frame plus one every 5s per candidate to Jev (default true; no Gemini needed).' },
      describe: { type: 'boolean', description: 'Also add Gemini text descriptions if GEMINI_API_KEY is set (default false).' },
      force: { type: 'boolean', description: 'Re-analyze movies even if cached.' },
      refine: { type: 'object', description: 'Second-pass mode (gore/effects/fast-motion brief): {prevPlanId, focus: [film substrings to rescore deeply], boost: {film: multiplier}, minMinutes: {film: minutes}, maxMinutes: {film: minutes}, exclude: [{movie, start, end} in seconds to drop], maxSexual: {film: limit}}. New films (not in the first pass) are always scored.' },
      pins: { type: 'array', description: 'Scenes to always include regardless of score: [{movie: "Blade", start: 310, end: 420}] (seconds in the film; movie matches by substring).', items: { type: 'object' } },
    } },
    run: a => startJob('plan', async set => {
      const target = Math.round((a.targetMinutes || 120) * 60);
      await F.prepareLibrary(a.dir || F.footageDir(), { onStatus: set, force: a.force });
      const r = a.refine;
      const ranked = r
        ? await F.rankLibraryV3({ prevPlanId: r.prevPlanId, focus: r.focus || [], brief: a.brief || F.BRIEF_V3, vision: a.vision !== false, onStatus: set })
        : await F.rankLibrary(a.brief || F.DEFAULT_BRIEF, { describe: a.describe === true, vision: a.vision !== false, onStatus: set });
      set('selecting');
      const { pinned, unmatched } = F.resolvePins(F.loadCandidates(), a.pins || []);
      const mins = o => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, v * 60]));
      const sel = F.selectClips(ranked.scored, { pinned, targetSeconds: target, maxShareOneMovie: a.maxShareOneMovie ?? 0.35, maxSexual: a.maxSexual ?? 0.12, minScore: a.minScore ?? 0.2,
        boost: r?.boost, minSeconds: mins(r?.minMinutes), maxSeconds: mins(r?.maxMinutes), maxSexualByMovie: r?.maxSexual, excludes: r?.exclude || [] });
      if (!sel.picked.length) throw new Error('Nothing scored high enough to keep.');
      set(`ordering ${sel.picked.length} clips for flow`);
      const ord = await F.orderForFlow(sel.picked, { onProgress: (d, n) => set(`fingerprinting cuts ${d}/${n}`) });
      const clips = ord.order.map(({ sigIn, sigOut, ...c }) => c);
      const share = {}; for (const c of clips) share[c.movie] = +((share[c.movie] || 0) + c.dur).toFixed(0);
      const plan = F.savePlan({ id: new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19), createdAt: new Date().toISOString(),
        brief: a.brief || F.DEFAULT_BRIEF, targetSeconds: target, totalSeconds: +sel.total.toFixed(1), clips, flow: ord });
      return { planId: plan.id, clips: clips.length, minutes: +(sel.total / 60).toFixed(1), shortfallMinutes: +(sel.shortfall / 60).toFixed(1),
        candidatesFound: ranked.all, sentToJev: ranked.scored.length, scoredBy: ranked.scoring.via, scoringNote: ranked.scoring.note || null,
        visionDescriptions: ranked.described, pinnedClips: pinned.length, pinsUnmatched: unmatched, secondsPerMovie: share, avgCutDistance: ord.avgCut, loopSeamDistance: ord.seamCost };
    }),
  },
  {
    name: 'footage_build',
    description: 'Turn a plan into the editor timeline and/or a rendered file. Imports the contributing movies into the session, lays the clips on V1 in order as hard cuts, optionally renders a single mp4 (hard cuts, no transitions), then reloads the UI. Background job.',
    inputSchema: S({ planId: { type: 'string', description: 'Default: latest plan.' }, render: { type: 'boolean', description: 'Render the final mp4 (default true).' },
      outputPath: { type: 'string' }, loadIntoUI: { type: 'boolean', description: 'Default true.' },
      audio: { type: 'boolean', description: 'Include audio (default false: silent output for a muted wall projection).' },
      fit: { type: 'string', enum: ['pad', 'crop'], description: 'crop = fill the 16:9 frame, trimming the sides of widescreen films (default); pad = black bars.' } }),
    run: a => startJob('build', async set => {
      const plan = F.loadPlan(a.planId);
      const out = {};
      if (a.loadIntoUI !== false) {
        const id = a.sessionId || (await api('POST', '/session/create', {})).sessionId;
        const movies = [...new Set(plan.clips.map(c => c.file))];
        const assetOf = new Map();
        for (let i = 0; i < movies.length; i++) { set(`importing movie ${i + 1}/${movies.length}`); assetOf.set(movies[i], (await uploadAsset(id, movies[i])).asset.id); }
        let t = 0;
        const clips = plan.clips.map(c => { const clip = { id: randomUUID(), assetId: assetOf.get(c.file), trackId: 'V1', start: +t.toFixed(3), duration: c.dur, inPoint: c.start, outPoint: c.end }; t += c.dur; return clip; });
        await api('PUT', `/session/${id}/project`, { clips, settings: { width: 1920, height: 1080, fps: 30 } });
        out.sessionId = id; out.timelineClips = clips.length;
      }
      if (a.render !== false) {
        const dest = a.outputPath || join(homedir(), 'Movies', 'hyperedit', `party-loop-${plan.id}.mp4`);
        out.render = await F.renderPlan(plan, dest, { audio: a.audio === true, fit: a.fit || 'crop', onProgress: (d, n) => set(`rendering clip ${d}/${n}`) });
      }
      if (out.sessionId) { set('reloading UI'); await reloadUi(out.sessionId); out.uiReloaded = true; }
      return out;
    }),
  },
  {
    name: 'footage_status',
    description: 'Poll a background job (normalize / plan / build / music / beat-plan / beat-build).',
    inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] },
    run: a => { const j = jobs.get(a.jobId); if (!j) throw new Error('Unknown jobId (jobs live only while this MCP process runs)'); return { ...j, elapsedSec: Math.round((Date.now() - j.startedAt) / 1000) }; },
  },
  // ----- Beat-synced edits (music + footage) -----
  {
    name: 'music_list',
    description: `Analyze the songs for a beat-synced edit (default folder ${B.musicDir()}, override with MUSIC_DIR, dir, files or an .m3u playlist): BPM, key (Camelot), drops, length. Also shows how they would be grouped for blending. Background job (first analysis ~10 s per song, then cached).`,
    inputSchema: { type: 'object', properties: { dir: { type: 'string' }, files: { type: 'array', items: { type: 'string' } }, playlist: { type: 'string' },
      order: { type: 'string', enum: ['auto', 'keep'] }, maxGroup: { type: 'number' }, minGroup: { type: 'number' } } },
    run: a => startJob('music', async set => {
      const songs = await B.analyzeSongs(B.listSongs(a), { onStatus: set });
      const groups = B.groupSongs(songs, a);
      return { songs: songs.map(B.songSummary), groups: groups.map(g => ({ bpm: g.bpm, songs: g.songs.map(s => `${s.title} (${s.bpm.toFixed(0)} BPM, ${s.camelot})`) })) };
    }),
  },
  {
    name: 'beat_plan',
    description: 'Plan a beat-synced music edit from songs + the footage folder. Songs are grouped 3-5 at a time by tempo/key/energy, beatmatched and crossfaded within a group. Cuts follow the music (adaptive: every bar when quiet, every beat when loud, half-beats after drops). Jev scores footage against the brief, energy is matched to the music, and visual impacts (explosions, hits, flashes) land on accents. Between groups the music fades out and a movie moment plays with its own sound; its hit frame lands exactly on the next group\'s drop. Background job; then call beat_build.',
    inputSchema: { type: 'object', properties: {
      dir: { type: 'string', description: 'Music folder (default MUSIC_DIR).' }, files: { type: 'array', items: { type: 'string' } }, playlist: { type: 'string', description: '.m3u file' },
      order: { type: 'string', enum: ['auto', 'keep'], description: 'auto = regroup songs by similarity (default); keep = playlist order, new group where blending is impossible.' },
      minGroup: { type: 'number', description: 'Default 3.' }, maxGroup: { type: 'number', description: 'Default 5.' },
      maxSongSeconds: { type: 'number', description: 'Cap each song (cut on a phrase boundary). 0 = full songs (default).' },
      brief: { type: 'string', description: 'What footage to favour. Default: fast stylish music-video edit.' },
      rhythm: { type: 'string', enum: ['adaptive', 'beat', 'bar', 'half'], description: 'Default adaptive.' },
      aspect: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:5'], description: 'Default 16:9.' },
      openWithMoment: { type: 'boolean', description: 'Open the edit with a movie moment that drops into the first song (default false).' },
      moments: { type: 'array', items: { type: 'object' }, description: 'Hand-picked movie moments, used first: [{movie: "Heat", hit: 5123.4, lead: 7}] (hit = second in the film of the impact frame or last word; lead = seconds before it). Find them with jev_search_media.' },
      footageDir: { type: 'string' }, maxShareOneMovie: { type: 'number' }, minScore: { type: 'number' }, impactShortlist: { type: 'number', description: 'Clips checked for exact hit frames (default 400).' },
      crossfadeBeats: { type: 'number', description: 'Default 16.' }, groupFadeBeats: { type: 'number', description: 'Default 8.' },
    } },
    run: a => startJob('beat-plan', set => B.planBeatEdit(a, { onStatus: set })),
  },
  {
    name: 'beat_build',
    description: 'Render a beat plan to an mp4 with the music (frame-exact cuts, songs tempo-matched and crossfaded, movie-moment audio, loudness-normalised to -14 LUFS). Background job.',
    inputSchema: { type: 'object', properties: { planId: { type: 'string', description: 'Default: latest beat plan.' }, outputPath: { type: 'string' } } },
    run: a => startJob('beat-build', async set => {
      const plan = B.loadBeatPlan(a.planId);
      const dest = a.outputPath || join(homedir(), 'Movies', 'hyperedit', `${plan.id}.mp4`);
      return B.renderBeatPlan(plan, dest, { onProgress: (d, n, msg) => set(msg || `rendering cut ${d}/${n}`) });
    }),
  },
  {
    name: 'jev_search_media',
    description: 'Ask Jev to find moments in the Halloween Editing footage in plain English ("everyone dancing", "a funny argument"). Searches the analyzed library (run footage_plan or footage_normalize + a plan first); returns movie, start/end seconds and score. Falls back to listing matching filenames if nothing is analyzed.',
    inputSchema: { type: 'object', properties: { message: { type: 'string' }, limit: { type: 'number' } }, required: ['message'] },
    run: async a => {
      const all = F.energyScores(F.loadCandidates());
      const limit = a.limit || 10;
      if (!all.length) {
        const q = a.message.toLowerCase().split(/\s+/).filter(w => w.length > 2);
        const files = F.walkVideos(F.footageDir()).filter(f => q.some(w => basename(f).toLowerCase().includes(w)));
        return { analyzed: false, note: 'Library not analyzed yet; matching on filenames only. Run footage_plan.', files };
      }
      const pool = [...all].sort((x, y) => y.energy - x.energy).slice(0, 300);
      const r = await F.scoreCandidates(pool, a.message);
      const top = pool.sort((x, y) => y.score - x.score).slice(0, limit).map(({ id, movie, file, start, end, dur, score, description }) => ({ id, movie, file, start, end, dur, score, description }));
      return { via: r.via, note: r.note, results: top };
    },
  },

  // ----- Jev (TypeSafe) -----
  {
    name: 'jev_search_vault',
    description: 'Ask Jev, the media agent, for files in the Obsidian Marketing OS Broll vault in plain English ("the claude logo", "basketball footage"). Singular asks return one best row; plural asks return all. Uses TYPESAFE_API_KEY, falling back to keywords. Returns rows with ids for jev_import. (For the Halloween footage folder use jev_search_media.)',
    inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
    run: a => api('POST', '/jev', { message: a.message }),
  },
  {
    name: 'jev_import',
    description: 'Import vault rows (ids from jev_search_vault) into the session as assets.',
    inputSchema: S({ itemIds: { type: 'array', items: { type: 'string' } } }, ['itemIds']),
    run: a => api('POST', `/session/${sid(a)}/obsidian/import`, { itemIds: a.itemIds }),
  },
  {
    name: 'jev_vault_status',
    description: 'Status of the Obsidian vault mirror sync (iCloud rsync).',
    inputSchema: { type: 'object', properties: {} },
    run: () => api('GET', '/session/jev/obsidian/status'),
  },
  {
    name: 'jev_route_workflow',
    description: 'Ask Jev which Director workflow a request maps to (and, for timeline verbs, the timeline operation). Returns {workflow, confidence, ...}.',
    inputSchema: { type: 'object', properties: { prompt: { type: 'string' }, context: { type: 'object' } }, required: ['prompt'] },
    run: a => api('POST', '/director/route', { prompt: a.prompt, context: a.context || {} }),
  },
];

const byName = new Map(tools.map(t => [t.name, t]));

// ---------- JSON-RPC over stdio (newline-delimited) ----------
const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
const log = (...m) => process.stderr.write(m.join(' ') + '\n');

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: {
      protocolVersion: params?.protocolVersion || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'hyperedit', version: '0.1.0' },
    } });
  }
  if (method === 'tools/list') {
    return send({ jsonrpc: '2.0', id, result: { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } });
  }
  if (method === 'tools/call') {
    const tool = byName.get(params?.name);
    if (!tool) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool ${params?.name}` } });
    try {
      const out = await tool.run(params.arguments || {});
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] } });
    } catch (e) {
      const hint = /fetch failed|ECONNREFUSED/.test(String(e.cause || e.message)) ? ` (is \`npm run ffmpeg-server\` running at ${BASE}?)` : '';
      return send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: e.message + hint }] } });
    }
  }
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  // notifications (no id) are ignored
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    try { handle(JSON.parse(line)).catch(e => log('handler error', e.message)); }
    catch (e) { log('bad message', e.message); }
  }
});
log(`[hyperedit-mcp] ready, backend ${BASE}`);

// Footage pipeline for the MCP: scan -> normalize to mp4 -> find candidate
// moments -> Jev picks -> order for visual flow -> hard-cut concat render.
// Plain Node, no dependencies. Needs ffmpeg/ffprobe on PATH.
//
// No transitions and no generated assets: the output is only hard cuts of the
// source footage. (A 10ms audio de-click fade is applied at each cut so the
// audio does not pop; there is no visual treatment.)
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, basename, extname, dirname } from 'node:path';
import { existsSync, mkdirSync, readdirSync, statSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { askJev, jevConfigured, noul } from './jev.js';

const execFileP = promisify(execFile);

export const HOME_DIR = join(homedir(), '.clipwise', 'footage');
const NORM_DIR = join(HOME_DIR, 'normalized');
const ANALYSIS_DIR = join(HOME_DIR, 'analysis');
const PLAN_DIR = join(HOME_DIR, 'plans');
for (const d of [NORM_DIR, ANALYSIS_DIR, PLAN_DIR]) mkdirSync(d, { recursive: true });

export const footageDir = () =>
  process.env.FOOTAGE_DIR?.trim() || join(homedir(), 'Desktop', 'Halloween Editing');

const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.wmv', '.flv', '.mpg', '.mpeg', '.ts', '.m2ts', '.3gp', '.ogv']);

// ---------- process helpers ----------
function run(cmd, args, { onLine, input } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', carry = '';
    p.stdout.on('data', d => {
      if (onLine) {
        carry += d.toString();
        let i;
        while ((i = carry.indexOf('\n')) >= 0) { onLine(carry.slice(0, i)); carry = carry.slice(i + 1); }
      } else out += d.toString('latin1');
    });
    p.stderr.on('data', d => { err = (err + d.toString()).slice(-4000); });
    p.on('error', reject);
    p.on('close', code => {
      if (onLine && carry) onLine(carry);
      code === 0 ? resolve(out) : reject(new Error(`${cmd} exited ${code}: ${err.split('\n').slice(-4).join(' | ')}`));
    });
  });
}

async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; results[i] = await fn(items[i], i); }
  }));
  return results;
}

// ---------- scan / probe ----------
export function walkVideos(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walkVideos(full, out);
    else if (e.isFile() && VIDEO_EXT.has(extname(e.name).toLowerCase())) out.push(full);
  }
  return out.sort();
}

export async function probe(file) {
  const { stdout } = await execFileP('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { maxBuffer: 20 * 1024 * 1024 });
  const j = JSON.parse(stdout);
  const v = j.streams.find(s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const a = j.streams.find(s => s.codec_type === 'audio');
  if (!v) throw new Error(`No video stream in ${file}`);
  const [fn, fd] = String(v.avg_frame_rate || v.r_frame_rate || '30/1').split('/').map(Number);
  return {
    file,
    container: j.format.format_name,
    duration: Number(j.format.duration) || Number(v.duration) || 0,
    vcodec: v.codec_name, acodec: a?.codec_name || null,
    pixfmt: v.pix_fmt, width: v.width, height: v.height,
    fps: fd ? fn / fd : 30, size: Number(j.format.size) || 0,
  };
}

export async function listFootage(dir = footageDir()) {
  const files = walkVideos(dir);
  const rows = await pool(files, 4, async f => {
    try {
      const p = await probe(f);
      return { ...p, needsConversion: needsConversion(p), error: null };
    } catch (e) {
      return { file: f, error: e.message, needsConversion: false };
    }
  });
  return { dir, count: rows.length, totalHours: +(rows.reduce((s, r) => s + (r.duration || 0), 0) / 3600).toFixed(2), files: rows };
}

// ---------- normalize to mp4 ----------
// "Correct type" is decided from the actual streams, not the extension.
const mp4Ok = p => /mp4/.test(p.container) && p.vcodec === 'h264' && (!p.acodec || p.acodec === 'aac');
const needsConversion = p => !(mp4Ok(p));

export async function normalize(file, { onProgress } = {}) {
  const p = await probe(file);
  if (mp4Ok(p) && extname(file).toLowerCase() === '.mp4') {
    return { source: file, path: file, action: 'already-mp4', ...pick(p) };
  }
  const key = createHash('sha1').update(`${file}:${statSync(file).size}:${statSync(file).mtimeMs}`).digest('hex').slice(0, 10);
  const sub = join(NORM_DIR, key); mkdirSync(sub, { recursive: true });
  const out = join(sub, `${basename(file, extname(file)).replace(/[^\w.-]+/g, '_')}.mp4`);
  if (existsSync(out)) {
    try { return { source: file, path: out, action: 'cached', ...pick(await probe(out)) }; } catch { /* rebuild */ }
  }
  const tmp = out + '.part.mp4';
  const copyable = p.vcodec === 'h264' && (!p.acodec || ['aac', 'mp3'].includes(p.acodec)) && p.pixfmt === 'yuv420p';
  const base = ['-y', '-hide_banner', '-v', 'error', '-i', file, '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn'];
  const tail = ['-movflags', '+faststart', tmp];
  let action;
  if (copyable) {
    await run('ffmpeg', [...base, '-c:v', 'copy', '-c:a', p.acodec === 'aac' ? 'copy' : 'aac', '-b:a', '192k', ...tail]);
    action = 'remuxed';
  } else {
    const audio = ['-c:a', 'aac', '-b:a', '192k', '-ac', '2'];
    try {
      await run('ffmpeg', [...base, '-vf', 'format=yuv420p', '-c:v', 'h264_videotoolbox', '-b:v', '10M', '-allow_sw', '1', ...audio, ...tail]);
    } catch {
      await run('ffmpeg', [...base, '-vf', 'format=yuv420p', '-c:v', 'libx264', '-crf', '20', '-preset', 'veryfast', ...audio, ...tail]);
    }
    action = 'transcoded';
  }
  const { renameSync } = await import('node:fs');
  renameSync(tmp, out);
  const np = await probe(out);
  if (!mp4Ok(np)) throw new Error(`Conversion of ${file} did not produce h264/aac mp4`);
  if (Math.abs(np.duration - p.duration) > Math.max(2, p.duration * 0.01)) {
    throw new Error(`Converted duration ${np.duration}s differs from source ${p.duration}s for ${file}`);
  }
  onProgress?.(action);
  return { source: file, path: out, action, ...pick(np) };
}
const pick = p => ({ duration: p.duration, width: p.width, height: p.height, fps: p.fps, hasAudio: !!p.acodec });

// ---------- analysis: shots, energy, candidate moments ----------
const analysisPath = file => join(ANALYSIS_DIR, createHash('sha1').update('v2:' + file + statSync(file).size).digest('hex').slice(0, 12) + '.json');

function parseMetadataStream(key) {
  const rows = [];
  let t = null;
  return {
    rows,
    onLine(line) {
      const m = line.match(/pts_time:([\d.]+)/);
      if (m) { t = Number(m[1]); return; }
      const k = line.indexOf(key + '=');
      if (k >= 0 && t !== null) {
        const raw = line.slice(k + key.length + 1).trim();
        rows.push([t, raw === '-inf' || raw === 'inf' ? (raw[0] === '-' ? -90 : 0) : Number(raw)]);
      }
    },
  };
}

export async function analyzeMovie(file, opts = {}) {
  const cache = analysisPath(file);
  if (existsSync(cache) && !opts.force) return JSON.parse(readFileSync(cache, 'utf8'));
  const p = await probe(file);
  const minLen = opts.minLen ?? 3, maxLen = Math.min(opts.maxLen ?? 20, 20), chunk = opts.chunk ?? 10;
  const skipHead = opts.skipHeadFrac ?? 0.015, skipTail = opts.skipTailFrac ?? 0.08;
  const dur = p.duration;

  // One pass: 4 fps, tiny frames -> scene score (cuts + motion) and colour stats (saturation, brightness).
  // Audio is ignored: the reel plays silently.
  const frames = []; let curF = null;
  const onLine = line => {
    const m = line.match(/pts_time:([\d.]+)/);
    if (m) { if (curF) frames.push(curF); curF = { t: Number(m[1]) }; return; }
    if (!curF) return;
    const eq = line.indexOf('=');
    if (eq < 0) return;
    const k = line.slice(0, eq), v = Number(line.slice(eq + 1));
    if (k === 'lavfi.scene_score') curF.scene = v;
    else if (k === 'lavfi.signalstats.SATAVG') curF.sat = v;
    else if (k === 'lavfi.signalstats.SATHIGH') curF.satHi = v;
    else if (k === 'lavfi.signalstats.YAVG') curF.y = v;
  };
  await run('ffmpeg', ['-v', 'error', '-hwaccel', 'auto', '-i', file, '-an', '-sn', '-vf',
    "fps=4,scale=160:-2,signalstats,select='gte(scene,0)',metadata=print:file=-", '-f', 'null', '-'], { onLine });
  if (curF) frames.push(curF);
  const motion = frames.map(f => [f.t, f.scene ?? 0]);
  const loud = [];

  const cuts = [0];
  for (const [t, s] of motion) if (s > 0.35 && t - cuts[cuts.length - 1] >= 0.6) cuts.push(t);
  cuts.push(dur);

  // Shots -> windows of 3..20s (long single shots are chunked).
  const shots = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    let a = cuts[i];
    const b = cuts[i + 1];
    while (b - a > maxLen) { shots.push([a, a + chunk]); a += chunk; }
    if (b - a > 0.3) shots.push([a, b]);
  }
  const lo = dur * skipHead, hi = dur * (1 - skipTail);
  const windows = [];
  let cur = null;
  for (const [a, b] of shots) {
    if (a < lo || b > hi) { if (cur) { windows.push(cur); cur = null; } continue; }
    if (!cur) cur = [a, b];
    else if (b - cur[0] <= maxLen && cur[1] - cur[0] < minLen) cur[1] = b;
    else { windows.push(cur); cur = [a, b]; }
  }
  if (cur) windows.push(cur);

  const mean = xs => xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0;
  const movie = basename(file).replace(extname(file), '');
  const candidates = windows.filter(([a, b]) => b - a >= 1).map(([a, b], i) => {
    const fs = frames.filter(f => f.t >= a && f.t < b);
    const nCuts = cuts.filter(c => c > a && c < b).length;
    return {
      id: `${movie}#${i}`, movie, file, start: +a.toFixed(2), end: +b.toFixed(2), dur: +(b - a).toFixed(2),
      sat: +mean(fs.map(f => f.sat ?? 0)).toFixed(1), satHi: +mean(fs.map(f => f.satHi ?? 0)).toFixed(1),
      bright: +mean(fs.map(f => f.y ?? 0)).toFixed(1),
      darkFrac: +(fs.length ? fs.filter(f => (f.y ?? 0) < 40).length / fs.length : 1).toFixed(2),
      motion: +mean(fs.map(f => f.scene ?? 0)).toFixed(3), cutsPerSec: +(nCuts / (b - a)).toFixed(2),
    };
  });
  const result = { file, movie, duration: dur, shots: shots.length, candidates };
  writeFileSync(cache, JSON.stringify(result));
  return result;
}

/** Cheap energy score used to prefilter before spending Jev calls. */
export function energyScores(cands) {
  const z = key => {
    const xs = cands.map(c => c[key]); const m = xs.reduce((s, x) => s + x, 0) / (xs.length || 1);
    const sd = Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length || 1)) || 1;
    return c => (c[key] - m) / sd;
  };
  const zs = z('sat'), zh = z('satHi'), zm = z('motion'), zc = z('cutsPerSec');
  for (const c of cands) c.energy = +(zs(c) + 0.5 * zh(c) + zm(c) + 0.5 * zc(c) - 1.5 * c.darkFrac).toFixed(3);
  return cands;
}

// ---------- optional: Gemini frame descriptions (the only visual signal Jev gets) ----------
export async function describeCandidates(cands, { concurrency = 6, model = 'gemini-2.0-flash' } = {}) {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) return { described: 0, skipped: 'GEMINI_API_KEY not set' };
  let ok = 0;
  await pool(cands, concurrency, async c => {
    try {
      const parts = [{ text: 'Three frames from one short video clip. In <=25 words describe what is happening (people, setting, action, mood: party/dancing/laughing/drinking/dull/dark/credits). Reply with only the description.' }];
      for (const f of [0.2, 0.5, 0.8]) {
        const b = await frameJpeg(c.file, c.start + f * c.dur);
        parts.push({ inline_data: { mime_type: 'image/jpeg', data: b.toString('base64') } });
      }
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts }] }),
      });
      if (!r.ok) throw new Error(`Gemini ${r.status}`);
      const j = await r.json();
      c.description = (j.candidates?.[0]?.content?.parts?.[0]?.text || '').trim().slice(0, 200);
      if (c.description) ok++;
    } catch (e) { c.describeError = e.message; }
  });
  return { described: ok, of: cands.length };
}

function frameJpeg(file, t) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'scale=512:288:force_original_aspect_ratio=decrease,pad=512:288:(ow-iw)/2:(oh-ih)/2', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const bufs = [];
    p.stdout.on('data', d => bufs.push(d));
    p.on('close', code => (code === 0 && bufs.length ? resolve(Buffer.concat(bufs)) : reject(new Error('frame extract failed'))));
  });
}

// ---------- Jev scoring ----------
export const DEFAULT_BRIEF =
  'A Halloween party shown silently on a wall projector. Wanted: party scenes, dancing, raves and clubs, people taking or using drugs, casinos, carnivals, neon and motels, costumes, anything colourful and visually striking, plus clearly funny moments. Examples: the motel and gas station in The Doom Generation, the vampire rave in Blade, casino and carnival scenes in Fear and Loathing in Las Vegas. Avoid: sex scenes and nudity, slow dialogue, dark or murky shots, anything dull, title cards, credits and studio logos.';

export const BRIEF_V3 =
  'A Halloween party shown silently on a wall projector. Wanted, in order: lots of fake blood and kitschy gore, fast motion, bright saturated colour, iconic practical and dated special effects (cheesy optical effects, explosions, possessions, masks, ritual robes and costumes), raves and clubs, dancing, drug-fuelled parties, casinos, carnivals, neon and motels. Fast and punchy beats slow. Avoid: sex scenes and nudity, people just talking or standing in conversation, slow dialogue, dark or murky shots, title cards, credits and studio logos, and anything gross or medical.';

const scoreCachePath = (brief, ext = false) => join(HOME_DIR, `scores-${createHash('sha1').update(brief + (ext ? 'v3' : 'v2')).digest('hex').slice(0, 10)}.json`);
const VISION_MODEL = () => process.env.JEV_VISION_MODEL?.trim() || 'jev-preview';
// First frame, last frame, and one every 5 seconds in between.
export function frameTimes(c) {
  const t = [c.start + 0.1];
  for (let x = c.start + 5; x < c.end - 1; x += 5) t.push(x);
  if (c.end - 0.1 > t[t.length - 1] + 0.5) t.push(c.end - 0.1);
  return t;
}

export async function scoreCandidates(cands, brief = DEFAULT_BRIEF, { batch, vision = true, onProgress, extended = false, generic = false } = {}) {
  if (!jevConfigured()) {
    for (const c of cands) { c.score = +(1 / (1 + Math.exp(-(c.energy ?? 0)))).toFixed(3); c.via = 'heuristic'; }
    return { via: 'heuristic', note: 'TYPESAFE_API_KEY not set: ranked on loudness/motion only, with no judgment of content' };
  }
  // Jev sees the first frame, the last frame and one frame every 5s per clip (images are documented; video is not) plus the audio/motion numbers.
  const size = batch || (vision ? 5 : 20);
  // Scores are cached on disk per brief so an interrupted run resumes instead of starting over.
  const cacheFile = scoreCachePath(brief + (generic ? '|generic' : ''), extended);
  const cache = existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, 'utf8')) : {};
  const key = c => `${c.file}|${c.start}|${c.end}`;
  const todo = [];
  for (const c of cands) { const hit = cache[key(c)]; if (hit) Object.assign(c, hit); else todo.push(c); }
  const groups = [];
  for (let i = 0; i < todo.length; i += size) groups.push(todo.slice(i, i + size));
  let failedGroups = 0;
  let tokens = 0, done = cands.length - todo.length, withFrames = 0;
  await pool(groups, vision ? 3 : 4, async group => {
   try {
    const assets = {};
    const frameKeys = await Promise.all(group.map(async (c, i) => {
      if (!vision) return [];
      const keys = [];
      const times = frameTimes(c);
      for (let k = 0; k < times.length; k++) {
        try {
          const jpg = await frameJpeg(c.file, times[k]);
          const key = `frame${String(i).padStart(3, '0')}_${String(k).padStart(2, '0')}`;
          assets[key] = { type: 'image', format: 'jpg', data_base64: jpg.toString('base64') };
          keys.push(key);
        } catch { /* skip this frame */ }
      }
      if (keys.length) withFrames++;
      return keys;
    }));
    const state = {
      brief,
      clips: group.map((c, i) => ({
        i, movie: c.movie, seconds: c.dur, atMinute: +(c.start / 60).toFixed(1),
        ...(frameKeys[i].length ? { frames_in_time_order_first_then_every_5s_then_last: frameKeys[i] } : {}),
        audio: { avgLoudnessDb: c.loudDb, peakDb: c.peakDb, mostlySilent: c.quietFrac > 0.6 },
        visual: { motion: c.motion, cutsPerSecond: c.cutsPerSec },
        ...(c.description ? { description: c.description } : {}),
        ...(c.transcript ? { transcript: c.transcript } : {}),
      })),
    };
    const q = {};
    group.forEach((_, i) => {
      q[`f${i}`] = generic
        ? noul({ question: `Does \`clips[${i}]\` show what the \`brief\` asks for? Judge by its frames.` },
          { true: 'Clearly matches what the brief wants', false: 'Ordinary, dull, or not what the brief wants' })
        : noul({ question: `Does \`clips[${i}]\` show something the \`brief\` wants: a party, dancing, a rave or club, drug use, a casino or carnival, costumes, or a clearly funny moment? Judge by its frames.` },
          { true: 'Clearly a party / dance / drug / casino / carnival / funny moment', false: 'Ordinary, dull, conversational, or unrelated' });
      q[`v${i}`] = noul({ question: `Is \`clips[${i}]\` colourful and visually striking on a big projected wall (saturated colour, neon, strong lighting, bold imagery)?` },
        { true: 'Vivid, saturated, bold, striking', false: 'Muted, murky, dark, flat or plain' });
      q[`b${i}`] = noul({ question: `Is \`clips[${i}]\` something to avoid per the \`brief\`: slow dialogue, dark or murky, title card, credits, studio logo?` },
        { true: 'Should be avoided', false: 'Fine to use' });
      if (extended) {
        q[`g${i}`] = noul({ question: `Does \`clips[${i}]\` show lots of fake blood, kitschy or over-the-top gore, a possession, an explosion, or an iconic dated practical special effect (cheesy optical effects, masks, ritual robes, monsters)? Judge by its frames.` },
          { true: 'Blood, gore, horror spectacle or iconic effect clearly visible', false: 'None of that' });
        q[`t${i}`] = noul({ question: `Is \`clips[${i}]\` mostly people talking or standing around in conversation, with little movement or spectacle?` },
          { true: 'Static conversation or slow dialogue', false: 'Action, spectacle, dance or visual interest' });
      }
      q[`x${i}`] = noul({ question: `Do the frames of \`clips[${i}]\` show sex, a sexual act, or nudity?` },
        { true: 'Sexual activity or nudity is visible', false: 'No sex and no nudity' });
    });
    const hasImages = Object.keys(assets).length > 0;
    const resp = await askJev(state, q, { timeoutMs: 90000, ...(hasImages ? { assets, model: VISION_MODEL() } : {}) });
    tokens += resp.usage?.input_tokens ?? 0;
    group.forEach((c, i) => {
      const n = k => Number(resp.answers[`${k}${i}`]?.noul ?? 0);
      const f = n('f'), v = n('v'), b = n('b'), x = n('x');
      c.sexual = +x.toFixed(2);
      if (extended) {
        const g = n('g'), t = n('t');
        c.score = x > 0.25 ? 0 : +((0.35 * f + 0.3 * v + 0.35 * g) * (1 - b) * (1 - 0.8 * t)).toFixed(3);
        c.gore = +g.toFixed(2);
      } else c.score = x > 0.25 ? 0 : +((0.6 * f + 0.4 * v) * (1 - b)).toFixed(3); // sexual content is a hard exclude
      c.via = hasImages ? 'jev-vision' : 'jev';
      cache[key(c)] = { score: c.score, sexual: c.sexual, via: c.via, ...(c.gore !== undefined ? { gore: c.gore } : {}) };
    });
    done += group.length; onProgress?.(done, cands.length);
    if (done % 50 < size) writeFileSync(cacheFile, JSON.stringify(cache));
   } catch (e) { failedGroups++; }
  });
  writeFileSync(cacheFile, JSON.stringify(cache));
  // Anything that never got a score (failed batches) is left out rather than guessed.
  for (const c of cands) if (c.score === undefined) { c.score = 0; c.via = 'unscored'; }
  return { via: vision ? 'jev-vision' : 'jev', inputTokens: tokens, calls: groups.length, failedBatches: failedGroups, resumedFromCache: cands.length - todo.length, clipsWithFrames: withFrames, model: vision ? VISION_MODEL() : undefined };
}

// ---------- selection ----------
/** Turn user-named scene ranges ({movie, start, end} in seconds) into candidates that are always included. */
export function resolvePins(all, pins = []) {
  const out = [], unmatched = [];
  for (const p of pins) {
    const hits = all.filter(c => c.movie.toLowerCase().includes(String(p.movie).toLowerCase()) && c.start >= p.start - 1 && c.end <= p.end + 1);
    if (!hits.length) unmatched.push(p); else for (const c of hits) out.push({ ...c, score: 1, sexual: 0, pinned: true });
  }
  return { pinned: out, unmatched };
}

export function selectClips(cands, { targetSeconds = 7200, maxShareOneMovie = 0.35, minScore = 0.2, maxSexual = 0.12, pinned = [], maxPerBlock = 120, blockSeconds = 300, boost = {}, minSeconds = {}, maxSeconds = {}, maxSexualByMovie = {}, excludes = [] } = {}) {
  const pinKeys = new Set(pinned.map(c => `${c.file}|${c.start}`));
  cands = [...pinned, ...cands.filter(c => !pinKeys.has(`${c.file}|${c.start}`))];
  const lookup = (map, movie) => { for (const [k, v] of Object.entries(map)) if (movie.toLowerCase().includes(k.toLowerCase())) return v; return undefined; };
  const rank = c => (c.score ?? 0) * (lookup(boost, c.movie) ?? 1);
  const excluded = c => excludes.some(e => c.movie.toLowerCase().includes(String(e.movie).toLowerCase()) && c.start < e.end && c.end > e.start);
  const ranked = [...cands].filter(c => c.pinned || !excluded(c)).filter(c => c.pinned || ((c.score ?? 0) >= minScore && (c.sexual ?? 0) <= (lookup(maxSexualByMovie, c.movie) ?? maxSexual))).sort((a, b) => rank(b) - rank(a));
  const movies = new Set(cands.map(c => c.movie));
  const baseCap = movies.size > 2 ? targetSeconds * maxShareOneMovie : Infinity;
  const capOf = movie => lookup(maxSeconds, movie) ?? baseCap;
  const used = new Map(); const blockUsed = new Map(); const picked = []; let total = 0;
  // first pass fills each film's guaranteed minimum with its best clips; second pass fills the rest by rank
  const order = [];
  for (const [k, need] of Object.entries(minSeconds)) {
    let got = 0;
    for (const c of ranked) if (got < need && c.movie.toLowerCase().includes(k.toLowerCase()) && !order.includes(c)) { order.push(c); got += c.dur; }
  }
  for (const c of ranked) if (!order.includes(c)) order.push(c);
  for (const c of order) {
    if (total >= targetSeconds) break;
    const m = used.get(c.movie) || 0;
    if (m + c.dur > capOf(c.movie) && !c.pinned) continue;
    // spread picks through each film: at most maxPerBlock seconds per blockSeconds stretch
    const bk = `${c.movie}|${Math.floor(c.start / blockSeconds)}`;
    if ((blockUsed.get(bk) || 0) + c.dur > maxPerBlock && !c.pinned) continue;
    // no overlapping windows from the same movie
    if (picked.some(p => p.movie === c.movie && p.start < c.end && c.start < p.end)) continue;
    picked.push(c); used.set(c.movie, m + c.dur); blockUsed.set(bk, (blockUsed.get(bk) || 0) + c.dur); total += c.dur;
  }
  return { picked, total, shortfall: Math.max(0, targetSeconds - total) };
}

// ---------- visual flow ordering ----------
async function signature(file, t) {
  const buf = await new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-v', 'error', '-ss', String(Math.max(0, t)), '-i', file, '-frames:v', '1', '-vf', 'scale=8:8:flags=area,format=rgb24', '-f', 'rawvideo', '-'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const b = []; p.stdout.on('data', d => b.push(d));
    p.on('close', () => resolve(Buffer.concat(b)));
    p.on('error', reject);
  });
  return buf.length >= 192 ? Uint8Array.from(buf.subarray(0, 192)) : null;
}
const sigDist = (a, b) => {
  if (!a || !b) return 0.5;
  let d = 0, la = 0, lb = 0;
  for (let i = 0; i < 192; i++) { d += Math.abs(a[i] - b[i]); la += a[i]; lb += b[i]; }
  return d / (192 * 255) + Math.abs(la - lb) / (192 * 255) * 0.5;
};

export async function orderForFlow(clips, { starts = 120, onProgress } = {}) {
  let n = 0;
  await pool(clips, 6, async c => {
    c.sigIn = await signature(c.file, c.start + 0.05);
    c.sigOut = await signature(c.file, c.end - 0.15);
    onProgress?.(++n, clips.length);
  });
  const N = clips.length;
  if (N < 3) return { order: clips, seamCost: 0, totalCost: 0 };
  const cost = (a, b, recent) => {
    let k = sigDist(a.sigOut, b.sigIn);
    if (a.movie === b.movie) k += 0.35;
    if (recent.some(r => r.movie === b.movie)) k += 0.1;
    k += Math.min(1, Math.abs((a.loudDb ?? -30) - (b.loudDb ?? -30)) / 25) * 0.15;
    return k;
  };
  let best = null;
  const startIdx = [...clips.keys()].sort((i, j) => clips[j].score - clips[i].score).slice(0, Math.min(starts, N));
  for (const s of startIdx) {
    const left = new Set(clips.keys()); left.delete(s);
    const order = [clips[s]]; let total = 0;
    while (left.size) {
      const last = order[order.length - 1], recent = order.slice(-3);
      let bi = -1, bc = Infinity;
      for (const i of left) { const k = cost(last, clips[i], recent); if (k < bc) { bc = k; bi = i; } }
      order.push(clips[bi]); left.delete(bi); total += bc;
    }
    const seam = cost(order[order.length - 1], order[0], order.slice(-3));
    if (!best || total + seam < best.total + best.seam) best = { order, total, seam };
  }
  return { order: best.order, seamCost: +best.seam.toFixed(3), totalCost: +best.total.toFixed(2), avgCut: +(best.total / (N - 1)).toFixed(3) };
}

// ---------- plans ----------
export function savePlan(plan) { writeFileSync(join(PLAN_DIR, `${plan.id}.json`), JSON.stringify(plan, null, 1)); return plan; }
export function loadPlan(id) {
  const f = id ? join(PLAN_DIR, `${id}.json`) : latestPlanFile();
  if (!f || !existsSync(f)) throw new Error('No plan found. Run footage_plan first.');
  return JSON.parse(readFileSync(f, 'utf8'));
}
function latestPlanFile() {
  const fs = readdirSync(PLAN_DIR).filter(f => f.endsWith('.json')).map(f => ({ f, t: statSync(join(PLAN_DIR, f)).mtimeMs })).sort((a, b) => b.t - a.t);
  return fs[0] ? join(PLAN_DIR, fs[0].f) : null;
}

// ---------- render: hard cuts only ----------
export async function renderPlan(plan, outPath, { width = 1920, height = 1080, fps = 30, audio = false, fit = 'pad', onProgress } = {}) {
  const tmp = join(HOME_DIR, 'render-tmp', plan.id);
  rmSync(tmp, { recursive: true, force: true }); mkdirSync(tmp, { recursive: true });
  const hasAudio = new Map();
  const meta = async f => { if (!hasAudio.has(f)) hasAudio.set(f, !!(await probe(f)).acodec); return hasAudio.get(f); };
  let done = 0;
  const files = await pool(plan.clips, 3, async (c, i) => {
    const out = join(tmp, `${String(i).padStart(5, '0')}.mp4`);
    const scaleF = fit === 'crop'
      ? `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`
      : `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`;
    const vf = `${scaleF},setsar=1,fps=${fps},format=yuv420p`;
    let args, aout;
    if (audio) {
      const gain = Math.max(-9, Math.min(9, -20 - (c.loudDb ?? -20)));
      const af = `volume=${gain.toFixed(1)}dB,aresample=48000,aformat=channel_layouts=stereo,afade=t=in:d=0.01,afade=t=out:st=${Math.max(0, c.dur - 0.01).toFixed(3)}:d=0.01`;
      const audioIn = (await meta(c.file)) ? [] : ['-f', 'lavfi', '-t', String(c.dur), '-i', 'anullsrc=r=48000:cl=stereo'];
      const amap = audioIn.length ? ['-map', '0:v:0', '-map', '1:a:0'] : ['-map', '0:v:0', '-map', '0:a:0'];
      args = ['-y', '-v', 'error', '-ss', String(c.start), '-t', String(c.dur), '-i', c.file, ...audioIn, ...amap, '-vf', vf, '-af', af, '-shortest'];
      aout = ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000'];
    } else {
      args = ['-y', '-v', 'error', '-ss', String(c.start), '-t', String(c.dur), '-i', c.file, '-map', '0:v:0', '-an', '-vf', vf];
      aout = [];
    }
    try { await run('ffmpeg', [...args, '-c:v', 'h264_videotoolbox', '-b:v', '10M', '-allow_sw', '1', ...aout, out]); }
    catch { await run('ffmpeg', [...args, '-c:v', 'libx264', '-crf', '20', '-preset', 'veryfast', ...aout, out]); }
    onProgress?.(++done, plan.clips.length);
    return out;
  });
  const list = join(tmp, 'list.txt');
  writeFileSync(list, files.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'));
  mkdirSync(dirname(outPath), { recursive: true });
  await run('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', outPath]);
  rmSync(tmp, { recursive: true, force: true });
  const p = await probe(outPath);
  return { path: outPath, duration: p.duration, size: p.size, clips: plan.clips.length };
}

// ---------- manifest: which movies the current library consists of ----------
const MANIFEST = join(HOME_DIR, 'manifest.json');
export const readManifest = () => (existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, 'utf8')) : { movies: [] });
export const writeManifest = m => writeFileSync(MANIFEST, JSON.stringify(m, null, 1));

/** Normalize every video in the folder, analyze each, remember them in the manifest. */
export async function prepareLibrary(dir = footageDir(), { onStatus, force = false } = {}) {
  const files = walkVideos(dir);
  if (!files.length) throw new Error(`No video files found in ${dir}`);
  const movies = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i], label = `[${i + 1}/${files.length}] ${basename(f)}`;
    onStatus?.(`${label}: checking format`);
    const n = await normalize(f);
    onStatus?.(`${label}: ${n.action}; analyzing`);
    const a = await analyzeMovie(n.path, { force });
    movies.push({ source: f, path: n.path, action: n.action, movie: a.movie, duration: a.duration, candidates: a.candidates.length });
  }
  writeManifest({ dir, updatedAt: new Date().toISOString(), movies });
  return movies;
}

export function prettyTitle(name) {
  let t = name.replace(/[._]+/g, ' ').replace(/\s+/g, ' ');
  const y = t.match(/^(.*?)\s*\(?\b((?:19|20)\d\d)\b/);
  t = y ? y[1] : t.replace(/\s*(\d{3,4}p|REMAST\w*|BluRay).*$/i, '');
  return t.replace(/\s*\(\s*$/, '').trim() || name;
}

export function loadCandidates() {
  const out = [];
  for (const m of readManifest().movies) {
    try { for (const c of analyzeCached(m.path).candidates) out.push({ ...c, movie: prettyTitle(c.movie) }); } catch { /* missing */ }
  }
  return out;
}
function analyzeCached(path) {
  const f = analysisPath(path);
  if (!existsSync(f)) throw new Error('not analyzed');
  return JSON.parse(readFileSync(f, 'utf8'));
}

/** Prefilter by energy, optionally describe frames, score with Jev. */
export async function rankLibrary(brief = DEFAULT_BRIEF, { keepFrac = 0.4, minKeep = 30, describe = false, vision = true, generic = false, onStatus } = {}) {
  const everything = loadCandidates();
  if (!everything.length) throw new Error('Library has no candidates. Run footage_analyze first.');
  // Prefilter within each film so every movie gets a fair look (a dark film must not be
  // crowded out by a bright one before Jev has even seen it).
  const byMovie = new Map();
  for (const c of everything) (byMovie.get(c.movie) || byMovie.set(c.movie, []).get(c.movie)).push(c);
  const keep = [];
  for (const group of byMovie.values()) {
    energyScores(group);
    keep.push(...[...group].sort((a, b) => b.energy - a.energy).slice(0, Math.max(minKeep, Math.ceil(group.length * keepFrac))));
  }
  let described = { described: 0, skipped: 'disabled' };
  if (describe) { onStatus?.(`describing ${keep.length} candidates`); described = await describeCandidates(keep); }
  onStatus?.(`scoring ${keep.length} candidates`);
  const scored = await scoreCandidates(keep, brief, { vision, generic, onProgress: (d, n) => onStatus?.(`scoring ${d}/${n}`) });
  // Also reuse any clip already scored in an earlier run (free), even if this run's shortlist skipped it.
  const inKeep = new Set(keep.map(c => `${c.file}|${c.start}|${c.end}`));
  const cf = scoreCachePath(brief + (generic ? '|generic' : ''));
  if (existsSync(cf)) {
    const cache = JSON.parse(readFileSync(cf, 'utf8'));
    for (const c of everything) {
      const k = `${c.file}|${c.start}|${c.end}`;
      if (!inKeep.has(k) && cache[k]) keep.push(Object.assign(c, cache[k]));
    }
  }
  return { all: everything.length, scored: keep, scoring: scored, described };
}

/** Second-generation ranking: score the previous plan's clips plus the new/focus films with the gore-and-effects brief. */
export async function rankLibraryV3({ prevPlanId, focus = [], brief = BRIEF_V3, keepFrac = 0.8, minKeep = 40, vision = true, onStatus } = {}) {
  const everything = loadCandidates();
  const byMovie = new Map();
  for (const c of everything) (byMovie.get(c.movie) || byMovie.set(c.movie, []).get(c.movie)).push(c);
  const prev = new Set();
  if (prevPlanId) for (const c of loadPlan(prevPlanId).clips) prev.add(`${c.file}|${c.start}|${c.end}`);
  const legacy = new Set(); // films scored in the first pass: only the previous plan's clips are re-judged
  const keep = new Map();
  const keyOf = c => `${c.file}|${c.start}|${c.end}`;
  const cf = scoreCachePath(DEFAULT_BRIEF);
  const old = existsSync(cf) ? JSON.parse(readFileSync(cf, 'utf8')) : {};
  for (const [movie, group] of byMovie) {
    energyScores(group);
    const isOld = group.some(c => old[keyOf(c)]);
    const isFocus = focus.some(f => movie.toLowerCase().includes(f.toLowerCase()));
    if (isOld) legacy.add(movie);
    if (!isOld || isFocus) for (const c of [...group].sort((a, b) => b.energy - a.energy).slice(0, isFocus ? group.length : Math.max(minKeep, Math.ceil(group.length * keepFrac)))) keep.set(keyOf(c), c);
    for (const c of group) if (prev.has(keyOf(c))) keep.set(keyOf(c), c);
  }
  const list = [...keep.values()];
  onStatus?.(`scoring ${list.length} candidates`);
  const scoring = await scoreCandidates(list, brief, { vision, extended: true, onProgress: (d, n) => onStatus?.(`scoring ${d}/${n}`) });
  return { all: everything.length, scored: list, scoring, legacyFilms: [...legacy] };
}

// Shared helpers for the beat-synced edit mode (scripts/beatsync.js).
export { run, pool, frameJpeg, parseMetadataStream };

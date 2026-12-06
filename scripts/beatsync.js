// Beat-synced edit mode: turn a playlist plus a footage library into a music edit.
//
//   songs  -> analyze (tools/music/analyze_song.py: beats, bars, energy, drops, key)
//          -> group 3-5 similar songs (tempo, Camelot key, energy, timbre), each group
//             beatmatched to one tempo and crossfaded on 4-bar phrases
//   films  -> the footage pipeline's candidates, scored by Jev against the brief
//          -> impact pass: exact hit frame (motion/flash + loudness jump) and Jev's
//             judgment of "visual impact" and "standout cinematic moment"
//   edit   -> cuts follow the music: every bar when it's quiet, every beat when it's
//             loud, half-beats right after a drop; impacts land on accents
//          -> between groups the music fades and a movie moment plays with its own
//             sound; its hit frame lands exactly on the next group's drop
//
// Plain Node + ffmpeg. The analyzer needs Python with librosa (tools/music/setup.sh).
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, basename, extname, dirname, resolve as resolvePath } from 'node:path';
import { existsSync, mkdirSync, readdirSync, statSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HOME_DIR, footageDir, prepareLibrary, rankLibrary, readManifest, prettyTitle, probe, run, pool, frameJpeg, parseMetadataStream } from './footage.js';
import { askJev, jevConfigured, noul } from './jev.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const ANALYZER = join(REPO, 'tools', 'music', 'analyze_song.py');
const MUSIC_CACHE = join(homedir(), '.clipwise', 'music');
const BEAT_PLANS = join(HOME_DIR, 'beat-plans');
const HIT_CACHE = join(HOME_DIR, 'hits.json');
const IMPACT_CACHE = join(HOME_DIR, 'impact.json');
for (const d of [MUSIC_CACHE, BEAT_PLANS]) mkdirSync(d, { recursive: true });

export const musicDir = () => process.env.MUSIC_DIR?.trim() || join(homedir(), 'Desktop', 'Edit Music');
const AUDIO_EXT = new Set(['.mp3', '.wav', '.flac', '.m4a', '.aac', '.ogg', '.opus', '.aif', '.aiff', '.alac', '.wma']);
const VISION_MODEL = () => process.env.JEV_VISION_MODEL?.trim() || 'jev-preview';
const pythonBin = () => {
  const venv = join(REPO, 'tools', 'music', '.venv', 'bin', 'python');
  return existsSync(venv) ? venv : 'python3';
};
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const loadJson = (f, d) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : d);

export const BEAT_BRIEF =
  'A fast, stylish music-video edit cut to the beat. Wanted: motion and action, dancing and crowds, chases, fights, shootouts, explosions, neon and strong colour, striking faces and iconic cinematic shots. Avoid: title cards, credits and studio logos, static talking heads, dark or murky shots, sex scenes and nudity.';

// ---------- songs ----------
export function listSongs({ dir, files, playlist } = {}) {
  if (files?.length) return files.map(f => resolvePath(f)).filter(f => existsSync(f));
  if (playlist) {
    const base = dirname(resolvePath(playlist));
    return readFileSync(playlist, 'utf8').split(/\r?\n/).map(l => l.trim())
      .filter(l => l && !l.startsWith('#'))
      .map(l => (l.startsWith('/') ? l : join(base, l))).filter(f => existsSync(f));
  }
  const root = dir || musicDir();
  if (!existsSync(root)) throw new Error(`Music folder not found: ${root} (set MUSIC_DIR in .dev.vars or pass dir)`);
  const out = [];
  const walk = d => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const f = join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (AUDIO_EXT.has(extname(e.name).toLowerCase())) out.push(f);
    }
  };
  walk(root);
  return out.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

const songTitle = f => basename(f, extname(f)).replace(/^\d+[\s._-]+/, '').trim();

export async function analyzeSong(file, { force = false } = {}) {
  const st = statSync(file);
  const cache = join(MUSIC_CACHE, createHash('sha1').update(`v1:${file}:${st.size}:${st.mtimeMs}`).digest('hex').slice(0, 12) + '.json');
  if (!force && existsSync(cache)) return JSON.parse(readFileSync(cache, 'utf8'));
  let out;
  try { out = await run(pythonBin(), ['-I', ANALYZER, file]); } catch (e) {
    throw new Error(`Song analysis failed for ${basename(file)}: ${e.message}. Is librosa installed? Run: bash tools/music/setup.sh`);
  }
  const a = { ...JSON.parse(out), file, title: songTitle(file) };
  writeFileSync(cache, JSON.stringify(a));
  return a;
}

export async function analyzeSongs(files, { onStatus, force } = {}) {
  const songs = [];
  for (let i = 0; i < files.length; i++) {
    onStatus?.(`analyzing song ${i + 1}/${files.length}: ${basename(files[i])}`);
    songs.push(await analyzeSong(files[i], { force }));
  }
  return songs;
}

export const songSummary = s => ({ title: s.title, bpm: s.bpm, key: s.key, camelot: s.camelot, minutes: +(s.duration / 60).toFixed(1), drops: s.drops.map(d => +d.t.toFixed(1)) });

// ---------- grouping ----------
function keyDistance(a, b) {
  const n1 = parseInt(a, 10), n2 = parseInt(b, 10), l1 = a.slice(-1), l2 = b.slice(-1);
  const d = Math.min(Math.abs(n1 - n2), 12 - Math.abs(n1 - n2));
  return l1 === l2 ? d : d === 0 ? 1 : d + 1;
}
const tempoGap = (a, b) => Math.abs(Math.log(a.bpm / b.bpm));
const rankOf = (xs, x) => (xs.length < 2 ? 0.5 : xs.filter(v => v < x).length / (xs.length - 1));

export function songDistance(a, b, maxStretch = 0.08) {
  return tempoGap(a, b) / maxStretch + 0.35 * keyDistance(a.camelot, b.camelot) + Math.abs(a.eRank - b.eRank) + 0.5 * Math.abs(a.cRank - b.cRank);
}

/**
 * Split songs into groups of similar tracks that can be beatmatched into each other.
 * order 'auto' regroups the playlist by similarity; 'keep' keeps the order and starts a new
 * group wherever the next song can't be blended or the group is full.
 */
export function groupSongs(songs, { order = 'auto', minGroup = 3, maxGroup = 5, maxStretch = 0.08, maxDistance = 2.4 } = {}) {
  const es = songs.map(s => s.meanEnergy), cs = songs.map(s => s.centroid);
  for (const s of songs) { s.eRank = rankOf(es, s.meanEnergy); s.cRank = rankOf(cs, s.centroid); }
  const ok = (a, b, slack = 1) => tempoGap(a, b) <= maxStretch && songDistance(a, b, maxStretch) < maxDistance * slack;
  const groups = [];
  if (order === 'keep') {
    let cur = [];
    for (const s of songs) {
      if (cur.length && (cur.length >= maxGroup || !ok(cur[cur.length - 1], s))) { groups.push(cur); cur = []; }
      cur.push(s);
    }
    if (cur.length) groups.push(cur);
  } else {
    const left = [...songs];
    while (left.length) {
      const g = [left.shift()];
      for (const slack of [1, 1.35]) {
        while (g.length < maxGroup) {
          const last = g[g.length - 1];
          let bi = -1, bd = Infinity;
          left.forEach((s, i) => {
            if (!ok(last, s, slack)) return;
            const d = songDistance(last, s, maxStretch) + 0.5 * songDistance(g[0], s, maxStretch);
            if (d < bd) { bd = d; bi = i; }
          });
          if (bi < 0) break;
          g.push(left.splice(bi, 1)[0]);
        }
        if (g.length >= minGroup) break;
      }
      groups.push(g);
    }
  }
  return groups.map(g => {
    const sorted = [...g.map(s => s.bpm)].sort((a, b) => a - b);
    const bpm = +sorted[Math.floor(sorted.length / 2)].toFixed(2);
    return { bpm, songs: g.map(s => ({ ...s, rate: +(bpm / s.bpm).toFixed(5) })) };
  });
}

// ---------- music timeline ----------
function dropBeat(s) {
  if (s.drops?.length) return s.drops[0].beat;
  // no clear drop: the loudest bar after the first quarter of the song
  let best = s.downbeats[0], be = -1;
  for (const d of s.downbeats) {
    const t = s.beats[d];
    if (t < s.duration * 0.25 || t > s.duration * 0.8) continue;
    const e = s.energy.slice(d, d + 8).reduce((a, b) => a + b, 0);
    if (e > be) { be = e; best = d; }
  }
  return best;
}

function outBeat(s, inBeat, maxSrcSeconds) {
  const limit = Math.min(s.duration - 0.5, s.beats[inBeat] + maxSrcSeconds);
  let best = null;
  for (const d of s.downbeats) if (d >= inBeat + 32 && s.beats[d] <= limit && (d - inBeat) % 16 === 0) best = d;
  if (best === null) for (const d of s.downbeats) if (d >= inBeat + 16 && s.beats[d] <= limit) best = d;
  if (best === null) best = s.downbeats.filter(d => s.beats[d] <= s.duration - 0.5).pop() ?? s.beats.length - 1;
  return best;
}

/**
 * Lay the groups out on one output timeline. Returns audio segments, the beats that drive the
 * cuts, and the spans reserved for movie moments.
 */
export function buildTimeline(groups, moments, { maxSongSeconds = 0, crossfadeBeats = 16, groupFadeBeats = 8, openWithMoment = false } = {}) {
  const audio = [], beats = [], blocks = [];
  let t = 0, mi = 0;
  const placeMoment = (at, nextBeat) => {
    const m = moments[mi++];
    if (!m) return 0;
    audio.push({ kind: 'film', file: m.file, movie: m.movie, srcIn: m.srcIn, srcOut: m.hitT + m.tail, rate: 1, start: at, fadeIn: 0.15, fadeOut: m.tail, gainDb: m.gainDb });
    blocks.push({ kind: 'moment', file: m.file, movie: m.movie, in: m.srcIn, start: at, end: at + m.lead + nextBeat, hitAt: at + m.lead, hitT: m.hitT });
    return m.lead;
  };
  if (openWithMoment && groups.length) t += placeMoment(0, 60 / groups[0].bpm);
  groups.forEach((g, gi) => {
    const P = 60 / g.bpm;
    g.songs.forEach((s, si) => {
      const lastInGroup = si === g.songs.length - 1, finalSong = lastInGroup && gi === groups.length - 1;
      const startsOnDrop = si === 0 && (gi > 0 || openWithMoment);
      const inB = startsOnDrop ? dropBeat(s) : s.downbeats[0];
      const outB = outBeat(s, inB, maxSongSeconds > 0 ? maxSongSeconds * s.rate : Infinity);
      const srcIn = s.beats[inB], srcOut = s.beats[outB], start = t;
      const at = x => start + (x - srcIn) / s.rate;
      const fadeIn = si === 0 ? 0 : crossfadeBeats * P;
      const fadeOut = (!lastInGroup ? crossfadeBeats : finalSong ? 16 : groupFadeBeats) * P;
      audio.push({ kind: 'song', file: s.file, title: s.title, srcIn, srcOut, rate: s.rate, start, fadeIn, fadeOut, gainDb: +clamp(-12 - s.loudnessDb, -9, 9).toFixed(2) });
      // this song owns the beats from the middle of its fade-in to the middle of its crossfade-out
      const ownFrom = start + fadeIn / 2;
      const ownTo = lastInGroup ? at(srcOut) - (finalSong ? 0 : groupFadeBeats * P) : at(srcOut) - fadeOut / 2;
      const downs = new Set(s.downbeats), drops = new Set(s.drops.map(d => d.beat));
      if (startsOnDrop) drops.add(inB);
      for (let k = inB; k <= outB; k++) {
        const bt = at(s.beats[k]);
        if (bt < ownFrom - 1e-6 || bt >= ownTo - 1e-6) continue;
        beats.push({ t: +bt.toFixed(4), energy: s.energy[k] ?? 0.5, strength: s.strength[k] ?? 0.5, downbeat: downs.has(k), drop: drops.has(k), song: s.title });
      }
      if (!lastInGroup) t = at(srcOut) - crossfadeBeats * P;
      else if (!finalSong) {
        const fadeStart = at(srcOut) - groupFadeBeats * P;
        const lead = placeMoment(fadeStart, 60 / groups[gi + 1].bpm);
        t = fadeStart + (lead || groupFadeBeats * P);
      } else t = at(srcOut);
    });
  });
  beats.sort((a, b) => a.t - b.t);
  return { audio, beats, blocks, total: +t.toFixed(3) };
}

// ---------- cut points ----------
export function buildSlots(beats, blocks, total, { rhythm = 'adaptive', minCut = 0.33, low = 0.35, high = 0.7 } = {}) {
  const cuts = new Map(); // time -> accent
  const add = (t, accent = false) => { const k = +t.toFixed(4); cuts.set(k, (cuts.get(k) || false) || accent); };
  let dropZoneUntil = -1;
  for (let k = 0; k < beats.length;) {
    const b = beats[k];
    const P = (beats[k + 1]?.t ?? b.t + 0.5) - b.t;
    if (b.drop) dropZoneUntil = k + 8;
    add(b.t, b.drop || (b.downbeat && b.strength >= 0.75));
    let step = rhythm === 'beat' ? 1 : rhythm === 'bar' ? 4 : rhythm === 'half' ? 1 : b.energy < low ? 4 : b.energy < high ? 2 : 1;
    const half = rhythm === 'half' || (rhythm === 'adaptive' && k < dropZoneUntil);
    if (half && P / 2 >= 0.22) add(b.t + P / 2);
    if (half) step = 1;
    if (step === 4) { let j = k + 1; while (j < beats.length && j < k + 4 && !beats[j].downbeat) j++; step = Math.max(1, j - k); }
    while (beats[k + step] && beats[k + step].t - b.t < minCut && !half) step++;
    k += step;
  }
  add(0); add(total);
  for (const bl of blocks) { add(bl.start); add(bl.end, true); }
  const times = [...cuts.keys()].sort((a, b) => a - b).filter(t => t >= 0 && t <= total);
  const boundary = new Set([0, total, ...blocks.flatMap(b => [+b.start.toFixed(4), +b.end.toFixed(4)])]);
  const kept = [];
  for (const t of times) {
    if (kept.length && t - kept[kept.length - 1] < 0.2) {
      if (boundary.has(t) && !boundary.has(kept[kept.length - 1])) kept[kept.length - 1] = t;
      continue;
    }
    kept.push(t);
  }
  const inBlock = t => blocks.some(bl => t >= bl.start - 1e-4 && t < bl.end - 1e-4);
  const energyAt = t => { let e = 0.5; for (const b of beats) { if (b.t > t + 1e-4) break; e = b.energy; } return e; };
  const slots = [];
  for (let i = 0; i < kept.length - 1; i++) {
    const a = kept[i], b = kept[i + 1];
    if (inBlock(a + 1e-3)) continue;
    slots.push({ start: a, dur: +(b - a).toFixed(4), energy: energyAt(a), accent: !!cuts.get(a) });
  }
  return slots;
}

// ---------- impact analysis (exact hit frame + loudness jump) ----------
async function hitAnalysis(c) {
  const vframes = []; let cur = null;
  await run('ffmpeg', ['-v', 'error', '-ss', String(c.start), '-t', String(c.dur), '-i', c.file, '-an', '-sn', '-vf',
    "fps=12,scale=160:-2,signalstats,select='gte(scene,0)',metadata=print:file=-", '-f', 'null', '-'], {
    onLine: line => {
      const m = line.match(/pts_time:([\d.]+)/);
      if (m) { if (cur) vframes.push(cur); cur = { t: Number(m[1]) }; return; }
      if (!cur) return;
      const eq = line.indexOf('=');
      if (eq < 0) return;
      const k = line.slice(0, eq), v = Number(line.slice(eq + 1));
      if (k === 'lavfi.scene_score') cur.scene = v; else if (k === 'lavfi.signalstats.YAVG') cur.y = v;
    },
  });
  if (cur) vframes.push(cur);
  let hitV = 0, tV = c.dur / 2;
  for (let i = 1; i < vframes.length; i++) {
    const f = vframes[i];
    if (f.t < 0.25 || f.t > c.dur - 0.1) continue;
    const v = (f.scene ?? 0) + Math.max(0, (f.y ?? 0) - (vframes[i - 1].y ?? 0)) / 80;
    if (v > hitV) { hitV = v; tV = f.t; }
  }
  let hitA = 0, tA = null, meanLufs = null;
  if (c.hasAudio !== false) {
    const meter = parseMetadataStream('lavfi.r128.M');
    try {
      await run('ffmpeg', ['-v', 'error', '-ss', String(c.start), '-t', String(c.dur), '-i', c.file, '-vn', '-sn', '-af',
        'ebur128=metadata=1,ametadata=print:key=lavfi.r128.M:file=-', '-f', 'null', '-'], { onLine: meter.onLine });
    } catch { /* no audio stream */ }
    const M = meter.rows.filter(([, v]) => Number.isFinite(v));
    if (M.length > 8) {
      const live = M.filter(([, v]) => v > -60);
      meanLufs = live.length ? 10 * Math.log10(live.reduce((s, [, v]) => s + 10 ** (v / 10), 0) / live.length) : -70;
      for (let i = 6; i < M.length; i++) {
        const prev = M.slice(Math.max(0, i - 15), i - 2).map(([, v]) => Math.max(v, -60));
        const jump = Math.max(M[i][1], -60) - prev.reduce((s, v) => s + v, 0) / prev.length;
        if (jump > hitA) { hitA = jump; tA = Math.max(0, M[i][0] - 0.2); }
      }
    }
  }
  // the loudness meter lags; when the sound jump is clear, snap to the biggest visual change near it
  let t = tV;
  if (tA !== null && hitA >= 8) {
    const near = vframes.filter(f => f.t >= tA - 0.5 && f.t <= tA + 0.15 && f.t >= 0.25);
    t = near.length ? near.reduce((a, b) => ((b.scene ?? 0) > (a.scene ?? 0) ? b : a)).t : tA;
  }
  return {
    hitT: +(c.start + t).toFixed(3), hitV: +hitV.toFixed(3), hitA: +hitA.toFixed(1),
    meanLufs: meanLufs === null ? null : +meanLufs.toFixed(1),
    hitStrength: +(0.5 * Math.min(1, hitV / 0.6) + 0.5 * Math.min(1, hitA / 15)).toFixed(3),
  };
}

async function judgeImpact(group) {
  const assets = {};
  const clips = await Promise.all(group.map(async (c, i) => {
    const keys = [];
    const times = [c.start + 0.1, c.hitT - 0.4, c.hitT, c.hitT + 0.3].filter(x => x >= c.start && x <= c.end);
    for (let k = 0; k < times.length; k++) {
      try {
        const key = `clip${i}_${k}`;
        assets[key] = { type: 'image', format: 'jpg', data_base64: (await frameJpeg(c.file, times[k])).toString('base64') };
        keys.push(key);
      } catch { /* skip frame */ }
    }
    return { i, movie: c.movie, seconds: c.dur, frames_in_time_order_last_three_around_the_peak: keys, audio: { loudnessJumpDb: c.hitA, avgLoudnessLufs: c.meanLufs }, visual: { peakChange: c.hitV } };
  }));
  const q = {};
  group.forEach((_, i) => {
    q[`h${i}`] = noul({ question: `Does \`clips[${i}]\` contain a sudden visual impact: an explosion, gunshot or muzzle flash, a punch or hit, a crash or smash, a burst of light, or a sharp dramatic reveal?` },
      { true: 'A clear, sudden impact moment', false: 'No sudden impact' });
    q[`s${i}`] = noul({ question: `Would \`clips[${i}]\` work as a standout cinematic moment in a music edit, played with its own sound: an iconic line or confrontation, a shootout, an explosion, a big entrance, or a needle-drop scene?` },
      { true: 'A memorable, standout movie moment', false: 'Ordinary footage' });
  });
  const r = await askJev({ clips }, q, { timeoutMs: 90000, assets, model: VISION_MODEL() });
  group.forEach((c, i) => { c.jevImpact = Number(r.answers[`h${i}`]?.noul ?? 0); c.jevStandout = Number(r.answers[`s${i}`]?.noul ?? 0); });
}

/** Find exact hit frames for a shortlist and (if Jev is configured) judge impact and "standout moment". */
export async function analyzeImpacts(cands, { onStatus } = {}) {
  const hits = loadJson(HIT_CACHE, {}), judged = loadJson(IMPACT_CACHE, {});
  const key = c => `${c.file}|${c.start}|${c.end}`;
  const hasAudio = new Map();
  let n = 0;
  await pool(cands, 4, async c => {
    if (!hasAudio.has(c.file)) hasAudio.set(c.file, probe(c.file).then(p => !!p.acodec).catch(() => false));
    c.hasAudio = await hasAudio.get(c.file);
    const k = key(c);
    if (!hits[k]) { try { hits[k] = await hitAnalysis(c); } catch { hits[k] = { hitT: null, hitStrength: 0, hitA: 0, hitV: 0 }; } }
    Object.assign(c, hits[k]);
    if (++n % 25 === 0) { onStatus?.(`finding hit frames ${n}/${cands.length}`); writeFileSync(HIT_CACHE, JSON.stringify(hits)); }
  });
  writeFileSync(HIT_CACHE, JSON.stringify(hits));
  let via = 'heuristic';
  if (jevConfigured()) {
    via = 'jev-vision';
    const todo = cands.filter(c => c.hitT !== null && !judged[key(c)]);
    const groups = [];
    for (let i = 0; i < todo.length; i += 5) groups.push(todo.slice(i, i + 5));
    let done = 0;
    await pool(groups, 3, async g => {
      try { await judgeImpact(g); for (const c of g) judged[key(c)] = { jevImpact: c.jevImpact, jevStandout: c.jevStandout }; } catch { /* left heuristic */ }
      done += g.length; onStatus?.(`Jev judging impacts ${done}/${todo.length}`);
      if (done % 50 < 5) writeFileSync(IMPACT_CACHE, JSON.stringify(judged));
    });
    writeFileSync(IMPACT_CACHE, JSON.stringify(judged));
  }
  for (const c of cands) {
    Object.assign(c, judged[key(c)] || {});
    const a = Math.min(1, (c.hitA ?? 0) / 14);
    c.impact = +(c.jevImpact !== undefined ? 0.55 * c.jevImpact + 0.45 * (c.hitStrength ?? 0) : (c.hitStrength ?? 0)).toFixed(3);
    c.standout = +(c.jevStandout !== undefined ? 0.45 * c.jevStandout + 0.3 * a + 0.25 * (c.score ?? 0) : 0.6 * a + 0.4 * (c.score ?? 0)).toFixed(3);
  }
  return { via, analyzed: cands.length };
}

// ---------- movie moments between groups ----------
function findFilm(movie) {
  const m = readManifest().movies.find(x => prettyTitle(x.movie).toLowerCase().includes(String(movie).toLowerCase()) || basename(x.source).toLowerCase().includes(String(movie).toLowerCase()));
  return m ? { file: m.path, movie: prettyTitle(m.movie) } : null;
}

/**
 * Choose `count` movie moments. pins: [{movie, hit, lead?}] with hit = seconds into the film
 * where the impact frame is (gunshot, explosion, last word of the line). Auto picks need sound.
 */
export function pickMoments(cands, count, { pins = [], maxLead = 8, minLead = 2.5, tail = 1.0 } = {}) {
  const out = [], unmatched = [];
  const gainFor = lufs => +clamp(-16 - (lufs ?? -23), -6, 14).toFixed(1);
  for (const p of pins) {
    if (out.length >= count) break;
    const f = findFilm(p.movie);
    if (!f) { unmatched.push(p); continue; }
    const lead = clamp(p.lead ?? 6, 1, 20);
    out.push({ ...f, hitT: p.hit, srcIn: Math.max(0, p.hit - lead), lead: Math.min(lead, p.hit), tail, gainDb: 6, pinned: true });
  }
  const usedMovies = new Set(out.map(m => m.movie));
  const pool2 = cands.filter(c => c.hitT !== null && c.hasAudio && (c.hitA ?? 0) >= 6 && (c.sexual ?? 0) <= 0.12)
    .sort((a, b) => b.standout - a.standout);
  for (const pass of [true, false]) {
    for (const c of pool2) {
      if (out.length >= count) break;
      if (pass && usedMovies.has(c.movie)) continue;
      if (out.some(m => m.file === c.file && Math.abs(m.hitT - c.hitT) < 30)) continue;
      let srcIn = Math.max(c.start, c.hitT - maxLead);
      if (c.hitT - srcIn < minLead) srcIn = Math.max(0, c.hitT - 4);
      out.push({ file: c.file, movie: c.movie, hitT: c.hitT, srcIn: +srcIn.toFixed(3), lead: +(c.hitT - srcIn).toFixed(3), tail, gainDb: gainFor(c.meanLufs), standout: c.standout });
      usedMovies.add(c.movie);
    }
  }
  return { moments: out, unmatched };
}

// ---------- clip assignment ----------
export function assignClips(slots, cands, { maxShareOneMovie = 0.35, reuseGap = 45, minScore = 0.15, maxSexual = 0.12 } = {}) {
  const pool2 = cands.filter(c => (c.score ?? 0) >= minScore && (c.sexual ?? 0) <= maxSexual && c.dur >= 0.4);
  if (!pool2.length) throw new Error('No usable footage: nothing scored above minScore.');
  const energies = pool2.map(c => c.energy ?? 0).sort((a, b) => a - b);
  for (const c of pool2) {
    let lo = 0, hi = energies.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (energies[m] < (c.energy ?? 0)) lo = m + 1; else hi = m; }
    c.vis = energies.length > 1 ? lo / (energies.length - 1) : 0.5;
    c.cursor = c.start + 0.15; c.lastUsed = -Infinity; c.uses = 0; c.hitUsed = false;
  }
  const movies = new Set(pool2.map(c => c.movie));
  const movieTime = new Map();
  const out = [];
  let prev = null, prev2 = null;
  const tryPick = (slot, strict) => {
    let best = null, bs = -Infinity, bin = 0, bhit = false;
    for (const c of pool2) {
      if (strict && slot.start - c.lastUsed < reuseGap) continue;
      if (c.movie === prev && (strict || movies.size > 1)) continue;
      if (strict && movies.size > 2 && slot.start > 60 && (movieTime.get(c.movie) || 0) > maxShareOneMovie * slot.start) continue;
      const useHit = slot.accent && c.hitT != null && !c.hitUsed && c.hitT >= c.start && c.hitT + slot.dur <= c.end + 0.5;
      let inPt;
      if (useHit) inPt = c.hitT;
      else if (c.cursor + slot.dur <= c.end) inPt = c.cursor;
      else if (!strict && c.dur >= slot.dur) inPt = c.start;
      else continue;
      const s = (c.score ?? 0) + 0.8 * (1 - Math.abs(c.vis - slot.energy))
        + (slot.accent ? 1.2 * (useHit ? (c.impact ?? 0) : 0.3 * (c.impact ?? 0)) : 0)
        - (c.movie === prev2 ? 0.25 : 0) - 0.15 * c.uses;
      if (s > bs) { bs = s; best = c; bin = inPt; bhit = useHit; }
    }
    return best ? { c: best, inPt: bin, hit: bhit } : null;
  };
  for (const slot of slots) {
    const pick = tryPick(slot, true) || tryPick(slot, false);
    if (!pick) {
      if (out.length) { out[out.length - 1].dur = +(out[out.length - 1].dur + slot.dur).toFixed(4); continue; }
      throw new Error('Footage library too small for this edit.');
    }
    const { c, inPt, hit } = pick;
    out.push({ kind: 'beat', file: c.file, movie: c.movie, in: +inPt.toFixed(3), start: slot.start, dur: slot.dur, accent: slot.accent, hit });
    if (hit) c.hitUsed = true; else c.cursor = inPt + slot.dur + 0.3;
    c.lastUsed = slot.start; c.uses++;
    movieTime.set(c.movie, (movieTime.get(c.movie) || 0) + slot.dur);
    prev2 = prev; prev = c.movie;
  }
  return out;
}

// ---------- plan ----------
const ASPECTS = { '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080], '4:5': [1080, 1350] };

export async function planBeatEdit(opts = {}, { onStatus } = {}) {
  const files = listSongs(opts);
  if (!files.length) throw new Error('No songs found.');
  const songs = await analyzeSongs(files, { onStatus });
  const groups = groupSongs(songs, opts);
  const brief = opts.brief || BEAT_BRIEF;

  onStatus?.('preparing footage');
  await prepareLibrary(opts.footageDir || footageDir(), { onStatus });
  const ranked = await rankLibrary(brief, { vision: opts.vision !== false, generic: true, keepFrac: opts.keepFrac ?? 0.5, onStatus });
  const cands = ranked.scored.filter(c => (c.sexual ?? 0) <= (opts.maxSexual ?? 0.12));

  const shortlist = [...cands].sort((a, b) => (b.score ?? 0) + 0.3 * (b.energy ?? 0) - ((a.score ?? 0) + 0.3 * (a.energy ?? 0))).slice(0, opts.impactShortlist ?? 400);
  onStatus?.(`finding hit frames in ${shortlist.length} clips`);
  const impacts = await analyzeImpacts(shortlist, { onStatus });

  const needed = Math.max(0, groups.length - 1) + (opts.openWithMoment ? 1 : 0);
  const { moments, unmatched } = pickMoments(shortlist, needed, { pins: opts.moments || [] });

  const tl = buildTimeline(groups, moments, opts);
  const slots = buildSlots(tl.beats, tl.blocks, tl.total, { rhythm: opts.rhythm || 'adaptive', minCut: opts.minCut ?? 0.33 });
  onStatus?.(`matching ${slots.length} cuts to footage`);
  const beatClips = assignClips(slots, cands, { maxShareOneMovie: opts.maxShareOneMovie ?? 0.35, minScore: opts.minScore ?? 0.15, maxSexual: opts.maxSexual ?? 0.12 });
  const video = [...tl.blocks.map(b => ({ kind: 'moment', file: b.file, movie: b.movie, in: b.in, start: b.start, dur: +(b.end - b.start).toFixed(4), hitAt: b.hitAt })), ...beatClips]
    .sort((a, b) => a.start - b.start);

  const [width, height] = ASPECTS[opts.aspect || '16:9'] || ASPECTS['16:9'];
  const id = 'beat-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const plan = {
    id, kind: 'beat', createdAt: new Date().toISOString(), brief,
    settings: { width, height, fps: opts.fps || 30, fit: opts.fit || 'crop', rhythm: opts.rhythm || 'adaptive' },
    groups: groups.map(g => ({ bpm: g.bpm, songs: g.songs.map(s => ({ title: s.title, file: s.file, bpm: s.bpm, key: s.key, camelot: s.camelot, rate: s.rate })) })),
    moments, audio: tl.audio, video, totalSeconds: tl.total,
  };
  writeFileSync(join(BEAT_PLANS, `${id}.json`), JSON.stringify(plan, null, 1));
  const perMovie = {};
  for (const v of video) perMovie[v.movie] = +((perMovie[v.movie] || 0) + v.dur).toFixed(1);
  return {
    planId: id, minutes: +(tl.total / 60).toFixed(2), cuts: beatClips.length, accentsOnHits: beatClips.filter(c => c.hit).length,
    groups: plan.groups.map(g => ({ bpm: g.bpm, songs: g.songs.map(s => `${s.title} (${s.bpm.toFixed(0)} BPM, ${s.camelot}, x${s.rate})`) })),
    moments: moments.map(m => ({ movie: m.movie, hitAtFilmSecond: m.hitT, leadSeconds: m.lead, pinned: !!m.pinned })),
    momentsShort: Math.max(0, needed - moments.length), pinsUnmatched: unmatched,
    secondsPerMovie: perMovie, scoredBy: ranked.scoring.via, impactsBy: impacts.via,
  };
}

export function loadBeatPlan(id) {
  if (id) return JSON.parse(readFileSync(join(BEAT_PLANS, id.endsWith('.json') ? id : `${id}.json`), 'utf8'));
  const latest = readdirSync(BEAT_PLANS).filter(f => f.endsWith('.json')).sort().pop();
  if (!latest) throw new Error('No beat plans yet. Run beat_plan first.');
  return JSON.parse(readFileSync(join(BEAT_PLANS, latest), 'utf8'));
}

// ---------- render ----------
export async function renderBeatPlan(plan, outPath, { onProgress } = {}) {
  const { width, height, fps, fit } = plan.settings;
  const tmp = join(HOME_DIR, 'render-tmp', plan.id);
  rmSync(tmp, { recursive: true, force: true }); mkdirSync(tmp, { recursive: true });
  const scale = fit === 'pad'
    ? `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`
    : `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`;
  // exact frame counts from absolute times, so 1000 short cuts never drift off the beat
  const segs = plan.video.map((v, i) => ({ ...v, i, frames: Math.round((v.start + v.dur) * fps) - Math.round(v.start * fps) })).filter(v => v.frames > 0);
  let done = 0;
  const files = await pool(segs, 4, async v => {
    const out = join(tmp, `${String(v.i).padStart(5, '0')}.mp4`);
    const args = ['-y', '-v', 'error', '-ss', String(v.in), '-i', v.file, '-map', '0:v:0', '-an', '-sn',
      '-vf', `${scale},setsar=1,fps=${fps},tpad=stop_mode=clone:stop_duration=2,format=yuv420p`, '-frames:v', String(v.frames)];
    try { await run('ffmpeg', [...args, '-c:v', 'h264_videotoolbox', '-b:v', '12M', '-allow_sw', '1', out]); }
    catch { await run('ffmpeg', [...args, '-c:v', 'libx264', '-crf', '19', '-preset', 'veryfast', out]); }
    onProgress?.(++done, segs.length);
    return out;
  });
  const list = join(tmp, 'list.txt');
  writeFileSync(list, files.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'));
  const videoOnly = join(tmp, 'video.mp4');
  await run('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', videoOnly]);

  // music: every song/film piece is trimmed, tempo-matched, faded and placed, then mixed and loudness-normalised
  const inputs = [], chains = [], labels = [];
  plan.audio.forEach((a, i) => {
    const srcLen = a.srcOut - a.srcIn, L = srcLen / a.rate;
    inputs.push('-ss', String(a.srcIn), '-t', String(srcLen), '-i', a.file);
    const f = ['aresample=48000', 'aformat=sample_fmts=fltp:channel_layouts=stereo'];
    if (Math.abs(a.rate - 1) > 1e-4) f.push(`atempo=${a.rate.toFixed(5)}`);
    f.push(`volume=${a.gainDb}dB`);
    if (a.fadeIn > 0) f.push(`afade=t=in:st=0:d=${a.fadeIn.toFixed(3)}:curve=qsin`);
    if (a.fadeOut > 0) f.push(`afade=t=out:st=${Math.max(0, L - a.fadeOut).toFixed(3)}:d=${a.fadeOut.toFixed(3)}:curve=qsin`);
    f.push(`adelay=delays=${Math.round(a.start * 1000)}:all=1`);
    chains.push(`[${i}:a]${f.join(',')}[a${i}]`); labels.push(`[a${i}]`);
  });
  const total = plan.totalSeconds;
  const graph = `${chains.join(';')};${labels.join('')}amix=inputs=${labels.length}:normalize=0:dropout_transition=0,apad,atrim=0:${total.toFixed(3)},loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[mix]`;
  const audioOnly = join(tmp, 'audio.m4a');
  onProgress?.(segs.length, segs.length, 'mixing audio');
  await run('ffmpeg', ['-y', '-v', 'error', ...inputs, '-filter_complex', graph, '-map', '[mix]', '-c:a', 'aac', '-b:a', '256k', audioOnly]);

  mkdirSync(dirname(outPath), { recursive: true });
  await run('ffmpeg', ['-y', '-v', 'error', '-i', videoOnly, '-i', audioOnly, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-t', total.toFixed(3), '-movflags', '+faststart', outPath]);
  rmSync(tmp, { recursive: true, force: true });
  const p = await probe(outPath);
  return { path: outPath, duration: p.duration, size: p.size, cuts: segs.length };
}

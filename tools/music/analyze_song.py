#!/usr/bin/env python3
"""
analyze_song.py <audio file>  ->  JSON on stdout

Beat grid, bars, per-beat energy, drops, key (with Camelot code) and a few
timbre numbers, for the beat-synced edit mode (scripts/beatsync.js).

Tempo is normalised into 80-160 BPM (half/double time folded) so songs can be
compared and beatmatched. Needs: ffmpeg on PATH, numpy, librosa.
"""
import json
import subprocess
import sys

import numpy as np
import librosa

SR = 22050
HOP = 512

MAJOR_PROFILE = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
MINOR_PROFILE = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])
PITCHES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
CAMELOT_MAJOR = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1]   # by pitch class, letter B
CAMELOT_MINOR = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10]   # by pitch class, letter A


def decode(path):
    r = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-i", path, "-vn", "-ac", "1",
                        "-ar", str(SR), "-f", "f32le", "-"], capture_output=True, check=True)
    y = np.frombuffer(r.stdout, dtype=np.float32).copy()
    if y.size < SR * 5:
        raise SystemExit("audio shorter than 5 seconds")
    return y


def norm01(x, lo=10, hi=95):
    a, b = np.percentile(x, lo), np.percentile(x, hi)
    return np.clip((x - a) / (b - a + 1e-9), 0, 1)


def per_beat(series, frames):
    """Mean of a frame-rate series over each beat interval."""
    out = []
    for i in range(len(frames)):
        a = frames[i]
        b = frames[i + 1] if i + 1 < len(frames) else min(len(series), a + (a - frames[i - 1] if i else 10))
        out.append(float(np.mean(series[a:max(b, a + 1)])))
    return np.array(out)


def main(path):
    y = decode(path)
    duration = len(y) / SR
    oenv = librosa.onset.onset_strength(y=y, sr=SR, hop_length=HOP)
    tempo, beat_frames = librosa.beat.beat_track(onset_envelope=oenv, sr=SR, hop_length=HOP, trim=False)
    tempo = float(np.atleast_1d(tempo)[0])
    beats = librosa.frames_to_time(beat_frames, sr=SR, hop_length=HOP)
    if len(beats) < 16:
        raise SystemExit("could not find a beat")

    # fold tempo into 80-160 BPM by inserting midpoints or dropping every other beat
    period = float(np.median(np.diff(beats)))
    bpm = 60.0 / period
    while bpm < 80:
        mids = (beats[:-1] + beats[1:]) / 2
        beats = np.sort(np.concatenate([beats, mids]))
        bpm *= 2
    while bpm >= 160:
        beats = beats[::2]
        bpm /= 2
    # beat frames are quantised to the hop size; a straight-line fit over the grid gives the real tempo
    idx = np.arange(len(beats))
    d = np.diff(beats)
    steady = np.abs(d - np.median(d)) < 0.12 * np.median(d)
    keep = np.concatenate([[True], steady]) & np.concatenate([steady, [True]])
    slope = np.polyfit(idx[keep], beats[keep], 1)[0] if keep.sum() > 8 else float(np.median(d))
    bpm = 60.0 / float(slope)
    frames = librosa.time_to_frames(beats, sr=SR, hop_length=HOP)

    # loudness and bass per beat
    rms = librosa.feature.rms(y=y, hop_length=HOP)[0]
    rms_db = librosa.amplitude_to_db(rms + 1e-9)
    mel = librosa.feature.melspectrogram(y=y, sr=SR, hop_length=HOP, n_mels=64, fmax=8000)
    mel_f = librosa.mel_frequencies(n_mels=64, fmax=8000)
    bass_db = librosa.power_to_db(mel[mel_f < 150].sum(axis=0) + 1e-9)
    beat_db = per_beat(rms_db, frames)
    beat_bass = per_beat(bass_db, frames)
    beat_onset = per_beat(oenv, frames)
    energy = norm01(0.7 * norm01(beat_db) + 0.3 * norm01(beat_bass), 0, 100)
    strength = norm01(beat_onset)

    # downbeat phase. Drops land on beat one of a bar, so the strongest beat-level energy rise
    # (if there is a clear one) sets the phase; otherwise use where onsets and bass are strongest.
    bass01 = norm01(beat_bass)
    best_rise, best_k = 0.0, None
    for k in range(16, len(beats) - 16):
        if beats[k] < duration * 0.12 or beats[k] > duration * 0.88:
            continue
        rise = (np.mean(energy[k:k + 16]) - np.mean(energy[k - 16:k])) + 0.5 * (np.mean(bass01[k:k + 16]) - np.mean(bass01[k - 16:k]))
        if rise > best_rise:
            best_rise, best_k = rise, k
    if best_k is not None and best_rise > 0.3:
        # the long windows find the region; short windows find the exact beat the energy jumps on
        lo, hi = max(8, best_k - 8), min(len(beats) - 4, best_k + 8)
        sharp = [(np.mean(energy[k:k + 4]) - np.mean(energy[k - 8:k])) + 0.5 * (np.mean(bass01[k:k + 4]) - np.mean(bass01[k - 8:k])) for k in range(lo, hi)]
        best_k = lo + int(np.argmax(sharp))
        phase = best_k % 4
    else:
        phase = int(np.argmax([np.sum(strength[p::4]) + np.sum(bass01[p::4]) for p in range(4)]))
    downbeats = list(range(phase, len(beats), 4))

    # drops: bars where the next 4 bars are much stronger than the previous 4
    bar_e = np.array([np.mean(energy[d:d + 4]) for d in downbeats])
    bar_bass = np.array([np.mean(norm01(beat_bass)[d:d + 4]) for d in downbeats])
    drops = []
    hi_level = np.percentile(bar_e, 65)
    for j in range(4, len(downbeats) - 4):
        t = beats[downbeats[j]]
        if t < duration * 0.12 or t > duration * 0.88:
            continue
        after, before = np.mean(bar_e[j:j + 4]), np.mean(bar_e[j - 4:j])
        rise = (after - before) + 0.5 * (np.mean(bar_bass[j:j + 4]) - np.mean(bar_bass[j - 4:j]))
        if after >= hi_level and rise > 0.15:
            drops.append((float(rise), j))
    drops.sort(reverse=True)
    picked = []
    for rise, j in drops:
        if all(abs(j - k) >= 16 for _, k in picked):
            picked.append((rise, j))
        if len(picked) == 4:
            break
    drop_list = [{"beat": downbeats[j], "t": round(float(beats[downbeats[j]]), 3), "strength": round(r, 3)}
                 for r, j in sorted(picked, key=lambda x: -x[0])]

    # key (Krumhansl-Schmuckler on mean chroma)
    chroma = librosa.feature.chroma_cqt(y=y, sr=SR, hop_length=HOP).mean(axis=1)
    best = None
    for pc in range(12):
        for mode, prof in (("major", MAJOR_PROFILE), ("minor", MINOR_PROFILE)):
            r = np.corrcoef(np.roll(prof, pc), chroma)[0, 1]
            if best is None or r > best[0]:
                best = (r, pc, mode)
    _, pc, mode = best
    camelot = f"{CAMELOT_MAJOR[pc]}B" if mode == "major" else f"{CAMELOT_MINOR[pc]}A"

    centroid = float(np.mean(librosa.feature.spectral_centroid(y=y, sr=SR, hop_length=HOP)))
    onsets = librosa.onset.onset_detect(onset_envelope=oenv, sr=SR, hop_length=HOP)

    print(json.dumps({
        "file": path,
        "duration": round(duration, 3),
        "bpm": round(bpm, 2),
        "beats": [round(float(t), 3) for t in beats],
        "downbeats": downbeats,
        "energy": [round(float(e), 3) for e in energy],
        "strength": [round(float(s), 3) for s in strength],
        "drops": drop_list,
        "key": f"{PITCHES[pc]} {mode}",
        "camelot": camelot,
        "loudnessDb": round(float(np.percentile(rms_db, 90)), 2),
        "meanEnergy": round(float(np.mean(beat_db)), 2),
        "centroid": round(centroid, 1),
        "onsetsPerSec": round(len(onsets) / duration, 3),
    }))


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])

#!/usr/bin/env python3
"""
verify_and_convert.py - check that files in "firefox airlock" are what they claim to be,
then convert genuine video files to MP4.

Pipeline per file:
  1. Magic-byte sniff (ignores the extension). Executables/scripts -> rejected/.
  2. Archives, unknown types, or extension/content mismatch -> held/ for review.
  3. Optional ClamAV scan (used automatically if `clamscan` is installed).
  4. ffprobe: container must match the sniffed type, needs a real video stream
     and a plausible duration.
  5. Remux (lossless) to MP4 when codecs allow it, otherwise transcode only the
     incompatible streams. Output is verified before it is moved into library/.

Nothing is ever deleted. Originals go to processed/, bad files to held/ or rejected/.

Requires: python3.9+, ffmpeg, ffprobe. Optional: clamscan.
NOTE: ffprobe/ffmpeg parse untrusted data. Run this inside a VM/container if you can.
"""
import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import time
from pathlib import Path

# ---------- configuration ----------
VIDEO_EXTS = {".mkv", ".webm", ".mp4", ".m4v", ".mov", ".avi", ".ts", ".m2ts",
              ".mpg", ".mpeg", ".wmv", ".flv", ".ogv"}
SKIP_SUFFIXES = (".part", ".!qb", ".parts", ".crdownload", ".tmp")

# extension -> sniffed kinds that are acceptable
EXT_TO_KINDS = {
    ".mkv": {"matroska"}, ".webm": {"matroska"},
    ".mp4": {"isobmff"}, ".m4v": {"isobmff"}, ".mov": {"isobmff"},
    ".avi": {"avi"},
    ".ts": {"mpegts"}, ".m2ts": {"mpegts"},
    ".mpg": {"mpegps"}, ".mpeg": {"mpegps"},
    ".wmv": {"asf"}, ".flv": {"flv"}, ".ogv": {"ogg"},
}
# sniffed kind -> substring expected in ffprobe's format_name
KIND_TO_FORMAT = {
    "matroska": "matroska", "isobmff": "mp4", "avi": "avi", "mpegts": "mpegts",
    "mpegps": "mpeg", "asf": "asf", "flv": "flv", "ogg": "ogg",
}
MP4_VIDEO_OK = {"h264", "hevc", "av1", "mpeg4"}
MP4_AUDIO_OK = {"aac", "mp3", "ac3", "eac3"}
TEXT_SUBS = {"subrip", "srt", "ass", "ssa", "webvtt", "mov_text"}


# ---------- helpers ----------
def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def sniff(path: Path) -> str:
    """Identify file type from content, not name."""
    with open(path, "rb") as f:
        head = f.read(4096)
    if head[:2] == b"MZ":
        return "executable"
    if head[:4] == b"\x7fELF":
        return "executable"
    if head[:4] in (b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf", b"\xce\xfa\xed\xfe",
                    b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe"):
        return "executable"
    if head[:2] == b"#!":
        return "script"
    if head[:4] == b"Rar!" or head[:4] == b"PK\x03\x04" or head[:6] == b"7z\xbc\xaf\x27\x1c":
        return "archive"
    if head[:2] == b"\x1f\x8b" or head[:3] == b"BZh" or head[:6] == b"\xfd7zXZ\x00":
        return "archive"
    if head[:4] == b"\x1a\x45\xdf\xa3":
        return "matroska"
    if head[4:8] == b"ftyp":
        return "isobmff"
    if head[:4] == b"RIFF" and head[8:12] == b"AVI ":
        return "avi"
    if head[:4] == b"OggS":
        return "ogg"
    if head[:4] == b"\x30\x26\xb2\x75":
        return "asf"
    if head[:3] == b"FLV":
        return "flv"
    if head[:4] == b"\x00\x00\x01\xba":
        return "mpegps"
    if len(head) >= 377 and head[0] == 0x47 and head[188] == 0x47 and head[376] == 0x47:
        return "mpegts"
    if len(head) >= 392 and head[4] == 0x47 and head[196] == 0x47 and head[388] == 0x47:
        return "mpegts"  # m2ts has a 4-byte timestamp prefix
    return "unknown"


def unique_path(path: Path) -> Path:
    if not path.exists():
        return path
    i = 1
    while True:
        candidate = path.with_name(f"{path.stem}.{i}{path.suffix}")
        if not candidate.exists():
            return candidate
        i += 1


def move(src: Path, dest_dir: Path) -> Path:
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = unique_path(dest_dir / src.name)
    shutil.move(str(src), str(dest))
    return dest


def run(cmd, timeout):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)


def probe(path: Path, timeout: int) -> dict:
    cmd = ["ffprobe", "-v", "error", "-protocol_whitelist", "file",
           "-show_format", "-show_streams", "-of", "json", str(path)]
    r = run(cmd, timeout)
    if r.returncode != 0:
        raise RuntimeError(f"ffprobe failed: {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)


def clam_scan(path: Path, timeout: int):
    """Returns (status, detail). status: clean | infected | unavailable | error"""
    if not shutil.which("clamscan"):
        return "unavailable", ""
    r = run(["clamscan", "--no-summary", str(path)], timeout)
    if r.returncode == 0:
        return "clean", ""
    if r.returncode == 1:
        return "infected", r.stdout.strip()[:200]
    return "error", r.stderr.strip()[:200]


def build_ffmpeg_cmd(src: Path, out_tmp: Path, info: dict):
    streams = info["streams"]
    video = [s for s in streams
             if s.get("codec_type") == "video"
             and not s.get("disposition", {}).get("attached_pic")]
    audio = [s for s in streams if s.get("codec_type") == "audio"]
    subs = [s for s in streams
            if s.get("codec_type") == "subtitle" and s.get("codec_name") in TEXT_SUBS]
    dropped = [s for s in streams if s.get("codec_type") == "subtitle" and s not in subs]

    main_video = video[0]
    cmd = ["ffmpeg", "-nostdin", "-y", "-v", "error", "-protocol_whitelist", "file",
           "-i", str(src),
           "-map_metadata", "-1", "-map_chapters", "-1",   # strip untrusted metadata
           "-map", f"0:{main_video['index']}"]
    notes = []

    vcodec = main_video.get("codec_name")
    if vcodec in MP4_VIDEO_OK:
        cmd += ["-c:v:0", "copy"]
        if vcodec == "hevc":
            cmd += ["-tag:v:0", "hvc1"]  # lets QuickTime/Apple devices play it
        notes.append(f"video {vcodec}: copied")
    else:
        cmd += ["-c:v:0", "libx264", "-crf", "18", "-preset", "medium", "-pix_fmt", "yuv420p"]
        notes.append(f"video {vcodec}: transcoded to h264")

    for i, a in enumerate(audio):
        cmd += ["-map", f"0:{a['index']}"]
        if a.get("codec_name") in MP4_AUDIO_OK:
            cmd += [f"-c:a:{i}", "copy"]
        else:
            cmd += [f"-c:a:{i}", "aac", f"-b:a:{i}", "384k"]
            notes.append(f"audio #{i} {a.get('codec_name')}: transcoded to aac")

    for i, s in enumerate(subs):
        cmd += ["-map", f"0:{s['index']}", f"-c:s:{i}", "mov_text"]
    if subs:
        notes.append(f"{len(subs)} text subtitle track(s) converted to mov_text")
    if dropped:
        notes.append(f"{len(dropped)} image-based subtitle track(s) dropped")

    cmd += ["-movflags", "+faststart", "-f", "mp4", str(out_tmp)]
    return cmd, notes


def duration_of(info: dict) -> float:
    try:
        return float(info["format"].get("duration", 0))
    except (TypeError, ValueError):
        return 0.0


# ---------- per-file processing ----------
def process(path: Path, args, dirs) -> dict:
    rec = {"file": str(path), "ts": time.strftime("%Y-%m-%dT%H:%M:%S"), "reasons": []}
    ext = path.suffix.lower()
    rec["sha256"] = sha256(path)

    kind = sniff(path)
    rec["sniffed"] = kind

    def finish(verdict, dest_dir=None):
        rec["verdict"] = verdict
        if dest_dir and not args.dry_run:
            rec["moved_to"] = str(move(path, dest_dir))
        return rec

    if kind in ("executable", "script"):
        rec["reasons"].append(f"content is {kind} (extension was '{ext}')")
        return finish("REJECT", dirs["rejected"])
    if kind == "archive":
        rec["reasons"].append("archive: needs manual review / sandboxed extraction")
        return finish("HOLD", dirs["held"])

    if ext not in VIDEO_EXTS:
        if kind == "unknown":
            rec["verdict"] = "SKIP"
            rec["reasons"].append(f"not a video extension ('{ext}'), no dangerous signature; left in place")
            return rec
        rec["reasons"].append(f"extension '{ext}' but content looks like {kind}")
        return finish("HOLD", dirs["held"])

    if kind == "unknown":
        rec["reasons"].append("video extension but unrecognised content")
        return finish("HOLD", dirs["held"])
    if kind not in EXT_TO_KINDS[ext]:
        rec["reasons"].append(f"extension '{ext}' does not match content ({kind})")
        return finish("HOLD", dirs["held"])

    # optional antivirus
    if not args.no_clam:
        status, detail = clam_scan(path, args.timeout)
        rec["clamav"] = status
        if status == "infected":
            rec["reasons"].append(f"ClamAV detection: {detail}")
            return finish("REJECT", dirs["rejected"])
        if status == "error":
            rec["reasons"].append(f"ClamAV error: {detail}")
            return finish("HOLD", dirs["held"])

    # structural check
    try:
        info = probe(path, args.timeout)
    except Exception as e:  # noqa: BLE001
        rec["reasons"].append(str(e))
        return finish("HOLD", dirs["held"])

    fmt = info["format"].get("format_name", "")
    rec["format_name"] = fmt
    if KIND_TO_FORMAT[kind] not in fmt:
        rec["reasons"].append(f"ffprobe format '{fmt}' disagrees with sniffed type '{kind}'")
        return finish("HOLD", dirs["held"])

    has_video = any(s.get("codec_type") == "video"
                    and not s.get("disposition", {}).get("attached_pic")
                    for s in info.get("streams", []))
    if not has_video:
        rec["reasons"].append("no real video stream")
        return finish("HOLD", dirs["held"])

    dur = duration_of(info)
    rec["duration_s"] = round(dur, 2)
    if dur <= 1:
        rec["reasons"].append("duration missing or under 1 second")
        return finish("HOLD", dirs["held"])

    kbps = path.stat().st_size * 8 / dur / 1000
    rec["avg_kbps"] = round(kbps)
    if kbps < 100:
        rec["reasons"].append(f"warning: very low average bitrate ({round(kbps)} kb/s)")

    if args.dry_run:
        rec["verdict"] = "WOULD_CONVERT"
        return rec

    # convert
    out_final = unique_path(dirs["library"] / (path.stem + ".mp4"))
    out_tmp = out_final.with_name(out_final.name + ".part")
    dirs["library"].mkdir(parents=True, exist_ok=True)
    cmd, notes = build_ffmpeg_cmd(path, out_tmp, info)
    rec["conversion"] = notes
    try:
        r = run(cmd, args.convert_timeout)
        if r.returncode != 0:
            raise RuntimeError(f"ffmpeg failed: {r.stderr.strip()[:300]}")
        out_info = probe(out_tmp, args.timeout)
        out_dur = duration_of(out_info)
        if abs(out_dur - dur) > max(2.0, dur * 0.01):
            raise RuntimeError(f"output duration {out_dur:.1f}s differs from source {dur:.1f}s")
    except Exception as e:  # noqa: BLE001
        out_tmp.unlink(missing_ok=True)
        rec["reasons"].append(str(e))
        return finish("HOLD", dirs["held"])

    out_tmp.rename(out_final)
    rec["output"] = str(out_final)
    return finish("CONVERTED", dirs["processed"])


# ---------- main ----------
def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--root", default=".", help="torrent-gate root (contains 'firefox airlock'/, library/, ...)")
    p.add_argument("--dry-run", action="store_true", help="check only; move and convert nothing")
    p.add_argument("--no-clam", action="store_true", help="skip ClamAV even if installed")
    p.add_argument("--min-age", type=int, default=60, help="ignore files modified in the last N seconds")
    p.add_argument("--timeout", type=int, default=120, help="seconds for ffprobe/clamscan")
    p.add_argument("--convert-timeout", type=int, default=6 * 3600, help="seconds for ffmpeg")
    args = p.parse_args()

    for tool in ("ffmpeg", "ffprobe"):
        if not shutil.which(tool):
            sys.exit(f"{tool} not found. Install with: brew install ffmpeg")

    root = Path(args.root).resolve()
    dirs = {
        "quarantine": root / "firefox airlock",
        "library": root / "library" / "Video",
        "held": root / "held",
        "rejected": root / "rejected",
        "processed": root / "processed",
    }
    log_path = root / "logs" / "decisions.jsonl"
    log_path.parent.mkdir(parents=True, exist_ok=True)
    if not dirs["quarantine"].is_dir():
        sys.exit(f"No 'firefox airlock' folder at {dirs['quarantine']}")

    now = time.time()
    files = [f for f in sorted(dirs["quarantine"].rglob("*"))
             if f.is_file() and not f.is_symlink()]
    counts = {}
    for f in files:
        if f.name.lower().endswith(SKIP_SUFFIXES) or now - f.stat().st_mtime < args.min_age:
            print(f"[wait ] {f.name} (incomplete or still being written)")
            continue
        try:
            rec = process(f, args, dirs)
        except Exception as e:  # noqa: BLE001
            rec = {"file": str(f), "verdict": "ERROR", "reasons": [str(e)]}
        counts[rec["verdict"]] = counts.get(rec["verdict"], 0) + 1
        why = "; ".join(rec["reasons"]) or "; ".join(rec.get("conversion", []))
        print(f"[{rec['verdict']:<13}] {f.name}  {why}")
        with open(log_path, "a") as log:
            log.write(json.dumps(rec) + "\n")
    print("\nSummary:", counts or "nothing to do")


if __name__ == "__main__":
    main()

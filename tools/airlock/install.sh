#!/bin/bash
# Sets up the download airlock on macOS:
#   ~/torrent-gate/firefox airlock   <- Firefox and the torrent client save here
#   ~/torrent-gate/library/Video     <- verified, converted .mp4 files land here
#   held/ rejected/ processed/ logs/ <- everything else (nothing is ever deleted)
# and installs a launchd job that runs verify_and_convert.py every 5 minutes.
#
# Usage: bash tools/airlock/install.sh            (install / update)
#        bash tools/airlock/install.sh --uninstall (stop the job; folders stay)
set -euo pipefail

ROOT="$HOME/torrent-gate"
LABEL="com.halloweenreel.airlock"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
HERE="$(cd "$(dirname "$0")" && pwd)"

if [[ "${1:-}" == "--uninstall" ]]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Airlock job removed. Folders in $ROOT were left alone."
  exit 0
fi

for tool in python3 ffmpeg ffprobe; do
  command -v "$tool" >/dev/null || { echo "Missing $tool. Run: brew install ffmpeg python"; exit 1; }
done

mkdir -p "$ROOT/firefox airlock" "$ROOT/library/Video" "$ROOT/held" "$ROOT/rejected" "$ROOT/processed" "$ROOT/logs"
cp "$HERE/verify_and_convert.py" "$ROOT/verify_and_convert.py"

PY="$(command -v python3)"
BREW_BIN="$(dirname "$(command -v ffmpeg)")"
mkdir -p "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$PY</string>
    <string>-I</string>
    <string>$ROOT/verify_and_convert.py</string>
    <string>--root</string>
    <string>$ROOT</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$BREW_BIN:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>StartInterval</key><integer>300</integer>
  <key>RunAtLoad</key><true/>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
  <key>StandardOutPath</key><string>$ROOT/logs/launchd.out.log</string>
  <key>StandardErrorPath</key><string>$ROOT/logs/launchd.err.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Airlock installed. Drop files into: $ROOT/firefox airlock"
echo "Verified videos appear in:          $ROOT/library/Video"
echo "Decisions are logged to:            $ROOT/logs/decisions.jsonl"

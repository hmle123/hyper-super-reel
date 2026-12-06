#!/bin/bash
# Creates tools/music/.venv with librosa for the song analyzer used by beat-synced edits.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
command -v python3 >/dev/null || { echo "Missing python3. Run: brew install python"; exit 1; }
command -v ffmpeg >/dev/null || { echo "Missing ffmpeg. Run: brew install ffmpeg"; exit 1; }
python3 -m venv "$HERE/.venv"
"$HERE/.venv/bin/pip" install --quiet --upgrade pip
"$HERE/.venv/bin/pip" install --quiet -r "$HERE/requirements.txt"
"$HERE/.venv/bin/python" -c "import librosa; print('librosa', librosa.__version__, 'ready')"

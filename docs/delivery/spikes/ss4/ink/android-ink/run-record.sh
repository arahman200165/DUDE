#!/bin/sh
# Records the display with screenrecord while the in-process driver replays strokes (red wet / blue dry, no PixelCopy), then pulls video + metrics.
# Usage: run-record.sh <serial> <name> [am extras]   -> pulled/<name>.mp4 and pulled/<name>.json
export MSYS_NO_PATHCONV=1
S=$1; NAME=$2; shift 2
P=io.github.arahman200165.dude.preview; D=/sdcard/Android/data/$P/files
adb -s $S shell am force-stop $P; adb -s $S shell rm -f /sdcard/$NAME.mp4 $D/$NAME.json
adb -s $S shell "screenrecord --size 672x1496 --bit-rate 24M --time-limit 25 /sdcard/$NAME.mp4" &
sleep 2
adb -s $S shell am start -n $P/expo.modules.dudedevtoolsink.InkSpikeActivity --es mode replay --es out $NAME.json --ez colors true "$@" >/dev/null
for i in $(seq 1 60); do adb -s $S logcat -d -s INKSPIKE:I | grep -q "DONE strokes" && break; sleep 1; done
sleep 1; adb -s $S shell pkill -2 screenrecord; sleep 2; wait
mkdir -p "$(dirname "$0")/pulled"
adb -s $S pull /sdcard/$NAME.mp4 "$(dirname "$0")/pulled/$NAME.mp4" >/dev/null; adb -s $S pull $D/$NAME.json "$(dirname "$0")/pulled/$NAME.json" >/dev/null
ls -la "$(dirname "$0")/pulled/$NAME.mp4"

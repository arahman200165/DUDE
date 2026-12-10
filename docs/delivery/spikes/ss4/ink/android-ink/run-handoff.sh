#!/bin/sh
# Usage: run-handoff.sh <serial> <out-name> [am extras...]   e.g. run-handoff.sh emulator-5580 probe-d0 --ei n 30 --ei gap 500 --ez probe true --ei delay 0
export MSYS_NO_PATHCONV=1
S=$1; NAME=$2; shift 2
P=io.github.arahman200165.dude.preview
D=/sdcard/Android/data/$P/files
adb -s $S shell rm -f $D/$NAME.json
adb -s $S shell am force-stop $P
adb -s $S logcat -c
adb -s $S shell am start -n $P/expo.modules.dudedevtoolsink.InkSpikeActivity --es mode replay --es out $NAME.json "$@" >/dev/null
for i in $(seq 1 90); do adb -s $S logcat -d -s INKSPIKE:I | grep -q "DONE strokes" && break; sleep 1; done
mkdir -p "$(dirname "$0")/pulled"
adb -s $S pull $D/$NAME.json "$(dirname "$0")/pulled/$NAME.json" >/dev/null
adb -s $S logcat -d -s INKSPIKE:I | tail -3

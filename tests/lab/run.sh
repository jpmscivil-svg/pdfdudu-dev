#!/usr/bin/env bash
# Runs inside the emulator job: installs the debug app + experiments, runs them, copies results out.
set -uo pipefail
OUT=lab-results; mkdir -p "$OUT"
adb wait-for-device
adb shell getprop ro.build.version.release_or_codename > "$OUT/release.txt"
adb install -r -g app/build/outputs/apk/debug/app-debug.apk
adb install -r -g app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
adb logcat -c
adb shell am instrument -w -r -e package com.joao.pdfdudu.lab -e timeout_msec 1800000 \
  com.joao.pdfdudu.test/androidx.test.runner.AndroidJUnitRunner | tee "$OUT/instrument.txt"
adb logcat -d -s DuduLab:V chromium:V > "$OUT/logcat.txt" || true
adb exec-out run-as com.joao.pdfdudu tar -cf - files/lab > "$OUT/lab.tar" && tar -xf "$OUT/lab.tar" -C "$OUT" --strip-components=2 && rm "$OUT/lab.tar"
ls -la "$OUT"
grep -q "FAILURES!!!\|INSTRUMENTATION_FAILED\|Process crashed" "$OUT/instrument.txt" && echo "::warning::some experiments failed (see instrument.txt)"
exit 0

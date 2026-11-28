#!/usr/bin/env bash
# Android release gate (fails closed): installs the debug app + tests, runs the regression package and
# succeeds only if instrumentation finished and reported exactly the expected number of passing tests.
set -euo pipefail
EXPECTED=${EXPECTED_TESTS:?}
OUT=gate-results; mkdir -p "$OUT"
adb wait-for-device
adb shell getprop ro.build.version.sdk | tee "$OUT/sdk.txt"
adb install -r -g app/build/outputs/apk/debug/app-debug.apk
adb install -r -g app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
adb logcat -c || true
set +e
adb shell am instrument -w -r -e package com.joao.pdfdudu.regression -e timeout_msec 900000 \
  com.joao.pdfdudu.test/androidx.test.runner.AndroidJUnitRunner > "$OUT/instrument.txt" 2>&1
CODE=$?
set -e
adb logcat -d > "$OUT/logcat.txt" 2>/dev/null || true
cat "$OUT/instrument.txt" | grep -E "INSTRUMENTATION_STATUS: (class|test)=|INSTRUMENTATION_STATUS_CODE|stack=|OK \(|FAILURES|Tests run" | head -200
if [ $CODE -ne 0 ]; then echo "::error::am instrument exited with $CODE"; exit 1; fi
# exact final line, no crash, no failure markers anywhere (R-16)
if ! tr -d '\r' < "$OUT/instrument.txt" | grep -qx "OK ($EXPECTED tests)" || grep -q "Process crashed\|INSTRUMENTATION_FAILED\|FAILURES!!!\|INSTRUMENTATION_STATUS_CODE: -2" "$OUT/instrument.txt"; then
  echo "::error::Android gate: expected 'OK ($EXPECTED tests)'"; grep -A30 "FAILURES\|Process crashed\|INSTRUMENTATION_FAILED" "$OUT/instrument.txt" || true
  echo "---- logcat (app, WebView console, crashes) ----"; grep -i -E "pdfdudu|AndroidRuntime|Console|TestRunner|FATAL|testdest" "$OUT/logcat.txt" | tail -300 || true; exit 1
fi
echo "Android gate passed: $EXPECTED tests"

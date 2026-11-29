# PDF Dudu

A personal app for viewing and editing PDFs, for Android and Windows. No internet access, no server: everything stays on your device.

**Install** from [Releases](https://github.com/jpmscivil-svg/pdfdudu-dev/releases/latest):
- **Android:** download `PDFDudu.apk` on your phone and open it.
- **Windows 10/11:** download `PDFDudu-Setup.exe` and run it (no administrator rights needed). It is not code-signed, so the first time Windows may say "Windows protected your PC": choose *More info*, then *Run anyway*. `PDFDudu-portable.exe` runs without installing.

## Features
- Add text, pen/handwritten signature, highlight, images and photos
- Cover content, with an option to remove it for good (true redaction)
- Fill in PDF forms
- Text search, pinch-zoom, go to page
- Rotate, reorder, delete, merge and extract pages
- Scan with the camera, then clean scans (black and white, straighten, remove edges)
- Recognise text (OCR) and save as a searchable PDF or export it as Markdown
- Optimise file size, inspect a PDF (structure, revisions, privacy) and print
- Every save is checked against your edits before it is written
- Save with the Android file picker, share, open PDFs from other apps
- On Windows: the Windows Save dialog, Windows' own offline OCR, printing to any printer, opening PDFs from Explorer, keyboard shortcuts (Ctrl+S, Ctrl+O, Ctrl+P, Ctrl+F, Ctrl+Z)

## How it is built
Both apps run the same web code: PDF.js 4.10.38 and pdf-lib 1.17.1, bundled in `app/src/main/assets/www`.
- **Android:** a WebView; scanning and OCR use on-device ML Kit.
- **Windows** (`desktop/`): a Tauri app on the Edge WebView2 engine that ships with Windows. `desktop/prepare.mjs` copies the same web code and adds `desktop.js`, the Windows bridge. The page cannot reach the internet (Content Security Policy) and the app contains no networking code.

Every push to this repository runs:
- the test suite (`pytest tests`, the editor in Chromium);
- an independent QA suite written separately (`tests/test_gpt_independent.py`);
- an unsigned release build, checked to contain no INTERNET permission;
- an Android emulator gate on API 35 and API 36.1;
- the Windows build (`.github/workflows/desktop.yml`): a check that no networking code is included, then a smoke test on real Windows (open from the command line, save and replace, Windows OCR, no internet).

On `main`, the APK is signed and both apps are published to **Releases** only if all of that passed for the same commit. The signing key exists only in the `KEYSTORE_BASE64` and `KEYSTORE_PASSWORD` secrets, and the published certificate is checked against a pinned SHA-256.

Lab experiments (`.github/workflows/lab.yml`, run manually) measure the app on an Android 16 QPR2 emulator; results are in each run's `lab-results` artifact.

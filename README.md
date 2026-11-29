# PDF Dudu

A personal Android app for viewing and editing PDFs. No internet permission, no server: everything stays on the phone.

**Install:** open [Releases](https://github.com/jpmscivil-svg/pdfdudu-dev/releases/latest) on your phone, download `PDFDudu.apk` and open it.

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

## How it is built
The app is a WebView with bundled PDF.js 4.10.38 and pdf-lib 1.17.1 (`app/src/main/assets/www`). Scanning and OCR use on-device ML Kit.

Every push to this repository runs:
- the test suite (`pytest tests`, the editor in Chromium);
- an independent QA suite written separately (`tests/test_gpt_independent.py`);
- an unsigned release build, checked to contain no INTERNET permission;
- an Android emulator gate on API 35 and API 36.1.

On `main`, the APK is signed and published to **Releases** only if all of that passed for the same commit. The signing key exists only in the `KEYSTORE_BASE64` and `KEYSTORE_PASSWORD` secrets, and the published certificate is checked against a pinned SHA-256.

Lab experiments (`.github/workflows/lab.yml`, run manually) measure the app on an Android 16 QPR2 emulator; results are in each run's `lab-results` artifact.

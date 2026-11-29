"""Checks the Windows smoke-test report (selftest.js) and the PDF it saved. Fails closed."""
import json, re, sys
from pypdf import PdfReader

report, saved = sys.argv[1], sys.argv[2]
r = json.load(open(report, encoding="utf-8"))
bad = []
def need(ok, what):
    print(("ok   " if ok else "FAIL ") + what)
    if not ok: bad.append(what)

need("error" not in r and not r.get("timeout"), f"test ran to the end ({r.get('error') or r.get('timeout') or 'no error'})")
need(r.get("caps", {}).get("platform") == "windows", "bridge reports Windows")
need(bool(re.fullmatch(r"\d+\.\d+\.\d+ \(build \d+\) for Windows", r.get("version", ""))), f"version string: {r.get('version')!r}")
need(r.get("opened", {}).get("name") == "input.pdf", "PDF given on the command line was opened")
b = r.get("buttons", {})
need(b.get("print") is True and b.get("ocr") is True, f"Print and OCR offered in the bottom bar: {b}")
n = r.get("network", {})
need(n.get("https") == "blocked" and n.get("http") == "blocked", f"page cannot reach the internet: {n}")
need(r.get("saves") == ["saved", "saved"], f"save, then save again over the same file: {r.get('saves')}")
need(r.get("dirtyAfter") is False, "document marked as saved afterwards")
try:
    text = " ".join((p.extract_text() or "") for p in PdfReader(saved).pages)
    need("Saved on Windows" in text and "Second save" in text, "saved file is a valid PDF with both edits (the replace worked)")
except Exception as e:
    need(False, f"saved file readable: {e}")
o = r.get("ocr", {})
words = " ".join(l.get("t", "") for l in o.get("lines", [])).upper()
need("DUDU" in words and "WINDOWS" in words and "2026" in words, f"Windows OCR read the test image: {words or o}")
need(all(len(l.get("b", [])) == 4 for l in o.get("lines", [])), "OCR lines have boxes")
sys.exit(1 if bad else 0)

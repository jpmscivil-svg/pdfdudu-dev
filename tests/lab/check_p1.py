"""
P1, independent check: every file Android's own editor wrote on the emulator is re-read here with pypdf
(a different PDF engine) and compared with the original corpus file.

Writes <results>/B_native_edit_check.json and a short Markdown summary to stdout.
"""
import io, json, re, sys
from pathlib import Path
import pypdf

def text_of(r, i):
    try: return re.sub(r"\s+", "", r.pages[i].extract_text() or "")
    except Exception as e: return f"<erro: {e}>"

def main(res, corpus):
    res, corpus = Path(res), Path(corpus); rows = []
    for f in sorted((res / "p1").glob("*.pdf")):
        src_name, op = f.stem.split("--"); src = corpus / f"{src_name}.pdf"
        row = {"file": src_name, "op": op}
        try:
            a = pypdf.PdfReader(str(src)); b = pypdf.PdfReader(io.BytesIO(f.read_bytes()))
            row["pages"] = [len(a.pages), len(b.pages)]
            ta, tb = text_of(a, 0), text_of(b, 0)
            row["page1TextSame"] = ta == tb
            row["page1HasEDITADO"] = "EDITADO" in tb
            if op == "edit-text":   # the replaced run must be gone, not just the new text present
                bj = json.loads((res / "B_native_edit.json").read_text()); note = next((o.get("note","") for d in bj.get("docs",[]) if d["file"]==src.name for o in d.get("ops",[]) if o["op"]==op), "")
                m = re.search(r"text '(.*)' →", note); old = re.sub(r"\s+", "", m.group(1)) if m else None
                row["oldTextGone"] = bool(old) and old not in tb
            row["page1HasAdded"] = "DuduLab" in tb
            row["otherPagesSame"] = all(text_of(a, i) == text_of(b, i) for i in range(1, min(len(a.pages), len(b.pages), 6)))
            row["fontsPage1"] = sorted(str(v.get_object().get("/BaseFont")) for v in (b.pages[0].get("/Resources", {}).get("/Font", {}) or {}).values())
            raw = f.read_bytes(); m = re.search(rb"/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]", raw)
            if m:   # a signature only stays valid if its ByteRange still covers the whole file exactly
                a0, l1, o2, l2 = map(int, m.groups())
                row["signatureByteRangeValid"] = a0 == 0 and o2 + l2 == len(raw) and raw[l1:l1+1] == b"<" and raw[o2-1:o2] == b">"
            row["opensCleanly"] = True
        except Exception as e:
            row["opensCleanly"] = False; row["error"] = str(e)
        rows.append(row)
    (res / "B_native_edit_check.json").write_text(json.dumps(rows, indent=1, ensure_ascii=False))
    # rates per operation over the documents where the operation was applicable (skips are not failures, but are counted)
    bj = json.loads((res / "B_native_edit.json").read_text()) if (res / "B_native_edit.json").exists() else {"docs": []}
    print("\n| operação | aplicável | sem objeto | correta (verificação independente) |\n|---|---|---|---|")
    for op in ["edit-text", "remove-text", "remove-image", "add-text", "write-unchanged"]:
        ap = [o for d in bj["docs"] for o in d.get("ops", []) if o["op"] == op and not o.get("skipped")]
        sk = sum(1 for d in bj["docs"] for o in d.get("ops", []) if o["op"] == op and o.get("skipped"))
        ok = sum(1 for r in rows if r["op"] == op and r.get("opensCleanly") and r.get("otherPagesSame") and (op != "edit-text" or (r.get("page1HasEDITADO") and r.get("oldTextGone"))) and (op != "add-text" or r.get("page1HasAdded")))
        print(f"| {op} | {len(ap)} | {sk} | {ok}/{len(ap)} |")
    print()
    print("| ficheiro | operação | abre | páginas | p1 igual | EDITADO | outras iguais | assinatura |")
    print("|---|---|---|---|---|---|---|---|")
    for r in rows:
        print(f"| {r['file']} | {r['op']} | {r.get('opensCleanly')} | {r.get('pages')} | {r.get('page1TextSame')} | {r.get('page1HasEDITADO')} | {r.get('otherPagesSame')} | {r.get('signatureByteRangeValid', '')} |")

if __name__ == "__main__":
    main(*sys.argv[1:3])

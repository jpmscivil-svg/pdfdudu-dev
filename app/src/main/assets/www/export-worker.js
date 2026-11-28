// PDF Dudu — builds the saved PDF off the main thread, so the screen never freezes while saving.
// Input: the source PDFs, the pages in their new order with their annotations and OCR lines,
// form values and images. Output: the bytes of the new PDF, or an error the app can explain.
importScripts('pdf-lib.min.js', 'pdftools.js');
const {pushGraphicsState, popGraphicsState, setTextRenderingMode, TextRenderingMode} = PDFLib;
const {PDFDocument, StandardFonts, rgb, degrees, BlendMode, LineCapStyle,
  PDFTextField, PDFCheckBox, PDFRadioGroup, PDFDropdown, PDFOptionList} = PDFLib;

const hex = h => rgb(parseInt(h.slice(1,3),16)/255, parseInt(h.slice(3,5),16)/255, parseInt(h.slice(5,7),16)/255);
const err = (message, extra) => Object.assign(new Error(message), extra||{});
function safeSplit(font, s){ let ok='', bad=new Set(); for (const ch of s){ if (ch==='\n'){ ok+=ch; continue; } try { font.encodeText(ch); ok+=ch; } catch { bad.add(ch); } } return [ok,[...bad]]; }

// Any field that can't be written stops the export: better no file than one that silently keeps old values
function applyForm(lib, si, form, flatten, font){
  const f0=lib.getForm(), failed=[];
  for (const [k,val] of form){
    const [s,...rest]=k.split('|'); if (+s!==si) continue; const name=rest.join('|');
    let f; try { f=f0.getField(name); } catch { failed.push(name); continue; }
    try {
      const empty = val==null || val==='' || val==='Off' || (Array.isArray(val) && !val.length);
      if (f instanceof PDFTextField){ const t=String(val??''); const [, bad]=safeSplit(font, t); if (bad.length) throw err('formchars',{chars:bad}); f.setText(t); }
      else if (f instanceof PDFCheckBox){ empty ? f.uncheck() : f.check(); }
      else if (f instanceof PDFRadioGroup){ empty ? f.clear() : f.select(String(val)); }
      else if (f instanceof PDFOptionList){ empty ? f.clear() : f.select(Array.isArray(val) ? val.map(String) : String(val)); }
      else if (f instanceof PDFDropdown){ empty ? f.clear() : f.select(String(Array.isArray(val) ? val[0] : val)); }
      else failed.push(name);
    } catch(e){ if (e.message==='formchars') throw e; failed.push(name); }
  }
  if (flatten && f0.getFields().length){
    try { f0.flatten(); }
    catch { // empty signature fields (no appearance) cannot be drawn; they would be invalid in the new file anyway
      try { for (const fl of f0.getFields()) if (fl instanceof PDFLib.PDFSignature){ const ws = fl.acroField.getWidgets(); if (ws.some(w=>{ const ap=w.dict.lookup(PDFLib.PDFName.of('AP')); return ap instanceof PDFLib.PDFDict && ap.has(PDFLib.PDFName.of('N')); })) continue;
          const fa = f0.acroForm.dict.lookup(PDFLib.PDFName.of('Fields')); if (fa){ for (let i=fa.size()-1;i>=0;i--) if (fa.get(i)===fl.ref || fa.get(i)?.toString()===fl.ref.toString()) fa.remove(i); }
          for (const pg of lib.getPages()){ pg.node.removeAnnot(fl.ref); for (const w of ws){ const r = lib.context.getObjectRef(w.dict); if (r) pg.node.removeAnnot(r); } } }
        f0.flatten(); }
      catch { failed.push('(achatar o formulário)'); } } }
  if (failed.length) throw err('formerr', {fields:failed});
}

async function drawAnn(out, pg, a, font, imgs, imgCache){
  if (a.t==='pen'){ const o={thickness:a.w, color:hex(a.c), lineCap:LineCapStyle.Round};
    if (a.pts.length===1){ const [x,y]=a.pts[0]; pg.drawCircle({x,y,size:a.w/2,color:hex(a.c)}); }
    for (let k=1;k<a.pts.length;k++) pg.drawLine({...o, start:{x:a.pts[k-1][0],y:a.pts[k-1][1]}, end:{x:a.pts[k][0],y:a.pts[k][1]}}); }
  else if (a.t==='hl') pg.drawRectangle({x:a.x,y:a.y,width:a.w,height:a.h,color:hex(a.c),opacity:.4,blendMode:BlendMode.Multiply});
  else if (a.t==='wo') pg.drawRectangle({x:a.x,y:a.y,width:a.w,height:a.h,color:rgb(1,1,1)});
  else if (a.t==='tx'){ const th=a.r*Math.PI/180, h=a.s*1.2;
    a.txt.split('\n').forEach((l,k)=>{ if (l) pg.drawText(l,{x:a.x+k*h*Math.sin(th), y:a.y-k*h*Math.cos(th), size:a.s, font, color:hex(a.c), rotate:degrees(a.r)}); }); }
  else if (a.t==='img'){ const im=imgs[a.id]; if (!im) return;
    let e=imgCache.get(a.id); if (!e){ e = im.type==='png' ? await out.embedPng(im.bytes) : await out.embedJpg(im.bytes); imgCache.set(a.id,e); }
    const th=a.r*Math.PI/180; pg.drawImage(e,{x:a.x+a.h*Math.sin(th), y:a.y-a.h*Math.cos(th), width:a.w, height:a.h, rotate:degrees(a.r)}); }
}

// OCR text goes in invisible: the page looks the same but becomes searchable and copyable.
// Characters Helvetica can't hold are counted and reported, not silently lost.
function drawOcr(pg, lines, font, stats){
  for (const l of lines){
    const [t,bad]=safeSplit(font, l.t.replace(/\n/g,' ')); stats.dropped += bad.length; if (!t.trim()) continue;
    const size=Math.max(1, Math.min(l.s, l.w/Math.max(.01, font.widthOfTextAtSize(t,1))));
    // text render mode 3 (invisible): the standard way OCR layers are written, recognised by other readers
    pg.pushOperators(pushGraphicsState(), setTextRenderingMode(TextRenderingMode.Invisible));
    pg.drawText(t,{x:l.x, y:l.y, size, font, rotate:degrees(l.r)});
    pg.pushOperators(popGraphicsState());
  }
}

// Copying a page also copies everything its annotations and actions point to. A link to another page, an
// annotation's /P, a reply (/IRT), a /Next chain or an additional action (/AA) would drag whole pages, including
// removed ones, into the new file. Before copying, every reference to a page found anywhere under a copied page's
// annotations, /AA and article beads is replaced by a placeholder name (/DuduPage_<index>), so the copier cannot
// follow it. After copying, each placeholder becomes the copied page or, if that page isn't in the new file,
// is removed (a link to a missing page is dropped). Then unused resources are pruned and unreachable objects swept.
const PH = 'DuduPage_';
function cutPageRefs(lib){
  const {PDFName, PDFArray, PDFDict, PDFRef, PDFStream} = PDFLib, N = PDFName.of, ctx = lib.context;
  const pages = lib.getPages(), idxOf = new Map(pages.map((p,i)=>[p.ref.toString(), i])); let cut = 0;
  const seen = new Set(), todo = [];
  const visit = v => { const o = v instanceof PDFRef ? ctx.lookup(v) : v; if (!o || seen.has(o)) return; seen.add(o); todo.push(o); };
  for (const pg of pages){ const node = pg.node; node.delete(N('B'));
    for (const k of ['Annots','AA']){ const v = node.get(N(k)); if (v) visit(v); } }
  while (todo.length){
    const o = todo.pop(), d = o instanceof PDFStream ? o.dict : o;
    const swap = v => { if (v instanceof PDFRef && idxOf.has(v.toString())){ cut++; return PDFName.of(PH+idxOf.get(v.toString())); } return null; };
    if (d instanceof PDFDict){ for (const [k, v] of d.entries()){ const r = swap(v); if (r) d.set(k, r); else visit(v); } }
    else if (d instanceof PDFArray){ for (let i=0;i<d.size();i++){ const v = d.get(i), r = swap(v); if (r) d.set(i, r); else visit(v); } }
  }
  return cut;
}
function restorePageRefs(out, si, copied, stats){
  const {PDFName, PDFArray, PDFDict, PDFRef, PDFStream, PDFNull} = PDFLib, N = PDFName.of, ctx = out.context;
  const seen = new Set(), todo = [], target = v => { if (!(v instanceof PDFName)) return undefined; const s = v.asString(); if (!s.startsWith('/'+PH)) return undefined;
    return copied.get(si+':'+s.slice(PH.length+1)) || null; };
  const visit = v => { const o = v instanceof PDFRef ? ctx.lookup(v) : v; if (!o || seen.has(o)) return; seen.add(o); todo.push(o); };
  for (const pg of copied.values()) for (const k of ['Annots','AA']){ const v = pg.node.get(N(k)); if (v) visit(v); }
  const deadLinks = new Set();
  while (todo.length){
    const o = todo.pop(), d = o instanceof PDFStream ? o.dict : o;
    if (d instanceof PDFDict){ for (const [k, v] of d.entries()){ const t = target(v); if (t === undefined){ visit(v); continue; }
        if (t) d.set(k, t.ref); else { d.delete(k); stats.refsCut = (stats.refsCut||0)+1; } } }
    else if (d instanceof PDFArray){ for (let i=0;i<d.size();i++){ const t = target(d.get(i)); if (t === undefined){ visit(d.get(i)); continue; }
        if (t) d.set(i, t.ref); else { d.set(i, PDFNull); deadLinks.add(d); stats.linksCut = (stats.linksCut||0)+1; } } }
  }
  // a link whose destination page is not in the new file is removed from its page
  if (deadLinks.size) for (const pg of copied.values()){ const arr = pg.node.lookup(N('Annots')); if (!(arr instanceof PDFArray)) continue;
    for (let i=arr.size()-1;i>=0;i--){ const an = ctx.lookup(arr.get(i)) ?? arr.get(i); if (!(an instanceof PDFDict)) continue;
      const dest = an.lookup(N('Dest')), act = an.lookup(N('A')), dd = act instanceof PDFDict ? act.lookup(N('D')) : null;
      if (deadLinks.has(dest) || deadLinks.has(dd)) arr.remove(i); } }
}
// Last safety nets, before saving. A page object outside the page tree is removed; if anything still points to it,
// or to any other missing object, the sweep refuses and the whole operation fails (review R-01): such a file is not
// written. When pages of a source were left out, every kept page must have its resources pruned to what it uses;
// if that can't be proven for some page (unreadable content), the operation fails too (R-02) and the app offers an
// images-only copy instead.
async function finishRebuild(out, stats, pagesLeftOut){
  await out.flush();   // fonts and images pdf-lib embeds lazily exist from here on, so unused ones are swept too
  const {PDFName, PDFDict} = PDFLib, live = new Set(out.getPages().map(p=>p.ref.toString())), gone = [];
  for (const [ref, o] of out.context.enumerateIndirectObjects())
    if (o instanceof PDFDict && o.get(PDFName.of('Type'))?.toString()==='/Page' && !live.has(ref.toString())) gone.push(ref);
  gone.forEach(r=>out.context.delete(r)); if (gone.length) stats.orphansRemoved = gone.length;
  if (pagesLeftOut){ stats.prune = PDFTools.pruneResources(out); if (stats.prune.incomplete) throw err('prunefail', {incomplete: stats.prune.incomplete}); }
  const sw = PDFTools.sweep(out); stats.swept = sw.n;
  if (sw.aborted) throw err('graphfail', {dangling: sw.dangling});
}

async function build({srcs, pages, form, imgs, inPlace, meta}){
  const stats={dropped:0}, imgCache=new Map();
  // Same pages, same order: edit the original so forms, bookmarks and links survive.
  if (inPlace){
    const out=await PDFDocument.load(srcs[0], {updateMetadata:false}), font=await out.embedFont(StandardFonts.Helvetica), list=out.getPages();
    if (form.length) applyForm(out, 0, form, false, font);
    for (const [i,p] of pages.entries()){ const pg=list[i];
      if (p.rot) pg.setRotation(degrees((pg.getRotation().angle+p.rot)%360));
      if (p.ocr) drawOcr(pg, p.ocr, font, stats);
      for (const a of p.ann) await drawAnn(out, pg, a, font, imgs, imgCache); }
    // original metadata is kept; only the modification date (Info and XMP) and the user's edits change
    stats.meta = PDFTools.applyMeta(out, meta, {touch:true, producer:'PDF Dudu'});
    return {bytes: await out.save(), stats};
  }
  // Reordered, merged, extracted or pages removed: a fresh file, so removed pages aren't carried over.
  // Form values are written into the page (flattened): a rebuilt file can't keep the original form.
  const out=await PDFDocument.create(), font=await out.embedFont(StandardFonts.Helvetica), copied=new Map(); let first=null, leftOut=false;
  for (const [si,bytes] of srcs.entries()){
    const need=[...new Set(pages.filter(p=>p.src===si).map(p=>p.idx))];
    if (!need.length) continue;
    const lib=await PDFDocument.load(bytes, {updateMetadata:false}); if (!first) first=lib;
    if (need.length < lib.getPageCount()) leftOut=true; applyForm(lib, si, form, true, await lib.embedFont(StandardFonts.Helvetica));
    cutPageRefs(lib);
    const cp=await out.copyPages(lib, need), mine=new Map(); need.forEach((idx,k)=>{ copied.set(si+':'+idx, cp[k]); mine.set(si+':'+idx, cp[k]); });
    restorePageRefs(out, si, mine, stats);
  }
  for (const p of pages){
    const pg=copied.get(p.src+':'+p.idx); out.addPage(pg);
    if (p.rot) pg.setRotation(degrees((pg.getRotation().angle+p.rot)%360));
    if (p.ocr) drawOcr(pg, p.ocr, font, stats);
    for (const a of p.ann) await drawAnn(out, pg, a, font, imgs, imgCache);
  }
  // a rebuilt file carries the descriptive metadata of the first source, plus the user's edits
  if (first) PDFTools.copyInfo(first, out);
  stats.meta = PDFTools.applyMeta(out, meta, {touch:true, producer:'PDF Dudu'});
  await finishRebuild(out, stats, leftOut);
  return {bytes: await out.save(), stats};
}

self.onmessage = async e => {
  const {id, job}=e.data;
  try { const {bytes, stats}=await build(job); self.postMessage({id, bytes, stats}, [bytes.buffer]); }
  catch(x){ self.postMessage({id, error:{message:x.message||String(x), name:x.name, fields:x.fields, chars:x.chars, incomplete:x.incomplete, dangling:x.dangling}}); }
};

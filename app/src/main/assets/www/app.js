// PDF Dudu — view and edit PDFs offline. PDF.js renders, pdf-lib writes.
import * as pdfjsLib from './pdf.min.js';
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('pdf.worker.min.js', import.meta.url).href;

const {PDFDocument, StandardFonts, rgb, degrees, BlendMode, LineCapStyle,
  PDFTextField, PDFCheckBox, PDFRadioGroup, PDFDropdown, PDFOptionList} = PDFLib;
const $ = id => document.getElementById(id);
const INK = ['#15171a','#e5322d','#1f5fd1','#0e8a4f'], HL = ['#ffd400','#7cf08a','#ff8fd1','#7fd3ff'];
const MAX_BYTES = 100 * 1024 * 1024, MAX_TOTAL = 150 * 1024 * 1024, MAX_PX = 4e6, REDACT_DPI = 200, REDACT_PX = 12e6, ZMIN = .5, ZMAX = 4;
const S = {srcs:[], pages:[], name:'example.pdf', tool:'view', ink:INK[0], hl:HL[0], pw:2, fs:14, zoom:1,
  hist:[], sel:null, gedit:false, ocr:new Map(), meta:null, rev:0, savedRev:0, sample:true, form:new Map(), imgs:new Map(), gsel:new Set(), gmode:false};
const V = []; let gen = 0, helv = null, dl = null, live = null, drag = null, textAt = null, imgAt = null, pid = null, epoch = 0, pgN = 0;
const dpr = () => Math.min(window.devicePixelRatio || 1, 2);
const clamp = (x,a,b) => Math.max(a, Math.min(b, x));
let tt; const toast = m => { const t=$('toast'); t.textContent=m; t.classList.add('show'); clearTimeout(tt); tt=setTimeout(()=>t.classList.remove('show'),2600); };
const busy = (on, msg='Working…') => { $('busy').textContent=msg; $('busy').classList.toggle('show', on); };
const info = (t,b) => { $('iTitle').textContent=t; $('iBody').textContent=b; $('mInfo').classList.add('show'); };
$('iOk').onclick = () => $('mInfo').classList.remove('show');
// One dialog at a time: opening a new one answers the previous one with "cancel"
let askDone=null;
function ask(title, body, choices, {noCancel=false}={}){
  askDone?.(-1);
  return new Promise(res => {
    $('aTitle').textContent=title; $('aBody').textContent=body; const box=$('aChoices'); box.textContent='';
    const done = k => { if (askDone!==done) return; askDone=null; $('mAsk').classList.remove('show'); res(k); };
    askDone=done;
    choices.forEach(([t,sub,rec],k)=>{ const b=document.createElement('button'); b.type='button'; b.className='choice'+(rec?' rec':'');
      const bt=document.createElement('b'); bt.textContent=t; b.append(bt); if(sub){ const sp=document.createElement('span'); sp.textContent=sub; b.append(sp); }
      b.onclick=()=>done(k); box.append(b); });
    $('aCancel').hidden=noCancel; $('aCancel').onclick=()=>done(-1); $('mAsk').classList.add('show');
  });
}
const dirty = () => !S.sample && S.rev !== S.savedRev;
window.__isDirty = () => dirty();
async function okToReplace(){
  if (!dirty()) return true;
  return (await ask('Unsaved changes', 'If you open another PDF, you lose the changes to this one.', [['Discard changes','',false]])) === 0;
}
const b64of = u8 => { let s=''; for (let i=0;i<u8.length;i+=0x8000) s+=String.fromCharCode.apply(null, u8.subarray(i,i+0x8000)); return btoa(s); };
const unb64 = b64 => { const bin=atob(b64), u=new Uint8Array(bin.length); for (let i=0;i<bin.length;i++) u[i]=bin.charCodeAt(i); return u; };

// ---------- one operation at a time (save, export, share, print, open, scan, OCR, close) ----------
// Each operation carries the document generation (epoch) it started on, so a late callback can't
// mark a different document as saved. Files opened from other apps meanwhile wait in a queue.
let op=null, opSeq=0; const later=[];
async function exclusive(kind, fn){
  if (op){ toast('Wait: still '+op.label); return; }
  const cur={id:++opSeq, kind, epoch, label:{save:'saving', md:'exporting', share:'sharing', print:'printing', open:'opening', scan:'scanning', ocr:'recognising text', close:'closing'}[kind]||'working'};
  op=cur; document.body.classList.add('locked');
  try { return await fn(cur); }
  finally { if (op===cur) op=null; document.body.classList.remove('locked'); busy(false); const next=later.shift(); if (next) setTimeout(next, 50); }
}
const runOrQueue = fn => op ? later.push(fn) : fn();

// ---------- native bridge: the Android app, or the Windows app (desktop.js, same methods) ----------
const AB = window.AndroidBridge || window.DesktopBridge;
// What this phone offers (Android version, Android's own PDF editing, binary channel); nothing is assumed
const CAPS = (() => { try { return JSON.parse(AB?.caps?.() || '{}') || {}; } catch { return {}; } })();
// Binary channel: files go to Android as ArrayBuffer chunks with a SHA-256 the phone checks, never as
// base64 strings (a third bigger, plus a copy in each runtime). Older WebViews fall back to base64.
const WIN = CAPS.platform==='windows', SYS = WIN ? 'Windows' : 'Android';
const canPrint = () => !!AB?.print || !!CAPS.webPrint;
const BIN = CAPS.bin && window.AndroidBin ? window.AndroidBin : null, CHUNK = 4<<20;
const binWait=new Map(); let binQ=Promise.resolve();
if (BIN) BIN.onmessage = e => { let m; try { m=JSON.parse(e.data); } catch { return; } binWait.get(m.id)?.(m); };
const hexOf = ab => Array.from(new Uint8Array(ab), b=>b.toString(16).padStart(2,'0')).join('');
const uid = p => p + '-' + (crypto.randomUUID ? crypto.randomUUID() : hexOf(crypto.getRandomValues(new Uint8Array(16)))).replace(/-/g,'').slice(0,16);
// Protocol v2 (see MainActivity): begin → ready; per chunk {chunk,seq,size}+ArrayBuffer → ack (≤2 in flight);
// end with SHA-256 → received (Android checked it); commit → committed (only now is the file used).
// Any error or 30 s without an answer aborts; an aborted transfer can never be used afterwards.
function sendBin(kind, id, bytes, meta={}){
  const run = () => new Promise((res, rej) => {
    const total = Math.max(1, Math.ceil(bytes.length/CHUNK)); let sent=0, acked=0, phase='begin', timer=null, finished=false, sha='';
    const end = (ok, v) => { if (finished) return; finished=true; clearTimeout(timer); binWait.delete(id);
      if (!ok){ try { BIN.postMessage(JSON.stringify({t:'abort', id})); } catch {} } ok ? res(v) : rej(v); };
    const bump = () => { clearTimeout(timer); timer=setTimeout(onTimeout, window.__binTimeout || 30000); };
    // before commit a timeout aborts (nothing was used); after commit the outcome is asked for, and if it can't be
    // known the caller hears "unknown", never "failed" (review R-04)
    const onTimeout = () => { if (phase==='commit'){ phase='status'; bump(); try { BIN.postMessage(JSON.stringify({t:'status', id})); } catch {} return; }
      if (phase==='status'){ finished=true; binWait.delete(id); return rej(Object.assign(new Error('bin_unknown'), {code:'unknown'})); }
      end(false, Object.assign(new Error('bin_timeout'), {code:'timeout'})); };
    const pump = () => { while (sent<total && sent-acked<2){ const o=sent*CHUNK, part=bytes.slice(o, o+CHUNK);
        BIN.postMessage(JSON.stringify({t:'chunk', id, seq:sent, size:part.length})); BIN.postMessage(part.buffer); sent++; }
      if (acked===total && phase==='send'){ phase='end'; BIN.postMessage(JSON.stringify({t:'end', id, sha256:sha})); } };
    binWait.set(id, m => { bump(); try {
      if (m.r==='ready' && phase==='begin'){ phase='send'; pump(); }
      else if (m.r==='ack' && phase==='send' && m.seq===acked){ acked++; pump(); }
      else if (m.r==='received' && phase==='end'){ phase='commit'; BIN.postMessage(JSON.stringify({t:'commit', id})); }
      else if (m.r==='committed' && (phase==='commit' || phase==='status')) end(true, m);
      else if (phase==='status'){ finished=true; clearTimeout(timer); binWait.delete(id); rej(Object.assign(new Error('bin_unknown'), {code:'unknown', reply:m.r})); }   // a status reply other than committed (pending/unknown) is not definite either (S-02)
      else end(false, Object.assign(new Error('bin_'+m.r), {code:m.r}));
    } catch(e){ end(false, e); } });
    crypto.subtle.digest('SHA-256', bytes).then(h => { if (finished) return; sha=hexOf(h); bump();
      BIN.postMessage(JSON.stringify({t:'begin', v:2, id, kind, size:bytes.length, chunks:total, meta})); }).catch(e=>end(false, e));
  });
  const p = binQ.then(run, run); binQ = p.catch(()=>{}); return p;
}
const saveWait=new Map();
window.__saveDone = (id, r) => { const w=saveWait.get(id); if (!w) return; saveWait.delete(id);
  r==='saved' || r==='saved_unverified' ? w.res({status:'saved', unverified: r==='saved_unverified'}) : w.rej({code: {cancelled:'declined', busy:'rate_limited', mismatch:'mismatch', exists:'exists', unprovable:'unprovable', partial:'partial', locked:'locked'}[r] || 'error'}); };
if (AB) dl = {save: async ({filename, data}) => {
  const u8=new Uint8Array(await data.arrayBuffer()), id=uid('w');
  return new Promise((res,rej) => { saveWait.set(id,{res,rej});
    if (AB.saveBytes) AB.saveBytes(id, filename, u8);
    else if (BIN) sendBin('save', id, u8, {filename}).catch(e=>{ if (saveWait.delete(id)) rej({code: e?.code==='unknown' ? 'unknown' : 'error'}); });
    else try { AB.save(id, filename, b64of(u8)); } catch(e){ saveWait.delete(id); rej({code:'error'}); } });
}};
// Share and print: binary when possible
// Windows: the checked file is printed through the app engine's own print dialog (printers and "Microsoft Print
// to PDF"). Every page is drawn at up to 300 PPI on paper of its own size; only those pages are printed.
let printArea=null;
function printCleanup(){ if (!printArea) return; printArea.querySelectorAll('img').forEach(i=>URL.revokeObjectURL(i.src)); printArea.remove(); printArea=null; }
async function webPrint(bytes){
  printCleanup(); busy(true, 'Preparing to print…');
  const d=await pdfjsLib.getDocument({data:bytes.slice(), isEvalSupported:false}).promise;
  try {
    const area=document.createElement('div'); area.id='printArea'; const css=[], sizes=new Map();
    for (let i=1;i<=d.numPages;i++){
      busy(true, `Preparing to print… page ${i} of ${d.numPages}`);
      const pg=await d.getPage(i), v1=pg.getViewport({scale:1}), sc=Math.min(300/72, Math.sqrt(12e6/(v1.width*v1.height))), vp=pg.getViewport({scale:sc});
      const c=document.createElement('canvas'); c.width=Math.round(vp.width); c.height=Math.round(vp.height);
      const ctx=c.getContext('2d'); ctx.fillStyle='#fff'; ctx.fillRect(0,0,c.width,c.height);
      await pg.render({canvasContext:ctx, viewport:vp, intent:"print", annotationMode:pdfjsLib.AnnotationMode.ENABLE_STORAGE}).promise; pg.cleanup();
      const wmm=+(v1.width*25.4/72).toFixed(2), hmm=+(v1.height*25.4/72).toFixed(2), key=wmm+'x'+hmm;
      if (!sizes.has(key)){ const n='pp'+sizes.size; sizes.set(key,n); css.push(`@page ${n}{size:${wmm}mm ${hmm}mm;margin:0}#printArea .${n}{page:${n};width:${wmm}mm;height:${hmm}mm}`); }
      const box=document.createElement('div'); box.className='pp '+sizes.get(key); box.dataset.w=wmm; box.dataset.h=hmm;
      const img=document.createElement('img'); img.alt=''; img.src=URL.createObjectURL(await new Promise(r=>c.toBlob(r,'image/png')));
      c.width=c.height=0; box.append(img); area.append(box); await img.decode().catch(()=>{});
    }
    const st=document.createElement('style'); st.textContent='@media screen{#printArea{display:none}}@media print{body>*:not(#printArea){display:none!important}#printArea{display:block}#printArea .pp{overflow:hidden;break-after:page}#printArea img{display:block;width:100%;height:100%}}'+css.join('');
    area.prepend(st); document.body.append(area); printArea=area;
  } finally { d.destroy(); busy(false); }
  addEventListener('afterprint', printCleanup, {once:true});
  window.print();
}
async function handOver(how, fn, bytes, pages){
  if (how==='print' && !AB?.print) return webPrint(bytes);
  if (BIN) return sendBin(how, uid(how[0]), bytes, {filename:fn, pages});
  how==='share' ? AB.share(fn, b64of(bytes)) : AB.print(fn, b64of(bytes), pages);
}
if (AB?.share) $('bShare').hidden = false;
let readyRes; const ready = new Promise(r => readyRes = r);
async function openBytes(bytes, name){
  if (!(await okToReplace())) return;
  busy(true); try { await addPdf(bytes, name||'document.pdf', true); } catch(e){ console.error(e); if (e?.name==='PasswordException'){ busy(false); return lockedPdf(bytes, name||'document.pdf'); } info('Could not open', openErr(e)); }
}
// Files from other apps arrive as a private one-time URL (no big strings through the bridge)
window.__openFromUrl = async (url, name) => { await ready; runOrQueue(()=>exclusive('open', async () => {
  try { const r=await fetch(url); if (!r.ok) throw new Error('fetch'); await openBytes(new Uint8Array(await r.arrayBuffer()), name); }
  catch(e){ console.error(e); info('Could not open', 'The file is no longer available. Try opening it again.'); }
})); };
window.__openFromApp = async (b64, name) => { await ready; runOrQueue(()=>exclusive('open', () => openBytes(unb64(b64), name))); };

// ---------- text helpers: Helvetica metrics shared by screen and export ----------
function safeSplit(s){ let ok='', bad=new Set(); for (const ch of s){ if (ch==='\n'){ ok+=ch; continue; } try { helv.encodeText(ch); ok+=ch; } catch { bad.add(ch); } } return [ok,[...bad]]; }
function textW(txt, s){ let m=1; for (const l of txt.split('\n')) m=Math.max(m, helv.widthOfTextAtSize(l, s)); return m; }

// ---------- concurrency limiter for rendering ----------
let active=0; const queue=[];
function limit(fn){ return new Promise((res,rej)=>{ queue.push([fn,res,rej]); pump(); }); }
function pump(){ while (active<2 && queue.length){ const [fn,res,rej]=queue.shift(); active++; fn().then(res,rej).finally(()=>{ active--; pump(); }); } }

// ---------- loading ----------
const pageCache = new Map(), annotCache = new Map(), textCache = new Map();
const pkey = p => p.src+':'+p.idx;
const newPage = (src, idx) => ({id:'p'+(++pgN), src, idx, rot:0, ann:[]});
function getPage(p){ const k=pkey(p); if(!pageCache.has(k)) pageCache.set(k, S.srcs[p.src].doc.getPage(p.idx+1)); return pageCache.get(k); }
function isPdf(b){ const n=Math.min(b.length,1024); for (let i=0;i<n-4;i++) if (b[i]===37&&b[i+1]===80&&b[i+2]===68&&b[i+3]===70&&b[i+4]===45) return true; return false; }
function openErr(e){
  if (e?.name==='PasswordException') return 'This PDF is password-protected.';
  if (e?.message==='big') return 'Too large: at most 100 MB per file and 150 MB open in total.';
  return 'The file does not look like a valid PDF.';
}
function clearTransient(){ S.sel=null; live=null; drag=null; pid=null; textAt=null; imgAt=null; editing=null; cancelGridDrag?.(); }
let srcN=0, booting=true;
const totalBytes = () => S.srcs.reduce((n,s)=>n+s.bytes.length,0);
async function loadDoc(bytes){
  if (bytes.length > MAX_BYTES) throw new Error('big');
  if (!isPdf(bytes)) throw new Error('notpdf');
  const task=pdfjsLib.getDocument({data: bytes.slice(), isEvalSupported:false});
  try {
    const doc=await task.promise;
    await doc.getPage(1); if (doc.numPages>1) await doc.getPage(doc.numPages);   // the page tree is readable
    return doc;
  } catch(e){ task.destroy().catch(()=>{}); throw e; }
}
// New containers (not cleared ones), so a failed replace can put the previous document back untouched
function resetDoc(name){
  if ($('insp')?.classList.contains('show')) closeInspector();
  epoch++; S.srcs=[]; S.pages=[]; S.hist=[]; clearTransient(); pageCache.clear(); annotCache.clear(); textCache.clear(); fids.clear(); srcTok.clear();
  S.imgs=new Map(); S.form=new Map(); S.ocr=new Map(); S.meta=null; S.gsel=new Set(); S.gmode=false; S.gedit=false;
  document.body.classList.remove('gsel','gedit'); closeSearch();
  S.name=name; $('name').textContent=name; S.rev=0; S.savedRev=0; S.sample=false; S.fresh=false; document.body.classList.remove('sample'); updUndo();
}
const keepState = () => ({srcs:[...S.srcs], pages:[...S.pages], hist:[...S.hist], imgs:S.imgs, form:S.form, ocr:S.ocr, meta:S.meta, name:S.name, rev:S.rev, savedRev:S.savedRev, sample:S.sample, fresh:S.fresh});
function restoreState(k){ Object.assign(S,k); $('name').textContent=S.name; document.body.classList.toggle('sample', !!S.sample); pageCache.clear(); annotCache.clear(); textCache.clear(); fids.clear(); srcTok.clear(); updUndo(); }
// items: [{bytes, doc, name}] already parsed; nothing changes unless every file loaded and the view builds
async function commitDocs(items, replace, {keepDraft=false}={}){
  const add = items.reduce((n,it)=>n+it.bytes.length,0);
  if ((replace ? 0 : totalBytes()) + add > MAX_TOTAL) throw new Error('big');
  const old=keepState();
  if (replace) resetDoc(items[0].name); else snap();
  for (const it of items){
    const src = S.srcs.push({bytes:it.bytes, doc:it.doc, name:it.name, fileDate:it.fileDate||null, signedP:sigCheck(it.doc), id:it.id||('s'+Date.now().toString(36)+(++srcN))}) - 1;
    for (let i=0;i<it.doc.numPages;i++) S.pages.push(newPage(src, i));
  }
  try { if (window.__dudu?.failNextCommit){ window.__dudu.failNextCommit=false; throw new Error('test'); } await build(); }
  catch(e){ restoreState(old); if (replace) epoch++; await build().catch(()=>{}); throw e; }
  if (replace){ old.srcs.forEach(s=>s.doc.destroy().catch(()=>{})); old.imgs.forEach(im=>im.bmp?.close?.()); if (!booting && !keepDraft) clearDraft(); warnSigned(items[0].doc); }
  updUndo(); opts(); searchChanged();
}
async function addPdf(bytes, name, replace){ const doc=await loadDoc(bytes); try { await commitDocs([{bytes,doc,name}], replace); } catch(e){ doc.destroy().catch(()=>{}); throw e; } }
// is there a signature field with a value? (PDF.js sees inside compressed object streams too)
const sigCheck = doc => doc.getFieldObjects().then(fo => !!fo && Object.values(fo).flat().some(f=>f.type==='signature')).catch(()=>false);
async function warnSigned(doc){
  try { const fo=await doc.getFieldObjects(); if (fo && Object.values(fo).flat().some(f=>f.type==='signature'))
    info('Digitally signed PDF', 'You can view and annotate it, but saving changes creates a copy in which the original digital signature is no longer valid.'); } catch {}
}
function openFiles(files, replace){
  files=[...files]; if (!files.length) return;
  return exclusive('open', async () => {
    if (S.sample) replace = true;
    const sum=files.reduce((n,f)=>n+f.size,0);   // check sizes before reading anything
    if (files.some(f=>f.size>MAX_BYTES) || (replace?0:totalBytes())+sum > MAX_TOTAL) return info('Could not open', openErr(new Error('big')));
    if (replace && !(await okToReplace())) return;
    busy(true); const items=[];
    try {
      for (const f of files){ const bytes=new Uint8Array(await f.arrayBuffer()); let doc;
        try { doc=await loadDoc(bytes); } catch(e){ if (e?.name==='PasswordException' && files.length===1){ busy(false); return lockedPdf(bytes, f.name, f.lastModified); } throw e; }
        items.push({bytes, doc, name:f.name, fileDate:f.lastModified}); }
      await commitDocs(items, replace);
      toast(replace ? 'PDF opened' : `${files.length>1?files.length+' PDFs added':'Pages added'} at the end`);
    } catch(e){ console.error(e); items.forEach(it=>it.doc?.destroy().catch(()=>{})); info('Could not open', openErr(e)+(files.length>1?' None of the files was added.':'')); }
  });
}

// ---------- history: page list + form values + OCR results (OCR maps are never mutated, only replaced) ----------
const HIST_BYTES = 30e6;
function snap(){
  S.hist.push({j:JSON.stringify({p:S.pages, f:[...S.form], m:S.meta}), o:S.ocr});
  let n=S.hist.reduce((t,h)=>t+h.j.length,0); while (S.hist.length>1 && (S.hist.length>60 || n>HIST_BYTES)) n-=S.hist.shift().j.length;
  S.rev++; updUndo();
}
function updUndo(){ $('bUndo').disabled = !S.hist.length; }
const sig = () => S.pages.map(p=>p.id+'.'+p.rot).join();
async function undo(){
  if (!S.hist.length || op || gridDragging()) return; const before = sig();
  const h=S.hist.pop(), d=JSON.parse(h.j); S.pages=d.p; S.form=new Map(d.f); S.ocr=h.o; S.meta=d.m??null; syncStorage(); clearTransient(); S.rev++; updUndo();
  if (before !== sig()) await build(); else { V.forEach((v,i)=>drawOv(i)); refreshForms(); opts(); }
  searchChanged();
}

// ---------- document view: only pages near the screen hold canvases ----------
let io;
async function build(anchor, keepGrid){
  const g = ++gen, main=$('main'), keep = main.scrollTop / (main.scrollHeight||1);
  const avail = Math.min(main.clientWidth - 20, 900);
  // Where the reader is, as page + position inside it (not pixels): estimated page sizes can't move it.
  // For a pinch, the page under the fingers; otherwise the page at the top of the screen.
  const yRef = anchor ? anchor.py : main.scrollTop; let ak = 0;
  if (V.length && V.length===S.pages.length){ for (let i=0;i<V.length;i++){ if (V[i].el.offsetTop <= yRef) ak=i; else break; } }
  else ak = Math.round(keep*Math.max(0,S.pages.length-1));
  const af = V[ak]?.el && V.length===S.pages.length ? clamp((yRef - V[ak].el.offsetTop)/(V[ak].el.offsetHeight||1), 0, 1) : 0;
  // Long documents: only the pages around that page are measured before showing anything; the others start with
  // the size of their nearest measured neighbour and are measured right after, in the background (zoom included).
  const n=S.pages.length, near=Math.min(ak, Math.max(0,n-1)), eager = i => n<=LAZY_FROM || Math.abs(i-near)<=EAGER;
  const measure = async p => { const pg = await getPage(p); const R=(pg.rotate+p.rot)%360; const v1=pg.getViewport({scale:1, rotation:R}); return {pg,R,vp:pg.getViewport({scale: avail/v1.width*S.zoom, rotation:R})}; };
  const items = await Promise.all(S.pages.map((p,i) => eager(i) ? measure(p) : null));
  if (g !== gen) return;
  // nearest measured page before (else after) each unmeasured one, found in two linear passes (R-10)
  const before=new Array(n), after=new Array(n); let lastK=-1; for (let i=0;i<n;i++){ if (items[i]) lastK=i; before[i]=lastK; } lastK=-1; for (let i=n-1;i>=0;i--){ if (items[i]) lastK=i; after[i]=lastK; }
  for (let i=0;i<n;i++) if (!items[i]){ const k = before[i]>=0 ? before[i] : after[i];
    const m=items[k], turn=((S.pages[i].rot-S.pages[k].rot)%180+180)%180===90, w=turn?m.vp.height:m.vp.width, h=turn?m.vp.width:m.vp.height;
    items[i]={pg:null, R:null, vp:{width:w, height:h, scale:m.vp.scale}, est:true}; }
  io?.disconnect(); V.forEach(v=>v.task?.cancel()); V.length=0;
  const doc=$('doc'); doc.textContent='';
  io = new IntersectionObserver(es => { if (g!==gen) return; es.forEach(e => { const i=+e.target.dataset.i; if (V[i]) V[i].vis=e.isIntersecting; e.isIntersecting ? renderBase(i,g) : unrender(i); }); }, {root:main, rootMargin:'600px 0px'});
  items.forEach((it,i) => {
    const el=document.createElement('div'); el.className='pg'; el.dataset.i=i;
    el.style.width=it.vp.width+'px'; el.style.height=it.vp.height+'px';
    const ov=document.createElement('canvas'); ov.className='ov'; ov.width=ov.height=0;
    el.append(ov); doc.append(el);
    V[i] = {...it, el, base:null, ov, fl:null, r:1, on:false, task:null};
    bindOv(i); io.observe(el);
  });
  if (items.some(it=>it.est)) (async () => {   // measure the rest, nearest first; keep what is on screen still
    const order=[...Array(n).keys()].filter(i=>V[i].est).sort((a,b)=>Math.abs(a-near)-Math.abs(b-near));
    for (const i of order){ if (g!==gen) return; await resolveV(i, g, measure); }
  })();
  if (anchor) main.scrollLeft=anchor.x;
  main.scrollTop = V[near] ? V[near].el.offsetTop + af*V[near].el.offsetHeight - (anchor ? anchor.fy : 0) : 0;
  relist(); count(); if (!keepGrid && document.body.classList.contains('pages')){ cancelGridDrag(); buildGrid(); }
}
const LAZY_FROM=40, EAGER=12;
let measureFn=null;
// Replaces a page's estimated size with the real one; a page above the visible area moves the scroll by the difference
function resolveV(i, g, measure){
  const v=V[i]; if (!v?.est) return Promise.resolve(); if (measure) measureFn=measure;
  return v.res ||= (async () => {
    let m; try { m=await measureFn(S.pages[i]); } catch(e){ console.warn('measure', i, e);
      if (++v.fails < 3) v.res=null; else if (!v.broken){ v.broken=true; toast(`Cannot read page ${i+1}.`); }   // at most 3 tries (R-10)
      return; }
    if (g!==gen || V[i]!==v) return;
    const main=$('main'), dh=m.vp.height-v.vp.height, above = v.el.offsetTop + v.el.offsetHeight <= main.scrollTop;
    Object.assign(v, m, {est:false}); v.el.style.width=m.vp.width+'px'; v.el.style.height=m.vp.height+'px';
    if (above && dh) main.scrollTop += dh;
    if (v.on || v.vis){ v.on=false; renderBase(i, g); }
  })();
}
const pxr = v => Math.min(dpr(), Math.sqrt(MAX_PX / (v.vp.width * v.vp.height)));
function renderBase(i,g){
  const v=V[i]; if(!v||v.on) return;
  if (v.est){ if (v.broken) return; resolveV(i, g).then(()=>{ if (g===gen && V[i]===v && !v.on && v.vis && !v.est && v.el.isConnected) renderBase(i, g); }); return; }
  v.on=true; const att=v.att=(v.att||0)+1;
  v.r = pxr(v); const W=Math.round(v.vp.width*v.r), H=Math.round(v.vp.height*v.r);
  v.ov.width=W; v.ov.height=H; drawOv(i);
  return limit(async () => {
    if (g!==gen || !v.on || v.att!==att) return;
    const p=S.pages[i], widgets=await getWidgets(p);
    if (g!==gen || !v.on || v.att!==att) return;
    const c=document.createElement('canvas'); c.width=W; c.height=H;
    const ctx=c.getContext('2d'); if(!ctx) return; ctx.fillStyle='#fff'; ctx.fillRect(0,0,W,H);
    try {
      v.task = v.pg.render({canvasContext:ctx, viewport:v.vp, transform:[v.r,0,0,v.r,0,0],
        annotationMode: widgets.length ? pdfjsLib.AnnotationMode.ENABLE_FORMS : pdfjsLib.AnnotationMode.ENABLE});
      await v.task.promise;
    } catch(e){ if (e?.name!=='RenderingCancelledException') console.error(e); return; }
    if (g!==gen || !v.on || v.att!==att) return;
    v.base?.remove(); v.base=c; v.el.prepend(c);
    if (widgets.length) formLayer(i, widgets);
  });
}
function unrender(i){ const v=V[i]; if(!v||!v.on) return; v.on=false; v.task?.cancel(); v.task=null; v.base?.remove(); v.base=null; v.fl?.remove(); v.fl=null; v.ov.width=v.ov.height=0; }
let cq=false;
function curPage(){ const main=$('main'), mid = main.scrollTop + main.clientHeight/3; let lo=0, hi=V.length-1, cur=0;
  while (lo<=hi){ const m=(lo+hi)>>1; if (V[m].el.offsetTop <= mid){ cur=m; lo=m+1; } else hi=m-1; } return cur; }
function count(){ if (cq) return; cq=true; requestAnimationFrame(()=>{ cq=false;
  $('count').textContent = S.pages.length ? `${curPage()+1} / ${S.pages.length}` : '0 / 0'; }); }
$('main').addEventListener('scroll', count, {passive:true});

// ---------- go to page ----------
$('count').onclick = () => { if (!S.pages.length) return; const n=$('gNum'); n.max=S.pages.length; n.value=''; n.placeholder=`1 to ${S.pages.length}`; $('mGo').classList.add('show'); setTimeout(()=>n.focus(),50); };
$('gCancel').onclick = () => $('mGo').classList.remove('show');
$('gForm').onsubmit = async e => { e.preventDefault(); const k=clamp(Math.round(+$('gNum').value||1),1,S.pages.length)-1; $('mGo').classList.remove('show'); show('doc');
  const g=gen; await resolveV(k, g); if (g===gen) V[k]?.el.scrollIntoView({block:'start'}); };

// ---------- zoom: pinch on touch, ctrl+wheel on desktop ----------
let zp=null;
function zoomStart(fx,fy){ const main=$('main'); zp={fx,fy,px:main.scrollLeft+fx,py:main.scrollTop+fy,k:1}; $('doc').style.transformOrigin=`${zp.px}px ${zp.py}px`; }
function zoomMove(k){ if(!zp) return; zp.k=clamp(k, ZMIN/S.zoom, ZMAX/S.zoom); $('doc').style.transform=`scale(${zp.k})`; }
function zoomEnd(){ if(!zp) return; const {k,fx,fy,px,py}=zp; zp=null; if (Math.abs(k-1)<.02){ $('doc').style.transform=''; return; }
  S.zoom=clamp(S.zoom*k,ZMIN,ZMAX); build({x:px*k-fx, y:py*k-fy, py, fy}).then(()=>{ $('doc').style.transform=''; }); }
function cancelGesture(){ if (pid===null) return; if (drag?.moved){ const {i,k,orig}=drag; S.pages[i].ann[k]=JSON.parse(orig); S.hist.pop(); S.rev--; updUndo(); } const i=live?.i ?? drag?.i; live=null; drag=null; pid=null; if (i!=null) drawOv(i); }
{
  const main=$('main'); let d0=0;
  const mid = t => { const r=main.getBoundingClientRect(); return [(t[0].clientX+t[1].clientX)/2-r.left, (t[0].clientY+t[1].clientY)/2-r.top]; };
  const dist = t => Math.hypot(t[0].clientX-t[1].clientX, t[0].clientY-t[1].clientY);
  main.addEventListener('touchstart', e => { if (e.touches.length===2 && !document.body.classList.contains('pages')){ cancelGesture(); d0=dist(e.touches); const [x,y]=mid(e.touches); zoomStart(x,y); e.preventDefault(); } }, {passive:false});
  main.addEventListener('touchmove', e => { if (zp && e.touches.length===2){ zoomMove(dist(e.touches)/d0); e.preventDefault(); } }, {passive:false});
  main.addEventListener('touchend', e => { if (zp && e.touches.length<2) zoomEnd(); });
  main.addEventListener('touchcancel', () => zoomEnd());
  let wt;
  main.addEventListener('wheel', e => { if (!e.ctrlKey || document.body.classList.contains('pages')) return; e.preventDefault();
    if (!zp){ const r=main.getBoundingClientRect(); zoomStart(e.clientX-r.left, e.clientY-r.top); }
    zoomMove(zp.k*Math.exp(-e.deltaY*0.002)); clearTimeout(wt); wt=setTimeout(zoomEnd,200); }, {passive:false});
}

// ---------- annotations: stored in PDF user space ----------
const toPdf = (v,x,y) => v.vp.convertToPdfPoint(x,y);
const toView = (v,x,y) => v.vp.convertToViewportPoint(x,y);
function localBox(a,sc){ // box in the object's own upright frame, origin at its anchor
  if (a.t==='tx'){ const s=a.s*sc, n=a.txt.split('\n').length; return [0,-.8*s, textW(a.txt,a.s)*sc, (n-1)*1.2*s+.25*s]; }
  return [0,0,a.w*sc,a.h*sc];
}
function dispBox(v,a){
  let pts;
  if (a.t==='pen') pts = a.pts.map(([x,y])=>toView(v,x,y));
  else if (a.t==='tx'||a.t==='img'){
    const [x0,y0,x1,y1]=localBox(a,v.vp.scale), [ox,oy]=toView(v,a.x,a.y), th=(v.R-a.r)*Math.PI/180, c=Math.cos(th), sn=Math.sin(th);
    pts = [[x0,y0],[x1,y0],[x1,y1],[x0,y1]].map(([x,y])=>[ox+x*c-y*sn, oy+x*sn+y*c]);
  } else pts = [toView(v,a.x,a.y), toView(v,a.x+a.w,a.y+a.h)];
  let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity; for (const [x,y] of pts){ x0=Math.min(x0,x); y0=Math.min(y0,y); x1=Math.max(x1,x); y1=Math.max(y1,y); }
  const pad = a.t==='pen' ? a.w*v.vp.scale/2 : 0;
  return [x0-pad, y0-pad, x1+pad, y1+pad];
}
function drawAnn(ctx,v,a,final){
  ctx.save();
  if (a.t==='pen'){
    ctx.strokeStyle=a.c; ctx.lineWidth=a.w*v.vp.scale; ctx.lineCap=ctx.lineJoin='round'; ctx.beginPath();
    a.pts.forEach(([x,y],k)=>{ const [X,Y]=toView(v,x,y); k?ctx.lineTo(X,Y):ctx.moveTo(X,Y); });
    if (a.pts.length===1){ const [X,Y]=toView(v,...a.pts[0]); ctx.lineTo(X+.01,Y); } ctx.stroke();
  } else if (a.t==='tx'||a.t==='img'){
    const [ox,oy]=toView(v,a.x,a.y); ctx.translate(ox,oy); ctx.rotate((v.R-a.r)*Math.PI/180);
    if (a.t==='tx'){ const s=a.s*v.vp.scale; ctx.fillStyle=a.c; ctx.font=`${s}px Helvetica, Arial, sans-serif`; a.txt.split('\n').forEach((l,k)=>ctx.fillText(l,0,k*1.2*s)); }
    else { const im=S.imgs.get(a.id); if (im) ctx.drawImage(im.bmp,0,0,a.w*v.vp.scale,a.h*v.vp.scale); }
  } else {
    let [x0,y0,x1,y1]=dispBox(v,a);
    if (final && a.t==='wo'){ x0=Math.floor(x0)-1; y0=Math.floor(y0)-1; x1=Math.ceil(x1)+1; y1=Math.ceil(y1)+1; }   // no anti-aliased fringe
    if (a.t==='hl'){ ctx.globalAlpha=.4; ctx.globalCompositeOperation='multiply'; ctx.fillStyle=a.c; } else ctx.fillStyle='#fff';
    ctx.fillRect(x0,y0,x1-x0,y1-y0);
    if (a.t==='wo' && !final){ ctx.globalAlpha=1; ctx.setLineDash([3,3]); ctx.strokeStyle='#c8ccd1'; ctx.strokeRect(x0+.5,y0+.5,x1-x0-1,y1-y0-1); }
  }
  ctx.restore();
}
function drawOv(i){
  const v=V[i]; if(!v || !v.ov.width || !S.pages[i]) return; const ctx=v.ov.getContext('2d');
  ctx.setTransform(v.r,0,0,v.r,0,0); ctx.clearRect(0,0,v.vp.width,v.vp.height);
  S.pages[i].ann.forEach(a=>drawAnn(ctx,v,a));
  drawHits(ctx,v,i);
  if (live && live.i===i){
    if (live.a) drawAnn(ctx,v,live.a);
    if (live.box){ const [x0,y0,x1,y1]=live.box; ctx.fillStyle = S.tool==='hl' ? S.hl+'66' : '#ffffffee'; ctx.fillRect(Math.min(x0,x1),Math.min(y0,y1),Math.abs(x1-x0),Math.abs(y1-y0)); ctx.strokeStyle='#ff3d8b'; ctx.setLineDash([4,3]); ctx.strokeRect(Math.min(x0,x1),Math.min(y0,y1),Math.abs(x1-x0),Math.abs(y1-y0)); ctx.setLineDash([]); }
  }
  if (S.sel && S.sel.i===i){ const a=S.pages[i].ann[S.sel.k]; if(a){ const [x0,y0,x1,y1]=dispBox(v,a); ctx.strokeStyle='#ff3d8b'; ctx.lineWidth=1.5; ctx.setLineDash([5,4]); ctx.strokeRect(x0-5,y0-5,x1-x0+10,y1-y0+10); } }
}
function hit(i,x,y){ const v=V[i], ann=S.pages[i].ann; for (let k=ann.length-1;k>=0;k--){ const [x0,y0,x1,y1]=dispBox(v,ann[k]); if (x>=x0-10&&x<=x1+10&&y>=y0-10&&y<=y1+10) return k; } return -1; }
function shift(a,dx,dy){ if (a.t==='pen') a.pts=a.pts.map(([x,y])=>[x+dx,y+dy]); else { a.x+=dx; a.y+=dy; } }

function bindOv(i){
  const ov=V[i].ov;
  const pos = e => { const b=ov.getBoundingClientRect(), v=V[i]; return [(e.clientX-b.left)*v.vp.width/b.width, (e.clientY-b.top)*v.vp.height/b.height]; };
  ov.addEventListener('pointerdown', e => {
    const v=V[i], t=S.tool; if (t==='view' || !e.isPrimary || pid!==null || zp) return;
    if (v.est){ if (t!=='view') toast('Preparing the page… tap again in a moment.'); resolveV(i, gen); return; }
    const [x,y]=pos(e); pid=e.pointerId; ov.setPointerCapture(e.pointerId); e.preventDefault();
    if (t==='pen'){ live={i, a:{t:'pen', pts:[toPdf(v,x,y)], w:S.pw, c:S.ink}}; }
    else if (t==='hl'||t==='wo'){ live={i, box:[x,y,x,y]}; }
    else if (t==='text'){ pid=null; const k=hit(i,x,y); if (k>=0 && S.pages[i].ann[k].t==='tx') editText(i,k); else { textAt={i,x,y}; openText(); } }
    else if (t==='img'){ pid=null; imgAt={i,x,y}; $('fImg').click(); }
    else if (t==='move'){
      const k=hit(i,x,y); const prev=S.sel; S.sel = k>=0 ? {i,k} : null;
      if (k>=0) drag={i,k,last:toPdf(v,x,y),moved:false,orig:JSON.stringify(S.pages[i].ann[k])}; else pid=null;
      if (prev && prev.i!==i) drawOv(prev.i); opts();
    }
    drawOv(i);
  });
  ov.addEventListener('pointermove', e => {
    if (e.pointerId!==pid) return; const v=V[i], [x,y]=pos(e);
    if (live && live.i===i){
      if (live.a){ const p=toPdf(v,x,y), q=live.a.pts[live.a.pts.length-1]; if (Math.hypot(p[0]-q[0],p[1]-q[1]) > .8/v.vp.scale) live.a.pts.push(p); }
      else { live.box[2]=x; live.box[3]=y; }
      drawOv(i);
    } else if (drag && drag.i===i){ const p=toPdf(v,x,y); if(!drag.moved){ snap(); drag.moved=true; } shift(S.pages[i].ann[drag.k], p[0]-drag.last[0], p[1]-drag.last[1]); drag.last=p; drawOv(i); }
  });
  ov.addEventListener('pointerup', e => {
    if (e.pointerId!==pid) return; pid=null; const v=V[i];
    if (live && live.i===i){
      if (live.a){ snap(); S.pages[i].ann.push(live.a); }
      else { const [x0,y0,x1,y1]=live.box; if (Math.abs(x1-x0)>4 && Math.abs(y1-y0)>4){ const a=toPdf(v,x0,y0), b=toPdf(v,x1,y1); snap();
        S.pages[i].ann.push({t:S.tool, x:Math.min(a[0],b[0]), y:Math.min(a[1],b[1]), w:Math.abs(a[0]-b[0]), h:Math.abs(a[1]-b[1]), c:S.hl}); } }
      live=null; drawOv(i);
    }
    drag=null;
  });
  ov.addEventListener('pointercancel', e => { if (e.pointerId===pid) cancelGesture(); });
}

// ---------- text dialog ----------
let editing=null;
function openText(val='', size=S.fs, title='Add text'){ $('tTitle').textContent=title; $('tVal').value=val; $('tSize').value=String(size); $('tWarn').classList.remove('show'); $('mText').classList.add('show'); setTimeout(()=>$('tVal').focus(),50); }
function editText(i,k){ const a=S.pages[i].ann[k]; editing={i,k}; textAt=null; openText(a.txt, a.s, 'Edit text'); }
function closeText(){ $('mText').classList.remove('show'); editing=null; textAt=null; }
$('tCancel').onclick = closeText;
$('tForm').onsubmit = e => {
  e.preventDefault();
  const raw=$('tVal').value.replace(/\r\n?/g,'\n').replace(/\s+$/,'');
  if (raw.length>10000){ $('tWarn').textContent='Text too long (at most 10,000 characters).'; $('tWarn').classList.add('show'); return; }
  const [txt,bad]=safeSplit(raw);
  if (bad.length){ $('tWarn').textContent='These characters are not supported, remove them: '+bad.join(' '); $('tWarn').classList.add('show'); return; }
  const s=+$('tSize').value; S.fs=s;
  if (editing){ const {i,k}=editing; snap(); if (!txt) S.pages[i].ann.splice(k,1); else Object.assign(S.pages[i].ann[k], {txt, s}); S.sel=null; drawOv(i); opts(); }
  else if (textAt && txt){ const {i,x,y}=textAt, v=V[i]; if (v){ const [px,py]=toPdf(v, x, y + .8*s*v.vp.scale); snap(); S.pages[i].ann.push({t:'tx', x:px, y:py, s, c:S.ink, txt, r:v.R}); drawOv(i); } }
  closeText();
};

// ---------- images ----------
let imgN=0;
// Reads a JPEG's size from its header, so big camera photos are decoded already downscaled
async function jpegSize(file){
  const b=new Uint8Array(await file.slice(0, 256*1024).arrayBuffer()); if (b[0]!==0xFF || b[1]!==0xD8) return null;
  for (let i=2;i+9<b.length;){ if (b[i]!==0xFF){ i++; continue; } const m=b[i+1], len=(b[i+2]<<8)|b[i+3];
    if (m>=0xC0 && m<=0xCF && m!==0xC4 && m!==0xC8 && m!==0xCC) return {h:(b[i+5]<<8)|b[i+6], w:(b[i+7]<<8)|b[i+8]};
    i+=2+len; }
  return null;
}
async function loadImage(file, maxSide=2000){
  const js=await jpegSize(file).catch(()=>null), big=js && Math.max(js.w,js.h)>maxSide*1.5;
  const opt = big ? (js.w>=js.h ? {resizeWidth:Math.round(maxSide*1.5)} : {resizeHeight:Math.round(maxSide*1.5)}) : {};
  const bmp0 = await createImageBitmap(file, {imageOrientation:'from-image', resizeQuality:'high', ...opt});
  const sc=Math.min(1, maxSide/Math.max(bmp0.width,bmp0.height)), w=Math.max(1,Math.round(bmp0.width*sc)), h=Math.max(1,Math.round(bmp0.height*sc));
  const c=document.createElement('canvas'); c.width=w; c.height=h; c.getContext('2d').drawImage(bmp0,0,0,w,h); bmp0.close?.();
  return c;
}
async function canvasBytes(c, type, q){ const b=await new Promise(r=>c.toBlob(r, type, q)); return new Uint8Array(await b.arrayBuffer()); }
$('fImg').onchange = async e => {
  const f=e.target.files[0]; e.target.value=''; const at=imgAt; imgAt=null; if (!f || !at) return;
  busy(true);
  try {
    const c=await loadImage(f), alpha=/png|webp|gif/i.test(f.type), type=alpha?'png':'jpg';
    const bytes=await canvasBytes(c, alpha?'image/png':'image/jpeg', .9), bmp=await createImageBitmap(c);
    const id='im'+(++imgN); S.imgs.set(id,{bytes,type,bmp,w:c.width,h:c.height});
    const v=V[at.i]; if (!v) return;
    const dw=v.vp.width*.4, dh=dw*c.height/c.width, x=clamp(at.x,0,Math.max(0,v.vp.width-dw)), y=clamp(at.y,0,Math.max(0,v.vp.height-dh));
    const [px,py]=toPdf(v,x,y); snap();
    S.pages[at.i].ann.push({t:'img', id, x:px, y:py, w:dw/v.vp.scale, h:dh/v.vp.scale, r:v.R});
    setTool('move'); S.sel={i:at.i, k:S.pages[at.i].ann.length-1}; drawOv(at.i); opts();
  } catch(err){ console.error(err); info('Could not use the image', 'Try a JPG or PNG photo.'); }
  finally { busy(false); }
};
function resizeSel(f){
  const {i,k}=S.sel, a=S.pages[i].ann[k]; snap();
  if (a.t==='img'){ a.w*=f; a.h*=f; } else if (a.t==='tx'){ a.s=clamp(Math.round(a.s*f),6,96); }
  drawOv(i);
}

// ---------- tools & options ----------
function setTool(t){
  S.tool=t; const prev=S.sel; S.sel=null; if(prev) drawOv(prev.i);
  document.body.className = document.body.className.replace(/\bt-\w+|\bdraw\b/g,'').trim() + ` t-${t}` + (t!=='view'?' draw':'');
  document.querySelectorAll('#tools button[data-t]').forEach(b=>b.classList.toggle('on', b.dataset.t===t));
  V.forEach((v,i)=>drawOv(i)); opts();
}
document.querySelectorAll('#tools button[data-t]').forEach(b=>b.onclick=()=>setTool(b.dataset.t));
const btn = (label, cls, fn) => { const b=document.createElement('button'); b.className='chipb'+(cls?' '+cls:''); b.textContent=label; b.onclick=fn; return b; };
function opts(){
  const o=$('opts'), t=S.tool; o.textContent=''; let show=true;
  const sw = (list,key) => list.forEach(c=>{ const b=document.createElement('button'); b.className='sw'+(S[key]===c?' on':''); b.style.background=c; b.setAttribute('aria-label','Colour '+c); b.onclick=()=>{ S[key]=c; opts(); }; o.append(b); });
  const lab = s => { const l=document.createElement('span'); l.className='lbl'; l.textContent=s; o.append(l); };
  if (t==='pen'){ sw(INK,'ink'); lab('Thickness'); const sel=document.createElement('select'); [['1','Thin'],['2','Medium'],['4','Thick']].forEach(([v,n])=>sel.add(new Option(n,v,false,+v===S.pw))); sel.onchange=()=>S.pw=+sel.value; o.append(sel); }
  else if (t==='text'){ sw(INK,'ink'); lab('Tap the page to write'); }
  else if (t==='hl'){ sw(HL,'hl'); lab('Drag over the text'); }
  else if (t==='wo'){ lab('Drag over what you want to hide. When saving, you can remove it for good.'); }
  else if (t==='img'){ lab('Tap the page where you want the image or photo'); }
  else if (t==='move'){
    const a = S.sel && S.pages[S.sel.i]?.ann[S.sel.k];
    if (a){
      if (a.t==='tx') o.append(btn('Edit','',()=>editText(S.sel.i,S.sel.k)));
      if (a.t==='tx'||a.t==='img'){ o.append(btn('−','',()=>resizeSel(.8))); o.append(btn('+','',()=>resizeSel(1.25))); }
      o.append(btn('Delete','red',()=>{ const {i,k}=S.sel; snap(); S.pages[i].ann.splice(k,1); S.sel=null; drawOv(i); opts(); }));
      lab('Drag to move');
    } else lab('Tap an annotation to select it');
  } else show=false;
  o.classList.toggle('show', show);
}

// ---------- forms ----------
// Every widget is registered the moment its page is read, so a value typed on page 1 also reaches
// a copy of the same field on page 9 that was never shown (storage feeds thumbnails and rasterising).
async function getWidgets(p){
  const k=pkey(p);
  if (!annotCache.has(k)) annotCache.set(k, getPage(p).then(pg=>pg.getAnnotations({intent:'display'})).then(list => {
    const ws=list.filter(a=>a.subtype==='Widget' && a.fieldName && ['Tx','Btn','Ch'].includes(a.fieldType) && !a.pushButton && !a.hidden);
    for (const a of ws){ const fk=fkey(p,a), seen=fids.get(fk)||[]; if (!seen.some(w=>w.a.id===a.id)){ fids.set(fk, seen.concat([{src:p.src,a}])); if (S.form.has(fk)) setStorage(p.src, a, S.form.get(fk)); } }
    return ws;
  }).catch(()=>[]));
  return annotCache.get(k);
}
async function preloadForms(P){ for (const p of P) await getWidgets(p); syncStorage(); }
const fkey = (p,a) => p.src+'|'+a.fieldName;
const fids = new Map(); // field key -> widgets seen, so stored values reach every widget of a field
function fval(p,a){ const k=fkey(p,a); return S.form.has(k) ? S.form.get(k) : a.fieldValue; }
function storageVal(a,val){ return a.checkBox ? (val!=null && val!=='Off' && val===a.exportValue) : a.radioButton ? val===a.buttonValue : val; }
function setStorage(src,a,val){ try { S.srcs[src].doc.annotationStorage.setValue(a.id, {value: storageVal(a,val)}); } catch {} }
function syncStorage(){ for (const [k,list] of fids) for (const {src,a} of list) setStorage(src, a, S.form.has(k) ? S.form.get(k) : a.fieldValue); }
function setField(p,a,val){
  const k=fkey(p,a); S.form.set(k, val); S.rev++;
  (fids.get(k)||[{src:p.src,a}]).forEach(w=>setStorage(w.src, w.a, val));
}
async function refreshForms(){ const g=gen; for (const [i,v] of V.entries()){ if (!v.on || !v.fl) continue; const ws=await getWidgets(S.pages[i]); if (g!==gen || V[i]!==v || !v.on) return; formLayer(i, ws); } }
function formLayer(i, widgets){
  const v=V[i], p=S.pages[i]; v.fl?.remove(); const fl=document.createElement('div'); fl.className='fl';
  for (const a of widgets){
    const [x1,y1]=toView(v,a.rect[0],a.rect[1]), [x2,y2]=toView(v,a.rect[2],a.rect[3]);
    const L=Math.min(x1,x2), T=Math.min(y1,y2), W=Math.abs(x2-x1), H=Math.abs(y2-y1);
    let el, val=fval(p,a);
    if (a.fieldType==='Tx'){
      el=document.createElement(a.multiLine?'textarea':'input'); el.value = val==null ? '' : String(val);
      if (a.maxLen) el.maxLength=a.maxLen;
      let typed=false; el.onfocus=()=>{ typed=false; };   // one undo step per editing session of a field
      el.oninput=()=>{ if (!typed){ snap(); typed=true; } const [,bad]=safeSplit(el.value); el.classList.toggle('bad', bad.length>0); el.title = bad.length ? 'Unsupported characters: '+bad.join(' ') : ''; setField(p,a,el.value); };
      el.style.fontSize=clamp((a.multiLine ? 12*v.vp.scale : H*.62), 8, 40)+'px';
    } else if (a.fieldType==='Btn' && (a.checkBox||a.radioButton)){
      el=document.createElement('input'); el.type=a.checkBox?'checkbox':'radio';
      if (a.radioButton) el.name='r'+i+'_'+p.src+'_'+a.fieldName;
      el.checked=!!storageVal(a,val);
      el.onchange=()=>{ snap(); if (a.checkBox) setField(p,a, el.checked ? a.exportValue : 'Off'); else if (el.checked) setField(p,a,a.buttonValue); };
    } else if (a.fieldType==='Ch'){
      el=document.createElement('select'); if (!a.combo) el.size=Math.max(2, Math.min(6, Math.floor(H/(14*v.vp.scale))||2));
      el.multiple=!!a.multiSelect && !a.combo;
      if (a.combo) el.add(new Option('',''));
      const cur = Array.isArray(val) ? val : (val==null||val==='' ? [] : [val]);
      (a.options||[]).forEach(o=>el.add(new Option(o.displayValue ?? o.exportValue, o.exportValue, false, cur.includes(o.exportValue))));
      if (!el.multiple) el.value = cur[0] ?? '';
      el.onchange=()=>{ snap(); setField(p,a, el.multiple ? [...el.selectedOptions].map(o=>o.value) : el.value); };
      el.style.fontSize=clamp(H*.6,8,32)+'px';
    } else continue;
    el.disabled=!!a.readOnly; el.setAttribute('aria-label', a.alternativeText || a.fieldName);
    Object.assign(el.style,{left:L+'px',top:T+'px',width:W+'px',height:H+'px'});
    fl.append(el);
  }
  v.fl=fl; v.el.append(fl);
}
// Writes the values into a pdf-lib document. Any field that can't be written stops the export:
// better no file than a file that silently keeps old values.
function applyForm(lib, si, flatten){
  const form=lib.getForm(), failed=[];
  for (const [k,val] of S.form){
    const [s,...rest]=k.split('|'); if (+s!==si) continue; const name=rest.join('|');
    let f; try { f=form.getField(name); } catch { failed.push(name); continue; }
    try {
      const empty = val==null || val==='' || val==='Off' || (Array.isArray(val) && !val.length);
      if (f instanceof PDFTextField){ const t=String(val??''); const [, bad]=safeSplit(t); if (bad.length) throw Object.assign(new Error('formchars'),{chars:bad}); f.setText(t); }
      else if (f instanceof PDFCheckBox){ empty ? f.uncheck() : f.check(); }
      else if (f instanceof PDFRadioGroup){ empty ? f.clear() : f.select(String(val)); }
      else if (f instanceof PDFOptionList){ empty ? f.clear() : f.select(Array.isArray(val) ? val.map(String) : String(val)); }
      else if (f instanceof PDFDropdown){ empty ? f.clear() : f.select(String(Array.isArray(val) ? val[0] : val)); }
      else failed.push(name);
    } catch(e){ if (e.message==='formchars') throw e; console.warn('field', name, e); failed.push(name); }
  }
  if (flatten && form.getFields().length){ try { form.flatten(); } catch(e){ console.warn('flatten', e); failed.push('(flattening the form)'); } }
  if (failed.length) throw Object.assign(new Error('formerr'), {fields:failed});
}

// ---------- search ----------
const SR = {q:'', hits:new Map(), list:[], cur:-1, token:0};
const norm = s => s.normalize('NFD').replace(/[̀-ͯ]/g,'').toLowerCase();
function indexItems(items){
  let str=''; const map=[];
  items.forEach((it,ii)=>{ for (let c=0;c<it.str.length;c++){ const n=norm(it.str[c]); for (const ch of n){ str+=ch; map.push([ii,c]); } } str+=' '; map.push([ii,-1]); });
  return {str,map,items};
}
// OCR lines as PDF.js-style text items, so search highlights them like real text
function ocrItems(lines){ return lines.map(l=>{ const th=l.r*Math.PI/180, c=Math.cos(th), s=Math.sin(th); return {str:l.t, width:l.w, height:l.s, transform:[c*l.s, s*l.s, -s*l.s, c*l.s, l.x, l.y]}; }); }
// A page's searchable text: its own text, or the OCR result when the page had none of its own
async function pageText(p){
  const k=pkey(p), o=S.ocr.get(k);
  if (o && !o.native) return indexItems(ocrItems(o.lines));
  if (!textCache.has(k)) textCache.set(k, getPage(p).then(pg=>pg.getTextContent()).then(tc=>indexItems(tc.items.filter(it=>it.str!==undefined))).catch(()=>({str:'',map:[],items:[]})));
  return textCache.get(k);
}
function matchRects(t, s, e){
  const segs=new Map();
  for (let j=s;j<e;j++){ const [ii,c]=t.map[j]; if (c<0) continue; const g=segs.get(ii); if (!g) segs.set(ii,[c,c]); else g[1]=c; }
  const out=[];
  for (const [ii,[c0,c1]] of segs){
    const it=t.items[ii], L=it.str.length||1, [a,b,c,d,ex,fy]=it.transform, ul=Math.hypot(a,b)||1, h=Math.hypot(c,d)||it.height||10;
    const ux=a/ul, uy=b/ul, vx=c/h, vy=d/h, x0=it.width*c0/L, x1=it.width*(c1+1)/L;
    const P=(t1,t2)=>[ex+ux*t1+vx*t2, fy+uy*t1+vy*t2];
    out.push([P(x0,-.22*h),P(x1,-.22*h),P(x1,.88*h),P(x0,.88*h)]);
  }
  return out;
}
async function runSearch(q){
  const tok=++SR.token; SR.q=q; SR.hits=new Map(); SR.list=[]; SR.cur=-1; V.forEach((v,i)=>drawOv(i));
  const nq=norm(q.trim()); if (nq.length<2){ $('sres').textContent=''; return; }
  let any=false, done=0;
  for (const p of S.pages){
    const t=await pageText(p); if (tok!==SR.token) return; if (t.str.trim()) any=true;
    let from=0, k; const rects=[];
    while ((k=t.str.indexOf(nq,from))>=0){ rects.push(matchRects(t,k,k+nq.length)); from=k+1; }
    if (rects.length) SR.hits.set(pkey(p), rects);
    if (++done%10===0) $('sres').textContent=`${done}/${S.pages.length}…`;
  }
  relist();
  $('sres').textContent = SR.list.length ? `0/${SR.list.length}` : (any ? '0 results' : 'No text (scanned?)');
  V.forEach((v,i)=>drawOv(i));
  if (SR.list.length) gotoHit(0);
}
function relist(){
  if (!SR.hits.size) return; const was=SR.list[SR.cur];
  SR.list=[]; S.pages.forEach((p,i)=>(SR.hits.get(pkey(p))||[]).forEach((r,j)=>SR.list.push({i,j,k:pkey(p)})));
  SR.cur = was ? SR.list.findIndex(h=>h.k===was.k && h.j===was.j) : -1;
  $('sres').textContent = SR.list.length ? `${SR.cur+1}/${SR.list.length}` : '0 results';
}
function gotoHit(n){
  if (!SR.list.length) return; SR.cur=(n+SR.list.length)%SR.list.length; const {i,j}=SR.list[SR.cur];
  $('sres').textContent=`${SR.cur+1}/${SR.list.length}`; show('doc');
  const v=V[i], r=S.pages[i] && SR.hits.get(pkey(S.pages[i]))?.[j]?.[0]; if (!v || !r) return;
  const ys=r.map(([x,y])=>toView(v,x,y)[1]), xs=r.map(([x,y])=>toView(v,x,y)[0]), main=$('main');
  main.scrollTop = v.el.offsetTop + Math.min(...ys) - main.clientHeight/3;
  const left = v.el.offsetLeft + Math.min(...xs); if (left < main.scrollLeft || left > main.scrollLeft+main.clientWidth-40) main.scrollLeft = left - 40;
  V.forEach((vv,k)=>drawOv(k));
}
function drawHits(ctx,v,i){
  const hits=SR.hits.get(pkey(S.pages[i])); if (!hits) return; const cur = SR.cur>=0 && SR.list[SR.cur].i===i ? SR.list[SR.cur].j : -1;
  hits.forEach((rs,j)=>rs.forEach(r=>{ ctx.beginPath(); r.forEach(([x,y],k)=>{ const [X,Y]=toView(v,x,y); k?ctx.lineTo(X,Y):ctx.moveTo(X,Y); }); ctx.closePath();
    ctx.fillStyle = j===cur ? 'rgba(255,120,0,.45)' : 'rgba(255,200,0,.35)'; ctx.fill(); if (j===cur){ ctx.strokeStyle='#ff3d8b'; ctx.lineWidth=1.5; ctx.stroke(); } }));
}
function closeSearch(){ clearTimeout(sqT); SR.token++; SR.q=''; SR.hits=new Map(); SR.list=[]; SR.cur=-1; $('sbar').classList.remove('show'); $('sq').value=''; $('sres').textContent=''; V.forEach((v,i)=>drawOv(i)); }
// After pages are added, moved, removed, undone or OCR'd, an open search is run again
function searchChanged(){ if (!$('sbar').classList.contains('show') || !SR.q) return; clearTimeout(sqT); sqT=setTimeout(()=>runSearch(SR.q),200); }
$('bFind').onclick=()=>{ $('sbar').classList.add('show'); $('sq').focus(); };
$('sClose').onclick=closeSearch;
var sqT; $('sq').oninput=()=>{ clearTimeout(sqT); sqT=setTimeout(()=>runSearch($('sq').value),350); };
$('sq').onkeydown=e=>{ if (e.key==='Enter'){ e.preventDefault(); if (norm($('sq').value.trim())!==norm(SR.q.trim())) runSearch($('sq').value); else gotoHit(SR.cur+1); } };
$('sNext').onclick=()=>gotoHit(SR.cur+1); $('sPrev').onclick=()=>gotoHit(SR.cur-1);

// ---------- pages view: tiles. Hold a page (or grab ≡ in edit mode) to drag it; × deletes ----------
// Tiles, selection and drags all refer to pages by their stable id, never by position.
let gridGen=0, tio, gp=null, graf=0, opBusy=false;
const lab = (g,s) => { const l=document.createElement('span'); l.className='lbl'; l.textContent=s; g.append(l); };
const idxOf = id => S.pages.findIndex(p=>p.id===id);
function gridDragging(){ return !!gp?.dragging; }
function cancelGridDrag(){   // puts the tiles back exactly as they were; S.pages is untouched
  if (!gp) return; const {card:c, ph, dragging, id}=gp; clearTimeout(gp.timer); cancelAnimationFrame(graf); gp=null;
  if (dragging && c){ try { c.releasePointerCapture(id); } catch {} c.classList.remove('drag'); c.removeAttribute('style'); ph?.remove(); if (document.body.classList.contains('pages')) buildGrid(); }
}
function gbar(){
  const g=$('gbar'); g.textContent='';
  if (S.gedit){ g.append(btn('Done','save',()=>setEdit(false))); lab(g,'Drag by ≡ or press and hold · × deletes'); return; }
  if (!S.gmode){ g.append(btn('Select','',()=>{ S.gmode=true; S.gsel=new Set(); document.body.classList.add('gsel'); gbar(); markSel(); })); lab(g,'Press and hold a page to move or delete it'); return; }
  const n=S.gsel.size;
  g.append(btn('✕','',()=>{ S.gmode=false; S.gsel=new Set(); document.body.classList.remove('gsel'); gbar(); markSel(); }));
  lab(g,`${n} sel.`);
  g.append(btn(n===S.pages.length?'None':'All','',()=>{ S.gsel = n===S.pages.length ? new Set() : new Set(S.pages.map(p=>p.id)); gbar(); markSel(); }));
  const acts=[btn('Extract','',()=>extractSel('save'))];
  if (canPrint()) acts.push(btn('Print','',()=>extractSel('print')));
  acts.push(btn('Rotate','',()=>bulk('o')), btn('Delete','red',()=>bulk('d')));
  acts.forEach(b=>{ b.disabled=!n; g.append(b); });
}
function setEdit(on){
  cancelGridDrag(); S.gedit=on; document.body.classList.toggle('gedit', on);
  if (on && S.gmode){ S.gmode=false; S.gsel=new Set(); document.body.classList.remove('gsel'); markSel(); }
  if (on){ try { navigator.vibrate?.(15); } catch {} }
  gbar();
}
function markSel(){ document.querySelectorAll('.th').forEach(c=>{ const on=S.gsel.has(c.dataset.id); c.classList.toggle('sel', on); c.querySelector('.pic').setAttribute('aria-pressed', S.gmode ? String(on) : 'false'); }); }
// after a drag or delete the tiles keep their pictures; only the numbers change
function reindex(){ [...$('grid').querySelectorAll('.th')].forEach((c,k)=>{ c.querySelector('b').textContent=k+1; c.querySelector('.pic').setAttribute('aria-label','Page '+(k+1));
  c.querySelector('.x').setAttribute('aria-label','Delete page '+(k+1)); c.querySelector('[data-a=o]').setAttribute('aria-label','Rotate page '+(k+1)); }); }
function buildGrid(){
  const g=$('grid'), gg=++gridGen; g.textContent=''; tio?.disconnect(); gbar();
  tio = new IntersectionObserver(es=>es.forEach(e=>{ if(!e.isIntersecting) return; tio.unobserve(e.target); const c=e.target; limit(()=>gg===gridGen ? thumb(c.dataset.id, c.querySelector('canvas')) : Promise.resolve()); }), {root:$('main'), rootMargin:'300px 0px'});
  S.pages.forEach((p,i)=>{
    const card=document.createElement('div'); card.className='th'; card.dataset.id=p.id;
    card.innerHTML = `<span class="tick"><svg class="i" style="width:18px;height:18px"><use href="#i-check"/></svg></span><span class="grip" aria-hidden="true">≡</span><button class="x"><svg class="i" style="width:18px;height:18px"><use href="#i-x"/></svg></button><div class="pic" role="button" tabindex="0"><canvas></canvas></div><div class="row"><b></b><span class="mv"><button data-a="l" aria-label="Move back"><svg class="i"><use href="#i-left"/></svg></button><button data-a="r" aria-label="Move forward"><svg class="i"><use href="#i-right"/></svg></button></span><button data-a="o"><svg class="i"><use href="#i-rot"/></svg></button></div>`;
    card.querySelector('[data-a=o]').onclick=()=>pageOp(card.dataset.id,'o').catch(console.error);
    card.querySelector('[data-a=l]').onclick=()=>moveTile(card,-1);
    card.querySelector('[data-a=r]').onclick=()=>moveTile(card,1);
    card.querySelector('.x').onclick=()=>delTile(card);
    card.querySelector('.pic').onkeydown=e=>{ if (e.key==='Enter'||e.key===' '){ e.preventDefault(); tapTile(card); } };
    g.append(card); tio.observe(card);
  });
  reindex(); markSel();
}
function tapTile(card){
  if (S.gedit) return; const id=card.dataset.id;
  if (S.gmode){ S.gsel.has(id) ? S.gsel.delete(id) : S.gsel.add(id); markSel(); gbar(); return; }
  const i=idxOf(id); show('doc'); requestAnimationFrame(()=>V[i]?.el.scrollIntoView({block:'start'}));
}
async function gridChange(fn){   // one undo step per change; tiles are reordered in place, the view rebuilds behind
  if (opBusy || op || gridDragging()) return; opBusy=true; clearTransient(); snap();
  try { fn(); reindex(); await build(undefined, true); searchChanged(); } finally { opBusy=false; }
}
function delTile(card){
  if (S.pages.length===1) return toast('The document needs at least one page');
  return gridChange(()=>{ const i=idxOf(card.dataset.id); if (i<0) return; S.pages.splice(i,1); S.gsel.delete(card.dataset.id); card.remove(); });
}
function moveTile(card, d){
  const i=idxOf(card.dataset.id), j=i+d; if (i<0 || j<0 || j>=S.pages.length) return;
  return gridChange(()=>{ const P=S.pages; [P[i],P[j]]=[P[j],P[i]]; d<0 ? card.previousElementSibling?.before(card) : card.nextElementSibling?.after(card); card.querySelector(`[data-a=${d<0?'l':'r'}]`).focus(); });
}
{
  const g=$('grid');
  g.addEventListener('contextmenu', e=>e.preventDefault());
  g.addEventListener('pointerdown', e=>{
    const card=e.target.closest('.th'); if (!card || e.target.closest('button') || gp || opBusy || op || !e.isPrimary || e.button>0) return;
    gp={id:e.pointerId, card, x0:e.clientX, y0:e.clientY, x:e.clientX, y:e.clientY, dragging:false};
    if (S.gedit && e.target.closest('.grip')) startDrag();              // the handle never scrolls (touch-action:none)
    else gp.timer=setTimeout(()=>startDrag(), S.gedit ? 150 : 450);     // a short hold in edit mode, a long one to enter it
  });
  function startDrag(){
    if (!gp) return; if (!S.gedit){ const keep=gp; gp=null; setEdit(true); gp=keep; }   // entering edit mode must not cancel this drag
    const c=gp.card, r=c.getBoundingClientRect(), ph=document.createElement('div'); ph.className='ph';
    ph.style.height=r.height+'px'; c.after(ph);
    Object.assign(c.style,{position:'fixed', left:r.left+'px', top:r.top+'px', width:r.width+'px', height:r.height+'px', zIndex:15});
    c.classList.add('drag'); try { c.setPointerCapture(gp.id); } catch {}
    Object.assign(gp,{dragging:true, ph, ox:gp.x-r.left, oy:gp.y-r.top, order:S.pages.map(p=>p.id)}); scrollLoop();
  }
  function scrollLoop(){ // edge auto-scroll while dragging
    if (!gp?.dragging) return; const m=$('main').getBoundingClientRect(), edge=70;
    const dy = gp.y < m.top+edge ? -(m.top+edge-gp.y)/4 : gp.y > m.bottom-edge ? (gp.y-(m.bottom-edge))/4 : 0;
    if (dy){ $('main').scrollTop += dy; place(); }
    graf=requestAnimationFrame(scrollLoop);
  }
  function place(){
    const {card:c, ph}=gp; c.style.left=(gp.x-gp.ox)+'px'; c.style.top=(gp.y-gp.oy)+'px';
    const over=[...g.querySelectorAll('.th:not(.drag)')].find(t=>{ const r=t.getBoundingClientRect(); return gp.x>=r.left && gp.x<=r.right && gp.y>=r.top && gp.y<=r.bottom; });
    if (!over) return; const kids=[...g.children], a=kids.indexOf(ph), b=kids.indexOf(over);
    if (a<b) over.after(ph); else over.before(ph);
  }
  g.addEventListener('pointermove', e=>{
    if (!gp || e.pointerId!==gp.id) return; gp.x=e.clientX; gp.y=e.clientY;
    if (!gp.dragging){ if (Math.hypot(gp.x-gp.x0, gp.y-gp.y0)>10){ clearTimeout(gp.timer); gp=null; } return; }   // it was a scroll
    place();
  });
  // once a drag has started, the finger must not scroll the page
  g.addEventListener('touchmove', e=>{ if (gp?.dragging) e.preventDefault(); }, {passive:false});
  async function drop(){
    const {card:c, ph, order:before}=gp; clearTimeout(gp.timer); cancelAnimationFrame(graf); gp=null;
    c.classList.remove('drag'); c.removeAttribute('style'); ph.replaceWith(c);
    const after=[...g.querySelectorAll('.th')].map(t=>t.dataset.id);
    // only a complete permutation of the pages that existed when the drag began is accepted
    const same = before.length===after.length && before.length===S.pages.length && after.every(id=>before.includes(id)) && S.pages.every((p,k)=>p.id===before[k]);
    if (!same){ buildGrid(); return; }
    if (after.every((id,k)=>id===before[k])) return;
    const byId=new Map(S.pages.map(p=>[p.id,p]));
    await gridChange(()=>{ S.pages=after.map(id=>byId.get(id)); });
  }
  g.addEventListener('pointerup', e=>{
    if (!gp || e.pointerId!==gp.id) return;
    if (gp.dragging) drop(); else { const c=gp.card, moved=Math.hypot(e.clientX-gp.x0, e.clientY-gp.y0)>10; clearTimeout(gp.timer); gp=null; if (!moved && !e.target.closest('button')) tapTile(c); }
  });
  const abort = e => { if (gp && e.pointerId===gp.id) cancelGridDrag(); };
  g.addEventListener('pointercancel', abort);
  g.addEventListener('lostpointercapture', e => { if (gp?.dragging && e.pointerId===gp.id) abort(e); });
  window.addEventListener('blur', ()=>cancelGridDrag());
}
async function thumb(id,c){
  const p=S.pages[idxOf(id)]; if(!p || !c) return; const pg=await getPage(p), R=(pg.rotate+p.rot)%360, v1=pg.getViewport({scale:1,rotation:R});
  const vp=pg.getViewport({scale: 260/Math.max(v1.width,v1.height), rotation:R});
  c.width=vp.width; c.height=vp.height; const ctx=c.getContext('2d'); ctx.fillStyle='#fff'; ctx.fillRect(0,0,c.width,c.height);
  await pg.render({canvasContext:ctx, viewport:vp, annotationMode:pdfjsLib.AnnotationMode.ENABLE_STORAGE}).promise.catch(()=>{});
  const v={vp,R}; p.ann.forEach(a=>drawAnn(ctx,v,a));
}
async function pageOp(id,a){
  const i=typeof id==='number' ? id : idxOf(id); if (opBusy || op || gridDragging() || i<0) return; const P=S.pages;
  if (a==='d' && P.length===1) return toast('The document needs at least one page');
  opBusy=true; clearTransient(); snap();
  if (a==='o') P[i].rot=(P[i].rot+90)%360;
  if (a==='d') P.splice(i,1);
  try { await build(); searchChanged(); } finally { opBusy=false; }
}
async function bulk(a){
  if (opBusy || op || !S.gsel.size) return;
  if (a==='d' && S.gsel.size>=S.pages.length) return toast('You cannot delete every page');
  opBusy=true; clearTransient(); snap();
  if (a==='o') S.pages.forEach(p=>{ if (S.gsel.has(p.id)) p.rot=(p.rot+90)%360; });
  if (a==='d') S.pages = S.pages.filter(p=>!S.gsel.has(p.id));
  S.gsel=new Set(); S.gmode=false; document.body.classList.remove('gsel');
  try { await build(); searchChanged(); } finally { opBusy=false; }
}
function ranges(idx){ const out=[]; let s=idx[0], p=idx[0]; for (const k of idx.slice(1).concat([null])){ if (k===p+1){ p=k; continue; } out.push(s===p?`${s+1}`:`${s+1}-${p+1}`); s=p=k; } return out.join('_'); }
async function extractSel(how){
  const P=S.pages.filter(p=>S.gsel.has(p.id)); if (!P.length) return;
  const idx=P.map(p=>S.pages.indexOf(p));
  await deliver(P, S.name.replace(/\.pdf$/i,'')+`-pages-${ranges(idx)}.pdf`, how, true);
}

// ---------- export ----------
// Redaction: every page is rebuilt from pixels into a brand-new file, covered areas painted before
// encoding. Nothing from the original PDF (shared images, fonts, metadata, attachments, OCR) is copied.
async function rasterPage(out, p){
  const pg=await getPage(p), R=pg.rotate%360, v1=pg.getViewport({scale:1, rotation:R});
  const sc=Math.min(REDACT_DPI/72, Math.sqrt(REDACT_PX/(v1.width*v1.height))), vp=pg.getViewport({scale:sc, rotation:R});
  const c=document.createElement('canvas'); c.width=Math.round(vp.width); c.height=Math.round(vp.height);
  let jpg;
  try {
    const ctx=c.getContext('2d'); ctx.fillStyle='#fff'; ctx.fillRect(0,0,c.width,c.height);
    await pg.render({canvasContext:ctx, viewport:vp, annotationMode:pdfjsLib.AnnotationMode.ENABLE_STORAGE}).promise;
    const v={vp,R}; p.ann.forEach(a=>drawAnn(ctx,v,a,true));   // same stacking order as on screen
    jpg=await canvasBytes(c,'image/jpeg',.92);
  } finally { c.width=c.height=0; }
  const img=await out.embedJpg(jpg), page=out.addPage([v1.width, v1.height]);
  page.drawImage(img,{x:0,y:0,width:v1.width,height:v1.height});
  if (p.rot) page.setRotation(degrees(p.rot));
}
// Everything else is built by export-worker.js, off the main thread
let xw=null, xwN=0; const xwWait=new Map();
function exportWorker(){
  if (!xw){
    xw=new Worker(new URL('export-worker.js', import.meta.url));
    xw.onmessage=e=>{ const w=xwWait.get(e.data.id); if (!w) return; xwWait.delete(e.data.id); e.data.error ? w.rej(Object.assign(new Error(e.data.error.message), e.data.error)) : w.res(e.data); };
    xw.onerror=()=>{ xwWait.forEach(w=>w.rej(new Error('worker'))); xwWait.clear(); xw?.terminate(); xw=null; };
  }
  return xw;
}
const runExport = job => new Promise((res,rej)=>{ const id=++xwN; xwWait.set(id,{res,rej}); try { exportWorker().postMessage({id, job}); } catch(e){ xwWait.delete(id); rej(e); } });
const ocrFor = p => { const o=S.ocr.get(pkey(p)); return o && !o.native && o.lines.length ? o.lines : null; };
const hasWo = p => p.ann.some(a=>a.t==='wo');
async function exportPdf(P, redact, extra={}){
  if ((redact && P.some(hasWo)) || extra.raster){
    // Erasing for real rebuilds EVERY page as an image in a brand-new file: nothing (shared images, fonts,
    // resources, metadata, structure, links) is copied from the original, so nothing hidden can survive.
    // (1.4 tried erasing only the covered pages; review Q-01 showed shared resources could carry covered
    // content into the kept pages, so the whole-document contract is back until a proven selective method exists.)
    await preloadForms(P);   // every copy of every field shows its current value in the pixels
    const out=await PDFDocument.create();
    for (const [k,p] of P.entries()){ busy(true, `Removing for good… page ${k+1} of ${P.length}`); await rasterPage(out,p); }
    // a redacted file starts clean: no metadata from the original, only what the user typed in Metadados
    const inf=out.getInfoDict(); for (const [key] of [...inf.entries()]) inf.delete(key);
    PDFTools.applyMeta(out, null, {touch:true, producer:'PDF Dudu'});
    busy(true); return {bytes: await out.save(), stats:{dropped:0, metaDropped:!!S.meta, rasterPages:P.length}};
  }
  const untouched = S.srcs.length===1 && P.length===S.srcs[0].doc.numPages && P.every((p,i)=>p.src===0 && p.idx===i);
  if (untouched && !S.form.size && !S.meta && !P.some(ocrFor) && P.every(p=>!p.rot && !p.ann.length)) return {bytes:S.srcs[0].bytes, stats:{dropped:0}};
  const imgs={}; for (const p of P) for (const a of p.ann) if (a.t==='img' && S.imgs.has(a.id)){ const im=S.imgs.get(a.id); imgs[a.id]={bytes:im.bytes, type:im.type}; }
  return runExport({srcs:S.srcs.map(x=>x.bytes), pages:P.map(p=>({src:p.src, idx:p.idx, rot:p.rot, ann:p.ann, ocr:ocrFor(p)})), form:[...S.form], imgs, inPlace:untouched, meta:S.meta});
}
// ---------- independent check of a PDF before it leaves the app ----------
// The file is written by pdf-lib and read back by PDF.js, page by page, against what the operation was meant to
// produce. Checked on every page: it opens, page count, rotation, visible area, UserUnit. Text (as word sequences):
// every page up to 120, all pages for confidential operations, a labelled sample of untouched pages above that.
// Typed text and form values must be in the output; erased pages must have no text; cleaning must keep the page text
// exactly. Pictures: pages that should look the same are rendered small from both files and compared tile by tile
// (rebuilt pages without edits, cleaned copies, and erased pages against the expected covered picture, with covered
// areas checked to be opaque). Rebuilt files are also checked for unused, orphan or missing internal objects.
// Not proven: exact colours/fine detail (the pictures are small), objects PDF.js never reads, or anything on pages
// outside a labelled sample. 'block' problems stop the operation; 'warn' (a text difference on an ordinary save)
// can be overridden by the user and is recorded.
const toks = s => s.normalize('NFKC').split(/\s+/).filter(Boolean);
const textOf = async pg => toks((await pg.getTextContent()).items.map(t=>t.str??'').join(' '));
const srcTok = new Map();   // source page tokens, per document generation (the source never changes)
const srcWords = async p => { const k=epoch+':'+pkey(p); if (!srcTok.has(k)) srcTok.set(k, getPage(p).then(textOf)); return srcTok.get(k); };
const isSubseq = (a, b) => { let j=0; for (const t of b){ if (j<a.length && a[j]===t) j++; } return j===a.length; };
// G-07: every typed word must appear as many times as in the original page plus the times it was typed
const hasAdded = (src, added, out) => { const c=(a)=>{ const m=new Map(); for (const t of a) m.set(t,(m.get(t)||0)+1); return m; }; const ms=c(src), ma=c(added), mo=c(out);
  return [...ma].every(([t,n])=>(mo.get(t)||0) >= (ms.get(t)||0)+n); };
const hasAll = (need, tb) => { const m=new Map(); for (const t of tb) m.set(t,(m.get(t)||0)+1); return need.every(t=>{ const c=m.get(t)||0; if (!c) return false; m.set(t,c-1); return true; }); };
function samplePages(n, max){ if (n<=max) return [...Array(n).keys()]; const q=Math.max(1, Math.floor(max/6)), s=new Set();
  for (let i=0;i<q;i++){ s.add(i); s.add(n-1-i); } for (let k=0; s.size<max && k<=max; k++) s.add(Math.round(k*(n-1)/max)); return [...s].sort((a,b)=>a-b); }
const sameBox = (a, b) => a.length===b.length && a.every((v,i)=>Math.abs(v-b[i])<=0.5);
const THUMB_W = 160, TILE = 16, TILE_MAX = 28, MARK_W = 320;   // drawn edits are checked at twice the width (thin strokes)          // a visible change in any 16-px tile of a 160-px-wide picture blocks
async function vthumb(pg, rotation, mode, paint, W=THUMB_W){
  const v1=pg.getViewport({scale:1, rotation}), vp=pg.getViewport({scale:W/v1.width, rotation});
  const c=document.createElement('canvas'); c.width=W; c.height=Math.max(1, Math.round(vp.height)); const x=c.getContext('2d', {willReadFrequently:true});
  try { x.fillStyle='#fff'; x.fillRect(0,0,c.width,c.height); await pg.render({canvasContext:x, viewport:vp, annotationMode:mode}).promise; paint?.(x, vp);
    return {d:x.getImageData(0,0,c.width,c.height).data, W:c.width, H:c.height, vp}; } finally { c.width=c.height=0; } }
function worstTile(a, b){ if (a.W!==b.W || Math.abs(a.H-b.H)>1) return 255; const W=a.W, H=Math.min(a.H,b.H); let worst=0;
  for (let ty=0; ty<H; ty+=TILE) for (let tx=0; tx<W; tx+=TILE){ let s=0, k=0;
    for (let y=ty; y<Math.min(H,ty+TILE); y++) for (let x=tx; x<Math.min(W,tx+TILE); x++){ const o=(y*W+x)*4; s+=Math.abs(a.d[o]-b.d[o])+Math.abs(a.d[o+1]-b.d[o+1])+Math.abs(a.d[o+2]-b.d[o+2]); k+=3; }
    worst=Math.max(worst, s/k); } return worst; }
// expected: [{rot, view|size, userUnit, text, words?, added?, fields?, visual?:{pg, rotation, mode, paint, outRotation, opaque?}}]
// ctx: {strict, rebuilt, fields?: [{name, on|value}], label}
async function verifyAgainst(bytes, expected, ctx){
  const t0=performance.now(); let d, task;
  const run = async () => {
    const problems=[], add=(sev,msg)=>problems.push({sev,msg}); let textChecked=0, visualChecked=0, sampled=false, graph=null;
    const phase={}, mark=k=>{ const t=performance.now(); return ()=>phase[k]=Math.round(performance.now()-t); };   // time per phase, for tuning
    let done=mark('open');
    try { task = pdfjsLib.getDocument({data: bytes.slice(), isEvalSupported:false}); d = await task.promise; }
    catch(e){ return {problems:[{sev:'block', msg:'the generated file does not open ('+(e?.message||e)+')'}]}; }
    done(); done=mark('structure');
    const n=Math.min(d.numPages, expected.length);
    if (d.numPages !== expected.length) add('block', `has ${d.numPages} pages instead of ${expected.length}`);
    const pages = new Map(); const out = i => { if (!pages.has(i)) pages.set(i, d.getPage(i+1)); return pages.get(i); };
    for (let i=0;i<n;i++){ const e=expected[i], b=await out(i);
      if (b.rotate !== e.rot) add('block', `page ${i+1}: rotated ${b.rotate}° instead of ${e.rot}°`);
      if (e.view && !sameBox(b.view, e.view)) add('block', `page ${i+1}: visible area [${b.view.map(Math.round)}] instead of [${e.view.map(Math.round)}]`);
      if (e.size){ const v=b.getViewport({scale:1}); if (Math.abs(v.width-e.size[0])>1 || Math.abs(v.height-e.size[1])>1) add('block', `page ${i+1}: ${Math.round(v.width)}×${Math.round(v.height)} pt instead of ${Math.round(e.size[0])}×${Math.round(e.size[1])}`); }
      if ((b.userUnit||1) !== (e.userUnit||1)) add('block', `page ${i+1}: different UserUnit`);
      if (problems.length>=8) break; }
    done(); done=mark('text');
    // text: every page for strict operations and edited pages; otherwise all up to 120, then a labelled sample of untouched pages
    const want = new Set(ctx.strict || n<=120 ? [...Array(n).keys()] : [...samplePages(n, 120), ...expected.map((e,i)=>e.text!=='equal' ? i : -1).filter(i=>i>=0 && i<n)]);
    sampled = want.size < n; const idx=[...want].sort((a,b)=>a-b);
    for (let k=0; k<idx.length && problems.length<8; k+=4){   // four pages at a time
      await Promise.all(idx.slice(k,k+4).map(async i => { const e=expected[i]; if (e.text==='skip') return;
        const tb = await textOf(await out(i)); textChecked++;
        if (e.text==='empty'){ if (tb.length) add('block', `page ${i+1}: should be image only, but has text`); return; }
        const ta = e.words || await e.wordsP, sev = ctx.strict ? 'block' : 'warn';
        if (e.text==='equal' && (ta.length!==tb.length || ta.some((w,j)=>w!==tb[j]))) add(sev, `page ${i+1}: the text is not the same as the original`);
        else if ((e.text==='subseq' || e.text==='ocr') && !isSubseq(ta, tb)) add(sev, `page ${i+1}: text that should be there is missing`);
        if (e.added?.length && !hasAdded(ta, e.added, tb)) add(sev, `page ${i+1}: the text you typed is not in the file`); })); }
    done(); done=mark('fields');
    // form values that stay as fields (file edited in place): read back by name
    if (ctx.fields?.length){ let fo={}; try { fo = await d.getFieldObjects() || {}; } catch {}
      for (const f of ctx.fields){ const got = (fo[f.name]||[]).filter(x=>x.type!=='button' || x.value!=null);
        const ok = 'on' in f ? got.some(x=>(x.value && x.value!=='Off')===f.on) : got.some(x=>String(x.value??'')===String(f.value));
        if (!ok) add(ctx.strict ? 'block' : 'warn', `field "${f.name}": the saved value is not what you typed`); } }
    done(); done=mark('visual');
    const vis = expected.map((e,i)=>e.visual && i<n ? i : -1).filter(i=>i>=0), vidx = ctx.strict || vis.length<=60 ? vis : samplePages(vis.length, 60).map(k=>vis[k]);
    for (let k=0; k<vidx.length && problems.length<8; k+=4){
      await Promise.all(vidx.slice(k,k+4).map(async i => { const e=expected[i].visual;
        const a = await vthumb(e.pg, e.rotation, e.mode, e.paint), b = await vthumb(await out(i), e.outRotation ?? (await out(i)).rotate, pdfjsLib.AnnotationMode.DISABLE);
        visualChecked++; const w = worstTile(a, b);
        if (w > TILE_MAX) add('block', `page ${i+1}: looks visibly different from what it should (difference ${Math.round(w)})`);
        for (const r of e.opaque||[]){ const [x0,y0,x1,y1]=r.map(v=>Math.round(v*b.W/THUMB_W)); let s=0, c=0;
          for (let y=Math.max(0,y0+1); y<Math.min(b.H,y1-1); y++) for (let x=Math.max(0,x0+1); x<Math.min(b.W,x1-1); x++){ const o=(y*b.W+x)*4; s+=b.d[o]+b.d[o+1]+b.d[o+2]; c+=3; }
          if (c && s/c < 235) add('block', `page ${i+1}: a redacted area is not fully covered`); } })); }
    done(); done=mark('marks');
    // G-06: a drawn edit must be in the saved page. Render the original page, the original with the edits painted, and the
    // saved page, all in the original orientation; where the edits change the picture, the saved page must change too.
    const midx = expected.map((e,i)=>e.marks && i<n ? i : -1).filter(i=>i>=0);
    for (let k=0; k<midx.length && problems.length<8; k+=2){
      await Promise.all(midx.slice(k,k+2).map(async i => { const m=expected[i].marks, A=pdfjsLib.AnnotationMode.ENABLE;
        const a0=await vthumb(m.pg, m.R, A, null, MARK_W), a1=await vthumb(m.pg, m.R, A, m.paint, MARK_W), b=await vthumb(await out(i), m.R, A, null, MARK_W);
        if (a0.W!==b.W || Math.abs(a0.H-b.H)>1) return;   // size problems are reported by the structure check
        const H=Math.min(a0.H, a1.H, b.H); let k2=0, dexp=0, dact=0;
        for (let o=0; o<a0.W*H*4; o+=4){ const e=Math.abs(a1.d[o]-a0.d[o])+Math.abs(a1.d[o+1]-a0.d[o+1])+Math.abs(a1.d[o+2]-a0.d[o+2]);
          if (e < 30) continue; k2++; dexp+=e; dact+=Math.abs(b.d[o]-a0.d[o])+Math.abs(b.d[o+1]-a0.d[o+1])+Math.abs(b.d[o+2]-a0.d[o+2]); }
        visualChecked++;
        if (k2 >= 4 && dact < 0.4*dexp) add(ctx.strict ? 'block' : 'warn', `page ${i+1}: something you drew or added (pen, highlight, image or cover) is missing from the file`); })); }
    done(); done=mark('graph');
    // a rebuilt file must have a complete, closed structure: anything else blocks, with no override (R-01)
    if (ctx.rebuilt){ try { graph = (await runTool('graph', bytes, {})).graph;
        if (graph.orphanPages) add('block', `${graph.orphanPages} page(s) hidden outside the page tree`);
        if (graph.unreachable) add('block', `${graph.unreachable} unused object(s) inside the file`);
        if (graph.dangling) add('block', `${graph.dangling} internal reference(s) to objects that do not exist`); }
      catch(e){ add('block', 'could not check the internal structure ('+(e?.message||e)+')'); } }
    done();
    return {problems, textChecked, visualChecked, sampled, graph, phase};
  };
  let r;
  try { r = await Promise.race([run(), new Promise((_,rej)=>setTimeout(()=>rej(new Error('timeout')), 180000))]); }
  catch(e){ r = {problems:[{sev:'block', msg:'the check did not finish ('+(e?.message||e)+')'}]}; }
  finally { if (d) await d.destroy().catch(()=>{}); else task?.destroy?.(); }
  const res={ok:!r.problems.length, blocked:r.problems.some(p=>p.sev==='block'), problems:r.problems, pages:expected.length, textChecked:r.textChecked||0, visualChecked:r.visualChecked||0, sampled:!!r.sampled, graph:r.graph||null, phase:r.phase||null, ms:Math.round(performance.now()-t0)};
  if (window.__dudu) window.__dudu.lastVerify=res; return res;
}
// What a save/share/print of the editor's pages must look like
async function expectedFor(P, redact, rebuilt){
  const D=pdfjsLib.AnnotationMode;
  return Promise.all(P.map(async p => { const pg=await getPage(p), rot=(pg.rotate+p.rot)%360, R=pg.rotate%360;
    if (redact){ const v=pg.getViewport({scale:1, rotation:rot}), v0=pg.getViewport({scale:1, rotation:R});
      // the expected picture: the page as shown, with every annotation (covers included) painted on top, unrotated by the user
      const covers = p.ann.filter(a=>a.t==='wo');
      return {rot:p.rot%360, size:[v.width, v.height], text:'empty',
        visual:{pg, rotation:R, mode:D.ENABLE_STORAGE, outRotation:0, paint:(x, vp)=>{ const vv={vp,R}; p.ann.forEach(a=>drawAnn(x,vv,a,true)); },
          opaque: covers.map(a=>{ const vp=pg.getViewport({scale:THUMB_W/v0.width, rotation:R}); const [x0,y0]=vp.convertToViewportPoint(a.x,a.y), [x1,y1]=vp.convertToViewportPoint(a.x+a.w,a.y+a.h); return [Math.min(x0,x1), Math.min(y0,y1), Math.max(x0,x1), Math.max(y0,y1)]; })}}; }
    const o=S.ocr.get(pkey(p)); if (o && !o.native) return {rot, view:pg.view, userUnit:pg.userUnit, text:'ocr', words:toks(o.lines.map(l=>l.t).join(' '))};
    const widgets = await getWidgets(p), typed = p.ann.filter(a=>a.t==='tx').flatMap(a=>toks(a.txt));
    // values of fields on this page: in a rebuilt file they become page text; in-place they stay fields (checked by name)
    const vals = rebuilt ? widgets.flatMap(w=>{ const v=S.form.get(p.src+'|'+w.fieldName); return typeof v==='string' && w.fieldType==='Tx' ? toks(v) : []; }) : [];
    const untouched = !p.ann.length && !widgets.length;
    const drawn = p.ann.filter(a=>a.t!=='tx'), R0=pg.rotate%360;   // pen, highlight, image, hide-only cover: checked by picture (G-06); typed text by words
    return {rot, view:pg.view, userUnit:pg.userUnit, wordsP:srcWords(p), text: typed.length || widgets.length ? 'subseq' : 'equal', added:[...typed, ...vals],
      visual: rebuilt && untouched ? {pg, rotation:rot, mode:D.DISABLE} : null,
      marks: drawn.length ? {pg, R:R0, paint:(x, vp)=>{ const vv={vp, R:R0}; drawn.forEach(a=>drawAnn(x,vv,a,true)); }} : null}; }));
}
// Two files of the same document (inspector: original → optimised or cleaned copy). The source stays open until close().
async function expectedFromFile(srcBytes, policy, visual){
  const d=await pdfjsLib.getDocument({data:srcBytes.slice(), isEvalSupported:false}).promise, out=[];
  for (let i=1;i<=d.numPages;i++){ const pg=await d.getPage(i);
    out.push({rot:pg.rotate, view:pg.view, userUnit:pg.userUnit, words: await textOf(pg), text:policy, visual: visual ? {pg, rotation:pg.rotate, mode:pdfjsLib.AnnotationMode.DISABLE} : null}); }
  return {pages:out, close:()=>d.destroy().catch(()=>{})};
}
const fieldsFor = P => { if (!S.form.size) return []; const out=[];
  for (const [k, v] of S.form){ const [si, ...rest]=k.split('|'); if (+si!==0) continue; const name=rest.join('|');
    if (typeof v==='string' && v!=='Off' && v!=='Yes') out.push({name, value:v}); else out.push({name, on: !(v==null || v==='' || v==='Off' || (Array.isArray(v) && !v.length))}); }
  return out; };
const verifyOut = async (bytes, P, redact, rebuilt) => verifyAgainst(bytes, await expectedFor(P, redact, rebuilt), {strict:!!redact, rebuilt: redact || rebuilt, fields: !redact && !rebuilt ? fieldsFor(P) : null});
async function verifiedOrAsk(r, what){
  if (r.ok) return true; console.warn('verify', r);
  const msg = r.problems.map(p=>p.msg).join('; ');
  if (r.blocked) { await info('The file check failed', `I read ${what} with a second engine and it does not match what it should be: ${msg}. Nothing was saved; the original was not changed.`); return false; }
  return (await ask('The check found differences', `I read ${what} with a second engine: ${msg}.`+(r.sampled ? ' (Large document: the text was checked on a sample of pages.)' : ''),
    [['Do not save','',true],['Save anyway','Only if you are sure: the text may not be the same',false]])) === 1;
}
// Every output gets a revision record: which document state it came from, which operation, its SHA-256 and the check
const REVS=[]; let revN=0;
async function revision(op, bytes, from, check){
  const sha = hexOf(await crypto.subtle.digest('SHA-256', bytes));
  const r = {id:'r'+(++revN), op, sha256:sha, bytes:bytes.length, epoch:from.epoch, rev:from.rev, verified:check ? (check.ok ? 'ok' : check.blocked ? 'blocked' : 'overridden') : 'n/a', sampled:!!check?.sampled, at:Date.now()};
  REVS.push(r); if (REVS.length>50) REVS.shift(); return r;
}
// Shared by Guardar, Partilhar, Imprimir and Extrair
function deliver(P, fn, how, partial){ return exclusive(how, async cur => {
  if (how==='save' && !dl){ try { dl = await window.claude?.use?.('downloads') ?? null; } catch { dl = null; } }
  if (how==='save' && !dl) return info('Saving is not available here', 'Open this page in the browser (Chrome) to save the PDF.');
  let redact=false;
  if (P.some(p=>p.ann.some(a=>a.t==='wo'))){
    const k=await ask('What to do with the redacted areas?', '', [
      ['Remove for good','Recommended for personal data. The PDF is rebuilt as images: whatever is under the redacted areas no longer exists in the file, but the text can no longer be searched or copied. Only the areas you redacted: if the same data appears elsewhere, it stays there.',true],
      ['Only hide from view','Lighter, but the text underneath (and the OCR text) stays in the file and can be copied or recovered.',false]]);
    if (k<0) return; redact = k===0;
  }
  if (how!=='print' && !isUntouchedP(P) && (await Promise.all(S.srcs.map(x=>x.signedP||false))).some(Boolean)){
    if ((await ask('Digitally signed PDF', 'This changed file no longer has a valid signature: the signature only covers the original document.', [['Continue anyway','',false]]))!==0) return; }
  $('bSave').disabled=true; busy(true);
  const rev=S.rev;
  try {
    let out;
    try { out = await exportPdf(P, redact); }
    catch(e){ console.error(e);
      if (e?.message==='formerr') return info('Could not save the form', 'These fields did not accept their value, so nothing was saved: '+e.fields.slice(0,8).join(', ')+'.');
      if (e?.message==='formchars') return info('Unsupported characters in a field', 'Remove these characters from the form fields: '+e.chars.join(' '));
      if (e?.message==='prunefail' || e?.message==='graphfail'){
        // R-01/R-02: the rebuilt file can't be proven clean. Never written as is; an images-only copy is offered.
        const k=await ask('I cannot vouch for this file', e.message==='prunefail'
            ? 'I cannot prove that the pages you removed are not left hidden inside the new file (there is content I cannot read).'
            : 'This PDF has internal references to objects that do not exist; I will not rebuild it like this.',
          [['Save as images','Each page becomes an image: nothing hidden gets through, but the text can no longer be searched.',false]]);
        if (k!==0) return;
        try { out = await exportPdf(P, true, {raster:true}); redact = true; }
        catch(e2){ console.error(e2); return info('Could not create the PDF', 'The original was not changed.'); } }
      else
      return info('Could not create the PDF', /encrypt/i.test(e?.message||e?.name||'') ? 'This PDF is encrypted: I can show it, but not save changes.' : 'Something in this file prevented saving. The original was not changed.'); }
    busy(true, 'Checking the file…');
    const rebuilt = !(S.srcs.length===1 && P.length===S.srcs[0].doc.numPages && P.every((p,i)=>p.src===0 && p.idx===i));
    const check = await verifyOut(out.bytes, P, redact, rebuilt && !redact); busy(false);
    if (!(await verifiedOrAsk(check, 'the generated file'))) return;
    if (cur.epoch!==epoch || S.rev!==rev) return info('The document changed', 'The document changed while the file was being prepared. Nothing was saved: try again.');
    await revision(how, out.bytes, {epoch:cur.epoch, rev}, check);
    const note = out.stats?.dropped ? ` (${out.stats.dropped} OCR characters do not fit in the text layer)` : '';
    await saveDraft(true);   // checkpoint before handing over to another app
    if (how==='share' || how==='print'){   // sharing doesn't count as saved
      try { await handOver(how, fn, out.bytes, P.length); if (how==='share' && note) toast('Done'+note); }
      catch(e){ console.error(e);   // after commit the chooser or print job may already be open: say so, never retry by ourselves (S-02)
        if (e?.code==='unknown') info(how==='share' ? 'Not sure the share opened' : 'Not sure printing started', SYS+' received the file but did not confirm the rest. The '+(how==='share' ? 'share sheet' : 'print job')+' may already be open: check before trying again. I did not repeat anything.');
        else info(how==='share' ? 'Could not share' : 'Could not print', 'The file did not reach '+SYS+' intact, so it was not used. You can try again.'); }
      return; }
    try {
      const sv = await dl.save({filename:fn, data:new Blob([out.bytes])});
      if (sv?.unverified){   // written, but the destination can't be read back: the draft stays until a checked save (R-05)
        return info('Saved, but not confirmed', `"${fn}" was written, but the chosen location does not let me read it back to confirm. I am keeping the draft and the unsaved changes; if you need certainty, also save it somewhere else (for example, the Downloads folder).`); }
      if (!partial && cur.epoch===epoch){ S.savedRev=rev; if (S.rev===rev) clearDraft(); }   // only the document that was saved, checked at the destination
      toast('Saved: '+fn+note);
    } catch(e){
      if (e?.code==='declined') return;
      if (e?.code==='host_unavailable') return info('This app cannot save files', 'The Claude app on this phone cannot save files. Open this link in Chrome and tap Save.');
      if (e?.code==='rate_limited') return toast('A request is already open. Try again shortly.');
      if (e?.code==='mismatch') return info('The saved file is different', 'I read the file at the destination and it is not what the app wrote. Save again, preferably somewhere else. The draft is still kept.');
      if (e?.code==='exists') return info('Not saved over an existing file', 'The chosen file already exists. To avoid damaging it, I wrote nothing: save under another name.');
      if (e?.code==='unprovable') return info('Not saved', `The chosen location does not let me confirm that "${fn}" is empty, so I wrote nothing (I could damage a file that was already there). The draft is still kept: save somewhere else, for example the phone's Downloads folder.`);
      if (e?.code==='locked') return info('Not saved', `Windows would not let me write "${fn}" there: the file may be open in another program, read-only, or in a protected folder. Nothing was changed. Close it in the other program, or save under another name or folder. The draft is still kept.`);
      if (e?.code==='partial') return info('Saving failed halfway', 'The file at the destination may be incomplete (I did not delete it, because it might not be ours). The draft is still kept: save again.');
      if (e?.code==='unknown') return info('Not sure it saved', SYS+' accepted the file, but I did not get confirmation that it finished. Check the destination; the document stays marked as unsaved and the draft is kept.');
      info('Could not save', 'The file was not saved. The original was not changed.');
    }
  } finally { $('bSave').disabled=false; }
}); }
const outName = () => S.fresh ? S.name : S.name.replace(/\.pdf$/i,'') + '-edited.pdf';
$('bSave').onclick = () => deliver(S.pages, outName(), 'save');
$('bShare').onclick = () => deliver(S.pages, outName(), 'share');

// ---------- scanner: photo → corners → perspective fix → filter → PDF page ----------
const SC = {pages:[], src:null, q:null, filter:'doc', drag:-1, fit:null};
// On Android with Google Play services, the system document scanner is used (auto capture, edge
// detection, filters, all on the phone). Elsewhere, or if it isn't available, the built-in one.
// The lock stays on while Google's scanner is open; it ends with a result, a cancel or an error.
let scanEnd=null;
function scanOpen(){
  if (!AB?.scanNative){ SC.pages=[]; $('fScan').click(); return; }
  return exclusive('scan', async () => {
    await saveDraft(true);   // checkpoint: Android may close this app while the scanner is open
    busy(true, 'Opening the scanner…');
    await new Promise(res => { scanEnd=res; try { AB.scanNative(); } catch { res(); __scanDone('unavailable'); } });
  });
}
window.__scanDone = status => {   // cancelled | unavailable | error
  const end=scanEnd; scanEnd=null; busy(false); end?.();
  if (status==='unavailable'){ toast('Google scanner unavailable: using the app\'s own'); SC.pages=[]; setTimeout(()=>$('fScan').click(), 100); }
  else if (status==='error') info('The scanner failed','Try again. If it happens again, use Scan in the bottom bar and then "Whole photo".');
};
window.__scanFallback = () => __scanDone('unavailable');
// The scanned PDF waits in the app's private cache; it is fetched once, then imported
window.__scanResultUrl = async (url, n) => {
  busy(true, 'Importing the scan…');
  try { const r=await fetch(url); if (!r.ok) throw new Error('fetch'); await openScanned(new Uint8Array(await r.arrayBuffer()), n||1); }
  catch(e){ console.error(e); info('Could not open the scan','Try again.'); }
  finally { const end=scanEnd; scanEnd=null; busy(false); end?.(); }
};
window.__scanResult = async (b64, n) => { try { await openScanned(unb64(b64), n||1); } finally { const end=scanEnd; scanEnd=null; end?.(); } };
async function scanLoad(file){
  busy(true, 'Preparing the photo…');
  try { SC.src = await loadImage(file, 2400); } catch(e){ busy(false); return info('Could not read the photo','Try again.'); }
  busy(false);
  const w=SC.src.width, h=SC.src.height, m=.04; SC.q=[[w*m,h*m],[w*(1-m),h*m],[w*(1-m),h*(1-m)],[w*m,h*(1-m)]];
  $('scTitle').textContent=`Page ${SC.pages.length+1}`; $('scan').classList.add('show'); requestAnimationFrame(scanDraw);
}
function scanDraw(){
  const st=$('scStage'), cv=$('scCv'), r=dpr(), W=st.clientWidth, H=st.clientHeight; if (!SC.src || !W) return;
  cv.width=W*r; cv.height=H*r; const ctx=cv.getContext('2d'); ctx.setTransform(r,0,0,r,0,0); ctx.clearRect(0,0,W,H);
  const s=Math.min((W-40)/SC.src.width,(H-40)/SC.src.height), ox=(W-SC.src.width*s)/2, oy=(H-SC.src.height*s)/2; SC.fit={s,ox,oy};
  ctx.drawImage(SC.src,ox,oy,SC.src.width*s,SC.src.height*s);
  const P=SC.q.map(([x,y])=>[ox+x*s,oy+y*s]);
  ctx.fillStyle='rgba(0,0,0,.45)'; ctx.beginPath(); ctx.rect(0,0,W,H); ctx.moveTo(...P[0]); [P[3],P[2],P[1]].forEach(p=>ctx.lineTo(...p)); ctx.closePath(); ctx.fill('evenodd');
  ctx.strokeStyle='#ff3d8b'; ctx.lineWidth=2; ctx.beginPath(); P.forEach((p,k)=>k?ctx.lineTo(...p):ctx.moveTo(...p)); ctx.closePath(); ctx.stroke();
  P.forEach(p=>{ ctx.beginPath(); ctx.arc(p[0],p[1],13,0,7); ctx.fillStyle='#ff3d8b'; ctx.fill(); ctx.lineWidth=3; ctx.strokeStyle='#fff'; ctx.stroke(); });
}
{
  const cv=$('scCv'), pt=e=>{ const b=cv.getBoundingClientRect(); return [e.clientX-b.left, e.clientY-b.top]; };
  cv.addEventListener('pointerdown', e=>{ if(!SC.fit) return; const [x,y]=pt(e), {s,ox,oy}=SC.fit; let best=-1, bd=48;
    SC.q.forEach(([qx,qy],k)=>{ const d=Math.hypot(ox+qx*s-x, oy+qy*s-y); if (d<bd){ bd=d; best=k; } });
    if (best>=0){ SC.drag=best; cv.setPointerCapture(e.pointerId); } });
  cv.addEventListener('pointermove', e=>{ if (SC.drag<0) return; const [x,y]=pt(e), {s,ox,oy}=SC.fit;
    SC.q[SC.drag]=[clamp((x-ox)/s,0,SC.src.width), clamp((y-oy)/s,0,SC.src.height)]; scanDraw(); });
  const up=()=>{ SC.drag=-1; }; cv.addEventListener('pointerup',up); cv.addEventListener('pointercancel',up);
  new ResizeObserver(()=>{ if ($('scan').classList.contains('show')) scanDraw(); }).observe($('scStage'));
}
document.querySelectorAll('#scFilter button').forEach(b=>b.onclick=()=>{ SC.filter=b.dataset.f; document.querySelectorAll('#scFilter button').forEach(x=>x.classList.toggle('on',x===b)); });
$('scRot').onclick=()=>{ const s=SC.src, c=document.createElement('canvas'); c.width=s.height; c.height=s.width; const x=c.getContext('2d');
  x.translate(c.width,0); x.rotate(Math.PI/2); x.drawImage(s,0,0); const h=s.height; SC.q=SC.q.map(([qx,qy])=>[h-qy,qx]); SC.q=[SC.q[3],SC.q[0],SC.q[1],SC.q[2]]; SC.src=c; scanDraw(); };
$('scFull').onclick=()=>{ const w=SC.src.width, h=SC.src.height; SC.q=[[0,0],[w,0],[w,h],[0,h]]; scanDraw(); };
$('scCancel').onclick=()=>{ $('scan').classList.remove('show'); SC.src=null; if (SC.pages.length) scanFinish(); };
$('fScan').onchange=e=>{ const f=e.target.files[0]; e.target.value=''; if (f) scanLoad(f); else if (SC.pages.length) scanFinish(); };
$('scMore').onclick=async()=>{ if (await scanAdd()) $('fScan').click(); };
$('scDone').onclick=async()=>{ if (await scanAdd()) scanFinish(); };
// A usable sheet outline is convex, not crossed, and not tiny
function quadOk(q, w, h){
  if (w<2 || h<2 || !q.every(([x,y])=>Number.isFinite(x) && Number.isFinite(y) && x>=-1 && y>=-1 && x<=w+1 && y<=h+1)) return false;
  for (let k=0;k<4;k++){ const [ax,ay]=q[k], [bx,by]=q[(k+1)%4]; if (Math.hypot(bx-ax, by-ay) < Math.min(w,h)*.05) return false; }   // no edge collapsed
  let sign=0, area=0;
  for (let k=0;k<4;k++){ const [ax,ay]=q[k], [bx,by]=q[(k+1)%4], [cx,cy]=q[(k+2)%4];
    const cr=(bx-ax)*(cy-by)-(by-ay)*(cx-bx); if (Math.abs(cr)<1e-6) return false;
    const sg=Math.sign(cr); if (sign && sg!==sign) return false; sign=sg; area+=ax*by-bx*ay; }
  return Math.abs(area)/2 > w*h*0.02;
}
// Heckbert square→quad homography, used to map each output pixel back into the photo
function homography(q){
  const [[x0,y0],[x1,y1],[x2,y2],[x3,y3]]=q, dx1=x1-x2, dx2=x3-x2, dx3=x0-x1+x2-x3, dy1=y1-y2, dy2=y3-y2, dy3=y0-y1+y2-y3;
  let g=0,h=0; const den=dx1*dy2-dx2*dy1, size=Math.max(Math.abs(dx1),Math.abs(dx2),Math.abs(dy1),Math.abs(dy2),1);
  if (Math.abs(dx3)>1e-9 || Math.abs(dy3)>1e-9){ if (Math.abs(den) < size*size*1e-6) throw new Error('quad'); g=(dx3*dy2-dx2*dy3)/den; h=(dx1*dy3-dx3*dy1)/den; }
  return [x1-x0+g*x1, x3-x0+h*x3, x0, y1-y0+g*y1, y3-y0+h*y3, y0, g, h];
}
function warp(src, q){
  const d=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
  let W=(d(q[0],q[1])+d(q[3],q[2]))/2, H=(d(q[0],q[3])+d(q[1],q[2]))/2; const k=Math.min(1, 2200/Math.max(W,H)); W=Math.max(10,Math.round(W*k)); H=Math.max(10,Math.round(H*k));
  const sw=src.width, sh=src.height; if (sw<2 || sh<2) throw new Error('quad');
  const sd=src.getContext('2d').getImageData(0,0,sw,sh).data;
  const out=document.createElement('canvas'); out.width=W; out.height=H; const ctx=out.getContext('2d'), od=ctx.createImageData(W,H), o=od.data;
  const [a,b,c,dd,e,f,g,h]=homography(q); if (![a,b,c,dd,e,f,g,h].every(Number.isFinite)) throw new Error('quad');
  for (let y=0;y<H;y++){ const v=(y+.5)/H; for (let x=0;x<W;x++){ const u=(x+.5)/W, z=g*u+h*v+1, X=(a*u+b*v+c)/z-.5, Y=(dd*u+e*v+f)/z-.5;
    const x0=clamp(Math.floor(X),0,sw-2), y0=clamp(Math.floor(Y),0,sh-2), fx=clamp(X-x0,0,1), fy=clamp(Y-y0,0,1), i0=(y0*sw+x0)*4, i1=i0+sw*4, oi=(y*W+x)*4;
    if (!Number.isFinite(X) || !Number.isFinite(Y) || z<=1e-6) throw new Error('quad');
    for (let ch=0;ch<3;ch++){ const t=sd[i0+ch]*(1-fx)+sd[i0+4+ch]*fx, bt=sd[i1+ch]*(1-fx)+sd[i1+4+ch]*fx; o[oi+ch]=t*(1-fy)+bt*fy; } o[oi+3]=255; } }
  ctx.putImageData(od,0,0); return out;
}
function filter(c, mode){
  if (mode==='color') return c;
  const ctx=c.getContext('2d'), W=c.width, H=c.height, id=ctx.getImageData(0,0,W,H), d=id.data, g=new Float32Array(W*H);
  for (let i=0,j=0;j<g.length;i+=4,j++) g[j]=.299*d[i]+.587*d[i+1]+.114*d[i+2];
  if (mode==='gray'){ // contrast stretch from a 256-bin histogram (2nd–98th percentile)
    const hist=new Uint32Array(256); for (let j=0;j<g.length;j++) hist[g[j]|0]++;
    const pct=t=>{ let acc=0; for (let v=0;v<256;v++){ acc+=hist[v]; if (acc>=t*g.length) return v; } return 255; };
    const lo=pct(.02), hi=pct(.98), k = hi-lo<8 ? 1 : 255/(hi-lo), base = hi-lo<8 ? 0 : lo;   // a uniform photo stays as it is
    for (let i=0,j=0;j<g.length;i+=4,j++){ const v=clamp((g[j]-base)*k,0,255); d[i]=d[i+1]=d[i+2]=v; } }
  else { // "documento": divide by the local background (integral image) so shadows vanish and paper turns white
    const I=new Float64Array((W+1)*(H+1)), r=Math.max(8,Math.round(Math.max(W,H)/40));
    for (let y=0;y<H;y++){ let row=0; for (let x=0;x<W;x++){ row+=g[y*W+x]; I[(y+1)*(W+1)+x+1]=I[y*(W+1)+x+1]+row; } }
    for (let y=0;y<H;y++){ const ya=Math.max(0,y-r), yb=Math.min(H,y+r+1); for (let x=0;x<W;x++){ const xa=Math.max(0,x-r), xb=Math.min(W,x+r+1);
      const m=(I[yb*(W+1)+xb]-I[ya*(W+1)+xb]-I[yb*(W+1)+xa]+I[ya*(W+1)+xa])/((yb-ya)*(xb-xa));
      let v=255*g[y*W+x]/Math.max(1,m*1.04); v = v>=235 ? 255 : clamp((v-60)*1.45,0,255); const i=(y*W+x)*4; d[i]=d[i+1]=d[i+2]=v; } } }
  ctx.putImageData(id,0,0); return c;
}
async function scanAdd(){
  if (!SC.src) return false;
  if (!quadOk(SC.q, SC.src.width, SC.src.height)){ info('Invalid corners', 'The corners do not form a sheet (crossed or too close). Adjust them or tap "Whole photo".'); return false; }
  busy(true, 'Straightening the page…');
  await new Promise(r=>setTimeout(r,30));
  let c;
  try { c=filter(warp(SC.src, SC.q), SC.filter); SC.pages.push({bytes:await canvasBytes(c,'image/jpeg',.85), w:c.width, h:c.height}); SC.src=null; return true; }
  catch(e){ console.error(e); info('Could not process the photo','The photo is still here: adjust the corners and try again.'); return false; }   // keep the photo
  finally { if (c){ c.width=c.height=0; } busy(false); }
}
async function scanFinish(){
  $('scan').classList.remove('show'); if (!SC.pages.length) return;
  busy(true, 'Creating the PDF…');
  try {
    const d=await PDFDocument.create();
    // short side = A4 width (595 pt), aspect ratio of the photo kept
    for (const pg of SC.pages){ const img=await d.embedJpg(pg.bytes), sc=595/Math.min(pg.w,pg.h), w=pg.w*sc, h=pg.h*sc;
      d.addPage([w,h]).drawImage(img,{x:0,y:0,width:w,height:h}); }
    const bytes=await d.save(), n=SC.pages.length; SC.pages=[];
    busy(false); await exclusive('scan', () => openScanned(bytes, n));
  } catch(e){ console.error(e); info('Could not create the PDF','Try again.'); }
  busy(false);
}
// A finished scan is never thrown away: no cancel button, and if the current document has unsaved
// changes that shouldn't be discarded, the scan is added at the end instead.
async function openScanned(bytes, n){
  await ready;
  const stamp=new Date().toISOString().slice(0,16).replace('T',' ').replace(':','h');
  let replace=true;
  if (!S.sample){ const k=await ask('Scan ready', `${n} page${n>1?'s':''}.`, [['Open as a new PDF','',true],['Add to the end of this PDF','',false]], {noCancel:true}); replace = k!==1; }
  if (replace && !(await okToReplace())){ replace=false; toast('I added the scan at the end, so you lose nothing'); }
  busy(true);
  try { await addPdf(bytes, `scan ${stamp}.pdf`, replace); if (replace){ S.rev++; S.fresh=true; } toast('Scan ready. Tap Save to keep it.'); }
  catch(e){ console.error(e); info('Could not open the scan', openErr(e)); }
  finally { busy(false); }
}

// ---------- draft: unsaved work survives the app being closed or killed ----------
// Kept only in this app's private storage (no backup), and deleted once saved or discarded.
const DB = (() => { let pr; return () => pr ||= new Promise((res,rej)=>{ const r=indexedDB.open('pdfdudu',1); r.onupgradeneeded=()=>r.result.createObjectStore('kv'); r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error); }); })();
async function kv(mode, fn){ const db=await DB(); return new Promise((res,rej)=>{ const tx=db.transaction('kv',mode), out=fn(tx.objectStore('kv')); tx.oncomplete=()=>res(out?.result); tx.onerror=()=>rej(tx.error); }); }
// All draft writes and deletions run one after another, so a late write can't undo a deletion
let dq=Promise.resolve(), draftRev=-1; const stored=new Set();
let draftWarned=false;
const draftOp = fn => (dq = dq.then(fn).catch(e=>{ console.warn('draft', e); if (!draftWarned && dirty()){ draftWarned=true; toast('Warning: could not save the backup copy (low on space?). Save your work.'); } }));
function saveDraft(force){ return draftOp(async () => {
  if (!dirty() || (!force && S.rev===draftRev)) return; const rev=S.rev;
  try {
    await kv('readwrite', st=>{
      for (const sr of S.srcs) if (!stored.has(sr.id)){ st.put(sr.bytes, 'src:'+sr.id); stored.add(sr.id); }
      for (const [id,im] of S.imgs) if (!stored.has(id)){ st.put({bytes:im.bytes,type:im.type,w:im.w,h:im.h}, 'img:'+id); stored.add(id); }
      return st.put({name:S.name, pages:S.pages, form:[...S.form], ocr:[...S.ocr], meta:S.meta, srcs:S.srcs.map(x=>x.id), srcNames:S.srcs.map(x=>x.name), srcDates:S.srcs.map(x=>x.fileDate??null), imgs:[...S.imgs.keys()], fresh:!!S.fresh, at:Date.now()}, 'state');
    });
    draftRev=rev; draftWarned=false;
  } catch(e){ stored.clear(); throw e; }
}); }
function clearDraft(){ return draftOp(async () => { stored.clear(); draftRev=-1; await kv('readwrite', st=>st.clear()); }); }
setInterval(()=>saveDraft(), 2000);
document.addEventListener('visibilitychange', ()=>{ if (document.hidden) saveDraft(true); });
// The draft stays stored until the recovered document is fully on screen; nothing is deleted on a failure
async function recoverDraft(){
  let st; try { st=await kv('readonly', x=>x.get('state')); } catch { return; }
  if (!st || !st.srcs?.length) return;
  for (;;){
    const k=await ask('Recover your work?', `There are unsaved changes to "${st.name}".`, [['Recover','',true],['Discard','Deletes the draft for good',false]], {noCancel:true});
    if (k!==0){ await clearDraft(); return; }
    busy(true, 'Recovering…');
    const items=[], imgs=[];
    try {
      for (const [j,id] of st.srcs.entries()){ const bytes=await kv('readonly', x=>x.get('src:'+id)); if (!bytes) throw new Error('missing'); items.push({bytes, doc:await loadDoc(bytes), id, name:st.srcNames?.[j] || st.name, fileDate:st.srcDates?.[j] ?? null}); }   // older drafts have no srcNames/srcDates
      for (const id of st.imgs){ const im=await kv('readonly', x=>x.get('img:'+id)); if (!im) throw new Error('missing'); im.bmp=await createImageBitmap(new Blob([im.bytes])); imgs.push([id,im]); }
      const old=keepState(); resetDoc(st.name);
      items.forEach(it=>S.srcs.push({bytes:it.bytes, doc:it.doc, id:it.id, name:it.name, fileDate:it.fileDate, signedP:sigCheck(it.doc)}));
      imgs.forEach(([id,im])=>{ S.imgs.set(id,im); imgN=Math.max(imgN, parseInt(id.slice(2))||0); });
      S.pages=st.pages; S.form=new Map(st.form); S.ocr=new Map(st.ocr||[]); S.meta=st.meta||null; S.fresh=st.fresh; S.rev=1; S.savedRev=0;
      for (const p of S.pages){ if (!p.id) p.id='p'+(++pgN); else pgN=Math.max(pgN, parseInt(p.id.slice(1))||0); }
      try { await build(); } catch(e){ restoreState(old); await build().catch(()=>{}); throw e; }
      old.srcs.forEach(x=>x.doc.destroy().catch(()=>{}));
      [...S.srcs.map(x=>x.id), ...S.imgs.keys()].forEach(id=>stored.add(id));   // already in the database
      syncStorage(); updUndo(); opts(); busy(false); toast('Work recovered. Tap Save whenever you like.'); return;
    } catch(e){
      console.error(e); busy(false);
      if (!S.srcs.some(x=>items.some(it=>it.doc===x.doc))){ items.forEach(it=>it.doc?.destroy().catch(()=>{})); imgs.forEach(([,im])=>im.bmp?.close?.()); }   // nothing half-loaded stays in memory
      const r=await ask('Could not recover', 'The draft is still kept. You can try again (close other apps to free memory) or discard it.', [['Try again','',true],['Discard the draft','',false]], {noCancel:true});
      if (r===1){ await clearDraft(); return; }
    }
  }
}

// ---------- OCR (Android: Google ML Kit text recognition, on the phone) ----------
// Every request ends exactly once: result, error, or a 60 s timeout. One page at a time.
const ocrWait=new Map(); let ocrN=0;
window.__ocrDone=(id, json, err)=>{
  const w=ocrWait.get(id); if (!w) return;
  try { if (json){ const r=JSON.parse(json); if (!Array.isArray(r.lines)) throw new Error('ocr_result'); w.res(r); } else w.rej(new Error(err||'ocr')); }
  catch(e){ w.rej(e); }
};
function ocrImage(jpg){ return new Promise((resolve,reject)=>{
  const id=uid('o'); let timer;
  const finish=(ok,v)=>{ clearTimeout(timer); ocrWait.delete(id); ok ? resolve(v) : reject(v); };
  timer=setTimeout(()=>finish(false, new Error('ocr_timeout')), window.__ocrTimeout || 60000);
  ocrWait.set(id,{res:v=>finish(true,v), rej:e=>finish(false,e)});
  if (AB.ocrBytes) AB.ocrBytes(id, jpg);
  else if (BIN) sendBin('ocr', id, jpg).catch(e=>finish(false,e));
  else try { AB.ocr(id, b64of(jpg)); } catch(e){ finish(false,e); }
}); }
// The page is read as it looks on screen: covered areas are painted first, so OCR can never
// recover text that was hidden with Tapar.
async function ocrPage(p){
  const pg=await getPage(p), R=pg.rotate%360, v1=pg.getViewport({scale:1,rotation:R});
  const sc=Math.min(300/72, Math.sqrt(9e6/(v1.width*v1.height))), vp=pg.getViewport({scale:sc,rotation:R}), v={vp,R};
  const c=document.createElement('canvas'); c.width=Math.round(vp.width); c.height=Math.round(vp.height);
  let jpg;
  try { const ctx=c.getContext('2d'); ctx.fillStyle='#fff'; ctx.fillRect(0,0,c.width,c.height);
    await pg.render({canvasContext:ctx, viewport:vp, annotationMode:pdfjsLib.AnnotationMode.ENABLE_STORAGE}).promise;
    p.ann.forEach(a=>{ if (a.t==='wo') drawAnn(ctx,v,a,true); });
    jpg=await canvasBytes(c,'image/jpeg',.9); }
  finally { c.width=c.height=0; }   // freed before waiting for the recogniser
  const r=await ocrImage(jpg); jpg=null;
  // Each line's corners (image pixels) → baseline start, direction, length and height in PDF space
  return r.lines.map(l=>{
    const q = Array.isArray(l.c) && l.c.length===4 ? l.c : [[l.b[0],l.b[1]],[l.b[2],l.b[1]],[l.b[2],l.b[3]],[l.b[0],l.b[3]]];
    const [tl,tr,br,bl]=q, up=[tl[0]-bl[0], tl[1]-bl[1]];
    const A=toPdf(v, bl[0]+up[0]*.2, bl[1]+up[1]*.2), B=toPdf(v, br[0]+up[0]*.2, br[1]+up[1]*.2), T=toPdf(v, tl[0], tl[1]), L=toPdf(v, bl[0], bl[1]);
    const w=Math.hypot(B[0]-A[0], B[1]-A[1]), h=Math.hypot(T[0]-L[0], T[1]-L[1]);
    return {t:l.t, k:l.k, x:A[0], y:A[1], w, s:h*.85, r:Math.atan2(B[1]-A[1], B[0]-A[0])*180/Math.PI};
  }).filter(l=>l.t && l.w>0 && l.s>0);
}
async function runOcr(){ const r = await exclusive('ocr', async () => {
  const P=[...S.pages], native=new Set();
  for (const p of P){ const t=await pageText(p); if (t.str.replace(/\s/g,'').length>=20 && !S.ocr.get(pkey(p))) native.add(p.id); }
  let list=P.filter(p=>!native.has(p.id) && !S.ocr.has(pkey(p)));
  if (!list.length){
    const k=await ask('Recognise text', 'Every page already has text.', [['Recognise anyway','The result is only used for search and .md export; it is not added to the PDF, to avoid duplicate text.',false]]);
    if (k!==0) return null; list=P;
  }
  snap();   // one undo step for the whole run
  let ok=0, empty=0, stopped=false, embedded=0;
  try {
    for (const [n,p] of list.entries()){
      busy(true, `Recognising text… page ${n+1} of ${list.length}`);
      const lines=await ocrPage(p);
      if (!lines.length){ empty++; continue; }   // an empty answer is not stored as "done"
      S.ocr=new Map(S.ocr).set(pkey(p), {lines, native:native.has(p.id)}); S.rev++; ok++; if (!native.has(p.id)) embedded++;   // each page is kept as soon as it's read
    }
  } catch(e){
    console.error(e); stopped=true;
    const m=e.message||'';
    info('Recognition stopped', /busy/.test(m) ? 'The previous recognition is still finishing. Try again shortly.' : /model_downloading|download/i.test(m) ? 'Google Play is downloading OCR to the phone (needs internet this once). Try again in a minute.'
      : /unavailable/i.test(m) ? (WIN ? 'Windows text recognition is not installed. In Windows Settings, go to Time & language > Language & region, open your language\'s options and add "Optical character recognition".' : 'Google OCR is not available on this phone.')
      : /timeout/i.test(m) ? 'Recognition took too long. The earlier pages are done.'
      : 'Could not recognise the text on this page. The earlier ones are done.');
  }
  if (!ok){ S.hist.pop(); updUndo(); }   // nothing recognised: no empty undo step
  if (!ok && empty) info('No text found', WIN ? 'Windows found no text on these pages. Text recognition reads the languages installed in Windows.' : 'If this is the first time you use OCR, Google Play may still be downloading it. Try again in a minute.');
  searchChanged();
  return {ok, empty, embedded, stopped};
});
  // Recognised text is kept with the document; say so and offer the next step (after the OCR lock is released)
  if (!r || !r.ok || r.stopped) return r;
  const n=r.ok, pg=`${n} page${n>1?'s':''}`;
  const items=[
    r.embedded && ['Save as searchable PDF', 'Adds the text as an invisible layer under the scans: you can search, select and copy it in any app', true, ()=>$('bSave').click()],
    ['Export text (.md)', 'The recognised text, one section per page', !r.embedded, exportMd],
    ['Search the text', 'Opens search in this document', false, ()=>$('bFind').click()],
    ['Done', 'Keep editing; the text stays with the document until you save', false, ()=>{}],
  ].filter(Boolean);
  const k=await ask(`Text recognised on ${pg}`, (r.empty ? `${r.empty} page${r.empty>1?'s':''} had no text. ` : '') + 'What next?', items.map(([t,sub,primary])=>[t,sub,primary]), {noCancel:true});
  if (k>=0) items[k][3]();
  return r;
}
// ---------- export text as Markdown ----------
function exportMd(){ return exclusive('md', async () => {
  // The working document still holds the original text under every cover: refuse rather than leak it
  if (S.pages.some(p=>p.ann.some(a=>a.t==='wo'))) return info('Export blocked', 'There are redacted areas and the text underneath is still in the working document. Save with "Remove for good", open that new PDF and export from it.');
  if (!dl){ try { dl = await window.claude?.use?.('downloads') ?? null; } catch {} }
  if (!dl) return info('Export is not available here', 'Open it in Chrome or in the Android app.');
  busy(true, 'Extracting the text…'); let md=`# ${S.name.replace(/\.pdf$/i,'')}\n`, empty=0;
  for (const [i,p] of S.pages.entries()){
    let txt; const o=S.ocr.get(pkey(p));
    if (o && !o.native){ txt=''; o.lines.forEach((l,j)=>{ txt += (j && l.k!==o.lines[j-1].k ? '\n\n' : j ? '\n' : '') + l.t; }); }
    else { const pg=await getPage(p), tc=await pg.getTextContent(); txt=tc.items.map(it=>(it.str||'')+(it.hasEOL?'\n':' ')).join('').replace(/[ \t]+\n/g,'\n').replace(/\n{3,}/g,'\n\n').trim(); }
    const notes=p.ann.filter(a=>a.t==='tx').map(a=>'> '+a.txt.replace(/\n/g,'\n> '));
    if (!txt) empty++;
    md += `\n## Page ${i+1}\n\n${txt || '_(no text: use Recognise text)_'}\n${notes.length ? '\n'+notes.join('\n\n')+'\n' : ''}`;
  }
  busy(false); await saveDraft(true);
  const fn=S.name.replace(/\.pdf$/i,'')+'.md';
  try { const sv=await dl.save({filename:fn, data:new Blob([md])});
    if (sv?.unverified) return info('Exported, but not confirmed', `"${fn}" was written, but the chosen location does not let me confirm its contents. Check it before relying on it.`);
    toast(empty ? `Exported (${empty} page${empty>1?'s':''} without text)` : 'Text exported'); }
  catch(e){ if (e?.code!=='declined') saveFailed(e, fn); }
}); }
// ---------- close ----------
const sampleBytes = async () => new Uint8Array(await (await fetch(new URL('sample.pdf', import.meta.url))).arrayBuffer());
async function showSample(){ await addPdf(await sampleBytes(), 'example.pdf', true); S.sample=true; S.name='example.pdf'; document.body.classList.add('sample'); }
function closeDoc(){ return exclusive('close', async () => {
  if (S.sample) return toast('No PDF is open');
  if (!(await okToReplace())) return;
  show('doc'); setEdit(false); closeSearch();
  await showSample(); await clearDraft(); toast('PDF closed');
}); }
$('bClose').onclick = closeDoc;

// ---------- menu & wiring ----------
const THEMES={auto:'Automatic (like the phone)', light:'Light', dark:'Dark'};
let theme='auto'; try { theme=localStorage.getItem('pdfdudu-theme')||'auto'; } catch {}
const darkMQ=matchMedia('(prefers-color-scheme: dark)');
// In the Android app, "automatic" follows the phone's own setting, reported by the app itself
let systemDark=null;
window.__systemThemeChanged = d => { systemDark=!!d; applyTheme(); };
function applyTheme(){
  const sys = systemDark ?? darkMQ.matches, dark = theme==='dark' || (theme==='auto' && sys), root=document.documentElement;
  if (theme==='auto' && systemDark===null) root.removeAttribute('data-theme'); else root.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name=theme-color]').content = '#111114';
  try { AB?.theme?.(dark); } catch {}
}
darkMQ.addEventListener?.('change', applyTheme); applyTheme();
async function chooseTheme(){ const keys=Object.keys(THEMES), t=await ask('Appearance','PDF pages always stay white, like paper.', keys.map(x=>[THEMES[x],'',x===theme])); if (t>=0){ theme=keys[t]; try { localStorage.setItem('pdfdudu-theme',theme); } catch {} applyTheme(); } }
// Folder: files only. Document tools live in the bottom bar (swipe left); look and "about" in the ⋯ menu.
$('bMenu').onclick = async () => {
  const items=[
    ['Open PDF','Replaces the current document', ()=>$('fOpen').click()],
    ['Merge another PDF','Adds its pages at the end', ()=>$('fMerge').click()],
    !S.sample && ['Close PDF','Back to the start screen', closeDoc],
  ].filter(Boolean);
  const k=await ask('File', '', items.map(([t,sub])=>[t,sub,false])); if (k>=0) items[k][2]();
};
const RELEASES='https://github.com/jpmscivil-svg/pdfdudu-dev/releases/latest';
const appVersion = () => { try { return AB?.version?.() || ''; } catch { return ''; } };
async function about(){
  const v=appVersion();
  const k=await ask('PDF Dudu', `Installed version: ${v || 'unknown (not the installed app)'}.\nThe app has no internet access, so it does not look for updates by itself: the button opens the releases page in the browser, where you can see the latest one.`,
    [['Check for a new version','Opens the releases page in the browser',true]]);
  if (k===0){ if (AB?.openReleases) AB.openReleases(); else window.open(RELEASES, '_blank', 'noopener'); }
}
$('bMore').onclick = async () => {
  const v=appVersion();
  const items=[
    ['Appearance: '+THEMES[theme],'Light, dark or automatic', chooseTheme],
    ['About PDF Dudu', v ? 'Version '+v : 'Version and updates', about],
  ];
  const k=await ask('More', '', items.map(([t,sub])=>[t,sub,false])); if (k>=0) items[k][2]();
};
// Document tools in the bottom bar
const ACTS={
  scan: scanOpen,
  ocr: runOcr,
  inspect: () => S.sample ? toast('Open a PDF first') : chooseInspect(),
  print: () => deliver(S.pages, outName(), 'print'),
  md: exportMd,
};
document.querySelectorAll('#tools button[data-a]').forEach(b=>{
  if (b.dataset.a==='ocr') b.hidden = !AB?.ocr;
  if (b.dataset.a==='print') b.hidden = !canPrint();
  b.onclick = () => ACTS[b.dataset.a]();
});
{ const nav=$('tools'), fade=()=>nav.classList.toggle('fade', nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 4);
  nav.addEventListener('scroll', fade, {passive:true}); addEventListener('resize', fade); fade(); }
function show(which){
  const pages = which==='pages';
  document.body.classList.toggle('pages', pages);
  $('vDoc').classList.toggle('on',!pages); $('vPages').classList.toggle('on',pages);
  $('tools').style.display = pages ? 'none' : ''; $('opts').style.display = pages ? 'none' : '';
  if (!pages) count();
  if (pages) buildGrid(); else { if (S.gmode){ S.gmode=false; S.gsel.clear(); document.body.classList.remove('gsel'); } if (S.gedit) setEdit(false); }
}
$('vDoc').onclick=()=>show('doc'); $('vPages').onclick=()=>show('pages');
$('fOpen').onchange=e=>{ const f=[...e.target.files]; e.target.value=''; openFiles(f,true); };
$('fMerge').onchange=e=>{ const f=[...e.target.files]; e.target.value=''; openFiles(f,false); };
$('bUndo').onclick=undo;
const main=$('main');
main.addEventListener('dragover',e=>{ e.preventDefault(); document.body.classList.add('over'); });
main.addEventListener('dragleave',()=>document.body.classList.remove('over'));
main.addEventListener('drop',e=>{ e.preventDefault(); document.body.classList.remove('over'); const f=[...e.dataTransfer.files].filter(f=>/pdf$/i.test(f.type)||/\.pdf$/i.test(f.name)); openFiles(f, true); });
// A mouse wheel over the bottom bar scrolls it sideways
$('tools').addEventListener('wheel', e=>{ const t=e.currentTarget; if (!e.deltaX && e.deltaY && t.scrollWidth>t.clientWidth){ t.scrollLeft+=e.deltaY; e.preventDefault(); } }, {passive:false});
document.addEventListener('keydown',e=>{
  const typing=/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName||'');
  if ((e.ctrlKey||e.metaKey) && e.key==='z' && !typing){ e.preventDefault(); undo(); }
  if ((e.ctrlKey||e.metaKey) && e.key==='f'){ e.preventDefault(); $('bFind').click(); }
});
window.addEventListener('beforeunload', e=>{ if (dirty()){ e.preventDefault(); e.returnValue=''; } });
let rw=0, rt; new ResizeObserver(()=>{ const w=main.clientWidth; if (Math.abs(w-rw)>30){ rw=w; clearTimeout(rt); rt=setTimeout(()=>build(),150); } }).observe(main);


// ---------- Document inspector & optimiser (tools-worker.js does the heavy work, off the main thread) ----------
// The inspector describes a FILE (as opened). Optimising and privacy cleaning act on the CURRENT document
// (with the user's edits; covered areas are truly erased first) and always produce a separate new file.
let tw=null, twN=0; const twWait=new Map();
function toolsWorker(){
  if (!tw){
    tw=new Worker(new URL('tools-worker.js', import.meta.url));
    tw.onmessage=e=>{ const w=twWait.get(e.data.id); if (!w) return; if (e.data.progress){ w.prog?.(e.data.progress); return; }
      twWait.delete(e.data.id); e.data.error ? w.rej(Object.assign(new Error(e.data.error.message), {user:e.data.error.user})) : w.res(e.data); };
    tw.onerror=()=>{ twWait.forEach(w=>w.rej(new Error('worker'))); twWait.clear(); tw?.terminate(); tw=null; twHas=new Set(); };
  }
  return tw;
}
// The worker keeps the last two files it was given (by key), so repeated steps on the same copy (analyse,
// preview, optimise, clean) don't copy the whole PDF into it again each time.
const bufKey=new WeakMap(); let bufN=0, twHas=new Set();
const keyOf = b => { if (!b) return null; let k=bufKey.get(b); if (!k){ k='b'+(++bufN); bufKey.set(b,k); } return k; };
const runTool1 = (kind, bytes, opts, prog, send) => new Promise((res,rej)=>{ const id=++twN, key=keyOf(bytes); twWait.set(id,{res,rej,prog});
  try { toolsWorker().postMessage({id, kind, key, bytes: send || !twHas.has(key) ? bytes : null, opts}); if (key){ twHas.add(key); if (twHas.size>2) twHas.delete(twHas.values().next().value); } } catch(e){ twWait.delete(id); rej(e); } });
const runTool = (kind, bytes, opts, prog) => runTool1(kind, bytes, opts, prog, false).catch(e => e?.message==='nobuf' ? runTool1(kind, bytes, opts, prog, true) : Promise.reject(e));
function cancelTools(){ tw?.terminate(); tw=null; twHas=new Set(); twWait.forEach(w=>w.rej(Object.assign(new Error('cancelled'), {cancelled:true}))); twWait.clear(); }
const esc = s => String(s ?? '').replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const kb = b => b==null ? 'unknown' : b>=1048576 ? (b/1048576).toFixed(2)+' MB' : Math.max(1,Math.round(b/1024))+' KB';
const unk = v => v==null || v==='' ? '<i class="unk">unknown</i>' : esc(v);
const conf = k => `<span class="cf cf-${k}">${{c:'confirmed',i:'inferred',u:'unknown'}[k]||k}</span>`;
const fmtD = s => { const d=PDFTools.pdfDate(s) || (s && !isNaN(Date.parse(s)) ? {t:Date.parse(s)} : null); return d ? new Date(d.t).toLocaleString('en-GB') : s; };
// Session = one fixed copy of bytes, analysed and transformed as a unit:
//   scope 'current' → the document as it would be saved (covered areas erased for real); 'source' → one file as opened; 'locked' → encrypted file.
// Every async step carries the session token; a closed, cancelled or replaced session never updates the screen or saves.
const IS = {src:null, R:null, opt:null, priv:null, tab:'sum', prev:null, tok:0};
const alive = tok => tok===IS.tok && $('insp').classList.contains('show');
const hasCovers = () => S.pages.some(p=>p.ann.some(a=>a.t==='wo'));
const isUntouchedP = P => S.srcs.length===1 && P.length===S.srcs[0].doc.numPages && P.every((p,i)=>p.src===0 && p.idx===i && !p.rot && !p.ann.length) && !S.form.size && !S.meta && !P.some(ocrFor);
const isUntouched = () => { const P=S.pages; return S.srcs.length===1 && P.length===S.srcs[0].doc.numPages && P.every((p,i)=>p.src===0 && p.idx===i && !p.rot && !p.ann.length) && !S.form.size && !S.meta && !P.some(ocrFor); };
// One wording for every save/export outcome that is not a confirmed save (G-01/G-02: the .md export used its own)
function saveFailed(e, fn){
  const c=e?.code;
  info(c==='exists' ? 'Not saved over an existing file' : c==='unprovable' ? 'Not saved' : c==='unknown' ? 'Not sure it saved' : c==='partial' ? 'Saving failed halfway' : c==='mismatch' ? 'The saved file is different' : 'Could not save',
    c==='exists' ? `"${fn}" already exists: save under another name.` : c==='unprovable' ? 'Could not confirm the destination was empty, so I wrote nothing. Save somewhere else.'
    : c==='unknown' ? 'I did not get confirmation that it finished. Check the destination.' : c==='partial' ? `Saving failed halfway: "${fn}" at the destination may be incomplete (I did not delete it). Save again.`
    : c==='mismatch' ? `I read "${fn}" back and it is not what the app wrote. Save again, preferably somewhere else.` : 'The file was not saved. Try again.');
}
function saveOut(fn, bytes, type='application/pdf'){
  return exclusive('save', async () => {
    if (!dl){ try { dl = await window.claude?.use?.('downloads') ?? null; } catch { dl = null; } }
    if (!dl) return info('Saving is not available here', 'Open this page in the browser (Chrome) to save files.');
    try { const sv = await dl.save({filename:fn, data:new Blob([bytes], {type})});
      if (sv?.unverified){ info('Saved, but not confirmed', `"${fn}" was written, but the chosen location does not let me confirm its contents.`); return false; }
      toast('Saved: '+fn); return true; }
    catch(e){ if (e?.code==='declined') return false; saveFailed(e, fn); return false; }
  });
}
const base = () => (IS.src?.name || S.name).replace(/\.pdf$/i,'');
// The current document as bytes: the opened file itself when nothing changed, otherwise an export
// (covered areas are erased for real first, so nothing hidden can come back through these tools)
// Cached per document revision: opening the inspector, previewing and optimising reuse one export
let cbCache=null;
async function currentBytes(){ if (isUntouched()) return S.srcs[0].bytes; const k=epoch+':'+S.rev; if (cbCache?.k===k) return cbCache.b;
  const b=(await exportPdf(S.pages, hasCovers())).bytes; cbCache={k, b}; return b; }
async function lockedPdf(bytes, name, fileDate){
  const k=await ask('Password-protected PDF', 'I cannot open it without the password. I can show the file properties and the type of protection.', [['View properties','',true]]);
  if (k===0) openInspector({bytes, name, fileDate, scope:'locked', epoch:-1, rev:-1, signedAny:false});
}
async function chooseInspect(){
  const signedAny = (await Promise.all(S.srcs.map(x=>x.signedP||false))).some(Boolean) || S.srcs.some(x=>PDFTools.quickSigned(x.bytes));
  if (isUntouched()) return openInspector({bytes:S.srcs[0].bytes, name:S.srcs[0].name||S.name, fileDate:S.srcs[0].fileDate, scope:'current', epoch, rev:S.rev, signedAny});
  const k = await ask('What to inspect?', 'The inspector always works on a fixed copy, and what it shows is exactly what it transforms.',
    [['Current document', 'With your changes: this is what you will save'+(hasCovers() ? '. Redacted areas are removed for good in this copy.' : ''), true],
     ...S.srcs.map((x,i)=>[`Original file: ${x.name||'file '+(i+1)}`, `As it was opened (${kb(x.bytes.length)}); without your changes`, false])]);
  if (k<0) return;
  if (k>0){ const x=S.srcs[k-1]; return openInspector({bytes:x.bytes, name:x.name||`file-${k}.pdf`, fileDate:x.fileDate, scope:'source', epoch, rev:S.rev, signedAny:!!(await x.signedP) || PDFTools.quickSigned(x.bytes), covers:hasCovers()}); }
  return exclusive('tools', async () => { let b; try { b = await currentBytes(); } catch(e){ console.error(e); return info('Could not prepare the document', 'Something prevented the export. The document was not changed.'); }
    openInspector({bytes:b, name:S.name, scope:'current', epoch, rev:S.rev, signedAny, redacted:hasCovers()}); });
}
async function openInspector(src){
  const tok = ++IS.tok;
  Object.assign(IS, {src, R:null, opt:null, priv:null, tab:'sum', prev:null}); $('insp').classList.add('show'); $('inName').textContent=src.name;
  $('inBody').innerHTML='<p class="mut">Analysing…</p>'; $('inFoot').innerHTML=''; renderTabs();
  prog(true, 'Analysing the file…');
  try { const r=(await runTool('inspect', src.bytes, {name:src.name, fileDate: src.fileDate ? new Date(src.fileDate).toLocaleString('en-GB') : null}, p=>alive(tok) && prog(true, p.msg, p.done/p.total))).report;
    if (!alive(tok)) return; IS.R=r; }
  catch(e){ if (!alive(tok)) return; prog(false); if (e.cancelled){ closeInspector(); return; } $('inBody').innerHTML=`<p>Could not analyse this file.</p><p class="mut">${esc(e.user||e.message)}</p>`; return; }
  prog(false); render();
}
function closeInspector(){
  IS.tok++; rpGen++; cancelTools(); cbCache=null; $('insp').classList.remove('show');
  IS.prev?.urls?.forEach(u=>URL.revokeObjectURL(u)); const docs = IS.opt?.docsP; if (docs) docs.then(ds=>ds.forEach(d=>d.destroy?.())).catch(()=>{});
  Object.assign(IS, {src:null, R:null, opt:null, priv:null, prev:null});
}
// the session must still describe what is on screen; a 'current' session is refreshed when the document changed (e.g. metadata applied)
async function freshSession(tok){
  const s = IS.src; if (!s || s.scope==='locked') return false;
  if (s.epoch !== epoch){ info('The document changed', 'You opened another document. Close and reopen the inspector.'); return false; }
  if (s.scope==='current' && s.rev !== S.rev){ prog(true, 'Updating the document copy…');
    const b = await currentBytes(); if (!alive(tok)) return false;
    const r = (await runTool('inspect', b, {name:s.name})).report; if (!alive(tok)) return false;
    Object.assign(s, {bytes:b, rev:S.rev, redacted:hasCovers()}); IS.R = r;
    IS.opt?.docsP?.then(ds=>ds.forEach(d=>d.destroy?.())).catch(()=>{}); IS.opt = null; IS.priv = null; }   // results of the old copy no longer apply
  return true;
}
function prog(on, msg, f){ $('inProg').hidden=!on; if (msg) $('inProgT').textContent=msg; $('inProgB').style.width = f==null ? '30%' : Math.round(f*100)+'%'; $('inProgB').classList.toggle('ind', f==null); }
$('inCancel').onclick=()=>{ IS.tok++; cancelTools(); prog(false); toast('Cancelled: the result is discarded and nothing was saved'); IS.tok++; render(); };
$('inClose').onclick=closeInspector;
const TABS=[['sum','Summary'],['meta','Metadata'],['tech','Technical'],['priv','Privacy'],['opt','Optimise'],['res','Results']];
function renderTabs(){ $('inTabs').innerHTML = TABS.filter(([k])=>k!=='res' || IS.opt).map(([k,t])=>`<button data-tab="${k}" class="${IS.tab===k?'on':''}">${t}</button>`).join(''); }
$('inTabs').onclick=e=>{ const b=e.target.closest('[data-tab]'); if (!b || !IS.R) return; IS.tab=b.dataset.tab; render(); $('inBody').scrollTop=0; };
function render(){ renderTabs(); const R=IS.R; if (!R) return; const f={sum:tabSum, meta:tabMeta, tech:tabTech, priv:tabPriv, opt:tabOpt, res:tabRes}[IS.tab]; $('inBody').innerHTML=f(R); $('inFoot').innerHTML=foot(); wire(); }
const locked = () => IS.src.scope==='locked' || IS.R.encrypted;
const lockedMsg = () => '<p class="note">This PDF is encrypted. Without the password I cannot rewrite it: I can only show its properties.</p>';
const scopeNote = () => IS.src.scope==='source' ? `<p class="note">You are viewing the original file "${esc(IS.src.name)}", as it was opened. Copies made here start from this file, without your changes.</p>`
  : IS.src.redacted ? '<p class="note">Copy of the current document with the redacted areas removed for good: it has neither the hidden text nor the original\'s metadata.</p>' : '';
function foot(){
  if (IS.tab==='sum') return '<button class="chipb" data-act="md">Export report (.md)</button>';
  if (locked()) return '';
  if (IS.tab==='meta') return IS.src.scope==='current' ? '<button class="save" data-act="meta">Apply to the document</button>' : '';
  if (IS.tab==='priv') return '<button class="save" data-act="priv">Clean and create a copy</button>';
  if (IS.tab==='opt') return `${IS.o?.preset!=='lossless' && IS.R?.summary?.scans ? `<button class="chipb" data-act="prev" ${Object.values(IS.o?.ops||{}).some(Boolean)?'':'disabled'} title="Tick at least one cleaning option to preview">Preview cleaning</button>` : ''}<button class="save" data-act="opt">Optimise</button>`;
  if (IS.tab==='res') return '<button class="chipb" data-act="mdopt">Copy report</button><button class="chipb" data-act="edit">Open in the editor</button><button class="save" data-act="saveopt">Save copy</button>';
  return '';
}
function tabSum(R){
  const s=R.summary, signed=R.forms.signatures.filter(x=>x.signed).length;
  return `${scopeNote()}<div class="kpis"><div><b>${kb(R.file.size)}</b><span>size</span></div><div><b>${R.file.pages}</b><span>pages</span></div><div><b>${s.scans}</b><span>scanned</span></div><div><b>${s.searchable}</b><span>with text</span></div></div>
  ${locked() ? lockedMsg() : ''}
  <h3>What I found</h3><ul class="recs">${R.recs.map(r=>`<li>${esc(r)}</li>`).join('')}</ul>
  ${signed ? `<p class="note">${signed} digital signature(s) detected. They were not validated cryptographically.</p>` : ''}
  <h3>History and clues</h3><ul class="plain">${R.forensic.map(f=>`<li class="lv-${f.level}">${esc(f.text)} ${conf(f.k)}</li>`).join('')}</ul>
  <p class="mut small">${esc(R.forensicNote)}</p>
  ${R.limits.length ? `<details><summary>Limits of this analysis (${R.limits.length})</summary><ul class="plain">${R.limits.map(l=>`<li>${esc(l)}</li>`).join('')}</ul></details>` : ''}`;
}
function tabMeta(R){
  const I=R.info, X=R.xmp||{}, cur = IS.src.scope==='current', m=(cur && S.meta)||{}, v=(k,d)=> k in m ? m[k] : d;
  const rows=[['Title',I.Title,X.title],['Author',I.Author,(X.creator||[]).join('; ')||null],['Subject',I.Subject,X.description],['Keywords',I.Keywords,X.keywords],['Creator program',I.Creator,X.creatorTool],['Producer (PDF)',I.Producer,X.producer],['Created',fmtD(I.CreationDate),X.createDate&&fmtD(X.createDate)],['Modified',fmtD(I.ModDate),X.modifyDate&&fmtD(X.modifyDate)]];
  const edit = locked() ? lockedMsg() : !cur ? '<p class="note">To edit metadata, inspect the "Current document". Here you only see the original file.</p>' :
    `<h3>Edit</h3><p class="mut small">Changes go into the document and are saved when you tap Save (Info and XMP together). When saving with "Remove for good" the file carries no metadata.</p>
    ${R.xmp && !R.xmp.editable ? '<p class="note">This file\'s XMP is in a format I cannot edit safely: only the Info dictionary would be changed.</p>' : ''}
    <label class="fld">Title<input id="mTitle" value="${esc(v('title',I.Title))}"></label><label class="fld">Author<input id="mAuthor" value="${esc(v('author',I.Author))}"></label>
    <label class="fld">Subject<input id="mSubject" value="${esc(v('subject',I.Subject))}"></label><label class="fld">Keywords<input id="mKeywords" value="${esc(v('keywords',I.Keywords))}"></label>`;
  return `${scopeNote()}${edit}
  <h3>File (system)</h3><table class="kv"><tr><th>Name</th><td>${esc(R.file.name)}</td></tr><tr><th>Size</th><td>${kb(R.file.size)} (${R.file.size.toLocaleString('en-GB')} bytes)</td></tr><tr><th>File date</th><td>${unk(R.file.fileDate)}</td></tr></table>
  <h3>Inside the PDF</h3><table class="kv three"><tr><th></th><th>Info</th><th>XMP</th></tr>${rows.map(([l,a,b])=>`<tr><th>${l}</th><td>${unk(a)}</td><td>${R.xmp?unk(b):'<i class="unk">no XMP</i>'}</td></tr>`).join('')}
  ${R.custom.map(k=>`<tr><th>${esc(k)}</th><td>${unk(I[k])}</td><td></td></tr>`).join('')}</table>
  <table class="kv"><tr><th>PDF version</th><td>${unk(R.file.version)}</td></tr><tr><th>Language</th><td>${unk(R.lang)}</td></tr><tr><th>Identifiers</th><td class="mono">${R.ids.length?R.ids.map(esc).join('<br>'):'<i class="unk">none</i>'}</td></tr>
  ${X.pdfa?`<tr><th>Conformance</th><td>${esc(X.pdfa)} (declared, not verified)</td></tr>`:''}${X.documentID?`<tr><th>ID XMP</th><td class="mono">${esc(X.documentID)}</td></tr>`:''}</table>
  ${X.history?.length?`<details><summary>XMP history (${X.history.length})</summary><ul class="plain">${X.history.map(h=>`<li>${esc(h.when||'?')} · ${esc(h.action||'')} · ${esc(h.agent||'')}</li>`).join('')}</ul></details>`:''}`;
}
function tabTech(R){
  const z=R.sizes, tot=R.file.size||1, bar=(l,v)=>`<div class="bar"><span>${l}</span><i style="width:${Math.max(1,v/tot*100)}%"></i><b>${kb(v)}</b></div>`;
  const enc=R.encrypted; const sig=R.forms.signatures, cov={whole:'covers the whole file', earlier:'<b>covers an earlier version</b> (saved again afterwards)', malformed:'<b>invalid ByteRange</b>'};
  return `<h3>Why it is this size</h3>${bar('Images',z.images)}${bar('Fonts',z.fonts)}${bar('Content',z.content)}${bar('Attachments',z.attachments)}${bar('Metadata',z.metadata)}${bar('Other',z.other)}
  <table class="kv"><tr><th>Encryption and permissions</th><td>${enc?`${esc(enc.filter)} V${enc.v} R${enc.r}${enc.bits?`, ${enc.bits} bits`:''}${enc.cf?` (${esc(enc.cf)})`:''}<br>Not allowed: ${esc(enc.denied.join(', ')||'nothing')}`:'not encrypted'}</td></tr>
  <tr><th>Revisions</th><td>${R.file.revisions} <span class="mut small">(${esc(R.file.revisionsMethod)})</span>${R.file.redefined?`; ${R.file.redefined} objects with earlier versions${R.file.redefinedMethod==='estimate'?' (estimate)':''}`:''}</td></tr>
  <tr><th>Linearised</th><td>${R.file.linearized?'yes (opens fast on the web)':'no'}</td></tr>
  <tr><th>Form</th><td>${R.forms.present?`${R.forms.total} fields ${esc(Object.entries(R.forms.byType).map(([k,v])=>({Tx:'text',Btn:'buttons',Ch:'choice',Sig:'signature'}[k]||k)+' '+v).join(', '))}${R.forms.xfa?'; includes XFA':''}${R.forms.docmdp?'; certified document (DocMDP)':''}`:'no'}</td></tr>
  <tr><th>Signatures</th><td>${sig.length?sig.map(x=>`${esc(x.field)}: ${x.signed?`${x.kind==='timestamp'?'timestamp':'signed'}${x.name?' by '+esc(x.name):''}${x.when?', '+esc(fmtD(x.when)):''}${x.subFilter?` (${esc(x.subFilter)})`:''} — ${cov[x.coverage]||'?'}`:'empty field'}`).join('<br>')+'<br><span class="mut small">Detected, not validated.</span>':'none'}</td></tr>
  <tr><th>Attachments</th><td>${R.attachments.length?R.attachments.map(a=>`${esc(a.name)} (${kb(a.size)})`).join('<br>'):'none'}${R.annots.attachAnnots?`<br>+${R.annots.attachAnnots} in annotations`:''}${R.associated?`<br>+${R.associated} associated (AF)`:''}</td></tr>
  <tr><th>JavaScript and actions</th><td>${R.scripts.docJs||Object.keys(R.scripts.actions).length?`${R.scripts.docJs} document script(s); ${esc(Object.entries(R.scripts.actions).map(([k,v])=>k+' '+v).join(', '))}${R.scripts.openAction?`; on open: ${esc(R.scripts.openAction)}`:''}`:'none'}</td></tr>
  <tr><th>External links</th><td>${R.annots.uris.length?R.annots.uris.slice(0,12).map(esc).join('<br>')+(R.annots.uris.length>12?`<br>+${R.annots.uris.length-12}`:''):'none'}</td></tr>
  <tr><th>Layers</th><td>${R.layers.total?`${R.layers.total} (${R.layers.hidden.length} hidden${R.layers.hidden.length?': '+esc(R.layers.hidden.join(', ')):''})`:'none'}</td></tr>
  <tr><th>Annotations</th><td>${Object.keys(R.annots.bySub).length?esc(Object.entries(R.annots.bySub).map(([k,v])=>k+' '+v).join(', ')):'none'}</td></tr>
  <tr><th>Bookmarks</th><td>${R.outlines?'yes':'no'}</td></tr></table>
  <details open><summary>Images (${R.images.length}${R.inlineImages?` + ${R.inlineImages} inline`:''})</summary>${R.images.length?`<div class="scroll"><table class="grid"><tr><th>Pixels</th><th>Effective PPI</th><th>Colour</th><th>Compression</th><th>Size</th><th>Page</th></tr>
    ${R.images.map(i=>`<tr><td>${i.w}×${i.h}</td><td class="${i.minPpi>330?'hi':i.minPpi&&i.minPpi<200?'lo':''}">${i.minPpi==null?'?':i.minPpi===i.maxPpi?i.minPpi:i.minPpi+'–'+i.maxPpi}${i.complete===false&&!i.isSMask?' <span class="mut">(partial)</span>':''}</td><td>${esc(i.cs)}${i.bpc?' '+i.bpc+'b':''}${i.smask?' +α':''}</td><td>${esc(i.filter)}</td><td>${kb(i.bytes)}</td><td>${[...new Set(i.uses.map(u=>u.page+1))].slice(0,6).join(',')||'?'}</td></tr>`).join('')}</table></div>
    <p class="mut small">Effective PPI = image pixels ÷ inches it takes up on the page (includes scaling and rotation). "Partial": the image is also used where I did not analyse; it is never changed.</p>`:'<p class="mut">No images.</p>'}</details>
  <details><summary>Fonts (${R.fonts.length})</summary><div class="scroll"><table class="grid"><tr><th>Name</th><th>Type</th><th>Embedded</th></tr>${R.fonts.map(f=>`<tr><td>${esc(f.name)}${f.subset?' <span class="mut">(subset)</span>':''}</td><td>${esc(f.type)}</td><td>${f.embedded?'yes':f.standard?'no (standard)':'<b>no</b>'}</td></tr>`).join('')}</table></div></details>
  <details><summary>Pages (${R.pages.length})</summary><div class="scroll"><table class="grid"><tr><th>#</th><th>Size</th><th>Rot.</th><th>Type</th><th>Text</th><th>Crop</th></tr>${R.pages.slice(0,500).map(p=>`<tr><td>${p.n}</td><td>${esc(p.size)} ${p.orientation[0]}</td><td>${p.rotate}°</td><td>${esc(p.kind)}</td><td>${p.visText}${p.invText?` +${p.invText} inv.`:''}</td><td>${p.cropDiffers?'yes':''}</td></tr>`).join('')}</table></div>
  <p class="mut small">"Type" and "text" are inferred from the page content.</p></details>`;
}
const ST = {removed:['✓','removed'], retained:['⚠','still present'], unknown:['?','cannot be checked']};
function tabPriv(R){
  const pr = R.privacy, P=IS.priv;
  return `${scopeNote()}<h3>What this file reveals</h3>${pr.length?`<ul class="plain">${pr.map(p=>`<li><b>${esc(p.text)}</b> ${conf(p.k)}${p.values.length?`<br><span class="mut small">${p.values.slice(0,8).map(esc).join(' · ')}${p.values.length>8?' …':''}</span>`:''}</li>`).join('')}</ul>`:'<p>I found no personal metadata.</p>'}
  <p class="note">Removing metadata is not the same as deleting page content, and it does not make the file anonymous: it only removes the chosen categories and tells you what it could not confirm. To hide visible text use the Redact tool and "Remove for good". Extracting pages leaves out the other pages and whatever only they used, but that is not data cleaning either.</p>
  ${locked() ? lockedMsg() : `<h3>Clean metadata</h3>
  <label class="chk"><input type="checkbox" id="pInfo" checked> Author, title, programs and dates (Info) and the file identifier</label>
  <label class="chk"><input type="checkbox" id="pXmp" checked> XMP metadata (including inside images and pages)</label>
  <label class="chk"><input type="checkbox" id="pPriv" checked> Private application data</label>
  <p class="mut small">The file is always rewritten in full: earlier revisions and unused objects are not copied.</p>
  <h3>Remove content <span class="mut small">(changes the document)</span></h3>
  <label class="chk"><input type="checkbox" id="pCom"> Comments and annotations</label>
  <label class="chk"><input type="checkbox" id="pAtt"> Attachments and embedded media</label>
  <label class="chk"><input type="checkbox" id="pJs"> JavaScript and automatic actions (form calculations too)</label>
  <label class="chk"><input type="checkbox" id="pLnk"> Links to the internet</label>
  ${P?`<h3>Done</h3><ul class="plain">${P.done.map(d=>`<li>${esc(d)}</li>`).join('')}</ul>
    <h3>Checked in the new file</h3><ul class="plain">${P.residual.map(r=>`<li class="${r.status==='removed'?'':'lv-warn'}"><b>${ST[r.status][0]} ${esc(r.text)}: ${ST[r.status][1]}</b>${r.found.length?`<br><span class="small">${r.found.map(esc).join('<br>')}</span>`:''}${r.note?`<br><span class="mut small">${esc(r.note)}</span>`:''}</li>`).join('')}</ul>
    <p class="mut small">${P.residual.some(r=>r.status!=='removed') ? 'Partial cleaning: check the flagged items before sharing.' : 'The chosen categories were not found in the copy. This does not guarantee that the page text has no personal data.'}</p>
    <div class="acts"><button class="save" data-act="savepriv">Save copy without this data (${kb(P.bytes.length)})</button></div>`:''}`}`;
}
function tabOpt(R){
  if (locked()) return lockedMsg();
  const o = IS.o || (IS.o = {preset:'standard', ppi:300, print:'orig', pw:210, ph:297, strength:'gentle', ops:{}});
  const pres=[['screen','Screen','150 PPI · on-screen reading'],['standard','Normal print','300 PPI · contracts, invoices, letters'],['high','High quality','400 PPI · small print, detail'],['archival','Archive','600 PPI · fine handwriting, drawings'],['custom','Custom','choose the PPI'],['lossless','Lossless','no image is decoded or changed']];
  const ops=[['shadows','Remove shadows'],['illumination','Fix uneven lighting'],['whiten','Whiten the paper background'],['speckles','Remove isolated specks'],['contrast','Boost text contrast'],['deskew','Straighten crooked pages'],['borders','Remove dark borders'],['grey','Convert to greyscale'],['bw','Black and white (adaptive threshold)']];
  const scans = R.summary.scans, ll = o.preset==='lossless';
  return `${scopeNote()}<p class="mut small">The result is always a new file; the original stays the same.</p>
  <h3>Quality</h3><div class="opts">${pres.map(([k,t,d])=>`<button class="choice ${o.preset===k?'rec':''}" data-preset="${k}"><b>${t}</b><span>${d}</span></button>`).join('')}</div>
  ${o.preset==='custom'?`<label class="fld">Target PPI (50–1200)<input id="oPpi" type="number" inputmode="numeric" min="50" max="1200" value="${o.ppi}"></label>`:''}
  ${ll ? '<p class="note">Lossless: only merges identical objects, removes what is unused and compresses what was uncompressed. No pixel changes.</p>' : `
  <h3>Print size</h3><label class="fld"><select id="oPrint">${[['orig','Current page size'],['A5','A5'],['A4','A4'],['A3','A3'],['A2','A2'],['Letter','Letter'],['Legal','Legal'],['custom','Custom (mm)']].map(([k,t])=>`<option value="${k}" ${o.print===k?'selected':''}>${t}</option>`).join('')}</select></label>
  ${o.print==='custom'?`<div class="row2"><label class="fld">Width (mm)<input id="oPw" type="number" min="20" max="2000" value="${o.pw}"></label><label class="fld">Height (mm)<input id="oPh" type="number" min="20" max="2000" value="${o.ph}"></label></div>`:''}
  <p class="mut small">Used to work out the resolution needed; the pages are not resized.</p>
  <details ${scans||IS.prev?'open':''}><summary>Clean up scans ${scans?`(${scans} scanned page${scans>1?'s':''})`:'(no scanned pages detected)'}</summary>${scans?'<p class="mut small">Tick one or more options below, then tap <b>Preview cleaning</b> to see a page before and after. Nothing changes until you tap Optimise.</p>':''}
    <div class="seg" id="oStr">${[['gentle','Gentle'],['balanced','Balanced'],['aggressive','Strong']].map(([k,t])=>`<button data-str="${k}" class="${o.strength===k?'on':''}">${t}</button>`).join('')}</div>
    ${ops.map(([k,t])=>`<label class="chk"><input type="checkbox" data-op="${k}" ${o.ops[k]?'checked':''}> ${t}</label>`).join('')}
    <p class="mut small">Signatures, stamps, pencil and coloured corrections are content: Gentle mode is designed to keep them. Conversion to black and white only happens if you choose that option. Straightening is only done on scanned pages with no annotations or visible text.</p>
    <div id="oPrev">${IS.prev?prevHtml():''}</div></details>`}`;
}
function prevHtml(){ const p=IS.prev; const sel = p.pages?.length > 1 ? `<label class="fld">Page<select id="oPrevPg">${p.pages.map(i=>`<option value="${i}" ${i===p.page?'selected':''}>${i+1}</option>`).join('')}</select></label>` : '';
  if (p.none) return sel+'<p class="mut">This page has no scanned image.</p>'; if (p.skip) return sel+`<p class="mut">${esc(p.skip)}</p>`;
  return `${sel}<p class="small">Page ${p.page+1} · ${p.ppi} PPI · ${esc((p.rep.ops||[]).join('; '))}</p><p class="mut small">Approximate preview at reduced resolution; the final copy is processed at the chosen resolution.</p>${(p.rep.warnings||[]).map(w=>`<p class="note">${esc(w)}</p>`).join('')}
  <div class="ba"><figure><figcaption>Before</figcaption><div class="zoom"><img src="${p.urls[0]}" alt="Before"></div></figure><figure><figcaption>After</figcaption><div class="zoom"><img src="${p.urls[1]}" alt="After"></div></figure></div>
  <label class="fld">Zoom<input type="range" id="oZoom" min="1" max="5" step="0.5" value="${p.zoom||1}"></label>`; }
function tabRes(R){
  const s=IS.opt.stats, pct=(s.reduction*100), good=s.reduction>0.01;
  return `${scopeNote()}<div class="kpis"><div><b>${kb(s.original)}</b><span>original</span></div><div><b>${kb(s.optimised)}</b><span>optimised</span></div><div class="${good?'ok':'bad'}"><b>${pct>=0?'−':'+'}${Math.abs(pct).toFixed(1)}%</b><span>${good?'smaller':'no gain'}</span></div></div>
  ${s.warnings.map(w=>`<p class="note">${esc(w)}</p>`).join('')}
  <table class="kv"><tr><th>Print</th><td>${Array.isArray(s.print)?s.print.join(' × ')+' mm':s.print==='orig'?'current size':esc(s.print)}</td></tr><tr><th>Target resolution</th><td>${s.target?s.target+' PPI':'lossless'}</td></tr>
  <tr><th>Effective resolution (measured in the copy)</th><td>${s.effMin==null?'—':s.effMin===s.effMax?s.effMin+' PPI':`${s.effMin}–${s.effMax} PPI`}</td></tr><tr><th>Images optimised</th><td>${s.images} of ${s.imagesTotal}</td></tr>
  <tr><th>Time</th><td>${(s.ms/1000).toFixed(1)} s</td></tr></table>
  <h3>Checked in the copy</h3><ul class="plain">${(s.verify||[]).map(v=>`<li class="${v.ok?'':'lv-warn'}">${v.ok?'✓':'⚠'} ${esc(v.what)}: ${v.ok?'same as the original':'different'}${v.note?` <span class="mut small">(${esc(v.note)})</span>`:''}</li>`).join('')}</ul>
  <h3>Operations</h3><ul class="plain">${(s.ops.length?s.ops:['none']).map(o=>`<li>${esc(o)}</li>`).join('')}</ul>
  ${s.changed.length?`<details><summary>Images changed (${s.changed.length})</summary><ul class="plain small">${s.changed.map(c=>`<li>${c.from} → ${c.to}, ${esc(c.how)}</li>`).join('')}</ul></details>`:''}
  ${s.skipped.length?`<details><summary>Images kept (${s.skipped.length})</summary><ul class="plain small">${s.skipped.map(k=>`<li>${esc(k.why)}</li>`).join('')}</ul></details>`:''}
  <h3>Compare at print scale</h3><p class="mut small">Tap the page to choose the area. Each square shows 15 × 15 mm of the printed paper, enlarged. The chosen resolution is a target, not a guarantee of quality.</p>
  <label class="fld">Page<select id="rPage">${Array.from({length:s.pages},(_,i)=>`<option value="${i}" ${i===(IS.opt.page||0)?'selected':''}>${i+1}${s.changed.some(c=>c.page===i)?' (changed)':''}</option>`).join('')}</select></label>
  <canvas id="rThumb" class="thumbc"></canvas><p id="rErr" class="note" hidden>Could not draw this comparison.</p><div class="ba"><figure><figcaption>Original</figcaption><canvas id="rA"></canvas></figure><figure><figcaption>Optimised</figcaption><canvas id="rB"></canvas></figure></div>`;
}
function wire(){
  const B=$('inBody');
  B.querySelectorAll('[data-preset]').forEach(b=>b.onclick=()=>{ IS.o.preset=b.dataset.preset; render(); });
  B.querySelectorAll('[data-str]').forEach(b=>b.onclick=()=>{ IS.o.strength=b.dataset.str; B.querySelectorAll('[data-str]').forEach(x=>x.classList.toggle('on',x===b)); });
  B.querySelectorAll('[data-op]').forEach(c=>c.onchange=()=>{ IS.o.ops[c.dataset.op]=c.checked;
    const pb=document.querySelector('[data-act=prev]'); if (pb) pb.disabled=!Object.values(IS.o.ops).some(Boolean); });
  if ($('oPrint')) $('oPrint').onchange=e=>{ IS.o.print=e.target.value; render(); };
  ['oPpi','oPw','oPh'].forEach(k=>{ if ($(k)) $(k).onchange=e=>{ IS.o[{oPpi:'ppi',oPw:'pw',oPh:'ph'}[k]]=+e.target.value; }; });
  if ($('oPrevPg')) $('oPrevPg').onchange=e=>act('prev', +e.target.value);
  if ($('oZoom')){ const z=$('oZoom'), apply=()=>{ IS.prev.zoom=+z.value; B.querySelectorAll('.zoom img').forEach(im=>im.style.width=(z.value*100)+'%'); }; z.oninput=apply; apply();
    const zs=[...B.querySelectorAll('.zoom')]; zs.forEach(a=>a.onscroll=()=>zs.forEach(b=>{ if (b!==a){ b.scrollLeft=a.scrollLeft; b.scrollTop=a.scrollTop; } })); }
  if (IS.tab==='res') resPreview();
  B.querySelectorAll('[data-act]').forEach(b=>b.onclick=()=>act(b.dataset.act));
  $('inFoot').querySelectorAll('[data-act]').forEach(b=>b.onclick=()=>act(b.dataset.act));
}
const isSigned = () => IS.R?.forms.signatures.some(s=>s.signed) || IS.src?.signedAny;
async function signedOk(what){ if (!isSigned()) return true; return (await ask('Digitally signed PDF', `${what} creates a version in which the digital signature is no longer valid${IS.src.scope==='current' && S.srcs.length>1 ? ' (at least one of the merged files is signed)' : ''}.`, [['Continue anyway','',false]]))===0; }
async function act(a, arg){
  const tok = IS.tok;
  if (a==='md'){
    if (IS.src.scope==='source' && IS.src.covers){
      const k=await ask('Report of the ORIGINAL file', 'This report describes the file as it was opened, before you redacted text: it may include titles, authors and other data you redacted. For a report of the safe copy, inspect the "Current document".', [['Export the original\'s report','',false]]);
      if (k!==0 || !alive(tok)) return; return saveOut(base()+'-ORIGINAL-report.md', new TextEncoder().encode(PDFTools.report(IS.R)), 'text/markdown'); }
    const k=await ask('Export report', 'The report may contain confidential information: names, titles, links and the structure of the document.', [['Export anyway','',true]]); if (k!==0 || !alive(tok)) return;
    return saveOut(base()+'-report.md', new TextEncoder().encode(PDFTools.report(IS.R)), 'text/markdown'); }
  if (a==='mdopt'){ // report of the optimised copy itself (re-analysed), never of the input
    const k=await ask('Report of the optimised copy', 'Describes the new file. It may contain confidential information present in that copy.', [['Export','',true]]); if (k!==0 || !alive(tok)) return;
    prog(true, 'Analysing the copy…'); try { const r=(await runTool('inspect', IS.opt.bytes, {name:base()+'-optimised.pdf'})).report; if (!alive(tok)) return;
      return saveOut(base()+'-optimised-report.md', new TextEncoder().encode(PDFTools.report(r, IS.opt.stats)), 'text/markdown'); }
    catch(e){ if (alive(tok) && !e.cancelled) info('Could not analyse the copy', e.user||''); } finally { if (alive(tok)) prog(false); } return; }
  if (a==='meta'){ const e={title:$('mTitle').value.trim(), author:$('mAuthor').value.trim(), subject:$('mSubject').value.trim(), keywords:$('mKeywords').value.trim()};
    const I=IS.R.info, changed={}; for (const [k,key] of [['title','Title'],['author','Author'],['subject','Subject'],['keywords','Keywords']]) if ((e[k]||'') !== ((S.meta&&k in S.meta ? S.meta[k] : I[key])||'')) changed[k]=e[k];
    if (!Object.keys(changed).length) return toast('Nothing changed');
    if (IS.src.scope!=='current' || IS.src.epoch!==epoch) return info('The document changed', 'Close and reopen the inspector.');
    if (!(await signedOk('Changing the metadata'))) return;
    const xs = await PDFTools.xmpStatus(S.srcs[0].bytes); if (!alive(tok)) return;
    if (xs==='unsupported' && (await ask('XMP cannot be edited', 'This PDF\'s XMP is in a format I cannot change safely. Only the Info dictionary changes, and the two will differ.', [['Change only Info','',false]]))!==0) return;
    if (!alive(tok)) return;
    snap(); S.meta={...(S.meta||{}), ...changed}; toast('Metadata changed. Tap Save to keep it.'); return; }
  if (a==='prev'){ const o=IS.o; if (!Object.values(o.ops).some(Boolean)) return info('Nothing to preview', 'Tick at least one cleaning option (for example "Black and white"), then tap Preview cleaning.');
    const pg = arg ?? IS.prev?.page ?? (IS.R.pages.find(p=>p.scanImages===1)?.n ?? 1)-1;
    return exclusive('tools', async () => { prog(true,'Preparing the preview…');
      try { if (!(await freshSession(tok))) return; const r=await runTool('preview', IS.src.bytes, {page:pg, clean:{ops:o.ops, strength:o.strength}}); if (!alive(tok)) return;
        IS.prev?.urls?.forEach(u=>URL.revokeObjectURL(u));
        IS.prev = r.none||r.skip ? {...r, page:pg} : {...r, page:pg, urls:[URL.createObjectURL(new Blob([r.before],{type:'image/jpeg'})), URL.createObjectURL(new Blob([r.after],{type:'image/jpeg'}))]};
        render(); $('oPrev')?.scrollIntoView({block:'start'});
        if (r.none) info('No scan on this page', `Page ${pg+1} has no scanned image to clean.${r.pages?.length ? ' Pick a scanned page in the list under Clean up scans.' : ''}`);
        else if (r.skip) info('Cannot preview this page', r.skip); }
      catch(e){ if (alive(tok) && !e.cancelled) info('Preview failed', e.user||'Could not process this page.'); }
      finally { if (alive(tok)) prog(false); } }); }
  if (a==='opt'){ const o=IS.o, ll=o.preset==='lossless', opts={preset:o.preset, ppi:o.ppi, print:o.print==='custom' ? [o.pw,o.ph] : o.print, clean:!ll && Object.values(o.ops).some(Boolean) ? {ops:o.ops, strength:o.strength} : null};
    if (o.preset==='custom' && !(o.ppi>=50 && o.ppi<=1200)) return info('Invalid value', 'PPI must be between 50 and 1200.');
    if (o.print==='custom' && ![o.pw,o.ph].every(v=>v>=20 && v<=2000)) return info('Invalid value', 'Width and height between 20 and 2000 mm.');
    if (!(await signedOk('Otimizar')) || !alive(tok)) return;
    return exclusive('tools', async () => { prog(true,'Preparing…');
      try { if (!(await freshSession(tok))) return; const input=IS.src.bytes; const r=await runTool('optimise', input, opts, p=>alive(tok) && prog(true, p.msg, p.total ? p.done/p.total : null)); if (!alive(tok)) return;
        IS.opt?.docsP?.then(ds=>ds.forEach(d=>d.destroy?.())).catch(()=>{}); IS.opt={bytes:r.bytes, stats:r.stats, input, name:base(), page:r.stats.changed[0]?.page||0, fx:.5, fy:.35}; IS.tab='res'; render(); }
      catch(e){ if (!alive(tok) || e.cancelled) return; info('Could not optimise', e.user || 'Something in this file prevented optimisation. The original was not changed.'); }
      finally { if (alive(tok)) prog(false); } }); }
  if (a==='saveopt'){ if (!(await toolOutputOk(IS.opt, 'equal', tok))) return; return saveOut(IS.opt.name+'-optimised.pdf', IS.opt.bytes); }
  if (a==='edit'){ if (!(await toolOutputOk(IS.opt, 'equal', tok))) return; const b=IS.opt.bytes, n=IS.opt.name+'-optimised.pdf'; if (!(await okToReplace()) || !alive(tok)) return; closeInspector();
    return exclusive('open', async()=>{ busy(true); try { await addPdf(b, n, true); S.fresh=true; S.rev++; toast('Opened. You can now recognise text (OCR) or keep editing.'); } catch(e){ info('Could not open', openErr(e)); } }); }
  if (a==='priv'){ const sel={info:$('pInfo').checked, xmp:$('pXmp').checked, private:$('pPriv').checked, comments:$('pCom').checked, attachments:$('pAtt').checked, scripts:$('pJs').checked, links:$('pLnk').checked};
    if (!Object.values(sel).some(Boolean)) return toast('Choose what to clean');
    if ((sel.comments||sel.attachments||sel.scripts||sel.links) && (await ask('Remove content?', `The ${[sel.comments&&'comments', sel.attachments&&'attachments', sel.scripts&&'scripts and actions (including form calculations)', sel.links&&'links'].filter(Boolean).join(', ')} will no longer exist in the copy.`, [['Remove in the copy','',false]]))!==0) return;
    if (!(await signedOk('Limpar')) || !alive(tok)) return;
    return exclusive('tools', async () => { prog(true,'Cleaning…');
      try { if (!(await freshSession(tok))) return; const r=await runTool('privacy', IS.src.bytes, sel, p=>alive(tok) && prog(true,p.msg)); if (!alive(tok)) return;
        IS.priv={bytes:r.bytes, done:r.done, residual:r.residual, input:IS.src.bytes, name:base()}; render(); $('inBody').scrollTop=1e6; }
      catch(e){ if (alive(tok) && !e.cancelled) info('Could not clean', e.user||'Something in this file prevented cleaning. The original was not changed.'); }
      finally { if (alive(tok)) prog(false); } }); }
  if (a==='savepriv'){ if (!(await toolOutputOk(IS.priv, 'equal', tok, true))) return; return saveOut(IS.priv.name+'-clean.pdf', IS.priv.bytes); }
}
// An inspector result may only leave if it still belongs to the session's copy and passes the independent check
// (optimised: same pages, same text; cleaned: same pages, no text that wasn't there; privacy failures always block)
async function toolOutputOk(res, policy, tok, strict){
  if (!res || res.input !== IS.src?.bytes){ info('Out-of-date result', 'The document changed after this result. Run the operation again.'); return false; }
  if (res.check) return res.check.ok || res.check.override;
  return exclusive('tools', async () => { prog(true, 'Checking the copy with a second engine…');
    let exp; try { exp = await expectedFromFile(res.input, policy, policy==='equal' && strict); if (!alive(tok)) return false;
      const c = await verifyAgainst(res.bytes, exp.pages, {strict:!!strict, rebuilt:true}); if (!alive(tok)) return false; prog(false);
      const ok = await verifiedOrAsk(c, 'the copy'); res.check = {...c, override: ok && !c.ok};
      if (ok) await revision(strict ? 'privacy' : 'optimise', res.bytes, {epoch, rev:IS.src.rev}, c); return ok; }
    catch(e){ prog(false); info('Could not check the copy', String(e?.message||e)); return false; }
    finally { exp?.close(); } }).then(v=>!!v);
}
// before/after at print scale: both files rendered with PDF.js at the same physical magnification
let rpGen=0;
async function resPreview(){
  const O=IS.opt, g=++rpGen, tok=IS.tok; if (!$('rThumb')) return;
  const ok = () => g===rpGen && alive(tok) && $('rThumb');
  try {
    O.docsP ||= Promise.all([O.input, O.bytes].map(b=>pdfjsLib.getDocument({data:b.slice(), isEvalSupported:false}).promise));
    const docs = await O.docsP; if (!ok()) return;
    $('rPage').onchange=e=>{ O.page=+e.target.value; resPreview(); };
    const [A,B]=await Promise.all(docs.map(d=>d.getPage(Math.min(O.page+1, d.numPages)))); if (!ok()) return;
    const pr = O.stats.print, v1=B.getViewport({scale:1}), pscale = (()=>{ if (!pr || pr==='orig') return 1; const pm=Array.isArray(pr)?pr.map(Number):PDFTools.PRINT[pr]; const pw=v1.width/72*25.4, ph=v1.height/72*25.4; const [a,b]=(pw>ph)===(pm[0]>pm[1])?pm:[pm[1],pm[0]]; return Math.min(a/pw,b/ph); })();
    const areaPt = 15/25.4*72/pscale;              // 15 mm of the PRINTED page, in page units
    const th=$('rThumb'), w=$('inBody').clientWidth-28, ts=Math.min(w/v1.width, 260/v1.height), tv=B.getViewport({scale:ts*dpr()});
    th.width=tv.width; th.height=tv.height; th.style.width=(tv.width/dpr())+'px';
    await B.render({canvasContext:th.getContext('2d'), viewport:tv}).promise; if (!ok()) return;
    const c=th.getContext('2d'), mm=areaPt*ts*dpr(); c.strokeStyle='#ff3d8b'; c.lineWidth=3; c.strokeRect(O.fx*th.width-mm/2, O.fy*th.height-mm/2, mm, mm);
    th.onclick=e=>{ const r=th.getBoundingClientRect(); O.fx=(e.clientX-r.left)/r.width; O.fy=(e.clientY-r.top)/r.height; resPreview(); };
    for (const [pg, id] of [[A,'rA'],[B,'rB']]){ const cv=$(id); if (!cv) return; const css=Math.floor((w-12)/2), px=css*dpr(); cv.width=cv.height=px; cv.style.width=cv.style.height=css+'px';
      const sc=px/areaPt, v=pg.getViewport({scale:sc}), ox=-(O.fx*v.width-px/2), oy=-(O.fy*v.height-px/2);
      const ctx=cv.getContext('2d'); ctx.fillStyle='#fff'; ctx.fillRect(0,0,px,px);
      await pg.render({canvasContext:ctx, viewport:pg.getViewport({scale:sc, offsetX:ox, offsetY:oy})}).promise; if (!ok()) return; }
    $('rErr').hidden = true;
  } catch(e){ if (ok()) $('rErr').hidden = false; }
}

// ---------- Lab benchmark (P0/P2/P4): the same steps, measured the same way, on any corpus ----------
// Used by the emulator experiments and the desktop tests; never reachable from the app's own screens.
// Per file: open → first page on screen, render times, an edit + export, the independent check, the
// transfer to Android (base64 vs binary), analysis and optimisation, and a PNG of page 1 for the renderer comparison.
async function bench(list, o={}){
  const out=[], now=()=>performance.now(), ms=t=>Math.round((now()-t)*10)/10;
  const firstPage = () => new Promise((res,rej) => { const t=now(); (function w(){ if (V[0]?.base) return res(); if (now()-t>60000) return rej(new Error('first page timeout')); requestAnimationFrame(w); })(); });
  for (const it of list){
    const r={name:it.name}; let t=now();
    try {
      const resp=await fetch(it.url); if (!resp.ok) throw new Error('fetch '+resp.status); const bytes=new Uint8Array(await resp.arrayBuffer()); r.fetchMs=ms(t); r.bytes=bytes.length;
      S.savedRev=S.rev; t=now(); await exclusive('open', ()=>openBytes(bytes, it.name)); r.openMs=ms(t); await firstPage(); r.firstPageMs=ms(t); r.pages=S.pages.length;
      const W=o.width||1080, rend=[];
      for (let i=0;i<Math.min(5,S.pages.length);i++){ const pg=await getPage(S.pages[i]), v1=pg.getViewport({scale:1}), vp=pg.getViewport({scale:W/v1.width});
        const c=document.createElement('canvas'); c.width=Math.round(vp.width); c.height=Math.round(vp.height); const x=c.getContext('2d'); x.fillStyle='#fff'; x.fillRect(0,0,c.width,c.height);
        const t1=now(); await pg.render({canvasContext:x, viewport:vp}).promise; rend.push(ms(t1));
        if (i===0 && o.png){ const s=o.pngWidth||600, c2=document.createElement('canvas'), v2=pg.getViewport({scale:s/v1.width}); c2.width=Math.round(v2.width); c2.height=Math.round(v2.height);
          const x2=c2.getContext('2d'); x2.fillStyle='#fff'; x2.fillRect(0,0,c2.width,c2.height); await pg.render({canvasContext:x2, viewport:v2}).promise; r.png1=c2.toDataURL('image/png'); c2.width=c2.height=0; }
        c.width=c.height=0; }
      r.renderMs=rend;
      // one ink stroke on page 1, exported and checked as a save would be
      S.pages[0].ann.push({t:'pen', c:'#c2185b', w:2, pts:[[60,60],[200,90]]}); S.rev++;
      // repeated steps: every sample is kept (…Runs) and summarised as median and max, so noise is visible
      const reps=Math.max(1, o.reps||1), runs={exportMs:[], verifyMs:[], b64RoundMs:[], binMs:[]}; let ex, v;
      for (let k=0;k<reps;k++){
        t=now(); ex=await exportPdf(S.pages, false); runs.exportMs.push(ms(t));
        t=now(); v=await verifyOut(ex.bytes, S.pages, false, false); runs.verifyMs.push(ms(t));
        if (CAPS.debug && AB?.sinkB64){ t=now(); const n=AB.sinkB64(b64of(ex.bytes)); runs.b64RoundMs.push(ms(t)); r.b64RoundOk = n===ex.bytes.length; }
        if (BIN && CAPS.debug){ t=now(); await sendBin('sink', uid('k'), ex.bytes); runs.binMs.push(ms(t)); } }
      const med = a => { const b=[...a].sort((x,y)=>x-y); return b.length ? b[Math.floor((b.length-1)/2)] : null; };
      for (const [k, a] of Object.entries(runs)) if (a.length){ r[k]=med(a); r[k.replace('Ms','MaxMs')]=Math.max(...a); r[k.replace('Ms','Runs')]=a; }
      r.outBytes=ex.bytes.length; r.verifyOk=v.ok; r.verifyProblems=v.problems; r.textChecked=v.textChecked; r.verifyPhase=v.phase;
      t=now(); const b64=b64of(ex.bytes); r.b64Ms=ms(t); r.b64Chars=b64.length;
      t=now(); await runTool('inspect', bytes, {name:it.name}); r.inspectMs=ms(t);
      if (!o.skipOptimise){ t=now(); const op1=await runTool('optimise', bytes, {preset:'standard'}); r.optimiseMs=ms(t); r.optimisedBytes=op1.bytes.length; r.optimiseVerify=op1.stats.verify.every(x=>x.ok); }
      r.heapMB = performance.memory ? Math.round(performance.memory.usedJSHeapSize/1048576) : null;
      S.pages[0].ann.pop(); S.rev++; S.savedRev=S.rev;
    } catch(e){ r.error=String(e?.message||e); console.error(e); S.savedRev=S.rev; }
    out.push(r);
  }
  return out;
}
// Lab (P4): a synthetic file of N MB sent both ways to a discarding sink; median of 3, base64 path includes decoding in Android
async function transferTest(sizes=[5,50]){ const out=[];
  for (const mb of sizes){ const b=new Uint8Array(mb*1048576); for (let i=0;i<b.length;i+=65536) crypto.getRandomValues(b.subarray(i, Math.min(i+65536, b.length)));
    const r={mb, bin:[], b64:[]};
    for (let k=0;k<3;k++){ let t=performance.now(); if (BIN) { try { await sendBin('sink', uid('k'), b); r.bin.push(Math.round(performance.now()-t)); } catch(e){ r.binErr=String(e?.message||e); } }
      if (AB?.sinkB64){ t=performance.now(); try { const n=AB.sinkB64(b64of(b)); r.b64.push(n===b.length ? Math.round(performance.now()-t) : -1); } catch(e){ r.b64Err=String(e?.message||e); } } }
    out.push(r); }
  return out; }
// Debug/Lab builds only: the binary sender is reachable by the independent QA suite (tests call sendBin directly)
if (CAPS.debug) window.sendBin = sendBin;
window.__dudu = {S, SC, SR, IS, build, transferTest, pdfjs:pdfjsLib, CAPS, verifyOut, verifyAgainst, expectedFromFile, REVS, get measured(){ return V.filter(v=>!v.est).length; }, bench: (...a)=>bench(...a), openUrl: async (url, name) => { const r=await fetch(url); if (!r.ok) throw new Error('fetch'); const b=new Uint8Array(await r.arrayBuffer()); S.savedRev=S.rev; await exclusive('open', ()=>openBytes(b, name)); }, get op(){ return op; }}; // for debugging and tests
(async () => {
  helv = await (await PDFDocument.create()).embedFont(StandardFonts.Helvetica);
  try { await showSample(); } catch(e){ console.error(e); toast('Error while starting'); }
  rw = main.clientWidth; await recoverDraft(); booting=false; readyRes(); AB?.ready?.();
  if (!dl) { try { dl = await window.claude?.use?.('downloads') ?? null; } catch { dl = null; } }
})();

// PDF Dudu — document inspector, print-aware optimiser, scan cleaner and metadata/privacy tools.
// Pure pdf-lib + browser image APIs; runs inside tools-worker.js (and the metadata part inside export-worker.js).
// Nothing leaves the device. Every finding carries a confidence: 'c' confirmed, 'i' inferred, 'u' unknown.
(function (G) {
const L = G.PDFLib;
const {PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFStream, PDFRawStream, PDFString, PDFHexString,
  PDFNumber, PDFBool, decodePDFRawStream} = L;
const N = n => PDFName.of(n);

// ---------------------------------------------------------------- small helpers
const isRef = o => o instanceof PDFRef;
const lk = (ctx, o) => isRef(o) ? ctx.lookup(o) : o;
const dictOf = o => o instanceof PDFStream ? o.dict : o instanceof PDFDict ? o : null;
const get = (ctx, d, k) => { d = dictOf(d); return d ? lk(ctx, d.get(N(k))) : undefined; };
const nm = o => o instanceof PDFName ? (o.decodeText ? o.decodeText() : o.asString().slice(1)) : null;
const num = o => o instanceof PDFNumber ? o.asNumber() : null;
const arr = o => o instanceof PDFArray ? o.asArray() : null;
function txt(o){
  if (o instanceof PDFString || o instanceof PDFHexString){ try { return o.decodeText(); } catch { return o.asString(); } }
  if (o instanceof PDFName) return nm(o);
  if (o instanceof PDFNumber) return String(o.asNumber());
  if (o instanceof PDFBool) return String(o.asBoolean ? o.asBoolean() : o.toString()==='true');
  return o == null ? null : String(o);
}
function pdfDate(s){ // D:YYYYMMDDHHmmSSOHH'mm' — without a time zone the date is local time (marked local:true)
  if (!s) return null; const m=/^D?:?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?([Zz+\-])?(\d{2})?'?(\d{2})?'?/.exec(s.trim());
  if (!m) return null; const [, y, mo='01', d='01', h='00', mi='00', se='00', z, oh='00', om='00'] = m;
  const base = `${y}-${mo}-${d}T${h}:${mi}:${se}`, iso = !z ? base : (z==='Z'||z==='z') ? base+'Z' : `${base}${z}${oh}:${om}`;
  const t = Date.parse(iso); return isNaN(t) ? null : {iso, t, local: !z};
}
function xmpDate(s){ if (!s) return null; const t=Date.parse(s.trim()); return isNaN(t) ? null : {iso:s.trim(), t}; }
const latin1 = new TextDecoder('latin1'), utf8 = new TextDecoder('utf-8');
function findAll(b, pat){ const p=[...pat].map(c=>c.charCodeAt(0)), out=[]; const f=p[0];
  for (let i=b.indexOf(f); i>=0 && i<=b.length-p.length; i=b.indexOf(f,i+1)){ let k=1; while (k<p.length && b[i+k]===p[k]) k++; if (k===p.length) out.push(i); }
  return out; }
function fnv(u8){ let h1=0x811c9dc5, h2=0x01000193; for (let i=0;i<u8.length;i++){ h1=Math.imul(h1^u8[i],16777619); h2=Math.imul(h2+u8[i],2246822519)^(h2>>>13); } return (h1>>>0).toString(16)+(h2>>>0).toString(16)+':'+u8.length; }

// Undo PNG (10–15) and TIFF (2) predictors; pdf-lib decodes Flate/LZW but leaves predictors in place.
// Strict: anything outside the specification is refused (the caller then leaves the object untouched).
function unpredict(data, parms, ctx){
  const pr = num(get(ctx, parms, 'Predictor')) ?? 1; if (pr === 1) return data;
  if (!(pr === 2 || (pr >= 10 && pr <= 15))) throw new Error('predictor');
  const colors = num(get(ctx, parms, 'Colors')) ?? 1, bpc = num(get(ctx, parms, 'BitsPerComponent')) ?? 8, cols = num(get(ctx, parms, 'Columns')) ?? 1;
  if (![colors, bpc, cols].every(v => Number.isInteger(v) && v > 0) || colors > 32 || ![1,2,4,8,16].includes(bpc) || cols > 1e6) throw new Error('predictor');
  const bpp = Math.max(1, Math.ceil(colors*bpc/8)), row = Math.ceil(colors*bpc*cols/8);
  if (pr === 2){ if (bpc !== 8 || data.length % row) throw new Error('predictor'); const out = data.slice();
    for (let o=0; o<out.length; o+=row) for (let i=bpp;i<row;i++) out[o+i]=(out[o+i]+out[o+i-bpp])&255; return out; }
  if (data.length % (row+1)) throw new Error('predictor');
  const rows = data.length/(row+1), out = new Uint8Array(rows*row); let prev = new Uint8Array(row);
  for (let r=0;r<rows;r++){
    const ft = data[r*(row+1)]; if (ft > 4) throw new Error('predictor');
    const src = data.subarray(r*(row+1)+1, (r+1)*(row+1)), cur = out.subarray(r*row,(r+1)*row);
    for (let i=0;i<row;i++){
      const a = i>=bpp ? cur[i-bpp] : 0, b = prev[i], c = i>=bpp ? prev[i-bpp] : 0; let v = src[i];
      if (ft===1) v+=a; else if (ft===2) v+=b; else if (ft===3) v+=(a+b)>>1;
      else if (ft===4){ const p=a+b-c, pa=Math.abs(p-a), pb=Math.abs(p-b), pc=Math.abs(p-c); v += (pa<=pb && pa<=pc) ? a : pb<=pc ? b : c; }
      cur[i]=v&255;
    }
    prev=cur;
  }
  return out;
}
function filters(ctx, s){ const f=get(ctx, s, 'Filter'); return f ? (arr(f) ? arr(f).map(x=>nm(lk(ctx,x))) : [nm(f)]) : []; }
const MAX_INFLATE = 120e6;            // one stream; the decoder's buffer grows by doubling, so ≤128 MiB is ever allocated
const JOB = {left: Infinity};         // cumulative decoded bytes allowed for the current job (set by each entry point)
const jobBudget = n => { JOB.left = n; };
function streamBytes(ctx, s, maxOut=MAX_INFLATE){
  if (!(s instanceof PDFStream)) return new Uint8Array(0);
  if (!(s instanceof PDFRawStream)) return s.getUnencodedContents ? s.getUnencodedContents() : s.getContents();
  const f = filters(ctx, s), parms = get(ctx, s, 'DecodeParms'); let p = parms;
  if (arr(parms)){ const ps = arr(parms).map(x=>lk(ctx,x)); if (ps.length !== f.length) throw new Error('parms');
    if (ps.slice(0,-1).some(x => x instanceof PDFDict && (num(get(ctx,x,'Predictor')) ?? 1) > 1)) throw new Error('parms'); p = ps[ps.length-1]; }
  else if (parms instanceof PDFDict && f.length > 1) throw new Error('parms');          // which stage do the parameters belong to? refuse
  // read at most maxOut+1 decoded bytes: a stream that would expand further is refused before it is allocated
  let d = f.length ? decodePDFRawStream(s).getBytes(Math.min(maxOut, MAX_INFLATE) + 1) : s.contents;
  if (d.length > Math.min(maxOut, MAX_INFLATE)) throw new Error('too-big');
  JOB.left -= d.length; if (JOB.left < 0) throw Object.assign(new Error('budget'), {user:'Este PDF exige descomprimir demasiados dados para este telemóvel. Nada foi alterado.'});
  if (p instanceof PDFDict && ['FlateDecode','Fl','LZWDecode','LZW'].includes(f[f.length-1])) d = unpredict(d, p, ctx);
  return d;
}
const IMAGE_ONLY = new Set(['DCTDecode','JPXDecode','JBIG2Decode','CCITTFaxDecode','DCT','CCF']);

// ---------------------------------------------------------------- colour spaces
function colorSpace(ctx, cs){
  cs = lk(ctx, cs);
  const n = nm(cs); if (n) return {name:n, comps:{DeviceGray:1,G:1,DeviceRGB:3,RGB:3,DeviceCMYK:4,CMYK:4,Pattern:0}[n] ?? 0};
  const a = arr(cs); if (!a) return {name:'?', comps:0};
  const kind = nm(lk(ctx, a[0]));
  if (kind==='ICCBased'){ const s=lk(ctx,a[1]); const k=num(get(ctx,s,'N'))||0; return {name:`ICCBased (${k===1?'cinzento':k===3?'RGB':k===4?'CMYK':k})`, comps:k, icc:true}; }
  if (kind==='Indexed' || kind==='I'){ const base=colorSpace(ctx,a[1]); return {name:`Indexed (${base.name})`, comps:1, indexed:true}; }
  if (kind==='CalRGB') return {name:'CalRGB', comps:3}; if (kind==='CalGray') return {name:'CalGray', comps:1};
  if (kind==='Separation') return {name:'Separation', comps:1, special:true};
  if (kind==='DeviceN') return {name:'DeviceN', comps:arr(lk(ctx,a[1]))?.length||0, special:true};
  if (kind==='Lab') return {name:'Lab', comps:3, special:true};
  return {name:kind||'?', comps:0};
}

// ---------------------------------------------------------------- content-stream interpreter
// Walks page content (and Form XObjects) tracking the transformation matrix, so every image placement
// gives its real displayed size: effective PPI = pixels / inches actually covered on the page.
const WS = new Uint8Array(256); [0,9,10,12,13,32].forEach(c=>WS[c]=1);
const DL = new Uint8Array(256); '()<>[]{}/%'.split('').forEach(c=>DL[c.charCodeAt(0)]=1);
const mul = (m, n) => [m[0]*n[0]+m[1]*n[2], m[0]*n[1]+m[1]*n[3], m[2]*n[0]+m[3]*n[2], m[2]*n[1]+m[3]*n[3], m[4]*n[0]+m[5]*n[2]+n[4], m[4]*n[1]+m[5]*n[3]+n[5]];
const PAINT = new Set(['S','s','f','F','f*','B','B*','b','b*','sh']);
function interpret(ctx, bytes, res, ctm0, out, depth, seen){
  { const xd0 = get(ctx, res, 'XObject'); if (xd0 instanceof PDFDict) (out.xdicts ||= new Set()).add(xd0); }
  const st=[]; let gs={ctm:ctm0, tr:0}; const stack=[]; let i=0; const n=bytes.length;
  const op = (o) => {
    switch (o){
      case 'q': stack.push(gs); gs={...gs}; break;
      case 'Q': if (stack.length) gs=stack.pop(); break;
      case 'cm': if (st.length>=6){ const m=st.slice(-6).map(t=>t.v); if (m.every(x=>typeof x==='number')) gs.ctm=mul(m, gs.ctm); } break;
      case 'Tr': { const v=st[st.length-1]?.v; if (typeof v==='number') gs.tr=v; break; }
      case 'Tj': case "'": case '"': case 'TJ': { const t=st[st.length-1]; const len=t?.len||0; if (gs.tr===3 || gs.tr===7 || gs.ca===0) out.inv+=len; else out.vis+=len; break; }
      case 'gs': { const nmz=st[st.length-1]?.v; if (typeof nmz==='string'){ const eg=get(ctx, get(ctx, res, 'ExtGState'), nmz.slice(1)); const ca=num(get(ctx, eg, 'ca')); if (ca!=null) gs.ca=ca; } break; }
      case 'Do': {
        const name=st[st.length-1]?.v; if (typeof name!=='string' || !name.startsWith('/')) break;
        const xd = get(ctx, res, 'XObject'), ref = xd instanceof PDFDict ? xd.get(N(name.slice(1))) : undefined, xo = lk(ctx, ref);
        if (!(xo instanceof PDFStream)) break;
        const sub = nm(get(ctx, xo, 'Subtype'));
        if (sub==='Image'){ const [a,b,c,d]=gs.ctm; out.uses.push({ref: isRef(ref)?ref.toString():null, w:Math.hypot(a,b), h:Math.hypot(c,d), area:Math.abs(a*d-b*c), ctm:gs.ctm}); }
        else if (sub==='Form'){
          if (depth>=12){ out.errors++; break; }                                       // too deep to follow: unknown, not "fine"
          const key = isRef(ref) ? ref.toString() : null; if (key && seen.has(key)){ out.errors++; break; }   // a form that draws itself
          (out.forms ||= new Set()).add(xo);
          const m = arr(get(ctx, xo, 'Matrix'))?.map(x=>num(lk(ctx,x))) || [1,0,0,1,0,0];
          const r2 = get(ctx, xo, 'Resources') || res; seen.add(key);
          try { interpret(ctx, streamBytes(ctx, xo), r2, mul(m, gs.ctm), out, depth+1, seen); } catch { out.errors++; }
          seen.delete(key);
        }
        break;
      }
      default: if (PAINT.has(o)) out.paint++;
    }
    st.length=0;
  };
  while (i<n){
    const c=bytes[i];
    if (WS[c]){ i++; continue; }
    if (c===37){ while (i<n && bytes[i]!==10 && bytes[i]!==13) i++; continue; }           // %
    if (c===40){ let d=1, len=0; i++; while (i<n && d>0){ const x=bytes[i]; if (x===92){ i+=2; len++; continue; } if (x===40) d++; else if (x===41){ d--; if (!d) break; } len++; i++; } i++; push({len}); continue; }
    if (c===60){ if (bytes[i+1]===60){ i+=2; st.push({open:'<<'}); continue; } let j=i+1, h=0; while (j<n && bytes[j]!==62){ if (!WS[bytes[j]]) h++; j++; } i=j+1; push({len:h>>1}); continue; }
    if (c===62 && bytes[i+1]===62){ i+=2; close('<<'); continue; }
    if (c===91){ i++; st.push({open:'['}); continue; }
    if (c===93){ i++; close('['); continue; }
    if (c===47){ let j=i+1; while (j<n && !WS[bytes[j]] && !DL[bytes[j]]) j++; push({v:'/'+latin1.decode(bytes.subarray(i+1,j)).replace(/#([0-9a-fA-F]{2})/g,(m,h)=>String.fromCharCode(parseInt(h,16)))}); i=j; continue; }
    let j=i; while (j<n && !WS[bytes[j]] && !DL[bytes[j]]) j++; if (j===i){ i++; continue; }
    const w=latin1.decode(bytes.subarray(i,j)); i=j;
    if (/^[+\-]?(\d+\.?\d*|\.\d+)$/.test(w)){ push({v:parseFloat(w)}); continue; }
    if (w==='true'||w==='false'||w==='null'){ push({v:w}); continue; }
    if (w==='BI'){ // inline image: read its dictionary, skip the binary data
      const p={}; let key=null;
      while (i<n){ while (i<n && WS[bytes[i]]) i++; let k=i; while (k<n && !WS[bytes[k]] && !(DL[bytes[k]] && k>i)) k++; const t=latin1.decode(bytes.subarray(i,k)); i=k;
        if (t==='ID'){ i++; break; } if (key===null) key=t; else { p[key]=t; key=null; } }
      let e=i; while (e<n-1 && !(bytes[e]===69 && bytes[e+1]===73 && (WS[bytes[e-1]]) && (e+2>=n || WS[bytes[e+2]]))) e++;
      i=e+2; const W=parseFloat(p['/W']||p['/Width']), H=parseFloat(p['/H']||p['/Height']); const [a,b,cc,d]=gs.ctm;
      out.inline.push({W, H, w:Math.hypot(a,b), h:Math.hypot(cc,d), area:Math.abs(a*d-b*cc)}); st.length=0; continue;
    }
    op(w);
  }
  function push(t){ const top=st[st.length-1]; if (top && top.open==='[' ) { (top.items=top.items||[]).push(t); } else if (top && top.open==='<<') { /* dict content */ } else st.push(t); }
  function close(kind){ // collapse an array/dict into one operand
    let k=st.length-1; while (k>=0 && st[k].open!==kind) k--; if (k<0) return;
    const items=st[k].items||[]; st.length=k; const len=items.reduce((s,t)=>s+(t.len||0),0); push({arr:items, len});
  }
}

// ---------------------------------------------------------------- page boxes and inheritance
function inherited(ctx, node, key){ let d=node, guard=0; while (d && guard++<64){ const v=d.get(N(key)); if (v!==undefined) return lk(ctx,v); d=lk(ctx, d.get(N('Parent'))); } return undefined; }
const box = (ctx, b) => { const a=arr(lk(ctx,b))?.map(x=>num(lk(ctx,x))); if (!a || a.length<4 || a.some(x=>x==null)) return null; return [Math.min(a[0],a[2]), Math.min(a[1],a[3]), Math.max(a[0],a[2]), Math.max(a[1],a[3])]; };

// ---------------------------------------------------------------- deep walk helpers
const WALK = {truncated:0};
function walkDirect(o, fn, depth=0){ // visit a value and its direct (non-reference) children
  if (o==null) return; if (depth>40){ WALK.truncated++; return; } fn(o);
  const d = dictOf(o); if (d){ for (const [, v] of d.entries()) if (!isRef(v)) walkDirect(v, fn, depth+1); return; }
  const a = arr(o); if (a) for (const v of a) if (!isRef(v)) walkDirect(v, fn, depth+1);
}
// every reference inside a value (iterative: no depth limit, so nothing reachable is ever missed)
function refsIn(o, out){ const st=[o]; let n=0; while (st.length){ const v=st.pop(); if (v==null) continue; if (++n > 2e7) throw new Error('graph');
  if (isRef(v)){ out.push(v); continue; } const d=dictOf(v); if (d){ for (const [, x] of d.entries()) st.push(x); continue; } const a=arr(v); if (a) for (const x of a) st.push(x); } }
// visit every dictionary reachable from the trailer (direct and indirect), each once
function reachableDicts(ctx, fn){
  const seen = new Set(), todo = []; const t = ctx.trailerInfo; for (const k of ['Root','Info']) if (t[k]) todo.push(t[k]);
  const seenObj = new Set();
  while (todo.length){ let v = todo.pop(); if (v==null) continue;
    if (isRef(v)){ const k=v.toString(); if (seen.has(k)) continue; seen.add(k); v = ctx.lookup(v); if (v==null) continue; }
    if (seenObj.has(v)) continue; const d = dictOf(v); if (d){ seenObj.add(v); fn(d, v); for (const [, x] of d.entries()) todo.push(x); continue; }
    const a = arr(v); if (a){ seenObj.add(v); for (const x of a) todo.push(x); } }
  return seen;
}
function nameTree(ctx, node, out, depth=0){ node=lk(ctx,node); if (!(node instanceof PDFDict) || depth>20) return;
  const names=arr(get(ctx,node,'Names')); if (names) for (let k=0;k+1<names.length;k+=2) out.push([txt(lk(ctx,names[k])), names[k+1]]);
  const kids=arr(get(ctx,node,'Kids')); if (kids) kids.forEach(k=>nameTree(ctx,k,out,depth+1)); }

// ---------------------------------------------------------------- XMP (workers have no DOMParser: careful string surgery + validation)
const xmlUn = s => s.replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'")
  .replace(/&#x([0-9a-f]+);/gi,(m,h)=>String.fromCodePoint(parseInt(h,16))).replace(/&#(\d+);/g,(m,d)=>String.fromCodePoint(+d)).replace(/&amp;/g,'&');
const xmlEsc = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const NS = {dc:'http://purl.org/dc/elements/1.1/', pdf:'http://ns.adobe.com/pdf/1.3/', xmp:'http://ns.adobe.com/xap/1.0/', rdf:'http://www.w3.org/1999/02/22-rdf-syntax-ns#'};
function nsPrefix(x, uri){ const m = new RegExp('xmlns:([A-Za-z_][\\w.-]*)\\s*=\\s*["\']'+reEsc(uri)+'["\']').exec(x); return m ? m[1] : null; }
const qn = (x, tag) => { const [p, local] = tag.split(':'); return (NS[p] && nsPrefix(x, NS[p]) || p)+':'+local; };   // the prefix really bound in this packet
function xmpGet(x, tag0){
  const tag = NS[tag0.split(':')[0]] ? qn(x, tag0) : tag0;
  const m = new RegExp('<'+reEsc(tag)+'(\\s[^>]*)?>([\\s\\S]*?)</'+reEsc(tag)+'>').exec(x);
  if (m){ const inner=m[2];
    if (/<rdf:(Alt|Seq|Bag)/.test(inner)){ const lis=[...inner.matchAll(/<rdf:li(\s[^>]*)?>([\s\S]*?)<\/rdf:li>/g)];
      if (/<rdf:Alt/.test(inner)){ const d=lis.find(l=>/x-default/.test(l[1]||''))||lis[0]; return d ? xmlUn(d[2].trim()) : null; }
      return lis.map(l=>xmlUn(l[2].trim())); }
    return xmlUn(inner.replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1').trim()); }
  const a = new RegExp('\\s'+reEsc(tag)+'\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')').exec(x);
  return a ? xmlUn(a[1] ?? a[2]) : null;
}
// Well-formedness check good enough to refuse writing a broken packet
function xmlOk(x){
  const s = x.replace(/<!--[\s\S]*?-->/g,'').replace(/<\?[\s\S]*?\?>/g,'').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g,'');
  if (/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(s)) return false;
  const st = []; for (const m of s.matchAll(/<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|<|>/g)){
    if (m[0]==='<' || m[0]==='>') return false;
    if (m[4]) continue; if (m[1]){ if (st.pop() !== m[2]) return false; } else st.push(m[2]); }
  return st.length === 0;
}
// Only simple, unambiguous packets are edited: no comments, CDATA or DOCTYPE/entities, each namespace bound once,
// each property we edit present at most once (as element, never also as attribute), titles in at most one language.
function xmpEditable(x){
  if (!x || nsPrefix(x, NS.rdf) !== 'rdf' || !/<\/rdf:RDF>/.test(x) || !xmlOk(x)) return false;
  if (/<!--|<!\[CDATA\[|<!DOCTYPE|<!ENTITY/.test(x)) return false;
  for (const uri of Object.values(NS)){ const binds = [...x.matchAll(/xmlns:([A-Za-z_][\w.-]*)\s*=\s*["']([^"']*)["']/g)].filter(m=>m[1]===nsPrefix(x, uri));
    if (new Set(binds.map(m=>m[2])).size > 1) return false; }                            // same prefix bound to different namespaces
  for (const uri of Object.values(NS)){ const pre = new Set([...x.matchAll(/xmlns:([A-Za-z_][\w.-]*)\s*=\s*["']([^"']*)["']/g)].filter(m=>m[2]===uri).map(m=>m[1]));
    if (pre.size > 1) return false; }                                                    // two prefixes for one namespace: ambiguous
  if ((x.match(/<rdf:RDF[\s>]/g)||[]).length !== 1) return false;
  for (const t of ['dc:title','dc:creator','dc:description','dc:subject','pdf:Keywords','pdf:Producer','xmp:CreatorTool','xmp:ModifyDate','xmp:MetadataDate','xmp:CreateDate']){
    const tag = qn(x, t), el = (x.match(new RegExp('<'+reEsc(tag)+'[\\s>/]', 'g'))||[]).length, at = (x.match(new RegExp('\\s'+reEsc(tag)+'\\s*=', 'g'))||[]).length;
    if (el + at > 1) return false; }
  return true;
}
// Replace/insert one property. Splices by index (no String.replace patterns), keeps other languages of an rdf:Alt.
function xmpSet(x, tag0, value, kind='simple'){
  const tag = qn(x, tag0), pre = tag.split(':')[0], uri = NS[tag0.split(':')[0]];
  const empty = value==null || value==='' || (Array.isArray(value) && !value.length);
  const splice = (i, len, s) => x.slice(0, i) + s + x.slice(i + len);
  const m = new RegExp('<'+reEsc(tag)+'(\\s[^>]*)?>([\\s\\S]*?)</'+reEsc(tag)+'>|<'+reEsc(tag)+'(\\s[^>]*)?/>').exec(x);
  if (m && kind==='alt' && empty && /<rdf:Alt/.test(m[2]||'')){   // clearing removes only the default language; other languages stay
    const open = m[0].indexOf('>')+1, inner = m[2], lis=[...inner.matchAll(/<rdf:li(\s[^>]*)?>([\s\S]*?)<\/rdf:li>/g)];
    const d = lis.find(l=>/xml:lang\s*=\s*["']x-default["']/.test(l[1]||''));
    if (lis.length > 1 && d) return splice(m.index+open, inner.length, inner.slice(0,d.index) + inner.slice(d.index+d[0].length));
  }
  if (m && kind==='alt' && !empty && /<rdf:Alt/.test(m[2]||'')){
    const open = m[0].indexOf('>')+1, inner = m[2], lis=[...inner.matchAll(/<rdf:li(\s[^>]*)?>([\s\S]*?)<\/rdf:li>/g)];
    const d = lis.find(l=>/xml:lang\s*=\s*["']x-default["']/.test(l[1]||''));
    const ni = d ? inner.slice(0,d.index) + `<rdf:li${d[1]||''}>${xmlEsc(value)}</rdf:li>` + inner.slice(d.index+d[0].length)
                 : (()=>{ const a=/<rdf:Alt(\s[^>]*)?>/.exec(inner); return inner.slice(0,a.index+a[0].length)+`<rdf:li xml:lang="x-default">${xmlEsc(value)}</rdf:li>`+inner.slice(a.index+a[0].length); })();
    return splice(m.index+open, inner.length, ni);
  }
  const el = empty ? '' :
    kind==='alt' ? `<${tag}><rdf:Alt><rdf:li xml:lang="x-default">${xmlEsc(value)}</rdf:li></rdf:Alt></${tag}>` :
    kind==='seq' || kind==='bag' ? `<${tag}><rdf:${kind==='seq'?'Seq':'Bag'}>${[].concat(value).map(v=>`<rdf:li>${xmlEsc(v)}</rdf:li>`).join('')}</rdf:${kind==='seq'?'Seq':'Bag'}></${tag}>` :
    `<${tag}>${xmlEsc(value)}</${tag}>`;
  if (m) return splice(m.index, m[0].length, el);
  const a = new RegExp('(\\s)'+reEsc(tag)+'\\s*=\\s*(?:"[^"]*"|\'[^\']*\')').exec(x);
  if (a){ if (kind==='simple' && !empty) return splice(a.index, a[0].length, `${a[1]}${tag}="${xmlEsc(value)}"`); x = splice(a.index, a[0].length, ''); }
  if (empty) return x;
  const end = x.lastIndexOf('</rdf:RDF>'); if (end < 0) throw new Error('xmp');
  return splice(end, 0, `<rdf:Description rdf:about="" xmlns:${pre}="${uri}">${el}</rdf:Description>`);
}
function readXmp(ctx, s){
  try { const b = streamBytes(ctx, s, 16e6);
    if (b[0]===0xFE && b[1]===0xFF) return new TextDecoder('utf-16be').decode(b);
    if (b[0]===0xFF && b[1]===0xFE) return new TextDecoder('utf-16le').decode(b);
    return new TextDecoder('utf-8', {fatal:true}).decode(b);
  } catch { return null; }
}
function xmpFields(x){
  const f = t => xmpGet(x, t);
  const hist = [...x.matchAll(/<rdf:li[^>]*>\s*<stEvt:[\s\S]*?<\/rdf:li>|<rdf:li\s+stEvt:[^>]*\/?>/g)].map(m=>({
    action: xmpGet(m[0],'stEvt:action'), when: xmpGet(m[0],'stEvt:when'), agent: xmpGet(m[0],'stEvt:softwareAgent')})).filter(h=>h.action||h.agent);
  const ns = [...new Set([...x.matchAll(/xmlns:([A-Za-z0-9_-]+)="/g)].map(m=>m[1]))].filter(n=>!['x','rdf'].includes(n));
  return {title:f('dc:title'), creator:[].concat(f('dc:creator')||[]), description:f('dc:description'), subject:[].concat(f('dc:subject')||[]),
    keywords:f('pdf:Keywords'), producer:f('pdf:Producer'), creatorTool:f('xmp:CreatorTool'), createDate:f('xmp:CreateDate'), modifyDate:f('xmp:ModifyDate'),
    metadataDate:f('xmp:MetadataDate'), documentID:f('xmpMM:DocumentID'), instanceID:f('xmpMM:InstanceID'), editable: xmpEditable(x),
    pdfa: f('pdfaid:part') ? `PDF/A-${f('pdfaid:part')}${(f('pdfaid:conformance')||'').toLowerCase()}` : null, history:hist, namespaces:ns};
}

// ---------------------------------------------------------------- inspection
const STD14 = /^(Times|Helvetica|Courier|Symbol|ZapfDingbats)/;
const PERMS = [[3,'imprimir'],[4,'alterar o documento'],[5,'copiar texto e imagens'],[6,'anotar e preencher'],[9,'preencher formulários'],[10,'extrair para acessibilidade'],[11,'montar (inserir/rodar páginas)'],[12,'imprimir em alta qualidade']];
const INFO_KEYS = ['Title','Author','Subject','Keywords','Creator','Producer','CreationDate','ModDate','Trapped'];

async function load(bytes, opts={}){ return PDFDocument.load(bytes, {updateMetadata:false, throwOnInvalidObject:false, ...opts}); }

// The analysis of one buffer is done once: optimise, clean and preview reuse it (each gets its own copy)
const inspMemo = new WeakMap();
async function inspect(bytes, {name='documento.pdf', fileDate=null}={}, progress=()=>{}){
  let p = inspMemo.get(bytes);
  if (!p){ p = inspectRaw(bytes, {}, progress); inspMemo.set(bytes, p); p.catch(()=>inspMemo.delete(bytes)); }
  const R = structuredClone(await p); R.file.name = name; R.file.fileDate = fileDate; jobBudget(2e9); return R;
}
async function inspectRaw(bytes, {name='documento.pdf', fileDate=null}={}, progress=()=>{}){
  jobBudget(2e9);
  const R = {file:{name, size:bytes.length, fileDate}, limits:[], pages:[], images:[], fonts:[], forensic:[], privacy:[], recs:[]};
  const head = latin1.decode(bytes.subarray(0, Math.min(1024, bytes.length)));
  R.file.header = (/%PDF-(\d\.\d)/.exec(head)||[])[1] || null;
  R.file.linearized = /\/Linearized/.test(head);
  const chain = xrefChain(bytes);
  if (chain){ R.file.revisions = Math.max(1, chain - (R.file.linearized && chain > 1 ? 1 : 0)); R.file.revisionsMethod = 'cadeia de referências (/Prev)'; }
  else { const sx = findAll(bytes, 'startxref'); R.file.revisions = Math.max(1, sx.length - (R.file.linearized ? 1 : 0)); R.file.revisionsMethod = 'estimativa (marcadores no ficheiro)'; }
  R.file.eofs = findAll(bytes, '%%EOF').map(p=>p+5);
  // Objects defined in more than one revision: earlier versions are still inside the file
  if (bytes.length < 80e6){ const s=latin1.decode(bytes); const seen=new Map(); let dup=0;
    for (const m of s.matchAll(/(?:^|[\r\n\s])(\d{1,7})\s+(\d{1,5})\s+obj\b/g)){ const k=m[1]+' '+m[2]; seen.set(k,(seen.get(k)||0)+1); if (seen.get(k)===2) dup++; }
    R.file.redefined = dup; R.file.redefinedMethod = 'estimativa'; }
  else { R.file.redefined = null; R.limits.push('Ficheiro grande: não verifiquei objetos redefinidos entre revisões.'); }

  let doc;
  try { doc = await load(bytes); }
  catch(e){
    if (/encrypt/i.test(e?.message||'') || /encrypt/i.test(e?.name||'')) { doc = await load(bytes, {ignoreEncryption:true}); }
    else throw e;
  }
  const ctx = doc.context, trailer = ctx.trailerInfo;
  // encryption
  const enc = lk(ctx, trailer.Encrypt);
  if (enc instanceof PDFDict){
    const P = num(get(ctx,enc,'P')) ?? 0, bit = b => (P >>> (b-1)) & 1;
    R.encrypted = {filter:nm(get(ctx,enc,'Filter')), v:num(get(ctx,enc,'V')), r:num(get(ctx,enc,'R')), bits:num(get(ctx,enc,'Length')) ?? (num(get(ctx,enc,'V'))===1?40:null),
      cf: nm(get(ctx, get(ctx, get(ctx,enc,'CF'), 'StdCF'), 'CFM')), allowed:PERMS.filter(([b])=>bit(b)).map(p=>p[1]), denied:PERMS.filter(([b])=>!bit(b)).map(p=>p[1])};
    R.limits.push('O PDF está cifrado: o texto dos metadados e o conteúdo das páginas não são legíveis sem a chave, por isso parte deste relatório fica como "desconhecido".');
  }
  const catalog = doc.catalog;
  R.file.version = nm(get(ctx, catalog, 'Version')) || R.file.header;
  R.lang = txt(get(ctx, catalog, 'Lang'));
  const ids = arr(lk(ctx, trailer.ID)); R.ids = ids ? ids.map(x=>{ const o=lk(ctx,x); try { return o.asString ? o.asString().replace(/[<>]/g,'') : txt(o); } catch { return '?'; } }) : [];
  // Info dictionary
  const info = lk(ctx, trailer.Info); R.info = {};
  if (info instanceof PDFDict && !R.encrypted) for (const [k,v] of info.entries()) R.info[nm(k)] = txt(lk(ctx,v));
  else if (info instanceof PDFDict) for (const [k] of info.entries()) R.info[nm(k)] = null;
  R.custom = Object.keys(R.info).filter(k=>!INFO_KEYS.includes(k));
  // XMP
  const meta = get(ctx, catalog, 'Metadata');
  R.xmp = null;
  if (meta instanceof PDFStream && !R.encrypted){ const x = readXmp(ctx, meta); if (x) R.xmp = {size:x.length, ...xmpFields(x)}; }
  else if (meta instanceof PDFStream) R.xmp = {encrypted:true};
  R.pieceInfo = !!get(ctx, catalog, 'PieceInfo');

  // objects: images, fonts, sizes, actions, page-level metadata
  const sizes = {images:0, fonts:0, content:0, attachments:0, metadata:0, other:0};
  const imgByRef = new Map(); let objMeta = 0; const actions = {}; const jsSamples = [];
  const objs = ctx.enumerateIndirectObjects();
  for (const [ref, o] of objs){
    const d = dictOf(o);
    if (o instanceof PDFStream){
      const len = o instanceof PDFRawStream ? o.contents.length : 0;
      const type = nm(get(ctx,o,'Type')), sub = nm(get(ctx,o,'Subtype'));
      if (sub==='Image'){
        sizes.images += len;
        const W=num(get(ctx,o,'Width')), H=num(get(ctx,o,'Height')), cs = get(ctx,o,'ImageMask') ? {name:'máscara 1-bit', comps:1} : colorSpace(ctx, get(ctx,o,'ColorSpace'));
        imgByRef.set(ref.toString(), {ref:ref.toString(), w:W, h:H, bpc:num(get(ctx,o,'BitsPerComponent')) ?? (get(ctx,o,'ImageMask')?1:null), cs:cs.name, comps:cs.comps,
          filter:filters(ctx,o).join('+') || 'sem compressão', bytes:len, smask:!!get(ctx,o,'SMask'), mask:!!get(ctx,o,'ImageMask'), uses:[], isSMask:false});
      }
      else if (type==='EmbeddedFile') sizes.attachments += len;
      else if (type==='Metadata'){ sizes.metadata += len; }
      else if (d.has(N('Length1')) || d.has(N('Length2')) || (sub && /Type1C|CIDFontType0C|OpenType/.test(sub))) sizes.fonts += len;
      else if (sub==='Form' || !type) sizes.content += len; else sizes.other += len;
    }
    walkDirect(o, v => { const dd = dictOf(v); if (!dd) return;
      if (dd.has(N('Metadata')) && dd !== catalog && nm(get(ctx,dd,'Type'))!=='Metadata') objMeta++;
      const s = nm(lk(ctx, dd.get(N('S')))); if (s && ['JavaScript','Launch','SubmitForm','ImportData','GoToR','GoToE','URI','ResetForm','Hide','Rendition','Movie','Sound'].includes(s)){ actions[s]=(actions[s]||0)+1;
        if (s==='JavaScript' && jsSamples.length<3){ const js=get(ctx,dd,'JS'); const t = js instanceof PDFStream ? (()=>{ try { return latin1.decode(streamBytes(ctx,js)); } catch { return '?'; } })() : txt(js); jsSamples.push((t||'').slice(0,160)); } } });
  }
  // soft masks are images too, but belong to their parent image
  for (const [, o] of objs){ const sm = o instanceof PDFStream && nm(get(ctx,o,'Subtype'))==='Image' && o.dict.get(N('SMask')); if (isRef(sm) && imgByRef.has(sm.toString())) imgByRef.get(sm.toString()).isSMask = true; }
  sizes.other += Math.max(0, bytes.length - Object.values(sizes).reduce((a,b)=>a+b,0));
  R.sizes = sizes;

  // pages
  const pages = doc.getPages(); const P = pages.length; R.file.pages = P;
  let inline = 0, interpErr = 0; const interpreted = new Set(), failedPages = new Set(), holdersRead = new Set(), uncertainPages = new Set();
  const annots = {bySub:{}, comments:0, authors:new Set(), uris:new Set(), internal:0, attach:0, widgets:0};
  for (const [pi, page] of pages.entries()){
    if (pi % 10 === 0) progress({done:pi, total:P, msg:`A analisar página ${pi+1} de ${P}`});
    const node = page.node;
    const mb = box(ctx, inherited(ctx, node, 'MediaBox')) || [0,0,612,792];
    const cb = box(ctx, inherited(ctx, node, 'CropBox')) || mb;
    const rot = ((num(inherited(ctx, node, 'Rotate')) || 0) % 360 + 360) % 360;
    const uu = num(get(ctx, node, 'UserUnit')) || 1;
    const w = (cb[2]-cb[0])*uu, h = (cb[3]-cb[1])*uu, [vw, vh] = rot % 180 ? [h, w] : [w, h];
    const out = {vis:0, inv:0, paint:0, uses:[], inline:[], errors:0, xdicts:new Set(), forms:new Set()};
    if (!R.encrypted){
      try {
        const contents = lk(ctx, node.get(N('Contents'))); const parts = contents instanceof PDFStream ? [contents] : (arr(contents)||[]).map(x=>lk(ctx,x)).filter(x=>x instanceof PDFStream);
        const bufs = parts.map(s=>streamBytes(ctx,s)); const tot = bufs.reduce((a,b)=>a+b.length+1,0), all=new Uint8Array(tot); let o=0; for (const b of bufs){ all.set(b,o); o+=b.length; all[o++]=10; }
        interpret(ctx, all, inherited(ctx, node, 'Resources'), [uu,0,0,uu,0,0], out, 0, new Set());
      } catch(e){ out.errors++; }
    }
    interpErr += out.errors; inline += out.inline.length;
    if (!out.errors && !R.encrypted){ out.xdicts.forEach(x=>interpreted.add(x)); holdersRead.add(node); out.forms.forEach(f=>holdersRead.add(f)); } else failedPages.add(pi);
    if (out.inline.length) uncertainPages.add(pi);   // inline image data can hide operator-like bytes: the page's reading is uncertain
    const pageArea = w*h; let imgCover = 0; const pimgs = [];
    for (const u of out.uses){
      const im = u.ref && imgByRef.get(u.ref); if (!im) continue;
      const wIn=u.w/72, hIn=u.h/72; const use = {page:pi, wIn, hIn, ppiX: im.w/Math.max(wIn,1e-6), ppiY: im.h/Math.max(hIn,1e-6), cover:u.area/Math.max(pageArea,1), upright: u.ctm[0]>0 && u.ctm[3]>0 && Math.abs(u.ctm[1])<1e-3*u.ctm[0] && Math.abs(u.ctm[2])<1e-3*u.ctm[3]};
      use.uniform = Math.abs(use.ppiX-use.ppiY) <= .02*Math.max(use.ppiX,use.ppiY);
      im.uses.push(use); pimgs.push(im.ref); imgCover = Math.max(imgCover, use.cover);
    }
    for (const u of out.inline){ if (u.W && u.H) pimgs.push('inline'); imgCover = Math.max(imgCover, u.area/Math.max(pageArea,1)); }
    const kind = R.encrypted ? 'desconhecido' : (imgCover >= .7 && out.vis < 20) ? (out.inv >= 20 ? 'digitalizada + OCR' : 'digitalizada') :
      (out.vis >= 20 ? (imgCover >= .7 ? 'mista' : 'digital') : (out.paint ? 'digital (só desenho)' : imgCover>0 ? 'imagem' : 'vazia'));
    // annotations
    const al = arr(get(ctx, node, 'Annots')) || []; const pa = {};
    for (const ar of al){ const a = lk(ctx, ar); if (!(a instanceof PDFDict)) continue; const sub = nm(get(ctx,a,'Subtype')) || '?';
      pa[sub]=(pa[sub]||0)+1; annots.bySub[sub]=(annots.bySub[sub]||0)+1;
      if (sub==='Widget') annots.widgets++;
      else if (sub==='Link'){ const act = get(ctx,a,'A'); const uri = txt(get(ctx, act, 'URI')); if (uri) annots.uris.add(uri); else annots.internal++; }
      else if (sub==='FileAttachment') annots.attach++;
      else if (sub!=='Popup'){ annots.comments++; const t = txt(get(ctx,a,'T')); if (t) annots.authors.add(t); }
    }
    R.pages.push({n:pi+1, wPt:vw, hPt:vh, scanImages: out.uses.filter(u=>u.area/Math.max(pageArea,1)>=.6).length, mediaBox:mb, cropBox:cb, cropDiffers: cb.some((v,k)=>Math.abs(v-mb[k])>0.5), rotate:rot, userUnit:uu,
      wMm:Math.round(vw/72*25.4), hMm:Math.round(vh/72*25.4), orientation: vw>vh ? 'horizontal' : 'vertical', size:paperName(vw,vh),
      visText:out.vis, invText:out.inv, paint:out.paint, kind, images:pimgs.length, imgCover:Math.round(imgCover*100), annots:pa});
  }
  progress({done:P, total:P, msg:'A concluir a análise'});
  if (interpErr) R.limits.push(`Não consegui ler o conteúdo de ${interpErr} página(s)/objeto(s); a resolução e o texto nessas páginas ficam por determinar.`);
  if (inline) R.limits.push(`${inline} imagem(ns) embutidas no conteúdo (inline): analisadas, mas nunca recomprimidas.`);
  // images: effective PPI from real placements
  // reverse inventory: every place that refers to each image; anything we did not interpret makes the image "untouchable"
  const xdSet = new Set(); for (const [, o] of objs) walkDirect(o, v => { const d=dictOf(v); const xv = d && d.get(N('XObject')); const xd = xv && lk(ctx, xv); if (xd instanceof PDFDict) xdSet.add(xd); });
  const holders = new Map(), other = new Set(), note = (m, k, v) => { if (!m.has(k)) m.set(k, new Set()); m.get(k).add(v); };
  // an XObject dictionary also reachable from something we did NOT read (appearance stream, pattern, Type 3 font,
  // soft mask, a form drawn only elsewhere…) may draw its images at another size there: those images are untouchable
  const unreadXd = new Set();
  for (const [, o] of objs){ const d = dictOf(o); if (!d) continue; const r = lk(ctx, d.get(N('Resources'))); if (!(r instanceof PDFDict)) continue;
    const xd = lk(ctx, r.get(N('XObject'))); if (!(xd instanceof PDFDict)) continue;
    const isTree = nm(d.get(N('Type')))==='Pages' && !failedPages.size;                    // inherited by pages that were all read
    if (!holdersRead.has(o) && !holdersRead.has(d) && !isTree) unreadXd.add(xd); }
  for (const [, o] of objs) walkDirect(o, v => { const d = dictOf(v); if (!d) return; const isXd = xdSet.has(d) || xdSet.has(v);
    for (const [k, x] of d.entries()) if (isRef(x) && imgByRef.has(x.toString())){ if (isXd) note(holders, x.toString(), d); else if (!['SMask','Mask'].includes(nm(k))) other.add(x.toString()); } });
  for (const im of imgByRef.values()){
    if (im.isSMask) continue;
    const hs = [...(holders.get(im.ref)||[])];
    const unread = hs.some(h=>unreadXd.has(h)), uncertain = im.uses.some(u=>uncertainPages.has(u.page));
    im.complete = im.uses.length > 0 && !other.has(im.ref) && hs.every(h=>interpreted.has(h)) && !unread && !uncertain && !im.uses.some(u=>failedPages.has(u.page));
    im.unknownWhy = im.complete ? null : !im.uses.length ? 'não encontrei onde é desenhada' : other.has(im.ref) ? 'também é usada fora das páginas (miniatura, alternativa…)' :
      uncertain ? 'está numa página com imagens inline, cuja leitura é incerta' : 'também é usada em anotações, padrões ou conteúdo que não analisei'; 
    const ppis = im.uses.map(u=>Math.min(u.ppiX,u.ppiY)); im.minPpi = ppis.length ? Math.round(Math.min(...ppis)) : null; im.maxPpi = ppis.length ? Math.round(Math.max(...ppis)) : null;
    im.maxCover = im.uses.length ? Math.max(...im.uses.map(u=>u.cover)) : 0;
    R.images.push(im);
  }
  R.inlineImages = inline;
  // duplicates (same bytes and same image parameters)
  const groups = new Map();
  for (const [ref, o] of objs){ if (!(o instanceof PDFRawStream)) continue; if (nm(get(ctx,o,'Subtype'))!=='Image') continue;
    const k = o.contents.length+'|'+await digest(o.contents)+'|'+imgParams(ctx,o); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(ref.toString()); }
  R.duplicates = [...groups.values()].filter(g=>g.length>1);
  // fonts
  for (const [ref, o] of objs){
    if (!(o instanceof PDFDict) || nm(get(ctx,o,'Type'))!=='Font') continue;
    const sub = nm(get(ctx,o,'Subtype')); if (sub==='CIDFontType0' || sub==='CIDFontType2') continue;   // reported through their Type0 parent
    const base = nm(get(ctx,o,'BaseFont')) || txt(get(ctx,o,'Name')) || '(sem nome)';
    let fd = get(ctx,o,'FontDescriptor'); if (sub==='Type0'){ const df = lk(ctx, arr(get(ctx,o,'DescendantFonts'))?.[0]); fd = get(ctx, df, 'FontDescriptor'); }
    const embedded = sub==='Type3' || !!(fd && (get(ctx,fd,'FontFile') || get(ctx,fd,'FontFile2') || get(ctx,fd,'FontFile3')));
    R.fonts.push({ref:ref.toString(), name:base.replace(/^[A-Z]{6}\+/,''), subset:/^[A-Z]{6}\+/.test(base), type:sub, embedded, standard: !embedded && STD14.test(base)});
  }
  // forms and signatures
  const acro = get(ctx, catalog, 'AcroForm');
  R.forms = {present:false, total:0, byType:{}, xfa:false, signatures:[]};
  if (acro instanceof PDFDict){
    R.forms.present = true; R.forms.xfa = !!get(ctx, acro, 'XFA');
    const visit = (f, inhFT, depth=0) => { f = lk(ctx,f); if (!(f instanceof PDFDict) || depth>30) return;
      const ft = nm(get(ctx,f,'FT')) || inhFT; const kids = arr(get(ctx,f,'Kids'));
      const named = f.has(N('T')); const kidFields = kids && kids.some(k=>lk(ctx,k)?.has?.(N('T')));
      if (named && !kidFields){ R.forms.total++; R.forms.byType[ft||'?']=(R.forms.byType[ft||'?']||0)+1;
        if (ft==='Sig'){ const v = get(ctx,f,'V'); const s = {field:txt(get(ctx,f,'T')), signed: v instanceof PDFDict};
          if (s.signed){ s.subFilter = nm(get(ctx,v,'SubFilter')); s.when = pdfDate(txt(get(ctx,v,'M')))?.iso || txt(get(ctx,v,'M')); s.name = txt(get(ctx,v,'Name')); s.reason = txt(get(ctx,v,'Reason'));
            s.kind = nm(get(ctx,v,'Type'))==='DocTimeStamp' ? 'carimbo temporal' : 'assinatura';
            const br = arr(get(ctx,v,'ByteRange'))?.map(x=>num(lk(ctx,x))); s.coverage = byteRange(br, bytes); s.coversWholeFile = s.coverage==='inteiro'; }
          R.forms.signatures.push(s); } }
      if (kids) kids.forEach(k=>visit(k, ft, depth+1)); };
    (arr(get(ctx, acro, 'Fields'))||[]).forEach(f=>visit(f, null));
  }
  R.forms.docmdp = !!get(ctx, get(ctx, catalog, 'Perms'), 'DocMDP');
  // attachments
  R.attachments = [];
  const names = get(ctx, catalog, 'Names');
  R.associated = (arr(get(ctx, catalog, 'AF'))||[]).length;
  const ef = []; nameTree(ctx, get(ctx, names, 'EmbeddedFiles'), ef);
  for (const [n, spec] of ef){ const fs = lk(ctx, spec); const efd = get(ctx, get(ctx, fs, 'EF'), 'F') || get(ctx, get(ctx, fs, 'EF'), 'UF');
    const size = num(get(ctx, get(ctx, efd, 'Params'), 'Size')) ?? (efd instanceof PDFRawStream ? efd.contents.length : null);
    R.attachments.push({name: txt(get(ctx,fs,'UF')) || txt(get(ctx,fs,'F')) || n, size, desc: txt(get(ctx,fs,'Desc'))}); }
  const js = []; nameTree(ctx, get(ctx, names, 'JavaScript'), js);
  const oa = get(ctx, catalog, 'OpenAction');
  R.scripts = {docJs: js.length, openAction: oa instanceof PDFDict ? nm(get(ctx,oa,'S')) : (arr(oa) ? 'GoTo' : null), docAA: !!get(ctx, catalog, 'AA'), actions, samples: jsSamples};
  // layers
  const ocp = get(ctx, catalog, 'OCProperties'); R.layers = {total:0, hidden:[], names:[]};
  if (ocp instanceof PDFDict){ const ocgs = (arr(get(ctx,ocp,'OCGs'))||[]); R.layers.total = ocgs.length; const off = new Set((arr(get(ctx, get(ctx,ocp,'D'), 'OFF'))||[]).map(r=>r.toString()));
    for (const g of ocgs){ const nmz = txt(get(ctx, lk(ctx,g), 'Name')) || '(sem nome)'; R.layers.names.push(nmz); if (off.has(g.toString())) R.layers.hidden.push(nmz); } }
  R.outlines = !!get(ctx, catalog, 'Outlines');
  R.annots = {bySub:annots.bySub, comments:annots.comments, authors:[...annots.authors], uris:[...annots.uris], internalLinks:annots.internal, attachAnnots:annots.attach, widgets:annots.widgets};
  R.objMetadata = objMeta;

  // earlier revisions: parse each one (object streams included) and compare with the final file
  R.file.older = [];
  if (R.file.revisions > 1 && (bytes.length >= 40e6 || R.file.eofs.length > 7)) R.file.olderLimited = true;
  if (R.file.revisions > 1 && bytes.length < 40e6 && !R.encrypted){
    const fin = new Map(); for (const [ref, o] of objs) fin.set(ref.toString(), sig(o));
    let changed = new Set();
    for (const end of R.file.eofs.slice(0, -1).slice(-6)){
      try { const old = await load(bytes.subarray(0, end)), oc = old.context; const oi = lk(oc, oc.trailerInfo.Info); const rev = {end, info:{}};
        if (oi instanceof PDFDict) for (const k of ['Title','Author','Subject','Keywords','Creator','Producer']){ const v = txt(lk(oc, oi.get(N(k)))); if (v != null && v !== R.info[k]) rev.info[k] = v; }
        for (const [ref, o] of oc.enumerateIndirectObjects()){ const k = ref.toString(); if (!fin.has(k) || fin.get(k) !== sig(o)) changed.add(k); }
        R.file.older.push(rev);
      } catch {}
    }
    R.file.redefined = changed.size; R.file.redefinedMethod = 'comparação das revisões';
  }
  summarise(R);
  return R;
}
function sig(o){ return o instanceof PDFRawStream ? o.dict.toString()+'#'+fnv(o.contents) : String(o); }
// ByteRange: [0 a b c] with the Contents hex string between a and b; 'inteiro' only if it reaches the end of the file
function byteRange(br, b){ if (!br || br.length!==4 || br.some(v=>!Number.isInteger(v) || v<0)) return 'malformado'; const [a,l1,o2,l2]=br;
  if (a!==0 || l1<=0 || o2<=l1 || o2+l2>b.length || b[l1]!==0x3C || b[o2-1]!==0x3E) return 'malformado'; return o2+l2===b.length ? 'inteiro' : 'revisão anterior'; }
// Number of xref sections following startxref → /Prev (classic tables and xref streams); null if it cannot be followed
function xrefChain(b){
  const sx = findAll(b, 'startxref'); if (!sx.length) return null;
  const tail = latin1.decode(b.subarray(sx[sx.length-1], Math.min(b.length, sx[sx.length-1]+64))); const m = /startxref\s+(\d+)/.exec(tail); if (!m) return null;
  let off = +m[1], n = 0; const seen = new Set();
  while (true){
    if (off < 0 || off >= b.length || seen.has(off) || n >= 1000) return null;   // offset outside the file, a cycle or absurd length: unknown, not a count
    seen.add(off); n++;
    const s = latin1.decode(b.subarray(off, Math.min(b.length, off+65536)));
    let dict;
    if (/^\s*xref/.test(s)){ const t = s.indexOf('trailer'); if (t<0) return null; dict = s.slice(t, t+4096); }
    else if (/^\s*\d+\s+\d+\s+obj/.test(s)){ const e = s.indexOf('stream'); if (e<0) return null; dict = s.slice(0, e); }
    else return null;
    if (/\/XRefStm\s+\d+/.test(dict)) return null;                      // hybrid file: its history is not followed here
    const p = /\/Prev\s+(\d+)/.exec(dict); if (!p) break; off = +p[1]; }
  return n;
}
function imgParams(ctx, o){ return ['Width','Height','BitsPerComponent','ColorSpace','Filter','DecodeParms','Decode','ImageMask','SMask','Mask'].map(k=>{ const v=o.dict.get(N(k)); return v ? v.toString() : ''; }).join(';'); }
async function digest(u8){ try { const h = await crypto.subtle.digest('SHA-256', u8); return [...new Uint8Array(h)].slice(0,12).map(b=>b.toString(16).padStart(2,'0')).join(''); } catch { let x=0; for (let i=0;i<u8.length;i+=97) x=(x*31+u8[i])|0; return String(x); } }
const PAPERS = {A3:[297,420], A4:[210,297], A5:[148,210], A6:[105,148], A2:[420,594], Letter:[215.9,279.4], Legal:[215.9,355.6]};
function paperName(w,h){ const a=[w,h].map(x=>x/72*25.4).sort((x,y)=>x-y); for (const [k,[pw,ph]] of Object.entries(PAPERS)) if (Math.abs(a[0]-pw)<4 && Math.abs(a[1]-ph)<4) return k; return `${Math.round(a[0])}×${Math.round(a[1])} mm`; }

// Plain-language summary, privacy report and forensic indicators (PT)
function summarise(R){
  const I = R.info, X = R.xmp || {};
  const scans = R.pages.filter(p=>/digitalizada/.test(p.kind)).length, digital = R.pages.filter(p=>/^(digital$|digital \(|mista)/.test(p.kind)).length;
  R.summary = {scans, digital, ocrPages: R.pages.filter(p=>p.kind==='digitalizada + OCR').length, searchable: R.pages.filter(p=>p.visText>=20 || p.invText>=20).length};
  const big = R.images.filter(i=>i.minPpi && i.minPpi > 330), low = R.images.filter(i=>i.minPpi && i.minPpi < 200 && i.maxCover > .1);
  const imgShare = R.file.size ? R.sizes.images / R.file.size : 0;
  if (R.encrypted) R.recs.push('Este PDF está cifrado: posso mostrar a proteção, mas não otimizá-lo nem limpá-lo.');
  if (big.length){ const px = big.reduce((s,i)=>s+i.w*i.h,0), after = big.reduce((s,i)=>s+i.w*i.h*Math.min(1,(300/i.minPpi)**2),0);
    R.recs.push(`Este documento contém ${big.length} imagem(ns) com resolução acima do necessário (até ${Math.max(...big.map(i=>i.maxPpi))} PPI). Para impressão normal a 300 PPI, cerca de ${Math.round((1-after/px)*100)}% dos píxeis dessas imagens são dispensáveis.`); }
  else if (R.images.length && !low.length) R.recs.push('As imagens já estão adequadas para impressão a 300 PPI no tamanho atual da página.');
  if (low.length) R.recs.push(`${low.length} imagem(ns) têm menos de 200 PPI no tamanho da página: a impressão pode sair pouco nítida. Comprimir mais pode reduzir a legibilidade.`);
  if (R.duplicates.length) R.recs.push(`Há ${R.duplicates.reduce((s,g)=>s+g.length-1,0)} imagem(ns) repetidas guardadas mais de uma vez: podem ser juntadas sem perda.`);
  if (imgShare < .3 && !big.length && R.file.size > 2e6) R.recs.push(`A maior parte do tamanho não são imagens (${Math.round(imgShare*100)}%): ver detalhes técnicos (tipos de letra, anexos ou conteúdo).`);
  const personal = [I.Author, ...(X.creator||[]), ...R.annots.authors].filter(Boolean);
  if (personal.length) R.recs.push('Este documento contém nomes de pessoas nos metadados ou nos comentários.');
  if (R.forms.signatures.some(s=>s.signed)) R.recs.push('Este documento tem assinaturas digitais: editar, otimizar ou limpar metadados torna-as inválidas.');
  if (R.file.revisions > 1) R.recs.push(`Este documento parece ter ${R.file.revisions} revisões (gravações incrementais; ${R.file.revisionsMethod}): versões anteriores podem continuar dentro do ficheiro.`);
  if (!big.length && !R.duplicates.length && !R.encrypted && R.images.length) R.recs.push('Não encontrei oportunidades significativas de otimização das imagens.');
  if (!R.images.length && !R.encrypted) R.recs.push('Não há imagens: o documento é texto/vetorial, por isso otimizar quase não reduz o tamanho.');

  // privacy
  const P = R.privacy, add = (cat, text, values, k='c') => P.push({cat, text, values:(values||[]).filter(Boolean), k});
  if (I.Author) add('autor', 'Autor nos metadados', [I.Author]);
  if (X.creator?.length) add('autor', 'Autor no XMP (dc:creator)', X.creator);
  if (R.annots.authors.length) add('autor', 'Autores de comentários', R.annots.authors);
  const org = R.custom.filter(k=>/company|organi[sz]ation|empresa|manager|dept|department/i.test(k)).map(k=>`${k}: ${I[k]}`);
  if (org.length) add('organização', 'Organização nos metadados', org);
  const sw = [I.Creator, I.Producer, X.creatorTool, X.producer, ...(X.history||[]).map(h=>h.agent)].filter(Boolean);
  if (sw.length) add('software', 'Programas usados para criar/editar', [...new Set(sw)]);
  if (R.custom.length) add('oculto', 'Campos de metadados personalizados', R.custom.map(k=>`${k}: ${I[k] ?? '?'}`));
  if (R.xmp && !R.xmp.encrypted) add('oculto', `Metadados XMP (${R.xmp.size} caracteres${X.history?.length ? `, histórico com ${X.history.length} eventos` : ''})`, X.namespaces.map(n=>'esquema '+n));
  if (R.objMetadata) add('oculto', `Metadados XMP dentro de ${R.objMetadata} objeto(s) (imagens, páginas…)`, []);
  if (R.pieceInfo) add('oculto', 'Dados privados de aplicações (PieceInfo)', []);
  if (R.ids.length) add('oculto', 'Identificadores do documento', R.ids.map(x=>x.slice(0,16)+'…'), 'c');
  if (R.annots.comments) add('comentários', `${R.annots.comments} comentário(s)/anotação(ões)`, Object.entries(R.annots.bySub).filter(([k])=>!['Widget','Link','Popup'].includes(k)).map(([k,v])=>`${k}: ${v}`));
  if (R.attachments.length || R.annots.attachAnnots) add('anexos', `${R.attachments.length + R.annots.attachAnnots} anexo(s)`, R.attachments.map(a=>`${a.name}${a.size!=null?` (${a.size} bytes)`:''}`));
  if (R.layers.hidden.length) add('conteúdo oculto', 'Camadas escondidas', R.layers.hidden);
  if (R.pages.some(p=>p.cropDiffers)) add('conteúdo oculto', 'Páginas recortadas (CropBox): pode haver conteúdo fora da área visível', R.pages.filter(p=>p.cropDiffers).map(p=>'página '+p.n), 'i');
  if (R.file.revisions > 1) add('revisões', `${R.file.revisions} revisões no ficheiro${R.file.redefined ? `; ${R.file.redefined} objeto(s) com versões anteriores guardadas` : ''}`, (R.file.older||[]).flatMap(o=>Object.entries(o.info).map(([k,v])=>`versão anterior, ${k}: ${v}`)), R.file.redefined ? 'c' : 'i');
  if (R.annots.uris.length) add('ligações', 'Ligações externas', R.annots.uris.slice(0,30));
  const actN = Object.entries(R.scripts.actions).filter(([k])=>k!=='URI'); if (R.scripts.docJs || actN.length) add('scripts', 'JavaScript ou ações executáveis', [`scripts do documento: ${R.scripts.docJs}`, ...actN.map(([k,v])=>`${k}: ${v}`)]);

  // forensic indicators — never proof
  const F = R.forensic, f = (text, k='c', level='info') => F.push({text, k, level});
  const cd = pdfDate(I.CreationDate), md = pdfDate(I.ModDate);
  if (cd && md && md.t < cd.t - 60e3) f(`Data de modificação (${md.iso}) anterior à de criação (${cd.iso}).`, 'c', 'warn');
  if (cd && md && md.t - cd.t > 60e3) f(`Modificado depois de criado: ${cd.iso} → ${md.iso}.`);
  if (R.file.revisions > 1) f(`${R.file.revisions} secções de referências: gravações incrementais (alterações acrescentadas ao fim do ficheiro; ${R.file.revisionsMethod}).`, /cadeia/.test(R.file.revisionsMethod) ? 'c' : 'i', 'warn');
  if (R.file.redefined) f(`${R.file.redefined} objeto(s) com versões anteriores ainda dentro do ficheiro${R.file.redefinedMethod==='estimativa'?' (estimativa)':''}.`, R.file.redefinedMethod==='estimativa' ? 'i' : 'c', 'warn');
  if (cd?.local || md?.local) f('Datas sem fuso horário: mostradas como hora local, podem estar desfasadas.', 'c');
  if (R.forms.docmdp) f('Documento certificado (DocMDP): o autor definiu que alterações são permitidas.', 'c');
  if (R.file.olderLimited) f('Só comparei as últimas 6 revisões (ou o ficheiro é grande demais para comparar).', 'c');
  if (X && !X.encrypted && R.xmp){
    const cmp = (label, a, b) => { if (a && b && String(a).trim() !== String(b).trim()) f(`${label} difere entre o Info ("${a}") e o XMP ("${b}").`, 'c', 'warn'); };
    cmp('Título', I.Title, X.title); cmp('Autor', I.Author, X.creator?.join('; ')); cmp('Produtor', I.Producer, X.producer); cmp('Programa de criação', I.Creator, X.creatorTool);
    const xc = xmpDate(X.createDate), xm = xmpDate(X.modifyDate);
    if (cd && xc && Math.abs(cd.t - xc.t) > 120e3) f(`Data de criação difere entre o Info e o XMP (${cd.iso} / ${X.createDate}).`, 'c', 'warn');
    if (md && xm && Math.abs(md.t - xm.t) > 120e3) f(`Data de modificação difere entre o Info e o XMP (${md.iso} / ${X.modifyDate}).`, 'c', 'warn');
    const agents = [...new Set((X.history||[]).map(h=>h.agent).filter(Boolean))]; if (agents.length > 1) f(`O histórico XMP regista vários programas: ${agents.join(', ')}.`);
  }
  if (I.Creator && I.Producer && I.Creator !== I.Producer) f(`Criado com "${I.Creator}" e produzido por "${I.Producer}".`);
  for (const s of R.forms.signatures.filter(s=>s.signed)){
    f(`${s.kind==='carimbo temporal'?'Carimbo temporal':'Assinatura digital'} detetada em "${s.field}"${s.name?` (${s.name})`:''}${s.when?`, ${s.when}`:''}. Não foi validada criptograficamente.`, 'c');
    if (s.coverage === 'revisão anterior') f(`A assinatura "${s.field}" cobre uma versão anterior do ficheiro: houve gravações depois de assinar (podem ser legítimas, por exemplo outra assinatura).`, 'c', 'warn');
    if (s.coverage === 'malformado') f(`A assinatura "${s.field}" tem um ByteRange inválido: não é possível dizer que parte do ficheiro cobre.`, 'c', 'warn');
  }
  if (!F.length) f('Nenhum indicador relevante encontrado.', 'c');
  R.forensicNote = 'Os metadados podem ser alterados por qualquer pessoa. Estes indicadores não provam autenticidade, falsificação ou fraude.';
}

// ---------------------------------------------------------------- metadata editing (Info + XMP kept consistent)
function setInfo(ctx, info, key, val){ if (val==null || val==='') info.delete(N(key)); else info.set(N(key), PDFHexString.fromText(String(val))); }
function infoDict(doc){ const ctx=doc.context; let info = lk(ctx, ctx.trailerInfo.Info); if (!(info instanceof PDFDict)){ info = ctx.obj({}); ctx.trailerInfo.Info = ctx.register(info); } return info; }
function writeXmp(doc, x){ const ctx=doc.context, cat=doc.catalog; const s = PDFRawStream.of(ctx.obj({Type:'Metadata', Subtype:'XML'}), new TextEncoder().encode(x)); s.dict.set(N('Length'), PDFNumber.of(s.contents.length));
  const cur = cat.get(N('Metadata')); if (isRef(cur)) ctx.assign(cur, s); else cat.set(N('Metadata'), ctx.register(s)); }
const pdfDateStr = d => { const p=n=>String(n).padStart(2,'0'); return `D:${d.getUTCFullYear()}${p(d.getUTCMonth()+1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`; };
// edits: {title, author, subject, keywords} (only keys present are changed); touch: update modification dates
function applyMeta(doc, edits, {touch=true, producer=null}={}){
  const ctx = doc.context, info = infoDict(doc), now = new Date(), report = {xmp:'ausente'};
  const map = {title:'Title', author:'Author', subject:'Subject', keywords:'Keywords'};
  for (const [k, key] of Object.entries(map)) if (edits && k in edits) setInfo(ctx, info, key, edits[k]);
  if (producer && !info.has(N('Producer'))) setInfo(ctx, info, 'Producer', producer);
  if (touch) info.set(N('ModDate'), PDFString.of(pdfDateStr(now)));
  const meta = get(ctx, doc.catalog, 'Metadata');
  if (meta instanceof PDFStream){
    let x = readXmp(ctx, meta);
    try {
      if (!x || !xmpEditable(x)) throw new Error('xmp');
      if (edits){
        if ('title' in edits) x = xmpSet(x, 'dc:title', edits.title, 'alt');
        if ('author' in edits) x = xmpSet(x, 'dc:creator', edits.author ? [edits.author] : null, 'seq');
        if ('subject' in edits) x = xmpSet(x, 'dc:description', edits.subject, 'alt');
        if ('keywords' in edits){ x = xmpSet(x, 'pdf:Keywords', edits.keywords); if (xmpGet(x,'dc:subject')!=null) x = xmpSet(x, 'dc:subject', (edits.keywords||'').split(/[;,]/).map(s=>s.trim()).filter(Boolean), 'bag'); }
      }
      if (touch){ const iso = now.toISOString().replace(/\.\d{3}Z$/,'Z'); x = xmpSet(x, 'xmp:ModifyDate', iso); if (xmpGet(x,'xmp:MetadataDate')!=null || edits) x = xmpSet(x, 'xmp:MetadataDate', iso); }
      if (!xmlOk(x)) throw new Error('xmp');                 // never write a broken packet
      writeXmp(doc, x); report.xmp = 'atualizado';
    } catch { report.xmp = 'não atualizado (XMP num formato que não sei editar com segurança)'; }
  }
  return report;
}
// 'none' | 'ok' | 'unsupported' — lets the UI warn before an edit that could only change the Info dictionary
async function xmpStatus(bytes){ try { const d = await load(bytes, {ignoreEncryption:true}), m = get(d.context, d.catalog, 'Metadata'); if (!(m instanceof PDFStream)) return 'none'; return xmpEditable(readXmp(d.context, m)) ? 'ok' : 'unsupported'; } catch { return 'unsupported'; } }
// cheap check for a signature dictionary anywhere in the bytes (used for every source of a merged document)
function quickSigned(bytes){ return findAll(bytes, '/ByteRange').length > 0; }
// Copy descriptive metadata from a source document into a rebuilt one (pages extracted, merged or reordered)
function copyInfo(fromDoc, toDoc){
  const fi = lk(fromDoc.context, fromDoc.context.trailerInfo.Info), ti = infoDict(toDoc);
  for (const k of ['Producer','Creator','CreationDate','ModDate']) ti.delete(N(k));
  if (fi instanceof PDFDict) for (const k of ['Title','Author','Subject','Keywords','Creator','CreationDate']){ const v = lk(fromDoc.context, fi.get(N(k))); if (v instanceof PDFString || v instanceof PDFHexString) ti.set(N(k), PDFHexString.fromText(txt(v))); }
}

// ---------------------------------------------------------------- privacy cleaning
// What is executable or attached, found by walking everything reachable (action chains via /Next included)
const RISKY = {scripts:['JavaScript','Launch','SubmitForm','ImportData','GoToR','GoToE','RichMediaExecute','Rendition'], links:['URI'], attachments:['GoToE']};
const MEDIA_ANNOTS = new Set(['FileAttachment','RichMedia','Screen','Movie','Sound','3D']);
function audit(doc){
  const ctx = doc.context, a = {actions:{}, embedded:0, filespecsEF:0, af:0, pieceInfo:0, metadata:0, mediaAnnots:0, comments:0, uriLinks:0};
  reachableDicts(ctx, (d, holder) => {
    const s = nm(lk(ctx, d.get(N('S')))); if (s && (d.has(N('Type')) ? nm(lk(ctx,d.get(N('Type'))))==='Action' : true) && /^[A-Z]/.test(s) && ['JavaScript','Launch','SubmitForm','ImportData','GoToR','GoToE','URI','RichMediaExecute','Rendition','GoTo','Named','ResetForm','Hide','Thread','Sound','Movie','SetOCGState','Trans','GoTo3DView'].includes(s)) a.actions[s]=(a.actions[s]||0)+1;
    const t = nm(lk(ctx, d.get(N('Type')))); if (t==='EmbeddedFile') a.embedded++; if (t==='Metadata' || d.has(N('Metadata'))) a.metadata++;
    if (d.has(N('EF'))) a.filespecsEF++; if (d.has(N('AF'))) a.af++; if (d.has(N('PieceInfo'))) a.pieceInfo++;
    const sub = nm(lk(ctx, d.get(N('Subtype')))); if (t!=='XObject' && sub && MEDIA_ANNOTS.has(sub) && d.has(N('Rect'))) a.mediaAnnots++;
  });
  return a;
}
// Rebuild an action chain keeping only allowed actions (GoTo, Named…); returns the new head or null
function cleanChain(ctx, act, bad){
  const keep = [], stack = [act], seen = new Set(); let n = 0;
  while (stack.length){ if (n++ >= 500) throw Object.assign(new Error('chain'), {user:'Este PDF tem uma cadeia de ações demasiado longa para limpar com segurança. Nada foi gravado.'});
    let v = stack.shift(); const key = isRef(v) ? v.toString() : null; if (key){ if (seen.has(key)) continue; seen.add(key); }
    const d = lk(ctx, v); if (!(d instanceof PDFDict)) continue;
    const next = d.get(N('Next')); const nexts = next ? (arr(lk(ctx,next)) || [next]) : [];
    if (!bad.has(nm(lk(ctx, d.get(N('S')))))) keep.push(d);
    stack.unshift(...nexts); d.delete(N('Next')); }
  if (!keep.length) return null;
  if (keep.length > 1) keep[0].set(N('Next'), keep.length === 2 ? keep[1] : ctx.obj(keep.slice(1)));
  return keep[0];
}
// Removes the selected categories, rewrites the whole file (no incremental history, no unreachable objects),
// re-inspects the output and reports, per category, removed / retained / unknown — never a blanket "clean".
async function privacyClean(bytes, sel, progress=()=>{}){
  jobBudget(2e9);
  const before = await inspect(bytes, {});
  if (before.encrypted) throw Object.assign(new Error('encrypted'), {user:'Este PDF está cifrado: não consigo reescrevê-lo.'});
  const doc = await load(bytes), ctx = doc.context, cat = doc.catalog, done = [];
  if (sel.info){ const info = lk(ctx, ctx.trailerInfo.Info); if (info instanceof PDFDict){ for (const [k] of [...info.entries()]) info.delete(k); }
    const id = () => PDFHexString.of([...crypto.getRandomValues(new Uint8Array(16))].map(b=>b.toString(16).padStart(2,'0')).join(''));
    ctx.trailerInfo.ID = ctx.obj([id(), id()]); done.push('Metadados do documento (Info) apagados; identificador do ficheiro substituído'); }
  if (sel.xmp){ let n=0; reachableDicts(ctx, d=>{ if (d.has(N('Metadata')) && nm(lk(ctx,d.get(N('Type'))))!=='Metadata'){ d.delete(N('Metadata')); n++; } }); done.push(`Metadados XMP apagados (${n})`); }
  if (sel.private){ let n=0; reachableDicts(ctx, d=>{ if (d.has(N('PieceInfo'))){ d.delete(N('PieceInfo')); n++; } }); done.push(`Dados privados de aplicações apagados (${n})`); }
  const bad = new Set([...(sel.scripts ? RISKY.scripts : []), ...(sel.links ? RISKY.links : []), ...(sel.attachments ? RISKY.attachments : [])]);
  let acts = 0;
  if (bad.size){
    const names = get(ctx, cat, 'Names'); if (sel.scripts && names instanceof PDFDict && names.has(N('JavaScript'))){ names.delete(N('JavaScript')); acts++; }
    reachableDicts(ctx, d => {
      for (const key of ['A','OpenAction','PA']){ const v = d.get(N(key)); if (!v || !(lk(ctx,v) instanceof PDFDict)) continue;
        const c = cleanChain(ctx, v, bad); if (c !== lk(ctx,v)) acts++; if (c) d.set(N(key), c); else d.delete(N(key)); }
      const aa = lk(ctx, d.get(N('AA'))); if (aa instanceof PDFDict){ for (const [k, v] of [...aa.entries()]){ const c = cleanChain(ctx, v, bad); if (c !== lk(ctx,v)) acts++; if (c) aa.set(k, c); else aa.delete(k); }
        if (!aa.keys().length) d.delete(N('AA')); }
    });
  }
  const pages = doc.getPages();
  if (sel.comments || sel.attachments || sel.links){
    let c=0, a=0, l=0;
    for (const pg of pages){ const al = arr(get(ctx, pg.node, 'Annots')); if (!al) continue;
      const keep = al.filter(r=>{ const an = lk(ctx,r); const sub = nm(get(ctx,an,'Subtype'));
        if (sub==='Widget') return true;
        if (sub==='Link'){ if (sel.links && !get(ctx,an,'A') && !get(ctx,an,'Dest')){ l++; return false; } return true; }
        if (MEDIA_ANNOTS.has(sub)){ if (sel.attachments){ a++; return false; } return true; }
        if (sel.comments){ c++; return false; } return true; });
      if (keep.length) pg.node.set(N('Annots'), ctx.obj(keep)); else pg.node.delete(N('Annots')); }
    if (sel.comments) done.push(`Comentários e anotações apagados (${c})`);
    if (sel.links) done.push(`Ligações externas removidas (${l} sem destino interno)`);
    if (sel.attachments){ const names = get(ctx, cat, 'Names'); if (names instanceof PDFDict && names.has(N('EmbeddedFiles'))) names.delete(N('EmbeddedFiles'));
      if (cat.has(N('Collection'))) cat.delete(N('Collection')); reachableDicts(ctx, d=>{ if (d.has(N('AF'))) d.delete(N('AF')); });
      done.push(`Anexos e média incorporada removidos (${before.attachments.length} na lista de anexos, ${a} em anotações)`); }
  }
  if (bad.size) done.push(`${acts} ação(ões) removidas das cadeias (incluindo ações encadeadas)${sel.scripts ? '; cálculos e validações automáticas de formulários deixam de funcionar' : ''}`);
  progress({msg:'A reescrever o ficheiro inteiro'});
  const sw = sweep(doc, {allowDangling:true}); if (sw.aborted) throw Object.assign(new Error('sweep'), {user:'Não consegui percorrer a estrutura deste PDF com segurança. Nada foi gravado.'});
  if (sw.n) done.push(`${sw.n} objeto(s) sem uso removidos`);
  done.push('Ficheiro reescrito por inteiro: revisões anteriores não são copiadas');
  const out = await doc.save({useObjectStreams:true});
  // ---- verification on the new file
  const after = await inspect(out, {}), od = await load(out), A = audit(od), res = [];
  const st = (cat, ok, text, found=[]) => res.push({cat, status: ok===null ? 'unknown' : ok ? 'removed' : 'retained', text, found});
  if (sel.info) st('info', !Object.keys(after.info).length, 'Metadados do documento (Info)', Object.keys(after.info));
  if (sel.xmp) st('xmp', !A.metadata, 'Metadados XMP', A.metadata ? [`${A.metadata} objeto(s)`] : []);
  if (sel.private) st('private', !A.pieceInfo, 'Dados privados de aplicações', A.pieceInfo ? [`${A.pieceInfo} objeto(s)`] : []);
  if (sel.comments) st('comments', !after.annots.comments, 'Comentários e anotações');
  if (sel.attachments){ const left = A.embedded + A.filespecsEF + A.af + A.mediaAnnots; st('attachments', !left, 'Anexos e média incorporada', left ? [`${A.embedded} ficheiro(s) incorporado(s), ${A.filespecsEF} especificação(ões), ${A.af} AF, ${A.mediaAnnots} anotação(ões)`] : []); }
  if (sel.scripts){ const left = RISKY.scripts.filter(k=>A.actions[k]).map(k=>`${k}: ${A.actions[k]}`); st('scripts', !left.length && !after.scripts.docJs, 'JavaScript e ações automáticas', left); }
  if (sel.links){ st('links', !A.actions.URI, 'Ligações para a internet', A.actions.URI ? [`${A.actions.URI} ação(ões) URI`] : []); }
  st('history', after.file.revisions === 1, 'Versões anteriores do ficheiro', after.file.revisions > 1 ? [`${after.file.revisions} revisões`] : []);
  // known personal values, searched in every string and every stream we could decode
  const sought = [...new Set([before.info.Author, before.info.Title, before.info.Subject, before.info.Keywords, before.info.Creator, before.info.Producer,
    ...(before.xmp?.creator||[]), before.xmp?.title, before.xmp?.description, ...before.annots.authors, ...before.custom.map(k=>before.info[k])]
    .filter(s => typeof s==='string' && s.trim().length >= 3).map(s=>s.trim()))];
  const hay = await searchAll(out); const found = sought.filter(s => hay.texts.some(h => h.includes(s.toLowerCase())));
  const limited = hay.skipped || hay.encoded || hay.truncated || sw.dangling;
  res.push({cat:'values', status: found.length ? 'retained' : (!sought.length || limited) ? 'unknown' : 'removed', text:'Nomes e títulos encontrados antes',
    found: found.map(s=>`"${s}" ainda aparece (no texto das páginas, num comentário mantido ou noutro sítio)`),
    note: !sought.length ? 'Não havia nomes ou títulos conhecidos para procurar: não posso dizer que não há nenhum.'
      : [hay.skipped && `${hay.skipped} parte(s) do ficheiro não puderam ser lidas`, hay.encoded && `${hay.encoded} tipo(s) de letra com codificação própria (o texto deles não é legível sem os interpretar)`,
         hay.truncated && 'a procura foi limitada por tamanho', sw.dangling && `${sw.dangling} referência(s) a objetos inexistentes`].filter(Boolean).join('; ')
        .replace(/^(.+)$/, '$1: não posso garantir que esses valores não estão lá.') || `Procurei ${sought.length} valor(es) em ${hay.read} parte(s) do ficheiro.`});
  return {bytes: out, done, residual: res, before, after};
}
// Delete objects nothing reachable points to. Aborts (deletes nothing) if the graph cannot be walked or if
// a reachable reference points at a missing object (dangling): then the file's structure is not fully known.
function sweep(doc, {allowDangling=false}={}){
  const ctx = doc.context; let seen, dangling = 0;
  try { seen = new Set(); const todo = []; const t = ctx.trailerInfo; for (const k of ['Root','Info','Encrypt']) if (t[k]) refsIn(t[k], todo);
    while (todo.length){ const r = todo.pop(); const k = r.toString(); if (seen.has(k)) continue; seen.add(k); const o = ctx.lookup(r);
      if (o === undefined){ dangling++; continue; } refsIn(o instanceof PDFStream ? o.dict : o, todo); } }
  catch { return {n:0, aborted:true, dangling}; }
  if (dangling && !allowDangling) return {n:0, aborted:true, dangling};
  let n=0; for (const [ref] of ctx.enumerateIndirectObjects()) if (!seen.has(ref.toString())){ ctx.delete(ref); n++; }
  return {n, aborted:false, dangling};
}
// Structure of a written file: objects, how many are unreachable, page objects outside the page tree, dangling refs
async function graphCheck(bytes){
  const doc = await load(bytes), ctx = doc.context, seen = new Set(), todo = []; let dangling = 0;
  const t = ctx.trailerInfo; for (const k of ['Root','Info','Encrypt']) if (t[k]) refsIn(t[k], todo);
  while (todo.length){ const r = todo.pop(); const k = r.toString(); if (seen.has(k)) continue; seen.add(k); const o = ctx.lookup(r);
    if (o === undefined){ dangling++; continue; } refsIn(o instanceof PDFStream ? o.dict : o, todo); }
  const live = new Set(doc.getPages().map(p=>p.ref.toString())); let objects = 0, unreachable = 0, orphanPages = 0;
  for (const [ref, o] of ctx.enumerateIndirectObjects()){ const ty = dictOf(o) ? nm(dictOf(o).get(N('Type'))) : null; if (ty==='XRef' || ty==='ObjStm') continue;   // file plumbing, not content
    objects++; const k = ref.toString(); if (!seen.has(k)) unreachable++;
    if (dictOf(o) && nm(dictOf(o).get(N('Type')))==='Page' && !live.has(k)) orphanPages++; }
  return {objects, unreachable, orphanPages, dangling, pages: live.size};
}
// The resource names a content stream really uses, per category, read from the operators that use them:
// Do → XObject, Tf → Font, gs → ExtGState, cs/CS → ColorSpace, scn/SCN → Pattern, sh → Shading,
// BDC/DP → Properties, and the /CS of inline images. Strings, comments and inline image data are skipped.
const DEVICE_CS = new Set(['DeviceGray','DeviceRGB','DeviceCMYK','Pattern','G','RGB','CMYK','I','Indexed']);
function contentNames(bytes){
  const used = {XObject:new Set(), Font:new Set(), ExtGState:new Set(), ColorSpace:new Set(), Pattern:new Set(), Shading:new Set(), Properties:new Set()};
  const ops = []; let i = 0; const n = bytes.length, nameAt = j => { let k=j+1; while (k<n && !WS[bytes[k]] && !DL[bytes[k]]) k++; return [latin1.decode(bytes.subarray(j+1,k)).replace(/#([0-9a-fA-F]{2})/g,(m,h)=>String.fromCharCode(parseInt(h,16))), k]; };
  let depthArr = 0, depthDict = 0;
  while (i < n){ const c = bytes[i];
    if (WS[c]){ i++; continue; }
    if (c===37){ while (i<n && bytes[i]!==10 && bytes[i]!==13) i++; continue; }
    if (c===40){ let d=1; i++; while (i<n && d>0){ const x=bytes[i]; if (x===92){ i+=2; continue; } if (x===40) d++; else if (x===41) d--; i++; } ops.push({s:1}); continue; }
    if (c===60 && bytes[i+1]===60){ depthDict++; i+=2; ops.push({open:'<<'}); continue; }
    if (c===62 && bytes[i+1]===62){ depthDict=Math.max(0,depthDict-1); i+=2; let k=ops.length-1; while (k>=0 && !ops[k].open) k--; ops.length=Math.max(0,k); ops.push({dict:1}); continue; }
    if (c===60){ while (i<n && bytes[i]!==62) i++; i++; ops.push({s:1}); continue; }
    if (c===91){ depthArr++; i++; ops.push({open:'['}); continue; }
    if (c===93){ depthArr=Math.max(0,depthArr-1); i++; let k=ops.length-1; while (k>=0 && ops[k].open!=='[') k--; ops.length=Math.max(0,k); ops.push({arr:1}); continue; }
    if (c===47){ const [nmv, k] = nameAt(i); i=k; ops.push({name:nmv}); continue; }
    let j=i; while (j<n && !WS[bytes[j]] && !DL[bytes[j]]) j++; if (j===i){ i++; continue; }
    const w = latin1.decode(bytes.subarray(i,j)); i=j;
    if (/^[+\-]?(\d+\.?\d*|\.\d+)$/.test(w) || w==='true' || w==='false' || w==='null'){ ops.push({num:1}); continue; }
    if (depthDict || depthArr){ continue; }                                     // inside an operand: not an operator
    const last = ops[ops.length-1], name = (o)=>o && o.name;
    if (w==='BI'){ // inline image: its dictionary up to ID, then the data up to EI
      let cs=null; const kv=[]; while (i<n){ while (i<n && WS[bytes[i]]) i++; if (bytes[i]===73 && bytes[i+1]===68 && WS[bytes[i+2]]){ i+=3; break; }
        if (bytes[i]===47){ const [v,k]=nameAt(i); kv.push(v); i=k; continue; } let k=i; while (k<n && !WS[bytes[k]] && !DL[bytes[k]]) k++; if (k===i) k++; kv.push(null); i=k; }
      for (let k=0;k<kv.length-1;k++) if (kv[k]==='CS' || kv[k]==='ColorSpace'){ cs = kv[k+1]; }
      if (cs && !DEVICE_CS.has(cs)) used.ColorSpace.add(cs);
      let e=i; while (e<n-1 && !(bytes[e]===69 && bytes[e+1]===73 && WS[bytes[e-1]] && (e+2>=n || WS[bytes[e+2]]))) e++; i=e+2; ops.length=0; continue; }
    if (w==='Do' && name(last)) used.XObject.add(last.name);
    else if (w==='Tf' && ops.length>=2 && name(ops[ops.length-2])) used.Font.add(ops[ops.length-2].name);
    else if (w==='gs' && name(last)) used.ExtGState.add(last.name);
    else if ((w==='cs'||w==='CS') && name(last) && !DEVICE_CS.has(last.name)) used.ColorSpace.add(last.name);
    else if ((w==='scn'||w==='SCN') && name(last)) used.Pattern.add(last.name);
    else if (w==='sh' && name(last)) used.Shading.add(last.name);
    else if ((w==='BDC'||w==='DP') && ops.length>=2 && name(last)) used.Properties.add(last.name);
    ops.length = 0;
  }
  return used;
}
const RES_KINDS = ['XObject','Font','ExtGState','ColorSpace','Pattern','Shading','Properties'];
const DEFAULT_CS = new Set(['DefaultRGB','DefaultGray','DefaultCMYK']);   // used implicitly by device colours: always kept
// Gives each page, and every form, pattern, Type 3 font, soft mask and annotation appearance it uses, its own
// Resources holding only the entries its content actually uses (closed over forms and Type 3 fonts that have no
// resources of their own, until nothing new is found). The caller then sweeps what nothing uses any more.
// Anything that cannot be read is counted as incomplete and that holder is left unpruned: callers that remove
// pages must then refuse (stats.incomplete > 0), never assume.
function pruneResources(doc){
  const ctx = doc.context, done = new Set(), stats = {pruned:0, kept:0, incomplete:0};
  const bytesOf = holder => { if (holder instanceof PDFStream) return streamBytes(ctx, holder);
    const c = lk(ctx, dictOf(holder).get(N('Contents'))); if (c instanceof PDFStream) return streamBytes(ctx, c);
    const a = arr(c); if (!a) return new Uint8Array(0);
    const parts = a.map(x=>streamBytes(ctx, lk(ctx,x))); const tot = parts.reduce((s,b)=>s+b.length+1,0), all = new Uint8Array(tot); let o=0; for (const b of parts){ all.set(b,o); o+=b.length; all[o++]=10; } return all; };
  const merge = (a, b) => { for (const k of RES_KINDS) for (const x of b[k]) a[k].add(x); };
  const prune = (holder, depth) => {
    const hd = dictOf(holder); if (!hd || done.has(hd)) return; done.add(hd);
    if (depth > 30){ stats.incomplete++; return; }
    const res = lk(ctx, hd.get(N('Resources'))); if (!(res instanceof PDFDict)) return;
    let used;
    try {
      used = nm(hd.get(N('Subtype')))==='Type3' ? contentNames(new Uint8Array(0)) : contentNames(bytesOf(holder));
      if (nm(hd.get(N('Subtype')))==='Type3'){ const cps = lk(ctx, hd.get(N('CharProcs'))); if (cps instanceof PDFDict) for (const [, v] of cps.entries()) merge(used, contentNames(streamBytes(ctx, lk(ctx, v)))); }
      // closure: forms and Type 3 fonts without resources of their own use these, so their names count here too
      const seenInner = new Set(); let grew = true;
      while (grew){ grew = false;
        for (const [kind, sub] of [['XObject', lk(ctx, res.get(N('XObject')))], ['Font', lk(ctx, res.get(N('Font')))]]){ if (!(sub instanceof PDFDict)) continue;
          for (const nmv of [...used[kind]]){ const o = lk(ctx, sub.get(N(nmv))), od = dictOf(o); if (!od || seenInner.has(od)) continue;
            const own = lk(ctx, od.get(N('Resources'))); if (own instanceof PDFDict && own !== res) continue;
            if (kind==='XObject' && o instanceof PDFStream && nm(od.get(N('Subtype')))==='Form'){ seenInner.add(od); merge(used, contentNames(streamBytes(ctx, o))); grew = true; }
            if (kind==='Font' && nm(od.get(N('Subtype')))==='Type3'){ seenInner.add(od); const cps = lk(ctx, od.get(N('CharProcs'))); if (cps instanceof PDFDict) for (const [, v] of cps.entries()) merge(used, contentNames(streamBytes(ctx, lk(ctx, v)))); grew = true; } } } }
    } catch { stats.incomplete++; return; }                                     // unreadable: leave this holder as it is, and say so
    const fresh = ctx.obj({});
    for (const [k, v] of res.entries()){
      const kind = nm(k), sub = lk(ctx, v);
      if (!RES_KINDS.includes(kind) || !(sub instanceof PDFDict)){ fresh.set(k, v); continue; }
      const kept = ctx.obj({});
      for (const [rk, rv] of sub.entries()){
        const keep = used[kind].has(nm(rk)) || (kind==='ColorSpace' && DEFAULT_CS.has(nm(rk)));
        if (!keep){ stats.pruned++; continue; }
        kept.set(rk, rv); stats.kept++;
        const o = lk(ctx, rv), od = dictOf(o);
        if (od){ const own = lk(ctx, od.get(N('Resources'))); if (own instanceof PDFDict && own !== res) prune(o, depth+1);     // its own resources: pruned by its own content
          if (kind==='ExtGState'){ const sm = lk(ctx, od.get(N('SMask'))); const g = sm instanceof PDFDict ? lk(ctx, sm.get(N('G'))) : null; if (g instanceof PDFStream) prune(g, depth+1); } }
      }
      fresh.set(k, kept);
    }
    hd.set(N('Resources'), fresh);
  };
  for (const pg of doc.getPages()){
    const node = pg.node;
    if (!node.get(N('Resources'))){ const r = node.Resources?.(); if (r) node.set(N('Resources'), r); }
    try { prune(node, 0); } catch { stats.incomplete++; }
    const annots = node.lookup(N('Annots')); if (annots instanceof PDFArray) for (let i=0;i<annots.size();i++){ const an = lk(ctx, annots.get(i)); const ap = an instanceof PDFDict ? lk(ctx, an.get(N('AP'))) : null;
      if (ap instanceof PDFDict) for (const [, v] of ap.entries()){ const o = lk(ctx, v); if (o instanceof PDFStream) prune(o, 1); else if (o instanceof PDFDict) for (const [, w] of o.entries()){ const s2 = lk(ctx, w); if (s2 instanceof PDFStream) prune(s2, 1); } } }
  }
  return stats;
}
// Text of every string and stream we can read, lower-cased, for looking up known values. Content-stream strings are
// decoded (escapes, octal, hex) and joined in order, so a value split across (SEC)(RETO) or several operators is
// still found. Not found ≠ absent: fonts with their own encodings, unreadable streams and size limits are counted.
function stringsIn(b){ const out=[]; let i=0; const n=b.length;
  while (i<n){ const c=b[i];
    if (c===40){ let d=1, s=''; i++; while (i<n && d>0){ let x=b[i];
        if (x===92){ const y=b[i+1]; i+=2; const E={110:10,114:13,116:9,98:8,102:12}; if (E[y]){ s+=String.fromCharCode(E[y]); continue; }
          if (y>=48 && y<=55){ let v=y-48, k=0; while (k<2 && b[i]>=48 && b[i]<=55){ v=v*8+b[i]-48; i++; k++; } s+=String.fromCharCode(v&255); continue; }
          if (y===10 || y===13) continue; s+=String.fromCharCode(y); continue; }
        if (x===40) d++; else if (x===41){ d--; if (!d){ i++; break; } } s+=String.fromCharCode(x); i++; }
      out.push(s); continue; }
    if (c===60 && b[i+1]!==60){ let j=i+1, h=''; while (j<n && b[j]!==62){ if (!WS[b[j]]) h+=String.fromCharCode(b[j]); j++; } i=j+1;
      if (/^[0-9A-Fa-f]*$/.test(h)){ let s=''; for (let k=0;k<h.length;k+=2) s+=String.fromCharCode(parseInt((h[k]+(h[k+1]||'0')),16)); out.push(s); } continue; }
    if (c===60) { i+=2; continue; }
    i++; }
  return out; }
async function searchAll(bytes){
  const doc = await load(bytes), ctx = doc.context, texts = []; let skipped = 0, read = 0, total = 0, truncated = 0, encoded = 0;
  const u16 = new TextDecoder('utf-16be'), push = t => { if (total > 64e6){ truncated++; return; } total += t.length; texts.push(t); };
  for (const [, o] of ctx.enumerateIndirectObjects()){
    const d0 = dictOf(o); if (d0 && nm(d0.get(N('Type')))==='Font'){ const st = nm(d0.get(N('Subtype'))), enc = d0.get(N('Encoding'));
      if (st==='Type0' || st==='Type3' || (enc && !(enc instanceof PDFName && /WinAnsi|MacRoman|Standard|PDFDoc/.test(nm(enc))))) encoded++; }
    if (o instanceof PDFStream){ try { const b = streamBytes(ctx, o, 64e6); read++; const s = latin1.decode(b); push(s.toLowerCase()); push(utf8.decode(b).toLowerCase());
        if (b.length > 1 && b[0]===0xFE && b[1]===0xFF) push(u16.decode(b).toLowerCase());
        const strs = stringsIn(b); if (strs.length){ const all = strs.join(''); push(all.toLowerCase()); const u = new Uint8Array([...all].map(ch=>ch.charCodeAt(0)&255)); push(u16.decode(u).toLowerCase()); }
      } catch { skipped++; } }
    const before = WALK.truncated;
    walkDirect(o instanceof PDFStream ? o.dict : o, v => { const t = (v instanceof PDFString || v instanceof PDFHexString) ? txt(v) : null; if (t) push(t.toLowerCase()); });
    if (WALK.truncated > before) skipped++;
  }
  return {texts, skipped, read, truncated, encoded};
}

// ---------------------------------------------------------------- image decode / encode (worker only)
const MAX_IMG_PX = 60e6;          // larger images are never decoded (memory)
const MAX_CLEAN_PX = 25e6;        // scan cleaning works on at most this many pixels
function jpegInfo(b){ let i=2; while (i<b.length-9){ if (b[i]!==0xFF){ i++; continue; } const m=b[i+1]; if (m===0xD8||m===0x01||(m>=0xD0&&m<=0xD7)){ i+=2; continue; }
  const len=(b[i+2]<<8)|b[i+3]; if ((m>=0xC0&&m<=0xCF) && m!==0xC4 && m!==0xC8 && m!==0xCC) return {h:(b[i+5]<<8)|b[i+6], w:(b[i+7]<<8)|b[i+8], nc:b[i+9], progressive: m===0xC2}; i+=2+len; } return null; }
const isTrue = o => o instanceof PDFBool && (o.asBoolean ? o.asBoolean() : o.toString()==='true');
// Why an image must be left exactly as it is (null = it can be re-encoded safely)
function keepReason(ctx, s){
  const f = filters(ctx, s), W = num(get(ctx,s,'Width')), H = num(get(ctx,s,'Height')), bpc = num(get(ctx,s,'BitsPerComponent'));
  if (isTrue(get(ctx,s,'ImageMask'))) return 'máscara 1-bit (mantida)';
  if (get(ctx,s,'SMask') || get(ctx,s,'Mask')) return 'tem transparência (mantida)';
  if (get(ctx,s,'Decode')) return 'usa uma tabela Decode (mantida)';
  if (!Number.isInteger(W) || !Number.isInteger(H) || W<1 || H<1) return 'dimensões inválidas (mantida)';
  if (W*H > MAX_IMG_PX) return `demasiado grande para processar com segurança (${Math.round(W*H/1e6)} MP; mantida)`;
  const cs = colorSpace(ctx, get(ctx,s,'ColorSpace')), jpeg = f.length===1 && (f[0]==='DCTDecode'||f[0]==='DCT');
  if (cs.indexed) return 'cores em paleta (mantida)'; if (cs.special) return `espaço de cor ${cs.name} (mantida)`;
  if (cs.comps===4) return 'CMYK (mantida)';
  if (/^Cal/.test(cs.name)) return `espaço de cor ${cs.name} (mantida)`;
  if (cs.icc) return 'perfil de cor ICC (mantida: sem prova de que as cores ficam iguais)';
  if (!(cs.comps===1 || cs.comps===3)) return 'espaço de cor desconhecido (mantida)';
  if (jpeg){ const p = get(ctx,s,'DecodeParms'); if (p && num(get(ctx,p,'ColorTransform'))!=null) return 'JPEG com ColorTransform (mantida)'; return null; }
  if (f.some(x=>IMAGE_ONLY.has(x))) return f.includes('JPXDecode') ? 'JPEG 2000 (o motor não descodifica; mantida)' : f.includes('JBIG2Decode') ? 'JBIG2 (mantida; não uso compressão que troca símbolos)' : f.includes('CCITTFaxDecode') ? 'CCITT/fax 1-bit (já muito compacta; mantida)' : 'formato não suportado (mantida)';
  if (!(bpc===8 || (bpc===1 && cs.comps===1))) return `${bpc} bits por componente (mantida)`;
  return null;
}
// Returns {bmp: ImageBitmap at tw×th, comps, jpeg, mono} or {skip: reason}
async function decodeImage(ctx, s, tw, th){
  const why = keepReason(ctx, s); if (why) return {skip: why};
  const f = filters(ctx, s), W = num(get(ctx,s,'Width')), H = num(get(ctx,s,'Height')), bpc = num(get(ctx,s,'BitsPerComponent')), cs = colorSpace(ctx, get(ctx,s,'ColorSpace'));
  const opts = {resizeWidth: tw, resizeHeight: th, resizeQuality:'high', imageOrientation:'none', colorSpaceConversion:'none', premultiplyAlpha:'none'};
  const bitmap = async src => { try { return await createImageBitmap(src, opts); } catch { const o={...opts}; delete o.imageOrientation; return createImageBitmap(src, o); } };
  if (f.length===1 && (f[0]==='DCTDecode' || f[0]==='DCT')){
    const ji = jpegInfo(s.contents); if (!ji) return {skip:'JPEG ilegível (mantida)'}; if (ji.nc!==cs.comps) return {skip:'JPEG não coincide com o espaço de cor (mantida)'};
    if (ji.w!==W || ji.h!==H) return {skip:'dimensões do JPEG diferentes das declaradas (mantida)'};
    return {bmp: await bitmap(new Blob([s.contents], {type:'image/jpeg'})), comps:cs.comps, jpeg:true};
  }
  const rowBytes = Math.ceil(W*cs.comps*bpc/8);
  let raw; try { raw = streamBytes(ctx, s, rowBytes*H + rowBytes); } catch { return {skip:'compressão interna não suportada ou malformada (mantida)'}; }
  if (raw.length !== rowBytes*H) return {skip:'dados da imagem com tamanho inesperado (mantida)'};
  const id = new ImageData(W, H), d = id.data;
  if (bpc===1){ for (let y=0;y<H;y++){ const ro=y*rowBytes; for (let x=0;x<W;x++){ const v = (raw[ro+(x>>3)]>>(7-(x&7)))&1 ? 255 : 0, o=(y*W+x)*4; d[o]=d[o+1]=d[o+2]=v; d[o+3]=255; } } }
  else if (cs.comps===1){ for (let i=0,o=0;i<W*H;i++,o+=4){ const v=raw[i]; d[o]=d[o+1]=d[o+2]=v; d[o+3]=255; } }
  else { for (let i=0,o=0,r=0;i<W*H;i++,o+=4,r+=3){ d[o]=raw[r]; d[o+1]=raw[r+1]; d[o+2]=raw[r+2]; d[o+3]=255; } }
  raw = null;
  return {bmp: await bitmap(id), comps:cs.comps, mono: bpc===1};
}
function pixelStats(d){ // informative only: never used to decide a lossy conversion
  let n=0, grey=0, sat=0; const cols=new Set(); const step = Math.max(1, Math.floor(d.length/4/200000));
  for (let i=0;i<d.length;i+=4*step){ const r=d[i], g=d[i+1], b=d[i+2], mx=Math.max(r,g,b), mn=Math.min(r,g,b); n++;
    if (mx-mn<14) grey++; if (mx-mn>50) sat++; if (cols.size<300) cols.add((r>>3)<<10|(g>>3)<<5|(b>>3)); }
  return {grey: grey/n > .995, lineArt: cols.size < 64, colourFrac: sat/n};
}
// exact checks over every pixel: these alone may authorise a 1-bit or single-channel encoding
function trulyMono(d){ for (let i=0;i<d.length;i+=4){ const v=d[i]; if (d[i+3]!==255 || v!==d[i+1] || v!==d[i+2] || (v!==0 && v!==255)) return false; } return true; }
function exactGrey(d){ for (let i=0;i<d.length;i+=4) if (d[i]!==d[i+1] || d[i]!==d[i+2]) return false; return true; }
async function canvasOf(bmp){ const c = new OffscreenCanvas(bmp.width, bmp.height), x = c.getContext('2d', {willReadFrequently:true}); x.drawImage(bmp, 0, 0); return {c, x}; }
async function jpegBytes(c, q){ return new Uint8Array(await (await c.convertToBlob({type:'image/jpeg', quality:q})).arrayBuffer()); }
function packMono(id, thr=128){ const {width:W, height:H, data:d} = id, rb = Math.ceil(W/8), out = new Uint8Array(rb*H);
  for (let y=0;y<H;y++) for (let x=0;x<W;x++){ const o=(y*W+x)*4; if ((d[o]*299+d[o+1]*587+d[o+2]*114)/1000 >= thr) out[y*rb+(x>>3)] |= 0x80>>(x&7); } return out; }
function greyBytes(id){ const {data:d} = id, out = new Uint8Array(d.length/4); for (let i=0,o=0;o<out.length;i+=4,o++) out[o]=d[i]; return out; }
function rgbBytes(id){ const d=id.data, o=new Uint8Array(d.length/4*3); for (let i=0,j=0;i<d.length;i+=4,j+=3){ o[j]=d[i]; o[j+1]=d[i+1]; o[j+2]=d[i+2]; } return o; }

// ---------------------------------------------------------------- scan cleaning (on ImageData)
// Strength presets are deliberately cautious: faint ink, stamps and colour are content, not noise.
const STRENGTH = {
  gentle:   {white:242, gainCap:1.75, black:.5, gamma:1.00, speck:4,  iso:7, border:.03, k:.07},
  balanced: {white:234, gainCap:2.0,  black:1,  gamma:1.12, speck:9,  iso:6, border:.06, k:.13},
  aggressive:{white:222,gainCap:2.2,  black:1.5,gamma:1.28, speck:20, iso:4, border:.10, k:.22}};
function lum(d, i){ return (d[i]*299+d[i+1]*587+d[i+2]*114)/1000; }
function background(id, block){ // paper estimate: block maxima, content blocks replaced by neighbours, smoothed
  const {width:W, height:H, data:d} = id, bw=Math.ceil(W/block), bh=Math.ceil(H/block), g=new Float32Array(bw*bh);
  for (let by=0;by<bh;by++) for (let bx=0;bx<bw;bx++){ let m=0; const y1=Math.min(H,(by+1)*block), x1=Math.min(W,(bx+1)*block);
    for (let y=by*block;y<y1;y+=2) for (let x=bx*block;x<x1;x+=2){ const l=lum(d,(y*W+x)*4); if (l>m) m=l; } g[by*bw+bx]=m; }
  // a block much darker than its neighbourhood is content (a stamp, a photo), not paper
  const fixed = new Uint8Array(bw*bh);
  for (let by=0;by<bh;by++) for (let bx=0;bx<bw;bx++){ const v=[]; for (let dy=-2;dy<=2;dy++) for (let dx=-2;dx<=2;dx++){ const X=bx+dx, Y=by+dy; if (X>=0&&Y>=0&&X<bw&&Y<bh) v.push(g[Y*bw+X]); }
    v.sort((a,b)=>a-b); const med=v[v.length>>1]; if (g[by*bw+bx] < med*.8) fixed[by*bw+bx]=1; }
  for (let it=0; it<6; it++){ let any=0; for (let i=0;i<bw*bh;i++){ if (!fixed[i]) continue; const x=i%bw, y=(i/bw)|0; let s=0, c=0;
    for (const [dx,dy] of [[1,0],[-1,0],[0,1],[0,-1]]){ const X=x+dx, Y=y+dy; if (X>=0&&Y>=0&&X<bw&&Y<bh && !fixed[Y*bw+X]){ s+=g[Y*bw+X]; c++; } }
    if (c){ g[i]=s/c; fixed[i]=0; any=1; } } if (!any) break; }
  for (let pass=0; pass<2; pass++){ const t=g.slice(); for (let y=0;y<bh;y++) for (let x=0;x<bw;x++){ let s=0,c=0; for (let dy=-1;dy<=1;dy++) for (let dx=-1;dx<=1;dx++){ const X=x+dx,Y=y+dy; if (X>=0&&Y>=0&&X<bw&&Y<bh){ s+=t[Y*bw+X]; c++; } } g[y*bw+x]=s/c; } }
  return {g, bw, bh, block, at(x,y){ const fx=Math.min(bw-1.001, Math.max(0,x/block-.5)), fy=Math.min(bh-1.001, Math.max(0,y/block-.5)), x0=fx|0, y0=fy|0, ax=fx-x0, ay=fy-y0;
    const x1=Math.min(bw-1,x0+1), y1=Math.min(bh-1,y0+1); return (g[y0*bw+x0]*(1-ax)+g[y0*bw+x1]*ax)*(1-ay)+(g[y1*bw+x0]*(1-ax)+g[y1*bw+x1]*ax)*ay; }};
}
// ops: {shadows, illumination, whiten, speckles, contrast, deskew, borders, grey, bw}; ppi: pixels per inch of id
function cleanScan(id, ops, strength='gentle', ppi=300){
  const S = STRENGTH[strength] || STRENGTH.gentle, {width:W, height:H, data:d} = id, rep = {ops:[], warnings:[], mono:null, angle:0}, sc = ppi/300;
  if (W*H > MAX_CLEAN_PX) throw uerr('Imagem demasiado grande para limpar neste telemóvel.');
  const colour = pixelStats(d).colourFrac;
  if ((ops.grey || ops.bw) && colour > .002) rep.warnings.push(`Há conteúdo colorido (${(colour*100).toFixed(1)}% da página, por exemplo carimbos ou emendas): ao converter para ${ops.bw?'preto e branco':'cinzento'} essa cor perde-se.`);
  if (ops.borders){ // dark scanner edges reachable from the border, within a limited depth
    const lim = Math.round(Math.min(W,H)*S.border), seen = new Uint8Array(W*H), q = []; let n=0;
    const dark = i => lum(d,i*4) < 70;
    for (let x=0;x<W;x++){ q.push(x, (H-1)*W+x); } for (let y=0;y<H;y++){ q.push(y*W, y*W+W-1); }
    while (q.length){ const i=q.pop(); if (seen[i] || !dark(i)) continue; const x=i%W, y=(i/W)|0; if (Math.min(x,y,W-1-x,H-1-y) > lim) continue;
      seen[i]=1; n++; d[i*4]=d[i*4+1]=d[i*4+2]=255; if (x>0) q.push(i-1); if (x<W-1) q.push(i+1); if (y>0) q.push(i-W); if (y<H-1) q.push(i+W); }
    if (n) rep.ops.push(`bordas escuras removidas (${(n/(W*H)*100).toFixed(1)}% da imagem)`);
  }
  if (ops.shadows || ops.illumination || ops.whiten){
    const block = Math.max(8, Math.round((ops.shadows ? 24 : 120)*sc)), bg = background(id, block), target = ops.whiten ? 255 : 245;
    for (let y=0;y<H;y++) for (let x=0;x<W;x++){ const o=(y*W+x)*4, b=Math.max(40, bg.at(x,y)), gain=Math.min(S.gainCap, target/b);
      if (ops.shadows || ops.illumination) for (let c=0;c<3;c++) d[o+c]=Math.min(255, d[o+c]*gain); }
    if (ops.shadows || ops.illumination) rep.ops.push(ops.shadows ? 'sombras e iluminação corrigidas' : 'iluminação irregular corrigida');
    if (ops.whiten){
      if (!(ops.shadows || ops.illumination)){ // bring the paper level (90th percentile) to white first
        const h=new Uint32Array(256); let t=0; for (let i=0;i<d.length;i+=16){ h[Math.round(lum(d,i))]++; t++; } let acc=0, p90=255; for (let v=0; v<256; v++){ acc+=h[v]; if (acc>=t*.9){ p90=v; break; } }
        const gain=Math.min(S.gainCap, 255/Math.max(40,p90)); for (let i=0;i<d.length;i+=4) for (let c=0;c<3;c++) d[i+c]=Math.min(255, d[i+c]*gain); }
      // soft knee: only tones just below white are pushed to white; ink keeps its contrast
      const wp = S.white, knee = wp - 25, lut = new Uint8Array(256);
      for (let v=0; v<256; v++) lut[v] = v <= knee ? v : v >= wp ? 255 : Math.round(knee + (v-knee)*(255-knee)/(wp-knee));
      for (let i=0;i<d.length;i+=4){ d[i]=lut[d[i]]; d[i+1]=lut[d[i+1]]; d[i+2]=lut[d[i+2]]; }
      rep.ops.push(`fundo branqueado (ponto branco ${wp})`);
      if (strength==='aggressive') rep.warnings.push('Branquear em modo agressivo pode apagar lápis ou tinta muito clara: confirma na pré-visualização.'); }
  }
  if (ops.contrast){ const h=new Uint32Array(256); for (let i=0;i<d.length;i+=16) h[Math.round(lum(d,i))]++; let tot=0; for (const v of h) tot+=v; let acc=0, bp=0; for (; bp<255; bp++){ acc+=h[bp]; if (acc>=tot*S.black/100) break; }
    bp = Math.min(bp, 90); const lut = new Uint8Array(256); for (let v=0;v<256;v++){ const t=Math.max(0,(v-bp)/(255-bp)); lut[v]=Math.round(255*Math.pow(t, S.gamma)); }
    for (let i=0;i<d.length;i+=4){ d[i]=lut[d[i]]; d[i+1]=lut[d[i+1]]; d[i+2]=lut[d[i+2]]; } rep.ops.push('contraste do texto reforçado'); }
  if (ops.grey || ops.bw){ for (let i=0;i<d.length;i+=4){ const l=lum(d,i); d[i]=d[i+1]=d[i+2]=l; } if (ops.grey && !ops.bw) rep.ops.push('convertido para cinzento'); }
  if (ops.speckles){ // isolated tiny dark specks only: dots of i, full stops and accents sit next to letters and are kept
    const maxA = Math.max(1, Math.round(S.speck*sc*sc)), R = Math.max(2, Math.round(S.iso*sc)), mask = new Uint8Array(W*H);
    for (let i=0;i<W*H;i++) mask[i] = lum(d,i*4) < 140 ? 1 : 0;
    const integ = new Uint32Array((W+1)*(H+1)); for (let y=0;y<H;y++){ let row=0; for (let x=0;x<W;x++){ row+=mask[y*W+x]; integ[(y+1)*(W+1)+x+1]=integ[y*(W+1)+x+1]+row; } }
    const sum = (x0,y0,x1,y1) => { x0=Math.max(0,x0); y0=Math.max(0,y0); x1=Math.min(W,x1); y1=Math.min(H,y1); return integ[y1*(W+1)+x1]-integ[y0*(W+1)+x1]-integ[y1*(W+1)+x0]+integ[y0*(W+1)+x0]; };
    const lab = new Uint8Array(W*H), st=[]; let removed=0;
    for (let s=0;s<W*H;s++){ if (!mask[s] || lab[s]) continue; const pix=[]; st.push(s); lab[s]=1; let big=false, x0=W,y0=H,x1=0,y1=0;
      while (st.length){ const i=st.pop(); if (pix.length<=maxA) pix.push(i); else big=true; const x=i%W, y=(i/W)|0; if (x<x0)x0=x; if (x>x1)x1=x; if (y<y0)y0=y; if (y>y1)y1=y;
        for (let dy=-1;dy<=1;dy++) for (let dx=-1;dx<=1;dx++){ const X=x+dx, Y=y+dy; if (X<0||Y<0||X>=W||Y>=H) continue; const j=Y*W+X; if (mask[j] && !lab[j]){ lab[j]=1; st.push(j); } } }
      if (big || pix.length>maxA) continue;
      if (sum(x0-R,y0-R,x1+R+1,y1+R+1) !== pix.length) continue;            // something else nearby: keep
      for (const i of pix){ d[i*4]=d[i*4+1]=d[i*4+2]=255; } removed++; }
    rep.ops.push(`${removed} pontos isolados removidos`); }
  if (ops.bw){ // Sauvola adaptive threshold → 1-bit; local mean/deviation on a coarse grid (low memory), interpolated
    const r = Math.max(7, Math.round(18*sc)), c = Math.max(4, Math.round(r/2)), gw = Math.ceil(W/c), gh = Math.ceil(H/c);
    const s1 = new Float64Array(gw*gh), s2 = new Float64Array(gw*gh), cn = new Uint32Array(gw*gh);
    for (let y=0;y<H;y++){ const gy=(y/c)|0; for (let x=0;x<W;x++){ const v=d[(y*W+x)*4], g=gy*gw+((x/c)|0); s1[g]+=v; s2[g]+=v*v; cn[g]++; } }
    const k = Math.max(1, Math.round(r/c)), M = new Float32Array(gw*gh), T = new Float32Array(gw*gh);
    for (let gy=0; gy<gh; gy++) for (let gx=0; gx<gw; gx++){ let a=0,b=0,n=0;
      for (let yy=Math.max(0,gy-k); yy<=Math.min(gh-1,gy+k); yy++) for (let xx=Math.max(0,gx-k); xx<=Math.min(gw-1,gx+k); xx++){ const g=yy*gw+xx; a+=s1[g]; b+=s2[g]; n+=cn[g]; }
      const m=a/n, sd=Math.sqrt(Math.max(0,b/n-m*m)); T[gy*gw+gx] = m*(1+S.k*(sd/128-1)); }
    for (let y=0;y<H;y++){ const fy=Math.min(gh-1.001, Math.max(0,y/c-.5)), y0=fy|0, ay=fy-y0, y1=Math.min(gh-1,y0+1);
      for (let x=0;x<W;x++){ const fx=Math.min(gw-1.001, Math.max(0,x/c-.5)), x0=fx|0, ax=fx-x0, x1=Math.min(gw-1,x0+1);
        const t=(T[y0*gw+x0]*(1-ax)+T[y0*gw+x1]*ax)*(1-ay)+(T[y1*gw+x0]*(1-ax)+T[y1*gw+x1]*ax)*ay, o=(y*W+x)*4, v=d[o] > t ? 255 : 0; d[o]=d[o+1]=d[o+2]=v; } }
    rep.mono = true; rep.ops.push('convertido para preto e branco (limiar adaptativo)'); }
  if (ops.deskew){ const a = skewAngle(id); if (a.ok){ rep.angle = a.deg; rep.ops.push(`inclinação de ${a.deg.toFixed(2)}° corrigida`); } else rep.ops.push('inclinação não corrigida (não detetei linhas de texto com segurança)'); }
  return rep;
}
// Projection-profile skew estimate on a reduced copy. Positive = text lines go down to the right.
function skewAngle(id){
  const {width:W, height:H, data:d} = id, f = Math.max(1, Math.round(Math.max(W,H)/1400)), pts=[];
  for (let y=0;y<H;y+=f) for (let x=0;x<W;x+=f) if (lum(d,(y*W+x)*4) < 110) pts.push(x/f, y/f);
  if (pts.length < 400) return {ok:false};
  const hb = Math.ceil(H/f)+Math.ceil(W/f), score = t => { const tn=Math.tan(t*Math.PI/180), bins=new Float32Array(hb*2); for (let k=0;k<pts.length;k+=2){ const b=Math.round(pts[k+1]-pts[k]*tn)+hb; bins[b]++; } let s=0; for (const v of bins) s+=v*v; return s; };
  let best=0, bs=score(0); const s0=bs;
  for (let t=-5;t<=5.001;t+=.25){ const s=score(t); if (s>bs){ bs=s; best=t; } }
  for (let t=best-.25;t<=best+.25;t+=.05){ const s=score(t); if (s>bs){ bs=s; best=t; } }
  return {ok: Math.abs(best)>=.15 && bs > s0*1.04, deg: best};
}

// ---------------------------------------------------------------- optimisation
const PRESETS = {screen:{ppi:150, q:.62, label:'Ecrã'}, standard:{ppi:300, q:.76, label:'Impressão normal'}, high:{ppi:400, q:.83, label:'Impressão de alta qualidade'},
  archival:{ppi:600, q:.88, label:'Arquivo'}, lossless:{ppi:Infinity, q:null, label:'Sem perdas'}};
const PRINT = {A5:[148,210], A4:[210,297], A3:[297,420], A2:[420,594], Letter:[215.9,279.4], Legal:[215.9,355.6]};
const uerr = (m) => Object.assign(new Error(m), {user:m});
// opts: {preset, ppi (custom), print:'orig'|'A4'|…|[wmm,hmm], clean:{ops, strength}|null}
async function optimise(bytes, opts, progress=()=>{}){
  jobBudget(2e9);
  const t0 = Date.now(), lossless = opts.preset==='lossless';
  const clean = opts.clean && Object.values(opts.clean.ops||{}).some(Boolean) ? opts.clean : null;
  if (lossless && clean) throw uerr('"Sem perdas" não permite limpar digitalizações: a limpeza altera píxeis. Escolhe outra qualidade ou desliga a limpeza.');
  if (opts.preset==='custom' && !(Number.isFinite(+opts.ppi) && +opts.ppi>=50 && +opts.ppi<=1200)) throw uerr('Os PPI pretendidos têm de estar entre 50 e 1200.');
  if (Array.isArray(opts.print) && !opts.print.every(v => Number.isFinite(+v) && +v>=20 && +v<=2000)) throw uerr('O tamanho de impressão tem de estar entre 20 e 2000 mm.');
  const R = await inspect(bytes, {}, p=>progress({...p, phase:'análise'}));
  if (R.encrypted) throw uerr('Este PDF está cifrado: não o posso reescrever sem perder a proteção.');
  const preset = PRESETS[opts.preset] || PRESETS.standard, target = opts.preset==='custom' ? +opts.ppi : preset.ppi;
  const quality = opts.preset==='custom' ? (target>=500?.88:target>=350?.83:target>=250?.76:.62) : preset.q;
  const doc = await load(bytes), ctx = doc.context, ops = [], skipped = [], warnings = [], changed = [];
  // print size → scale factor per page (exact page size in points; orientation follows the page; pages are not resized)
  const pscale = R.pages.map(p => { if (!opts.print || opts.print==='orig') return 1; const pm = Array.isArray(opts.print) ? opts.print.map(Number) : PRINT[opts.print]; if (!pm) return 1;
    const pw = p.wPt/72*25.4, ph = p.hPt/72*25.4, [a,b] = (pw>ph) === (pm[0]>pm[1]) ? pm : [pm[1],pm[0]]; return Math.min(a/pw, b/ph); });
  const deskew = new Map();
  const imgs = R.images.filter(i=>!i.isSMask); let k=0;
  for (const im of imgs){
    progress({done:k++, total:imgs.length, msg:`A otimizar imagem ${k} de ${imgs.length}`, phase:'imagens'});
    const ref = PDFRef.of(...im.ref.split(' ').slice(0,2).map(Number)), s = ctx.lookup(ref);
    if (lossless){ im.after = {ppi:im.minPpi, kept:true}; continue; }                 // never decoded in lossless mode
    if (!im.complete){ skipped.push({ref:im.ref, why: im.unknownWhy || 'utilização não determinada'}); im.after = {ppi:im.minPpi, kept:true}; continue; }
    // the most demanding placement decides the pixels needed
    const effNow = Math.min(...im.uses.map(u=>Math.min(im.w/(u.wIn*pscale[u.page]), im.h/(u.hIn*pscale[u.page]))));
    const isScan = !!clean && im.uses.length===1 && im.uses[0].cover>=.6 && R.pages[im.uses[0].page].scanImages===1;
    const wantPpi = im.bpc===1 ? Math.max(target, 300) : target;
    if (effNow < target*.9) warnings.push(`Imagem ${im.ref}: só ${Math.round(effNow)} PPI no tamanho de impressão escolhido (abaixo dos ${target} pretendidos). Não aumento resolução.`);
    let ratio = Math.min(1, wantPpi/effNow); const down = ratio < .87; if (!down) ratio = 1;          // below a 13 % gain the resolution is kept
    const tryRecode = !filters(ctx,s).some(x=>IMAGE_ONLY.has(x)) && im.bytes > 40000;
    if (!down && !isScan && !tryRecode){ im.after = {ppi:Math.round(effNow), kept:true}; continue; }
    const tw = Math.max(1, Math.round(im.w*ratio)), th = Math.max(1, Math.round(im.h*ratio));
    if (isScan && tw*th > MAX_CLEAN_PX){ skipped.push({ref:im.ref, why:`limpeza não feita: ${Math.round(tw*th/1e6)} MP é demasiado para este telemóvel (escolhe uma qualidade mais baixa)`}); }
    const doClean = isScan && tw*th <= MAX_CLEAN_PX;
    let dec; try { dec = await decodeImage(ctx, s, tw, th); } catch(e){ dec = {skip:'não consegui descodificar ('+(e.message||e)+')'}; }
    if (dec.skip){ skipped.push({ref:im.ref, why:dec.skip}); im.after = {ppi:Math.round(effNow), kept:true}; continue; }
    let c, x, id;
    try {
      ({c, x} = await canvasOf(dec.bmp)); dec.bmp.close?.(); id = x.getImageData(0,0,tw,th);
      let rep = null;
      if (doClean){ rep = cleanScan(id, clean.ops, clean.strength, effNow*ratio); x.putImageData(id,0,0); warnings.push(...rep.warnings);
        const pg = im.uses[0].page, P = R.pages[pg];
        if (rep.angle){ if (im.uses[0].upright && im.uses[0].uniform && !Object.keys(P.annots).length && P.visText === 0 && P.paint <= 2 && P.images === 1 && im.uses[0].cover >= .9) deskew.set(pg, rep.angle);
          else warnings.push(`Página ${pg+1}: não endireitada (tem anotações, texto visível, desenhos, outras imagens, ou a imagem não cobre a página).`); } }
      const st = pixelStats(id.data); let enc, desc;
      if (rep?.mono === true || dec.mono || trulyMono(id.data)){          // explicit B&W, a 1-bit source, or pixels that are already pure black/white
        enc = ctx.flateStream(packMono(id), {Type:'XObject', Subtype:'Image', Width:tw, Height:th, ColorSpace:'DeviceGray', BitsPerComponent:1}); desc = '1-bit';
      } else if (st.lineArt && !dec.jpeg && !doClean){                    // few colours: exact samples, Flate
        const grey = exactGrey(id.data);
        enc = ctx.flateStream(grey ? greyBytes(id) : rgbBytes(id), {Type:'XObject', Subtype:'Image', Width:tw, Height:th, ColorSpace: grey?'DeviceGray':'DeviceRGB', BitsPerComponent:8});
        desc = down ? 'Flate (reamostrada)' : 'Flate sem perdas';
      } else {
        const docScan = im.uses.some(u=>u.cover>=.6), q = Math.min(.92, quality + (doClean || docScan || st.grey ? .06 : 0));   // page scans (text) get fewer artefacts
        enc = PDFRawStream.of(ctx.obj({Type:'XObject', Subtype:'Image', Width:tw, Height:th, ColorSpace:'DeviceRGB', BitsPerComponent:8, Filter:'DCTDecode'}), await jpegBytes(c, q));
        const csOrig = s.dict.get(N('ColorSpace')); if (dec.comps===3 && csOrig && colorSpace(ctx, csOrig).icc) enc.dict.set(N('ColorSpace'), csOrig);   // JPEG→JPEG with the same ICC profile
        desc = `JPEG q${Math.round(q*100)}`;
      }
      for (const key of ['Intent','Interpolate','Metadata','OC','StructParent','Name']){ const v = s.dict.get(N(key)); if (v) enc.dict.set(N(key), v); }
      enc.dict.set(N('Length'), PDFNumber.of(enc.contents.length));
      if (!doClean && enc.contents.length >= im.bytes*.97){ skipped.push({ref:im.ref, why:'recomprimir não reduzia o tamanho (mantida)'}); im.after={ppi:Math.round(effNow), kept:true}; continue; }
      ctx.assign(ref, enc);
      im.after = {ppi:Math.round(effNow*ratio), w:tw, h:th, bytes:enc.contents.length, how:desc, cleaned: rep?.ops || null};
      changed.push(im);
    } finally { if (c){ c.width = c.height = 0; } id = null; }
  }
  if (changed.length) ops.push(`${changed.length} imagem(ns) otimizadas`);
  // deskew: at most one rotation per page, of the page content (image and OCR text together), never of the pixels
  for (const [pg, ang] of deskew){ rotateContent(doc, doc.getPages()[pg], ang); ops.push(`página ${pg+1}: endireitada ${ang.toFixed(2)}° (conteúdo e texto OCR rodam juntos; recortado à área visível original)`); }
  const dd = await dedupe(doc); if (dd) ops.push(`${dd} imagem(ns)/tipo(s) de letra repetidos juntados (bytes idênticos)`);
  const sw = sweep(doc); if (sw.aborted) warnings.push(sw.dangling ? `O ficheiro tem ${sw.dangling} referência(s) a objetos inexistentes: por prudência, nenhum objeto foi removido.` : 'Não consegui verificar todos os objetos: nenhum objeto foi removido.'); else if (sw.n) ops.push(`${sw.n} objeto(s) sem uso removidos`);
  const z = deflateLoose(doc); if (z) ops.push(`${z} stream(s) sem compressão comprimidos sem perdas`);
  progress({msg:'A gravar', phase:'gravar'});
  const out = await doc.save({useObjectStreams:true});
  if (R.file.revisions>1) ops.push('ficheiro reescrito por inteiro (as revisões anteriores não foram copiadas)');
  // ---- verify the copy itself: re-inspect the output and compare its structure with the input
  progress({msg:'A verificar a cópia', phase:'verificar'});
  const O = await inspect(out, {});
  const eff = O.images.filter(i=>!i.isSMask && i.minPpi!=null).map(i=>Math.round(Math.min(...i.uses.map(u=>Math.min(i.w/(u.wIn*pscale[u.page]), i.h/(u.hIn*pscale[u.page]))))));
  const cmp = (what, a, b) => ({what, before:a, after:b, ok: JSON.stringify(a)===JSON.stringify(b)});
  const links = r => r.annots.uris.length + r.annots.internalLinks;
  const verify = [cmp('páginas', R.file.pages, O.file.pages), cmp('rotação das páginas', R.pages.map(p=>p.rotate), O.pages.map(p=>p.rotate)),
    cmp('área visível (CropBox)', R.pages.map(p=>p.cropBox.map(Math.round)), O.pages.map(p=>p.cropBox.map(Math.round))),
    cmp('campos de formulário', R.forms.total, O.forms.total), cmp('marcadores', R.outlines, O.outlines), cmp('ligações', links(R), links(O)),
    cmp('comentários', R.annots.comments, O.annots.comments), cmp('páginas com texto pesquisável', R.summary.searchable, O.summary.searchable),
    cmp('metadados (Info)', R.info, O.info), cmp('assinaturas', R.forms.signatures.length, O.forms.signatures.length)];
  if (deskew.size) verify.find(v=>v.what==='páginas com texto pesquisável').note = 'páginas endireitadas: o texto roda com a imagem';
  const res = {bytes: out, stats: {original: bytes.length, optimised: out.length, reduction: 1 - out.length/bytes.length, target: lossless ? null : target, preset: opts.preset,
    print: opts.print || 'orig', effMin: eff.length ? Math.min(...eff) : null, effMax: eff.length ? Math.max(...eff) : null, images: changed.length, imagesTotal: imgs.length,
    ops, skipped, warnings: [...new Set(warnings)], ms: Date.now()-t0, pages: R.file.pages, verify,
    changed: changed.map(i=>({ref:i.ref, from:`${i.w}×${i.h} (${i.minPpi} PPI)`, to:`${i.after.w}×${i.after.h} (${i.after.ppi} PPI)`, how:i.after.how, page:i.uses[0]?.page}))}};
  if (R.forms.signatures.some(s=>s.signed)) res.stats.warnings.push('As assinaturas digitais deste PDF deixam de ser válidas no ficheiro otimizado.');
  if (verify.some(v=>!v.ok && !v.note)) res.stats.warnings.push('A estrutura da cópia difere do original nalgum ponto (ver "Verificado na cópia"): confirma antes de usar.');
  if (out.length >= bytes.length*.99) res.stats.warnings.push(out.length > bytes.length ? 'O ficheiro otimizado é MAIOR que o original: recomendo manter o original.' : 'Quase não há redução: recomendo manter o original.');
  return res;
}
function rotateContent(doc, pg, deg){ // rotate around the page centre, scaled to stay inside the page, clipped to the original visible area
  const ctx = doc.context, cb = box(ctx, inherited(ctx, pg.node, 'CropBox')) || box(ctx, inherited(ctx, pg.node, 'MediaBox'));
  const w = cb[2]-cb[0], h = cb[3]-cb[1], cx = cb[0]+w/2, cy = cb[1]+h/2, a = deg*Math.PI/180, co = Math.cos(a), si = Math.sin(a);
  const s = Math.min(w/(w*Math.abs(co)+h*Math.abs(si)), h/(w*Math.abs(si)+h*Math.abs(co)));
  const m = [s*co, s*si, -s*si, s*co, cx - s*(co*cx - si*cy), cy - s*(si*cx + co*cy)].map(v=>+v.toFixed(5));
  const pre = ctx.flateStream(`q ${m.join(' ')} cm ${cb[0]} ${cb[1]} ${w} ${h} re W n\n`), post = ctx.flateStream('\nQ');
  const cur = pg.node.get(N('Contents')), list = arr(lk(ctx,cur)) || (cur ? [cur] : []);
  pg.node.set(N('Contents'), ctx.obj([ctx.register(pre), ...list, ctx.register(post)]));
}
// Merge byte-identical images and font programs only (full SHA-256 and byte comparison; no weak fallback)
async function dedupe(doc){
  const ctx = doc.context, seen = new Map(), map = new Map();
  if (!globalThis.crypto?.subtle) return 0;
  for (const [ref, o] of ctx.enumerateIndirectObjects()){
    if (!(o instanceof PDFRawStream) || o.contents.length < 512) continue;
    const sub = nm(get(ctx,o,'Subtype')), font = o.dict.has(N('Length1')) || o.dict.has(N('Length2')) || (sub && /^(Type1C|CIDFontType0C|OpenType)$/.test(sub));
    if (!(sub==='Image' || font)) continue;
    if (['StructParent','OC','Metadata','Name'].some(k=>o.dict.has(N(k)))) continue;   // has an identity of its own: never merged
    if (sub==='Image'){ const cs = o.dict.get(N('ColorSpace')); if (cs && !(cs instanceof PDFName && /^Device(RGB|Gray|CMYK)$/.test(nm(cs)))) continue; }   // only device colours are context-free
    let h; try { h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', o.contents))].map(b=>b.toString(16).padStart(2,'0')).join(''); } catch { return 0; }
    const key = h+'|'+[...o.dict.entries()].filter(([k])=>nm(k)!=='Length').map(([k,v])=>nm(k)+'='+v.toString()).sort().join(';');
    const prev = seen.get(key);
    if (prev){ const p = ctx.lookup(prev); if (p.contents.length===o.contents.length && p.contents.every((b,i)=>b===o.contents[i])) map.set(ref.toString(), prev); }
    else seen.set(key, ref); }
  if (!map.size) return 0;
  // re-point every reference (iterative walk over direct structures, each container once)
  const done = new Set(), fixRefs = root => { const st=[root]; while (st.length){ const o=st.pop(); if (o==null || isRef(o) || done.has(o)) continue; done.add(o);
    const d=dictOf(o); if (d){ for (const [k, v] of d.entries()){ if (isRef(v) && map.has(v.toString())) d.set(k, map.get(v.toString())); else if (!isRef(v)) st.push(v); } continue; }
    const a=arr(o); if (a) a.forEach((v,i)=>{ if (isRef(v) && map.has(v.toString())) o.set(i, map.get(v.toString())); else if (!isRef(v)) st.push(v); }); } };
  for (const [, o] of ctx.enumerateIndirectObjects()) fixRefs(o);
  for (const k of map.keys()) ctx.delete(PDFRef.of(...k.split(' ').slice(0,2).map(Number)));
  return map.size;
}
function deflateLoose(doc){ // uncompressed streams → Flate with the exact same bytes and dictionary (lossless)
  const ctx = doc.context; let n=0;
  for (const [ref, o] of ctx.enumerateIndirectObjects()){
    if (!(o instanceof PDFRawStream) || o.contents.length < 256 || o.dict.has(N('Filter')) || o.dict.has(N('DecodeParms'))) continue;
    const type = nm(get(ctx,o,'Type')); if (type==='Metadata' || type==='XRef' || type==='ObjStm' || type==='Sig') continue;
    const z = ctx.flateStream(o.contents); if (z.contents.length > o.contents.length*.9) continue;
    for (const [k, v] of o.dict.entries()) if (nm(k)!=='Length') z.dict.set(k, v);
    z.dict.set(N('Length'), PDFNumber.of(z.contents.length)); ctx.assign(ref, z); n++;
  }
  return n;
}
// Before/after preview of the cleaning on one page's scan image (fits maxPx); approximate, not the final pixels
async function cleanPreview(bytes, pageIndex, clean, maxPx=1400){
  const R = await inspect(bytes, {}); const doc = await load(bytes), ctx = doc.context;
  const im = R.images.filter(i=>i.uses.some(u=>u.page===pageIndex && u.cover>=.6)).sort((a,b)=>b.maxCover-a.maxCover)[0];
  if (!im) return {none:true, pages: R.pages.filter(p=>p.scanImages===1).map(p=>p.n-1)};
  const s = ctx.lookup(PDFRef.of(...im.ref.split(' ').slice(0,2).map(Number))), f = Math.min(1, maxPx/Math.max(im.w, im.h)), tw=Math.round(im.w*f), th=Math.round(im.h*f);
  const dec = await decodeImage(ctx, s, tw, th); if (dec.skip) return {skip:dec.skip};
  const {c, x} = await canvasOf(dec.bmp); dec.bmp.close?.(); const before = await jpegBytes(c, .85);
  const id = x.getImageData(0,0,tw,th), use = im.uses.find(u=>u.page===pageIndex), rep = cleanScan(id, clean.ops, clean.strength, Math.min(use.ppiX,use.ppiY)*f);
  x.putImageData(id,0,0); const after = await jpegBytes(c, .85); c.width=c.height=0;
  return {before, after, rep, w:tw, h:th, ppi: Math.round(Math.min(use.ppiX,use.ppiY)), pages: R.pages.filter(p=>p.scanImages===1).map(p=>p.n-1)};
}

// ---------------------------------------------------------------- Markdown report
function report(R, opt){
  const L = [], esc = s => String(s ?? 'desconhecido').replace(/\|/g,'\\|').replace(/\n/g,' ');
  const kb = b => b==null ? 'desconhecido' : b>1e6 ? (b/1048576).toFixed(2)+' MB' : (b/1024).toFixed(1)+' KB';
  L.push(`# Relatório técnico: ${esc(R.file.name)}`, '', `Gerado pelo PDF Dudu, offline, em ${new Date().toISOString().slice(0,16).replace('T',' ')} UTC.`, '',
    '> Este relatório pode conter informação confidencial (nomes, títulos, ligações). Confirmados = lidos do ficheiro; inferidos = deduzidos; desconhecido = o motor não consegue determinar.', '');
  L.push('## Resumo', ...R.recs.map(r=>'- '+r), '');
  L.push('## Propriedades do ficheiro', '| Campo | Valor |', '|---|---|',
    `| Nome | ${esc(R.file.name)} |`, `| Tamanho | ${kb(R.file.size)} (${R.file.size} bytes) |`, `| Data do ficheiro (sistema) | ${esc(R.file.fileDate)} |`,
    `| Versão PDF | ${esc(R.file.version)} |`, `| Páginas | ${R.file.pages} |`, `| Linearizado | ${R.file.linearized?'sim':'não'} |`, `| Revisões (gravações) | ${R.file.revisions} (${R.file.revisionsMethod}) |`,
    `| Objetos com versões anteriores | ${R.file.redefined ?? 'desconhecido'} |`, `| Idioma | ${esc(R.lang)} |`, `| Identificadores | ${esc(R.ids.join(', ')||null)} |`,
    `| Cifrado | ${R.encrypted ? `sim (${esc(R.encrypted.filter)} V${R.encrypted.v} R${R.encrypted.r}${R.encrypted.bits?`, ${R.encrypted.bits} bits`:''}); proibido: ${R.encrypted.denied.join(', ')||'nada'}` : 'não'} |`, '');
  L.push('## Metadados (dentro do PDF)', '| Campo | Info | XMP |', '|---|---|---|');
  const X = R.xmp || {};
  for (const [lab, a, b] of [['Título',R.info.Title,X.title],['Autor',R.info.Author,(X.creator||[]).join('; ')||null],['Assunto',R.info.Subject,X.description],['Palavras-chave',R.info.Keywords,X.keywords],
    ['Programa de criação',R.info.Creator,X.creatorTool],['Produtor',R.info.Producer,X.producer],['Criado',R.info.CreationDate,X.createDate],['Modificado',R.info.ModDate,X.modifyDate]])
    L.push(`| ${lab} | ${esc(a)} | ${R.xmp ? esc(b) : '(sem XMP)'} |`);
  for (const k of R.custom) L.push(`| ${esc(k)} (personalizado) | ${esc(R.info[k])} | |`);
  if (X.pdfa) L.push('', `Conformidade declarada: ${X.pdfa} (não verificada).`);
  L.push('', '## Estrutura técnica', `- Páginas: ${R.summary.digital} digitais, ${R.summary.scans} digitalizadas (${R.summary.ocrPages} com camada de OCR), ${R.summary.searchable} com texto pesquisável (inferido).`,
    `- Tamanho por tipo: imagens ${kb(R.sizes.images)}, tipos de letra ${kb(R.sizes.fonts)}, conteúdo ${kb(R.sizes.content)}, anexos ${kb(R.sizes.attachments)}, metadados ${kb(R.sizes.metadata)}, outros ${kb(R.sizes.other)}.`,
    `- Formulário: ${R.forms.present ? `${R.forms.total} campos (${Object.entries(R.forms.byType).map(([k,v])=>k+': '+v).join(', ')})${R.forms.xfa?', inclui XFA':''}` : 'não'}.`,
    `- Assinaturas digitais: ${R.forms.signatures.filter(s=>s.signed).length} (detetadas, não validadas)${R.forms.signatures.filter(s=>s.signed).map(s=>`; ${s.field}: cobre ${s.coverage==='inteiro'?'o ficheiro inteiro':s.coverage==='revisão anterior'?'uma revisão anterior':'— ByteRange inválido'}`).join('')}.`,
    `- Anexos: ${R.attachments.length}. JavaScript/ações: ${R.scripts.docJs} scripts; ${Object.entries(R.scripts.actions).map(([k,v])=>k+' '+v).join(', ')||'nenhuma ação'}.`,
    `- Camadas: ${R.layers.total} (${R.layers.hidden.length} escondidas). Marcadores: ${R.outlines?'sim':'não'}. Anotações: ${Object.entries(R.annots.bySub).map(([k,v])=>k+' '+v).join(', ')||'nenhuma'}.`, '');
  L.push('### Tipos de letra', '| Nome | Tipo | Incorporado | Subconjunto |', '|---|---|---|---|', ...R.fonts.map(f=>`| ${esc(f.name)} | ${esc(f.type)} | ${f.embedded?'sim':f.standard?'não (padrão)':'NÃO'} | ${f.subset?'sim':'não'} |`), '');
  L.push('### Imagens e resolução efetiva', '| Objeto | Píxeis | Cor | Compressão | Tamanho | PPI efetivo | Páginas |', '|---|---|---|---|---|---|---|',
    ...R.images.map(i=>`| ${i.ref} | ${i.w}×${i.h} | ${esc(i.cs)}${i.bpc?` ${i.bpc}-bit`:''} | ${esc(i.filter)} | ${kb(i.bytes)} | ${i.minPpi==null?'desconhecido':i.minPpi===i.maxPpi?i.minPpi:`${i.minPpi}–${i.maxPpi}`} | ${[...new Set(i.uses.map(u=>u.page+1))].join(', ')||'?'} |`), '');
  L.push('### Páginas', '| # | Tamanho | Orientação | Rotação | CropBox ≠ MediaBox | Tipo | Texto visível | Texto invisível |', '|---|---|---|---|---|---|---|---|',
    ...R.pages.map(p=>`| ${p.n} | ${p.size} (${p.wMm}×${p.hMm} mm) | ${p.orientation} | ${p.rotate}° | ${p.cropDiffers?'sim':'não'} | ${p.kind} | ${p.visText} | ${p.invText} |`), '');
  L.push('## Privacidade', ...(R.privacy.length ? R.privacy.map(p=>`- **${p.cat}** — ${p.text}${p.values.length?': '+p.values.map(esc).join('; '):''} _(${p.k==='c'?'confirmado':'inferido'})_`) : ['- Nada encontrado.']),
    '', 'Remover metadados não é o mesmo que apagar conteúdo das páginas (expurgo).', '');
  L.push('## Histórico e indícios', ...R.forensic.map(f=>`- ${f.level==='warn'?'⚠️ ':''}${f.text}`), '', `_${R.forensicNote}_`, '');
  if (opt){ const s = opt; L.push('## Otimização', `- Original: ${kb(s.original)} → otimizado: ${kb(s.optimised)} (${(s.reduction*100).toFixed(1)}% ${s.reduction>=0?'menos':'MAIS'}).`,
    `- Alvo: ${s.target ? s.target+' PPI' : 'sem perdas'}; impressão: ${Array.isArray(s.print)?s.print.join('×')+' mm':s.print==='orig'?'tamanho original':s.print}. Resolução efetiva resultante: ${s.effMin??'—'}–${s.effMax??'—'} PPI.`,
    `- Imagens otimizadas: ${s.images} de ${s.imagesTotal}. Operações: ${s.ops.join('; ')||'nenhuma'}.`, ...s.skipped.map(k=>`- Mantida ${k.ref}: ${k.why}`), ...s.warnings.map(w=>'- ⚠️ '+w),
    ...(s.verify||[]).map(v=>`- Verificado na cópia — ${v.what}: ${v.ok?'igual':'DIFERENTE'}${v.note?` (${v.note})`:''}`), '',
    'A resolução escolhida é um alvo, não uma garantia de qualidade percebida.', ''); }
  if (R.limits.length) L.push('## Limitações desta análise', ...R.limits.map(l=>'- '+l), '');
  return L.join('\n');
}

G.PDFTools = {inspect, graphCheck, pruneResources, sweep, contentNames, optimise, privacyClean, applyMeta, copyInfo, cleanPreview, cleanScan, skewAngle, report, xmpGet, xmpSet, xmpEditable, xmpStatus, quickSigned, unpredict, pdfDate, PRESETS, PRINT, STRENGTH};
})(typeof self !== 'undefined' ? self : globalThis);

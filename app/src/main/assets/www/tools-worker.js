// PDF Dudu — inspector / optimiser / cleaner worker. Cancelling = the app terminates this worker;
// the original document is never touched here (it only receives a copy of the bytes).
// The last two files received are kept by key, so the app doesn't copy the same PDF in again for each step.
importScripts('pdf-lib.min.js', 'pdftools.js');
const T = self.PDFTools, bufs = new Map();
self.onmessage = async e => {
  const {id, kind, key, opts} = e.data; let {bytes} = e.data;
  const progress = p => self.postMessage({id, progress:p});
  try {
    if (key){ if (bytes){ bufs.delete(key); bufs.set(key, bytes);
      let tot = 0; for (const b of bufs.values()) tot += b.length;
      while (bufs.size > 2 || (bufs.size > 1 && tot > 150e6)){ const k = bufs.keys().next().value; tot -= bufs.get(k).length; bufs.delete(k); } }   // ≤2 files and ≤150 MB kept
      else { bytes = bufs.get(key); if (!bytes) throw new Error('nobuf'); } }
    let r;
    if (kind==='inspect') r = {report: await T.inspect(bytes, opts, progress)};
    else if (kind==='optimise'){ const o = await T.optimise(bytes, opts, progress); r = {bytes:o.bytes, stats:o.stats}; }
    else if (kind==='privacy'){ const o = await T.privacyClean(bytes, opts, progress); r = {bytes:o.bytes, done:o.done, residual:o.residual, after:o.after}; }
    else if (kind==='preview') r = await T.cleanPreview(bytes, opts.page, opts.clean);
    else if (kind==='report') r = {md: T.report(opts.report, opts.opt)};
    else if (kind==='graph') r = {graph: await T.graphCheck(bytes)};
    else throw new Error('kind');
    if (key && bytes.length > 150e6) bufs.delete(key);   // a single very large file is not kept between steps (R-11)
    self.postMessage({id, ...r}, r.bytes ? [r.bytes.buffer] : []);
  } catch(x){ self.postMessage({id, error:{message:x.message||String(x), user:x.user||null}}); }
};

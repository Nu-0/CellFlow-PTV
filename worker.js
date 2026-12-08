/* 蛍光細胞追跡ワーカー：cell_tracking.py（v2）の JavaScript 移植
   入力: MP4/MOV（mp4box.js + WebCodecs）または AVI（MJPEG / 非圧縮 / H.264）の File
   Pass1 ROI 検出 → Pass2 ローリング中央値背景 → Pass3 検出＋リンキング → ギャップ補間・静止整理・方向分類 */
importScripts('mp4box.all.min.js', 'mp4-muxer.js');
const BIG = 1e6;
let throttle = null;   // 書き出し中のエンコーダ待ち
const post = (type, o) => postMessage(Object.assign({ type }, o));
const prog = (stage, frac, msg) => post('progress', { stage, frac, msg });

async function openSource(file) {
  const hd = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const isAvi = fcc(hd, 0) === 'RIFF' && fcc(hd, 8) === 'AVI ';
  if (isAvi) return aviSource(file);
  const m = await demux(await file.arrayBuffer()); return { ...m, kind: 'mp4', decodeAll: (cb, st, lim) => decodeAll(m, cb, st, lim) };
}
onmessage = async e => {
  if (e.data.op === 'probe') { try { const V = await openSource(e.data.file); post('meta', { meta: { nb: V.nb, fps: V.fps, W: V.W, H: V.H, codec: V.codec, kind: V.kind } }); }
    catch (err) { post('meta', { error: String(err && err.message || err) }); } return; }
  if (e.data.op === 'roiall') {   // 全フレーム（最大 ~400 枚を等間隔に抽出）の最大値画像
    try { const V = await openSource(e.data.file), W = V.W, H = V.H, step = Math.max(1, Math.ceil(V.nb / 400));
      const cv = new OffscreenCanvas(W, H), cx = cv.getContext('2d', { willReadFrequently: true }), mx = new Uint8Array(W * H); let got = 0;
      await V.decodeAll((i, fr) => { if (i % step) return; drawSrc(cx, fr); const d = cx.getImageData(0, 0, W, H).data;
        for (let p = 0, q = 1; p < W * H; p++, q += 4) if (d[q] > mx[p]) mx[p] = d[q]; got++; }, '全フレームの確認');
      post('roiall', { W, H, mx, k: got, step }); }
    catch (err) { post('error', { msg: String(err && err.message || err), roiall: true }); }
    return; }
  if (e.data.op === 'overlay') { try { const blob = await overlayMp4(e.data); post('overlay', { blob }); }
    catch (err) { post('error', { msg: String(err && err.message || err), overlay: true }); } return; }
  if (e.data.op === 'frame0') {
    try { const V = await openSource(e.data.file), W = V.W, H = V.H, K = Math.max(1, Math.min(V.nb, e.data.k || 30));
      const cv = new OffscreenCanvas(W, H), cx = cv.getContext('2d', { willReadFrequently: true });
      const g0 = new Uint8Array(W * H), mx = new Uint8Array(W * H); let got = 0;
      await V.decodeAll((i, fr) => { drawSrc(cx, fr); const d = cx.getImageData(0, 0, W, H).data;
        for (let p = 0, q = 1; p < W * H; p++, q += 4) { const v = d[q]; if (i === 0) g0[p] = v; if (v > mx[p]) mx[p] = v; } got++; }, '最初のフレーム', K);
      post('frame0', { W, H, g0, mx, k: got }); }
    catch (err) { post('error', { msg: String(err && err.message || err), frame0: true }); }
    return; }
  if (e.data.op === 'preview') {
    try { const P = e.data.params, S = await prepare(e.data.file, P), capFps = P.capFps > 0 ? P.capFps : S.V.fps;
      let f = e.data.frame | 0, k = S.keys[0]; for (const x of S.keys) if (Math.abs(x - f) < Math.abs(k - f)) k = x;
      const bg = (await bgProvider(S, P, capFps, false))(k), r = makeDetector(S.W, S.RH, S.Y0, P).run(S.samp.get(k), bg);
      const g = S.samp.get(k).slice(), fg = new Uint8Array(S.NP), mask = new Uint8Array(S.NP);
      for (let p = 0; p < S.NP; p++) { fg[p] = Math.max(0, Math.min(255, r.gs[p] - bg[p])); mask[p] = r.mM[p] | (r.mS[p] << 1); }
      post('preview', { frame: k, keys: S.keys, W: S.W, RH: S.RH, Y0: S.Y0, Y1: S.Y1, N: S.N, D: r.D, g, fg, mask });
    } catch (err) { post('error', { msg: String(err && err.message || err), preview: true }); }
    return; }
  try { const res = await run(e.data.file, e.data.params, e.data.name); post('done', { result: res }); }
  catch (err) { post('error', { msg: String(err && err.message || err) }); }
};

/* ---------- demux ---------- */
function demux(buf) {
  return new Promise((resolve, reject) => {
    const f = MP4Box.createFile(); let track = null; const samples = [];
    f.onError = e => reject(new Error('MP4 の解析に失敗: ' + e));
    f.onReady = info => {
      track = info.videoTracks[0];
      if (!track) { reject(new Error('動画トラックが見つかりません')); return; }
      f.setExtractionOptions(track.id, null, { nbSamples: Infinity }); f.start();
    };
    f.onSamples = (id, u, s) => { for (const x of s) samples.push(x); };
    buf.fileStart = 0; f.appendBuffer(buf); f.flush();
    if (!track) { reject(new Error('MP4/MOV 形式として読めませんでした')); return; }
    const trak = f.getTrackById(track.id); let desc;
    for (const en of trak.mdia.minf.stbl.stsd.entries) {
      const box = en.avcC || en.hvcC || en.vpcC || en.av1C;
      if (box) { const s = new DataStream(undefined, 0, DataStream.BIG_ENDIAN); box.write(s); desc = new Uint8Array(s.buffer, 8); break; }
    }
    const W = track.video ? track.video.width : track.track_width, H = track.video ? track.video.height : track.track_height;
    const dur = track.duration / track.timescale;
    resolve({ codec: track.codec, desc, W, H, samples, fps: samples.length / dur, nb: samples.length });
  });
}

/* decode all frames in order; cb(frameIndex, VideoFrame) must be sync and must not close the frame */
async function decodeAll(V, cb, stage, limit = Infinity) {
  let idx = 0, err = null;
  const dec = new VideoDecoder({ output: fr => { try { if (idx < limit) cb(idx, fr); idx++; } catch (x) { err = x; } fr.close(); }, error: x => { err = x; } });
  const cfg = { codec: V.codec, codedWidth: V.W, codedHeight: V.H, optimizeForLatency: false };
  if (V.desc) cfg.description = V.desc;
  const sup = await VideoDecoder.isConfigSupported(cfg);
  if (!sup.supported) throw new Error('このブラウザはコーデック ' + V.codec + ' をデコードできません');
  dec.configure(cfg);
  for (let i = 0; i < V.samples.length; i++) {
    if (idx >= limit) break;
    const s = V.samples[i];
    dec.decode(new EncodedVideoChunk({ type: s.is_sync ? 'key' : 'delta', timestamp: 1e6 * s.cts / s.timescale, duration: 1e6 * s.duration / s.timescale, data: s.data }));
    while (dec.decodeQueueSize > 6) await new Promise(r => dec.addEventListener('dequeue', r, { once: true }));
    while (throttle && throttle()) await new Promise(r => setTimeout(r, 4));
    if (err) throw err;
    if (i % 30 === 0) { prog(stage, idx / V.nb); await new Promise(r => setTimeout(r, 0)); }
  }
  await dec.flush(); dec.close(); if (err) throw err;
  return idx;
}


/* ---------- AVI (RIFF) source: MJPEG / 非圧縮 (8/16/24/32bit, Y800) / H.264 ---------- */
const fcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const i32 = (b, o) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24);
const u16 = (b, o) => b[o] | (b[o + 1] << 8);
function blobReader(file) {
  const WIN = 1 << 22; let ws = -1, wb = null;
  return async (off, len) => {
    if (len > WIN) return new Uint8Array(await file.slice(off, off + len).arrayBuffer());
    if (!(wb && off >= ws && off + len <= ws + wb.length)) { ws = off; wb = new Uint8Array(await file.slice(off, Math.min(file.size, off + WIN)).arrayBuffer()); }
    return wb.subarray(off - ws, off - ws + len);
  };
}
async function aviSource(file) {
  const rd = blobReader(file), size = file.size;
  let vidIdx = -1, strh = null, strf = null, avih = null; const frames = [];
  function parseHdrl(b) { // b: bytes of hdrl payload (after 'hdrl')
    let p = 0, si = 0;
    while (p + 8 <= b.length) { const id = fcc(b, p), len = u32(b, p + 4);
      if (id === 'avih') avih = b.slice(p + 8, p + 8 + len);
      else if (id === 'LIST' && fcc(b, p + 8) === 'strl') {
        let q = p + 12, sh = null, sf = null; const e = p + 8 + len;
        while (q + 8 <= e) { const cid = fcc(b, q), cl = u32(b, q + 4); if (cid === 'strh') sh = b.slice(q + 8, q + 8 + cl); else if (cid === 'strf') sf = b.slice(q + 8, q + 8 + cl); q += 8 + cl + (cl & 1); }
        if (sh && fcc(sh, 0) === 'vids' && vidIdx < 0) { vidIdx = si; strh = sh; strf = sf; }
        si++; }
      p += 8 + len + (len & 1); }
  }
  async function scanMovi(a, e) {
    let c = a;
    while (c + 8 <= e) { const h = await rd(c, 12), id = fcc(h, 0), len = u32(h, 4);
      if (id === 'LIST') { await scanMovi(c + 12, c + 8 + len); }
      else if (/^\d\d(dc|db)$/.test(id) && +id.slice(0, 2) === vidIdx) frames.push([c + 8, len]);
      c += 8 + len + (len & 1);
      if (frames.length % 2000 === 0) prog('読み込み', c / size, 'AVI を解析中'); }
  }
  async function walk(a, e) {
    let c = a;
    while (c + 8 <= e) { const h = await rd(c, 12), id = fcc(h, 0), len = u32(h, 4);
      if (id === 'LIST') { const t = fcc(h, 8);
        if (t === 'hdrl') parseHdrl(await rd(c + 12, len - 4));
        else if (t === 'movi') await scanMovi(c + 12, Math.min(e, c + 8 + len)); }
      c += 8 + len + (len & 1); }
  }
  let pos = 0;
  while (pos + 12 <= size) { const h = await rd(pos, 12); if (fcc(h, 0) !== 'RIFF') break; const len = u32(h, 4);
    await walk(pos + 12, Math.min(size, pos + 8 + len)); pos += 8 + len + (len & 1); }
  if (vidIdx < 0 || !strf) throw new Error('AVI の映像ストリームが見つかりません');
  if (!frames.length) throw new Error('AVI にフレームが見つかりません');
  const W = i32(strf, 4), Hs = i32(strf, 8), H = Math.abs(Hs), bpp = u16(strf, 14), comp = fcc(strf, 16), compN = u32(strf, 16);
  const scale = u32(strh, 20), rate = u32(strh, 24);
  let fps = scale && rate ? rate / scale : (avih ? 1e6 / u32(avih, 0) : 30);
  const handler = fcc(strh, 4).trim();
  const tag = (compN === 0 || compN === 3) ? 'RAW' : comp.toUpperCase().trim();
  const base = { W, H, nb: frames.length, fps, kind: 'avi' };
  const zeroDup = async (cb, stage, get, limit = Infinity) => { let last = null;
    for (let i = 0; i < Math.min(frames.length, limit); i++) { const [o, l] = frames[i];
      if (l > 0) { const f = await get(await rd(o, l)); if (last && last.close && last !== f) last.close(); last = f; }
      if (last) cb(i, last);
      while (throttle && throttle()) await new Promise(r => setTimeout(r, 4));
      if (i % 30 === 0) { prog(stage, i / frames.length); await new Promise(r => setTimeout(r, 0)); } }
    if (last && last.close) last.close(); return frames.length; };
  if (['MJPG', 'AVRN', 'DMB1', 'JPEG', 'MJPA', 'LJPG'].includes(tag)) {
    return { ...base, codec: 'MJPEG (AVI)', decodeAll: (cb, stage, lim) => zeroDup(cb, stage, d => createImageBitmap(new Blob([d.slice()], { type: 'image/jpeg' })), lim) };
  }
  if (tag === 'RAW' || ['Y800', 'Y8', 'GREY', 'DIB', 'RGB', 'RAW'].includes(tag)) {
    const gray = ['Y800', 'Y8', 'GREY'].includes(tag);
    const bits = gray ? 8 : bpp, bottomUp = !gray && Hs > 0;
    let pal = null;
    if (bits <= 8 && !gray) { const bs = u32(strf, 0), n = u32(strf, 32) || 256; if (strf.length >= bs + 4 * n) pal = strf.slice(bs, bs + 4 * n); }
    if (![8, 16, 24, 32].includes(bits)) throw new Error(`この非圧縮 AVI（${bits} bit）には対応していません`);
    const img = new ImageData(W, H), o8 = img.data;
    const conv = d => {
      const padded = (((W * bits + 31) >> 5) << 2), tight = W * bits / 8;
      const stride = d.length >= padded * H ? padded : tight;
      for (let y = 0; y < H; y++) { const sr = (bottomUp ? H - 1 - y : y) * stride; let di = y * W * 4;
        for (let x = 0; x < W; x++, di += 4) {
          let r, g, b;
          if (bits === 8) { const v = d[sr + x]; if (pal) { b = pal[v * 4]; g = pal[v * 4 + 1]; r = pal[v * 4 + 2]; } else r = g = b = v; }
          else if (bits === 16) { const v = d[sr + 2 * x] | (d[sr + 2 * x + 1] << 8); r = ((v >> 10) & 31) * 255 / 31; g = ((v >> 5) & 31) * 255 / 31; b = (v & 31) * 255 / 31; }
          else { const k = sr + x * (bits >> 3); b = d[k]; g = d[k + 1]; r = d[k + 2]; }
          o8[di] = r; o8[di + 1] = g; o8[di + 2] = b; o8[di + 3] = 255; } }
      return img; };
    return { ...base, codec: `非圧縮 ${bits}bit (AVI)`, decodeAll: (cb, stage, lim) => zeroDup(cb, stage, conv, lim) };
  }
  if (['H264', 'X264', 'AVC1', 'DAVC', 'VSSH'].includes(tag) || ['H264', 'X264', 'AVC1'].includes(handler.toUpperCase())) {
    const nals = d => { const out = []; for (let i = 0; i + 3 < d.length; i++) if (d[i] === 0 && d[i + 1] === 0 && (d[i + 2] === 1 || (d[i + 2] === 0 && d[i + 3] === 1))) { const s = d[i + 2] === 1 ? i + 3 : i + 4; out.push([d[s] & 31, s]); i = s; } return out; };
    let codec = null;
    for (let i = 0; i < Math.min(frames.length, 50) && !codec; i++) { const [o, l] = frames[i]; if (!l) continue; const d = await rd(o, Math.min(l, 4096));
      for (const [t, s] of nals(d)) if (t === 7) { codec = 'avc1.' + [d[s + 1], d[s + 2], d[s + 3]].map(v => v.toString(16).padStart(2, '0')).join(''); break; } }
    if (!codec) throw new Error('H.264 AVI の SPS が見つかりません');
    return { ...base, codec, decodeAll: async (cb, stage, limit = Infinity) => {
      let idx = 0, err = null; const dec = new VideoDecoder({ output: fr => { try { if (idx < limit) cb(idx, fr); idx++; } catch (x) { err = x; } fr.close(); }, error: x => { err = x; } });
      const cfg = { codec, codedWidth: W, codedHeight: H };
      if (!(await VideoDecoder.isConfigSupported(cfg)).supported) throw new Error('このブラウザは ' + codec + ' をデコードできません');
      dec.configure(cfg); let started = false;
      for (let i = 0; i < frames.length; i++) { if (idx >= limit) break; const [o, l] = frames[i]; if (!l) continue; const d = (await rd(o, l)).slice();
        const key = nals(d.subarray(0, Math.min(d.length, 1 << 16))).some(([t]) => t === 5 || t === 7);
        if (!started && !key) continue; started = true;
        dec.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: Math.round(i * 1e6 / fps), data: d }));
        while (dec.decodeQueueSize > 6) await new Promise(r => dec.addEventListener('dequeue', r, { once: true }));
        while (throttle && throttle()) await new Promise(r => setTimeout(r, 4));
        if (err) throw err;
        if (i % 30 === 0) { prog(stage, i / frames.length); await new Promise(r => setTimeout(r, 0)); } }
      await dec.flush(); dec.close(); if (err) throw err; return idx; } };
  }
  throw new Error(`この AVI のコーデック（${tag || handler}）はブラウザで読めません。MP4（H.264）に変換するか、Python 版を使ってください`);
}
const drawSrc = (cx, s) => { if (s instanceof ImageData) cx.putImageData(s, 0, 0); else cx.drawImage(s, 0, 0); };

/* ---------- image helpers ---------- */
function gaussKernel(sig) {
  const ks = (Math.round(sig * 8 + 1)) | 1, r = ks >> 1, k = new Float32Array(ks); let s = 0;
  for (let i = 0; i < ks; i++) { k[i] = Math.exp(-((i - r) ** 2) / (2 * sig * sig)); s += k[i]; }
  for (let i = 0; i < ks; i++) k[i] /= s; return { k, r };
}
const refl = (i, n) => { if (n === 1) return 0; while (i < 0 || i >= n) { if (i < 0) i = -i; if (i >= n) i = 2 * n - 2 - i; } return i; };
function blur(src, W, H, G, tmp, out) {
  const { k, r } = G;
  for (let y = 0; y < H; y++) { const o = y * W;
    for (let x = 0; x < W; x++) { let s = 0;
      if (x >= r && x < W - r) for (let j = -r; j <= r; j++) s += k[j + r] * src[o + x + j];
      else for (let j = -r; j <= r; j++) s += k[j + r] * src[o + refl(x + j, W)];
      tmp[o + x] = s; } }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let s = 0;
    for (let j = -r; j <= r; j++) s += k[j + r] * tmp[refl(y + j, H) * W + x];
    out[y * W + x] = s; }
  return out;
}
function selK(a, n, k) { let l = 0, h = n - 1;
  while (l < h) { const p = a[(l + h) >> 1]; let i = l, j = h;
    while (i <= j) { while (a[i] < p) i++; while (a[j] > p) j--; if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; } }
    if (k <= j) h = j; else if (k >= i) l = i; else return a[k]; }
  return a[k]; }
function medianSel(a, n) { // a: Uint8Array scratch (modified); numpy median semantics
  const sel = k => { let l = 0, h = n - 1;
    while (l < h) { const p = a[(l + h) >> 1]; let i = l, j = h;
      while (i <= j) { while (a[i] < p) i++; while (a[j] > p) j--; if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; } }
      if (k <= j) h = j; else if (k >= i) l = i; else return a[k]; }
    return a[k]; };
  if (n & 1) return sel(n >> 1);
  const hi = sel(n >> 1); let lo = -1; for (let i = 0; i < (n >> 1); i++) if (a[i] > lo) lo = a[i];
  return (lo + hi) / 2;
}

/* ---------- assignment (Hungarian on sparse components) ---------- */
function hung(a, n, m) { // n<=m, a[(i-1)*m+(j-1)]
  const INF = 1e18, u = new Float64Array(n + 1), v = new Float64Array(m + 1), p = new Int32Array(m + 1), way = new Int32Array(m + 1);
  for (let i = 1; i <= n; i++) {
    p[0] = i; let j0 = 0; const minv = new Float64Array(m + 1).fill(INF), used = new Uint8Array(m + 1);
    do { used[j0] = 1; const i0 = p[j0]; let delta = INF, j1 = 0;
      for (let j = 1; j <= m; j++) if (!used[j]) { const cur = a[(i0 - 1) * m + j - 1] - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; } if (minv[j] < delta) { delta = minv[j]; j1 = j; } }
      for (let j = 0; j <= m; j++) if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else minv[j] -= delta;
      j0 = j1; } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
  }
  const res = []; for (let j = 1; j <= m; j++) if (p[j]) res.push([p[j] - 1, j - 1]); return res;
}
/* edges: [[r,c,cost],...] with cost<BIG ; returns pairs [r,c] equivalent to scipy LSA on dense BIG-padded matrix */
function assign(R, C, edges) {
  if (!edges.length) return [];
  const par = new Int32Array(R + C); for (let i = 0; i < R + C; i++) par[i] = i;
  const f = x => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
  for (const [r, c] of edges) { const a = f(r), b = f(R + c); if (a !== b) par[a] = b; }
  const comp = new Map();
  for (const e of edges) { const k = f(e[0]); let g = comp.get(k); if (!g) comp.set(k, g = []); g.push(e); }
  const out = [];
  for (const g of comp.values()) {
    if (g.length === 1) { out.push([g[0][0], g[0][1]]); continue; }
    const rs = [...new Set(g.map(e => e[0]))], cs = [...new Set(g.map(e => e[1]))];
    const ri = new Map(rs.map((r, i) => [r, i])), ci = new Map(cs.map((c, i) => [c, i]));
    const tr = rs.length > cs.length, n = tr ? cs.length : rs.length, m = tr ? rs.length : cs.length;
    const a = new Float64Array(n * m).fill(BIG);
    for (const [r, c, w] of g) { const i = ri.get(r), j = ci.get(c); if (tr) a[j * m + i] = w; else a[i * m + j] = w; }
    for (const [i, j] of hung(a, n, m)) {
      const w = a[i * m + j]; if (w >= BIG) continue;
      out.push(tr ? [rs[j], cs[i]] : [rs[i], cs[j]]);
    }
  }
  return out;
}

const median = arr => { const a = arr.filter(Number.isFinite).sort((x, y) => x - y), n = a.length; if (!n) return NaN; return n & 1 ? a[n >> 1] : (a[n / 2 - 1] + a[n / 2]) / 2; };



/* ---------- オーバーレイ動画（MP4, H.264）を書き出す ---------- */
function vcolW(v, lo, hi) { const st = [[44, 62, 158], [98, 168, 232], [217, 217, 217], [242, 166, 90], [200, 16, 46]];
  let x = v < 0 ? 0.5 * (1 - Math.min(1, v / lo)) : 0.5 + 0.5 * Math.min(1, v / hi); if (!isFinite(x)) x = .5; x = Math.max(0, Math.min(1, x)) * 4;
  const i = Math.min(3, Math.floor(x)), f = x - i, a = st[i], b = st[i + 1]; return `rgb(${a.map((c, k) => Math.round(c + (b[k] - c) * f)).join(',')})`; }
async function overlayMp4(o) {
  const V = await openSource(o.file), W = V.W, H = V.H, stride = o.stride || 1, N = o.N;
  const y0 = Math.max(0, o.y0), y1 = Math.min(H, o.y1), sc = Math.min(1, 1920 / W);
  const OW = Math.round(W * sc / 2) * 2, OH = Math.max(2, Math.round((y1 - y0) * sc / 2) * 2), X = x => x * OW / W, Y = y => (y - y0) * OH / (y1 - y0);
  const cv = new OffscreenCanvas(W, H), cx = cv.getContext('2d', { willReadFrequently: false }), oc = new OffscreenCanvas(OW, OH), g = oc.getContext('2d');
  const tr = o.traces, TV = new Map(o.tracks.map(t => [t.id, t])), stat = o.stationary ? o.tracks.filter(t => t.dir === 's' && t.mx != null) : [];
  const sel = o.sel ? new Set(o.sel) : null, bs = (a, v) => { let l = 0, h = a.length - 1, r = -1; while (l <= h) { const m = (l + h) >> 1; if (a[m] <= v) { r = m; l = m + 1; } else h = m - 1; } return r; };
  let codec = null; for (const c of ['avc1.640028', 'avc1.4d0028', 'avc1.42002a']) { try { if ((await VideoEncoder.isConfigSupported({ codec: c, width: OW, height: OH })).supported) { codec = c; break; } } catch (e) {} }
  if (!codec) throw new Error('このブラウザは H.264 の書き出しに対応していません');
  const muxer = new Mp4Muxer.Muxer({ target: new Mp4Muxer.ArrayBufferTarget(), video: { codec: 'avc', width: OW, height: OH, frameRate: o.outFps }, fastStart: 'in-memory' });
  let err = null; const enc = new VideoEncoder({ output: (ch, meta) => muxer.addVideoChunk(ch, meta), error: e => { err = e; } });
  enc.configure({ codec, width: OW, height: OH, bitrate: Math.min(20e6, OW * OH * o.outFps * 0.12), framerate: o.outFps });
  throttle = () => enc.encodeQueueSize > 8;
  try { await V.decodeAll((i, fr) => {
    if (i % stride) return; const f = i / stride; if (f >= N) return;
    drawSrc(cx, fr); g.filter = `brightness(${o.bri})`; g.drawImage(cv, 0, y0, W, y1 - y0, 0, 0, OW, OH); g.filter = 'none';
    g.save(); g.lineJoin = 'round'; g.font = '12px sans-serif'; g.textBaseline = 'bottom';
    if (stat.length) { g.setLineDash([3, 3]); g.lineWidth = 1.2; g.strokeStyle = 'rgba(210,210,210,.85)';
      for (const t of stat) if (t.f0 <= f && f <= t.f1) { g.beginPath(); g.arc(X(t.mx), Y(t.my), 5, 0, 7); g.stroke(); } g.setLineDash([]); }
    for (const a of tr) { if (a.f[0] > f || a.f[a.f.length - 1] < f - 2) continue; const j = bs(a.f, f); if (j < 0) continue;
      const t = TV.get(a.id), st = Math.max(0, bs(a.f, f - o.trail - 1) + 1), hl = a.id === o.hl, c = hl ? '#fff' : vcolW(t.v, o.vr[0], o.vr[1]);
      g.globalAlpha = sel && !sel.has(a.id) && !hl ? .15 : 1; g.strokeStyle = c; g.lineWidth = hl ? 3 : 1.6; g.beginPath();
      for (let k = st; k <= j; k++) k === st ? g.moveTo(X(a.x[k]), Y(a.y[k])) : g.lineTo(X(a.x[k]), Y(a.y[k])); g.stroke();
      if (a.f[j] >= f - 2) { g.beginPath(); g.arc(X(a.x[j]), Y(a.y[j]), hl ? 8 : 6, 0, 7); g.stroke();
        if ((o.labels && g.globalAlpha === 1) || hl) { g.fillStyle = c; g.fillText('#' + a.id, X(a.x[j]) + 7, Y(a.y[j]) - 5); } } }
    g.globalAlpha = 1; g.fillStyle = 'rgba(0,0,0,.55)'; g.fillRect(6, 6, 330, 20); g.fillStyle = '#fff'; g.textBaseline = 'middle'; g.font = '13px sans-serif';
    g.fillText(`frame ${i}   t = ${(f / o.fps).toFixed(o.fps > 200 ? 4 : 3)} s (real)`, 12, 16); g.restore();
    const vf = new VideoFrame(oc, { timestamp: Math.round(f * 1e6 / o.outFps), duration: Math.round(1e6 / o.outFps) });
    enc.encode(vf, { keyFrame: f % Math.max(1, Math.round(o.outFps * 2)) === 0 }); vf.close();
    if (f % 30 === 0) prog('動画を書き出し', f / N);
  }, '動画を書き出し'); } finally { throttle = null; }
  await enc.flush(); enc.close(); if (err) throw err; muxer.finalize();
  return new Blob([muxer.target.buffer], { type: 'video/mp4' });
}

/* ---------- prepared state: ROI と背景サンプル（プレビューと本解析で共用） ---------- */
let ST = null;
async function prepare(file, P) {
  const key = `${file.name}|${file.size}|${file.lastModified}|${P.y0}|${P.y1}`;
  if (ST && ST.key === key) return ST;
  ST = null;
  const V = await openSource(file), W = V.W, H = V.H;
  const cv = new OffscreenCanvas(W, H), cx = cv.getContext('2d', { willReadFrequently: true });
  let Y0, Y1;
  if (P.y0 >= 0 && P.y1 > P.y0) { Y0 = Math.max(0, P.y0 | 0); Y1 = Math.min(H, P.y1 | 0); }
  else {
    const prof = new Float64Array(H); let cnt = 0; const step = Math.max(1, Math.floor(V.nb / 30));
    await V.decodeAll((i, fr) => { if (i % step) return; drawSrc(cx, fr); const d = cx.getImageData(0, 0, W, H).data;
      for (let y = 0; y < H; y++) { let s = 0; for (let x = 0; x < W; x++) s += d[(y * W + x) * 4 + 1]; prof[y] += s / W; } cnt++; }, 'ROI 検出');
    let mn = Infinity; for (let y = 0; y < H; y++) { prof[y] /= cnt; if (prof[y] < mn) mn = prof[y]; }
    let a = -1, b = -1; for (let y = 0; y < H; y++) if (prof[y] > mn + 0.5) { if (a < 0) a = y; b = y; }
    if (a < 0) { a = 0; b = H - 1; }
    Y0 = Math.max(0, a - 20); Y1 = Math.min(H, b + 20);
  }
  const RH = Y1 - Y0, NP = RH * W;
  const samp = new Map(), sstep = Math.max(5, Math.ceil(V.nb / 400));
  const N = await V.decodeAll((i, fr) => { if (i % sstep) return; drawSrc(cx, fr); const d = cx.getImageData(0, Y0, W, RH).data;
    const g = new Uint8Array(NP); for (let p = 0; p < NP; p++) g[p] = d[p * 4 + 1]; samp.set(i, g); }, '背景サンプル');
  const keys = [...samp.keys()].sort((a, b) => a - b);
  ST = { key, V, W, H, Y0, Y1, RH, NP, samp, keys, sstep, N, cv, cx, bgCache: new Map() };
  return ST;
}
/* 背景：rolling（±win 秒の中央値）/ median（全体の中央値）/ low（全体の暗い側 10%）/ range（指定区間の中央値） */
function bgImage(S, ks, q, sigma) {
  const NP = S.NP, n = ks.length, sc = new Uint8Array(Math.max(1, n)), out = new Float32Array(NP), arr = ks.map(k => S.samp.get(k)), kq = Math.round(q * (n - 1));
  for (let p = 0; p < NP; p++) { for (let s = 0; s < n; s++) sc[s] = arr[s][p]; out[p] = q === 0.5 ? medianSel(sc, n) : selK(sc, n, kq); }
  return blur(out, S.W, S.RH, gaussKernel(sigma), new Float32Array(NP), new Float32Array(NP));
}
const thin = (ks, m) => ks.length > m ? Array.from({ length: m }, (_, j) => ks[Math.floor(j * ks.length / m)]) : ks;
async function bgProvider(S, P, capFps, eager) {
  const mode = P.bgMode || 'rolling', win = P.bgWin > 0 ? P.bgWin : 2.5, sig = P.sigma;
  if (mode !== 'rolling') {
    const key = `${mode}|${sig}|${mode === 'range' ? P.bgT0 + '-' + P.bgT1 + '|' + capFps : ''}`;
    if (!S.bgCache.has(key)) {
      let ks = S.keys;
      if (mode === 'range') { const r = ks.filter(k => k / capFps >= (P.bgT0 || 0) && k / capFps <= (P.bgT1 > 0 ? P.bgT1 : Infinity)); if (r.length) ks = r; }
      prog('背景計算', 0); S.bgCache.set(key, bgImage(S, thin(ks, mode === 'low' ? 401 : 201), mode === 'low' ? 0.1 : 0.5, sig));
    }
    const bg = S.bgCache.get(key); return () => bg;
  }
  const half = Math.max(1, Math.round(win * capFps)), cstep = Math.max(25, Math.ceil(S.N / 72)), BC = [];
  for (let c = 0; c < S.N; c += cstep) BC.push(c);
  const kc = c => `roll|${sig}|${half}|${c}`;
  const at = c => { const k = kc(c); if (!S.bgCache.has(k)) S.bgCache.set(k, bgImage(S, thin(S.keys.filter(x => x >= c - half && x <= c + half), 61), 0.5, sig)); return S.bgCache.get(k); };
  if (eager) for (let i = 0; i < BC.length; i++) { at(BC[i]); if (i % 4 === 0) { prog('背景計算', i / BC.length); await new Promise(r => setTimeout(r, 0)); } }
  return f => { let bi = 0, bd = Infinity; for (let i = 0; i < BC.length; i++) { const d = Math.abs(BC[i] - f); if (d < bd) { bd = d; bi = i; } } return at(BC[bi]); };
}
/* 検出：付着（静止）細胞は背景画像から、動く粒子は背景を引いた画像から、別々に探す */
function makeDetector(W, RH, Y0, P) {
  const NP = W * RH, G = gaussKernel(P.sigma), tmp = new Float32Array(NP), gs = new Float32Array(NP), g8 = new Float32Array(NP);
  const fgr = new Uint8Array(NP), dil = new Uint8Array(NP), mM = new Uint8Array(NP), mS = new Uint8Array(NP), lab = new Int32Array(NP);
  const half = Math.max(0, P.closeW >> 1), sep = P.sepLayers !== false;
  function cc(mask, wf, layer, out) {
    const parent = [0]; let nl = 0;
    const find = x => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    const uni = (a, b) => { a = find(a); b = find(b); if (a !== b) { if (a < b) parent[b] = a; else parent[a] = b; } };
    for (let y = 0; y < RH; y++) for (let x = 0; x < W; x++) { const p = y * W + x; if (!mask[p]) { lab[p] = 0; continue; }
      let m = 0; const a1 = x > 0 && mask[p - 1] ? lab[p - 1] : 0, q = p - W;
      const a2 = y > 0 && x > 0 && mask[q - 1] ? lab[q - 1] : 0, a3 = y > 0 && mask[q] ? lab[q] : 0, a4 = y > 0 && x < W - 1 && mask[q + 1] ? lab[q + 1] : 0;
      for (const l of [a1, a2, a3, a4]) if (l && (!m || l < m)) m = l;
      if (!m) { nl++; parent.push(nl); lab[p] = nl; } else { lab[p] = m; for (const l of [a1, a2, a3, a4]) if (l) uni(m, l); } }
    const st = new Map();
    for (let y = 0; y < RH; y++) for (let x = 0; x < W; x++) { const p = y * W + x; if (!lab[p]) continue; const r = find(lab[p]);
      let o = st.get(r); if (!o) st.set(r, o = { a: 0, s: 0, sx: 0, sy: 0, mx: 0, x0: x, x1: x, y0: y, y1: y });
      const v = wf(p); o.a++; o.s += v; o.sx += v * x; o.sy += v * y; if (gs[p] > o.mx) o.mx = gs[p];
      if (x < o.x0) o.x0 = x; if (x > o.x1) o.x1 = x; if (y < o.y0) o.y0 = y; if (y > o.y1) o.y1 = y; }
    for (const o of st.values()) { if (o.a < P.minArea || o.s <= 0) continue; out.push([o.sx / o.s, Y0 + o.sy / o.s, o.a, o.mx, o.x1 - o.x0 + 1, o.y1 - o.y0 + 1, layer]); }
  }
  return { run(u8, bg) {
    for (let p = 0; p < NP; p++) g8[p] = u8[p];
    blur(g8, W, RH, G, tmp, gs);
    for (let p = 0; p < NP; p++) fgr[p] = gs[p] - bg[p] > P.fgthr ? 1 : 0;
    for (let y = 0; y < RH; y++) { const o = y * W; let c = 0;
      for (let x = -half; x < W + half; x++) { const add = x + half, rem = x - half - 1;
        if (add < W && add >= 0) c += fgr[o + add]; if (rem >= 0 && rem < W) c -= fgr[o + rem];
        if (x >= 0 && x < W) dil[o + x] = c > 0 ? 1 : 0; } }
    for (let y = 0; y < RH; y++) { const o = y * W; let z = 0;
      for (let x = -half; x < W + half; x++) { const add = x + half, rem = x - half - 1;
        if (add < W && add >= 0 && !dil[o + add]) z++; if (rem >= 0 && rem < W && !dil[o + rem]) z--;
        if (x >= 0 && x < W) mM[o + x] = z === 0 ? 1 : 0; } }
    const D = [];
    if (sep) {
      for (let p = 0; p < NP; p++) mS[p] = gs[p] > P.thr && bg[p] > P.thr * 0.5 ? 1 : 0;
      const Dm = [], Ds = [];
      cc(mM, p => Math.max(0, gs[p] - bg[p]), 0, Dm); cc(mS, p => bg[p], 1, Ds);
      for (const d of Dm) if (!Ds.some(s => Math.abs(s[0] - d[0]) < 3 && Math.abs(s[1] - d[1]) < 3)) D.push(d);
      for (const d of Ds) D.push(d);
    } else {
      for (let p = 0; p < NP; p++) { if (gs[p] > P.thr) mM[p] = 1; mS[p] = 0; }
      cc(mM, p => gs[p], 0, D);
    }
    return { D, gs, bg, mM, mS };
  } };
}

/* ---------- main ---------- */
async function run(file, P, name) {
  prog('読み込み', 0, '動画を解析中');
  const V = (await prepare(file, P)).V;
  // 撮影 fps：高速度カメラの動画は再生 fps（ファイルの fps）より速く撮影されており、再生時間が伸びている
  const fileFps = P.outFps > 0 ? P.outFps : V.fps;   // 出力 fps（ファイルの再生用 fps）
  const capFps = P.capFps > 0 ? P.capFps : (P.capDur > 0 ? V.nb / P.capDur : fileFps);
  const stride = P.stride > 0 ? Math.round(P.stride) : Math.max(1, Math.ceil(V.nb * V.W * V.H / (6000 * 1440 * 1024)));
  const fps = capFps / stride;   // 解析に使う実時間のフレームレート
  // 実時間の基準（撮影 fps・解析間隔に依存しない）
  const VWIN = P.vwin > 0 ? P.vwin : 1 / 30;            // 速度を測る時間窓 [s]
  const DW = Math.max(1, Math.round(fps * VWIN));        // その窓のフレーム数
  const VS_STILL = P.vStill > 0 ? P.vStill : 30;         // 静止とみなす速さ [px/s]
  const VS_SPLIT = VS_STILL * 1.5, VS_MOV = VS_STILL * 2;
  const winPairs = a => { const out = []; let j = 0; for (let i = 0; i < a.length; i++) { if (j <= i) j = i + 1; while (j < a.length && a[j][1] - a[i][1] < DW) j++; if (j >= a.length) break; out.push([i, j]); } if (!out.length && a.length > 1) out.push([0, a.length - 1]); return out; };
  const winSpeed = a => { const pr = winPairs(a); if (!pr.length) return 0; return median(pr.map(([i, j]) => Math.hypot(a[j][2] - a[i][2], a[j][3] - a[i][3]) / (a[j][1] - a[i][1]) * fps)); };
  const S = await prepare(file, P);
  const { W, H, Y0, Y1, RH, NP, cv, cx } = S, N = S.N;
  const getBG = await bgProvider(S, P, capFps, true);
  const DET = makeDetector(W, RH, Y0, P), u8 = new Uint8Array(NP);
  function detect(i, d) { for (let p = 0; p < NP; p++) u8[p] = d[p * 4 + 1]; return DET.run(u8, getBG(i)).D; }
  let flowSgn = 0; // 現在の主な流れの向き（+1: 右, -1: 左, 0: 不明・停滞）
  function newbornCost(dx, dy, w) { // dx already /m
    let c = BIG; const h = Math.hypot(dx, dy);
    if (Math.abs(dx) <= 4 && Math.abs(dy) <= 4) c = h;
    const pv = P.k * Math.max(w, 2), tol = 0.6 * pv + 10, e = Math.abs(Math.abs(dx) - pv);
    if (e <= tol && Math.abs(dy) <= 6 && (!flowSgn || Math.sign(dx) === flowSgn)) c = Math.min(c, 2 + 5 * e / tol + Math.abs(dy));
    if (h <= 12) c = Math.min(c, 3 + h / 2);
    return c;
  }
  const tracks = new Map(); const recs = []; let nid = 0; const ft = [];
  const PV0 = Math.max(0, Y0 - 30), PVH = Math.min(H, Y1 + 30) - PV0, pvw = V.kind === 'avi', pvs = [];
  const pk = Math.min(1, 960 / W), PW = Math.round(W * pk), PH = Math.max(1, Math.round(PVH * pk)); let NA = 0;
  await V.decodeAll((i, fr) => {
    if (i % stride) return; const f = i / stride; NA = f + 1;
    ft[f] = typeof fr.timestamp === 'number' ? +(fr.timestamp / 1e6).toFixed(6) : +(i / fileFps).toFixed(6);
    drawSrc(cx, fr); const d = cx.getImageData(0, Y0, W, RH).data;
    if (pvw) { const pc = new OffscreenCanvas(PW, PH); pc.getContext('2d').drawImage(cv, 0, PV0, W, PVH, 0, 0, PW, PH); pvs[f] = pc.convertToBlob({ type: 'image/jpeg', quality: 0.8 }); }
    const D = detect(i, d); const ids = [...tracks.keys()]; const edges = [];
    if (P.flowPrior !== false) { const vs = []; for (const t of tracks.values()) if (t.n >= 3 && t.miss === 0 && Math.abs(t.x - t.x0) > 6) vs.push(t.vx);
      const md = vs.length >= 5 ? median(vs) : 0; flowSgn = Math.abs(md) * fps > VS_STILL * 3 ? Math.sign(md) : 0; }
    for (let r = 0; r < ids.length; r++) { const t = tracks.get(ids[r]), m = t.miss + 1;
      for (let c = 0; c < D.length; c++) {
        const dx = D[c][0] - t.x, dy = D[c][1] - t.y; let cost;
        if (t.n === 1) cost = newbornCost(dx / m, dy, t.w);
        else { const e = Math.hypot(dx - t.vx * m, dy - t.vy * m), gate = Math.max(4, 0.3 * Math.abs(t.vx)) + 2 * (m - 1);
          cost = e <= gate ? e : BIG;
          if (Math.abs(t.vx) < 2) cost = Math.min(cost, newbornCost(dx / m, dy, 0) + 5); }
        if (cost < BIG) edges.push([r, c, cost]); } }
    const usedT = new Set(), usedD = new Set();
    for (const [r, c] of assign(ids.length, D.length, edges)) {
      const k = ids[r], t = tracks.get(k), m = t.miss + 1, vx = (D[c][0] - t.x) / m, vy = (D[c][1] - t.y) / m, a = t.n === 1 ? 1 : 0.6;
      t.vx = a * vx + (1 - a) * t.vx; t.vy = a * vy + (1 - a) * t.vy; t.x = D[c][0]; t.y = D[c][1]; t.w = D[c][4]; t.n++; t.miss = 0;
      recs.push([k, f, ...D[c].slice(0, 6)]); usedT.add(k); usedD.add(c); }
    for (const k of ids) if (!usedT.has(k)) { const t = tracks.get(k); t.miss++; const px = t.x + t.vx * t.miss;
      if (t.miss > P.memory || !(px > -30 && px < W + 30)) tracks.delete(k); }
    for (let c = 0; c < D.length; c++) if (!usedD.has(c)) { tracks.set(nid, { x: D[c][0], y: D[c][1], x0: D[c][0], w: D[c][4], vx: 0, vy: 0, n: 1, miss: 0 }); recs.push([nid, f, ...D[c].slice(0, 6)]); nid++; }
  }, '検出・追跡');

  /* ---------- post-processing ---------- */
  prog('後処理', 0, 'ギャップ補間');
  // recs: [id, f, x, y, area, peak, w, h]
  let T = new Map();
  const rebuild = () => { T = new Map(); for (const r of recs) { let a = T.get(r[0]); if (!a) T.set(r[0], a = []); a.push(r); }
    for (const [k, a] of T) { a.sort((p, q) => p[1] - q[1]); const out = []; let last = -1; for (const r of a) { if (r[1] !== last) out.push(r); last = r[1]; } T.set(k, out); } };
  const relabel = mp => { const root = k => { let g = 0; while (mp.has(k) && g++ < 1e6) k = mp.get(k); return k; }; for (const r of recs) r[0] = root(r[0]); };
  const dedupe = () => { rebuild(); recs.length = 0; for (const a of T.values()) for (const r of a) recs.push(r); };
  rebuild();
  const vel = (a, last) => { const s = last ? a.slice(-4) : a.slice(0, 4); if (s.length < 2) return NaN; const df = s[s.length - 1][1] - s[0][1]; return df ? (s[s.length - 1][2] - s[0][2]) / df : NaN; };
  for (let it = 0; it < 4; it++) {
    const keys = [...T.keys()], S = keys.map(k => { const a = T.get(k); return { k, f0: a[0][1], f1: a[a.length - 1][1], x0: a[0][2], y0: a[0][3], x1: a[a.length - 1][2], y1: a[a.length - 1][3], n: a.length, vs: vel(a, false), ve: vel(a, true) }; });
    const byF0 = new Map(); S.forEach((s, j) => { let l = byF0.get(s.f0); if (!l) byF0.set(s.f0, l = []); l.push(j); });
    const E = S.map((s, i) => [s, i]).filter(([s]) => s.n >= 2 && Math.abs(s.ve) * fps > VS_MOV);
    const edges = [];
    E.forEach(([a], ei) => { for (let gap = 1; gap <= P.maxgap; gap++) { const l = byF0.get(a.f1 + gap); if (!l) continue;
      for (const j of l) { const b = S[j]; if (b.k === a.k) continue;
        const ex = Math.abs(b.x0 - (a.x1 + a.ve * gap)), ey = Math.abs(b.y0 - a.y1), tol = 6 + 0.3 * Math.abs(a.ve) * Math.sqrt(Math.max(gap, 1));
        const vok = !Number.isFinite(b.vs) || Math.abs(b.vs - a.ve) < 0.5 * Math.abs(a.ve) + 3;
        if (ex < tol && ey < 5 && vok) edges.push([ei, j, ex / tol + ey / 5 + 0.3 * gap]); } } });
    const pairs = assign(E.length, S.length, edges);
    if (!pairs.length) break;
    const mp = new Map(); for (const [ei, j] of pairs) mp.set(S[j].k, E[ei][0].k);
    relabel(mp); dedupe();
  }
  // (i) split stationary tracks at isolated jumps
  prog('後処理', 0.4, '静止トラックの整理');
  let nextId = 1e7;
  for (const [k, a] of T) { const steps = []; for (let i = 1; i < a.length; i++) steps.push(Math.hypot(a[i][2] - a[i - 1][2], a[i][3] - a[i - 1][3]));
    if (!(winSpeed(a) < VS_SPLIT)) continue; let cur = k;
    for (let i = 1; i < a.length; i++) { if (steps[i - 1] > 5) cur = nextId++; a[i][0] = cur; } }
  dedupe();
  // (ii) merge stationary fragments at the same spot
  const medStep = a => { const s = []; for (let i = 1; i < a.length; i++) s.push(Math.hypot(a[i][2] - a[i - 1][2], a[i][3] - a[i - 1][3])); const m = median(s); return Number.isFinite(m) ? m : 0; };
  for (let it = 0; it < 5; it++) {
    const St = []; for (const [k, a] of T) if (winSpeed(a) < VS_STILL) St.push({ k, f0: a[0][1], f1: a[a.length - 1][1], xm: median(a.map(r => r[2])), ym: median(a.map(r => r[3])) });
    const grid = new Map(), key = (x, y) => Math.floor(x / 4) + ',' + Math.floor(y / 4);
    St.forEach((s, j) => { const kk = key(s.xm, s.ym); let l = grid.get(kk); if (!l) grid.set(kk, l = []); l.push(j); });
    const edges = [];
    St.forEach((a, i) => { const gx = Math.floor(a.xm / 4), gy = Math.floor(a.ym / 4);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) { const l = grid.get((gx + dx) + ',' + (gy + dy)); if (!l) continue;
        for (const j of l) { const b = St[j], gap = b.f0 - a.f1, dist = Math.hypot(b.xm - a.xm, b.ym - a.ym);
          if (gap >= 1 && gap <= 150 && dist < 3) edges.push([i, j, dist + gap / 50]); } } });
    const pairs = assign(St.length, St.length, edges);
    if (!pairs.length) break;
    const mp = new Map(); for (const [i, j] of pairs) mp.set(St[j].k, St[i].k);
    relabel(mp); dedupe();
  }
  // (iii) detachment
  const detach = new Set();
  { const still = [], mov = [];
    for (const [k, a] of T) { const md = winSpeed(a), o = { k, f0: a[0][1], f1: a[a.length - 1][1], x0: a[0][2], y0: a[0][3], x1: a[a.length - 1][2], y1: a[a.length - 1][3], n: a.length };
      if (md < VS_STILL && o.n >= 10) still.push(o); else if (md > VS_MOV && Math.hypot(o.x1 - o.x0, o.y1 - o.y0) > 10) mov.push(o); }
    const byF0 = new Map(); mov.forEach((m, j) => { let l = byF0.get(m.f0); if (!l) byF0.set(m.f0, l = []); l.push(j); });
    const edges = [];
    still.forEach((s, i) => { for (let gap = 1; gap <= 2; gap++) { const l = byF0.get(s.f1 + gap); if (!l) continue;
      for (const j of l) { const m = mov[j], dx = m.x0 - s.x1, dy = Math.abs(m.y0 - s.y1); if (Math.abs(dx) < 40 && dy < 4) edges.push([i, j, dy + Math.abs(dx) / 10]); } } });
    const mp = new Map(); for (const [i, j] of assign(still.length, mov.length, edges)) { mp.set(mov[j].k, still[i].k); detach.add(still[i].k); }
    if (mp.size) { relabel(mp); dedupe(); } }

  /* ---------- summary & classification ---------- */
  prog('後処理', 0.8, '方向分類');
  const keep = [...T.entries()].filter(([, a]) => a.length >= P.minlen).sort((p, q) => p[0] - q[0]);
  const Sm = keep.map(([k, a], i) => ({ k, id: i, a, f0: a[0][1], f1: a[a.length - 1][1], dx: a[a.length - 1][2] - a[0][2], dy: a[a.length - 1][3] - a[0][3], det: detach.has(k) }));
  const lm = Sm.filter(s => Math.abs(s.dx) > 400), slope = lm.length ? median(lm.map(s => s.dy / s.dx)) : 0;
  const ux = -1 / Math.hypot(1, slope), uy = -slope / Math.hypot(1, slope);
  const tracksOut = [], traces = [], stepsT = [], stepsV = [];
  for (const s of Sm) {
    const a = s.a, along = s.dx * ux + s.dy * uy, across = -s.dx * uy + s.dy * ux, net = Math.hypot(s.dx, s.dy);
    const ang = Math.atan2(across, along) * 180 / Math.PI;
    const ms = winSpeed(a), dur = Math.max(1, s.f1 - s.f0);
    let dir; if (!s.det && (net < 6 || ms < VS_STILL)) dir = 's'; else if (Math.abs(ang) <= 45) dir = 'd'; else if (Math.abs(ang) >= 135) dir = 'u'; else dir = ang > 0 ? 'xd' : 'xu';
    const v = along / dur * fps;
    const ym = (a[0][3] + a[a.length - 1][3]) / 2;
    const o = { id: s.id, dir, det: s.det, f0: s.f0, f1: s.f1, n: a.length, v: +v.toFixed(1), sp: +(net / dur * fps).toFixed(1), along: +along.toFixed(1), ang: +ang.toFixed(1), y: +ym.toFixed(1), x0: +a[0][2].toFixed(1), peak: +(a.reduce((q, r) => q + r[5], 0) / a.length).toFixed(1) };
    if (dir === 's') { o.mx = +median(a.map(r => r[2])).toFixed(1); o.my = +median(a.map(r => r[3])).toFixed(1); }
    tracksOut.push(o);
    if (dir !== 's') {
      traces.push({ id: s.id, f: a.map(r => r[1]), x: a.map(r => +r[2].toFixed(1)), y: a.map(r => +r[3].toFixed(1)), t: a.map(r => +(r[1] / fps).toFixed(3)), s: a.map(r => +(((r[2] - a[0][2]) * ux + (r[3] - a[0][3]) * uy)).toFixed(1)) });
      for (const [i, j] of winPairs(a)) { const df = a[j][1] - a[i][1]; stepsT.push(+((a[i][1] + a[j][1]) / 2 / fps).toFixed(4)); stepsV.push(+((((a[j][2] - a[i][2]) * ux + (a[j][3] - a[i][3]) * uy) / df * fps)).toFixed(1)); }
    }
  }
  prog('完了', 1, '');
  const preview = pvw ? { y0: PV0, h: PVH, frames: await Promise.all(Array.from({ length: NA }, (_, i) => pvs[i] || null)) } : null;
  return { name, fps, capFps, fileFps, stride, nbFile: N, N: NA, W, H, Y0, Y1, slope, ft, preview, codec: V.codec, params: P, tracks: tracksOut, traces, steps: { t: stepsT, v: stepsV } };
}

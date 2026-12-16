const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;

// Where the crew board's shared data lives. Point DATA_DIR at a Railway volume
// mount so it survives redeploys, not just page refreshes.
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const DATA_FILE = path.join(DATA_DIR, 'board.json');
const META_FILE = path.join(DATA_DIR, 'board-meta.json');
const HIST_DIR = path.join(DATA_DIR, 'history');
const HIST_INDEX = path.join(HIST_DIR, 'index.json');

// Version-history tuning (overridable so tests can run fast).
const BURST_GAP_MS = Number(process.env.BURST_GAP_MS) || 60 * 1000;        // pause that ends an editing burst
const MAX_BURST_MS = Number(process.env.MAX_BURST_MS) || 3 * 60 * 1000;    // longest stretch before a checkpoint
const MAX_AUTO_VERSIONS = Number(process.env.MAX_AUTO_VERSIONS) || 400;   // named versions are never pruned
const MAX_AGE_DAYS = Number(process.env.MAX_AGE_DAYS) || 120;
const BIG_CHANGE_ASSIGNMENTS = 8;                                          // this many moves in one save = checkpoint first
const MAX_BODY_BYTES = 5 * 1024 * 1024;

try { fs.mkdirSync(HIST_DIR, { recursive: true }); } catch (e) { /* already exists */ }

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

// ---------- small helpers ----------
function atomicWrite(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}
function sha(text) { return crypto.createHash('sha1').update(text).digest('hex'); }
function safeParse(t) { try { return JSON.parse(t); } catch (e) { return null; } }
function sendJSON(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req, res, cb) {
  let body = '';
  let aborted = false;
  req.on('data', chunk => {
    body += chunk;
    if (body.length > MAX_BODY_BYTES) {
      aborted = true;
      res.writeHead(413, { 'Content-Type': 'text/plain' });
      res.end('Payload too large');
      req.destroy();
    }
  });
  req.on('end', () => { if (!aborted) cb(body); });
}

// ---------- current board state ----------
// text is the exact JSON the clients see; rev increases by one on every real change.
const current = { text: null, rev: 0, lastWriteTs: 0, burstStartTs: 0 };
try { current.text = fs.readFileSync(DATA_FILE, 'utf8'); } catch (e) { /* no board yet */ }
try {
  const m = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
  current.rev = m.rev || 0;
  current.lastWriteTs = m.lastWriteTs || 0;
  current.burstStartTs = m.burstStartTs || 0;
} catch (e) { /* no meta yet */ }
if (current.text && !current.rev) {
  // Board saved by the older server: adopt it as revision 1.
  current.rev = 1;
  try { current.lastWriteTs = Math.round(fs.statSync(DATA_FILE).mtimeMs); } catch (e) { current.lastWriteTs = Date.now(); }
  current.burstStartTs = current.lastWriteTs;
}

function persistCurrent() {
  atomicWrite(DATA_FILE, current.text);
  atomicWrite(META_FILE, JSON.stringify({
    rev: current.rev, lastWriteTs: current.lastWriteTs, burstStartTs: current.burstStartTs,
  }));
}

// ---------- change summaries ----------
function idMap(arr) { return new Map((arr || []).filter(x => x && x.id).map(x => [x.id, x])); }

function diffCounts(a, b) {
  const c = {
    techsAdded: 0, techsRemoved: 0, techsEdited: 0,
    districtsAdded: 0, districtsRemoved: 0, districtsRenamed: 0,
    weeksAdded: 0, weeksRemoved: 0, weeksChanged: 0,
    assignments: 0, notes: 0, cellNotes: 0, archived: 0, archiveChanged: 0,
  };
  const ta = idMap(a.techs), tb = idMap(b.techs);
  tb.forEach((v, k) => {
    if (!ta.has(k)) c.techsAdded++;
    else if (JSON.stringify(ta.get(k)) !== JSON.stringify(v)) c.techsEdited++;
  });
  ta.forEach((v, k) => { if (!tb.has(k)) c.techsRemoved++; });

  const da = idMap(a.districts), db = idMap(b.districts);
  db.forEach((v, k) => {
    if (!da.has(k)) c.districtsAdded++;
    else if (da.get(k).label !== v.label) c.districtsRenamed++;
  });
  da.forEach((v, k) => { if (!db.has(k)) c.districtsRemoved++; });

  const wa = idMap(a.weeks), wb = idMap(b.weeks);
  wb.forEach((v, k) => {
    if (!wa.has(k)) c.weeksAdded++;
    else if (wa.get(k).date !== v.date) c.weeksChanged++;
  });
  wa.forEach((v, k) => { if (!wb.has(k)) c.weeksRemoved++; });

  // week-level assignments, only for weeks and techs that exist on both sides
  const pa = a.placements || {}, pb = b.placements || {};
  wb.forEach((w, wid) => {
    if (!wa.has(wid)) return;
    tb.forEach((t, tid) => {
      if (!ta.has(tid)) return;
      const x = (pa[wid] && pa[wid][tid]) || { districtId: 'bench', note: '' };
      const y = (pb[wid] && pb[wid][tid]) || { districtId: 'bench', note: '' };
      if (x.districtId !== y.districtId) c.assignments++;
      else if ((x.note || '') !== (y.note || '')) c.notes++;
    });
  });
  // day-level overrides
  const xa = a.dayPlacements || {}, xb = b.dayPlacements || {};
  new Set([...Object.keys(xa), ...Object.keys(xb)]).forEach(key => {
    const wid = key.split(':')[0];
    if (!wa.has(wid) || !wb.has(wid)) return;
    new Set([...Object.keys(xa[key] || {}), ...Object.keys(xb[key] || {})]).forEach(tid => {
      if (!ta.has(tid) || !tb.has(tid)) return;
      if (JSON.stringify((xa[key] || {})[tid] || null) !== JSON.stringify((xb[key] || {})[tid] || null)) c.assignments++;
    });
  });
  // district notes
  const na = a.cellNotes || {}, nb = b.cellNotes || {};
  new Set([...Object.keys(na), ...Object.keys(nb)]).forEach(key => {
    const wid = key.split(':')[0];
    if (!wa.has(wid) || !wb.has(wid)) return;
    new Set([...Object.keys(na[key] || {}), ...Object.keys(nb[key] || {})]).forEach(did => {
      if (((na[key] || {})[did] || '') !== ((nb[key] || {})[did] || '')) c.cellNotes++;
    });
  });
  // archive
  const arA = (a.archive || []).length, arB = (b.archive || []).length;
  if (arB > arA) { c.archived = arB - arA; c.weeksRemoved = Math.max(0, c.weeksRemoved - c.archived); }
  else if (arB < arA) c.archiveChanged = arA - arB;
  return c;
}

function describeCounts(c) {
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : (many || one + 's'));
  const parts = [];
  if (c.assignments) parts.push(plural(c.assignments, 'assignment') + ' changed');
  if (c.notes) parts.push(plural(c.notes, 'tech note') + ' edited');
  if (c.cellNotes) parts.push(plural(c.cellNotes, 'district note') + ' edited');
  if (c.techsAdded) parts.push(plural(c.techsAdded, 'tech') + ' added');
  if (c.techsRemoved) parts.push(plural(c.techsRemoved, 'tech') + ' removed');
  if (c.techsEdited) parts.push(plural(c.techsEdited, 'profile') + ' edited');
  if (c.districtsAdded) parts.push(plural(c.districtsAdded, 'district') + ' added');
  if (c.districtsRemoved) parts.push(plural(c.districtsRemoved, 'district') + ' removed');
  if (c.districtsRenamed) parts.push(plural(c.districtsRenamed, 'district') + ' renamed');
  if (c.weeksAdded) parts.push(plural(c.weeksAdded, 'week') + ' added');
  if (c.weeksRemoved) parts.push(plural(c.weeksRemoved, 'week') + ' removed');
  if (c.weeksChanged) parts.push(plural(c.weeksChanged, 'week date') + ' changed');
  if (c.archived) parts.push(plural(c.archived, 'week') + ' archived');
  if (c.archiveChanged) parts.push('archive changed');
  return parts.join(', ');
}

function diffSummary(aText, bText) {
  const a = safeParse(aText), b = safeParse(bText);
  if (!a || !b) return '';
  return describeCounts(diffCounts(a, b)) || 'Minor changes';
}

function isBigChange(c) {
  return c.techsRemoved > 0 || c.districtsRemoved > 0 || c.weeksRemoved > 0 || c.archived > 0 ||
    c.archiveChanged > 0 || c.assignments >= BIG_CHANGE_ASSIGNMENTS;
}

// ---------- version history ----------
// hist is kept oldest -> newest. Each entry's board text lives in its own file.
let hist = [];
try { hist = JSON.parse(fs.readFileSync(HIST_INDEX, 'utf8')); } catch (e) { hist = []; }
if (!Array.isArray(hist)) hist = [];

function histFile(id) { return path.join(HIST_DIR, id + '.board.json'); }
function saveHistIndex() { atomicWrite(HIST_INDEX, JSON.stringify(hist)); }
function validHistId(id) { return /^\d+-\d+(?:-\d+)?$/.test(id || ''); }

function pruneHistory() {
  const cutoff = Date.now() - MAX_AGE_DAYS * 86400000;
  const drop = new Set();
  const autos = hist.filter(h => !h.named);
  autos.forEach(h => { if (h.ts < cutoff) drop.add(h.id); });
  const kept = autos.filter(h => !drop.has(h.id));
  for (let i = 0; i < kept.length - MAX_AUTO_VERSIONS; i++) drop.add(kept[i].id);
  if (drop.size) {
    hist = hist.filter(h => !drop.has(h.id));
    drop.forEach(id => { try { fs.unlinkSync(histFile(id)); } catch (e) { /* already gone */ } });
  }
}

// Records a version. Automatic ones are skipped when identical to the newest version.
function snapshot(text, ts, rev, opts) {
  opts = opts || {};
  const hash = sha(text);
  const newest = hist.length ? hist[hist.length - 1] : null;
  if (!opts.named && newest && newest.hash === hash) return null;

  ts = Math.round(ts);
  let id = ts + '-' + rev;
  for (let n = 1; hist.some(h => h.id === id); n++) id = ts + '-' + rev + '-' + n;

  let summary = 'Earliest saved version';
  if (newest) {
    try { summary = diffSummary(fs.readFileSync(histFile(newest.id), 'utf8'), text); } catch (e) { summary = ''; }
  }
  const entry = {
    id, ts, rev, hash,
    label: opts.label || '',
    named: !!opts.named,
    summary: summary || (opts.named ? 'No changes since the previous version' : 'Minor changes'),
  };
  fs.writeFileSync(histFile(id), text, 'utf8');
  hist.push(entry);
  pruneHistory();
  saveHistIndex();
  return entry;
}

// ---------- live updates (server-sent events) ----------
const clients = new Set();
function sseSend(res, event, data) { res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'); }
function broadcast(event, data) {
  clients.forEach(c => { try { sseSend(c, event, data); } catch (e) { clients.delete(c); } });
}
setInterval(() => {
  clients.forEach(c => { try { c.write(': ping\n\n'); } catch (e) { clients.delete(c); } });
}, 20000).unref();

function handleEvents(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  clients.add(res);
  sseSend(res, 'hello', { rev: current.rev, count: clients.size });
  broadcast('viewers', { count: clients.size });
  req.on('close', () => {
    clients.delete(res);
    broadcast('viewers', { count: clients.size });
  });
}

// ---------- committing a new board ----------
function commit(newText) {
  const now = Date.now();
  if (current.text) {
    const gap = now - current.lastWriteTs;
    let checkpoint = gap > BURST_GAP_MS || (now - current.burstStartTs) > MAX_BURST_MS;
    if (!checkpoint) {
      // a destructive or bulk change gets a checkpoint of the board as it was just before
      const a = safeParse(current.text), b = safeParse(newText);
      if (a && b && isBigChange(diffCounts(a, b))) checkpoint = true;
    }
    if (checkpoint) {
      snapshot(current.text, current.lastWriteTs || now, current.rev);
      current.burstStartTs = now;
    }
  } else {
    current.burstStartTs = now;
  }
  current.text = newText;
  current.rev += 1;
  current.lastWriteTs = now;
  persistCurrent();
  broadcast('rev', { rev: current.rev });
  return current.rev;
}

function validBoard(b) {
  return b && typeof b === 'object' && Array.isArray(b.techs) && Array.isArray(b.weeks) &&
    Array.isArray(b.districts) && b.placements && typeof b.placements === 'object';
}

// ---------- API ----------
function handleGetBoard(req, res) {
  sendJSON(res, 200, { value: current.text, rev: current.rev });
}

function handlePostBoard(req, res) {
  readBody(req, res, body => {
    const parsed = safeParse(body);
    if (!parsed || typeof parsed !== 'object') { sendJSON(res, 400, { error: 'Invalid JSON' }); return; }

    // Older pages post the bare board and always win; newer pages send { baseRev, board }.
    const legacy = Array.isArray(parsed.techs);
    const board = legacy ? parsed : parsed.board;
    if (!validBoard(board)) { sendJSON(res, 400, { error: 'Not a crew board' }); return; }
    const newText = JSON.stringify(board);

    if (!legacy && !parsed.force && parsed.baseRev !== current.rev) {
      if (newText === current.text) { sendJSON(res, 200, { ok: true, rev: current.rev }); return; }
      sendJSON(res, 409, { conflict: true, rev: current.rev, value: current.text });
      return;
    }
    if (newText === current.text) { sendJSON(res, 200, { ok: true, rev: current.rev, unchanged: true }); return; }
    try {
      const rev = commit(newText);
      sendJSON(res, 200, { ok: true, rev });
    } catch (e) {
      console.error('Write failed:', e);
      sendJSON(res, 500, { error: 'Write failed' });
    }
  });
}

function listHistory() {
  return hist.slice().reverse().map(h => ({
    id: h.id, ts: h.ts, label: h.label, named: h.named, summary: h.summary,
  }));
}

function handleHistory(req, res, reqPath) {
  const parts = reqPath.split('/').filter(Boolean); // ['api','history', id?, 'restore'?]
  const id = parts[2];

  if (!id) {
    if (req.method === 'GET') { sendJSON(res, 200, { versions: listHistory(), rev: current.rev }); return; }
    if (req.method === 'POST') {
      readBody(req, res, body => {
        const parsed = safeParse(body) || {};
        const label = String(parsed.label || '').trim().slice(0, 120);
        if (!label) { sendJSON(res, 400, { error: 'A name is required' }); return; }
        if (!current.text) { sendJSON(res, 400, { error: 'Nothing to save yet' }); return; }
        const entry = snapshot(current.text, Date.now(), current.rev, { named: true, label });
        sendJSON(res, 200, { ok: true, version: { id: entry.id, ts: entry.ts, label: entry.label, named: true, summary: entry.summary } });
      });
      return;
    }
  } else if (validHistId(id)) {
    const entry = hist.find(h => h.id === id);
    if (!entry) { sendJSON(res, 404, { error: 'Version not found' }); return; }
    if (parts[3] === 'restore' && req.method === 'POST') {
      let text;
      try { text = fs.readFileSync(histFile(id), 'utf8'); } catch (e) { sendJSON(res, 404, { error: 'Version data missing' }); return; }
      if (current.text) {
        const when = new Date(entry.ts).toISOString();
        snapshot(current.text, Date.now(), current.rev, { named: true, label: 'Before restoring the ' + when + ' version' });
      }
      current.lastWriteTs = 0; // make the restore start a fresh editing burst
      const rev = text === current.text ? current.rev : commit(text);
      sendJSON(res, 200, { ok: true, rev });
      return;
    }
    if (!parts[3] && req.method === 'GET') {
      let text;
      try { text = fs.readFileSync(histFile(id), 'utf8'); } catch (e) { sendJSON(res, 404, { error: 'Version data missing' }); return; }
      sendJSON(res, 200, { id: entry.id, ts: entry.ts, label: entry.label, named: entry.named, summary: entry.summary, value: text });
      return;
    }
  }
  res.writeHead(405, { 'Content-Type': 'text/plain' });
  res.end('Method not allowed');
}

// ---------- Shared field-level document stores ----------
// Each tool (camera log, Florida schedule) keeps one small shared document that is edited with
// field-level patches (set / del / inc), so two people changing different rows or tickets at the
// same time never overwrite each other. Every store gets its own file, rev counter and daily backups.
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
function camKeyOk(k) {
  return typeof k === 'string' && /^[A-Za-z0-9_:.\-]{1,80}$/.test(k) && k !== '__proto__' && k !== 'constructor' && k !== 'prototype';
}
function camPathOk(p) { return Array.isArray(p) && p.length >= 1 && p.length <= 6 && p.every(camKeyOk); }
const CAM_MAX_VALUE_BYTES = 200 * 1024;
const CAM_MAX_OPS = 500;

function makePatchStore(name) {
  const FILE = path.join(DATA_DIR, name + '.json');
  const META = path.join(DATA_DIR, name + '-meta.json');
  const BAK_DIR = path.join(DATA_DIR, name + '-backups');
  const st = { doc: {}, rev: 0 };
  try { st.doc = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch (e) { st.doc = {}; }
  try { st.rev = JSON.parse(fs.readFileSync(META, 'utf8')).rev || 0; } catch (e) { st.rev = 0; }
  if (st.rev === 0 && Object.keys(st.doc).length) st.rev = 1;
  try { fs.mkdirSync(BAK_DIR, { recursive: true }); } catch (e) { /* exists */ }
  const bakRe = new RegExp('^' + name + '-\\d{4}-\\d{2}-\\d{2}\\.json$');

  // Applies one operation to doc. Returns { ok, result } (result only for inc).
  function applyOp(doc, op) {
    if (!isObj(op)) return { ok: false };
    if (op.op === 'init') {
      if (st.rev !== 0 || Object.keys(doc).length || !isObj(op.value)) return { ok: true, skipped: true };
      Object.keys(op.value).forEach(k => { if (camKeyOk(k)) doc[k] = op.value[k]; });
      return { ok: true };
    }
    if (!camPathOk(op.path)) return { ok: false };
    const p = op.path;
    if (op.op === 'set') {
      if (op.value === undefined || JSON.stringify(op.value).length > CAM_MAX_VALUE_BYTES) return { ok: false };
      let parent = doc;
      for (let i = 0; i < p.length - 1; i++) {
        if (!own(parent, p[i]) || !isObj(parent[p[i]])) parent[p[i]] = {};
        parent = parent[p[i]];
      }
      parent[p[p.length - 1]] = op.value;
      return { ok: true };
    }
    if (op.op === 'del') {
      let parent = doc;
      for (let i = 0; i < p.length - 1; i++) {
        if (!own(parent, p[i]) || !isObj(parent[p[i]])) return { ok: true };
        parent = parent[p[i]];
      }
      delete parent[p[p.length - 1]];
      return { ok: true };
    }
    if (op.op === 'inc') {
      const by = Math.max(1, Math.min(1000, Math.floor(Number(op.by) || 1)));
      let parent = doc;
      for (let i = 0; i < p.length - 1; i++) {
        if (!own(parent, p[i]) || !isObj(parent[p[i]])) parent[p[i]] = {};
        parent = parent[p[i]];
      }
      const last = p[p.length - 1];
      const cur = own(parent, last) && typeof parent[last] === 'number' ? parent[last] : 0;
      parent[last] = cur + by;
      return { ok: true, result: parent[last] };
    }
    return { ok: false };
  }

  function backupOnce(prevText) {
    try {
      const day = new Date().toISOString().slice(0, 10);
      const f = path.join(BAK_DIR, name + '-' + day + '.json');
      if (!fs.existsSync(f) && prevText) fs.writeFileSync(f, prevText, 'utf8');
      const files = fs.readdirSync(BAK_DIR).filter(n => bakRe.test(n)).sort();
      while (files.length > 60) fs.unlinkSync(path.join(BAK_DIR, files.shift()));
    } catch (e) { /* backups are best-effort */ }
  }

  // Applies a batch of ops atomically and saves. Used by the HTTP handler and by server-side jobs.
  function commit(ops) {
    const prevText = fs.existsSync(FILE) ? (() => { try { return fs.readFileSync(FILE, 'utf8'); } catch (e) { return ''; } })() : '';
    const working = JSON.parse(JSON.stringify(st.doc));
    const results = [];
    let changed = false;
    for (const op of ops) {
      const r = applyOp(working, op);
      if (!r.ok) return { ok: false, status: 400, error: 'Invalid operation' };
      if (!r.skipped) changed = true;
      results.push(r.result === undefined ? null : r.result);
    }
    if (changed) {
      backupOnce(prevText);
      st.doc = working;
      st.rev += 1;
      try {
        atomicWrite(FILE, JSON.stringify(st.doc));
        atomicWrite(META, JSON.stringify({ rev: st.rev }));
      } catch (e) { return { ok: false, status: 500, error: 'Could not save' }; }
    }
    return { ok: true, rev: st.rev, results };
  }

  function handle(req, res) {
    if (req.method === 'GET') {
      const since = Number((req.url.split('?')[1] || '').replace(/^.*since=(\d+).*$/, '$1'));
      if (since === st.rev && /since=/.test(req.url)) return sendJSON(res, 200, { rev: st.rev, changed: false });
      return sendJSON(res, 200, { rev: st.rev, changed: true, doc: st.doc });
    }
    if (req.method === 'POST') {
      return readBody(req, res, body => {
        const parsed = safeParse(body);
        if (!parsed || !Array.isArray(parsed.ops) || parsed.ops.length > CAM_MAX_OPS) {
          return sendJSON(res, 400, { error: 'Bad request' });
        }
        const r = commit(parsed.ops);
        if (!r.ok) return sendJSON(res, r.status, { error: r.error });
        return sendJSON(res, 200, { ok: true, rev: r.rev, results: r.results });
      });
    }
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    res.end('Method not allowed');
  }
  handle.commit = commit;
  handle.getDoc = () => st.doc;
  return handle;
}
const handleCamlog = makePatchStore('camlog');
const handleFlsched = makePatchStore('flsched');
const handleErate = makePatchStore('erate');

// ---------- E-Rate auto-check (USAC open data -> Potential E-Rate jobs) ----------
// Once a day the server reads the public Form 470 data from USAC's open-data site, keeps postings from the
// watched states that look like cabling / fiber / network-install work, scores the fit, and adds NEW ones to
// the "Potential E-Rate jobs" tab. It never edits or removes a lead someone already has.
// Optional Railway variables: ERATE_STATES (default NY,FL), ERATE_SYNC_HOUR (ET hour, default 6),
// ERATE_DATASET_ID (override the USAC dataset id), ERATE_SOCRATA_BASE (testing only).
const ERATE_BASE = (process.env.ERATE_SOCRATA_BASE || 'https://opendata.usac.org').replace(/\/+$/, '');
const ERATE_STATES = (process.env.ERATE_STATES || 'NY,FL').split(',').map(s => s.trim().toUpperCase()).filter(s => /^[A-Z]{2}$/.test(s));
const ERATE_SYNC_HOUR = /^\d+$/.test(process.env.ERATE_SYNC_HOUR || '') ? Math.min(23, Number(process.env.ERATE_SYNC_HOUR)) : 6;
const ERATE_MAX_NEW = 60;
const erateDiag = { running: false, startedAt: 0, dataset: null, columns: null, lastError: null, lastResult: null };

function etNow(ms) {
  const parts = {};
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ms || Date.now())).forEach(p => { parts[p.type] = p.value; });
  return { date: parts.year + '-' + parts.month + '-' + parts.day, hour: Number(parts.hour), year: Number(parts.year), month: Number(parts.month) };
}
function ymdAdd(ymd, days) {
  const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10);
}
function eratNormDate(v) {
  if (v == null) return '';
  const s = String(v).trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s); if (m) return m[1] + '-' + m[2] + '-' + m[3];
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s); if (m) return m[3] + '-' + m[1].padStart(2, '0') + '-' + m[2].padStart(2, '0');
  return '';
}
async function erateFetchJSON(url, ms) {
  if (typeof fetch !== 'function') throw new Error('This server version has no fetch (needs Node 18+)');
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms || 30000);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { Accept: 'application/json', 'User-Agent': 'NCD-Internal-ERate-Check/1.0' } });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' from ' + url.replace(/\?.*$/, ''));
    return await r.json();
  } finally { clearTimeout(t); }
}

// Finds the columns we need by name pattern, since the dataset's exact column names are not guaranteed.
function eratePickCols(row) {
  const keys = Object.keys(row || {});
  const find = (...res) => { for (const re of res) { const k = keys.find(x => re.test(x)); if (k) return k; } return null; };
  return {
    state: find(/billed_entity.*state/, /(applicant|entity).*state/, /(^|_)state($|_)/),
    number: find(/^form_?470.*(num|number|id)/, /470.*(num|number|id)/, /application.*(num|number)/),
    name: find(/billed_entity_name/, /applicant.*name/, /entity.*name/, /(^|_)name$/),
    fy: find(/funding_year/, /^fy$/),
    cert: find(/certif.*(date|time)/, /(post|submit).*(date|time)/),
    contract: find(/allowable.*(contract|date)/, /contract.*date/, /(bid|respon|due).*date/),
    city: find(/billed_entity_city/, /(^|_)city($|_)/)
  };
}
async function erateResolveDataset() {
  const tried = new Set(); const ids = [];
  [process.env.ERATE_DATASET_ID, erateDiag.dataset, 'jp7a-89nd'].forEach(i => { if (i && /^[a-z0-9]{4}-[a-z0-9]{4}$/i.test(i) && !tried.has(i)) { tried.add(i); ids.push(i); } });
  const check = async id => {
    const rows = await erateFetchJSON(ERATE_BASE + '/resource/' + id + '.json?$limit=3');
    if (!Array.isArray(rows) || !rows.length) throw new Error('empty');
    const c = eratePickCols(rows[0]);
    if (!c.state || !c.number) throw new Error('columns not recognised');
    return { id, cols: c };
  };
  for (const id of ids) { try { return await check(id); } catch (e) { /* try next */ } }
  const cat = await erateFetchJSON(ERATE_BASE + '/api/catalog/v1?q=' + encodeURIComponent('FCC Form 470') + '&only=datasets&limit=25');
  const found = ((cat && cat.results) || []).map(r => r.resource || {}).filter(r => /470/.test(r.name || '') && r.id && !tried.has(r.id));
  for (const r of found) { try { return await check(r.id); } catch (e) { /* next */ } }
  throw new Error('Could not find the Form 470 dataset on USAC open data');
}

const ERATE_RE = {
  cabling: /structured cabl|network cabl|data cabl|fiber[ -]?optic|\bfib(er|re)\b.{0,30}(cabl|install|pull|terminat|splic|run)|cabling|\bcat ?[56][ea]?\b|category ?[56]\b|patch panel|\bmdf\b|\bidf\b|conduit|low[- ]voltage|terminat|splic|wiring/g,
  install: /install|labor|configur|deploy|cutover|mounting|implementation|\bpull(ing)?\b/g,
  net: /wireless access point|\bwaps?\b|access points?|wi-?fi|wlan|network switch|\bswitch(es)?\b|managed internal broadband|\bmibs\b|internal connections|category ?2\b|\bcat(egory)? ?2\b|firewall|network equipment|basic maintenance/g
};
function erateScore(blob) {
  const hit = re => Array.from(new Set((blob.match(re) || []).map(s => s.trim()))).slice(0, 4);
  const cab = hit(ERATE_RE.cabling), ins = hit(ERATE_RE.install), net = hit(ERATE_RE.net);
  let fit = '', category = '', why = '';
  if (cab.length && ins.length) { fit = 'High'; category = 'Structured cabling / fiber'; why = 'Mentions cabling/fiber (' + cab.slice(0, 3).join(', ') + ') with installation labor.'; }
  else if (cab.length) { fit = 'Medium'; category = 'Structured cabling / fiber'; why = 'Mentions cabling/fiber (' + cab.slice(0, 3).join(', ') + '); installation scope not clear from the data.'; }
  else if (net.length && ins.length) { fit = 'Medium'; category = 'Network install (switches, Wi-Fi)'; why = 'Network equipment (' + net.slice(0, 3).join(', ') + ') with installation mentioned.'; }
  else if (net.length) { fit = 'Low'; category = 'Equipment only'; why = 'Network equipment (' + net.slice(0, 3).join(', ') + ') with no installation mentioned.'; }
  return fit ? { fit, category, note: 'Auto-scored from the Form 470 text — ' + why + ' Open the posting and RFP to confirm scope before bidding.' } : null;
}
const eratStr = v => (v && typeof v === 'object' && v.url) ? String(v.url) : (v == null ? '' : String(v));

// Turns raw dataset rows into candidate leads (one per Form 470 number).
function erateBuildCandidates(rows, cols, today, fyMin) {
  const byNum = new Map();
  rows.forEach(r => {
    const num = eratStr(r[cols.number]).replace(/\D/g, '');
    if (!num || num.length > 20) return;
    const st = eratStr(r[cols.state]).trim().toUpperCase();
    if (!ERATE_STATES.includes(st)) return;
    if (cols.fy) { const fy = parseInt(eratStr(r[cols.fy]), 10); if (fy && fy < fyMin) return; }
    if (!byNum.has(num)) byNum.set(num, []);
    byNum.get(num).push(r);
  });
  const out = []; let scanned = 0;
  byNum.forEach((rs, num) => {
    scanned++;
    const r0 = rs[0];
    let respondBy = cols.contract ? eratNormDate(r0[cols.contract]) : '';
    if (!respondBy && cols.cert) { const c = eratNormDate(r0[cols.cert]); if (c) respondBy = ymdAdd(c, 28); }
    if (respondBy && respondBy < today) return;           // already past its respond-by date
    if (!respondBy && cols.cert) { const c = eratNormDate(r0[cols.cert]); if (c && c < ymdAdd(today, -45)) return; }
    const blob = rs.map(r => Object.keys(r).map(k => eratStr(r[k])).join(' | ')).join(' || ').toLowerCase();
    const sc = erateScore(blob); if (!sc) return;
    let docUrl = '';
    rs.some(r => Object.keys(r).some(k => { const v = eratStr(r[k]); if (/^https?:\/\//i.test(v) && /usac|\.pdf|rfp/i.test(k + v)) { docUrl = v; return true; } return false; }));
    let title = '';
    rs.some(r => Object.keys(r).some(k => { const v = eratStr(r[k]).trim(); if (/desc|title|narrative|summary|service/i.test(k) && v.length >= 12 && !/^https?:/i.test(v)) { title = v; return true; } return false; }));
    const fy = cols.fy ? eratStr(r0[cols.fy]) : '';
    const city = cols.city ? eratStr(r0[cols.city]).trim() : '';
    out.push({
      id: 'u' + num, client: (eratStr(r0[cols.name]) || 'Form 470 #' + num).trim().replace(/\s+/g, ' '),
      location: [city, eratStr(r0[cols.state]).trim().toUpperCase()].filter(Boolean).join(', '),
      title: (title || ('FY' + (fy || '') + ' Form 470 request')).replace(/\s+/g, ' ').slice(0, 160),
      category: sc.category, fit: sc.fit, fitNote: sc.note, respondBy, form470: num,
      url: docUrl || ('https://www.google.com/search?q=' + encodeURIComponent('"' + num + '" "Form 470" USAC')), url2: '',
      status: 'New', jobId: '', created: Date.now(), auto: true
    });
  });
  return { list: out, scanned };
}

async function erateRunSync(reason) {
  if (erateDiag.running) return { ok: false, busy: true };
  { const d0 = handleErate.getDoc(); if (!d0.staff && !d0.jobs) return { ok: false, notSeeded: true }; }   // wait until the page has created the tracker's starter data
  erateDiag.running = true; erateDiag.startedAt = Date.now();
  const prev = (handleErate.getDoc().sync) || {};
  const nowMs = Date.now(); const et = etNow(nowMs);
  try {
    const ds = await erateResolveDataset();
    erateDiag.dataset = ds.id; erateDiag.columns = ds.cols; const cols = ds.cols;
    const fyMin = et.month >= 7 ? et.year + 1 : et.year;
    const inList = ERATE_STATES.map(s => "'" + s + "'").join(',');
    let rows = []; const PAGE = 5000;
    for (let page = 0; page < 4; page++) {
      const q = '$where=' + encodeURIComponent('upper(' + cols.state + ') in(' + inList + ')') +
        (cols.fy ? '&$order=' + encodeURIComponent(cols.fy + ' DESC' + (cols.cert ? ',' + cols.cert + ' DESC' : '')) : '') +
        '&$limit=' + PAGE + '&$offset=' + (page * PAGE);
      const chunk = await erateFetchJSON(ERATE_BASE + '/resource/' + ds.id + '.json?' + q, 60000);
      if (!Array.isArray(chunk)) throw new Error('Unexpected response from USAC');
      rows = rows.concat(chunk);
      const last = chunk[chunk.length - 1];
      if (chunk.length < PAGE || (cols.fy && last && parseInt(eratStr(last[cols.fy]), 10) < fyMin)) break;
    }
    const cand = erateBuildCandidates(rows, cols, et.date, fyMin);
    const doc = handleErate.getDoc();
    const haveIds = new Set(Object.keys(doc.leads || {}));
    const have470 = new Set(Object.values(doc.leads || {}).map(l => String((l && l.form470) || '').replace(/\D/g, '')).filter(Boolean));
    Object.values(doc.jobs || {}).forEach(j => { const n = String((j && j.form470) || '').replace(/\D/g, ''); if (n) have470.add(n); });
    const rank = { High: 0, Medium: 1, Low: 2 };
    const fresh = cand.list.filter(c => !haveIds.has(c.id) && !have470.has(c.form470))
      .sort((a, b) => (rank[a.fit] - rank[b.fit]) || ((a.respondBy || '9999') < (b.respondBy || '9999') ? -1 : 1)).slice(0, ERATE_MAX_NEW);
    const res = { last: nowMs, lastOk: nowMs, ok: true, checked: cand.scanned, matched: cand.list.length, added: fresh.length, msg: '', states: ERATE_STATES.join(', '), by: reason || 'daily' };
    const ops = fresh.map(c => ({ op: 'set', path: ['leads', c.id], value: c })).concat([{ op: 'set', path: ['sync'], value: res }]);
    const w = handleErate.commit(ops);
    if (!w.ok) throw new Error('Could not save leads: ' + w.error);
    erateDiag.lastError = null; erateDiag.lastResult = res;
    console.log('E-Rate check OK: ' + rows.length + ' rows, ' + cand.scanned + ' postings in ' + res.states + ', ' + cand.list.length + ' matched, ' + fresh.length + ' new');
    return res;
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 300);
    erateDiag.lastError = msg;
    console.log('E-Rate check FAILED: ' + msg);
    const res = { last: nowMs, lastOk: prev.lastOk || 0, ok: false, checked: prev.checked || 0, matched: prev.matched || 0, added: 0, msg, states: ERATE_STATES.join(', '), by: reason || 'daily' };
    try { handleErate.commit([{ op: 'set', path: ['sync'], value: res }]); } catch (e2) { /* best effort */ }
    erateDiag.lastResult = res;
    return res;
  } finally { erateDiag.running = false; }
}
function erateHandleSync(req, res) {
  if (req.method === 'GET') return sendJSON(res, 200, Object.assign({ states: ERATE_STATES, syncHourET: ERATE_SYNC_HOUR }, erateDiag));
  if (req.method === 'POST') {
    if (erateDiag.running) return sendJSON(res, 200, { ok: false, busy: true });
    const prevAt = ((handleErate.getDoc().sync) || {}).last || 0;
    if (Date.now() - prevAt < 30000) return sendJSON(res, 429, { error: 'Checked a moment ago — try again in a minute.' });
    return erateRunSync('manual').then(r => sendJSON(res, 200, r));
  }
  res.writeHead(405, { 'Content-Type': 'text/plain' }); res.end('Method not allowed');
}
function erateTick() {
  const d0 = handleErate.getDoc(); if (!d0.staff && !d0.jobs) return;
  const s = d0.sync || {}; const et = etNow();
  const lastDate = s.last ? etNow(s.last).date : '';
  const due = !s.last || (lastDate !== et.date && et.hour >= ERATE_SYNC_HOUR) || (s.ok === false && Date.now() - s.last > 3 * 3600 * 1000);
  if (due) erateRunSync(s.last ? 'daily' : 'first run').catch(e => console.log('E-Rate tick error: ' + e.message));
}
if (process.env.ERATE_SYNC !== 'off') {
  setTimeout(erateTick, 60 * 1000).unref();
  setInterval(erateTick, 20 * 60 * 1000).unref();
}

// ---------- Site password (optional) ----------
// Set the Railway variable SITE_PASSWORD to require one shared password for the whole site (pages and data).
// Leave it unset and the site stays open, exactly as before. Changing the password signs everyone out.
// Optional: SESSION_DAYS (how long a sign-in lasts, default 30).
const AUTH_PW = process.env.SITE_PASSWORD || '';
const AUTH_ON = AUTH_PW.length > 0;
const AUTH_DAYS = Math.max(1, Math.min(365, Number(process.env.SESSION_DAYS) || 30));
const AUTH_KEY = crypto.createHash('sha256').update('ncd-internal-session:' + AUTH_PW).digest();
const AUTH_PW_HASH = crypto.createHash('sha256').update(AUTH_PW).digest();
const AUTH_COOKIE = 'ncd_session';
const AUTH_MAX_FAILS = 5, AUTH_LOCK_MS = 15 * 60 * 1000;
const authFails = new Map();   // ip -> { n, first, lockUntil }

function authSign(exp) { return crypto.createHmac('sha256', AUTH_KEY).update(String(exp)).digest('hex'); }
function authMakeToken() { const exp = Date.now() + AUTH_DAYS * 86400000; return exp + '.' + authSign(exp); }
function authCookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = p.slice(i + 1).trim(); });
  return out;
}
function authOk(req) {
  const tok = authCookies(req)[AUTH_COOKIE]; if (!tok) return false;
  const i = tok.indexOf('.'); if (i < 1) return false;
  const exp = Number(tok.slice(0, i)), sig = tok.slice(i + 1);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const want = authSign(tok.slice(0, i));
  if (sig.length !== want.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want)); } catch (e) { return false; }
}
function authIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
  return xf.length ? xf[xf.length - 1] : (req.socket.remoteAddress || 'unknown');   // last hop = the one Railway added
}
function authSetCookie(req, value, maxAge) {
  const secure = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? '; Secure' : '';
  return AUTH_COOKIE + '=' + value + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + maxAge + secure;
}
function authSafeNext(n) {
  n = typeof n === 'string' ? n : '';
  if (!n || n[0] !== '/' || n[1] === '/' || n[1] === '\\' || /[\r\n]/.test(n) || /^\/(login|logout|api\/)/.test(n)) return '/';
  return n;
}
function authPage(msg, next) {
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">' +
    '<title>Sign in — NCD Internal</title>' +
    '<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#EDEAE2;color:#22262B;font-family:"IBM Plex Sans",system-ui,-apple-system,Segoe UI,sans-serif}' +
    '.box{width:min(380px,92vw);background:#fff;border-top:4px solid #B5563C;box-shadow:0 2px 14px rgba(0,0,0,.12);padding:28px 26px}' +
    'img{height:38px;display:block;margin-bottom:14px}h1{font-family:Oswald,"Arial Narrow",sans-serif;font-weight:600;letter-spacing:.03em;font-size:24px;margin:0 0 4px}' +
    'p{margin:0 0 16px;color:#5b616a;font-size:14px}label{font-size:12px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:#5b616a}' +
    'input[type=password]{width:100%;margin:6px 0 14px;padding:11px 12px;font-size:16px;border:1px solid #b9b5aa;border-radius:3px}input:focus{outline:2px solid #B5563C;outline-offset:1px}' +
    'button{width:100%;padding:11px;border:0;background:#B5563C;color:#fff;font-weight:700;font-size:15px;letter-spacing:.04em;cursor:pointer;border-radius:3px}button:hover{background:#9c4730}' +
    '.err{background:#fbe9e4;border-left:3px solid #B5563C;padding:8px 10px;margin-bottom:14px;font-size:13px}</style></head><body>' +
    '<form class="box" method="post" action="/login"><img src="/logo.png" alt="NCD Communications" onerror="this.style.display=\'none\'"><h1>NCD Internal</h1><p>Enter the team password to continue.</p>' +
    (msg ? '<div class="err">' + esc(msg) + '</div>' : '') +
    '<input type="hidden" name="next" value="' + esc(next || '/') + '"><label for="pw">Password</label>' +
    '<input id="pw" name="password" type="password" autocomplete="current-password" autofocus required><button type="submit">Sign in</button></form></body></html>';
}
function authSendPage(res, status, html, extra) {
  res.writeHead(status, Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, extra || {}));
  res.end(html);
}
function authLogin(req, res) {
  const q = new URLSearchParams((req.url.split('?')[1]) || '');
  if (req.method === 'GET') {
    if (authOk(req)) { res.writeHead(302, { Location: authSafeNext(q.get('next')) }); return res.end(); }
    return authSendPage(res, 200, authPage('', authSafeNext(q.get('next'))));
  }
  if (req.method !== 'POST') { res.writeHead(405, { 'Content-Type': 'text/plain' }); return res.end('Method not allowed'); }
  const ip = authIp(req), now = Date.now();
  if (authFails.size > 2000) authFails.forEach((v, k) => { if (v.lockUntil < now && now - v.first > AUTH_LOCK_MS) authFails.delete(k); });
  const rec = authFails.get(ip);
  if (rec && rec.lockUntil > now) {
    const mins = Math.ceil((rec.lockUntil - now) / 60000);
    return authSendPage(res, 429, authPage('Too many wrong passwords. Try again in ' + mins + ' minute' + (mins === 1 ? '' : 's') + '.', '/'), { 'Retry-After': String(mins * 60) });
  }
  readBody(req, res, body => {
    if (body.length > 4096) { res.writeHead(413); return res.end(); }
    const f = new URLSearchParams(body);
    const given = crypto.createHash('sha256').update(String(f.get('password') || '')).digest();
    const next = authSafeNext(f.get('next'));
    if (crypto.timingSafeEqual(given, AUTH_PW_HASH)) {
      authFails.delete(ip);
      res.writeHead(303, { Location: next, 'Set-Cookie': authSetCookie(req, authMakeToken(), AUTH_DAYS * 86400), 'Cache-Control': 'no-store' });
      return res.end();
    }
    const r = (rec && now - rec.first < AUTH_LOCK_MS) ? rec : { n: 0, first: now, lockUntil: 0 };
    r.n += 1; if (r.n >= AUTH_MAX_FAILS) { r.lockUntil = now + AUTH_LOCK_MS; r.n = 0; r.first = now; }
    authFails.set(ip, r);
    console.log('Sign-in failed from ' + ip);
    setTimeout(() => authSendPage(res, 401, authPage('That password is not right. Please try again.', next)), 500);
  });
}
function authLogout(req, res) {
  res.writeHead(302, { Location: '/login', 'Set-Cookie': authSetCookie(req, '', 0), 'Cache-Control': 'no-store' });
  res.end();
}
// Small script added to every page while a password is set: if a saved change is ever refused because the
// sign-in ended (or the password was changed), send the person back to the sign-in page.
const AUTH_PAGE_SNIPPET = '<script>(function(){var f=window.fetch;if(!f)return;window.fetch=function(){return f.apply(this,arguments).then(function(r){if(r&&r.status===401){location.href="/login?next="+encodeURIComponent(location.pathname)}return r})}})();</script>';
const AUTH_SIGNOUT = '<a href="/logout" style="position:fixed;top:12px;right:16px;z-index:50;color:#F4F1E8;font:600 12px/1 system-ui,sans-serif;letter-spacing:.06em;text-transform:uppercase;text-decoration:none;border:1px solid rgba(244,241,232,.5);padding:7px 10px;border-radius:3px;background:rgba(32,36,43,.6)">Sign out</a>';

http.createServer((req, res) => {
  let reqPath;
  try { reqPath = decodeURIComponent(req.url.split('?')[0]); }
  catch (e) { res.writeHead(400); res.end('Bad request'); return; }

  // ----- site password gate (only when SITE_PASSWORD is set) -----
  if (reqPath === '/login') {
    if (!AUTH_ON) { res.writeHead(302, { Location: '/' }); return res.end(); }
    return authLogin(req, res);
  }
  if (reqPath === '/logout') {
    if (!AUTH_ON) { res.writeHead(302, { Location: '/' }); return res.end(); }
    return authLogout(req, res);
  }
  if (AUTH_ON && reqPath !== '/logo.png' && !authOk(req)) {
    if (reqPath.indexOf('/api/') === 0) return sendJSON(res, 401, { error: 'Sign in required' });
    res.writeHead(302, { Location: '/login?next=' + encodeURIComponent(req.url), 'Cache-Control': 'no-store' });
    return res.end();
  }

  if (reqPath === '/api/board') {
    if (req.method === 'GET') return handleGetBoard(req, res);
    if (req.method === 'POST') return handlePostBoard(req, res);
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    res.end('Method not allowed');
    return;
  }
  if (reqPath === '/api/camlog') return handleCamlog(req, res);
  if (reqPath === '/api/flsched') return handleFlsched(req, res);
  if (reqPath === '/api/erate') return handleErate(req, res);
  if (reqPath === '/api/erate-sync') return erateHandleSync(req, res);
  if (reqPath === '/api/events' && req.method === 'GET') return handleEvents(req, res);
  if (reqPath === '/api/history' || reqPath.indexOf('/api/history/') === 0) return handleHistory(req, res, reqPath);

  let filePathReq = reqPath;
  if (filePathReq === '/') filePathReq = '/index.html';
  const filePath = path.join(ROOT, filePathReq);

  // prevent path traversal outside the site root, and never serve the data folder
  if (!filePath.startsWith(ROOT) || filePath === DATA_DIR || filePath.startsWith(DATA_DIR + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  // never serve the server's own code, package files, archives or dotfiles
  const baseName = path.basename(filePath).toLowerCase();
  if (baseName === 'server.js' || /^package(-lock)?\.json$/.test(baseName) || baseName[0] === '.' || /\.(js|zip|map|log|ps1)$/.test(baseName) || /(^|[\\/])node_modules[\\/]/.test(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const headers = { 'Content-Type': TYPES[ext] || 'application/octet-stream' };
    if (ext === '.html') headers['Cache-Control'] = AUTH_ON ? 'no-store' : 'no-cache';
    if (ext === '.html' && AUTH_ON) {
      let html = data.toString('utf8');
      html = html.replace(/<head[^>]*>/i, m => m + AUTH_PAGE_SNIPPET);
      if (path.basename(filePath).toLowerCase() === 'index.html') html = html.replace(/<\/body>/i, AUTH_SIGNOUT + '</body>');
      data = Buffer.from(html, 'utf8');
    }
    res.writeHead(200, headers);
    res.end(data);
  });
}).listen(PORT, () => {
  console.log('NCD Internal site running on port ' + PORT);
});

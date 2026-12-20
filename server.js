'use strict';
/* Tubiana Battle : serveur temps réel (aucune base de données, tout est en mémoire). */
const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');
let DATAJS = './public/data.js'; try { require.resolve(DATAJS); } catch (e) { DATAJS = './data.js'; }
const { CH: CH0, SC, QS, THEMES, LS } = require(DATAJS);
let CH = CH0.map(c => ({ ...c, builtin: true, img: '', taunt: '', win: '', v: 0 }));

const PORT = +process.env.PORT || 3000;
const ADMIN = String(process.env.ADMIN_CODE || 'jonathan');
const TS = +process.env.SPEED || 1; // >1 uniquement pour les tests
const SH = ['A', 'B', 'C', 'D'];

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rnd = (a, b) => a + Math.random() * (b - a);
const pick = a => a[Math.floor(Math.random() * a.length)];
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

/* ---------- HTTP (fichiers statiques) ---------- */
const PUB = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.css': 'text/css', '.mp3': 'audio/mpeg', '.ico': 'image/x-icon' };
const server = http.createServer((req, res) => {
  let u = decodeURIComponent((req.url || '/').split('?')[0]);
  if (u === '/healthz') { res.writeHead(200); return res.end('ok'); }
  if (u === '/backup' || u === '/restore') {
    const code = new URLSearchParams((req.url.split('?')[1]) || '').get('code');
    if (code !== ADMIN) { res.writeHead(403); return res.end('Code admin invalide'); }
    if (u === '/backup') {
      const d = { app: 'tubiana-battle', v: 1, t: [...studioT.values()], q: [...studioQ.values()], p: [...studioP.values()], l: [...studioL.values()], cc: [...chCustom.values()], co: chOv, ch: [...chHidden] };
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="tubiana-battle-sauvegarde.json"' });
      return res.end(JSON.stringify(d));
    }
    if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
    let body = '', big = false;
    req.on('data', c => { body += c; if (body.length > 40e6) { big = true; req.destroy(); } });
    req.on('end', () => {
      if (big) return;
      try {
        const d = JSON.parse(body); if (!d || d.app !== 'tubiana-battle') throw new Error('format');
        applyData(d); syncThemes(); saveStudio(); pushLobby();
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, q: studioQ.size, l: studioL.size, p: studioP.size, c: chCustom.size }));
      } catch (e) { res.writeHead(400); res.end('Fichier invalide'); }
    });
    return;
  }
  if (u === '/photos-test') { return landmarkImg('Tour_Eiffel').then(x => { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(x ? 'OK : photos internet disponibles\n' + x : 'ECHEC : ce serveur ne peut pas récupérer de photos sur Wikipédia'); }); }
  const mc = /^\/c\/([a-zA-Z0-9_-]+)\.jpg$/.exec(u);
  if (mc) { const ch = CH.find(x => x.id === mc[1]); if (!ch || !ch.img) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000' }); return res.end(Buffer.from(ch.img.split(',')[1], 'base64')); }
  if (u === '/') u = '/index.html';
  let f = path.join(PUB, path.normalize(u));
  if (!f.startsWith(PUB)) { res.writeHead(403); return res.end(); }
  // dépôt « à plat » : si le dossier public/ est absent, les fichiers peuvent être à la racine
  if (!fs.existsSync(f)) { const bn = path.basename(u); if (bn === 'data.js' || /\.(html|jpg|png|mp3)$/i.test(bn)) f = path.join(__dirname, bn); }
  fs.readFile(f, (e, d) => {
    if (e) { res.writeHead(404); return res.end('Introuvable'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(d);
  });
});
const wss = new WebSocketServer({ server, maxPayload: 450000 });

/* ---------- état ---------- */
let phase = 'lobby';
const claims = CH.map(() => null); // {pid,name,bot}
const chCustom = new Map(), chOv = {}, chHidden = new Set(); // personnages créés / modifiés / supprimés par l'admin
function charsBuild() {
  const base = CH0.filter(c => !chHidden.has(c.id)).map(c => { const o = chOv[c.id] || {}; return { id: c.id, nick: o.nick || c.nick, color: o.color || c.color, builtin: true, img: o.img || '', taunt: o.taunt || '', win: o.win || '', v: o.v || 0 }; });
  return base.concat([...chCustom.values()]);
}
function rebuildChars() {
  const old = CH.map((c, k) => [c.id, claims[k]]);
  CH = charsBuild();
  const nc = CH.map(c => { const f = old.find(x => x[0] === c.id); return f ? f[1] : null; });
  claims.length = 0; nc.forEach(x => claims.push(x));
}
const charUrl = c => c.img ? 'c/' + c.id + '.jpg?v=' + c.v : 'chars/' + c.id + '.jpg';
const charPub = c => ({ id: c.id, nick: c.nick, color: c.color, u: charUrl(c), taunt: c.taunt, win: c.win, b: !!c.builtin });
const BASE_THEMES = [...new Set(QS.map(q => q[0]))];
const studioQ = new Map(), studioP = new Map(), studioT = new Map(), studioL = new Map(); // créations de l'admin
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data'), DATA_FILE = path.join(DATA_DIR, 'studio.json');
let saveTm = null;
function saveStudio() {
  clearTimeout(saveTm);
  saveTm = setTimeout(() => {
    try { fs.mkdirSync(DATA_DIR, { recursive: true }); const tmp = DATA_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ t: [...studioT.values()], q: [...studioQ.values()], p: [...studioP.values()], l: [...studioL.values()], cc: [...chCustom.values()], co: chOv, ch: [...chHidden], uq: [...usedQ].slice(-400), ul: [...usedL].slice(-200) })); fs.renameSync(tmp, DATA_FILE); }
    catch (e) { /* hébergeur sans disque : les créations restent dans le navigateur de l'admin */ }
  }, 400);
}
const normTheme = x => (String(x || '').trim().slice(0, 24).toUpperCase()) || 'MES QUESTIONS';
const BASE_BY_LABEL = {}; for (const id of Object.keys(THEMES)) BASE_BY_LABEL[normTheme(THEMES[id][1])] = id;
const tk = n => BASE_BY_LABEL[n] || 'u:' + n;
const customThemes = () => [...studioT.keys()].filter(n => !BASE_BY_LABEL[n]).map(n => 'u:' + n);
const allThemes = () => BASE_THEMES.concat(customThemes());
const themeInfo = id => { if (!String(id).startsWith('u:')) return THEMES[id] || ['❓', '']; const n = String(id).slice(2), t = studioT.get(n); return [t ? t.emoji : '✨', n]; };
const allQs = () => QS.concat([...studioQ.values()].map(q => [tk(q.theme), q.q, q.opts[q.ok], ...q.opts.filter((_, k) => k !== q.ok)]));
const knownThemes = new Set(BASE_THEMES);
function syncThemes() {
  const all = allThemes();
  all.forEach(t => { if (!knownThemes.has(t)) { knownThemes.add(t); cfg.themes.add(t); } });
  [...cfg.themes].forEach(t => { if (!all.includes(t)) cfg.themes.delete(t); });
  [...knownThemes].forEach(t => { if (!all.includes(t)) knownThemes.delete(t); });
  if (!cfg.themes.size) BASE_THEMES.forEach(t => cfg.themes.add(t));
}
function applyData(d) {
  (d.t || []).forEach(t => studioT.set(t.name, t)); (d.q || []).forEach(q => { studioQ.set(q.id, q); if (!studioT.has(q.theme)) studioT.set(q.theme, { name: q.theme, emoji: '✨' }); });
  (d.l || []).forEach(l => { studioL.set(l.id, l); if (!studioT.has(l.theme)) studioT.set(l.theme, { name: l.theme, emoji: '✨' }); });
  (d.p || []).forEach(p => { studioP.set(p.id, p); if (!studioT.has(p.theme)) studioT.set(p.theme, { name: p.theme, emoji: '✨' }); });
  (d.cc || []).forEach(c => chCustom.set(c.id, c)); Object.assign(chOv, d.co || {}); (d.ch || []).forEach(x => chHidden.add(x)); rebuildChars();
}
try { applyData(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) { }
const RDEF = { quiz: 'QUESTIONS ÉCLAIR', liste: 'LES 12 COUPS', blur: 'IMAGE FLOUE', cases: 'IMAGE CACHÉE', reflex: 'RÉFLEXE' };
const cfg = { themes: new Set(BASE_THEMES), rounds: new Set(['quiz', 'liste']), voice: true, nq: 5 };
let usedQ = new Set();
try { const d0 = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); usedQ = new Set(d0.uq || []); } catch (e) {}
syncThemes();
let players = [];
const V = { title: 'SALON', stage: '', ov: null, lanes: [] };
let laneH = null, elimOrder = [], roundIdx = 0, gameId = 0;
const conns = new Map(); // ws -> {pid,admin,last}

const canEdit = (rec, c) => !rec || !rec.owner || rec.owner === c.pid || !!c.admin;
const ownerCount = pid => [studioQ, studioP, studioL].reduce((a, mp) => a + [...mp.values()].filter(x => x.owner === pid).length, 0);
const send = (ws, m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
const bc = m => { const s = JSON.stringify(m); for (const ws of conns.keys()) if (ws.readyState === 1) ws.send(s); };
const sendPid = (pid, m) => { for (const [ws, c] of conns) if (c.pid === pid) send(ws, m); };
const onlinePids = () => { const s = new Set(); for (const [ws, c] of conns) if (ws.readyState === 1 && c.pid) s.add(c.pid); return s; };
const cleanName = (s, k) => (String(s || '').replace(/[<>&"'`]/g, '').trim().slice(0, 12).toUpperCase()) || CH[k].nick;

function lobbyFor(c) {
  const on = onlinePids();
  return {
    t: 'lobby', chars: CH.map(charPub),
    cards: claims.map(x => x ? { name: x.name, bot: !!x.bot, online: !!x.bot || on.has(x.pid), mine: x.pid === c.pid } : null),
    cfg: { studio: { q: studioQ.size + studioL.size, p: studioP.size }, themes: allThemes().map(id => ({ id, e: themeInfo(id)[0], l: themeInfo(id)[1], on: cfg.themes.has(id) })),
      nq: cfg.nq,
      rounds: Object.keys(RDEF).map(id => ({ id, l: RDEF[id], on: cfg.rounds.has(id) })).concat([{ id: 'voice', l: '🎙 CHAT VOCAL', on: cfg.voice }]) },
    online: on.size, chosen: claims.filter(x => x && !x.bot).length, total: claims.filter(Boolean).length
  };
}
function pushLobby() { if (phase !== 'lobby') return; for (const [ws, c] of conns) send(ws, lobbyFor(c)); }
function youIndex(pid) {
  return phase === 'lobby' ? claims.findIndex(x => x && x.pid === pid) : players.findIndex(p => p.pid === pid);
}
function syncTo(ws) {
  const c = conns.get(ws); if (!c) return;
  const you = youIndex(c.pid);
  send(ws, { t: 'hi', voice: cfg.voice, chars: CH.map(charPub), admin: c.admin, you, phase, mk: phase === 'lobby' ? you : (you >= 0 ? players[you].k : -1) });
  if (phase === 'lobby') send(ws, lobbyFor(c));
  else {
    send(ws, { t: 'stage', html: V.stage, title: V.title });
    send(ws, { t: 'lanes', lanes: V.lanes });
    send(ws, { t: 'ov', ov: V.ov });
    if (you >= 0) send(ws, Object.assign({ t: 'ctl' }, players[you].ctl));
  }
}
function syncAll() { for (const ws of conns.keys()) syncTo(ws); }

/* ---------- messages des clients ---------- */
wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    const cc = conns.get(ws); if (raw.length > 8192 && !(cc && cc.admin) && !(raw.length < 450000 && raw.slice(0, 11).toString() === '{"t":"sput"')) return;
    if (!m || typeof m !== 'object') return;
    let c = conns.get(ws);
    if (m.t === 'hello') {
      const pid = String(m.pid || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
      if (!pid) return;
      conns.set(ws, { pid, admin: !!ADMIN && String(m.admin || '') === ADMIN, last: 0 });
      syncTo(ws); pushLobby(); return;
    }
    if (!c) return;
    switch (m.t) {
      case 'pick': {
        if (phase !== 'lobby') return;
        const k = m.k | 0; if (k < 0 || k >= CH.length) return;
        const cur = claims.findIndex(x => x && x.pid === c.pid);
        if (claims[k] && claims[k].pid !== c.pid) return; // déjà pris
        if (cur >= 0 && cur !== k) { claims[k] = { pid: c.pid, name: claims[cur].name }; claims[cur] = null; }
        else if (cur < 0) claims[k] = { pid: c.pid, name: cleanName(m.name, k) };
        else claims[k] = null; // retoucher sa carte la libère
        syncAll(); break;
      }
      case 'name': {
        if (phase !== 'lobby') return;
        const k = claims.findIndex(x => x && x.pid === c.pid); if (k < 0) return;
        claims[k].name = cleanName(m.name, k); pushLobby(); break;
      }
      case 'bot': {
        if (phase !== 'lobby' || !c.admin) return;
        const k = m.k | 0; if (k < 0 || k >= CH.length) return;
        if (!claims[k]) claims[k] = { pid: 'bot' + k, name: CH[k].nick, bot: true };
        else if (claims[k].bot) claims[k] = null;
        pushLobby(); break;
      }
      case 'va': { // chat vocal : tous les connectés au salon, seulement les joueurs pendant la partie
        if (!cfg.voice || !c.pid) return;
        const me = players.findIndex(p => p.pid === c.pid); if (phase === 'game' && me < 0) return;
        const d = String(m.d || ''); if (d.length > 6000 || !/^[A-Za-z0-9+\/=]+$/.test(d)) return;
        const now = Date.now(); if (now - (c.vw || 0) > 1000) { c.vw = now; c.vn = 0; } if (++c.vn > 30) return;
        const out = JSON.stringify({ t: 'va', i: me >= 0 ? CH[players[me].k].id : 'x' + String(c.pid).slice(0, 6), d });
        for (const [w, c2] of conns) if (w !== ws && w.readyState === 1 && c2.pid && (phase !== 'game' || players.some(p => p.pid === c2.pid))) w.send(out);
        break;
      }
      case 'cput': {
        if (!c.admin || phase !== 'lobby') return;
        const it = m.char || {}, cl = (x, n) => String(x || '').replace(/[<>&"`]/g, '').trim().slice(0, n);
        const nick = cl(it.nick, 12).toUpperCase(); if (!nick) return;
        const color = /^#[0-9a-fA-F]{6}$/.test(it.color) ? it.color.toLowerCase() : '#ffffff', taunt = cl(it.taunt, 60), win = cl(it.win, 60);
        const img = String(it.img || ''), hasImg = /^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(img) && img.length <= 160000;
        const id = String(it.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
        if (CH0.some(x => x.id === id)) { if (chHidden.has(id)) return; const o = chOv[id] || (chOv[id] = {}); Object.assign(o, { nick, color, taunt, win }); if (hasImg) { o.img = img; o.v = (o.v || 0) + 1; } }
        else if (id && chCustom.has(id)) { const o = chCustom.get(id); Object.assign(o, { nick, color, taunt, win }); if (hasImg) { o.img = img; o.v++; } }
        else { if (!hasImg || CH.length >= 10) return; const nid = 'c_' + Math.random().toString(36).slice(2, 8); chCustom.set(nid, { id: nid, nick, color, builtin: false, img, taunt, win, v: 1 }); }
        rebuildChars(); saveStudio(); syncAll(); break;
      }
      case 'cdel': {
        if (!c.admin || phase !== 'lobby' || CH.length <= 2) return; const id = String(m.id || '');
        if (!chCustom.delete(id)) { if (!CH0.some(x => x.id === id)) return; chHidden.add(id); delete chOv[id]; }
        rebuildChars(); saveStudio(); syncAll(); break;
      }
      case 'creset': {
        if (!c.admin || phase !== 'lobby') return;
        chHidden.clear(); Object.keys(chOv).forEach(k => delete chOv[k]); rebuildChars(); saveStudio(); syncAll(); break;
      }
      case 'sput': {
        if (!c.pid) return;
        const it = m.item || {};
        if (m.kind === 't') {
          const name = normTheme(it.name), emoji = String(it.emoji || '✨').trim().slice(0, 4) || '✨';
          if (!studioT.has(name) && studioT.size >= 60) return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' });
          if (!studioT.has(name)) studioT.set(name, { name, emoji, owner: c.pid }); syncThemes(); saveStudio(); pushLobby(); send(ws, { t: 'sack', ok: true, kind: m.kind, id: String((m.item && m.item.id) || '') }); break;
        }
        const id = String(it.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40); if (!id) return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' });
        if (m.kind === 'l') {
          const q = String(it.q || '').trim().slice(0, 160), theme = normTheme(it.theme);
          const props = (Array.isArray(it.props) ? it.props : []).slice(0, 10).map(x => ({ t: String((x && x.t) || '').trim().slice(0, 40), good: !!(x && x.good) })).filter(x => x.t);
          const g = props.filter(x => x.good).length, b = props.length - g;
          if (!q || props.length < 4 || g < 3 || b < 1 || new Set(props.map(x => x.t)).size !== props.length) return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' });
          if (!studioL.has(id) && studioL.size >= 200) return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' });
          if (!studioT.has(theme)) { if (studioT.size >= 40) return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' }); studioT.set(theme, { name: theme, emoji: '✨' }); }
          if (!canEdit(studioL.get(id), c)) return send(ws, { t: 'sack', ok: false, kind: 'l', id, msg: 'Cette création appartient à un autre joueur.' });
          if (ownerCount(c.pid) >= 150 && !studioL.has(id)) return send(ws, { t: 'sack', ok: false, kind: 'l', id, msg: 'Limite atteinte (150 créations).' });
          studioL.set(id, { id, theme, q, props, owner: (studioL.get(id) || {}).owner || c.pid }); syncThemes(); saveStudio(); pushLobby(); send(ws, { t: 'sack', ok: true, kind: m.kind, id: String((m.item && m.item.id) || '') }); break;
        }
        const opts = Array.isArray(it.opts) ? it.opts.slice(0, 4).map(x => String(x || '').trim().slice(0, 60)) : [];
        const ok = it.ok | 0; if (opts.length !== 4 || opts.some(x => !x) || new Set(opts).size !== 4 || ok < 0 || ok > 3) return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' });
        const theme = normTheme(it.theme);
        if (!studioT.has(theme)) { if (studioT.size >= 40) return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' }); studioT.set(theme, { name: theme, emoji: '✨' }); }
        if (m.kind === 'q') {
          const q = String(it.q || '').trim().slice(0, 160);
          if (!q || (!studioQ.has(id) && studioQ.size >= 400)) return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' });
          if (!canEdit(studioQ.get(id), c)) return send(ws, { t: 'sack', ok: false, kind: 'q', id, msg: 'Cette création appartient à un autre joueur.' });
          if (ownerCount(c.pid) >= 150 && !studioQ.has(id)) return send(ws, { t: 'sack', ok: false, kind: 'q', id, msg: 'Limite atteinte (150 créations).' });
          studioQ.set(id, { id, theme, q, opts, ok, owner: (studioQ.get(id) || {}).owner || c.pid });
        } else if (m.kind === 'p') {
          const img = String(it.img || ''); if (!/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(img) || img.length > 300000) return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' });
          if (!studioP.has(id) && studioP.size >= 200) return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' });
          if (![...studioP.values()].length) cfg.rounds.add('blur');
          if (!canEdit(studioP.get(id), c)) return send(ws, { t: 'sack', ok: false, kind: 'p', id, msg: 'Cette création appartient à un autre joueur.' });
          if (ownerCount(c.pid) >= 150 && !studioP.has(id)) return send(ws, { t: 'sack', ok: false, kind: 'p', id, msg: 'Limite atteinte (150 créations).' });
          studioP.set(id, { id, owner: (studioP.get(id) || {}).owner || c.pid, theme, label: String(it.label || '').trim().slice(0, 40), img, opts, ok, auto: !!it.auto, name: it.auto ? String(it.name || opts[ok]).trim().slice(0, 40) : '' });
        } else return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' });
        syncThemes(); saveStudio(); pushLobby(); send(ws, { t: 'sack', ok: true, kind: m.kind, id: String((m.item && m.item.id) || '') }); break;
      }
      case 'sdel': {
        if (!c.pid) return; const id = String(m.id || '');
        [studioQ, studioP, studioL].forEach(mp => { if (mp.has(id) && canEdit(mp.get(id), c)) mp.delete(id); }); saveStudio(); pushLobby(); break;
      }
      case 'sdelt': {
        if (!c.pid) return; const n = normTheme(m.name);
        [studioQ, studioP, studioL].forEach(mp => [...mp.values()].forEach(x => x.theme === n && canEdit(x, c) && mp.delete(x.id)));
        if (![studioQ, studioP, studioL].some(mp => [...mp.values()].some(x => x.theme === n))) studioT.delete(n);
        syncThemes(); saveStudio(); pushLobby(); break;
      }
      case 'sget': {
        if (!c.pid) return; const mine = x => c.admin || x.owner === c.pid;
        send(ws, { t: 'sdata', themes: [...studioT.values()].filter(t => mine(t) || [studioQ, studioP, studioL].some(mp => [...mp.values()].some(x => x.theme === t.name && mine(x)))), qs: [...studioQ.values()].filter(mine), pics: [...studioP.values()].filter(mine), ls: [...studioL.values()].filter(mine) }); break;
      }
      case 'cfg': {
        if (phase !== 'lobby' || !c.admin) return;
        if (m.nq !== undefined) { cfg.nq = Math.max(1, Math.min(15, m.nq | 0 || 5)); }
        else if (m.theme !== undefined) {
          const id = String(m.theme);
          if (m.all === true) allThemes().forEach(t => cfg.themes.add(t));
          else if (m.none === true) cfg.themes.clear();
          else if (allThemes().includes(id)) { if (!cfg.themes.has(id)) cfg.themes.add(id); else if (cfg.themes.size > 1) cfg.themes.delete(id); }
        } else if (m.round !== undefined) {
          const id = String(m.round);
          if (id === 'voice') cfg.voice = !cfg.voice;
          else if (id in RDEF) { if (!cfg.rounds.has(id)) cfg.rounds.add(id); else if (cfg.rounds.size > 1) cfg.rounds.delete(id); }
        }
        pushLobby(); break;
      }
      case 'start': if (c.admin && phase === 'lobby' && claims.filter(Boolean).length >= 2) startGame(); break;
      case 'reset': if (c.admin) backToLobby(); break;
      case 'guess': { if (!guessH) return; const i = players.findIndex(p => p.pid === c.pid); if (i < 0 || !players[i].alive) return; guessH(i, { text: String(m.text || '').slice(0, 60), voice: !!m.voice }); break; }
      case 'judge': if (c.admin && judgeH) judgeH(!!m.ok); break;
      case 'press': {
        if (!laneH) return;
        const i = players.findIndex(p => p.pid === c.pid); if (i < 0 || !players[i].alive) return;
        laneH(i, m.b | 0, m); break;
      }
      case 'tomato': { const now = Date.now(); if (now - (c.lt || 0) < 120) return; c.lt = now; bc({ t: 'tomato', i: players.findIndex(p => p.pid === c.pid) }); break; }
      case 'react': {
        const now = Date.now(); if (now - c.last < 250) return; c.last = now;
        const e = String(m.e || '').slice(0, 8);
        if (!['🔥', '😂', '😱', '👏', '💪', '🤯', '👻', '💀', '😈', '🎉'].includes(e)) return;
        bc({ t: 'react', i: phase === 'lobby' ? -1 : players.findIndex(p => p.pid === c.pid), e }); break;
      }
    }
  });
  ws.on('close', () => { conns.delete(ws); pushLobby(); if (phase !== 'lobby') pushLanes(); });
});
setInterval(() => { for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; try { ws.ping(); } catch (e) { } } }, 25000);

/* ---------- outils de jeu ---------- */
class Abort extends Error { }
const sleep = ms => { const g = gameId; return new Promise(r => setTimeout(r, ms / TS)).then(() => { if (g !== gameId) throw new Abort(); }); };
const aliveIdx = () => players.map((p, i) => i).filter(i => players[i].alive);
const portrait = i => charUrl(CH[players[i].k]);
const colorOf = i => CH[players[i].k].color;

function setStage(html, title) { V.stage = html; if (title) V.title = title; bc({ t: 'stage', html, title: V.title }); }
function pushLanes() {
  const on = onlinePids();
  V.lanes = players.map((p, i) => ({ i, id: CH[p.k].id, color: CH[p.k].color, name: p.name, alive: p.alive, ls: p.ls, turn: !!p.turn, done: !!p.done, bot: p.bot, off: !p.bot && !on.has(p.pid) }));
  bc({ t: 'lanes', lanes: V.lanes });
}
function setCtl(i, st) { const p = players[i]; p.ctl = st; if (!p.bot) sendPid(p.pid, Object.assign({ t: 'ctl' }, st)); }
function noCtl() { players.forEach((p, i) => { p.done = false; setCtl(i, { mode: 'none' }); }); }
function bubble(i, text) { bc({ t: 'bub', i, text }); }
function setOv(ov) { V.ov = ov; bc({ t: 'ov', ov }); }

function collect({ who, dur, botFn, onLock, other, max = 3, valid }) {
  return new Promise((res, rej) => {
    const g = gameId, ans = {}, t0 = Date.now(), tm = []; let done = false;
    const finish = () => { if (done) return; done = true; tm.forEach(clearTimeout); laneH = null; g !== gameId ? rej(new Abort()) : res(ans); };
    laneH = (i, b, m) => {
      if (done) return;
      if (b < 0 || b > max || (valid && !valid(i, b))) return;
      if (!who.includes(i)) { other && other(i, b); return; }
      if (ans[i]) return;
      const el = (Date.now() - t0) * TS;
      const ms = m && Number.isFinite(+m.ms) ? Math.max(0, Math.min(+m.ms, el + 500)) : el;
      ans[i] = { b, ms };
      players[i].done = true;
      onLock && onLock(i, ans[i]);
      pushLanes();
      if (who.every(k => ans[k])) tm.push(setTimeout(finish, 600 / TS));
    };
    who.forEach(i => { if (players[i].bot) { const d = botFn(i); if (d) tm.push(setTimeout(() => laneH && laneH(i, d.b, null), d.t / TS)); } });
    tm.push(setTimeout(finish, (dur + 900) / TS));
  });
}

function recap(list, title) {
  const rows = list.map(([i, v], k) => `<div class="row${k === list.length - 1 ? ' last' : ''}" style="--c:${colorOf(i)};animation-delay:${(k * .12).toFixed(2)}s"><img src="${portrait(i)}" alt=""><span class="n">${esc(players[i].name)}</span><span class="v">${esc(v)}</span></div>`).join('');
  setStage(`<div class="qtxt">${esc(title)}</div><div class="list">${rows}</div>`);
  return sleep(3800);
}
let explained = new Set();
function announce(n, title, rule, ic) {
  if (explained.has(title)) { setOv({ k: 'ann', n, title, rule: '', ic: ic || '🎮', short: true }); return sleep(2600).then(() => setOv(null)); }
  explained.add(title);
  const dur = Math.min(17000, Math.max(6500, 2500 + String(rule).length * 78));
  setOv({ k: 'ann', n, title, rule, ic: ic || '🎮', dur });
  return sleep(dur).then(() => setOv(null));
}
async function eliminate(i, n) {
  const p = players[i]; p.alive = false; p.ls = 'ÉLIMINÉ'; p.turn = false; elimOrder.push(i);
  setOv({ k: 'elim', id: CH[p.k].id, name: p.name, n, say: CH[p.k].taunt });
  await sleep(7600);
  setOv(null); pushLanes(); await sleep(500);
}
function optsHtml(arr) { return `<div class="opts">${arr.map((t, k) => `<div class="opt"><b>${SH[k]}</b><span>${esc(t)}</span></div>`).join('')}</div>`; }

/* ---------- ÉTAPE : IMAGE FLOUE (5 images) ---------- */

// ---- Vrais monuments (photos Wikipédia, récupérées à la demande) ----
const LANDM = [['Tour_Eiffel','Tour Eiffel'],['Arc_de_triomphe_de_l\'Étoile','Arc de triomphe'],['Cathédrale_Notre-Dame_de_Paris','Notre-Dame de Paris'],['Château_de_Versailles','Château de Versailles'],['Mont-Saint-Michel','Mont-Saint-Michel'],['Colisée','Colisée de Rome'],['Tour_de_Pise','Tour de Pise'],['Sagrada_Família','Sagrada Família'],['Big_Ben','Big Ben'],['Tower_Bridge','Tower Bridge'],['Statue_de_la_Liberté','Statue de la Liberté'],['Empire_State_Building','Empire State Building'],['Golden_Gate_Bridge','Golden Gate Bridge'],['Burj_Khalifa','Burj Khalifa'],['Opéra_de_Sydney','Opéra de Sydney'],['Taj_Mahal','Taj Mahal'],['Grande_Muraille_de_Chine','Grande Muraille de Chine'],['Machu_Picchu','Machu Picchu'],['Christ_Rédempteur_(Rio_de_Janeiro)','Christ Rédempteur'],['Parthénon','Parthénon'],['Porte_de_Brandebourg','Porte de Brandebourg'],['Atomium','Atomium'],['Pyramide_du_Louvre','Pyramide du Louvre'],['Basilique_du_Sacré-Cœur_de_Paris','Sacré-Cœur'],['Pont_du_Gard','Pont du Gard'],['Palais_des_papes_d\'Avignon','Palais des papes'],['Pyramide_de_Khéops','Pyramide de Khéops'],['Cathédrale_Saint-Basile-le-Bienheureux','Basilique Saint-Basile'],['Château_de_Chambord','Château de Chambord'],['Cité_de_Carcassonne','Cité de Carcassonne'],['Viaduc_de_Millau','Viaduc de Millau'],['Château_de_Neuschwanstein','Château de Neuschwanstein']];
const WIKI = process.env.WIKI_BASE || 'https://fr.wikipedia.org', lmCache = new Map();
function getJson(u, ms = 4500) { return new Promise(res => { try { const mod = u.startsWith('https') ? require('https') : require('http'); const rq = mod.get(u, { headers: { 'User-Agent': 'TubianaBattle/1.0 (jeu familial prive; node) Mozilla/5.0', Accept: 'application/json' } }, r => { if (r.statusCode !== 200) { r.resume(); return res(null); } let b = ''; r.setEncoding('utf8'); r.on('data', d => { b += d; if (b.length > 200000) rq.destroy(); }); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { res(null); } }); }); rq.setTimeout(ms, () => { rq.destroy(); res(null); }); rq.on('error', () => res(null)); } catch (e) { res(null); } }); }
async function landmarkImg(t) {
  if (lmCache.has(t)) return lmCache.get(t);
  const j = await getJson(WIKI + '/api/rest_v1/page/summary/' + encodeURIComponent(t));
  let u = j && j.thumbnail && j.thumbnail.source || '';
  if (!u) { const j2 = await getJson(WIKI + '/w/api.php?action=query&format=json&prop=pageimages&piprop=thumbnail&pithumbsize=800&redirects=1&titles=' + encodeURIComponent(t)); const pg = j2 && j2.query && j2.query.pages; const f = pg && Object.values(pg)[0]; u = f && f.thumbnail && f.thumbnail.source || ''; }
  u = u.replace(/\/(\d+)px-/, '/800px-');
  if (!/^https:\/\/upload\.wikimedia\.org\/[\w%.\/()\-,'!~*]+$/.test(u)) u = '';
  if (u || !lmCache.has(t)) lmCache.set(t, u);
  return u;
}
async function landmarkQs(k) {
  const pick5 = shuffle(LANDM).slice(0, k + 3), got = [];
  await Promise.all(pick5.map(async e => { const u = await landmarkImg(e[0]); if (u) got.push({ img: u, label: e[1] }); }));
  return got.slice(0, k).map(g => { const o = shuffle([g.label, ...shuffle(LANDM.map(x => x[1]).filter(x => x !== g.label)).slice(0, 3)]); return { img: g.img, txt: o, ci: o.indexOf(g.label) }; });
}

/* ---------- IMAGE CACHÉE : 20 cases, on ouvre une case puis on propose une réponse ---------- */
let guessH = null, judgeH = null;
const normT = t => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const STOPW = new Set(['le', 'la', 'les', 'de', 'du', 'des', 'l', 'd', 'un', 'une', 'et', 'en', 'au', 'aux', 'the', 'of', 'saint', 'st']);
const GENW = new Set(['tour', 'chateau', 'pont', 'porte', 'basilique', 'cathedrale', 'palais', 'pyramide', 'grande', 'mont', 'statue', 'cite', 'opera', 'arc', 'eglise', 'musee']);
function lev(a, b) { const m = a.length, n = b.length; if (!m) return n; if (!n) return m; let p = Array.from({ length: n + 1 }, (_, j) => j); for (let i = 1; i <= m; i++) { const c = [i]; for (let j = 1; j <= n; j++) c[j] = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); p = c; } return p[n]; }
function guessOk(text, accept) {
  const g = normT(text); if (!g) return false;
  return accept.some(a => {
    const t = normT(a); if (!t) return false;
    if (g === t || lev(g, t) <= Math.max(1, Math.floor(t.length / 5))) return true;
    const gt = g.split(' ').filter(w => !STOPW.has(w)), tt = t.split(' ').filter(w => !STOPW.has(w));
    const key = gt.filter(w => !GENW.has(w) && w.length >= 3); if (!key.length) return false;
    return key.every(w => tt.some(x => x === w || (w.length >= 4 && lev(w, x) <= 1)));
  });
}
async function cacheImgs(k) {
  const mine = shuffle([...studioP.values()].filter(p => cfg.themes.has(tk(p.theme)))).slice(0, Math.max(3, Math.ceil(k / 3))).map(photoQ).map(q => ({ img: q.img, accept: q.accept, label: q.label }));
  const web = (await landmarkQs(k)).map(q => ({ img: q.img, accept: [q.txt[q.ci]], label: q.txt[q.ci] }));
  const all = shuffle(mine.concat(web)).slice(0, k);
  return all.concat(builtinQs(k - all.length).map(q => ({ img: q.img, accept: q.accept, label: q.label })));
}
const isAdminPid = pid => { for (const [ws, c] of conns) if (c.admin && c.pid === pid && ws.readyState === 1) return true; return false; };
const toAdmins = m => { for (const [ws, c] of conns) if (c.admin) send(ws, m); };
function askGuess(i, it, nOpen) {
  return new Promise(res => {
    const g = gameId, p = players[i], tm = []; let done = false;
    const fin = r => { if (done) return; done = true; tm.forEach(clearTimeout); guessH = null; judgeH = null; res(r); };
    players.forEach((q, k) => setCtl(k, { mode: 'guess', act: k === i, who: p.name, res: null, msg: null }));
    guessH = (k, m) => {
      if (k !== i || done) return;
      const txt = String(m.text || '').trim(), ok = guessOk(txt, it.accept), r = ok ? 'ok' : (txt ? 'bad' : 'pass');
      if (r !== 'pass') players.forEach((q, k2) => setCtl(k2, { mode: 'guess', act: false, who: p.name, res: k2 === i ? r : null, msg: k2 === i ? (ok ? '✔ BONNE RÉPONSE !' : '✗ MAUVAISE RÉPONSE') : p.name + ' propose : « ' + txt.slice(0, 40) + ' »' }));
      done = true; tm.forEach(clearTimeout); guessH = null; setTimeout(() => res(r), r === 'pass' ? 0 : 900 / TS);
    };
    if (p.bot) tm.push(setTimeout(() => fin(Math.random() < .04 + nOpen * .045 ? 'ok' : (Math.random() < .6 ? 'bad' : 'pass')), rnd(1500, 3500) / TS));
    tm.push(setTimeout(() => fin('pass'), 40000 / TS));
  });
}
async function roundCases(n) {
  await announce(n, 'IMAGE CACHÉE', 'Une photo est cachée derrière 20 cases.\nÀ ton tour : ouvre une case, puis propose une réponse.\nParle dans ton micro ou écris-la, puis valide.\nUne fausse réponse = un ♥ en moins. Deux et tu es éliminé !', '🧩');
  const al = shuffle(aliveIdx()), lives = {}, wrong = {};
  al.forEach(i => { lives[i] = 2; wrong[i] = 0; players[i].ls = '♥♥'; });
  const imgs = await cacheImgs(cfg.nq);
  let turn = 0;
  for (let im = 0; im < imgs.length; im++) {
    const it = imgs[im], open = new Set(); let last = -1, solved = false;
    const stage = (i, msg, all) => `<div class="turnb" style="--c:${colorOf(i)}"><img src="${portrait(i)}" alt=""><span>${players[i].bot ? '🤖 ' : ''}${msg || 'À TOI, ' + esc(players[i].name) + ' !'}</span></div><div class="cpic${all ? ' all' : ''}"><img alt="" src="${it.img}"><div class="cg">${Array.from({ length: 20 }, (_, k) => `<i class="${open.has(k) ? 'o' : ''}${k === last ? ' nw' : ''}">${open.has(k) ? '' : k + 1}</i>`).join('')}</div></div>${all ? `<div class="qtxt">${esc(it.label)}</div>` : ''}`;
    const T = `ÉTAPE ${n} · IMAGE ${im + 1}/${imgs.length}`;
    while (!solved && open.size < 20) {
      const i = al[turn++ % al.length];
      noCtl(); al.forEach(k => { players[k].turn = k === i; }); pushLanes();
      setStage(stage(i), T); bc({ t: 'turn', i, name: players[i].name });
      const free = () => Array.from({ length: 20 }, (_, k) => k).filter(k => !open.has(k));
      al.forEach(k => setCtl(k, { mode: 'tiles', open: [...open], act: k === i, who: players[i].name }));
      const ans = await collect({ who: [i], dur: 15000, max: 19, valid: (_, b) => !open.has(b), botFn: () => ({ b: pick(free()), t: rnd(900, 2400) }) });
      const b = ans[i] ? ans[i].b : pick(free()); open.add(b); last = b;
      pushLanes(); setStage(stage(i, 'CASE ' + (b + 1) + ' OUVERTE'), T);
      await sleep(900);
      const r = await askGuess(i, it, open.size);
      if (r === 'ok') { solved = true; bc({ t: 'sfx', n: 'found' }); bubble(i, '🎉 TROUVÉ !'); players[i].turn = false; noCtl(); pushLanes(); setStage(stage(i, '🎉 TROUVÉ !', true), T); await sleep(3400); break; }
      if (r === 'bad') { lives[i]--; wrong[i]++; bubble(i, '✗ FAUX'); players[i].ls = '♥'.repeat(Math.max(0, lives[i])) + '♡'.repeat(2 - Math.max(0, lives[i])); pushLanes(); setStage(stage(i, '✗ FAUX !'), T); noCtl(); await sleep(1700); if (lives[i] <= 0) { players[i].turn = false; return i; } }
      else { setStage(stage(i, 'PASSE…'), T); noCtl(); await sleep(900); }
    }
    if (!solved) { noCtl(); setStage(stage(al[0], 'PERSONNE !', true), T); await sleep(3000); }
  }
  noCtl(); return al.slice().sort((x, y) => wrong[y] - wrong[x] || Math.random() - .5)[0];
}
const BUILTIN = [['cafe', 'Une tasse de café'], ['chat', 'Un chat'], ['fleur', 'Une fleur'], ['fusee', 'Une fusée'], ['raton', 'Un raton laveur'], ['temple', 'Un temple chinois']];
const GENERIC = ['Un chien', 'Un cheval', 'Une voiture', 'Une montagne', 'Un bateau', 'Un avion', 'Une maison', 'Un arbre', 'Une pizza', 'Un gâteau', 'Un éléphant', 'Un lion', 'Un vélo', 'Un château', 'Un pont', 'Un phare', 'Un renard', 'Un perroquet', 'Une église', 'Un hélicoptère', 'Une plage', 'Un écureuil'];
function builtinQs(k) {
  let src = []; while (src.length < k) src = src.concat(shuffle(BUILTIN));
  return src.slice(0, Math.max(0, k)).map(([f, label]) => {
    const pool = shuffle(BUILTIN.map(x => x[1]).concat(GENERIC).filter(x => x !== label)).slice(0, 3);
    const o = shuffle([label, ...pool]);
    return { img: 'photos/' + f + '.jpg', txt: o, ci: o.indexOf(label), accept: [label, label.replace(/^(un|une) /i, '')], label };
  });
}
function photoQ(p) {
  if (!p.auto) { const o = shuffle(p.opts.map((t, k) => ({ t, ok: k === p.ok }))); return { img: p.img, txt: o.map(x => x.t), ci: o.findIndex(x => x.ok), accept: [p.opts[p.ok], p.label].filter(Boolean), label: p.opts[p.ok] }; }
  const others = [...new Set([...studioP.values()].filter(x => x.auto && x.name && normT(x.name) !== normT(p.name)).map(x => x.name))];
  const pool = shuffle(others).slice(0, 3); for (const l of shuffle(LANDM.map(x => x[1]))) { if (pool.length >= 3) break; if (!pool.includes(l) && normT(l) !== normT(p.name)) pool.push(l); }
  const o = shuffle([p.name, ...pool]);
  return { img: p.img, txt: o, ci: o.indexOf(p.name), accept: [p.name], label: p.name };
}
async function roundBlur(n) {
  await announce(n, 'IMAGE FLOUE', 'Une photo floue apparaît et devient nette peu à peu.\nTrouve ce que c’est parmi 4 propositions.\nPlus tu réponds vite, plus tu marques de points.\nLe dernier du classement est éliminé !', '🔍');
  const al = aliveIdx(), DUR = 12000, tot = {}; let NQ = cfg.nq;
  al.forEach(i => { tot[i] = { pts: 0, ms: 0 }; players[i].ls = '0 pt'; });
  let qs;
  const photos = [...studioP.values()].filter(p => cfg.themes.has(tk(p.theme)));
  const mine = shuffle(photos).map(photoQ);
  const web = await landmarkQs(NQ);
  qs = shuffle(mine.slice(0, 3).concat(web)).slice(0, NQ);
  if (qs.length < NQ) qs = shuffle(qs.concat(mine.slice(3))).slice(0, NQ);
  if (qs.length < NQ) qs = qs.concat(builtinQs(NQ - qs.length));
  NQ = qs.length;
  for (let qi = 0; qi < NQ; qi++) {
    const q = qs[qi]; noCtl(); pushLanes();
    setStage(`<div class="pic" ${q.img ? 'data-img="' + q.img + '"' : 'data-scene="' + q.idx + '"'} data-blur="${DUR}"></div><div class="bar" data-dur="${DUR}"><i></i></div>${optsHtml(q.txt)}`, `ÉTAPE ${n} · IMAGE ${qi + 1}/${NQ}`);
    al.forEach(i => setCtl(i, { mode: 'opts' }));
    const ans = await collect({
      who: al, dur: DUR,
      botFn: () => ({ b: Math.random() < .72 ? q.ci : pick([0, 1, 2, 3]), t: rnd(1800, 9500) }),
      onLock: (i, a) => { const good = a.b === q.ci; const pts = good ? Math.round(100 + 900 * (1 - Math.min(1, a.ms / DUR))) : 0; a.pts = pts; setCtl(i, { mode: 'opts', locked: a.b, fb: { good, pts } }); }
    });
    const picks = { 0: [], 1: [], 2: [], 3: [] }, none = [], res = {};
    al.forEach(i => {
      const a = ans[i];
      if (a) { picks[a.b].push(i); res[i] = a.pts || 0; tot[i].pts += a.pts || 0; tot[i].ms += a.ms; }
      else { none.push(i); res[i] = 0; tot[i].ms += DUR; }
      players[i].ls = tot[i].pts + ' pts';
    });
    bc({ t: 'reveal', ok: q.ci, picks, none, res });
    al.forEach(i => { const a = ans[i]; bubble(i, a ? (a.pts ? '+' + a.pts : '✗') : '⏱'); });
    pushLanes();
    await sleep(4200);
  }
  noCtl();
  const rank = al.slice().sort((a, b) => tot[b].pts - tot[a].pts || tot[a].ms - tot[b].ms);
  await recap(rank.map(i => [i, tot[i].pts + ' pts']), 'CLASSEMENT');
  return rank[rank.length - 1];
}

function nextQuestion(lastTheme) {
  const on = allThemes().filter(t => cfg.themes.has(t)), AQ = allQs();
  let pool = AQ.filter(q => on.includes(q[0]) && !usedQ.has(q[1]));
  if (!pool.length) { usedQ.clear(); pool = AQ.filter(q => on.includes(q[0])); }
  if (!pool.length) pool = QS.filter(q => BASE_THEMES.includes(q[0]));
  const ths = [...new Set(pool.map(q => q[0]))], th2 = pick(ths.filter(t => t !== lastTheme).length ? ths.filter(t => t !== lastTheme) : ths);
  const q = pick(pool.filter(x => x[0] === th2)); usedQ.add(q[1]); saveStudio(); return q;
}

/* ---------- ÉTAPE : QUESTIONS RAPIDES (tous en même temps, 4 réponses) ---------- */
async function roundQuiz(n, final) {
  await announce(n, final ? 'DUEL FINAL' : 'QUESTIONS ÉCLAIR', final ? 'Il ne reste que deux joueurs !\nUne question, 4 réponses A B C D.\nRéponds juste et vite : le plus lent ou le moins juste est éliminé.\nUn seul restera !' : 'Une question, 4 réponses A B C D.\nTout le monde répond en même temps.\nPlus tu es juste et rapide, plus tu marques de points.\nLe dernier du classement est éliminé !', final ? '🥊' : '⚡');
  const al = aliveIdx(), DUR = 12000, tot = {}, NQ = cfg.nq; let lastT = null;
  al.forEach(i => { tot[i] = { pts: 0, ms: 0 }; players[i].ls = '0 pt'; });
  for (let qi = 0; qi < NQ; qi++) {
    const raw = nextQuestion(lastT); lastT = raw[0]; const th = themeInfo(raw[0]);
    const opts = shuffle(raw.slice(2).map((t, k) => ({ t, ok: k === 0 }))); const ci = opts.findIndex(o => o.ok);
    noCtl(); pushLanes();
    setStage(`<div class="theme">${th[0]} ${esc(th[1])}</div><div class="qtxt">${esc(raw[1])}</div><div class="bar" data-dur="${DUR}"><i></i></div>${optsHtml(opts.map(o => o.t))}`, `ÉTAPE ${n} · QUESTION ${qi + 1}/${NQ}`);
    al.forEach(i => setCtl(i, { mode: 'opts' }));
    const ans = await collect({
      who: al, dur: DUR,
      botFn: () => ({ b: Math.random() < .7 ? ci : pick([0, 1, 2, 3]), t: rnd(1800, 9500) }),
      onLock: (i, a) => { const good = a.b === ci; const pts = good ? Math.round(100 + 900 * (1 - Math.min(1, a.ms / DUR))) : 0; a.pts = pts; setCtl(i, { mode: 'opts', locked: a.b, fb: { good, pts } }); }
    });
    const picks = { 0: [], 1: [], 2: [], 3: [] }, none = [], res = {};
    al.forEach(i => {
      const a = ans[i];
      if (a) { picks[a.b].push(i); res[i] = a.pts || 0; tot[i].pts += a.pts || 0; tot[i].ms += a.ms; }
      else { none.push(i); res[i] = 0; tot[i].ms += DUR; }
      players[i].ls = tot[i].pts + ' pts';
    });
    bc({ t: 'reveal', ok: ci, picks, none, res });
    al.forEach(i => { const a = ans[i]; bubble(i, a ? (a.pts ? '+' + a.pts : '✗') : '⏱'); });
    pushLanes();
    await sleep(4200);
  }
  noCtl();
  const rank = al.slice().sort((a, b) => tot[b].pts - tot[a].pts || tot[a].ms - tot[b].ms);
  await recap(rank.map(i => [i, tot[i].pts + ' pts']), 'CLASSEMENT');
  return rank[rank.length - 1];
}

/* ---------- ÉTAPE : LES 12 COUPS (1 question, 10 propositions, chacun son tour) ---------- */
let usedL = new Set();
try { const d0 = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); usedL = new Set(d0.ul || []); } catch (e) {}
function nextList(lastTheme) {
  const on = [...cfg.themes], ALL = LS.concat([...studioL.values()].map(l => ({ theme: tk(l.theme), q: l.q, good: l.props.filter(x => x.good).map(x => x.t), bad: l.props.filter(x => !x.good).map(x => x.t) })));
  let pool = ALL.filter(l => on.includes(l.theme) && !usedL.has(l.q));
  if (!pool.length) { usedL.clear(); pool = ALL.filter(l => on.includes(l.theme)); }
  if (!pool.length) pool = LS.filter(l => !usedL.has(l.q)); if (!pool.length) { usedL.clear(); pool = LS.slice(); }
  const ths = [...new Set(pool.map(l => l.theme))], th2 = pick(ths.filter(t => t !== lastTheme).length ? ths.filter(t => t !== lastTheme) : ths), l = pick(pool.filter(x => x.theme === th2)); usedL.add(l.q); saveStudio(); return l;
}
async function roundListe(n) {
  await announce(n, 'LES 12 COUPS', 'Une question et 10 propositions.\n9 sont bonnes, une seule est un piège !\nChacun son tour, choisis une proposition.\nTombe sur le piège et tu es éliminé !', '🎯');
  const al = shuffle(aliveIdx()), DUR = 14000, found = {};
  al.forEach(i => { found[i] = 0; players[i].ls = '✔ 0'; });
  let turn = 0, lastTheme = null;
  let L, th, props, goodLeft;
  const load = () => {
    L = nextList(lastTheme); lastTheme = L.theme; th = themeInfo(L.theme);
    props = shuffle([...shuffle(L.good).slice(0, 9).map(t => ({ t, good: true })), ...shuffle(L.bad).slice(0, 1).map(t => ({ t, good: false }))]).map(p => ({ ...p, s: '', by: -1 }));
    goodLeft = props.filter(p => p.good).length;
  };
  load();
  const items = () => props.map(p => ({ t: p.t, s: p.s, by: p.by }));
    const stageHtml = (i, msg) => `<div class="theme">${th[0]} ${esc(th[1])}</div><div class="turnb" style="--c:${colorOf(i)}"><img src="${portrait(i)}" alt=""><span>${players[i].bot ? '🤖 ' : ''}${msg || 'À TOI, ' + esc(players[i].name) + ' !'}</span></div><div class="qtxt">${esc(L.q)}</div><div class="bar" data-dur="${DUR}"><i></i></div><div class="props">${props.map((p, k) => `<div class="prop ${p.s}"><b>${k + 1}</b><span>${esc(p.t)}</span></div>`).join('')}</div>`;
  const lose = async (i, k, msg) => {
    const p = props[k]; p.by = i; p.s = 'bad'; bubble(i, '💥 PIÈGE !');
    props.forEach(x => { if (!x.s) x.s = 'dim'; });
    players[i].turn = false; pushLanes(); setStage(stageHtml(i, msg), `ÉTAPE ${n} · 12 COUPS`);
    al.forEach(k2 => setCtl(k2, { mode: 'list', items: items(), act: false, who: players[i].name, msg }));
    await sleep(2600); noCtl(); return i;
  };
  while (true) {
    const i = al[turn++ % al.length];
    if (goodLeft === 0) { // tout le monde a trouvé les bonnes réponses : personne ne perd, question suivante
      noCtl(); props.forEach(x => { if (!x.s) x.s = 'dim'; }); pushLanes();
      setStage(`<div class="theme">${th[0]} ${esc(th[1])}</div><div class="qtxt">🎉 Toutes les bonnes réponses trouvées !<br>Personne ne perd. Question suivante…</div>`, `ÉTAPE ${n} · 12 COUPS`);
      bc({ t: 'sfx', n: 'found' }); await sleep(2600); turn--; load(); continue;
    }
    noCtl(); al.forEach(k => { players[k].turn = k === i; }); pushLanes();
    setStage(stageHtml(i), `ÉTAPE ${n} · 12 COUPS`); bc({ t: 'turn', i, name: players[i].name });
    al.forEach(k => setCtl(k, { mode: 'list', items: items(), act: k === i, who: players[i].name }));
    const ans = await collect({
      who: [i], dur: DUR, max: props.length - 1, valid: (_, b) => !!props[b] && !props[b].s,
      botFn: () => { const av = props.map((p, k) => k).filter(k => !props[k].s); return { b: pick(av), t: rnd(1600, 6500) }; }
    });
    let b, late = false;
    if (ans[i]) b = ans[i].b; else { late = true; b = pick(props.map((p, k) => k).filter(k => !props[k].s)); }
    const p = props[b];
    if (!p.good) return lose(i, b, late ? '⏱ TROP LENT : LE PIÈGE !' : '💥 PIÈGE !');
    p.s = 'ok'; p.by = i; goodLeft--; found[i]++; players[i].ls = '✔ ' + found[i]; bubble(i, late ? '⏱ ✔' : '✔');
    pushLanes(); setStage(stageHtml(i, late ? '⏱ CHOIX AUTO : BON !' : '✔ BONNE PROPOSITION'), `ÉTAPE ${n} · 12 COUPS`);
    al.forEach(k => setCtl(k, { mode: 'list', items: items(), act: false, who: players[i].name, msg: '✔ Bonne proposition !' }));
    await sleep(1500);
  }
}

/* ---------- ÉTAPE : TOUR PAR TOUR (tour à tour, 2 vies) ---------- */
async function roundCoups(n) {
  await announce(n, 'TOUR PAR TOUR', 'Une question pour toi, chacun son tour. 2 vies ♥♥ : deux erreurs et tu sors ! Les autres parient en secret.', '🎤');
  const al = shuffle(aliveIdx()), lives = {}, wrong = {}, DUR = 12000;
  al.forEach(i => { lives[i] = 2; wrong[i] = 0; players[i].ls = '♥♥'; });
  let lastTheme = null, turn = 0, asked = 0; const cap = al.length * 4;
  const nextQ = () => { const q = nextQuestion(lastTheme); lastTheme = q[0]; return q; };
  while (true) {
    const i = al[turn++ % al.length], p = players[i];
    const raw = nextQ(), th = themeInfo(raw[0]);
    const opts = shuffle(raw.slice(2).map((t, k) => ({ t, ok: k === 0 })));
    const okIdx = opts.findIndex(o => o.ok);
    noCtl(); al.forEach(k => { players[k].turn = k === i; }); pushLanes();
    setStage(`<div class="theme">${th[0]} ${esc(th[1])}</div><div class="turnb" style="--c:${colorOf(i)}"><img src="${portrait(i)}" alt=""><span>${p.bot ? '🤖 ' : ''}À TOI, ${esc(p.name)} !</span></div><div class="qtxt">${esc(raw[1])}</div><div class="bar" data-dur="${DUR}"><i></i></div>${optsHtml(opts.map(o => o.t))}`, `ÉTAPE ${n} · TOUR PAR TOUR`);
    al.forEach(k => setCtl(k, k === i ? { mode: 'opts' } : { mode: 'opts', pub: true }));
    const pub = {};
    const ans = await collect({
      who: [i], dur: DUR,
      botFn: () => ({ b: Math.random() < .66 ? okIdx : pick([0, 1, 2, 3]), t: rnd(1500, 7000) }),
      onLock: (_, a) => setCtl(i, { mode: 'opts', locked: a.b, fb: { good: a.b === okIdx } }),
      other: (k, b) => { if (pub[k] !== undefined || !players[k].alive) return; pub[k] = b; players[k].done = true; setCtl(k, { mode: 'opts', pub: true, locked: b }); pushLanes(); }
    });
    // pronostics des robots (pour l'ambiance)
    al.forEach(k => { if (k !== i && players[k].bot && pub[k] === undefined) pub[k] = Math.random() < .5 ? okIdx : pick([0, 1, 2, 3]); });
    const a = ans[i], good = !!a && a.b === okIdx;
    const picks = { 0: [], 1: [], 2: [], 3: [] }, none = [];
    if (a) picks[a.b].push(i); else none.push(i);
    Object.keys(pub).forEach(k => picks[pub[k]].push(+k));
    bc({ t: 'reveal', ok: okIdx, picks, none, act: i, res: {} });
    asked++;
    if (good) bubble(i, '✔ BRAVO');
    else { lives[i]--; wrong[i]++; bubble(i, a ? '✗ RATÉ' : '⏱ TROP LENT'); players[i].ls = '♥'.repeat(lives[i]) + '♡'.repeat(2 - lives[i]); }
    pushLanes();
    await sleep(4200);
    if (lives[i] <= 0) { players[i].turn = false; noCtl(); return i; }
    if (asked >= cap) { const w = al.slice().sort((x, y) => wrong[y] - wrong[x] || Math.random() - .5); noCtl(); return w[0]; }
  }
}

/* ---------- ÉTAPE : RÉFLEXE (5 manches) ---------- */
async function roundReflex(n) {
  await announce(n, 'RÉFLEXE NÉON', 'Attends que l’écran passe au vert.\nTape dès que tu vois GO !\nTrop tôt = pénalité.\nLe plus lent est éliminé !', '⚡');
  const al = aliveIdx(), tot = {}, NM = Math.min(cfg.nq, 8);
  al.forEach(i => { tot[i] = 0; players[i].ls = '0 ms'; });
  for (let m = 1; m <= NM; m++) {
    noCtl(); pushLanes();
    setStage('<div class="rz wait"><div class="big">ATTENDS…</div><div class="sm">Ne touche pas avant le GO !</div></div>', `ÉTAPE ${n} · MANCHE ${m}/${NM}`);
    al.forEach(i => setCtl(i, { mode: 'tap' }));
    const res = {}, tm = []; let go = false, tgo = 0;
    laneH = (i, b, msg) => {
      if (res[i] !== undefined) return;
      if (!go || (msg && msg.early)) { res[i] = 2000; setCtl(i, { mode: 'tap', locked: true, fb: { text: 'FAUX DÉPART !', bad: true } }); bubble(i, 'FAUX DÉPART'); }
      else {
        const el = Math.round((Date.now() - tgo) * TS);
        const ms = msg && Number.isFinite(+msg.ms) ? Math.round(Math.max(60, Math.min(+msg.ms, el + 400))) : el;
        res[i] = ms; setCtl(i, { mode: 'tap', locked: true, fb: { text: ms + ' ms', bad: false } }); bubble(i, ms + ' ms');
      }
      players[i].done = true; pushLanes();
    };
    const wait = rnd(2200, 5200);
    al.forEach(i => { if (players[i].bot) { if (Math.random() < .06) tm.push(setTimeout(() => laneH && laneH(i, 0, null), rnd(600, wait * .8) / TS)); else tm.push(setTimeout(() => laneH && laneH(i, 0, null), (wait + rnd(260, 650)) / TS)); } });
    await sleep(wait);
    go = true; tgo = Date.now();
    setStage('<div class="rz go"><div class="big">GO !</div></div>');
    await new Promise(r => { const iv = setInterval(() => { if (al.every(k => res[k] !== undefined) || (Date.now() - tgo) * TS > 3000) { clearInterval(iv); r(); } }, 40); });
    laneH = null; tm.forEach(clearTimeout);
    al.forEach(i => { if (res[i] === undefined) res[i] = 2500; tot[i] += res[i]; players[i].ls = tot[i] + ' ms'; });
    noCtl();
    const rk = al.slice().sort((a, b) => res[a] - res[b]);
    await sleep(300);
    await recap(rk.map(i => [i, res[i] === 2000 ? 'FAUX DÉPART' : res[i] === 2500 ? 'TROP LENT' : res[i] + ' ms']), 'MANCHE ' + m);
  }
  const rank = al.slice().sort((a, b) => tot[a] - tot[b]);
  await recap(rank.map(i => [i, tot[i] + ' ms']), 'TOTAL');
  return rank[rank.length - 1];
}

/* ---------- boucle de partie ---------- */
const RFN = { cases: roundCases, quiz: roundQuiz, liste: roundListe, blur: roundBlur, reflex: roundReflex };
async function startGame() {
  const gid = ++gameId;
  players = []; CH.forEach((c, k) => { const x = claims[k]; if (x) players.push({ k, pid: x.pid, name: x.name, bot: !!x.bot, alive: true, ls: '', turn: false, done: false, ctl: { mode: 'none' } }); });
  if (players.length < 2) { players = []; return; }
  if (!cfg.themes.size) allThemes().forEach(t => cfg.themes.add(t));
  const hasQ = allQs().some(q => cfg.themes.has(q[0])), hasL = LS.some(l => cfg.themes.has(l.theme)) || [...studioL.values()].some(l => cfg.themes.has(tk(l.theme)));
  const hasP = [...studioP.values()].some(p => cfg.themes.has(tk(p.theme)));
  let enabled = Object.keys(RDEF).filter(r => cfg.rounds.has(r) && (r !== 'quiz' || hasQ));
  if (!enabled.length) enabled = Object.keys(RDEF).filter(r => cfg.rounds.has(r));
  let bag = [], lastR = null;
  const nextRound = () => { if (!bag.length) { bag = shuffle(enabled); if (bag.length > 1 && bag[bag.length - 1] === lastR) bag.reverse(); } lastR = bag.pop(); return RFN[lastR]; };
  explained = new Set(); phase = 'game'; elimOrder = []; roundIdx = 0; V.ov = null; V.stage = ''; V.title = 'C’EST PARTI';
  pushLanes(); syncAll();
  try {
    bc({ t: 'intro', names: players.map(p => p.name) });
    setOv({ k: 'ann', n: 0, title: 'TUBIANA BATTLE', rule: 'Mesdames et messieurs, que le meilleur gagne !', ic: '🥊' });
    const introLen = 110 + players.map(p => p.name).join(', ').length + players.length * 4;
    await sleep(Math.min(40000, 7500 + introLen * 100)); setOv(null);
    while (aliveIdx().length > 1) {
      const n = roundIdx + 1, a = aliveIdx().length;
      players.forEach(p => { p.turn = false; p.done = false; if (p.alive) p.ls = ''; }); noCtl(); pushLanes();
      const rf = nextRound(), loser = await (rf === roundQuiz ? roundQuiz(n, a === 2) : rf(n));
      await eliminate(loser, n); roundIdx++;
    }
    const w = aliveIdx()[0];
    noCtl(); players[w].ls = '👑'; pushLanes();
    const order = [w, ...elimOrder.slice().reverse()].map(i => players[i].name);
    setOv({ k: 'win', id: CH[players[w].k].id, name: players[w].name, order, say: CH[players[w].k].win });
  } catch (e) { if (!(e instanceof Abort)) console.error(e); }
}
function backToLobby() {
  gameId++; laneH = null; players = []; phase = 'lobby';
  V.ov = null; V.stage = ''; V.title = 'SALON'; V.lanes = [];
  syncAll();
}

server.listen(PORT, () => console.log('Tubiana Battle sur le port ' + PORT + (process.env.ADMIN_CODE ? '' : ' (code admin par défaut : jonathan)')));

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
// Banque de photos intégrée (public/pool.bin + public/pool.json) : aucune connexion internet nécessaire
let POOL = [], POOLBIN = null, POOLERR = '';
for (const dir of [PUB, __dirname, path.join(__dirname, 'public')]) { // cherche la banque dans public/ puis à la racine
  try { const j = JSON.parse(fs.readFileSync(path.join(dir, 'pool.json'), 'utf8')), b = fs.readFileSync(path.join(dir, 'pool.bin')); const bad = j.find(x => x[3] + x[4] > b.length); if (bad) throw new Error('pool.bin incomplet (' + b.length + ' octets, trop petit) : renvoie-le sur GitHub'); POOL = j; POOLBIN = b; POOLERR = ''; break; }
  catch (e) { if (!POOLERR || !/ENOENT/.test(String(e.message))) POOLERR = String(e.message).replace(/\/[^ ']*\//g, '') ; }
}
console.log(POOL.length ? 'Banque de photos : ' + POOL.length + ' images' : 'Banque de photos absente : ' + POOLERR);
const POOLIDX = new Map(POOL.map(x => [x[0], x]));
const server = http.createServer((req, res) => {
  let u = decodeURIComponent((req.url || '/').split('?')[0]);
  const mp = u.match(/^\/pool\/(p\d{3})\.jpg$/);
  if (mp) { const e = POOLIDX.get(mp[1]); if (!e || !POOLBIN) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000' }); return res.end(POOLBIN.subarray(e[3], e[3] + e[4])); }
  if (u === '/healthz') { res.writeHead(200); return res.end('ok'); }
  if (u === '/version') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Questions : ' + QS.length + '\nListes 12 coups : ' + LS.length + '\nThèmes : ' + BASE_THEMES.length + '\nQuestions vues (mémorisées) : ' + usedQ.size + '\n'); }
  if (u === '/history') {
    const code = new URLSearchParams((req.url.split('?')[1]) || '').get('code');
    if (code !== ADMIN) { res.writeHead(403); return res.end('Code admin invalide'); }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); return res.end(JSON.stringify({ cloud: ghOn(), h: hist.slice(-60).reverse() }));
  }
  if (u === '/cloudsave' || u === '/cloudload' || u === '/cloudstatus' || u === '/cloudlist') {
    const code = new URLSearchParams((req.url.split('?')[1]) || '').get('code');
    if (code !== ADMIN) { res.writeHead(403); return res.end('Code admin invalide'); }
    const send = o => { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(o)); };
    if (u === '/cloudstatus') return send({ on: ghOn(), last: cloudInfo.last, err: cloudInfo.err });
    if (u === '/cloudlist') return listSnaps().then(send);
    return (u === '/cloudsave' ? cloudSave() : cloudLoad('btn', new URLSearchParams((req.url.split('?')[1]) || '').get('name'))).then(send);
  }
  if (u === '/backup' || u === '/restore') {
    const code = new URLSearchParams((req.url.split('?')[1]) || '').get('code');
    if (code !== ADMIN) { res.writeHead(403); return res.end('Code admin invalide'); }
    if (u === '/backup') {
      const d = { app: 'tubiana-battle', v: 1, t: [...studioT.values()], q: [...studioQ.values()], p: [...studioP.values()], l: [...studioL.values()], cc: [...chCustom.values()], co: chOv, ch: [...chHidden] };
      logH('export-fichier', true, studioQ.size + ' questions, ' + studioL.size + ' listes, ' + studioP.size + ' photos, ' + chCustom.size + ' personnages');
      d.hs = hist;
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
        applyData(d); syncThemes(); saveStudio(); pushLobby(); logH('import-fichier', true, studioQ.size + ' questions, ' + studioL.size + ' listes, ' + studioP.size + ' photos, ' + chCustom.size + ' personnages');
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, q: studioQ.size, l: studioL.size, p: studioP.size, c: chCustom.size }));
      } catch (e) { res.writeHead(400); res.end('Fichier invalide'); }
    });
    return;
  }
  if (u === '/images-test') { // page de contrôle : 12 images tirées comme dans le jeu, avec la bonne réponse
    return landmarkQs(12).then(qs => {
      const e = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      const cells = qs.map(q => '<div style="display:inline-block;width:230px;margin:6px;vertical-align:top;font:14px sans-serif"><img src="/' + e(q.img) + '" style="width:230px;height:160px;object-fit:cover;border-radius:8px"><br><b>' + e(q.txt[q.ci]) + '</b><br><small>' + q.txt.filter((_, i) => i !== q.ci).map(e).join(' · ') + '</small></div>').join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><body style="background:#111;color:#eee;margin:10px"><h3>Banque intégrée : ' + POOL.length + ' photos' + (POOL.length ? '' : ' (ABSENTE : ' + e(POOLERR) + ')') + ' · ' + qs.length + ' tirées au hasard (recharge la page pour en tirer d’autres)</h3>' + cells);
    });
  }
  if (u === '/photos-test') { wikiBadUntil = 0; lmFail.delete('Tour_Eiffel'); return landmarkImg('Tour_Eiffel').then(x => { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Banque intégrée : ' + POOL.length + ' photos' + (POOL.length ? '' : ' (ABSENTE : ' + POOLERR + ')') + '\n' + (x ? 'OK : photos internet disponibles\n' + x : 'ECHEC : ce serveur ne peut pas récupérer de photos sur Wikipédia\nCause : ' + (wikiErr || 'inconnue') + '\nLes navigateurs des joueurs prennent le relais (adresses déjà trouvées : ' + [...lmCache.values()].filter(Boolean).length + ').')); }); }
  const mc = /^\/c\/([a-zA-Z0-9_-]+)\.jpg$/.exec(u);
  if (mc) { const ch = CH.find(x => x.id === mc[1]); if (!ch || !ch.img) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000' }); return res.end(Buffer.from(ch.img.split(',')[1], 'base64')); }
  if (u === '/') u = '/index.html';
  let f = path.join(PUB, path.normalize(u));
  if (!f.startsWith(PUB)) { res.writeHead(403); return res.end(); }
  // dépôt « à plat » : si le dossier public/ est absent, les fichiers peuvent être à la racine
  if (!fs.existsSync(f)) { const bn = path.basename(u); if (bn === 'data.js' || bn === 'robot.js' || /\.(html|jpg|png|mp3)$/i.test(bn)) f = path.join(__dirname, bn); }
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
    try { fs.mkdirSync(DATA_DIR, { recursive: true }); const tmp = DATA_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ t: [...studioT.values()], q: [...studioQ.values()], p: [...studioP.values()], l: [...studioL.values()], cc: [...chCustom.values()], co: chOv, ch: [...chHidden], hs: hist, uq: [...usedQ].slice(-400), ul: [...usedL].slice(-200) })); fs.renameSync(tmp, DATA_FILE); }
    catch (e) { /* hébergeur sans disque : les créations restent dans le navigateur de l'admin */ }
    scheduleCloud();
  }, 400);
}
const normTheme = x => (String(x || '').trim().slice(0, 24).toUpperCase()) || 'MES QUESTIONS';
const BASE_BY_LABEL = {}; for (const id of Object.keys(THEMES)) BASE_BY_LABEL[normTheme(THEMES[id][1])] = id;
const tk = n => BASE_BY_LABEL[n] || 'u:' + n;
const customThemes = () => [...studioT.keys()].filter(n => !BASE_BY_LABEL[n]).map(n => 'u:' + n);
const allThemes = () => BASE_THEMES.concat(customThemes());
const themeInfo = id => { if (!String(id).startsWith('u:')) return THEMES[id] || ['❓', '']; const n = String(id).slice(2), t = studioT.get(n); return [t ? t.emoji : '✨', n]; };
const allQs = () => QS.concat([...studioQ.values()].map(q => [tk(q.theme), q.q, q.opts[q.ok], ...q.opts.filter((_, k) => k !== q.ok), 0]));
const knownThemes = new Set(BASE_THEMES);
function syncThemes() {
  const all = allThemes();
  all.forEach(t => { if (!knownThemes.has(t)) { knownThemes.add(t); cfg.themes.add(t); } });
  [...cfg.themes].forEach(t => { if (!all.includes(t)) cfg.themes.delete(t); });
  [...knownThemes].forEach(t => { if (!all.includes(t)) knownThemes.delete(t); });
  if (!cfg.themes.size) BASE_THEMES.forEach(t => cfg.themes.add(t));
}
let hist = [];
const logH = (k, ok, d) => { hist.push({ t: new Date().toISOString(), k, ok: !!ok, d: String(d || '').slice(0, 120) }); hist = hist.slice(-150); saveStudio(); };
function applyData(d) {
  (d.hs || []).forEach(h => { if (!hist.some(x => x.t === h.t && x.k === h.k)) hist.push(h); }); hist.sort((a, b) => a.t < b.t ? -1 : 1); hist = hist.slice(-150);
  (d.t || []).forEach(t => studioT.set(t.name, t)); (d.q || []).forEach(q => { studioQ.set(q.id, q); if (!studioT.has(q.theme)) studioT.set(q.theme, { name: q.theme, emoji: '✨' }); });
  (d.l || []).forEach(l => { studioL.set(l.id, l); if (!studioT.has(l.theme)) studioT.set(l.theme, { name: l.theme, emoji: '✨' }); });
  (d.p || []).forEach(p => { studioP.set(p.id, p); if (!studioT.has(p.theme)) studioT.set(p.theme, { name: p.theme, emoji: '✨' }); });
  (d.cc || []).forEach(c => chCustom.set(c.id, c)); Object.assign(chOv, d.co || {}); (d.ch || []).forEach(x => chHidden.add(x)); rebuildChars();
}
try { applyData(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) { }

/* ---------- sauvegarde dans le « cloud » (branche backup du dépôt GitHub) ---------- */
const GH_TOKEN = process.env.GITHUB_TOKEN || '', GH_REPO = process.env.GITHUB_REPO || '', GH_API = process.env.GH_API || 'https://api.github.com';
const ghOn = () => !!(GH_TOKEN && GH_REPO);
let cloudInfo = { last: '', err: '' }, cloudTm = null, cloudHash = '';
function ghReq(method, p, body, raw) {
  return new Promise(res => {
    try {
      const u = new URL(GH_API + p), mod = u.protocol === 'https:' ? require('https') : require('http'), pl = body ? JSON.stringify(body) : null;
      const rq = mod.request({ method, hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, headers: { 'User-Agent': 'tubiana-battle', Authorization: 'Bearer ' + GH_TOKEN, Accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json', ...(pl ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(pl) } : {}) }, timeout: 60000 }, r => {
        const ch = []; r.on('data', c => ch.push(c)); r.on('end', () => res({ s: r.statusCode, b: Buffer.concat(ch).toString('utf8') }));
      });
      rq.on('error', e => res({ s: 0, b: String(e.message) })); rq.on('timeout', () => { rq.destroy(); res({ s: 0, b: 'timeout' }); });
      if (pl) rq.write(pl); rq.end();
    } catch (e) { res({ s: 0, b: String(e.message) }); }
  });
}
const ghMsg = r => { let m = ''; try { m = JSON.parse(r.b).message || ''; } catch (e) { } return r.s === 403 || r.s === 401 ? 'GitHub refuse (' + r.s + ') : le jeton n’a pas le droit d’écrire. Sur GitHub, dans le jeton, mets « Contents : Read and write » et choisis bien le dépôt jeux-tubiana.' + (m ? ' [' + m.slice(0, 80) + ']' : '') : '(' + r.s + ') ' + m.slice(0, 80); };
const hashOf = () => { const d = backupData(); delete d.hs; return require('crypto').createHash('md5').update(JSON.stringify(d)).digest('hex'); };
const backupData = () => ({ app: 'tubiana-battle', v: 1, hs: hist, t: [...studioT.values()], q: [...studioQ.values()], p: [...studioP.values()], l: [...studioL.values()], cc: [...chCustom.values()], co: chOv, ch: [...chHidden] });
async function cloudSave(mode) {
  if (!ghOn()) return { ok: false, msg: 'Pas configuré (GITHUB_TOKEN et GITHUB_REPO manquent).' };
  const R = '/repos/' + GH_REPO, txt = JSON.stringify(backupData());
  let r = await ghReq('GET', R + '/git/ref/heads/backup');
  if (r.s === 404) {
    const m = await ghReq('GET', R + '/git/ref/heads/main'); if (m.s !== 200) return { ok: false, msg: 'Dépôt ou jeton invalide (' + m.s + ').' };
    const c = await ghReq('POST', R + '/git/refs', { ref: 'refs/heads/backup', sha: JSON.parse(m.b).object.sha }); if (c.s >= 300) return { ok: false, msg: 'Branche « backup » non créée. ' + ghMsg(c) + ' Astuce : tu peux aussi la créer à la main sur GitHub (bouton des branches, tape « backup », Create branch).' };
  } else if (r.s !== 200) return { ok: false, msg: 'GitHub a refusé (' + r.s + ') : vérifie le jeton.' };
  r = await ghReq('GET', R + '/contents/backup.json?ref=backup'); const sha = r.s === 200 ? JSON.parse(r.b).sha : undefined;
  const w = await ghReq('PUT', R + '/contents/backup.json', { message: 'sauvegarde ' + new Date().toISOString(), content: Buffer.from(txt).toString('base64'), branch: 'backup', ...(sha ? { sha } : {}) });
  if (w.s >= 300) return { ok: false, msg: 'Échec de l’envoi. ' + ghMsg(w) };
  if (mode !== 'auto' || Date.now() - (cloudInfo.snap || 0) > 3600000) { const nm = 'backups/' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.json'; const w2 = await ghReq('PUT', R + '/contents/' + nm, { message: 'copie ' + nm, content: Buffer.from(txt).toString('base64'), branch: 'backup' }); if (w2.s < 300) { cloudInfo.snap = Date.now(); trimSnaps(); } }
  cloudHash = hashOf(); cloudInfo = { last: new Date().toISOString(), err: '', snap: cloudInfo.snap };
  logH(mode === 'auto' ? 'export-cloud-auto' : 'export-cloud', true, studioQ.size + ' questions, ' + studioL.size + ' listes, ' + studioP.size + ' photos, ' + chCustom.size + ' personnages');
  return { ok: true, q: studioQ.size, l: studioL.size, p: studioP.size, c: chCustom.size };
}
async function listSnaps() {
  if (!ghOn()) return { ok: false, msg: 'Pas configuré (GITHUB_TOKEN et GITHUB_REPO manquent).' };
  const r = await ghReq('GET', '/repos/' + GH_REPO + '/contents/backups?ref=backup');
  if (r.s === 404) return { ok: true, list: [] };
  if (r.s !== 200) return { ok: false, msg: ghMsg(r) };
  try { const a = JSON.parse(r.b).filter(x => /^[\w.-]+\.json$/.test(x.name)).sort((x, y) => x.name < y.name ? 1 : -1); return { ok: true, list: a.map(x => ({ name: x.name, sha: x.sha, label: x.name.replace(/\.json$/, '').replace(/^(\d{4})-(\d\d)-(\d\d)T(\d\d)-(\d\d)-(\d\d)$/, '$3/$2/$1 $4:$5:$6 UTC') })) }; } catch (e) { return { ok: false, msg: 'Liste illisible.' }; }
}
async function trimSnaps() { const l = await listSnaps(); if (!l.ok) return; for (const x of l.list.slice(25)) await ghReq('DELETE', '/repos/' + GH_REPO + '/contents/backups/' + x.name, { message: 'nettoyage', sha: x.sha, branch: 'backup' }); }
async function cloudLoad(mode, name) {
  if (!ghOn()) return { ok: false, msg: 'Pas configuré (GITHUB_TOKEN et GITHUB_REPO manquent).' };
  const file = name && /^[\w.-]+\.json$/.test(name) ? 'backups/' + name : 'backup.json';
  const r = await ghReq('GET', '/repos/' + GH_REPO + '/contents/' + file + '?ref=backup', null, true);
  if (r.s === 404) return { ok: false, msg: 'Aucune sauvegarde trouvée.' };
  if (r.s !== 200) return { ok: false, msg: 'GitHub a refusé. ' + ghMsg(r) };
  try { const d = JSON.parse(r.b); if (!d || d.app !== 'tubiana-battle') throw 0; applyData(d); syncThemes(); saveStudio(); pushLobby(); logH(mode === 'boot' ? 'import-cloud-auto' : 'import-cloud', true, studioQ.size + ' questions, ' + studioL.size + ' listes, ' + studioP.size + ' photos, ' + chCustom.size + ' personnages'); return { ok: true, q: studioQ.size, l: studioL.size, p: studioP.size, c: chCustom.size }; }
  catch (e) { return { ok: false, msg: 'Sauvegarde illisible.' }; }
}
function scheduleCloud() {
  if (!ghOn()) return; clearTimeout(cloudTm);
  cloudTm = setTimeout(async () => { if (hashOf() === cloudHash) return; const r = await cloudSave('auto'); if (!r.ok) { cloudInfo.err = r.msg; logH('export-cloud-auto', false, r.msg); } }, 45000);
}
if (ghOn() && !studioQ.size && !studioL.size && !studioP.size && !chCustom.size) setTimeout(() => { cloudLoad('boot').then(r => console.log('Restauration cloud :', r.ok ? 'OK' : r.msg)); }, 1500);
const RDEF = { quiz: 'QUESTIONS ÉCLAIR', liste: 'LES 12 COUPS', blur: 'IMAGE FLOUE', cases: 'IMAGE CACHÉE', reflex: 'RÉFLEXE' };
const cfg = { themes: new Set(BASE_THEMES), rounds: new Set(['quiz', 'liste']), voice: true, nq: 5, level: 0, vm: 50, vv: 100 };
let usedQ = new Set();
try { const d0 = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); usedQ = new Set(d0.uq || []); } catch (e) {}
syncThemes();
let players = [];
const V = { title: 'SALON', stage: '', ov: null, lanes: [] };
let laneH = null, elimOrder = [], roundIdx = 0, gameId = 0;
const conns = new Map(); // ws -> {pid,admin,last}
let hostPid = '', adminHold = false; // chef de partie (un joueur) ; adminHold = le super admin a repris la main
const adminOnline = () => { for (const [ws, c] of conns) if (c.admin && ws.readyState === 1) return true; return false; };
const isMgr = c => !!c && (!!c.admin || (!!c.pid && c.pid === hostPid)); // droits de gestion (hors personnages)
function hostLive() { return !!hostPid && onlinePids().has(hostPid); }
function hostName() { if (!hostPid) return ''; const x = claims.find(x => x && x.pid === hostPid) || players.find(p => p.pid === hostPid); return x ? x.name : 'UN JOUEUR'; }
function roleFor(c) { const live = hostLive(); return { admin: !!c.admin, mgr: isMgr(c), host: live ? hostName() : '', hostMe: !c.admin && !!c.pid && c.pid === hostPid, hold: adminHold && adminOnline() }; }
function pushRole() { for (const [ws, c] of conns) send(ws, { t: 'role', role: roleFor(c) }); }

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
      nq: cfg.nq, level: cfg.level, vm: cfg.vm, vv: cfg.vv, gen: !!GKEY,
      rounds: Object.keys(RDEF).map(id => ({ id, l: RDEF[id], on: cfg.rounds.has(id) })).concat([{ id: 'voice', l: '🎙 CHAT VOCAL', on: cfg.voice }]) },
    online: on.size, chosen: claims.filter(x => x && !x.bot).length, total: claims.filter(Boolean).length,
    role: roleFor(c)
  };
}
function pushLobby() { if (phase !== 'lobby') return; for (const [ws, c] of conns) send(ws, lobbyFor(c)); }
function youIndex(pid) {
  return phase === 'lobby' ? claims.findIndex(x => x && x.pid === pid) : players.findIndex(p => p.pid === pid);
}
function syncTo(ws) {
  const c = conns.get(ws); if (!c) return;
  const you = youIndex(c.pid);
  send(ws, { t: 'hi', voice: cfg.voice, chars: CH.map(charPub), admin: c.admin, role: roleFor(c), you, phase, mk: phase === 'lobby' ? you : (you >= 0 ? players[you].k : -1) });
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
      syncTo(ws); pushLobby(); pushRole(); clientWarm(); return;
    }
    if (!c) return;
    switch (m.t) {
      case 'pick': {
        if (phase !== 'lobby') return;
        const k = m.k | 0; if (k < 0 || k >= CH.length) return;
        const cur = claims.findIndex(x => x && x.pid === c.pid);
        if (claims[k] && claims[k].pid !== c.pid) return; // déjà pris
        if (cur >= 0 && cur !== k) { claims[k] = { pid: c.pid, name: claims[cur].name === CH[cur].nick ? CH[k].nick : claims[cur].name }; claims[cur] = null; }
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
        if (phase !== 'lobby' || !isMgr(c)) return;
        const k = m.k | 0; if (k < 0 || k >= CH.length) return;
        if (!claims[k]) claims[k] = { pid: 'bot' + k, name: CH[k].nick, bot: true };
        else if (claims[k].bot) claims[k] = null;
        pushLobby(); break;
      }
      case 'release': { // admin / chef : libère le portrait d'un joueur (absent ou non)
        if (phase !== 'lobby' || !isMgr(c)) return;
        const k = m.k | 0, x = claims[k]; if (!x || x.bot || x.pid === c.pid) return;
        claims[k] = null; pushLobby(); break;
      }
      case 'freeoff': { // admin / chef : libère tous les portraits des joueurs déconnectés
        if (phase !== 'lobby' || !isMgr(c)) return;
        const on = onlinePids(); claims.forEach((x, k) => { if (x && !x.bot && !on.has(x.pid)) claims[k] = null; });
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
      case 'vol': {
        if (!isMgr(c)) return;
        cfg.vm = Math.max(0, Math.min(100, m.m | 0)); cfg.vv = Math.max(0, Math.min(200, m.v | 0));
        bc({ t: 'vol', m: cfg.vm, v: cfg.vv }); break;
      }
      case 'gen': {
        if (!c.pid) return;
        const reply = o => send(ws, Object.assign({ t: 'genres' }, o));
        if (!GKEY) return reply({ ok: false, msg: 'Génération non activée : la clé GEMINI_API_KEY est absente sur Render.' });
        const theme = normTheme(m.theme), n = Math.max(1, Math.min(20, m.n | 0 || 10)), level = Math.max(1, Math.min(3, m.level | 0 || 2));
        if (!String(m.theme || '').trim()) return reply({ ok: false, msg: 'Écris un titre de thème.' });
        const now = Date.now(), mine = (genLog.get(c.pid) || []).filter(x => now - x < 600000); genGlobal = genGlobal.filter(x => now - x < 3600000);
        if (mine.length >= 6) return reply({ ok: false, msg: 'Doucement : 6 générations par 10 minutes maximum.' });
        if (genGlobal.length >= 40) return reply({ ok: false, msg: 'Trop de générations cette heure, réessaie plus tard.' });
        if (c.genBusy) return reply({ ok: false, msg: 'Une génération est déjà en cours.' });
        if (ownerCount(c.pid) >= 150) return reply({ ok: false, msg: 'Limite atteinte (150 créations).' });
        if (!studioT.has(theme) && studioT.size >= 40) return reply({ ok: false, msg: 'Trop de thèmes (40 maximum).' });
        c.genBusy = true; mine.push(now); genLog.set(c.pid, mine); genGlobal.push(now);
        genQuestions(String(m.theme).trim().slice(0, 60), n, level).then(r => {
          c.genBusy = false;
          if (!r.ok) return reply({ ok: false, msg: r.msg });
          const have = new Set([...studioQ.values()].map(x => normT(x.q))); let added = 0;
          for (const it of r.items) {
            if (ownerCount(c.pid) >= 150 || studioQ.size >= 400) break;
            const q = String(it && it.q || '').trim().slice(0, 160), good = String(it && it.good || '').trim().slice(0, 60), bad = (Array.isArray(it && it.bad) ? it.bad : []).map(x => String(x || '').trim().slice(0, 60)).filter(Boolean).slice(0, 3);
            const all = [good, ...bad]; if (!q || !good || bad.length !== 3 || new Set(all.map(normT)).size !== 4 || have.has(normT(q))) continue;
            const o = shuffle(all.map((t, k) => ({ t, ok: k === 0 }))), id = 'g' + Math.random().toString(36).slice(2, 10);
            if (!studioT.has(theme)) studioT.set(theme, { name: theme, emoji: '✨', owner: c.pid });
            studioQ.set(id, { id, theme, q, opts: o.map(x => x.t), ok: o.findIndex(x => x.ok), owner: c.pid }); have.add(normT(q)); added++;
          }
          syncThemes(); saveStudio(); pushLobby();
          reply(added ? { ok: true, n: added, theme } : { ok: false, msg: 'Aucune question valable reçue, réessaie.' });
        }).catch(() => { c.genBusy = false; reply({ ok: false, msg: 'Erreur pendant la génération.' }); });
        break;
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
        if (phase !== 'lobby' || !isMgr(c)) return;
        if (m.nq !== undefined) { cfg.nq = Math.max(1, Math.min(15, m.nq | 0 || 5)); }
        else if (m.level !== undefined) { cfg.level = Math.max(0, Math.min(4, m.level | 0)); pushLobby(); }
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
      case 'start': if (isMgr(c) && phase === 'lobby' && claims.filter(Boolean).length >= 2) startGame(); break;
      case 'reset': if (isMgr(c)) backToLobby(); break;
      case 'host': { // un joueur se déclare chef de partie (le premier qui coche)
        if (!c.pid || c.admin) return;
        if (m.on) { if (phase === 'lobby' && !(adminHold && adminOnline()) && (!hostPid || hostPid === c.pid || !hostLive())) hostPid = c.pid; }
        else if (hostPid === c.pid) hostPid = '';
        pushLobby(); pushRole(); break;
      }
      case 'take': if (c.admin) { hostPid = ''; adminHold = true; pushLobby(); pushRole(); } break; // le super admin reprend la main : le chef perd ses droits
      case 'free': if (c.admin) { adminHold = false; pushLobby(); pushRole(); } break; // le super admin rend la main : un joueur peut redevenir chef
      case 'lmres': {
        const rq = lmReq.get(m.id | 0); if (!rq || !rq.from.has(ws)) return;
        const ok = rq.from.get(ws);
        (Array.isArray(m.r) ? m.r : []).slice(0, 30).forEach(p => { if (Array.isArray(p) && ok.has(String(p[0])) && okWikiUrl(String(p[1] || ''))) lmCache.set(String(p[0]), String(p[1])); });
        rq.from.delete(ws); if (!rq.from.size) rq.done(); break;
      }
      case 'guess': { if (!guessH) return; const i = players.findIndex(p => p.pid === c.pid); if (i < 0 || !players[i].alive) return; guessH(i, { text: String(m.text || '').slice(0, 60), voice: !!m.voice }); break; }
      case 'judge': if (isMgr(c) && judgeH) judgeH(!!m.ok); break;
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
  ws.on('close', () => { conns.delete(ws); if (adminHold && !adminOnline()) adminHold = false; pushLobby(); pushRole(); if (phase !== 'lobby') pushLanes(); });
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
  const dur = Math.min(8000, Math.max(4200, 1800 + String(rule).length * 52));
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
const LANDM0 = [['Tour_Eiffel','Tour Eiffel'],['Arc_de_triomphe_de_l\'Étoile','Arc de triomphe'],['Cathédrale_Notre-Dame_de_Paris','Notre-Dame de Paris'],['Château_de_Versailles','Château de Versailles'],['Mont-Saint-Michel','Mont-Saint-Michel'],['Colisée','Colisée de Rome'],['Tour_de_Pise','Tour de Pise'],['Sagrada_Família','Sagrada Família'],['Big_Ben','Big Ben'],['Tower_Bridge','Tower Bridge'],['Statue_de_la_Liberté','Statue de la Liberté'],['Empire_State_Building','Empire State Building'],['Golden_Gate_Bridge','Golden Gate Bridge'],['Burj_Khalifa','Burj Khalifa'],['Opéra_de_Sydney','Opéra de Sydney'],['Taj_Mahal','Taj Mahal'],['Grande_Muraille_de_Chine','Grande Muraille de Chine'],['Machu_Picchu','Machu Picchu'],['Christ_Rédempteur_(Rio_de_Janeiro)','Christ Rédempteur'],['Parthénon','Parthénon'],['Porte_de_Brandebourg','Porte de Brandebourg'],['Atomium','Atomium'],['Pyramide_du_Louvre','Pyramide du Louvre'],['Basilique_du_Sacré-Cœur_de_Paris','Sacré-Cœur'],['Pont_du_Gard','Pont du Gard'],['Palais_des_papes_d\'Avignon','Palais des papes'],['Pyramide_de_Khéops','Pyramide de Khéops'],['Cathédrale_Saint-Basile-le-Bienheureux','Basilique Saint-Basile'],['Château_de_Chambord','Château de Chambord'],['Cité_de_Carcassonne','Cité de Carcassonne'],['Viaduc_de_Millau','Viaduc de Millau'],['Château_de_Neuschwanstein','Château de Neuschwanstein']];
const LANDM = LANDM0.map(x => [x[0], x[1], 'mon']).concat([["Alhambra", "Alhambra de Grenade", "mon"], ["Acropole_d'Athènes", "Acropole d'Athènes", "mon"], ["Palais_de_Buckingham", "Palais de Buckingham", "mon"], ["Cité_interdite", "Cité interdite", "mon"], ["Pétra", "Pétra", "mon"], ["Angkor_Vat", "Angkor Vat", "mon"], ["Chichén_Itzá", "Chichén Itzá", "mon"], ["Stonehenge", "Stonehenge", "mon"], ["Sphinx_de_Gizeh", "Sphinx de Gizeh", "mon"], ["Fontaine_de_Trevi", "Fontaine de Trevi", "mon"], ["Basilique_Saint-Pierre_de_Rome", "Basilique Saint-Pierre", "mon"], ["Château_de_Chenonceau", "Château de Chenonceau", "mon"], ["Opéra_Garnier", "Opéra Garnier", "mon"], ["Grande_Arche_de_la_Défense", "Grande Arche de la Défense", "mon"], ["Tour_Montparnasse", "Tour Montparnasse", "mon"], ["Centre_Pompidou", "Centre Pompidou", "mon"], ["Pont_Neuf", "Pont Neuf", "mon"], ["Pont_de_Normandie", "Pont de Normandie", "mon"], ["Mur_des_Lamentations", "Mur des Lamentations", "mon"], ["Dôme_du_Rocher", "Dôme du Rocher", "mon"], ["Mosquée_bleue_d'Istanbul", "Mosquée bleue", "mon"], ["Sainte-Sophie", "Sainte-Sophie", "mon"], ["Musée_du_Louvre", "Musée du Louvre", "mon"], ["Moulin_Rouge", "Moulin Rouge", "mon"], ["Phare_d'Alexandrie", "Phare d'Alexandrie", "mon"], ["Tour_CN", "Tour CN de Toronto", "mon"], ["Space_Needle", "Space Needle", "mon"], ["Mont_Rushmore", "Mont Rushmore", "mon"], ["Petronas_Towers", "Tours Petronas", "mon"], ["Marina_Bay_Sands", "Marina Bay Sands", "mon"], ["Temple_d'Or_d'Amritsar", "Temple d'Or", "mon"], ["Kinkaku-ji", "Pavillon d'Or de Kyoto", "mon"], ["Palais_du_Potala", "Palais du Potala", "mon"], ["Cathédrale_de_Cologne", "Cathédrale de Cologne", "mon"], ["Duomo_de_Florence", "Duomo de Florence", "mon"], ["Cathédrale_Saint-Étienne_de_Vienne", "Cathédrale de Vienne", "mon"], ["Pont_Charles", "Pont Charles", "mon"], ["Manneken-Pis", "Manneken-Pis", "mon"], ["Petite_Sirène_(Copenhague)", "Petite Sirène", "mon"], ["Kronborg", "Château d'Hamlet", "mon"], ["Château_de_Fontainebleau", "Château de Fontainebleau", "mon"], ["Château_de_Chantilly", "Château de Chantilly", "mon"], ["Hôtel_des_Invalides", "Hôtel des Invalides", "mon"], ["Panthéon_de_Paris", "Panthéon de Paris", "mon"], ["Place_Stanislas", "Place Stanislas", "mon"], ["Palais_Idéal_du_facteur_Cheval", "Palais idéal du facteur Cheval", "mon"], ["Basilique_Notre-Dame_de_Fourvière", "Basilique de Fourvière", "mon"], ["Cathédrale_Notre-Dame_de_Reims", "Cathédrale de Reims", "mon"], ["Cathédrale_Notre-Dame_de_Strasbourg", "Cathédrale de Strasbourg", "mon"], ["Abbaye_de_Cluny", "Abbaye de Cluny", "mon"], ["Pont_d'Avignon", "Pont d'Avignon", "mon"], ["Arènes_de_Nîmes", "Arènes de Nîmes", "mon"], ["Phare_de_Cordouan", "Phare de Cordouan", "mon"], ["Stade_de_France", "Stade de France", "mon"], ["Camp_Nou", "Camp Nou", "mon"], ["Stade_Roland-Garros", "Roland-Garros", "mon"], ["Colosse_de_Rhodes", "Colosse de Rhodes", "mon"], ["Burj_Al_Arab", "Burj Al Arab", "mon"], ["Sky_Tower", "Sky Tower d'Auckland", "mon"], ["Lion", "Lion", "ani"], ["Tigre", "Tigre", "ani"], ["Éléphant", "Éléphant", "ani"], ["Girafe", "Girafe", "ani"], ["Zèbre", "Zèbre", "ani"], ["Panda_géant", "Panda géant", "ani"], ["Koala", "Koala", "ani"], ["Kangourou", "Kangourou", "ani"], ["Dauphin", "Dauphin", "ani"], ["Requin_blanc", "Requin blanc", "ani"], ["Baleine_à_bosse", "Baleine à bosse", "ani"], ["Manchot_empereur", "Manchot empereur", "ani"], ["Ours_polaire", "Ours polaire", "ani"], ["Loup_gris", "Loup", "ani"], ["Renard_roux", "Renard roux", "ani"], ["Hérisson", "Hérisson", "ani"], ["Écureuil_roux", "Écureuil", "ani"], ["Aigle_royal", "Aigle royal", "ani"], ["Chouette_hulotte", "Chouette hulotte", "ani"], ["Flamant_rose", "Flamant rose", "ani"], ["Paon_bleu", "Paon", "ani"], ["Ara_macao", "Perroquet ara", "ani"], ["Toucan_toco", "Toucan", "ani"], ["Crocodile_du_Nil", "Crocodile", "ani"], ["Caméléon_commun", "Caméléon", "ani"], ["Papillon_monarque", "Papillon monarque", "ani"], ["Coccinelle", "Coccinelle", "ani"], ["Abeille", "Abeille", "ani"], ["Cheval", "Cheval", "ani"], ["Vache", "Vache", "ani"], ["Hippopotame", "Hippopotame", "ani"], ["Rhinocéros_blanc", "Rhinocéros", "ani"], ["Gorille", "Gorille", "ani"], ["Chimpanzé", "Chimpanzé", "ani"], ["Orang-outan", "Orang-outan", "ani"], ["Maki_catta", "Lémurien", "ani"], ["Paresseux", "Paresseux", "ani"], ["Guépard", "Guépard", "ani"], ["Léopard", "Léopard", "ani"], ["Jaguar", "Jaguar", "ani"], ["Panthère_noire", "Panthère noire", "ani"], ["Lynx_boréal", "Lynx", "ani"], ["Loutre_de_mer", "Loutre", "ani"], ["Castor", "Castor", "ani"], ["Ours_brun", "Ours brun", "ani"], ["Cerf_élaphe", "Cerf", "ani"], ["Sanglier", "Sanglier", "ani"], ["Chamois", "Chamois", "ani"], ["Bouquetin_des_Alpes", "Bouquetin", "ani"], ["Dromadaire", "Dromadaire", "ani"], ["Lama", "Lama", "ani"], ["Alpaga", "Alpaga", "ani"], ["Raton_laveur", "Raton laveur", "ani"], ["Suricate", "Suricate", "ani"], ["Fennec", "Fennec", "ani"], ["Hyène_tachetée", "Hyène", "ani"], ["Phacochère", "Phacochère", "ani"], ["Gnou", "Gnou", "ani"], ["Buffle_d'Afrique", "Buffle", "ani"], ["Bison_d'Amérique", "Bison", "ani"], ["Yak", "Yak", "ani"], ["Tortue_verte", "Tortue marine", "ani"], ["Iguane_vert", "Iguane", "ani"], ["Serpent", "Serpent", "ani"], ["Grenouille_rousse", "Grenouille", "ani"], ["Salamandre_tachetée", "Salamandre", "ani"], ["Pieuvre", "Pieuvre", "ani"], ["Méduse", "Méduse", "ani"], ["Hippocampe", "Hippocampe", "ani"], ["Poisson-clown", "Poisson-clown", "ani"], ["Raie_manta", "Raie manta", "ani"], ["Homard_européen", "Homard", "ani"], ["Crabe", "Crabe", "ani"], ["Étoile_de_mer", "Étoile de mer", "ani"], ["Escargot", "Escargot", "ani"], ["Fourmi", "Fourmi", "ani"], ["Libellule", "Libellule", "ani"], ["Scarabée", "Scarabée", "ani"], ["Cigogne_blanche", "Cigogne", "ani"], ["Cygne_tuberculé", "Cygne", "ani"], ["Canard_colvert", "Canard", "ani"], ["Pélican", "Pélican", "ani"], ["Perroquet_gris_du_Gabon", "Perroquet gris", "ani"], ["Colibri", "Colibri", "ani"], ["Autruche_d'Afrique", "Autruche", "ani"], ["Coq_domestique", "Coq", "ani"], ["Pigeon_biset", "Pigeon", "ani"], ["Moineau_domestique", "Moineau", "ani"], ["Hibou_grand-duc", "Grand-duc", "ani"], ["Faucon_pèlerin", "Faucon", "ani"], ["Pizza", "Pizza", "fru"], ["Croissant", "Croissant", "fru"], ["Baguette_de_pain", "Baguette", "fru"], ["Hamburger", "Hamburger", "fru"], ["Sushi", "Sushi", "fru"], ["Crêpe", "Crêpe", "fru"], ["Fondue_savoyarde", "Fondue savoyarde", "fru"], ["Raclette", "Raclette", "fru"], ["Couscous", "Couscous", "fru"], ["Paella", "Paella", "fru"], ["Spaghetti", "Spaghetti", "fru"], ["Lasagnes", "Lasagnes", "fru"], ["Tarte_Tatin", "Tarte Tatin", "fru"], ["Macaron", "Macaron", "fru"], ["Banane", "Banane", "fru"], ["Pomme", "Pomme", "fru"], ["Fraise", "Fraise", "fru"], ["Ananas", "Ananas", "fru"], ["Pastèque", "Pastèque", "fru"], ["Raisin", "Raisin", "fru"], ["Citron", "Citron", "fru"], ["Cerise", "Cerise", "fru"], ["Kiwi", "Kiwi", "fru"], ["Mangue", "Mangue", "fru"], ["Avocat_(fruit)", "Avocat", "fru"], ["Tomate", "Tomate", "fru"], ["Carotte", "Carotte", "fru"], ["Brocoli", "Brocoli", "fru"], ["Champignon_de_Paris", "Champignon", "fru"], ["Maïs", "Maïs", "fru"], ["Oignon", "Oignon", "fru"], ["Ail", "Ail", "fru"], ["Piment", "Piment", "fru"], ["Chocolat", "Chocolat", "fru"], ["Pop-corn", "Pop-corn", "fru"], ["Camembert", "Camembert", "fru"], ["Pain_au_chocolat", "Pain au chocolat", "fru"], ["Gaufre", "Gaufre", "fru"], ["Churros", "Churros", "fru"], ["Kebab", "Kebab", "fru"], ["Tacos", "Tacos", "fru"], ["Hot-dog", "Hot-dog", "fru"], ["Pancake", "Pancake", "fru"], ["Donut", "Donut", "fru"], ["Cupcake", "Cupcake", "fru"], ["Tiramisu", "Tiramisu", "fru"], ["Crème_brûlée", "Crème brûlée", "fru"], ["Cassoulet", "Cassoulet", "fru"], ["Bouillabaisse", "Bouillabaisse", "fru"], ["Choucroute", "Choucroute", "fru"], ["Quiche_lorraine", "Quiche lorraine", "fru"], ["Ratatouille", "Ratatouille", "fru"], ["Poutine", "Poutine", "fru"], ["Falafel", "Falafel", "fru"], ["Houmous", "Houmous", "fru"], ["Pad_thaï", "Pad thaï", "fru"], ["Ramen", "Ramen", "fru"], ["Raviolis", "Raviolis", "fru"], ["Risotto", "Risotto", "fru"], ["Pomme_de_terre", "Pomme de terre", "fru"], ["Noix_de_coco", "Noix de coco", "fru"], ["Artichaut", "Artichaut", "fru"], ["Aubergine", "Aubergine", "fru"], ["Poivron", "Poivron", "fru"], ["Citrouille", "Citrouille", "fru"], ["Tramway", "Tramway", "veh"], ["TGV", "TGV", "veh"], ["Montgolfière", "Montgolfière", "veh"], ["Hélicoptère", "Hélicoptère", "veh"], ["Sous-marin", "Sous-marin", "veh"], ["Voilier", "Voilier", "veh"], ["Bicyclette", "Vélo", "veh"], ["Locomotive_à_vapeur", "Locomotive à vapeur", "veh"], ["Airbus_A380", "Airbus A380", "veh"], ["Boeing_747", "Boeing 747", "veh"], ["Concorde", "Concorde", "veh"], ["Ariane_5", "Fusée Ariane", "veh"], ["Station_spatiale_internationale", "Station spatiale", "veh"], ["Télescope_spatial_Hubble", "Télescope Hubble", "veh"], ["Citroën_2CV", "2CV", "veh"], ["Volkswagen_Coccinelle", "Coccinelle Volkswagen", "veh"], ["Motocyclette", "Moto", "veh"], ["Tracteur", "Tracteur", "veh"], ["Bulldozer", "Bulldozer", "veh"], ["Camion", "Camion", "veh"], ["RMS_Titanic", "Titanic", "veh"], ["Paquebot", "Paquebot", "veh"], ["Kayak", "Kayak", "veh"], ["Gondole_(bateau)", "Gondole", "veh"], ["Ambulance", "Ambulance", "veh"], ["Camion_de_pompiers", "Camion de pompiers", "veh"], ["Trottinette", "Trottinette", "veh"], ["Planche_à_roulettes", "Skateboard", "veh"], ["Fusée_Saturn_V", "Fusée Saturn V", "veh"], ["Navette_spatiale_américaine", "Navette spatiale", "veh"], ["Métro_de_Paris", "Métro de Paris", "veh"], ["Téléphérique", "Téléphérique", "veh"], ["Funiculaire", "Funiculaire", "veh"], ["Char_à_voile", "Char à voile", "veh"], ["Deltaplane", "Deltaplane", "veh"], ["Parachute", "Parachute", "veh"], ["Scooter", "Scooter", "veh"], ["Taxi", "Taxi", "veh"], ["Autobus", "Bus", "veh"], ["Monocycle", "Monocycle", "veh"], ["Guitare", "Guitare", "ins"], ["Piano", "Piano", "ins"], ["Violon", "Violon", "ins"], ["Violoncelle", "Violoncelle", "ins"], ["Trompette", "Trompette", "ins"], ["Saxophone", "Saxophone", "ins"], ["Flûte_traversière", "Flûte traversière", "ins"], ["Harpe", "Harpe", "ins"], ["Accordéon", "Accordéon", "ins"], ["Batterie_(musique)", "Batterie", "ins"], ["Clarinette", "Clarinette", "ins"], ["Harmonica", "Harmonica", "ins"], ["Banjo", "Banjo", "ins"], ["Orgue", "Orgue", "ins"], ["Xylophone", "Xylophone", "ins"], ["Cornemuse", "Cornemuse", "ins"], ["Ukulélé", "Ukulélé", "ins"], ["Trombone", "Trombone", "ins"], ["Tuba", "Tuba", "ins"], ["Contrebasse", "Contrebasse", "ins"], ["Mandoline", "Mandoline", "ins"], ["Sitar", "Sitar", "ins"], ["Djembé", "Djembé", "ins"], ["Maracas", "Maracas", "ins"], ["Cor_d'harmonie", "Cor", "ins"], ["Hautbois", "Hautbois", "ins"], ["Tambourin", "Tambourin", "ins"], ["Guitare_électrique", "Guitare électrique", "ins"], ["Synthétiseur", "Synthétiseur", "ins"], ["Cymbale", "Cymbale", "ins"], ["Mont_Everest", "Everest", "nat"], ["Mont_Blanc", "Mont Blanc", "nat"], ["Grand_Canyon", "Grand Canyon", "nat"], ["Chutes_du_Niagara", "Chutes du Niagara", "nat"], ["Chutes_Victoria", "Chutes Victoria", "nat"], ["Uluru", "Uluru", "nat"], ["Etna", "Etna", "nat"], ["Vésuve", "Vésuve", "nat"], ["Mont_Fuji", "Mont Fuji", "nat"], ["Sahara", "Désert du Sahara", "nat"], ["Grande_Barrière_de_corail", "Grande Barrière de corail", "nat"], ["Baie_d'Hạ_Long", "Baie d'Ha Long", "nat"], ["Old_Faithful", "Geyser Old Faithful", "nat"], ["Aurore_polaire", "Aurore polaire", "nat"], ["Cappadoce", "Cappadoce", "nat"], ["Pamukkale", "Pamukkale", "nat"], ["Météores", "Météores", "nat"], ["Falaises_d'Étretat", "Falaises d'Étretat", "nat"], ["Dune_du_Pilat", "Dune du Pilat", "nat"], ["Gorges_du_Verdon", "Gorges du Verdon", "nat"], ["Calanques_de_Marseille", "Calanques", "nat"], ["Mer_de_Glace", "Mer de Glace", "nat"], ["Lac_d'Annecy", "Lac d'Annecy", "nat"], ["Cirque_de_Gavarnie", "Cirque de Gavarnie", "nat"], ["Puy_de_Dôme", "Puy de Dôme", "nat"], ["Camargue", "Camargue", "nat"], ["Île_de_Pâques", "Île de Pâques", "nat"], ["Cervin", "Cervin", "nat"], ["Kilimandjaro", "Kilimandjaro", "nat"], ["Lac_Baïkal", "Lac Baïkal", "nat"], ["Fjord_de_Geiranger", "Fjord de Geiranger", "nat"], ["Geirangerfjord", "Fjord norvégien", "nat"], ["Cratère_du_Ngorongoro", "Ngorongoro", "nat"], ["Pic_du_Midi_de_Bigorre", "Pic du Midi", "nat"], ["Forêt_amazonienne", "Forêt amazonienne", "nat"], ["Salar_d'Uyuni", "Salar d'Uyuni", "nat"], ["Lac_Tahoe", "Lac Tahoe", "nat"], ["Plage_de_Copacabana", "Copacabana", "nat"], ["Atoll", "Atoll", "nat"], ["Iceberg", "Iceberg", "nat"], ["Drapeau_de_la_France", "France", "dra"], ["Drapeau_de_l'Italie", "Italie", "dra"], ["Drapeau_de_l'Allemagne", "Allemagne", "dra"], ["Drapeau_de_l'Espagne", "Espagne", "dra"], ["Drapeau_du_Portugal", "Portugal", "dra"], ["Drapeau_de_la_Belgique", "Belgique", "dra"], ["Drapeau_des_Pays-Bas", "Pays-Bas", "dra"], ["Drapeau_de_la_Suisse", "Suisse", "dra"], ["Drapeau_du_Royaume-Uni", "Royaume-Uni", "dra"], ["Drapeau_de_l'Irlande", "Irlande", "dra"], ["Drapeau_de_la_Suède", "Suède", "dra"], ["Drapeau_de_la_Norvège", "Norvège", "dra"], ["Drapeau_du_Danemark", "Danemark", "dra"], ["Drapeau_de_la_Finlande", "Finlande", "dra"], ["Drapeau_de_la_Grèce", "Grèce", "dra"], ["Drapeau_de_la_Pologne", "Pologne", "dra"], ["Drapeau_de_la_Russie", "Russie", "dra"], ["Drapeau_de_l'Ukraine", "Ukraine", "dra"], ["Drapeau_de_la_Turquie", "Turquie", "dra"], ["Drapeau_du_Maroc", "Maroc", "dra"], ["Drapeau_de_l'Algérie", "Algérie", "dra"], ["Drapeau_de_la_Tunisie", "Tunisie", "dra"], ["Drapeau_de_l'Égypte", "Égypte", "dra"], ["Drapeau_d'Israël", "Israël", "dra"], ["Drapeau_du_Liban", "Liban", "dra"], ["Drapeau_du_Japon", "Japon", "dra"], ["Drapeau_de_la_Chine", "Chine", "dra"], ["Drapeau_de_la_Corée_du_Sud", "Corée du Sud", "dra"], ["Drapeau_de_l'Inde", "Inde", "dra"], ["Drapeau_du_Brésil", "Brésil", "dra"], ["Drapeau_de_l'Argentine", "Argentine", "dra"], ["Drapeau_du_Mexique", "Mexique", "dra"], ["Drapeau_du_Canada", "Canada", "dra"], ["Drapeau_des_États-Unis", "États-Unis", "dra"], ["Drapeau_de_l'Australie", "Australie", "dra"], ["Drapeau_de_l'Afrique_du_Sud", "Afrique du Sud", "dra"], ["Drapeau_du_Sénégal", "Sénégal", "dra"], ["Drapeau_de_la_Côte_d'Ivoire", "Côte d'Ivoire", "dra"], ["Drapeau_du_Cameroun", "Cameroun", "dra"], ["Drapeau_de_la_Colombie", "Colombie", "dra"], ["Drapeau_de_Cuba", "Cuba", "dra"]]);
LANDM.push(...([["Game_Boy", "Game Boy", "r90"], ["Tamagotchi", "Tamagotchi", "r90"], ["Nokia_3310", "Nokia 3310", "r90"], ["PlayStation_(console)", "PlayStation", "r90"], ["Super_Nintendo", "Super Nintendo", "r90"], ["Nintendo_64", "Nintendo 64", "r90"], ["Discman", "Discman", "r90"], ["IMac_G3", "iMac", "r90"], ["Furby", "Furby", "r90"], ["Mega_Drive", "Sega Mega Drive", "r90"], ["Dreamcast", "Dreamcast", "r90"], ["Game_Gear", "Game Gear", "r90"], ["Video_Home_System", "Cassette VHS", "r90"], ["Disque_compact", "CD", "r90"], ["Patin_à_roulettes_en_ligne", "Rollers en ligne", "r90"], ["Windows_95", "Windows 95", "r90"], ["Tetris", "Tetris", "r90"], ["Appareil_photographique_jetable", "Appareil photo jetable", "r90"], ["Minitel", "Minitel", "r90"], ["Bipeur", "Bipeur", "r90"], ["Magnétoscope", "Magnétoscope", "r90"], ["Game_Boy_Color", "Game Boy Color", "r90"], ["Yo-yo", "Yo-yo", "r90"], ["Beyblade", "Beyblade", "r90"], ["Walkman", "Walkman", "r80"], ["Rubik's_Cube", "Rubik's Cube", "r80"], ["Atari_2600", "Atari 2600", "r80"], ["Commodore_64", "Commodore 64", "r80"], ["Game_%26_Watch", "Game & Watch", "r80"], ["Minitel", "Minitel", "r80"], ["Magnétoscope", "Magnétoscope", "r80"], ["Cassette_audio", "Cassette audio", "r80"], ["Nintendo_Entertainment_System", "Nintendo NES", "r80"], ["Amstrad_CPC", "Amstrad CPC", "r80"], ["ZX_Spectrum", "ZX Spectrum", "r80"], ["Pac-Man", "Pac-Man", "r80"], ["Space_Invaders", "Space Invaders", "r80"], ["Radiocassette", "Radiocassette", "r80"], ["Caméscope", "Caméscope", "r80"], ["DeLorean_DMC-12", "DeLorean", "r80"], ["Concorde_(avion)", "Concorde", "r80"], ["Renault_5", "Renault 5", "r80"], ["Disque_compact", "CD", "r80"], ["Citroën_2_CV", "2 CV", "r80"], ["Disque_vinyle", "Disque vinyle", "r70"], ["Platine_vinyle", "Platine vinyle", "r70"], ["Lampe_à_lave", "Lampe à lave", "r70"], ["Citroën_DS", "Citroën DS", "r70"], ["Citroën_2_CV", "2 CV", "r70"], ["Volkswagen_Combi", "Combi Volkswagen", "r70"], ["Concorde_(avion)", "Concorde", "r70"], ["Pong", "Pong", "r70"], ["Cassette_audio", "Cassette audio", "r70"], ["Magnétophone", "Magnétophone", "r70"], ["Synthétiseur", "Synthétiseur", "r70"], ["Guitare_électrique", "Guitare électrique", "r70"], ["Boule_à_facettes", "Boule à facettes", "r70"], ["Mini_(automobile)", "Mini", "r70"], ["Fiat_500", "Fiat 500", "r70"], ["Renault_4", "Renault 4L", "r70"], ["Peugeot_504", "Peugeot 504", "r70"], ["Rubik's_Cube", "Rubik's Cube", "r70"], ["Skateboard", "Skateboard", "r70"], ["Radiocassette", "Radiocassette", "r70"], ["Palais_des_festivals_et_des_congrès_de_Cannes", "Palais des festivals de Cannes", "cin"], ["Hollywood_Sign", "Panneau Hollywood", "cin"], ["Oscars_du_cinéma", "Oscars", "cin"], ["Claquette_(cinéma)", "Clap de cinéma", "cin"], ["Caméra_de_cinéma", "Caméra de cinéma", "cin"], ["Projecteur_de_cinéma", "Projecteur de cinéma", "cin"], ["Pop-corn", "Pop-corn", "cin"], ["TCL_Chinese_Theatre", "Chinese Theatre", "cin"], ["Studios_Universal", "Universal Studios", "cin"], ["Grand_Rex", "Grand Rex", "cin"], ["Cinecittà", "Cinecittà", "cin"], ["Hollywood_Walk_of_Fame", "Walk of Fame", "cin"], ["Lunettes_3D", "Lunettes 3D", "cin"], ["Cinémathèque_française", "Cinémathèque française", "cin"], ["Perche_(audiovisuel)", "Perche à son", "cin"], ["Studios_de_Babelsberg", "Studios de Babelsberg", "cin"], ["Ballon_de_football", "Ballon de football", "spo"], ["Ballon_de_basket-ball", "Ballon de basket", "spo"], ["Balle_de_tennis", "Balle de tennis", "spo"], ["Raquette_de_tennis", "Raquette de tennis", "spo"], ["Ballon_de_rugby", "Ballon de rugby", "spo"], ["Volant_de_badminton", "Volant de badminton", "spo"], ["Gant_de_boxe", "Gant de boxe", "spo"], ["Patin_à_glace", "Patin à glace", "spo"], ["Snowboard", "Snowboard", "spo"], ["Javelot", "Javelot", "spo"], ["Haltère", "Haltère", "spo"], ["Stade_de_France", "Stade de France", "spo"], ["Stade_Roland-Garros", "Roland-Garros", "spo"], ["Parc_des_Princes", "Parc des Princes", "spo"], ["Camp_Nou", "Camp Nou", "spo"], ["Stade_de_Wembley", "Wembley", "spo"], ["Old_Trafford", "Old Trafford", "spo"], ["Stade_Santiago-Bernabéu", "Santiago Bernabéu", "spo"], ["Allianz_Arena", "Allianz Arena", "spo"], ["Maillot_jaune", "Maillot jaune", "spo"], ["Drapeau_olympique", "Anneaux olympiques", "spo"], ["Flamme_olympique", "Flamme olympique", "spo"], ["Skateboard", "Skateboard", "spo"], ["Planche_de_surf", "Planche de surf", "spo"], ["Échiquier", "Échiquier", "spo"], ["Arc_(arme)", "Arc", "spo"], ["Pizza", "Pizza", "pla"], ["Sushi", "Sushi", "pla"], ["Hamburger", "Hamburger", "pla"], ["Croissant_(viennoiserie)", "Croissant", "pla"], ["Baguette_(pain)", "Baguette", "pla"], ["Crêpe", "Crêpe", "pla"], ["Raclette", "Raclette", "pla"], ["Fondue_savoyarde", "Fondue savoyarde", "pla"], ["Tarte_Tatin", "Tarte Tatin", "pla"], ["Macaron", "Macaron", "pla"], ["Paella", "Paella", "pla"], ["Couscous_(plat)", "Couscous", "pla"], ["Pad_thaï", "Pad thaï", "pla"], ["Ramen", "Ramen", "pla"], ["Kebab", "Kebab", "pla"], ["Taco", "Tacos", "pla"], ["Lasagnes", "Lasagnes", "pla"], ["Spaghetti", "Spaghetti", "pla"], ["Hot-dog", "Hot-dog", "pla"], ["Pomme_de_terre_frite", "Frites", "pla"], ["Quiche_lorraine", "Quiche lorraine", "pla"], ["Pot-au-feu", "Pot-au-feu", "pla"], ["Ratatouille_(plat)", "Ratatouille", "pla"], ["Choucroute", "Choucroute", "pla"], ["Éclair_(pâtisserie)", "Éclair", "pla"], ["Crème_brûlée", "Crème brûlée", "pla"], ["Tiramisu", "Tiramisu", "pla"], ["Cheesecake", "Cheesecake", "pla"], ["Falafel", "Falafel", "pla"], ["Houmous", "Houmous", "pla"], ["Guacamole", "Guacamole", "pla"], ["Brownie", "Brownie", "pla"], ["Gaufre", "Gaufre", "pla"], ["Beignet", "Beignet", "pla"], ["Camembert_(fromage)", "Camembert", "pla"], ["Roquefort_(fromage)", "Roquefort", "pla"], ["Mozzarella", "Mozzarella", "pla"], ["Cassoulet", "Cassoulet", "pla"], ["Bouillabaisse", "Bouillabaisse", "pla"], ["Tajine", "Tajine", "pla"], ["Pancake", "Pancake", "pla"], ["Doughnut", "Donut", "pla"], ["Mille-feuille_(pâtisserie)", "Mille-feuille", "pla"], ["Profiterole", "Profiteroles", "pla"], ["Paris-brest", "Paris-Brest", "pla"], ["Baklava", "Baklava", "pla"], ["Gyoza", "Gyoza", "pla"], ["Tempura", "Tempura", "pla"], ["Sapin_de_Noël", "Sapin de Noël", "fet"], ["Bûche_de_Noël", "Bûche de Noël", "fet"], ["Galette_des_Rois", "Galette des rois", "fet"], ["Jack-o'-lantern", "Citrouille d'Halloween", "fet"], ["Hanoukkia", "Hanoukkia", "fet"], ["Chofar", "Chofar", "fet"], ["Matsa", "Matsa", "fet"], ["Souccah", "Souccah", "fet"], ["Sevivon", "Sevivon", "fet"], ["Feu_d'artifice", "Feu d'artifice", "fet"], ["Œuf_de_Pâques", "Œuf de Pâques", "fet"], ["Muguet", "Muguet", "fet"], ["Crèche_de_Noël", "Crèche de Noël", "fet"], ["Boule_de_Noël", "Boule de Noël", "fet"], ["Père_Noël", "Père Noël", "fet"], ["Masque_de_carnaval", "Masque de carnaval", "fet"], ["Confetti", "Confettis", "fet"], ["Kippa", "Kippa", "fet"], ["Challah", "Challah", "fet"], ["Loulav", "Loulav", "fet"], ["Étrog", "Étrog", "fet"], ["Gâteau_d'anniversaire", "Gâteau d'anniversaire", "fet"], ["Lanterne_céleste", "Lanterne céleste", "fet"], ["Guirlande_lumineuse", "Guirlande lumineuse", "fet"], ["Violon", "Violon", "mus"], ["Piano", "Piano", "mus"], ["Guitare", "Guitare", "mus"], ["Saxophone", "Saxophone", "mus"], ["Trompette", "Trompette", "mus"], ["Harpe", "Harpe", "mus"], ["Flûte_traversière", "Flûte traversière", "mus"], ["Clarinette", "Clarinette", "mus"], ["Violoncelle", "Violoncelle", "mus"], ["Batterie_(musique)", "Batterie", "mus"], ["Accordéon", "Accordéon", "mus"], ["Contrebasse", "Contrebasse", "mus"], ["Trombone", "Trombone", "mus"], ["Tuba", "Tuba", "mus"], ["Harmonica", "Harmonica", "mus"], ["Xylophone", "Xylophone", "mus"], ["Cor_d'harmonie", "Cor d'harmonie", "mus"], ["Hautbois", "Hautbois", "mus"], ["Orgue", "Orgue", "mus"], ["Banjo", "Banjo", "mus"], ["Ukulélé", "Ukulélé", "mus"], ["Cornemuse", "Cornemuse", "mus"], ["Mandoline", "Mandoline", "mus"], ["Opéra_Garnier", "Opéra Garnier", "mus"], ["Philharmonie_de_Paris", "Philharmonie de Paris", "mus"], ["Opéra_de_Sydney", "Opéra de Sydney", "mus"]]));
{ const sn = new Set(); for (let i = LANDM.length - 1; i >= 0; i--) { if (sn.has(LANDM[i][0])) LANDM.splice(i, 1); else sn.add(LANDM[i][0]); } }
POOL.forEach(x => LANDM.push(['pool:' + x[0], x[1], x[2]]));
const IMGCAT = { gen: null, hist: ['mon'], sci: ['ani', 'ins', 'nat', 'fru'], art: ['mus', 'mon'], m70: ['r70'], m80: ['r80'], m90: ['r90'], cringe: ['r80', 'r90'], cine: ['cin'], food: ['pla', 'fru'], geo: ['mon', 'nat', 'dra'], sport: ['spo'], fete: ['fet'] };
function imgCats() { const s = new Set(); let all = false; [...cfg.themes].forEach(t => { const id = String(t); if (!(id in IMGCAT) || IMGCAT[id] === null) { all = true; return; } IMGCAT[id].forEach(c => s.add(c)); }); return all || !s.size ? null : s; }
const usedImg = new Set();
const WIKI = process.env.WIKI_BASE || 'https://fr.wikipedia.org', lmCache = new Map(), lmFail = new Map();
let wikiErr = '', wikiStreak = 0, wikiBadUntil = 0, wikiOk = 0; // diagnostic Wikipédia côté serveur
const wikiBad = () => Date.now() < wikiBadUntil;
const okWikiUrl = u => /^https:\/\/upload\.wikimedia\.org\/[\w%.\/()\-,'!~*]+$/.test(u) && u.length < 400;
async function getJson(u, ms = 6000) { let r = await getJson1(u, ms); if (!r) { await new Promise(x => setTimeout(x, 800)); r = await getJson1(u, ms + 3000); } return r; }
function getJson1(u, ms) { return new Promise(res => { try { const mod = u.startsWith('https') ? require('https') : require('http'); const rq = mod.get(u, { headers: { 'User-Agent': 'TubianaBattle/1.0 (https://github.com/john198719/jeux-tubiana; jeu familial prive) node', Accept: 'application/json' } }, r => { if (r.statusCode !== 200) { wikiErr = 'HTTP ' + r.statusCode; r.resume(); return res(null); } let b = ''; r.setEncoding('utf8'); r.on('data', d => { b += d; if (b.length > 200000) rq.destroy(); }); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { res(null); } }); }); rq.setTimeout(ms, () => { wikiErr = 'délai dépassé'; rq.destroy(); res(null); }); rq.on('error', e => { wikiErr = String(e && (e.code || e.message) || 'erreur réseau'); res(null); }); } catch (e) { res(null); } }); }
async function landmarkImg(t) {
  if (t.startsWith('pool:')) return POOLIDX.has(t.slice(5)) ? 'pool/' + t.slice(5) + '.jpg' : '';
  if (lmCache.get(t)) return lmCache.get(t);
  if (wikiBad()) return ''; // le serveur ne joint pas Wikipédia : on laisse les navigateurs des joueurs s'en charger
  if (lmFail.has(t) && Date.now() - lmFail.get(t) < 120000) return '';
  let u = '';
  const j2 = await getJson(WIKI + '/w/api.php?action=query&format=json&prop=pageimages&piprop=thumbnail&pithumbsize=960&redirects=1&titles=' + encodeURIComponent(t));
  const pg = j2 && j2.query && j2.query.pages; const f = pg && Object.values(pg)[0]; u = f && f.thumbnail && f.thumbnail.source || '';
  if (!u) { const j = await getJson(WIKI + '/api/rest_v1/page/summary/' + encodeURIComponent(t)); u = j && j.thumbnail && j.thumbnail.source || ''; }
  if (!okWikiUrl(u)) u = '';
  if (u) { lmCache.set(t, u); wikiStreak = 0; wikiBadUntil = 0; wikiOk++; }
  else { lmFail.set(t, Date.now()); if (++wikiStreak >= 4) wikiBadUntil = Date.now() + 300000; }
  return u;
}
// Quand le serveur ne peut pas joindre Wikipédia, les navigateurs des joueurs (qui y accèdent) retrouvent les adresses des images.
const lmReq = new Map(); let lmReqId = 0, lmWarmAt = 0;
function askClientResolve(titles, ms = 8000) {
  return new Promise(resolve => {
    const ts = [...new Set(titles)].filter(t => !lmCache.get(t)).slice(0, 60);
    const tg = shuffle([...conns].filter(([w, c]) => w.readyState === 1 && c.pid)).slice(0, 3);
    if (!ts.length || !tg.length) return resolve();
    const id = ++lmReqId, from = new Map(); let fin = false;
    const done = () => { if (fin) return; fin = true; clearTimeout(to); lmReq.delete(id); resolve(); };
    const to = setTimeout(done, ms);
    tg.forEach(([w]) => from.set(w, new Set()));
    ts.forEach((t, i) => from.get(tg[i % tg.length][0]).add(t));
    lmReq.set(id, { from, done });
    for (const [w, set] of from) send(w, { t: 'lmneed', id, titles: [...set].slice(0, 20) });
  });
}
function clientWarm() { // prépare à l'avance des images depuis les navigateurs
  if (!wikiBad() || lmCache.size >= 150 || Date.now() - lmWarmAt < 20000) return;
  lmWarmAt = Date.now();
  askClientResolve(shuffle(LANDM.map(e => e[0]).filter(t => !t.startsWith('pool:'))).slice(0, 40), 15000).catch(() => { });
}
async function landmarkQs(k) {
  const cats = imgCats(), isPool = e => e[0].startsWith('pool:');
  // Wikipédia n'est utilisé que s'il répond (ou si les navigateurs ont déjà fourni des adresses) ; la banque intégrée marche toujours
  const wikiUse = !wikiBad() && (wikiOk > 0 || lmCache.size > 0 || !POOL.length);
  const base0 = cats ? LANDM.filter(e => cats.has(e[2])) : LANDM;
  const base = base0.filter(e => isPool(e) || lmCache.get(e[0]) || wikiUse);
  let pool = base.filter(e => !usedImg.has(e[0])); if (pool.length < k + 4) { base.forEach(e => usedImg.delete(e[0])); pool = base.slice(); }
  const pick = shuffle(pool).slice(0, k + 4), got = [];
  if (wikiBad() && pick.some(e => !isPool(e) && !lmCache.get(e[0]))) await askClientResolve(pick.map(e => e[0]));
  await Promise.all(pick.map(async e => { const u = await landmarkImg(e[0]); if (u) got.push({ img: u, label: e[1], cat: e[2], t: e[0] }); }));
  const su = new Set(), got2 = got.filter(g => !su.has(g.img) && su.add(g.img) && !su.has(g.label) && su.add(g.label));
  if (got2.length < k && POOL.length) { // complète avec la banque intégrée
    const have = new Set(got2.map(g => g.t)), lab = new Set(got2.map(g => g.label));
    for (const e of shuffle(LANDM.filter(e => isPool(e) && !have.has(e[0]) && (!cats || cats.has(e[2]))))) { if (got2.length >= k) break; if (lab.has(e[1])) continue; lab.add(e[1]); have.add(e[0]); got2.push({ img: await landmarkImg(e[0]), label: e[1], cat: e[2], t: e[0] }); }
    // thème sans photo dans la banque : on prend n'importe quelle photo plutôt que de revenir aux 6 photos fixes
    for (const e of shuffle(LANDM.filter(e => isPool(e) && !have.has(e[0])))) { if (got2.length >= k) break; if (lab.has(e[1])) continue; lab.add(e[1]); got2.push({ img: await landmarkImg(e[0]), label: e[1], cat: e[2], t: e[0] }); }
  }
  return got2.slice(0, k).map(g => {
    usedImg.add(g.t);
    const same = shuffle(LANDM.filter(x => x[2] === g.cat && x[1] !== g.label).map(x => x[1])), other = shuffle(base0.filter(x => x[2] !== g.cat).map(x => x[1]));
    const d3 = [...new Set(same.concat(other))].filter(l => l !== g.label).slice(0, 3);
    const o = shuffle([g.label, ...d3]); return { img: g.img, txt: o, ci: o.indexOf(g.label) };
  });
}

setInterval(clientWarm, 30000);
// préchauffage : récupère des images en arrière-plan au démarrage
setTimeout(async () => { const L = shuffle(LANDM.filter(e => !e[0].startsWith('pool:'))).slice(0, 45); let i = 0; await Promise.all([0, 1, 2].map(async () => { while (i < L.length) { const e = L[i++]; await landmarkImg(e[0]); } })); console.log('Images Wikipédia préchargées :', [...lmCache.values()].filter(Boolean).length); }, 3000);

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
  if (imgCats() && all.length) return all;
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
  await announce(n, 'IMAGE CACHÉE', 'Une photo est cachée derrière 20 cases.\nOuvre une case, puis propose une réponse.\nDeux erreurs et tu es éliminé !', '🧩');
  const al = shuffle(aliveIdx()), lives = {}, wrong = {};
  al.forEach(i => { lives[i] = 2; wrong[i] = 0; players[i].ls = '♥♥'; });
  const imgs = await cacheImgs(cfg.nq);
  bc({ t: 'pre', urls: imgs.map(x => x.img).filter(u => /^https?:/.test(u)) });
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
  await announce(n, 'IMAGE FLOUE', 'Une photo floue devient nette peu à peu.\nTrouve ce que c’est, vite !\nLe dernier est éliminé !', '🔍');
  const al = aliveIdx(), DUR = 12000, tot = {}; let NQ = cfg.nq;
  al.forEach(i => { tot[i] = { pts: 0, ms: 0 }; players[i].ls = '0 pt'; });
  let qs;
  const photos = [...studioP.values()].filter(p => cfg.themes.has(tk(p.theme)));
  const mine = shuffle(photos).map(photoQ);
  const web = await landmarkQs(NQ);
  qs = shuffle(mine.slice(0, 3).concat(web)).slice(0, NQ);
  if (qs.length < NQ) qs = shuffle(qs.concat(mine.slice(3))).slice(0, NQ);
  if (qs.length < NQ && !(imgCats() && qs.length)) qs = qs.concat(builtinQs(NQ - qs.length));
  NQ = qs.length; bc({ t: 'pre', urls: qs.map(x => x.img).filter(u => /^https?:/.test(u)) });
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


/* ---------- GÉNÉRATION AUTOMATIQUE DE QUESTIONS (Google Gemini, clé gratuite) ---------- */
const GKEY = process.env.GEMINI_API_KEY || '', GBASE = process.env.GEMINI_BASE || 'https://generativelanguage.googleapis.com';
const GMODELS = (process.env.GEMINI_MODEL ? [process.env.GEMINI_MODEL] : []).concat(['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-flash-latest']);
const genLog = new Map(); let genGlobal = [];
function gPost(model, body) {
  return new Promise(res => {
    try {
      const u = new URL(GBASE + '/v1beta/models/' + model + ':generateContent'), mod = u.protocol === 'https:' ? require('https') : require('http'), data = JSON.stringify(body);
      const rq = mod.request(u, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GKEY, 'Content-Length': Buffer.byteLength(data) } }, r => {
        let b = ''; r.setEncoding('utf8'); r.on('data', d => { b += d; if (b.length > 400000) rq.destroy(); }); r.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) { } res({ status: r.statusCode, j }); });
      });
      rq.setTimeout(45000, () => { rq.destroy(); res({ status: 0 }); }); rq.on('error', () => res({ status: 0 })); rq.end(data);
    } catch (e) { res({ status: 0 }); }
  });
}
async function genQuestions(theme, n, level) {
  const lv = ['', 'faciles (grand public)', 'de difficulté moyenne', 'difficiles (pour les connaisseurs)'][level] || 'de difficulté moyenne';
  const prompt = `Tu écris des questions de quiz en français pour un jeu familial. Thème : « ${theme} ». Écris exactement ${n} questions ${lv}, toutes différentes. Chaque question a UNE seule bonne réponse, exacte et facilement vérifiable, et 3 mauvaises réponses plausibles mais clairement fausses. N'invente rien : si tu n'es pas sûr d'un fait, ne pose pas la question. Réponds uniquement avec un tableau JSON de la forme [{"q":"question ?","good":"bonne réponse","bad":["fausse 1","fausse 2","fausse 3"]}]. Réponses courtes (moins de 50 caractères).`;
  const body = { contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: .7, responseMimeType: 'application/json' } };
  let last = { status: 0 };
  for (const model of GMODELS) {
    const r = await gPost(model, body); last = r;
    if (r.status === 200) {
      const t = r.j && r.j.candidates && r.j.candidates[0] && r.j.candidates[0].content && r.j.candidates[0].content.parts && r.j.candidates[0].content.parts.map(p => p.text || '').join('') || '';
      try { const a = JSON.parse(t.replace(/^```(?:json)?|```$/g, '').trim()); if (Array.isArray(a)) return { ok: true, items: a }; } catch (e) { }
      return { ok: false, msg: 'Réponse illisible, réessaie.' };
    }
    if (r.status === 429) return { ok: false, msg: 'Quota gratuit atteint, réessaie dans quelques minutes.' };
    if (r.status === 400 || r.status === 401 || r.status === 403) { const em = r.j && r.j.error && r.j.error.message || ''; if (/api key|API_KEY|permission/i.test(em)) return { ok: false, msg: 'Clé Gemini refusée : vérifie GEMINI_API_KEY sur Render.' }; }
  }
  return { ok: false, msg: 'Le service de génération ne répond pas (code ' + last.status + ').' };
}
const qLv = q => q[6] === 0 ? 0 : (q[6] || 2); // 0 = question du studio (tous niveaux)
function byLevel(src, target) {
  if (!target) return src;
  for (const L of [target, ...[1, 2, 3].filter(x => x !== target).sort((a, b) => Math.abs(a - target) - Math.abs(b - target))]) {
    const p = src.filter(q => qLv(q) === L || qLv(q) === 0); if (p.length) return p;
  }
  return src;
}
function nextQuestion(lastTheme, target = 0) {
  const on = allThemes().filter(t => cfg.themes.has(t)), AQ = allQs();
  const base = AQ.filter(q => on.includes(q[0]));
  let pool = byLevel(base.filter(q => !usedQ.has(q[1])), target);
  if (!pool.length) { usedQ.clear(); pool = byLevel(base, target); }
  if (!pool.length) pool = QS.filter(q => BASE_THEMES.includes(q[0]));
  const ths = [...new Set(pool.map(q => q[0]))], th2 = pick(ths.filter(t => t !== lastTheme).length ? ths.filter(t => t !== lastTheme) : ths);
  const q = pick(pool.filter(x => x[0] === th2)); usedQ.add(q[1]); saveStudio(); return q;
}

/* ---------- ÉTAPE : QUESTIONS RAPIDES (tous en même temps, 4 réponses) ---------- */
async function roundQuiz(n, final) {
  await announce(n, final ? 'DUEL FINAL' : 'QUESTIONS ÉCLAIR', final ? 'Duel final !\nRéponds juste et vite.\nUn seul restera !' : 'Une question, 4 réponses.\nRéponds juste et vite.\nLe dernier est éliminé !', final ? '🥊' : '⚡');
  const al = aliveIdx(), DUR = 12000, tot = {}, NQ = cfg.nq; let lastT = null;
  al.forEach(i => { tot[i] = { pts: 0, ms: 0 }; players[i].ls = '0 pt'; });
  for (let qi = 0; qi < NQ; qi++) {
    const tg = cfg.level === 4 ? (qi < NQ / 3 ? 1 : qi < 2 * NQ / 3 ? 2 : 3) : cfg.level, raw = nextQuestion(lastT, tg); lastT = raw[0]; const th = themeInfo(raw[0]);
    const opts = shuffle(raw.slice(2, 6).map((t, k) => ({ t, ok: k === 0 }))); const ci = opts.findIndex(o => o.ok);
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
  await announce(n, 'LES 12 COUPS', '10 propositions : 9 bonnes, un seul piège !\nChacun son tour, choisis.\nTombe sur le piège et tu es éliminé !', '🎯');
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
  const nextQ = () => { const q = nextQuestion(lastTheme, cfg.level === 4 ? 0 : cfg.level); lastTheme = q[0]; return q; };
  while (true) {
    const i = al[turn++ % al.length], p = players[i];
    const raw = nextQ(), th = themeInfo(raw[0]);
    const opts = shuffle(raw.slice(2, 6).map((t, k) => ({ t, ok: k === 0 })));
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
  await announce(n, 'RÉFLEXE NÉON', 'Attends le vert, puis tape !\nTrop tôt = pénalité.\nLe plus lent est éliminé !', '⚡');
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
  clientWarm();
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
    const introMs = Math.min(11000, 2200 + (75 + players.map(p => p.name).join(', ').length + players.length * 4) * 50);
    bc({ t: 'intro', names: players.map(p => p.name), vs: players.map((p, i) => ({ n: p.name, c: colorOf(i), u: portrait(i) })), ms: introMs });
    setOv({ k: 'ann', n: 0, title: 'TUBIANA BATTLE', rule: 'Mesdames et messieurs, que le meilleur gagne !', ic: '🥊' });
    const introLen = 75 + players.map(p => p.name).join(', ').length + players.length * 4;
    await sleep(Math.min(11000, 2200 + introLen * 50)); setOv(null);
    while (aliveIdx().length > 1) {
      const n = roundIdx + 1, a = aliveIdx().length;
      players.forEach(p => { p.turn = false; p.done = false; if (p.alive) p.ls = ''; }); noCtl(); pushLanes();
      if (roundIdx > 0) { const vsMs = 3800, al0 = aliveIdx(); bc({ t: 'vs', vs: al0.map(i => ({ n: players[i].name, c: colorOf(i), u: portrait(i) })), ms: vsMs }); await sleep(vsMs + 300); }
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

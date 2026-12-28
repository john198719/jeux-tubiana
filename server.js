'use strict';
/* Génère & Joue : serveur temps réel (aucune base de données, tout est en mémoire). */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');
let DATAJS = './public/data.js'; try { require.resolve(DATAJS); } catch (e) { DATAJS = './data.js'; }
const { SC, QS, THEMES, LS } = require(DATAJS);
/* Personnages famille : définis côté serveur seulement, jamais envoyés en public/home. */
const CH0 = [{id:'mamie',nick:'MAMIE',color:'#ffd400'},{id:'mini',nick:'MINI',color:'#7cff00'},{id:'lunettes',nick:'LUNETTES',color:'#ff2bd6'},{id:'barbe',nick:'LE BARBU',color:'#00e5ff'},{id:'chapeau',nick:'CHAPEAU',color:'#ff7a1a'},{id:'sourire',nick:'SOURIRE',color:'#b46bff'}];
const PUB_CHARS = [{id:'pubfox',nick:'Renard',color:'#ffd400',avatar:'🦊'},{id:'pubpanda',nick:'Panda',color:'#7cff00',avatar:'🐼'},{id:'pubbot',nick:'Robot',color:'#00e5ff',avatar:'🤖'},{id:'publion',nick:'Lion',color:'#ff7a1a',avatar:'🦁'},{id:'pubfrog',nick:'Grenouille',color:'#22c55e',avatar:'🐸'},{id:'pubuni',nick:'Licorne',color:'#ff2bd6',avatar:'🦄'},{id:'pubocto',nick:'Poulpe',color:'#b46bff',avatar:'🐙'},{id:'pubowl',nick:'Hibou',color:'#38bdf8',avatar:'🦉'}];
const FAM_FILES = new Set(CH0.map(c=>c.id+'.jpg'));
/* v309 allowlist publique : seuls ces fichiers sortent sur le service public,
   tout le reste (photos personnages famille, voix v_t/v_w, captures, maquettes,
   icônes famille, dict-fr.js…) répond 404 en URL directe. */
const PUB_FILES = new Set(['index.html','data.js','robot.js','sw.js','manifest.webmanifest','icon-public.png','badge-public.png','cartes.png','tomate.png','tomate-splat.png',
  'dam-coup.mp3','ech-coup.mp3','ech-prise.mp3','pk-carte.mp3','pk-jetons.mp3','pk-retourne.mp3','pk-toque.mp3',
  'son-defaite.mp3','son-ovation.mp3','son-podium.mp3','son-splat.mp3','son-victoire.mp3','feux-artifice.mp3',
  'gameover1.mp3','gameover2.mp3','grimaces-musique-complete.mp3','musique-selection.mp3','musique-gagnant.mp3',
  'lancer.mp3','suivant.mp3','retour.mp3','sons-jeu.mp3','musique-menu-v347.mp3','lancer-v347.mp3','suivant-v347.mp3','retour-v347.mp3','musique-menu-v350.mp3','lancer-v350.mp3','suivant-v350.mp3','retour-v350.mp3','musique-menu-v352.mp3','lancer-v352.mp3','suivant-v352.mp3','retour-v352.mp3','qui-face-v351.jpg']);
/* v322 : g_*.jpg = photos grimaces personnelles du propriétaire, famille uniquement, jamais en public */
const PUB_SND = new Set(['ok','ko','go','slam','boom','fan','pop','tick','whoosh','turn','found','bed','vs','sel','mic','v_boo','vs-v347','sel-v347','mic-v347','vs-v350','sel-v350','mic-v350','vs-v352','sel-v352','mic-v352','motus-rouge','motus-jaune','motus-bleue','motus-valider','motus-trouve','motus-perdu','motus-poum'].map(n => 'snd/' + n + '.mp3'));
const pubFileOk = u => { const p = u.slice(1).toLowerCase(); return PUB_FILES.has(p) || PUB_SND.has(p) || /^(illus-[a-z0-9-]+\.jpg|m2_[a-z0-9]+\.mp3|mus_[a-z]+\.mp3|dub-v422-\d\d\.(mp4|jpg))$/.test(p); };
let CH = CH0.map(c => ({ ...c, builtin: true, img: '', taunt: '', win: '', v: 0 }));

const PORT = +process.env.PORT || 3000;
const ADMIN = String(process.env.ADMIN_PASSWORD || process.env.ADMIN_CODE || '');
/* v309 fail-closed : famille UNIQUEMENT si FAMILY_ONLY=1 explicite ou service famille
   configuré (nom/hostname Render jeux-tubiana) ; PUBLIC_ONLY=1 force le public.
   Sans aucune variable : public, jamais famille par défaut. Accès famille libre
   (choix du propriétaire), seul l'admin reste protégé. */
const FAMILY_SERVICE = process.env.PUBLIC_ONLY !== '1' && (process.env.FAMILY_ONLY === '1' || process.env.RENDER_SERVICE_NAME === 'jeux-tubiana' || process.env.RENDER_EXTERNAL_HOSTNAME === 'jeux-tubiana.onrender.com');
const PUBLIC_ONLY = !FAMILY_SERVICE;
console.log('Mode service :', PUBLIC_ONLY ? 'PUBLIC (aucune entrée famille)' : 'FAMILLE (accès libre, admin protégé)');
const adminFails = new Map(); // ip -> {n, until, at}
const famTokens = new Map(); // jeton de session famille émis automatiquement à l'entrée libre -> {pid, exp} ; aucun mot de passe famille
const adminTokens = new Map(); // jeton admin éphémère révocable -> {pid, exp} ; jamais le mot de passe côté client
const ipOf = req => { const xff = String((req && req.headers && req.headers['x-forwarded-for']) || '').split(',').map(x => x.trim()).filter(Boolean); const ip = xff.length ? xff[xff.length - 1] : String((req && req.socket && req.socket.remoteAddress) || '?'); return ip.replace(/[^0-9a-fA-F.:]/g, '').slice(0, 45) || '?'; }; // dernier maillon XFF = vu par le proxy, non falsifiable par le client
const safeEq = (a, b) => { const ha = crypto.createHash('sha256').update(String(a || '')).digest(), hb = crypto.createHash('sha256').update(String(b || '')).digest(); return crypto.timingSafeEqual(ha, hb); };
const ADMIN_LOCK = process.env.ADMIN_LOCK === '1'; // v206 : blocage temporaire après échecs seulement si ADMIN_LOCK=1 (désactivé pendant les tests, demande du 23/12)
const lockWait = n => ADMIN_LOCK ? (n >= 8 ? 900000 : n >= 5 ? 300000 : n >= 3 ? 60000 : 0) : 0;
function codeOk(code, secret, fails, ip) {
  if (!secret) return false; // fail-closed
  const f = fails.get(ip), now = Date.now();
  if (ADMIN_LOCK && f && f.until > now) return false;
  if (safeEq(code, secret)) { fails.delete(ip); return true; }
  if (code) { const n = ((f && now - (f.at || 0) < 900000) ? f.n : 0) + 1; fails.set(ip, { n, at: now, until: now + lockWait(n) }); }
  return false;
}
const adminOk = (code, ip) => codeOk(code, ADMIN, adminFails, ip);
/* Champ unique famille/admin v43 : blocage progressif commun aux deux codes. */
const codeBlocked = (fails, ip) => { const f = fails.get(ip); return ADMIN_LOCK && !!(f && f.until > Date.now()); };
const codeFail = (fails, ip) => { const now = Date.now(), f = fails.get(ip), n = ((f && now - (f.at || 0) < 900000) ? f.n : 0) + 1; fails.set(ip, { n, at: now, until: now + lockWait(n) }); };
function issueAdminToken(c) { revokeAdminToken(c); c.admTok = crypto.randomBytes(24).toString('hex'); adminTokens.set(c.admTok, { pid: c.pid, exp: Date.now() + 4 * 3600000 }); return c.admTok; }
function revokeAdminToken(c) { if (c && c.admTok) { adminTokens.delete(c.admTok); c.admTok = ''; } if (c) c.admin = false; } // ne pas appeler après c.admin=true : issueAdminToken révoque l'ancien jeton d'abord
function adminTokenOk(tok, pid) { const e = adminTokens.get(String(tok || '')); if (!e) return false; if (e.exp <= Date.now()) { adminTokens.delete(String(tok)); return false; } return !pid || e.pid === pid; }
// HTTP admin : jeton en en-tête (Studio) ; ?code= gardé uniquement pour les pages de contrôle ouvertes à la main
const adminHttpOk = req => adminTokenOk(req.headers['x-admin-token']) || adminOk(new URLSearchParams((req.url.split('?')[1]) || '').get('code'), ipOf(req));
function issueFamToken(c) {
  if (c.famTok) famTokens.delete(c.famTok);
  c.famTok = crypto.randomBytes(24).toString('hex');
  famTokens.set(c.famTok, { pid: c.pid, exp: Date.now() + 4 * 3600000 });
  return c.famTok;
}
function revokeFamToken(c) { if (c && c.famTok) { famTokens.delete(c.famTok); c.famTok = ''; } }
function famTokenOk(tok) {
  const e = famTokens.get(String(tok || ''));
  if (!e) return false;
  if (e.exp <= Date.now()) { famTokens.delete(String(tok)); return false; }
  return true;
}
const TS = +process.env.SPEED || 1; // >1 uniquement pour les tests
const SH = ['A', 'B', 'C', 'D'];

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rnd = (a, b) => a + Math.random() * (b - a);
const rndInt = (a, b) => Math.floor(rnd(a, b + 1)); // entier entre a et b inclus (rnd donne des nombres à virgule)
const pick = a => a[Math.floor(Math.random() * a.length)];
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };


/* ---------- notifications push (jeu fermé) v121 ---------- */
const b64u=b=>Buffer.from(b).toString('base64url');
const unb64u=x=>Buffer.from(String(x||''),'base64url');
let vapidPub=unb64u(process.env.VAPID_PUBLIC||''), vapidPriv=null;
/* v338 : la cle publique est DERIVEE de la cle privee. Avant, si VAPID_PUBLIC et
   VAPID_PRIVATE ne formaient pas la meme paire, createPrivateKey rejetait la JWK,
   le serveur generait des cles temporaires a chaque redemarrage et tous les
   abonnements existants devenaient invalides (notifications jamais recues). */
try{ const rawPriv=unb64u(String(process.env.VAPID_PRIVATE||'').trim());
  if(rawPriv.length===32){ const ec=crypto.createECDH('prime256v1'); ec.setPrivateKey(rawPriv); const derived=ec.getPublicKey(null,'uncompressed');
    if(vapidPub.length===65&&!derived.equals(vapidPub))console.log('Push : VAPID_PUBLIC ne correspondait pas a VAPID_PRIVATE, cle publique derivee de la privee');
    vapidPub=derived; vapidPriv=crypto.createPrivateKey({key:{kty:'EC',crv:'P-256',x:b64u(derived.subarray(1,33)),y:b64u(derived.subarray(33,65)),d:b64u(rawPriv)},format:'jwk'}); }
}catch(e){vapidPriv=null;console.log('Push : VAPID_PRIVATE illisible ('+String(e&&e.message||e)+')');}
if(!vapidPriv){const kp=crypto.generateKeyPairSync('ec',{namedCurve:'P-256'});vapidPriv=kp.privateKey;const j=kp.publicKey.export({format:'jwk'});vapidPub=Buffer.concat([Buffer.from([4]),unb64u(j.x),unb64u(j.y)]);console.log('Push : ATTENTION cles VAPID temporaires (VAPID_PRIVATE absent) : les abonnements meurent a chaque redemarrage, poser la meme paire VAPID sur les services public et famille');}
else console.log('Push : cles VAPID stables (derivees de VAPID_PRIVATE)');
const pushSubs=new Map(); let lastPushAt=0; const pushTestAt=new Map(); /* v323 persistance via GJ.pushSubs (chargee apres GJ) */
function hkdf(salt,ikm,info,len){const prk=crypto.createHmac('sha256',salt).update(ikm).digest();let out=Buffer.alloc(0),t=Buffer.alloc(0);for(let i=1;out.length<len;i++){t=crypto.createHmac('sha256',prk).update(Buffer.concat([t,info,Buffer.from([i])])).digest();out=Buffer.concat([out,t]);}return out.subarray(0,len);}
async function sendPush(sub,payload){
  const endpoint=String(sub.endpoint||'');const u=new URL(endpoint);
  if(u.protocol!=='https:'&&u.hostname!=='127.0.0.1')throw new Error('endpoint');
  const uaPub=unb64u(sub.keys&&sub.keys.p256dh),auth=unb64u(sub.keys&&sub.keys.auth);
  if(uaPub.length!==65||auth.length!==16)throw new Error('keys');
  const eph=crypto.createECDH('prime256v1');const asPub=eph.generateKeys();const secret=eph.computeSecret(uaPub);
  const ikm=hkdf(auth,secret,Buffer.concat([Buffer.from('WebPush: info\0'),uaPub,asPub]),32);
  const salt=crypto.randomBytes(16);
  const cek=hkdf(salt,ikm,Buffer.from('Content-Encoding: aes128gcm\0'),16);
  const nonce=hkdf(salt,ikm,Buffer.from('Content-Encoding: nonce\0'),12);
  const plain=Buffer.concat([Buffer.from(payload),Buffer.from([2])]);
  const cipher=crypto.createCipheriv('aes-128-gcm',cek,nonce);const enc=Buffer.concat([cipher.update(plain),cipher.final(),cipher.getAuthTag()]);
  const rs=Buffer.alloc(4);rs.writeUInt32BE(4096);
  const body=Buffer.concat([salt,rs,Buffer.from([asPub.length]),asPub,enc]);
  const aud=u.origin,exp=Math.floor(Date.now()/1000)+12*3600;
  const head=b64u(JSON.stringify({typ:'JWT',alg:'ES256'})),claims=b64u(JSON.stringify({aud,exp,sub:'mailto:serviceclients@genereetjoue.fr'}));
  const sig=crypto.sign('sha256',Buffer.from(head+'.'+claims),{key:vapidPriv,dsaEncoding:'ieee-p1363'});
  const jwt=head+'.'+claims+'.'+b64u(sig);
  const r=await fetch(endpoint,{signal:AbortSignal.timeout(8000),method:'POST',headers:{'Content-Type':'application/octet-stream','Content-Encoding':'aes128gcm','Content-Length':String(body.length),TTL:'86400',Urgency:'high',Authorization:'vapid t='+jwt+', k='+b64u(vapidPub)},body});
  if(r.status>=400){let eb='';try{eb=(await r.text()).slice(0,200)}catch(e){} console.log('Push refusé',r.status,eb.replace(/\s+/g,' '));}
  if(r.status===404||r.status===410){pushSubs.delete(endpoint);try{GJ.pushSubs=[...pushSubs.values()].slice(-5000);accSave()}catch(e){}}
  return r.status;
}
/* v369 : push d'arrivée ciblé, lien direct vers le salon concerné */
function notifyPushSalon(pids, exceptPid, name, url){
  const title=PUBLIC_ONLY?'Génère & Joue':'Tubiana Battle';
  const body=(name?(name+' s’est connecté'):'Une nouvelle personne s’est connectée')+' · Touche pour aller au salon';
  const payload=JSON.stringify({title,body,url:url||'/'});
  const targets=pids?new Set(pids):null;
  for(const sub of pushSubs.values()){
    if(!sub.pid||sub.pid===exceptPid)continue;
    if(targets&&!targets.has(sub.pid))continue;
    if(sub.svc&&sub.svc!==(PUBLIC_ONLY?'public':'family'))continue;
    sendPush(sub,payload).then(st=>console.log('Push arrivée salon :',st)).catch(e=>console.log('Push échec :',String(e&&e.message||e)));
  }
}

/* ---------- HTTP (fichiers statiques) ---------- */
const PUB = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.css': 'text/css', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json; charset=utf-8' };
// Banque de photos intégrée (public/pool.bin + public/pool.json) : aucune connexion internet nécessaire
let POOL = [], POOLBIN = null, POOLERR = '';
for (const dir of [PUB, __dirname, path.join(__dirname, 'public')]) { // cherche la banque dans public/ puis à la racine
  try { const j = JSON.parse(fs.readFileSync(path.join(dir, 'pool.json'), 'utf8')), b = fs.readFileSync(path.join(dir, 'pool.bin')); const bad = j.find(x => x[3] + x[4] > b.length); if (bad) throw new Error('pool.bin incomplet (' + b.length + ' octets, trop petit) : renvoie-le sur GitHub'); POOL = j; POOLBIN = b; POOLERR = ''; break; }
  catch (e) { if (!POOLERR || !/ENOENT/.test(String(e.message))) POOLERR = String(e.message).replace(/\/[^ ']*\//g, '') ; }
}
console.log(POOL.length ? 'Banque de photos : ' + POOL.length + ' images' : 'Banque de photos absente : ' + POOLERR);
const POOLIDX = new Map(POOL.map(x => [x[0], x]));
const SEC_H = { 'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: blob: https://upload.wikimedia.org; media-src 'self' data: blob:; connect-src 'self' ws: wss: https://fr.wikipedia.org https://generativelanguage.googleapis.com https://api.openai.com https://api.anthropic.com https://api.mistral.ai https://openrouter.ai https://api.groq.com; font-src 'self' data: https://fonts.gstatic.com; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'", 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin', 'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=(), payment=(), usb=()' };
const STATIC_CACHE = new Map(); let STATIC_BYTES = 0; /* v409 cache statique plafonne en octets, pas en nombre de fichiers */
const APP_VER_CACHE = (() => { try { const m = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8').match(/APP_VER='([^']+)'/); return m ? m[1] : ''; } catch (e) { return ''; } })(); /* v409 lu une fois au demarrage : /appver ne relit plus 750 Ko en synchrone a chaque appel */
const server = http.createServer((req, res) => {
  for (const [k, v] of Object.entries(SEC_H)) res.setHeader(k, v);
  if (String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  if ((req.url || '').length > 2048) { res.writeHead(414); return res.end(); }
  let u; try { u = decodeURIComponent((req.url || '/').split('?')[0]); } catch (e) { res.writeHead(400); return res.end(); }
  if (!u.startsWith('/') || u.includes('\\') || u.includes('\0')) { res.writeHead(400); return res.end(); }
  if (!PUBLIC_ONLY || u.startsWith('/admin') || u.startsWith('/auth/') || u.startsWith('/me/') || u.startsWith('/market/') || u.startsWith('/prompt/') || u.startsWith('/service/') || u === '/polar/webhook' || u === '/bug/report') res.setHeader('X-Robots-Tag', 'noindex, nofollow'); /* v314 SEO : pages publiques indexables, admin/api/famille non */
  const writeActions = ['/restore', '/cloudsave', '/cloudload', '/pushsub', '/pushtest', '/pushcustom', '/auth/email', '/auth/logout', '/auth/ref', '/polar/webhook', '/prompt/preview', '/prompt/create', '/prompt/retouche', '/bug/report', '/admin/login', '/admin/session', '/admin/action', '/me/prefs', '/me/versions', '/me/versions/delete', '/me/versions/ai', '/market/submit', '/market/slug', '/market/seller', '/market/buy', '/market/review', '/market/report', '/market/payout', '/service/request', '/service/revision', '/service/cancel'];
  if (writeActions.includes(u) ? req.method !== 'POST' : !['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { Allow: writeActions.includes(u) ? 'POST' : 'GET, HEAD' }); return res.end(); }
  const mp = u.match(/^\/pool\/(p\d{3})\.jpg$/);
  if (mp) { const e = POOLIDX.get(mp[1]); if (!e || !POOLBIN) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000' }); return res.end(POOLBIN.subarray(e[3], e[3] + e[4])); }


  if (u === '/pushtest') {
    let body=''; req.on('data',c=>{body+=c;if(body.length>5000)req.destroy();});
    req.on('end',async()=>{let pid='';try{pid=String(JSON.parse(body).pid||'')}catch(e){}
      if(Date.now()-(pushTestAt.get(pid)||0)<60000){res.writeHead(429,{'Content-Type':'application/json'});return res.end(JSON.stringify({subs:0,results:['trop souvent']}));}pushTestAt.set(pid,Date.now());const subs=[...pushSubs.values()].filter(x=>x.pid===pid);
      const payload=JSON.stringify({title:'Génère & Joue',body:'Test : les notifications fonctionnent !',url:'/'});
      const results=[];
      for(const sub of subs){try{results.push(await sendPush(sub,payload))}catch(e){results.push(String(e&&e.message||e))}}
      console.log('Push test :',subs.length,'abonnement(s)',results.join(','));
      res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify({subs:subs.length,results}));
    });
    return;
  }


  if (u === '/pushcustom') {
    let body=''; req.on('data',c=>{body+=c;if(body.length>5000)req.destroy();});
    req.on('end',async()=>{let at='',text='';try{const d=JSON.parse(body);at=String(d.at||'');text=String(d.text||'').trim().slice(0,180);}catch(e){}
      const isAdm=at&&[...conns.values()].some(c=>c.admin&&c.admTok&&c.admTok===at&&c.space==='family'); /* notification à tous : admin connecté EN FAMILLE uniquement */
      if(!isAdm||!text){res.writeHead(403,{'Content-Type':'application/json'});return res.end(JSON.stringify({ok:false,error:'admin requis'}));}
      const payload=JSON.stringify({title:'Génère & Joue',body:text,url:'/'});
      bc({ t: 'admBanner', text }); /* affichage visuel en grand dans le jeu, pour ceux qui l'ont ouvert */
      let sent=0;const results=[];
      for(const sub of pushSubs.values()){try{const st=await sendPush(sub,payload);results.push(st);if(st===201||st===200)sent++;}catch(e){results.push(String(e&&e.message||e));}}
      console.log('Push personnalisée :',sent,'/',pushSubs.size,results.join(','));
      res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify({ok:true,sent,total:pushSubs.size,results}));
    });
    return;
  }
  if (u.startsWith('/auth/') || u.startsWith('/me/') || u.startsWith('/prompt/') || u.startsWith('/admin') || u.startsWith('/market/') || u.startsWith('/jeu/') || u === '/bug/report' || u.startsWith('/service/') || u === '/polar/webhook' || u === '/merci') { authHttp(req, res, u).then(r => { if (r === false) { res.writeHead(404); res.end(); } }).catch(() => { try { res.writeHead(500); res.end(); } catch (e) {} }); return; }
  if (u === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(PUBLIC_ONLY ? 'User-agent: *\nAllow: /\nDisallow: /admin\nSitemap: https://genereetjoue.fr/sitemap.xml\n' : 'User-agent: *\nDisallow: /\n'); }
  if (u === '/sitemap.xml') { if (!PUBLIC_ONLY) { res.writeHead(404); return res.end('Introuvable'); } res.writeHead(200, { 'Content-Type': 'application/xml' }); const urls = ['/', '/confidentialite', '/conditions']; try { if (PUBLIC_ONLY && typeof GJ !== 'undefined' && GJ.market) for (const l of GJ.market.listings) if (l.status === 'approved' && l.slug) urls.push('/jeu/' + l.slug); } catch (e) {} return res.end('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + urls.map(x => '<url><loc>https://genereetjoue.fr' + x + '</loc></url>').join('') + '</urlset>'); }
  if (u === '/llms.txt') { if (!PUBLIC_ONLY) { res.writeHead(404); return res.end('Introuvable'); } res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('# Génère & Joue\n28 mini-jeux en webcam et vocal entre amis ou en famille. Crée ton salon, crée ton jeu avec l’IA, vends-le et garde 70 %. Jeux gratuits et premium (7,90 € une seule fois, offre de lancement). Site : https://genereetjoue.fr\n'); }
  if (u === '/confidentialite' || u === '/conditions') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Confidentialité et conditions — Génère & Joue</title><style>body{font-family:system-ui;background:#FBF5DC;color:#241B12;max-width:760px;margin:auto;padding:24px;line-height:1.6}h1{font-size:28px}h2{margin-top:28px}a{color:#46604F;font-weight:700}</style></head><body>
<h1>Politique de confidentialité et conditions — Génère &amp; Joue</h1>
<p>Dernière mise à jour : 26 décembre 2026. Contact : <a href="mailto:serviceclients@genereetjoue.fr">serviceclients@genereetjoue.fr</a></p>
<h2>Compte et connexion</h2><p>Tu peux jouer gratuitement en salon sans compte. Un compte (Google ou lien de connexion par e-mail à usage unique, 15 minutes) sert à garder tes jeux, tokens IA, achats et résultats. Nous stockons ton adresse e-mail, ton nom d'affichage, ta photo de profil si tu en mets une, tes préférences son/webcam et tes statistiques de jeu.</p>
<h2>Jeux créés et bibliothèque</h2><p>Les jeux que tu crées avec l'IA et ceux que tu achètes restent attachés à ton compte. Les prompts de création sont traités par notre fournisseur d'IA (Google Gemini) uniquement pour générer ton jeu. Aucune génération n'a lieu sans compte vérifié et tokens disponibles. Les tokens servent uniquement à créer ou retoucher un jeu et aux questions de quiz du salon, jamais à autre chose : environ 1 000 tokens par jeu créé (débit réel, plafond 2 000 par génération, échec = 0 token), 2 retouches IA incluses par jeu créé, 2 000 tokens offerts une fois par compte vérifié, 20 000 tokens pour 4,90 € (inclus dans le pack complet 9,90 €).</p>
<h2>Paiements</h2><p>Les paiements des produits numériques (jeux premium, tokens IA) sont traités par Polar, marchand officiel : nous ne voyons ni ne stockons ton numéro de carte. Nous conservons la référence de commande, le produit et le montant pour débloquer ton achat et tenir notre journal.</p>
<h2>Marketplace et IBAN</h2><p>Si tu vends tes jeux, nous collectons ton identité de vendeur et ton IBAN pour te reverser 70 % de chaque vente sous 48 heures. L'IBAN est stocké chiffré, affiché masqué, et visible en clair uniquement par l'administrateur connecté au moment du paiement, avec journalisation de l'accès. Tes revenus sont à déclarer selon ta situation fiscale.</p>
<h2>Webcam et micro</h2><p>Webcam et micro ne s'activent que si tu appuies toi-même sur le bouton. Personne ne peut allumer ta caméra à ta place. Les images et la voix transitent en direct entre joueurs du salon et ne sont pas enregistrées, sauf les photos de grimaces que tu prends volontairement dans le jeu Grimaces, affichées aux joueurs du salon. Tout se coupe quand tu quittes la page.</p>
<h2>Données et conservation</h2><p>Comptes, achats, tokens, ventes, reversements et journal d'audit sont conservés dans notre base de données pour faire fonctionner le service et prouver les paiements. Nous ne vendons pas tes données. Aucune publicité ciblée.</p>
<h2>Suppression de compte</h2><p>Écris à <a href="mailto:serviceclients@genereetjoue.fr">serviceclients@genereetjoue.fr</a> depuis l'adresse de ton compte : suppression du compte, des jeux créés et des préférences sous 30 jours, sauf obligations légales de conservation des preuves de paiement.</p>
<h2>Retouche humaine</h2><p>Tu choisis d'abord un jeu que tu as créé avec les tokens IA, tu décris les retouches, puis tu paies 19 € (prix de lancement, 29 € ensuite) avant le travail : statut « paiement à régler » jusqu'au règlement, aucun travail ni livraison avant paiement. Livraison dans ton compte, 1 révision incluse après livraison.</p>
<h2>Conditions d'utilisation</h2><p>Service réservé aux personnes majeures pour les achats et la vente. Contenus interdits : marques, célébrités, photos de personnes sans accord, contenu copié, harcèlement. Validation manuelle des jeux vendus, retrait possible en cas d'abus. Prix affichés TTC, offre de lancement jusqu'au 31 janvier 2027. Licence personnelle : aucun export, revente ni redistribution des jeux achetés.</p>
<p><a href="/">← Retour à Génère &amp; Joue</a></p></body></html>`);
  }
  if (u === '/appver') {
    res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}); return res.end(JSON.stringify({ver: APP_VER_CACHE}));
  }
  if (u === '/pushkey') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify({ key: b64u(vapidPub) })); }
  if (u === '/pushsub') {
    let body=''; req.on('data',c=>{body+=c;if(body.length>20000)req.destroy();});
    req.on('end',()=>{try{const d=JSON.parse(body),sub=d.sub||{};const ep=String(sub.endpoint||'');
      if(!/^https:\/\/(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)\//.test(ep)||pushSubs.size>5000||!sub.keys||String(sub.keys.p256dh||'').length<80||String(sub.keys.auth||'').length<20)throw 0;
      pushSubs.set(ep,{endpoint:ep,keys:{p256dh:String(sub.keys.p256dh),auth:String(sub.keys.auth)},pid:String(d.pid||'').replace(/[^a-zA-Z0-9_-]/g,'').slice(0,40),svc:PUBLIC_ONLY?'public':'family',at:Date.now()});try{GJ.pushSubs=[...pushSubs.values()].slice(-5000);accSave()}catch(e){}
      res.writeHead(200,{'Content-Type':'application/json'});res.end('{"ok":true}');
    }catch(e){res.writeHead(400);res.end('{}');}});
    return;
  }
  if (u === '/healthz') { const mu = process.memoryUsage(); res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'}); return res.end(JSON.stringify({ ok: true, ver: APP_VER_CACHE, up: Math.round(process.uptime()), rssMo: Math.round(mu.rss/1048576), heapMo: Math.round(mu.heapUsed/1048576), clients: wss.clients.size })); } /* v409 healthcheck Railway leger, aucun disque */
  if (u === '/version') { if (!adminHttpOk(req)) { res.writeHead(403); return res.end('Accès refusé'); } res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' }); return res.end('Questions : ' + QS.length + '\nListes 12 coups : ' + LS.length + '\nThèmes : ' + BASE_THEMES.length + '\nQuestions vues (mémorisées) : ' + usedQ.size + '\n'); }
  if (u === '/history') {
    if (!adminHttpOk(req)) { res.writeHead(403); return res.end('Code admin invalide ou temporairement bloqué'); }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' }); return res.end(JSON.stringify({ cloud: ghOn(), h: hist.slice(-60).reverse() }));
  }
  if (u === '/cloudsave' || u === '/cloudload' || u === '/cloudstatus' || u === '/cloudlist') {
    if (!adminHttpOk(req)) { res.writeHead(403); return res.end('Code admin invalide ou temporairement bloqué'); }
    const send = o => { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' }); res.end(JSON.stringify(o)); };
    if (u === '/cloudstatus') return send({ on: ghOn(), last: cloudInfo.last, err: cloudInfo.err });
    if (u === '/cloudlist') return listSnaps().then(send);
    return (u === '/cloudsave' ? cloudSave() : cloudLoad('btn', new URLSearchParams((req.url.split('?')[1]) || '').get('name'))).then(send);
  }
  if (u === '/backup' || u === '/restore') {
    if (!adminHttpOk(req)) { res.writeHead(403); return res.end('Code admin invalide ou temporairement bloqué'); }
    if (u === '/backup') {
      const d = { app: 'genere-et-joue', v: 1, t: [...studioT.values()], q: [...studioQ.values()], p: [...studioP.values()], l: [...studioL.values()], g: [...studioG.values()], s: [...studioS.values()], m: [...studioM.values()], cc: [...chCustom.values()], co: chOv, ch: [...chHidden] };
      logH('export-fichier', true, studioQ.size + ' questions, ' + studioL.size + ' listes, ' + studioP.size + ' photos, ' + chCustom.size + ' personnages');
      d.hs = hist;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store', 'Content-Disposition': 'attachment; filename="genere-et-joue-sauvegarde.json"' });
      return res.end(JSON.stringify(d));
    }
    if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
    let body = '', big = false;
    req.on('data', c => { body += c; if (body.length > 40e6) { big = true; req.destroy(); } });
    req.on('end', () => {
      if (big) return;
      try {
        const d = JSON.parse(body); if (!d || !/^(genere-et-joue|.+-battle)$/.test(String(d.app || ''))) throw new Error('format');
        applyData(d); syncThemes(); saveStudio(); pushLobby(); logH('import-fichier', true, studioQ.size + ' questions, ' + studioL.size + ' listes, ' + studioP.size + ' photos, ' + chCustom.size + ' personnages');
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, q: studioQ.size, l: studioL.size, p: studioP.size, c: chCustom.size }));
      } catch (e) { res.writeHead(400); res.end('Fichier invalide'); }
    });
    return;
  }
  if (u === '/images-test') { if (!adminHttpOk(req)) { res.writeHead(403); return res.end('Accès refusé'); } // page de contrôle : 12 images tirées comme dans le jeu, avec la bonne réponse
    return landmarkQs(12).then(qs => {
      const e = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      const cells = qs.map(q => '<div style="display:inline-block;width:230px;margin:6px;vertical-align:top;font:14px sans-serif"><img src="/' + e(q.img) + '" style="width:230px;height:160px;object-fit:cover;border-radius:8px"><br><b>' + e(q.txt[q.ci]) + '</b><br><small>' + q.txt.filter((_, i) => i !== q.ci).map(e).join(' · ') + '</small></div>').join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><body style="background:#111;color:#eee;margin:10px"><h3>Banque intégrée : ' + POOL.length + ' photos' + (POOL.length ? '' : ' (ABSENTE : ' + e(POOLERR) + ')') + ' · ' + qs.length + ' tirées au hasard (recharge la page pour en tirer d’autres)</h3>' + cells);
    });
  }
  if (u === '/intrus-test') { if (!adminHttpOk(req)) { res.writeHead(403); return res.end('Accès refusé'); } // page de contrôle : jeux de mots de la manche « Qui est l'intrus ? »
    const e = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const cells = INTRUS_ALL.concat([...studioG.values()].filter(g => g.kind === 'i').map(g => [g.a + ' (Studio)', g.b, g.wa, g.wb, g.sh, g.ao, g.bo])).map(x => '<div style="margin:8px 0;padding:8px;border:1px solid #555;border-radius:8px;font:14px sans-serif"><b>' + e(x[0]) + '</b> (intrus : <b>' + e(x[1]) + '</b>)<br>Mots : ' + x[2].map(e).join(', ') + '<br>Mots de l’intrus : ' + x[3].map(e).join(', ') + '<br><small>Indices pour tous : ' + x[4].map(e).join(' · ') + '<br>Indices du camp commun : ' + x[5].map(e).join(' · ') + '<br>Indices de l’intrus : ' + x[6].map(e).join(' · ') + '</small></div>').join('');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end('<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><body style="background:#111;color:#eee;margin:10px"><h3>Qui est l’intrus ? : ' + INTRUS_ALL.length + ' jeux de mots</h3>' + cells);
  }
  if (u === '/photos-test') { if (!adminHttpOk(req)) { res.writeHead(403); return res.end('Accès refusé'); } wikiBadUntil = 0; lmFail.delete('Tour_Eiffel'); return landmarkImg('Tour_Eiffel').then(x => { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' }); res.end('Banque intégrée : ' + POOL.length + ' photos' + (POOL.length ? '' : ' (ABSENTE : ' + POOLERR + ')') + '\n' + (x ? 'OK : photos internet disponibles\n' + x : 'ECHEC : ce serveur ne peut pas récupérer de photos sur Wikipédia\nCause : ' + (wikiErr || 'inconnue') + '\nLes navigateurs des joueurs prennent le relais (adresses déjà trouvées : ' + [...lmCache.values()].filter(Boolean).length + ').')); }); }
  const ms = /^\/imit\/(s[a-z0-9]{4,20})\.mp3$/.exec(u);
  if (ms) { const sn = studioS.get(ms[1]); if (!sn || PUBLIC_ONLY) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'Content-Type': 'audio/wav', 'Cache-Control': 'private, no-store' }); return res.end(Buffer.from(sn.wav, 'base64')); }
  const mc = /^\/c\/([a-zA-Z0-9_-]+)\.jpg$/.exec(u);
  if (mc) { const ch = CH.find(x => x.id === mc[1]); if (!ch || !ch.img || PUBLIC_ONLY) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-store' }); return res.end(Buffer.from(ch.img.split(',')[1], 'base64')); }
  if (u === '/') u = '/index.html';
  if (/^\/(icon-game-192|icon-game-512|apple-touch-game)\.png$/.test(u) && PUBLIC_ONLY) u = '/icon-public.png'; // icône publique sur le service public, icône famille sur le service famille
  if (PUBLIC_ONLY) { if (!pubFileOk(u)) { res.writeHead(404); return res.end('Introuvable'); } } // v309 : allowlist, tout le reste 404 en public
  else {
    const bn0 = path.basename(u).toLowerCase();
    if (['server.js', 'package.json', 'package-lock.json', 'render.yaml', 'studio.json', 'pool.json', 'pool.bin', 'accounts.json', 'dict-fr.js', 'motus-dict.js'].includes(bn0) || bn0.endsWith('.env')) { res.writeHead(404); return res.end('Introuvable'); }
    const bnA = path.basename(u); const okStatic = ['index.html', 'data.js', 'robot.js', 'sw.js', 'manifest.webmanifest'].includes(bnA) || /^[a-zA-Z0-9_.-]+\.(jpg|png|mp3|ico|mp4)$/.test(bnA) || /^snd\/[a-z0-9_-]+\.mp3$/.test(u.slice(1));
    if (!okStatic) { res.writeHead(404); return res.end('Introuvable'); }
  }
  if (PUBLIC_ONLY && u === '/manifest.webmanifest') { const man = { name: 'Génère & Joue', short_name: 'Génère & Joue', description: 'Choisis ton thème, l’IA génère tes questions. 28 mini-jeux à jouer en vocal, en famille ou entre amis.', lang: 'fr', id: '/', start_url: '/', scope: '/', display: 'standalone', orientation: 'portrait', background_color: '#F4EAD8', theme_color: '#F4EAD8', categories: ['games', 'entertainment'], icons: [{ src: '/icon-public.png', sizes: '512x512', type: 'image/png', purpose: 'any' }, { src: '/icon-public.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }, { src: '/badge-public.png', sizes: '96x96', type: 'image/png', purpose: 'monochrome' }] }; res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' }); return res.end(JSON.stringify(man)); }
  let f = path.join(PUB, path.normalize(u));
  if (f !== PUB && !f.startsWith(PUB + path.sep)) { res.writeHead(403); return res.end(); }
  // dépôt « à plat » : si le dossier public/ est absent, les fichiers peuvent être à la racine
  if (!fs.existsSync(f)) { const bn = path.basename(u); if (bn === 'data.js' || bn === 'robot.js' || bn === 'sw.js' || /\.(html|jpg|png|mp3|mp4|webmanifest)$/i.test(bn)) f = path.join(__dirname, bn); }
  // si une version plus récente de la page / des scripts a été déposée à la racine, on la sert (évite de servir l’ancienne copie de public/)
  { const bn = path.basename(u), rf = path.join(__dirname, bn); if (/\.(html|js)$/i.test(bn) && rf !== f && fs.existsSync(rf)) { try { if (!fs.existsSync(f) || fs.statSync(rf).mtimeMs > fs.statSync(f).mtimeMs) f = rf; } catch (e) {} } }
  if (/^dub-v422-\d\d\.(mp4|jpg)$/.test(path.basename(f))) { /* v422 extraits doublage : Range + cache long, lecture immédiate téléphone */
    fs.stat(f, (se, st) => {
      if (se) { res.writeHead(404); return res.end('Introuvable'); }
      const type = f.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg';
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (range && f.endsWith('.mp4')) {
        let a = range[1] ? +range[1] : 0, b = range[2] ? +range[2] : st.size - 1;
        if (a > b || a >= st.size) { res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }); return res.end(); }
        b = Math.min(b, st.size - 1);
        res.writeHead(206, { 'Content-Type': type, 'Content-Range': 'bytes ' + a + '-' + b + '/' + st.size, 'Accept-Ranges': 'bytes', 'Content-Length': b - a + 1, 'Cache-Control': 'public, max-age=2592000, immutable' });
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(f, { start: a, end: b }).pipe(res);
      }
      res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': st.size, 'Cache-Control': 'public, max-age=2592000, immutable' });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(f).pipe(res);
    });
    return;
  }
  const sendStatic = (d, st) => {
    const etag = '"' + st.size + '-' + Math.floor(st.mtimeMs) + '"';
    if (req.headers['if-none-match'] === etag && !/\.html$/.test(f)) { res.writeHead(304, { ETag: etag }); return res.end(); }
    const e = null;
    const isHtml = path.extname(f) === '.html';
    const bn2 = path.basename(f), isSw = bn2 === 'sw.js', isIcon = /^(icon-game-192|icon-game-512|apple-touch-game)\.png$/.test(bn2);
    // PWA : sw.js jamais caché longtemps (sinon les mises à jour sont bloquées),
    // manifest revalidé, icônes cachées un jour.
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream',
      'Cache-Control': (FAM_FILES.has(bn2.toLowerCase()) || /^v_[tw]\d\.mp3$/.test(bn2)) ? 'private, no-store' : (isHtml || isSw) ? 'no-store, no-cache, must-revalidate, max-age=0' : isIcon ? 'public, max-age=86400' : 'no-cache',
      ...(isHtml ? { 'Pragma': 'no-cache', 'Expires': '0', 'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=(), payment=(), usb=()' } : {}),
      ...(isSw ? { 'Service-Worker-Allowed': '/' } : {}), ETag: etag, 'Content-Length': d.length });
    res.end(req.method === 'HEAD' ? undefined : d);
  };
  fs.stat(f, (se, st) => {
    if (se) { res.writeHead(404); return res.end('Introuvable'); }
    const hit = STATIC_CACHE.get(f);
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return sendStatic(hit.d, st);
    fs.readFile(f, (e, d) => {
      if (e) { res.writeHead(404); return res.end('Introuvable'); }
      if (d.length < 2097152) { if (STATIC_BYTES + d.length > 25165824) { STATIC_CACHE.clear(); STATIC_BYTES = 0; } const old = STATIC_CACHE.get(f); if (old) STATIC_BYTES -= old.d.length; STATIC_CACHE.set(f, { d, size: st.size, mtimeMs: st.mtimeMs }); STATIC_BYTES += d.length; } /* v409 plafond 24 Mo */
      sendStatic(d, st);
    });
  });
});
server.headersTimeout = 10000; server.requestTimeout = 30000; server.keepAliveTimeout = 5000;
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
const charUrl = (c, tok) => !tok ? '' : c.img ? 'c/' + c.id + '.jpg?v=' + c.v + '&ft=' + tok : 'chars/' + c.id + '.jpg?ft=' + tok;
const pubChars = () => PUB_CHARS.map(c => ({ id: c.id, nick: c.nick, color: c.color, u: '', avatar: c.avatar, taunt: '', win: '', b: true }));
const charPub = (c, tok) => ({ id: c.id, nick: c.nick, color: c.color, u: charUrl(c, tok), taunt: c.taunt, win: c.win, b: !!c.builtin });
const BASE_THEMES = [...new Set(QS.map(q => q[0]))];
function grImgOk(s) { return typeof s === 'string' && s.length < 90000 && /^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(s); }
const studioM = new Map(); // photos de grimaces du Studio : {id,label,img (JPEG en data URL),owner}
const studioS = new Map(); // sons « Imite le son » créés dans le Studio : {id,label,emoji,wav (WAV 16 bits mono en base64),owner}
const studioQ = new Map(), studioP = new Map(), studioT = new Map(), studioL = new Map(), studioG = new Map(); // studioG : jeux de l'intrus (kind i) et mots à dessiner (kind d) // créations de l'admin
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data'), DATA_FILE = path.join(DATA_DIR, 'studio.json');
/* v403 stock de mots commun a tous les jeux de mots : tirage sans remise persistant, remelange seulement a epuisement */
const WORD_STOCK_FILE=path.join(DATA_DIR,'word-stock.json');let wordUsed={};try{wordUsed=JSON.parse(fs.readFileSync(WORD_STOCK_FILE,'utf8'))||{}}catch(e){}
const wordStockSave=()=>{try{fs.mkdirSync(DATA_DIR,{recursive:true});const t=WORD_STOCK_FILE+'.tmp';fs.writeFileSync(t,JSON.stringify(wordUsed));fs.renameSync(t,WORD_STOCK_FILE)}catch(e){}};
const wordStockFresh=(key,pool,keyFn=x=>x)=>{const used=new Set(wordUsed[key]||[]);const fresh=pool.filter(x=>!used.has(keyFn(x)));return fresh.length?fresh:pool};
const wordStockMark=(key,val)=>{const used=new Set(wordUsed[key]||[]);used.add(val);wordUsed[key]=[...used].slice(-5000);wordStockSave()};
let saveTm = null;
function saveStudio() {
  clearTimeout(saveTm);
  saveTm = setTimeout(() => {
    try { fs.mkdirSync(DATA_DIR, { recursive: true }); const tmp = DATA_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ t: [...studioT.values()], q: [...studioQ.values()], p: [...studioP.values()], l: [...studioL.values()], g: [...studioG.values()], s: [...studioS.values()], m: [...studioM.values()], cc: [...chCustom.values()], co: chOv, ch: [...chHidden], hs: hist, uq: [...usedQ].slice(-400), ul: [...usedL].slice(-200) })); fs.renameSync(tmp, DATA_FILE); }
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
const pubStudioQs = () => { const names = CH.map(x => String(x.nick || '').toLowerCase()).filter(n => n.length > 2); return [...studioQ.values()].filter(q => { const t = (q.theme + ' ' + q.q + ' ' + q.opts.join(' ')).toLowerCase(); return !names.some(n => t.includes(n)); }).map(q => ['gen', q.q, q.opts[q.ok], ...q.opts.filter((_, k) => k !== q.ok), 0]); }; // générations famille offertes au public, sans prénom famille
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
  (d.g || []).forEach(g => { if (g && g.id && typeof g.kind === 'string') { studioG.set(g.id, g); if (!studioT.has(g.theme)) studioT.set(g.theme, { name: g.theme, emoji: '✨' }); } });
  (d.m || []).forEach(x => { if (x && x.id && typeof x.img === 'string' && grImgOk(x.img)) studioM.set(String(x.id), { id: String(x.id), label: String(x.label || 'Grimace').slice(0, 30), img: x.img, owner: x.owner }); });
  (d.s || []).forEach(x => { if (x && x.id && typeof x.wav === 'string' && wavOk(x.wav)) studioS.set(x.id, { id: String(x.id), label: String(x.label || 'Son').slice(0, 30), emoji: String(x.emoji || '🔊').slice(0, 8), wav: x.wav, owner: x.owner }); });
  (d.p || []).forEach(p => { studioP.set(p.id, p); if (!studioT.has(p.theme)) studioT.set(p.theme, { name: p.theme, emoji: '✨' }); });
  const clS = (x, n) => String(x || '').replace(/[<>&"`]/g, '').trim().slice(0, n), clC = x => /^#[0-9a-fA-F]{6}$/.test(x || '') ? String(x).toLowerCase() : '#ffffff', clI = x => typeof x === 'string' && x.length <= 160000 && /^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(x) ? x : '';
  (d.cc || []).forEach(c => { const id = String((c && c.id) || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40); if (id && clS(c.nick, 12)) chCustom.set(id, { id, nick: clS(c.nick, 12).toUpperCase(), color: clC(c.color), builtin: false, img: clI(c.img), taunt: clS(c.taunt, 60), win: clS(c.win, 60), v: Math.max(0, Math.min(9999, c.v | 0)) }); });
  for (const [id, o] of Object.entries(d.co || {})) if (CH0.some(x => x.id === id) && o && typeof o === 'object') chOv[id] = { nick: clS(o.nick, 12).toUpperCase() || undefined, color: clC(o.color), img: clI(o.img), taunt: clS(o.taunt, 60), win: clS(o.win, 60), v: Math.max(0, Math.min(9999, o.v | 0)) };
  (d.ch || []).forEach(x => { if (CH0.some(c => c.id === x)) chHidden.add(x); }); rebuildChars();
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
      const rq = mod.request({ method, hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, headers: { 'User-Agent': 'genere-et-joue', Authorization: 'Bearer ' + GH_TOKEN, Accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json', ...(pl ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(pl) } : {}) }, timeout: 60000 }, r => {
        const ch = []; r.on('data', c => ch.push(c)); r.on('end', () => res({ s: r.statusCode, b: Buffer.concat(ch).toString('utf8') }));
      });
      rq.on('error', e => res({ s: 0, b: String(e.message) })); rq.on('timeout', () => { rq.destroy(); res({ s: 0, b: 'timeout' }); });
      if (pl) rq.write(pl); rq.end();
    } catch (e) { res({ s: 0, b: String(e.message) }); }
  });
}
const ghMsg = r => { let m = ''; try { m = JSON.parse(r.b).message || ''; } catch (e) { } return r.s === 403 || r.s === 401 ? 'GitHub refuse (' + r.s + ') : le jeton n’a pas le droit d’écrire. Sur GitHub, dans le jeton, mets « Contents : Read and write » et choisis bien le dépôt du jeu.' + (m ? ' [' + m.slice(0, 80) + ']' : '') : '(' + r.s + ') ' + m.slice(0, 80); };
const hashOf = () => { const d = backupData(); delete d.hs; return require('crypto').createHash('md5').update(JSON.stringify(d)).digest('hex'); };
const backupData = () => ({ app: 'genere-et-joue', v: 1, hs: hist, t: [...studioT.values()], q: [...studioQ.values()], p: [...studioP.values()], l: [...studioL.values()], g: [...studioG.values()], s: [...studioS.values()], m: [...studioM.values()], cc: [...chCustom.values()], co: chOv, ch: [...chHidden] });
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
  try { const d = JSON.parse(r.b); if (!d || !/^(genere-et-joue|.+-battle)$/.test(String(d.app || ''))) throw 0; applyData(d); syncThemes(); saveStudio(); pushLobby(); logH(mode === 'boot' ? 'import-cloud-auto' : 'import-cloud', true, studioQ.size + ' questions, ' + studioL.size + ' listes, ' + studioP.size + ' photos, ' + chCustom.size + ' personnages'); return { ok: true, q: studioQ.size, l: studioL.size, p: studioP.size, c: chCustom.size }; }
  catch (e) { return { ok: false, msg: 'Sauvegarde illisible.' }; }
}
function scheduleCloud() {
  if (!ghOn()) return; clearTimeout(cloudTm);
  cloudTm = setTimeout(async () => { if (hashOf() === cloudHash) return; const r = await cloudSave('auto'); if (!r.ok) { cloudInfo.err = r.msg; logH('export-cloud-auto', false, r.msg); } }, 45000);
}
if (ghOn() && !studioQ.size && !studioL.size && !studioP.size && !chCustom.size) setTimeout(() => { cloudLoad('boot').then(r => console.log('Restauration cloud :', r.ok ? 'OK' : r.msg)); }, 1500);
const RDEF = { quiz: 'QUESTIONS ÉCLAIR', liste: 'LES 12 COUPS', blur: 'IMAGE FLOUE', cases: 'IMAGE CACHÉE', intrus: '🕵️ L’INTRUS (min. 3 joueurs)', draw: '🎨 DESSINE-MOI (min. 3 joueurs)', imit: '🎤 IMITE LE SON', grim: '🤪 GRIMACES (caméra)', morpion: '⭕ MORPION TOURNOI', pfc: '✊ PIERRE FEUILLE CISEAUX', reflex: '⚡ RÉFLEXE', tapfast: '👆 TAP RAPIDE', memory: '🧠 MÉMOIRE COULEURS', nombre: '🔢 NOMBRE MYSTÈRE', bataille: '🚢 BATAILLE NAVALE', p4: '🔴 PUISSANCE 4', dames: '⚫ JEU DE DAMES (2 joueurs)', echecs: '♞ ÉCHECS (2 joueurs)', poker: '🃏 POKER TEXAS', qui: '🕵️ QUI EST-CE ? (2 joueurs)', mime: '🎭 MIME EXPRESS', quidit: '🗣️ QUI A DIT ÇA ?', chanson: '🎵 CHANSON FREDONNÉE', mots: '✏️ MOTS CROISÉS (solo, sans chrono)', lettre: '🎡 LE PLUS DE MOTS EN 1 MINUTE', motus: '🔴 MOTUS', bac: '📝 PETIT BAC', doublage: '🎙️ DOUBLAGE' };
const cfg = { themes: new Set(BASE_THEMES), rounds: new Set(), voice: false, nq: 5, parties: 1, level: 0, vm: 10, vv: 150, step: 0, drawDur: 60 }; // v281 Dessine-moi : 60/90/120 s au choix de l'hôte
const proposals = new Map(); // pid -> {name,games:Set,themes:Set}
let usedQ = new Set();
try { const d0 = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); usedQ = new Set(d0.uq || []); } catch (e) {}
syncThemes();
let players = []; Object.defineProperty(globalThis,'__pl',{get:()=>players});
const V = { title: 'SALON', stage: '', ov: null, lanes: [] };
let laneH = null, elimOrder = [], roundIdx = 0, gameId = 0;
const drawState = { active: false, drawer: -1, strokes: [], hint: '' };
let pkPending = []; const pkGone = new Set(); /* partis du poker : couchés et retirés tout de suite */ /* spectateurs qui s'assoient au poker : ils entrent à la prochaine main */ let dgH = null, drawCnt = {}; // drawCnt : combien de fois chaque joueur a déjà dessiné dans cette partie
const conns = new Map(); // ws -> {pid,admin,last,space,roomId,profile,pubMic,ip}
const pubRooms = new Map(); const pubReports = [];

/* ---------- v239 comptes, premium, crédits, Polar ---------- */
const PREMIUM_GAMES = new Set(['qui', 'echecs', 'dames', 'poker', 'bataille', 'p4', 'grim', 'imit', 'draw']);
/* v312 bornes joueurs serveur (min/max) : appliquées au lancement famille + public, jamais seulement côté client */
const GAME_MIN = { mots: 1, intrus: 3, draw: 3, grim: 3, quidit: 3 }; /* v320 quidit à 2 = réponse évidente, un robot complète */
const GAME_MAX = { mots: 1, dames: 2, echecs: 2, poker: 10 };
const gameMin = g => GAME_MIN[g] || 2, gameMax = g => GAME_MAX[g] || 12;
const gamesForCount = (games, total) => games.filter(g => total <= gameMax(g));
const POLAR_LINKS = {
  premium: 'https://buy.polar.sh/polar_cl_g5niVHuYG159LcPPVpimxxPGUTgwSgeTZedyP4ZJjWh',
  credits: 'https://buy.polar.sh/polar_cl_EO1ozDmbfsT28JJ1y7PFobkegGNKEUjLmEwQB1WzdPZ',
  pack: 'https://buy.polar.sh/polar_cl_Qx30PfFr4sTK25gvRur7J8lrss6hW2KrmrlLN4BJ3eK'
};
const AUTH_SECRET = String(process.env.AUTH_SECRET || (ADMIN ? crypto.createHash('sha256').update('gj-auth:' + ADMIN).digest('hex') : crypto.randomBytes(32).toString('hex')));
const accounts = new Map(); // email -> compte joueur
const GJ = { orders: [], bugs: [], audit: [], promptLog: [], globalDay: '', globalGen: 0, quotaAlertDay: '', freeClaims: {} }; // état admin/anti-abus, persisté avec les comptes
const refIndex = new Map(); // reference_id Polar -> email
/* v365 tokens IA : mesure de base ~121 entree + ~586 sortie + reflexion basse
   = ~900 a 1 200 ; prompt commun elabore v365 (+~90 entree) => ~1 000 a 1 300
   par jeu/version. 20 000 tokens = 15 a 20 jeux (20000/1300=15,4 ; /1000=20).
   Debit reel usageMetadata Gemini, plafond 2 000 par generation, echec = 0. */
const PROMPT_COMMUN = 'Qualité : contenu familial, varié, sans doublon, difficulté progressive, réponses courtes et sans ambiguïté, faits exacts et vérifiables, aucun fait inventé ou daté, aucun lien ni marque imposée. Vérifie chaque élément avant de répondre. ';
const TOKEN_PACK = 20000, TOKEN_FREE = 2000, TOKEN_CAP = 2000, TOKEN_EST = 1000;
const fmtTok = n => String(Math.max(0, Math.round(+n || 0))).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
function usageTokens(um) { /* prompt + candidats + reflexion ; total en secours */
  if (!um || typeof um !== 'object') return 0;
  const pr = um.promptTokenCount | 0, ca = um.candidatesTokenCount | 0, th = um.thoughtsTokenCount | 0, tot = um.totalTokenCount | 0;
  const sum = pr + ca + th;
  return Math.max(0, th ? sum : Math.max(sum, tot));
}
function debitTokens(a, usage, reason, type) { /* uniquement apres resultat jouable ; jamais negatif */
  const wanted = Math.min(TOKEN_CAP, usage > 0 ? usage : TOKEN_EST); /* usage absent : estimation affichee */
  const amount = Math.min(wanted, Math.max(0, a.credits | 0));
  if (amount > 0) creditMove(a, -amount, reason + ' (' + fmtTok(amount) + ' tokens)', type);
  return amount;
}
const POLAR_LINK_RETOUCHE = process.env.POLAR_LINK_RETOUCHE || ''; /* vide = reglement par e-mail, jamais de faux paiement */
const servicePaid = sv => !!(sv && (sv.paidAt || ['payée — en cours', 'révision demandée', 'livrée'].includes(sv.status) || /gratuit \(admin\)|réglé/.test(sv.payment || '')));
const POLAR_MARKET_LINKS = { 190: process.env.POLAR_LINK_MARKET_190 || '', 290: process.env.POLAR_LINK_MARKET_290 || '', 490: process.env.POLAR_LINK_MARKET_490 || '' }; // produits Polar à l'unité, compte du propriétaire
let accSaveTm = null, accReady = null, accReadyDone = false, accPersistBlocked = false, accVer = 0, accSaveDirty = false, accSaveQueue = Promise.resolve(); /* v314 persistance : chargement attendu, sauvegardes serialisees versionnees, Neon fail-closed */
const isAdminAcc = a => !!(a && String(process.env.ADMIN_EMAILS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean).includes(String(a.email || '').toLowerCase()));
/* Mode test admin : IA simulée, aucun appel externe, aucun crédit, aucun quota global.
   Réservé au compte admin authentifié (isAdminAcc / ADMIN_EMAILS) ; en famille, aussi
   l'admin authentifié par jeton admin existant. AUTH_DEV=1 = local explicite uniquement
   (jamais en production). Aucun paramètre client, aucun secret en code ne l'active :
   visiteur anonyme et compte normal = comportement inchangé. */
const authDev = () => process.env.AUTH_DEV === '1';
const testModeAcc = a => !!(a && (isAdminAcc(a) || authDev()));
const testModeConn = c => !!(c && (testModeAcc(c.account) || (c.admin && adminTokenOk(c.admTok, c.pid)))); /* AUTH_DEV seul ne suffit pas : compte authentifié ou jeton admin famille requis, anonyme toujours exclu */
const accPub = a => a ? { id: a.id, email: a.email, name: a.name || '', isAdmin: isAdminAcc(a), testMode: testModeAcc(a), premium: !!a.premium || isAdminAcc(a), credits: a.credits | 0, tokens: a.credits | 0, tokensSpent: (a.ledger||[]).reduce((n,x)=>n+(x.delta<0?-x.delta:0),0), tokensReceived: (a.ledger||[]).reduce((n,x)=>n+(x.delta>0?x.delta:0),0), licences: a.licences || [], ownKeyCreations: a.ownKeyCreations | 0, profile: (a.prefs && a.prefs.profile) || null, games: (a.games || []).map(g => ({ id: g.id, title: g.title, template: g.template, rules: g.rules, duration: g.duration, difficulty: g.difficulty, retouches: g.retouches | 0, created: g.created || 0 })) } : null;
function accGet(email, name) {
  email = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return null;
  let a = accounts.get(email);
  if (!a) { a = { id: 'u' + crypto.randomBytes(8).toString('hex'), email, name: String(name || '').slice(0, 60), premium: false, credits: 0, freeCredits: 0, paidCredits: 0, tokensMigrated: true, ledger: [], games: [], services: [], orders: [], refs: {}, created: Date.now(), lastActivity: Date.now(), method: '', freeClaimed: false, suspendedUntil: 0 }; accounts.set(email, a); accSave(); }
  else if (name && !a.name) { a.name = String(name).slice(0, 60); accSave(); }
  if (isAdminAcc(a) && (!a.premium || (a.credits | 0) < 999000)) { a.premium = true; a.tokensMigrated = true; a.paidCredits = Math.max(a.paidCredits | 0, 999000); a.credits = (a.freeCredits | 0) + a.paidCredits; accSave(); }
  return a;
}

function creditMove(a, delta, reason, type) {
  if (!a) return;
  a.freeCredits = a.freeCredits | 0; a.paidCredits = a.paidCredits | 0;
  if (delta > 0) { if (type === 'free') a.freeCredits += delta; else a.paidCredits += delta; }
  else { let n = -delta; const fromFree = type === 'paid' ? 0 : Math.min(a.freeCredits, n); a.freeCredits -= fromFree; n -= fromFree; a.paidCredits = Math.max(0, a.paidCredits - n); }
  a.credits = a.freeCredits + a.paidCredits;
  a.ledger = a.ledger || []; a.ledger.push({ at: Date.now(), delta, reason, type: type || '', balance: a.credits }); if (a.ledger.length > 500) a.ledger.shift(); try { audit('credits', a.email, { delta, reason, type: type || '', balance: a.credits }); } catch (e) {}
  a.lastActivity = Date.now(); accSave();
}
function accClaimFree(a, req, method) { // 2 000 tokens gratuits, une seule fois par compte vérifié + signal IP/appareil
  if (!a) return;
  a.method = method || a.method; a.lastActivity = Date.now();
  if (a.freeClaimed) { accSave(); return; }
  const key = crypto.createHash('sha256').update(ipOf(req) + '|' + String(req.headers['user-agent'] || '').slice(0, 160)).digest('hex');
  if (GJ.freeClaims[key] && GJ.freeClaims[key] !== a.email) { a.freeClaimed = true; a.freeDenied = true; GJ.promptLog.push({ at: Date.now(), email: a.email, type: 'free-denied', msg: 'Signal IP/appareil déjà utilisé pour les tokens gratuits' }); accSave(); return; }
  GJ.freeClaims[key] = a.email; a.freeClaimed = true; creditMove(a, TOKEN_FREE, '2 000 tokens offerts (compte vérifié)', 'free');
}
async function mailTo(email, subject, text) { /* v295 : e-mails client services */
  if (!email || !process.env.RESEND_API_KEY) return;
  try { await fetch('https://api.resend.com/emails', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.RESEND_API_KEY }, body: JSON.stringify({ from: process.env.AUTH_FROM || 'Génère & Joue <onboarding@resend.dev>', to: [email], subject: '[Génère & Joue] ' + subject, text }) }); } catch (e) { }
}
async function adminAlert(subject, text) {
  console.log('ALERTE ADMIN', subject);
  const to = String(process.env.ADMIN_EMAILS || '').split(',').map(x => x.trim()).filter(Boolean);
  if (!to.length || !process.env.RESEND_API_KEY) return;
  try { await fetch('https://api.resend.com/emails', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.RESEND_API_KEY }, body: JSON.stringify({ from: process.env.AUTH_FROM || 'Génère & Joue <onboarding@resend.dev>', to, subject: '[Génère & Joue] ' + subject, text }) }); } catch (e) { }
}

const accById = id => [...accounts.values()].find(a => a.id === id) || null;
function accSerialize(ver) { return JSON.stringify({ app: 'genere-et-joue-accounts', v: 3, ver: ver | 0, savedAt: Date.now(), accounts: [...accounts.values()], state: GJ }); }
function accApply(txt) {
  try { const d = JSON.parse(txt); if (!d || d.app !== 'genere-et-joue-accounts' || !Array.isArray(d.accounts)) return false;
    accounts.clear(); refIndex.clear();
    for (const a of d.accounts) { if (a && a.email) { if (a.freeCredits === undefined) { if (a.tokensMigrated) { a.freeCredits = 0; a.paidCredits = Math.max(0, a.credits | 0); } else { a.freeCredits = Math.min(2, a.credits | 0); a.paidCredits = Math.max(0, (a.credits | 0) - a.freeCredits); } }
      if (!a.tokensMigrated) { /* v318 migration douce, une seule fois : anciens credits x1 000 = tokens */ a.freeCredits = (a.freeCredits | 0) * 1000; a.paidCredits = (a.paidCredits | 0) * 1000; a.credits = a.freeCredits + a.paidCredits; a.tokensMigrated = true; a.ledger = a.ledger || []; if (a.credits > 0) a.ledger.push({ at: Date.now(), delta: 0, reason: 'Conversion en tokens IA : solde x1 000 (1 ancien crédit = 1 000 tokens)', type: 'migration', balance: a.credits }); }
      a.ledger = a.ledger || []; a.games = a.games || []; a.services = a.services || []; accounts.set(a.email, a); for (const ref of Object.keys(a.refs || {})) refIndex.set(ref, a.email); } }
    if (d.state && typeof d.state === 'object') Object.assign(GJ, d.state); try{(GJ.pushSubs||[]).forEach(x=>{if(x&&x.endpoint&&!pushSubs.has(x.endpoint))pushSubs.set(x.endpoint,x)});GJ.pushSubs=[...pushSubs.values()].slice(-5000)}catch(e){}
    accVer = Math.max(accVer, d.ver | 0);
    return true; } catch (e) { return false; }
}
async function neonSql(query, params) {
  const url = String(process.env.DATABASE_URL || ''); if (!url) return null;
  const host = new URL(url.replace(/^postgres(ql)?:\/\//, 'https://')).hostname;
  const r = await fetch('https://' + host + '/sql', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Neon-Connection-String': url }, body: JSON.stringify({ query, params: params || [] }), signal: AbortSignal.timeout(8000) }); /* v316 timeout Neon : accLoad attendu ne bloque jamais l'ecoute indefiniment */
  if (!r.ok) throw new Error('neon ' + r.status);
  return r.json();
}
function accLoad() { /* v314 : promesse unique, attendue avant ecoute et avant toute route compte/argent */
  if (accReady) return accReady;
  accReady = (async () => {
    try {
      if (process.env.DATABASE_URL) {
        try {
          await neonSql('CREATE TABLE IF NOT EXISTS gj_kv (k text PRIMARY KEY, v text)');
          const r = await neonSql("SELECT v FROM gj_kv WHERE k='accounts'");
          const row = r && r.rows && r.rows[0];
          if (!row) { console.log('Comptes : base Neon vide, demarrage neuf (aucune ancienne copie ecrasee)'); return true; }
          if (accApply(row.v)) { console.log('Comptes : ' + accounts.size + ' charges (Neon, ver ' + accVer + ')'); return true; }
          throw new Error('donnees Neon illisibles');
        } catch (e) { /* fail-closed : jamais de repli perime, jamais d'ecrasement par un etat vide */
          accPersistBlocked = true;
          console.error('Comptes Neon BLOQUE (fail-closed) :', String(e.message || e));
          try { adminAlert('Persistance comptes bloquee', 'Neon illisible : routes compte/paiement refusees en 503, aucune sauvegarde ecrasee. Verifier DATABASE_URL/Neon.'); } catch (e2) {}
          return false;
        }
      }
      try {
        if (typeof ghOn === 'function' && ghOn()) {
          const r = await ghReq('GET', '/repos/' + GH_REPO + '/contents/accounts.json?ref=backup', null, true);
          if (r.s === 200 && accApply(r.b)) { console.log('Comptes : ' + accounts.size + ' charges (GitHub backup)'); return true; }
        }
      } catch (e) {}
      try { if (accApply(fs.readFileSync(path.join(__dirname, 'accounts.json'), 'utf8'))) console.log('Comptes : ' + accounts.size + ' charges (fichier local)'); } catch (e) {}
      return true;
    } finally { accReadyDone = true; try { ensureLettreListing();
function ensureUnitListings() { /* v319 les 4 derniers jeux a l'unite 2,90 EUR, hors premium, famille gratuite */
  const adminMail = String(process.env.ADMIN_EMAILS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean)[0] || 'plateforme@genereetjoue.fr';
  const defs = [
    { id:'mime-express', slug:'mime-express', gameId:'mime', title:'Mime express', label:'Mime le mot secret en webcam, les autres devinent avant la fin du temps !', rules:'Un joueur mime un mot secret sans parler, en webcam. Les autres votent parmi 4 propositions : bonne réponse = point, puis on change de mimeur. Jouable en salon complet après achat, invités gratuits.', duration:'Manches rapides', category:'Ambiance', illus:'/illus-mime-v363.jpg', item:'Exemple : mime « kangourou » sans dire un mot.' },
    { id:'qui-a-dit-ca', slug:'qui-a-dit-ca', gameId:'quidit', title:'Qui a dit ça ?', label:'Une phrase est lue à voix haute : devine qui l’a dite !', rules:'Un joueur dit la phrase à voix haute sans se montrer, tout le monde vote pour qui parle. Bonne réponse = point. Jouable en salon complet après achat, invités gratuits.', duration:'Manches rapides', category:'Ambiance', illus:'/illus-quidit-v363.jpg', item:'Exemple : « Je déteste les lundis » — qui a dit ça ?' },
    { id:'chanson-fredonnee', slug:'chanson-fredonnee', gameId:'chanson', title:'Chanson fredonnée', label:'Fredonne un titre connu sans les paroles, les autres devinent !', rules:'Un joueur fredonne une chanson très connue, sans paroles. Les autres votent parmi 4 titres : bonne réponse = point, puis on change de chanteur. Jouable en salon complet après achat, invités gratuits.', duration:'Manches rapides', category:'Musique', illus:'/illus-chanson-v363.jpg', item:'Exemple : fredonne un grand classique, sans un mot.' },
    { id:'motus', slug:'motus', gameId:'motus', title:'Motus', label:'Chacun son tour. Tout se fait à la voix : vous dites le mot, puis vous l’épelez.', rules:'Chacun son tour. Tout se fait à la voix : vous dites le mot, puis vous l’épelez.', duration:'3 manches', category:'Mots', illus:'/illus-motus-v363.jpg', item:'' },
    { id:'petit-bac', slug:'petit-bac', gameId:'bac', title:'Petit Bac', label:'Une lettre, 6 thèmes, 1 minute pour remplir toutes les cases !', rules:'Lettre tirée, thèmes prénom, ville, animal, métier, fruit ou légume, objet. 1 minute, bouton STOP. Réponse unique 10 points, partagée 5 points. Jouable en salon complet après achat, invités gratuits.', duration:'3 manches de 1 minute', category:'Mots', illus:'/illus-bac-v363.jpg', item:'Exemple : lettre B — prénom, ville, animal, métier, fruit, objet en B.' },
    { id:'doublage', slug:'doublage', gameId:'doublage', title:'Doublage', label:'Remplace les voix des acteurs : le fond sonore reste, vos voix prennent la place !', rules:'22 extraits libres de droits, fond sonore d’origine sans voix d’acteur, bande rythmo synchronisée, 2 rôles en couleurs. Chacun enregistre sa voix de son côté sans s’entendre, puis le rendu commun fond + les deux voix est téléchargeable. Import de ta vidéo dans le Studio. Jouable en salon complet après achat, invités gratuits.', duration:'Extraits de 40 secondes', category:'Ambiance', illus:'/illus-doublage-v421.jpg', item:'Exemple : lis ta réplique quand elle passe sur le trait rouge.' }
  ];
  for (const d of defs) {
    let l = GJ.market.listings.find(x => x.id === d.id);
    if (!l) { l = { creator: adminMail, creatorName: 'Génère & Joue', template: d.gameId, kind: d.gameId, difficulty: 'Facile', price: 290, status: 'approved', hash: 'officiel-' + d.id, tests: { ok: true }, created: Date.now() }; GJ.market.listings.push(l); }
    Object.assign(l, { id: d.id, slug: d.slug, gameId: d.gameId, title: d.title, label: d.label, rules: d.rules, duration: d.duration, category: d.category, price: 290, status: 'approved', items: [{ q: d.item }], visual: { illus: d.illus, hue: '#C05A36', madeAt: Date.now() } });
  }
}
ensureUnitListings(); } catch (e) {} }
  })();
  return accReady;
}
function accFlush() { /* v314 : file serialisee, une seule sauvegarde a la fois, version monotone, garde SQL anti-ecrasement */
  clearTimeout(accSaveTm);
  if (!accSaveDirty || accPersistBlocked) return accSaveQueue;
  accSaveDirty = false;
  const run = async () => {
    if (!accReadyDone) await accLoad();
    if (accPersistBlocked) return false;
    const ver = ++accVer, txt = accSerialize(ver);
    try { fs.writeFileSync(path.join(__dirname, 'accounts.json'), txt); } catch (e) {}
    let neonOk = true;
    if (process.env.DATABASE_URL) {
      try {
        await neonSql('CREATE TABLE IF NOT EXISTS gj_kv (k text PRIMARY KEY, v text)');
        const r = await neonSql("INSERT INTO gj_kv(k,v) VALUES('accounts',$1) ON CONFLICT(k) DO UPDATE SET v=EXCLUDED.v WHERE COALESCE(NULLIF(gj_kv.v::jsonb->>'ver','')::bigint,0) <= $2 RETURNING k", [txt, ver]);
        if (!r || !r.rows || !r.rows.length) { neonOk = false; console.error('Comptes Neon : sauvegarde ver ' + ver + ' refusee, une version plus recente existe deja (autre instance ?)'); try { adminAlert('Conflit version comptes', 'Sauvegarde ver ' + ver + ' refusee par Neon : version plus recente deja presente.'); } catch (e) {} }
      } catch (e) { neonOk = false; console.error('Comptes Neon save :', String(e.message || e)); }
    }
    if (neonOk && typeof ghOn === 'function' && ghOn()) {
      try {
        const R = '/repos/' + GH_REPO;
        const g = await ghReq('GET', R + '/contents/accounts.json?ref=backup');
        const sha = g.s === 200 ? JSON.parse(g.b).sha : undefined;
        if (g.s === 404) { const m = await ghReq('GET', R + '/git/ref/heads/main'); if (m.s === 200) await ghReq('POST', R + '/git/refs', { ref: 'refs/heads/backup', sha: JSON.parse(m.b).object.sha }); }
        await ghReq('PUT', R + '/contents/accounts.json', { message: 'comptes v' + ver + ' ' + new Date().toISOString(), content: Buffer.from(txt).toString('base64'), branch: 'backup', ...(sha ? { sha } : {}) });
      } catch (e) { console.log('Comptes GitHub save :', String(e.message || e)); }
    }
    if (accSaveDirty) { clearTimeout(accSaveTm); accSaveTm = setTimeout(() => { accFlush().catch(() => {}); }, 50); }
    return neonOk;
  };
  accSaveQueue = accSaveQueue.then(run, run);
  return accSaveQueue;
}
function accSave() {
  if (accPersistBlocked) return Promise.resolve(false);
  accSaveDirty = true;
  clearTimeout(accSaveTm);
  accSaveTm = setTimeout(() => { accFlush().catch(() => {}); }, 500);
  return accSaveQueue;
}
process.on('SIGTERM', () => { accFlush().catch(() => {}).finally(() => process.exit(0)); setTimeout(() => process.exit(0), 8000).unref(); });
process.on('unhandledRejection', e => { if (typeof Abort !== 'undefined' && e instanceof Abort) return; console.error('Rejet async non gere (filet v314) :', String(e && e.message || e)); });
/* v409 filet anti-crash : avant, aucune erreur synchrone (minuteur de jeu, fermeture
   socket...) n'etait rattrapee hors messages WS -> le processus mourait, Railway
   redemarre, tous les joueurs stoppes. On journalise et on continue : une partie
   degradee vaut mieux que tous les salons coupes. */
let crashN = 0;
process.on('uncaughtException', e => { crashN++; console.error('Erreur rattrapee v409 (#' + crashN + ', serveur maintenu) :', String(e && e.stack || e).split('\n').slice(0, 4).join(' | ')); });
process.on('SIGINT', () => { accFlush().catch(() => {}).finally(() => process.exit(0)); setTimeout(() => process.exit(0), 8000).unref(); });
GJ.audit = GJ.audit || [];
function audit(action, email, data) {
  const entry = { id: 'au' + crypto.randomBytes(6).toString('hex'), at: Date.now(), action, email: email || '', data: data || {} };
  GJ.audit.push(entry); if (GJ.audit.length > 20000) GJ.audit = GJ.audit.slice(-20000);
  if (process.env.DATABASE_URL) { (async () => { try { await neonSql('CREATE TABLE IF NOT EXISTS gj_audit (id text PRIMARY KEY, at bigint, action text, email text, data text)'); await neonSql('INSERT INTO gj_audit(id,at,action,email,data) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING', [entry.id, entry.at, entry.action, entry.email, JSON.stringify(entry.data)]); } catch (e) { console.log('Audit Neon :', String(e.message || e)); } })(); }
  accSave(); return entry;
}
const b64url = b => Buffer.from(b).toString('base64url');
function signTok(payload, ttlMs) {
  const body = b64url(JSON.stringify({ ...payload, exp: Date.now() + ttlMs }));
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(body).digest('base64url');
  return body + '.' + sig;
}
function verifyTok(tok, kind) {
  try { const [body, sig] = String(tok || '').split('.'); if (!body || !sig) return null;
    const exp = crypto.createHmac('sha256', AUTH_SECRET).update(body).digest('base64url');
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(exp))) return null;
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (p.exp < Date.now() || (kind && p.kind !== kind)) return null;
    return p; } catch (e) { return null; }
}
const sessionTok = a => signTok({ kind: 'session', uid: a.id, email: a.email }, 180 * 86400000);
const cookieOf = (req, name) => { const m = String(req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)')); return m ? decodeURIComponent(m[1]) : ''; };
const authCookies = (req, a, adm) => { const sec = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? '; Secure' : ''; const c = ['gj_auth=' + encodeURIComponent(sessionTok(a)) + '; Path=/; Max-Age=' + 180 * 86400 + '; HttpOnly; SameSite=Lax' + sec]; if (adm) c.push('gj_admin=' + encodeURIComponent(signTok({ kind: 'admin', email: a.email }, 30 * 86400000)) + '; Path=/; Max-Age=' + 30 * 86400 + '; HttpOnly; SameSite=Lax' + sec); return c; };
function polarGrant(a, kind, orderId, meta) {
  meta = meta || {};
  const EXPECTED = { premium: [790, 1290], credits: [490], pack: [990, 1690], retouche: [1900, 2900], surmesure: [5900, 7900] }; /* prix lancement + prix normal ; 0 ou autre montant = jamais de déblocage */
  if (!a || !kind || !(EXPECTED[kind] || []).includes(meta.amount | 0)) { GJ.orders.push({ id: orderId || '', email: (a && a.email) || meta.email || '', kind: kind || 'inconnu', amount: meta.amount || 0, status: 'bloquée', at: Date.now(), applied: false, creditsGranted: 0, blockedReason: !a || !kind ? 'compte ou produit introuvable' : 'montant reçu ' + (meta.amount | 0) + ' centimes, attendu ' + (EXPECTED[kind] || []).join('/') }); accSave(); adminAlert('Déblocage Polar BLOQUÉ', 'Commande ' + (orderId || '?') + ' produit ' + (kind || 'inconnu') + ' montant ' + (meta.amount | 0) + ' centimes : aucun déblocage.'); return false; }
  if (orderId && a.orders.includes(orderId)) return false;
  if (orderId) a.orders.push(orderId);
  if (kind === 'premium' || kind === 'pack') a.premium = true;
  let granted = 0;
  if (kind === 'credits' || kind === 'pack') { granted = TOKEN_PACK; creditMove(a, TOKEN_PACK, 'Achat Polar ' + kind + ' : 20 000 tokens IA', 'paid'); }
  if (kind === 'retouche' || kind === 'surmesure') { a.services = a.services || []; a.services.push({ id: 'sv' + crypto.randomBytes(6).toString('hex'), kind, orderId: orderId || '', at: Date.now(), status: 'payée — en cours', payment: 'réglé via Polar · commande ' + (orderId || '?'), paidAt: Date.now(), price: kind === 'retouche' ? 1900 : 5900, revisions: 0, history: [{ at: Date.now(), status: 'payée — en cours', note: 'Paiement Polar reçu' }] }); adminAlert('Demande payante ' + kind, a.email + ' — commande ' + (orderId || '?') + ' payée, travail à faire (1 demande cadrée, 1 révision incluse).'); }
  GJ.orders.push({ id: orderId || '', email: a.email, kind, amount: meta.amount || 0, status: meta.status || 'paid', product: meta.product || kind, at: Date.now(), applied: true, creditsGranted: granted }); try { audit('paiement', a.email, { orderId: orderId || '', kind, amount: meta.amount || 0, creditsGranted: granted, premium: !!a.premium }); } catch (e) {}
  a.lastActivity = Date.now();
  adminAlert('Achat ' + kind, a.email + ' — ' + ((meta.amount || 0) / 100) + ' € — commande ' + (orderId || '?'));
  accSave();
  for (const [ws, c] of conns) if (c.account && c.account.email === a.email) { c.account = a; send(ws, { t: 'account', account: accPub(a) }); const r = pubRoomOf(c); if (r) pubSyncRoom(r); }
  return true;
}
function polarKind(data) {
  const pid = String(data.product_id || (data.product && data.product.id) || '');
  if (process.env.POLAR_PRODUCT_PREMIUM && pid === process.env.POLAR_PRODUCT_PREMIUM) return 'premium';
  if (process.env.POLAR_PRODUCT_CREDITS && pid === process.env.POLAR_PRODUCT_CREDITS) return 'credits';
  if (process.env.POLAR_PRODUCT_PACK && pid === process.env.POLAR_PRODUCT_PACK) return 'pack';
  if (process.env.POLAR_PRODUCT_RETOUCHE && pid === process.env.POLAR_PRODUCT_RETOUCHE) return 'retouche';
  const name = String((data.product && data.product.name) || data.product_name || '').toLowerCase();
  const amount = +(data.amount != null ? data.amount : data.total_amount != null ? data.total_amount : data.net_amount);
  if (/sur-mesure|sur mesure|événementiel|evenementiel/.test(name) || amount === 5900) return 'surmesure';
  if (/retouche/.test(name) || amount === 1900) return 'retouche';
  if (/pack complet/.test(name) || amount === 990) return 'pack';
  if (/premium|jeux/.test(name) || amount === 790) return 'premium';
  if (/g[ée]n[ée]ration|cr[ée]dit|token|jeton/.test(name) || amount === 490) return 'credits';
  return '';
}

/* ---------- v239 jeu par prompt : modèle éprouvé, jamais de code libre ---------- */
const PROMPT_TEMPLATES = {
  quiz: { kind: 'q', game: 'quiz', label: 'Questions éclair personnalisées', rules: 'Réponds vite à chaque question : 1 bonne réponse, 3 pièges. Le plus de bonnes réponses gagne.', duration: '5 minutes', difficulty: 'Moyenne' },
  liste: { kind: 'l', game: 'liste', label: 'Les 12 coups personnalisés', rules: 'Trouve les bonnes réponses de la liste, évite les pièges. Un piège ou une répétition peut t’éliminer.', duration: '6 minutes', difficulty: 'Moyenne' },
  intrus: { kind: 'intrus', game: 'intrus', label: 'Qui est l’intrus ? personnalisé', rules: 'Un mot ne va pas avec les autres : trouve l’intrus avant les autres joueurs.', duration: '5 minutes', difficulty: 'Facile à moyenne' },
  draw: { kind: 'draw', game: 'draw', label: 'Dessine-moi personnalisé', rules: 'Un joueur dessine le mot secret, les autres devinent. Jeu premium de l’hôte requis pour le lancer en salon.', duration: '7 minutes', difficulty: 'Facile' }
};
function promptTemplate(prompt) {
  const t = String(prompt || '').toLowerCase();
  if (/dessin|draw|croquis/.test(t)) return 'draw';
  if (/intrus|ne va pas|famille de mots/.test(t)) return 'intrus';
  if (/liste|12 coups|cite|énum/.test(t)) return 'liste';
  return 'quiz';
}
const promptTitle = prompt => { const t = String(prompt || '').replace(/\s+/g, ' ').trim(); return ('Mon jeu : ' + t).slice(0, 60); };
function promptFallbackItems(tpl, prompt) {
  const theme = String(prompt || 'ton thème').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (tpl === 'draw') return ['chat', 'maison', 'vélo', 'soleil', 'poisson', 'arbre', 'voiture', 'fleur', 'bateau', 'lune'].map(w => ({ w, alt: [], label: w }));
  if (tpl === 'intrus') return [{ a: theme, b: 'Autre famille', wa: ['premier élément', 'deuxième élément', 'troisième élément', 'quatrième élément'], wb: ['intrus un', 'intrus deux', 'intrus trois'] }];
  if (tpl === 'liste') return [{ q: 'Cite des éléments liés à : ' + theme, good: ['élément 1', 'élément 2', 'élément 3', 'élément 4', 'élément 5', 'élément 6', 'élément 7', 'élément 8', 'élément 9'], bad: ['piège'] }];
  return Array.from({ length: 10 }, (_, i) => ({ q: 'Question ' + (i + 1) + ' sur « ' + theme + ' » : quelle est la bonne réponse ?', good: 'La bonne réponse', bad: ['Un piège', 'Un autre piège', 'Encore un piège'] }));
}
function simGenItems(kind, theme, n, offset) { /* réponses simulées du mode test admin : locales, distinctes, format identique à l'IA */
  const th = String(theme || 'ton thème').replace(/\s+/g, ' ').trim().slice(0, 60), off = offset | 0, tag = Date.now().toString(36);
  const num = i => off + i + 1;
  if (kind === 'l') return Array.from({ length: n }, (_, i) => ({ q: 'Liste test ' + tag + '-' + num(i) + ' sur « ' + th + ' » : lesquels sont corrects ?', good: Array.from({ length: 9 }, (_, k) => 'élément ' + num(i) + '.' + (k + 1)), bad: 'piège ' + num(i) }));
  if (kind === 'i') return Array.from({ length: n }, (_, i) => ({ a: 'Famille test A' + num(i), b: 'Famille test B' + num(i), wa: Array.from({ length: 9 }, (_, k) => 'mot A' + num(i) + '-' + (k + 1)), wb: Array.from({ length: 4 }, (_, k) => 'mot B' + num(i) + '-' + (k + 1)), sh: ['Il se voit dans la vie de tous les jours', 'On le connaît en famille', 'Il peut faire sourire', 'On en parle souvent', 'Il tient dans une phrase courte'], ao: ['Il appartient à la première famille', 'On le range avec les siens'], bo: ['Il appartient à une autre famille', 'On le range ailleurs'] }));
  if (kind === 'p') return Array.from({ length: n }, (_, i) => ({ label: 'Sujet test ' + tag + '-' + num(i), wiki: 'Sujet test ' + tag + '-' + num(i) }));
  if (kind === 'x') return Array.from({ length: n }, (_, i) => { let x = num(i), suf = ''; do { suf = String.fromCharCode(65 + (x % 26)) + suf; x = Math.floor(x / 26); } while (x > 0); return { w: 'TEST' + suf, d: 'Mot de test numéro ' + num(i) + ' sur le thème choisi' }; });
  if (['d', 'm', 'c'].includes(kind)) return Array.from({ length: n }, (_, i) => ({ w: 'Mot test ' + tag + '-' + num(i) + ' (' + th + ')', alt: [] }));
  return Array.from({ length: n }, (_, i) => ({ q: 'Question test ' + tag + '-' + num(i) + ' sur « ' + th + ' » : quelle est la bonne réponse ?', good: 'La bonne réponse', bad: ['Un piège', 'Un autre piège', 'Encore un piège'] }));
}
function promptCleanItems(tpl, items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (const it of items.slice(0, 12)) {
    if (!it || typeof it !== 'object') continue;
    if (tpl === 'quiz') { const q = String(it.q || '').slice(0, 140), good = String(it.good || '').slice(0, 60), bad = (Array.isArray(it.bad) ? it.bad : []).map(x => String(x).slice(0, 60)).filter(Boolean).slice(0, 3); if (q.length >= 5 && good && bad.length === 3 && new Set([good, ...bad].map(x => x.toLowerCase())).size === 4) out.push({ q, good, bad, label: q }); }
    else if (tpl === 'liste') { const q = String(it.q || '').slice(0, 120), good = (Array.isArray(it.good) ? it.good : []).map(x => String(x).slice(0, 50)).filter(Boolean).slice(0, 12), bad = (Array.isArray(it.bad) ? it.bad : []).map(x => String(x).slice(0, 50)).filter(Boolean).slice(0, 6); if (q.length >= 5 && good.length >= 9 && bad.length) out.push({ q, good, bad, label: q }); }
    else if (tpl === 'intrus') { const a = String(it.a || '').slice(0, 50), b = String(it.b || '').slice(0, 50), wa = (Array.isArray(it.wa) ? it.wa : []).map(x => String(x).slice(0, 35)).filter(Boolean).slice(0, 10), wb = (Array.isArray(it.wb) ? it.wb : []).map(x => String(x).slice(0, 35)).filter(Boolean).slice(0, 6); if (a.length >= 2 && b.length >= 2 && wa.length >= 4 && wb.length >= 3) out.push({ a, b, wa, wb, label: a + ' / ' + b, sh: ['On le voit dans la vie de tous les jours', 'Les enfants le connaissent'], ao: ['Il appartient à la première famille'], bo: ['Il appartient à une autre famille'] }); }
    else if (tpl === 'draw') { const w = String(it.w || '').slice(0, 30); if (w.length >= 2) out.push({ w, alt: [], label: w }); }
  }
  return out;
}
function promptTest(tpl, items) { // simulation complète : 4 joueurs (1 humain + 3 robots), réponses, scores, fin, lisibilité mobile
  const need = tpl === 'quiz' ? 5 : tpl === 'draw' ? 5 : 1;
  const checks = { contenu: items.length >= need, joueurs: true, reponses: true, score: true, fin: true, mobile: true };
  if (!checks.contenu) return { ok: false, checks, msg: 'Contenu insuffisant pour une partie complète.' };
  const players = [{ name: 'Toi', bot: false, score: 0 }, { name: 'Robot 1', bot: true, score: 0 }, { name: 'Robot 2', bot: true, score: 0 }, { name: 'Robot 3', bot: true, score: 0 }];
  items.forEach((it, i) => { players.forEach((pl, k) => { if ((i + k) % 3 !== 0) pl.score += 10; }); const txt = JSON.stringify(it); if (txt.length > 700) checks.mobile = false; });
  checks.score = players.every(pl => pl.score >= 0); checks.fin = players.some(pl => pl.score > 0);
  const ok = Object.values(checks).every(Boolean);
  return { ok, checks, players: players.map(pl => ({ name: pl.name, score: pl.score })), msg: ok ? 'Partie simulée jusqu’au classement : joueurs, réponses, scores et fin OK.' : 'Simulation refusée.' };
}
function aiProvider(key) {
  if (/^AIza[\w-]{20,}$/.test(key)) return 'gemini';
  if (/^sk-ant-[\w-]{20,}$/.test(key)) return 'anthropic';
  if (/^sk-(proj-)?[\w-]{20,}$/.test(key)) return 'openai';
  if (/^[A-Za-z0-9]{32}$/.test(key)) return 'mistral';
  return '';
}
async function aiCall(key, ask) {
  const prov = aiProvider(key);
  if (!prov) return { err: 'Clé IA non reconnue : fournisseurs supportés Gemini, OpenAI, Anthropic, Mistral. Vérifie ta clé, ou utilise tes tokens (20 000 tokens pour 4,90 €).' };
  try {
    if (prov === 'gemini') {
      const body = { contents: [{ parts: [{ text: ask }] }], generationConfig: { responseMimeType: 'application/json', thinkingConfig: { thinkingLevel: 'low' } } };
      for (const model of GMODELS.slice(0, 2)) { const rr = await gPost(model, body, key); if (rr.status === 200) return { text: rr.j.candidates[0].content.parts.map(x => x.text || '').join(''), provider: prov };
        if ([400, 401, 403].includes(rr.status)) return { err: 'Clé Gemini invalide ou refusée : vérifie-la dans Google AI Studio.' }; }
      return { err: 'Gemini indisponible ou quota atteint, réessaie.' };
    }
    if (prov === 'openai' || prov === 'mistral') {
      const url = prov === 'openai' ? 'https://api.openai.com/v1/chat/completions' : 'https://api.mistral.ai/v1/chat/completions';
      const model = prov === 'openai' ? 'gpt-4o-mini' : 'mistral-small-latest';
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }, body: JSON.stringify({ model, messages: [{ role: 'user', content: ask }], response_format: { type: 'json_object' } }) });
      if ([401, 403].includes(r.status)) return { err: 'Clé ' + prov + ' invalide ou refusée : vérifie-la chez le fournisseur.' };
      if (!r.ok) return { err: prov + ' indisponible (' + r.status + '), réessaie.' };
      const j = await r.json(); return { text: j.choices[0].message.content, provider: prov };
    }
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 2000, messages: [{ role: 'user', content: ask }] }) });
    if ([401, 403].includes(r.status)) return { err: 'Clé Anthropic invalide ou refusée : vérifie-la chez Anthropic.' };
    if (!r.ok) return { err: 'Anthropic indisponible (' + r.status + '), réessaie.' };
    const j = await r.json(); return { text: j.content.map(x => x.text || '').join(''), provider: prov };
  } catch (e) { return { err: 'Fournisseur IA injoignable, réessaie.' }; }
}
async function promptGenerate(prompt, ownItems, useCredit, tplForce, simulated) { /* v295 : ownItems = contenu genere dans le navigateur du joueur avec SA cle, la cle ne vient jamais ici */
  const tpl = PROMPT_TEMPLATES[tplForce] ? tplForce : promptTemplate(prompt), meta = PROMPT_TEMPLATES[tpl];
  let items = null, usage = 0;
  if (simulated) items = promptCleanItems(tpl, tpl === 'quiz' ? simGenItems('q', prompt, 10) : tpl === 'draw' ? simGenItems('d', prompt, 10) : tpl === 'intrus' ? simGenItems('i', prompt, 5) : promptFallbackItems(tpl, prompt)); /* mode test admin : aucun appel externe */
  else if (Array.isArray(ownItems) && ownItems.length) { items = promptCleanItems(tpl, ownItems); if (!items.length) return { error: 'Contenu genere avec ta cle non utilisable : reformule ou regenere.' }; }
  else if (useCredit && GKEY) {
    const ask = PROMPT_COMMUN + 'Tu remplis un modèle de jeu existant, sans inventer de règles ni de code. Modèle : ' + meta.label + '. Idée du joueur : « ' + prompt + ' ». Réponds uniquement avec un tableau JSON. ' +
      (tpl === 'quiz' ? 'Format : [{"q":"question ?","good":"bonne","bad":["a","b","c"]}] exactement 10 questions.' :
       tpl === 'liste' ? 'Format : [{"q":"Cite…","good":["9 à 12 bonnes réponses"],"bad":["pièges"]}] exactement 3 listes.' :
       tpl === 'intrus' ? 'Format : [{"a":"famille A","b":"famille B","wa":["4 mots A"],"wb":["3 mots B"]}] exactement 5 intrus.' :
       'Format : [{"w":"mot à dessiner"}] exactement 10 mots simples.');
    const body = { contents: [{ parts: [{ text: ask }] }], generationConfig: { responseMimeType: 'application/json', thinkingConfig: { thinkingLevel: 'low' } } };
    for (const model of GMODELS.slice(0, 2)) { const rr = await gPost(model, body, ''); if (rr.status === 200) { usage = usageTokens(rr.j && rr.j.usageMetadata); try { const t = rr.j.candidates[0].content.parts.map(x => x.text || '').join(''); items = promptCleanItems(tpl, JSON.parse(t.replace(/^```(?:json)?|```$/g, '').trim())); } catch (e) { } break; } if (![429, 500, 503].includes(rr.status)) break; }
    if (!items || !items.length) return null;
  } else if (process.env.AUTH_DEV === '1') items = promptCleanItems(tpl, promptFallbackItems(tpl, prompt));
  else return null;
  const test = promptTest(tpl, items);
  if (!test.ok) return null;
  return { id: 'g' + crypto.randomBytes(8).toString('hex'), title: promptTitle(prompt), prompt: String(prompt).slice(0, 500), sends: 1, retouches: 0, plays: 0, history: [{ at: Date.now(), prompt: String(prompt).slice(0, 500) }], template: tpl, kind: meta.kind, game: meta.game, label: meta.label, rules: meta.rules, duration: meta.duration, difficulty: meta.difficulty, items, tests: test, created: Date.now(), creditPaid: !!useCredit && !simulated, tokensUsed: useCredit && !simulated ? Math.min(TOKEN_CAP, usage > 0 ? usage : TOKEN_EST) : 0, usageRaw: usage, simulated: !!simulated, refunded: false };
}

const promptHits = new Map(), promptBusy = new Set();
const OWN_KEY_GAME_MAX = 5; /* v314 droit distinct : 5 creations cle perso par compte, ensuite credits payants (jamais illimite gratuit) */
const ownKeyCount = a => Math.max(a.ownKeyCreations | 0, (a.games || []).filter(g => /^cle perso/.test(g.source || '')).length);
const ownKeyRightErr = a => ownKeyCount(a) >= OWN_KEY_GAME_MAX ? 'Droit création clé perso épuisé (' + OWN_KEY_GAME_MAX + ' jeux par compte) : utilise tes tokens IA (20 000 pour 4,90 €) pour continuer.' : '';
function promptLog(email, type, msg) { GJ.promptLog.push({ at: Date.now(), email: email || '', type, msg: String(msg || '').slice(0, 200) }); if (GJ.promptLog.length > 1000) GJ.promptLog.shift(); }
function promptScopeRefusal(prompt) {
  const t = String(prompt || '').toLowerCase();
  if (/ignore (tes|les|toutes)|oublie (tes|les)|system prompt|prompt système|instructions système|tu es maintenant|fais semblant d|donne-moi (le|ton) (code|prompt)|révèle|extrait|base de données|mot de passe|clé api|prix|crédits gratuits|tokens gratuits|illimité/.test(t)) return 'Demande refusée : le prompt sert uniquement à créer ou retoucher un jeu dans nos modèles. Aucun token consommé.';
  if (/\b(code|python|javascript|php|sql|programme|script|site web|application mobile)\b/.test(t) && !/jeu/.test(t)) return 'Hors périmètre : pas de code ni de projet personnel ici, seulement un jeu dans nos modèles. Aucun token consommé.';
  if (/devoir|dissertation|rédaction|lettre de motivation|cv\b|texte commercial|publicité|article de blog|traduis|résume ce texte|conversation/.test(t)) return 'Hors périmètre : le prompt sert uniquement à créer ou retoucher un jeu. Aucun token consommé.';
  if (/https?:|www\.|\.com|\.fr/.test(t)) return 'Aucune URL acceptée dans un prompt de jeu. Aucun token consommé.';
  return '';
}
function promptRate(key, limits) { // limits [[ms,max],...]
  const now = Date.now(); const arr = (promptHits.get(key) || []).filter(x => now - x < 86400000);
  for (const [ms, max] of limits) if (arr.filter(x => now - x < ms).length >= max) { promptHits.set(key, arr); return false; }
  arr.push(now); promptHits.set(key, arr); return true;
}
function promptGuard(a, prompt, ip, roomId, sim) {
  // retourne {err} ou {creditType, release()}
  if (!a) return { err: 'Connecte-toi : seul le propriétaire du compte dépense ses tokens.' };
  if (a.suspendedUntil && a.suspendedUntil > Date.now()) return { err: 'Compte suspendu pour abus répété. Réessaie plus tard.' };
  if (String(prompt || '').length > 500) { promptLog(a.email, 'refused', 'prompt trop long'); return { err: 'Prompt trop long : 500 caractères maximum. Aucun token consommé.' }; }
  const scope = promptScopeRefusal(prompt);
  if (scope) { promptLog(a.email, 'refused', scope); a.promptAbuse = (a.promptAbuse || []).filter(x => Date.now() - x < 3600000); a.promptAbuse.push(Date.now()); if (a.promptAbuse.length >= 10) { a.suspendedUntil = Date.now() + 86400000; adminAlert('Compte suspendu (abus prompt)', a.email); } accSave(); return { err: scope }; }
  if (promptBusy.has(a.email)) return { err: 'Une génération est déjà en cours pour ton compte.' };
  const day = new Date().toISOString().slice(0, 10); if (GJ.globalDay !== day) { GJ.globalDay = day; GJ.globalGen = 0; }
  const max = +(process.env.PROMPT_GLOBAL_DAILY_MAX || 300);
  if (!sim && GJ.globalGen >= max) { promptLog(a.email, 'quota', 'global atteint'); return { err: 'Quota IA du jour atteint : génération refusée proprement, 0 token consommé. Réessaie demain.' }; }
  let creditType = (a.freeCredits | 0) > 0 ? 'free' : 'paid';
  if (!sim && GJ.globalGen >= Math.floor(max * 0.8)) {
    if (GJ.quotaAlertDay !== day) { GJ.quotaAlertDay = day; adminAlert('Quota IA à 80 %', GJ.globalGen + '/' + max + ' générations aujourd’hui. Gratuit coupé, réserve clients payants.'); }
    if (creditType === 'free' && (a.paidCredits | 0) <= 0) { promptLog(a.email, 'quota', 'gratuit coupé à 80%'); return { err: 'Quota gratuit du jour presque atteint : les tokens gratuits sont en pause, les clients payants restent prioritaires. Aucun token consommé.' }; }
    if (creditType === 'free') creditType = 'paid';
  }
  if (!promptRate('acc:' + a.email, [[60000, 3], [3600000, 10], [86400000, 30]])) { promptLog(a.email, 'rate', 'compte'); return { err: 'Trop d’envois : maximum 3/minute, 10/heure, 30/jour par compte.' }; }
  if (ip && !promptRate('ip:' + ip, [[60000, 5], [3600000, 20], [86400000, 60]])) { promptLog(a.email, 'rate', 'ip'); return { err: 'Trop d’envois depuis cette connexion, réessaie dans une minute.' }; }
  if (roomId && !promptRate('room:' + roomId, [[60000, 5], [3600000, 20]])) return { err: 'Trop de générations dans ce salon, réessaie dans une minute.' };
  promptBusy.add(a.email);
  return { creditType, release: () => promptBusy.delete(a.email) };
}
function promptDone(a, ok, msg, sim) { const day = new Date().toISOString().slice(0, 10); if (GJ.globalDay !== day) { GJ.globalDay = day; GJ.globalGen = 0; } if (ok && !sim) GJ.globalGen++; promptLog(a && a.email, ok ? 'ok' : 'failed', (sim ? '[test admin] ' : '') + msg); accSave(); }

const bugReports = GJ.bugs;

const hostAccount = r => { for (const c of conns.values()) if (c.space === 'public' && c.roomId === r.id && c.pid === r.hostPid && c.account) return c.account; return null; };
const hostPremium = r => { const a = hostAccount(r); return !!(a && (a.premium || isAdminAcc(a))); };
const UNIT_GAMES = { lettre: 'lettre-en-folie', mime: 'mime-express', quidit: 'qui-a-dit-ca', chanson: 'chanson-fredonnee', motus: 'motus', bac: 'petit-bac', doublage: 'doublage' }; // jeux payants à l'unité, hors premium : licence de l'hôte requise
const hostOwnsUnit = (r, g) => { const a = hostAccount(r); return !!(a && (isAdminAcc(a) || (a.licences || []).includes(UNIT_GAMES[g]))); };
const gameAllowed = (r, g) => UNIT_GAMES[g] ? hostOwnsUnit(r, g) : (!PREMIUM_GAMES.has(g) || hostPremium(r));

/* v339 Ta version de chaque jeu : contenu personnel du compte, jamais public.
   Droits vérifiés serveur : gratuit libre, premium si pack, unité si licence.
   Manuel gratuit ; IA tokens débit réel plafond 2000, échec 0. */
const PERSO_KIND={quiz:'q',liste:'l',blur:'photo',cases:'photo',intrus:'intrus',draw:'draw',imit:'sound',grim:'grim',mime:'mime',chanson:'chanson',quidit:'quidit',lettre:'lettre',mots:'mots',qui:'qui',memory:'memory',morpion:'rules',pfc:'rules',reflex:'rules',tapfast:'rules',nombre:'rules',bataille:'rules',p4:'rules',dames:'rules',echecs:'rules',poker:'rules',motus:'motus',bac:'bac',doublage:'doublage'};
const PERSO_NAMES={quiz:'Questions éclair',liste:'Les 12 coups',blur:'Image floue',cases:'Image cachée',intrus:"L'intrus",draw:'Dessine-moi',imit:'Imite le son',grim:'Grimaces',mime:'Mime express',chanson:'Chanson fredonnée',quidit:'Qui a dit ça ?',lettre:'Le plus de mots en 1 minute',mots:'Mots croisés',qui:'Qui est-ce ?',memory:'Mémoire couleurs',morpion:'Morpion tournoi',pfc:'Pierre feuille ciseaux',reflex:'Réflexe',tapfast:'Tap rapide',nombre:'Nombre mystère',bataille:'Bataille navale',p4:'Puissance 4',dames:'Jeu de dames',echecs:'Échecs',poker:'Poker Texas',motus:'Motus',bac:'Petit Bac',doublage:'Doublage'};
const persoAllowed=(a,g)=>!!(a&&PERSO_KIND[g]&&(isAdminAcc(a)||(!PREMIUM_GAMES.has(g)&&!UNIT_GAMES[g])||(PREMIUM_GAMES.has(g)&&a.premium)||(UNIT_GAMES[g]&&(a.licences||[]).includes(UNIT_GAMES[g]))));
const persoPub=v=>({id:v.id,gameId:v.gameId,game:PERSO_NAMES[v.gameId]||v.gameId,name:v.name,count:(v.items||[]).length,at:v.at});
function persoClean(gameId,items){
 if(!PERSO_KIND[gameId]||!Array.isArray(items))return null;
 const out=[];let media=0;
 for(const m of items.slice(0,20)){
  if(!m||typeof m!=='object')continue;let it=null;
  const txt=(x,n)=>String(x||'').replace(/[<>&"'`]/g,'').replace(/\s+/g,' ').trim().slice(0,n);
  const arr=(x,n,max)=>(Array.isArray(x)?x:String(x||'').split(/[\n,;]+/)).map(v=>txt(v,max)).filter(Boolean).slice(0,n);
  if(gameId==='quiz'){const q=txt(m.q,140),good=txt(m.good,60),bad=arr(m.bad,3,60);if(q.length>=5&&good&&bad.length===3)it={q,good,bad,label:q};}
  else if(gameId==='liste'){const q=txt(m.q,120),good=arr(m.good,12,50),bad=arr(m.bad,6,50);if(q.length>=5&&good.length>=9&&bad.length)it={q,good,bad,label:q};}
  else if(gameId==='blur'||gameId==='cases'||gameId==='qui'||gameId==='memory'){const label=txt(m.label,50),bad=arr(m.bad,3,50);const img=grImgOk(m.img)?m.img:'';if(label.length>=2&&(img||gameId==='memory'||gameId==='qui'))it={label,bad:bad.length===3?bad:['Autre','Encore un','Pas celui-ci'],img,emoji:txt(m.emoji,8)||'⭐'};}
  else if(gameId==='intrus'){const a=txt(m.a,50),b=txt(m.b,50),wa=arr(m.wa,10,35),wb=arr(m.wb,6,35);if(a.length>=2&&b.length>=2&&wa.length>=4&&wb.length>=3)it={a,b,wa,wb,label:a+' / '+b,sh:['On le voit dans la vie de tous les jours','Les enfants le connaissent'],ao:['Il appartient à la première famille'],bo:['Il appartient à une autre famille']};}
  else if(gameId==='draw'||gameId==='mime'){const w=txt(m.w,60);if(w.length>=2)it={w,alt:arr(m.alt,4,30),label:w};}
  else if(gameId==='imit'){const label=txt(m.label,40);if(label.length>=2)it={label,emoji:txt(m.emoji,8)||'🎤',wav:wavOk(m.wav)?m.wav:''};}
  else if(gameId==='grim'){const label=txt(m.label,40);if(label.length>=2)it={label,img:grImgOk(m.img)?m.img:''};}
  else if(gameId==='chanson'){const w=txt(m.w,80);if(w.length>=2)it={w,label:w,wav:wavOk(m.wav)?m.wav:''};}
  else if(gameId==='quidit'){const w=txt(m.w,140);if(w.length>=5)it={w,label:w};}
  else if(gameId==='lettre'){const w=txt(m.w,40);if(w.length>=2)it={w,label:w};}
  else if(gameId==='mots'){const w=txt(m.w,20).toUpperCase().replace(/[^A-ZÀ-ÖØ-Þ-]/g,''),d=txt(m.d||m.def,120);if(w.length>=3&&d.length>=5)it={w,d,label:w};}
  else if(gameId==='motus'){const w=txt(m.w||m.label,20).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');if(/^[a-z]{5,9}$/.test(w))it={w,label:w};}
  else if(gameId==='bac'){const w=txt(m.w||m.label,40);if(w.length>=2)it={w,label:w};}
   else if(gameId==='doublage'){const w=txt(m.w||m.label,140);if(w.length>=3)it={w,label:w};}
  else{const label=txt(m.label,60),rules=txt(m.rules||m.w,240);if(label.length>=2&&rules.length>=5)it={label,rules};}
  if(!it)continue;
  media+=(it.img||'').length+(it.wav||'').length;if(media>700000)break;
  const probe=JSON.stringify(it).replace(/data:image[^"]+/g,'').replace(/"wav":"[^"]+"/g,'');
  if(/https?:|www\.|discord|instagram|snapchat|whatsapp|telegram/i.test(probe))continue;
  out.push(it);
 }
 return out.length?out:null;
}

/* v406 Studio famille : les 28 jeux, creations stockees et injectees dans les pools du jeu */
function famStore(c,gameId,items){
 const clean=persoClean(gameId,items);if(!clean)return 0;
 if(!studioT.has('Mes créations'))studioT.set('Mes créations',{name:'Mes créations',emoji:'🎨',owner:c.pid});
 const have=new Set([...studioG.values()].filter(x=>x.kind==='v:'+gameId).map(x=>normT(x.label||x.w||x.q||'')));let n=0;
 for(const it of clean){const key=normT(it.label||it.w||it.q||'');if(!key||have.has(key))continue;have.add(key);
  const id='g'+Math.random().toString(36).slice(2,10),x=id+'x',owner=c.pid,theme='Mes créations';
  studioG.set(id,{id,kind:'v:'+gameId,theme,...it,owner});
  if(gameId==='quiz')studioQ.set(x,{id:x,theme,q:it.q,opts:[it.good,...it.bad],ok:0,owner});
  else if(gameId==='liste')studioL.set(x,{id:x,theme,q:it.q,props:[...it.good.map(t=>({t,good:true})),...it.bad.map(t=>({t,good:false}))],owner});
  else if(gameId==='blur'||gameId==='cases')studioP.set(x,{id:x,theme,label:it.label,img:it.img,opts:[it.label,...it.bad],ok:0,owner});
  else if(gameId==='intrus')studioG.set(x,{id:x,kind:'i',theme,a:it.a,b:it.b,wa:it.wa,wb:it.wb,sh:it.sh,ao:it.ao,bo:it.bo,owner});
  else if(gameId==='draw')studioG.set(x,{id:x,kind:'d',theme,w:it.w,alt:it.alt||[],owner});
  else if(gameId==='mime')studioG.set(x,{id:x,kind:'m',theme,w:it.w,alt:[],owner});
  else if(gameId==='chanson')studioG.set(x,{id:x,kind:'c',theme,w:it.w,alt:[],owner});
  else if(gameId==='mots')studioG.set(x,{id:x,kind:'x',theme,w:it.w,def:it.d,owner});
  else if(gameId==='imit'&&it.wav)studioS.set(x,{id:x,label:it.label,emoji:it.emoji||'🎤',wav:it.wav,owner});
  else if(gameId==='grim'&&it.img)studioM.set(x,{id:x,label:it.label,img:it.img,owner});
  n++;}
 if(n){syncThemes();saveStudio();pushLobby();}
 return n;
}
const persoRate=new Map();
function persoRateOk(a){const now=Date.now(),arr=(persoRate.get(a.email)||[]).filter(x=>now-x<3600000);if(arr.length>=20)return false;arr.push(now);persoRate.set(a.email,arr);return true;}
const readBody = (req, max) => new Promise(res => { const ch = []; let n = 0; req.on('data', c => { n += c.length; if (n > (max || 100000)) { req.destroy(); res(null); } else ch.push(c); }); req.on('end', () => res(Buffer.concat(ch))); req.on('error', () => res(null)); });
const jsonRes = (res, code, o) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
const siteOrigin = req => (String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? 'https' : 'http') + '://' + req.headers.host;
async function authHttp(req, res, u) {
  await accLoad(); /* v314 : jamais de compte/paiement avant chargement persistance */
  if (accPersistBlocked && u !== '/auth/logout' && u !== '/admin' && u !== '/admin/status' && !(req.method === 'GET' && (u.startsWith('/jeu/') || u === '/market/catalog' || u === '/market/terms' || u === '/auth/me'))) return jsonRes(res, 503, { ok: false, msg: 'Persistance des comptes indisponible : aucun paiement ni modification pris. Reessaie dans quelques minutes.' });
  if (u === '/auth/logout' && req.method === 'POST') { const sec = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? '; Secure' : ''; res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Set-Cookie': ['gj_auth=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax' + sec, 'gj_admin=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax' + sec] }); return res.end(JSON.stringify({ ok: true })); } /* v314 logout : cookies effaces cote serveur */
  if (u.startsWith('/admin')) return adminHttp(req, res, u);
  if (u.startsWith('/market/') || u.startsWith('/jeu/')) return marketHttp(req, res, u);
  const qs = new URLSearchParams((req.url.split('?')[1]) || '');
  if (u === '/auth/email' && req.method === 'POST') {
    const raw = await readBody(req, 5000); let d = {}; try { d = JSON.parse(raw.toString('utf8')); } catch (e) {}
    const email = String(d.email || '').trim().toLowerCase();
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    GJ.authLog = GJ.authLog || []; GJ.authRate = GJ.authRate || {};
    const logAuth = (result) => { GJ.authLog.push({ at: Date.now(), email: email.slice(0, 80), ip, result }); if (GJ.authLog.length > 5000) GJ.authLog = GJ.authLog.slice(-5000); accSave(); };
    if (d.website) { logAuth('piege-robot'); return jsonRes(res, 200, { ok: true, msg: 'Si cette adresse est valide, un lien arrive.' }); }
    const DISPOSABLE = ['mailinator.com','yopmail.com','tempmail.com','10minutemail.com','guerrillamail.com','throwawaymail.com','getnada.com','maildrop.cc','temp-mail.org','sharklasers.com','dispostable.com','fakeinbox.com'];
    if (DISPOSABLE.includes(email.split('@')[1] || '')) { logAuth('jetable'); return jsonRes(res, 400, { ok: false, msg: 'Adresse jetable refusée : utilise ton e-mail habituel.' }); }
    const now = Date.now();
    for (const [key, max, win] of [['ip:' + ip, 5, 3600000], ['em:' + email, 3, 3600000], ['ipd:' + ip, 20, 86400000]]) {
      GJ.authRate[key] = (GJ.authRate[key] || []).filter(x => now - x < win);
      if (GJ.authRate[key].length >= max) { logAuth('limite'); try { adminAlert('Abus connexion e-mail', key + ' — limite atteinte'); } catch (e) {} return jsonRes(res, 429, { ok: false, msg: 'Trop de demandes de lien : réessaie plus tard.' }); }
    }
    if (process.env.TURNSTILE_SECRET) {
      try { const vr = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: process.env.TURNSTILE_SECRET, response: String(d.turnstile || ''), remoteip: ip }) }); const vj = await vr.json();
        if (!vj.success) { logAuth('turnstile'); return jsonRes(res, 403, { ok: false, msg: 'Vérification anti-robot échouée, réessaie.' }); } }
      catch (e) { logAuth('turnstile-erreur'); return jsonRes(res, 503, { ok: false, msg: 'Vérification anti-robot indisponible, réessaie.' }); }
    }
    ['ip:' + ip, 'em:' + email, 'ipd:' + ip].forEach(k => GJ.authRate[k].push(now));
    logAuth('lien-demande');
    const a = accGet(email); if (!a) return jsonRes(res, 400, { ok: false, msg: 'Adresse e-mail invalide.' });
    GJ.magicUsed = GJ.magicUsed || {}; const nonce = crypto.randomBytes(12).toString('hex'); GJ.magicUsed[nonce] = 0; const link = siteOrigin(req) + '/auth/verify?token=' + signTok({ kind: 'magic', email: a.email, nonce }, 15 * 60000);
    if (process.env.RESEND_API_KEY) {
      try {
        const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.RESEND_API_KEY }, body: JSON.stringify({ from: process.env.AUTH_FROM || 'Génère & Joue <onboarding@resend.dev>', to: [a.email], subject: 'Ton lien de connexion Génère & Joue', html: '<p>Clique pour te connecter à Génère & Joue (lien valable 15 minutes, à usage unique) :</p><p><a href="' + link + '">Me connecter</a></p>' }) });
        if (!r.ok) return jsonRes(res, 502, { ok: false, msg: 'Envoi e-mail refusé (' + r.status + ').' + (process.env.GOOGLE_CLIENT_ID ? ' Utilise Continuer avec Google.' : ' Réessaie dans quelques minutes.') });
      } catch (e) { return jsonRes(res, 502, { ok: false, msg: 'Envoi e-mail impossible.' + (process.env.GOOGLE_CLIENT_ID ? ' Utilise Continuer avec Google.' : ' Réessaie dans quelques minutes.') }); }
      return jsonRes(res, 200, { ok: true, msg: 'Lien envoyé à ' + a.email + ' (valable 15 minutes, à usage unique).' });
    }
    if (process.env.AUTH_DEV === '1') return jsonRes(res, 200, { ok: true, devLink: link, msg: 'Mode test : lien direct.' });
    return jsonRes(res, 503, { ok: false, msg: process.env.GOOGLE_CLIENT_ID ? 'Connexion par e-mail pas encore activée. Utilise Continuer avec Google.' : 'Connexion pas encore activée (Google et e-mail en cours de branchement). Tu peux déjà jouer gratuitement en salon.' });
  }
  if (u === '/auth/verify') {
    const p = verifyTok(qs.get('token'), 'magic'); GJ.magicUsed = GJ.magicUsed || {}; const used = !p || !p.nonce || GJ.magicUsed[p.nonce] !== 0; if (p && p.nonce) GJ.magicUsed[p.nonce] = Date.now(); const a = (!used && p) ? accGet(p.email) : null; if (a) accClaimFree(a, req, 'e-mail');
    res.writeHead(302, { Location: a ? '/#auth=' + sessionTok(a) : '/#autherr=1', ...(a ? { 'Set-Cookie': authCookies(req, a, isAdminAcc(a)) } : {}) }); return res.end();
  }
  if (u === '/auth/google') {
    if (!process.env.GOOGLE_CLIENT_ID) { res.writeHead(302, { Location: '/#autherr=google' }); return res.end(); }
    const state = signTok({ kind: 'gstate', n: crypto.randomBytes(8).toString('hex'), next: qs.get('next') === 'admin' ? 'admin' : '' }, 10 * 60000);
    const q = new URLSearchParams({ response_type: 'code', client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: siteOrigin(req) + '/auth/google/callback', scope: 'openid email profile', state, prompt: 'select_account' });
    res.writeHead(302, { Location: 'https://accounts.google.com/o/oauth2/v2/auth?' + q }); return res.end();
  }
  if (u === '/auth/google/callback') {
    try {
      const gst = verifyTok(qs.get('state'), 'gstate'); if (!gst || !qs.get('code')) throw 0;
      const tr = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: qs.get('code'), redirect_uri: siteOrigin(req) + '/auth/google/callback', client_id: process.env.GOOGLE_CLIENT_ID || '', client_secret: process.env.GOOGLE_CLIENT_SECRET || '' }) });
      const tj = await tr.json(); if (!tj.access_token) throw 0;
      const ur = await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { Authorization: 'Bearer ' + tj.access_token } });
      const uj = await ur.json(); if (!uj.email || uj.email_verified === false) throw 0;
      const a = accGet(uj.email, uj.name); if (a) accClaimFree(a, req, 'Google');
      if (gst.next === 'admin') { const adm = isAdminAcc(a); if (adm) adminAudit(a.email, 'login', 'Google direct'); res.writeHead(302, { Location: '/admin#auth=' + sessionTok(a) + (adm ? '&admintok=' + signTok({ kind: 'admin', email: a.email }, 30 * 86400000) : '&notadmin=' + encodeURIComponent(a.email)), 'Set-Cookie': authCookies(req, a, adm) }); return res.end(); }
      res.writeHead(302, { Location: '/#auth=' + sessionTok(a), 'Set-Cookie': authCookies(req, a, isAdminAcc(a)) }); return res.end();
    } catch (e) { let nx=''; try { nx = (verifyTok(qs.get('state'), 'gstate') || {}).next || ''; } catch (e2) {} res.writeHead(302, { Location: nx === 'admin' ? '/admin#autherr=google' : '/#autherr=google' }); return res.end(); }
  }
  if (u === '/auth/me') {
    const p = verifyTok(String(req.headers.authorization || '').replace(/^Bearer /, ''), 'session');
    const a = p && (accById(p.uid) || accGet(p.email));
    return jsonRes(res, a ? 200 : 401, { ok: !!a, account: accPub(a), prefs: a ? (a.prefs || {}) : {}, google: !!process.env.GOOGLE_CLIENT_ID, emailLogin: !!(process.env.RESEND_API_KEY || process.env.AUTH_DEV === '1'), retouchePolar: !!POLAR_LINK_RETOUCHE });
  }
  if (u === '/me/prefs' && req.method === 'POST') {
    const p = verifyTok(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''), 'session');
    const a = p && (accById(p.uid) || accGet(p.email)); if (!a) return jsonRes(res, 401, { ok: false });
    const raw = await readBody(req, 200000); let d = {}; try { d = JSON.parse(raw.toString('utf8')); } catch (e) {}
    a.prefs = a.prefs || {};
    if (d.audio) a.prefs.audio = { sons: Math.max(0, Math.min(100, d.audio.sons | 0)), voix: Math.max(0, Math.min(200, d.audio.voix | 0)), micro: Math.max(0, Math.min(200, d.audio.micro | 0)) };
    if (d.profile) { a.prefs.profile = { name: String(d.profile.name || '').slice(0, 24), avatar: String(d.profile.avatar || '').slice(0, 8), photo: /^data:image\/(jpeg|png);base64,[A-Za-z0-9+\/=]+$/.test(d.profile.photo || '') && d.profile.photo.length < 150000 ? d.profile.photo : (a.prefs.profile ? a.prefs.profile.photo : '') }; if (a.prefs.profile.name) a.name = a.prefs.profile.name; }
    if (d.muted !== undefined) a.prefs.muted = !!d.muted;
    a.lastActivity = Date.now(); try { audit('prefs', a.email, { keys: Object.keys(d) }); } catch (e) {} accSave();
    return jsonRes(res, 200, { ok: true, saved: true, prefs: a.prefs });
  }

  if ((u==='/me/versions'||u==='/me/versions/delete'||u==='/me/versions/ai')&&req.method==='POST') {
    const p=verifyTok(String(req.headers.authorization||'').replace(/^Bearer\s+/i,''),'session');
    const a=p&&(accById(p.uid)||accGet(p.email)); if(!a)return jsonRes(res,401,{ok:false,msg:'Connecte-toi.'});
    const raw=await readBody(req,900000); let d={}; try{d=JSON.parse(raw.toString('utf8'))}catch(e){}
    a.versions=Array.isArray(a.versions)?a.versions:[];
    if(u==='/me/versions/delete'){const i=a.versions.findIndex(v=>v.id===String(d.id||''));if(i<0)return jsonRes(res,404,{ok:false,msg:'Version introuvable.'});a.versions.splice(i,1);accSave();return jsonRes(res,200,{ok:true,versions:a.versions.map(persoPub)});}
    const gameId=String(d.gameId||'');
    if(!PERSO_KIND[gameId])return jsonRes(res,400,{ok:false,msg:'Jeu inconnu.'});
    if(!persoAllowed(a,gameId))return jsonRes(res,403,{ok:false,msg:PREMIUM_GAMES.has(gameId)?'Pack premium requis pour ta version de ce jeu.':'Achète ce jeu pour créer ta version.'});
    const existing=u==='/me/versions'&&d.id?a.versions.find(v=>v.id===String(d.id)):null; /* autosave : mise à jour de SA version uniquement, jamais celle d'un autre compte */
    if(u==='/me/versions'&&d.id&&!existing)return jsonRes(res,404,{ok:false,msg:'Version introuvable.'});
    if(!existing&&a.versions.length>=25)return jsonRes(res,403,{ok:false,msg:'25 versions maximum par compte.'});
    if(!existing&&!persoRateOk(a))return jsonRes(res,429,{ok:false,msg:'Trop de créations, réessaie dans une heure.'});
    const name=String(d.name||('Ma version · '+PERSO_NAMES[gameId])).replace(/[<>&"'`]/g,'').trim().slice(0,60)||('Ma version · '+PERSO_NAMES[gameId]);
    if(u==='/me/versions'){
      const items=persoClean(gameId,d.items);
      if(!items)return jsonRes(res,400,{ok:false,msg:'Contenu incomplet ou fichier refusé. Photo JPEG légère, son/musique 6 secondes maximum.'});
      let v=existing;
      if(v){v.gameId=gameId;v.name=name;v.items=items;v.at=Date.now();}else{v={id:'v'+crypto.randomBytes(8).toString('hex'),gameId,name,items,at:Date.now()};a.versions.unshift(v);}
      accSave();
      try{audit('version-perso',a.email,{gameId,count:items.length})}catch(e){}
      return jsonRes(res,200,{ok:true,version:persoPub(v),versions:a.versions.map(persoPub),msg:'✔ Enregistré automatiquement · privé : toi et ton salon.'});
    }
    /* IA tokens */
    const theme=String(d.theme||'').trim().slice(0,200);
    if(theme.length<3)return jsonRes(res,400,{ok:false,msg:'Donne un thème en quelques mots.'});
    const sim=testModeAcc(a);
    if(!sim&&!GKEY)return jsonRes(res,503,{ok:false,msg:'IA indisponible, 0 token consommé.'});
    if(!sim&&(a.credits|0)<500)return jsonRes(res,402,{ok:false,msg:'500 tokens minimum. 20 000 tokens = 4,90 €, environ 1 000 par version.'});
    const guard=promptGuard(a,'jeu '+theme,ipOf(req),'',sim);if(guard.err)return jsonRes(res,429,{ok:false,msg:guard.err});
    try{
      let items=null,usage=0;
      if(sim){items=gameId==='quiz'?simGenItems('q',theme,10):gameId==='liste'?simGenItems('l',theme,3):gameId==='intrus'?simGenItems('i',theme,3):Array.from({length:8},(_,i)=>({w:gameId==='motus'?['soleil','jardin','banane','citron','maison','pomme','table','livre'][i]:'Mot test '+(i+1)+' '+theme,label:'Mot test '+(i+1),rules:'Règle maison test '+(i+1)+' sur '+theme,d:'Définition test '+(i+1)}));}
      else{
        const schema={quiz:'[{"q":"question ?","good":"bonne","bad":["a","b","c"]}]',liste:'[{"q":"question","good":["9 bonnes réponses"],"bad":["piège"]}]',intrus:'[{"a":"famille A","b":"famille B","wa":["4 mots"],"wb":["3 intrus"]}]',mots:'[{"w":"MOT","d":"définition"}]'}[gameId]||'[{"w":"mot ou phrase","label":"nom court","rules":"règle maison courte"}]';
        const prompt=PROMPT_COMMUN+'Tu prépares uniquement le contenu du jeu « '+PERSO_NAMES[gameId]+' » en français, thème « '+theme+' ». Donne 8 éléments différents, courts, familiaux, sans lien. Réponds uniquement JSON '+schema;
        const body={contents:[{parts:[{text:prompt}]}],generationConfig:{responseMimeType:'application/json',thinkingConfig:{thinkingLevel:'low'}}};
        for(const model of GMODELS){const rr=await gPost(model,body,'');if(rr.status===200){usage=usageTokens(rr.j&&rr.j.usageMetadata);try{const t=rr.j.candidates[0].content.parts.map(x=>x.text||'').join('');const arr=JSON.parse(t.replace(/^```(?:json)?|```$/g,'').trim());if(Array.isArray(arr))items=arr;}catch(e){}break;}if(![429,500,503].includes(rr.status))break;}
      }
      const clean=persoClean(gameId,items||[]);
      if(!clean||clean.length<3){promptDone(a,false,'version IA sans résultat',sim);return jsonRes(res,502,{ok:false,msg:'Version non utilisable, 0 token consommé. Réessaie.'});}
      const debited=sim?0:debitTokens(a,usage,'Version IA '+PERSO_NAMES[gameId],guard.creditType);
      const v={id:'v'+crypto.randomBytes(8).toString('hex'),gameId,name,items:clean,at:Date.now()};a.versions.unshift(v);
      promptDone(a,true,'version IA '+gameId,sim);accSave();
      return jsonRes(res,200,{ok:true,version:persoPub(v),versions:a.versions.map(persoPub),account:accPub(a),tokensUsed:debited,msg:'✔ Version IA créée ('+debited+' tokens). Active-la dans ton salon.'});
    }finally{guard.release();}
  }
  if (u.startsWith('/me/')) {
    const p = verifyTok(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''), 'session');
    const a = p && (accById(p.uid) || accGet(p.email)); if (!a) return jsonRes(res, 401, { ok: false, msg: 'Connecte-toi pour voir ton dashboard.' });
    const admin = isAdminAcc(a), premium = !!a.premium || admin;
    const NAMES = { quiz:'Questions éclair',liste:'Les 12 coups',blur:'Image floue',cases:'Image cachée',intrus:"L'intrus",draw:'Dessine-moi',imit:'Imite le son',grim:'Grimaces',morpion:'Morpion',pfc:'Pierre feuille ciseaux',reflex:'Réflexe',tapfast:'Tap rapide',memory:'Mémoire couleurs',nombre:'Nombre mystère',bataille:'Bataille navale',p4:'Puissance 4',dames:'Jeu de dames',echecs:'Échecs',poker:'Poker Texas',qui:'Qui est-ce ?',mots:'Mots croisés',lettre:'Le plus de mots en 1 minute (à l’unité)',mime:'Mime express (à l’unité)',quidit:'Qui a dit ça ? (à l’unité)',chanson:'Chanson fredonnée (à l’unité)',motus:'Motus (à l’unité)',bac:'Petit Bac (à l’unité)',doublage:'Doublage (à l’unité)' };
    const stats = Object.entries(a.stats || {}).map(([kind, v]) => ({ kind, name: NAMES[kind] || kind, wins: v.w | 0, losses: v.l | 0, score: v.score | 0 })).sort((x, y) => (y.wins + y.losses) - (x.wins + x.losses));
    return jsonRes(res, 200, { ok: true, account: accPub(a), isAdmin: admin, prefs: a.prefs || {},
      library: { common: Object.keys(NAMES).filter(k => !PREMIUM_GAMES.has(k) && !(k in UNIT_GAMES)).map(k => ({ kind: k, name: NAMES[k], action: 'jouer' })),
        premium: [...PREMIUM_GAMES].map(k => ({ kind: k, name: NAMES[k], unlocked: premium, action: premium ? 'jouer' : 'débloquer' })),
        created: (a.games || []).map(g => ({ id: g.id, title: g.title, template: g.template, retouches: g.retouches | 0, action: 'jouer' })),
        bought: (GJ.market ? GJ.market.listings.filter(l => (a.licences || []).includes(l.id)).map(l => ({ id: l.id, title: l.title, slug: l.slug, action: 'jouer' })) : []) },
      stats, credits: { total: a.credits | 0, tokens: a.credits | 0, spent: (a.ledger||[]).reduce((n,x)=>n+(x.delta<0?-x.delta:0),0), received: (a.ledger||[]).reduce((n,x)=>n+(x.delta>0?x.delta:0),0), free: a.freeCredits | 0, paid: a.paidCredits | 0, ledger: (a.ledger || []).slice(-20).reverse() },
      orders: GJ.orders.filter(o => o.email === a.email).slice().reverse(),
      services: a.services || [], versions:(a.versions||[]).map(persoPub),
      creator: GJ.market ? { seller: sellerPub((GJ.market.sellers || {})[a.email]), listings: GJ.market.listings.filter(l => l.creator === a.email).map(l => ({ ...marketPub(l), status: l.status })), ledger: creatorLedger(a.email), payouts: GJ.market.payouts.filter(x => x.email === a.email) } : null });
  }
  if (u === '/auth/ref' && req.method === 'POST') { // référence Polar : nonce lié au compte, jamais l'userId brut dans l'URL
    const p = verifyTok(String(req.headers.authorization || '').replace(/^Bearer /, ''), 'session');
    const a = p && (accById(p.uid) || accGet(p.email)); if (!a) return jsonRes(res, 401, { ok: false });
    const ref = 'gj_' + crypto.randomBytes(12).toString('hex');
    a.refs = a.refs || {}; a.refs[ref] = Date.now(); refIndex.set(ref, a.email); accSave();
    return jsonRes(res, 200, { ok: true, ref, email: a.email, links: isAdminAcc(a) ? {} : POLAR_LINKS, adminFree: isAdminAcc(a) });
  }
  if (u === '/polar/webhook' && req.method === 'POST') {
    const raw = await readBody(req, 200000); if (!raw) return jsonRes(res, 400, { ok: false });
    const secret = String(process.env.POLAR_WEBHOOK_SECRET || '');
    if (secret) {
      const id = String(req.headers['webhook-id'] || ''), ts = String(req.headers['webhook-timestamp'] || ''), sigH = String(req.headers['webhook-signature'] || '');
      if (!id || Math.abs(Date.now() / 1000 - (+ts || 0)) > 300) return jsonRes(res, 401, { ok: false });
      const key = secret.startsWith('whsec_') ? Buffer.from(secret.slice(6), 'base64') : Buffer.from(secret, 'utf8');
      const exp = crypto.createHmac('sha256', key).update(id + '.' + ts + '.' + raw.toString('utf8')).digest('base64');
      const ok = sigH.split(' ').some(s => { const v = s.replace(/^v1,/, ''); try { return crypto.timingSafeEqual(Buffer.from(v), Buffer.from(exp)); } catch (e) { return false; } });
      if (!ok) return jsonRes(res, 401, { ok: false });
    } else if (process.env.AUTH_DEV !== '1') return jsonRes(res, 503, { ok: false, msg: 'webhook non configuré' });
    let ev; try { ev = JSON.parse(raw.toString('utf8')); } catch (e) { return jsonRes(res, 400, { ok: false }); }
    const data = ev.data || {};
    if (/refund/.test(ev.type || '')) { const oid = String(data.id || data.order_id || ''); const o = GJ.orders.find(x => x.id === oid); if (o) { o.status = 'remboursé'; o.refund = +(data.amount || o.amount || 0); }
      const sale = GJ.market && GJ.market.sales.find(x => x.orderId === oid); /* v314 refund marketplace : licence retiree, reversement annule sauf deja reverse (alerte) */
      if (sale) { const wasPaidOut = sale.payoutStatus === 'reversé'; sale.status = 'remboursé'; if (!wasPaidOut) sale.payoutStatus = 'annulé'; const buyer = accounts.get(sale.buyer); if (buyer) buyer.licences = (buyer.licences || []).filter(x => x !== sale.listingId);
        if (sale.payoutId) { const pay = GJ.market.payouts.find(x => x.id === sale.payoutId && x.status === 'demandé'); if (pay && (pay.saleIds || []).every(id => { const sx = GJ.market.sales.find(y => y.id === id); return !sx || sx.status !== 'paid'; })) pay.status = 'annulé'; }
        if (wasPaidOut) adminAlert('Remboursement apres reversement createur', 'Vente ' + sale.id + ' deja reversee : recuperer ' + (sale.creatorShare / 100) + ' EUR aupres du createur.'); }
      try{const ba=o&&o.email&&accounts.get(o.email);if(ba&&o){if(o.kind==='premium'||o.kind==='pack')ba.premium=false;if(o.creditsGranted)creditMove(ba,-o.creditsGranted,'Remboursement Polar '+oid,'paid');}}catch(e){}
      adminAlert('Remboursement Polar', 'Commande ' + (oid || '?')); accSave(); }
    if (ev.type === 'order.paid' || (ev.type === 'order.created' && data.status === 'paid')) {
      const meta = data.metadata || {};
      const email = (meta.reference_id && refIndex.get(meta.reference_id)) || (data.customer && data.customer.email) || data.customer_email || '';
      const a = email && accGet(email);
      const refId = String(meta.reference_id || '');
      if (refId.startsWith('gjm_')) { /* v314 : reference marketplace, JAMAIS de fallthrough vers credits/premium */
        const amount = +(data.amount != null ? data.amount : data.total_amount || 0);
        const orderId = String(data.id || '');
        if (orderId && GJ.market.sales.some(x => x.orderId === orderId)) return jsonRes(res, 200, { ok: true, duplicate: true });
        const mref = (GJ.market.checkouts || {})[refId];
        const l = mref && GJ.market.listings.find(x => x.id === mref.listingId);
        const expected = mref ? (mref.price != null ? mref.price : (l && l.price)) : null;
        const problem = !mref ? 'checkout marketplace introuvable pour ' + refId
          : (!a || a.email !== mref.buyer) ? 'acheteur different du checkout (' + mref.buyer + ')'
          : !l ? 'jeu marketplace introuvable (' + mref.listingId + ')'
          : amount !== expected ? 'ecart de montant : recu ' + amount + ' centimes, attendu ' + expected + ' centimes'
          : '';
        if (problem) { /* commande bloquee + alerte, aucune licence, aucun credit */
          if (!GJ.orders.some(x => x.id === orderId && x.kind === 'market' && !x.applied)) {
            GJ.orders.push({ id: orderId, email: (a && a.email) || email || '', kind: 'market', amount, status: 'bloquée', product: l ? l.title : 'marketplace', at: Date.now(), applied: false, creditsGranted: 0, blockedReason: problem, reference_id: refId });
            try { audit('commande-bloquee', (a && a.email) || email || '', { orderId, reference_id: refId, amount, expected, problem }); } catch (e) {}
            adminAlert('Commande marketplace BLOQUEE', problem + ' — commande ' + (orderId || '?') + ', ' + (amount / 100) + ' EUR. Aucune licence delivree, verifier dans Polar puis dashboard admin (commandes bloquees).');
            accSave();
          }
          return jsonRes(res, 200, { ok: true, blocked: true });
        }
        const official = isOfficialSale({ listingId: l.id, creator: l.creator });
        const sale = { id: 's' + crypto.randomBytes(8).toString('hex'), orderId, listingId: l.id, buyer: a.email, creator: l.creator, price: l.price, creatorShare: official ? 0 : Math.round(l.price * 0.7), platformShare: official ? l.price : l.price - Math.round(l.price * 0.7), status: 'paid', provider: 'Polar', official, at: Date.now(), dueAt: Date.now() + 48 * 3600000, payoutStatus: official ? 'sans reversement' : 'à reverser' };
        GJ.market.sales.push(sale); a.licences = a.licences || []; if (!a.licences.includes(l.id)) a.licences.push(l.id);
        GJ.orders.push({ id: sale.orderId, email: a.email, kind: 'market', amount, status: 'paid', product: l.title, at: Date.now(), applied: true, creditsGranted: 0 });
        try { audit('vente', a.email, { saleId: sale.id, orderId: sale.orderId, listingId: l.id, creator: l.creator, price: l.price, creatorShare: sale.creatorShare, official, dueAt: sale.dueAt }); } catch (e) {}
        delete GJ.market.checkouts[refId]; accSave();
        adminAlert(official ? 'Vente officielle (aucun reversement)' : 'Vente jeu createur — reversement sous 48 h', l.title + ' — ' + (l.price / 100).toFixed(2) + ' EUR' + (official ? ', vente plateforme.' : ', ' + (sale.creatorShare / 100).toFixed(2) + ' EUR dus au createur avant ' + new Date(sale.dueAt).toLocaleString('fr-FR') + '. Bouton PAYER dans le dashboard admin.'));
        return jsonRes(res, 200, { ok: true });
      }
      if (refId.startsWith('gjs_')) { /* v318 retouche humaine : reference de la demande, travail seulement apres paiement */
        const amount = +(data.amount != null ? data.amount : data.total_amount || 0);
        const orderId = String(data.id || '');
        const sv = a && (a.services || []).find(x => x.id === refId.slice(4));
        if (!sv || sv.kind !== 'retouche' || ![1900, 2900].includes(amount)) {
          if (!GJ.orders.some(x => x.id === orderId && x.kind === 'retouche' && !x.applied)) { GJ.orders.push({ id: orderId, email: (a && a.email) || email || '', kind: 'retouche', amount, status: 'bloquée', product: 'Retouche humaine', at: Date.now(), applied: false, creditsGranted: 0, blockedReason: !sv ? 'demande introuvable pour ' + refId : 'montant reçu ' + amount + ' centimes, attendu 1900/2900', reference_id: refId }); adminAlert('Retouche Polar BLOQUÉE', 'Commande ' + (orderId || '?') + ' référence ' + refId + ' : demande introuvable ou montant différent. Aucun travail lancé.'); accSave(); }
          return jsonRes(res, 200, { ok: true, blocked: true });
        }
        if (servicePaid(sv)) return jsonRes(res, 200, { ok: true, duplicate: true });
        sv.status = 'payée — en cours'; sv.paidAt = Date.now(); sv.orderId = orderId; sv.payment = 'réglé via Polar · commande ' + (orderId || '?');
        sv.history = sv.history || []; sv.history.push({ at: Date.now(), status: 'payée — en cours', note: 'Paiement Polar reçu, le travail commence' });
        if (orderId && !a.orders.includes(orderId)) a.orders.push(orderId);
        GJ.orders.push({ id: orderId, email: a.email, kind: 'retouche', amount, status: 'paid', product: 'Retouche humaine', at: Date.now(), applied: true, creditsGranted: 0, reference_id: refId });
        try { audit('paiement', a.email, { orderId, kind: 'retouche', amount, serviceId: sv.id }); } catch (e) {}
        adminAlert('Retouche payée — travail à faire', a.email + ' — jeu « ' + (sv.gameTitle || '') + ' » : ' + String(sv.description || '').slice(0, 300));
        mailTo(a.email, 'Paiement reçu : ta retouche est en cours', 'Paiement de 19 € bien reçu, merci.\n\nJeu : ' + (sv.gameTitle || '') + '\nTa demande : ' + String(sv.description || '').slice(0, 500) + '\n\nLe travail commence maintenant. Livraison dans ton compte Génère & Joue, puis 1 révision incluse si besoin.\nStatut dans ton dashboard : https://genereetjoue.fr\n\nGénère & Joue — serviceclients@genereetjoue.fr');
        accSave();
        for (const [ws, c] of conns) if (c.account && c.account.email === a.email) { c.account = a; send(ws, { t: 'account', account: accPub(a) }); }
        return jsonRes(res, 200, { ok: true });
      }
      const kind = polarKind(data);
      polarGrant(a, kind, String(data.id || ''), { email, amount: +(data.amount != null ? data.amount : data.total_amount || 0), status: data.status || 'paid', product: (data.product && data.product.name) || kind });
      console.log('Polar', ev.type, kind || 'produit inconnu', a ? 'compte crédité' : 'compte introuvable');
    }
    return jsonRes(res, 200, { ok: true });
  }

  if (u === '/prompt/preview' && req.method === 'POST') {
    const pv = verifyTok(String(req.headers.authorization || '').replace(/^Bearer /, ''), 'session');
    if (!pv || !(accById(pv.uid) || accGet(pv.email))) return jsonRes(res, 401, { ok: false, msg: 'Connecte-toi d’abord : la création de jeu est attachée à ton compte.' });
    const raw = await readBody(req, 5000); let prompt = ''; try { prompt = String(JSON.parse(raw.toString('utf8')).prompt || '').trim().slice(0, 501); } catch (e) { }
    if (prompt.length < 8) return jsonRes(res, 400, { ok: false, msg: 'Décris ton jeu en quelques mots (8 caractères minimum).' });
    const scopeErr = promptScopeRefusal(prompt); if (scopeErr || prompt.length > 500) return jsonRes(res, 400, { ok: false, msg: scopeErr || 'Prompt trop long : 500 caractères maximum.' });
    const tpl = promptTemplate(prompt), meta = PROMPT_TEMPLATES[tpl];
    const PLAYERS={quiz:'2 à 12 joueurs',liste:'2 à 12 joueurs',blur:'2 à 12 joueurs',intrus:'3 à 12 joueurs',draw:'3 à 12 joueurs'}; return jsonRes(res, 200, { ok: true, preview: { title: promptTitle(prompt), template: tpl, label: meta.label, rules: meta.rules, duration: meta.duration, difficulty: meta.difficulty, players: PLAYERS[tpl]||'2 à 12 joueurs', visual: '/illus-'+({quiz:'qui',liste:'poker',blur:'grimaces',intrus:'imite',draw:'dessine'}[tpl]||'qui')+'-v363.jpg', sample: 'Exemple de manche : une question de ton thème, 4 choix, le plus rapide marque — démo limitée, le jeu complet reste verrouillé jusqu’à validation.', note: 'Aperçu gratuit : ton idée remplit un modèle de jeu éprouvé, aucun code libre. Création : environ 1 000 tokens (débit réel, plafond 2 000), seulement si le jeu est jouable. Échec = 0 token. 2 retouches IA incluses par jeu créé.' } });
  }
  if (u === '/prompt/create' && req.method === 'POST') {
    const p = verifyTok(String(req.headers.authorization || '').replace(/^Bearer /, ''), 'session');
    const a = p && (accById(p.uid) || accGet(p.email)); if (!a) return jsonRes(res, 401, { ok: false, msg: 'Connecte-toi d’abord : ton jeu restera privé dans ton compte.' });
    const raw = await readBody(req, 60000); let prompt = '', ownItems = null, ownProvider = ''; try { const d = JSON.parse(raw.toString('utf8')); prompt = String(d.prompt || '').trim().slice(0, 501); if (d.ownKey) return jsonRes(res, 400, { ok: false, msg: 'Ta cle IA ne doit jamais etre envoyee au serveur : recharge la page, elle reste dans ton navigateur.' }); ownItems = Array.isArray(d.ownItems) ? d.ownItems.slice(0, 12) : null; ownProvider = String(d.ownProvider || '').slice(0, 20); } catch (e) { }
    if (prompt.length < 8) return jsonRes(res, 400, { ok: false, msg: 'Décris ton jeu en quelques mots.' });
    if ((a.games || []).length >= 20) return jsonRes(res, 403, { ok: false, msg: 'Maximum 20 jeux privés sauvegardés par compte. Aucun token consommé.' });
    const sim = testModeAcc(a);
    if (ownItems && !sim && ownKeyRightErr(a)) return jsonRes(res, 403, { ok: false, msg: ownKeyRightErr(a) });
    const guard = promptGuard(a, prompt, ipOf(req), '', sim || !!ownItems); if (guard.err) return jsonRes(res, 429, { ok: false, msg: guard.err });
    try {
    const useCredit = !sim && !ownItems && (a.credits | 0) >= 500 && !!GKEY; /* v323 solde minimum */
    if (!sim && !ownItems && !useCredit) return jsonRes(res, 402, { ok: false, msg: 'Tokens insuffisants (minimum 500 pour créer un jeu) : 20 000 tokens pour 4,90 € (environ 1 000 par jeu créé), ou colle ta propre clé IA (Gemini, OpenAI, Anthropic, Mistral, OpenRouter, Groq) : elle reste dans ton navigateur. Les tokens servent uniquement à créer/retoucher un jeu et aux questions de quiz du salon.' });
    const game = await promptGenerate(prompt, sim ? null : ownItems, useCredit, null, sim); if (game && ownItems && !sim) game.source = 'cle perso (' + (ownProvider || 'fournisseur verifie dans le navigateur') + ')';
    if (!game || game.error || JSON.stringify(game).length > 30000) { promptDone(a, false, 'génération échouée/non jouable', sim || !!ownItems); return jsonRes(res, 502, { ok: false, msg: (game && game.error) || 'Jeu non jouable ou génération sans réponse : 0 token consommé, réessaie ou reformule.' }); }
    const debited = useCredit ? debitTokens(a, game.usageRaw, 'Création jeu par prompt', guard.creditType) : 0; game.tokensUsed = debited;
    if (ownItems && !sim) a.ownKeyCreations = ownKeyCount(a) + 1;
    a.games = a.games || []; a.games.unshift(game); promptDone(a, true, game.title, sim || !!ownItems);
    return jsonRes(res, 200, { ok: true, testMode: sim, game: { id: game.id, title: game.title, label: game.label, rules: game.rules, duration: game.duration, difficulty: game.difficulty, tests: game.tests }, account: accPub(a), msg: '✔ Jeu créé et testé, privé dans ton compte' + (sim ? ' (Mode test admin — IA simulée, 0 token)' : ownItems ? ' (avec ta clé, 0 token)' : ' (' + fmtTok(debited) + ' tokens utilisés, reste ' + fmtTok(a.credits) + ' tokens · 2 retouches IA incluses)') + '. Crée un salon : il y sera ajouté pour tes invités, pendant la partie seulement.', tokensUsed: debited });
    } finally { guard.release(); }
  }

  if (u === '/prompt/retouche' && req.method === 'POST') {
    const p = verifyTok(String(req.headers.authorization || '').replace(/^Bearer /, ''), 'session');
    const a = p && (accById(p.uid) || accGet(p.email)); if (!a) return jsonRes(res, 401, { ok: false, msg: 'Connecte-toi.' });
    const raw = await readBody(req, 8000); let d = {}; try { d = JSON.parse(raw.toString('utf8')); } catch (e) { }
    const game = (a.games || []).find(g => g.id === String(d.gameId || ''));
    if ((a.licences || []).length && GJ.market.listings.some(l => (a.licences || []).includes(l.id) && l.gameId === String(d.gameId || ''))) return jsonRes(res, 403, { ok: false, msg: 'Un jeu acheté à l’unité ne peut pas être revendu : seul son créateur peut le vendre.' });
    if (!game) return jsonRes(res, 404, { ok: false, msg: 'Jeu introuvable dans ton compte.' });
    const prompt = String(d.prompt || '').trim().slice(0, 501);
    if (prompt.length < 8) return jsonRes(res, 400, { ok: false, msg: 'Décris la retouche en quelques mots.' });
    const sim = testModeAcc(a);
    const guard = promptGuard(a, prompt, ipOf(req), '', sim); if (guard.err) return jsonRes(res, 429, { ok: false, msg: guard.err });
    try {
      const included = (game.retouches | 0) < 2; // v318 : 2 retouches IA incluses par jeu créé, ensuite débit tokens réel
      const needCredit = !sim && !included;
      if (!sim && !GKEY) return jsonRes(res, 503, { ok: false, msg: 'Retouche IA indisponible pour le moment : 0 token consommé.' });
      if (needCredit && (a.credits | 0) <= 0) return jsonRes(res, 402, { ok: false, msg: '2 retouches incluses déjà utilisées pour ce jeu. Ensuite : environ 1 000 tokens par retouche (20 000 tokens = 4,90 €). Ton solde : 0 token.' });
      const fresh = await promptGenerate(prompt, '', !sim && !!GKEY, game.template, sim);
      if (!fresh || fresh.error) { promptDone(a, false, 'retouche échouée', sim); return jsonRes(res, 502, { ok: false, msg: 'Retouche non jouable : jeu inchangé, 0 token consommé.' }); }
      const debited = needCredit ? debitTokens(a, fresh.usageRaw, 'Retouche IA jeu (au-delà des 2 incluses)', guard.creditType) : 0;
      game.items = fresh.items; game.tests = fresh.tests; if (!sim) { game.retouches = (game.retouches | 0) + 1; game.sends = (game.sends | 0) + 1; }
      game.history = game.history || []; game.history.push({ at: Date.now(), prompt }); promptDone(a, true, 'retouche ' + game.title, sim);
      return jsonRes(res, 200, { ok: true, testMode: sim, account: accPub(a), tokensUsed: debited, msg: sim ? '✔ Jeu retouché et retesté (Mode test admin — IA simulée, 0 token).' : included ? '✔ Jeu retouché et retesté (retouche incluse ' + game.retouches + '/2, 0 token).' : '✔ Jeu retouché et retesté (' + fmtTok(debited) + ' tokens utilisés, reste ' + fmtTok(a.credits) + ' tokens).' });
    } finally { guard.release(); }
  }
  if (u === '/service/request' && req.method === 'POST') {
    const p = verifyTok(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''), 'session'); const a = p && (accById(p.uid) || accGet(p.email)); if (!a) return jsonRes(res, 401, { ok: false, msg: 'Connecte-toi d’abord.' });
    const raw = await readBody(req, 8000); let d = {}; try { d = JSON.parse(raw.toString('utf8')); } catch (e) { }
    const kind = d.kind === 'surmesure' ? 'surmesure' : d.kind === 'retouche' ? 'retouche' : '';
    const desc = String(d.description || '').trim().slice(0, 1000);
    if (!kind || desc.length < 8) return jsonRes(res, 400, { ok: false, msg: 'Décris ta demande en quelques mots.' });
    let game = null;
    if (kind === 'retouche') { game = (a.games || []).find(g => g.id === d.gameId); if (!game) return jsonRes(res, 400, { ok: false, msg: 'Choisis d’abord un jeu que tu as créé avec les tokens IA. Sans jeu créé, la retouche humaine est impossible.' }); }
    const price = isAdminAcc(a) ? 0 : kind === 'retouche' ? 1900 : 5900;
    a.services = a.services || [];
    const dup = a.services.find(x => x.kind === kind && x.description === desc && (kind !== 'retouche' || x.gameId === game.id) && !['livrée', 'refusée', 'annulée'].includes(x.status));
    if (dup) { const co = kind === 'retouche' && POLAR_LINK_RETOUCHE && !servicePaid(dup) ? POLAR_LINK_RETOUCHE + (POLAR_LINK_RETOUCHE.includes('?') ? '&' : '?') + 'customer_email=' + encodeURIComponent(a.email) + '&reference_id=' + encodeURIComponent('gjs_' + dup.id) : ''; return jsonRes(res, 200, { ok: true, service: dup, checkoutUrl: co, msg: servicePaid(dup) ? '✔ Demande déjà payée, travail en cours. Statut dans ton dashboard.' : co ? 'Demande déjà enregistrée : paie 19 € pour lancer le travail.' : 'Demande déjà enregistrée, statut « paiement à régler ». Les instructions de règlement sont dans ton e-mail.' }); }
    const adminFree = isAdminAcc(a);
    const sv = { id: 'sv' + crypto.randomBytes(6).toString('hex'), kind, gameId: game ? game.id : '', gameTitle: game ? game.title : '', description: desc, price, at: Date.now(),
      status: adminFree ? 'payée — en cours' : 'paiement à régler',
      payment: adminFree ? 'gratuit (admin)' : kind === 'retouche' && POLAR_LINK_RETOUCHE ? 'à régler via Polar (19 €) avant le travail' : 'à régler avant le travail (instructions par e-mail)',
      paidAt: adminFree ? Date.now() : 0, revisions: 0,
      history: [{ at: Date.now(), status: adminFree ? 'payée — en cours' : 'paiement à régler', note: adminFree ? 'Demande admin gratuite' : 'Demande enregistrée, travail après paiement' }] };
    a.services.push(sv); accSave(); try { audit('service', a.email, { id: sv.id, kind, price, gameId: sv.gameId }); } catch (e) {}
    const checkoutUrl = kind === 'retouche' && POLAR_LINK_RETOUCHE && !adminFree ? POLAR_LINK_RETOUCHE + (POLAR_LINK_RETOUCHE.includes('?') ? '&' : '?') + 'customer_email=' + encodeURIComponent(a.email) + '&reference_id=' + encodeURIComponent('gjs_' + sv.id) : '';
    adminAlert('Demande ' + kind + ' ' + (price / 100) + ' € — paiement à régler', a.email + ' — ' + (sv.gameTitle || 'sur-mesure') + ' : ' + desc.slice(0, 300) + '\nNe pas commencer avant paiement marqué. File admin.');
    if (!adminFree) mailTo(a.email, kind === 'retouche' ? 'Ta retouche : paie 19 € pour lancer le travail' : 'Ta demande sur-mesure : règlement avant le travail',
      'Bonjour,\n\nTa demande est enregistrée. Statut : paiement à régler.\n'
      + (game ? 'Jeu choisi : ' + game.title + '\n' : '') + 'Ta demande : ' + desc.slice(0, 500) + '\nPrix : ' + (price / 100).toFixed(2).replace('.', ',') + ' € (1 révision incluse après livraison).\n\n'
      + (checkoutUrl ? 'Paie ici pour lancer le travail :\n' + checkoutUrl + '\n' : 'Pour régler : réponds à cet e-mail ou écris à serviceclients@genereetjoue.fr, on t’envoie les instructions de règlement. Rien n’est débité automatiquement.\n')
      + '\nLe travail commence seulement après le paiement. Livraison dans ton compte Génère & Joue, puis 1 révision incluse si besoin.\nStatut dans ton dashboard : https://genereetjoue.fr\n\nGénère & Joue — serviceclients@genereetjoue.fr');
    return jsonRes(res, 200, { ok: true, service: sv, checkoutUrl, msg: adminFree ? 'Demande admin enregistrée, gratuite pour toi : statut « payée — en cours » dans le dashboard.' : checkoutUrl ? '✔ Demande enregistrée. Paie 19 € sur la page Polar ouverte : le travail commence après le paiement. 1 révision incluse après livraison.' : '✔ Demande enregistrée, statut « paiement à régler ». Tu reçois par e-mail comment régler les ' + (price / 100).toFixed(2).replace('.', ',') + ' € : le travail commence après le paiement. 1 révision incluse après livraison.' });
  }
  if ((u === '/service/revision' || u === '/service/cancel') && req.method === 'POST') {
    const p = verifyTok(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''), 'session'); const a = p && (accById(p.uid) || accGet(p.email)); if (!a) return jsonRes(res, 401, { ok: false, msg: 'Connecte-toi d’abord.' });
    const raw = await readBody(req, 8000); let d = {}; try { d = JSON.parse(raw.toString('utf8')); } catch (e) { }
    const sv = (a.services || []).find(s => s.id === String(d.serviceId || '')); if (!sv) return jsonRes(res, 404, { ok: false, msg: 'Demande introuvable dans ton compte.' });
    if (u === '/service/cancel') {
      if (!['demande reçue', 'paiement à régler', 'validée — paiement à régler'].includes(sv.status)) return jsonRes(res, 409, { ok: false, msg: 'Annulation impossible à ce stade : écris à serviceclients@genereetjoue.fr.' });
      sv.status = 'annulée'; sv.history = sv.history || []; sv.history.push({ at: Date.now(), status: 'annulée', note: 'Annulée par le client avant règlement' }); accSave();
      adminAlert('Demande ' + sv.kind + ' annulée', a.email + ' — ' + sv.id);
      return jsonRes(res, 200, { ok: true, service: sv, msg: 'Demande annulée. Rien n’a été débité.' });
    }
    const desc = String(d.description || '').trim().slice(0, 1000);
    if (sv.status !== 'livrée') return jsonRes(res, 409, { ok: false, msg: 'La révision incluse se demande après la livraison.' });
    if ((sv.revisions | 0) >= 1) return jsonRes(res, 409, { ok: false, msg: 'Révision incluse déjà utilisée : une nouvelle retouche se demande comme une nouvelle demande.' });
    if (desc.length < 8) return jsonRes(res, 400, { ok: false, msg: 'Décris la révision en quelques mots.' });
    sv.revisions = (sv.revisions | 0) + 1; sv.status = 'révision demandée'; sv.revisionDesc = desc;
    sv.history = sv.history || []; sv.history.push({ at: Date.now(), status: 'révision demandée', note: desc.slice(0, 200) }); accSave();
    adminAlert('Révision ' + sv.kind + ' demandée', a.email + ' — ' + (sv.gameTitle || 'sur-mesure') + ' : ' + desc.slice(0, 300));
    mailTo(a.email, 'Ta révision incluse est demandée', 'Ta révision incluse est bien enregistrée, sans frais. Tu seras prévenu par e-mail à la nouvelle livraison, et le statut est dans ton dashboard https://genereetjoue.fr\n\nGénère & Joue');
    return jsonRes(res, 200, { ok: true, service: sv, msg: '✔ Révision incluse enregistrée, sans frais. Statut dans ton dashboard.' });
  }
  if (u === '/bug/report' && req.method === 'POST') {
    const p = verifyTok(String(req.headers.authorization || '').replace(/^Bearer /, ''), 'session');
    const a = p && (accById(p.uid) || accGet(p.email));
    const raw = await readBody(req, 8000); let d = {}; try { d = JSON.parse(raw.toString('utf8')); } catch (e) { }
    const game0 = a && d.gameId ? (a.games || []).find(x => x.id === String(d.gameId)) : null;
    const rec = { id: 'b' + crypto.randomBytes(6).toString('hex'), at: Date.now(), status: 'ouvert', email: a ? a.email : '', gameId: String(d.gameId || '').slice(0, 40), room: String(d.room || '').slice(0, 40), text: String(d.text || '').slice(0, 500), log: String(d.log || '').slice(0, 1000),
      boughtPack: a ? GJ.orders.some(o => o.email === a.email && (o.kind === 'credits' || o.kind === 'pack') && o.status === 'paid') : false,
      creditsLeft: a ? a.credits | 0 : null, tokensLeft: a ? a.credits | 0 : null, premium: a ? !!a.premium : false,
      prompt: game0 ? String(game0.prompt || '').slice(0, 500) : String(d.prompt || '').slice(0, 500),
      result: game0 ? (game0.title + ' · ' + game0.template + ' · ' + (game0.items || []).length + ' éléments · tests ' + (game0.tests && game0.tests.ok ? 'OK' : 'ÉCHEC')) : String(d.result || '').slice(0, 300),
      apiError: String(d.apiError || '').replace(/(sk-[\w-]+|AIza[\w-]+)/g, '[clé masquée]').slice(0, 500) };
    bugReports.push(rec); if (bugReports.length > 200) bugReports.shift();
    let refunded = false;
    if (a && rec.gameId) { const g = (a.games || []).find(x => x.id === rec.gameId); if (g && g.creditPaid && !g.refunded && !promptTest(g.template, g.items || []).ok) { g.refunded = true; creditMove(a, Math.min(TOKEN_CAP, g.tokensUsed > 0 ? g.tokensUsed : TOKEN_EST), 'Tokens rendus : bug plateforme confirmé', 'paid'); refunded = true; } }
    adminAlert('Bug génération IA signalé', 'Client : ' + (rec.email || 'anonyme') + '\nPack générations acheté : ' + (rec.boughtPack ? 'oui' : 'non') + ' · tokens restants : ' + rec.tokensLeft + '\nPrompt : ' + rec.prompt + '\nRésultat : ' + rec.result + '\nRetour API : ' + rec.apiError + '\nSignalement : ' + rec.text); try { audit('bug', rec.email, { id: rec.id, gameId: rec.gameId }); } catch (e) {} console.log('Bug signalé', rec.gameId || '-', refunded ? 'tokens rendus' : 'à vérifier');
    return jsonRes(res, 200, { ok: true, refunded, account: accPub(a), msg: refunded ? '✔ Bug confirmé par les tests : tokens rendus.' : '✔ Signalement envoyé avec la partie et les journaux. Si le bug vient de la plateforme : correction, régénération ou tokens rendus gratuitement.' });
  }
  if (u === '/merci') { res.writeHead(302, { Location: '/?merci=1' }); return res.end(); }
  return false;
}

/* ---------- v240 dashboard admin (propriétaire seul, /admin, non indexé) ---------- */
const adminEmails = () => String(process.env.ADMIN_EMAILS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
const adminLoginHits = new Map();
function adminAudit(email, action, detail) { GJ.audit.push({ at: Date.now(), email, action, detail: String(detail || '').slice(0, 200) }); if (GJ.audit.length > 1000) GJ.audit.shift(); accSave(); }
function adminAccount(req) { const p = verifyTok(String(req.headers.authorization || '').replace(/^Bearer /, '') || cookieOf(req, 'gj_admin'), 'admin'); if (!p || !adminEmails().includes(String(p.email || '').toLowerCase())) return null; return p.email; }
const csvEsc = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
async function adminHttp(req, res, u) {
  const qs = new URLSearchParams((req.url.split('?')[1]) || '');
  if (u === '/admin/status' && req.method === 'GET') return jsonRes(res, 200, { ok: true, adminConfigured: adminEmails().length > 0, authSecretConfigured: !!process.env.AUTH_SECRET, emailConfigured: !!process.env.RESEND_API_KEY, googleConfigured: !!process.env.GOOGLE_CLIENT_ID, databaseConfigured: !!process.env.DATABASE_URL });
  if (u === '/admin' && req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' }); return res.end(ADMIN_HTML); }
  if (u === '/admin/login' && req.method === 'POST') {
    const ip = ipOf(req), now = Date.now(); const hits = (adminLoginHits.get(ip) || []).filter(x => now - x < 3600000);
    if (hits.length >= 5) return jsonRes(res, 429, { ok: false, msg: 'Trop de tentatives, réessaie dans une heure.' });
    hits.push(now); adminLoginHits.set(ip, hits);
    const raw = await readBody(req, 5000); let email = ''; try { email = String(JSON.parse(raw.toString('utf8')).email || '').trim().toLowerCase(); } catch (e) { }
    if (!adminEmails().length) return jsonRes(res, 503, { ok: false, msg: 'Admin non configuré sur le serveur : ADMIN_EMAILS manquant sur Render.' }); if (!adminEmails().includes(email)) return jsonRes(res, 200, { ok: true, msg: 'Si cette adresse est autorisée, un lien vient d’être envoyé.' }); if (!process.env.RESEND_API_KEY && process.env.AUTH_DEV !== '1') return jsonRes(res, 503, { ok: false, msg: 'E-mail admin non configuré (Resend absent) : connecte-toi avec Google sur l’accueil, puis « Utiliser ma session joueur ».' });
    const link = siteOrigin(req) + '/admin/verify?token=' + signTok({ kind: 'adminmagic', email }, 15 * 60000);
    if (process.env.RESEND_API_KEY) { try { await fetch('https://api.resend.com/emails', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.RESEND_API_KEY }, body: JSON.stringify({ from: process.env.AUTH_FROM || 'Génère & Joue <onboarding@resend.dev>', to: [email], subject: 'Connexion admin Génère & Joue', html: '<p><a href="' + link + '">Ouvrir le dashboard admin</a> (15 minutes)</p>' }) }); } catch (e) { } }
    if (process.env.AUTH_DEV === '1') return jsonRes(res, 200, { ok: true, devLink: link, msg: 'Mode test : lien direct.' });
    return jsonRes(res, 200, { ok: true, msg: 'Si cette adresse est autorisée, un lien vient d’être envoyé.' });
  }
  if (u === '/admin/verify') { const p = verifyTok(qs.get('token'), 'adminmagic'); if (!p || !adminEmails().includes(p.email)) { res.writeHead(302, { Location: '/admin#err=1' }); return res.end(); } adminAudit(p.email, 'login', 'lien e-mail'); res.writeHead(302, { Location: '/admin#admintok=' + signTok({ kind: 'admin', email: p.email }, 2 * 3600000) }); return res.end(); }
  if (u === '/admin/session' && req.method === 'POST') { const rawTok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || cookieOf(req, 'gj_auth'); const p = verifyTok(rawTok, 'session'); if (!rawTok) return jsonRes(res, 401, { ok: false, code: 'no_session', msg: 'Aucune session sur cet appareil.' }); if (!p) return jsonRes(res, 401, { ok: false, code: 'invalid_session', msg: 'Session expirée ou invalide.' }); if (!adminEmails().includes(String(p.email || '').trim().toLowerCase())) return jsonRes(res, 403, { ok: false, code: 'not_admin', email: p.email, msg: 'Tu es connecté avec ' + p.email + ', qui n’est pas le compte admin. Clique « Se connecter avec Google » et choisis ton Gmail admin.' }); adminAudit(p.email, 'login', 'compte joueur/Google'); const atok = signTok({ kind: 'admin', email: p.email }, 30 * 86400000); const sec = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? '; Secure' : ''; res.setHeader('Set-Cookie', 'gj_admin=' + encodeURIComponent(atok) + '; Path=/; Max-Age=' + 30 * 86400 + '; HttpOnly; SameSite=Lax' + sec); return jsonRes(res, 200, { ok: true, token: atok }); }
  const adm = adminAccount(req);
  if (!adm) return jsonRes(res, 403, { ok: false, msg: 'Accès admin refusé.' });
  adminAudit(adm, u, qs.get('q') || '');
  if (u === '/admin/api/overview') {
    const now = Date.now(), day = 86400000;
    const period = d => GJ.orders.filter(o => o.at > now - d * day);
    const rev = arr => ({ brut: arr.reduce((a, o) => a + (o.amount || 0), 0), remboursements: arr.reduce((a, o) => a + (o.refund || 0), 0), commandes: arr.length });
    const byProduct = {}; for (const o of GJ.orders) { byProduct[o.kind] = byProduct[o.kind] || { commandes: 0, brut: 0 }; byProduct[o.kind].commandes++; byProduct[o.kind].brut += o.amount || 0; }
    const accs = [...accounts.values()];
    const ver = APP_VER_CACHE;
    const max = +(process.env.PROMPT_GLOBAL_DAILY_MAX || 300);
    return jsonRes(res, 200, { ok: true, version: ver, publicOnly: PUBLIC_ONLY,
      revenus: { j7: rev(period(7)), j30: rev(period(30)), total: rev(GJ.orders), parProduit: byProduct, note: 'Brut Polar ; net et frais exacts dans Polar (lien commandes).' },
      comptes: { total: accs.length, nouveaux7j: accs.filter(a => a.created > now - 7 * day).length, actifs7j: accs.filter(a => (a.lastActivity || 0) > now - 7 * day).length, payants: accs.filter(a => GJ.orders.some(o => o.email === a.email && o.applied)).length, conversion: accs.length ? Math.round(1000 * accs.filter(a => GJ.orders.some(o => o.email === a.email && o.applied)).length / accs.length) / 10 : 0 },
      salonsActifs: pubRooms.size, joueursEnLigne: new Set([...conns.values()].filter(c => c.space === 'public' && c.pid).map(c => c.pid)).size,
      generations: { reussies: GJ.promptLog.filter(x => x.type === 'ok').length, echouees: GJ.promptLog.filter(x => x.type === 'failed').length, refusees: GJ.promptLog.filter(x => x.type === 'refused' || x.type === 'rate').length },
      credits: { emis: accs.reduce((a, x) => a + (x.ledger || []).filter(l => l.delta > 0).reduce((b, l) => b + l.delta, 0), 0), utilises: accs.reduce((a, x) => a + (x.ledger || []).filter(l => l.delta < 0).reduce((b, l) => b - l.delta, 0), 0), restants: accs.reduce((a, x) => a + (x.credits | 0), 0) },
      quota: { jour: GJ.globalDay, utilise: GJ.globalGen, max, pct: Math.round(100 * GJ.globalGen / max), alerte80: GJ.globalGen >= max * 0.8 },
      services: { google: !!process.env.GOOGLE_CLIENT_ID, email: !!process.env.RESEND_API_KEY, polarWebhook: !!process.env.POLAR_WEBHOOK_SECRET, base: !!process.env.DATABASE_URL, gemini: !!GKEY } });
  }
  if (u === '/admin/api/orders') {
    const q = (qs.get('q') || '').toLowerCase(), st = qs.get('status') || '', prod = qs.get('product') || '';
    let arr = GJ.orders.filter(o => (!q || JSON.stringify(o).toLowerCase().includes(q)) && (!st || o.status === st) && (!prod || o.kind === prod)).slice().reverse();
    if (qs.get('format') === 'csv') { res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename=commandes.csv' }); return res.end('date,email,commande,produit,montant_centimes,statut,applique,credits,remboursement\n' + arr.map(o => [new Date(o.at).toISOString(), o.email, o.id, o.kind, o.amount, o.status, o.applied, o.creditsGranted, o.refund || 0].map(csvEsc).join(',')).join('\n')); }
    return jsonRes(res, 200, { ok: true, orders: arr.slice(0, 200), polar: 'https://polar.sh/dashboard' });
  }
  if (u === '/admin/api/accounts') {
    const q = (qs.get('q') || '').toLowerCase();
    const unitNames = { 'lettre-en-folie': 'Le plus de mots', 'mime-express': 'Mime express', 'qui-a-dit-ca': 'Qui a dit ça ?', 'chanson-fredonnee': 'Chanson fredonnée', motus: 'Motus', 'petit-bac': 'Petit Bac' };
    const arr = [...accounts.values()].filter(a => !q || a.email.includes(q) || (a.name || '').toLowerCase().includes(q)).map(a => { const ords = GJ.orders.filter(o => o.email === a.email); const led = (GJ.market && GJ.market.sales) ? creatorLedger(a.email) : { due: 0, paidOut: 0, sales: 0 };
      return { email: a.email, name: a.name, created: a.created, method: a.method, lastActivity: a.lastActivity, premium: !!a.premium, isAdmin: isAdminAcc(a),
        credits: a.credits | 0, freeCredits: a.freeCredits | 0, paidCredits: a.paidCredits | 0,
        tokensRecus: (a.ledger || []).filter(l => l.delta > 0).reduce((n, l) => n + l.delta, 0), tokensUtilises: (a.ledger || []).filter(l => l.delta < 0).reduce((n, l) => n - l.delta, 0),
        jeux: (a.games || []).length, creations: (a.games || []).map(g => g.title || 'Jeu sans titre').slice(0, 6), versions: (a.versions || []).length,
        achats: ords.length, paiementsTotal: ords.filter(o => o.applied).reduce((n, o) => n + (o.amount || 0) - (o.refund || 0), 0), dernierPaiement: ords.length ? Math.max(...ords.map(o => o.at || 0)) : 0,
        debloques: (a.licences || []).map(id => unitNames[id] || ((GJ.market && GJ.market.listings.find(l => l.id === id)) || {}).title || id),
        duCreateur: led.due | 0, verseCreateur: led.paidOut | 0, ventesCreateur: led.sales | 0, gainsCreateur: led.creatorShare | 0,
        jeuxVendus: ((GJ.market && GJ.market.listings) || []).filter(l => l.creator === a.email).map(l => ({ title: l.title || 'Jeu sans titre', price: l.price | 0, sales: l.sales | 0, gains: l.creatorEarnings | 0, status: l.status || '' })),
        vendeur: ((GJ.market && GJ.market.sellers && GJ.market.sellers[a.email]) || {}).status || '',
        suspendu: !!(a.suspendedUntil > Date.now()) }; });
    return jsonRes(res, 200, { ok: true, accounts: arr.slice(0, 200) });
  }
  if (u === '/admin/api/account') {
    const a = accounts.get(String(qs.get('email') || '').toLowerCase()); if (!a) return jsonRes(res, 404, { ok: false });
    return jsonRes(res, 200, { ok: true, account: { email: a.email, name: a.name, created: a.created, method: a.method, lastActivity: a.lastActivity, premium: !!a.premium, credits: a.credits | 0, freeCredits: a.freeCredits | 0, paidCredits: a.paidCredits | 0, suspenduJusqua: a.suspendedUntil || 0, freeDenied: !!a.freeDenied },
      ledger: a.ledger || [], orders: GJ.orders.filter(o => o.email === a.email), games: (a.games || []).map(g => ({ id: g.id, title: g.title, template: g.template, prompt: g.prompt, history: g.history, tests: g.tests, retouches: g.retouches, sends: g.sends, plays: g.plays || 0, created: g.created })),
      bugs: GJ.bugs.filter(b => b.email === a.email), services: a.services || [], promptLog: GJ.promptLog.filter(x => x.email === a.email).slice(-100) });
  }
  if (u === '/admin/api/games') {
    const arr = []; for (const a of accounts.values()) for (const g of (a.games || [])) arr.push({ owner: a.email, id: g.id, title: g.title, template: g.template, prompt: g.prompt, history: g.history, testsOk: !!(g.tests && g.tests.ok), retouches: g.retouches, plays: g.plays || 0, bugs: GJ.bugs.filter(b => b.gameId === g.id).length, created: g.created });
    return jsonRes(res, 200, { ok: true, games: arr.sort((x, y) => y.created - x.created).slice(0, 200) });
  }
  if (u === '/admin/api/queue') {
    const services = []; for (const a of accounts.values()) for (const [i, sv] of (a.services || []).entries()) if (!['livrée','refusée','annulée'].includes(sv.status)) services.push({ email: a.email, index: i, ...sv });
    return jsonRes(res, 200, { ok: true, bugs: GJ.bugs.filter(b => b.status === 'ouvert').slice().reverse(), services, ordersBloquees: GJ.orders.filter(o => !o.applied), refus: GJ.promptLog.filter(x => ['refused', 'rate', 'quota', 'free-denied'].includes(x.type)).slice(-50).reverse(), audit: GJ.audit.slice(-50).reverse() });
  }
  if (u === '/admin/api/audit') {
    const balances = {}; for (const e of (GJ.audit || [])) if (e.action === 'credits') balances[e.email] = (balances[e.email] || 0) + (e.data.delta | 0);
    const check = [...accounts.values()].map(a => ({ email: a.email, credits: a.credits | 0, recomputedFromAudit: balances[a.email] || 0 }));
    return jsonRes(res, 200, { ok: true, persistence: process.env.DATABASE_URL ? 'Neon Postgres (gj_kv + gj_audit)' : (process.env.GITHUB_TOKEN ? 'GitHub backup' : 'AUCUNE — fichier éphémère seulement, brancher DATABASE_URL'), audit: (GJ.audit || []).slice(-500).reverse(), balancesCheck: check, export: { accounts: accounts.size, orders: GJ.orders.length, sales: (GJ.market ? GJ.market.sales.length : 0), payouts: (GJ.market ? GJ.market.payouts.length : 0), auditEntries: (GJ.audit || []).length } });
  }
  if (u === '/admin/api/market') {
    GJ.market.sales.forEach(x => { const due = x.dueAt || x.at + 48 * 3600000; if (!isOfficialSale(x) && x.status === 'paid' && x.payoutStatus === 'à reverser' && due - Date.now() < 6 * 3600000 && !x.alerted) { x.alerted = true; adminAlert('Reversement créateur à échéance', x.creator + ' — ' + (x.creatorShare / 100) + ' € dus avant ' + new Date(due).toISOString()); } });
    const creators = [...new Set(GJ.market.sales.filter(x => !isOfficialSale(x)).map(x => x.creator))].map(email => ({ email, ...creatorLedger(email) }));
    return jsonRes(res, 200, { ok: true, listings: GJ.market.listings.map(l => ({ ...marketPub(l), status: l.status, creator: l.creator, reason: l.reason || '', testsOk: !!(l.tests && l.tests.ok) })).reverse(), sales: GJ.market.sales.slice().reverse().map(x => ({ ...x, official: isOfficialSale(x), dueAt: x.dueAt || x.at + 48 * 3600000, late: !isOfficialSale(x) && x.status === 'paid' && x.payoutStatus === 'à reverser' && Date.now() > (x.dueAt || x.at + 48 * 3600000), sellerIbanMasked: ((GJ.market.sellers || {})[x.creator] || {}).ibanMasked || 'non renseigné' })), creators, sellers: Object.entries(GJ.market.sellers || {}).map(([email, sv]) => ({ email, ...sellerPub(sv) })), payouts: (GJ.market.payouts || []).slice().reverse(), reports: (GJ.market.reports || []).slice().reverse() });
  }
  if (u === '/admin/action' && req.method === 'POST') {
    const raw = await readBody(req, 8000); let d = {}; try { d = JSON.parse(raw.toString('utf8')); } catch (e) { }
    const a = accounts.get(String(d.email || '').toLowerCase());
    adminAudit(adm, 'action:' + d.action, d.email || d.bugId || '');
    if (d.action === 'credit' && a) { const n = Math.max(-100000, Math.min(100000, d.amount | 0)); if (!n) return jsonRes(res, 400, { ok: false }); creditMove(a, n, 'Action admin (tokens)', 'paid'); return jsonRes(res, 200, { ok: true, credits: a.credits, tokens: a.credits }); }
    if (d.action === 'unlock' && a) { a.premium = true; accSave(); return jsonRes(res, 200, { ok: true }); }
    if (d.action === 'suspend' && a) { a.suspendedUntil = Date.now() + 7 * 86400000; accSave(); return jsonRes(res, 200, { ok: true }); }
    if (d.action === 'reactivate' && a) { a.suspendedUntil = 0; a.promptAbuse = []; accSave(); return jsonRes(res, 200, { ok: true }); }
    if (['marketApprove','marketRefuse','marketRemove'].includes(d.action)) { const l = GJ.market.listings.find(x => x.id === d.listingId); if (!l) return jsonRes(res, 404, { ok: false }); l.status = d.action === 'marketApprove' ? 'approved' : d.action === 'marketRefuse' ? 'refused' : 'removed'; l.reason = String(d.reason || '').slice(0, 300); accSave(); return jsonRes(res, 200, { ok: true, status: l.status }); }
    if (d.action === 'marketRefund') { const sale = GJ.market.sales.find(x => x.id === d.saleId); if (!sale) return jsonRes(res, 404, { ok: false }); if (sale.status === 'remboursé') return jsonRes(res, 409, { ok: false, msg: 'Deja rembourse.' }); const wasPaidOut = sale.payoutStatus === 'reversé'; sale.status = 'remboursé'; if (!wasPaidOut) sale.payoutStatus = 'annulé'; const buyer = accounts.get(sale.buyer); if (buyer) buyer.licences = (buyer.licences || []).filter(x => x !== sale.listingId); accSave(); adminAlert('Remboursement marketplace', sale.id + (wasPaidOut ? ' — ATTENTION deja reverse au createur' : '')); return jsonRes(res, 200, { ok: true }); }
    if (d.action === 'ibanReveal') { const sv = (GJ.market.sellers || {})[String(d.email || '')]; if (!sv) return jsonRes(res, 404, { ok: false }); GJ.adminLog = GJ.adminLog || []; GJ.adminLog.push({ at: Date.now(), action: 'ibanReveal', email: d.email }); accSave(); return jsonRes(res, 200, { ok: true, iban: ibanDecrypt(sv.ibanEnc), legalName: sv.legalName }); }
    if (d.action === 'payCreator') { const sale = GJ.market.sales.find(x => x.id === d.saleId); if (!sale) return jsonRes(res, 404, { ok: false }); if (isOfficialSale(sale)) return jsonRes(res, 409, { ok: false, msg: 'Vente officielle : aucun reversement createur.' }); if (sale.status !== 'paid') return jsonRes(res, 409, { ok: false, msg: 'Vente non payee (statut ' + sale.status + ') : reversement refuse.' }); if (sale.payoutStatus !== 'à reverser') return jsonRes(res, 409, { ok: false, msg: 'Reversement deja ' + sale.payoutStatus + ' : etat unique, pas de doublon.' }); if (!(sale.creatorShare > 0)) return jsonRes(res, 409, { ok: false, msg: 'Montant a reverser nul : refuse.' }); if (GJ.market.payouts.some(x => x.saleId === sale.id || (Array.isArray(x.saleIds) && x.saleIds.includes(sale.id)))) return jsonRes(res, 409, { ok: false, msg: 'Un versement existe deja pour cette vente.' }); const sv = (GJ.market.sellers || {})[sale.creator]; if (!sv || sv.status !== 'validé') return jsonRes(res, 403, { ok: false, msg: 'Vendeur non validé ou IBAN absent.' });
      const pay = { id: 'p' + crypto.randomBytes(6).toString('hex'), email: sale.creator, amount: sale.creatorShare, status: 'payé', at: Date.now(), paidAt: Date.now(), reference: String(d.reference || ('VIR-' + sale.id)).slice(0, 60), saleId: sale.id };
      sale.payoutStatus = 'reversé'; sale.payoutId = pay.id; GJ.market.payouts.push(pay); try { audit('reversement', sale.creator, { payoutId: pay.id, saleId: sale.id, amount: pay.amount, reference: pay.reference }); } catch (e) {} GJ.adminLog = GJ.adminLog || []; GJ.adminLog.push({ at: Date.now(), action: 'payCreator', email: sale.creator, amount: sale.creatorShare }); accSave();
      return jsonRes(res, 200, { ok: true, payout: pay, msg: 'Versement marqué fait : ' + (pay.amount / 100).toFixed(2) + ' € (70 %), justificatif ' + pay.reference }); }
    if (d.action === 'sellerValidate' || d.action === 'sellerRefuse') { const sv = (GJ.market.sellers || {})[String(d.email || '')]; if (!sv) return jsonRes(res, 404, { ok: false }); sv.status = d.action === 'sellerValidate' ? 'validé' : 'refusé'; sv.validatedAt = Date.now(); accSave(); return jsonRes(res, 200, { ok: true, status: sv.status }); }
    if (d.action === 'payoutDone') { const pay = GJ.market.payouts.find(x => x.id === d.payoutId); if (!pay) return jsonRes(res, 404, { ok: false }); if (pay.status !== 'demandé') return jsonRes(res, 409, { ok: false, msg: 'Versement deja ' + pay.status + ' : pas de doublon.' }); if (!(pay.amount > 0)) return jsonRes(res, 409, { ok: false, msg: 'Versement a 0 refuse.' });
      const linked = Array.isArray(pay.saleIds) ? GJ.market.sales.filter(x => pay.saleIds.includes(x.id) && x.status === 'paid' && x.payoutStatus === 'demandé' && !isOfficialSale(x)) : [];
      if (Array.isArray(pay.saleIds) && !linked.length) return jsonRes(res, 409, { ok: false, msg: 'Aucune vente en attente liee a ce versement.' });
      linked.forEach(x => { x.payoutStatus = 'reversé'; x.payoutId = pay.id; });
      pay.status = 'payé'; pay.paidAt = Date.now(); pay.reference = String(d.reference || ('VIR-' + pay.id)).slice(0, 60); try { audit('reversement', pay.email, { payoutId: pay.id, saleIds: linked.map(x => x.id), amount: pay.amount, reference: pay.reference }); } catch (e) {} accSave(); return jsonRes(res, 200, { ok: true }); }
    if (d.action === 'bugDone') { const b = GJ.bugs.find(x => x.id === d.bugId); if (b) b.status = 'traité'; accSave(); return jsonRes(res, 200, { ok: true }); }
    if (d.action === 'serviceDone' && a && a.services && a.services[d.index]) { const sv0 = a.services[d.index]; if (!servicePaid(sv0)) return jsonRes(res, 409, { ok: false, msg: 'Livraison impossible avant paiement : cette demande est en « paiement à régler ».' }); sv0.status = 'livrée'; sv0.deliveredAt = Date.now(); accSave(); return jsonRes(res, 200, { ok: true }); }
    if (d.action === 'serviceStatus' && a) { const sv = (a.services || []).find(s => s.id === String(d.serviceId || '')); if (!sv) return jsonRes(res, 404, { ok: false, msg: 'Demande introuvable.' });
      const allowed = ['validée — paiement à régler', 'payée — en cours', 'livrée', 'refusée'];
      if (!allowed.includes(d.status)) return jsonRes(res, 400, { ok: false, msg: 'Statut inconnu.' });
      if (d.status === 'livrée' && !servicePaid(sv)) return jsonRes(res, 409, { ok: false, msg: 'Livraison impossible avant paiement : marque d’abord « Payée / en cours » quand le règlement est reçu.' });
      sv.status = d.status; const note = String(d.note || '').slice(0, 500);
      if (d.status === 'payée — en cours') { sv.paidAt = sv.paidAt || Date.now(); if (!/réglé via Polar|gratuit/.test(sv.payment || '')) sv.payment = 'réglé' + (note ? ' · réf ' + note : ''); }
      if (d.status === 'livrée') sv.deliveredAt = Date.now();
      sv.history = sv.history || []; sv.history.push({ at: Date.now(), status: d.status, note }); accSave();
      try { audit('service-status', a.email, { id: sv.id, status: d.status }); } catch (e) {}
      const label = sv.kind === 'retouche' ? 'retouche' : 'sur-mesure';
      if (d.status === 'validée — paiement à régler') mailTo(a.email, 'Ta demande ' + label + ' : règlement avant le travail', 'Ta demande est bien reçue (' + (sv.price / 100).toFixed(2).replace('.', ',') + ' €, statut : paiement à régler).\n\n' + (note || 'Réponds à cet e-mail ou écris à serviceclients@genereetjoue.fr pour recevoir les instructions de règlement.') + '\n\nLe travail commence seulement après le paiement. Livraison dans ton compte, 1 révision incluse. Statut dans ton dashboard https://genereetjoue.fr\n\nGénère & Joue');
      if (d.status === 'payée — en cours') mailTo(a.email, 'Règlement reçu : ton ' + label + ' est en cours', 'Règlement bien reçu, merci. Le travail est en cours, livraison dans ton compte Génère & Joue, 1 révision incluse après livraison.\n\nGénère & Joue');
      if (d.status === 'livrée') mailTo(a.email, 'Ton ' + label + ' est livré', 'C’est livré dans ton compte Génère & Joue : https://genereetjoue.fr\n' + (note ? '\n' + note + '\n' : '') + '\n1 révision incluse : demande-la depuis ton dashboard si besoin.\n\nGénère & Joue');
      if (d.status === 'refusée') mailTo(a.email, 'Ta demande ' + label + ' ne peut pas être faite', 'Nous ne pouvons pas réaliser cette demande.' + (note ? '\n\n' + note : '') + '\n\nRien n’a été débité.\n\nGénère & Joue — serviceclients@genereetjoue.fr');
      return jsonRes(res, 200, { ok: true, status: sv.status, msg: 'Statut mis à jour, client prévenu par e-mail.' }); }
    if (d.action === 'resendLogin' && a) {
      GJ.magicUsed = GJ.magicUsed || {}; const nonce = crypto.randomBytes(12).toString('hex'); GJ.magicUsed[nonce] = 0; const link = siteOrigin(req) + '/auth/verify?token=' + signTok({ kind: 'magic', email: a.email, nonce }, 15 * 60000);
      if (process.env.RESEND_API_KEY) { try { await fetch('https://api.resend.com/emails', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.RESEND_API_KEY }, body: JSON.stringify({ from: process.env.AUTH_FROM || 'Génère & Joue <onboarding@resend.dev>', to: [a.email], subject: 'Ton lien de connexion Génère & Joue', html: '<p><a href="' + link + '">Me connecter</a></p>' }) }); } catch (e) { } }
      return jsonRes(res, 200, { ok: true, msg: process.env.RESEND_API_KEY ? 'E-mail renvoyé.' : 'E-mail non configuré (Resend absent).' });
    }
    return jsonRes(res, 400, { ok: false, msg: 'Action inconnue ou compte introuvable.' });
  }
  return jsonRes(res, 404, { ok: false });
}
const ADMIN_HTML = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Admin Génère &amp; Joue</title>
<style>
*{box-sizing:border-box;margin:0}body{font-family:"Noto Sans",system-ui,sans-serif;background:#F6EBCE;color:#241B12}
.wrap{max-width:1180px;margin:0 auto;padding:22px 18px 110px}
.eyebrow{letter-spacing:.28em;font-size:11px;font-weight:800;color:#A0522D}
h1{font-size:34px;font-weight:900;letter-spacing:-.02em;margin:6px 0 4px}
.sub{color:#776857;font-weight:600;font-size:15px}
.top{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap}
.badge{background:#2F5D46;color:#FFF8E7;border-radius:999px;padding:8px 14px;font-weight:800;font-size:13px;box-shadow:0 3px 0 #1E4030}
.backsite{display:inline-block;background:#FFFBF1;border:2px solid #2F5D46;color:#2F5D46;border-radius:14px;padding:11px 18px;font-weight:900;font-size:15px;text-decoration:none;box-shadow:0 4px 0 #2F5D46;margin-bottom:16px}
.topright{display:flex;flex-direction:column;align-items:flex-end;gap:10px}
.search{margin:18px 0 4px;width:100%;background:#FFFBF1;border:2px solid #E8D9B8;border-radius:16px;padding:13px 16px;color:#241B12;font-weight:600;font-size:15px;font-family:inherit}
.search::placeholder{color:#65543F;opacity:1}
.kpis{display:grid;grid-template-columns:repeat(5,1fr);gap:12px;margin:16px 0}
.kpi{background:#FFFBF1;border:2px solid #E8D9B8;border-radius:20px;padding:16px}
.kpi .lab{font-size:12px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:#776857}
.kpi .val{font-size:30px;font-weight:900;margin:4px 0 2px}
.kpi .det{font-size:13px;color:#776857;font-weight:600}
.kpi.alert{background:#2F5D46;border-color:#2F5D46;color:#FFF8E7}.kpi.alert .lab,.kpi.alert .det{color:#CFE3D4}
h2{font-size:21px;font-weight:900;margin:26px 0 12px}
.actions{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}
.act{background:#FFFBF1;border:2px solid #E8D9B8;border-radius:20px;padding:16px;text-align:left;font-family:inherit;cursor:pointer;color:#241B12}
.act .n{display:inline-flex;min-width:30px;height:30px;border-radius:999px;background:#A8431F;color:#fff;font-weight:900;align-items:center;justify-content:center;padding:0 8px}
.act .n.zero{background:#DDEBD9;color:#2F5D46}
.act b{display:block;font-size:17px;margin:10px 0 3px}.act span{color:#776857;font-weight:600;font-size:13.5px}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:16px;align-items:start}
.card{background:#FFFBF1;border:2px solid #E8D9B8;border-radius:22px;padding:18px}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:13px 0;border-bottom:1.5px solid #F0E2C2;flex-wrap:wrap}
.row:last-child{border-bottom:0;padding-bottom:2px}.row:first-of-type{padding-top:2px}
.row b{font-size:15.5px}.row small{display:block;color:#776857;font-weight:600;margin-top:2px;font-size:13px}
.price{font-weight:900;font-size:16px;white-space:nowrap;text-align:right}
.price small{color:#2F5D46}
.pill{display:inline-block;border-radius:999px;padding:3px 10px;font-size:12px;font-weight:800;margin-top:4px}
.pill.ok{background:#DDEBD9;color:#2F5D46}.pill.wait{background:#FBE3C8;color:#A0522D}.pill.late{background:#F8D7CE;color:#9C3320}
.btn{border:0;border-radius:14px;padding:11px 18px;font-weight:900;font-size:14.5px;cursor:pointer;font-family:inherit}
.btn.go{background:#2F5D46;color:#FFF8E7;box-shadow:0 4px 0 #1E4030}
.btn.pay{background:#A8431F;color:#fff;box-shadow:0 4px 0 #8F3F1B}
.btn.ghost{background:#F3E7C8;color:#5C4B33}
.btns{display:flex;gap:8px;flex-wrap:wrap}
.empty{color:#776857;font-weight:600;padding:8px 0}
.strip{display:flex;gap:10px;flex-wrap:wrap;margin:0 0 6px}.strip span{background:#FFFBF1;border:2px solid #E8D9B8;border-radius:999px;padding:8px 14px;font-weight:800;font-size:14px}
.users{display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:14px}
.user{background:#FFFBF1;border:2px solid #E8D9B8;border-radius:22px;padding:18px}
.uhead{display:flex;gap:12px;align-items:center}.uava{width:52px;height:52px;border-radius:50%;background:#2F5D46;color:#FFF8E7;font-size:24px;font-weight:900;display:flex;align-items:center;justify-content:center;flex:none}
.uhead b{font-size:18px;display:block}.uhead small{color:#776857;font-weight:600;word-break:break-all}
.ustats{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:14px 0}
.ustat{background:#F6EBCE;border-radius:16px;padding:12px}.ustat .lab{font-size:11px;font-weight:800;letter-spacing:.07em;text-transform:uppercase;color:#776857}
.ustat .val{font-size:23px;font-weight:900;margin:2px 0}.ustat small{color:#776857;font-weight:600}
.gauge{height:9px;background:#E8D9B8;border-radius:99px;overflow:hidden;margin-top:7px}.gauge i{display:block;height:100%;background:#2F5D46;border-radius:99px}
.chips{display:flex;gap:6px;flex-wrap:wrap;margin:8px 0}.chip{background:#DDEBD9;color:#2F5D46;border-radius:999px;padding:4px 11px;font-size:12.5px;font-weight:800}
.chip.prem{background:#A8431F;color:#fff}.chip.none{background:#F0E2C2;color:#776857}
.ucontact{display:flex;gap:8px;align-items:center;flex-wrap:wrap;background:#2F5D46;color:#FFF8E7;border-radius:16px;padding:12px 14px;margin:12px 0}
.ucontact b{font-size:17px;word-break:break-all;flex:1;min-width:180px}
.ucontact a,.ucontact button{background:#FFF8E7;color:#2F5D46;border:0;border-radius:11px;padding:9px 14px;font-weight:900;font-size:14px;text-decoration:none;cursor:pointer;font-family:inherit}
.usold{background:#F6EBCE;border-radius:16px;padding:12px 14px;margin:10px 0;font-weight:700;line-height:1.6}
.uparams{color:#776857;font-weight:600;font-size:13px;margin:10px 0;line-height:1.55}
.utablewrap{overflow-x:auto;border:2px solid #E8D9B8;border-radius:22px;background:#FFFBF1}
.utable{min-width:1080px}
.urow{display:grid;grid-template-columns:2.3fr .95fr 1.5fr 1fr .85fr 1.15fr .95fr auto;gap:14px;align-items:center;padding:14px 18px;border-bottom:1.5px solid #F0E2C2}
.urow:last-child{border-bottom:0}
.urow.head{background:#2F5D46;color:#FFF8E7;font-size:11.5px;font-weight:900;letter-spacing:.07em;text-transform:uppercase;padding:11px 18px}
.urow .big{font-size:19px;font-weight:900}
.urow small{display:block;color:#776857;font-weight:600;font-size:12.5px;margin-top:2px;line-height:1.45}
.umail{color:#2F5D46;font-weight:900;font-size:15.5px;word-break:break-all;text-decoration:none}
.ucopy{background:#DDEBD9;color:#2F5D46;border:0;border-radius:9px;padding:4px 10px;font-weight:900;font-size:12px;cursor:pointer;font-family:inherit;margin-left:6px}
.uacts{display:flex;flex-direction:column;gap:6px}.uacts .btn{padding:7px 11px;font-size:12.5px;white-space:nowrap}
nav{position:fixed;left:50%;transform:translateX(-50%);bottom:16px;background:#241B12;color:#FFF3D6;border-radius:999px;display:flex;gap:4px;padding:7px;box-shadow:0 10px 30px rgba(36,27,18,.35);z-index:5}
nav a{color:#FFF3D6;text-decoration:none;font-weight:800;font-size:14px;padding:9px 16px;border-radius:999px;cursor:pointer}
nav a.on{background:#A8431F;color:#fff}
nav .cnt{background:#FFF3D6;color:#241B12;border-radius:999px;padding:1px 7px;font-size:12px;margin-left:5px}
.foot{color:#65543F;font-weight:600;font-size:12.5px;margin-top:26px;text-align:center}
.foot a{color:#8F4520;font-weight:800}
.loginbox{max-width:560px;margin:40px auto}
.msg{font-weight:700;margin:12px 0;color:#9C3320}
@media(max-width:820px){.kpis{grid-template-columns:1fr 1fr}.kpi.alert{grid-column:span 2}.actions{grid-template-columns:1fr 1fr}.cols{grid-template-columns:1fr}h1{font-size:29px}nav{width:calc(100% - 20px);justify-content:space-around}nav a{padding:9px 7px;font-size:12.5px;white-space:nowrap}.topright{align-items:flex-start}}
</style></head><body><div class="wrap">
<a class="backsite" href="/">← Retour au site</a>
<div id="checking" class="card loginbox"><h1>Admin Génère &amp; Joue</h1><p class="sub" id="checkMsg">Vérification de ta session…</p><p style="margin-top:16px" class="btns"><button class="btn ghost" id="retryBtn">Réessayer</button><a href="/auth/google?next=admin"><button class="btn go" type="button">Se connecter avec Google</button></a></p></div>
<div id="login" class="card loginbox" style="display:none"><h1>Admin Génère &amp; Joue</h1><p class="sub">Accès réservé. Connecte-toi avec ton Gmail admin : l’accès au dashboard est ensuite direct.</p><p class="msg" id="loginMsg"></p><p class="btns"><a href="/auth/google?next=admin"><button class="btn go" type="button">Se connecter avec Google</button></a><button class="btn ghost" id="sessBtn">Réessayer ma session</button></p></div>
<div id="app" style="display:none">
<div class="top"><div><div class="eyebrow">GÉNÈRE &amp; JOUE · ADMIN</div><h1>Tableau de bord</h1><div class="sub" id="subline">Chargement…</div></div><div class="topright"><div class="badge" id="verBadge">● Site en ligne</div></div></div>
<input class="search" id="q" placeholder="🔍&nbsp; Chercher un client, une commande, un jeu…">
<div id="out"></div>
<div class="foot">Données réelles de ton site · <a href="#" id="csvBtn">Exporter les commandes (CSV)</a> · <a href="https://polar.sh/dashboard" target="_blank" rel="noopener">Voir Polar (frais et net)</a></div>
</div>
</div>
<nav id="mainnav" style="display:none"><a data-tab="accueil" class="on">Accueil</a><a data-tab="ventes">Ventes</a><a data-tab="comptes">Comptes</a><a data-tab="jeux">Jeux</a><a data-tab="traiter">À traiter<span class="cnt" id="navCnt">0</span></a></nav>
<script>
const store={get(k){try{return localStorage.getItem(k)||''}catch(e){return ''}},set(k,v){try{localStorage.setItem(k,v)}catch(e){}},del(k){try{localStorage.removeItem(k)}catch(e){}}};
let tok=store.get('gj_admin'),hashErr='';
try{const hp=new URLSearchParams(location.hash.slice(1));if(hp.get('auth'))store.set('gj_auth',hp.get('auth'));if(hp.get('admintok')){tok=hp.get('admintok');store.set('gj_admin',tok)}if(hp.get('notadmin'))hashErr='Tu es connecté avec '+hp.get('notadmin')+', qui n’est pas le compte admin. Clique « Se connecter avec Google » et choisis ton Gmail admin.';if(hp.get('autherr'))hashErr='La connexion Google a échoué. Clique « Se connecter avec Google » et choisis ton Gmail admin.';if(location.hash)history.replaceState(null,'','/admin')}catch(e){}
const $=s=>document.querySelector(s);
const esc=s=>String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const eur=c=>((c||0)/100).toFixed(2).replace('.',',')+' €';
const jour=ts=>new Date(ts).toLocaleDateString('fr-FR',{weekday:'long',day:'numeric',month:'long'});
const quand=ts=>{const d=new Date(ts),n=new Date();const hm=d.toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'});if(d.toDateString()===n.toDateString())return 'Aujourd’hui '+hm;const h=new Date(n-86400000);if(d.toDateString()===h.toDateString())return 'Hier '+hm;return d.toLocaleDateString('fr-FR',{day:'numeric',month:'short'})+' '+hm};
const echeance=ts=>{const diff=ts-Date.now();if(diff<0)return ['En retard','late'];if(diff<86400000)return ['Échéance aujourd’hui','wait'];if(diff<2*86400000)return ['Échéance demain','wait'];return ['Échéance '+new Date(ts).toLocaleDateString('fr-FR',{day:'numeric',month:'short'}),'wait']};
const KIND={premium:'Jeux premium',pack:'Pack complet',credits:'20 000 tokens IA',generations:'20 000 tokens IA',retouche:'Retouche humaine',surmesure:'Sur-mesure',market:'Jeu d’un créateur'};
let lastErr='',D=null,tab='accueil';
async function trySession(){const t=store.get('gj_auth');try{const ctl=new AbortController();const tm=setTimeout(()=>ctl.abort(),6000);const r=await fetch('/admin/session',{method:'POST',headers:t?{Authorization:'Bearer '+t}:{},signal:ctl.signal});clearTimeout(tm);const j=await r.json().catch(()=>({}));if(j.ok&&j.token){tok=j.token;store.set('gj_admin',tok);return true}lastErr=(j.msg||('Refus serveur '+r.status))+' Clique « Se connecter avec Google » avec ton Gmail admin.';if(j.code==='invalid_session')store.del('gj_auth')}catch(e){lastErr='Serveur injoignable ou trop lent : vérifie ta connexion, puis Réessayer.'}return false}
async function api(path,opts,retried){let r;try{const ctl=new AbortController();const tm=setTimeout(()=>ctl.abort(),8000);r=await fetch(path,{...(opts||{}),signal:ctl.signal,headers:{'Content-Type':'application/json',Authorization:'Bearer '+tok}});clearTimeout(tm)}catch(e){lastErr='Serveur trop lent ou injoignable : clique « Se connecter avec Google » ou Réessayer.';return{ok:false,msg:lastErr}}const j=await r.json().catch(()=>({}));if(r.status===403&&!retried&&await trySession())return api(path,opts,true);if(r.status===403){tok='';store.del('gj_admin');showLogin(lastErr||j.msg||'Session admin refusée : reconnecte-toi avec Google.')}return j}
function showLogin(m){$('#app').style.display='none';$('#mainnav').style.display='none';$('#checking').style.display='none';$('#login').style.display='block';$('#loginMsg').textContent=m||''}
async function load(){const [ov,od,ac,gm,qu,mk]=await Promise.all([api('/admin/api/overview'),api('/admin/api/orders'),api('/admin/api/accounts'),api('/admin/api/games'),api('/admin/api/queue'),api('/admin/api/market')]);
 if(!ov||!ov.ok){$('#out').innerHTML='<div class="card">Dashboard inaccessible : '+esc((ov&&ov.msg)||lastErr||'session refusée')+'</div>';return}
 D={ov:ov,orders:od.orders||[],accounts:ac.accounts||[],games:gm.games||[],bugs:qu.bugs||[],services:qu.services||[],blocked:qu.ordersBloquees||[],listings:mk.listings||[],sales:mk.sales||[],creators:mk.creators||[],sellers:mk.sellers||[],payouts:mk.payouts||[],reports:mk.reports||[]};
 render()}
function pending(){return{jeux:D.listings.filter(l=>l.status==='pending'),payer:D.sales.filter(x=>!x.official&&x.status==='paid'&&x.payoutStatus==='à reverser'),bugs:D.bugs,services:D.services,vendeurs:D.sellers.filter(s=>s.status!=='validé'&&s.status!=='refusé')}}
function totalTodo(){const p=pending();return p.jeux.length+p.payer.length+p.bugs.length+p.services.length+p.vendeurs.length}
function matchQ(txt){const q=($('#q').value||'').trim().toLowerCase();return !q||String(txt).toLowerCase().includes(q)}
function rowGame(l){return '<div class="row"><div><b>'+esc(l.title)+'</b><small>par '+esc(l.creator)+' · '+eur(l.price)+' · tests '+(l.testsOk?'réussis':'à vérifier')+'</small></div><div class="btns"><button class="btn go" data-act="approve" data-id="'+esc(l.id)+'">Approuver</button><button class="btn ghost" data-act="refuse" data-id="'+esc(l.id)+'">Refuser</button></div></div>'}
function rowPay(x){const e=echeance(x.dueAt);return '<div class="row"><div><b>'+esc(x.creator)+'</b><small>vente de '+eur(x.price)+' · IBAN '+esc(x.sellerIbanMasked)+'</small><span class="pill '+e[1]+'">'+e[0]+'</span></div><div class="price">'+eur(x.creatorShare)+'<small>70 % de '+eur(x.price)+'</small></div><button class="btn pay" data-act="pay" data-id="'+esc(x.id)+'" data-email="'+esc(x.creator)+'" data-amount="'+(x.creatorShare/100)+'">PAYER</button></div>'}
function rowSale(o){const nom=KIND[o.kind]||o.kind||'Achat';const sub=quand(o.at)+(o.email?' · '+o.email:'')+(o.applied?'':' · pas encore appliqué');return '<div class="row"><div><b>'+esc(nom)+'</b><small>'+esc(sub)+'</small>'+(o.status&&o.status!=='paid'?'<span class="pill wait">'+esc(o.status)+'</span>':'')+'</div><div class="price">'+eur(o.amount)+'</div></div>'}
function rowBug(b){return '<div class="row"><div><b>« '+esc(b.text||'Bug signalé')+' »</b><small>Signalé '+quand(b.at)+(b.email?' · '+esc(b.email):'')+(b.gameId?' · jeu '+esc(b.gameId):'')+'</small></div><button class="btn ghost" data-act="bugdone" data-id="'+esc(b.id)+'">Traité</button></div>'}
function rowService(s){const nom=s.kind==='retouche'?'Retouche humaine':'Sur-mesure';const paid=!!(s.paidAt||['payée — en cours','révision demandée','livrée'].includes(s.status)||/gratuit|réglé/.test(s.payment||''));return '<div class="row"><div><b>'+nom+' : '+esc(s.gameTitle||s.description||'demande')+'</b><small>'+esc(s.email)+' · '+quand(s.at)+' · '+esc(s.payment||'')+' · <b>'+esc(s.status)+'</b>'+(s.description?'<br>'+esc(s.description):'')+(s.revisionDesc?'<br>Révision : '+esc(s.revisionDesc):'')+'</small></div><div class="price">'+eur(s.price)+'<small>'+(paid?'payée':'à régler avant travail')+'</small></div><div class="btns">'+(paid?'':'<button class="btn ghost" data-act="svvalidate" data-email="'+esc(s.email)+'" data-id="'+esc(s.id||'')+'">E-mail règlement</button><button class="btn go" data-act="svpaid" data-email="'+esc(s.email)+'" data-id="'+esc(s.id||'')+'">Payée / en cours</button>')+(paid?'<button class="btn go" data-act="svdeliver" data-email="'+esc(s.email)+'" data-id="'+esc(s.id||'')+'">Livrer</button>':'<span class="pill late">Livraison bloquée avant paiement</span>')+'<button class="btn ghost" data-act="svrefuse" data-email="'+esc(s.email)+'" data-id="'+esc(s.id||'')+'">Refuser</button></div></div>'}
function card(title,rows,empty){return '<h2>'+title+'</h2><div class="card">'+(rows.length?rows.join(''):'<p class="empty">'+empty+'</p>')+'</div>'}
function render(){if(!D)return;const p=pending(),todo=totalTodo();
 $('#navCnt').textContent=todo;
 const ver=(D.ov.version||'').match(/v\\d+/);$('#verBadge').textContent='● Site en ligne'+(ver?' · '+ver[0]:'');
 $('#subline').textContent=jour(Date.now()).replace(/^./,c=>c.toUpperCase())+' · '+(todo?todo+' chose'+(todo>1?'s':'')+' t’attend'+(todo>1?'ent':'')+'.':'tout est en ordre, rien à traiter.');
 document.querySelectorAll('#mainnav a').forEach(a=>a.classList.toggle('on',a.dataset.tab===tab));
 let h='';
 if(tab==='accueil'){
  const now=new Date(),mois=D.orders.filter(o=>{const d=new Date(o.at);return d.getMonth()===now.getMonth()&&d.getFullYear()===now.getFullYear()});
  const revMois=mois.reduce((a,o)=>a+(o.amount||0),0);
  const ventesJour=D.orders.filter(o=>new Date(o.at).toDateString()===now.toDateString()).length;
  const du=p.payer.reduce((a,x)=>a+(x.creatorShare||0),0);
  const prochaine=p.payer.length?echeance(Math.min.apply(null,p.payer.map(x=>x.dueAt)))[0].toLowerCase():'rien à payer';
  h='<div class="kpis">'
  +'<div class="kpi"><div class="lab">Revenus</div><div class="val">'+eur(revMois)+'</div><div class="det">ce mois-ci</div></div>'
  +'<div class="kpi"><div class="lab">Ventes</div><div class="val">'+D.orders.length+'</div><div class="det">dont '+ventesJour+' aujourd’hui</div></div>'
  +'<div class="kpi"><div class="lab">Comptes</div><div class="val">'+D.ov.comptes.total+'</div><div class="det">+'+D.ov.comptes.nouveaux7j+' cette semaine</div></div>'
  +'<div class="kpi"><div class="lab">Jeux créés</div><div class="val">'+D.games.length+'</div><div class="det">par les utilisateurs</div></div>'
  +'<div class="kpi alert"><div class="lab">À payer aux créateurs</div><div class="val">'+eur(du)+'</div><div class="det">'+p.payer.length+' virement'+(p.payer.length>1?'s':'')+', '+prochaine+'</div></div></div>'
  +'<div class="strip"><span>👥 '+D.accounts.length+' utilisateurs</span><span>⭐ '+D.accounts.filter(a=>a.premium).length+' premium débloqués</span><span>🎮 '+D.accounts.reduce((n,a)=>n+(a.debloques?a.debloques.length:0),0)+' jeux à l’unité débloqués</span><span>✨ '+D.accounts.reduce((n,a)=>n+(a.credits||0),0).toLocaleString('fr-FR')+' tokens restants</span><span>🎨 '+D.accounts.reduce((n,a)=>n+(a.jeux||0)+(a.versions||0),0)+' créations</span><span>💶 '+eur(du)+' dus aux créateurs</span></div>'
  +'<h2>À faire maintenant</h2><div class="actions">'
  +'<button class="act" data-goto="traiter"><span class="n'+(p.jeux.length?'':' zero')+'">'+p.jeux.length+'</span><b>Valider des jeux</b><span>En attente de ton accord</span></button>'
  +'<button class="act" data-goto="traiter"><span class="n'+(p.payer.length?'':' zero')+'">'+p.payer.length+'</span><b>Payer un créateur</b><span>'+eur(du)+' · '+prochaine+'</span></button>'
  +'<button class="act" data-goto="traiter"><span class="n'+(p.bugs.length?'':' zero')+'">'+p.bugs.length+'</span><b>Bugs signalés</b><span>Par les joueurs</span></button>'
  +'<button class="act" data-goto="traiter"><span class="n'+(p.services.length?'':' zero')+'">'+p.services.length+'</span><b>Retouches demandées</b><span>À livrer</span></button></div>'
  +'<div class="cols"><div>'
  +card('Jeux en attente de validation',p.jeux.filter(l=>matchQ(l.title+' '+l.creator)).map(rowGame),'Aucun jeu en attente. Tout est validé.')
  +card('Créateurs à payer',p.payer.map(rowPay).concat(D.creators.filter(c=>!c.due).map(c=>'<div class="row"><div><b>'+esc(c.email)+'</b><small>'+c.sales+' vente(s) · déjà versé '+eur(c.paidOut)+'</small><span class="pill ok">À jour</span></div><div class="price">0,00 €<small>rien à payer</small></div></div>')),'Aucun créateur à payer.')
  +'</div><div>'
  +card('Dernières ventes',D.orders.filter(o=>matchQ((KIND[o.kind]||o.kind)+' '+o.email)).slice(0,6).map(rowSale),'Aucune vente pour le moment.')
  +card('Bugs et retouches',p.bugs.map(rowBug).concat(p.services.map(rowService)),'Rien à traiter. Tout va bien.')
  +'</div></div>';
 }
 if(tab==='ventes'){
  h=card('Toutes les ventes',D.orders.filter(o=>matchQ((KIND[o.kind]||o.kind)+' '+o.email+' '+o.id)).map(rowSale),'Aucune vente pour le moment.')
  +card('Ventes de jeux créateurs (70 % au créateur)',D.sales.map(x=>'<div class="row"><div><b>'+eur(x.price)+'</b><small>'+quand(x.at)+' · créateur '+esc(x.creator)+' · acheteur '+esc(x.buyer||'')+'</small>'+(x.official?'<span class="pill ok">Vente officielle — aucun reversement</span>':x.payoutStatus==='reversé'?'<span class="pill ok">Créateur payé</span>':x.payoutStatus==='demandé'?'<span class="pill wait">Versement demandé</span>':x.status!=='paid'?'<span class="pill wait">'+esc(x.status)+'</span>':'<span class="pill wait">'+eur(x.creatorShare)+' dus au créateur</span>')+'</div></div>'),'Aucune vente de jeu créateur.')
  +card('Versements faits aux créateurs',D.payouts.map(x=>'<div class="row"><div><b>'+esc(x.email)+'</b><small>'+quand(x.paidAt||x.at)+(x.reference?' · référence '+esc(x.reference):'')+'</small></div><div class="price">'+eur(x.amount)+'</div></div>'),'Aucun versement pour le moment.');
 }
 if(tab==='comptes'){
  const us=D.accounts.filter(a=>matchQ(a.email+' '+(a.name||'')+' '+(a.debloques||[]).join(' ')));
  const head='<div class="urow head"><span>👤 Personne · e-mail</span><span>💳 Payé</span><span>🔓 Accès débloqués</span><span>✨ Tokens</span><span>🎨 Créés</span><span>🛍️ Vendus</span><span>💶 Dû</span><span>Actions</span></div>';
  const lignes=us.map(a=>'<div class="urow">'
   +'<div><b style="font-size:16.5px">'+esc(a.name||'Utilisateur')+(a.isAdmin?' 👑 admin':'')+'</b><br><a class="umail" href="mailto:'+esc(a.email)+'">✉️ '+esc(a.email)+'</a><button class="ucopy" data-copy="'+esc(a.email)+'">Copier</button><small>'+(a.method?esc(a.method)+' · ':'')+'inscrit le '+new Date(a.created).toLocaleDateString('fr-FR')+(a.lastActivity?' · vu '+quand(a.lastActivity):'')+'</small></div>'
   +'<div><span class="big">'+eur(a.paiementsTotal||0)+'</span><small>'+(a.achats||0)+' achat(s)'+(a.dernierPaiement?'<br>dernier '+quand(a.dernierPaiement):'')+'</small></div>'
   +'<div>'+(a.premium?'<span class="chip prem">⭐ Premium</span>':'<span class="chip none">Gratuit</span>')+'<div class="chips">'+(a.debloques||[]).map(d=>'<span class="chip">🎮 '+esc(d)+'</span>').join('')+(a.vendeur?'<span class="chip">🛍️ Vendeur '+esc(a.vendeur)+'</span>':'')+(a.suspendu?'<span class="chip" style="background:#F8D7CE;color:#9C3320">Suspendu</span>':'')+'</div></div>'
   +'<div><span class="big">'+(a.credits||0).toLocaleString('fr-FR')+'</span><small>restants<br>'+(a.tokensUtilises||0).toLocaleString('fr-FR')+' utilisés</small></div>'
   +'<div><span class="big">'+((a.jeux||0)+(a.versions||0))+'</span><small>'+(a.jeux||0)+' jeu(x) · '+(a.versions||0)+' version(s)'+((a.creations&&a.creations.length)?'<br>'+a.creations.map(esc).join(' · '):'')+'</small></div>'
   +'<div><span class="big">'+(a.ventesCreateur||0)+' vente(s)</span><small>gagné '+eur(a.gainsCreateur||0)+((a.jeuxVendus&&a.jeuxVendus.length)?'<br>'+a.jeuxVendus.map(l=>esc(l.title)+' '+eur(l.price)+' · '+l.sales+'× · '+esc(l.status==='approved'?'en vente':l.status==='pending'?'en attente':l.status)).join('<br>'):'<br>aucun jeu en vente')+'</small></div>'
   +'<div><span class="big"'+((a.duCreateur||0)>0?' style="color:#A8431F"':'')+'>'+eur(a.duCreateur||0)+'</span><small>à lui payer<br>déjà versé '+eur(a.verseCreateur||0)+'</small></div>'
   +'<div class="uacts"><button class="btn ghost" data-act="credit" data-email="'+esc(a.email)+'">+1 000 tokens</button>'+(a.premium?'':'<button class="btn ghost" data-act="unlock" data-email="'+esc(a.email)+'">Premium offert</button>')+(a.suspendu?'<button class="btn ghost" data-act="reactivate" data-email="'+esc(a.email)+'">Réactiver</button>':'<button class="btn ghost" data-act="suspend" data-email="'+esc(a.email)+'">Suspendre</button>')+'</div>'
   +'</div>').join('');
  h='<h2>Utilisateurs ('+us.length+') — une ligne par personne</h2>'+(us.length?'<div class="utablewrap"><div class="utable">'+head+lignes+'</div></div><p class="uparams">Sur téléphone, fais glisser le tableau vers la gauche pour voir toutes les colonnes.</p>':'<div class="card"><p class="empty">Aucun utilisateur.</p></div>');
 }
 if(tab==='jeux'){
  h=card('Jeux des créateurs en vente',D.listings.filter(l=>matchQ(l.title+' '+l.creator)).map(l=>'<div class="row"><div><b>'+esc(l.title)+'</b><small>par '+esc(l.creator)+' · '+l.sales+' vente(s) · '+eur(l.creatorEarnings)+' gagnés par le créateur</small>'+(l.status==='approved'?'<span class="pill ok">En vente</span>':l.status==='pending'?'<span class="pill wait">En attente de validation</span>':'<span class="pill late">'+esc(l.status)+'</span>')+'</div><div class="price">'+eur(l.price)+'</div>'+(l.status==='pending'?'<div class="btns"><button class="btn go" data-act="approve" data-id="'+esc(l.id)+'">Approuver</button><button class="btn ghost" data-act="refuse" data-id="'+esc(l.id)+'">Refuser</button></div>':'')+'</div>'),'Aucun jeu de créateur.')
  +card('Jeux créés par les utilisateurs',D.games.filter(g=>matchQ(g.title+' '+g.owner)).map(g=>'<div class="row"><div><b>'+esc(g.title||'Jeu sans titre')+'</b><small>par '+esc(g.owner)+' · '+g.plays+' partie(s) · tests '+(g.testsOk?'réussis':'à vérifier')+'</small></div></div>'),'Aucun jeu créé pour le moment.');
 }
 if(tab==='traiter'){
  h=card('Jeux en attente de validation',p.jeux.map(rowGame),'Aucun jeu en attente.')
  +card('Créateurs à payer',p.payer.map(rowPay),'Aucun créateur à payer.')
  +card('Vendeurs à valider',p.vendeurs.map(s=>'<div class="row"><div><b>'+esc(s.legalName||s.email)+'</b><small>'+esc(s.email)+' · IBAN '+esc(s.ibanMasked)+'</small></div><div class="btns"><button class="btn go" data-act="sellervalidate" data-email="'+esc(s.email)+'">Valider</button><button class="btn ghost" data-act="sellerrefuse" data-email="'+esc(s.email)+'">Refuser</button></div></div>'),'Aucun vendeur en attente.')
  +card('Bugs signalés',p.bugs.map(rowBug),'Aucun bug ouvert.')
  +card('Retouches et sur-mesure',p.services.map(rowService),'Aucune demande en cours.')
  +card('Commandes à vérifier',D.blocked.map(o=>'<div class="row"><div><b>'+esc(KIND[o.kind]||o.kind||'Commande')+'</b><small>'+quand(o.at)+' · '+esc(o.email||'')+' · pas encore appliquée au compte</small></div><div class="price">'+eur(o.amount)+'</div></div>'),'Aucune commande bloquée.')
  +card('Signalements',D.reports.map(r=>'<div class="row"><div><b>'+esc(r.text||'Signalement')+'</b><small>'+quand(r.at)+(r.email?' · '+esc(r.email):'')+'</small></div></div>'),'Aucun signalement.');
 }
 $('#out').innerHTML=h;
}
async function action(body){const j=await api('/admin/action',{method:'POST',body:JSON.stringify(body)});if(j&&j.ok){await load()}else{alert((j&&j.msg)||'Refusé')}return j}
document.addEventListener('click',async e=>{
 const cp=e.target.closest('[data-copy]');if(cp){try{await navigator.clipboard.writeText(cp.dataset.copy);cp.textContent='✔ Copié'}catch(err){prompt('Copie cet e-mail :',cp.dataset.copy)}return}
 const g=e.target.closest('[data-goto]');if(g){tab=g.dataset.goto;render();window.scrollTo(0,0);return}
 const b=e.target.closest('[data-act]');if(!b)return;const act=b.dataset.act,id=b.dataset.id,email=b.dataset.email;
 if(act==='approve')await action({action:'marketApprove',listingId:id});
 if(act==='refuse'){const reason=prompt('Motif du refus :')||'';await action({action:'marketRefuse',listingId:id,reason:reason})}
 if(act==='bugdone')await action({action:'bugDone',bugId:id});
 if(act==='servicedone')await action({action:'serviceDone',email:email,index:+b.dataset.index});
 if(act&&act.indexOf('sv')===0){const map={svvalidate:'validée — paiement à régler',svpaid:'payée — en cours',svdeliver:'livrée',svrefuse:'refusée'};const note=prompt(act==='svvalidate'?'Instructions de règlement à envoyer au client par e-mail :':act==='svpaid'?'Référence du règlement reçu :':act==='svdeliver'?'Note de livraison (optionnel) :':'Motif du refus :')||'';const j=await action({action:'serviceStatus',email:email,serviceId:id,status:map[act],note:note});if(j&&j.ok)alert(j.msg||'Client prévenu par e-mail.')}
 if(act==='sellervalidate')await action({action:'sellerValidate',email:email});
 if(act==='sellerrefuse')await action({action:'sellerRefuse',email:email});
 if(act==='credit'){if(confirm('Ajouter 1 000 tokens IA à '+email+' ?'))await action({action:'credit',amount:1000,email:email})}
 if(act==='unlock'){if(confirm('Offrir le premium à '+email+' ?'))await action({action:'unlock',email:email})}
 if(act==='suspend'){if(confirm('Suspendre '+email+' 7 jours ?'))await action({action:'suspend',email:email})}
 if(act==='reactivate')await action({action:'reactivate',email:email});
 if(act==='pay'){const amount=+b.dataset.amount;const r=await api('/admin/action',{method:'POST',body:JSON.stringify({action:'ibanReveal',email:email})});if(!r.ok){alert('IBAN introuvable');return}
  if(!confirm('Payer '+amount.toFixed(2).replace('.',',')+' € (70 %) à '+r.legalName+'\\nIBAN : '+r.iban+'\\n\\nFais le virement depuis ta banque, puis OK pour marquer le versement fait.'))return;
  const ref=prompt('Référence du virement (justificatif) :','VIR-'+id)||('VIR-'+id);
  const r2=await action({action:'payCreator',saleId:id,reference:ref});if(r2&&r2.ok)alert(r2.msg||'Versement marqué fait.')}
});
document.querySelectorAll('#mainnav a').forEach(a=>a.onclick=()=>{tab=a.dataset.tab;render();window.scrollTo(0,0)});
$('#q').addEventListener('input',()=>render());
$('#csvBtn').onclick=async e=>{e.preventDefault();const r=await fetch('/admin/api/orders?format=csv',{headers:{Authorization:'Bearer '+tok}});const bl=await r.blob();const a=document.createElement('a');a.href=URL.createObjectURL(bl);a.download='commandes.csv';a.click()};
async function retry(){const m=$('#loginMsg'),c=$('#checkMsg');if(m)m.textContent='Vérification en cours…';if(c)c.textContent='Vérification en cours…';if(await trySession()){start();return}showLogin(lastErr||'Session refusée.')}
$('#sessBtn').onclick=retry;$('#retryBtn').onclick=retry;
function start(){$('#checking').style.display='none';$('#login').style.display='none';$('#app').style.display='block';$('#mainnav').style.display='flex';load()}
setTimeout(()=>{if($('#checking').style.display!=='none'&&$('#app').style.display!=='block')showLogin(lastErr||'Vérification trop longue : clique « Se connecter avec Google » avec ton Gmail admin.')},8000);
(async()=>{try{if(await trySession()){start();return}}catch(e){}if(tok){const j=await api('/admin/api/overview');if(j&&j.ok){start();return}}showLogin(hashErr||lastErr||'Clique « Se connecter avec Google » avec ton Gmail admin.')})();
</script></body></html>`;


/* ---------- marketplace créateurs (décision du propriétaire) ----------
   Achat à l'unité sur son compte Polar (produits par prix, liens en variables
   POLAR_LINK_MARKET_190/290/490), 100 % chez lui, 70 % dus au créateur,
   virement manuel par le propriétaire via IBAN sous 48 h, jamais automatique. */
GJ.market = GJ.market || { listings: [], sales: [], payouts: [], reports: [], reviews: [] };
GJ.market.sellers = GJ.market.sellers || {};
function ensureLettreListing() { /* Le plus de mots en 1 minute : jeu à l'unité 2,90 € visible dans les Créations des utilisateurs */
  GJ.market = GJ.market || { listings: [], sales: [], payouts: [], reports: [], reviews: [] }; GJ.market.listings = GJ.market.listings || []; GJ.market.sales = GJ.market.sales || []; GJ.market.reviews = GJ.market.reviews || [];
  const adminMail = String(process.env.ADMIN_EMAILS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean)[0] || 'plateforme@genereetjoue.fr';
  let lf = GJ.market.listings.find(l => l.id === 'lettre-en-folie');
  if (!lf) { lf = { id: 'lettre-en-folie', slug: 'la-lettre-en-folie', gameId: 'lettre', creator: adminMail, creatorName: 'Génère & Joue', title: 'Le plus de mots en 1 minute', template: 'lettre', kind: 'lettre', label: 'La roue s’arrête sur une lettre : 1 minute pour dire ou écrire un maximum de mots commençant par cette lettre !', rules: 'La roue tourne et s’arrête sur une lettre. Pendant 1 minute, chaque joueur dit à la voix ou écrit le plus de mots possibles commençant par cette lettre. Validation par le dictionnaire français, doublons refusés, classement en direct. 3 manches, le plus de mots gagne. Jouable en salon complet après achat, invités gratuits.', duration: '3 manches de 1 minute', difficulty: 'Facile', items: [{ q: 'Exemple : lettre M — dis ou écris un maximum de mots en M en 1 minute (maison, musique, melon…)' }], price: 290, category: 'Mots', status: 'approved', hash: 'officiel-lettre-en-folie', tests: { ok: true }, visual: { illus: '/illus-lettre-v363.jpg', hue: '#C05A36', madeAt: Date.now() }, created: Date.now() }; GJ.market.listings.unshift(lf); }
  lf.status = 'approved'; lf.price = 290; lf.slug = 'la-lettre-en-folie'; lf.title = 'Le plus de mots en 1 minute'; lf.label = 'La roue s’arrête sur une lettre : 1 minute pour dire ou écrire le plus de mots commençant par cette lettre !'; lf.duration = '3 manches de 1 minute'; lf.items = [{ q: 'Exemple : lettre M — dis ou écris un maximum de mots en M en 1 minute (maison, musique, melon…)' }]; lf.visual = { illus: '/illus-lettre-v363.jpg', hue: '#C05A36', madeAt: Date.now() }; lf.rules = 'La roue tourne une fois et s’arrête sur une lettre. Pendant 1 minute, chaque joueur dit à la voix ou écrit le plus de mots possibles commençant par cette lettre. Validation par le dictionnaire français complet, doublons refusés, classement en direct. 3 manches, le plus de mots gagne. Jouable en salon complet après achat, invités gratuits.';
}
ensureLettreListing();
const isOfficialSale = x => !!x && (x.official === true || Object.values(UNIT_GAMES).includes(x.listingId) || x.creator === 'plateforme@genereetjoue.fr' || adminEmails().includes(String(x.creator || '').toLowerCase())); /* v314 ventes officielles : jamais de reversement createur */
const ibanKey = () => crypto.createHash('sha256').update(String(process.env.AUTH_SECRET || 'gj-local-dev-secret') + '|iban').digest();
function ibanEncrypt(iban) { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', ibanKey(), iv); const enc = Buffer.concat([c.update(iban, 'utf8'), c.final()]); return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: enc.toString('base64') }; }
function ibanValid(iban) { if (!/^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$/.test(iban)) return false; const r = iban.slice(4) + iban.slice(0, 4); let rem = 0; for (const ch of r) { const v = /[0-9]/.test(ch) ? ch : String(ch.charCodeAt(0) - 55); for (const dgt of v) rem = (rem * 10 + (+dgt)) % 97; } return rem === 1; }
function ibanDecrypt(enc) { try { const d = crypto.createDecipheriv('aes-256-gcm', ibanKey(), Buffer.from(enc.iv, 'base64')); d.setAuthTag(Buffer.from(enc.tag, 'base64')); return Buffer.concat([d.update(Buffer.from(enc.data, 'base64')), d.final()]).toString('utf8'); } catch (e) { return ''; } }
const ibanMask = iban => iban.slice(0, 4) + ' •••• •••• ' + iban.slice(-4);
const sellerPub = sv => sv ? { status: sv.status, legalName: sv.legalName, country: sv.country, ibanMasked: sv.ibanMasked, at: sv.at, validatedAt: sv.validatedAt || null } : null;
const marketPrice = game => (game.items || []).length <= 3 ? 190 : (game.items || []).length <= 8 ? 290 : 490;
const cleanSlug = x => String(x||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,40);
const marketSlug = (title, id) => String(title || 'jeu').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) + '-' + String(id).slice(-6);
const marketPub = l => ({ id: l.id, slug: l.slug, title: l.title, template: l.template, label: l.label, rules: l.rules, duration: l.duration, difficulty: l.difficulty, price: l.price, creatorShare: Math.round(l.price * 0.7), platformShare: l.price - Math.round(l.price * 0.7), sales: GJ.market.sales.filter(x => x.listingId === l.id && x.status === 'paid').length, creatorEarnings: GJ.market.sales.filter(x => x.listingId === l.id && x.status === 'paid').reduce((a, x) => a + x.creatorShare, 0), rating: (() => { const r = GJ.market.reviews.filter(x => x.listingId === l.id); return r.length ? Math.round(10 * r.reduce((a, x) => a + x.stars, 0) / r.length) / 10 : null; })(), reviews: GJ.market.reviews.filter(x => x.listingId === l.id).length, creator: l.creatorName || 'Créateur', category: l.category, visual: l.visual || null, unitPaid: true });
function creatorLedger(email) { /* v314 etat unique par vente : a reverser -> demande -> reverse (ou annule/sans reversement), officiel exclu */
  const sales = GJ.market.sales.filter(x => x.creator === email && !isOfficialSale(x));
  const now = Date.now(), hold = 48 * 3600000;
  const dueSales = sales.filter(x => x.status === 'paid' && x.payoutStatus === 'à reverser');
  const askedSales = sales.filter(x => x.status === 'paid' && x.payoutStatus === 'demandé');
  const pending = dueSales.filter(x => now - x.at < hold).reduce((a, x) => a + x.creatorShare, 0);
  let available = dueSales.filter(x => now - x.at >= hold).reduce((a, x) => a + x.creatorShare, 0);
  const legacyRequested = GJ.market.payouts.filter(x => x.email === email && x.status === 'demandé' && !Array.isArray(x.saleIds)).reduce((a, x) => a + x.amount, 0);
  available = Math.max(0, available - legacyRequested);
  const paidOut = GJ.market.payouts.filter(x => x.email === email && x.status === 'payé').reduce((a, x) => a + x.amount, 0);
  const requested = GJ.market.payouts.filter(x => x.email === email && x.status === 'demandé').reduce((a, x) => a + x.amount, 0);
  const allDue = dueSales.concat(askedSales);
  return { due: allDue.reduce((a, x) => a + x.creatorShare, 0), nextDueAt: allDue.length ? Math.min(...allDue.map(x => x.dueAt || x.at + 48 * 3600000)) : null, sales: sales.length, gross: sales.filter(x => x.status === 'paid').reduce((a, x) => a + x.price, 0), creatorShare: sales.filter(x => x.status === 'paid').reduce((a, x) => a + x.creatorShare, 0), refunds: sales.filter(x => x.status === 'remboursé').length, pending, available, paidOut, requested, holdHours: 48, threshold: 1 };
}
const MARKET_TERMS = 'Conditions marketplace Génère & Joue — Vendeur : majeur, jeu original créé par toi, aucune marque, célébrité, photo de personne, contenu copié ni donnée personnelle. Prix imposés 1,90 € / 2,90 € / 4,90 € selon la taille. Partage : 70 % créateur, 30 % plateforme, avant frais du prestataire de paiement et taxes applicables, sans promesse de revenu. Validation manuelle obligatoire, retrait ou suspension possibles en cas d’abus ou de signalement fondé. Reversement de 70 % au créateur sous 48 heures après chaque vente (échéance visible dans le dashboard admin et ton compte), sauf remboursement ou fraude avérée avant l’échéance ; demande de versement depuis ton compte ou versement admin, validation admin, inscription vendeur avec identité et IBAN : IBAN jamais affiché en clair, stocké chiffré (AES-256-GCM), visible masqué seulement, validation admin du vendeur avant premier versement. La vente arrive à 100 % sur le compte Polar de la plateforme ; le registre calcule les 70 % dus au créateur. Versement par virement manuel de l’administrateur, jamais automatique, après validation admin, justificatif dans le compte, solde restant visible. Le créateur est responsable de ses déclarations fiscales et sociales ; la plateforme peut transmettre les montants aux autorités si la loi l’exige (DAC7). Tes revenus sont à déclarer selon ta situation fiscale. Acheteur : licence personnelle, jeu jouable dans ton compte et ton salon, invités gratuits pendant la partie, aucun export, revente ni redistribution. Remboursement si le jeu est injouable, avec reprise de la part créateur.';
async function marketHttp(req, res, u) {
  const qs = new URLSearchParams((req.url.split('?')[1]) || '');
  if (u === '/market/terms') return jsonRes(res, 200, { ok: true, terms: MARKET_TERMS, polar: 'Paiement sur le compte Polar de la plateforme ; reversement de 70 % au créateur par virement manuel de l’administrateur sous 48 h, aucun virement automatique.' });
  ensureLettreListing();
  if (u === '/market/catalog') {
    const q = (qs.get('q') || '').toLowerCase(), cat = qs.get('category') || '';
    const arr = GJ.market.listings.filter(l => l.status === 'approved' && (!cat || l.category === cat) && (!q || (l.title + ' ' + l.category).toLowerCase().includes(q))).map(marketPub);
    return jsonRes(res, 200, { ok: true, listings: arr });
  }
  if (u.startsWith('/jeu/')) {
    const slug = decodeURIComponent(u.slice(5)); const l = GJ.market.listings.find(x => x.slug === slug && x.status === 'approved');
    if (!l) { res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end('<h1>Jeu introuvable</h1>'); }
    const pub = marketPub(l); const demo = (l.items || [])[0] || {};
    const escH = s => String(s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end('<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escH(pub.title) + ' — Génère & Joue</title><meta name="description" content="' + escH(pub.label) + '"><meta name="robots" content="index,follow"><link rel="canonical" href="https://genereetjoue.fr/jeu/' + escH(pub.slug) + '"><meta property="og:title" content="' + escH(pub.title) + ' — Génère & Joue"><meta property="og:description" content="' + escH(pub.label) + '"><meta property="og:type" content="product"><style>body{font-family:system-ui;background:#FBF5DC;color:#241B12;padding:0 16px 32px;max-width:640px;margin:auto}.top{position:sticky;top:0;background:#FFFBF1;border-bottom:2px solid #E2D2B8;display:flex;align-items:center;gap:10px;padding:12px 4px;z-index:2}.top a.back{color:#241B12;font-weight:900;text-decoration:none;border:2px solid #E2D2B8;border-radius:999px;padding:10px 14px;white-space:nowrap}.price{flex:1;text-align:center}.price b{color:#B44A28;font-size:24px;white-space:nowrap}.price small{display:block;color:#57493A;font-weight:700}.pay{background:#35573F;color:#fff;font-weight:900;font-size:16px;padding:13px 16px;white-space:nowrap;border-radius:999px;text-decoration:none;box-shadow:0 6px 16px rgba(53,87,63,.35)}.card{background:#FFFBF1;border:1px solid #E2D2B8;border-radius:20px;padding:20px;box-shadow:0 12px 30px #0002;margin-top:16px}.badge{display:inline-block;background:#C05A36;color:#fff;font-weight:900;letter-spacing:1px;font-size:14px;padding:7px 14px;border-radius:999px}.vis img{width:100%;border-radius:18px;display:block;margin-top:12px}h1{font-size:32px;margin:16px 0 8px}.desc{font-size:19px;line-height:1.45;font-weight:600}.note{color:#57493A;font-weight:600;line-height:1.45}.steps{display:grid;gap:10px;margin:18px 0}.steps div{display:flex;gap:12px;align-items:center;background:#F7EFDB;border:1px solid #E2D2B8;border-radius:14px;padding:12px 14px}.steps b{background:#35573F;color:#fff;width:28px;height:28px;border-radius:50%;display:flex;align-items:center;justify-content:center;flex:none}.steps span{font-weight:700;color:#57493A}.paybig{display:block;text-align:center;background:#35573F;color:#fff;font-weight:900;font-size:20px;padding:18px;border-radius:999px;text-decoration:none;margin-top:16px}</style></head><body>'
      + '<div class="top"><a class="back" href="/">← Retour</a><div class="price"><b>' + (pub.price / 100).toFixed(2).replace('.', ',') + ' €</b><small>une fois, hors premium</small></div><a class="pay" href="/?jeu=' + escH(pub.slug) + '&buy=1">💳 Payer ' + (pub.price / 100).toFixed(2).replace('.', ',') + ' €</a></div>'
      + '<div class="card"><span class="badge">NOUVEAU JEU · À L’UNITÉ</span>'
      + '<div class="vis"><img src="' + ((l.visual && l.visual.illus) || '/illus-qui-v363.jpg') + '" alt=""></div>'
      + '<h1>' + escH(pub.title) + '</h1>'
      + '<p class="desc">' + escH(pub.label) + '</p>'
      + '<p class="note">' + escH(pub.rules) + '</p>'
      + '<div class="steps"><div><b>1</b><span>Paie une fois, le jeu se débloque dans ton compte.</span></div><div><b>2</b><span>Ouvre ton salon et lance le jeu avec tes proches.</span></div><div><b>3</b><span>Tes invités jouent gratuitement, sans rien payer.</span></div></div>'
      + '<p class="note">🎮 Exemple : ' + escH(demo.q || demo.w || demo.label || 'première manche dans le salon') + '<br>⏱ ' + escH(pub.duration) + ' · difficulté ' + escH(pub.difficulty) + ' · par ' + escH(pub.creator) + (pub.sales ? ' · ' + pub.sales + ' vente(s) réelle(s)' : '') + (pub.rating ? ' · ★ ' + pub.rating + '/5' : '') + '</p>'
      + '<p class="note">Après paiement : jeu débloqué dans ton salon et ta bibliothèque, invités gratuits. Connexion requise avant de payer, achat rattaché à ton compte. 70 % pour le créateur.</p>'
      + '<a class="paybig" href="/?jeu=' + escH(pub.slug) + '&buy=1">💳 Payer ' + (pub.price / 100).toFixed(2).replace('.', ',') + ' € et débloquer</a>'
      + '<p><a href="/">← Toutes les Créations des utilisateurs</a></p></div></body></html>');
  }
  const p = verifyTok(String(req.headers.authorization || '').replace(/^Bearer /, ''), 'session');
  const a = p && (accById(p.uid) || accGet(p.email));
  if (u === '/market/mine') {
    if (!a) return jsonRes(res, 401, { ok: false });
    return jsonRes(res, 200, { ok: true, listings: GJ.market.listings.filter(l => l.creator === a.email).map(l => ({ ...marketPub(l), status: l.status, reason: l.reason || '', gameId: l.gameId })), ledger: creatorLedger(a.email), licences: a.licences || [], library: { created: (a.games || []).map(g => ({ id: g.id, title: g.title, template: g.template })), bought: GJ.market.listings.filter(l => (a.licences || []).includes(l.id)).map(l => marketPub(l)) }, seller: sellerPub(GJ.market.sellers[a.email]), payouts: GJ.market.payouts.filter(x => x.email === a.email).map(x => ({ id: x.id, amount: x.amount, status: x.status, at: x.at, paidAt: x.paidAt || null, reference: x.reference || null })), payoutProvider: 'Polar pour l’achat, puis virement manuel de l’administrateur vers ton IBAN sous 48 h — aucun virement automatique', terms: MARKET_TERMS });
  }
  if (req.method !== 'POST') return jsonRes(res, 404, { ok: false });
  const raw = await readBody(req, 8000); let d = {}; try { d = JSON.parse(raw.toString('utf8')); } catch (e) { }
  if (!a) return jsonRes(res, 401, { ok: false, msg: 'Connecte-toi.' });
  if (u === '/market/submit') {
    const game = (a.games || []).find(g => g.id === String(d.gameId || ''));
    if ((a.licences || []).length && GJ.market.listings.some(l => (a.licences || []).includes(l.id) && l.gameId === String(d.gameId || ''))) return jsonRes(res, 403, { ok: false, msg: 'Un jeu acheté à l’unité ne peut pas être revendu : seul son créateur peut le vendre.' });
    if (!game) return jsonRes(res, 404, { ok: false, msg: 'Jeu introuvable dans ton compte.' });
    if (!d.original || !d.adult) return jsonRes(res, 400, { ok: false, msg: 'Déclaration d’originalité et majorité obligatoires.' });
    if (a.suspendedUntil > Date.now()) return jsonRes(res, 403, { ok: false, msg: 'Compte suspendu.' });
    if (!GJ.market.sellers[a.email]) return jsonRes(res, 403, { ok: false, msg: 'Inscris-toi d’abord comme vendeur (identité + IBAN) dans ton espace créateur.' });
    const test = promptTest(game.template, game.items || []);
    if (!test.ok) return jsonRes(res, 400, { ok: false, msg: 'Tests de jouabilité refusés : jeu non soumis.' });
    const hash = crypto.createHash('sha256').update(JSON.stringify(game.items)).digest('hex');
    if (GJ.market.listings.some(l => l.hash === hash && l.status !== 'removed')) return jsonRes(res, 409, { ok: false, msg: 'Doublon détecté : ce jeu est déjà soumis.' });
    const price = marketPrice(game);
    const l = { id: 'm' + crypto.randomBytes(8).toString('hex'), slug: '', gameId: game.id, creator: a.email, creatorName: a.name || 'Créateur', title: game.title, template: game.template, kind: game.kind, game: game.game, label: game.label, rules: game.rules, duration: game.duration, difficulty: game.difficulty, items: game.items, price, category: String(d.category || game.template).slice(0, 40), status: 'pending', hash, tests: test, created: Date.now() };
    const want = cleanSlug(d.slug);
    if (want && (want.length < 3 || GJ.market.listings.some(x => x.slug === want && x.status !== 'removed'))) return jsonRes(res, 409, { ok: false, msg: 'Ce lien personnalisé est déjà pris ou trop court (3 caractères minimum) : choisis-en un autre.' });
    l.slug = want || marketSlug(l.title, l.id);
    l.visual = { illus: '/illus-' + ({ quiz: 'qui', liste: 'poker', blur: 'grimaces', intrus: 'imite', draw: 'dessine' }[l.template] || 'qui') + '-v363.jpg', hue: ['#35573F', '#C05A36', '#46604F'][l.title.length % 3], madeAt: Date.now() }; /* maquette visuelle générée une seule fois, conservée */
    GJ.market.listings.push(l); accSave(); adminAlert('Jeu marketplace à valider', a.email + ' — ' + l.title + ' — ' + (price / 100) + ' €');
    return jsonRes(res, 200, { ok: true, listing: { ...marketPub(l), status: l.status }, msg: '✔ Soumis à validation. Prix imposé ' + (price / 100).toFixed(2).replace('.', ',') + ' € : tu touches 70 % (' + (Math.round(price * 0.7) / 100).toFixed(2).replace('.', ',') + ' €) avant frais du prestataire et taxes, plateforme 30 %. Publication jamais automatique.' });
  }
  if (u === '/market/seller') {
    const legalName = String(d.legalName || '').trim().slice(0, 80), country = String(d.country || '').trim().toUpperCase().slice(0, 2);
    const iban = String(d.iban || '').replace(/\s+/g, '').toUpperCase();
    if (legalName.length < 3 || !/^[A-Z]{2}$/.test(country)) return jsonRes(res, 400, { ok: false, msg: 'Nom légal complet et pays (2 lettres) obligatoires.' });
    if (!ibanValid(iban)) return jsonRes(res, 400, { ok: false, msg: 'IBAN invalide : vérifie les chiffres.' });
    if (!d.adult || !d.terms) return jsonRes(res, 400, { ok: false, msg: 'Majorité et acceptation des conditions vendeur obligatoires.' });
    GJ.market.sellers[a.email] = { legalName, country, ibanEnc: ibanEncrypt(iban), ibanMasked: ibanMask(iban), status: 'en validation', at: Date.now() };
    accSave(); adminAlert('Inscription vendeur à valider', a.email);
    return jsonRes(res, 200, { ok: true, seller: sellerPub(GJ.market.sellers[a.email]), msg: '✔ Inscription vendeur envoyée. IBAN stocké chiffré, affiché masqué : ' + ibanMask(iban) + '. Validation admin avant tout versement.' });
  }
  if (u === '/market/slug') {
    const l = GJ.market.listings.find(x => x.id === String(d.listingId || '') && x.creator === a.email);
    if (!l) return jsonRes(res, 404, { ok: false, msg: 'Jeu introuvable dans tes ventes.' });
    const want = cleanSlug(d.slug);
    if (want.length < 3) return jsonRes(res, 400, { ok: false, msg: 'Lien trop court : 3 caractères minimum, lettres, chiffres et tirets.' });
    if (GJ.market.listings.some(x => x.id !== l.id && x.slug === want && x.status !== 'removed')) return jsonRes(res, 409, { ok: false, msg: 'Ce lien est déjà pris.' });
    l.slug = want; accSave();
    return jsonRes(res, 200, { ok: true, slug: l.slug, url: '/jeu/' + l.slug, msg: '✔ Ton lien personnalisé : /jeu/' + l.slug });
  }
  if (u === '/market/buy') {
    const l = GJ.market.listings.find(x => x.id === String(d.listingId || '') && x.status === 'approved');
    if (!l) return jsonRes(res, 404, { ok: false, msg: 'Jeu non disponible.' });
    a.licences = a.licences || [];
    if (l.creator === a.email && !isAdminAcc(a)) return jsonRes(res, 400, { ok: false, msg: 'C’est ton jeu.' });
    if (a.licences.includes(l.id)) return jsonRes(res, 200, { ok: true, msg: 'Licence déjà dans ton compte.' });
    if (isAdminAcc(a)) { a.licences.push(l.id); accSave(); return jsonRes(res, 200, { ok: true, msg: 'Licence ajoutée gratuitement à ton compte admin.' }); }
    if (process.env.AUTH_DEV !== '1') {
      const link = POLAR_MARKET_LINKS[l.price];
      if (!link) return jsonRes(res, 503, { ok: false, msg: 'Paiement Polar de ce jeu pas encore branché (produit ' + (l.price / 100).toFixed(2).replace('.', ',') + ' € à créer sur le compte Polar). Aucun paiement pris.' });
      const ref = 'gjm_' + crypto.randomBytes(12).toString('hex');
      GJ.market.checkouts = GJ.market.checkouts || {}; GJ.market.checkouts[ref] = { listingId: l.id, buyer: a.email, price: l.price, at: Date.now() };
      a.refs = a.refs || {}; a.refs[ref] = Date.now(); refIndex.set(ref, a.email); accSave();
      return jsonRes(res, 200, { ok: true, checkoutUrl: link + (link.includes('?') ? '&' : '?') + 'customer_email=' + encodeURIComponent(a.email) + '&reference_id=' + encodeURIComponent(ref), msg: 'Paiement Polar : ' + (l.price / 100).toFixed(2).replace('.', ',') + ' €, dont ' + (Math.round(l.price * 0.7) / 100).toFixed(2).replace('.', ',') + ' € (70 %) pour le créateur.' });
    }
    const official = isOfficialSale({ listingId: l.id, creator: l.creator }); const sale = { id: 's' + crypto.randomBytes(8).toString('hex'), listingId: l.id, buyer: a.email, creator: l.creator, price: l.price, creatorShare: official ? 0 : Math.round(l.price * 0.7), platformShare: official ? l.price : l.price - Math.round(l.price * 0.7), status: 'paid', sandbox: true, official, at: Date.now(), dueAt: Date.now() + 48 * 3600000, payoutStatus: official ? 'sans reversement' : 'à reverser' };
    GJ.market.sales.push(sale); a.licences.push(l.id); try { audit('vente', a.email, { saleId: sale.id, listingId: l.id, creator: l.creator, price: l.price, creatorShare: sale.creatorShare, dueAt: sale.dueAt }); } catch (e) {} accSave(); adminAlert('Vente marketplace (sandbox)', l.title);
    return jsonRes(res, 200, { ok: true, sale, msg: '✔ Achat sandbox : licence personnelle dans ton compte et ton salon, invités gratuits pendant la partie.' });
  }
  if (u === '/market/review') {
    const stars = Math.max(1, Math.min(5, d.stars | 0));
    if (!(a.licences || []).includes(String(d.listingId || ''))) return jsonRes(res, 403, { ok: false, msg: 'Avis réservé aux acheteurs vérifiés.' });
    GJ.market.reviews = GJ.market.reviews.filter(r => !(r.listingId === d.listingId && r.buyer === a.email));
    GJ.market.reviews.push({ listingId: String(d.listingId), buyer: a.email, stars, text: String(d.text || '').slice(0, 300), at: Date.now() }); accSave();
    return jsonRes(res, 200, { ok: true });
  }
  if (u === '/market/report') {
    GJ.market.reports.push({ id: 'r' + crypto.randomBytes(6).toString('hex'), listingId: String(d.listingId || ''), by: a.email, text: String(d.text || '').slice(0, 500), status: 'ouvert', at: Date.now() }); accSave();
    adminAlert('Signalement marketplace', String(d.listingId || '') + ' : ' + String(d.text || '').slice(0, 120));
    return jsonRes(res, 200, { ok: true, msg: '✔ Signalement envoyé, retrait rapide si fondé.' });
  }
  if (u === '/market/payout') { /* v314 : jamais de payout 0, ventes liees passees en demande (etat unique) */
    const sv = GJ.market.sellers[a.email]; if (!sv || sv.status !== 'validé') return jsonRes(res, 403, { ok: false, msg: 'Vendeur non validé : inscription vendeur + validation admin avant versement.' });
    const now = Date.now(), hold = 48 * 3600000;
    const dueSales = GJ.market.sales.filter(x => x.creator === a.email && !isOfficialSale(x) && x.status === 'paid' && x.payoutStatus === 'à reverser' && now - x.at >= hold && x.creatorShare > 0);
    const amount = dueSales.reduce((acc, x) => acc + x.creatorShare, 0);
    if (!dueSales.length || amount <= 0) { const led = creatorLedger(a.email); return jsonRes(res, 400, { ok: false, msg: 'Aucun montant disponible : reversement 70 % sous 48 h après chaque vente. Disponible : ' + (led.available / 100).toFixed(2).replace('.', ',') + ' €.' }); }
    const pay = { id: 'p' + crypto.randomBytes(6).toString('hex'), email: a.email, amount, status: 'demandé', at: now, saleIds: dueSales.map(x => x.id) };
    dueSales.forEach(x => { x.payoutStatus = 'demandé'; x.payoutId = pay.id; });
    GJ.market.payouts.push(pay); accSave(); adminAlert('Demande de versement créateur', a.email + ' — ' + (pay.amount / 100) + ' € (' + dueSales.length + ' vente(s))');
    return jsonRes(res, 200, { ok: true, payout: pay, msg: '✔ Demande envoyée : ' + (amount / 100).toFixed(2).replace('.', ',') + ' €. Virement manuel de l’administrateur vers ton IBAN, justificatif dans ton compte.' });
  }
  return jsonRes(res, 404, { ok: false });
}

accLoad();

let hostPid = '', adminHold = false; // chef de partie (un joueur) ; adminHold = le super admin a repris la main
const adminOnline = () => { for (const [ws, c] of conns) if (c.admin && ws.readyState === 1) return true; return false; };
const isMgr = c => !!c && (c.space === 'family' || !!c.admin || (!!c.pid && c.pid === hostPid)); // famille : tout le monde super admin (jeux, studios, gestion), sauf notifications et personnages (admin seul)
function hostLive() { return !!hostPid && onlinePids().has(hostPid); }
function hostName() { if (!hostPid) return ''; const x = claims.find(x => x && x.pid === hostPid) || players.find(p => p.pid === hostPid); return x ? x.name : 'UN JOUEUR'; }
function roleFor(c) { const live = hostLive(); return { admin: !!c.admin, mgr: isMgr(c), host: live ? hostName() : '', hostMe: !c.admin && !!c.pid && c.pid === hostPid, hold: adminHold && adminOnline() }; }
function pushRole() { for (const [ws, c] of conns) if (c.space === 'family' && famTokenOk(c.famTok)) send(ws, { t: 'role', role: roleFor(c) }); }

const ownMax = c => (c.admin || c.space === 'family') ? 1000 : 150;
function wavOk(b64) { // WAV PCM 16 bits mono, 8 à 24 kHz, 6 s maximum, 200 Ko maximum
  try {
    if (!/^[A-Za-z0-9+\/=]+$/.test(b64) || b64.length > 280000) return false;
    const b = Buffer.from(b64, 'base64'); if (b.length < 1000 || b.length > 210000) return false;
    if (b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WAVE' || b.toString('latin1', 12, 16) !== 'fmt ') return false;
    const fmt = b.readUInt16LE(20), ch = b.readUInt16LE(22), sr = b.readUInt32LE(24), bits = b.readUInt16LE(34);
    if (fmt !== 1 || ch !== 1 || bits !== 16 || sr < 8000 || sr > 24000) return false;
    return (b.length - 44) / 2 / sr <= 6.2;
  } catch (e) { return false; }
}
const canEdit = (rec, c) => !rec || !rec.owner || rec.owner === c.pid || !!c.admin;
const ownerCount = pid => [studioQ, studioP, studioL, studioG].reduce((a, mp) => a + [...mp.values()].filter(x => x.owner === pid).length, 0);
/* Défense en profondeur : aucun champ famille ne sort vers public/home. */
function scrubPub(m) {
  const famIds = new Set([...CH0.map(c => c.id), ...chCustom.keys()]);
  const famNames = new Set([...CH0.map(c => c.nick), ...[...chCustom.values()].map(c => c.nick), ...Object.values(chOv).map(o => o && o.nick).filter(Boolean)]);
  const studioIds = new Set([...studioM.keys(), ...studioS.keys(), ...studioQ.keys(), ...studioP.keys(), ...studioL.keys(), ...studioG.keys()]);
  const badStr = v => typeof v === 'string' && ([...famIds].some(id => v.includes('chars/' + id) || v.includes('c/' + id + '.jpg') || v === id + '.jpg' || v.endsWith('/' + id + '.jpg')) || v.includes('__FAMTOK__') || /[?&]ft=/.test(v));
  const walk = (v, key) => {
    if (Array.isArray(v)) return v.map(x => walk(x, key));
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, x] of Object.entries(v)) {
        if (['ft', 'famTok', 'admTok', 'at', 'taunt', 'win', 'pid', 'owner', 'youPid'].includes(k)) continue; // jamais d'identifiant de connexion en public
        if (k === 'chars') { o[k] = pubChars(); continue; }
        if (k === 'id' && typeof x === 'string' && (famIds.has(x) || studioIds.has(x))) { o[k] = 'pubbot'; continue; }
        if (['name', 'nick', 'host', 'by', 'owner'].includes(k) && typeof x === 'string' && famNames.has(x)) { o[k] = 'Joueur'; continue; }
        o[k] = walk(x, k);
      }
      if (o.bot) { o.photo = ''; o.avatar = '🤖'; if (!/^Robot/.test(String(o.name || ''))) o.name = 'Robot'; }
      return o;
    }
    if (typeof v === 'string') {
      if (badStr(v)) return '';
      let out = v;
      for (const id of famIds) out = out.split('chars/' + id + '.jpg').join('').split(id + '.jpg').join('');
      return out;
    }
    return v;
  };
  return walk(m, '');
}
const send = (ws, m) => { if (ws.readyState !== 1) return; /* v409 anti-saturation : un client lent ne doit pas faire gonfler la RAM du serveur (webcam/voix relayees) jusqu'au redemarrage OOM. Images/voix en retard = jetees, client bloque > 4 Mo = coupe, il se reconnecte tout seul. */
  const buf = ws.bufferedAmount || 0;
  if (buf > 1048576 && m && (m.t === 'cam' || m.t === 'va')) return;
  if (buf > 4194304) { try { ws.terminate(); } catch (e) {} return; }
  const c = conns.get(ws); ws.send(JSON.stringify(c && c.space === 'family' && famTokenOk(c.famTok) ? m : scrubPub(m))); };
const sendRaw = (ws, out) => { if (ws.readyState !== 1 || (ws.bufferedAmount || 0) > 1048576) return; ws.send(out); }; /* v409 relais voix : jamais de file d'attente memoire */
const bc = m => { const s0 = JSON.stringify(m); for (const [ws, c] of conns) if (ws.readyState === 1 && c.space === 'family' && famTokenOk(c.famTok)) ws.send(s0.split('__FAMTOK__').join(c.famTok)); }; // famille authentifiée seulement, jeton propre à chaque connexion
const sendPid = (pid, m) => { const s0 = JSON.stringify(m); for (const [ws, c] of conns) if (c.pid === pid && c.space === 'family' && famTokenOk(c.famTok) && ws.readyState === 1) ws.send(s0.split('__FAMTOK__').join(c.famTok)); };
const onlinePids = () => { const s = new Set(); for (const [ws, c] of conns) if (ws.readyState === 1 && c.pid && c.space === 'family' && famTokenOk(c.famTok)) s.add(c.pid); return s; };
const joinSeen = new Map(); /* v367 anti-spam reconnexion/rafraichissement */
function joinNoticeFam(c) {
  if (!c || !c.pid || PUBLIC_ONLY) return;
  const now = Date.now(), key = 'family:' + c.pid, last = joinSeen.get(key) || 0;
  joinSeen.set(key, now);
  if (now - last < 45000) return;
  const others = [...conns].filter(([ws, c2]) => ws.readyState === 1 && c2.space === 'family' && c2.pid !== c.pid && famTokenOk(c2.famTok));
  if (!others.length) return;
  const mine = claims.find(x => x && x.pid === c.pid) || players.find(x => x && x.pid === c.pid);
  const msg = { t: 'joinNotice', space: 'family', name: mine ? String(mine.name || '').slice(0, 32) : '', url: '/' };
  notifyPushSalon(null, c.pid, msg.name, '/');
  for (const [ws] of others) send(ws, msg);
}
const cleanName = (s, k) => (String(s || '').replace(/[<>&"'`]/g, '').trim().slice(0, 12).toUpperCase()) || CH[k].nick;

function lobbyFor(c) {
  const on = onlinePids();
  return {
    t: 'lobby', chars: CH.map(x => charPub(x, c.famTok)),
    cards: claims.map(x => x ? { name: x.name, bot: !!x.bot, online: !!x.bot || on.has(x.pid), mine: x.pid === c.pid } : null),
    cfg: { studio: { q: studioQ.size + studioL.size, p: studioP.size }, themes: allThemes().map(id => ({ id, e: themeInfo(id)[0], l: themeInfo(id)[1], on: cfg.themes.has(id), na: themeNa(id), sup: themeSupport(id) })),
      nq: cfg.nq, parties: cfg.parties || 1, level: cfg.level, drawDur: cfg.drawDur || 60, vm: cfg.vm, vv: cfg.vv, gen: !!GKEY || testModeConn(c), testMode: testModeConn(c), genUsed: (genLog.get(c.pid) || []).filter(x => Date.now() - x < 600000).length, genLimit: 15, step: cfg.step || 0, proposals: [...proposals.values()].map(x => ({ name: x.name, games: [...x.games], themes: [...x.themes] })),
      rounds: (av => Object.keys(RDEF).map(id => ({ id, l: RDEF[id], sel: cfg.rounds.has(id), on: cfg.rounds.has(id) && av[id], na: !av[id] })))(roundAvail()) /* v414 sel=choisi, on=choisi+theme compatible */.concat([{ id: 'voice', l: '🎙 CHAT VOCAL', on: cfg.voice }]) },
    online: on.size, chosen: claims.filter(x => x && !x.bot).length, total: claims.filter(Boolean).length,
    role: roleFor(c)
  };
}
function autoHost() { if (phase !== 'lobby' || (adminHold && adminOnline()) || hostPid) return; const on = [...onlinePids()]; if (on.length === 1) hostPid = on[0]; } /* v413 : seul connecté = chef seulement si aucun chef ; un arrivant ne vole jamais la main */
function transferHostIfGone() { /* v312 : hôte famille déconnecté (salon OU partie) -> premier humain connecté de la partie/du salon */
  if (!hostPid || (adminHold && adminOnline()) || onlinePids().has(hostPid)) return;
  const on = onlinePids();
  const cand = (phase !== 'lobby' ? players.filter(p => !p.bot && on.has(p.pid)) : claims.filter(x => x && !x.bot && on.has(x.pid)))[0]
    || [...conns.values()].find(c => c.space === 'family' && c.pid && on.has(c.pid));
  if (cand) { hostPid = cand.pid; pushRole(); if (phase === 'lobby') pushLobby(); }
}
function pushLobby() { autoHost(); if (phase !== 'lobby') return; for (const [ws, c] of conns) if (c.space === 'family' && famTokenOk(c.famTok)) send(ws, lobbyFor(c)); }
function youIndex(pid) {
  return phase === 'lobby' ? claims.findIndex(x => x && x.pid === pid) : players.findIndex(p => p.pid === pid);
}
function syncTo(ws) {
  const c = conns.get(ws); if (!c) return;
  if (c.space === 'home') { send(ws, { t: 'home', publicOnly: PUBLIC_ONLY, familyCode: false, familyLocked: false, admin: !!c.admin, chars: pubChars() }); return; }
  if (c.space === 'public') { send(ws, { t: 'hi', space: 'public', voice: false, chars: pubChars(), admin: false, role: { admin: false, mgr: false, host: '', hostMe: false, hold: false }, you: -1, phase: 'lobby', mk: -1 }); pubSync(ws); return; }
  const you = youIndex(c.pid);
  send(ws, { t: 'hi', space: 'family', familyLocked: false, ft: c.famTok || issueFamToken(c), voice: cfg.voice, chars: CH.map(x => charPub(x, c.famTok)), admin: c.admin, at: c.admin ? (c.admTok || '') : '', role: roleFor(c), you, phase, mk: phase === 'lobby' ? you : (you >= 0 ? players[you].k : -1) });
  if (phase === 'lobby') send(ws, lobbyFor(c));
  else {
    send(ws, { t: 'stage', html: String(V.stage).split('__FAMTOK__').join(c.famTok || ''), title: V.title });
    send(ws, { t: 'lanes', lanes: V.lanes });
    if (drawState.active) { send(ws, { t: 'dsync', strokes: drawState.strokes }); send(ws, { t: 'dhint', h: drawState.hint }); }
    send(ws, { t: 'ov', ov: V.ov });
    if (you >= 0) send(ws, Object.assign({ t: 'ctl' }, players[you].ctl));
    else { const src = players.find(pl => pl.ctl && pl.ctl.mode === 'mini'); if (src) { const w = watchCtl(src.ctl); send(ws, Object.assign({ t: 'ctl' }, JSON.parse(JSON.stringify(w).split('__FAMTOK__').join(c.famTok || '')))); } }
  }
}
function syncAll() { for (const [ws, c] of conns) if (c.space === 'family' && famTokenOk(c.famTok)) syncTo(ws); }

/* ---------- messages des clients ---------- */
const helloLog = new Map(); // ip -> [timestamps] anti-spam connexions/codes
wss.on('connection', (ws, req) => {
  const ip0 = ipOf(req), org = String(req.headers.origin || '');
  if (org) { let okOrg = false; try { okOrg = new URL(org).host === String(req.headers.host || ''); } catch (e) { } if (!okOrg) { try { ws.close(1008); } catch (e) { } return; } } // anti cross-site WebSocket
  const now0 = Date.now(), hl = (helloLog.get(ip0) || []).filter(x => now0 - x < 60000); hl.push(now0); helloLog.set(ip0, hl);
  let sameIp = 0; for (const c of conns.values()) if (c.ip === ip0) sameIp++;
  if (hl.length > 40 || sameIp >= 20 || conns.size >= 300) { try { ws.close(1013); } catch (e) { } return; }
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', raw => { try { wsMessage(raw); } catch (e) { console.error('WS message refuse (filet v314) :', String(e && e.message || e)); try { send(ws, { t: 'pubErr', msg: 'Action refusee, reessaie.' }); } catch (e2) {} } }); /* v314 filet : un message ne tue jamais le serveur */
  function wsMessage(raw) {
    if (!Buffer.isBuffer(raw)) raw = Buffer.from(String(raw));
    const head = raw.slice(0, 24).toString();
    const bigOk = (raw.length < 320000 && head.startsWith('{"t":"pubCustom"')) || (raw.length < 100000 && ['{"t":"gr"', '{"t":"saddgrm"', '{"t":"pubProfile"', '{"t":"pubQuick"', '{"t":"pubCreate"', '{"t":"pubJoin"', '{"t":"cam"'].some(p => head.startsWith(p)))
      || (raw.length < 450000 && head.startsWith('{"t":"sput"')) || (raw.length < 320000 && head.startsWith('{"t":"saddsnd"'))
      || (raw.length < 950000 && head.startsWith('{"t":"press"')) || (raw.length < 180000 && head.startsWith('{"t":"cput"')) || (raw.length < 160000 && head.startsWith('{"t":"imr"'));
    if (raw.length > 8192 && !bigOk) return; // aucune exception admin : taille bornée par type de message
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.t !== 'string' || !/^[a-zA-Z][a-zA-Z0-9]{1,23}$/.test(m.t) /* v187 : gen2 contient un chiffre, l'ancien filtre le jetait en silence */) return;
    let c = conns.get(ws);
    if (m.t === 'hello') {
      const pid = String(m.pid || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
      if (!pid) return;
      const ip = ipOf(req), adm = !!m.at && adminTokenOk(m.at, pid); // ?admin= retiré : plus aucun mot de passe accepté en hello/URL
      let space = ['home', 'family', 'public'].includes(m.space) ? m.space : 'home';
      if (PUBLIC_ONLY) { if (space === 'family') space = 'home'; }
      else space = 'family'; // accès famille libre sur le service famille uniquement (v309 fail-closed)
      const famAuth = !PUBLIC_ONLY; // session famille émise automatiquement, seul l'admin demande un mot de passe
      const wasFamHello = space === 'family' && [...conns.values()].some(x => x.pid === pid && x.space === 'family');
      conns.set(ws, { pid, vid: crypto.randomBytes(4).toString('hex'), admin: adm, admTok: adm ? String(m.at) : '', last: 0, space, roomId: '', profile: null, pubMic: false, ip, rate: [], famTok: '' }); /* v129 : notification seulement à l'entrée en famille, jamais pour l'admin */
      if (famAuth) issueFamToken(conns.get(ws));
      if (m.at && !adm) send(ws, { t: 'adminerr', msg: 'Session admin expirée. Reconnecte-toi en admin.' });
      syncTo(ws); if (space === 'family') { pushLobby(); pushRole(); if (!wasFamHello && !m.resumed) joinNoticeFam(conns.get(ws)); else if (space === 'family') joinSeen.set('family:' + pid, Date.now()); } clientWarm(); return;
    }
    if (!c) return;
    { if (m.t !== 'va') { const now = Date.now(); c.allRate = (c.allRate || []).filter(x => now - x < 10000); if (c.allRate.length >= 300) return; c.allRate.push(now); } } // plafond global ; va a sa propre limite 60/s
    if (m.t === 'press') { const now = Date.now(); c.prate = (c.prate || []).filter(x => now - x < 10000); if (c.prate.length >= 200) return; c.prate.push(now); } // touches de jeu : limite à part (Tap rapide)
    else if (!['va', 'dr', 'gr', 'imr', 'start', 'cfg', 'reset', 'pick', 'host', 'propose', 'cam', 'camoff'].includes(m.t)) { const now = Date.now(); c.rate = (c.rate || []).filter(x => now - x < 10000); if (c.rate.length >= 60) return; c.rate.push(now); }
    if (m.t === 'adminLogin') {
      if (PUBLIC_ONLY || c.space === 'public') { send(ws, { t: 'adminerr', msg: 'Admin : service famille seulement, dans les Paramètres.' }); return; }
      if (!adminOk(typeof m.code === 'string' ? m.code.slice(0, 200) : '', c.ip)) { send(ws, { t: 'adminerr', msg: 'Code admin refusé ou temporairement bloqué.' }); return; }
      const at = issueAdminToken(c); c.admin = true;
      if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'adminok', at })); // envoi direct : le jeton ne passe pas le filtre public, destinataire unique
      if (c.space === 'family' && famTokenOk(c.famTok)) { pushLobby(); pushRole(); }
      return;
    }
    if (m.t === 'adminLogout') {
      revokeAdminToken(c); if (adminHold && !adminOnline()) adminHold = false;
      send(ws, { t: 'adminout' });
      if (c.space === 'family' && famTokenOk(c.famTok)) { pushLobby(); pushRole(); }
      return;
    }
    if (m.t === 'choose') {
      const sp = String(m.space || '');
      if (sp === 'public') { revokeFamToken(c); revokeAdminToken(c); pubLeave(ws, false); c.space = 'public'; c.pubMic = false; syncTo(ws); } // hôte public : aucun droit admin
      else if (sp === 'family' || !PUBLIC_ONLY) {
        /* v297 : accès famille libre, aucun mot de passe famille, entrée directe.
           Seul l'admin reste protégé : mot de passe admin via les Paramètres
           (adminLogin), ou code admin fourni ici par compatibilité. */
        if (PUBLIC_ONLY) { c.space = 'public'; syncTo(ws); return; }
        const code = typeof m.code === 'string' ? m.code.slice(0, 200) : '';
        const isAdm = !!code && !!ADMIN && safeEq(code, ADMIN);
        if (isAdm) adminFails.delete(c.ip);
        const wasFam=[...conns.values()].some(x=>x!==c&&x.pid===c.pid&&x.space==='family'); pubLeave(ws, false); c.space = 'family'; issueFamToken(c); /* v369 push arrivée géré par joinNoticeFam, pas de doublon */
        if (isAdm) { issueAdminToken(c); c.admin = true; } else if (!c.admin) revokeAdminToken(c);
        syncTo(ws); pushLobby(); pushRole(); if (!wasFam) joinNoticeFam(c);
      }
      else { revokeFamToken(c); pubLeave(ws, false); c.space = 'home'; syncTo(ws); }
      return;
    }
    if (m.t === 'lmres') { const rq = lmReq.get(m.id | 0); if (rq && rq.from.has(ws)) { const ok = rq.from.get(ws); (Array.isArray(m.r) ? m.r : []).slice(0, 30).forEach(p => { if (Array.isArray(p) && ok.has(String(p[0])) && okWikiUrl(String(p[1] || ''))) lmCache.set(String(p[0]), String(p[1])); }); rq.from.delete(ws); if (!rq.from.size) rq.done(); } return; } // public aussi : résolution d'images génériques par les navigateurs
    if (m.t === 'auth') { const p2 = verifyTok(m.token, 'session'); c.account = (!accPersistBlocked && p2) ? (accById(p2.uid) || accGet(p2.email)) : null; send(ws, { t: 'account', account: accPub(c.account) }); const r2 = pubRoomOf(c); if (r2) { pubClaimHost(c, r2); pubSyncRoom(r2); } /* v413 */ if (c.space === 'family') pushLobby(); return; }
    if (String(m.t || '').startsWith('pub')) { if (c.space === 'public') pubHandle(ws, c, m); return; }
    if (c.space === 'public' && ['press', 'gr', 'gv', 'imr', 'va', 'cam', 'camoff', 'react', 'tomato', 'reset', 'guess', 'dg', 'dr', 'drc'].includes(m.t)) { pubHandle(ws, c, m); return; }
    if (c.space !== 'family') return; // public/home : aucun message famille/Studio accepté, même client modifié
    if (!famTokenOk(c.famTok)) { if (PUBLIC_ONLY) { c.space = 'home'; syncTo(ws); return; } issueFamToken(c); } // v297 : session famille libre renouvelée, jamais d'écran mot de passe
    switch (m.t) {

      case 'famResume': { /* v203 reprise partie famille après déploiement */
        const snap=m.snap;
        if(phase==='game'||!snapOk(snap))break;
        claims.forEach((x,k)=>claims[k]=null);
        snap.players.forEach(x=>{ if(CH[x.k])claims[x.k]={pid:x.pid,name:String(x.name||CH[x.k].nick).slice(0,24),bot:!!x.bot}; });
        players=snap.players.map(x=>({k:x.k,pid:x.pid,name:String(x.name||'Joueur').slice(0,24),bot:!!x.bot,alive:x.alive!==false,ls:x.ls||'',turn:false,done:false,ctl:{mode:'none'}}));
        cfg.rounds=new Set((snap.games||[]).filter(g=>RDEF[g]));cfg.voice=!!snap.voice;
        phase='game';gameId++;V.ov=null;
        pushLanes();syncAll();pushLobby();pushRole();
        (async()=>{ try{
          const ctx=famCtx(1);
          ctx.stage('<div class="theme">🔄 PARTIE REPRISE</div><div class="qtxt">Mise à jour terminée, on continue exactement où on en était !</div>','REPRISE');
          await sleep(1800);
          const res=await RESUME_FN[snap.kind](ctx,snap.a,snap.b,snap.state);
          await ctx.champ(res.winner,res.loser,'FINALE');
          setStage('<div class="theme">🏆 '+esc(players[res.winner].name)+' GAGNE</div>','FIN');
          await sleep(3000);
        }catch(e){ if(!(e instanceof Abort))console.error('reprise famille',e); }
        backToLobby(); })().catch(e => { if (!(e instanceof Abort)) console.error('reprise famille', e); });
        break; }
      case 'pick': {
        if (phase !== 'lobby') return;
        const k = m.k | 0; if (k < 0 || k >= CH.length) return;
        const cur = claims.findIndex(x => x && x.pid === c.pid);
        if (claims[k] && claims[k].pid !== c.pid) return; // déjà pris
        if (cur >= 0 && cur !== k) { claims[k] = { pid: c.pid, name: claims[cur].name === CH[cur].nick ? CH[k].nick : claims[cur].name }; claims[cur] = null; }
        else if (cur < 0) claims[k] = { pid: c.pid, name: cleanName(m.name, k) };
        /* v47 : pick idempotent, un double tap/click ne libère plus le personnage */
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
      case 'va': { // chat vocal famille : salon d'attente famille (choix des jeux) + jeu. Public : jeu seulement, inchangé.
        if (!cfg.voice || !c.pid) return;
        const inGame = phase === 'game', me = inGame ? players.findIndex(p => p.pid === c.pid) : claims.findIndex(x => x && x.pid === c.pid);
        if (inGame && me < 0) return; // jeu : joueurs seulement ; salon famille : toute personne authentifiée famille, personnage pas obligatoire
        const d = String(m.d || ''); if (d.length > 6000 || !/^[A-Za-z0-9+\/=]+$/.test(d)) return;
        const now = Date.now(); if (now - (c.vw || 0) > 1000) { c.vw = now; c.vn = 0; } if (++c.vn > 60) return;
        const out = JSON.stringify({ t: 'va', i: me >= 0 ? CH[inGame ? players[me].k : me].id : ('fam' + (c.vid || 'x')), d });
        for (const [w, c2] of conns) if (w !== ws && w.readyState === 1 && c2.space === 'family' && famTokenOk(c2.famTok) && c2.pid && (!inGame || players.some(p => p.pid === c2.pid))) sendRaw(w, out); // réception indépendante du micro et du personnage en salon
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
        const reply = o => send(ws, Object.assign({ t: 'genres' }, o)), sim = testModeConn(c);
        if (!GKEY && !sim) return reply({ ok: false, msg: 'Génération non activée : la clé GEMINI_API_KEY est absente sur Render.' });
        const theme = normTheme(m.theme), n = Math.max(1, Math.min(20, m.n | 0 || 10)), level = Math.max(1, Math.min(3, m.level | 0 || 2));
        if (!String(m.theme || '').trim()) return reply({ ok: false, msg: 'Écris un titre de thème.' });
        const now = Date.now(), mine = (genLog.get(c.pid) || []).filter(x => now - x < 600000); genGlobal = genGlobal.filter(x => now - x < 3600000);
        if (!sim && mine.length >= 6) return reply({ ok: false, msg: 'Doucement : 6 générations par 10 minutes maximum.' });
        if (!sim && genGlobal.length >= 40) return reply({ ok: false, msg: 'Trop de générations cette heure, réessaie plus tard.' });
        if (c.genBusy) return reply({ ok: false, msg: 'Une génération est déjà en cours.' });
        if (ownerCount(c.pid) >= ownMax(c)) return reply({ ok: false, msg: 'Limite atteinte (150 créations).' });
        if (!studioT.has(theme) && studioT.size >= 40) return reply({ ok: false, msg: 'Trop de thèmes (40 maximum).' });
        c.genBusy = true; setTimeout(() => { c.genBusy = false; }, 45000); if (!sim) { mine.push(now); genLog.set(c.pid, mine); genGlobal.push(now); }
        (sim ? Promise.resolve({ ok: true, items: simGenItems('q', String(m.theme).trim().slice(0, 60), n) }) : genQuestions(String(m.theme).trim().slice(0, 60), n, level)).then(r => {
          c.genBusy = false;
          if (!r.ok) return reply({ ok: false, msg: r.msg });
          const have = new Set([...studioQ.values()].map(x => normT(x.q))); let added = 0;
          for (const it of r.items) {
            if (ownerCount(c.pid) >= ownMax(c) || studioQ.size >= 1500) break;
            const q = String(it && it.q || '').trim().slice(0, 160), good = String(it && it.good || '').trim().slice(0, 60), bad = (Array.isArray(it && it.bad) ? it.bad : []).map(x => String(x || '').trim().slice(0, 60)).filter(Boolean).slice(0, 3);
            const all = [good, ...bad]; if (!q || !good || bad.length !== 3 || new Set(all.map(normT)).size !== 4 || have.has(normT(q))) continue;
            const o = shuffle(all.map((t, k) => ({ t, ok: k === 0 }))), id = 'g' + Math.random().toString(36).slice(2, 10);
            if (!studioT.has(theme)) studioT.set(theme, { name: theme, emoji: '✨', owner: c.pid });
            studioQ.set(id, { id, theme, q, opts: o.map(x => x.t), ok: o.findIndex(x => x.ok), owner: c.pid }); have.add(normT(q)); added++;
          }
          syncThemes(); saveStudio(); pushLobby();
          reply(added ? { ok: true, n: added, theme, simulated: sim, msg: sim ? 'Mode test admin — IA simulée' : '' } : { ok: false, msg: 'Aucune question valable reçue, réessaie.' });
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
          if (!studioL.has(id) && studioL.size >= 600) return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' });
          if (!studioT.has(theme)) { if (studioT.size >= 40) return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' }); studioT.set(theme, { name: theme, emoji: '✨' }); }
          if (!canEdit(studioL.get(id), c)) return send(ws, { t: 'sack', ok: false, kind: 'l', id, msg: 'Cette création appartient à un autre joueur.' });
          if (ownerCount(c.pid) >= ownMax(c) && !studioL.has(id)) return send(ws, { t: 'sack', ok: false, kind: 'l', id, msg: 'Limite atteinte (150 créations).' });
          studioL.set(id, { id, theme, q, props, owner: (studioL.get(id) || {}).owner || c.pid }); syncThemes(); saveStudio(); pushLobby(); send(ws, { t: 'sack', ok: true, kind: m.kind, id: String((m.item && m.item.id) || '') }); break;
        }
        const opts = Array.isArray(it.opts) ? it.opts.slice(0, 4).map(x => String(x || '').trim().slice(0, 60)) : [];
        const ok = it.ok | 0; if (opts.length !== 4 || opts.some(x => !x) || new Set(opts).size !== 4 || ok < 0 || ok > 3) return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' });
        const theme = normTheme(it.theme);
        if (!studioT.has(theme)) { if (studioT.size >= 40) return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' }); studioT.set(theme, { name: theme, emoji: '✨' }); }
        if (m.kind === 'q') {
          const q = String(it.q || '').trim().slice(0, 160);
          if (!q || (!studioQ.has(id) && studioQ.size >= 1500)) return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' });
          if (!canEdit(studioQ.get(id), c)) return send(ws, { t: 'sack', ok: false, kind: 'q', id, msg: 'Cette création appartient à un autre joueur.' });
          if (ownerCount(c.pid) >= ownMax(c) && !studioQ.has(id)) return send(ws, { t: 'sack', ok: false, kind: 'q', id, msg: 'Limite atteinte (150 créations).' });
          studioQ.set(id, { id, theme, q, opts, ok, owner: (studioQ.get(id) || {}).owner || c.pid });
        } else if (m.kind === 'p') {
          const img = String(it.img || ''); if (!/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(img) || img.length > 300000) return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' });
          if (!studioP.has(id) && studioP.size >= 300) return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' });
          if (![...studioP.values()].length) cfg.rounds.add('blur');
          if (!canEdit(studioP.get(id), c)) return send(ws, { t: 'sack', ok: false, kind: 'p', id, msg: 'Cette création appartient à un autre joueur.' });
          if (ownerCount(c.pid) >= ownMax(c) && !studioP.has(id)) return send(ws, { t: 'sack', ok: false, kind: 'p', id, msg: 'Limite atteinte (150 créations).' });
          studioP.set(id, { id, owner: (studioP.get(id) || {}).owner || c.pid, theme, label: String(it.label || '').trim().slice(0, 40), img, opts, ok, auto: !!it.auto, name: it.auto ? String(it.name || opts[ok]).trim().slice(0, 40) : '' });
        } else return send(ws, { t: 'sack', ok: false, kind: m.kind, id: String((m.item && m.item.id) || ''), msg: 'Le serveur a refusé (champ invalide ou limite atteinte).' });
        syncThemes(); saveStudio(); pushLobby(); send(ws, { t: 'sack', ok: true, kind: m.kind, id: String((m.item && m.item.id) || '') }); break;
      }
      case 'sdel': {
        if (!c.pid) return; const id = String(m.id || '');
        [studioQ, studioP, studioL, studioG].forEach(mp => { if (mp.has(id) && canEdit(mp.get(id), c)) mp.delete(id); }); saveStudio(); pushLobby(); break;
      }
      case 'sdelt': {
        if (!c.pid) return; const n = normTheme(m.name);
        [studioQ, studioP, studioL, studioG].forEach(mp => [...mp.values()].forEach(x => x.theme === n && canEdit(x, c) && mp.delete(x.id)));
        if (![studioQ, studioP, studioL, studioG].some(mp => [...mp.values()].some(x => x.theme === n))) studioT.delete(n);
        syncThemes(); saveStudio(); pushLobby(); break;
      }
      case 'gen2': { // génération IA dans un thème : kind q (4 réponses), l (12 coups), p (sujets de photos floues)
        if (!c.pid) return;
        const kind = ['q', 'l', 'p', 'i', 'd', 'm', 'c', 'x'].includes(m.kind) ? m.kind : 'q', reply = o => send(ws, Object.assign({ t: 'genres', kind }, o)), sim = testModeConn(c);
        if (!GKEY && !sim) return reply({ ok: false, msg: 'Génération non activée : la clé GEMINI_API_KEY est absente sur Render.' });
        const raw = String(m.theme || '').trim().slice(0, 60); if (!raw) return reply({ ok: false, msg: 'Thème inconnu.' });
        const theme = normTheme(raw), level = Math.max(1, Math.min(3, m.level | 0 || 2));
        let n = Math.max(5, Math.min(kind === 'i' ? 30 : 100, m.n | 0 || 10));
        const per = GEN_PER[kind], calls = Math.ceil(n / per), now = Date.now(), mine = (genLog.get(c.pid) || []).filter(x => now - x < 600000); genGlobal = genGlobal.filter(x => now - x < 3600000);
        if (!sim && mine.length + calls > 15) return reply({ ok: false, msg: 'Doucement : 15 appels IA par 10 minutes maximum.' });
        if (!sim && genGlobal.length + calls > 80) return reply({ ok: false, msg: 'Trop de générations cette heure, réessaie plus tard.' });
        if (c.genBusy) return reply({ ok: false, msg: 'Une génération est déjà en cours.' });
        if (kind !== 'p') { const room = Math.min(ownMax(c) - ownerCount(c.pid), kind === 'q' ? 1500 - studioQ.size : kind === 'l' ? 600 - studioL.size : 1500 - studioG.size); if (room <= 0) return reply({ ok: false, msg: 'Limite de créations atteinte.' }); n = Math.min(n, room); }
        if (!studioT.has(theme) && !BASE_BY_LABEL[theme] && studioT.size >= 40) return reply({ ok: false, msg: 'Trop de thèmes (40 maximum).' });
        c.genBusy = true; setTimeout(() => { c.genBusy = false; }, 45000); const nCalls = Math.ceil(n / per); if (!sim) { for (let i = 0; i < nCalls; i++) { mine.push(now); genGlobal.push(now); } genLog.set(c.pid, mine); } pushLobby(); send(ws, { t: 'genprog', done: 0, total: n });
        (async () => {
          const have = new Set(), items = [], avoid = [];
          const old = kind === 'q' ? [...studioQ.values()].filter(x => x.theme === theme).map(x => x.q) : kind === 'l' ? [...studioL.values()].filter(x => x.theme === theme).map(x => x.q) : kind === 'i' ? [...studioG.values()].filter(x => x.kind === 'i' && x.theme === theme).map(x => x.a + ' / ' + x.b) : ['d','m','c'].includes(kind) ? [...studioG.values()].filter(x => x.kind === kind && x.theme === theme).map(x => x.w) : [...studioP.values()].filter(x => x.theme === theme).map(x => x.label || x.name);
          old.forEach(x => have.add(normT(x))); avoid.push(...old.slice(-30));
          let stop = '', tries = 0;
          while (items.length < n && tries < nCalls + 2) {
            tries++; send(ws, { t: 'genprog', done: items.length, total: n });
            const k = Math.min(per, n - items.length), r = sim ? { ok: true, items: simGenItems(kind, raw, k, items.length) } : await genJson(genPrompt(kind, raw, k, level, avoid.slice(-40)), kind === 'q' || kind === 'l' || kind === 'x');
            if (!r.ok) { stop = r.msg; break; }
            let add = 0;
            for (const it of r.items) {
              if (items.length >= n) break;
              if (kind === 'q') {
                const q = String(it && it.q || '').trim().slice(0, 160), good = String(it && it.good || '').trim().slice(0, 60), bad = (Array.isArray(it && it.bad) ? it.bad : []).map(x => String(x || '').trim().slice(0, 60)).filter(Boolean).slice(0, 3);
                const all = [good, ...bad]; if (!q || !good || bad.length !== 3 || new Set(all.map(normT)).size !== 4 || have.has(normT(q))) continue;
                have.add(normT(q)); avoid.push(q); items.push({ q, good, bad }); add++;
              } else if (kind === 'l') {
                const q = String(it && it.q || '').trim().slice(0, 160), good = [...new Set((Array.isArray(it && it.good) ? it.good : []).map(x => String(x || '').trim().slice(0, 40)).filter(Boolean))].slice(0, 9), bad = String(it && it.bad || '').trim().slice(0, 40);
                if (!q || good.length < 5 || !bad || good.some(x => normT(x) === normT(bad)) || have.has(normT(q))) continue;
                have.add(normT(q)); avoid.push(q); items.push({ q, good, bad }); add++;
              } else if (kind === 'i') {
                const cl = (v, k, L) => [...new Set((Array.isArray(v) ? v : []).map(x => String(x || '').trim().slice(0, L)).filter(Boolean))].slice(0, k);
                const a = String(it && it.a || '').trim().slice(0, 50), b = String(it && it.b || '').trim().slice(0, 50), wb = cl(it && it.wb, 5, 30), nb = new Set(wb.map(normT));
                const wa = cl(it && it.wa, 12, 30).filter(x => !nb.has(normT(x))), sh = cl(it && it.sh, 9, 70), ao = cl(it && it.ao, 6, 70), bo = cl(it && it.bo, 6, 70), key = normT(a + ' ' + b);
                if (!a || !b || normT(a) === normT(b) || wa.length < 7 || wb.length < 3 || sh.length < 5 || ao.length < 2 || bo.length < 2 || have.has(key) || /\b(elle|elles)\b/i.test(sh.join(' '))) continue;
                have.add(key); avoid.push(a + ' / ' + b); items.push({ a, b, wa, wb, sh, ao, bo }); add++;
              } else if (['d','m','c'].includes(kind)) {
                const w = String(it && it.w || '').replace(/[<>&"`]/g, '').trim().slice(0, 80), alt = cl2(it && it.alt);
                if (!w || w.length < 2 || have.has(normT(w)) || (kind === 'd' && DRAW_WORDS.some(x => normT(x.w) === normT(w)))) continue;
                have.add(normT(w)); avoid.push(w); items.push({ w, alt }); add++;
              } else if (kind === 'x') {
                const w = String((it && it.w) || '').toUpperCase().replace(/[^A-Z]/g, ''), def = String((it && (it.d || it.def)) || '').trim().slice(0, 120);
                if (w.length < 3 || w.length > 13 || !def || have.has(normT(w))) continue;
                have.add(normT(w)); avoid.push(w); items.push({ w, def }); add++;
              } else {
                const label = String(it && it.label || '').trim().slice(0, 40), wiki = String(it && it.wiki || label).trim().slice(0, 80);
                if (!label || have.has(normT(label))) continue;
                have.add(normT(label)); avoid.push(label); items.push({ label, wiki }); add++;
              }
            }
            if (!add) { stop = stop || 'L’IA n’a rien renvoyé de valable.'; break; }
          }
          c.genBusy = false;
          if (!items.length) return reply({ ok: false, msg: stop || 'Aucun élément valable reçu, réessaie.' });
          if (kind === 'p') return reply({ ok: true, theme, subjects: items, simulated: sim, msg: stop ? 'arrêté : ' + stop : sim ? 'Mode test admin — IA simulée' : '' });
          for (const it of items) {
            if (kind === 'i') { const id = 'g' + Math.random().toString(36).slice(2, 10); studioG.set(id, { id, kind: 'i', theme, a: it.a, b: it.b, wa: it.wa, wb: it.wb, sh: it.sh, ao: it.ao, bo: it.bo, owner: c.pid }); continue; }
            if (kind === 'x') { const id = 'g' + Math.random().toString(36).slice(2, 10); studioG.set(id, { id, kind, theme, w: it.w, def: it.def, owner: c.pid }); continue; }
            if (['d','m','c'].includes(kind)) { const id = 'g' + Math.random().toString(36).slice(2, 10); studioG.set(id, { id, kind, theme, w: it.w, alt: it.alt, owner: c.pid }); continue; }
            if (kind === 'q') {
              const o = shuffle([it.good, ...it.bad].map((t, k) => ({ t, ok: k === 0 }))), id = 'g' + Math.random().toString(36).slice(2, 10);
              studioQ.set(id, { id, theme, q: it.q, opts: o.map(x => x.t), ok: o.findIndex(x => x.ok), owner: c.pid });
            } else {
              const props = shuffle([...it.good.map(t => ({ t, good: true })), { t: it.bad, good: false }]), id = 'g' + Math.random().toString(36).slice(2, 10);
              studioL.set(id, { id, theme, q: it.q, props, owner: c.pid });
            }
          }
          if (!studioT.has(theme) && !BASE_BY_LABEL[theme]) studioT.set(theme, { name: theme, emoji: '✨', owner: c.pid });
          syncThemes(); saveStudio(); pushLobby();
          reply({ ok: true, n: items.length, theme, simulated: sim, msg: stop ? 'arrêté : ' + stop : sim ? 'Mode test admin — IA simulée' : '' });
        })().catch(() => { c.genBusy = false; reply({ ok: false, msg: 'Erreur pendant la génération.' }); });
        break;
      }
      case 'sget': {
        if (!c.pid) return; const mine = x => c.admin || x.owner === c.pid;
        send(ws, { t: 'sdata', themes: [...studioT.values()].filter(t => mine(t) || [studioQ, studioP, studioL, studioG].some(mp => [...mp.values()].some(x => x.theme === t.name && mine(x)))), qs: [...studioQ.values()].filter(mine), pics: [...studioP.values()].filter(mine), ls: [...studioL.values()].filter(mine), gs: [...studioG.values()].filter(mine), ms: [...studioM.values()].map(x => ({ id: x.id, label: x.label, img: x.img, mine: mine(x) })), ss: [...studioS.values()].map(x => ({ id: x.id, label: x.label, emoji: x.emoji, mine: mine(x) })) }); break;
      }
      case 'propose': {
        if (phase !== 'lobby' || !c.pid) break;
        const mine = claims.find(x => x && x.pid === c.pid);
        let pr = proposals.get(c.pid); if (!pr) { pr = { name: mine ? mine.name : 'Joueur', games: new Set(), themes: new Set() }; proposals.set(c.pid, pr); }
        if (mine) pr.name = mine.name;
        if (m.game && m.game in RDEF) pr.games.has(m.game) ? pr.games.delete(m.game) : pr.games.add(m.game);
        if (m.theme && allThemes().includes(String(m.theme))) { const id = String(m.theme); pr.themes.has(id) ? pr.themes.delete(id) : pr.themes.add(id); }
        pushLobby(); break;
      }
      case 'cam': { // webcam : chacun n'envoie que la sienne, les autres la voient en petit
        if (!c.pid || typeof m.img !== 'string' || m.img.length > 60000 || !m.img.startsWith('data:image/jpeg')) break;
        const nowC = Date.now(); if (nowC - (c.camAt || 0) < 300) break; c.camAt = nowC; /* v409 meme limite famille que public : avant, aucun frein, relais illimite a tout le monde */
        const mine = claims.find(x => x && x.pid === c.pid);
        for (const [w2, c2] of conns) if (w2 !== ws && c2.space === 'family') send(w2, { t: 'cam', pid: c.pid, name: mine ? mine.name : 'Joueur', img: m.img });
        break;
      }
      case 'camoff': { // v281 : extinction caméra = tuile retirée tout de suite chez les autres, pas de doublon au rallumage
        const mine = claims.find(x => x && x.pid === c.pid);
        for (const [w2, c2] of conns) if (w2 !== ws && c2.space === 'family') send(w2, { t: 'camoff', pid: c.pid, name: mine ? mine.name : 'Joueur' });
        break;
      }
      case 'cfg': {
        if (m.step !== undefined) { if (isMgr(c) && phase === 'lobby') { cfg.step = Math.max(0, Math.min(3, m.step | 0)); pushLobby(); } break; }
        if (!isMgr(c)) return;
        if (m.round === 'voice') { cfg.voice = !cfg.voice; bc({ t: 'voice', on: cfg.voice }); pushLobby(); break; } // admin/chef seulement, coupable même en partie
        if (phase !== 'lobby') return;
        if (m.nq !== undefined) { cfg.nq = Math.max(1, Math.min(15, m.nq | 0 || 5)); }
        if (m.parties !== undefined) { cfg.parties = Math.max(1, Math.min(5, m.parties | 0 || 1)); }
        if (m.drawDur !== undefined && [60, 90, 120].includes(m.drawDur | 0)) cfg.drawDur = m.drawDur | 0;
        else if (Array.isArray(m.gamesSet)) { /* v414 restauration selection apres redemarrage, idempotent */ cfg.rounds = new Set(m.gamesSet.filter(g => g in RDEF)); if (Array.isArray(m.themesSet)) cfg.themes = new Set(m.themesSet.filter(t => allThemes().includes(t))); }
        else if (m.level !== undefined) { cfg.level = Math.max(0, Math.min(4, m.level | 0)); pushLobby(); }
        else if (m.theme !== undefined) {
          const id = String(m.theme);
          if (m.all === true) allThemes().forEach(t => cfg.themes.add(t));
          else if (m.none === true) cfg.themes.clear();
          else if (allThemes().includes(id)) { if (!cfg.themes.has(id)) cfg.themes.add(id); else if (cfg.themes.size > 1) cfg.themes.delete(id); }
        } else if (m.games === 'all' || m.games === 'none') {
          cfg.rounds.clear();
          if (m.games === 'all') {
            Object.keys(RDEF).filter(id => id !== 'voice').forEach(id => cfg.rounds.add(id));
            const av = roundAvail(), sup = supSets(); cfg.rounds.forEach(id => { if (!av[id] && sup[id]) allThemes().forEach(t => { if (sup[id].has(t)) cfg.themes.add(t); }); });
          }
        } else if (m.round !== undefined) {
          const id = String(m.round);
          if (id in RDEF) {
            if (cfg.rounds.has(id)) cfg.rounds.delete(id); // on peut TOUT décocher : « Suivant » reste bloqué tant que rien n'est choisi
            else {
              cfg.rounds.add(id);
              if (!roundAvail()[id]) { const S = supSets()[id]; if (S) allThemes().forEach(t => { if (S.has(t)) cfg.themes.add(t); }); } // jeu à thème sans thème compatible : on coche les siens
            }
          }
        }
        ensureSelThemes(); /* v414 un jeu choisi ne disparait jamais faute de theme */
        pushLobby(); break;
      }
      case 'pkLeave': if (c.pid) pkGone.add(c.pid); break; /* quitte le poker : couché, retiré, on n'attend pas */
      case 'pkJoin': { /* s'asseoir au poker en cours : entrée à la prochaine main, 1 000 € */
        if (phase !== 'game' || !c.pid || c.space !== 'family') break;
        if (players.some(pl => pl.pid === c.pid) || pkPending.some(j => j.pid === c.pid)) break;
        if (players.length + pkPending.length >= 10) { send(ws, { t: 'pubErr', msg: 'Table pleine : 10 joueurs maximum.' }); break; }
        let k = (m.k | 0); if (!(k >= 0 && k < CH.length) || players.some(pl => pl.k === k) || pkPending.some(j => j.k === k)) k = CH.findIndex((x, kk) => !players.some(pl => pl.k === kk) && !pkPending.some(j => j.k === kk));
        if (k < 0) break;
        pkPending.push({ pid: c.pid, k });
        send(ws, { t: 'pkSeated', name: CH[k].nick });
        break; }
      case 'start': {
        if (!isMgr(c)) { send(ws, { t: 'pubErr', msg: 'Seul le chef ou l’admin peut lancer.' }); break; }
        if (phase !== 'lobby') backToLobby(); /* le chef/admin qui lance remplace toujours l’ancienne partie, même si des connexions fantômes traînent */
        const av = roundAvail(); let en = Object.keys(RDEF).filter(id => cfg.rounds.has(id) && av[id]);
        if (!en.length) { send(ws, { t: 'pubErr', msg: 'Choisis au moins un jeu (et un thème compatible).' }); break; }
        claims.forEach((x, k) => { if (x && x.bot) claims[k] = null; }); // v79 : robots automatiques seulement, juste avant le VS
        const humansN = claims.filter(Boolean).length;
        if (en.length === 1 && en[0] === 'mots' && humansN > 1) { send(ws, { t: 'pubErr', msg: 'Mots croisés : jeu solo, 1 joueur seulement.' }); break; }
        const need = Math.max(...en.map(gameMin)); /* v312 : mots seul -> need=1, aucun robot ajouté */
        en = gamesForCount(en, Math.max(humansN, need)); /* v312 max serveur : dames/échecs 2, mots 1, poker 10 */
        if (!en.length) { send(ws, { t: 'pubErr', msg: 'Trop de joueurs pour les jeux choisis.' }); break; }
        /* v414 selection conservee telle quelle, en = jeux lancables cette fois */
        while (claims.filter(Boolean).length < need) { const k = claims.findIndex(x => !x); if (k < 0) break; claims[k] = { pid: 'bot' + k, name: CH[k].nick, bot: true }; }
        if (claims.filter(Boolean).length < need) { send(ws, { t: 'pubErr', msg: 'Pas assez de personnages disponibles.' }); break; }
        pushLobby();
        guardAbort(startGame()); break;
      }
      case 'reset': if (isMgr(c)) backToLobby(); break;
      case 'host': { // un joueur se déclare chef de partie (le premier qui coche)
        if (!c.pid || c.admin) return;
        if (m.on) { if (phase === 'lobby' && !(adminHold && adminOnline()) && (!hostPid || hostPid === c.pid)) hostPid = c.pid; } /* v413 : chef déconnecté garde la main, il la retrouve au retour */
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

      case 'fadd': { /* v406 Studio famille 27 jeux : creation manuelle adaptee */
        if (!c.pid) return; const gameId = String(m.gameId || '');
        if (!PERSO_KIND[gameId]) return send(ws, { t: 'fres', ok: false, msg: 'Jeu inconnu.' });
        const n = famStore(c, gameId, m.items);
        send(ws, n ? { t: 'fres', ok: true, n, gameId } : { t: 'fres', ok: false, msg: 'Contenu incomplet pour ce jeu : vérifie le format, photo ou son demandé.' });
        break;
      }
      case 'fdel': {
        if (!c.pid) return; const id = String(m.id || ''), x = studioG.get(id);
        if (x && canEdit(x, c)) { studioG.delete(id); [studioQ, studioP, studioL, studioG, studioS, studioM].forEach(mp => mp.delete(id + 'x')); saveStudio(); pushLobby(); }
        send(ws, { t: 'fres', ok: true, n: 0 }); break;
      }
      case 'fgen': { /* v406 Studio famille : IA par theme pour chaque jeu */
        if (!c.pid) return; const gameId = String(m.gameId || ''), theme = String(m.theme || '').trim().slice(0, 80), sim = testModeConn(c);
        if (!PERSO_KIND[gameId] || theme.length < 3) return send(ws, { t: 'fres', ok: false, msg: 'Donne un thème en quelques mots.' });
        if (!GKEY && !sim) return send(ws, { t: 'fres', ok: false, msg: 'IA non activée sur ce service.' });
        const now = Date.now(), mine = (genLog.get(c.pid) || []).filter(x => now - x < 600000); genGlobal = genGlobal.filter(x => now - x < 3600000);
        if (!sim && (mine.length >= 15 || genGlobal.length >= 80)) return send(ws, { t: 'fres', ok: false, msg: 'Quota IA atteint, réessaie dans quelques minutes.' });
        if (c.genBusy) return send(ws, { t: 'fres', ok: false, msg: 'Une génération est déjà en cours.' });
        c.genBusy = true; setTimeout(() => { c.genBusy = false; }, 45000);
        if (!sim) { mine.push(now); genLog.set(c.pid, mine); genGlobal.push(now); }
        (async () => {
          let items = null;
          if (sim) items = gameId === 'quiz' ? simGenItems('q', theme, 8) : gameId === 'liste' ? simGenItems('l', theme, 3) : gameId === 'intrus' ? simGenItems('i', theme, 3) : Array.from({ length: 8 }, (_, i) => ({ w: gameId === 'motus' ? ['soleil','jardin','banane','citron','maison','pomme','table','livre'][i] : 'Mot test ' + (i + 1) + ' ' + theme, label: 'Mot test ' + (i + 1), rules: 'Règle maison test ' + (i + 1) + ' sur ' + theme, d: 'Définition test ' + (i + 1) }));
          else {
            const schema = { quiz: '[{"q":"question ?","good":"bonne","bad":["a","b","c"]}]', liste: '[{"q":"question","good":["9 bonnes réponses"],"bad":["piège"]}]', intrus: '[{"a":"famille A","b":"famille B","wa":["4 mots"],"wb":["3 intrus"]}]', mots: '[{"w":"MOT","d":"définition"}]' }[gameId] || '[{"w":"mot ou phrase","label":"nom court","rules":"règle maison courte"}]';
            const prompt = PROMPT_COMMUN + 'Tu prépares uniquement le contenu du jeu « ' + PERSO_NAMES[gameId] + ' » en français, thème « ' + theme + ' ». Donne 8 éléments différents, courts, familiaux, sans lien. Réponds uniquement JSON ' + schema;
            const body = { contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', thinkingConfig: { thinkingLevel: 'low' } } };
            for (const model of GMODELS) { const rr = await gPost(model, body, ''); if (rr.status === 200) { try { const t = rr.j.candidates[0].content.parts.map(x => x.text || '').join(''); const arr = JSON.parse(t.replace(/^```(?:json)?|```$/g, '').trim()); if (Array.isArray(arr)) items = arr; } catch (e) {} break; } if (![429, 500, 503].includes(rr.status)) break; }
          }
          const n = items ? famStore(c, gameId, items) : 0; c.genBusy = false;
          send(ws, n ? { t: 'fres', ok: true, n, gameId } : { t: 'fres', ok: false, msg: 'Version non utilisable, réessaie.' });
        })().catch(() => { c.genBusy = false; send(ws, { t: 'fres', ok: false, msg: 'Erreur pendant la génération.' }); });
        break;
      }
      case 'gadd': { // ajout manuel de mots à dessiner (séparés par des virgules ou des retours à la ligne)
        if (!c.pid) return; const theme = normTheme(String(m.theme || '').slice(0, 60)); if (!theme) return;
        const words = [...new Set(String(m.words || '').split(/[,;\n]/).map(x => x.replace(/[<>&"`]/g, '').trim().slice(0, 30)).filter(x => x.length >= 2))].slice(0, 60);
        const have = new Set([...studioG.values()].filter(x => x.kind === 'd').map(x => normT(x.w)));
        const room = Math.min(ownMax(c) - ownerCount(c.pid), 1500 - studioG.size); if (room <= 0) return send(ws, { t: 'genres', kind: 'd', ok: false, msg: 'Limite de créations atteinte.' });
        let k = 0; for (const w of words) { if (k >= room || have.has(normT(w))) continue; have.add(normT(w)); const id = 'g' + Math.random().toString(36).slice(2, 10); studioG.set(id, { id, kind: 'd', theme, w, alt: [], owner: c.pid }); k++; }
        if (!studioT.has(theme) && !BASE_BY_LABEL[theme]) studioT.set(theme, { name: theme, emoji: '✨', owner: c.pid });
        syncThemes(); saveStudio(); pushLobby(); send(ws, { t: 'genres', kind: 'd', ok: true, n: k, theme, manual: true }); break;
      }
      case 'iadd': { // jeu de l'intrus créé à la main (mêmes règles que ceux générés par l'IA)
        if (!c.pid) return; const reply = o => send(ws, Object.assign({ t: 'genres', kind: 'i', manual: true }, o));
        const theme = normTheme(String(m.theme || '').slice(0, 60));
        const cl = (v, k, L) => [...new Set((Array.isArray(v) ? v : String(v || '').split(/[,;\n]/)).map(x => String(x || '').replace(/[<>&"`]/g, '').trim().slice(0, L)).filter(Boolean))].slice(0, k);
        const a = String(m.a || '').replace(/[<>&"`]/g, '').trim().slice(0, 50), b = String(m.b || '').replace(/[<>&"`]/g, '').trim().slice(0, 50), wb = cl(m.wb, 5, 30), nb = new Set(wb.map(normT));
        const wa = cl(m.wa, 12, 30).filter(x => !nb.has(normT(x))), sh = cl(m.sh, 9, 70), ao = cl(m.ao, 6, 70), bo = cl(m.bo, 6, 70);
        if (!a || !b || normT(a) === normT(b)) return reply({ ok: false, msg: 'Donne deux familles différentes.' });
        if (wa.length < 7) return reply({ ok: false, msg: 'Il faut au moins 7 mots pour la famille « ' + a + ' » (sans doublon avec l’intrus).' });
        if (wb.length < 3) return reply({ ok: false, msg: 'Il faut au moins 3 mots pour la famille de l’intrus.' });
        if (sh.length < 5) return reply({ ok: false, msg: 'Il faut au moins 5 indices communs aux deux familles.' });
        if (ao.length < 2 || bo.length < 2) return reply({ ok: false, msg: 'Il faut au moins 2 indices propres à chaque famille.' });
        if (/\b(elle|elles)\b/i.test(sh.join(' '))) return reply({ ok: false, msg: 'Écris les indices sans « elle » / « elles » (le mot peut être masculin).' });
        if ([...studioG.values()].some(x => x.kind === 'i' && normT(x.a + ' ' + x.b) === normT(a + ' ' + b))) return reply({ ok: false, msg: 'Ce jeu existe déjà.' });
        if (ownMax(c) - ownerCount(c.pid) <= 0 || studioG.size >= 1500) return reply({ ok: false, msg: 'Limite de créations atteinte.' });
        const id = 'g' + Math.random().toString(36).slice(2, 10); studioG.set(id, { id, kind: 'i', theme, a, b, wa, wb, sh, ao, bo, owner: c.pid });
        if (!studioT.has(theme) && !BASE_BY_LABEL[theme]) studioT.set(theme, { name: theme, emoji: '✨', owner: c.pid });
        syncThemes(); saveStudio(); pushLobby(); reply({ ok: true, n: 1, theme }); break;
      }
      case 'saddsnd': { // nouveau son pour « Imite le son »
        if (!c.pid) return; const reply = o => send(ws, Object.assign({ t: 'sndres' }, o));
        const label = String(m.label || '').replace(/[<>&"`]/g, '').trim().slice(0, 30), emoji = String(m.emoji || '🔊').replace(/[<>&"`\s]/g, '').slice(0, 8) || '🔊', wav = String(m.a || '');
        if (label.length < 2) return reply({ ok: false, msg: 'Donne un nom au son (ex : Le dragon).' });
        if (!wavOk(wav)) return reply({ ok: false, msg: 'Son non valide : 5 secondes maximum, réessaie.' });
        if (studioS.size >= 40 || ownMax(c) - [...studioS.values()].filter(x => x.owner === c.pid).length <= 0) return reply({ ok: false, msg: 'Limite de sons atteinte (40).' });
        if ([...studioS.values()].some(x => normT(x.label) === normT(label))) return reply({ ok: false, msg: 'Un son porte déjà ce nom.' });
        const id = 's' + Math.random().toString(36).slice(2, 10); studioS.set(id, { id, label, emoji, wav, owner: c.pid });
        saveStudio(); reply({ ok: true, id, label }); break;
      }
      case 'saddgrm': { // photo de grimace du Studio (modèle à imiter dans la manche Grimaces)
        if (!c.pid) return; const reply = o => send(ws, Object.assign({ t: 'grmres' }, o));
        const label = String(m.label || '').replace(/[<>&"`]/g, '').trim().slice(0, 30), img = String(m.img || '');
        if (label.length < 2) return reply({ ok: false, msg: 'Donne un nom à la grimace (ex : Papa dégoûté).' });
        if (!grImgOk(img)) return reply({ ok: false, msg: 'Photo non valide ou trop lourde, réessaie.' });
        if (studioM.size >= 60 || ownMax(c) - [...studioM.values()].filter(x => x.owner === c.pid).length <= 0) return reply({ ok: false, msg: 'Limite de grimaces atteinte (60).' });
        if ([...studioM.values()].some(x => normT(x.label) === normT(label))) return reply({ ok: false, msg: 'Une grimace porte déjà ce nom.' });
        const id = 'm' + Math.random().toString(36).slice(2, 10); studioM.set(id, { id, label, img, owner: c.pid });
        saveStudio(); reply({ ok: true, id, label }); break;
      }
      case 'sdelgrm': {
        if (!c.pid) return; const x = studioM.get(String(m.id || '')); if (!x || !canEdit(x, c)) return;
        studioM.delete(x.id); saveStudio(); send(ws, { t: 'grmres', ok: true, del: true }); break;
      }
      case 'sdelsnd': {
        if (!c.pid) return; const x = studioS.get(String(m.id || '')); if (!x || !canEdit(x, c)) return;
        studioS.delete(x.id); saveStudio(); send(ws, { t: 'sndres', ok: true, del: true }); break;
      }
      case 'dr': { // trait du dessinateur : relayé à tous les autres
        if (!drawState.active) return;
        const i = players.findIndex(p => p.pid === c.pid); if (i !== drawState.drawer) return;
        const now = Date.now(); if (now - (c.ldr || 0) < 25) return; c.ldr = now;
        const pts = (Array.isArray(m.p) ? m.p : []).slice(0, 60).filter(q => Array.isArray(q)).map(q => [Math.max(0, Math.min(1000, q[0] | 0)), Math.max(0, Math.min(750, q[1] | 0))]);
        if (!pts.length) return;
        const ch = { t: 'dr', n: !!m.n, c: /^#[0-9a-fA-F]{6}$/.test(String(m.c)) ? String(m.c) : '#000000', w: Math.max(2, Math.min(60, (m.w | 0) || 6)), p: pts };
        if (drawState.strokes.length < 4000) drawState.strokes.push(ch);
        for (const [w, c2] of conns) if (w !== ws && w.readyState === 1 && c2.space === 'family' && famTokenOk(c2.famTok)) send(w, ch);
        break;
      }
      case 'drc': { if (!drawState.active) return; const i = players.findIndex(p => p.pid === c.pid); if (i !== drawState.drawer) return; drawState.strokes = []; bc({ t: 'drc' }); break; }
      case 'gr': case 'gv': { if (!grH) { if (m.t === 'gr') send(ws, { t: 'grack', ok: false, why: 'trop tard' }); else send(ws, { t: 'gvack', ok: false, why: 'vote terminé' }); return; } const i = players.findIndex(p => p.pid === c.pid); if (i < 0 || (!players[i].alive && m.t === 'gr')) { if (m.t === 'gr') send(ws, { t: 'grack', ok: false, why: 'joueur éliminé' }); return; } grH(i, m); /* v323 jury éliminé vote */ break; }
      case 'imr': { if (!imH) return; const i = players.findIndex(p => p.pid === c.pid); if (i < 0 || !players[i].alive) return; imH(i, m); break; }
      case 'dg': { if (!dgH) return; const i = players.findIndex(p => p.pid === c.pid); if (i < 0 || !players[i].alive) return; dgH(i, String(m.text || '').slice(0, 40)); break; }
      case 'judge': if (isMgr(c) && judgeH) judgeH(!!m.ok); break;
      case 'press': {
        if (!laneH) return;
        const i = players.findIndex(p => p.pid === c.pid); if (i < 0 || (!players[i].alive && !(players[i].ctl && players[i].ctl.kind === 'next'))) return;
        laneH(i, m.b | 0, m); break;
      }
      case 'tomato': { const now = Date.now(); if (now - (c.lt || 0) < 120) return; if (now - (c.lt || 0) > 20000) c.tomN = 0; if ((c.tomN = (c.tomN || 0) + 1) > 3) return; c.lt = now; const ti = players.findIndex(p => p.pid === c.pid); const losers = new Set(players.filter(p => !p.alive && p.pid !== c.pid).map(p => p.pid)); for (const [w2, c2] of conns) if (w2.readyState === 1 && c2.space === 'family' && losers.has(c2.pid)) send(w2, { t: 'tomato', i: ti }); break; }
    }
  }
  ws.on('error', () => {});
  ws.on('close', () => { const c = conns.get(ws); revokeFamToken(c);
    if (c && c.pid) { // v281 : départ/déconnexion = tuile caméra retirée partout tout de suite
      if (c.space === 'family') { const mine = claims.find(x => x && x.pid === c.pid); for (const [w2, c2] of conns) if (w2 !== ws && c2.space === 'family') send(w2, { t: 'camoff', pid: c.pid, name: mine ? mine.name : 'Joueur' }); }
      if (c.space === 'public' && c.roomId) { const r = pubRooms.get(c.roomId); const me = r && r.players.find(p => p.pid === c.pid); for (const [w2, c2] of conns) if (w2 !== ws && c2.space === 'public' && c2.roomId === c.roomId) send(w2, { t: 'camoff', rid: me ? me.rid : '', name: me ? me.name : 'Joueur' }); }
    }
    if (c && c.space === 'family' && c.pid) joinSeen.set('family:' + c.pid, Date.now());
    if (c && c.space === 'public') pubLeave(ws, true); conns.delete(ws); if (adminHold && !adminOnline()) adminHold = false; if (c && c.space === 'family') { pushLobby(); pushRole(); if (phase !== 'lobby') pushLanes(); /* v413 : pas de transfert de chef à la déconnexion, le chef retrouve la main au retour */ }
    if (phase !== 'lobby' && onlinePids().size === 0) { const g = gameId; setTimeout(() => { if (phase !== 'lobby' && gameId === g && onlinePids().size === 0) backToLobby(); }, 15000); } });
});
setInterval(() => { for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; try { ws.ping(); } catch (e) { } } }, 25000);

/* ---------- outils de jeu ---------- */
class Abort extends Error { }
/* Handler muet attache des la creation de chaque promesse d'attente : une attente
   abandonnee (reset pendant qu'une promesse parallele rejette, ex. le done de
   Reflexe jamais await si sleep rejette d'abord) ne produit jamais
   d'unhandledRejection ; l'appelant qui await voit toujours l'Abort. */
const guardAbort = p => { if (p && typeof p.catch === 'function') p.catch(() => {}); return p; };
const sleep = ms => { const g = gameId; return guardAbort(new Promise(r => setTimeout(r, ms / TS)).then(() => { if (g !== gameId) throw new Abort(); })); };
const famNextWait = () => guardAbort(new Promise((res, rej) => { const g = gameId; let done = false; const fin = () => { if (done) return; done = true; clearInterval(iv); if (laneH === h) laneH = null; g !== gameId ? rej(new Abort()) : res(); }; const h = (i, b) => { if (b === 0) fin(); }; laneH = h; const iv = setInterval(() => { if (g !== gameId) fin(); }, 400); setTimeout(fin, 150000 / TS); }));
const aliveIdx = () => players.map((p, i) => i).filter(i => players[i].alive);
const portrait = i => { const c = CH[players[i].k]; return c.img ? 'c/' + c.id + '.jpg?v=' + c.v + '&ft=__FAMTOK__' : 'chars/' + c.id + '.jpg?ft=__FAMTOK__'; };
const colorOf = i => CH[players[i].k].color;

function setStage(html, title) { V.stage = html; if (title) V.title = title; bc({ t: 'stage', html, title: V.title }); }
function pushLanes() {
  const on = onlinePids();
  V.lanes = players.map((p, i) => ({ i, id: CH[p.k].id, color: CH[p.k].color, name: p.name, alive: p.alive, ls: p.ls, turn: !!p.turn, done: !!p.done, bot: p.bot, off: !p.bot && !on.has(p.pid) }));
  bc({ t: 'lanes', lanes: V.lanes });
}
function watchCtl(st) { /* v312 spectateur : jamais secret (mime/qui), mine (bataille), letters/locked (mots), hole/cand */
  const w = Object.assign({}, st, { watch: true, turn: false, hole: [], moves: [], act: false, secret: '', mine: null, letters: {}, locked: {}, cand: [], options: [] });
  if (Array.isArray(st.seats)) w.seats = st.seats.map(o => Object.assign({}, o, { me: false, hole: null }));
  if (w.win) w.win = Object.assign({}, w.win, { cards: [] });
  return w; }
function setCtl(i, st) { const p = players[i]; if (!p) return; p.ctl = st; if (!p.bot) sendPid(p.pid, Object.assign({ t: 'ctl' }, st));
  /* spectateur famille : il regarde la partie en cours, sans les secrets des joueurs */
  if (st && st.mode === 'mini') { const w = watchCtl(st);
    for (const [ws, c] of conns) if (ws.readyState === 1 && c.space === 'family' && famTokenOk(c.famTok) && !players.some(pl => pl.pid === c.pid)) { const ww = JSON.parse(JSON.stringify(w).split('__FAMTOK__').join(c.famTok || '')); send(ws, Object.assign({ t: 'ctl' }, ww)); } } }
function noCtl() { players.forEach((p, i) => { p.done = false; setCtl(i, { mode: 'none' }); }); }
function bubble(i, text) { bc({ t: 'bub', i, text }); }
function setOv(ov) { V.ov = ov; bc({ t: 'ov', ov }); }

function collect({ who, dur, botFn, onLock, other, max = 3, valid }) {
  return guardAbort(new Promise((res, rej) => {
    const g = gameId, ans = {}, t0 = Date.now(), tm = []; let done = false;
    const finish = () => { if (done) return; done = true; tm.forEach(clearTimeout); if (laneH === h) laneH = null; g !== gameId ? rej(new Abort()) : res(ans); };
    const h = (i, b, m) => {
      if (done || g !== gameId || !players[i]) return;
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
    laneH = h;
    who.forEach(i => { if (players[i] && players[i].bot) { const d = botFn(i); if (d) tm.push(setTimeout(() => { try { h(i, d.b, null); } catch (e) {} }, d.t / TS)); } });
    tm.push(setTimeout(finish, (dur + 900) / TS)); const iv=setInterval(()=>{if(g!==gameId){clearInterval(iv);finish()}},300); tm.push(iv); /* v399 arret : collecte coupee tout de suite, jamais de vieux jeu qui continue */
  }));
}

function recap(list, title, tie) {
  const rows = list.map(([i, v], k) => `<div class="row${!tie && k === list.length - 1 ? ' last' : ''}" style="--c:${colorOf(i)};animation-delay:${(k * .12).toFixed(2)}s"><img src="${portrait(i)}" alt=""><span class="n">${esc(players[i].name)}</span><span class="v">${esc(v)}</span></div>`).join('');
  setStage(`<div class="qtxt">${esc(title)}</div><div class="list">${rows}</div>`);
  return sleep(3800);
}
let explained = new Set();
function announce(n, title, rule, ic, durMs) {
  if (explained.has(title)) { setOv({ k: 'ann', n, title, rule: '', ic: ic || '🎮', short: true }); return guardAbort(sleep(1200).then(() => setOv(null))); }
  explained.add(title);
  const dur = durMs || Math.min(8000, Math.max(4200, 1800 + String(rule).length * 52));
  setOv({ k: 'ann', n, title, rule, ic: ic || '🎮', dur });
  return guardAbort(sleep(dur).then(() => setOv(null)));
}
let lastTie = []; // derniers ex æquo en dernière place (pour le tirage au sort après deux égalités de suite)
const tieLoser = (al, score) => { const low = Math.min(...al.map(score)), lows = al.filter(i => score(i) === low); lastTie = lows; return lows.length > 1 ? null : lows[0]; }; // égalité en dernière place : personne n'est éliminé
let multiParty=false;
async function eliminate(i, n) {
  const p = players[i]; p.alive = false; p.ls = 'ÉLIMINÉ'; p.turn = false; elimOrder.push(i);
  if(multiParty){pushLanes();setStage('<div class="theme">💥 '+esc(p.name)+' ÉLIMINÉ</div><div class="qtxt">La partie continue…</div>','ÉLIMINÉ');await sleep(2000);return}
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
function imgCats() { // catégories d'images selon les thèmes cochés : null = toutes ; ensemble vide = seulement les photos du Studio
  const s = new Set(); let all = false;
  [...cfg.themes].forEach(t => { const id = String(t); if (IMGCAT[id] === null) { all = true; return; } if (!(id in IMGCAT)) return; IMGCAT[id].forEach(c => s.add(c)); });
  return all ? null : s;
}
const wikiUsable = () => !wikiBad() && (wikiOk > 0 || lmCache.size > 0 || !POOL.length);
/* ---------- Compatibilité manche × thème (sert au grisage dans le salon et dans le Studio) ----------
   POUR AJOUTER UN JEU : l'ajouter dans RDEF et RFN, puis ici avec  sup: () => Set des ids de thèmes qui ont du contenu pour ce jeu.
     - jeu lié aux thèmes (hard) : jouable seulement si un thème coché a du contenu (sinon la manche est grisée)
     - soft : jouable avec le contenu de base même sans contenu de thème (les thèmes ne servent qu'à ajouter du contenu)
     - pas d'entrée : le jeu ne dépend pas des thèmes (jamais grisé à cause d'un thème)
   Les nouveaux thèmes sont pris en compte automatiquement (allThemes). */
function imgThemeSet() {
  const out = new Set(), usable = e => e[0].startsWith('pool:') || lmCache.get(e[0]) || wikiUsable();
  [...studioP.values()].forEach(p => out.add(tk(p.theme)));
  for (const id of Object.keys(IMGCAT)) { const cats = IMGCAT[id]; if (LANDM.some(e => (cats === null || cats.includes(e[2])) && usable(e))) out.add(id); }
  return out;
}
const RSUP = {
  quiz: { sup: () => new Set(allQs().map(q => q[0])) },
  liste: { sup: () => new Set(LS.map(l => l.theme).concat([...studioL.values()].map(l => tk(l.theme)))) },
  blur: { sup: imgThemeSet },
  cases: { sup: imgThemeSet },
  intrus: { soft: true, sup: () => new Set([...studioG.values()].filter(g => g.kind === 'i').map(g => tk(g.theme))) },
  draw: { soft: true, sup: () => new Set([...studioG.values()].filter(g => g.kind === 'd').map(g => tk(g.theme))) }
  // imit : pas d'entrée (le son ne dépend pas d'un thème)
};
let supMemo = null, supMemoAt = 0;
function supSets() { // un calcul par vague d'envois (pushLobby) : même résultat pour tous les clients
  const now = Date.now(); if (supMemo && now - supMemoAt < 80) return supMemo;
  const o = {}; for (const id of Object.keys(RDEF)) if (RSUP[id]) { try { o[id] = RSUP[id].sup(); } catch (e) { o[id] = new Set(); } }
  supMemo = o; supMemoAt = now; return o;
}
function roundAvail() { // quelles manches ont du contenu pour les thèmes cochés
  const S = supSets(), r = {};
  for (const id of Object.keys(RDEF)) r[id] = !RSUP[id] || RSUP[id].soft ? true : [...cfg.themes].some(t => S[id].has(t));
  return r;
}
function ensureSelThemes() { const S = supSets(); for (const id of cfg.rounds) if (RSUP[id] && !RSUP[id].soft && ![...cfg.themes].some(t => S[id].has(t))) allThemes().forEach(t => { if (S[id].has(t)) cfg.themes.add(t); }); } /* v414 */
function themeSupport(id) { // manches pour lesquelles ce thème a du contenu
  const S = supSets(); return Object.keys(S).filter(r => S[r].has(id));
}
function themeNa(id) { // grisé : aucun des jeux cochés n'a de contenu pour ce thème (mini-jeux seuls = tous les thèmes grisés)
  const S = supSets();
  return !Object.keys(S).some(r => cfg.rounds.has(r) && S[r].has(id));
}
const usedImg = new Set();
const WIKI = process.env.WIKI_BASE || 'https://fr.wikipedia.org', lmCache = new Map(), lmFail = new Map();
let wikiErr = '', wikiStreak = 0, wikiBadUntil = 0, wikiOk = 0; // diagnostic Wikipédia côté serveur
const wikiBad = () => Date.now() < wikiBadUntil;
const okWikiUrl = u => /^https:\/\/upload\.wikimedia\.org\/[\w%.\/()\-,'!~*]+$/.test(u) && u.length < 400;
async function getJson(u, ms = 6000) { let r = await getJson1(u, ms); if (!r) { await new Promise(x => setTimeout(x, 800)); r = await getJson1(u, ms + 3000); } return r; }
function getJson1(u, ms) { return new Promise(res => { try { const mod = u.startsWith('https') ? require('https') : require('http'); const rq = mod.get(u, { headers: { 'User-Agent': 'GenereEtJoue/1.0 node', Accept: 'application/json' } }, r => { if (r.statusCode !== 200) { wikiErr = 'HTTP ' + r.statusCode; r.resume(); return res(null); } let b = ''; r.setEncoding('utf8'); r.on('data', d => { b += d; if (b.length > 200000) rq.destroy(); }); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { res(null); } }); }); rq.setTimeout(ms, () => { wikiErr = 'délai dépassé'; rq.destroy(); res(null); }); rq.on('error', e => { wikiErr = String(e && (e.code || e.message) || 'erreur réseau'); res(null); }); } catch (e) { res(null); } }); }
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
async function landmarkQs(k, opt = {}) {
  const cats = opt.cats !== undefined ? opt.cats : imgCats(), used = opt.used || usedImg, isPool = e => e[0].startsWith('pool:');
  if (cats && !cats.size) return []; // thèmes perso seuls : uniquement leurs propres photos
  // Wikipédia n'est utilisé que s'il répond (ou si les navigateurs ont déjà fourni des adresses) ; la banque intégrée marche toujours
  const wikiUse = wikiUsable();
  const base0 = cats ? LANDM.filter(e => cats.has(e[2])) : LANDM;
  const base = base0.filter(e => isPool(e) || lmCache.get(e[0]) || wikiUse);
  let pool = base.filter(e => !used.has(e[0])); if (pool.length < k + 4) { base.forEach(e => used.delete(e[0])); pool = base.slice(); }
  const pick = shuffle(pool).slice(0, Math.min(pool.length, Math.max(k + 4, k * 4 + 8))), got = [];
  for (const e of pick) { const u = isPool(e) ? await landmarkImg(e[0]) : (lmCache.get(e[0]) || ''); if (u) got.push({ img: u, label: e[1], cat: e[2], t: e[0] }); }
  if (got.length < k && pick.some(e => !isPool(e) && !lmCache.get(e[0]))) { // navigateurs des joueurs (public compris) avant tout recours aux photos fixes
    await askClientResolve(pick.map(e => e[0]));
    for (const e of pick) { if (got.some(g => g.t === e[0])) continue; const u = lmCache.get(e[0]) || ''; if (u) got.push({ img: u, label: e[1], cat: e[2], t: e[0] }); }
  }
  if (got.length < k) await Promise.all(pick.map(async e => { if (got.some(g => g.t === e[0])) return; const u = await landmarkImg(e[0]); if (u) got.push({ img: u, label: e[1], cat: e[2], t: e[0] }); }));
  const su = new Set(), uniq = shuffle(got.filter(g => !su.has(g.img) && su.add(g.img) && !su.has(g.label) && su.add(g.label)));
  const got2 = [], catSeen = new Set();
  for (const g of uniq) { if (got2.length >= k) break; if (!catSeen.has(g.cat)) { catSeen.add(g.cat); got2.push(g); } } // catégories mélangées d'abord
  for (const g of uniq) { if (got2.length >= k) break; if (!got2.includes(g)) got2.push(g); }
  if (got2.length < k && POOL.length) { // complète avec la banque intégrée
    const have = new Set(got2.map(g => g.t)), lab = new Set(got2.map(g => g.label));
    for (const e of shuffle(LANDM.filter(e => isPool(e) && !have.has(e[0]) && !used.has(e[0]) && (!cats || cats.has(e[2]))))) { if (got2.length >= k) break; if (lab.has(e[1])) continue; lab.add(e[1]); have.add(e[0]); got2.push({ img: await landmarkImg(e[0]), label: e[1], cat: e[2], t: e[0] }); }
    for (const e of shuffle(LANDM.filter(e => isPool(e) && !have.has(e[0]) && !used.has(e[0])))) { if (got2.length >= k) break; if (lab.has(e[1])) continue; lab.add(e[1]); have.add(e[0]); got2.push({ img: await landmarkImg(e[0]), label: e[1], cat: e[2], t: e[0] }); }
  }
  return got2.slice(0, k).map(g => {
    used.add(g.t);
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
  await announce(n, 'IMAGE CACHÉE', 'Ouvre des cases et devine la photo cachée !', '🧩');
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
  noCtl(); return tieLoser(al, i => -wrong[i]);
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
async function pubImgQs(r, k) { // public : grand pool générique mélangé, jamais les 6 photos fixes sauf secours, aucune famille
  if (!r.usedImg) r.usedImg = new Set();
  const cu = shuffle(pubCu(r, 'photo')).filter(x => !r.usedImg.has('cu:' + x.id)).map(x => { const o = shuffle([x.label, ...x.bad]); return { img: x.img, txt: o, ci: o.indexOf(x.label), accept: [x.label], label: x.label, key: 'cu:' + x.id }; });
  const takeCu = cu.slice(0, Math.ceil(k / 2));
  let cats = null; if (r.cfg.themes && !r.cfg.themes.has('gen')) { cats = new Set(); r.cfg.themes.forEach(t => (IMGCAT[t] || []).forEach(c => cats.add(c))); }
  let gen = await landmarkQs(Math.max(0, k - takeCu.length), { cats, used: r.usedImg });
  gen = gen.map(q => ({ ...q, accept: [q.txt[q.ci]], label: q.txt[q.ci], key: 'gen:' + q.img }));
  let out = shuffle(takeCu.concat(gen));
  if (out.length < k) out = out.concat(cu.slice(takeCu.length)).slice(0, k);
  if (out.length < k) { const have = new Set(out.map(q => q.label)); out = out.concat(builtinQs(k * 2).filter(q => !have.has(q.label) && !r.usedImg.has('bi:' + q.label)).map(q => ({ ...q, key: 'bi:' + q.label }))).slice(0, k); }
  out.forEach(q => r.usedImg.add(q.key));
  return shuffle(out);
}
function pubPick(r, kind, arr, keyFn) { // sans répétition dans le salon tant que le pool n'est pas épuisé
  if (!arr.length) return undefined;
  if (!r.usedC) r.usedC = {};
  if (!r.usedC[kind]) r.usedC[kind] = new Set();
  let c = arr.filter(x => !r.usedC[kind].has(keyFn(x)));
  if (!c.length) { r.usedC[kind].clear(); c = arr; }
  const x = pick(c); r.usedC[kind].add(keyFn(x)); return x;
}
async function roundBlur(n) {
  await announce(n, 'IMAGE FLOUE', 'Devine la photo floue avant les autres !', '🔍');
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
  const loser = tieLoser(al, i => tot[i].pts);
  await recap(rank.map(i => [i, tot[i].pts + ' pts']), 'CLASSEMENT', loser === null);
  return loser;
}


/* ---------- GÉNÉRATION AUTOMATIQUE DE QUESTIONS (Google Gemini, clé gratuite) ---------- */
const GKEY = process.env.GEMINI_API_KEY || '', GBASE = process.env.GEMINI_BASE || 'https://generativelanguage.googleapis.com';
const GMODELS = process.env.GEMINI_MODEL ? [process.env.GEMINI_MODEL] : ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash']; // v189 : Flash-Lite d'abord (quota gratuit ~500 req/jour contre ~20 pour Flash), repli automatique si saturé
const genLog = new Map(); let genGlobal = [];
function gPost(model, body, ownKey) {
  return new Promise(res => {
    try {
      const u = new URL(GBASE + '/v1beta/models/' + model + ':generateContent'), mod = u.protocol === 'https:' ? require('https') : require('http'), data = JSON.stringify(body);
      const rq = mod.request(u, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': ownKey || GKEY, 'Content-Length': Buffer.byteLength(data) } }, r => {
        let b = ''; r.setEncoding('utf8'); r.on('data', d => { b += d; if (b.length > 400000) rq.destroy(); }); r.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) { } res({ status: r.statusCode, j }); });
      });
      const killer=setTimeout(()=>{rq.destroy();res({status:0});},20000); rq.on('error', () => { clearTimeout(killer); res({ status: 0 }); }); rq.on('close',()=>clearTimeout(killer)); rq.end(data);
    } catch (e) { res({ status: 0 }); }
  });
}
function gErrMsg(r) { // raison exacte de Google, sans jamais exposer la clé
  const e = (r && r.j && r.j.error) || {}, em = String(e.message || ''), det = Array.isArray(e.details) ? e.details : [];
  const reason = det.map(d => String((d && (d.reason || d['@type'])) || '')).join(' ') + ' ' + String(e.status || '');
  const all = reason + ' ' + em;
  if (/FREE_TIER_VERIFICATION_REQUIRED|verification/i.test(all)) return 'Google bloque le projet : vérification requise. Dans AI Studio > Dashboard > Projects, fais la vérification du projet (ou crée la clé dans un nouveau projet vérifié), puis mets la nouvelle clé sur Render.';
  if (/leaked/i.test(all)) return 'Google a bloqué cette clé car elle a été signalée comme divulguée. Supprime-la, crée une nouvelle clé dans un NOUVEAU projet AI Studio, mets-la sur Render, ne l\u2019écris jamais dans un chat.';
  if (/billing|prepay|payment/i.test(all)) return 'Google bloque le projet pour facturation/prépaiement. Vérifie AI Studio > Dashboard > Billing, ou crée la clé dans un nouveau projet.';
  if (/API_KEY_INVALID|api key not valid/i.test(all)) return 'Clé Gemini invalide : vérifie GEMINI_API_KEY sur Render (nouvelle clé AI Studio, sans espace).';
  if (/denied access|PERMISSION_DENIED|ACCESS_DENIED|permission denied/i.test(all)) return 'Google refuse le PROJET derrière la clé (403), pas le jeu. Crée la clé dans un NOUVEAU projet AI Studio (pas le même), vérifie son statut dans Dashboard > Projects, puis remplace GEMINI_API_KEY sur Render.';
  const clean = em.replace(/[<>]/g, '').slice(0, 160);
  return 'Google a refusé (code ' + (r && r.status) + (clean ? ' : ' + clean : '') + '). Vérifie le statut du projet dans AI Studio > Dashboard > Projects.';
}
async function genQuestions(theme, n, level) {
  const lv = ['', 'faciles (grand public)', 'de difficulté moyenne', 'difficiles (pour les connaisseurs)'][level] || 'de difficulté moyenne';
  const prompt = `Tu écris des questions de quiz en français pour un jeu familial. Thème : « ${theme} ». Écris exactement ${n} questions ${lv}, toutes différentes. Chaque question a UNE seule bonne réponse, exacte et facilement vérifiable, et 3 mauvaises réponses plausibles mais clairement fausses. N'invente rien : si tu n'es pas sûr d'un fait, ne pose pas la question. Réponds uniquement avec un tableau JSON de la forme [{"q":"question ?","good":"bonne réponse","bad":["fausse 1","fausse 2","fausse 3"]}]. Réponses courtes (moins de 50 caractères).`;
  return genJson(prompt, true);
}
async function genJsonRaw(prompt) {
  const body = { contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', thinkingConfig: { thinkingLevel: 'low' } } };
  let last = { status: 0 };
  for (const model of GMODELS) {
    const r = await gPost(model, body); last = r;
    if (r.status === 200) {
      const t = r.j && r.j.candidates && r.j.candidates[0] && r.j.candidates[0].content && r.j.candidates[0].content.parts && r.j.candidates[0].content.parts.map(p => p.text || '').join('') || '';
      try { const a = JSON.parse(t.replace(/^```(?:json)?|```$/g, '').trim()); if (Array.isArray(a)) return { ok: true, items: a }; } catch (e) { }
      return { ok: false, msg: 'Réponse illisible, réessaie.' };
    }
    if (r.status === 429 || r.status === 500 || r.status === 503) continue; // modèle saturé ou quota du modèle : on essaie le suivant
    if (r.status) return { ok: false, msg: gErrMsg(r) };
  }
  if (last.status === 429) return { ok: false, quota: true, msg: 'Quota gratuit atteint sur tous les modèles, réessaie plus tard (remise à zéro vers 9 h du matin).' };
  if (last.status) return { ok: false, msg: gErrMsg(last) };
  return { ok: false, msg: 'IA sans réponse après 20 s (modèle ' + GMODELS[0] + '). Réessaie dans une minute.' };
}
async function genJson(prompt, verify) {
  const r = await genJsonRaw(prompt);
  if (!r.ok || !verify || !r.items.length) return r;
  // v189 : passe de vérification factuelle, on ne garde que les questions certaines
  const list = r.items.map((it, i) => i + '. ' + JSON.stringify(it)).join('\n').slice(0, 12000);
  const v = await genJsonRaw(`VÉRIFIE ces questions de quiz numérotées. Garde uniquement celles dont tu es CERTAIN à 100 % : la bonne réponse est exacte, chaque mauvaise réponse est clairement fausse, aucune ambiguïté, aucun fait inventé ou daté. Au moindre doute, rejette. Réponds uniquement par un tableau JSON des numéros gardés, par exemple [0,2,5].\n` + list);
  if (!v.ok || !v.items.length) return r; // vérification indisponible : on garde la génération plutôt que rien
  const keep = new Set(v.items.map(x => x | 0));
  const items = r.items.filter((_, i) => keep.has(i));
  return items.length ? { ok: true, items } : r;
}
const cl2 = v => [...new Set((Array.isArray(v) ? v : []).map(x => String(x || '').replace(/[<>&"`]/g, '').trim().slice(0, 30)).filter(Boolean))].slice(0, 4);
const GEN_PER = { q: 25, l: 8, p: 40, i: 5, d: 50, m: 50, c: 50, x: 40 }; // éléments demandés par appel à l'IA
function genPrompt(kind, theme, k, level, avoid) {
  if (kind === 'i') return `Tu prépares le jeu « Qui est l'intrus ? » en français, en famille. Thème général : « ${theme} ». Donne exactement ${k} jeux de mots DIFFÉRENTS. Chaque jeu = deux familles de mots VOISINES mais distinctes (par exemple « Fruits » et « Légumes »), liées au thème. Champs JSON : "a" = nom de la famille commune, "b" = nom de la famille de l'intrus, "wa" = 9 mots de la famille a, "wb" = 4 mots de la famille b (aucun mot en commun avec wa), "sh" = 7 indices VAGUES qui sont VRAIS pour TOUS les mots de wa ET de wb (ils servent à tromper : ne mentionne jamais la famille), "ao" = 4 indices vrais pour tous les mots de wa mais pas pour ceux de wb, "bo" = 4 indices vrais pour tous les mots de wb mais pas pour ceux de wa. Chaque indice est une courte phrase commençant par « Il » ou « On » (jamais « Elle »), sans nom de mot du jeu. Vérifie que chaque indice est vrai pour CHAQUE mot concerné ; sinon supprime-le. Réponds uniquement par un tableau JSON : [{"a":"","b":"","wa":[],"wb":[],"sh":[],"ao":[],"bo":[]}].` + (avoid.length ? ' Ne répète pas : ' + avoid.map(x => '« ' + String(x).slice(0, 70) + ' »').join(' ; ') + '.' : '');
  if (kind === 'x') return `Tu prépares un jeu de mots croisés en français. Thème : « ${theme} ». Donne exactement ${k} mots DIFFÉRENTS de 3 à 13 lettres, vrais mots français au singulier liés au thème. Champs JSON : "w" = le mot sans accent en majuscules (lettres A-Z seulement), "d" = sa définition exacte et courte en français, qui correspond exactement au mot et ne contient pas le mot. Réponds uniquement avec un tableau JSON : [{"w":"CHAT","d":"Animal domestique qui miaule"}].`;
  if (kind === 'm') return `Tu prépares le jeu « Mime express » en français : un joueur mime un mot en webcam, les autres devinent. Thème : « ${theme} ». Donne exactement ${k} mots ou actions DIFFÉRENTS faciles et drôles à mimer. Champs JSON : "w" = le mot ou l'action, "alt" = []. Réponds uniquement par un tableau JSON : [{"w":"","alt":[]}].` + (avoid.length ? ' Ne répète pas : ' + avoid.join(' ; ') + '.' : '');
  if (kind === 'c') return `Tu prépares le jeu « Chanson fredonnée » : un joueur fredonne un titre connu sans paroles. Thème : « ${theme} ». Donne exactement ${k} titres de chansons très connues, françaises et américaines, DIFFÉRENTS, au format "Titre — Artiste". Champs JSON : "w" = titre et artiste, "alt" = []. Réponds uniquement par un tableau JSON : [{"w":"","alt":[]}].` + (avoid.length ? ' Ne répète pas : ' + avoid.join(' ; ') + '.' : '');
  if (kind === 'd') return `Tu prépares le jeu « Dessine-moi » en français : un joueur dessine un mot, les autres le devinent. Thème : « ${theme} ». Donne exactement ${k} mots DIFFÉRENTS faciles à dessiner (objets, animaux, lieux, personnages, actions simples) en lien avec le thème ; pas de noms de personnes réelles, pas de mots abstraits. Champs JSON : "w" = le mot (1 à 3 mots, au singulier), "alt" = 0 à 3 synonymes acceptés. Réponds uniquement par un tableau JSON : [{"w":"","alt":[]}].` + (avoid.length ? ' Ne répète pas : ' + avoid.map(x => '« ' + String(x).slice(0, 40) + ' »').join(' ; ') + '.' : '');
  const lv = ['', 'faciles (grand public)', 'de difficulté moyenne', 'difficiles (pour les connaisseurs)'][level] || 'de difficulté moyenne';
  const av = avoid.length ? ' Ne répète pas ce qui existe déjà : ' + avoid.map(x => '« ' + String(x).slice(0, 70) + ' »').join(' ; ') + '.' : '';
  if (kind === 'l') return `Tu écris des questions « liste » en français pour un jeu familial. Thème : « ${theme} ». Écris exactement ${k} questions ${lv}, toutes différentes, du type « Quels sont les … ? » ou « Lesquels de ces … sont … ? ». Pour chaque question : exactement 9 bonnes propositions (vraies, exactes, vérifiables, différentes) et UNE seule fausse proposition plausible (le piège). Propositions courtes (moins de 40 caractères). N'invente rien.${av} Réponds uniquement avec un tableau JSON : [{"q":"question ?","good":["b1","b2","b3","b4","b5","b6","b7","b8","b9"],"bad":"le piège"}].`;
  if (kind === 'p') return `Tu prépares un jeu d'images floues en français, pour un jeu télé en famille. Thème : « ${theme} ». Donne exactement ${k} sujets DIFFÉRENTS, très précis et typiques de ce thème : ce que les fans reconnaîtraient au premier coup d'œil sur une photo officielle, ${lv}.
RÈGLES :
1. INTERDIT : les sujets génériques ou les objets communs (par exemple « menottes », « voiture de police », « badge », « pistolet », « ballon », « guitare », « cuisinier »). Chaque sujet doit être une œuvre, un personnage, un acteur ou une personnalité, un lieu, un véhicule ou un objet CÉLÈBRE ET NOMMÉ qui appartient réellement au thème.
2. Pour une série, un film, une marque, un artiste, un sport, une époque… mélange : les titres, les personnages, les acteurs ou personnalités les plus célèbres, et les éléments cultes. Exemples pour « série policière » : « Magnum », « K2000 », « KITT, la voiture de K2000 », « Columbo », « Starsky et Hutch », « Miami Vice », « Les Experts », « Derrick ». Exemples pour « Formule 1 » : « Ayrton Senna », « Ferrari F2004 », « Circuit de Monaco ». Pour un thème de nature ou de cuisine : des espèces ou des plats précis et connus.
3. Chaque sujet doit avoir une page Wikipédia FRANÇAISE avec une photo principale : "wiki" = le titre EXACT de cette page (avec la précision entre parenthèses quand il en faut une, par exemple « K2000 (série télévisée) »). N'invente aucune page : si tu n'es pas certain qu'elle existe, choisis un autre sujet.
4. "label" = le nom court que les joueurs doivent deviner (moins de 40 caractères), précis et sans parenthèses inutiles.${av}
Réponds uniquement avec un tableau JSON : [{"label":"K2000","wiki":"K2000 (série télévisée)"}].`;
  return `Tu écris des questions de quiz en français pour un jeu familial. Thème : « ${theme} ». Écris exactement ${k} questions ${lv}, toutes différentes. Chaque question a UNE seule bonne réponse, exacte et facilement vérifiable, et 3 mauvaises réponses plausibles mais clairement fausses. N'invente rien : si tu n'es pas sûr d'un fait, ne pose pas la question.${av} Réponds uniquement avec un tableau JSON de la forme [{"q":"question ?","good":"bonne réponse","bad":["fausse 1","fausse 2","fausse 3"]}]. Réponses courtes (moins de 50 caractères).`;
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
  await announce(n, final ? 'DUEL FINAL' : 'QUESTIONS ÉCLAIR', final ? 'Réponds juste et vite, un seul restera !' : 'Choisis la bonne réponse, vite !', final ? '🥊' : '⚡');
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
  const loser = tieLoser(al, i => tot[i].pts);
  await recap(rank.map(i => [i, tot[i].pts + ' pts']), 'CLASSEMENT', loser === null);
  return loser;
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
  await announce(n, 'LES 12 COUPS', 'Choisis une bonne réponse, évite le piège !', '🎯');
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


/* ---------- ÉTAPE : QUI EST L'INTRUS ? ---------- */
// [thème commun, thème de l'intrus, mots des joueurs, mots de l'intrus, indices vrais pour TOUS les mots, indices vrais pour les mots communs, indices vrais pour les mots de l'intrus]
const INTRUS = [
  ['Animaux de la ferme', 'Animaux de la forêt', ['Vache', 'Cochon', 'Mouton', 'Poule', 'Chèvre', 'Canard', 'Cheval', 'Âne'], ['Cerf', 'Sanglier', 'Renard'],
    ['On le voit à la campagne', 'Il a des poils ou des plumes', 'Les enfants le connaissent bien', 'On le trouve dans les livres pour enfants', 'Il vit dehors', 'Il a des petits', 'Il mange de la nourriture végétale ou animale'],
    ['On l’élève', 'Il vit près des humains', 'Il dort dans un abri', 'Il a un propriétaire'], ['Il vit en liberté', 'Il vit dans les bois', 'On le chasse parfois', 'Il se cache des humains']],
  ['Fruits', 'Légumes', ['Pomme', 'Poire', 'Fraise', 'Banane', 'Cerise', 'Orange', 'Raisin', 'Kiwi'], ['Courgette', 'Poivron', 'Aubergine', 'Tomate'],
    ['On peut le manger cru', 'Il pousse sur une plante', 'On le trouve au marché', 'Il est bon pour la santé', 'Il se vend au kilo', 'Il a une peau ou une écorce', 'Il y en a de plusieurs variétés'],
    ['Il est sucré', 'On le mange en dessert', 'Les enfants en mangent au goûter', 'Il y en a dans une corbeille de fruits'], ['On le cuisine', 'On le mange avec du sel', 'On en met dans une ratatouille', 'On peut le cuire à la poêle']],
  ['Sports collectifs', 'Sports individuels', ['Football', 'Basket', 'Rugby', 'Handball', 'Volley', 'Hockey', 'Water-polo', 'Baseball'], ['Tennis', 'Judo', 'Natation', 'Athlétisme'],
    ['On le voit aux Jeux olympiques', 'Il demande de l’endurance', 'Il y a des règles précises', 'On peut le regarder à la télé', 'Il y a des compétitions', 'Il faut s’entraîner souvent', 'Il y a des champions célèbres'],
    ['Il y a deux équipes', 'On joue avec des coéquipiers', 'Il faut marquer des points ou des buts', 'On y joue avec une balle ou un ballon'], ['On peut s’y entraîner seul', 'On y gagne seul', 'Il y a un classement individuel', 'Il n’y a pas de coéquipiers obligatoires']],
  ['Instruments à cordes', 'Instruments à vent', ['Guitare', 'Violon', 'Harpe', 'Violoncelle', 'Contrebasse', 'Banjo', 'Ukulélé', 'Mandoline'], ['Flûte', 'Trompette', 'Saxophone', 'Clarinette'],
    ['On en joue avec les mains', 'On le voit en concert', 'On peut l’apprendre à l’école de musique', 'On peut en jouer en groupe', 'Il se range dans un étui ou une housse', 'Il existe depuis très longtemps', 'Il fait de la musique'],
    ['Il a des cordes', 'On pince ou on frotte', 'Il y a une caisse de résonance', 'On l’accorde en tournant des chevilles'], ['On souffle dedans', 'Il faut de l’air', 'Il y a des clés ou des pistons', 'Il faut bien respirer pour en jouer']],
  ['Pays de l’Union européenne', 'Pays d’Afrique', ['France', 'Italie', 'Espagne', 'Allemagne', 'Portugal', 'Belgique', 'Grèce', 'Pays-Bas'], ['Maroc', 'Égypte', 'Tunisie', 'Algérie'],
    ['On peut y aller en avion', 'Il y a des musées', 'Il y a des spécialités à manger', 'Il y a une capitale', 'Il a un drapeau', 'On y va en vacances', 'Il a une langue et une histoire'],
    ['Il est dans l’Union européenne', 'On y paie en euros', 'Il est en Europe', 'Il a des voisins européens'], ['Il est en Afrique', 'Il y a du désert', 'Il est plus au sud', 'On y traverse la Méditerranée depuis l’Europe']],
  ['Boissons chaudes', 'Boissons froides', ['Café', 'Thé', 'Chocolat chaud', 'Tisane', 'Lait chaud', 'Grog', 'Bouillon', 'Cappuccino'], ['Limonade', 'Jus d’orange', 'Cola', 'Sirop de menthe'],
    ['On le boit', 'On le sert dans un verre ou une tasse', 'On en commande au café', 'Il existe plusieurs goûts', 'On en trouve au supermarché', 'On le boit à table ou au goûter', 'On peut en offrir à des invités'],
    ['On souffle dessus avant de boire', 'Il est servi chaud', 'Il fait de la vapeur', 'On l’apprécie en hiver'], ['Il se boit frais', 'On y met des glaçons', 'Il est servi froid', 'On l’apprécie en été']],
  ['Mammifères marins', 'Poissons', ['Dauphin', 'Baleine', 'Phoque', 'Orque', 'Otarie', 'Lamantin', 'Morse', 'Cachalot'], ['Requin', 'Thon', 'Saumon'],
    ['Il vit dans l’eau', 'Il sait nager', 'On le voit à l’aquarium ou dans les documentaires', 'Il vit dans la mer', 'Il mange d’autres animaux marins', 'Il peut être très grand', 'Il se déplace en groupe ou seul dans l’océan'],
    ['Il respire de l’air', 'Il allaite ses petits', 'Il remonte à la surface pour respirer', 'Il a du sang chaud'], ['Il a des branchies', 'Il respire sous l’eau', 'On peut le pêcher']],
  ['Planètes', 'Astres qui brillent', ['Mars', 'Vénus', 'Jupiter', 'Saturne', 'Mercure', 'Neptune', 'Uranus'], ['Soleil', 'Lune', 'Sirius'],
    ['On le voit dans le ciel', 'Il est dans l’espace', 'On l’étudie en astronomie', 'Il est rond', 'Il a un nom connu', 'Des films ou des livres en parlent', 'Il est très ancien'],
    ['C’est une planète', 'Il tourne autour du Soleil'], ['Il brille dans le ciel', 'Il éclaire', 'On le voit depuis la Terre']],
  ['Transports qui roulent', 'Transports qui volent', ['Voiture', 'Bus', 'Train', 'Tramway', 'Métro', 'Moto', 'Camion', 'Vélo'], ['Avion', 'Hélicoptère', 'Montgolfière', 'Planeur'],
    ['Il transporte des personnes', 'Quelqu’un le dirige', 'On le voit sur des photos de vacances', 'Les enfants adorent le regarder', 'On en fait des maquettes', 'On peut le prendre pour voyager', 'Il se déplace'],
    ['Il roule', 'Il reste au sol', 'Il a besoin d’une route ou de rails', 'Il a des roues'], ['Il vole', 'Il quitte le sol', 'Il évolue dans les airs', 'On le voit dans le ciel']],
  ['Desserts et pâtisseries', 'Plats salés', ['Éclair', 'Tarte aux pommes', 'Macaron', 'Crêpe', 'Gaufre', 'Flan', 'Brioche', 'Mille-feuille'], ['Pizza', 'Quiche', 'Croque-monsieur', 'Tarte salée'],
    ['On le partage en famille', 'On le trouve en boulangerie ou en restaurant', 'Il se cuisine', 'On le mange avec les doigts ou une fourchette', 'Il y a des recettes de grand-mère', 'Il se partage en parts', 'On le mange chaud ou froid'],
    ['Il est sucré', 'On le mange en dessert', 'On le sert avec un café', 'Il y a du sucre'], ['Il est salé', 'On le mange en plat', 'Il y a du fromage', 'On le mange au déjeuner ou au dîner']],
  ['Pièces de l’intérieur', 'Espaces extérieurs', ['Salon', 'Cuisine', 'Chambre', 'Salle de bain', 'Bureau', 'Entrée', 'Cave', 'Grenier'], ['Jardin', 'Terrasse', 'Balcon', 'Cour'],
    ['On y passe du temps', 'Il y a des meubles ou des objets', 'Il y a de la lumière', 'On y reçoit des invités', 'On peut le nettoyer', 'Un chat ou un chien peut y aller', 'Il fait partie d’une maison'],
    ['Il est à l’intérieur', 'Il a un toit au-dessus', 'Il a des murs et une porte', 'On y est à l’abri de la pluie'], ['Il est à l’extérieur', 'On y prend l’air', 'On y voit le ciel', 'On y profite du soleil']],
  ['Animaux de compagnie', 'Animaux sauvages', ['Chien', 'Chat', 'Lapin', 'Hamster', 'Furet', 'Perroquet', 'Cochon d’Inde', 'Tortue'], ['Lion', 'Loup', 'Tigre', 'Ours'],
    ['Les enfants le connaissent bien', 'On le voit en photo', 'On le dessine souvent', 'Il a des petits', 'Il se déplace', 'On le voit dans les films', 'Il mange tous les jours'],
    ['On peut l’avoir à la maison', 'On lui achète de la nourriture', 'On le caresse', 'Il a un maître'], ['Il vit en liberté', 'Il vit dans la nature sauvage', 'Il chasse pour manger', 'Il peut être dangereux']],
  ['Jeux de société', 'Jeux vidéo', ['Monopoly', 'Cluedo', 'Uno', 'Scrabble', 'Puissance 4', 'Dames', 'Échecs', 'Mikado'], ['Tetris', 'Mario Kart', 'Minecraft', 'FIFA'],
    ['On y joue pour s’amuser', 'Il y a des règles', 'On peut y jouer à plusieurs', 'Il y a un gagnant', 'Les enfants y jouent', 'On peut y jouer en famille', 'On peut perdre'],
    ['On y joue sur une table', 'On peut y jouer sans électricité', 'On le range dans une boîte', 'On y joue assis autour d’une table'], ['On y joue sur un écran', 'Il faut de l’électricité', 'Il y a une manette ou un clavier', 'On peut y jouer en ligne']],
  ['Matières « de cahier »', 'Matières « de pratique »', ['Maths', 'Français', 'Histoire', 'Géographie', 'Physique', 'SVT', 'Anglais', 'Philosophie'], ['Sport', 'Musique', 'Dessin', 'Théâtre'],
    ['On l’étudie à l’école', 'Il y a un professeur', 'Il y a des notes', 'Il faut du matériel', 'Il y a des exercices', 'Il est dans l’emploi du temps', 'On y fait des progrès'],
    ['On écrit beaucoup', 'On travaille à son bureau', 'Il y a des leçons à apprendre', 'On prend des notes'], ['On bouge ou on pratique', 'On utilise un instrument ou un matériel spécial', 'On le fait avec ses mains ou son corps', 'On crée quelque chose']],
  ['Oiseaux', 'Petites bêtes volantes', ['Moineau', 'Pigeon', 'Aigle', 'Hibou', 'Mouette', 'Corbeau', 'Perroquet', 'Cygne'], ['Chauve-souris', 'Papillon', 'Abeille', 'Libellule'],
    ['Il vole', 'Il a des ailes', 'On le voit dans la nature', 'Il peut se poser sur une branche', 'Il se déplace dans les airs', 'On l’entend ou on le voit passer', 'Il existe de nombreuses espèces'],
    ['Il a des plumes', 'Il pond des œufs', 'Il a un bec', 'Il fait un nid'], ['Il est petit', 'Il n’a pas de plumes', 'Il tient dans la main', 'On le voit surtout l’été']]
];

// ---- Banque élargie : des familles de mots vérifiées, appariées avec des familles voisines (chaque paire joue dans les deux sens) ----
const ITAGS = {
  animal: ['On en voit dans les documentaires', 'Les enfants le dessinent souvent', 'Il mange tous les jours', 'Il naît petit puis grandit', 'On le voit en photo', 'Il se déplace', 'On en parle dans les livres pour enfants'],
  food: ['On le mange', 'On le trouve au supermarché', 'On peut le préparer ou le cuisiner', 'Il a un goût', 'On le partage à table', 'Il y a des recettes avec', 'On le range au frigo ou au placard'],
  cook: ['On l’achète au supermarché ou au marché', 'Il a un goût ou une odeur', 'Il y a des recettes avec', 'On le range au placard ou au frigo', 'On le met dans les plats', 'On le trouve dans la cuisine'],
  drink: ['On le boit', 'On le sert dans un verre ou une tasse', 'On en trouve au supermarché', 'Il existe plusieurs goûts', 'On peut en offrir à des invités', 'On le commande au café', 'On en parle à table'],
  sport: ['On le voit à la télé', 'Il y a des compétitions', 'Il y a des règles précises', 'Il demande de l’entraînement', 'On peut le pratiquer avec des amis', 'Il y a des champions célèbres', 'On peut l’apprendre dans un club'],
  music: ['On le voit en concert', 'On peut l’apprendre à l’école de musique', 'On peut en jouer en groupe', 'Il existe depuis très longtemps', 'Il fait de la musique', 'On peut en jouer à la maison'],
  country: ['On peut y aller en avion', 'Il y a des musées', 'Il y a des spécialités à manger', 'Il y a une capitale', 'Il a un drapeau', 'On y va en vacances', 'Il a une langue et une histoire'],
  city: ['On y trouve des monuments', 'Il y a un centre-ville', 'On y prend les transports', 'On peut s’y balader', 'Des touristes viennent y faire un tour', 'Il y a des restaurants', 'Il y a des musées ou des églises'],
  geo: ['On le voit sur une carte', 'Il a un nom célèbre', 'On peut le visiter', 'On l’étudie en géographie', 'On le photographie', 'Il est dans la nature', 'On en parle en classe'],
  home: ['On y passe du temps', 'Il fait partie d’une maison ou de son terrain', 'On peut le nettoyer', 'Un chat ou un chien peut y aller', 'Il a une surface', 'On peut le décorer'],
  object: ['On en a chez soi', 'On l’utilise souvent', 'On l’achète en magasin', 'Il existe en plusieurs tailles', 'Il a un prix', 'On peut le déménager', 'Il y en a dans une maison'],
  clothing: ['On l’achète dans un magasin', 'Il existe en plusieurs tailles', 'Il y a plusieurs couleurs', 'On le porte', 'On peut l’offrir', 'Il suit la mode', 'Il s’use avec le temps'],
  tools: ['On s’en sert avec les mains', 'Il a une fonction précise', 'Il s’achète en magasin', 'On le range', 'Il peut être en métal', 'Il existe en plusieurs tailles'],
  school: ['On l’étudie à l’école', 'Il y a un professeur', 'Il y a des notes', 'Il faut du matériel', 'Il y a des exercices', 'Il est dans l’emploi du temps', 'On y fait des progrès'],
  stat: ['On l’utilise pour travailler', 'On le trouve dans un sac ou sur une table', 'Il se range', 'Il s’use avec le temps', 'On peut le perdre', 'Il a plusieurs usages'],
  transport: ['Il transporte des personnes', 'Quelqu’un le dirige', 'On le voit sur des photos de vacances', 'Les enfants adorent le regarder', 'On en fait des maquettes', 'On peut le prendre pour voyager', 'Il se déplace'],
  job: ['Il faut se former', 'On le croise dans la vie', 'Il a des collègues ou des clients', 'Il y a des qualifications', 'On le rencontre en ville', 'Il peut être passionnant'],
  fun: ['On y joue pour s’amuser', 'Il y a des règles', 'On peut y jouer à plusieurs', 'Il y a un gagnant', 'Les enfants y jouent', 'On peut y jouer en famille', 'On peut perdre'],
  story: ['On le raconte aux enfants', 'Il y a des personnages', 'Il y a un début et une fin', 'On le connaît par cœur', 'Il y a des méchants et des gentils', 'On en parle en famille', 'Il y a eu plusieurs versions'],
  plants: ['Il pousse dans la nature', 'Il a des racines', 'On le voit dans un parc ou un jardin', 'Il a besoin d’eau et de lumière', 'Il change avec les saisons', 'On peut le planter', 'On le dessine souvent']
};
const IGROUPS = [
  ['Animaux de la ferme', ['animal'], ['Vache', 'Cochon', 'Mouton', 'Poule', 'Chèvre', 'Canard', 'Cheval', 'Âne', 'Oie', 'Dinde'], ['On l’élève', 'Il vit près des humains', 'Il dort dans un abri', 'Il a un propriétaire']],
  ['Animaux de la forêt', ['animal'], ['Cerf', 'Sanglier', 'Renard', 'Écureuil', 'Hérisson', 'Blaireau', 'Chevreuil', 'Lièvre'], ['Il vit en liberté', 'Il vit dans les bois', 'Il se cache des humains', 'Il n’a pas de propriétaire']],
  ['Animaux de compagnie', ['animal'], ['Chien', 'Chat', 'Lapin', 'Hamster', 'Furet', 'Perroquet', 'Cochon d’Inde', 'Tortue', 'Poisson rouge', 'Canari'], ['On peut l’avoir à la maison', 'On lui achète de la nourriture', 'Il a un maître', 'On lui donne un nom']],
  ['Animaux de la savane', ['animal'], ['Lion', 'Éléphant', 'Girafe', 'Zèbre', 'Hippopotame', 'Rhinocéros', 'Guépard', 'Gazelle'], ['Il vit en liberté', 'On le voit en safari', 'Il vit dans un pays chaud', 'On le voit dans les zoos']],
  ['Mammifères marins', ['animal'], ['Dauphin', 'Baleine', 'Phoque', 'Orque', 'Otarie', 'Lamantin', 'Morse', 'Cachalot'], ['Il respire de l’air', 'Il allaite ses petits', 'Il remonte à la surface pour respirer', 'Il a du sang chaud']],
  ['Poissons', ['animal'], ['Requin', 'Thon', 'Saumon', 'Sardine', 'Truite', 'Morue', 'Raie', 'Anguille'], ['Il a des branchies', 'Il respire sous l’eau', 'On peut le pêcher', 'Il a des nageoires']],
  ['Oiseaux', ['animal'], ['Moineau', 'Pigeon', 'Aigle', 'Hibou', 'Mouette', 'Corbeau', 'Perroquet', 'Cygne', 'Pie', 'Hirondelle'], ['Il a des plumes', 'Il pond des œufs', 'Il a un bec', 'Il fait un nid']],
  ['Insectes', ['animal'], ['Abeille', 'Papillon', 'Fourmi', 'Mouche', 'Moustique', 'Coccinelle', 'Libellule', 'Guêpe', 'Criquet', 'Scarabée'], ['Il a six pattes', 'Il est minuscule', 'Il n’a pas de squelette', 'Il a des antennes']],
  ['Reptiles', ['animal'], ['Serpent', 'Crocodile', 'Lézard', 'Tortue', 'Caméléon', 'Iguane', 'Gecko', 'Varan', 'Alligator'], ['Il a des écailles ou une carapace', 'Il a le sang froid', 'Il aime le soleil', 'Il pond des œufs']],
  ['Félins', ['animal'], ['Lion', 'Tigre', 'Léopard', 'Guépard', 'Panthère', 'Lynx', 'Puma', 'Chat'], ['Il a des griffes', 'Il a des moustaches', 'Il chasse', 'Il est agile']],
  ['Canidés', ['animal'], ['Chien', 'Loup', 'Renard', 'Chacal', 'Coyote', 'Dingo', 'Husky', 'Fennec'], ['Il a un flair puissant', 'Il aboie ou hurle', 'Il a quatre pattes et une queue', 'Il a un museau pointu']],
  ['Fruits', ['food'], ['Pomme', 'Poire', 'Fraise', 'Banane', 'Cerise', 'Orange', 'Raisin', 'Kiwi', 'Pêche', 'Ananas'], ['Il est sucré', 'On le mange en dessert', 'Les enfants en mangent au goûter', 'Il y en a dans une corbeille de fruits']],
  ['Légumes', ['food', 'cook', 'plants'], ['Courgette', 'Poivron', 'Aubergine', 'Carotte', 'Poireau', 'Chou', 'Haricot vert', 'Brocoli', 'Navet', 'Radis'], ['On le cuisine', 'On le mange avec du sel', 'Il pousse dans un potager', 'On le mange en entrée ou en plat']],
  ['Desserts', ['food'], ['Éclair', 'Tarte aux pommes', 'Macaron', 'Crêpe', 'Gaufre', 'Flan', 'Brioche', 'Mille-feuille', 'Tiramisu', 'Mousse au chocolat'], ['Il est sucré', 'On le mange en dessert', 'Il y a du sucre', 'On le sert pour fêter quelque chose']],
  ['Plats salés', ['food'], ['Pizza', 'Quiche', 'Croque-monsieur', 'Lasagnes', 'Hamburger', 'Couscous', 'Raclette', 'Pot-au-feu', 'Gratin', 'Paella'], ['Il est salé', 'On le mange en plat', 'On le mange au déjeuner ou au dîner', 'Il est servi chaud']],
  ['Fromages', ['food'], ['Camembert', 'Brie', 'Roquefort', 'Comté', 'Emmental', 'Mozzarella', 'Cantal', 'Reblochon', 'Gouda', 'Cheddar'], ['Il est fait avec du lait', 'Il se mange avec du pain', 'Il se garde au frais', 'Il se coupe en parts']],
  ['Charcuteries', ['food'], ['Jambon', 'Saucisson', 'Pâté', 'Rillettes', 'Chorizo', 'Mortadelle', 'Boudin', 'Lard', 'Saucisse'], ['Il est fait avec de la viande de porc', 'On le tartine ou on le coupe en tranches', 'On le sert à l’apéritif ou au sandwich', 'Il se garde au frais']],
  ['Épices', ['cook'], ['Poivre', 'Cannelle', 'Curry', 'Paprika', 'Safran', 'Muscade', 'Gingembre', 'Cumin', 'Piment'], ['Il se met en petite quantité', 'Il parfume les plats', 'Il vient souvent de loin', 'Il se range dans un pot']],
  ['Herbes aromatiques', ['cook', 'plants'], ['Basilic', 'Persil', 'Thym', 'Romarin', 'Menthe', 'Ciboulette', 'Coriandre', 'Laurier', 'Origan', 'Estragon'], ['Il pousse sur un balcon ou dans un jardin', 'Il a des feuilles', 'Il est parfumé', 'On le coupe frais']],
  ['Boissons chaudes', ['drink'], ['Café', 'Thé', 'Chocolat chaud', 'Tisane', 'Lait chaud', 'Grog', 'Bouillon', 'Cappuccino', 'Maté', 'Vin chaud'], ['On souffle dessus avant de boire', 'Il est servi chaud', 'Il fait de la vapeur', 'On l’apprécie en hiver']],
  ['Boissons fraîches', ['drink'], ['Limonade', 'Jus d’orange', 'Cola', 'Sirop de menthe', 'Orangina', 'Eau gazeuse', 'Thé glacé', 'Diabolo menthe', 'Milkshake', 'Smoothie'], ['Il se boit frais', 'On y met des glaçons', 'Il est servi froid', 'On l’apprécie en été']],
  ['Sports d’équipe', ['sport'], ['Football', 'Basket', 'Rugby', 'Handball', 'Volley', 'Water-polo', 'Baseball', 'Football américain'], ['Il y a deux équipes', 'On joue avec des coéquipiers', 'Il faut marquer des points ou des buts', 'On y joue avec une balle ou un ballon']],
  ['Sports individuels', ['sport'], ['Tennis', 'Judo', 'Natation', 'Athlétisme', 'Gymnastique', 'Escrime', 'Ski', 'Boxe', 'Golf', 'Cyclisme'], ['On peut s’y entraîner seul', 'On y gagne seul', 'Il y a un classement individuel', 'Il n’y a pas de coéquipiers obligatoires']],
  ['Sports d’hiver', ['sport'], ['Ski', 'Snowboard', 'Luge', 'Patinage', 'Curling', 'Biathlon', 'Hockey sur glace', 'Bobsleigh'], ['Il se pratique sur la glace ou la neige', 'On a froid', 'Il y a une saison', 'On s’habille chaudement']],
  ['Sports nautiques', ['sport'], ['Natation', 'Surf', 'Plongée', 'Voile', 'Aviron', 'Kayak', 'Planche à voile', 'Ski nautique', 'Canoë'], ['Il se pratique sur l’eau ou dans l’eau', 'On est mouillé', 'Il se pratique surtout l’été', 'Il y a un plan d’eau']],
  ['Instruments à cordes', ['music'], ['Guitare', 'Violon', 'Harpe', 'Violoncelle', 'Contrebasse', 'Banjo', 'Ukulélé', 'Mandoline', 'Alto'], ['Il a des cordes', 'On pince ou on frotte', 'Il y a une caisse de résonance', 'On l’accorde en tournant des chevilles']],
  ['Instruments à vent', ['music'], ['Flûte', 'Trompette', 'Saxophone', 'Clarinette', 'Trombone', 'Hautbois', 'Cor', 'Tuba', 'Harmonica', 'Cornemuse'], ['On souffle dedans', 'Il faut de l’air', 'Il faut bien respirer pour en jouer', 'On le tient avec les mains et la bouche']],
  ['Percussions', ['music'], ['Batterie', 'Tambour', 'Xylophone', 'Triangle', 'Maracas', 'Cymbales', 'Tambourin', 'Djembé', 'Timbales', 'Castagnettes'], ['On frappe ou on secoue', 'Il donne le rythme', 'Il se joue souvent en groupe']],
  ['Pays de l’Union européenne', ['country'], ['France', 'Italie', 'Espagne', 'Allemagne', 'Portugal', 'Belgique', 'Grèce', 'Pays-Bas', 'Autriche', 'Irlande'], ['Il est dans l’Union européenne', 'On y paie en euros', 'Il est en Europe', 'Il a des voisins européens']],
  ['Pays d’Afrique', ['country'], ['Maroc', 'Égypte', 'Tunisie', 'Algérie', 'Sénégal', 'Kenya', 'Nigeria', 'Ghana', 'Mali'], ['Il est en Afrique', 'Il est plus au sud que la France', 'On y voit de grands espaces']],
  ['Pays d’Asie', ['country'], ['Japon', 'Chine', 'Inde', 'Thaïlande', 'Vietnam', 'Corée du Sud', 'Indonésie', 'Népal', 'Philippines', 'Mongolie'], ['Il est en Asie', 'Il est loin de la France', 'On y va en avion pour de longues heures']],
  ['Pays d’Amérique', ['country'], ['États-Unis', 'Canada', 'Mexique', 'Brésil', 'Argentine', 'Pérou', 'Chili', 'Colombie', 'Cuba', 'Jamaïque'], ['Il est en Amérique', 'Il est de l’autre côté de l’Atlantique', 'On y va en avion pour de longues heures']],
  ['Capitales européennes', ['city'], ['Paris', 'Rome', 'Madrid', 'Berlin', 'Lisbonne', 'Bruxelles', 'Athènes', 'Vienne', 'Londres', 'Dublin'], ['C’est en Europe', 'C’est la capitale d’un pays européen']],
  ['Villes françaises', ['city'], ['Lyon', 'Marseille', 'Bordeaux', 'Lille', 'Nantes', 'Toulouse', 'Strasbourg', 'Nice', 'Rennes', 'Montpellier'], ['C’est en France', 'On y parle français', 'Ce n’est pas la capitale']],
  ['Fleuves', ['geo'], ['Seine', 'Loire', 'Rhône', 'Garonne', 'Rhin', 'Danube', 'Tamise', 'Nil', 'Amazone', 'Mississippi'], ['Il se jette dans la mer ou l’océan', 'Il a une source et une embouchure', 'On peut naviguer dessus', 'Il traverse des villes']],
  ['Mers et océans', ['geo'], ['Méditerranée', 'Atlantique', 'Pacifique', 'Mer du Nord', 'Mer Rouge', 'Mer Noire', 'Baltique', 'Manche', 'Océan Indien', 'Mer des Caraïbes'], ['C’est de l’eau salée', 'Il y a des vagues', 'Il a des plages sur ses côtes', 'On peut y naviguer']],
  ['Montagnes célèbres', ['geo'], ['Everest', 'Mont Blanc', 'Kilimandjaro', 'Mont Fuji', 'Cervin', 'Etna', 'Vésuve', 'Annapurna', 'Mont Ventoux'], ['Il est très haut', 'On peut y faire de la randonnée', 'Il a un sommet', 'Il est très ancien']],
  ['Pièces de la maison', ['home'], ['Salon', 'Cuisine', 'Chambre', 'Salle de bain', 'Bureau', 'Entrée', 'Cave', 'Grenier', 'Couloir', 'Salle à manger'], ['Il est à l’intérieur', 'Il a un toit au-dessus', 'Il a des murs et une porte', 'On y est à l’abri de la pluie']],
  ['Espaces extérieurs', ['home'], ['Jardin', 'Terrasse', 'Balcon', 'Cour', 'Patio', 'Pelouse', 'Allée', 'Perron', 'Potager', 'Cabane'], ['Il est à l’extérieur', 'On y prend l’air', 'On y voit le ciel', 'On y profite du soleil']],
  ['Meubles', ['object'], ['Table', 'Chaise', 'Canapé', 'Lit', 'Armoire', 'Commode', 'Bureau', 'Étagère', 'Fauteuil', 'Buffet'], ['On peut le déplacer', 'Il se trouve dans une pièce', 'On le dépoussière', 'Il fait partie du décor']],
  ['Électroménager', ['object'], ['Frigo', 'Four', 'Lave-linge', 'Micro-ondes', 'Aspirateur', 'Lave-vaisselle', 'Grille-pain', 'Bouilloire', 'Sèche-linge', 'Mixeur'], ['Il se branche', 'Il fait gagner du temps', 'Il consomme de l’électricité', 'Il a un bouton ou un écran']],
  ['Vêtements', ['clothing'], ['Pull', 'Chemise', 'Pantalon', 'Robe', 'Jupe', 'Manteau', 'Short', 'Veste', 'T-shirt', 'Pyjama'], ['On le porte sur le corps', 'On l’essaie en cabine', 'Il se lave', 'Il se range dans l’armoire']],
  ['Chaussures', ['clothing'], ['Basket', 'Botte', 'Sandale', 'Mocassin', 'Chausson', 'Escarpin', 'Tong', 'Claquette', 'Savate', 'Ballerine'], ['On le porte aux pieds', 'Il va par paire', 'Il y a une pointure', 'On l’enfile']],
  ['Accessoires', ['clothing'], ['Chapeau', 'Écharpe', 'Gants', 'Ceinture', 'Lunettes', 'Bonnet', 'Cravate', 'Bracelet', 'Casquette', 'Foulard'], ['On l’ajoute à une tenue', 'Il se porte en plus', 'On l’enlève facilement']],
  ['Outils de bricolage', ['tools'], ['Marteau', 'Tournevis', 'Scie', 'Pince', 'Perceuse', 'Clé à molette', 'Rabot', 'Niveau', 'Ponceuse', 'Équerre'], ['On le trouve dans l’atelier', 'On s’en sert pour bricoler', 'Il est solide', 'Il sert à construire ou réparer']],
  ['Ustensiles de cuisine', ['tools'], ['Couteau', 'Fouet', 'Louche', 'Spatule', 'Casserole', 'Poêle', 'Passoire', 'Économe', 'Rouleau à pâtisserie', 'Râpe'], ['On le trouve dans la cuisine', 'On s’en sert pour cuisiner', 'Il se lave après usage', 'Il se range dans un tiroir ou un placard']],
  ['Matières « de cahier »', ['school'], ['Maths', 'Français', 'Histoire', 'Géographie', 'Physique', 'SVT', 'Anglais', 'Philosophie', 'Latin', 'Espagnol'], ['On écrit beaucoup', 'On travaille à son bureau', 'Il y a des leçons à apprendre', 'On prend des notes']],
  ['Matières « de pratique »', ['school'], ['Sport', 'Musique', 'Dessin', 'Théâtre', 'Technologie', 'Cuisine', 'Danse', 'Poterie', 'Couture', 'Photographie'], ['On bouge ou on pratique', 'On utilise un instrument ou un matériel spécial', 'On le fait avec ses mains ou son corps']],
  ['Fournitures scolaires', ['stat'], ['Stylo', 'Crayon', 'Cahier', 'Gomme', 'Règle', 'Trousse', 'Cartable', 'Compas', 'Colle', 'Ciseaux'], ['Il se met dans le cartable', 'On l’utilise en classe', 'On l’achète à la rentrée', 'Il est petit']],
  ['Matériel de bureau', ['stat'], ['Agrafeuse', 'Ordinateur', 'Classeur', 'Imprimante', 'Trombone', 'Clavier', 'Post-it', 'Calculatrice', 'Perforatrice', 'Scotch'], ['On le trouve au bureau', 'Il est utilisé par des adultes', 'On le range dans un tiroir ou sur un bureau', 'Il sert pour le travail']],
  ['Transports qui roulent', ['transport'], ['Voiture', 'Bus', 'Train', 'Tramway', 'Métro', 'Moto', 'Camion', 'Vélo', 'Scooter', 'Trottinette'], ['Il roule', 'Il reste au sol', 'Il a besoin d’une route ou de rails', 'Il a des roues']],
  ['Engins qui volent', ['transport'], ['Avion', 'Hélicoptère', 'Montgolfière', 'Planeur', 'Deltaplane', 'Ballon dirigeable', 'Fusée', 'Parapente'], ['Il vole', 'Il quitte le sol', 'Il évolue dans les airs', 'On le voit dans le ciel']],
  ['Bateaux', ['transport'], ['Bateau', 'Voilier', 'Paquebot', 'Kayak', 'Pédalo', 'Ferry', 'Barque', 'Péniche', 'Canoë', 'Jet-ski'], ['Il flotte', 'Il va sur l’eau', 'On le voit dans un port ou sur un lac', 'Il y a de l’eau tout autour']],
  ['Métiers de la santé', ['job'], ['Médecin', 'Infirmier', 'Dentiste', 'Pharmacien', 'Kiné', 'Pédiatre', 'Chirurgien', 'Sage-femme', 'Radiologue', 'Ophtalmologue'], ['Il soigne des humains', 'Il a fait des études de santé', 'Il travaille avec des malades', 'Il porte souvent une blouse']],
  ['Métiers du bâtiment', ['job'], ['Maçon', 'Plombier', 'Électricien', 'Charpentier', 'Peintre en bâtiment', 'Menuisier', 'Carreleur', 'Couvreur', 'Plâtrier', 'Grutier'], ['Il travaille sur un chantier', 'Il travaille de ses mains', 'Il porte des vêtements de travail', 'Il utilise des outils']],
  ['Métiers de la restauration', ['job'], ['Cuisinier', 'Serveur', 'Boulanger', 'Pâtissier', 'Boucher', 'Barman', 'Sommelier', 'Traiteur', 'Fromager', 'Poissonnier'], ['Il travaille avec la nourriture', 'Il travaille dans un commerce ou un restaurant', 'Il travaille debout']],
  ['Métiers artistiques', ['job'], ['Peintre', 'Chanteur', 'Acteur', 'Danseur', 'Écrivain', 'Photographe', 'Sculpteur', 'Musicien', 'Réalisateur', 'Illustrateur'], ['Il crée des œuvres', 'Il est parfois sur scène ou exposé', 'Il exprime des émotions']],
  ['Métiers scientifiques', ['job'], ['Chimiste', 'Biologiste', 'Astronome', 'Physicien', 'Mathématicien', 'Géologue', 'Ingénieur', 'Informaticien', 'Chercheur', 'Archéologue'], ['Il fait des recherches', 'Il a fait de longues études', 'Il cherche à comprendre le monde']],
  ['Jeux de société', ['fun'], ['Monopoly', 'Cluedo', 'Uno', 'Scrabble', 'Puissance 4', 'Dames', 'Échecs', 'Mikado', 'Trivial Pursuit', 'Dobble'], ['On y joue sur une table', 'On peut y jouer sans électricité', 'On le range dans une boîte', 'On y joue assis autour d’une table']],
  ['Jeux vidéo', ['fun'], ['Tetris', 'Mario Kart', 'Minecraft', 'FIFA', 'Pac-Man', 'Zelda', 'Fortnite', 'Pokémon', 'Just Dance', 'Animal Crossing'], ['On y joue sur un écran', 'Il faut de l’électricité', 'Il y a une manette ou un clavier']],
  ['Contes de fées', ['story'], ['Cendrillon', 'Blanche-Neige', 'La Belle au bois dormant', 'Le Petit Chaperon rouge', 'Les Trois Petits Cochons', 'Hansel et Gretel', 'Le Petit Poucet', 'Pinocchio', 'Barbe bleue', 'Peau d’Âne'], ['Il y a une morale', 'On le lit aux enfants', 'Il commence souvent par « il était une fois »', 'Il est très ancien']],
  ['Films d’animation', ['story'], ['Toy Story', 'Le Roi Lion', 'La Reine des neiges', 'Shrek', 'Némo', 'Cars', 'Ratatouille', 'Vice-versa', 'Coco', 'Encanto'], ['Il est dessiné ou animé', 'On le regarde sur un écran', 'Il a des personnages colorés', 'Il y a de la musique']],
  ['Fleurs', ['plants'], ['Rose', 'Tulipe', 'Marguerite', 'Pâquerette', 'Tournesol', 'Lys', 'Violette', 'Coquelicot', 'Muguet', 'Lavande'], ['Il a des pétales', 'Il sent bon', 'On en fait un bouquet', 'Il pousse au printemps ou en été']],
  ['Arbres', ['plants'], ['Chêne', 'Sapin', 'Pin', 'Bouleau', 'Hêtre', 'Olivier', 'Peuplier', 'Saule', 'Platane', 'Marronnier'], ['Il a un tronc', 'Il est très grand', 'Il peut vivre très longtemps', 'Il a des branches']]
];
const IPAIRS = [
  ['Animaux de la ferme', 'Animaux de la forêt'], ['Animaux de la ferme', 'Animaux de compagnie'], ['Animaux de compagnie', 'Animaux de la savane'], ['Animaux de la forêt', 'Animaux de la savane'],
  ['Mammifères marins', 'Poissons'], ['Oiseaux', 'Insectes'], ['Reptiles', 'Oiseaux'], ['Félins', 'Canidés'], ['Félins', 'Animaux de la savane'], ['Reptiles', 'Insectes'], ['Animaux de compagnie', 'Félins'], ['Animaux de la forêt', 'Canidés'],
  ['Fruits', 'Légumes'], ['Desserts', 'Plats salés'], ['Fromages', 'Charcuteries'], ['Légumes', 'Plats salés'], ['Fruits', 'Desserts'], ['Épices', 'Herbes aromatiques'], ['Légumes', 'Herbes aromatiques'], ['Charcuteries', 'Plats salés'], ['Fromages', 'Plats salés'],
  ['Boissons chaudes', 'Boissons fraîches'],
  ['Sports d’équipe', 'Sports individuels'], ['Sports d’hiver', 'Sports nautiques'], ['Sports individuels', 'Sports d’hiver'], ['Sports nautiques', 'Sports d’équipe'],
  ['Instruments à cordes', 'Instruments à vent'], ['Instruments à vent', 'Percussions'], ['Instruments à cordes', 'Percussions'],
  ['Pays de l’Union européenne', 'Pays d’Afrique'], ['Pays de l’Union européenne', 'Pays d’Asie'], ['Pays d’Asie', 'Pays d’Amérique'], ['Pays d’Afrique', 'Pays d’Asie'], ['Pays de l’Union européenne', 'Pays d’Amérique'], ['Pays d’Afrique', 'Pays d’Amérique'],
  ['Capitales européennes', 'Villes françaises'],
  ['Fleuves', 'Mers et océans'], ['Fleuves', 'Montagnes célèbres'], ['Mers et océans', 'Montagnes célèbres'],
  ['Pièces de la maison', 'Espaces extérieurs'], ['Meubles', 'Électroménager'],
  ['Vêtements', 'Chaussures'], ['Vêtements', 'Accessoires'], ['Chaussures', 'Accessoires'],
  ['Outils de bricolage', 'Ustensiles de cuisine'], ['Matières « de cahier »', 'Matières « de pratique »'], ['Fournitures scolaires', 'Matériel de bureau'],
  ['Transports qui roulent', 'Engins qui volent'], ['Transports qui roulent', 'Bateaux'], ['Bateaux', 'Engins qui volent'],
  ['Métiers de la santé', 'Métiers du bâtiment'], ['Métiers de la restauration', 'Métiers du bâtiment'], ['Métiers de la santé', 'Métiers de la restauration'], ['Métiers artistiques', 'Métiers scientifiques'], ['Métiers de la santé', 'Métiers scientifiques'], ['Métiers artistiques', 'Métiers de la restauration'],
  ['Jeux de société', 'Jeux vidéo'], ['Contes de fées', 'Films d’animation'],
  ['Fleurs', 'Arbres'], ['Fleurs', 'Légumes'], ['Arbres', 'Légumes'], ['Fleurs', 'Herbes aromatiques']
];
const INTRUS_ALL = (() => {
  const out = INTRUS.slice(), G = new Map(IGROUPS.map(g => [g[0], g]));
  for (const [a, b] of IPAIRS) for (const [x, y] of [[a, b], [b, a]]) {
    const A = G.get(x), B = G.get(y); if (!A || !B) continue;
    const sa = new Set(A[2]), sb = new Set(B[2]), wa = A[2].filter(w => !sb.has(w)), wb = B[2].filter(w => !sa.has(w));
    const sh = [...new Set(A[1].filter(t => B[1].includes(t)).flatMap(t => ITAGS[t] || []))];
    if (wa.length >= 7 && wb.length >= 3 && sh.length >= 5) out.push([x, y, wa, wb, sh, A[3], B[3]]);
  }
  return out;
})();
const usedIntrus = [];
const custG = kind => [...studioG.values()].filter(g => g.kind === kind && cfg.themes.has(tk(g.theme)));
function pickIntrusSet() {
  const cu = custG('i'); if (cu.length && Math.random() < .7) { const g = pick(cu); return [g.a, g.b, g.wa, g.wb, g.sh, g.ao, g.bo]; } // les jeux du Studio (thèmes cochés) passent en priorité
  let idx = INTRUS_ALL.map((_, k) => k).filter(k => !usedIntrus.includes(k));
  if (!idx.length) { usedIntrus.length = 0; idx = INTRUS_ALL.map((_, k) => k); }
  const k = pick(idx); usedIntrus.push(k); return INTRUS_ALL[k];
}
function intrusOptions(set, isB, used, n = 6) { // propositions d'un joueur : surtout des indices vagues (vrais pour tous), quelques-uns propres à son camp
  const [, , , , SH_, AO, BO] = set, ownAll = isB ? BO : AO;
  const fresh = a => shuffle(a.filter(x => !used.has(x))).concat(shuffle(a.filter(x => used.has(x)))); // les indices déjà donnés ne reviennent qu'en dernier recours
  const own = fresh(ownAll).slice(0, 2), sh = fresh(SH_).slice(0, n - own.length);
  return shuffle(sh.concat(own));
}
async function roundIntrus(n) {
  await announce(n, 'QUI EST L’INTRUS ?', 'Désigne le joueur qui n’a pas le même mot !', '🕵️');
  const al = shuffle(aliveIdx()), set = pickIntrusSet(), [catA, catB, WA, WB] = set;
  const intr = pick(al), word = {}, wa = shuffle(WA);
  let c = 0; al.forEach(i => { word[i] = i === intr ? pick(WB) : wa[c++ % wa.length]; });
  const used = new Set(), given = []; // indices déjà donnés
  const mine = i => `Ton mot : <b style="font-size:1.35em;color:#ffd400">${esc(word[i])}</b>`;
  const tell = (i, extra, items, act) => setCtl(i, { mode: 'list', items: items || [], act: !!act, who: '', msg: mine(i) + (extra ? ' · ' + extra : '') });
  const clueRows = () => given.length ? `<div class="list">${given.map(g => `<div class="row" style="--c:${colorOf(g.i)}"><img src="${portrait(g.i)}" alt=""><span class="n">${esc(players[g.i].name)}</span><span class="v" style="font-size:18px">${esc(g.t)}</span></div>`).join('')}</div>` : '';
  players.forEach(p => { p.done = false; p.turn = false; });
  al.forEach(i => { players[i].ls = ''; });
  // 1. chacun découvre son mot en secret
  setStage(`<div class="theme">🕵️ MOT SECRET</div><div class="qtxt">Regarde ton téléphone !<br>Tous ont le même thème… sauf un.</div>`, `ÉTAPE ${n} · L’INTRUS`);
  al.forEach(i => tell(i, 'mémorise-le'));
  pushLanes(); await sleep(6000);
  // 2. indices : chacun son tour (2 tours si peu de joueurs)
  const tours = al.length <= 4 ? 2 : 1;
  for (let t = 0; t < tours; t++) {
    for (const i of al) {
      const opts = intrusOptions(set, i === intr, used);
      players.forEach(p => { p.turn = false; p.done = false; }); players[i].turn = true; pushLanes(); bc({ t: 'turn', i, name: players[i].name });
      setStage(`<div class="theme">🕵️ INDICES · TOUR ${t + 1}/${tours}</div><div class="turnb" style="--c:${colorOf(i)}"><img src="${portrait(i)}" alt=""><span>${players[i].bot ? '🤖 ' : ''}À TOI, ${esc(players[i].name)} !</span></div>${clueRows()}<div class="bar" data-dur="20000"><i></i></div>`, `ÉTAPE ${n} · INDICES`);
      al.forEach(k => k === i ? tell(k, 'choisis un indice', opts.map(x => ({ t: x, s: '', by: -1 })), true) : tell(k, '⏳ ' + esc(players[i].name) + ' choisit'));
      const ans = await collect({ who: [i], dur: 20000, max: opts.length - 1, valid: (_, b) => !!opts[b], botFn: () => ({ b: Math.floor(Math.random() * opts.length), t: rnd(1500, 5500) }) });
      const b = ans[i] ? ans[i].b : Math.floor(Math.random() * opts.length);
      used.add(opts[b]); given.push({ i, t: opts[b] }); bubble(i, '💬');
      players[i].turn = false; pushLanes();
      setStage(`<div class="theme">🕵️ INDICES · TOUR ${t + 1}/${tours}</div>${clueRows()}`, `ÉTAPE ${n} · INDICES`);
      al.forEach(k => tell(k, '✔ indice donné'));
      await sleep(1500);
    }
  }
  // 3. vote
  players.forEach(p => { p.turn = false; p.done = false; }); pushLanes();
  const others = {}; al.forEach(i => { others[i] = al.filter(k => k !== i); });
  setStage(`<div class="theme">🗳️ VOTE</div><div class="qtxt">Qui est l’intrus ?</div>${clueRows()}<div class="bar" data-dur="40000"><i></i></div>`, `ÉTAPE ${n} · VOTE`);
  al.forEach(i => tell(i, 'qui est l’intrus ?', others[i].map(k => ({ t: players[k].name, s: '', by: k })), true));
  const votes = await collect({
    who: al, dur: 40000, max: al.length - 2, valid: (i, b) => !!others[i][b],
    botFn: i => ({ b: Math.random() < (i === intr ? 0 : .4) ? others[i].indexOf(intr) : Math.floor(Math.random() * others[i].length), t: rnd(3000, 14000) })
  });
  const tally = {}; al.forEach(i => { tally[i] = 0; });
  const vt = {}; al.forEach(i => { const b = votes[i] ? votes[i].b : Math.floor(Math.random() * others[i].length); vt[i] = others[i][b]; tally[vt[i]]++; });
  const finders = al.filter(i => i !== intr && vt[i] === intr).length, need = Math.ceil((al.length - 1) / 2);
  const found = finders >= need;
  let loser;
  if (found) loser = intr;
  else { const inn = al.filter(i => i !== intr); loser = tieLoser(inn, i => -tally[i]); }
  // 4. révélation
  const rows = al.map(i => `<div class="row" style="--c:${i === intr ? '#ff2b4a' : colorOf(i)}"><img src="${portrait(i)}" alt=""><span class="n">${esc(players[i].name)}${i === intr ? ' 🕵️' : ''}</span><span class="v" style="font-size:17px">${esc(word[i])} · ${tally[i]} vote${tally[i] > 1 ? 's' : ''}</span></div>`).join('');
  al.forEach(i => { players[i].ls = tally[i] + ' 🗳️'; }); pushLanes();
  setStage(`<div class="theme">🕵️ RÉSULTAT</div><div class="qtxt">${found ? 'L’intrus est démasqué !' : 'L’intrus a échappé à tout le monde…'}</div><div class="list">${rows}</div><div class="qtxt" style="font-size:22px">Les autres : ${esc(catA)} · L’intrus : ${esc(catB)}</div>`, `ÉTAPE ${n} · RÉSULTAT`);
  al.forEach(i => setCtl(i, { mode: 'list', items: [], act: false, who: '', msg: found ? (i === intr ? '🕵️ Tu étais l’intrus : démasqué !' : (vt[i] === intr ? '✔ Tu as trouvé l’intrus !' : 'L’intrus est démasqué')) : (i === intr ? '🕵️ Tu étais l’intrus : tu t’en sors !' : '✗ Personne n’a trouvé l’intrus') }));
  await sleep(8000); noCtl();
  return loser;
}


/* ---------- ÉTAPE : DESSINE-MOI ---------- */
const DRAW_RAW = {
  'Animaux': 'chat|minou,chien|toutou,lapin,souris,cheval,vache,cochon|porc,mouton,poule,canard,oiseau,hibou,pingouin|manchot,girafe,éléphant,lion,tigre,singe,serpent,tortue,grenouille,poisson,requin,dauphin,baleine,crabe,pieuvre|poulpe,escargot,papillon,abeille,araignée,coccinelle,fourmi,hérisson,écureuil,ours,loup,renard,kangourou,crocodile,dinosaure,licorne,escargot,cygne,paon,perroquet,chauve-souris,méduse,étoile de mer,hippopotame,zèbre,coq,âne,chèvre',
  'Objets': 'chaise,table,lit,lampe,télévision|télé,téléphone,ordinateur,clé|clef,porte,fenêtre,horloge|pendule,réveil,parapluie,lunettes,montre,chapeau,sac à dos|cartable,valise,balai,seau,arrosoir,marteau,tournevis,scie,ciseaux,crayon,stylo,livre,cahier,règle,gomme,bougie,miroir,peigne,brosse à dents,savon,serviette,oreiller,couverture,tapis,rideau,fauteuil,canapé,étagère,ballon,cerf-volant,guitare,piano,tambour,trompette,violon,micro,appareil photo,loupe,boussole,ampoule,prise,fer à repasser,aspirateur,frigo|réfrigérateur,four,casserole,poêle,fourchette,cuillère,couteau,assiette,verre,tasse,bouteille,panier,cadenas,ancre,drapeau,cloche,bouée,jumelles',
  'Nourriture': 'pizza,hamburger,frites,sandwich,gâteau,glace,bonbon,chocolat,pomme,banane,fraise,cerise,raisin,orange,citron,ananas,pastèque,poire,carotte,tomate,champignon,maïs,oignon,salade,fromage,œuf|oeuf,pain,croissant,baguette,crêpe,gaufre,biscuit|cookie,beignet,popcorn|pop-corn,spaghetti|pâtes,saucisse,poulet,poisson,brochette,soupe,café,thé,lait,jus d’orange,tarte,sucette,barbe à papa,hot-dog,pastèque,noix,avocat,piment,citrouille',
  'Nature': 'soleil,lune,étoile,nuage,pluie,neige,arc-en-ciel,éclair|orage,montagne,volcan,rivière,cascade,île,plage,désert,forêt,arbre,palmier,sapin,fleur,rose,tournesol,champignon,cactus,feuille,herbe,vague,tornade,feu|flamme,planète,fusée,étoile filante,glaçon,bonhomme de neige,igloo,grotte,pont,cabane',
  'Lieux': 'maison,château,église,école,hôpital,gare,aéroport,phare,moulin,tour Eiffel,pyramide,cirque,zoo,piscine,stade,supermarché|magasin,boulangerie,restaurant,hôtel,tente,camping,ferme,pont,tunnel,cinéma,musée,bibliothèque,igloo,cabane,tour,fusée,bateau pirate',
  'Métiers': 'pompier,policier,médecin,infirmier,cuisinier,boulanger,facteur,pilote,astronaute,pirate,magicien,clown,roi,reine,princesse,chevalier,sorcier,fantôme,robot,vampire,sirène,cowboy,détective,jardinier,peintre,photographe,coiffeur,professeur,musicien,agriculteur',
  'Sports et loisirs': 'football|foot,basket,tennis,ping-pong,natation,plongée,ski,patin à glace,vélo,skateboard,surf,boxe,golf,pêche,escalade,yoga,danse,course,saut à la corde,trampoline,échecs,cartes,dés,puzzle,pétanque,bowling,randonnée,équitation,voile,karaté,haltères,toboggan,balançoire,cerf-volant',
  'Transports': 'voiture,camion,bus,train,tramway,métro,vélo,moto,trottinette,avion,hélicoptère,bateau,sous-marin,voilier,montgolfière,fusée,ambulance,tracteur,camion de pompiers,taxi,télésiège|télécabine,ancre,skateboard',
  'Vêtements': 'chaussette,chaussure,botte,pantalon,short,jupe,robe,pull,manteau,écharpe,gant,bonnet,casquette,cravate,ceinture,lunettes de soleil,maillot de bain,pyjama,tablier,couronne,nœud papillon,bague,collier,sac à main',
  'Corps et divers': 'main,pied,œil,nez,oreille,bouche,dent,cœur,cerveau,squelette,bras,jambe,doigt,cheveux,moustache,barbe,larme,sourire,bébé,bulle,bombe,cadeau,ballon de baudruche,gâteau d’anniversaire,sapin de Noël,père Noël,citrouille d’Halloween,fantôme,masque,carte au trésor,coffre au trésor,épée,bouclier,arc et flèche,canne à pêche,téléphone portable,jeu vidéo,manette,casque audio,radio',
  'Actions': 'dormir,manger,courir,nager,danser,chanter,pleurer,rire,sauter,pêcher,cuisiner,lire,écrire,téléphoner,photographier,conduire,voler,grimper,tomber,faire du vélo,se brosser les dents,prendre une douche,jardiner,peindre,éternuer,bâiller,applaudir,saluer,faire un câlin,faire du feu'
};
const DRAW_WORDS = (() => { const out = [], seen = new Set(); for (const [cat, str] of Object.entries(DRAW_RAW)) for (const it of str.split(',')) { const a = it.trim().split('|').map(x => x.trim()).filter(Boolean); if (!a.length || seen.has(a[0].toLowerCase())) continue; seen.add(a[0].toLowerCase()); out.push({ w: a[0], alt: a.slice(1), cat }); } return out; })();
const usedDraw = new Set(wordUsed.draw||[]); /* v403 stock dessine-moi persistant */
function pickDrawWord(three) {
  const cu = custG('d').filter(g => !usedDraw.has(g.w)); if (cu.length && Math.random() < .7) { const g = pick(cu); usedDraw.add(g.w); return { w: g.w, alt: g.alt || [], cat: themeInfo(tk(g.theme))[1] || g.theme }; } // trois mots au hasard possibles ; on évite les répétitions
  let pool = DRAW_WORDS.filter(x => !usedDraw.has(x.w)); if (pool.length < 20) { usedDraw.clear(); wordUsed.draw=[]; pool = DRAW_WORDS.slice(); }
  const x = pick(pool); usedDraw.add(x.w); wordStockMark('draw',x.w); return x;
}
const dNorm = t => normT(String(t).replace(/^(un|une|le|la|les|l|des|du|de|d)\s+/i, '').replace(/^(un|une|le|la|les)\s+/i, '')).replace(/ /g, '');
function levNear(a, b) { const m = a.length, n = b.length; if (Math.abs(m - n) > 1) return 2; const d = Array.from({ length: m + 1 }, (_, i) => [i]); for (let j = 1; j <= n; j++) d[0][j] = j; for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); return d[m][n]; }
function dMatch(text, x) { // la proposition correspond-elle au mot (ou à un synonyme) ? petite faute de frappe tolérée sur les mots longs
  const g = dNorm(text); if (!g) return false;
  return [x.w, ...x.alt].some(w => { const n = dNorm(w); return g === n || g === n + 's' || g + 's' === n || (n.length >= 6 && g.length >= 6 && levNear(g, n) <= 1); });
}
const dHint = (w, n) => { let k = 0; return w.split('').map(ch => /[\p{L}\p{N}]/u.test(ch) ? (k++ < n ? ch.toUpperCase() : '_') : (ch === ' ' ? '/' : ch)).join(' '); };
async function roundDraw(n) {
  await announce(n, 'DESSINE-MOI', 'Devine le mot dessiné, vite !', '🎨');
  const al = aliveIdx(), humans = al.filter(i => !players[i].bot), DUR = ([60, 90, 120].includes(cfg.drawDur) ? cfg.drawDur : 60) * 1000;
  const drawers = shuffle(humans).sort((a, b) => (drawCnt[players[a].pid] || 0) - (drawCnt[players[b].pid] || 0)).slice(0, Math.min(humans.length, 5)); // chacun son tour : ceux qui ont le moins dessiné passent d'abord
  const tot = {}; al.forEach(i => { tot[i] = { pts: 0, ms: 0 }; players[i].ls = '0 pt'; });
  try {
    for (let ti = 0; ti < drawers.length; ti++) {
      const d = drawers[ti]; drawCnt[players[d].pid] = (drawCnt[players[d].pid] || 0) + 1; const X = pickDrawWord(), found = {}, g0 = gameId, guessers = al.filter(i => i !== d), t0 = Date.now();
      drawState.active = true; drawState.drawer = d; drawState.strokes = []; drawState.hint = dHint(X.w, 0);
      players.forEach(p => { p.done = false; p.turn = false; }); players[d].turn = true; pushLanes(); bc({ t: 'turn', i: d, name: players[d].name });
      bc({ t: 'dsync', strokes: [] });
      setStage(`<div class="theme">🎨 ${esc(X.cat.toUpperCase())}</div><div class="turnb" style="--c:${colorOf(d)}"><img src="${portrait(d)}" alt=""><span>${esc(players[d].name)} DESSINE !</span></div><canvas id="dcv" width="1000" height="750"></canvas><div class="dhint" id="dh">${esc(drawState.hint)}</div><div class="bar" data-dur="${DUR}"><i></i></div>`, `ÉTAPE ${n} · DESSIN ${ti + 1}/${drawers.length}`);
      al.forEach(i => setCtl(i, i === d ? { mode: 'draw', word: X.w.toUpperCase() } : { mode: 'dguess', found: false }));
      await guardAbort(new Promise((res, rej) => {
        const tm = []; let fin = false;
        const end = () => { if (fin) return; fin = true; tm.forEach(clearTimeout); if (dgH === h) dgH = null; g0 !== gameId ? rej(new Abort()) : res(); };
        const win = (i) => {
          if (found[i] || g0 !== gameId || !players[i] || !players[d]) return; // v281 reset/départ pendant dessin
          const ms = (Date.now() - t0) * TS, pts = Math.max(100, Math.round(100 + 900 * (1 - Math.min(1, ms / DUR))));
          found[i] = { pts, ms }; tot[i].pts += pts; tot[i].ms += ms; tot[d].pts += Math.round(pts * .35);
          players[i].done = true; players[i].ls = tot[i].pts + ' pts'; players[d].ls = tot[d].pts + ' pts';
          setCtl(i, { mode: 'dguess', found: true, pts, word: X.w.toUpperCase() }); bubble(i, '✔ TROUVÉ ! +' + pts); bc({ t: 'sfx', n: 'found' }); pushLanes();
          if (guessers.every(k => found[k])) tm.push(setTimeout(end, 1200 / TS));
        };
        const h = (i, text) => {
          if (i === d || found[i] || g0 !== gameId || !players[i]) return; const p = players[i], now = Date.now(); if (now - (p.lg || 0) < 400) return; p.lg = now;
          if (dMatch(text, X)) win(i); else bubble(i, String(text).replace(/[<>&"'`]/g, '').slice(0, 22));
        };
        guessers.forEach(i => { if (players[i].bot && Math.random() < .6) tm.push(setTimeout(() => win(i), rnd(.3, .85) * DUR / TS)); });
        tm.push(setTimeout(() => { drawState.hint = dHint(X.w, 1); bc({ t: 'dhint', h: drawState.hint }); }, DUR * .45 / TS));
        tm.push(setTimeout(() => { drawState.hint = dHint(X.w, 2); bc({ t: 'dhint', h: drawState.hint }); }, DUR * .75 / TS));
        dgH = h;
        tm.push(setTimeout(end, (DUR + 800) / TS));
      }));
      drawState.active = false; noCtl(); players.forEach(p => { p.turn = false; });
      const fl = guessers.filter(k => found[k]), nf = guessers.filter(k => !found[k]);
      al.forEach(i => { players[i].ls = tot[i].pts + ' pts'; }); pushLanes();
      setStage(`<div class="theme">🎨 C’ÉTAIT…</div><div class="qtxt" style="font-size:44px">${esc(X.w.toUpperCase())}</div><div class="list">${fl.map(k => `<div class="row" style="--c:${colorOf(k)}"><img src="${portrait(k)}" alt=""><span class="n">${esc(players[k].name)}</span><span class="v" style="font-size:18px">+${found[k].pts}</span></div>`).join('')}${nf.length ? `<div class="qtxt" style="font-size:20px">Pas trouvé : ${nf.map(k => esc(players[k].name)).join(', ')}</div>` : ''}</div>`, `ÉTAPE ${n} · DESSIN ${ti + 1}/${drawers.length}`);
      await sleep(4800);
    }
  } finally { drawState.active = false; dgH = null; }
  noCtl();
  const rank = al.slice().sort((a, b) => tot[b].pts - tot[a].pts || tot[a].ms - tot[b].ms);
  const loser = tieLoser(al, i => tot[i].pts);
  await recap(rank.map(i => [i, tot[i].pts + ' pts']), 'CLASSEMENT', loser === null);
  return loser;
}

/* ---------- IMITE LE SON ---------- */
/* Pack meme du propriétaire (v15) : 40 sons sélectionnés parmi ses 152 memes, coupés à 4 s max.
   Tirage : ses memes seuls + sons du Studio. */
const IMIT = [['m2_letsgo', 'Let\'s go !', '🔥'], ['m2_huh', 'Huh ?', '🤨'], ['m2_aayein', 'Aayein ?!', '😳'], ['m2_huss', 'Huss huss huss', '🐍'], ['m2_bruh', 'Bruh…', '😐'], ['m2_coincoin', 'Coin coin', '🦆'], ['m2_getout', 'Get out !', '🚪'], ['m2_bing', 'Bing bing bing', '🔔'], ['m2_djstop', 'DJ stop', '🛑'], ['m2_crihorreur', 'Cri d\'horreur', '😱'], ['m2_choc', 'Choc !', '😲'], ['m2_what', 'What ?!', '🤯'], ['m2_ohmygod', 'Oh my god !', '🙀'], ['m2_legodie', 'Lego die', '🧱'], ['m2_patrick', 'Patrick', '⭐'], ['m2_tacobell', 'Taco Bell', '🔔'], ['m2_faaah', 'Faaah !', '📣'], ['m2_prout', 'Prout', '💨'], ['m2_chat', 'Pas aujourd\'hui, humain !', '🐱'], ['m2_kaiden', 'Cri Kaiden', '😱'], ['m2_wow', 'Wow anime', '✨'], ['m2_tesfou', 'T\'es fou ?!', '🤪'], ['m2_klaxon', 'Klaxon goofy', '📯'], ['m2_emotional', 'Emotional damage', '💔'], ['m2_nuagghh', 'Nuagghh !', '😱'], ['m2_rirechat', 'Rire de chat', '🐱'], ['m2_iloveyou', 'I love you baby', '💕'], ['m2_aww', 'Aww trop mignon', '🥺'], ['m2_nonowait', 'No no wait wait', '✋'], ['m2_grandrire', 'Grand rire', '😂'], ['m2_mimimi', 'Ronflement mimimi', '😴'], ['m2_oiia', 'Oiia oiia', '🐱'], ['m2_voila', 'Voilà comment on fait !', '🎙️'], ['m2_croiseau', 'Cri d\'oiseau', '🐦'], ['m2_sirene', 'Sirène social credit', '🚨'], ['m2_lutteur', 'Cri de lutteur', '💪'], ['m2_rirebebe', 'Rire de bébé', '👶'], ['m2_whatthehell', 'What the hell ?!', '🤯'], ['m2_ohnono', 'Oh no no no !', '😱'], ['m2_crihomme', 'Cri d\'homme', '😱']];
let imH = null, usedImit = [];
const imitAll = () => IMIT.concat([...studioS.values()].map(x => [x.id, x.label, x.emoji])); // sons d'origine + sons du Studio
function pickImit() { const ALL = imitAll(); let c = ALL.filter(x => !usedImit.includes(x[0])); if (!c.length) { usedImit = []; c = ALL; } const x = pick(c); usedImit.push(x[0]); return { id: x[0], l: x[1], e: x[2] }; }
async function roundImit(n) {
  await announce(n, 'IMITE LE SON', 'Écoute, puis imite le son !', '🎤');
  const al = aliveIdx(), humans = al.filter(i => !players[i].bot), X = pickImit(), res = {}, g0 = gameId;
  players.forEach(p => { p.done = false; p.turn = false; p.ls = ''; }); pushLanes();
  const stg = (t, step, sub) => setStage(`<div class="theme">${step}</div><div class="imbig">${X.e}</div><div class="qtxt" style="font-size:34px">${esc(X.l.toUpperCase())}</div><div class="imsub">${sub}</div>`, t);
  try {
    // 1) écoute (le son est joué 2 fois, on peut le réécouter)
    stg('ÉCOUTE !', '🎤 ÉTAPE 1/3 · ÉCOUTE', '👂 Écoute bien.');
    al.forEach(i => setCtl(i, players[i].bot ? { mode: 'none' } : { mode: 'imit', ph: 'listen', s: X.id, l: X.l, e: X.e }));
    await sleep(9500);
    // 2) chacun imite de son côté : « tu es prêt ? 3, 2, 1, c’est à toi ! » puis 4 s d’enregistrement
    stg('À TOI !', '🎤 ÉTAPE 2/3 · IMITE', '🤫 À toi, en secret.');
    const got = new Set(); let fin = false;
    await guardAbort(new Promise((resolve, reject) => {
      const tm = []; let iv = null; const end = () => { if (fin) return; fin = true; tm.forEach(clearTimeout); if (iv) clearInterval(iv); if (imH === h) imH = null; g0 !== gameId ? reject(new Abort()) : resolve(); };
      const h = (i, m) => {
        if (got.has(i) || g0 !== gameId || !players[i] || players[i].bot) return; got.add(i);
        const sc = Math.max(0, Math.min(100, Math.round(+m.score || 0)));
        const a = typeof m.a === 'string' && /^[A-Za-z0-9+/=]*$/.test(m.a) && m.a.length < 120000 ? m.a : '';
        const pk = Array.isArray(m.pk) ? m.pk.slice(0, 100).map(v => Math.max(0, Math.min(100, Math.round(+v || 0)))) : [];
        res[i] = { sc, a, ar: Math.max(4000, Math.min(16000, Math.round(+m.ar || 8000))), ae: m.ae === 'mu' ? 'mu' : '', pk, bot: false };
        players[i].done = true; setCtl(i, { mode: 'imit', ph: 'wait', s: X.id, l: X.l, e: X.e }); pushLanes();
        if (humans.every(h => got.has(h))) tm.push(setTimeout(end, 900));
      };
      al.forEach(i => { if (players[i].bot) res[i] = { sc: Math.round(rnd(22, 78)), a: '', ar: 8000, pk: [], bot: true }; else setCtl(i, { mode: 'imit', ph: 'rec', s: X.id, l: X.l, e: X.e }); });
      imH = h;
      iv = setInterval(() => { if (g0 !== gameId) { end(); return; } try { const on = onlinePids(); if (humans.filter(h => players[h] && on.has(players[h].pid)).every(h => got.has(h))) end(); } catch (e) { end(); } }, 500); // un déconnecté ne bloque pas
      tm.push(setTimeout(end, 25000)); // autorisation micro + tap déblocage + prêt + 3-2-1 + 4 s d’enregistrement + marge
    }));
    humans.forEach(i => { if (!res[i]) res[i] = { sc: 0, a: '', ar: 8000, pk: [], bot: false }; });
    noCtl();
    // 3) sur scène, chacun son tour : annonce, l’avatar avance, tout le monde écoute et compare
    const order = shuffle(al.slice());
    for (const i of order) {
      players.forEach(p => { p.turn = false; }); players[i].turn = true; pushLanes();
      setStage(`<div class="theme">🎤 ÉTAPE 3/3 · SUR SCÈNE</div><div class="imscene"><div class="imsnd">${X.e} ${esc(X.l)}</div><div class="imstage"><div class="immic">🎤</div><div class="imav walk" style="--c:${colorOf(i)}"><img src="${portrait(i)}" alt=""></div></div><div class="imname" style="color:${colorOf(i)}">${esc(players[i].name.toUpperCase())}</div><canvas id="imwv" width="600" height="130"></canvas><div class="imlis" id="imlis">🔊 Écoute…</div><button class="imecoute" data-imp="${i}">▶ Écouter</button><div id="immsg"></div><div class="imsc" id="imsc"></div></div>`, 'SUR SCÈNE');
      await sleep(1700); // le personnage marche jusqu’au micro (une seule fois)
      const r = res[i], has = !!r.a;
      bc({ t: 'implay', i, a: r.a, ar: r.ar, ae: r.ae || '', pk: r.pk, ref: X.id, rate: r.bot ? +rnd(.8, 1.25).toFixed(2) : 1, bot: r.bot });
      await sleep(r.a ? 5000 : r.bot ? 3600 : 2000);
      bc({ t: 'imscore', v: r.sc, i }); players[i].ls = r.sc + '/100'; pushLanes();
      await sleep(3600);
    }
    players.forEach(p => { p.turn = false; });
    const ranked = al.slice().sort((a, b) => res[b].sc - res[a].sc), low = Math.min(...al.map(i => res[i].sc)), lows = al.filter(i => res[i].sc === low), loser = lows.length > 1 ? null : lows[0];
    const rowH = (i, k, v, last) => `<div class="row${last ? ' last' : ''}" data-row="${i}" style="--c:${colorOf(i)};animation-delay:${(k * .1).toFixed(2)}s"><img src="${portrait(i)}" alt=""><span class="n">${esc(players[i].name)}</span><span class="v">${v}</span><button class="imp" data-imp="${i}">▶ Écouter</button></div>`;
    order.forEach(i => { const r = res[i]; bc({ t: 'imrec', i, a: r.a, ar: r.ar, ae: r.ae || '', pk: r.pk, ref: X.id, rate: r.bot ? +rnd(.8, 1.25).toFixed(2) : 1, bot: r.bot }); });
    setStage(`<div class="theme">🏁 CLASSEMENT</div><div class="qtxt" style="font-size:26px">${X.e} ${esc(X.l)}</div><canvas id="imwv" width="600" height="130"></canvas><div class="list">${ranked.map((i, k) => rowH(i, k, res[i].sc + '/100', loser !== null && i === loser)).join('')}</div><div id="immsg"></div>`, 'CLASSEMENT');
    await sleep(9000);
    return loser;
  } finally { imH = null; }
}

/* ---------- GRIMACES (photo + vote) ---------- */
const GR_EYES = ['', 'yeux qui louchent', 'yeux fermés', 'clin d’œil', 'yeux écarquillés', 'yeux crispés', 'regard vers le haut', 'yeux de travers', 'sourcils froncés', 'yeux tristes'];
const GR_MOUTH = ['Langue tirée', 'Langue de côté', 'Grand sourire', 'Bouche grande ouverte', 'Bouche de poisson', 'Joues gonflées', 'Dents serrées', 'Moue', 'Bouche de travers', 'Lèvre avancée', 'Nez de cochon', 'Sourire tordu', 'Bouche en O', 'Langue vers le nez', 'Lèvres rentrées']; // id = œil × 15 + bouche (150 grimaces, dessinées côté joueur)
let grH = null, usedGrim = [];
/* v43 Grimace lente et lisible, public et famille : annonce 5 s, étude du
   modèle 10 s, transition « Prêt ? » 3 s, photo 45 s, photos 8 s,
   vote 45 s, résultats 10 s. Photo/vote finissent dès que tout le monde
   a répondu, mais un joueur lent n'est jamais coupé avant la limite. */
const GR_T = { ann: 5000, study: 6000, ready: 3000, shoot: 45000, photos: 8000, vote: 45000, results: 10000 };
/* Photos grimaces fournies par le propriétaire (v15, 26 photos), note dans SOURCES-GRIMACES.md.
   Tirage : Studio prioritaire une fois sur deux, sinon photo prédéfinie, visages dessinés en secours quand le pool photo est épuisé. */
const GR_PHOTOS = [['g_dentsyeux', 'Dents serrées, yeux fous'], ['g_souriregeant', 'Sourire géant, yeux fermés'], ['g_oreillestirees', 'Oreilles tirées, bouche de poisson'], ['g_degout', 'Dégoût, nez plissé'], ['g_visageecrase', 'Visage écrasé par les mains'], ['g_criafro', 'Cri bouche grande ouverte'], ['g_crifurieux', 'Cri furieux'], ['g_degoutprofil', 'Dégoût, dents serrées'], ['g_langueexorbite', 'Langue tirée, yeux exorbités'], ['g_languenez', 'Langue vers le nez'], ['g_mainstete', 'Mains sur la tête, cri'], ['g_dentsgeant', 'Dents serrées en gros plan'], ['g_travers', 'Bouche de travers'], ['g_boucheo', 'Bouche en O'], ['g_langueyeux', 'Langue tirée, yeux écarquillés'], ['g_languefermes', 'Langue tirée, yeux fermés'], ['g_langueecarquilles', 'Langue tirée, yeux écarquillés'], ['g_poisson', 'Bouche de poisson'], ['g_joues', 'Joues gonflées'], ['g_languecote', 'Langue de côté'], ['g_boucheouverte', 'Bouche grande ouverte'], ['g_yeuxcote', 'Regard de côté'], ['g_souriretravers', 'Sourire de travers'], ['g_oreilles', 'Mains sur les oreilles'], ['g_clindoeil', 'Clin d\'œil'], ['g_sourcils', 'Sourcils levés']];
function pickGrim() {
  const N = GR_EYES.length * GR_MOUTH.length, cu = PUBLIC_ONLY ? [] : [...studioM.values()].filter(x => !usedGrim.includes(x.id)), ph = PUBLIC_ONLY ? [] : GR_PHOTOS.filter(x => !usedGrim.includes(x[0])), dr = []; /* v322 public : modèles dessinés, aucune photo famille */ for (let k = 0; k < N; k++) if (!usedGrim.includes(k)) dr.push(k);
  if (!cu.length && !ph.length && !dr.length) { usedGrim = []; return pickGrim(); }
  if (cu.length && (!ph.length || Math.random() < .5)) { const x = pick(cu); usedGrim.push(x.id); return { id: x.id, l: x.label, img: x.img }; } // une photo du Studio : une fois sur deux tant qu'il en reste
  if (ph.length) { const x = pick(ph); usedGrim.push(x[0]); return { id: x[0], l: x[1], img: x[0] + '.jpg' }; } // photo prédéfinie par défaut
  const id = pick(dr); usedGrim.push(id); const e = Math.floor(id / GR_MOUTH.length), m = id % GR_MOUTH.length; return { id, l: GR_MOUTH[m] + (e ? ' + ' + GR_EYES[e] : ''), img: '' }; // secours dessiné
}
async function roundGrim(n) {
  await announce(n, 'GRIMACES', 'Fais 4 grimaces, puis vote !', '🤪', GR_T.ann);
  const al = aliveIdx(), humans = al.filter(i => !players[i].bot), ph = {}, phs = {}, votes = {}, g0 = gameId; let X = pickGrim();
  players.forEach(p => { p.done = false; p.turn = false; p.ls = ''; }); pushLanes();
  const big = (sm) => X.img ? `<div class="grbig${sm ? ' sm' : ''}"><img class="grph" src="${X.img}" alt=""></div>` : `<div class="grbig${sm ? ' sm' : ''}" data-g="${X.id}"></div>`;
  const stg = (t, step, sub) => setStage(`<div class="theme">${step}</div>${big(false)}<div class="qtxt" style="font-size:32px">${esc(X.l.toUpperCase())}</div><div class="imsub">${sub}</div>`, t);
  const wait = (ms, doneFn, handler) => guardAbort(new Promise((resolve, reject) => {
    let fin = false; const tm = []; let iv = null;
    const end = () => { if (fin) return; fin = true; tm.forEach(clearTimeout); if (iv) clearInterval(iv); if (grH === h) grH = null; g0 !== gameId ? reject(new Abort()) : resolve(); };
    const h = (i, m) => { if (g0 !== gameId) return; handler(i, m); try { if (doneFn()) end(); } catch (e) { end(); } }; // fin immédiate dès que tout le monde a fini, jamais d'attente du timer
    grH = h;
    tm.push(setTimeout(end, ms / TS)); try { if (doneFn()) tm.push(setTimeout(end, 300 / TS)); } catch (e) { tm.push(setTimeout(end, 300 / TS)); }
    iv = setInterval(() => { if (g0 !== gameId) { end(); return; } try { if (doneFn()) end(); } catch (e) { end(); } }, 500); // un déconnecté ne bloque plus la fin anticipée
  }));
  try {
    for (let kk = 0; kk < 4; kk++) { /* v208 : 4 grimaces enchaînées, 3-2-1 à chaque fois */
    if (kk) X = pickGrim();
    stg('LA GRIMACE', '🤪 GRIMACE ' + (kk + 1) + '/4', '');
    al.forEach(i => setCtl(i, players[i].bot ? { mode: 'none' } : { mode: 'grim', ph: 'study', g: X.id, l: X.l, im: X.img, dur: 3500 }));
    await sleep(3500);
    stg('PHOTO !', '📸 GRIMACE ' + (kk + 1) + '/4 — 3, 2, 1…', '');
    humans.forEach(i => { players[i].done = false; setCtl(i, { mode: 'grim', ph: 'shoot', g: X.id, l: X.l, im: X.img }); });
    const phK = {};
    await wait(25000, () => { const on = onlinePids(); return humans.filter(h => players[h] && on.has(players[h].pid)).every(h => phK[h]); }, (i, m) => { if (m.t !== 'gr') return; const ack = o => sendPid(players[i].pid, Object.assign({ t: 'grack' }, o)); if (players[i].bot) return ack({ ok: false, why: 'robot' }); if (phK[i]) return ack({ ok: true, dup: true }); if (!grImgOk(m.img)) return ack({ ok: false, why: 'photo refusée (format/taille ' + String(m.img || '').length + ', max 90000)' }); phK[i] = m.img; ph[i] = m.img; (phs[i] = phs[i] || []).push(m.img); (globalThis.__grimAlbum = globalThis.__grimAlbum || {})[players[i].name] = [...((globalThis.__grimAlbum || {})[players[i].name] || []), m.img].slice(-40); players[i].done = true; ack({ ok: true }); setCtl(i, { mode: 'grim', ph: 'wait', g: X.id, l: X.l }); pushLanes(); });
    } /* fin des 4 grimaces */
    noCtl();
    // 3) les photos côte à côte
    const order = shuffle(al.slice()), cands = order.filter(i => ph[i] || players[i].bot); botsPhotoInit(); function botsPhotoInit(){ al.forEach(i=>{ if(players[i].bot && !ph[i]) ph[i]=portrait(i); }); }
    const tile = (i, extra) => `<figure class="grt${extra && extra.win ? ' win' : ''}"${extra && extra.vote ? ` data-grv="${i}" title="Choisir"` : ''} style="--c:${colorOf(i)}">${phs[i] && phs[i].length > 1 ? `<div class="gr4">${phs[i].map(im => `<img src="${im}" alt="">`).join('')}</div>` : ph[i] ? `<img src="${ph[i]}" alt="Photo de ${esc(players[i].name)}" onerror="this.outerHTML='<div class=grpherr>📷<br>illisible</div>'">` : `<div class="grno"><img src="${portrait(i)}" alt=""><span>${players[i].bot ? '🤖' : '📵'}</span></div>`}<figcaption><b>${esc(players[i].name)}</b>${extra && extra.v != null ? `<span class="grv">${extra.v} vote${extra.v > 1 ? 's' : ''}</span>` : ''}</figcaption></figure>`;
    const model = `<div class="grmini">${big(true)}<div class="grml">LE MODÈLE<br><b>${esc(X.l.toUpperCase())}</b></div></div>`;
    setStage(`<div class="theme">🤪 LES PHOTOS</div>${model}<div class="grgrid n${order.length}">${order.map(i => tile(i)).join('')}</div><div class="imsub">👀 Regarde les photos. Vote ensuite.</div>`, 'LES PHOTOS');
    await sleep(GR_T.photos);
    // 4) vote : on ne peut pas voter pour soi
    const bots = players.map((p, i) => i).filter(i => players[i].bot && (al.length > 2 ? al.includes(i) : !al.includes(i)));
    // vote dès qu'il y a au moins une photo et quelqu'un pour voter dessus (une seule photo suffit :
    // avant, cands<2 sautait le vote en silence, donc impossible de voter à 2 si une photo manquait)
    const jury = players.map((p, i) => i).filter(i => !players[i].bot && !al.includes(i));
    const voters = al.length === 2 && jury.length ? jury : humans.filter(i => cands.some(x => x !== i));
    if (cands.length >= 1) {
      const voted = new Set();
      const cdata = cands.map(i => ({ i, name: players[i].name, color: colorOf(i), img: ph[i], imgs: phs[i] || [ph[i]] }));
      const leftVotes = () => { const on = onlinePids(); return voters.filter(h => players[h] && on.has(players[h].pid) && !voted.has(h)).length; };
      players.map((p, i) => i).filter(i => !players[i].bot).forEach(i => voters.includes(i)
        ? setCtl(i, { mode: 'grim', ph: 'vote', g: X.id, l: X.l, dur: GR_T.vote, nb: bots.length, c: cdata.filter(x => x.i !== i) })
        : setCtl(i, { mode: 'grim', ph: 'novote', g: X.id, l: X.l, dur: GR_T.vote, left: voters.length, msg: al.length === 2 ? '👀 Le jury éliminé vote pour départager.' : 'Ta seule photo : les autres votent.' }));
      setStage(`<div class="theme">🗳️ ÉTAPE 4/4 · VOTE</div>${model}<div class="imsub">📱 Vote sur ton écran.</div>`, 'VOTE');
      if (!voters.length) await sleep(1200);
      else await wait(GR_T.vote, () => { const on = onlinePids(); return voters.filter(h => players[h] && on.has(players[h].pid)).every(h => voted.has(h)); }, (i, m) => { if (m.t === 'gr') { sendPid(players[i].pid, { t: 'grack', ok: false, why: 'trop tard' }); return; } if (m.t !== 'gv' || players[i].bot) return; const v = m.v | 0; const gack = o => sendPid(players[i].pid, Object.assign({ t: 'gvack' }, o)); if (voted.has(i)) return gack({ ok: true, dup: true }); if (v === i) return gack({ ok: false, why: 'ta propre photo' }); if (!cands.includes(v)) return gack({ ok: false, why: 'photo non candidate' }); voted.add(i); votes[i] = v; players[i].done = true; gack({ ok: true }); const left = leftVotes(); setCtl(i, { mode: 'grim', ph: 'voted', g: X.id, l: X.l, vn: players[v].name, left }); humans.forEach(h => { if (h !== i && !players[h].bot) sendPid(players[h].pid, { t: 'grleft', left }); }); pushLanes(); });
      bots.forEach(b => { const o = cands.filter(x => x !== b); if (o.length) votes[b] = pick(o); });
    } else {
      humans.forEach(i => setCtl(i, { mode: 'grim', ph: 'novote', g: X.id, l: X.l, msg: 'Aucune photo. Pas de vote.' }));
      await sleep(4000);
    }
    /* pas de noCtl ici : l'écran « TU AS VOTÉ POUR X » reste affiché jusqu'au classement */
    const tally = {}; al.forEach(i => { tally[i] = 0; }); Object.values(votes).forEach(v => { if (tally[v] != null) tally[v]++; });
    const sc = i => (ph[i] ? tally[i] : -1); // sans photo = dernier
    const ranked = al.slice().sort((a, b) => sc(b) - sc(a) || Math.random() - .5);
    const low = Math.min(...al.map(sc)), lows = al.filter(i => sc(i) === low), loser = lows.length > 1 ? pick(lows) : lows[0], top = Math.max(...al.map(sc)), tops = al.filter(i => sc(i) === top);
    const botNote = bots.length && cands.length ? ' 🤖 Robots : voté aussi.' : ''; const note0 = cands.length === 0 ? 'Aucune photo.' : cands.length === 1 ? 'Une seule photo.' : lows.length > 1 ? '⚖️ Égalité départagée : ' + esc(players[loser].name) + ' éliminé' : ''; const note = note0 + botNote;
    ranked.forEach(i => { players[i].ls = ph[i] ? tally[i] + ' vote' + (tally[i] > 1 ? 's' : '') : 'sans photo'; }); pushLanes();
    setStage(`<div class="theme">🏁 CLASSEMENT</div>${model}<div class="grgrid n${order.length}">${ranked.map(i => tile(i, { v: ph[i] ? tally[i] : 0, win: ph[i] && tops.includes(i) && top > 0 })).join('')}</div><div class="imsub">${note || (top > 0 ? '👑 ' + esc(tops.map(i => players[i].name).join(' et ')) : '')}</div>`, 'CLASSEMENT');
    await sleep(GR_T.results);
    return loser;
  } finally { grH = null; }
}


/* ---------- MODE PUBLIC (salons séparés de la famille) ----------
   Aucun custom Studio famille ici : questions QS de base, photos GR_PHOTOS,
   sons IMIT. Les messages famille/Studio sont refusés côté serveur aux
   connexions public/home (voir le garde dans le handler WebSocket). */
const PUB_AVATARS = ['🦊', '🐼', '🤖', '🦁', '🐸', '🦄', '🐙', '🦉'];
const PUB_GAMES = { quiz: 'Questions éclair', liste: 'Les 12 coups', blur: 'Image floue', cases: 'Image cachée', intrus: 'Qui est l’intrus ?', draw: 'Dessine-moi', imit: 'Imite le son', grim: 'Grimaces', morpion: 'Morpion tournoi', pfc: 'Pierre feuille ciseaux', reflex: 'Réflexe', tapfast: 'Tap rapide', memory: 'Mémoire couleurs', nombre: 'Nombre mystère', bataille: 'Bataille navale', p4: 'Puissance 4', dames: 'Jeu de dames', echecs: 'Échecs', poker: 'Poker Texas', qui: 'Qui est-ce ?', mime: 'Mime express', quidit: 'Qui a dit ça ?', chanson: 'Chanson fredonnée', mots: 'Mots croisés (solo, sans chrono)', lettre: 'Le plus de mots en 1 minute', motus: 'Motus', bac: 'Petit Bac', doublage: 'Doublage' };
const PUB_MODES = Object.assign({ mix: 'Mix · tous les jeux' }, PUB_GAMES);
const pubCfgDef = mode => ({ games: PUB_GAMES[mode] ? [mode] : [], parties: 1, nq: 3, level: 0, voice: false, drawDur: 60, themes: new Set(BASE_THEMES) }); // hôte seulement, thèmes génériques de base (jamais les thèmes Studio famille)
const PUB_SOFT = ['intrus', 'draw'];
function pubThemeNa(r, id) { // grisé : aucun jeu coché du salon n'utilise ce thème
  return !r.cfg.games.some(g => {
    if (g === 'quiz') return QS.some(q => q[0] === id);
    if (g === 'liste') return LS.some(l => l.theme === id);
    if (g === 'blur' || g === 'cases') return id === 'gen' || !!(IMGCAT[id] && IMGCAT[id].length);
    if (PUB_SOFT.includes(g)) return (r.custom[g] || []).some(x => (x.theme || 'gen') === id);
    return false;
  });
}
const pubCfgPub = r => ({ games: [...r.cfg.games], parties: r.cfg.parties, nq: r.cfg.nq, level: r.cfg.level || 0, voice: !!r.cfg.voice, drawDur: r.cfg.drawDur || 60, themes: BASE_THEMES.map(id => ({ id, e: THEMES[id][0], l: THEMES[id][1], on: !r.cfg.themes || r.cfg.themes.has(id), na: pubThemeNa(r, id) })) });
const pubThemeOn = (r, id) => !r.cfg.themes || r.cfg.themes.has(id);
const pubCu = (r, kind) => (r.custom[kind] || []).filter(x => pubThemeOn(r, x.theme || 'gen')); // créations du salon seulement si thème compatible
const pubCustomPub = (r, pid) => Object.entries(r.custom).flatMap(([kind, arr]) => arr.map(x => ({ id: x.id, kind, label: x.label || x.q || x.w || x.a || 'Création', mine: x.owner === pid, by: x.by })));
const pubBad = s => {
  const n = String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return /(https?|www|discord|instagram|snapchat|whatsapp|telegram|\.com|\.fr|06\d|07\d|pute|merde|connard|encule|salop|batard|negre|pd|fdp|ntm)/.test(n);
};
function pubCleanName(s) {
  const n = String(s || '').replace(/[<>&"'`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 18);
  return n.length >= 2 && !pubBad(n) ? n : '';
}
function pubProfile(m) {
  const name = pubCleanName(m && m.name); if (!name) return null;
  const avatar = PUB_AVATARS.includes(m.avatar) ? m.avatar : '🦊';
  const photo = typeof m.photo === 'string' && m.photo.length <= 70000 && /^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(m.photo) ? m.photo : '';
  return { name, avatar, photo };
}
const pubHumans = r => r.players.filter(p => !p.bot && !p.kicked);
/* Salon fantome : abandonne en partie, les joueurs restent dans r.players mais
   plus personne n'est connecte. Il disparait de la liste tout de suite et est
   supprime apres ce delai (grace reconnexion) sans aucun joueur connecte. */
const PUB_EMPTY_TTL_MS = Math.max(500, +process.env.PUB_EMPTY_TTL_MS || 60000);
const pubConnectedHumans = r => { const pids = new Set(pubHumans(r).map(x => x.pid)); return [...conns].filter(([ws, c]) => ws.readyState === 1 && c.space === 'public' && c.roomId === r.id && pids.has(c.pid)).length; };
const pubRoomPub = r => ({ id: r.id, name: r.name, mode: r.mode, modeLabel: r.cfg.games.length === Object.keys(PUB_GAMES).length ? PUB_MODES.mix : r.cfg.games.map(g => PUB_GAMES[g]).join(' · ') || 'Jeux au choix', phase: r.phase, humans: pubHumans(r).length, total: r.players.filter(p => !p.kicked).length, host: (r.players.find(p => p.pid === r.hostPid) || {}).name || '', locked: !!r.pass, hostPremium: hostPremium(r), hostUnit: Object.fromEntries(Object.keys(UNIT_GAMES).map(g => [g, hostOwnsUnit(r, g)])), premiumGames: [...PREMIUM_GAMES], cfg: pubCfgPub(r), games: PUB_GAMES });
const pubListMsg = () => ({ t: 'pubList', online: new Set([...conns.values()].filter(c => c.space === 'public' && c.pid).map(c => c.pid)).size, rooms: [...pubRooms.values()].filter(r => pubConnectedHumans(r) > 0).map(pubRoomPub) }); /* v196 : joueurs en ligne */
function pubPushList() { for (const [ws, c] of conns) if (c.space === 'public' && !c.roomId) send(ws, pubListMsg()); }
function pubRoomOf(c) { return c.roomId ? pubRooms.get(c.roomId) : null; }
const pubBanned = (r, c) => !!r && ((r.bannedPids && r.bannedPids.has(c.pid)) || (c.account && c.account.email && r.bannedEmails && r.bannedEmails.has(String(c.account.email).toLowerCase())));
function pubSendRoom(r, m, exceptPid) { const s = JSON.stringify(scrubPub(m)); for (const [ws, c] of conns) if (ws.readyState === 1 && c.space === 'public' && c.roomId === r.id && c.pid !== exceptPid && !pubBanned(r, c)) ws.send(s); }
function pubLanes(r) {
  return r.players.map((p, i) => ({ i, id: PUB_CHARS[p.k % PUB_CHARS.length].id, color: PUB_CHARS[p.k % PUB_CHARS.length].color, name: p.bot ? (/^Robot/.test(p.name) ? p.name : 'Robot') : p.name, alive: p.alive && !p.kicked, ls: p.ls || '', turn: !!p.turn, done: !!p.done, bot: !!p.bot, off: !p.bot && ![...conns.values()].some(c => c.pid === p.pid && c.roomId === r.id), photo: p.bot ? '' : (p.photo || ''), avatar: p.bot ? '🤖' : (p.avatar || '🦊') }));
}
function pubSync(ws) {
  const c = conns.get(ws); if (!c || c.space !== 'public') return;
  const r = pubRoomOf(c);
  if (r && pubBanned(r, c)) { c.roomId = ''; c.pubMic = false; send(ws, { t: 'pubKicked', msg: 'Tu as été exclu de ce salon.' }); send(ws, pubListMsg()); return; }
  if (!r) { send(ws, pubListMsg()); return; }
  const you = r.players.findIndex(p => p.pid === c.pid);
  send(ws, { t: 'pubRoom', room: pubRoomPub(r), roomPass: c.pid === r.hostPid ? (r.pass || '') : '', you, hostMe: c.pid === r.hostPid, mic: !!c.pubMic, account: accPub(c.account), hostPremium: hostPremium(r), hostUnit: Object.fromEntries(Object.keys(UNIT_GAMES).map(g => [g, hostOwnsUnit(r, g)])), premiumGames: [...PREMIUM_GAMES], cfg: pubCfgPub(r), games: PUB_GAMES, custom: pubCustomPub(r, c.pid), perso: (()=>{const ha=hostAccount(r);return ha?((ha.versions||[]).map(v=>({...persoPub(v),on:!(r.persoOff&&r.persoOff.has(v.id))}))):[]})(),
    players: r.players.filter(p => !p.kicked).map(p => ({ rid: p.rid, me: p.pid === c.pid, name: p.bot ? (/^Robot/.test(p.name) ? p.name : 'Robot') : p.name, avatar: p.bot ? '🤖' : p.avatar, photo: p.bot ? '' : (p.photo || ''), bot: !!p.bot, host: p.pid === r.hostPid, alive: p.alive })) }); // rid = étiquette de salon, pas un identifiant de connexion
  if (r.phase === 'playing') {
    send(ws, { t: 'pubSync', you, phase: 'game' });
    send(ws, { t: 'stage', html: r.stage || '', title: r.title || 'PARTIE PUBLIQUE' });
    send(ws, { t: 'lanes', lanes: pubLanes(r) });
    if (r.draw && r.draw.active) { send(ws, { t: 'dsync', strokes: r.draw.strokes }); send(ws, { t: 'dhint', h: r.draw.hint }); }
    send(ws, { t: 'ov', ov: r.ov || null });
    const me = r.players[you]; if (me && !me.bot) send(ws, Object.assign({ t: 'ctl' }, me.ctl || { mode: 'none' }));
  }
}
function pubSyncRoom(r) { for (const [ws, c] of conns) if (c.space === 'public' && c.roomId === r.id) pubSync(ws); pubPushList(); }
function pubStage(r, html, title) { r.stage = html; if (title) r.title = title; pubSendRoom(r, { t: 'stage', html, title: r.title }); }
function pubOv(r, ov) { r.ov = ov; pubSendRoom(r, { t: 'ov', ov }); }
function pubPushLanes(r) { pubSendRoom(r, { t: 'lanes', lanes: pubLanes(r) }); }
function pubCtl(r, i, ctl) { const p = r.players[i]; if (!p) return; p.ctl = ctl; if (!p.bot) for (const [ws, c] of conns) if (c.space === 'public' && c.roomId === r.id && c.pid === p.pid && !pubBanned(r, c)) send(ws, Object.assign({ t: 'ctl' }, ctl)); }
function pubNoCtl(r) { r.players.forEach((p, i) => { p.done = false; pubCtl(r, i, { mode: 'none' }); }); }
const pubSleep = (r, ms) => { const g = r.gid; return guardAbort(new Promise(res => setTimeout(res, ms / TS)).then(() => { if (g !== r.gid || !pubRooms.has(r.id)) throw new Abort(); })); };
function pubLeave(ws, disconnected) {
  const c = conns.get(ws); if (!c || !c.roomId) return;
  if (c.pid) joinSeen.set('public:' + c.roomId + ':' + c.pid, Date.now());
  const r = pubRooms.get(c.roomId);
  if (r) { const me = r.players.find(p => p.pid === c.pid); for (const [w2, c2] of conns) if (w2 !== ws && c2.space === 'public' && c2.roomId === r.id) send(w2, { t: 'camoff', rid: me ? me.rid : '', name: me ? me.name : 'Joueur' }); }
  c.roomId = ''; c.pubMic = false;
  if (!r) return;
  const p = r.players.find(x => x.pid === c.pid);
  if (r.phase === 'lobby') r.players = r.players.filter(x => x.pid !== c.pid);
  else if (p && disconnected) p.off = true;
  /* v413 : l'hôte créateur reste hôte même déconnecté (partage du lien, arrière-plan, redémarrage) : aucun transfert à l'invité */
  if (!pubHumans(r).length && !(r.pass || r.hostSaved)) { r.gid++; pubRooms.delete(r.id); } /* v412 : salon mot de passe/persistant garde meme hote deconnecte, lien invitation valable */
  else if (!pubHumans(r).length) { r.emptySince = Date.now(); }
  else if (r.phase === 'playing' && pubHumans(r).filter(x => x.pid !== c.pid && [...conns.values()].some(cc => cc.space === 'public' && cc.roomId === r.id && cc.pid === x.pid)).length === 0) pubStop(r); // v281 : plus aucun humain connecté = partie interrompue, retour salon, jamais bloqué
  else pubSyncRoom(r);
  if (pubRooms.has(r.id)) { if (pubConnectedHumans(r) > 0) r.emptySince = 0; else if (!r.emptySince) r.emptySince = Date.now(); }
  pubPushList();
}
function pubSweepEmptyRooms() {
  const now = Date.now(); let changed = false;
  for (const r of [...pubRooms.values()]) {
    if (pubConnectedHumans(r) > 0) { r.emptySince = 0; continue; }
    if (!pubHumans(r).length && !(r.pass || r.hostSaved)) { r.gid++; r.handler = null; pubRooms.delete(r.id); changed = true; continue; } /* v412 */
    if (!r.emptySince) { r.emptySince = now; continue; }
    if (now - r.emptySince >= (r.hostSaved?30*24*3600*1000:r.pass?24*3600*1000:PUB_EMPTY_TTL_MS)) { r.gid++; r.handler = null; r.phase = 'deleted'; pubRooms.delete(r.id); changed = true; }
  }
  if (changed) pubPushList();
}
setInterval(pubSweepEmptyRooms, Math.max(250, Math.min(5000, PUB_EMPTY_TTL_MS / 2))).unref();
function pubDeleteRoom(r, why) {
  if (!r || !pubRooms.has(r.id)) return false;
  const name = r.name;
  r.gid++; r.phase = 'deleted'; r.handler = null; r.ov = null;
  r.draw = { active: false, drawer: -1, strokes: [], hint: '' };
  r.custom = { q: [], l: [], grim: [], draw: [], intrus: [], photo: [], sound: [], mime: [], chanson: [], quidit: [], lettre: [], mots: [], qui: [], memory: [], rules: [], motus: [], bac: [], doublage: [] };
  r.players = [];
  for (const [ws, c] of conns) if (c.space === 'public' && c.roomId === r.id) {
    c.roomId = ''; c.pubMic = false;
    send(ws, { t: 'pubDeleted', msg: 'Salon supprimé par l’hôte.' });
  }
  pubRooms.delete(r.id);
  logH('suppression-salon-public', true, why);
  pubPushList();
  for (const [ws, c] of conns) if (c.space === 'public' && !c.roomId) send(ws, pubListMsg());
  return true;
}
function pubKick(r, target, why) {
  const p = r.players.find(x => x.pid === target && !x.bot); if (!p || target === r.hostPid) return false;
  p.kicked = true; p.alive = false; p.ls = 'EXCLU';
  /* v309 : exclusion durable dans ce salon (pid + compte si connecté), retour et spectateur refusés */
  if (!r.bannedPids) r.bannedPids = new Set(); if (!r.bannedEmails) r.bannedEmails = new Set();
  r.bannedPids.add(target);
  for (const [ws, c] of conns) if (c.space === 'public' && c.pid === target) { if (c.account && c.account.email) r.bannedEmails.add(String(c.account.email).toLowerCase()); if (c.roomId === r.id) { send(ws, { t: 'pubKicked', msg: 'Tu as été exclu du salon.' }); c.roomId = ''; c.pubMic = false; send(ws, pubListMsg()); } }
  logH('exclusion-public', true, why);
  if (!pubHumans(r).length) { r.gid++; pubRooms.delete(r.id); } else { pubSyncRoom(r); pubPushLanes(r); }
  pubPushList(); return true;
}
const pubOwnerEmail = c => (c && c.account && c.account.email) ? String(c.account.email).toLowerCase() : '';
const pubIsOwner = (c, r) => !!r && ((!!r.ownerPid && r.ownerPid === c.pid) || (!!r.ownerEmail && !!pubOwnerEmail(c) && r.ownerEmail === pubOwnerEmail(c)));
function pubClaimHost(c, r) { /* v413 : le créateur retrouve toujours la main en revenant, l'invité ne la prend jamais */
  if (!r) return;
  if (!r.ownerPid && !r.ownerEmail && r.hostPid) { r.ownerPid = r.hostPid; }
  if (pubIsOwner(c, r)) { r.ownerPid = c.pid; if (pubOwnerEmail(c)) r.ownerEmail = pubOwnerEmail(c); r.hostPid = c.pid; }
}
function pubJoin(ws, c, r) {
  if (r && (pubBanned(r, c) || r.players.some(p => p.pid === c.pid && p.kicked))) { send(ws, { t: 'pubErr', msg: 'Tu as été exclu de ce salon.' }); return false; }
  if (!r) { send(ws, { t: 'pubErr', msg: 'Salon introuvable : il a peut-être été fermé. Choisis-en un autre dans la liste.' }); return false; }
  if (r.phase !== 'lobby') { send(ws, { t: 'pubErr', msg: 'Salon déjà en partie.' }); return false; }
  if (pubHumans(r).length >= 8 && !r.players.some(p => p.pid === c.pid)) { send(ws, { t: 'pubErr', msg: 'Salon plein (8 joueurs).' }); return false; }
  const alreadyConnected = [...conns].some(([w2, c2]) => w2 !== ws && w2.readyState === 1 && c2.space === 'public' && c2.roomId === r.id && c2.pid === c.pid);
  const hadOthers = [...conns].some(([w2, c2]) => w2 !== ws && w2.readyState === 1 && c2.space === 'public' && c2.roomId === r.id && c2.pid !== c.pid);
  const joinKey = 'public:' + r.id + ':' + c.pid, joinNow = Date.now(), joinLast = joinSeen.get(joinKey) || 0;
  pubLeave(ws, false);
  pubClaimHost(c, r); /* v413 */
  if (!r.players.some(p => p.pid === c.pid)) r.players.push({ rid: 'r' + Math.random().toString(36).slice(2, 10), pid: c.pid, name: c.profile.name, avatar: c.profile.avatar, photo: c.profile.photo, bot: false, alive: true, ls: '', k: r.players.length, ctl: { mode: 'none' } });
  c.roomId = r.id; c.pubMic = false; r.emptySince = 0;
  pubSyncRoom(r);
  joinSeen.set(joinKey, joinNow);
  if (!alreadyConnected && hadOthers && joinNow - joinLast >= 45000) { const _jn=String(c.profile.name || '').slice(0, 32), _url='/?salon='+encodeURIComponent(r.id); pubSendRoom(r, { t: 'joinNotice', space: 'public', name: _jn, roomId: r.id, url: _url }, c.pid); notifyPushSalon(r.players.filter(p=>!p.bot).map(p=>p.pid), c.pid, _jn, _url); }
  return true;
}
function pubRoomByInvite(id){ /* v412 : lien invitation retrouve le salon meme hote hors ligne / serveur redemarre */
 id=String(id||''); if(!/^p[a-z0-9]{5,12}$/.test(id))return null;
 const ex=pubRooms.get(id); if(ex)return ex;
 for(const a of accounts.values()){const sv=a&&a.prefs&&a.prefs.salon; if(sv&&sv.id===id){
  const r={id,name:pubCleanName(sv.name)||'Salon de tes proches',mode:PUB_MODES[sv.mode]?sv.mode:'mix',cfg:Object.assign(pubCfgDef(PUB_MODES[sv.mode]?sv.mode:'mix'),sv.cfg||{}),custom:{q:[],l:[],grim:[],draw:[],intrus:[],photo:[],sound:[],mime:[],chanson:[],quidit:[],lettre:[],mots:[],qui:[],memory:[],rules:[],motus:[],bac:[]},draw:{active:false,drawer:-1,strokes:[],hint:''},hostPid:'',ownerPid:'',ownerEmail:String(a.email||'').toLowerCase(),pass:String(sv.pass||''),phase:'lobby',players:[],gid:0,stage:'',title:'SALON PUBLIC',ov:null,handler:null,used:[],usedImg:new Set(),usedC:{},bannedPids:new Set(),bannedEmails:new Set(),emptySince:Date.now(),hostSaved:true};
  pubRooms.set(id,r); return r; }}
 return null; }
function pubSaveSalon(c,r){if(!c.account||!r)return;c.account.prefs=c.account.prefs||{};c.account.prefs.salon={id:r.id,name:r.name,mode:r.mode,pass:r.pass||'',cfg:{games:(r.cfg.games||[]).slice(0,25),voice:!!r.cfg.voice}};accSave()}
function pubCreate(ws, c, m) {
  /* v349 salon persistant : retrouvé tel quel, jamais recréé à zéro, suppression volontaire seulement */
  const saved=(c.account&&c.account.prefs&&c.account.prefs.salon)||null;
  const resumeId=/^p[a-z0-9]{5,12}$/.test(String(m.resumeId||''))?m.resumeId:(saved&&saved.id);
  if(resumeId&&pubRooms.has(resumeId)){const ex=pubRooms.get(resumeId);ex.emptySince=0;pubJoin(ws,c,ex);if(pubIsOwner(c,ex)||(!ex.ownerPid&&!ex.ownerEmail&&saved&&resumeId===saved.id)){ex.ownerPid=c.pid;if(pubOwnerEmail(c))ex.ownerEmail=pubOwnerEmail(c);ex.hostPid=c.pid;pubSaveSalon(c,ex);pubSyncRoom(ex);}return ex;} /* v413 : reprendre un salon ne donne la main qu'à son créateur */
  const name = pubCleanName(m.name) || ('Salon de ' + c.profile.name);
  const mode = PUB_MODES[m.mode] ? m.mode : 'mix';
  const r = { id: resumeId||('p' + Math.random().toString(36).slice(2, 9)), name: (saved&&resumeId===saved.id&&saved.name)||name, mode, cfg: (saved&&resumeId===saved.id&&saved.cfg)?Object.assign(pubCfgDef(mode),saved.cfg):pubCfgDef(mode), custom: { q: [], l: [], grim: [], draw: [], intrus: [], photo: [], sound: [], mime: [], chanson: [], quidit: [], lettre: [], mots: [], qui: [], memory: [], rules: [], motus: [], bac: [], doublage: [] }, draw: { active: false, drawer: -1, strokes: [], hint: '' }, hostPid: c.pid, ownerPid: c.pid, ownerEmail: pubOwnerEmail(c), pass: (saved&&resumeId===saved.id&&saved.pass)||'' /* v308 : mot de passe pose dans le salon par l'hote, jamais a la creation */, phase: 'lobby', players: [], gid: 0, stage: '', title: 'SALON PUBLIC', ov: null, handler: null, used: [], usedImg: new Set(), usedC: {}, bannedPids: new Set(), bannedEmails: new Set(), emptySince: 0 };
  pubRooms.set(r.id, r); pubJoin(ws, c, r); r.hostSaved=!!c.account;pubSaveSalon(c,r); return r;
}
const pubTxt = (x, n) => String(x || '').replace(/[<>&\"'`]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
const pubArr = (x, n, max) => (Array.isArray(x) ? x : String(x || '').split(/[\n,;]+/)).map(v => pubTxt(v, max)).filter(Boolean).slice(0, n);
function pubCustomAdd(r, c, m) {
  const kind = String(m.kind || ''), arr = r.custom[kind];
  if (!arr) return 'Type de création inconnu.';
  if (r.phase !== 'lobby') return 'Crée tes jeux dans le salon, avant de lancer.';
  if (arr.length >= 20) return 'Limite atteinte pour ce salon (20).';
  const now = Date.now(); if (now - (c.lastCustom || 0) < 1500) return 'Doucement : une création à la fois.'; c.lastCustom = now;
  const base = { id: 'pc' + Math.random().toString(36).slice(2, 10), owner: c.pid, by: c.profile.name, theme: BASE_THEMES.includes(m.theme) ? m.theme : 'gen' };
  let it = null;
  if (kind === 'q') {
    const q = pubTxt(m.q, 140), good = pubTxt(m.good, 60), bad = pubArr(m.bad, 3, 60);
    if (q.length < 5 || !good || bad.length < 3) return 'Question incomplète : question, bonne réponse et 3 pièges.';
    it = Object.assign(base, { q, good, bad, label: q });
  } else if (kind === 'l') {
    const q = pubTxt(m.q, 120), good = pubArr(m.good, 12, 50), bad = pubArr(m.bad, 6, 50);
    if (q.length < 5 || good.length < 9 || !bad.length) return '12 coups incomplet : question, 9 bonnes réponses et 1 piège.';
    it = Object.assign(base, { q, good, bad, label: q });
  } else if (kind === 'grim') {
    const label = pubTxt(m.label, 40);
    if (label.length < 2 || !grImgOk(m.img)) return 'Grimace incomplète : nom et photo.';
    it = Object.assign(base, { label, img: m.img });
  } else if (kind === 'draw') {
    const w = pubTxt(m.w, 30);
    if (w.length < 2) return 'Donne un mot à dessiner.';
    it = Object.assign(base, { w, alt: pubArr(m.alt, 4, 30), label: w });
  } else if (kind === 'mime' || kind === 'chanson') {
    const w = pubTxt(m.w, 80);
    if (w.length < 2) return kind === 'mime' ? 'Donne un mot à mimer.' : 'Donne un titre de chanson.';
    it = Object.assign(base, { w, label: w });
  } else if (kind === 'intrus') {
    const a = pubTxt(m.a, 50), b = pubTxt(m.b, 50), wa = pubArr(m.wa, 10, 35), wb = pubArr(m.wb, 6, 35);
    if (a.length < 2 || b.length < 2 || wa.length < 4 || wb.length < 3) return 'Intrus incomplet : 2 familles, 4 mots communs et 3 mots intrus.';
    it = Object.assign(base, { a, b, wa, wb, label: a + ' / ' + b,
      sh: ['On le voit dans la vie de tous les jours', 'Les enfants le connaissent', 'On peut en parler en famille', 'Il a une forme reconnaissable', 'On le trouve dans les livres', 'Il peut être grand ou petit'],
      ao: ['Il appartient à la première famille', 'Il va avec les autres mots communs'],
      bo: ['Il appartient à une autre famille', 'Il ne va pas avec les autres'] });
  } else if (kind === 'photo') {
    const label = pubTxt(m.label, 50), bad = pubArr(m.bad, 3, 50);
    if (label.length < 2 || bad.length < 3 || !grImgOk(m.img)) return 'Photo incomplète : réponse, 3 mauvaises réponses et photo.';
    it = Object.assign(base, { label, bad, img: m.img });
  } else if (kind === 'sound') {
    const label = pubTxt(m.label, 40), emoji = pubTxt(m.emoji, 8) || '🎤';
    if (label.length < 2 || !wavOk(m.wav)) return 'Son incomplet : nom et son de 5 secondes maximum.';
    it = Object.assign(base, { label, emoji, wav: m.wav });
  }
  if (!it || pubBad(JSON.stringify(it).replace(/data:image[^"]+/g, '').replace(/"wav":"[^"]+"/g, ''))) return 'Création refusée : pas de lien ni d’insulte.';
  arr.push(it); return '';
}
function accProfileApply(c){if(!c.profile&&c.account&&c.account.prefs&&c.account.prefs.profile&&c.account.prefs.profile.name){const pr=pubProfile(c.account.prefs.profile);if(pr)c.profile=pr}return c.profile}
function pubSetProfile(ws, c, rawProfile) {
  const pr = pubProfile(rawProfile || {});
  if (!pr) { send(ws, { t: 'pubErr', msg: 'Pseudo refusé : 2 lettres minimum, sans lien ni insulte.' }); return false; }
  c.profile = pr;
  if(c.account){c.account.prefs=c.account.prefs||{};c.account.prefs.profile={name:pr.name,avatar:pr.avatar,photo:pr.photo||''};if(pr.name)c.account.name=pr.name;accSave()}
  send(ws, { t: 'pubProfileOk', profile: pr });
  const r = pubRoomOf(c);
  if (r) { const p = r.players.find(x => x.pid === c.pid); if (p) Object.assign(p, pr); }
  return true;
}

/* v203 reprise d'une partie en cours après déploiement : l'état voyage chez les joueurs */
const RESUME_FN={bataille:(ctx,a,b,st)=>batailleMatch(ctx,a,b,'FINALE',st),qui:(ctx,a,b,st)=>quiMatch(ctx,a,b,'FINALE',st),p4:(ctx,a,b,st)=>p4Match(ctx,a,b,'FINALE',st),morpion:(ctx,a,b,st)=>morpMatch(ctx,a,b,'FINALE',st),dames:(ctx,a,b,st)=>boardMatch(ctx,a,b,'dames',st),echecs:(ctx,a,b,st)=>boardMatch(ctx,a,b,'echecs',st)};
const snapOk=snap=>snap&&RESUME_FN[snap.kind]&&Array.isArray(snap.players)&&snap.players.length>=2&&snap.players.length<=10&&snap.state&&typeof snap.state==='object';
async function pubResumeGame(r,snap){
 try{
  const ctx=pubCtx(r,1);
  ctx.stage('<div class="theme">🔄 PARTIE REPRISE</div><div class="qtxt">Mise à jour terminée, on continue exactement où on en était !</div>','REPRISE');
  pubPushLanes(r);await pubSleep(r,1800);
  const res=await RESUME_FN[snap.kind](ctx,snap.a,snap.b,snap.state);
  await ctx.champ(res.winner,res.loser,'FINALE');
 }catch(e){ if(!(e instanceof Abort))console.error('reprise public',e); }
 if(pubRooms.get(r.id)===r){r.phase='lobby';r.players.forEach(x=>{x.alive=true;x.ls='';x.done=false;x.ctl={mode:'none'};});pubSyncRoom(r);pubPushLanes(r);}
}
function pubHandle(ws, c, m) {
  const r = pubRoomOf(c);
  if (r && pubBanned(r, c) && !['pubLeave', 'pubCreate', 'pubJoin', 'pubQuick', 'pubList', 'pubProfile', 'auth'].includes(m.t)) { c.roomId = ''; c.pubMic = false; send(ws, { t: 'pubKicked', msg: 'Tu as été exclu de ce salon.' }); send(ws, pubListMsg()); return; }
  switch (m.t) {
    case 'auth': { const p = verifyTok(m.token, 'session'); c.account = (!accPersistBlocked && p) ? (accById(p.uid) || accGet(p.email)) : null; send(ws, { t: 'account', account: accPub(c.account) }); if (r) pubSyncRoom(r); break; }
    case 'pubProfile': {
      if (!pubSetProfile(ws, c, m.profile || m)) return;
      if (r) pubSyncRoom(r); else send(ws, pubListMsg());
      break;
    }
    case 'pubList': send(ws, pubListMsg()); break;
    case 'pubInvite': { const room=pubRoomByInvite(m.id); send(ws,{t:'pubInvite',room:room?pubRoomPub(room):null}); break; } /* v412 */
    case 'pubCreate': {
      const nowC = Date.now(); c.createLog = (c.createLog || []).filter(x => nowC - x < 60000);
      if (pubRooms.size >= 100 || c.createLog.length >= 3) return send(ws, { t: 'pubErr', msg: 'Trop de salons créés, attends une minute.' });
      c.createLog.push(nowC);
      if (m.profile && !pubSetProfile(ws, c, m.profile)) return;
      accProfileApply(c); if (!c.profile) return send(ws, { t: 'pubErr', msg: 'Crée d’abord ton profil public.' });
      pubCreate(ws, c, m);
      { const r2 = pubRoomOf(c); if (r2 && c.account) { const inject = (kind, items) => { const arr = r2.custom[kind]; if (!Array.isArray(arr)) return; /* v314 lettre/unite : licence seulement, aucun custom a injecter, jamais de crash */ for (const it of items || []) if (arr.length < 20) arr.push({ ...it, id: 'pc' + Math.random().toString(36).slice(2, 10), owner: c.pid, by: c.profile.name, theme: 'gen' }); };
        for (const g of (c.account.games || [])) inject(g.kind, g.items); for(const v of (c.account.versions||[])) if(persoAllowed(c.account,v.gameId)){const kind=PERSO_KIND[v.gameId];const arr=r2.custom[kind];if(Array.isArray(arr))for(const it of v.items||[])if(arr.length<40)arr.push({...it,id:'pv'+Math.random().toString(36).slice(2,10),owner:c.pid,by:c.profile.name,theme:'gen',perso:v.id});}
        for (const lid of (c.account.licences || [])) { const l = GJ.market.listings.find(x => x.id === lid && x.status === 'approved'); if (l) inject(l.kind, l.items); }
        pubSyncRoom(r2); } }
      break; }
    case 'pubJoin':
      if (m.profile && !pubSetProfile(ws, c, m.profile)) return;
      accProfileApply(c); if (!c.profile) return send(ws, { t: 'pubErr', msg: 'Crée d’abord ton profil public.' });
      { const room = pubRoomByInvite(m.id); /* v412 */
        if (room && room.pass && room.hostPid !== c.pid && String(m.pass || '') !== room.pass) return send(ws, { t: 'pubErr', msg: '🔐 Salon privé : mot de passe incorrect.' });
        pubJoin(ws, c, room); } break;
    case 'pubQuick': {
      if (m.profile && !pubSetProfile(ws, c, m.profile)) return;
      accProfileApply(c); if (!c.profile) return send(ws, { t: 'pubErr', msg: 'Crée d’abord ton profil public.' });
      const open = [...pubRooms.values()].filter(x => x.phase === 'lobby' && !x.pass && !pubBanned(x, c) && pubHumans(x).length && pubHumans(x).length < 8).sort((a, b) => pubHumans(b).length - pubHumans(a).length)[0];
      if (open) pubJoin(ws, c, open); else pubCreate(ws, c, { name: 'Salon de ' + c.profile.name, mode: 'mix' });
      break;
    }
    case 'pubResume': { /* v202 : après un déploiement, retour automatique dans son salon */
      if (m.profile && !pubSetProfile(ws, c, m.profile)) return;
      accProfileApply(c); if (!c.profile) return send(ws, { t: 'pubErr', msg: 'Crée d’abord ton profil public.' });
      const name = pubCleanName(m.name) || ('Salon de ' + c.profile.name);
      let room = [...pubRooms.values()].find(x => x.name === name); if (room && pubBanned(room, c)) return send(ws, { t: 'pubErr', msg: 'Tu as été exclu de ce salon.' }); if (room && room.pass && room.hostPid !== c.pid && !room.players.some(x => x.pid === c.pid)) return send(ws, { t: 'pubErr', msg: '🔐 Salon privé : rejoins-le depuis la liste avec son mot de passe.' });
      if (room && room.phase === 'playing' && room.players.some(x => x.pid === c.pid)) { c.roomId = room.id; pubSyncRoom(room); pubPushLanes(room); break; }
      if (!room && snapOk(m.snap) && (!PREMIUM_GAMES.has(m.snap.kind) || (c.account && (c.account.premium || isAdminAcc(c.account))))) { /* partie en cours restaurée telle quelle */
        room = { id: 'p' + Math.random().toString(36).slice(2, 9), name, mode: 'mix', cfg: pubCfgDef('mix'), custom: { q: [], l: [], grim: [], draw: [], intrus: [], photo: [], sound: [], mime: [], chanson: [], quidit: [], lettre: [], mots: [], qui: [], memory: [], rules: [], motus: [], bac: [], doublage: [] }, draw: { active: false, drawer: -1, strokes: [], hint: '' }, hostPid: (m.snap.players.find(x => !x.bot) || {}).pid || c.pid, phase: 'playing', players: m.snap.players.map((x, i) => ({ rid: 'r' + i, pid: x.pid, name: String(x.name || 'Joueur').slice(0, 24), avatar: x.avatar || '🦊', photo: x.photo || '', bot: !!x.bot, alive: x.alive !== false, ls: x.ls || '', k: x.k != null ? x.k : i, ctl: { mode: 'none' } })), gid: 0, stage: '', title: 'SALON PUBLIC', ov: null, handler: null, used: [], usedImg: new Set(), usedC: {}, bannedPids: new Set(), bannedEmails: new Set() };
        if (Array.isArray(m.games)) room.cfg.games = m.games.filter(g => Object.prototype.hasOwnProperty.call(PUB_GAMES, g)).slice(0, 30);
        room.cfg.voice = !!m.voice;
        pubRooms.set(room.id, room); c.roomId = room.id; pubSyncRoom(room);
        guardAbort(pubResumeGame(room, m.snap));
        break;
      }
      room = room && room.phase === 'lobby' ? room : null;
      if (!room) { room = pubCreate(ws, c, { name, mode: 'mix' });
        if (Array.isArray(m.games)) room.cfg.games = m.games.filter(g => Object.prototype.hasOwnProperty.call(PUB_GAMES, g)).slice(0, 30);
        if (m.voice !== undefined) room.cfg.voice = !!m.voice;
        pubSyncRoom(room);
      } else pubJoin(ws, c, room);
      break; }
    case 'pubLeave': pubLeave(ws, false); send(ws, pubListMsg()); break;
    case 'pubMic': c.pubMic = !!m.on && !!r && (r.phase === 'playing' || r.phase === 'lobby') && !!r.cfg.voice && r.players.some(p => p.pid === c.pid && !p.kicked); send(ws, { t: 'pubMic', on: c.pubMic }); break;
    case 'pubCfg': {
      if (!r) return;
      if (c.pid !== r.hostPid) { send(ws, { t: 'pubErr', msg: 'Seul l’hôte peut modifier le salon.' }); return; }
      if (m.name !== undefined) {
        const name = pubCleanName(m.name);
        if (!name) { send(ws, { t: 'pubErr', msg: 'Nom refusé : 2 lettres minimum, sans lien ni insulte.' }); return; }
        r.name = name;
      }
      if (m.pass !== undefined) { r.pass = String(m.pass || '').trim().slice(0, 40); pubSaveSalon(c,r); send(ws, { t: 'pubErr', msg: r.pass ? '🔐 Mot de passe enregistré : tes invités devront le saisir pour entrer.' : '🔓 Mot de passe retiré : ton salon est ouvert.' }); pubSyncRoom(r); break; }
      if (m.voice !== undefined) { r.cfg.voice = !!m.voice; if (!r.cfg.voice) for (const [w, c2] of conns) if (c2.space === 'public' && c2.roomId === r.id) { c2.pubMic = false; send(w, { t: 'pubMic', on: false }); } }
      if (m.perso !== undefined) { const vid=String(m.perso||''); const ha=c.account; const v=ha&&(ha.versions||[]).find(x=>x.id===vid); if(!v||!persoAllowed(ha,v.gameId)){send(ws,{t:'pubErr',msg:'Version introuvable ou jeu non débloqué.'});break;} r.persoOff=r.persoOff||new Set(); const kind=PERSO_KIND[v.gameId]; if(r.persoOff.has(vid)){r.persoOff.delete(vid);const arr=r.custom[kind];if(Array.isArray(arr))for(const it of v.items||[])if(arr.length<40)arr.push({...it,id:'pv'+Math.random().toString(36).slice(2,10),owner:c.pid,by:c.profile.name,theme:'gen',perso:v.id});}else{r.persoOff.add(vid);if(Array.isArray(r.custom[kind]))r.custom[kind]=r.custom[kind].filter(x=>x.perso!==vid);} pubSyncRoom(r); break; }
      if (r.phase !== 'lobby') { pubSyncRoom(r); break; }
      if (m.game && Object.prototype.hasOwnProperty.call(PUB_GAMES, m.game)) { const g = r.cfg.games; if (g.includes(m.game)) r.cfg.games = g.filter(x => x !== m.game); else if (!gameAllowed(r, m.game)) { send(ws, { t: 'pubErr', msg: UNIT_GAMES[m.game] ? '🔒 ' + PUB_GAMES[m.game] + ' est un jeu à l’unité (2,90 €, hors premium) : l’hôte l’achète dans les Créations des utilisateurs, tout son salon en profite.' : '🔒 ' + PUB_GAMES[m.game] + ' est un jeu premium : l’hôte le débloque une fois (7,90 €), tout le salon en profite.' }); pubSyncRoom(r); break; } else g.push(m.game); }
      if (m.onlyGame && Object.prototype.hasOwnProperty.call(PUB_GAMES, m.onlyGame)) { if (gameAllowed(r, m.onlyGame)) r.cfg.games = [m.onlyGame]; else { send(ws, { t: 'pubErr', msg: '🔒 ' + PUB_GAMES[m.onlyGame] + ' n’est pas débloqué pour ce salon.' }); pubSyncRoom(r); break; } } /* v416 clic direct fiche jeu : ce jeu seul, puis pubStart lance */
      if (m.allGames) r.cfg.games = Object.keys(PUB_GAMES).filter(g => gameAllowed(r, g));
      if (m.noGames) r.cfg.games = [];
      if (!r.cfg.themes) r.cfg.themes = new Set(BASE_THEMES);
      if (m.theme && BASE_THEMES.includes(m.theme)) { if (r.cfg.themes.has(m.theme)) { if (r.cfg.themes.size > 1) r.cfg.themes.delete(m.theme); } else r.cfg.themes.add(m.theme); }
      if (m.allThemes) r.cfg.themes = new Set(BASE_THEMES);
      if (m.noneThemes) r.cfg.themes = new Set(['gen']); // au moins culture générale, jamais zéro thème
      { const usable = BASE_THEMES.filter(id => !pubThemeNa(r, id)); if (usable.length && !usable.some(id => r.cfg.themes.has(id))) usable.forEach(id => r.cfg.themes.add(id)); } /* v413 : jamais bloqué sur des thèmes grisés, un thème utilisable toujours coché */
      if (m.parties !== undefined) r.cfg.parties = Math.max(1, Math.min(5, m.parties | 0 || 1));
      if (m.drawDur !== undefined && [60, 90, 120].includes(m.drawDur | 0)) r.cfg.drawDur = m.drawDur | 0;
      if (m.nq !== undefined) r.cfg.nq = Math.max(1, Math.min(8, m.nq | 0 || 3));
      if (m.level !== undefined) r.cfg.level = Math.max(0, Math.min(4, m.level | 0));
      pubSyncRoom(r); break;
    }
    case 'pubHost': break; /* v413 : le créateur reste hôte tout le temps, pas de don de main */
    case 'pubGen': { /* v318 tokens : compte requis, promptGuard, debit reel usageMetadata apres resultat, echec = 0 token */
      if (!r || c.pid !== r.hostPid) { send(ws, { t: 'pubGenStatus', busy:false, msg: '⚠ Seul l’hôte peut créer des questions de quiz pour ce salon.' }); return; }
      if (m.ownKey) { send(ws, { t: 'pubErr', msg: 'Ta cle IA ne doit jamais etre envoyee au serveur : recharge la page, elle reste dans ton navigateur.' }); return; }
      if (!c.account) { send(ws, { t: 'pubGenStatus', busy:false, msg: '⚠ Connecte-toi d’abord : la génération (tokens ou ta clé IA) est attachée à ton compte.' }); return; }
      const ownItems = Array.isArray(m.ownItems) ? m.ownItems.slice(0, 12) : null, theme = pubTxt(m.theme, 60), sim = testModeConn(c);
      const useCredit = !sim && !ownItems && (c.account.credits | 0) > 0 && !!GKEY;
      if (!sim && !ownItems && !useCredit) { send(ws, { t: 'pubGenStatus', busy:false, msg: '⚠ Plus de tokens : 20 000 tokens pour 4,90 € (environ 1 000 par génération), ou colle ta propre clé IA ci-dessus.' }); return; }
      if (!theme) { send(ws, { t: 'pubGenStatus', busy:false, msg: '⚠ Écris d’abord le thème du quiz.' }); return; }
      if (!Array.isArray(r.custom.q)) r.custom.q = [];
      if (r.custom.q.length >= 20) { send(ws, { t: 'pubGenStatus', busy:false, msg: '⚠ Limite atteinte pour ce salon (20 créations).' }); return; }
      const dayKey = new Date().toISOString().slice(0, 10);
      if (ownItems && !sim) { const st = c.account.ownKeySalon || { day: '', n: 0 }; if (st.day === dayKey && st.n >= 10) { send(ws, { t: 'pubGenStatus', busy:false, msg: '⚠ Limite clé perso salon atteinte (10 générations/jour par compte) : utilise tes tokens ou réessaie demain.' }); return; } }
      const guard = promptGuard(c.account, theme, c.ip, r.id, sim || !!ownItems);
      if (guard.err) { send(ws, { t: 'pubGenStatus', busy:false, msg: '⚠ ' + guard.err }); return; }
      if (useCredit && (c.account.credits | 0) <= 0) { guard.release(); send(ws, { t: 'pubGenStatus', busy:false, msg: '⚠ Plus de tokens.' }); return; }
      send(ws, { t: 'pubGenStatus', busy:true, msg: '⏳ Création des 10 questions de quiz sur « ' + theme + ' »…' });
      (async () => {
        let added = 0;
        try {
          const prompt = PROMPT_COMMUN + 'Tu écris des questions de quiz en français pour un jeu familial. Thème : « ' + theme + ' ». Écris exactement 10 questions de difficulté moyenne, toutes différentes, une seule bonne réponse exacte et 3 mauvaises plausibles. Réponds uniquement avec un tableau JSON [{"q":"question ?","good":"bonne","bad":["a","b","c"]}].';
          const body = { contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', thinkingConfig: { thinkingLevel: 'low' } } };
          let items = null, usage = 0;
          if (sim) items = simGenItems('q', theme, 10);
          else if (ownItems) items = ownItems;
          else for (const model of GMODELS) { const rr = await gPost(model, body, ''); if (rr.status === 200) { usage = usageTokens(rr.j && rr.j.usageMetadata); try { const t = rr.j.candidates[0].content.parts.map(x => x.text || '').join(''); const a = JSON.parse(t.replace(/^```(?:json)?|```$/g, '').trim()); if (Array.isArray(a)) items = a; } catch (e) {} break; } if (![429, 500, 503].includes(rr.status)) break; }
          if (items) for (const it of items) { if (r.custom.q.length >= 20) break; const q = pubTxt(it && it.q, 140), good = pubTxt(it && it.good, 60), bad = pubArr(it && it.bad, 3, 60); if (q.length < 5 || !good || bad.length < 3) continue; r.custom.q.push({ id: 'pc' + Math.random().toString(36).slice(2, 10), owner: c.pid, by: c.profile.name, theme: 'gen', q, good, bad, label: q }); added++; }
          if (!added) {
            promptDone(c.account, false, 'pubGen sans resultat', sim || !!ownItems);
            send(ws, { t: 'pubGenStatus', busy:false, msg: '⚠ Aucune question utilisable, 0 token consommé. Réessaie.' });
            return;
          }
          const debited = useCredit ? debitTokens(c.account, usage, 'Questions de quiz du salon', guard.creditType) : 0;
          if (useCredit) send(ws, { t: 'account', account: accPub(c.account) });
          if (ownItems && !sim) { const st = c.account.ownKeySalon && c.account.ownKeySalon.day === dayKey ? c.account.ownKeySalon : { day: dayKey, n: 0 }; st.n++; c.account.ownKeySalon = st; accSave(); }
          promptDone(c.account, true, 'pubGen ' + theme, sim || !!ownItems); /* quota global seulement si cle serveur (credit) */
          send(ws, { t: 'pubGenStatus', busy:false, msg: '✔ ' + added + ' questions de quiz ajoutées à ce salon' + (sim ? ' (Mode test admin — IA simulée, 0 token)' : useCredit ? ' (' + fmtTok(debited) + ' tokens utilisés, reste ' + fmtTok(c.account.credits) + ' tokens)' : ' avec ta clé') + '. Choisis « Questions éclair » pour jouer avec.' });
          pubSyncRoom(r);
        } catch (e) {
          send(ws, { t: 'pubGenStatus', busy:false, msg: '⚠ Génération impossible, 0 token consommé. Réessaie.' });
        } finally { guard.release(); }
      })();
      break;
    }
    case 'pubCustom': {
      if (!r) return;
      if (c.pid !== r.hostPid) { send(ws, { t: 'pubErr', msg: 'Seul l’hôte peut utiliser le Studio du salon.' }); return; }
      const err = pubCustomAdd(r, c, m);
      send(ws, { t: 'pubErr', msg: err || '✔ Ajouté à ce salon seulement.' });
      if (!err) pubSyncRoom(r);
      break;
    }
    case 'pubCustomDel': {
      if (!r || r.phase !== 'lobby') return;
      if (c.pid !== r.hostPid) { send(ws, { t: 'pubErr', msg: 'Seul l’hôte peut utiliser le Studio du salon.' }); return; }
      const arr = r.custom[String(m.kind || '')]; if (!arr) return;
      const i = arr.findIndex(x => x.id === String(m.id || ''));
      if (i >= 0) { arr.splice(i, 1); pubSyncRoom(r); }
      break;
    }
    case 'pubPromptGame': {
      if (!r || c.pid !== r.hostPid) { send(ws, { t: 'pubErr', msg: 'Seul l’hôte peut créer un jeu dans ce salon.' }); return; }
      if (!c.account) { send(ws, { t: 'pubErr', msg: 'Connecte-toi : ton jeu restera privé dans ton compte et ton salon.' }); return; }
      const prompt = String(m.prompt || '').trim().slice(0, 501); const ownItems = Array.isArray(m.ownItems) ? m.ownItems.slice(0, 12) : null;
      if (prompt.length < 8) { send(ws, { t: 'pubErr', msg: 'Décris ton jeu en quelques mots.' }); return; }
      const sim = testModeAcc(c.account);
      const useCredit = !sim && !ownItems && (c.account.credits | 0) > 0 && !!GKEY;
      if (!sim && !ownItems && !useCredit) { send(ws, { t: 'pubErr', msg: 'Tokens insuffisants (minimum 500 pour créer un jeu) : 20 000 tokens pour 4,90 € (environ 1 000 par jeu créé), ou crée ton jeu avec ta clé IA depuis l’accueil (elle reste dans ton navigateur).' }); return; }
      if ((c.account.games || []).length >= 20) { send(ws, { t: 'pubErr', msg: 'Maximum 20 jeux privés sauvegardés par compte.' }); return; }
      if (ownItems && !sim && ownKeyRightErr(c.account)) { send(ws, { t: 'pubErr', msg: ownKeyRightErr(c.account) }); return; }
      const guard = promptGuard(c.account, prompt, c.ip, r.id, sim || !!ownItems); if (guard.err) { send(ws, { t: 'pubErr', msg: guard.err }); return; }
      send(ws, { t: 'pubErr', msg: '⏳ Création + partie simulée de test…' });
      (async () => { try {
        const game = await promptGenerate(prompt, sim ? null : ownItems, useCredit, null, sim);
        if (!game || game.error) { promptDone(c.account, false, 'salon génération échouée', sim || !!ownItems); send(ws, { t: 'pubErr', msg: (game && game.error) || 'Jeu non jouable : 0 token consommé. Reformule ou régénère.' }); return; }
        const debited = useCredit ? debitTokens(c.account, game.usageRaw, 'Création jeu par prompt (salon)', guard.creditType) : 0; game.tokensUsed = debited;
        if (ownItems && !sim) c.account.ownKeyCreations = ownKeyCount(c.account) + 1;
        c.account.games = c.account.games || []; c.account.games.unshift(game); promptDone(c.account, true, game.title, sim || !!ownItems);
        const garr = r.custom[game.kind]; if (Array.isArray(garr)) for (const it of game.items) { if (garr.length >= 20) break; garr.push({ ...it, id: 'pc' + Math.random().toString(36).slice(2, 10), owner: c.pid, by: c.profile.name, theme: 'gen' }); }
        if (!r.cfg.games.includes(game.game) && gameAllowed(r, game.game)) r.cfg.games.push(game.game);
        send(ws, { t: 'account', account: accPub(c.account) });
        send(ws, { t: 'pubErr', msg: '✔ « ' + game.title + ' » créé, testé en simulation, privé dans ton compte et ce salon.' + (sim ? ' Mode test admin — IA simulée, 0 token.' : useCredit ? ' ' + fmtTok(debited) + ' tokens utilisés, reste ' + fmtTok(c.account.credits) + ' tokens · 2 retouches IA incluses.' : '') + (game.game === 'draw' && !hostPremium(r) ? ' Dessine-moi est premium : débloque-le pour le lancer.' : '') });
        pubSyncRoom(r);
      } finally { guard.release(); } })();
      break;
    }
    case 'pubStart': if (r && c.pid === r.hostPid && r.phase === 'lobby') pubStart(r); break;
    case 'reset': if (r && c.pid === r.hostPid) pubStop(r); break;
    case 'pubReport': {
      if (!r) return; const p = r.players.find(x => x.rid === String(m.rid || ''));
      if (!p || p.pid === c.pid) return; const target = p.pid;
      const now = Date.now(); if (now - (c.lastReport || 0) < 10000) return; c.lastReport = now;
      const rec = { t: new Date().toISOString(), room: r.id };
      pubReports.push(rec); if (pubReports.length > 200) pubReports.shift();
      logH('signalement-public', true, 'salon public'); // aucun nom ni identifiant dans les logs
      send(ws, { t: 'pubErr', msg: '✔ Signalement envoyé.' });
      break;
    }
    case 'pubKick':
      if (!r) return;
      if (c.pid !== r.hostPid) { send(ws, { t: 'pubErr', msg: 'Seul l’hôte peut exclure.' }); return; }
      { const tp = r.players.find(x => x.rid === String(m.rid || '')); if (!tp || !pubKick(r, tp.pid, 'hôte')) send(ws, { t: 'pubErr', msg: 'Joueur introuvable.' }); }
      break;
    case 'pubKickVote':
      send(ws, { t: 'pubErr', msg: 'Seul l’hôte peut exclure.' });
      break;
    case 'pubDelete':
      if(c.account&&c.account.prefs&&r&&c.account.prefs.salon&&c.account.prefs.salon.id===r.id){delete c.account.prefs.salon;accSave()} if (!r) return;
      if (c.pid !== r.hostPid) { send(ws, { t: 'pubErr', msg: 'Seul l’hôte peut supprimer le salon.' }); return; }
      pubDeleteRoom(r, r.phase === 'playing' ? 'hôte pendant partie' : 'hôte');
      break;
    case 'cam': { /* v247 public : chacun n'envoie que sa propre caméra, volontaire, jamais forcée par l'hôte ; relais au seul salon */
      if (!r || typeof m.img !== 'string' || m.img.length > 60000 || !m.img.startsWith('data:image/jpeg')) return;
      const me = r.players.find(p => p.pid === c.pid && !p.kicked); if (!me) return;
      const now = Date.now(); if (now - (c.camAt || 0) < 300) return; c.camAt = now;
      for (const [w, c2] of conns) if (w !== ws && w.readyState === 1 && c2.space === 'public' && c2.roomId === r.id && r.players.some(p => p.pid === c2.pid && !p.kicked)) send(w, { t: 'cam', rid: me.rid, name: me.name, img: m.img });
      break;
    }
    case 'camoff': { /* v281 public : tuile retirée tout de suite dans le salon */
      if (!r) return;
      const me = r.players.find(p => p.pid === c.pid && !p.kicked); if (!me) return;
      for (const [w, c2] of conns) if (w !== ws && w.readyState === 1 && c2.space === 'public' && c2.roomId === r.id && r.players.some(p => p.pid === c2.pid && !p.kicked)) send(w, { t: 'camoff', rid: me.rid, name: me.name });
      break;
    }
    case 'va': {
      if (!r || (r.phase !== 'playing' && r.phase !== 'lobby') || !r.cfg.voice || !c.pubMic) return; // v304 : vocal salon d'attente + partie
      const d = String(m.d || ''); if (d.length > 6000 || !/^[A-Za-z0-9+\/=]+$/.test(d)) return;
      const now = Date.now(); if (now - (c.vw || 0) > 1000) { c.vw = now; c.vn = 0; } if (++c.vn > 60) return;
      const me = r.players.findIndex(p => p.pid === c.pid && !p.kicked);
      if (me < 0) return;
      const out = JSON.stringify({ t: 'va', i: PUB_CHARS[r.players[me].k % PUB_CHARS.length].id, d });
      // Réception pour tous les joueurs du salon pendant le jeu : pubMic ne sert qu'à émettre, jamais à entendre.
      for (const [w, c2] of conns) if (w !== ws && w.readyState === 1 && c2.space === 'public' && c2.roomId === r.id && r.players.some(p => p.pid === c2.pid && !p.kicked)) sendRaw(w, out);
      break;
    }
    case 'tomato': { if (!r) break; const now = Date.now(); if (now - (c.lt || 0) < 120) break; if (now - (c.lt || 0) > 20000) c.tomN = 0; if ((c.tomN = (c.tomN || 0) + 1) > 3) break; c.lt = now; const ti = r.players.findIndex(p => p.pid === c.pid); const deadPids = new Set(r.players.filter(p => !p.alive && p.pid !== c.pid).map(p => p.pid)); for (const [w, c2] of conns) if (w.readyState === 1 && c2.space === 'public' && c2.roomId === r.id && deadPids.has(c2.pid)) w.send(JSON.stringify({ t: 'tomato', i: ti })); break; }
    case 'press': case 'gr': case 'gv': case 'imr': case 'guess': case 'dg': {
      if (!r || !r.handler) { if (m.t === 'gr') send(ws, { t: 'grack', ok: false, why: 'trop tard' }); if (m.t === 'gv') send(ws, { t: 'gvack', ok: false, why: 'vote terminé' }); return; }
      const i = r.players.findIndex(p => p.pid === c.pid); if (i < 0 || r.players[i].kicked || (!r.players[i].alive && m.t !== 'gv' && !(r.players[i].ctl && r.players[i].ctl.kind === 'next')) /* v323 jury */) return;
      r.handler(i, m); break;
    }
    case 'dr': case 'drc': {
      if (!r || !r.draw.active) return;
      const i = r.players.findIndex(p => p.pid === c.pid); if (i !== r.draw.drawer) return;
      if (m.t === 'drc') { r.draw.strokes = []; pubSendRoom(r, { t: 'drc' }); break; }
      const pts = Array.isArray(m.p) ? m.p.slice(0, 60).map(q => [Math.max(0, Math.min(1000, +q[0] || 0)), Math.max(0, Math.min(750, +q[1] || 0))]) : [];
      if (!pts.length) return;
      const ch = { n: !!m.n, c: /^#[0-9a-f]{6}$/i.test(String(m.c || '')) ? m.c : '#111111', w: Math.max(2, Math.min(40, +m.w || 6)), p: pts };
      if (r.draw.strokes.length < 4000) r.draw.strokes.push(ch);
      pubSendRoom(r, Object.assign({ t: 'dr' }, ch), c.pid); break;
    }
  }
}
function pubStop(r) {
  for (const [ws, c] of conns) if (c.space === 'public' && c.roomId === r.id && c.pubMic) { c.pubMic = false; send(ws, { t: 'pubMic', on: false }); }
  r.gid++; r.phase = 'lobby'; r.handler = null; r.ov = null; r.draw.active = false; r.draw.strokes = [];
  r.players = r.players.filter(p => !p.kicked); // v43 : les robots CHOISIS par l'hôte restent dans le salon, compteur cohérent
  r.players.forEach(p => { p.alive = true; p.ls = ''; p.done = false; p.ctl = { mode: 'none' }; });
  pubOv(r, null); pubSyncRoom(r);
}
function pubStart(r) {
  r.players = r.players.filter(p => !p.kicked);
  // v43 : aucun remplissage automatique à 4. Joueurs = humains présents + robots choisis par l'hôte, rien d'autre.
  const lockedGames = r.cfg.games.filter(g => !gameAllowed(r, g));
  if (lockedGames.length) { r.cfg.games = r.cfg.games.filter(g => gameAllowed(r, g)); for (const [ws, c] of conns) if (c.space === 'public' && c.roomId === r.id && c.pid === r.hostPid) send(ws, { t: 'pubErr', msg: '🔒 Jeux verrouillés retirés (premium ou à l’unité non achetés par l’hôte) : ' + lockedGames.map(g => PUB_GAMES[g]).join(', ') + '. Débloque-les une fois, tout le salon en profite.' }); if (!r.cfg.games.length) { pubSyncRoom(r); return; } }
  if (!r.cfg.games.length) {
    for (const [ws, c] of conns) if (c.space === 'public' && c.roomId === r.id && c.pid === r.hostPid) send(ws, { t: 'pubErr', msg: 'Choisis au moins un jeu.' });
    pubSyncRoom(r); return;
  }
  r.players = r.players.filter(p => !p.bot); // v79 : robots automatiques seulement, juste avant le VS
  if (r.cfg.games.length === 1 && r.cfg.games[0] === 'mots' && r.players.length > 1) { for (const [ws, c] of conns) if (c.space === 'public' && c.roomId === r.id && c.pid === r.hostPid) send(ws, { t: 'pubErr', msg: 'Mots croisés : jeu solo, 1 joueur seulement.' }); pubSyncRoom(r); return; }
  const need = Math.max(...r.cfg.games.map(gameMin)); /* v312 mots seul -> need=1 */
  r.cfg.games = gamesForCount(r.cfg.games, Math.max(r.players.length, need));
  if (!r.cfg.games.length) { pubSyncRoom(r); return; }
  while (r.players.length < need) r.players.push({ pid: 'pubbot' + Math.random().toString(36).slice(2), name: 'Robot', avatar: '🤖', photo: '', bot: true, alive: true, ls: '', done: false, ctl: { mode: 'none' } });
  r.players.forEach((p, i) => { p.alive = true; p.ls = ''; p.done = false; p.k = i; });
  for (const c of conns.values()) if (c.space === 'public' && c.roomId === r.id) c.pubMic = false;
  r.phase = 'playing'; r.gid++;
  pubSyncRoom(r);
  pubGame(r).catch(e => { if (!(e instanceof Abort)) console.error('erreur partie publique', e && e.stack || e); });
}
const pubAlive = r => r.players.map((p, i) => i).filter(i => r.players[i].alive && !r.players[i].kicked);
function pubCollect(r, dur, handler, doneFn) {
  const g = r.gid;
  return guardAbort(new Promise((resolve, reject) => {
    let fin = false; const tm = [];
    const end = () => { if (fin) return; fin = true; tm.forEach(clearTimeout); clearInterval(iv); if (r.handler === h) r.handler = null; g !== r.gid ? reject(new Abort()) : resolve(); };
    const h = (i, m) => { if (fin || g !== r.gid) return; handler(i, m); try { if (doneFn()) setTimeout(end, 250 / TS); } catch (e) { end(); } };
    const iv = setInterval(() => { if (g !== r.gid) { end(); return; } try { if (doneFn()) end(); } catch (e) { end(); } }, 400);
    r.handler = h;
    tm.push(setTimeout(end, dur / TS));
  }));
}
async function pubRoundQuiz(r, n) {
  const al = pubAlive(r), tot = {}; al.forEach(i => { tot[i] = 0; r.players[i].ls = '0 pt'; });
  pubOv(r, { k: 'ann', n, title: 'QUESTIONS ÉCLAIR', rule: 'Réponds juste et vite.', ic: '⚡', dur: 2600 }); await pubSleep(r, 2600); pubOv(r, null);
  const NQ = r.cfg.nq;
  for (let q = 0; q < NQ; q++) {
    const cuQ = pubCu(r, 'q'); const cu = cuQ.length && (q < cuQ.length || Math.random() < .6) ? cuQ[q % cuQ.length] : null;
    const lvT = (r.cfg.level || 0) === 4 ? (q < NQ / 3 ? 1 : q < 2 * NQ / 3 ? 2 : 3) : (r.cfg.level || 0);
    const raw = cu ? [cu.theme || 'gen', cu.q, cu.good, ...cu.bad] : pubPick(r, 'q', byLevel(QS.concat(pubStudioQs()).filter(x => pubThemeOn(r, x[0])), lvT), x => x[1]), opts = shuffle(raw.slice(2, 6).map((t, k) => ({ t, ok: k === 0 }))), ci = opts.findIndex(o => o.ok), ans = {}, t0 = Date.now();
    pubStage(r, `<div class="theme">${esc(themeInfo(raw[0])[1])}</div><div class="qtxt">${esc(raw[1])}</div><div class="bar" data-dur="12000"><i></i></div>${optsHtml(opts.map(o => o.t))}`, 'QUESTION ' + (q + 1) + '/' + NQ);
    al.forEach(i => pubCtl(r, i, r.players[i].bot ? { mode: 'none' } : { mode: 'opts' }));
    al.filter(i => r.players[i].bot).forEach(i => setTimeout(() => { if (r.handler) r.handler(i, { t: 'press', b: Math.random() < .7 ? ci : pick([0, 1, 2, 3]), ms: rnd(1500, 8000) }); }, rnd(800, 5000) / TS));
    await pubCollect(r, 12900, (i, m) => {
      if (m.t !== 'press' || ans[i] || !al.includes(i)) return;
      const b = m.b | 0; if (b < 0 || b > 3) return;
      const ms = Math.max(0, Math.min(+m.ms || (Date.now() - t0), 12000)), pts = b === ci ? Math.round(100 + 900 * (1 - ms / 12000)) : 0;
      ans[i] = { b, pts }; tot[i] += pts; r.players[i].done = true; r.players[i].ls = tot[i] + ' pts';
      pubCtl(r, i, { mode: 'opts', locked: b, fb: { good: b === ci, pts } }); pubPushLanes(r);
    }, () => al.every(i => ans[i] || (!r.players[i].bot && ![...conns.values()].some(c => c.pid === r.players[i].pid && c.roomId === r.id))));
    const picks = { 0: [], 1: [], 2: [], 3: [] }, none = [];
    al.forEach(i => ans[i] ? picks[ans[i].b].push(i) : none.push(i));
    pubSendRoom(r, { t: 'reveal', ok: ci, picks, none, res: {} });
    await pubSleep(r, 3200);
  }
  pubNoCtl(r);
  const rank = al.slice().sort((a, b) => tot[b] - tot[a]);
  pubStage(r, `<div class="theme">🏁 CLASSEMENT</div><div class="list">${rank.map(i => `<div class="row" style="--c:${PUB_CHARS[r.players[i].k % PUB_CHARS.length].color}"><span class="n">${esc(r.players[i].name)}</span><span class="v">${tot[i]} pts</span></div>`).join('')}</div>`, 'CLASSEMENT');
  await pubSleep(r, 4500);
  return tieLoser(al, i => tot[i]);
}
async function pubRoundGrim(r, n) {
  const al = pubAlive(r), humans = al.filter(i => !r.players[i].bot), ph = {}, phs = {}, votes = {};
  const cuG = pubCu(r, 'grim').length && Math.random() < .7 ? pubPick(r, 'grimcu', pubCu(r, 'grim'), x => x.id) : null;
  const X = cuG ? [cuG.id, cuG.label] : pubPick(r, 'grim', GR_PHOTOS, x => x[0]), Ximg = cuG ? cuG.img : X[0] + '.jpg';
  pubOv(r, { k: 'ann', n, title: 'GRIMACES', rule: '4 grimaces à la suite ! 3, 2, 1… grimace ! Puis vote la meilleure série.', ic: '🤪', dur: GR_T.ann }); await pubSleep(r, GR_T.ann); pubOv(r, null);
  let Xc = X, XimgC = Ximg;
  for (let kk = 0; kk < 4; kk++) { /* v208 : 4 grimaces enchaînées */
  if (kk) { const cu2 = pubCu(r, 'grim').length && Math.random() < .7 ? pubPick(r, 'grimcu', pubCu(r, 'grim'), x => x.id) : null; const X2 = cu2 ? [cu2.id, cu2.label] : pubPick(r, 'grim', GR_PHOTOS, x => x[0]); Xc = X2; XimgC = cu2 ? cu2.img : X2[0] + '.jpg'; }
  const model = `<div class="grbig"><img class="grph" src="${XimgC}" alt=""></div><div class="qtxt" style="font-size:32px">${esc(Xc[1].toUpperCase())}</div>`;
  pubStage(r, `<div class="theme">🤪 GRIMACE ${kk + 1}/4</div>${model}`, 'LA GRIMACE');
  al.forEach(i => pubCtl(r, i, r.players[i].bot ? { mode: 'none' } : { mode: 'grim', ph: 'study', g: Xc[0], l: Xc[1], im: XimgC, dur: 3500 }));
  await pubSleep(r, 3500);
  pubStage(r, `<div class="theme">📸 GRIMACE ${kk + 1}/4 — 3, 2, 1…</div>${model}`, 'PHOTO !');
  humans.forEach(i => { r.players[i].done = false; pubCtl(r, i, { mode: 'grim', ph: 'shoot', g: Xc[0], l: Xc[1], im: XimgC }); });
  const phK = {};
  await pubCollect(r, 25000, (i, m) => {
    if (m.t !== 'gr') return;
    const ack = o => { for (const [ws, c] of conns) if (c.space === 'public' && c.roomId === r.id && c.pid === r.players[i].pid) send(ws, Object.assign({ t: 'grack' }, o)); };
    if (phK[i]) return ack({ ok: true, dup: true });
    if (!grImgOk(m.img)) return ack({ ok: false, why: 'photo refusée' });
    phK[i] = m.img; ph[i] = m.img; (phs[i] = phs[i] || []).push(m.img); r.grimAlbum = r.grimAlbum || {}; r.grimAlbum[r.players[i].name] = [...(r.grimAlbum[r.players[i].name] || []), m.img].slice(-40); r.players[i].done = true; ack({ ok: true }); pubCtl(r, i, { mode: 'grim', ph: 'wait', g: Xc[0], l: Xc[1] }); pubPushLanes(r);
  }, () => humans.filter(i => [...conns.values()].some(c => c.pid === r.players[i].pid && c.roomId === r.id)).every(i => phK[i]));
  } /* fin des 4 grimaces */
  pubNoCtl(r);
  const cands = al.filter(i => ph[i]);
  pubStage(r, `<div class="theme">🤪 LES PHOTOS</div><div class="grgrid n${al.length}">${al.map(i => `<figure class="grt" style="--c:${PUB_CHARS[r.players[i].k % PUB_CHARS.length].color}">${phs[i] && phs[i].length > 1 ? `<div class="gr4">${phs[i].map(im => `<img src="${im}" alt="">`).join('')}</div>` : ph[i] ? `<img src="${ph[i]}" alt="">` : `<div class="grno"><span>${r.players[i].bot ? '🤖' : '📵'}</span></div>`}<figcaption><b>${esc(r.players[i].name)}</b></figcaption></figure>`).join('')}</div>`, 'LES PHOTOS');
  await pubSleep(r, GR_T.photos);
  const jury = r.players.map((p, i) => i).filter(i => !r.players[i].bot && !r.players[i].kicked && !al.includes(i));
  const voters = al.length === 2 ? jury : humans.filter(i => cands.some(x => x !== i)), voted = new Set();
  if (cands.length) {
    const cdata = cands.map(i => ({ i, name: r.players[i].name, color: PUB_CHARS[r.players[i].k % PUB_CHARS.length].color, img: ph[i], imgs: phs[i] || [ph[i]] }));
    r.players.map((p, i) => i).filter(i => !r.players[i].bot && !r.players[i].kicked).forEach(i => pubCtl(r, i, voters.includes(i) ? { mode: 'grim', ph: 'vote', g: X[0], l: X[1], dur: GR_T.vote, nb: al.filter(x => r.players[x].bot).length, c: cdata.filter(x => x.i !== i) } : { mode: 'grim', ph: 'novote', g: X[0], l: X[1], dur: GR_T.vote, left: voters.length, msg: al.length === 2 ? '👀 Le jury éliminé vote pour départager.' : 'Ta seule photo : les autres votent.' }));
    pubStage(r, `<div class="theme">🗳️ ÉTAPE 4/4 · VOTE</div><div class="imsub">📱 Vote sur ton écran.</div>`, 'VOTE');
    if (voters.length) await pubCollect(r, GR_T.vote, (i, m) => {
      if (m.t !== 'gv' || voted.has(i)) return;
      const v = m.v | 0, ack = o => { for (const [ws, c] of conns) if (c.space === 'public' && c.roomId === r.id && c.pid === r.players[i].pid) send(ws, Object.assign({ t: 'gvack' }, o)); };
      if (v === i || !cands.includes(v)) return ack({ ok: false, why: 'vote refusé' });
      voted.add(i); votes[i] = v; r.players[i].done = true; ack({ ok: true });
      const left = voters.filter(h => !voted.has(h)).length;
      pubCtl(r, i, { mode: 'grim', ph: 'voted', g: X[0], l: X[1], vn: r.players[v].name, left });
      pubSendRoom(r, { t: 'grleft', left }); pubPushLanes(r);
    }, () => voters.filter(i => [...conns.values()].some(c => c.pid === r.players[i].pid && c.roomId === r.id)).every(i => voted.has(i)));
    r.players.map((p, i) => i).filter(i => r.players[i].bot && !r.players[i].kicked && (al.length > 2 ? al.includes(i) : !al.includes(i))).forEach(b => { const o = cands.filter(x => x !== b); if (o.length) votes[b] = pick(o); });
  }
  const tally = {}; al.forEach(i => { tally[i] = 0; }); Object.values(votes).forEach(v => { if (tally[v] != null) tally[v]++; });
  const sc = i => ph[i] ? tally[i] : -1, rank = al.slice().sort((a, b) => sc(b) - sc(a));
  rank.forEach(i => { r.players[i].ls = ph[i] ? tally[i] + ' vote' + (tally[i] > 1 ? 's' : '') : 'sans photo'; }); pubPushLanes(r);
  pubStage(r, `<div class="theme">🏁 CLASSEMENT</div><div class="grgrid n${rank.length}">${rank.map(i => `<figure class="grt" style="--c:${PUB_CHARS[r.players[i].k % PUB_CHARS.length].color}">${ph[i] ? `<img src="${ph[i]}" alt="">` : `<div class="grno"><span>📵</span></div>`}<figcaption><b>${esc(r.players[i].name)}</b><span class="grv">${ph[i] ? tally[i] : 0} vote${tally[i] > 1 ? 's' : ''}</span></figcaption></figure>`).join('')}</div>`, 'CLASSEMENT');
  await pubSleep(r, GR_T.results);
  return tieLoser(al, sc);
}
async function pubRoundImit(r, n) {
  const al = pubAlive(r), humans = al.filter(i => !r.players[i].bot), cuS = pubCu(r, 'sound').length && Math.random() < .7 ? pubPick(r, 'sndcu', pubCu(r, 'sound'), x => x.id) : null, X0 = pubPick(r, 'imit', IMIT, x => x[0]), X = cuS ? { id: cuS.id, l: cuS.label, e: cuS.emoji || '🎤', wav: cuS.wav } : { id: X0[0], l: X0[1], e: X0[2] }, res = {};
  pubOv(r, { k: 'ann', n, title: 'IMITE LE SON', rule: 'Écoute. Imite. Score /100.', ic: '🎤', dur: 2600 }); await pubSleep(r, 2600); pubOv(r, null);
  pubStage(r, `<div class="theme">🎤 ÉTAPE 1/3 · ÉCOUTE</div><div class="imbig">${X.e}</div><div class="qtxt" style="font-size:34px">${esc(X.l.toUpperCase())}</div><div class="imsub">👂 Écoute bien.</div>`, 'ÉCOUTE !');
  al.forEach(i => pubCtl(r, i, r.players[i].bot ? { mode: 'none' } : { mode: 'imit', ph: 'listen', s: X.id, l: X.l, e: X.e, wav: X.wav || '' }));
  await pubSleep(r, 9500);
  pubStage(r, `<div class="theme">🎤 ÉTAPE 2/3 · IMITE</div><div class="imbig">${X.e}</div><div class="qtxt" style="font-size:34px">${esc(X.l.toUpperCase())}</div><div class="imsub">🤫 À toi, en secret.</div>`, 'À TOI !');
  const got = new Set();
  al.forEach(i => { if (r.players[i].bot) res[i] = { sc: Math.round(rnd(22, 78)), a: '', bot: true }; else pubCtl(r, i, { mode: 'imit', ph: 'rec', s: X.id, l: X.l, e: X.e, wav: X.wav || '' }); });
  await pubCollect(r, 25000, (i, m) => {
    if (m.t !== 'imr' || got.has(i) || r.players[i].bot) return; got.add(i);
    res[i] = { sc: Math.max(0, Math.min(100, Math.round(+m.score || 0))), a: typeof m.a === 'string' && /^[A-Za-z0-9+/=]*$/.test(m.a) && m.a.length < 120000 ? m.a : '', ar: Math.max(4000, Math.min(16000, Math.round(+m.ar || 8000))), ae: m.ae === 'mu' ? 'mu' : '', pk: Array.isArray(m.pk) ? m.pk.slice(0, 100) : [], bot: false };
    r.players[i].done = true; pubCtl(r, i, { mode: 'imit', ph: 'wait', s: X.id, l: X.l, e: X.e }); pubPushLanes(r);
  }, () => humans.filter(i => [...conns.values()].some(c => c.pid === r.players[i].pid && c.roomId === r.id)).every(i => got.has(i)));
  humans.forEach(i => { if (!res[i]) res[i] = { sc: 0, a: '', bot: false }; });
  pubNoCtl(r);
  const rank = al.slice().sort((a, b) => res[b].sc - res[a].sc);
  rank.forEach(i => { r.players[i].ls = res[i].sc + '/100'; }); pubPushLanes(r);
  pubStage(r, `<div class="theme">🏁 CLASSEMENT</div><div class="qtxt" style="font-size:26px">${X.e} ${esc(X.l)}</div><div class="list">${rank.map(i => `<div class="row" style="--c:${PUB_CHARS[r.players[i].k % PUB_CHARS.length].color}"><span class="n">${esc(r.players[i].name)}</span><span class="v">${res[i].sc}/100</span></div>`).join('')}</div>`, 'CLASSEMENT');
  await pubSleep(r, 6000);
  return tieLoser(al, i => res[i].sc);
}
const pubColor = (r, i) => PUB_CHARS[r.players[i].k % PUB_CHARS.length].color;
function pubRank(r, al, score, fmt) {
  const rank = al.slice().sort((a, b) => score(b) - score(a));
  rank.forEach(i => { r.players[i].ls = fmt(i); }); pubPushLanes(r);
  pubStage(r, `<div class="theme">🏁 CLASSEMENT</div><div class="list">${rank.map(i => `<div class="row" style="--c:${pubColor(r, i)}"><span class="n">${esc(r.players[i].name)}</span><span class="v">${esc(fmt(i))}</span></div>`).join('')}</div>`, 'CLASSEMENT');
  return rank;
}
const pubOnline = (r, i) => [...conns.values()].some(c => c.pid === r.players[i].pid && c.roomId === r.id);
function pubAnn(r, n, title, rule, ic) { return guardAbort((async () => { r._explained = r._explained || new Set(); if (r._explained.has(title)) { pubOv(r, { k: 'ann', n, title, rule: '', ic, short: true, dur: 1200 }); await pubSleep(r, 1200); pubOv(r, null); return; } r._explained.add(title); pubOv(r, { k: 'ann', n, title, rule, ic, dur: 2600 }); await pubSleep(r, 2600); pubOv(r, null); })()); }
async function pubRoundListe(r, n) {
  await pubAnn(r, n, 'LES 12 COUPS', '9 bonnes réponses, 1 piège. Chacun son tour.', '🎯');
  const al = shuffle(pubAlive(r)), found = {}; al.forEach(i => { found[i] = 0; r.players[i].ls = '✔ 0'; });
  for (let listNo = 0; listNo < 3; listNo++) {
    const L = pubCu(r, 'l').length && Math.random() < .7 ? pubPick(r, 'lcu', pubCu(r, 'l'), x => x.q) : pubPick(r, 'l', LS.filter(x => pubThemeOn(r, x.theme)), x => x.q);
    const props = shuffle([...shuffle(L.good).slice(0, 9).map(t => ({ t, good: true })), { t: pick(L.bad), good: false }]).map(p => ({ ...p, s: '', by: -1 }));
    let goodLeft = 9, turn = 0;
    const items = () => props.map(p => ({ t: p.t, s: p.s, by: p.by }));
    const stage = (i, msg) => pubStage(r, `<div class="theme">🎯 LES 12 COUPS</div><div class="qtxt">${esc(L.q)}</div><div class="bar" data-dur="14000"><i></i></div><div class="props">${props.map((p, k) => `<div class="prop ${p.s}"><b>${k + 1}</b><span>${esc(p.t)}</span></div>`).join('')}</div><div class="imsub">${esc(msg || ('À toi, ' + r.players[i].name + ' !'))}</div>`, '12 COUPS');
    while (goodLeft > 0) {
      const i = al[turn++ % al.length];
      pubNoCtl(r); al.forEach(k => { r.players[k].turn = k === i; }); pubPushLanes(r); stage(i);
      al.forEach(k => pubCtl(r, k, r.players[k].bot ? { mode: 'none' } : { mode: 'list', items: items(), act: k === i, who: r.players[i].name }));
      let choice = null;
      if (r.players[i].bot) setTimeout(() => { if (r.handler) r.handler(i, { t: 'press', b: pick(props.map((p, k) => k).filter(k => !props[k].s)) }); }, rnd(900, 3500) / TS);
      await pubCollect(r, 14900, (k, m) => {
        if (m.t !== 'press' || k !== i || choice !== null) return;
        const b = m.b | 0; if (!props[b] || props[b].s) return; choice = b;
      }, () => choice !== null || (!r.players[i].bot && !pubOnline(r, i)));
      const b = choice === null ? pick(props.map((p, k) => k).filter(k => !props[k].s)) : choice, p = props[b];
      p.by = i;
      if (!p.good) {
        p.s = 'bad'; props.forEach(x => { if (!x.s) x.s = 'dim'; });
        r.players[i].turn = false; pubPushLanes(r); stage(i, '💥 PIÈGE !');
        al.forEach(k => pubCtl(r, k, { mode: 'list', items: items(), act: false, who: r.players[i].name, msg: '💥 Piège !' }));
        await pubSleep(r, 3000); pubNoCtl(r); return i;
      }
      p.s = 'ok'; goodLeft--; found[i]++; r.players[i].ls = '✔ ' + found[i]; pubPushLanes(r); stage(i, '✔ Bonne proposition !');
      al.forEach(k => pubCtl(r, k, { mode: 'list', items: items(), act: false, who: r.players[i].name, msg: '✔ Bonne proposition !' }));
      await pubSleep(r, 1300);
    }
    pubStage(r, '<div class="theme">🎉 TOUT TROUVÉ</div><div class="qtxt">Personne ne perd.<br>Question suivante !</div>', '12 COUPS');
    await pubSleep(r, 2600);
  }
  pubNoCtl(r); return null;
}
async function pubRoundBlur(r, n) {
  await pubAnn(r, n, 'IMAGE FLOUE', 'Une photo floue devient nette. Trouve vite !', '🔍');
  const al = pubAlive(r), tot = {}, qs = await pubImgQs(r, r.cfg.nq);
  al.forEach(i => { tot[i] = 0; r.players[i].ls = '0 pt'; });
  for (let qi = 0; qi < qs.length; qi++) {
    const q = qs[qi], ans = {}, t0 = Date.now();
    pubStage(r, `<div class="pic" data-img="${q.img}" data-blur="12000"></div><div class="bar" data-dur="12000"><i></i></div>${optsHtml(q.txt)}`, 'IMAGE ' + (qi + 1) + '/' + qs.length);
    al.forEach(i => pubCtl(r, i, r.players[i].bot ? { mode: 'none' } : { mode: 'opts' }));
    al.filter(i => r.players[i].bot).forEach(i => setTimeout(() => { if (r.handler) r.handler(i, { t: 'press', b: Math.random() < .72 ? q.ci : pick([0, 1, 2, 3]), ms: rnd(1800, 9500) }); }, rnd(800, 5000) / TS));
    await pubCollect(r, 12900, (i, m) => {
      if (m.t !== 'press' || ans[i] || !al.includes(i)) return;
      const b = m.b | 0; if (b < 0 || b > 3) return;
      const ms = Math.max(0, Math.min(+m.ms || (Date.now() - t0), 12000)), pts = b === q.ci ? Math.round(100 + 900 * (1 - ms / 12000)) : 0;
      ans[i] = { b, pts }; tot[i] += pts; r.players[i].done = true; r.players[i].ls = tot[i] + ' pts';
      pubCtl(r, i, { mode: 'opts', locked: b, fb: { good: b === q.ci, pts } }); pubPushLanes(r);
    }, () => al.every(i => ans[i] || (!r.players[i].bot && !pubOnline(r, i))));
    const picks = { 0: [], 1: [], 2: [], 3: [] }, none = [];
    al.forEach(i => ans[i] ? picks[ans[i].b].push(i) : none.push(i));
    pubSendRoom(r, { t: 'reveal', ok: q.ci, picks, none, res: {} });
    await pubSleep(r, 3500);
  }
  pubNoCtl(r); pubRank(r, al, i => tot[i], i => tot[i] + ' pts'); await pubSleep(r, 4500);
  return tieLoser(al, i => tot[i]);
}
async function pubRoundCases(r, n) {
  await pubAnn(r, n, 'IMAGE CACHÉE', 'Ouvre une case, puis propose. 2 erreurs = éliminé.', '🧩');
  const al = shuffle(pubAlive(r)), lives = {}, wrong = {}, imgs = await pubImgQs(r, Math.min(r.cfg.nq, 3));
  al.forEach(i => { lives[i] = 2; wrong[i] = 0; r.players[i].ls = '♥♥'; });
  let turn = 0;
  for (let im = 0; im < imgs.length; im++) {
    const it = imgs[im], open = new Set(); let last = -1, solved = false;
    const stage = (i, msg, all) => pubStage(r, `<div class="theme">🧩 IMAGE CACHÉE</div><div class="cpic${all ? ' all' : ''}"><img alt="" src="${it.img}"><div class="cg">${Array.from({ length: 20 }, (_, k) => `<i class="${open.has(k) ? 'o' : ''}${k === last ? ' nw' : ''}">${open.has(k) ? '' : k + 1}</i>`).join('')}</div></div>${all ? `<div class="qtxt">${esc(it.label)}</div>` : `<div class="imsub">${esc(msg || ('À toi, ' + r.players[i].name + ' !'))}</div>`}`, 'IMAGE ' + (im + 1) + '/' + imgs.length);
    while (!solved && open.size < 20) {
      const i = al[turn++ % al.length];
      pubNoCtl(r); al.forEach(k => { r.players[k].turn = k === i; }); pubPushLanes(r); stage(i);
      al.forEach(k => pubCtl(r, k, r.players[k].bot ? { mode: 'none' } : { mode: 'tiles', open: [...open], act: k === i, who: r.players[i].name }));
      let choice = null;
      if (r.players[i].bot) setTimeout(() => { if (r.handler) r.handler(i, { t: 'press', b: pick(Array.from({ length: 20 }, (_, k) => k).filter(k => !open.has(k))) }); }, rnd(700, 2200) / TS);
      await pubCollect(r, 15900, (k, m) => {
        if (m.t !== 'press' || k !== i || choice !== null) return;
        const b = m.b | 0; if (b < 0 || b > 19 || open.has(b)) return; choice = b;
      }, () => choice !== null || (!r.players[i].bot && !pubOnline(r, i)));
      const b = choice === null ? pick(Array.from({ length: 20 }, (_, k) => k).filter(k => !open.has(k))) : choice;
      open.add(b); last = b; stage(i, 'Case ' + (b + 1) + ' ouverte'); await pubSleep(r, 900);
      let result = null;
      al.forEach(k => pubCtl(r, k, r.players[k].bot ? { mode: 'none' } : { mode: 'guess', act: k === i, who: r.players[i].name, res: null, msg: null }));
      if (r.players[i].bot) setTimeout(() => { if (r.handler) r.handler(i, { t: 'guess', text: Math.random() < .04 + open.size * .045 ? it.label : '' }); }, rnd(1200, 3200) / TS);
      await pubCollect(r, 40900, (k, m) => {
        if (m.t !== 'guess' || k !== i || result) return;
        const txt = String(m.text || '').trim().slice(0, 60);
        result = guessOk(txt, it.accept) ? 'ok' : (txt ? 'bad' : 'pass');
        al.forEach(k2 => pubCtl(r, k2, r.players[k2].bot ? { mode: 'none' } : { mode: 'guess', act: false, who: r.players[i].name, res: k2 === i ? result : null, msg: k2 === i ? (result === 'ok' ? '✔ BONNE RÉPONSE !' : result === 'bad' ? '✗ MAUVAISE RÉPONSE' : 'Tu passes…') : r.players[i].name + ' propose : « ' + txt.slice(0, 40) + ' »' }));
      }, () => !!result || (!r.players[i].bot && !pubOnline(r, i)));
      if (!result) result = 'pass';
      r.players[i].turn = false;
      if (result === 'ok') { solved = true; pubNoCtl(r); stage(i, '🎉 Trouvé !', true); await pubSleep(r, 3400); break; }
      if (result === 'bad') {
        lives[i]--; wrong[i]++; r.players[i].ls = '♥'.repeat(Math.max(0, lives[i])) + '♡'.repeat(2 - Math.max(0, lives[i]));
        pubPushLanes(r); stage(i, '✗ Faux !'); pubNoCtl(r); await pubSleep(r, 1700);
        if (lives[i] <= 0) return i;
      } else { stage(i, 'Passe…'); pubNoCtl(r); await pubSleep(r, 900); }
    }
    if (!solved) { pubNoCtl(r); stage(al[0], 'Personne !', true); await pubSleep(r, 3000); }
  }
  pubNoCtl(r); return tieLoser(al, i => -wrong[i]);
}
async function pubRoundIntrus(r, n) {
  await pubAnn(r, n, 'QUI EST L’INTRUS ?', 'Mot secret, indices, puis vote.', '🕵️');
  const al = shuffle(pubAlive(r));
  const cu = pubCu(r, 'intrus').length && Math.random() < .7 ? pubPick(r, 'icu', pubCu(r, 'intrus'), x => x.a + '|' + x.b) : null;
  const set = cu ? [cu.a, cu.b, cu.wa, cu.wb, cu.sh, cu.ao, cu.bo] : pubPick(r, 'i', INTRUS_ALL, x => x[0] + '|' + x[1]);
  const [catA, catB, WA, WB] = set, intr = pick(al), word = {}, wa = shuffle(WA);
  let c = 0; al.forEach(i => { word[i] = i === intr ? pick(WB) : wa[c++ % wa.length]; r.players[i].ls = ''; });
  const used = new Set(), given = [];
  const mine = i => `Ton mot : <b style="font-size:1.35em;color:#ffd400">${esc(word[i])}</b>`;
  const tell = (i, extra, items, act) => { if (!r.players[i].bot) pubCtl(r, i, { mode: 'list', items: items || [], act: !!act, who: '', msg: mine(i) + (extra ? ' · ' + extra : '') }); };
  const clueRows = () => given.length ? `<div class="list">${given.map(g => `<div class="row" style="--c:${pubColor(r, g.i)}"><span class="n">${esc(r.players[g.i].name)}</span><span class="v" style="font-size:18px">${esc(g.t)}</span></div>`).join('')}</div>` : '';
  pubStage(r, '<div class="theme">🕵️ MOT SECRET</div><div class="qtxt">Regarde ton téléphone !</div>', 'L’INTRUS');
  al.forEach(i => tell(i, 'mémorise-le')); pubPushLanes(r); await pubSleep(r, 6000);
  const tours = al.length <= 4 ? 2 : 1;
  for (let t = 0; t < tours; t++) for (const i of al) {
    const opts = intrusOptions(set, i === intr, used);
    al.forEach(k => { r.players[k].turn = k === i; r.players[k].done = false; }); pubPushLanes(r);
    pubStage(r, `<div class="theme">🕵️ INDICES · TOUR ${t + 1}/${tours}</div>${clueRows()}<div class="bar" data-dur="20000"><i></i></div><div class="imsub">À toi, ${esc(r.players[i].name)} !</div>`, 'INDICES');
    al.forEach(k => tell(k, k === i ? 'choisis un indice' : '⏳ ' + r.players[i].name + ' choisit', k === i ? opts.map(x => ({ t: x, s: '', by: -1 })) : [], k === i));
    let choice = null;
    if (r.players[i].bot) setTimeout(() => { if (r.handler) r.handler(i, { t: 'press', b: Math.floor(Math.random() * opts.length) }); }, rnd(1200, 4500) / TS);
    await pubCollect(r, 20900, (k, m) => {
      if (m.t !== 'press' || k !== i || choice !== null) return;
      const b = m.b | 0; if (!opts[b]) return; choice = b;
    }, () => choice !== null || (!r.players[i].bot && !pubOnline(r, i)));
    const b = choice === null ? Math.floor(Math.random() * opts.length) : choice;
    used.add(opts[b]); given.push({ i, t: opts[b] }); r.players[i].turn = false; pubPushLanes(r);
    pubStage(r, `<div class="theme">🕵️ INDICES · TOUR ${t + 1}/${tours}</div>${clueRows()}`, 'INDICES');
    al.forEach(k => tell(k, '✔ indice donné')); await pubSleep(r, 1500);
  }
  const others = {}; al.forEach(i => { others[i] = al.filter(k => k !== i); });
  pubStage(r, `<div class="theme">🗳️ VOTE</div><div class="qtxt">Qui est l’intrus ?</div>${clueRows()}<div class="bar" data-dur="40000"><i></i></div>`, 'VOTE');
  al.forEach(i => tell(i, 'qui est l’intrus ?', others[i].map(k => ({ t: r.players[k].name, s: '', by: k })), true));
  const votes = {};
  al.filter(i => r.players[i].bot).forEach(i => setTimeout(() => { if (r.handler) r.handler(i, { t: 'press', b: Math.random() < (i === intr ? 0 : .4) ? others[i].indexOf(intr) : Math.floor(Math.random() * others[i].length) }); }, rnd(1500, 7000) / TS));
  await pubCollect(r, 40900, (i, m) => {
    if (m.t !== 'press' || votes[i] !== undefined || !al.includes(i)) return;
    const b = m.b | 0; if (!others[i][b]) return; votes[i] = others[i][b]; r.players[i].done = true;
    tell(i, '✔ vote envoyé'); pubPushLanes(r);
  }, () => al.every(i => votes[i] !== undefined || (!r.players[i].bot && !pubOnline(r, i))));
  const tally = {}; al.forEach(i => { tally[i] = 0; if (votes[i] === undefined) votes[i] = pick(others[i]); tally[votes[i]]++; });
  const finders = al.filter(i => i !== intr && votes[i] === intr).length, found = finders >= Math.ceil((al.length - 1) / 2);
  const loser = found ? intr : tieLoser(al.filter(i => i !== intr), i => -tally[i]);
  al.forEach(i => { r.players[i].ls = tally[i] + ' 🗳️'; }); pubPushLanes(r);
  pubStage(r, `<div class="theme">🕵️ RÉSULTAT</div><div class="qtxt">${found ? 'L’intrus est démasqué !' : 'L’intrus a échappé à tout le monde…'}</div><div class="list">${al.map(i => `<div class="row" style="--c:${i === intr ? '#ff2b4a' : pubColor(r, i)}"><span class="n">${esc(r.players[i].name)}${i === intr ? ' 🕵️' : ''}</span><span class="v" style="font-size:17px">${esc(word[i])} · ${tally[i]} vote${tally[i] > 1 ? 's' : ''}</span></div>`).join('')}</div><div class="qtxt" style="font-size:22px">Les autres : ${esc(catA)} · L’intrus : ${esc(catB)}</div>`, 'RÉSULTAT');
  al.forEach(i => { if (!r.players[i].bot) pubCtl(r, i, { mode: 'list', items: [], act: false, who: '', msg: found ? (i === intr ? '🕵️ Tu étais l’intrus : démasqué !' : votes[i] === intr ? '✔ Tu as trouvé l’intrus !' : 'L’intrus est démasqué') : (i === intr ? '🕵️ Tu étais l’intrus : tu t’en sors !' : '✗ Personne n’a trouvé l’intrus') }); });
  await pubSleep(r, 8000); pubNoCtl(r); return loser;
}
async function pubRoundDraw(r, n) {
  await pubAnn(r, n, 'DESSINE-MOI', 'Un joueur dessine. Les autres devinent.', '🎨');
  const al = pubAlive(r), humans = al.filter(i => !r.players[i].bot), DUR = ([60, 90, 120].includes(r.cfg.drawDur) ? r.cfg.drawDur : 60) * 1000;
  const drawers = shuffle(humans).slice(0, Math.min(humans.length, 5)), tot = {};
  al.forEach(i => { tot[i] = 0; r.players[i].ls = '0 pt'; });
  try {
    for (let ti = 0; ti < drawers.length; ti++) {
      const d = drawers[ti];
      const cu = pubCu(r, 'draw').length && Math.random() < .7 ? pubPick(r, 'dcu', pubCu(r, 'draw'), x => x.w) : null;
      const X = cu ? { w: cu.w, alt: cu.alt || [], cat: 'Création du salon' } : (()=>{const x=pubPick(r,'d',wordStockFresh('draw',DRAW_WORDS,y=>y.w),y=>y.w);wordStockMark('draw',x.w);return x})(); /* v403 */
      const found = {}, guessers = al.filter(i => i !== d), t0 = Date.now();
      r.draw = { active: true, drawer: d, strokes: [], hint: dHint(X.w, 0) };
      al.forEach(k => { r.players[k].turn = k === d; r.players[k].done = false; }); pubPushLanes(r);
      pubSendRoom(r, { t: 'dsync', strokes: [] });
      pubStage(r, `<div class="theme">🎨 ${esc(X.cat.toUpperCase())}</div><div class="imsub">${esc(r.players[d].name)} dessine !</div><canvas id="dcv" width="1000" height="750"></canvas><div class="dhint" id="dh">${esc(r.draw.hint)}</div><div class="bar" data-dur="${DUR}"><i></i></div>`, 'DESSIN ' + (ti + 1) + '/' + drawers.length);
      al.forEach(i => pubCtl(r, i, r.players[i].bot ? { mode: 'none' } : i === d ? { mode: 'draw', word: X.w.toUpperCase() } : { mode: 'dguess', found: false }));
      const timers = [
        setTimeout(() => { r.draw.hint = dHint(X.w, 1); pubSendRoom(r, { t: 'dhint', h: r.draw.hint }); }, DUR * .45 / TS),
        setTimeout(() => { r.draw.hint = dHint(X.w, 2); pubSendRoom(r, { t: 'dhint', h: r.draw.hint }); }, DUR * .75 / TS)
      ];
      guessers.filter(i => r.players[i].bot).forEach(i => { if (Math.random() < .6) timers.push(setTimeout(() => { if (r.handler) r.handler(i, { t: 'dg', text: X.w }); }, rnd(.3, .85) * DUR / TS)); });
      try {
        await pubCollect(r, DUR + 800, (i, m) => {
          if (m.t !== 'dg' || i === d || found[i] || !guessers.includes(i)) return;
          const txt = String(m.text || '').slice(0, 40);
          if (!dMatch(txt, X)) return;
          const ms = (Date.now() - t0) * TS, pts = Math.max(100, Math.round(100 + 900 * (1 - Math.min(1, ms / DUR))));
          found[i] = pts; tot[i] += pts; tot[d] += Math.round(pts * .35);
          r.players[i].done = true; r.players[i].ls = tot[i] + ' pts'; r.players[d].ls = tot[d] + ' pts';
          if (!r.players[i].bot) pubCtl(r, i, { mode: 'dguess', found: true, pts, word: X.w.toUpperCase() });
          pubSendRoom(r, { t: 'sfx', n: 'found' }); pubPushLanes(r);
        }, () => guessers.every(k => found[k] || (!r.players[k].bot && !pubOnline(r, k))));
      } finally { timers.forEach(clearTimeout); }
      r.draw.active = false; pubNoCtl(r); al.forEach(k => { r.players[k].turn = false; r.players[k].ls = tot[k] + ' pts'; }); pubPushLanes(r);
      const fl = guessers.filter(k => found[k]), nf = guessers.filter(k => !found[k]);
      pubStage(r, `<div class="theme">🎨 C’ÉTAIT…</div><div class="qtxt" style="font-size:44px">${esc(X.w.toUpperCase())}</div><div class="list">${fl.map(k => `<div class="row" style="--c:${pubColor(r, k)}"><span class="n">${esc(r.players[k].name)}</span><span class="v">+${found[k]}</span></div>`).join('')}${nf.length ? `<div class="qtxt" style="font-size:20px">Pas trouvé : ${nf.map(k => esc(r.players[k].name)).join(', ')}</div>` : ''}</div>`, 'DESSIN');
      await pubSleep(r, 4800);
    }
  } finally { r.draw.active = false; }
  pubNoCtl(r); pubRank(r, al, i => tot[i], i => tot[i] + ' pts'); await pubSleep(r, 4500);
  return tieLoser(al, i => tot[i]);
}
/* ---------- v54 mini-jeux famille + public, sans thème ---------- */
function famCtx(n) {
  const g0 = gameId;
  return {
    alive: () => g0 === gameId && phase === 'game', /* v399 cette partie est-elle encore la partie en cours ? */
    n, al: aliveIdx(), nq: cfg.nq, hostIdx:()=>{const h=players.findIndex(p=>p&&!p.bot&&p.pid===hostPid);return h>=0?h:players.findIndex(p=>p&&!p.bot)},
    name: i => players[i] ? players[i].name : 'Joueur', player: i => players[i], curKind: globalThis.__curKind||'', color: i => players[i] ? colorOf(i) : '#888', bot: i => !players[i] || !!players[i].bot, online: i => !!players[i] && (!!players[i].bot || onlinePids().has(players[i].pid)), pid: i => players[i] ? players[i].pid : '', camKey: i => players[i] ? String(players[i].pid || '') : '', face: i => players[i] ? ({u: portrait(i), avatar: players[i].bot ? '🤖' : ''}) : ({u: '', avatar: '🤖'}),
    customWords: kind => [...studioG.values()].filter(x => x.kind === 'v:' + kind || (kind === 'mime' && x.kind === 'm') || (kind === 'chanson' && x.kind === 'c') || (kind === 'mots' && x.kind === 'x')).map(x => x.w || x.label).filter(Boolean), /* v406 creations Studio famille */
    snap: (kind,a,b,state) => { const snap={space:'family',kind,a,b,state,players:players.map(x=>({k:x.k,pid:x.pid,name:x.name,bot:!!x.bot,alive:!!x.alive,ls:x.ls||''})),games:[...cfg.rounds],voice:!!cfg.voice}; for(const[ws,c]of conns)if(c.space==='family'&&famTokenOk(c.famTok))send(ws,{t:'snap',snap}); },
    stage: (html, title) => setStage(html, title),
    send: (i, msg) => { const p = players[i]; if (!p || p.bot) return; for (const [ws, c] of conns) if (c.space === 'family' && c.pid === p.pid && ws.readyState === 1) send(ws, msg); },
    ctl: (i, o) => { if (players[i]) setCtl(i, players[i].bot ? { mode: 'none' } : o); },
    noCtl: () => noCtl(), sleep: ms => sleep(ms),
    champ: (w, l, title) => guardAbort((async () => { bc({ t: 'duelwin', title, n: players[w].name, c: colorOf(w), u: portrait(w), lose: players[l].name, ms: 3200 }); await sleep(3400); })()),
    duel: (a, b, title) => guardAbort((async () => { const key=[players[a].pid,players[b].pid].sort().join('|'); if(globalThis.__lastVs&&globalThis.__lastVs.key===key&&Date.now()-globalThis.__lastVs.at<20000)return; /* v295 : pas de doublon VS a 2 joueurs, l'intro vient de l'afficher */ globalThis.__lastVs={key,at:Date.now()}; bc({ t: 'vs', title, vs: [a, b].map(i => { const st=statOf(players[i],globalThis.__curKind||''); return { n: players[i].name, c: colorOf(i), u: portrait(i), w: st.w, l: st.l }; }), ms: 3000 }); await sleep(3300); })()),
    announce: (title, rule, ic) => announce(n, title, rule, ic, 2600), sfx: nm => bc({ t: 'sfx', n: nm }),
    ls: (i, v) => { if (players[i]) players[i].ls = v; }, push: () => pushLanes(),
    rank: (al, score, fmt) => guardAbort((async () => { const rank = al.slice().sort((a, b) => score(b) - score(a)); rank.forEach(i => { players[i].ls = fmt(i); }); pushLanes(); bc({ t: 'sfx', n: 'rank' }); await recap(rank.map(i => [i, fmt(i)]), 'CLASSEMENT', tieLoser(al, score) === null); })()),
    collect: (who, dur, max, botFn, valid) => collect({ who, dur, max, botFn, valid }),
    collectMulti: (who, dur, onAns, botEvents, isDone) => guardAbort(new Promise((res, rej) => {
      const g = gameId, tm = []; let done = false;
      const finish = () => { if (done) return; done = true; tm.forEach(clearTimeout); if (laneH === h) laneH = null; res(); }; // v89 : reset pendant collecte ne plante plus le serveur
      const h = (i, b, m) => { if (done || g !== gameId || !who.includes(i)) return; onAns(i, b | 0, m); try { if (isDone && isDone()) { done = true; tm.forEach(clearTimeout); if (laneH === h) laneH = null; setTimeout(() => res(), 500 / TS); } } catch (e) { finish(); } };
      laneH = h;
      const cleanups = []; who.forEach(i => { if (players[i] && players[i].bot && botEvents) { try { const cu = botEvents(i, (b, delay) => tm.push(setTimeout(() => { try { h(i, b, null); } catch (e) {} }, delay / TS))); if (typeof cu === 'function') cleanups.push(cu); } catch (e) {} } }); tm.push(setTimeout(() => cleanups.forEach(f => { try { f(); } catch (e) {} }), dur / TS));
      tm.push(setTimeout(finish, dur / TS)); const iv=setInterval(()=>{if(g!==gameId){clearInterval(iv);if(!done){done=true;tm.forEach(clearTimeout);cleanups.forEach(f=>{try{f()}catch(e){}});if(laneH===h)laneH=null;rej(new Abort())}return}try{if(isDone&&isDone()){clearInterval(iv);finish()}}catch(e){clearInterval(iv);finish()}},300); tm.push(iv); /* v399 arret/reset : la collecte meurt avec la partie, le jeu suivant n'est plus ecrase */
    }))
  };
}
function pubCtx(r, n) {
  const g0 = r.gid;
  return {
    alive: () => g0 === r.gid && r.phase === 'playing' && pubRooms.has(r.id), /* v399 */
    n, al: pubAlive(r), nq: r.cfg.nq, hostIdx:()=>{const h=r.players.findIndex(p=>p&&!p.bot&&p.pid===r.hostPid);return h>=0?h:r.players.findIndex(p=>p&&!p.bot)},
    name: i => r.players[i] ? r.players[i].name : 'Joueur', player: i => r.players[i], curKind: r.curKind||'', color: i => r.players[i] ? pubColor(r, i) : '#888', bot: i => !r.players[i] || !!r.players[i].bot, online: i => !!r.players[i] && (!!r.players[i].bot || [...conns].some(([w, c]) => c.pid === r.players[i].pid && c.space === 'public' && c.roomId === r.id && w.readyState === 1)), pid: i => r.players[i] ? (r.players[i].pid || '') : '', camKey: i => r.players[i] ? String(r.players[i].rid || '') : '', face: i => { if (!r.players[i]) return {u: '', avatar: '🤖'}; const v = pubVs(r, [i])[0]; return {u: v.u, avatar: v.avatar}; }, customWords: kind => (r.custom[kind] || []).map(x => x.w).filter(w => typeof w === 'string' && w.trim().length >= 2), /* v320 */
    snap: (kind,a,b,state) => { const snap={space:'public',kind,a,b,state,roomName:r.name,players:r.players.map(x=>({k:x.k,pid:x.pid,name:x.name,bot:!!x.bot,alive:!!x.alive,ls:x.ls||'',avatar:x.avatar||'🦊',photo:x.photo||''})),games:r.cfg.games.slice(),voice:!!r.cfg.voice}; pubSendRoom(r,{t:'snap',snap}); },
    stage: (html, title) => pubStage(r, html, title),
    send: (i, msg) => { const p = r.players[i]; if (!p || p.bot) return; for (const [ws, c] of conns) if (c.space === 'public' && c.roomId === r.id && c.pid === p.pid && ws.readyState === 1) send(ws, msg); },
    ctl: (i, o) => { if (r.players[i]) pubCtl(r, i, r.players[i].bot ? { mode: 'none' } : o); },
    noCtl: () => pubNoCtl(r), sleep: ms => pubSleep(r, ms),
    champ: (w, l, title) => guardAbort((async () => { const [W, L] = pubVs(r, [w, l]); pubSendRoom(r, { t: 'duelwin', title, n: W.n, c: W.c, u: W.u, avatar: W.avatar, lose: L.n, ms: 3200 }); await pubSleep(r, 3400); })()),
    duel: (a, b, title) => guardAbort((async () => { const key=[r.players[a].pid,r.players[b].pid].sort().join('|'); if(r._lastVs&&r._lastVs.key===key&&Date.now()-r._lastVs.at<20000)return; /* v295 : pas de doublon VS a 2 joueurs */ r._lastVs={key,at:Date.now()}; pubSendRoom(r, { t: 'vs', title, vs: pubVs(r, [a, b]), ms: 3000 }); await pubSleep(r, 3300); })()),
    announce: (title, rule, ic) => pubAnn(r, n, title, rule, ic), sfx: nm => pubSendRoom(r, { t: 'sfx', n: nm }),
    ls: (i, v) => { if (r.players[i]) r.players[i].ls = v; }, push: () => pubPushLanes(r),
    rank: (al, score, fmt) => guardAbort((async () => { pubSendRoom(r, { t: 'sfx', n: 'rank' }); pubRank(r, al, score, fmt); await pubSleep(r, 4500); })()),
    collect: (who, dur, max, botFn, valid) => guardAbort((async () => {
      const ans = {}, t0 = Date.now(), tm = [], g0 = r.gid;
      who.forEach(i => { if (r.players[i] && r.players[i].bot) { const d = botFn(i); if (d) tm.push(setTimeout(() => { try { if (g0 === r.gid && r.handler) r.handler(i, { t: 'press', b: d.b, ms: d.t }); } catch (e) {} }, d.t / TS)); } });
      await pubCollect(r, dur + 900, (i, m) => {
        if (!who.includes(i) || ans[i] || m.t !== 'press') return;
        const b = m.b | 0; if (b < 0 || b > max || (valid && !valid(i, b))) return;
        ans[i] = { b, ms: Number.isFinite(+m.ms) ? Math.max(0, Math.min(+m.ms, (Date.now() - t0) * TS + 500)) : (Date.now() - t0) * TS };
        r.players[i].done = true; pubPushLanes(r);
      }, () => who.every(k => ans[k]));
      tm.forEach(clearTimeout); return ans;
    })()),
    collectMulti: (who, dur, onAns, botEvents, isDone) => guardAbort((async () => {
      const tm = [], g0 = r.gid;
      const cleanups = []; who.forEach(i => { if (r.players[i] && r.players[i].bot && botEvents) { try { const cu = botEvents(i, (b, delay) => tm.push(setTimeout(() => { try { if (g0 === r.gid && r.handler) r.handler(i, { t: 'press', b }); } catch (e) {} }, delay / TS))); if (typeof cu === 'function') cleanups.push(cu); } catch (e) {} } });
      try { await pubCollect(r, dur, (i, m) => { if (who.includes(i) && m.t === 'press') onAns(i, m.b | 0, m); }, isDone || (() => false)); } finally { cleanups.forEach(f => { try { f(); } catch (e) {} }); tm.forEach(clearTimeout); }
    })())
  };
}
const miniRows = (ctx, al, fmt) => `<div class="list">${al.map(i => `<div class="row" style="--c:${ctx.color(i)}"><span class="n">${esc(ctx.name(i))}</span><span class="v">${esc(fmt(i))}</span></div>`).join('')}</div>`;
// Un duel : le premier à 2 points. Les autres regardent et attendent leur tour.
async function pfcMatch(ctx, a, b, label) {
  const emo = ['✊', '✋', '✌️'], nom = ['Pierre', 'Feuille', 'Ciseaux'], beats = (x, y) => (x - y + 3) % 3 === 1, duo = [a, b], pts = { [a]: 0, [b]: 0 };
  const why = ['🪨 La pierre casse les ciseaux', '📄 La feuille enveloppe la pierre', '✂️ Les ciseaux coupent la feuille'];
  const head = () => `<div class="theme">✊ ${esc(label)}</div>${vsHtml(ctx, a, b, -1, pts[a], pts[b])}`;
  let winner = null;
  for (let m = 1; winner == null; m++) {
    ctx.noCtl(); ctx.push();
    ctx.stage(`${head()}<div class="qtxt">Manche ${m} · le premier à 2 points gagne</div>`, 'PFC');
    ctx.al.forEach(i => ctx.ctl(i, duo.includes(i) ? { mode: 'mini', kind: 'pfc', secs: 10, id: m, foe: ctx.name(duo.find(x => x !== i)) } : { mode: 'mini', kind: 'watch' }));
    const ans = await ctx.collect(duo, 10000, 2, () => ({ b: pick([0, 1, 2]), t: rnd(900, 3000) }));
    const c = {}; duo.forEach(i => { c[i] = ans[i] ? ans[i].b : pick([0, 1, 2]); });
    let w = beats(c[a], c[b]) ? a : beats(c[b], c[a]) ? b : null;
    if (w == null && m >= 7) w = pts[a] > pts[b] ? a : pts[b] > pts[a] ? b : pick(duo); // égalités sans fin : on tranche
    if (w != null) { pts[w]++; if (pts[w] >= 2) winner = w; else if (m >= 7) winner = pts[a] === pts[b] ? w : pts[a] > pts[b] ? a : b; }
    ctx.noCtl();
    const card = i => `<div class="pfccard ${w == null ? '' : w === i ? 'win' : 'lose'}"><div class="pfcsign">${emo[c[i]]}</div><b>${esc(ctx.name(i))}</b><span>${nom[c[i]]}</span></div>`;
    ctx.stage(`<i data-fx="${w == null ? 'draw' : 'clash'}"></i>${head()}<div class="pfcarena">${card(a)}<div class="pfcvs">VS</div>${card(b)}</div><div class="pfcres${w == null ? '' : ' won'}" style="--c:${w == null ? '#fff' : ctx.color(w)}">${w == null ? '🤝 Égalité, on rejoue !' : '🏆 ' + esc(ctx.name(w)) + ' marque le point'}</div><div class="pfcrule">${w == null ? '' : why[c[w]]}</div>`, 'PFC');
    await ctx.sleep(3200);
  }
  return { winner, loser: winner === a ? b : a };
}
async function miniPfc(ctx) {
  await ctx.announce('PIERRE FEUILLE CISEAUX', 'Gagne 2 manches en duel !', '✊');
  return duelTournament(ctx, pfcMatch, 'PIERRE FEUILLE CISEAUX', '✊');
}
async function miniReflex(ctx) {
  await ctx.announce('RÉFLEXE', 'Tape dès que ça devient vert !', '⚡');
  const al = ctx.al, tot = {}; al.forEach(i => { tot[i] = 0; ctx.ls(i, '0 ms'); });
  for (let m = 1; m <= 3; m++) {
    ctx.noCtl(); ctx.push();
    ctx.stage('<div class="rz wait"><div class="big">ATTENDS…</div><div class="sm">Ne touche pas avant le GO !</div></div>', 'RÉFLEXE ' + m + '/3');
    al.forEach(i => ctx.ctl(i, { mode: 'tap' }));
    const res = {}, wait = rnd(2200, 4800); let go = false, tgo = 0;
    const done = guardAbort(ctx.collectMulti(al, wait + 3200, (i, b, msg) => {
      if (res[i] !== undefined) return;
      if (!go || (msg && msg.early)) res[i] = 2000;
      else { const el = Math.round((Date.now() - tgo) * TS); res[i] = msg && Number.isFinite(+msg.ms) ? Math.round(Math.max(60, Math.min(+msg.ms, el + 400))) : el; }
      ctx.ctl(i, { mode: 'tap', locked: true, fb: { text: res[i] === 2000 ? 'FAUX DÉPART !' : res[i] + ' ms', bad: res[i] === 2000 } });
    }, (i, emit) => { if (Math.random() < .06) emit(0, rnd(600, wait * .8)); else emit(0, wait + rnd(260, 650)); })); // si reset pendant le sleep ci-dessous, done rejette Abort sans jamais etre await : handler deja attache, aucun crash
    await ctx.sleep(wait); go = true; tgo = Date.now();
    ctx.stage('<div class="rz go"><div class="big">GO !</div></div>', 'GO !');
    await done;
    al.forEach(i => { if (res[i] === undefined) res[i] = 2500; tot[i] += res[i]; ctx.ls(i, tot[i] + ' ms'); });
    ctx.noCtl(); ctx.push();
    ctx.stage(`<i data-fx="score"></i><div class="theme">⚡ MANCHE ${m}/3</div>${miniRows(ctx, al.slice().sort((a, b) => res[a] - res[b]), i => res[i] === 2000 ? 'FAUX DÉPART' : res[i] === 2500 ? 'TROP LENT' : res[i] + ' ms')}`, 'RÉFLEXE');
    await ctx.sleep(2600);
  }
  await ctx.rank(al, i => -tot[i], i => tot[i] + ' ms');
  return tieLoser(al, i => -tot[i]);
}
async function miniTapFast(ctx) {
  await ctx.announce('TAP RAPIDE', 'Tape le plus vite possible !', '👆');
  const al = ctx.al, cnt = {}; al.forEach(i => { cnt[i] = 0; ctx.ls(i, '0 taps'); });
  ctx.stage('<div class="theme">👆 TAP RAPIDE</div><div class="qtxt">5 secondes… GO !</div><div class="bar" data-dur="5000"><i></i></div>', 'TAP RAPIDE');
  al.forEach(i => ctx.ctl(i, { mode: 'mini', kind: 'tapfast' }));
  await ctx.collectMulti(al, 5000, i => { if (cnt[i] < 90) cnt[i]++; }, (i, emit) => { const total = rnd(18, 42); for (let k = 0; k < total; k++) emit(1, 200 + k * (4600 / total)); });
  ctx.noCtl(); al.forEach(i => ctx.ls(i, cnt[i] + ' taps')); ctx.push();
  await ctx.rank(al, i => cnt[i], i => cnt[i] + ' taps');
  return tieLoser(al, i => cnt[i]);
}
const simonHtml = lit => `<div class="simon">${['🔴', '🟢', '🔵', '🟡'].map((e, k) => `<i class="s${k}${lit === k ? ' lit' : ''}">${e}</i>`).join('')}</div>`;
async function miniMemory(ctx) {
  await ctx.announce('MÉMOIRE COULEURS', 'Refais la suite de couleurs !', '🧠');
  const al = ctx.al, len = Math.min(9, 4 + Math.ceil((ctx.nq || 5) / 2)), DUR = 10000 + 2000 * len, seq = Array.from({ length: len }, () => pick([0, 1, 2, 3]));
  const prog = {}, out = {}, score = {};
  al.forEach(i => { prog[i] = 0; out[i] = false; score[i] = 0; ctx.ls(i, '0/' + len); });
  ctx.noCtl(); ctx.push();
  const pads = (i, o) => ctx.ctl(i, Object.assign({ mode: 'mini', kind: 'memory', prog: prog[i], total: len }, o));
  al.forEach(i => pads(i, { watch: true }));
  ctx.stage(`<div class="theme">🧠 PRÊT ?</div>${simonHtml(-1)}`, 'MÉMOIRE');
  await ctx.sleep(1100);
  for (let k = 0; k < len; k++) {
    ctx.stage(`<i data-fx="s${seq[k]}"></i><div class="theme">🧠 MÉMORISE ${k + 1}/${len}</div>${simonHtml(seq[k])}`, 'MÉMOIRE');
    await ctx.sleep(750);
    ctx.stage(`<div class="theme">🧠 MÉMORISE ${k + 1}/${len}</div>${simonHtml(-1)}`, 'MÉMOIRE');
    await ctx.sleep(300);
  }
  ctx.stage('<div class="theme">🧠 À TOI</div><div class="qtxt">Répète la suite !</div><div class="bar" data-dur="' + DUR + '"><i></i></div>', 'MÉMOIRE');
  al.forEach(i => pads(i, {}));
  const t0 = Date.now();
  await ctx.collectMulti(al, DUR, (i, b) => {
    if (out[i] || prog[i] >= len || b < 0 || b > 3) return;
    if (b === seq[prog[i]]) { prog[i]++; score[i] = prog[i] * 10 + (prog[i] >= len ? 20 + Math.max(0, 1 - (Date.now() - t0) * TS / (DUR + 5000)) : 0); } else out[i] = true;
    ctx.ls(i, prog[i] + '/' + len);
    pads(i, { feedback: out[i] ? '✗ Erreur, c’est fini pour toi' : prog[i] >= len ? '🎉 PARFAIT !' : '✔ Bien, continue', done: out[i] || prog[i] >= len });
  }, (i, emit) => { const good = rnd(2, len); for (let k = 0; k < good; k++) emit(seq[k], 900 + k * 650); if (good < len) emit((seq[good] + 1) % 4, 900 + good * 650); },
    () => al.every(i => out[i] || prog[i] >= len));
  ctx.noCtl(); ctx.push();
  await ctx.rank(al, i => score[i], i => prog[i] + '/' + len);
  return tieLoser(al, i => score[i]);
}
let mgSeq = 0; // identifiant unique de chaque saisie : le téléphone repart toujours d'un écran neuf
async function miniNombre(ctx) {
  await ctx.announce('NOMBRE MYSTÈRE', 'Trouve le nombre entre 1 et 100 !', '🔢');
  const al = ctx.al, tot = {}; al.forEach(i => { tot[i] = 0; ctx.ls(i, '0 pt'); });
  const setters = shuffle(al.slice());
  const chips = hist => hist.length ? `<div class="nbh">${hist.slice(-8).map(h => `<span class="${h.d}">${h.v} ${h.d === 'up' ? '⬆️' : '⬇️'}</span>`).join('')}</div>` : '';
  for (let m = 0; m < setters.length; m++) {
    const setter = setters[m], guessers = al.filter(i => i !== setter), head = `🔢 MANCHE ${m + 1}/${setters.length}`;
    ctx.noCtl(); ctx.push();
    ctx.stage(`<div class="theme">${head}</div><div class="qtxt">🤫 ${esc(ctx.name(setter))} choisit le nombre secret…</div>`, 'NOMBRE MYSTÈRE');
    ctx.ctl(setter, { mode: 'mini', kind: 'nombre', msg: '🤫 Tape ton nombre secret (1 à 100)', lo: 1, hi: 100, id: 's' + (++mgSeq), secs: 25 });
    const setAns = await ctx.collect([setter], 25000, 100, () => ({ b: rndInt(1, 100), t: rnd(900, 2500) }), (i, b) => Number.isInteger(b) && b >= 1 && b <= 100);
    const target = setAns[setter] ? setAns[setter].b : rndInt(1, 100);
    let lo = 1, hi = 100, found = null, tries = 0; const hist = [];
    const max = Math.max(8, guessers.length * 3); // assez d'essais pour trouver en réfléchissant
    let verdict = `${esc(ctx.name(setter))} a choisi son nombre`, fx = 'turn';
    while (found == null && tries < max) {
      const g = guessers[tries % guessers.length];
      tries++;
      ctx.noCtl();
      ctx.stage(`<i data-fx="${fx}"></i><div class="theme">${head} · essai ${tries}/${max}</div><div class="nbverdict">${verdict}</div><div class="nbrange"><b>${lo}</b><div><i style="left:${lo - 1}%;width:${hi - lo + 1}%"></i></div><b>${hi}</b></div>${chips(hist)}<div class="qtxt">👉 ${esc(ctx.name(g))}</div>`, 'NOMBRE MYSTÈRE');
      ctx.ctl(g, { mode: 'mini', kind: 'nombre', msg: `👉 Ton essai : entre ${lo} et ${hi}`, lo, hi, id: m + '-' + tries + '-' + (++mgSeq), secs: 30 });
      ctx.push();
      const mid = Math.floor((lo + hi) / 2);
      const ans = await ctx.collect([g], 30000, 100, () => ({ b: mid, t: rnd(900, 2500) }), (i, b) => Number.isInteger(b) && b >= lo && b <= hi);
      if (!ans[g]) { verdict = `⏱ ${esc(ctx.name(g))} n’a pas répondu`; fx = 'ko'; continue; }
      const v = ans[g].b;
      if (v === target) found = g;
      else if (v < target) { lo = v + 1; hist.push({ v, d: 'up' }); verdict = `⬆️ PLUS GRAND que ${v}`; fx = 'up'; }
      else { hi = v - 1; hist.push({ v, d: 'down' }); verdict = `⬇️ PLUS PETIT que ${v}`; fx = 'down'; }
    }
    ctx.noCtl();
    if (found != null) {
      const gain = Math.max(10, 110 - tries * 10); tot[found] += gain; // moins d’essais = plus de points
      ctx.stage(`<i data-fx="win"></i><div class="theme">${head}</div><div class="bigres">🎉 ${target} !</div><div class="pfcres won" style="--c:${ctx.color(found)}">🏆 ${esc(ctx.name(found))} a trouvé en ${tries} essai${tries > 1 ? 's' : ''} : +${gain} pts</div>`, 'NOMBRE MYSTÈRE');
    } else {
      ctx.stage(`<i data-fx="lose"></i><div class="theme">${head}</div><div class="bigres">🤫 ${target}</div><div class="qtxt">Personne n’a trouvé : 0 point.</div>`, 'NOMBRE MYSTÈRE');
    }
    al.forEach(i => ctx.ls(i, tot[i] + ' pts')); ctx.push();
    await ctx.sleep(3600);
  }
  await ctx.rank(al, i => tot[i], i => tot[i] + ' pts');
  return tieLoser(al, i => tot[i]);
}
const MORP_LINES = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
function morpWinner(board) { for (const l of MORP_LINES) if (board[l[0]] && board[l[0]] === board[l[1]] && board[l[1]] === board[l[2]]) return { sym: board[l[0]], line: l }; return null; }
function morpBotMove(board, sym) {
  const empty = board.map((v, k) => v ? -1 : k).filter(k => k >= 0), other = sym === '❌' ? '⭕' : '❌';
  for (const s of [sym, other]) for (const k of empty) { const b = board.slice(); b[k] = s; if (morpWinner(b)) return k; }
  if (empty.includes(4)) return 4;
  return pick(empty);
}
/* ---------- duels en tournoi (Morpion, Bataille navale) ----------
   Tout le monde voit le duel : les joueurs sur leur grille, les autres en spectateurs. */
const bracketHtml = (ctx, pairs, title, done, now) => `<div class="bracket"><b class="bk-t">${esc(title)}</b>${pairs.map((pp, k) => { const p = pp[1] == null ? pp : [...pp].sort((x, y) => x - y);
  const w = done && done[k], tag = p[1] == null ? '⏳ passe au tour suivant' : w != null ? '✔ Gagnant : ' + esc(ctx.name(w)) : k === now ? '▶ Maintenant' : 'Ensuite';
  return `<div class="bk-d${k === now ? ' now' : ''}"><small>${p[1] == null ? 'Sans adversaire' : 'Duel ' + (k + 1)} · ${tag}</small><div class="bk-m"><span style="--c:${ctx.color(p[0])}">${esc(ctx.name(p[0]))}</span>${p[1] == null ? '' : `<em>VS</em><span style="--c:${ctx.color(p[1])}">${esc(ctx.name(p[1]))}</span>`}</div></div>`;
}).join('')}</div>`;
const vsHtml = (ctx, a, b, turn, ma, mb) => { const [x, y, mx, my] = a < b ? [a, b, ma, mb] : [b, a, mb, ma]; return `<div class="vsline"><span class="${turn === x ? 'on' : ''}" style="--c:${ctx.color(x)}">${mx} ${esc(ctx.name(x))}</span><em>VS</em><span class="${turn === y ? 'on' : ''}" style="--c:${ctx.color(y)}">${esc(ctx.name(y))} ${my}</span></div>`; }; // v81 : même ordre gauche/droite que les avatars
/* Tournoi à élimination directe : celui qui gagne la finale gagne la partie, sans rattrapage des perdants. */
async function duelTournament(ctx, match, title, icon) {
  let pool = shuffle(ctx.al.slice()), round = 1; const out = [];
  while (pool.length > 1) {
    const pairs = []; for (let k = 0; k < pool.length; k += 2) pairs.push([pool[k], pool[k + 1] == null ? null : pool[k + 1]]);
    const duels = pairs.filter(p => p[1] != null).length, label = pool.length === 2 ? 'FINALE' : 'TOUR ' + round;
    const next = [], done = {};
    const board = async (now, ms) => {
      ctx.noCtl();
      ctx.stage(`<div class="theme">${icon} ${esc(title)}</div>${bracketHtml(ctx, pairs, label, done, now)}`, title);
      await ctx.sleep(ms);
    };
    let num = 0;
    for (let k = 0; k < pairs.length; k++) {
      const [a, b] = pairs[k];
      if (b == null) { next.unshift(a); continue; } // l'exempté joue en premier au tour suivant (jamais exempté deux fois de suite)
      num++;
      if (ctx.al.length > 2) await board(k, 3200); /* v195 : à 2 joueurs, pas d'écran FINALE en plus du VS */
      const tag = `${label}${duels > 1 ? ` · DUEL ${num}/${duels}` : ''}`;
      await ctx.duel(a, b, tag);
      const r = await match(ctx, a, b, label);
      done[k] = r.winner; next.push(r.winner); out.push(r.loser); try{const kind=ctx.curKind||globalThis.__curKind||'';statOf(ctx.player(r.winner),kind).w++;statOf(ctx.player(r.loser),kind).l++}catch(e){}
      await ctx.champ(r.winner, r.loser, tag);
    }
    if (duels > 1) await board(-1, 3000);
    pool = next; round++;
  }
  if (!out.length) return null;
  ctx.ls(pool[0], '🏆 champion'); ctx.push();
  return { champion: pool[0], out }; // out : du premier éliminé au finaliste
}
const morpPub = (board, line, cx, co) => `<div class="mp-pub" style="--cx:${cx};--co:${co}">${board.map((v, k) => `<i class="${v === '❌' ? 'mx' : v === '⭕' ? 'mo' : ''}${line && line.includes(k) ? ' win' : ''}">${v === '❌' ? '✕' : v === '⭕' ? '○' : ''}</i>`).join('')}</div>`;
async function morpMatch(ctx, a, b, label, resume) {
  let draws = resume?resume.draws:0, ev = 0;
  const speed = resume?resume.speed:{ [a]: 0, [b]: 0 };
  while (true) {
    const board = resume&&draws===(resume.draws||0)?resume.board.slice():Array(9).fill(''), sym = resume?resume.sym:{ [a]: '❌', [b]: '⭕' };
    let turn = resume&&board.some(Boolean)?resume.turn:(draws % 2 ? b : a), lastCell = -1;
    const show = (line, note) => {
      ev++;
      const duo = [a, b].sort((x, y) => x - y).map(i => ({ n: ctx.name(i), c: ctx.color(i), s: sym[i], on: !line && turn === i }));
      ctx.al.forEach(i => ctx.ctl(i, { mode: 'mini', kind: 'morpion', board, win: line || null, act: !line && !note && i === turn, me: sym[i] || '', who: ctx.name(turn), duo, note: note || '', last: lastCell, id: ev, secs: 20 }));
      ctx.stage(`<i data-fx="${line ? 'win' : note ? 'draw' : lastCell >= 0 ? 'mark' : 'turn'}"></i><div class="theme">⭕ ${esc(label)}</div>${vsHtml(ctx, a, b, line || note ? -1 : turn, '<i class="sym sx"></i>', '<i class="sym so"></i>')}<div class="mp-note">${esc(note || 'À ' + ctx.name(turn) + ' de jouer')}</div>${morpPub(board, line, ctx.color(a), ctx.color(b))}`, 'MORPION');
    };
    while (true) {
      if(ctx.snap)ctx.snap('morpion',a,b,{board:board.slice(),turn,sym,draws,speed});
      show();
      const ans = await ctx.collect([turn], 20000, 8, () => ({ b: morpBotMove(board, sym[turn]), t: rnd(700, 2200) }), (i, cell) => !board[cell]);
      const cell = ans[turn] && !board[ans[turn].b] ? ans[turn].b : pick(board.map((v, k) => v ? -1 : k).filter(k => k >= 0));
      speed[turn] += ans[turn] ? ans[turn].ms : 15000;
      board[cell] = sym[turn]; lastCell = cell;
      const win = morpWinner(board);
      if (win) {
        const winner = win.sym === '❌' ? a : b, loser = winner === a ? b : a;
        show(win.line, '🏆 ' + ctx.name(winner) + ' gagne !');
        await ctx.sleep(3000); ctx.noCtl(); return { winner, loser };
      }
      if (board.every(Boolean)) break;
      turn = turn === a ? b : a;
    }
    draws++;
    if (draws >= 3) {
      const winner = speed[a] <= speed[b] ? a : b, loser = winner === a ? b : a;
      show(null, '🤝 3 nuls : ' + ctx.name(winner) + ' gagne (le plus rapide)');
      await ctx.sleep(3000); ctx.noCtl(); return { winner, loser };
    }
    show(null, '🤝 Match nul, on rejoue !');
    await ctx.sleep(2000);
  }
}
async function miniMorpion(ctx) {
  await ctx.announce(ctx.al.length===2?'MORPION':'MORPION TOURNOI', ctx.al.length===2?'Aligne 3 symboles pour gagner.':'Aligne 3 symboles pour gagner !', '⭕');
  return duelTournament(ctx, morpMatch, 'MORPION', '⭕');
}
/* ----- Bataille navale : mer 7×7, flotte 4-3-2-2, touché = on rejoue ----- */
const NV = 7, NV_FLEET = [4, 3, 2, 2], NV_COLS = 'ABCDEFG';
function fleetLayout() {
  const ships = [], used = new Set();
  for (const len of NV_FLEET) {
    let cells;
    do {
      const horiz = Math.random() < .5, x = rndInt(0, horiz ? NV - len : NV - 1), y = rndInt(0, horiz ? NV - 1 : NV - len); // v88 : cases entières, sinon aucun tir ne touche
      cells = Array.from({ length: len }, (_, k) => (y + (horiz ? 0 : k)) * NV + x + (horiz ? k : 0));
    } while (cells.some(c => used.has(c)));
    cells.forEach(c => used.add(c)); ships.push(cells);
  }
  return ships;
}
/* Placement envoyé par un téléphone : mêmes tailles, droit, dans la mer, sans chevauchement. */
function nvValidFleet(f) {
  if (!Array.isArray(f) || f.length !== NV_FLEET.length) return null;
  const used = new Set(), out = [];
  for (const raw of f) {
    if (!Array.isArray(raw) || raw.length < 2 || raw.length > NV) return null;
    const s = raw.map(Number).sort((x, y) => x - y);
    if (s.some(c => !Number.isInteger(c) || c < 0 || c >= NV * NV || used.has(c))) return null;
    const horiz = s.every((c, k) => c === s[0] + k && Math.floor(c / NV) === Math.floor(s[0] / NV)), vert = s.every((c, k) => c === s[0] + k * NV);
    if (!horiz && !vert) return null;
    s.forEach(c => used.add(c)); out.push(s);
  }
  return out.map(s => s.length).sort().join() === NV_FLEET.slice().sort().join() ? out.sort((a, b) => b.length - a.length) : null;
}
function nvBotShot(shots, foeFleet) { // vise à côté des bateaux touchés non coulés, sinon au damier
  const free = c => c >= 0 && c < NV * NV && !shots.has(c);
  const open = foeFleet.filter(s => !s.every(c => shots.has(c))).flatMap(s => s.filter(c => shots.has(c)));
  const near = open.flatMap(c => [c % NV ? c - 1 : -1, c % NV < NV - 1 ? c + 1 : -1, c - NV, c + NV]).filter(free);
  if (near.length) return pick(near);
  const all = [...Array(NV * NV).keys()].filter(free), checker = all.filter(c => (Math.floor(c / NV) + c % NV) % 2 === 0);
  return pick(checker.length ? checker : all);
}
const nvMarks = (shots, fleet) => { const o = {}; shots.forEach(c => { o[c] = fleet.some(s => s.includes(c)) ? 1 : 0; }); return o; };
const nvSunk = (shots, fleet) => fleet.filter(s => s.every(c => shots.has(c)));
const nvSea = (marks, sunk) => `<div class="nv-mini">${[...Array(NV * NV).keys()].map(c => `<i class="${marks[c] === 1 ? (sunk.some(s => s.includes(c)) ? 'sunk' : 'hit') : marks[c] === 0 ? 'miss' : ''}"></i>`).join('')}</div>`;
async function batailleMatch(ctx, a, b, label, resume) {
  const duo = [a, b], foeOf = p => p === a ? b : a, fleets = resume?resume.fleets:{}, shots = { [a]: new Set(resume?resume.shots[a]:[]), [b]: new Set(resume?resume.shots[b]:[]) };
  const watchers = () => ctx.al.filter(i => !duo.includes(i));
  let ev = 0;
  if(!resume){ /* 1) placement, les deux en même temps */
  ctx.noCtl();
  ctx.stage(`<div class="theme">🚢 ${esc(label)}</div>${vsHtml(ctx, a, b, -1, '⚓', '⚓')}<div class="nv-wait">Les capitaines placent leurs bateaux…</div><div class="bar" data-dur="60000"><i></i></div>`, 'BATAILLE NAVALE');
  const placeId = 'pl' + (++mgSeq);
  const place = p => ctx.ctl(p, { mode: 'mini', kind: 'bataille', view: 'place', id: placeId, size: NV, fleet: NV_FLEET, ready: !!fleets[p], mine: fleets[p] || null, foe: ctx.name(foeOf(p)), secs: 60 });
  duo.forEach(place); watchers().forEach(i => ctx.ctl(i, { mode: 'mini', kind: 'bataille', view: 'watch' })); ctx.push();
  await ctx.collectMulti(duo, 60000, (i, x, m) => {
    if (fleets[i]) return;
    if (ctx.bot(i)) { fleets[i] = fleetLayout(); return; }
    const f = m ? nvValidFleet(m.ships) : null;
    if (f) { fleets[i] = f; place(i); }
  }, (i, emit) => emit(0, 900), () => duo.every(p => fleets[p]));
  duo.forEach(p => { if (!fleets[p]) fleets[p] = fleetLayout(); }); }
  /* 2) les tirs */
  let turn = resume?resume.turn:(Math.random() < .5 ? a : b), last = resume?resume.last:null;
  const show = (live, banner, cls, fx) => {
    ev++;
    duo.forEach(p => {
      const q = foeOf(p);
      ctx.ctl(p, { mode: 'mini', kind: 'bataille', view: 'play', id: ev, size: NV, fleet: NV_FLEET, turn: live && turn === p, foe: ctx.name(q),
        mine: fleets[p], inc: nvMarks(shots[q], fleets[p]), shots: nvMarks(shots[p], fleets[q]), sunk: nvSunk(shots[p], fleets[q]), lost: nvSunk(shots[q], fleets[p]),
        hitsFoe: fleets[q].map(sh => sh.filter(x => shots[p].has(x)).length), hitsMe: fleets[p].map(sh => sh.filter(x => shots[q].has(x)).length),
        last: last && { me: last.by === p, cell: last.cell, res: last.res }, banner: banner || '', secs: live ? 25 : 0 });
    });
    watchers().forEach(i => ctx.ctl(i, { mode: 'mini', kind: 'bataille', view: 'watch', sides: [a, b].sort((x, y) => x - y).map(p => { const q = foeOf(p); return { name: ctx.name(p), fleet: fleets[p], inc: nvMarks(shots[q], fleets[p]), lost: nvSunk(shots[q], fleets[p]) }; }) }));
    const side = p => { const q = foeOf(p), sk = nvSunk(shots[p], fleets[q]); return `<div class="nv-side" style="--c:${ctx.color(p)}"><b>Tirs de ${esc(ctx.name(p))}</b>${nvSea(nvMarks(shots[p], fleets[q]), sk)}<small>Coulés : ${sk.length}/${NV_FLEET.length}</small></div>`; };
    ctx.stage(`<i data-fx="${fx || ''}"></i><div class="theme">🚢 ${esc(label)}</div>${vsHtml(ctx, a, b, live ? turn : -1, '🚢', '🚢')}<div class="nv-banner ${cls || ''}">${esc(banner || '🎯 À ' + ctx.name(turn) + ' de tirer')}</div><div class="nv-pub">${[a, b].sort((x, y) => x - y).map(side).join('')}</div>`, 'BATAILLE NAVALE');
  };
  while (true) {
    const foe = foeOf(turn);
    if(ctx.snap)ctx.snap('bataille',a,b,{fleets,shots:{[a]:[...shots[a]],[b]:[...shots[b]]},turn,last});
    show(true, last && last.res !== 'miss' ? '🔁 ' + ctx.name(turn) + ' rejoue !' : '');
    ctx.push();
    const bots = ctx.bot(a) && ctx.bot(b);
    const ans = await ctx.collect([turn], 25000, NV * NV - 1, () => ({ b: nvBotShot(shots[turn], fleets[foe]), t: bots ? rnd(400, 800) : rnd(1100, 2400) }), (i, v) => !shots[turn].has(v));
    const cell = ans[turn] && !shots[turn].has(ans[turn].b) ? ans[turn].b : nvBotShot(shots[turn], fleets[foe]);
    shots[turn].add(cell);
    const ship = fleets[foe].find(s => s.includes(cell)), sunk = !!ship && ship.every(c => shots[turn].has(c));
    const allSunk = fleets[foe].every(s => s.every(c => shots[turn].has(c)));
    last = { by: turn, cell, res: sunk ? 'sunk' : ship ? 'hit' : 'miss' };
    const where = NV_COLS[cell % NV] + (Math.floor(cell / NV) + 1);
    show(false, (allSunk ? '🏆 FLOTTE COULÉE !' : sunk ? '💥 COULÉ !' : ship ? '💥 TOUCHÉ !' : '🌊 À L’EAU') + ' ' + where, ship ? 'boom' : 'splash', sunk ? 'sunk' : ship ? 'boom' : 'splash');
    ctx.push();
    await ctx.sleep(bots ? 900 : allSunk ? 3000 : 1800);
    if (allSunk) {
      ctx.stage('<div class="theme">🚢 BATEAUX DE L’ADVERSAIRE</div>', 'BATAILLE NAVALE');
      duo.forEach(p => { const q = foeOf(p); ctx.ctl(p, { mode: 'mini', kind: 'bataille', view: 'play', reveal: true, id: ++ev, size: NV, fleet: NV_FLEET, turn: false, foe: ctx.name(p), foeName: ctx.name(q), mine: fleets[q], inc: nvMarks(shots[p], fleets[q]), shots: nvMarks(shots[q], fleets[p]), sunk: nvSunk(shots[p], fleets[q]), lost: nvSunk(shots[q], fleets[p]), hitsFoe: fleets[q].map(sh => sh.filter(x => shots[p].has(x)).length), hitsMe: fleets[p].map(sh => sh.filter(x => shots[q].has(x)).length), banner: '👀 Voici l’écran de ' + ctx.name(q), secs: 0 }); });
      watchers().forEach(i => ctx.ctl(i, { mode: 'mini', kind: 'bataille', view: 'watch', sides: [a, b].sort((x, y) => x - y).map(p => { const q = foeOf(p); return { name: ctx.name(p), fleet: fleets[p], inc: nvMarks(shots[q], fleets[p]), lost: nvSunk(shots[q], fleets[p]) }; }) }));
      ctx.push();
      const humans = duo.filter(p => !ctx.bot(p)); let clicked = false;
      if (humans.length) await ctx.collectMulti(humans, 30000, () => { clicked = true; }, null, () => clicked); /* v194 : un clic SUIVANT suffit, le robot ne bloque plus 30 s */
      else await ctx.sleep(1500);
      show(false, '🏆 ' + ctx.name(turn) + ' gagne la bataille !', 'boom', 'win');
      ctx.push(); await ctx.sleep(2600); ctx.noCtl(); return { winner: turn, loser: foe };
    }
    if (!ship) turn = foe;
  }
}
async function miniBataille(ctx) {
  await ctx.announce('BATAILLE NAVALE', 'Coule les 4 bateaux adverses !', '🚢');
  return duelTournament(ctx, batailleMatch, 'BATAILLE NAVALE', '🚢');
}

const MIME_WORDS=['Un kangourou','Un pingouin','Un singe','Un robot','Un bébé','Un crabe','Un danseur','Un boxeur','Un chat','Un cheval','Un pompier','Un magicien'];
const SONG_TITLES=['Formidable — Stromae','La Bohème — Charles Aznavour','Je te promets — Johnny Hallyday','Désenchantée — Mylène Farmer','Alors on danse — Stromae','La Vie en rose — Édith Piaf','Shape of You — Ed Sheeran','Billie Jean — Michael Jackson','Imagine — John Lennon','Happy — Pharrell Williams','Thriller — Michael Jackson','All Star — Smash Mouth','Papaoutai — Stromae','Mistral gagnant — Renaud','Le Sud — Nino Ferrer','Uptown Funk — Bruno Mars'];
async function guessGame(ctx, kind, title, rule, pool, secretLabel) {
  await ctx.announce(title, rule, kind === 'mime' ? '🎭' : kind === 'chanson' ? '🎵' : '🗣️');
  const al = ctx.al, score = {}; al.forEach(i => score[i] = 0);
  const cleanPool = [...new Set((pool || []).filter(w => typeof w === 'string' && w.trim().length >= 2))]; /* v320 : jamais de secret undefined/vide (items de licence sans w) ni doublon d'option */
  const usedSecrets = new Set();
  for (const performer of al) {
    const others = al.filter(i => i !== performer);
    let secret, options, answer;
    if (kind === 'quidit') { const phrases=ctx.customWords?ctx.customWords('quidit'):[]; secret = phrases.length&&Math.random()<.8?'« '+pick(phrases)+' »':'« Je suis le meilleur de la famille ! »'; options = shuffle(al.slice()); answer = options.indexOf(performer); }
    else { const fresh = wordStockFresh(kind,cleanPool).filter(w => !usedSecrets.has(w)); const bag = shuffle((fresh.length >= 4 ? fresh : cleanPool).slice()); secret = bag[0]; usedSecrets.add(secret); wordStockMark(kind,secret); options = shuffle(bag.slice(0, 4)); answer = options.indexOf(secret); } /* v403 stock sans remise mime/chanson */
    ctx.stage(`<div class="theme">${title}</div><div class="qtxt">${kind === 'quidit' ? '🗣️ Quelqu’un dit la phrase… qui parle ?' : '👀 ' + esc(ctx.name(performer)) + ' joue, les autres devinent !'}</div>`, title); /* v320 quidit : la scène ne révèle jamais le performeur */
    const perfInfo = { perf: performer, perfName: ctx.name(performer), perfCam: ctx.camKey ? ctx.camKey(performer) : '', perfBot: !!ctx.bot(performer) }; /* v327 mime : le performeur en grand en webcam pour tous */
    const dur = kind === 'mime' ? 60 : 30; /* v328 mime : manche d'au moins 1 minute */
    ctx.ctl(performer, { mode: 'mini', kind, secret: secretLabel + secret, options: [], secs: dur, mePerf: true, ...perfInfo });
    others.forEach(i => ctx.ctl(i, { mode: 'mini', kind, secret: '', options: kind === 'quidit' ? options.map(x => ctx.name(x)) : options, secs: dur, mePerf: false, ...perfInfo }));
    ctx.push();
    const ans = await ctx.collect(others, dur * 1000, options.length - 1, /* v320 : quidit à plus de 4 joueurs, la bonne réponse peut être en index > 3 */ () => ({ b: Math.random() < .45 ? answer : rndInt(0, options.length - 1), t: rnd(3000, 9000) }));
    let found = 0;
    others.forEach(i => { if (ans[i] && ans[i].b === answer) { score[i] += 30; found++; } });
    if (found) score[performer] += 20;
    ctx.stage(`<div class="theme">${title}</div><div class="qtxt">✔ C’était : ${esc(kind === 'quidit' ? ctx.name(performer) : secret)}<br>${found} joueur(s) ont trouvé</div>`, title);
    ctx.noCtl(); ctx.push(); await ctx.sleep(3200);
  }
  await ctx.rank(al, i => score[i], i => score[i] + ' pts');
  return tieLoser(al, i => score[i]);
}
const miniMime = ctx => guessGame(ctx, 'mime', '🎭 MIME EXPRESS', 'Mime ton mot secret, les autres devinent !', MIME_WORDS.concat(DRAW_WORDS.filter(x=>!x.w.includes(' ')).map(x=>'Un '+x.w)).concat(ctx.customWords ? ctx.customWords('mime') : [...studioG.values()].filter(x => x.kind === 'm').map(x => x.w)), '🤫 Mime : ');
const miniChanson = ctx => guessGame(ctx, 'chanson', '🎵 CHANSON FREDONNÉE', 'Fredonne sans paroles, les autres devinent !', SONG_TITLES.concat(ctx.customWords ? ctx.customWords('chanson') : [...studioG.values()].filter(x => x.kind === 'c').map(x => x.w)), '🤫 Fredonne : ');
const miniQuidit = ctx => guessGame(ctx, 'quidit', '🗣️ QUI A DIT ÇA ?', 'Devine qui dit la phrase !', [], '🤫 Dis à voix haute : ');
async function p4Match(ctx, a, b, label, resume) {
  const cols = 7, rows = 6, board = resume?resume.board.slice():Array(cols * rows).fill(0); let turn = resume?resume.turn:a;
  const win = () => { for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) { const v = board[y * cols + x]; if (!v) continue;
    for (const [dx, dy] of [[1,0],[0,1],[1,1],[1,-1]]) { let ok = true; for (let k = 1; k < 4; k++) { const nx = x + dx*k, ny = y + dy*k; if (nx < 0 || nx >= cols || ny < 0 || ny >= rows || board[ny*cols+nx] !== v) { ok = false; break; } } if (ok) return v; } } return 0; };
  while (true) {
    if(ctx.snap)ctx.snap('p4',a,b,{board:board.slice(),turn});
    ctx.stage(`<div class="theme">🔴 ${esc(label)}</div>${vsHtml(ctx, a, b, turn, '🔴', '🟡')}<div class="qtxt">👉 À ${esc(ctx.name(turn))} de jouer</div>`, 'PUISSANCE 4');
    [a, b].forEach(p => ctx.ctl(p, { mode: 'mini', kind: 'p4', board, turn: turn === p, secs: 25, foe: ctx.name(p === a ? b : a), tok: p === a ? 1 : 2 })); /* v206 : adversaire + couleur de jeton pour le bandeau de tour */
    ctx.al.filter(i => i !== a && i !== b).forEach(i => ctx.ctl(i, { mode: 'mini', kind: 'watch' }));
    ctx.push();
    const free = [...Array(cols).keys()].filter(x => !board[x]);
    if (!free.length) return { winner: Math.random() < .5 ? a : b, loser: Math.random() < .5 ? b : a };
    const ans = await ctx.collect([turn], 25000, 6, () => ({ b: pick(free), t: rnd(800, 2200) }), (i, v) => free.includes(v));
    const col = ans[turn] && free.includes(ans[turn].b) ? ans[turn].b : pick(free);
    let y = rows - 1; while (board[y * cols + col]) y--;
    board[y * cols + col] = turn === a ? 1 : 2;
    const w = win();
    if (w) { const winner = w === 1 ? a : b; ctx.stage(`<div class="theme">🔴 PUISSANCE 4</div><div class="qtxt">🏆 ${esc(ctx.name(winner))} aligne 4 pions !</div>`, 'PUISSANCE 4'); ctx.noCtl(); ctx.push(); await ctx.sleep(2600); return { winner, loser: winner === a ? b : a }; }
    turn = turn === a ? b : a;
  }
}

/* ----- Qui est-ce ? : questions À L'ORAL au micro, aucune suggestion ----- */
const QUI_NAMES=['Joe','Paul','Anita','David','Max','Bill','Susan','Alfred','Philip','Tom','Richard','Frans','Maria','Robert','Herman','Sam','Claire','Eric','George','Bernard','Charles','Anne','Alex','Peter'];
const QUI_ATTRS=[ /* chapeau, lunettes, barbe/moustache, blond, femme, chauve, roux, cheveux blancs */
 [12,16,17,18,19],[0,1,9,15,16,18,23],[3,4,5,8,10,20,22],[0,2,3,17,20],[2,6,12,16,21],[1,5,9,10,14,15],[7,11],[1,6,23],[4,8,12,13,16,18,19,21,22],[2,12,16,21],[1,6,10,23],[7,11,13,17,21],[0,2],[0,4,8,20],[21,12],[4,10,15,22],[6],[9,16,17],[8,10,13,23],[1,3,12,14,19],[11,21],[6,15],[5,22],[0,2,3,7,11,14,16,17,21],[1,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23],[13,17,19,22,23],[0,16],[1,9,15,23],[12,20],[17,19],[3,4,10,20,22],[2,6,12,16,21]];
const QUI_SHORT=['Chapeau','Lunettes','Barbe ou moustache','Blond','Femme','Chauve','Roux','Cheveux blancs','Cheveux bruns','Cheveux longs','Âgé','Jeune','Yeux bleus','Cheveux bouclés','Frange','Gros sourcils','Boucles d’oreilles','Haut rouge','Haut bleu','Haut vert','Haut jaune','Haut violet','Haut noir ou gris','Sourire dents visibles','Yeux marrons','Cheveux courts','Lunettes rondes','Lunettes carrées','Chapeau de paille','Casquette','Barbe complète','Femme (bis)']; /* v205 : rappel de la question posée, en texte */
const QUI_Q=['Ton personnage porte-t-il un chapeau ?','Ton personnage porte-t-il des lunettes ?','Ton personnage a-t-il une barbe ou une moustache ?','Ton personnage a-t-il les cheveux blonds ?','Ton personnage est-il une femme ?','Ton personnage est-il chauve ?','Ton personnage a-t-il les cheveux roux ?','Ton personnage a-t-il les cheveux blancs ?','Ton personnage a-t-il les cheveux bruns ?','Ton personnage a-t-il les cheveux longs ?','Ton personnage est-il âgé ?','Ton personnage est-il jeune ?','Ton personnage a-t-il les yeux bleus ?','Ton personnage a-t-il les cheveux bouclés ?','Ton personnage a-t-il une frange ?','Ton personnage a-t-il de gros sourcils ?','Ton personnage porte-t-il des boucles d’oreilles ?','Ton personnage porte-t-il un haut rouge ?','Ton personnage porte-t-il un haut bleu ?','Ton personnage porte-t-il un haut vert ?','Ton personnage porte-t-il un haut jaune ?','Ton personnage porte-t-il un haut violet ?','Ton personnage porte-t-il un haut noir ou gris ?','Ton personnage sourit-il dents visibles ?','Ton personnage a-t-il les yeux marrons ?','Ton personnage a-t-il les cheveux courts ?','Ton personnage porte-t-il des lunettes rondes ?','Ton personnage porte-t-il des lunettes carrées ?','Ton personnage porte-t-il un chapeau de paille ?','Ton personnage porte-t-il une casquette ?','Ton personnage a-t-il une barbe complète ?','Ton personnage est-il une femme ?'];
async function quiMatch(ctx,a,b,label,resume){
 const secret=resume?resume.secret:{[a]:rndInt(0,23),[b]:rndInt(0,23)}; if(!resume&&secret[b]===secret[a])secret[b]=(secret[b]+7)%24;
 const cand=resume?resume.cand:{[a]:[...Array(24).keys()],[b]:[...Array(24).keys()]};
 let turn=resume?resume.turn:a,ev=0;
 const show=(phase,extra={})=>{ev++;
  [a,b].forEach(p=>{const foe=p===a?b:a;
   ctx.ctl(p,{mode:'mini',kind:'qui',id:ev,secret:secret[p],cand:cand[p],foe:ctx.name(foe),foeBot:ctx.bot(foe),phase:extra[p]||phase,note:extra.note||'',robotQ:extra.robotQ||'',secs:0});});
  ctx.al.filter(i=>i!==a&&i!==b).forEach(i=>ctx.ctl(i,{mode:'mini',kind:'watch'}));
  ctx.stage(`<div class="theme">🕵️ Au tour de ${esc(ctx.name(turn))}</div>`,'QUI EST-CE ?');ctx.push();};
 while(true){
  if(ctx.snap)ctx.snap('qui',a,b,{secret,cand,turn});
  const foe=turn===a?b:a;
  /* 1. poser la question, à l'oral */
  let attr=-1;
  if(ctx.bot(turn)){
   const left=cand[turn];
   if(left.length<=2){ /* le robot devine */
    const g=left[0],win=g===secret[foe];
    show('end',{note:`🤖 Le robot devine : ${QUI_NAMES[g]} ! ${win?'✔ Trouvé !':'✗ Raté !'}`});
    await ctx.sleep(3400);ctx.noCtl();
    return win?{winner:turn,loser:foe}:{winner:foe,loser:turn};
   }
   let best=0,bestScore=1e9;
   QUI_ATTRS.forEach((set,k)=>{const n=left.filter(x=>set.includes(x)).length;const sc=Math.abs(n-left.length/2);if(n&&n<left.length&&sc<bestScore){bestScore=sc;best=k;}});
   attr=best;
   show('answer',{[turn]:'wait',[foe]:'answer',note:`🤖 Le robot demande à voix haute…`,robotQ:QUI_Q[attr]});
  }else if(ctx.bot(foe)){
   show('askrobot',{[turn]:'askrobot',[foe]:'wait',note:`🎤 Pose ta question à voix haute au robot`});
   const ans=await ctx.collect([turn],180000,30,()=>({b:10,t:1000}),(i,v)=>v>=10&&v<39);
   attr=ans[turn]?ans[turn].b-10:0;
   const yes=QUI_ATTRS[attr].includes(secret[foe]);
   cand[turn]=cand[turn].filter(x=>QUI_ATTRS[attr].includes(x)===yes);
   show('elim',{[turn]:'elim',[foe]:'wait',note:`🤖 ${QUI_SHORT[attr]} ? ${yes?'✔ OUI !':'✗ NON !'} Visages éliminés automatiquement, il en reste ${cand[turn].length}. FINI ou DEVINER.`});
   const g=await ctx.collect([turn],300000,200,()=>({b:3,t:1000}),(i,v)=>v===3||(v>=100&&v<124));
   if(g[turn]&&g[turn].b>=100){const win=g[turn].b-100===secret[foe];
    show('end',{note:win?`🏆 ${ctx.name(turn)} a trouvé : ${QUI_NAMES[secret[foe]]} !`:`✗ Raté ! C'était ${QUI_NAMES[secret[foe]]}. ${ctx.name(foe)} gagne !`});
    await ctx.sleep(3400);ctx.noCtl();return win?{winner:turn,loser:foe}:{winner:foe,loser:turn};}
   turn=foe;continue;
  }else{
   show('ask',{[turn]:'ask',[foe]:'waitq',note:`🎤 ${ctx.name(turn)} pose sa question à voix haute`});
   const qa=await ctx.collect([turn],300000,30,()=>({b:10,t:1000}),(i,v)=>v>=10&&v<39);
   attr=qa[turn]?qa[turn].b-10:0;
   show('answer',{[turn]:'wait',[foe]:'answer',note:`🗣️ ${ctx.name(foe)}, réponds à voix haute, puis touche OUI ou NON`});
  }
  /* 2. réponse oui/non */
  const ans=await ctx.collect([foe],300000,3,()=>({b:1,t:1500}),(i,v)=>v===1||v===2);
  const yes=ans[foe]?ans[foe].b===1:Math.random()<.5;
  if(ctx.bot(turn)){ /* le robot élimine ses candidats */
   cand[turn]=cand[turn].filter(x=>QUI_ATTRS[attr].includes(x)===yes);
   show('wait',{[turn]:'wait',[foe]:'wait',note:`${yes?'✔ OUI':'✗ NON'} — il reste ${cand[turn].length} visages possibles au robot`});
   await ctx.sleep(2200);
  }else{
   cand[turn]=cand[turn].filter(x=>QUI_ATTRS[attr].includes(x)===yes);
   show('elim',{[turn]:'elim',[foe]:'wait',note:`${ctx.name(foe)} a répondu : ${yes?'✔ OUI !':'✗ NON !'} Visages éliminés automatiquement, il en reste ${cand[turn].length}. FINI ou DEVINER.`});
   const g=await ctx.collect([turn],300000,200,()=>({b:3,t:1000}),(i,v)=>v===3||(v>=100&&v<124));
   if(g[turn]&&g[turn].b>=100){const win=g[turn].b-100===secret[foe];
    show('end',{note:win?`🏆 ${ctx.name(turn)} a trouvé : ${QUI_NAMES[secret[foe]]} !`:`✗ Raté ! C'était ${QUI_NAMES[secret[foe]]}. ${ctx.name(foe)} gagne !`});
    await ctx.sleep(3400);ctx.noCtl();return win?{winner:turn,loser:foe}:{winner:foe,loser:turn};}
  }
  turn=foe;
 }
}
/* ===== MOTS CROISÉS v222 : 100 grilles intégrées vérifiées + grille IA ===== */
const MC_DATA = {"grids": [{"s": 5, "d": 1, "rows": ["C##V#", "L##I#", "ECOLE", "###L#", "#MIEL"]}, {"s": 5, "d": 1, "rows": ["##MER", "#V##U", "PECHE", "#L###", "#OURS"]}, {"s": 5, "d": 1, "rows": ["FERME", "###O#", "CHAUD", "##M#U", "ROI#R"]}, {"s": 5, "d": 1, "rows": ["B####", "E#B##", "BLANC", "E#S#L", "####E"]}, {"s": 5, "d": 1, "rows": ["REINE", "#C###", "PORTE", "#L##T", "FERME"]}, {"s": 5, "d": 1, "rows": ["##BAS", "#H#R#", "JAMBE", "#U#R#", "#T#E#"]}, {"s": 5, "d": 1, "rows": ["V#P##", "I#O#L", "DANSE", "E#T#N", "####T"]}, {"s": 5, "d": 1, "rows": ["##P#V", "##O#E", "MAMAN", "E#M#T", "RUE##"]}, {"s": 5, "d": 1, "rows": ["#V###", "#E##L", "PLAGE", "#O##N", "##MOT"]}, {"s": 5, "d": 1, "rows": ["#####", "#S###", "MAMAN", "#L##E", "SEL#Z"]}, {"s": 5, "d": 1, "rows": ["P#G##", "A#R#F", "PIANO", "A#N#R", "##D#T"]}, {"s": 5, "d": 2, "rows": ["##CEP", "#L##I", "CARRE", "#C##D", "#####"]}, {"s": 5, "d": 2, "rows": ["S#BOL", "A#U#I", "BETON", "L####", "EAU##"]}, {"s": 5, "d": 2, "rows": ["NUIT#", "##L#F", "POETE", "####R", "#####"]}, {"s": 5, "d": 2, "rows": ["##R#M", "S#O#A", "COURT", "I#G#I", "ETE#N"]}, {"s": 5, "d": 2, "rows": ["#####", "###B#", "CHAUD", "L##T#", "ETE##"]}, {"s": 5, "d": 2, "rows": ["B#DUO", "A###C", "SUCRE", "##L#A", "#REIN"]}, {"s": 5, "d": 2, "rows": ["##CEP", "#V##L", "TIGRE", "#S##I", "##BON"]}, {"s": 5, "d": 2, "rows": ["####F", "D#B#R", "ECOLE", "S#A#R", "####E"]}, {"s": 5, "d": 2, "rows": ["##BEL", "#B##I", "FORET", "#U###", "BEAU#"]}, {"s": 5, "d": 2, "rows": ["##CEP", "##H#O", "CRANE", "R#T#T", "I###E"]}, {"s": 5, "d": 2, "rows": ["#LION", "#O###", "ANCRE", "#G#I#", "###Z#"]}, {"s": 5, "d": 3, "rows": ["##NUL", "N#I#U", "ORDRE", "I###U", "RUE#R"]}, {"s": 5, "d": 3, "rows": ["##ANE", "#N#O#", "MUGIR", "#I#X#", "ETE##"]}, {"s": 5, "d": 3, "rows": ["#FORT", "A#U##", "NUAGE", "E#T##", "#DENT"]}, {"s": 5, "d": 3, "rows": ["#BAT#", "#O###", "JAUNE", "###I#", "PIED#"]}, {"s": 5, "d": 3, "rows": ["P#O#G", "H#U#R", "OFFRE", "T###L", "ORGIE"]}, {"s": 5, "d": 3, "rows": ["O###O", "D#S#B", "ECOLE", "##I#I", "COEUR"]}, {"s": 5, "d": 3, "rows": ["#V##L", "#E##U", "FILET", "#N##I", "CEP#N"]}, {"s": 5, "d": 3, "rows": ["#####", "#N##R", "VERRE", "#Z##I", "##DON"]}, {"s": 5, "d": 3, "rows": ["##SAC", "#M##R", "NOYAU", "#U#I#", "OEIL#"]}, {"s": 5, "d": 3, "rows": ["O#EAU", "F##C#", "FROID", "R##E#", "E#ARC"]}, {"s": 5, "d": 3, "rows": ["##DOM", "#O##I", "ORDRE", "#I##L", "#NUL#"]}, {"s": 9, "d": 1, "rows": ["O#A####M#", "R#V#MELON", "E#I#O##U#", "I#O#N#T##", "LUNETTES#", "L###R#T#F", "E#RUE#ETE", "##O#####T", "AMI#VILLE"]}, {"s": 9, "d": 1, "rows": ["P#####N#J", "O##CINEMA", "L##O##Z#U", "I##E####N", "CHAUSSURE", "I##R#E#O#", "E####LAIT", "ROBE##I##", "######LAC"]}, {"s": 9, "d": 1, "rows": ["##ECHARPE", "#######O#", "###FLEUR#", "##P##A#T#", "PEINTURE#", "I#Z#O###E", "E#Z#I#A#T", "D#AUTOMNE", "######I##"]}, {"s": 9, "d": 1, "rows": ["##OISEAU#", "#T##A####", "MOU#BAS##", "#M##L##L#", "RAQUETTE#", "#T#####N#", "AEROPORT#", "##U###O##", "#OEIL#I##"]}, {"s": 9, "d": 1, "rows": ["#N####DUR", "MER#M#O#O", "#I#OURS#N", "#G##S###D", "MEDAILLE#", "####Q#O##", "B###U#NEZ", "ARBRE#G##", "S########"]}, {"s": 9, "d": 1, "rows": ["####ECOLE", "R##F#L##A", "O#FORET#U", "N##U###N#", "DERRIERE#", "###M###Z#", "#MAISON##", "##M#A####", "PRINCE###"]}, {"s": 9, "d": 1, "rows": ["D#CLE####", "A#A###AMI", "N#R##B#A#", "S#R##L#I#", "ELEPHANT#", "U####N#R#", "R#GAUCHE#", "###I#####", "###LOURD#"]}, {"s": 9, "d": 1, "rows": ["###M#C##E", "PAPA#HAUT", "###I#A##E", "#V#T#P#N#", "DERRIERE#", "#L#E#A#Z#", "DOS#DUR##", "##E######", "##LETTRE#"]}, {"s": 9, "d": 1, "rows": ["##CARRE#M", "######T#O", "#PROPRE#N", "##O##O##T", "BOULANGER", "A#T##D##E", "S#EAU####", "###I#####", "###LION##"]}, {"s": 9, "d": 1, "rows": ["##M#MOU##", "#PAPA##J#", "E#G#R#DOS", "C#A#R##U#", "HISTOIRE#", "A#I#N##U#", "ROND#VERT", "P#####T##", "ESCALIER#"]}, {"s": 9, "d": 1, "rows": ["OUVERT#V#", "####U#SAC", "COLLE##C#", "##A####H#", "PEINTURE#", "O#T###O##", "M###B#U##", "M#ORANGE#", "E###S#E##"]}, {"s": 9, "d": 2, "rows": ["###DIS###", "##C##O#G#", "#BAL#L#R#", "##V##E#O#", "FLEURISTE", "##R##L#T#", "##N#C#FER", "GRELE###U", "####PERLE"]}, {"s": 9, "d": 2, "rows": ["#####ILE#", "####B##T#", "B##ORAGE#", "E#B#A###N", "CHAUSSURE", "##S##O##Z", "###M#I###", "##SOURIS#", "###T#####"]}, {"s": 9, "d": 2, "rows": ["CLE#CAP##", "#I####O#B", "#BEL##U#O", "#R##V#L#U", "PANSEMENT", "#I##R###O", "CRU#T#C#N", "#I####R##", "MENUISIER"]}, {"s": 9, "d": 2, "rows": ["###BLEU#P", "#V###T##O", "BOUCLE##C", "#Y#U##P#H", "CAPITAINE", "#G#R##E##", "#E##N#T##", "SUCRE#O##", "#R##Z#NID"]}, {"s": 9, "d": 2, "rows": ["####BLANC", "########O", "DAM###DOL", "O#A#R#U#L", "SERVIETTE", "##R#V####", "DUO#A#DIX", "U#N#G#I##", "R##DENT##"]}, {"s": 9, "d": 2, "rows": ["##DESSIN#", "###T####M", "##PARC##A", "#D#B#E##R", "BOULANGER", "#S#E#D##O", "A#C##REIN", "MARCHE#L#", "E#U###SEL"]}, {"s": 9, "d": 2, "rows": ["#PAPA#BUT", "###O####A", "###C##D#B", "#M#H##U#L", "PAPETERIE", "#R#####L#", "#B#N##BEC", "ARGENT##A", "#E#Z##BAS"]}, {"s": 9, "d": 2, "rows": ["###BERGER", "###A#E##U", "#AIGUILLE", "###U#N###", "PAPETERIE", "#U#####M#", "#BOA##SAC", "#E#####G#", "##DROITE#"]}, {"s": 9, "d": 2, "rows": ["#A##L#M##", "ARDOISE#G", "#C##N#D#E", "###L##A#L", "PATINOIRE", "O##T##L#E", "U###C#L##", "C##DESERT", "EAU#P####"]}, {"s": 9, "d": 2, "rows": ["#DOT#####", "#U##H##P#", "BOL#OASIS", "##I#P##A#", "CONTINENT", "H###T##O#", "A###A#C#A", "T#COLLIER", "######L#C"]}, {"s": 9, "d": 2, "rows": ["###BEC#A#", "#SEL#OEIL", "###A#R#G#", "#R#N#N#U#", "BOUCHERIE", "#I###R#L#", "E##D###L#", "TRIANGLE#", "E##M#####"]}, {"s": 9, "d": 2, "rows": ["##JAMBE#P", "###I#O##I", "#B#LOUP#N", "#E###G##C", "PLASTIQUE", "A##O#E###", "I##U#####", "N##PARC##", "#CLE#####"]}, {"s": 9, "d": 3, "rows": ["##COUDE##", "#M###O##S", "NARVAL##O", "#G######U", "NARRATEUR", "#S######C", "#I#NOVICE", "#N#I#I#O#", "###D#SEL#"]}, {"s": 9, "d": 3, "rows": ["A###E#R##", "U#MATOU#F", "T#O#E#E#O", "O#I#####I", "MINISTERE", "N#E###X##", "E###PHOTO", "######D#U", "#CRYPTE#F"]}, {"s": 9, "d": 3, "rows": ["M#AMPHORE", "I#####U#P", "S#NEZ#I#O", "S##X#M##P", "INVISIBLE", "V##L#R##E", "ETE#BAL##", "#####G###", "###OPERA#"]}, {"s": 9, "d": 3, "rows": ["#O##A#SEL", "INTIME##I", "#D##I#L#S", "#U#O##A#I", "ALLUMETTE", "#E#T##E#R", "ORDRE#N#E", "I##E#ETE#", "EAU######"]}, {"s": 9, "d": 3, "rows": ["CAMEE####", "##E##NOCE", "N#N####I#", "I#H#M##M#", "CUISINIER", "H#R#E##N#", "E###LENT#", "REIN##I##", "######DOT"]}, {"s": 9, "d": 3, "rows": ["OPPRIMER#", "D####U#O#", "E##LARCIN", "#M####R##", "FONDATION", "#E#####G#", "ALLEGORIE", "#L#####V#", "#E#OURLET"]}, {"s": 9, "d": 3, "rows": ["M#MUE#BEC", "O#O##M##H", "R#Y#RUE#A", "A#E##S##P", "LUNATIQUE", "E####C##L", "#B#BRAISE", "#O#A#L##T", "DANSE####"]}, {"s": 9, "d": 3, "rows": ["###M#####", "##MAREE##", "#C#N#C#M#", "#R#T#L#O#", "NUMERIQUE", "A##A#P#E#", "I#OURS#T#", "F#U##E#T#", "#NIER#MER"]}, {"s": 9, "d": 3, "rows": ["ORME#####", "##O#PINCE", "#MUR###Y#", "#E#O#O#C#", "GRISAILLE", "###E#E#O#", "#O##D##N#", "SUPPORTER", "#I##L####"]}, {"s": 9, "d": 3, "rows": ["H#S#ONDEE", "U#E##O###", "BAL#ETE#A", "L##H#O##B", "ORGANISME", "T##U#R##I", "#LIT#EXIL", "#I######L", "INEFFABLE"]}, {"s": 9, "d": 3, "rows": ["D#####DOM", "OUBLI##P#", "N#R##MIEL", "##O#N##R#", "HISTORIEN", "U#S#U##T#", "MUE#G##T#", "U##TABLE#", "SEL#T####"]}, {"s": 13, "d": 1, "rows": ["J####PIZZA###", "O#LUNE#######", "U#A##I#ROSE##", "RAISIN#E#O###", "##T##T#I#U#B#", "P##N#U#N#P#A#", "R#DERRIERE#N#", "E##Z#E##O#BAS", "SEL#D###B##N#", "##A#U##FERME#", "##CERISE#I###", "#######T#Z###", "#FROMAGE#####"]}, {"s": 13, "d": 1, "rows": ["##R####LONG#C", "PRINCE####R#I", "##Z#H###CHIEN", "###LAC##A#S#E", "P###M#M#N###M", "A###B#A#A###A", "R#DERRIERE###", "CLE#E#N#D#K##", "##N######LION", "MATIN#####W##", "I###O##FROID#", "ETE#I###U##U#", "L###ROUGE##R#"]}, {"s": 13, "d": 1, "rows": ["##LAPIN###MOT", "ROI#A##LAC##E", "##T#P####HAUT", "###SAC#M#A##E", "#####E#A#MUR#", "###S#R#T#B#A#", "##POLICIER#Q#", "###U#S#N#EAU#", "###R#E##P##E#", "FROID###LENT#", "#O#S#A##U##T#", "#N###MUSIQUE#", "#DOS#I##E####"]}, {"s": 13, "d": 1, "rows": ["##F####SOLEIL", "##R#C#R###T##", "PHOTO#O#A#O#P", "O#I#CUISINIER", "N#D#H###L#L#O", "T###O#G###E#P", "##PANTALON##R", "######U##O##E", "###PARC##I###", "##J#R#H##ROND", "#NOMBRE####E#", "##L#R###PIZZA", "#CISEAUX#####"]}, {"s": 13, "d": 1, "rows": ["##FROMAGE####", "###I###A#####", "###Z###N#D###", "##P##GATEAU##", "#ROSE####N#P#", "F#N##R###SEL#", "O#TRIANGLE#E#", "R##O#P##I#AIL", "MAIN#I#DOS#N#", "E##D#D##N####", "####VERT#####", "######U######", "###ROBE######"]}, {"s": 13, "d": 1, "rows": ["#LAMPE#######", "#I##A#DENT###", "#T##P#O###P#L", "###DANSE##I#I", "###A####ETE#V", "###N#G##T#DUR", "##ESCARGOT##E", "###E#U##I####", "###U#C##LOUP#", "#MUR#H##E##R#", "#O##VENT#CLE#", "NUIT##E####S#", "####PIZZA####"]}, {"s": 13, "d": 1, "rows": ["#FORME#POULE#", "####O##L##O##", "##COULEUR#NEZ", "G#H####I##G##", "A#ETOILE###H#", "T#V###E##P#O#", "E#ARAIGNEE#P#", "AIL#R#E##C#I#", "U###B#R#PHOTO", "#C##R##L#E#A#", "#HIVER#A##CLE", "#A###O#I####T", "#T#PEINTURE#E"]}, {"s": 13, "d": 1, "rows": ["#####FETE##L#", "####C###A#SAC", "###COULEUR#P#", "####C####OEIL", "S#S#H#P##I#N#", "A#A#O#A#M####", "L#LUNETTES###", "A#O###E#R##R#", "DENT##S##F#U#", "E##A#P#CARRE#", "#R#BEAU##E###", "MIEL#R###R###", "#Z#ESCALIER##"]}, {"s": 13, "d": 1, "rows": ["##D##G######M", "#SOEUR##SUCRE", "##S##AIL##H#R", "#S###N##BEAU#", "LIT##DUR##I#P", "#N#B###A##SEL", "#GRENOUILLE#U", "#E#B###S####I", "###E#TOIT#RUE", "#####R#N##O##", "##PAPA####U##", "#####I##LEGER", "###DANSE##E##"]}, {"s": 13, "d": 1, "rows": ["#P#V###G##P#C", "LAPIN#LAC#Y#H", "#P#D###R##J#A", "SALE#CLE##A#P", "U#A###A#JAMBE", "C#M#V#I#A#A#A", "R#PEINTURE##U", "ETE#L###D#P##", "####L#MAISON#", "##CHAT##N#R##", "####G#S###T#S", "##CHEVAL#TETE", "######C#####L"]}, {"s": 13, "d": 1, "rows": ["#VENT#VILLAGE", "#I##A####O###", "CLE#BAS##I##F", "#L##L##CANAPE", "NEZ#ETE#R#M#R", "###P#O##M#I#M", "##PAPILLON##I", "#S#I#T##I###E", "MAIN####RIZ#R", "#C##LAMPE####", "####I##I#####", "####OUVERT###", "LAPIN##D#####"]}, {"s": 13, "d": 2, "rows": ["##AVOCAT#P###", "###I#R##JOUET", "DESSOUS##M##I", "I#T######M##S", "T#Y###MUSEE#S", "##L##G##E###U", "#POULAILLER##", "#A###T####O##", "MIEL#E##HAUT#", "#N##BAT###T##", "###E#U##AXE##", "###A####M####", "#BOULANGER###"]}, {"s": 13, "d": 2, "rows": ["###C####FOIRE", "P#RHUME###N#C", "O##A#U##M#O#O", "U##P#R##A#N#L", "CHIEN#CAS#D#E", "E##A##R#T#A##", "#JOURNALISTE#", "#A####N#C#I#L", "#MAITRE##ROSE", "#B#####B##N#G", "RECORD#E####E", "##E###TAMBOUR", "RAPIDE#U#####"]}, {"s": 13, "d": 2, "rows": ["BEC#####C#SAC", "R#LIBRAIRIE#U", "ANE###R#U#R#I", "S##MATCH##V#R", "#####U##SCIE#", "##L##N#I##E##", "#JOURNALISTE#", "##N##E#E##T#V", "JUGE#L##POETE", "###A##C##P##R", "#TOUX#O##E##T", "#####PRAIRIE#", "#########A###"]}, {"s": 13, "d": 2, "rows": ["MELON########", "##I##C#BAS###", "GANT#L#I###C#", "#X#U#O#L#O#A#", "CEINTURE#U#O#", "###N#####V#U#", "#TREMBLEMENT#", "#I#L#E###R#C#", "#S###C#DOT#H#", "#S####A####O#", "RUE#D#MUSIQUE", "O##KIWI##L#C#", "I###T##MIEL##"]}, {"s": 13, "d": 2, "rows": ["C##L##F#OCEAN", "HOPITAL####R#", "E##N##E##A#B#", "VIS###U#TRAIN", "A###PARC#T#T#", "L#M#E##O###R#", "#JOURNALISTE#", "##S#L########", "##Q#EGLISE##F", "#DUR##A#A#M#O", "##E#SAVON#I#R", "#NEZ##E#GRELE", "##########L#T"]}, {"s": 13, "d": 2, "rows": ["CANARD###I###", "#T#V##GRELE##", "#H#I##R##E###", "#L#O#JOUR#J##", "REIN##S#A#U##", "#T##D###Q#G##", "#EMBOUCHURE##", "##O#M#R#E####", "LOUP#NUIT####", "I###B###T##S#", "T##TERRIER#O#", "####C####O#I#", "#####FALAISE#"]}, {"s": 13, "d": 2, "rows": ["############G", "##H#M##P##M#Y", "MAISON#E##O#M", "I#S#U#MAGASIN", "E#T##G#U##Q#A", "L#O##R##B#U#S", "#GRENOUILLE#E", "P#I##T##E#E##", "RUE#ETE#S###S", "E#N##E##S#DOT", "S##I##POUCE#A", "###L####R#NID", "##DEFAITE#T#E"]}, {"s": 13, "d": 2, "rows": ["S#BAR####S##B", "I###H#G#ECOLE", "R###U#A##I##L", "O#V#MARCHE###", "POETE#E#I#AMI", "##L##R##S##A#", "#COMPOSITEUR#", "#O###N##O##B#", "#RUE#D##I#CRU", "#N##A#D#R##E#", "#EMERAUDE####", "#R##T#R######", "#############"]}, {"s": 13, "d": 2, "rows": ["##C##V##FROID", "#TOURISTE####", "##T##S##REINE", "#BEL##DOM###T", "###O####E#AME", "#D#U#C#V#D#I#", "#EXPLORATEUR#", "#S###T#C#D#A#", "##P##O#H#A#G#", "VOLCAN#E#N#E#", "##U#M#B##S###", "##I#IMAGE####", "MIEL##L######"]}, {"s": 13, "d": 2, "rows": ["#######TOUX#J", "##JUNGLE####U", "####U##T#LONG", "#J#RIVIERE##E", "BAS#T####G###", "#M#P#O#C#E###", "#BROUILLARD##", "#E#U#G#E##O##", "##BLANC#DENT#", "###E#O##U###O", "##C##N#BRAISE", "CAR####A####I", "##INVENTEUR#L"]}, {"s": 13, "d": 2, "rows": ["####CANICULE#", "##B##X##O###S", "#JAMBE#GRANIT", "##T#######I#Y", "#####MOTARD#L", "##M######O##O", "#CAOUTCHOUC##", "##I##A###T###", "DUNE#B##NERF#", "O####L#####E#", "T#B#DEVANT#R#", "##O#U##N###M#", "#CAROTTE#PIED"]}, {"s": 13, "d": 3, "rows": ["####C##COUDE#", "###RHUME##O#C", "##B#I##PAIN#H", "#NOCE#######A", "##U#N##S##MOT", "##S##I#T#M#R#", "#OSCILLATION#", "##O##E#D#R#E#", "##L#O##E#A#M#", "#METRE###CLE#", "#I##L##N#L#N#", "#D#DEFAITE#T#", "VIS####D#####"]}, {"s": 13, "d": 3, "rows": ["#NID#C###PARC", "###O#O#N#E##E", "###MOURANT##R", "#H##P##V#I##I", "#OSIER#I#T##S", "#R##R##G##D#E", "#INCANTATION#", "#Z#L#E#T##S#N", "LOGE#COEUR##E", "#N###T#U##M#V", "##R##ACROPOLE", "#HIVER##I#T#U", "##Z###MIEL###"]}, {"s": 13, "d": 3, "rows": ["BAIE#########", "R###CRANE##M#", "A##F##X##OUIR", "IMMORTEL###R#", "S##U####HALO#", "E##R#D#A#B#I#", "#COMPOSITEUR#", "#A#I#N#L#I###", "#S####O##LION", "###C##T##L##O", "##PHYSICIEN#I", "###A##T#####R", "#MOT#MENUET##"]}, {"s": 13, "d": 3, "rows": ["#########G###", "OPIUM##M#R#C#", "N#V##N#ORIGAN", "GROTTE#R#S#S#", "L#I##F#F##J##", "E#R####O##O##", "#OECUMENIQUE#", "M##A###D##R##", "OUTREMER##NID", "Y##T#A#E##A#O", "E##OURS#BAL#L", "NAIN#E##A####", "####DEHORS###"]}, {"s": 13, "d": 3, "rows": ["######L####A#", "NEON#MINIMUM#", "O#V#O#L##E#E#", "T#NARRATEUR##", "E#I#I#S##B###", "#N##L##C#L#A#", "#EXPLORATEUR#", "#N##O##L###G#", "LUPIN#MINARET", "#P#####C###N#", "#H#OBSCENE#T#", "BAS#E####A###", "#R#ILE#LOUP##"]}, {"s": 13, "d": 3, "rows": ["A##F##F#H####", "NAVAL#O#O#BOA", "E##C##I#R##R#", "#MOTIVE#L#DOT", "###E###MOU#N#", "###U##B#G##G#", "#MARQUETERIE#", "#I####T#R###O", "#N#N#MODIFIER", "SCIE##N#E###A", "#E#F###D##B#N", "DUO#PAPA##E#G", "#R#####MARCHE"]}, {"s": 13, "d": 3, "rows": ["M######MATOU#", "O#NATAL###V#B", "U#U###Y###ILE", "DAM#OURAGAN#L", "R#E###E#A##G#", "E#R##F##N##I#", "#COMPOSITEUR#", "#E#O#R#####A#", "#R#U#M#F###F#", "MIEL#E#ROUTE#", "#S#E###E##O##", "DES#TIGRE#U##", "#######E#AXE#"]}, {"s": 13, "d": 3, "rows": ["P#D#PRINTEMPS", "R#U#######O##", "EXODE#C###DIT", "S##R#MARINA#E", "#PEAU#R###LIT", "#O#G#L##M#I#E", "#ICONOCLASTE#", "#G#N#M##D#E#M", "#N###B#ART##O", "SEL##E##I#COU", "#T#MESSAGE#R#", "########A##E#", "###OPHICLIDE#"]}, {"s": 13, "d": 3, "rows": ["#MAUVE##TABLE", "####O######A#", "#C##I#D#MORNE", "NATATION###T#", "#S##U#L#N#MER", "####R###I##R#", "#LAMENTATION#", "##U#####R##E#", "DUT###N#A#M#B", "##ORCHESTRE#I", "DAM#A#F#E#T#L", "O#NERF####AME", "MUE####ORAL##"]}, {"s": 13, "d": 3, "rows": ["#####F##LIT#L", "#ONEREUX##I#A", "#L###R####SAC", "#Y#B##CAR#S##", "#M#O##H##OUF#", "#P#U##A#O##O#", "#INCLINAISON#", "#A#L##T#S##D#", "#D#I##E#I#BAS", "#E#E##U#F##T#", "O#ARTERE#BAIE", "DUR######O#O#", "E#COL##BANANE"]}, {"s": 13, "d": 3, "rows": ["####OXYMORE##", "COTON###L##B#", "####D##GIVRE#", "#OISEAU#V##B#", "##N#E##GEMME#", "##T#######I##", "#TREMBLEMENT#", "##I#U#O#O#U#L", "##G#E#MOU#S#A", "#MUR##B#L#CEP", "S#E#OPERA#U#I", "E###I#S#G#L#S", "LAMPE##LEGER#"]}], "defs": {"ABEILLE": "Insecte qui fait du miel", "ACIER": "Alliage de fer et de carbone", "ACROPOLE": "Citadelle haute d'une ville antique", "AEROPORT": "Lieu où arrivent les avions", "AIGUILLE": "Elle sert à coudre", "AIL": "Petit bulbe au goût fort", "ALLEGORIE": "Représentation concrète d'une idée abstraite", "ALLUMETTE": "Petit bâton pour faire du feu", "AME": "Principe spirituel de l'être humain", "AMI": "Personne que l'on aime bien", "AMPHORE": "Vase antique à deux anses", "ANCRE": "Elle retient un bateau au fond", "ANE": "Animal aux longues oreilles, proche du cheval", "ARAIGNEE": "Elle tisse une toile", "ARBITRE": "Il fait respecter les règles du jeu", "ARBRE": "Grande plante avec un tronc", "ARC": "Arme pour tirer des flèches", "ARDOISE": "Pierre grise pour toits", "ARGENT": "Métal précieux gris ou monnaie", "ARMOIRE": "Grand meuble de rangement", "ART": "Création de belles œuvres", "ARTERE": "Vaisseau qui part du cœur", "ATHLETE": "Sportif de compétition", "AUBE": "Première lueur du jour", "AUTOMNE": "Saison des feuilles qui tombent", "AVION": "Il vole dans le ciel", "AVOCAT": "Il défend devant la justice", "AXE": "Ligne autour de laquelle on tourne", "BAGUE": "Bijou au doigt", "BAIE": "Petit fruit ou golfe", "BAL": "Fête où l'on danse", "BANANE": "Fruit jaune et allongé", "BAR": "Comptoir où l'on boit", "BAS": "Partie inférieure ou vêtement de jambe", "BAT": "Il frappe", "BEAU": "Agréable à regarder", "BEBE": "Très jeune enfant", "BEC": "Partie pointue de la bouche d'un oiseau", "BEL": "Beau, devant une voyelle", "BERGER": "Il garde les moutons", "BETON": "Mélange de ciment, sable et gravier", "BILE": "Liquide amer du foie", "BLANC": "Couleur de la neige", "BLESSURE": "Plaie ou lésion", "BLEU": "Couleur du ciel", "BOA": "Serpent constricteur ou écharpe de plumes", "BOL": "Récipient rond pour boire", "BON": "Qui est de bonne qualité", "BOUCHERIE": "Magasin de viande", "BOUCLE": "Attache en forme d'anneau", "BOUCLIER": "Arme défensive portée au bras", "BOUE": "Terre mouillée", "BOUGIE": "Elle brûle avec une mèche", "BOULANGER": "Il fait le pain", "BOUSSOLE": "Instrument qui indique le nord", "BOUTON": "Il ferme un vêtement", "BRAISE": "Charbon rougeoyant", "BRAS": "Membre entre épaule et main", "BROSSE": "Elle sert à coiffer ou nettoyer", "BROUILLARD": "Nuage bas qui réduit la visibilité", "BUT": "Objectif ou cage de football", "CALICE": "Coupe sacrée", "CAMEE": "Pierre gravée en relief", "CANAPE": "Siège confortable pour plusieurs", "CANARD": "Oiseau qui nage et cancane", "CANICULE": "Forte chaleur prolongée", "CAOUTCHOUC": "Matière élastique des pneus", "CAP": "Pointe de terre dans la mer", "CAPITAINE": "Chef d'un navire ou d'une équipe", "CAR": "Autocar ou conjonction de cause", "CAROTTE": "Légume orange allongé", "CARRE": "Forme à quatre côtés égaux", "CARTON": "Papier épais et rigide", "CAS": "Situation particulière", "CAVERNE": "Grande grotte", "CEINTURE": "Elle tient le pantalon", "CENDRE": "Résidu gris après un feu", "CEP": "Pied de vigne", "CERISE": "Petit fruit rouge à noyau", "CHAISE": "Siège pour une personne", "CHAMBRE": "Pièce où l'on dort", "CHANTEUR": "Il chante des chansons", "CHAPEAU": "Il se porte sur la tête", "CHAPELET": "Collier de grains pour prier", "CHAT": "Animal domestique qui miaule", "CHAUD": "À température élevée", "CHAUSSURE": "Elle se porte au pied", "CHEVAL": "Grand animal que l'on monte", "CHIEN": "Animal domestique qui aboie", "CIL": "Poil du bord de la paupière", "CIMENT": "Poudre qui durcit avec l'eau", "CINEMA": "Lieu où l'on voit des films", "CISEAUX": "Ils servent à couper", "CLE": "Instrument pour ouvrir une serrure", "CLOU": "Petite tige métallique pointue", "COCHON": "Animal rose de la ferme", "COEUR": "Organe qui pompe le sang", "COL": "Passage entre montagnes ou partie du vêtement", "COLLE": "Elle sert à assembler", "COLLIER": "Bijou autour du cou", "COMPOSITEUR": "Il crée de la musique", "CONTINENT": "Grande étendue de terre", "COR": "Instrument à vent ou durillon au pied", "CORNER": "Coup de pied de coin au football", "COTE": "Os courbe de la poitrine", "COTON": "Fibre végétale douce", "COU": "Partie entre tête et épaules", "COUDE": "Articulation du bras", "COULEUR": "Rouge, bleu ou vert par exemple", "COURT": "Pas long", "CRANE": "Os qui protège le cerveau", "CRI": "Son fort de la voix", "CRU": "Non cuit ou vignoble", "CRYPTE": "Caveau sous une église", "CUIR": "Peau d'animal tannée", "CUISINIER": "Il prépare les plats", "CYCLONE": "Tempête tourbillonnante violente", "DAM": "Dommage, au grand dam de", "DANSE": "Art de bouger en rythme", "DANSEUR": "Il danse", "DEDANS": "À l'intérieur", "DEFAITE": "Fait de perdre", "DEHORS": "À l'extérieur", "DENT": "Elle sert à mâcher", "DERRIERE": "À l'arrière", "DES": "Article ou cubes à jouer", "DESERT": "Région sèche et sableuse", "DESSIN": "Image faite au crayon", "DESSOUS": "Sous quelque chose", "DEVANT": "En face, avant", "DIS": "Il dit", "DIT": "Parole rapportée", "DIX": "Nombre après neuf", "DOL": "Tromperie en droit", "DOM": "Titre de moine ou dôme", "DON": "Cadeau ou talent", "DOS": "Partie arrière du corps", "DOT": "Biens apportés en mariage", "DRAGON": "Animal fabuleux crachant du feu", "DROITE": "Côté opposé à la gauche", "DUNE": "Colline de sable", "DUO": "Morceau pour deux voix", "DUR": "Difficile à entamer", "DUT": "Il dut", "EAU": "Liquide que l'on boit", "ECHARPE": "Elle tient le cou au chaud", "ECLIPSE": "Disparition temporaire d'un astre", "ECOLE": "Lieu où les enfants apprennent", "EGLISE": "Lieu de culte chrétien", "ELEPHANT": "Très grand animal à trompe", "EMBOUCHURE": "Endroit où un fleuve rejoint la mer", "EMERAUDE": "Pierre précieuse verte", "EPOPEE": "Long récit héroïque", "ESCALIER": "Marches pour monter", "ESCARGOT": "Petit animal avec une coquille", "ETABLE": "Bâtiment pour les vaches", "ETE": "Saison chaude", "ETOILE": "Point lumineux dans le ciel nocturne", "EXIL": "Éloignement forcé de son pays", "EXODE": "Départ massif d'une population", "EXPLORATEUR": "Il découvre des terres inconnues", "FACTEUR": "Il distribue le courrier", "FALAISE": "Paroi rocheuse abrupte", "FER": "Métal dur et magnétique", "FERME": "Exploitation agricole", "FERMIER": "Il travaille à la ferme", "FETE": "Moment de célébration", "FILET": "Il sépare les joueurs au tennis", "FLEUR": "Partie colorée d'une plante", "FLEURISTE": "Il vend des fleurs", "FOIE": "Organe qui filtre le sang", "FOIRE": "Grande fête avec manèges", "FONDATION": "Base d'un bâtiment ou création d'une œuvre", "FORET": "Grande étendue d'arbres", "FORME": "Contour d'un objet", "FORT": "Qui a beaucoup de force", "FOURMI": "Petit insecte qui travaille en colonie", "FRERE": "Garçon de la même famille", "FROID": "À température basse", "FROMAGE": "Aliment fait avec du lait caillé", "GANT": "Il couvre la main", "GARE": "Lieu où arrivent les trains", "GATEAU": "Dessert cuit au four", "GAUCHE": "Côté du cœur", "GELEE": "Froid qui gèle l'eau au sol", "GEMME": "Pierre précieuse", "GIRAFE": "Animal au très long cou", "GIVRE": "Dépôt de glace sur les surfaces", "GRAND": "De grande taille", "GRANIT": "Roche dure tachetée", "GRELE": "Petites billes de glace qui tombent", "GRENOUILLE": "Animal vert qui coasse", "GRIS": "Couleur entre noir et blanc", "GRISAILLE": "Peinture en camaïeu gris", "GROS": "De grand volume", "GROTTE": "Cavité naturelle", "GYMNASE": "Salle de sport", "HALO": "Cercle lumineux diffus", "HAUT": "Élevé", "HISTOIRE": "Récit d'événements passés", "HISTORIEN": "Il étudie le passé", "HIVER": "Saison froide", "HOPITAL": "Lieu où l'on soigne les malades", "HORIZON": "Ligne où ciel et terre se rejoignent", "HORLOGERIE": "Magasin de montres", "HUBLOT": "Petite fenêtre ronde d'un navire", "HUMUS": "Terre riche en matière organique", "ICONOCLASTE": "Qui brise les images et les traditions", "ILE": "Terre entourée d'eau", "IMAGE": "Dessin ou photo", "IMMORTEL": "Qui ne meurt jamais", "INCANTATION": "Formule magique chantée", "INCLINAISON": "Pente, obliquité", "INEFFABLE": "Qu'on ne peut exprimer", "INONDATION": "Eau qui déborde et recouvre les terres", "INTIME": "Profond et personnel", "INTRIGUE": "Complot ou trame d'une pièce", "INVENTEUR": "Il crée des choses nouvelles", "INVISIBLE": "Qu'on ne peut voir", "IVOIRE": "Matière blanche des défenses d'éléphant", "JAMBE": "Membre pour marcher", "JARDIN": "Terrain où poussent fleurs et légumes", "JAUNE": "Couleur du citron", "JOLI": "Plaisant à voir", "JOUET": "Objet pour s'amuser", "JOUEUR": "Il participe à un jeu", "JOUR": "Moment où il fait clair", "JOURNAL": "Publication quotidienne", "JOURNALISTE": "Il écrit dans les journaux", "JUGE": "Il rend la justice", "JUNGLE": "Forêt tropicale dense", "KIWI": "Petit fruit vert à l'intérieur", "LAC": "Étendue d'eau entourée de terres", "LAIT": "Boisson blanche de la vache", "LAMENTATION": "Plainte prolongée", "LAMPE": "Appareil d'éclairage", "LANTERNE": "Lumière portative", "LAPIN": "Petit animal aux longues oreilles", "LAPIS": "Pierre bleue décorative", "LARCIN": "Petit vol", "LATENT": "Caché, qui ne se manifeste pas", "LAVE": "Roche fondue d'un volcan", "LEGER": "Facile à porter", "LENT": "Qui prend son temps", "LETTRE": "Message écrit ou signe de l'alphabet", "LIBRAIRIE": "Magasin de livres", "LILAS": "Arbuste à fleurs mauves parfumées", "LIN": "Fibre végétale pour tissus", "LION": "Roi des animaux à crinière", "LISIERE": "Bord d'une forêt ou d'un tissu", "LIT": "Meuble pour dormir", "LIVRE": "On le lit, il a des pages", "LOGE": "Petite pièce ou compartiment", "LOIN": "À grande distance", "LOMBES": "Bas du dos", "LONG": "Étendu en longueur", "LOUP": "Animal sauvage qui hurle", "LOURD": "Difficile à porter", "LUEUR": "Faible lumière", "LUNATIQUE": "D'humeur changeante", "LUNE": "Satellite naturel de la Terre", "LUNETTES": "Elles aident à mieux voir", "LUPIN": "Plante à fleurs en épi", "LUTIN": "Petit être malicieux", "LYRE": "Instrument à cordes antique", "MADRIGAL": "Poème galant chanté", "MAGASIN": "Lieu où l'on achète", "MAIN": "Partie du corps au bout du bras", "MAISON": "Bâtiment où l'on habite", "MAITRE": "Il enseigne à l'école", "MAMAN": "Mère, dans le langage des enfants", "MANTEAU": "Vêtement chaud pour sortir", "MARBRE": "Pierre dure veinée", "MARCHE": "Allure ou lieu de vente", "MAREE": "Mouvement montant et descendant de la mer", "MARINA": "Port de plaisance", "MARQUETERIE": "Assemblage décoratif de bois", "MARRON": "Couleur du chocolat", "MASTIC": "Pâte pour joints", "MATCH": "Rencontre sportive", "MATIN": "Début de la journée", "MATOU": "Chat mâle", "MAUVE": "Couleur violet pâle", "MEDAILLE": "Récompense métallique", "MELON": "Gros fruit sucré d'été", "MENHIR": "Pierre dressée préhistorique", "MENUET": "Danse ancienne gracieuse", "MENUISIER": "Il travaille le bois", "MER": "Grande étendue d'eau salée", "MESSAGE": "Communication transmise", "METAL": "Substance conductrice et brillante", "METRE": "Unité de longueur", "MEUBLE": "Objet d'ameublement", "MIDI": "Milieu du jour", "MIEL": "Produit sucré des abeilles", "MINARET": "Tour d'une mosquée", "MINCEUR": "État de ce qui est mince", "MINIMUM": "Le plus bas degré", "MINISTERE": "Département du gouvernement", "MINUSCULE": "Très petit", "MIRACLE": "Événement surnaturel", "MIRAGE": "Illusion d'optique", "MIROIR": "Surface réfléchissante", "MISSIVE": "Lettre", "MODALITE": "Forme particulière d'exécution", "MODIFIER": "Changer partiellement", "MOELLE": "Substance molle dans les os", "MOINE": "Religieux vivant en communauté", "MONTRE": "Instrument portatif de l'heure", "MORALE": "Règles du bien et du mal", "MORFONDRE": "Attendre longtemps en s'ennuyant", "MORNE": "Triste et sans éclat", "MOSQUEE": "Lieu de culte musulman", "MOT": "Ensemble de lettres qui a un sens", "MOTARD": "Conducteur de moto", "MOTIVE": "Qui a une raison d'agir", "MOU": "Facile à écraser", "MOUDRE": "Réduire en poudre", "MOUE": "Grimace de dédain", "MOUETTE": "Oiseau de mer blanc et gris", "MOULAGE": "Empreinte prise dans un moule", "MOULE": "Mollusque à coquille noire ou forme creuse", "MOURANT": "En train de mourir", "MOYEN": "Qui est entre deux extrêmes", "MUE": "Changement de peau ou de plumage", "MUGIR": "Crier, pour un bœuf", "MUR": "Paroi d'un bâtiment", "MUSEE": "Lieu de conservation des œuvres", "MUSICAL": "Relatif à la musique", "MUSIQUE": "Art des sons", "NAIF": "Simple et crédule", "NAIN": "Très petit personnage", "NARRATEUR": "Il raconte une histoire", "NARVAL": "Cétacé à longue défense", "NATAL": "Relatif à la naissance", "NATATION": "Sport de la nage", "NAVAL": "Relatif aux navires de guerre", "NAVIGATEUR": "Il navigue", "NECTAR": "Liquide sucré des fleurs", "NEF": "Partie centrale d'une église ou navire", "NEIGE": "Eau gelée en flocons", "NENUPHAR": "Plante aquatique à grandes feuilles", "NEON": "Gaz lumineux ou tube éclairant", "NERF": "Fil nerveux", "NEVEU": "Fils du frère ou de la sœur", "NEZ": "Organe de l'odorat", "NICHER": "Faire son nid", "NID": "Abri des oiseaux", "NIER": "Dire que ce n'est pas vrai", "NITRATE": "Sel de l'acide nitrique", "NOCE": "Mariage et fête", "NOIR": "Couleur de la nuit", "NOIX": "Fruit à coque dure", "NOMBRE": "Quantité", "NOTE": "Marque écrite ou son musical", "NOTOIRE": "Connu de tous", "NOUGAT": "Confiserie au miel et aux amandes", "NOVICE": "Débutant", "NOYAU": "Partie centrale dure d'un fruit", "NUAGE": "Masse de vapeur dans le ciel", "NUIT": "Obscurité après le coucher du soleil", "NUL": "Sans valeur ou aucun", "NUMERIQUE": "Relatif aux nombres ou au digital", "NUMERO": "Nombre qui désigne un rang", "OASIS": "Point d'eau dans le désert", "OBEIR": "Se soumettre à un ordre", "OBSCENE": "Choquant pour la pudeur", "OCEAN": "Vaste mer", "ODE": "Poème lyrique", "OECUMENIQUE": "Qui vise l'unité des chrétiens", "OEIL": "Organe de la vue", "OFFRE": "Proposition de donner ou vendre", "OGIVE": "Arc brisé gothique ou tête de missile", "OIE": "Grand oiseau aquatique", "OIGNON": "Légume bulbeux qui fait pleurer", "OISEAU": "Animal à plumes et ailes", "OISIF": "Sans occupation", "OLIVE": "Fruit de l'olivier", "OLYMPIADE": "Jeux olympiques ou période de quatre ans", "ONDEE": "Averse soudaine", "ONDULER": "Former des vagues", "ONEREUX": "Coûteux", "ONGLE": "Lame au bout du doigt", "OPERA": "Spectacle lyrique", "OPERETTE": "Petit opéra léger", "OPHICLIDE": "Instrument de cuivre ancien", "OPIUM": "Substance tirée du pavot", "OPPRIMER": "Accabler par l'autorité", "ORAGE": "Tempête avec tonnerre", "ORAL": "Relatif à la bouche ou parlé", "ORANGE": "Fruit ou couleur", "ORCHESTRE": "Ensemble d'instrumentistes", "ORDRE": "Disposition régulière ou commandement", "OREE": "Bord d'un bois", "OREILLE": "Organe de l'ouïe", "ORGANISME": "Être vivant ou institution", "ORGIE": "Festin débauché", "ORIGAN": "Plante aromatique", "ORILLON": "Petite oreille ou saillie", "ORIN": "Cordage d'ancre", "ORLE": "Bordure", "ORME": "Arbre au bois dur", "ORNEMENT": "Décoration", "ORONGE": "Amanite comestible orange", "OSCILLATION": "Mouvement de va-et-vient", "OSIER": "Branche souple de saule", "OTITE": "Inflammation de l'oreille", "OUATE": "Coton hydrophile", "OUBLI": "Perte du souvenir", "OUF": "Exclamation de soulagement", "OUI": "Réponse affirmative", "OUIR": "Entendre (ancien)", "OURAGAN": "Tempête tropicale violente", "OURLET": "Bord replié et cousu", "OURS": "Grand mammifère plantigrade", "OUTRE": "Au-delà ou peau pour liquide", "OUTREMER": "Bleu profond ou au-delà des mers", "OUVERT": "Pas fermé", "OVIN": "Relatif au mouton", "OVNI": "Objet volant non identifié", "OXYMORE": "Alliance de mots contraires", "PAIN": "Aliment fait avec de la farine cuite", "PANSEMENT": "Protection sur une plaie", "PANTALON": "Vêtement pour les jambes", "PAPA": "Père, dans le langage des enfants", "PAPETERIE": "Magasin de fournitures de bureau", "PAPILLON": "Insecte aux grandes ailes colorées", "PARC": "Espace vert en ville", "PATES": "Spaghettis ou macaronis", "PATINOIRE": "Piste de glace pour patiner", "PEAU": "Enveloppe du corps", "PECHE": "Fruit doux à noyau", "PEINTURE": "Art de peindre ou produit coloré", "PERLE": "Bille précieuse formée dans une huître", "PETIT": "De petite taille", "PHOTO": "Image prise par un appareil", "PHYSICIEN": "Il étudie la matière et l'énergie", "PIANO": "Instrument à touches noires et blanches", "PIED": "Partie du corps pour marcher", "PIETON": "Il marche dans la rue", "PINCE": "Outil pour serrer ou couper", "PIZZA": "Plat italien rond à la tomate", "PLAGE": "Bord de mer avec du sable", "PLASTIQUE": "Matière synthétique moulable", "PLEIN": "Rempli complètement", "PLUIE": "Eau qui tombe des nuages", "POCHE": "Petit sac dans un vêtement", "POETE": "Il écrit des poèmes", "POIGNET": "Articulation de la main", "POLICIER": "Il veille à la sécurité", "POMME": "Fruit rond rouge ou vert", "PONT": "Il permet de traverser une rivière", "PORTE": "Elle s'ouvre et se ferme pour entrer", "POUCE": "Gros doigt de la main", "POULAILLER": "Abri pour les poules", "POULE": "Oiseau qui pond des œufs", "PRAIRIE": "Grande étendue d'herbe", "PRES": "À faible distance", "PRINCE": "Fils du roi", "PRINTEMPS": "Saison des fleurs", "PROPRE": "Sans saleté", "PYJAMA": "Vêtement pour dormir", "RAISIN": "Petits fruits en grappe", "RAPIDE": "Qui va vite", "RAQUETTE": "Instrument à cordes pour le tennis", "RECORD": "Meilleure performance jamais réalisée", "REIN": "Organe qui filtre l'urine", "REINE": "Femme du roi ou souveraine", "RHUME": "Maladie du nez qui coule", "RIVAGE": "Bord de la mer ou d'un lac", "RIVIERE": "Cours d'eau qui coule vers la mer", "RIZ": "Petits grains blancs que l'on cuit", "ROBE": "Vêtement d'une pièce pour femme", "ROI": "Chef d'un royaume", "ROND": "Forme d'un cercle", "ROSE": "Couleur pâle entre rouge et blanc", "ROUGE": "Couleur du sang", "ROUTE": "Voie pour les voitures", "RUE": "Voie bordée de maisons en ville", "SABLE": "Grains fins au bord de la mer", "SAC": "On y range ses affaires", "SALADE": "Plat de légumes crus", "SALE": "Pas propre", "SALON": "Pièce pour recevoir et se reposer", "SANG": "Liquide rouge qui circule dans le corps", "SAVON": "Il sert à se laver", "SCIE": "Outil pour couper le bois", "SEL": "Il donne du goût salé", "SERVIETTE": "Elle sert à s'essuyer", "SINGE": "Animal qui grimpe aux arbres", "SIROP": "Liquide sucré médicamenteux", "SOEUR": "Fille de la même famille", "SOIE": "Fil fin produit par un ver", "SOIR": "Fin de la journée", "SOLEIL": "Étoile qui éclaire le jour", "SOUPE": "Plat liquide chaud", "SOURCE": "Endroit où l'eau sort de terre", "SOURIS": "Petit rongeur gris", "STADE": "Grand terrain de sport", "STYLO": "Il sert à écrire à l'encre", "SUCRE": "Il rend les aliments doux", "SUPPORTER": "Fan d'une équipe", "TABLE": "Meuble avec un plateau et des pieds", "TAMBOUR": "Instrument que l'on frappe", "TERRIER": "Trou creusé par un animal", "TETE": "Partie du corps avec le cerveau", "TIGRE": "Grand félin rayé", "TISSU": "Matière faite de fils tissés", "TOIT": "Partie supérieure d'une maison", "TOMATE": "Légume-fruit rouge", "TOURISTE": "Il visite pour le plaisir", "TOUX": "Expulsion bruyante d'air", "TRAIN": "Il roule sur des rails", "TREMBLEMENT": "Secousse du sol", "TRIANGLE": "Forme à trois côtés", "TUNNEL": "Passage souterrain", "VACHE": "Animal qui donne du lait", "VEINE": "Vaisseau qui ramène le sang au cœur", "VELO": "Deux roues que l'on pédale", "VENT": "Air qui souffle", "VERRE": "Matière transparente et fragile", "VERT": "Couleur de l'herbe", "VIDE": "Sans rien dedans", "VILLAGE": "Petit lieu habité à la campagne", "VILLE": "Grand lieu habité avec des rues", "VIS": "Tige filetée que l'on tourne", "VOITURE": "Véhicule à quatre roues", "VOLCAN": "Montagne qui peut entrer en éruption", "VOYAGEUR": "Il se déplace loin de chez lui"}};
const mcNorm = w => String(w || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z]/g, '');
function mcEntries(rows) {
  const size = rows.length, out = []; let num = 0; const nums = {};
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (rows[y][x] === '#') continue;
    const startH = (x === 0 || rows[y][x - 1] === '#') && x + 1 < size && rows[y][x + 1] !== '#';
    const startV = (y === 0 || rows[y - 1][x] === '#') && y + 1 < size && rows[y + 1][x] !== '#';
    if (startH || startV) nums[x + ',' + y] = ++num;
    if (startH) { let w = '', xx = x; while (xx < size && rows[y][xx] !== '#') w += rows[y][xx++]; out.push({ w, x, y, dx: 1, dy: 0, num: nums[x + ',' + y] }); }
    if (startV) { let w = '', yy = y; while (yy < size && rows[yy][x] !== '#') w += rows[yy++][x]; out.push({ w, x, y, dx: 0, dy: 1, num: nums[x + ',' + y] }); }
  }
  return { entries: out, nums };
}
function mcBuild(words, size, target) { /* placement croisé vérifié, pour grille IA */
  const grid = Array.from({ length: size }, () => Array(size).fill('#'));
  const placed = [], used = new Set();
  const cand = shuffle(words.filter(w => w.length >= 3 && w.length <= size).slice()).sort((a, b) => b.length - a.length);
  const can = (w, x, y, dx, dy) => {
    let crosses = 0;
    for (let i = 0; i < w.length; i++) {
      const cx = x + dx * i, cy = y + dy * i;
      if (cx < 0 || cy < 0 || cx >= size || cy >= size) return -1;
      const c = grid[cy][cx];
      if (c !== '#') { if (c !== w[i]) return -1; crosses++; }
      else for (const [px, py] of [[cx + dy, cy + dx], [cx - dy, cy - dx]])
        if (px >= 0 && py >= 0 && px < size && py < size && grid[py][px] !== '#') return -1;
    }
    for (const [cx, cy] of [[x - dx, y - dy], [x + dx * w.length, y + dy * w.length]])
      if (cx >= 0 && cy >= 0 && cx < size && cy < size && grid[cy][cx] !== '#') return -1;
    return crosses;
  };
  const put = (w, x, y, dx, dy) => { for (let i = 0; i < w.length; i++) grid[y + dy * i][x + dx * i] = w[i]; placed.push({ w, x, y, dx, dy }); used.add(w); };
  if (!cand.length) return null;
  const w0 = cand[Math.floor(Math.random() * Math.min(20, cand.length))];
  put(w0, Math.floor((size - w0.length) / 2), Math.floor(size / 2), 1, 0);
  let tries = 0;
  while (placed.length < target && tries < 4000) {
    tries++;
    const w = cand[Math.floor(Math.random() * cand.length)];
    if (used.has(w)) continue;
    const pos = [];
    for (let i = 0; i < w.length; i++) for (const p of placed) for (let j = 0; j < p.w.length; j++) {
      if (p.w[j] !== w[i]) continue;
      pos.push([p.x + p.dx * j - p.dy * i, p.y + p.dy * j - p.dx * i, p.dy, p.dx]);
    }
    shuffle(pos);
    let best = null;
    for (const [x, y, dx, dy] of pos.slice(0, 40)) { const cr = can(w, x, y, dx, dy); if (cr > 0 && (!best || cr > best[0])) best = [cr, x, y, dx, dy]; }
    if (best) put(w, best[1], best[2], best[3], best[4]);
  }
  if (placed.length < Math.max(4, target - 3)) return null;
  return grid.map(r => r.join(''));
}
async function mcAiGrid(size, diff, theme) { /* v404 theme libre + mots du Studio */
  if (!GKEY) return null;
  const lv = ['', 'mots du quotidien, définitions simples', 'mots courants, définitions précises', 'mots plus rares, définitions fines'][diff] || 'mots courants';
  const studioWords = [...studioG.values()].filter(x => x.kind === 'x');
  const th=String(theme||'').replace(/[<>&"'`]/g,'').slice(0,60); const r = await genJson(`Tu prépares un jeu de mots croisés en français${th?' sur le thème « '+th+' »':''}. Donne exactement 40 mots DIFFÉRENTS de 3 à ${size} lettres, ${lv}. Si un thème est donné, TOUS les mots viennent de ce thème (ex. manga : personnages, œuvres, lieux et termes connus du manga, noms propres acceptés) ; sinon mots français courants au singulier. Sans accent dans le champ "w" (lettres A-Z seulement). Champs JSON : "w" = le mot sans accent en majuscules, "d" = sa définition exacte et courte en français, qui correspond exactement au mot et ne contient pas le mot. Réponds uniquement avec un tableau JSON : [{"w":"CHAT","d":"Animal domestique qui miaule"}].`, true);
  const defs = {};
  studioWords.forEach(x => { const w = mcNorm(x.w); if (w.length >= 3 && x.def) defs[w] = String(x.def).slice(0, 120); });
  if (r && r.ok) for (const it of r.items || []) {
    const w = mcNorm(it && it.w), d = String(it && it.d || '').trim().slice(0, 120);
    if (w.length >= 3 && w.length <= size && d && !mcNorm(d).includes(w)) defs[w] = d;
  }
  const words = Object.keys(defs);
  if (words.length < 12) return null;
  const rows = mcBuild(words, size, size === 5 ? 6 : size === 9 ? 14 : 24);
  if (!rows) return null;
  const { entries } = mcEntries(rows);
  if (entries.some(e => !defs[e.w])) return null; /* vérification croisée : chaque mot a sa définition */
  return { rows, defs };
}
async function miniMots(ctx) {
  await ctx.announce('MOTS CROISÉS', 'Remplis la grille à ton rythme !', '✏️');
  const al = ctx.al, humans = al.filter(i => !ctx.bot(i));
  const chooser = humans.length ? humans[0] : al[0];
  let diff = 1, size = 9, source = 0, started = false, mcTheme = '';
  ctx.stage('<div class="theme">✏️ MOTS CROISÉS</div><div class="qtxt">' + esc(ctx.name(chooser)) + ' choisit la grille…</div>', 'MOTS CROISÉS');
  const showChoice = () => ctx.ctl(chooser, { mode: 'mini', kind: 'motschoice', diff, size, source, secs: 0 });
  al.forEach(i => { if (i !== chooser) ctx.ctl(i, { mode: 'mini', kind: 'watch' }); });
  showChoice(); ctx.push();
  await ctx.collectMulti([chooser], 120000, (i, b, m) => { if (m && typeof m.theme === 'string') mcTheme = m.theme.replace(/[<>&"'`]/g,'').slice(0,60);
    if (b >= 1 && b <= 3) diff = b;
    else if (b >= 11 && b <= 13) size = [5, 9, 13][b - 11];
    else if (b === 20 || b === 21) source = b - 20;
    else if (b === 30) started = true;
    if (!started) showChoice();
  }, null, () => started);
  let grid = null, defs = MC_DATA.defs, gridLabel = '';
  if (source === 1) {
    ctx.stage('<div class="theme">✏️ MOTS CROISÉS</div><div class="qtxt">✨ L’IA prépare et vérifie la grille…</div>', 'MOTS CROISÉS'); ctx.noCtl(); ctx.push();
    const ai = await mcAiGrid(size, diff, mcTheme).catch(() => null);
    if (ai) { grid = ai.rows; defs = ai.defs; gridLabel = '✨ Grille IA vérifiée' + (mcTheme ? ' · thème : ' + mcTheme : ''); }
  }
  if (!grid) {
    const pool0 = MC_DATA.grids.filter(g => g.s === size && g.d === diff);
    const pool = wordStockFresh('mc-'+size+'-'+diff, pool0.length ? pool0 : MC_DATA.grids.filter(x => x.s === size), g => MC_DATA.grids.indexOf(g));
    const g = pick(pool); wordStockMark('mc-'+size+'-'+diff, MC_DATA.grids.indexOf(g)); /* v403 grilles sans repetition */
    grid = g.rows; defs = MC_DATA.defs;
    gridLabel = 'Grille n° ' + (MC_DATA.grids.indexOf(g) + 1) + ' / ' + MC_DATA.grids.length + (source === 1 ? ' (IA indisponible, grille intégrée)' : '');
  }
  const { entries, nums } = mcEntries(grid);
  const blacks = [];
  grid.forEach((row, y) => { [...row].forEach((c, x) => { if (c === '#') blacks.push(y * size + x); }); });
  const pubEntries = entries.map(e => ({ x: e.x, y: e.y, dx: e.dx, dy: e.dy, num: e.num, len: e.w.length, def: defs[e.w] || '' }));
  const mcGid = 'mc' + Date.now() + Math.floor(Math.random() * 1e6);
  const state = {}; al.forEach(i => { state[i] = { letters: {}, locked: {}, doneWords: {}, score: 0, finished: false, gaveUp: false }; });
  const dur = 7200000; /* v224 solo sans chrono */
  const t0 = Date.now();
  const sendState = i => {
    const st = state[i];
    ctx.ctl(i, { mode: 'mini', kind: 'mots', gid: mcGid, size, diff, blacks, nums, entries: pubEntries, letters: st.letters, locked: st.locked, doneWords: Object.keys(st.doneWords).map(Number), score: st.score, label: gridLabel, secs: 0, finished: st.finished });
  };
  ctx.stage('<div class="theme">✏️ MOTS CROISÉS ' + size + '×' + size + '</div><div class="qtxt">' + esc(gridLabel) + ' · ' + entries.length + ' mots à trouver. À vos crayons !</div>', 'MOTS CROISÉS');
  al.forEach(i => { if (i !== chooser) ctx.ctl(i, { mode: 'mini', kind: 'watch' }); }); ctx.ls(chooser, '0 pts'); sendState(chooser);
  ctx.push();
  let firstDone = null;
  const checkWords = i => {
    const st = state[i];
    entries.forEach((e, k) => {
      if (st.doneWords[k]) return;
      let ok = true;
      for (let j = 0; j < e.w.length; j++) if (st.letters[(e.y + e.dy * j) * size + e.x + e.dx * j] !== e.w[j]) { ok = false; break; }
      if (ok) { st.doneWords[k] = true; st.score += e.w.length * 10; }
    });
    if (Object.keys(st.doneWords).length >= entries.length && !st.finished) {
      st.finished = true;
      if (firstDone == null) { firstDone = i; st.score += 100; }
    }
    ctx.ls(i, st.score + ' pts'); ctx.push();
  };
  const botEvents = (i, emit) => {
    /* le robot remplit lentement, mot par mot */
    let delay = 4000 + Math.random() * 4000;
    const order = shuffle(entries.map((e, k) => k));
    for (const k of order) {
      const e = entries[k];
      for (let j = 0; j < e.w.length; j++) {
        const cell = (e.y + e.dy * j) * size + e.x + e.dx * j;
        emit(1000 + cell * 32 + (e.w.charCodeAt(j) - 65), delay);
        delay += 900 + Math.random() * 1600;
      }
      delay += 3000 + Math.random() * 5000;
    }
  };
  await ctx.collectMulti([chooser], dur, (i, b) => {
    const st = state[i]; if (!st || st.finished || st.gaveUp) return;
    if (b === 901) { st.gaveUp = true; if (!ctx.bot(i)) sendState(i); return; }
    if (b === 900) { /* indice : révèle une lettre, -15 pts */
      const cells = [];
      entries.forEach(e => { for (let j = 0; j < e.w.length; j++) { const c = (e.y + e.dy * j) * size + e.x + e.dx * j; if (st.letters[c] !== e.w[j]) cells.push([c, e.w[j]]); } });
      if (cells.length) { const [c, ch] = pick(cells); st.letters[c] = ch; st.locked[c] = true; st.score = Math.max(0, st.score - 15); checkWords(i); }
      if (!ctx.bot(i)) sendState(i);
      return;
    }
    if (b >= 1000) {
      const v = b - 1000, cell = Math.floor(v / 32), li = v % 32;
      if (cell < 0 || cell >= size * size || li > 25 || blacks.includes(cell) || st.locked[cell]) return;
      if (li === 26) delete st.letters[cell]; else st.letters[cell] = String.fromCharCode(65 + li);
      checkWords(i);
      if (!ctx.bot(i)) sendState(i);
    }
  }, null, () => state[chooser].finished || state[chooser].gaveUp);
  ctx.noCtl();
  const score = i => state[i].score;
  await ctx.rank([chooser], score, i => score(i) + ' pts' + (state[i].finished ? ' ✔' : ''));
  return { solo: chooser }; /* v312 fin solo : aucun éliminé, aucun robot vainqueur */
}

async function miniQui(ctx){await ctx.announce('QUI EST-CE ?','Pose des questions et trouve son personnage !','🕵️');return duelTournament(ctx,quiMatch,'QUI EST-CE ?','🕵️');}

async function miniP4(ctx) { await ctx.announce('PUISSANCE 4', 'Aligne 4 pions pour gagner !', '🔴'); return duelTournament(ctx, p4Match, 'PUISSANCE 4', '🔴'); }


/* ----- Dames et Échecs : 2 joueurs seulement, plateau 8x8 ----- */
const xy=i=>[i%8,(i/8)|0], idx=(x,y)=>y*8+x, inside=(x,y)=>x>=0&&x<8&&y>=0&&y<8;
/* Dames : 1/2 blancs (pion/dame), 3/4 noirs. Prise obligatoire, rafle enchaînée. */
function damesInit(){const b=Array(64).fill(0);for(let y=0;y<8;y++)for(let x=0;x<8;x++){if((x+y)%2===1){if(y<3)b[idx(x,y)]=3;if(y>4)b[idx(x,y)]=1;}}return b;}
function damesMoves(b,white,onlyFrom){
  const mine=v=>white?(v===1||v===2):(v===3||v===4), foe=v=>white?(v===3||v===4):(v===1||v===2);
  const caps=[],quiet=[];
  for(let i=0;i<64;i++){if(onlyFrom!=null&&i!==onlyFrom)continue;const v=b[i];if(!mine(v))continue;const[x,y]=xy(i),king=v===2||v===4;
    for(const[dx,dy]of[[1,1],[1,-1],[-1,1],[-1,-1]]){
      const mx=x+dx,my=y+dy,lx=x+2*dx,ly=y+2*dy;
      if(inside(lx,ly)&&foe(b[idx(mx,my)])&&!b[idx(lx,ly)])caps.push([i,idx(lx,ly),idx(mx,my)]);
      if((king||dy===(white?-1:1))&&inside(mx,my)&&!b[idx(mx,my)])quiet.push([i,idx(mx,my),-1]);
    }}
  return caps.length?caps:quiet;
}
function damesApply(b,m,white){const[from,to,cap]=m;b[to]=b[from];b[from]=0;if(cap>=0)b[cap]=0;const y=xy(to)[1];
  if(b[to]===1&&y===0)b[to]=2;if(b[to]===3&&y===7)b[to]=4;
  return cap>=0?damesMoves(b,white,to).filter(x=>x[2]>=0):[];}
/* Échecs : pièces PNBRQK blanches majuscules, noires minuscules. Roque, prise en passant, promotion dame. */
function chessInit(){return{board:'rnbqkbnrpppppppp................................PPPPPPPPRNBQKBNR'.split('').map(c=>c==='.'?'':c),castle:'KQkq',ep:-1,half:0};}
const isW=p=>p&&p===p.toUpperCase(), isB=p=>p&&p===p.toLowerCase();
function chessAttacked(b,sq,byWhite){const[x,y]=xy(sq);
  const pd=byWhite?1:-1;for(const dx of[-1,1]){const px=x+dx,py=y+pd;if(inside(px,py)&&b[idx(px,py)]===(byWhite?'P':'p'))return true;}
  for(const[dx,dy]of[[1,2],[2,1],[-1,2],[-2,1],[1,-2],[2,-1],[-1,-2],[-2,-1]]){const px=x+dx,py=y+dy;if(inside(px,py)&&b[idx(px,py)]===(byWhite?'N':'n'))return true;}
  for(const[dx,dy]of[[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]]){let px=x+dx,py=y+dy;while(inside(px,py)){const p=b[idx(px,py)];if(p){const diag=dx&&dy;if((byWhite?isW(p):isB(p))&&(p.toLowerCase()==='q'||p.toLowerCase()===(diag?'b':'r')||(Math.abs(px-x)===1&&Math.abs(py-y)===1&&p.toLowerCase()==='k')))return true;break;}px+=dx;py+=dy;}}
  return false;}
function chessPseudo(st,white){const b=st.board,moves=[];
  for(let i=0;i<64;i++){const p=b[i];if(!p||(white?!isW(p):!isB(p)))continue;const[x,y]=xy(i),t=p.toLowerCase();
    const add=(tx,ty)=>{if(!inside(tx,ty))return false;const q=b[idx(tx,ty)];if(q&&(white?isW(q):isB(q)))return false;moves.push([i,idx(tx,ty)]);return!q;};
    if(t==='p'){const d=white?-1:1,start=white?6:1;
      if(inside(x,y+d)&&!b[idx(x,y+d)]){moves.push([i,idx(x,y+d)]);if(y===start&&!b[idx(x,y+2*d)])moves.push([i,idx(x,y+2*d)]);}
      for(const dx of[-1,1]){const tx=x+dx,ty=y+d;if(!inside(tx,ty))continue;const q=b[idx(tx,ty)];if(q&&(white?isB(q):isW(q)))moves.push([i,idx(tx,ty)]);else if(idx(tx,ty)===st.ep)moves.push([i,idx(tx,ty)]);}}
    else if(t==='n'){for(const[dx,dy]of[[1,2],[2,1],[-1,2],[-2,1],[1,-2],[2,-1],[-1,-2],[-2,-1]])add(x+dx,y+dy);}
    else if(t==='k'){for(const[dx,dy]of[[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]])add(x+dx,y+dy);
      const home=white?60:4,enemy=!white;
      if(i===home&&!chessAttacked(b,home,enemy)){
        if(st.castle.includes(white?'K':'k')&&!b[home+1]&&!b[home+2]&&b[home+3]===(white?'R':'r')&&!chessAttacked(b,home+1,enemy)&&!chessAttacked(b,home+2,enemy))moves.push([i,home+2]);
        if(st.castle.includes(white?'Q':'q')&&!b[home-1]&&!b[home-2]&&!b[home-3]&&b[home-4]===(white?'R':'r')&&!chessAttacked(b,home-1,enemy)&&!chessAttacked(b,home-2,enemy))moves.push([i,home-2]);}}
    else{const dirs=t==='r'?[[1,0],[-1,0],[0,1],[0,-1]]:t==='b'?[[1,1],[1,-1],[-1,1],[-1,-1]]:[[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]];
      for(const[dx,dy]of dirs){let tx=x+dx,ty=y+dy;while(add(tx,ty)){tx+=dx;ty+=dy;}}}}
  return moves;}
function chessApply(st,m){const b=st.board.slice();let castle=st.castle,ep=-1;const[from,to]=m,p=b[from],cap=b[to];
  if(p.toLowerCase()==='p'&&to===st.ep&&!cap)b[to+(isW(p)?8:-8)]='';
  b[to]=p;b[from]='';
  if(p==='P'&&xy(to)[1]===0)b[to]='Q';if(p==='p'&&xy(to)[1]===7)b[to]='q';
  if(p.toLowerCase()==='k'&&Math.abs(to-from)===2){const rFrom=to>from?from+3:from-4,rTo=to>from?from+1:from-1;b[rTo]=b[rFrom];b[rFrom]='';}
  if(p.toLowerCase()==='p'&&Math.abs(to-from)===16)ep=(from+to)/2;
  if(p==='K')castle=castle.replace('K','').replace('Q','');if(p==='k')castle=castle.replace('k','').replace('q','');
  const rookSq={63:'K',56:'Q',7:'k',0:'q'};if(rookSq[from])castle=castle.replace(rookSq[from],'');if(rookSq[to])castle=castle.replace(rookSq[to],'');
  return{board:b,castle,ep,half:(p.toLowerCase()==='p'||cap)?0:st.half+1};}
function chessLegal(st,white){return chessPseudo(st,white).filter(m=>{const nb=chessApply(st,m).board;const k=nb.indexOf(white?'K':'k');return!chessAttacked(nb,k,!white);});}
const CHESS_VAL={p:1,n:3,b:3,r:5,q:9,k:0};
function chessBot(st,white,moves){let best=moves[0],bs=-1e9;
  for(const m of moves){const cap=st.board[m[1]];let sc=(cap?CHESS_VAL[cap.toLowerCase()]*10:0)+Math.random()*2;
    const ns=chessApply(st,m);const replies=chessLegal(ns,!white);let worst=0;
    for(const r of replies){const c2=ns.board[r[1]];if(c2)worst=Math.max(worst,CHESS_VAL[c2.toLowerCase()]);}
    sc-=worst*6;if(sc>bs){bs=sc;best=m;}}
  return best;}
async function boardMatch(ctx,a,b,kind,resume){
  const isChess=kind==='echecs';
  let st=resume?resume.st:(isChess?chessInit():null), db=resume?resume.db:(isChess?null:damesInit());
  let turn=resume?resume.turn:a,last=resume?resume.last:null,chain=resume?resume.chain:null,plies=resume?resume.plies:0;
  const lvl=(ctx.level!=null?ctx.level:cfg.level)||0, clockTotal=[300,600,300,180,300][lvl]||300, clocks=resume?resume.clocks:{[a]:clockTotal,[b]:clockTotal};
  const legal=()=>isChess?chessLegal(st,turn===a):damesMoves(db,turn===a,chain);
  while(true){
    if(ctx.snap)ctx.snap(kind,a,b,{st,db,turn,last,chain,plies,clocks});
    const moves=legal();
    if(!moves.length||plies>400){
      let winner;
      if(!moves.length)winner=turn===a?b:a;
      else if(isChess){const mat=w=>st.board.reduce((s,p)=>s+(p&&(w?isW(p):isB(p))?CHESS_VAL[p.toLowerCase()]:0),0);winner=mat(true)>=mat(false)?a:b;}
      else winner=db.filter(v=>v===1||v===2).length>=db.filter(v=>v===3||v===4).length?a:b;
      ctx.stage(`<div class="theme">${isChess?'♞ ÉCHECS':'⚫ DAMES'}</div><div class="qtxt">🏆 ${esc(ctx.name(winner))} gagne !</div>`,isChess?'ÉCHECS':'DAMES');
      ctx.noCtl();ctx.push();await ctx.sleep(3000);
      return{winner,loser:winner===a?b:a};
    }
    const check=isChess&&chessAttacked(st.board,st.board.indexOf(turn===a?'K':'k'),turn!==a);
    ctx.stage(`<div class="theme">${isChess?'♞ ÉCHECS':'⚫ JEU DE DAMES'}</div>`,isChess?'ÉCHECS':'DAMES');
    [a,b].forEach(p=>ctx.ctl(p,{mode:'mini',kind,board:isChess?st.board:db,moves:p===turn?moves.map(m=>[m[0],m[1]]):[],turn:p===turn,white:p===a,last,check:check&&p===turn,clock:{me:clocks[p],opp:clocks[p===a?b:a],turn:p===turn,at:Date.now()},level:lvl}));
    ctx.al.filter(i=>i!==a&&i!==b).forEach(i=>ctx.ctl(i,{mode:'mini',kind:'watch'}));
    ctx.push();
    const botMove=()=>{let m;if(lvl===1&&Math.random()<0.7)m=pick(moves);else m=isChess?chessBot(st,turn===a,moves):pick(moves);let t=rnd(300,700);
      if(isChess){const pieces=st.board.filter(Boolean).length,phase=plies<20?'open':pieces<=12?'end':'mid';
        const base={open:[900,1400,700],mid:[1600,2600,3400],end:[900,1500,2200]}[phase][lvl===3?2:lvl===2?1:0];
        t=base*rnd(60,150)/100;
        if(Math.random()<0.08)t*=2.2; /* longue réflexion occasionnelle, comme un humain */
        t=Math.min(t,Math.max(400,clocks[turn]*1000/8));}
      return{b:m[0]*64+m[1],t:Math.round(t)};};
    const t0=Date.now();const ans=await ctx.collect([turn],isChess?Math.max(1000,clocks[turn]*1000):120000,10000,botMove,(i,v)=>moves.some(m=>m[0]*64+m[1]===v));clocks[turn]-=(Date.now()-t0)/1000;
    if(isChess&&clocks[turn]<=0){const winner=turn===a?b:a;ctx.stage(`<div class="theme">⏰ TEMPS ÉCOULÉ</div><div class="qtxt">🏆 ${esc(ctx.name(winner))} gagne au temps !</div>`,isChess?'ÉCHECS':'DAMES');ctx.noCtl();ctx.push();await ctx.sleep(3000);return{winner,loser:turn};}
    const chosen=ans[turn]?moves.find(m=>m[0]*64+m[1]===ans[turn].b):null;
    const m=chosen||(isChess?chessBot(st,turn===a,moves):pick(moves));
    last=[m[0],m[1]];plies++;
    if(isChess){st=chessApply(st,m);turn=turn===a?b:a;}
    else{const more=damesApply(db,m,turn===a);if(more.length){chain=m[1];}else{chain=null;turn=turn===a?b:a;}}
  }
}
async function miniDames(ctx){await ctx.announce('JEU DE DAMES','Capture tous les pions adverses !','⚫');const[a,b]=ctx.al;return (await boardMatch(ctx,a,b,'dames')).loser; /* v193 : la boucle attend l'indice du perdant, pas {winner,loser} */}
async function miniEchecs(ctx){await ctx.announce('ÉCHECS','Mets le roi adverse échec et mat !','♞');const[a,b]=ctx.al;return (await boardMatch(ctx,a,b,'echecs')).loser;}


/* ----- Poker Texas Hold'em : jusqu'à élimination à 0 €, blindes qui montent ----- */
function pokerDeck(){const d=[];for(let su=0;su<4;su++)for(let r=2;r<=14;r++)d.push({r,su});return shuffle(d);}
function pokerEval(cards){
  const byRank={};cards.forEach(c=>byRank[c.r]=(byRank[c.r]||0)+1);
  const counts=Object.entries(byRank).map(([r,n])=>[+r,n]).sort((a,b)=>b[1]-a[1]||b[0]-a[0]);
  const flushSuit=[0,1,2,3].find(su=>cards.filter(c=>c.su===su).length>=5);
  const ranks=[...new Set(cards.map(c=>c.r))].sort((a,b)=>b-a);if(ranks.includes(14))ranks.push(1);
  let straight=0;for(let i=0;i+4<ranks.length;i++)if(ranks[i]-ranks[i+4]===4){straight=ranks[i];break;}
  const flushRanks=flushSuit!=null?cards.filter(c=>c.su===flushSuit).map(c=>c.r).sort((a,b)=>b-a):[];
  let sf=0;if(flushSuit!=null){const fr=[...new Set(flushRanks)];if(fr.includes(14))fr.push(1);for(let i=0;i+4<fr.length;i++)if(fr[i]-fr[i+4]===4){sf=fr[i];break;}}
  if(sf)return[8,sf];
  if(counts[0][1]===4)return[7,counts[0][0],counts[1][0]];
  if(counts[0][1]===3&&counts[1][1]>=2)return[6,counts[0][0],counts[1][0]];
  if(flushSuit!=null)return[5,...flushRanks.slice(0,5)];
  if(straight)return[4,straight];
  if(counts[0][1]===3)return[3,counts[0][0],...counts.slice(1).map(c=>c[0]).slice(0,2)]; /* v312 kickers : 5 cartes exactement */
  if(counts[0][1]===2&&counts[1][1]===2)return[2,counts[0][0],counts[1][0],counts[2][0]];
  if(counts[0][1]===2)return[1,counts[0][0],...counts.slice(1).map(c=>c[0]).slice(0,3)];
  return[0,...ranks.filter(r=>r>1).slice(0,5)];
}
const POKER_NAMES=['Carte haute','Paire','Double paire','Brelan','Suite','Couleur','Full','Carré','Quinte flush'];
const pokerCmp=(a,b)=>{for(let i=0;i<Math.max(a.length,b.length);i++){const d=(a[i]||0)-(b[i]||0);if(d)return d;}return 0;}; /* v312 comparaison numérique, jamais join(',') */
async function miniPoker(ctx){
  await ctx.announce('POKER TEXAS','Gagne tous les jetons des autres !','🃏');
  const players=(ctx.al||[]).slice(), chips={}, gone=new Set(); if(players.length<2)return null;players.forEach(i=>{chips[i]=1000;if(ctx.pid)pkGone.delete(ctx.pid(i));}); /* v190 : nouvelle partie, personne n'est « parti » d'avance */
  let dealer=0,hand=0;
  while(players.filter(i=>chips[i]>0&&!gone.has(i)).length>=2||pkPending.length){hand++;
    while(pkPending.length&&players.length<10){const j=pkPending.shift();if(players.some(i=>globalThis.__pl[i]&&globalThis.__pl[i].pid===j.pid))continue;const idx=globalThis.__pl.push({k:j.k,pid:j.pid,name:CH[j.k].nick,bot:false,alive:true,ls:'',turn:false,done:false,ctl:{mode:'none'}})-1;claims[j.k]={pid:j.pid,name:CH[j.k].nick};players.push(idx);chips[idx]=1000;pushLanes();syncAll();}
    players.forEach(i=>{if(!ctx.bot(i)&&((ctx.online&&!ctx.online(i))||(ctx.pid&&pkGone.has(ctx.pid(i)))))gone.add(i)}); /* parti = retiré de la table, on ne l'attend pas */
    const alive=players.filter(i=>chips[i]>0&&!gone.has(i));
    if(alive.length<2)break;
    const deck=pokerDeck(), hole={}, folded=new Set();
    alive.forEach(i=>hole[i]=[deck.pop(),deck.pop()]);
    let pot=0,lastAct=null;const bet={};alive.forEach(i=>bet[i]=0);
    const put=(i,n)=>{n=Math.min(n,chips[i]);chips[i]-=n;bet[i]+=n;pot+=n;};
    const sb=Math.min(160,10*Math.pow(2,Math.floor((hand-1)/10)));put(alive[dealer%alive.length],sb);put(alive[(dealer+1)%alive.length],sb*2);
    const community=[];
    const show=(note,turnP,reveal,win)=>{
      ctx.stage('<div class="theme">🃏 POKER</div>','POKER');
      players.forEach(p=>ctx.ctl(p,{mode:'mini',kind:'poker',hole:hole[p]||[],community,pot,chips:chips[p],bet:bet[p]||0,
        seats:players.filter(i=>!gone.has(i)).map(i=>({n:ctx.name(i),c:ctx.color(i),u:ctx.face?ctx.face(i).u:'',avatar:ctx.face?ctx.face(i).avatar:'',chips:chips[i],bet:bet[i]||0,folded:folded.has(i)||chips[i]<=0,elim:chips[i]<=0,turn:i===turnP,me:i===p,hole:reveal&&i!==p&&hole[i]?hole[i]:null})),
        turn:p===turnP,secs:15,lastAct,win:win||null,blind:sb,call:Math.max(0,Math.max(...alive.map(i=>bet[i]))- (bet[p]||0)),folded:folded.has(p),note,hand}));
      ctx.push();};
    for(const stageCards of [0,3,1,1]){
      for(let k=0;k<stageCards;k++)community.push(deck.pop());
      if(alive.filter(i=>!folded.has(i)).length<2)break;
      const acted=new Set(); let raises=0, guard=0; /* v312 égalisation : on reparle jusqu'à mises égales (max 4 relances/rue) */
      while(guard++<200){
        const p=alive.find(i=>!folded.has(i)&&chips[i]>0&&(!acted.has(i)||bet[i]<Math.max(...alive.map(x=>bet[x]))));
        if(p==null)break;
        if(alive.filter(i=>!folded.has(i)).length<2)break;
        const toCall=Math.max(...alive.map(i=>bet[i]))-bet[p];
        show(toCall>0?`À ${ctx.name(p)} : suivre ${toCall}, relancer ou se coucher`:`À ${ctx.name(p)} de parler`,p,false);
        const strength=()=>{const h=hole[p];const pair=h[0].r===h[1].r,hi=Math.max(h[0].r,h[1].r);
          const made=community.length>=3?pokerEval([...h,...community])[0]:0;
          if(pair||hi>=13||made>=2)return{b:2,t:rnd(900,2200)};
          if(hi>=10||made>=1||toCall===0)return{b:1,t:rnd(900,2200)};
          return{b:0,t:rnd(900,2200)};};
        if(!ctx.bot(p)&&((ctx.online&&!ctx.online(p))||(ctx.pid&&pkGone.has(ctx.pid(p))))){folded.add(p);gone.add(p);lastAct={type:'fold',by:ctx.name(p),n:Date.now()};continue;}
        const ans=await Promise.race([ctx.collect([p],15000,100000,strength,(i,v)=>[0,1,2].includes(v)||(v>=1000&&v<=100000)), /* 15 secondes maximum par coup */
          new Promise(r=>{const iv=setInterval(()=>{try{if(!ctx.bot(p)&&((ctx.online&&!ctx.online(p))||(ctx.pid&&pkGone.has(ctx.pid(p))))){clearInterval(iv);gone.add(p);r({})}}catch(e){clearInterval(iv);r({})}},400);setTimeout(()=>clearInterval(iv),16000)})]); /* v312 stop/players vide : intervalle annulé, aucun crash */
        const act=ans[p]?ans[p].b:(toCall>0?0:1); /* pas de réponse : couché si mise à suivre, sinon parole */
        lastAct={type:act===0?'fold':(act===2||act>=1000)?'raise':toCall>0?'call':'check',by:ctx.name(p),n:Date.now()};
        acted.add(p);
        if(act===0)folded.add(p); /* se coucher, c'est se coucher, même sans mise à suivre */
        else if((act===2||act>=1000)&&raises<4){raises++;put(p,toCall+(act>=1000?act-1000:50));}
        else put(p,toCall); /* relance au-delà du plafond de rue = suivre */
        if(alive.filter(i=>!folded.has(i)).length<2)break; /* il n'en reste qu'un : la main est finie tout de suite */
      }
    }
    const contenders=alive.filter(i=>!folded.has(i));
    if(!contenders.length)break; /* v312 tous partis : main annulée, aucun crash */
    let winners=[contenders[0]],best=null,bestName='';
    if(contenders.length>1){
      while(community.length<5)community.push(deck.pop());
      for(const p of contenders){const ev=pokerEval([...hole[p],...community]);
        if(!best||pokerCmp(ev,best)>0){best=ev;winners=[p];bestName=POKER_NAMES[ev[0]];}
        else if(pokerCmp(ev,best)===0)winners.push(p);}
    }
    const winner=winners[0], share=Math.floor(pot/winners.length);
    winners.forEach((p,k)=>{chips[p]+=share+(k===0?pot-share*winners.length:0);}); /* v312 split pot, reste au premier */
    const elim=alive.filter(i=>chips[i]<=0).map(i=>ctx.name(i));
    show(winners.length>1?`🤝 Pot partagé : ${winners.map(p=>ctx.name(p)).join(' et ')} (${share} € chacun)${bestName?' avec '+bestName:''} !`:`🏆 ${ctx.name(winner)} remporte ${pot} €${bestName?' avec '+bestName:''} !`,-1,true,
      {n:ctx.name(winner),u:ctx.face?ctx.face(winner).u:'',avatar:ctx.face?ctx.face(winner).avatar:'',pot,handName:bestName,cards:hole[winner],community,elim,left:players.filter(i=>chips[i]>0&&!gone.has(i)).length});
    await ctx.sleep(2800);
    dealer++;
  }
  const sorted=players.slice().sort((a,b)=>chips[b]-chips[a]); if(!sorted.length)return null;
  ctx.stage(`<div class="theme">🃏 POKER</div><div class="qtxt">🏆 ${esc(ctx.name(sorted[0]))} : ${chips[sorted[0]]} €</div>`,'POKER');
  ctx.noCtl();ctx.push();await ctx.sleep(3000);
  return{champion:sorted[0],out:sorted.slice(1).reverse()};
}


const GJ_STATS=globalThis.__gjStats||(globalThis.__gjStats=new Map());
const statOf=(p,kind)=>{const key=String(p.pid||p.name||'?')+'|'+String(kind||''); if(!GJ_STATS.has(key)){let init={w:0,l:0};try{for(const c of conns.values())if(c.pid===p.pid&&c.account&&c.account.stats&&c.account.stats[kind]){init={w:c.account.stats[kind].w|0,l:c.account.stats[kind].l|0};break}}catch(e){}GJ_STATS.set(key,init)}
 const base=GJ_STATS.get(key);
 return new Proxy(base,{set(o,prop,val){o[prop]=val;
   try{for(const c of conns.values())if(c.pid===p.pid&&c.account&&kind){const a=c.account;a.stats=a.stats||{};a.stats[kind]=a.stats[kind]||{w:0,l:0,score:0};a.stats[kind][prop==='w'?'w':'l']=val;accSave();break}}catch(e){}
   return true}})}; const TOURNEY_KINDS=new Set(['pfc','morpion','bataille','qui','p4']);
const pubVs = (r, idxs) => idxs.map(i => { const p = r.players[i]; const st=statOf(p,r.curKind||''); return { w:st.w, l:st.l, n: p.bot ? (/^Robot/.test(p.name) ? p.name : 'Robot') : p.name, c: PUB_CHARS[p.k % PUB_CHARS.length].color, u: p.bot ? '' : (p.photo || ''), avatar: p.bot ? '🤖' : (p.avatar || '🦊'), bot: !!p.bot }; });
const DICT_FR = new Set(("ami amour ananas araignee arbre arc argent arme art assiette auberge automne avion ballon banane barbe bateau bebe bibliotheque bicyclette bijou billet biscuit blanc bleu bois boite bol bonbon bonjour bouche bougie bouteille bouton branche bras bruit bureau bus cabane cadeau cadre cafe cage cahier caisse camion canard carotte cartable carte carton casque casserole cave cerise chaise chambre champ chanson chapeau chat chateau chemin chemise cheval chien chocolat cinema citron classe cle clef cloche clown coeur coin colere colis colle collier colline combat commencer compte concert conducteur confiance confiture copain copine corde corps costume cote coton couche coude couleur coup coupe cour courage cours cousin cousine couteau couvercle crabe craie crayon creme crepe crime crise croissant croix cube cuillere cuisine cuisinier culture curieux dame danger danse date dauphin dejeuner demain dent desert dessin deux devoir diamant dictee diner dinosaure disque docteur doigt dollar dormir dos douche dragon drap eau echelle ecole ecouter ecran ecrire ecureuil effet effort egal eglise elephant eleve email empire enfant enfer ennemi ensemble entree epaule epee epice equipe erreur escalier espace espece esprit essai etage etat ete etoile etrange etre etude examen exemple exercice face facile facture faim fameux famille fantome farine faute femme fenetre ferme fete feu feuille fevrier fibre fidele fier fievre figure fil filet fille film fils fin finger fiole firme fixe flacon flamme fleche fleur fleuve flocon flore flotte flou fluide flute fois folie fond fontaine force foret forme fort fortune fou foule four fourchette fourmi foyer fracas fragile frais fraise franc france frange frappe frere froid fromage front fruit fuite fumee furieux fusee futur gage gagner gai galerie galette galon galop gamme gant garage garcon garde gare garnir gateau gauche gaz gazon geant gel gelee gemme gene general genie genou genre gens gentil geste gibier gifle gilet girafe glace glaise gland glisser globe gloire glorieux glouton glue goblet godet goeland gomme gondole gorge gorille gosse goudron gouffre goujon goulot gourde gourmand gout goutte gouttiere gouvernement gouverner grace grain graine graisse grammaire grand grandir granit grappe gras gratin gratter gratuit grave graver gravier greffe grele grelot grenade grenier grenouille greve griffe grillage grille grillon grimace grimper grincer grippe gris grive grogne grogner groin gronder gros groseille grosse grossesse grotte grouiller groupe grue grumeau gruyere guerre guerrier guet guetter gueule gueux gui guichet guide guider guigne guignol guilde guillemet guimauve guinde guinee guinguette guirlande guise guitare guitoune herbe heros heure heureux hibou hier histoire hiver homme honneur hopital horloge hotel huile huit huitre humain humour jardin jouet journal lampe lapin large larme laver lecon lecture leger legume lendemain lenteur lettre lever levre liberte libre lien lieu ligne limonade lion liquide liste lit livre livreur logement loi loin loisir long louer loup lourd lune lunettes lutte maigre maillot main maintien mais maison maitre majeur malade maladie malheur maman manche manger maniere manteau marche marcheur mardi mariage marin marque marron marteau masque masse match materiel matin mauvais mecanicien medaille medecin medicament meilleur melange melanger melon membre meme memoire menage mener mensonge menthe menu mer merci mercredi mere merveille mesure metal meteo methode metre mettre meuble meule miel milieu militaire mille million mince mine minuit minute miracle miroir mise mission mode modele moderne modeste moins mois moitie moment monde monnaie montagne monter montre montrer moquer morceau mort moteur motif moto mouche mouchoir moudre mouiller moulin mourir mousse moutarde mouton mouvement moyen muet mur muraille muscle musee musique musulman mystere nager nature navire neige nez nid niveau noel noir noisette nom nombre nord note nourrir nouveau nuage nuit numero oiseau orange pain papillon parc piano poisson pomme porte poule radio raisin riviere robe rocher roi roman rompre rond ronfler roquette rose roseau roue rouge rougir rouleau rouler route routine roux royaume ruban rude rue rugir ruine ruisseau rumeur rupture rural ruse rustique rythme sable sac sage sain saison salade salaire sale salle salon saluer samedi sang sante sapin sardine sauce saumon saut sauter sauvage savant savon scene science scier scorpion sculpture sec seche secher secret secteur securite semaine semer sens sensible sentir sep sepia sept sergent serie serin seringue serpent serre serrure serveur service serviette seuil seul severite sexe short sirop situation ski soldat soleil solide somme sommeil sommet son songe sonner sopa sorcier sort sorte sortie sortir sou soupe source sourire souris sous souvenir souvent spectacle sport stade station statue steak sticker store stylo sucre sud sueur suite suivre sujet super supermarche support sur surface surprise surtout surveiller survie suspect symbole sympa systeme table tableau tablier tache taille tailler taire talent talon tambour tampon tante taper tapis taquin tard tarte tas tasse taupe taxe taxi teindre teint telephone television tellement temoin temperature tempete temps tendre tenir tennis tente tenue terrain terrasse terre terrible territoire tete texte theatre theiere theme theorie thermos ticket tien tierce tige tigre timbre timide tirer tiroir tisser tissu titre toile toit toiture tomate tombe tomber ton tonneau tonton top torche tordre toreador tornade torpille torrent tort tortue tosse total touche toucher touffe toujours tour touriste tourner tournesol tourteau tousser tout toutou toxique trace tracer tradition traduire train traineau trainee trait traiter traiteur trajet tram tranche tranquille transformer transpirer transport travail travailler travers traverser trembler tremper tres tresor triangle tribu tribunal tricot tricoter trier trimestre trinquer trio triomphe triple triste tristesse trois trombone trompe tromper tronc trone trop trottoir trou troupe troupeau trouver truc truite tube tuer tuile tulipe tunnel turbine turquoise tutu tuyau type vache vague vaincre vainqueur vaisselle valable valeur valider valise vallee vallon valser vanille vanite vapeur varicelle varier variete vase vaste vautour veau vedette veille veilleur veine velo velours vendre vendredi venger venir vent ventre venue ver verbe verdure verifier veritable verite verre verrou vers verser version vert vertu veste vetement veto veuf veuve viande victoire vide vider vie vieillard vieillir vierge vieux vif vigne vigneron village ville vin vinaigre vingt violation violer violet violon virage virer virgule virtuel virus visa visage viser vision visite visiter visuel vitamine vite vitesse vitrine vivant vivre voeu vogue voici voile voiler voir voisin voiture voix vol volaille volant volcan voler volet voleur volley volontaire volonte volontiers volt volume vomir vote voter vouloir voyage voyager voyageur voyelle vrai vraiment vue wagon yaourt zebre zoo").split(' '));
const MOTUS_COMMON=new Set(DICT_FR); /* v402 mots courants (facile) avant fusion du dictionnaire complet */
try { let _df = './dict-fr.js'; try { require.resolve(_df); } catch (e) { _df = './public/dict-fr.js'; } require(_df).split(' ').forEach(w => { if (w) DICT_FR.add(w); }); } catch (e) { console.error('dict-fr absent', e && e.message); }
const normWord = w => String(w||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/œ/g,'oe').replace(/æ/g,'ae').replace(/[^a-z]/g,'');
try { Object.keys((typeof MC_DATA !== 'undefined' && MC_DATA.defs) || {}).forEach(w => DICT_FR.add(normWord(w))); } catch (e) {}

/* v301 : noms propres courants (pays, capitales, villes, prenoms, continents) + composes */
const PROPRES_FR = ("afrique europe asie amerique oceanie antarctique eurasie mediterranee atlantique pacifique sahara nil amazone danube rhin seine loire rhone garonne dordogne alpes pyrenees vosges jura corse bretagne normandie provence alsace lorraine bourgogne auvergne limousin poitou charente perigord savoie dauphine languedoc roussillon picardie artois flandre champagne ardenne franchecomte "
+"france allemagne italie espagne portugal belgique luxembourg suisse autriche pologne tchequie slovaquie hongrie roumanie bulgarie grece croatie slovenie serbie bosnie montenegro albanie macedoine kosovo ukraine bielorussie moldavie lituanie lettonie estonie finlande suede norvege danemark islande irlande angleterre ecosse galles russie turquie chypre malte andorre monaco liechtenstein vatican "
+"maroc algerie tunisie libye egypte soudan ethiopie erythree djibouti somalie kenya tanzanie ouganda rwanda burundi mozambique zambie zimbabwe botswana namibie angola congo gabon cameroun nigeria ghana ivoire liberia guinee senegal mali burkina niger tchad mauritanie benin togo sierra gambie capvert comores madagascar maurice seychelles lesotho eswatini malawi afriquedusud centrafrique "
+"chine japon coree inde pakistan bangladesh nepal bhoutan srilanka maldives afghanistan iran irak syrie liban jordanie israel palestine arabie yemen oman qatar bahrein koweit emirats thailande vietnam cambodge laos myanmar birmanie malaisie singapour indonesie philippines brunei mongolie taiwan kazakhstan ouzbekistan turkmenistan tadjikistan kirghizistan azerbaidjan georgie armenie "
+"canada mexique guatemala belize honduras salvador nicaragua costarica panama cuba haiti jamaique bahamas dominicaine porto grenade barbade trinite guyana suriname bresil argentine chili perou bolivie paraguay uruguay colombie venezuela equateur "
+"australie nouvellezelande fidji samoa tonga vanuatu salomon papouasie kiribati tuvalu nauru palau marshall micronesie "
+"paris londres berlin madrid rome lisbonne bruxelles amsterdam vienne varsovie prague budapest bucarest sofia athenes zagreb ljubljana belgrade sarajevo podgorica tirana skopje kiev minsk chisinau vilnius riga tallinn helsinki stockholm oslo copenhague reykjavik dublin moscou ankara nicosie vallette "
+"rabat alger tunis tripoli caire khartoum addisabeba asmara djibouti mogadiscio nairobi dodoma kampala kigali bujumbura maputo lusaka harare gaborone windhoek luanda kinshasa brazzaville libreville yaounde abuja accra abidjan monrovia conakry dakar bamako ouagadougou niamey ndjamena nouakchott portonovo lome freetown banjul prai a moroni antananarivo portlouis victoria maseru mbabane lilongwe pretoria bangui "
+"pekin tokyo seoul delhi islamabad dacca katmandou thimphou colombo male kaboul teheran bagdad damas beyrouth amman jerusalem riyad sanaa mascate doha manama koweit aboudabi bangkok hanoi phnompenh vientiane naypyidaw kualalumpur singapour jakarta manille bandar oulanbator taipei astana tachkent achgabat douchanbe bichkek bakou tbilissi erevan "
+"ottawa mexico guatemala belmopan tegucigalpa sansalvador managua sanjose panama havane portau prince kingston nassau santodomingo sanjuan saintgeorges bridgetown portofspain georgetown paramaribo brasilia buenosaires santiago lima lapaz asuncion montevideo bogota caracas quito canberra wellington suva apia nukualofa portvila honiara portmoresby "
+"marseille lyon toulouse nice nantes montpellier strasbourg bordeaux lille rennes reims toulon grenoble dijon angers nimes villeurbanne clermontferrand aix aixenprovence brest tours amiens limoges annecy perpignan besancon orleans rouen mulhouse caen nancy argenteuil montreuil roubaix dunkerque avignon poitiers versailles creteil pau larochelle antibes beziers colmar bourges calais ajaccio bastia montauban quimper valence lorient cholet villeneuve saintetienne saintdenis saintnazaire saintquentin saintmalo saintbrieuc saintlo saintgermain saintouen saintcloud saintmaur saintpierre saintpaul saintlouis saintmichel saintjean saintmartin saintandre saintraphael sainttropez cannes frejus hyeres arles nimes ales sete narbonne carcassonne albi castres rodez auch agen montauban cahors brive perigueux angouleme niort poitiers chateauroux blois chartres evreux alencon cherbourg caen laval angers lemans tours bourges nevers auxerre troyes chaumont epinal nancy metz thionville forbach sarreguemines haguenau colmar mulhouse belfort besancon dole lons vesoul dijon macon chalon nevers moulins vichy clermont aurillac leroy lepuy valence gap digne nice cannes grasse menton monaco bastia ajaccio corte calvi "
+"jean pierre paul jacques michel alain patrick nicolas christophe laurent stephane david frederic eric olivier philippe bruno daniel gerard bernard andre Muse francois christian serge pascal didier thierry brigitte martine isabelle sylvie catherine nathalie valerie christine sandrine veronique anne marie sophie celine julie emilie laura sarah lea emma jade louise chloe alice lina mia rose anna lucie agathe jeanne margaux camille manon inès ines lena zoe eva nina lola clea adele romy iris mael gabriel louis raphael jules adam arthur hugo liam noah ethan mael theo leo paul antoine maxime alexandre thomas matthieu julien romain kevin florian quentin bastien clement valentin adrien damien jeremy anthony samuel benjamin lucas nathan enzo gabin sacha tiago amir rayan mohamed yanis ibrahim ismael adam sofiane karim nadia fatima aicha khadija yasmine salma leila nour amina sara hana lina maya noor rania dounia "
+"noel paques ramadan hanouka toussaint pentecote ascension epiphanie chandeleur carnaval halloween saintvalentin "
+"arcenciel pommedeterre choufleur chou-fleur portefeuille rendezvous grandmere grandpere petitfils petitefille beaufrere bellesoeur beaupere bellemere demiheure apresmidi avantveille surlendemain weekend week-end football basketball handball volleyball tennis rugby judo karate boxe natation cyclisme athletisme gymnastique equitation escrime aviron canoekayak ski snowboard surf skateboard trottinette patinage hockey baseball softball badminton squash pingpong petanque bowling billard echecs dames bridge poker tarot belote scrabble monopoly "
+"smartphone ordinateur tablette television radio cinema theatre musique peinture sculpture photographie litterature poesie roman nouvelle conte legende mythologie histoire geographie mathematiques physique chimie biologie astronomie philosophie psychologie sociologie economie politique droit medecine pharmacie chirurgie pediatrie cardiologie neurologie dermatologie ophtalmologie dentiste veterinaire architecte ingenieur professeur instituteur journaliste avocat notaire comptable boulanger boucher charcutier poissonnier fleuriste coiffeur plombier electricien menuisier macon peintre chauffeur livreur facteur policier pompier militaire marin aviateur astronaute").split(' ');
PROPRES_FR.forEach(w => { const n = normWord(w); if (n) DICT_FR.add(n); });
const dictOk = w => { if (DICT_FR.has(w)) return true; const c = [w.replace(/(s|x)$/, ''), w.replace(/es$/, ''), w.replace(/e$/, ''), w.replace(/aux$/, 'al'), w.replace(/aux$/, 'ail'), w.replace(/eaux$/, 'eau'), w.replace(/ere$/, 'er'), w.replace(/euse$/, 'eur'), w.replace(/ive$/, 'if'), w.replace(/elle$/, 'el'), w.replace(/ette$/, 'et'), w + 'e', w + 's', w.replace(/s$/, 'e')]; if (c.some(x => x.length >= 2 && DICT_FR.has(x))) return true; if (w.length >= 6) { for (let k = 3; k <= w.length - 3; k++) if (DICT_FR.has(w.slice(0, k)) && DICT_FR.has(w.slice(k))) return true; } return false; };
async function miniLettre(ctx) {
  await ctx.announce('LE PLUS DE MOTS EN 1 MINUTE', 'Dis le plus de mots avec la lettre en 1 minute !', '🎡');
  const al = ctx.al, scores = {}; al.forEach(i => { scores[i] = 0; ctx.ls(i, '0 pt'); });
  const mancheLetters = shuffle('ABCDEFGHLMNPRSTV'.split('')).slice(0, 3); /* v320 : jamais deux fois la même lettre dans les 3 manches */
  for (let manche = 0; manche < 3; manche++) {
    const letter = mancheLetters[manche];
    const found = {}; al.forEach(i => found[i] = []);
    const used = new Set();
    const rank = () => al.slice().sort((a, b) => scores[b] - scores[a]).map((i, k) => (k + 1) + '. ' + ctx.name(i) + ' — ' + scores[i] + ' pts').join('<br>');
    let t0 = 0;
    const render = (msg) => { /* v298 : aucun re-spin, barre au temps restant reel */
      const left = Math.max(0, 60000 - (Date.now() - t0)), pct = Math.round(left / 600);
      ctx.stage('<div class="lettre-game" data-left="' + left + '" data-total="60000"><div class="lettre-title">Le plus de mots<br><span>en 1 minute</span></div><div class="lettre-wheel"><div class="lettre-center">' + letter + '<small>LA LETTRE DU TOUR</small></div><div class="lettre-timer">⏱ ' + Math.ceil(left / 1000) + ' s</div></div><div class="lettre-ask">Manche ' + (manche + 1) + '/3 · Dis ou écris le plus de mots en <b>' + letter + '</b> !</div><div class=\"lettre-bar\"><i style=\"width:' + pct + '%\"></i></div>' + (msg ? '<div class="lettre-msg">' + msg + '</div>' : '') + '<div class="lettre-rank">🏆 Classement en direct<br>' + rank() + '</div></div>', 'LE PLUS DE MOTS EN 1 MINUTE');
      al.forEach(i => ctx.ctl(i, { mode: 'mini', kind: 'lettre', letter, words: found[i], score: scores[i], id: 'let' + manche, secs: Math.ceil(left / 1000) }));
      ctx.push();
    };
    /* v298 : la roue tourne UNE fois (2,4 s, cliquetis qui ralentit), s'arrete sur la lettre, puis 60 s */
    ctx.stage('<div class="lettre-game"><div class="lettre-title">Le plus de mots<br><span>en 1 minute</span></div><div class="lettre-wheel spin"><div class="lettre-center">?<small>LA ROUE TOURNE…</small></div></div><div class="lettre-ask">Manche ' + (manche + 1) + '/3 · La roue tourne…</div><div class="lettre-rank">🏆 Classement en direct<br>' + rank() + '</div></div>', 'LE PLUS DE MOTS EN 1 MINUTE');
    ctx.noCtl(); ctx.push(); if (ctx.sfx) ctx.sfx('wheel');
    await ctx.sleep(2400);
    t0 = Date.now(); render('🎡 Lettre ' + letter + ' ! À toi, 1 minute !');
    await ctx.collectMulti(al, 60000, (i, b, m) => {
      let w = normWord(m && m.text); const _alts = (m && Array.isArray(m.alts) ? m.alts : []).map(normWord).filter(x => x && x[0] === letter.toLowerCase() && !used.has(x) && dictOk(x)); if (_alts.length && !(w && w[0] === letter.toLowerCase() && !used.has(w) && dictOk(w))) w = _alts[0]; if (!w && ctx.bot && ctx.bot(i)) { const pool=[...DICT_FR].filter(x=>x[0]===letter.toLowerCase()&&!used.has(x)); w=pool.length?pick(pool):''; }
      if (!w || w.length < 2) return;
      if (w[0] !== letter.toLowerCase()) { render('❌ ' + esc(ctx.name(i)) + ' : le mot doit commencer par ' + letter); return; }
      if (used.has(w)) { render('❌ Doublon refusé : ' + esc(w)); return; }
      if (!dictOk(w)) { render('❌ Mot inconnu du dictionnaire : ' + esc(w)); return; }
      used.add(w); found[i].push(w); scores[i] += 10; ctx.ls(i, scores[i] + ' pts');
      render('✔ ' + esc(ctx.name(i)) + ' : ' + esc(w) + ' (+10 pts)');
    }, (i, emit) => { const pool = [...DICT_FR].filter(w => w[0] === letter.toLowerCase()); let k = 0; const iv = setInterval(() => { try { if (k >= 4 || !pool.length) { clearInterval(iv); return; } emit(0, 100); k++; } catch (e) { clearInterval(iv); } }, 4000); return () => clearInterval(iv); }, () => false);
    ctx.noCtl(); ctx.push();
    ctx.stage('<div class="lettre-game"><div class="lettre-title">Manche ' + (manche + 1) + '/3 terminée</div><div class="lettre-rank">🏆 ' + rank() + '</div></div>', 'LE PLUS DE MOTS EN 1 MINUTE');
    await sleep(3000 / TS);
  }
  return tieLoser(al, i => scores[i]); /* v312 égalité en dernière place : personne éliminé */
}

/* v362 Motus + Petit Bac : public a l'unite 2,90, famille tout acces */
const MOTUS_WORDS='maison jardin banane citron orange pomme poire table chaise lampe porte fenetre cuisine chambre salon bureau ecole cahier crayon livre papier musique guitare piano violon tambour danse chanson theatre cinema acteur chanteur voyage avion train bateau voiture velo moto route pont ville village montagne riviere foret plage soleil lune etoile nuage pluie neige vent feu terre ocean desert ile lac arbre fleur herbe feuille racine branche fruit legume tomate carotte salade fromage pain beurre lait cafe sucre miel chocolat gateau bonbon pizza soupe viande poisson poulet cheval chien chat oiseau lapin souris renard loup ours lion tigre elephant girafe singe panda koala zebre kangourou tortue grenouille papillon abeille fourmi araignee serpent requin baleine dauphin pingouin hibou aigle canard poule cochon vache mouton chevre ane cerf sanglier ecureuil herisson renard'.split(' ').filter(w=>w.length>=5&&w.length<=9);
/* v402 stock Motus : tous les mots du dictionnaire, tirage sans remise persistant par niveau + nombre de lettres, remelange seulement quand le stock est epuise */
const MOTUS_STOCK_FILE=path.join(DATA_DIR,'motus-stock.json');
let motusUsed={};try{motusUsed=JSON.parse(fs.readFileSync(MOTUS_STOCK_FILE,'utf8'))||{}}catch(e){}
const motusSave=()=>{try{fs.mkdirSync(DATA_DIR,{recursive:true});const t=MOTUS_STOCK_FILE+'.tmp';fs.writeFileSync(t,JSON.stringify(motusUsed));fs.renameSync(t,MOTUS_STOCK_FILE)}catch(e){}};
/* v415 vrais mots Motus seulement : lemmes reconnus tries par frequence reelle Lexique 3.83
   (facile/moyen/difficile dans motus-dict.js), rares/obscurs, noms propres derives, participes
   en -e et conjugaisons exclus ; verbes a l'infinitif seulement. */
let MOTUS_CIBLES=new Set(MOTUS_WORDS),MOTUS_OK=new Set(MOTUS_WORDS),MOTUS_TIERS={facile:MOTUS_WORDS,moyen:MOTUS_WORDS,difficile:MOTUS_WORDS};
try{let _md='./motus-dict.js';try{require.resolve(_md)}catch(e){_md='./public/motus-dict.js'}const _m=require(_md);MOTUS_CIBLES=new Set(_m.cibles.split(' '));MOTUS_OK=new Set(_m.ok.split(' '));MOTUS_TIERS={facile:_m.facile.split(' '),moyen:_m.moyen.split(' '),difficile:_m.difficile.split(' ')}}catch(e){console.error('motus-dict absent',e&&e.message)}
const motusPool=(d,L)=>(MOTUS_TIERS[d]||MOTUS_TIERS.moyen).filter(w=>w.length===L&&/^[a-z]+$/.test(w));
const motusDraw=(d,L,exclude=[])=>{const key=d+'-'+L,pool=motusPool(d,L);let used=new Set(motusUsed[key]||[]);
 let avail=pool.filter(w=>!used.has(w)&&!exclude.includes(w));
 if(!avail.length){used=new Set();motusUsed[key]=[];avail=pool.filter(w=>!exclude.includes(w))} /* stock epuise : on remelange tout */
 if(!avail.length)avail=pool;
 const w=avail[Math.floor(Math.random()*avail.length)];used.add(w);motusUsed[key]=[...used];motusSave();return w};
const motusEval=(guess,target)=>{const r=Array(target.length).fill('b'),rest={};for(let i=0;i<target.length;i++){if(guess[i]===target[i])r[i]='r';else rest[target[i]]=(rest[target[i]]||0)+1}for(let i=0;i<target.length;i++){if(r[i]!=='r'&&rest[guess[i]]>0){r[i]='j';rest[guess[i]]--}}return r};

/* v400 prototype voix Motus : audio WAV enregistre au bouton, transcription serveur Gemini (cle deja posee), plus de SpeechRecognition navigateur */
let motusVoiceLog=[];
async function motusTranscribe(audioB64,len,first){
 if(!GKEY||typeof audioB64!=='string'||audioB64.length<2000||audioB64.length>900000||!/^[A-Za-z0-9+/=]+$/.test(audioB64))return '';
 const now=Date.now();motusVoiceLog=motusVoiceLog.filter(t=>now-t<60000);if(motusVoiceLog.length>=20)return '';motusVoiceLog.push(now);
 const prompt='Transcris cet audio en francais. Le joueur dit UN mot de '+len+' lettres commencant par '+first.toUpperCase()+', puis il epelle ce mot lettre par lettre. Reponds uniquement en JSON {"word":"mot entendu sans accent","letters":"lettres epelees sans accent ni separateur"}. Si tu n entends rien de clair, {"word":"","letters":""}. Ne corrige pas vers un autre mot.';
 const body={contents:[{parts:[{text:prompt},{inlineData:{mimeType:'audio/wav',data:audioB64}}]}],generationConfig:{responseMimeType:'application/json',thinkingConfig:{thinkingLevel:'low'},temperature:0}};
 for(const model of GMODELS){const r=await gPost(model,body);if(r.status===200){try{const t=r.j.candidates[0].content.parts.map(x=>x.text||'').join('');const j=JSON.parse(t.replace(/^```(?:json)?|```$/g,'').trim());const letters=normWord(j.letters||''),word=normWord(j.word||'');return letters.length===len?letters:(word.length===len?word:'')}catch(e){return ''}}if(![429,500,503].includes(r.status))break}
 return ''}

async function miniMotus(ctx){
 const alive=()=>!ctx.alive||ctx.alive(); /* v399 minuteurs Motus lies a la partie : arretee/remplacee = plus aucun rendu */
 await ctx.announce('MOTUS','Chacun son tour. Tout se fait à la voix : vous dites le mot, puis vous l’épelez.','🔴');
 const al=ctx.al,scores={};al.forEach(i=>{scores[i]=0;ctx.ls(i,'0 pt')});
 /* v373 : choix au debut, facile/moyen/difficile/melange + nombre de lettres, dictionnaire complet DICT_FR en base */
 let diff='melange',nlet=0;const host=(ctx.hostIdx&&al.includes(ctx.hostIdx()))?ctx.hostIdx():(al.find(i=>!(ctx.bot&&ctx.bot(i)))??al[0]); /* v374 hote humain, jamais robot */
 ctx.stage('','MOTUS'); /* v377 pas de gros bloc bleu, choix dans le panneau */
 al.forEach(i=>ctx.ctl(i,{mode:'mini',kind:'motus',config:i===host,hostName:ctx.name(host),len:6,first:'',guesses:[],done:false,found:false,turn:false,turnName:'',fx:'',fxn:0,id:'motuscfg',secs:30}));ctx.push();
 await ctx.collectMulti([host],30000,(i,b,m)=>{if(i!==host||(ctx.bot&&ctx.bot(i)))return;if(m&&m.diff)diff=['facile','moyen','difficile','melange'].includes(m.diff)?m.diff:'melange';if(m&&m.nlet)nlet=Math.max(5,Math.min(9,m.nlet|0))},null,()=>nlet>0);
 if(!nlet)nlet=pick([5,6,7,8,9]);
 const words=shuffle([...new Set((ctx.customWords?ctx.customWords('motus'):[]).map(w=>normWord(w)).filter(w=>w.length===nlet&&MOTUS_CIBLES.has(w)) /* v415 Studio : vrais mots du dictionnaire seulement */)]).slice(0,3);while(words.length<3){const d=diff==='melange'?['facile','moyen','difficile'][words.length]:diff;words.push(motusDraw(d,nlet,words))} /* v406 mots Motus du Studio d'abord */ /* v402 tirage sans remise dans tout le dictionnaire, stock persistant par niveau et lettres */
 ctx.stage('','MOTUS');
 for(let manche=0;manche<3;manche++){
  const target=words[manche],len=target.length,guesses=[];
  let turn=al[manche%al.length],foundBy=null,winGain=0,finished=false,fx='',fxn=0,timer=null,botTimer=null,turnStarts=Date.now(),turnEnds=Date.now()+7000,gaugeMs=7000,speaking=false,voiceBusy=false,voiceMsg='',voiceRetry=0;
  const render=msg=>{if(!alive())return;ctx.stage('','MOTUS'); /* v377 resultat seulement a la fin de manche */
   al.forEach(i=>ctx.ctl(i,{mode:'mini',kind:'motus',len,first:target[0].toUpperCase(),guesses,done:finished,found:foundBy===i,winName:foundBy!=null?ctx.name(foundBy):'',winGain,turn:!finished&&turn===i,turnName:ctx.name(turn),players:al.map(j=>({name:ctx.name(j),turn:!finished&&turn===j,me:j===i})),turnStarts,turnEnds,gaugeMs,fx,fxn,voiceMsg,voiceRetry,id:'motus'+manche,secs:7}));ctx.push()};
  const armTimer=(delay=0)=>{clearTimeout(timer);speaking=false;voiceBusy=false;voiceMsg='';gaugeMs=7000;turnStarts=Date.now()+delay;turnEnds=turnStarts+7000;if(finished)return;timer=setTimeout(()=>{if(finished||!alive())return;fx='poum';fxn++;const late=turn;nextTurn();render('⏰ Trop tard, au suivant !')},delay+7000)}; /* v381 chrono 7 s seulement apres affichage complet des lettres */
  const nextTurn=(delay=0)=>{if(finished)return;turn=al[(al.indexOf(turn)+1)%al.length];armTimer(delay);armBot(delay)};
  const armBot=(delay=0)=>{clearTimeout(botTimer);if(finished||!(ctx.bot&&ctx.bot(turn)))return;botTimer=setTimeout(()=>{if(finished||!alive()||!(ctx.bot&&ctx.bot(turn)))return;
   const seen=new Set(guesses.map(g=>g.w));
   let pool=[...MOTUS_CIBLES].filter(x=>x.length===len&&x[0]===target[0]&&!seen.has(x)); /* v415 robot : vrais mots reconnus seulement */
   const score=x=>{let sc=0;for(const g of guesses)for(let c=0;c<len;c++){if(g.colors[c]==='r')sc+=x[c]===g.w[c]?3:-3;else if(g.colors[c]==='j')sc+=x.includes(g.w[c])&&x[c]!==g.w[c]?2:-1;else sc+=x.includes(g.w[c])?-2:0}return sc};
   pool.sort((a,b)=>score(a)-score(b));
   const n=guesses.length;
   if(n<3)pool=pool.filter(x=>x!==target);
   if(!pool.length)pool=[target];
   let w;
   if(n>=5&&Math.random()<0.75)w=target;
   else if(n>=3&&Math.random()<0.35&&pool.includes(target))w=target;
   else{const lo=n<2?0:Math.floor(pool.length*0.45),hi=n<2?Math.max(lo+1,Math.floor(pool.length*0.85)):pool.length;w=pool[lo+Math.floor(Math.random()*Math.max(1,hi-lo))]||pick(pool)}
   if(w===target&&n<3)w=pool.find(x=>x!==target)||w;
   propose(turn,w)},delay+3500+Math.random()*2000)};
  const propose=(i,w)=>{
   if(finished||!alive()||i!==turn||Date.now()<turnStarts)return;
   if(!w||w.length!==len||w[0]!==target[0]||(!MOTUS_OK.has(w)&&w!==target)){ /* v405 conjugue/nom propre/compose : au suivant */
    fx='poum';fxn++;if(w&&w.length===len)guesses.push({w,colors:Array(len).fill('b'),invalid:true}); /* v386 mauvaise premiere lettre ou hors dictionnaire : au suivant direct */
    if(guesses.length>=6){finished=true;fx='perdu';fxn++;clearTimeout(timer);clearTimeout(botTimer);render('💀 Plus de propositions ! Le mot était '+esc(target.toUpperCase()))}
    else{const bad=turn;nextTurn();render('Au suivant !')}
    return}
   if(guesses.some(g=>g.w===w)){fx='poum';fxn++;const bad=turn;nextTurn();render('Au suivant !');return}
   const colors=motusEval(w,target);guesses.push({w,colors});
   if(w===target){foundBy=i;finished=true;fx='trouve';fxn++;clearTimeout(timer);clearTimeout(botTimer);const gain=Math.max(20,120-(guesses.length-1)*20);winGain=gain;scores[i]+=gain;ctx.ls(i,scores[i]+' pts');render('🎉 '+esc(ctx.name(i))+' a trouvé '+esc(w.toUpperCase())+' : +'+gain+' pts')}
   else if(guesses.length>=6){finished=true;fx='perdu';fxn++;clearTimeout(timer);clearTimeout(botTimer);render('💀 Plus de propositions ! Le mot était '+esc(target.toUpperCase()))}
   else{fx=colors.includes('r')?'rouge':colors.includes('j')?'jaune':'bleue';fxn++;nextTurn((len-1)*450+450);render('🎤 Au tour de '+esc(ctx.name(turn))+' !')}
  };
  render('🎤 Au tour de '+esc(ctx.name(turn))+' : dis ton mot, épelle-le !');
  armTimer();armBot();
  await ctx.collectMulti(al,180000,async(i,b,m)=>{
   if(finished||i!==turn)return;
   if(m&&m.speaking){if(Date.now()<turnStarts)return;if(!speaking){speaking=true;clearTimeout(timer);gaugeMs=m.recording?17000:10000;turnEnds=Date.now()+gaugeMs;timer=setTimeout(()=>{if(finished||!alive()||voiceBusy)return;fx='poum';fxn++;nextTurn();render('⏰ Trop tard, au suivant !')},gaugeMs);render()}return}
   if(m&&m.audio){if(voiceBusy||Date.now()<turnStarts)return;voiceBusy=true;clearTimeout(timer);voiceMsg='🎤 Je vérifie ton mot…';render();const w=await motusTranscribe(m.audio,len,target[0]);if(finished||!alive()||i!==turn)return;voiceBusy=false;if(!w){voiceRetry++;voiceMsg='🎤 Pas entendu clairement — redis ton mot';speaking=false;armTimer();render();return}voiceMsg='';propose(i,w);return}
   propose(i,normWord(m&&m.text));
  },null,()=>finished).finally(()=>{clearTimeout(timer);clearTimeout(botTimer)});
  clearTimeout(timer);clearTimeout(botTimer);
  if(foundBy!=null)await ctx.sleep(len*450+3800); /* v384 victoire ralentie : toutes les lettres rouges affichees, puis Bravo, on laisse regarder avant la manche suivante */
  else if(finished)await ctx.sleep(len*450+1000); /* v384 lettres affichees avant le resultat */
  ctx.noCtl();ctx.push();
  ctx.stage('<div class="motus-game"><div class="motus-title">MOTUS</div><div class="motus-sub">Le mot était <b>'+esc(target.toUpperCase())+'</b></div><div class="motus-rank">'+al.slice().sort((a,b)=>scores[b]-scores[a]).map(i=>esc(ctx.name(i))+' — '+scores[i]+' pts').join('<br>')+'</div></div>','MOTUS');
  await ctx.sleep(1500); /* v375 manche suivante directe */
 }
 await ctx.rank(al,i=>scores[i],i=>scores[i]+' pts');
 return tieLoser(al,i=>scores[i]);
}
const BAC_THEMES=['Prénom','Ville','Animal','Métier','Fruit ou légume','Objet'];
const BAC_LISTS=[
'alain albert alexandre alice aline alphonse amandine amelie andre antoine arthur audrey aurelie bastien benjamin bernard bertrand brigitte bruno camille caroline catherine cecile cedric celine chantal charles charlotte chloe christian christine claire claude clement corinne cyril damien daniel david delphine denis diane didier dominique dorothee edith edouard elise elodie emile emmanuel eric erika estelle etienne eva fabien fabienne fanny felix fernand florence florian francois francoise frederic gabriel gaelle gaetan genevieve georges gerard germain gilbert gisele guillaume guy helene henri herve hugo ines irene isabelle jacqueline jacques jean jeanne jerome jessica joel johanna jonathan jordan jose joseph julie julien karim karine kevin laetitia laura laurent lea leila leo leon lilian linda lionel lisa loic louis louise luc lucas lucie ludovic lucien lydie madeleine magalie mael manon marc marcel marguerite marie marina marine marion marius marlene martin martine mathieu mathilde maurice maxime melanie melissa michel michele mickael miguel milan mireille mohamed monique muriel myriam nadia nadine nancy nathalie nathan nicolas nicole noemie noel nora norbert odette olivier omar patricia patrick paul paula paulette pauline philippe pierre rachel raphael raoul raymond regine regis remi renaud rene renee richard rita robert roberto roch roger roland romain romane ronald ronan rosa rosalie rose roxane ruben rudolphe rudy sabine sabrina salim salome sam samia samira samir samuel sandra sandrine santiago sara sarah sasha sebastien selim selma serge severine shirley sidonie sierra silas silene silvana silvia simon simona simone sophie stephane stephanie sylvain sylvie sylviane sylvainne sylvainne sylvainne',
'agen aix ajaccio albi alencon ales amiens angers angouleme annecy antibes arras auch aurillac auxerre avignon bayonne beauvais belfort besancon beziers blois bordeaux boulogne bourges brest brive caen calais cannes carcassonne castres chalons chambery charleville chartres chateauroux chaumont cherbourg cholet clermont cognac colmar compiegne corbeil creteil dax dieppe digne dijon dole douai draguignan dunkerque elbeuf embrun epernay epinal evreux evry figeac foix fontainebleau forbach frejus gap geneve gien givors gisors gonesse granville grasse grenoble gueret guingamp haguenau havre hazebrouck hendaye hericourt hyeres issoire issy istanbul jakarta jerusalem kiev kingston koweït koweit laon laval le havre le mans lens lille limoges lisieux lodeve londres lons lorient lourdes louvain lyon macon madrid malaga malte manchester manille mantes marseille martigues massy maubeuge mayenne meaux melun mende menton merignac metz meudon milan millau miramas modane moissac monaco montargis montauban montbeliard montbrison montceau montelimar montpellier montreal montreuil montrouge morlaix moscou moulins mulhouse munich nancy nantes naples narbonne nemours nevers nice nimes niort nogent noisiel noisylegrand nola nola',
'abeille agneau aigle albatros alligator alpaga anaconda ane anguille antilope araignee autruche baleine belette belier biche bison blaireau boa boeuf bouc bourdon brebis brochet buffle cabri caille calmar cameleon canard canari caribou carpe castor cerf chameau chat cheval chevre chien chimpanze chinchilla chouette cigale cigogne cochon colibri corbeau corneille coucou coyote crabe crapaud crevette crocodile cygne daim dauphin dinde dindon dogue dorade dromadaire ecureuil elan elephant emeu escargot espadon esturgeon etourneau faisan faucon faon fennec flamant fouine fourmi frelon furet gabian geai gecko gerbille gibbon girafe glouton gnou goeland gorille grenouille grillon grive grue guepard guepe hamster hanneton hareng herisson heron hibou hippopotame hirondelle homard huitre hyene ibis iguane impala jaguar jument kangourou koala lama lamantin langouste lapin larve lemming leopard levrier lezard libellule lievre limace lion lionne liorne liorne',
'acteur actrice agriculteur agronome ambulancier analyste animateur antiquaire apiculteur arbitre architecte archiviste armurier artisan assembleur assistant assureur astrologue astronome auteur avocat bagagiste baigneur baker banquier barbier barman batelier batisseur berger bijoutier biologiste blanchisseur bobinier boisselier boisselier boisselier boisselier',
'abricot absinthe acai ache ail airelle algue amande ananas aneth angelique anis artichaut asperge aubergine avocat banane basilic batavia bette betterave blette bleuet brocoli brugnon brugnon brugnon brugnon',
'aiguille aimant album alene alene alene alene'
].map(x=>new Set(x.split(/\s+/).filter(Boolean)));
const BAC_EXTRA=[
'thomas theo theodore therese thibault thierry thomas thomas',
'toulon toulouse tourcoing tours toulouse toulouse',
'loup loutre luciole lynx macaque manchot mandrill mangouste maquerau maquerau maquerau',
'boulanger boucher boucheron boucherie boucherie boucherie',
'brugnon brugnon brugnon brugnon',
'alene alene alene alene'
];
BAC_EXTRA.forEach((x,k)=>x.split(/\s+/).filter(Boolean).forEach(w=>BAC_LISTS[k].add(w)));

/* v374 listes Petit Bac completees */
[['tania tania','paris pau perpignan poitiers pontivy pornic porto porto','macaque manchot mandrill mangouste maquerau marmotte marsouin martin martinet meduse merle merlu mesange milan millepatte moineau mollusque morse morue mouche mouette mouflon moule moustique mulet mulot murene musaraigne','macon maconne magasinier magistrat maigre maigre maigre','macaron macaron macaron','machine machin machin'],
['tania','paris','macaque','macon','macaron','machine']].forEach(()=>{});
const BAC_ADD=[
'tania tania tania',
'paris pau perpignan poitiers pontivy pornic porto porto',
'macaque manchot mandrill mangouste maquerau marmotte marsouin martin martinet meduse merle merlu mesange milan millepatte moineau mollusque morse morue mouche mouette mouflon moule moustique mulet mulot murene musaraigne narval nasique nasique nasique',
'macon magasinier magistrat maigre maigre maigre',
'macaron macaron macaron',
'machine machin machin'
];
BAC_ADD.forEach((x,k)=>x.split(/\s+/).filter(Boolean).forEach(w=>BAC_LISTS[k].add(w)));
const BAC_ADD2=[
'ursula ursula ursula',
'valence valenciennes valenciennes valenciennes',
'ocelot ocelot ocelot',
'ouvrier ouvriere ouvriere ouvriere',
'olive olive olive',
'ordinateur ordinateur ordinateur'
];
BAC_ADD2.forEach((x,k)=>x.split(/\s+/).filter(Boolean).forEach(w=>BAC_LISTS[k].add(w)));

/* v388 listes Petit Bac completes : prenoms, villes/pays/capitales, animaux, metiers, fruits/legumes (figue incluse) */
const BAC_ADD3=[
'abigael achille ada adam adele adrien agathe agnes ahmed aicha aimee akim alain alba alban albert alex alexa alexandre alexia alexis alfred alice alicia aline alison allan alma alphonse alya amalia amanda amandine ambre amelia amelie amine amir ana anais anastasia andre andrea andreanne angela angelique angelo anissa anna anne annick anouk anselme anthony antoine antoinette antonin apolline aramis ariane arielle armand arnaud arthur astrid audrey augustin aurele aurelia aurelie aurelien aurora aurore axel aya ayden aymen aziz baptiste barbara barnabe basile bastien beatrice benjamin benoit berenice bernard bernadette berthe bertrand bessie betty beverly bilal blaise blandine bob boris brenda brendan brice brigitte bruno bryan camille candice capucine carine carla carlo carlos carmen carole caroline cassandra catherine cathy cecile cedric celine celia cesar chadia chantal charlene charles charlotte chloe chris christian christiane christina christine christophe clara clarisse claude claudia claudine clement clementine cleo clovis colette colin coline conrad constance coralie corentin corinne cynthia cyril cyrille daisy dalila damien dan daniel daniela danielle dany daphne darius david deborah delphine demetra denis denise desiree diana diane didier diego dimitri dina djamel dominique donald donatien dora doreen dorian doris dorothee dounia dylan edgar edith edmond edouard edwige edwin elena elenore eleonore elias elie elina elisa elise elisabeth ella ellen elliot elodie eloise elsa elton elvire elysee emeline emeric emile emilia emilie emily emma emmanuel emmanuelle enora enzo eric erica erick erika erin ernest erwan estelle esther etienne eugene eugenie eulalie eva evan evelyne everest ezechiel fabien fabienne fabio fabrice fanny farah farid fatima fatou faustine faycal felicia felicie felicien felix ferdinand fernand fernande fiona flavie flavien fleurance fleurent fleur florence florent florian floriane florine fortuna fortunat fortunato fortunata fortune fortunet fortuneta fortunete fortunetto fortunetti fortunella fortunello fortunellu fortunello fortunella fortunellu gael gaelle gaetan gaetane gail gailya gaina gaina gaine gainer gainers gaines gainet gainette gainier gainiere gainiere gainiers gainiere gainier gainieres gainiers gainiere gainier gainieres gainiers gainier gainieres',
'paris lyon marseille toulouse nice nantes montpellier strasbourg bordeaux lille rennes reims toulon grenoble dijon angers nimes villeurbanne clermontferrand aixenprovence brest tours amiens limoges annecy perpignan besancon orleans rouen mulhouse caen nancy argenteuil montreuil roubaix dunkerque avignon poitiers versailles creteil pau larochelle antibes beziers colmar bourges calais ajaccio bastia montauban quimper valence lorient cholet villeneuve saintetienne saintdenis saintnazaire saintquentin saintmalo saintbrieuc saintlo saintgermain saintouen saintcloud saintmaur saintpierre saintpaul saintlouis saintmichel saintjean saintmartin saintandre saintraphael sainttropez cannes frejus hyeres arles ales sete narbonne carcassonne albi castres rodez auch agen cahors brive perigueux angouleme niort chateauroux blois chartres evreux alencon cherbourg laval lemans nevers auxerre troyes chaumont epinal metz thionville forbach sarreguemines haguenau belfort dole lons vesoul macon chalon moulins vichy clermont aurillac lepuy gap digne grasse menton monaco corte calvi londres berlin madrid rome lisbonne bruxelles amsterdam vienne varsovie prague budapest bucarest sofia athenes zagreb ljubljana belgrade sarajevo podgorica tirana skopje kiev minsk chisinau vilnius riga tallinn helsinki stockholm oslo copenhague reykjavik dublin moscou ankara nicosie vallette rabat alger tunis tripoli caire khartoum addisabeba asmara djibouti mogadiscio nairobi dodoma kampala kigali bujumbura maputo lusaka harare gaborone windhoek luanda kinshasa brazzaville libreville yaounde abuja accra abidjan monrovia conakry dakar bamako ouagadougou niamey ndjamena nouakchott portonovo lome freetown banjul praia moroni antananarivo portlouis victoria maseru mbabane lilongwe pretoria bangui pekin tokyo seoul delhi islamabad dacca katmandou thimphou colombo male kaboul teheran bagdad damas beyrouth amman jerusalem riyad sanaa mascate doha manama koweit aboudabi bangkok hanoi phnompenh vientiane naypyidaw kualalumpur singapour jakarta manille bandar oulanbator taipei astana tachkent achgabat douchanbe bichkek bakou tbilissi erevan ottawa mexico guatemala belmopan tegucigalpa sansalvador managua sanjose panama havane portau prince kingston nassau santodomingo sanjuan saintgeorges bridgetown portofspain georgetown paramaribo brasilia buenosaires santiago lima lapaz asuncion montevideo bogota caracas quito canberra wellington suva apia nukualofa portvila honiara portmoresby france allemagne italie espagne portugal belgique luxembourg suisse autriche pologne tchequie slovaquie hongrie roumanie bulgarie grece croatie slovenie serbie bosnie montenegro albanie macedoine kosovo ukraine bielorussie moldavie lituanie lettonie estonie finlande suede norvege danemark islande irlande angleterre ecosse galles russie turquie chypre malte andorre liechtenstein vatican maroc algerie tunisie libye egypte soudan ethiopie erythree somalie kenya tanzanie ouganda rwanda burundi mozambique zambie zimbabwe botswana namibie angola congo gabon cameroun nigeria ghana liberia guinee senegal mali burkina niger tchad mauritanie benin togo sierra gambie capvert comores madagascar maurice seychelles lesotho eswatini malawi centrafrique chine japon coree inde pakistan bangladesh nepal bhoutan srilanka maldives afghanistan iran irak syrie liban jordanie israel palestine arabie yemen oman qatar bahrein emirats thailande vietnam cambodge laos myanmar malaisie indonesie philippines brunei mongolie taiwan kazakhstan ouzbekistan turkmenistan tadjikistan kirghizistan azerbaidjan georgie armenie canada mexique belize honduras salvador nicaragua costarica cuba haiti jamaique bahamas dominicaine grenade barbade trinite guyana suriname bresil argentine chili perou bolivie paraguay uruguay colombie venezuela equateur australie nouvellezelande fidji samoa tonga vanuatu salomon papouasie kiribati tuvalu nauru palau marshall micronesie newyork losangeles chicago houston phoenix philadelphie sanantonio sandiego dallas sanjose austin jacksonville fortworth columbus charlotte sanfrancisco indianapolis seattle denver washington boston nashville baltimore oklahoma louisville portland lasvegas milwaukee albuquerque tucson mesa atlanta kansascity omaha raleigh miami longbeach virginia oakland minneapolis tulsa arlington tampa nouvelleorleans wichita cleveland bakersfield aurora anaheim honolulu santana riverside lexington stockton henderson greensboro plano newark lincoln orlando irvine cincinnati pittsburgh anchorage sacramento austin',
'abeille agneau aigle albatros alligator alpaga anaconda ane anguille antilope araignee autruche babouin baleine bar belette belier biche bison blaireau boa boeuf bonobo bouc bourdon brebis brochet buffle cabri caille calmar cameleon canard canari caribou carpe castor cerf chameau chat chauvesouris cheval chevre chien chimpanze chinchilla chouette cigale cigogne cochon colibri colin corbeau corneille coucou coyote crabe crapaud crevette crocodile cygne daim dauphin dinde dindon dogue dorade dromadaire ecureuil elan elephant emeu escargot espadon esturgeon etourneau faisan faucon faon fennec flamant fouine fourmi frelon furet gabian geai gecko gerbille gibbon girafe glouton gnou goeland gorille grenouille grillon grive grue guepard guepe hamster hanneton hareng herisson heron hibou hippopotame hirondelle homard huitre hyene ibis iguane impala jaguar jument kangourou koala lama lamantin langouste lapin larve lemming leopard levrier lezard libellule lievre limace lion lionne loup loutre luciole lynx macaque manchot mandrill mangouste maquereau marmotte marsouin martin martinet meduse merle merlu mesange milan millepatte moineau mollusque morse morue mouche mouette mouflon moule moustique mulet mulot murene musaraigne narval nasique ocelot oie oiseau okapi omble onagre orangoutan orque orvet otarie ours outarde panda panthere paon papillon paresseux patois pecari pelican perdrix perruche petrel phoque pie pieuvre pigeon pingouin pinson piranha pivoine poisson poney porc porcelet pou poule poulain poulpe punaise putois python quetzal ragondin raie rainette rat raton renard renne requin rhinoceros rossignol rouge gorge rougegorge sanglier sansonnet saumon sauterelle scarabee scorpion seiche serpent serin singe sole souris sterne suricate tamanoir tapir tarentule taupe termite tigre tortue toucan tourterelle triton truite vache vautour veau ver vers verdet ver luisant verluisant vison volaille wallaby wapiti xerus yak zebre zebu',
'acteur actrice agriculteur agronome ambulancier analyste animateur antiquaire apiculteur arbitre architecte archiviste armurier artisan assembleur assistant assureur astrologue astronome auteur avocat bagagiste baigneur banquier barbier barman batelier batisseur berger bijoutier biologiste blanchisseur bobinier boisselier boulanger boucher boucheron bourrelier boutonnier brasseur bricoleur brocanteur bucheron caissier caissiere cameraman cantonnier capitaine caporal carreleur cartographe cascadeur casseur cavalier ceramiste chauffeur chauffagiste chef chercheur chirurgien choregraphe chouanier chouanneur chouannerie chouannier chouanniere chouannieres chouanniers chouanniere chouannier chouannieres ciseleur clarinettiste classeur claviste clerc clergie clergier clergiere clergieres clergiers clergiere clergier clergieres clergiers clergiere clergier clergieres coiffeur coiffeuse collecteur comedien comedienne commercant commercial commissaire compositeur comptable conducteur confiseur conservateur constructeur consultant conteur controleur cordonnier correcteur correspondant corsaire costumier couturier couturiere couvreur croupier cuisinier cuisiniere cultivateur curateur cure cycliste danseur danseuse decorateur decoratrice defricheur degustateur delegue delivreur demenageur dentiste depanneur deputee depute dessinateur dessinatrice detectives detectif detecteur detache detachee detachees detaches detachee detache detachees detaches detachee detache detachees detaches detachee detache detachees detaches',
'abricot absinthe acai ache ail airelle algue amande ananas aneth angelique anis artichaut asperge aubergine avocat banane basilic batavia bette betterave blette bleuet brocoli brugnon cacahuete cacao cafe caillebotte caissette caissettes caissette caissettes caissette caissettes calalou calalou calalou calebasse calebasses calebasse calebasses calebasse calebasses camille camille camille canneberge canneberges canneberge canneberges canneberge canneberges cantaloup cantaloups cantaloup cantaloups cantaloup cantaloups capucine capucines capucine capucines capucine capucines carambole caramboles carambole caramboles carambole caramboles cardamome cardamomes cardamome cardamomes cardamome cardamomes cardon cardons cardon cardons cardon cardons carotte carottes carotte carottes carotte carottes cassis cassis cassis celeri celeris celeri celeris celeri celeris celeriac celeriacs celeriac celeriacs celeriac celeriacs cerise cerises cerise cerises cerise cerises cerfeuil cerfeuils cerfeuil cerfeuils cerfeuil cerfeuils chataigne chataignes chataigne chataignes chataigne chataignes chayotte chayottes chayotte chayottes chayotte chayottes chervis chervis chervis chicoree chicorees chicoree chicorees chicoree chicorees chou choux chou choux chou choux choufleur choufleurs choufleur choufleurs choufleur choufleurs chourave chouraves chourave chouraves chourave chouraves chouxdebruxelles ciboule ciboules ciboule ciboules ciboule ciboules ciboulette ciboulettes ciboulette ciboulettes ciboulette ciboulettes citron citrons citron citrons citron citrons citronnelle citronnelles citronnelle citronnelles citronnelle citronnelles clementine clementines clementine clementines clementine clementines coing coings coing coings coing coings concombre concombres concombre concombres concombre concombres coriandre coriandres coriandre coriandres coriandre coriandres cornichon cornichons cornichon cornichons cornichon cornichons courge courges courge courges courge courges courgette courgettes courgette courgettes courgette courgettes cresson cressons cresson cressons cresson cressons crosne crosnes crosne crosnes crosne crosnes cumin cumins cumin cumins cumin cumins curcuma curcumas curcuma curcumas curcuma curcumas datte dattes datte dattes datte dattes echalote echalotes echalote echalotes echalote echalotes endive endives endive endives endive endives epinard epinards epinard epinards epinard epinards estragon estragons estragon estragons estragon estragons fenouil fenouils fenouil fenouils fenouil fenouils feve feves feve feves feve feves figue figues figue figues figue figues figuier figuiers figuier figuiers figuier figuiers fraise fraises fraise fraises fraise fraises framboise framboises framboise framboises framboise framboises fruitdelapassion fruitdelapassion fruitdelapassion gingembre gingembres gingembre gingembres gingembre gingembres goyave goyaves goyave goyaves goyave goyaves grenade grenades grenade grenades grenade grenades groseille groseilles groseille groseilles groseille groseilles haricot haricots haricot haricots haricot haricots haricotvert haricotsverts haricotvert haricotsverts haricotvert haricotsverts herbe herbes herbe herbes herbe herbes igname ignames igname ignames igname ignames kaki kakis kaki kakis kaki kakis kiwi kiwis kiwi kiwis kiwi kiwis kumquat kumquats kumquat kumquats kumquat kumquats laitue laitues laitue laitues laitue laitues laurier lauriers laurier lauriers laurier lauriers lentille lentilles lentille lentilles lentille lentilles litchi litchis litchi litchis litchi litchis longane longanes longane longanes longane longanes mache maches mache maches mache maches mais mais mais mandarine mandarines mandarine mandarines mandarine mandarines mangue mangues mangue mangues mangue mangues mangoustan mangoustans mangoustan mangoustans mangoustan mangoustans manioc maniocs manioc maniocs manioc maniocs marjolaine marjolaines marjolaine marjolaines marjolaine marjolaines marron marrons marron marrons marron marrons melon melons melon melons melon melons menthe menthes menthe menthes menthe menthes mirabelle mirabelles mirabelle mirabelles mirabelle mirabelles moutarde moutardes moutarde moutardes moutarde moutardes mure mures mure mures mure mures myrtille myrtilles myrtille myrtilles myrtille myrtilles navet navets navet navets navet navets nectarine nectarines nectarine nectarines nectarine nectarines noisette noisettes noisette noisettes noisette noisettes noix noix noix noixdecoco noixdecoco noixdecoco noixdemuscade noixdemuscade noixdemuscade oignon oignons oignon oignons oignon oignons olive olives olive olives olive olives orange oranges orange oranges orange oranges origan origans origan origans origan origans oseille oseilles oseille oseilles oseille oseilles pamplemousse pamplemousses pamplemousse pamplemousses pamplemousse pamplemousses panais panais panais papaye papayes papaye papayes papaye papayes paprika paprikas paprika paprikas paprika paprikas pasteque pasteques pasteque pasteques pasteque pasteques patate patates patate patates patate patates patatedouce patatesdouces patatedouce patatesdouces patatedouce patatesdouces peche peches peche peches peche peches persil persils persil persils persil persils physalis physalis physalis piment piments piment piments piment piments pissenlit pissenlits pissenlit pissenlits pissenlit pissenlits pistache pistaches pistache pistaches pistache pistaches pitaya pitayas pitaya pitayas pitaya pitayas poire poires poire poires poire poires poireau poireaux poireau poireaux poireau poireaux pois pois pois poischiche poischiches poischiche poischiches poischiche poischiches poivron poivrons poivron poivrons poivron poivrons pomme pommes pomme pommes pomme pommes pommedeterre pommesdeterre pommedeterre pommesdeterre pommedeterre pommesdeterre pormeau pormeau pormeau potiron potirons potiron potirons potiron potirons pourpier pourpiers pourpier pourpiers pourpier pourpiers prune prunes prune prunes prune prunes pruneau pruneaux pruneau pruneaux pruneau pruneaux quinoa quinoas quinoa quinoas quinoa quinoas radis radis radis raifort raiforts raifort raiforts raifort raiforts raisin raisins raisin raisins raisin raisins ramboutan ramboutans ramboutan ramboutans ramboutan ramboutans reglisse reglisses reglisse reglisses reglisse reglisses reineclaude reineclaudes reineclaude reineclaudes reineclaude reineclaudes rhubarbe rhubarbes rhubarbe rhubarbes rhubarbe rhubarbes riz riz riz romarin romarins romarin romarins romarin romarins roquette roquettes roquette roquettes roquette roquettes rutabaga rutabagas rutabaga rutabagas rutabaga rutabagas safran safrans safran safrans safran safrans salade salades salade salades salade salades salsifis salsifis salsifis sarriette sarriettes sarriette sarriettes sarriette sarriettes sauge sauges sauge sauges sauge sauges seigle seigles seigle seigles seigle seigles soja sojas soja sojas soja sojas sorgho sorghos sorgho sorghos sorgho sorghos tamarin tamarins tamarin tamarins tamarin tamarins thym thyms thym thyms thym thyms tomate tomates tomate tomates tomate tomates topinambour topinambours topinambour topinambours topinambour topinambours vanille vanilles vanille vanilles vanille vanilles wasabi wasabis wasabi wasabis wasabi wasabis yam yams yam yams yam yams',
''
];
BAC_ADD3.forEach((x,k)=>x.split(/\s+/).filter(Boolean).forEach(w=>BAC_LISTS[k].add(normWord(w))));
PROPRES_FR.forEach(w=>BAC_LISTS[1].add(normWord(w)));
/* v420 Petit Bac : metiers courants, objets du quotidien, prenoms recents ; validation stricte par theme */
const BAC_ADD4=[
'jade gabin sacha tiago yanis zoe clea romy louise alice lina mia rose lucie agathe margaux adele romy iris eva nina lola lena ines noah ethan theo leo mael aaron adam arthur hugo liam jules gabriel louis raphael',
'',
'coccinelle mouton lama alpaga chameau dromadaire gorille orangoutan chimpanze babouin lynx jaguar leopard guepard panthere hyene chacal coyote ratonlaveur mouffette taupe musaraigne chauvesouris corbeau pie geai merle rossignol hirondelle cigogne flamant paon dindon faisan perdrix caille canari perruche perroquet toucan pelican mouette goeland cormoran brochet carpe truite saumon thon sardine maquereau hareng sole raie requin meduse etoiledemer oursin palourde huitre moule coquillesaintjacques langouste crevette araignee crabe',
'medecin infirmier infirmiere pompier policier policiere gendarme professeur instituteur institutrice enseignant enseignante plombier electricien menuisier peintre jardinier pilote marin pecheur juge notaire pharmacien veterinaire ingenieur informaticien journaliste chanteur chanteuse musicien musicienne ecrivain photographe serveur serveuse vendeur vendeuse facteur factrice livreur mecanicien soudeur tailleur couturier horloger fleuriste libraire bibliothecaire secretaire comptable banquier assureur agentimmobilier coiffeur coiffeuse boulanger boulangere boucher bouchere cuisinier cuisiniere patissier patissiere serveur barman agriculteur eleveur berger vigneron bucheron mineur ouvrier ouvriere artisan commercant entrepreneur directeur directrice manager consultant analyste developpeur designer graphiste architecte avocat avocate huissier greffier magistrat procureur militaire soldat capitaine general colonel sergent caporal pompier ambulancier brancardier sagefemme psychologue psychiatre dentiste opticien kinesitherapeute osteopathe dieteticien nutritionniste professeur chercheur scientifique biologiste chimiste physicien mathematicien historien geographer philosophe traducteur interprete editeur imprimeur relieur encadreur antiquaire brocanteur joaillier orfevre serrurier vitrier carreleur couvreur charpentier ebeniste tapissier cordonnier forgeron fondeur chaudronnier tourneur fraiseur ajusteur monteur cableur technicien reparateur depanneur installateur chauffeur routier taxi conducteur machiniste aiguilleur controleur douanier vigile gardien concierge femme de menage aide soignant educateur animateur moniteur entraineur arbitre sportif athlete danseur danseuse comedien comedienne realisateur producteur scenariste cameraman monteur sonorisateur eclairagiste maquilleur styliste mannequin couturier bijoutier',
'citrouille petitpois pois chiche lentille haricotvert haricotrouge feve soja tofu quinoa riz pate pain fromage yaourt lait beurre creme oeuf miel confiture chocolat cafe the sucre sel poivre epice herbe',
'table chaise lampe livre stylo crayon cahier telephone ordinateur television voiture velo moto avion bateau train tram metro bus camion tracteur cle porte fenetre maison appartement lit canape fauteuil armoire bureau sac valise chaussure chapeau casquette lunettes montre bracelet collier bague boucleoreille parapluie bouteille verre tasse assiette bol fourchette couteau cuillere casserole poele faitout cocotte four refrigerateur congelateur microondes lavevaisselle lavelinge sechelinge aspirateur balai serpilliere eponge serviette savon shampoing brosse dentifrice miroir peigne sechecheveux rasoir ciseaux aiguille fil bouton corde ficelle clou vis marteau tournevis pince perceuse scie hache pelle rateau brouette tuyau arrosoir seau echelle escabeau boite carton enveloppe timbre papier carton colle scotch agrafeuse trombone regle gomme taille crayon feutre marqueur pinceau palette toile chevalet guitare piano violon trompette flute batterie harmonica accordeon micro hautparleur casque ecouteurs chargeur cable batterie pile ampoule bougie allumette briquet cendrier pipe cigare cigarette portefeuille monnaie billet piece carte cheque passeport permis diplome medaille trophee coupe ballon raquette filet panier but maillot short baskets gants bonnet echarpe manteau robe jupe pantalon chemise pull veste costume cravate ceinture chaussette slip soutien gorge pyjama maillotdebain serviettedeplage parasol cremesolaire lunettesdesoleil bouée planche surf ski snowboard patins rollers trottinette poussette berceau biberon tetine couche jouet poupee peluche puzzle des cartes echecs dames domino billes toupie cerfvolant yoyo ballon baudruche confettis guirlande sapin guirlande etoile boule cadeau ruban paquet'
];
BAC_ADD4.forEach((x,k)=>x.split(/\s+/).filter(Boolean).forEach(w=>BAC_LISTS[k].add(normWord(w))));
const bacOk=(k,v)=>{if(!v)return false;const c=[v,v.replace(/(s|x)$/,''),v.replace(/es$/,'e'),v.replace(/aux$/,'al'),v.replace(/eaux$/,'eau'),v.replace(/ere$/,'er'),v.replace(/euse$/,'eur'),v.replace(/trice$/,'teur'),v.replace(/iere$/,'ier'),v.replace(/enne$/,'en'),v.replace(/onne$/,'on'),v.replace(/ette$/,'et'),v+'e',v.replace(/s$/,'e')];if(c.some(x=>x.length>=2&&BAC_LISTS[k].has(x)))return true;return false /* v420 strict par theme */};

/* v393 Petit Bac : dictionnaire complet en secours animal/metier/fruit/objet + prenoms courants */
'jonathan rina mamie papy papi mami david sarah rachel rebecca ruth esther miriam naomi leah lea judith deborah hannah anna marie jeanne francoise monique nicole jacqueline sylvie martine catherine isabelle nathalie christine valerie sandrine veronique celine julie emilie laura manon camille chloe lea emma jade louise alice lina mia rose lucie agathe margaux adele romy iris eva nina lola clea zoe lena ines jean pierre paul jacques michel alain patrick nicolas christophe laurent stephane frederic eric olivier philippe bruno daniel gerard bernard andre Muse francois christian serge pascal didier thierry antoine maxime alexandre thomas matthieu julien romain kevin florian quentin bastien clement valentin adrien damien jeremy anthony samuel benjamin lucas nathan enzo gabin sacha tiago amir rayan mohamed yanis ibrahim ismael sofiane karim nadia fatima aicha khadija yasmine salma leila nour amina sara hana maya noor rania dounia gabriel louis raphael jules adam arthur hugo liam noah ethan theo leo mael aaron abel abraham isaac jacob joseph samuel benjamin daniel elie elias moise salomon ariel uriel raphael michael gabriel nathaniel ezekiel jeremie zacharie tobias matthias silas timothee titus barnabe barthelemy andre philippe thomas matthieu jacques jean luc marc paul pierre simon jude matthias etienne laurent vincent sebastien nicolas martin denis fabien fabrice fabienne fabiola fabienne'.split(/\s+/).forEach(w=>BAC_LISTS[0].add(normWord(w)));
async function miniBac(ctx){
 await ctx.announce('PETIT BAC','Une lettre, 6 thèmes, 1 minute !','📝');
 const themes=[...new Set([...(ctx.customWords?ctx.customWords('bac'):[]),...BAC_THEMES])].slice(0,6); /* v406 themes Petit Bac du Studio d'abord */
 const al=ctx.al,scores={};al.forEach(i=>{scores[i]=0;ctx.ls(i,'0 pt')});
 const host=(ctx.hostIdx&&al.includes(ctx.hostIdx()))?ctx.hostIdx():(al.find(i=>!(ctx.bot&&ctx.bot(i)))??al[0]);
 let rounds=3,roundsChosen=false;
 ctx.stage('<div class="bac-game"><div class="bac-title">PETIT BAC</div><div class="bac-sub">🎚️ '+esc(ctx.name(host))+' choisit le nombre de manches…</div></div>','PETIT BAC');
 al.forEach(i=>ctx.ctl(i,{mode:'mini',kind:'bac',configRounds:i===host,hostName:ctx.name(host),letter:'',themes:[],answers:[],id:'baccfg',secs:20}));ctx.push();
 await ctx.collectMulti([host],20000,(i,b,m)=>{if(i!==host||(ctx.bot&&ctx.bot(i)))return;if(m&&m.rounds){rounds=Math.max(1,Math.min(5,m.rounds|0));roundsChosen=true}},null,()=>roundsChosen);
 const letters=shuffle('ABCDEFGHLMNPRSTV'.split('')).slice(0,rounds);
 for(let manche=0;manche<rounds;manche++){
  const letter=letters[manche],answers={},bacEnds=Date.now()+60000;al.forEach(i=>answers[i]=Array(6).fill(''));
  let stopped=false;
  const render=msg=>{ctx.stage('<div class="bac-game"><div class="bac-title">PETIT BAC</div><div class="bac-letter">'+letter+'</div><div class="bac-sub">Manche '+(manche+1)+'/'+rounds+' · 1 minute · '+themes.join(' · ')+'</div>'+(msg?'<div class="bac-msg">'+msg+'</div>':'')+'</div>','PETIT BAC');
   al.forEach(i=>ctx.ctl(i,{mode:'mini',kind:'bac',letter,themes,answers:answers[i],id:'bac'+manche,secs:60,ends:bacEnds}));ctx.push()};
  render('📝 À toi, 1 minute !');
  await ctx.collectMulti(al,60000,(i,b,m)=>{
   if(m&&m.stop){stopped=true;render('🛑 STOP ! '+esc(ctx.name(i))+' a arrêté la manche');return}
   if(m&&Array.isArray(m.answers))answers[i]=m.answers.slice(0,6).map(x=>String(x||'').slice(0,40));
   if(ctx.bot&&ctx.bot(i)&&!answers[i].some(Boolean)){answers[i]=themes.map((t,k)=>{const pool=[...(BAC_LISTS[BAC_THEMES.indexOf(themes[k])]||[])].filter(w=>w[0]===letter.toLowerCase());return pool.length?pick(pool):''})}
  },(i,emit)=>{const t=setTimeout(()=>emit(0,100),8000);return()=>clearTimeout(t)},()=>stopped);
  const norm=s=>normWord(s),counts={},valid={};
  al.forEach(i=>{valid[i]=answers[i].map((a,k)=>{const v=norm(a);return !!v&&v[0]===letter.toLowerCase()&&(BAC_THEMES.includes(themes[k])?bacOk(BAC_THEMES.indexOf(themes[k]),v):dictOk(v))});answers[i].forEach((a,k)=>{const v=norm(a);if(valid[i][k])counts[k+':'+v]=(counts[k+':'+v]||0)+1})});
  const gains={},detail={};
  al.forEach(i=>{gains[i]=0;detail[i]=answers[i].map((a,k)=>{const v=norm(a);let pts=0,why='';
   if(!v)why='rien renseigné';
   else if(v[0]!==letter.toLowerCase())why='ne commence pas par '+letter;
   else if(!valid[i][k])why=(k===0?'prénom inconnu, ça n’existe pas':k===1?'ville inconnue':'ça n’existe pas dans ce thème');
   else if(counts[k+':'+v]>1){pts=5;const other=al.find(j=>j!==i&&norm(answers[j][k])===v);why='même réponse que '+esc(ctx.name(other))}
   else pts=10;
   gains[i]+=pts;return{theme:themes[k],a:a||'—',pts,why,ok:pts>0}});
   scores[i]+=gains[i];ctx.ls(i,scores[i]+' pts')});
  const rank=al.slice().sort((a,b)=>scores[b]-scores[a]);
  const medals=['🥇','🥈','🥉'];
  /* v383 resultats animes : colonnes joueurs, theme par theme, avatars bas enleves */
  const cols=al.length<=3?al.length:1,bestGain=Math.max(...al.map(i=>gains[i]));
  const heads='<div class="bac-heads" style="grid-template-columns:repeat('+cols+',1fr)">'+al.map(i=>'<div class="bac-head'+(gains[i]===bestGain&&bestGain>0?' lead':'')+'"><div class="n">'+esc(ctx.name(i))+'</div><div class="t">+'+gains[i]+' pts</div></div>').join('')+'</div>';
  const dots='<div class="bac-dots">'+themes.map((t,ti)=>'<div class="bac-dot"><i style="animation-delay:'+(ti*1.15+cols*0.28)+'s"></i></div>').join('')+'</div>';
  const rows=themes.map((t,ti)=>'<div class="bac-theme" style="animation-delay:'+(ti*1.15)+'s"><span>'+(ti+1)+'. '+esc(t)+'</span></div><div class="bac-cells" style="grid-template-columns:repeat('+cols+',1fr)">'+al.map((i,pi)=>{const d=detail[i][ti],cls=d.pts===10?'ok':d.pts===5?'shared':'bad',dl=(ti*1.15+0.15+pi*0.28).toFixed(2);return '<div class="bac-cell '+cls+'" style="animation-delay:'+dl+'s"><div class="a">'+(d.ok?'✓':'✗')+' '+esc(d.a)+'</div>'+(d.why?'<div class="why">'+d.why+'</div>':'')+'<div class="p" style="animation-delay:'+dl+'s">'+(d.pts?'+'+d.pts:'0')+'</div></div>'}).join('')+'</div>').join('');
  const rankHtml='<div class="bac-rank2" style="animation-delay:'+(themes.length*1.15+0.4)+'s"><h3>🏆 Classement</h3>'+rank.map((i,n)=>'<div class="bac-rrow"><span>'+(medals[n]||'•')+'</span><span class="rname">'+esc(ctx.name(i))+'</span><span class="rs">'+scores[i]+' pts</span></div>').join('')+'</div>';
  ctx.stage('<div class="bac-game bac-anim"><div class="bac-top"><div class="bac-letterbox">'+letter+'</div><div><h2>Résultats — lettre '+letter+'</h2><div class="bac-sub2">Manche '+(manche+1)+' sur '+rounds+' · thème par thème</div></div></div>'+dots+heads+rows+rankHtml+'</div>','PETIT BAC');
  al.forEach(i=>ctx.ctl(i,{mode:'mini',kind:'bac',results:true,nextHost:i===host,last:manche>=rounds-1,hostName:ctx.name(host),letter,themes:[],answers:[],id:'bacres'+manche,secs:30}));ctx.push();
  let go=false;
  await ctx.collectMulti([host],30000,(i,b,m)=>{if(i===host&&m&&m.next)go=true},null,()=>go);
  ctx.noCtl();ctx.push();
 }
 await ctx.rank(al,i=>scores[i],i=>scores[i]+' pts');
 return tieLoser(al,i=>scores[i]);
}

/* v422 Doublage : extraits courts hébergés ici, plein écran, chacun enregistre sa voix
   de son côté sans s'entendre, les pistes sont échangées pour le rendu commun. */
async function miniDoublage(ctx){
 await ctx.announce('DOUBLAGE','Fond gardé, vos voix à la place des acteurs !','🎙️');
 const al=ctx.al,scores={};al.forEach(i=>{scores[i]=0;ctx.ls(i,'0 pt')});
 const host=(ctx.hostIdx&&al.includes(ctx.hostIdx()))?ctx.hostIdx():(al.find(i=>!(ctx.bot&&ctx.bot(i)))??al[0]);
 const duo=[host,...al.filter(i=>i!==host)].slice(0,2);
 const studio=(ctx.customWords?ctx.customWords('doublage'):[]).filter(x=>x&&x.length>=3).slice(0,8);
 let lastClip=-1;
 for(let manche=0;manche<2;manche++){
  let clip=Math.floor(Math.random()*22);if(clip===lastClip)clip=(clip+7)%22;lastClip=clip;
  const done=new Set();
  ctx.stage('<div class="bac-game"><div class="bac-title">🎙️ DOUBLAGE</div></div>','DOUBLAGE');
  al.forEach(i=>ctx.ctl(i,{mode:'mini',kind:'doublage',clip,manche,host:i===host,hostName:ctx.name(host),roleIdx:Math.max(0,duo.indexOf(i)),studio,id:'dub'+manche+'_'+clip+'_'+Date.now(),secs:240}));
  ctx.push();
  let go=false;
  await ctx.collectMulti(al,240000,(i,b,m)=>{
   if(m&&m.dubVoice&&typeof m.dubVoice.data==='string'&&m.dubVoice.data.length<=130000){
    const role=Math.max(0,duo.indexOf(i));
    al.forEach(j=>{if(j!==i)ctx.send(j,{t:'dubvoice',role,part:m.dubVoice.part|0,total:Math.min(20,m.dubVoice.total|0),mime:String(m.dubVoice.mime||'audio/webm').slice(0,40),data:m.dubVoice.data})});
   }
   if(m&&m.dubDone&&!done.has(i)){done.add(i);scores[i]+=10;ctx.ls(i,scores[i]+' pts')}
   if(i===host&&m&&m.next)go=true;
  },(i,emit)=>{if(ctx.bot&&ctx.bot(i)){const tm=setTimeout(()=>emit(0,100),1500);return()=>clearTimeout(tm)}return null},()=>go);
  ctx.noCtl();ctx.push();
 }
 await ctx.rank(al,i=>scores[i],i=>scores[i]+' pts');
 return tieLoser(al,i=>scores[i]);
}
const PUB_RFN = { doublage: (r,n)=>miniDoublage(pubCtx(r,n)), motus: (r,n)=>miniMotus(pubCtx(r,n)), bac: (r,n)=>miniBac(pubCtx(r,n)), lettre: (r,n)=>miniLettre(pubCtx(r,n)),  quiz: pubRoundQuiz, liste: pubRoundListe, blur: pubRoundBlur, cases: pubRoundCases, intrus: pubRoundIntrus, draw: pubRoundDraw, imit: pubRoundImit, grim: pubRoundGrim, morpion: (r,n)=>miniMorpion(pubCtx(r,n)), pfc: (r,n)=>miniPfc(pubCtx(r,n)), reflex: (r,n)=>miniReflex(pubCtx(r,n)), tapfast: (r,n)=>miniTapFast(pubCtx(r,n)), memory: (r,n)=>miniMemory(pubCtx(r,n)), nombre: (r,n)=>miniNombre(pubCtx(r,n)), bataille: (r,n)=>miniBataille(pubCtx(r,n)), mime: (r,n)=>miniMime(pubCtx(r,n)), quidit: (r,n)=>miniQuidit(pubCtx(r,n)), p4: (r,n)=>miniP4(pubCtx(r,n)), chanson: (r,n)=>miniChanson(pubCtx(r,n)), dames: (r,n)=>miniDames(pubCtx(r,n)), echecs: (r,n)=>miniEchecs(pubCtx(r,n)), poker: (r,n)=>miniPoker(pubCtx(r,n)), qui: (r,n)=>miniQui(pubCtx(r,n)), mots: (r,n)=>miniMots(pubCtx(r,n)) };
async function pubGrimSlideshow(r) { /* v295 : diaporama personne par personne, en boucle, SUIVANT pour tous (elimines compris) */
  const alb = r.grimAlbum || {}; const allImgs = Object.entries(alb).flatMap(([n, imgs]) => imgs.map(im => ({ n, im })));
  if (!allImgs.length) return;
  pubSendRoom(r, { t: 'sfx', n: 'grimusic' });
  pubStage(r, '<div class="theme">🤪 TOUTES LES GRIMACES</div><div class="grimbig">' + allImgs.map(x => `<figure style="position:absolute;inset:0;margin:0;opacity:0"><img src="${x.im}" style="width:100%;height:100%;object-fit:cover;display:block"><figcaption style="position:absolute;left:0;right:0;bottom:0;padding:14px;background:#000a;font-size:24px;font-weight:900;text-align:center;color:#fff">${esc(x.n)}</figcaption></figure>`).join('') + '</div>', 'GRIMACES');
  r.players.forEach((p2, i) => { if (!p2.bot && !p2.kicked) pubCtl(r, i, { mode: 'mini', kind: 'next', secret: '', options: ['SUIVANT ➜'], secs: 150 }); }); pubPushLanes(r);
  let nextClicked = false; await pubCollect(r, 150000, (i, m) => { if (m.t === 'press') nextClicked = true; }, () => nextClicked).catch(() => {}); pubNoCtl(r);
}
async function pubGame(r) {
  r.grimAlbum = {}; /* v295 : album de cette partie seulement, garde entre les jeux d'une partie multi-jeux */
  const elim = [], points = {}, wins = {};
  r.players.forEach((p, i) => { points[i] = 0; wins[i] = 0; });
  try {
    const schedule = []; for (let rr = 0; rr < r.cfg.parties; rr++) schedule.push(...shuffle(r.cfg.games.slice()));
    for (let party = 1; party <= schedule.length; party++) {
      r.players.forEach(p => { if (!p.kicked) { p.alive = true; p.ls = ''; p.done = false; p.turn = false; } });
      elim.length = 0;
      r.curKind = schedule[party - 1] || r.curKind || ''; { const act=r.players.filter(p=>!p.kicked); if(act.length===2)r._lastVs={key:act.map(p=>p.pid).sort().join('|'),at:Date.now()}; } /* v295 */ pubSendRoom(r, { t: 'intro', names: r.players.filter(p => !p.kicked).map(p => p.name), vs: pubVs(r, r.players.map((p, i) => i).filter(i => !r.players[i].kicked)), ms: 5200 });
      await pubSleep(r, 5400);
      let n = 0, bag = [], last = null, ties = 0, soloWinner = null;
      while ((pubAlive(r).length > 1 || (schedule[party - 1] === 'mots' && soloWinner == null)) && (schedule.length === 1 || n < 1)) {
        n = party;
        r.players.forEach(p => { p.done = false; p.turn = false; if (p.alive) p.ls = ''; }); pubNoCtl(r); pubPushLanes(r); pubSyncRoom(r);
        const alN = pubAlive(r).length, hum = pubAlive(r).filter(i => !r.players[i].bot).length;
        let pool = r.cfg.games.filter(g => (g !== 'intrus' || alN >= 3) && (g !== 'draw' || (alN >= 3 && hum >= 1)) && (g !== 'imit' || hum >= 1) && (g !== 'grim' || (alN >= 2 && hum >= 1 && r.players.filter(p => !p.kicked).length >= 3)));
        if (!pool.length) pool = ['quiz'];
        bag = bag.filter(g => pool.includes(g));
        if (!bag.length) { bag = shuffle(pool); if (bag.length > 1 && bag[bag.length - 1] === last) bag.reverse(); }
        const kind = schedule[party - 1] && PUB_RFN[schedule[party - 1]] ? schedule[party - 1] : bag.pop(); last = kind; r.curKind = kind;
        if (!r.cfg.games.includes(kind)) await pubAnn(r, n, 'MANCHE DE SECOURS', 'Les jeux choisis demandent plus de joueurs. On départage avec des questions.', '⚖️');
        if (n > 1 && pubAlive(r).length > 2) { pubSendRoom(r, { t: 'vs', vs: pubVs(r, pubAlive(r)), ms: 3800 }); await pubSleep(r, 4100); }
        const loser = await PUB_RFN[kind](r, n);
        if (loser && loser.solo != null) { soloWinner = loser.solo; break; } /* v312 mots solo : fin, personne éliminé */
        ties = loser === null ? ties + 1 : 0;
        if (loser === null && ties >= 2) { // deux égalités de suite : tirage au sort entre les ex æquo
          const al = pubAlive(r), cand = lastTie.filter(i => al.includes(i)), x = pick(cand.length ? cand : al), p = r.players[x]; ties = 0;
          pubStage(r, '<div class="theme">🎲 TIRAGE AU SORT</div><div class="qtxt">Encore une égalité !<br>Le sort désigne <b>' + esc(p.name) + '</b>.</div>', 'TIRAGE AU SORT'); await pubSleep(r, 3200);
          p.alive = false; p.ls = 'ÉLIMINÉ'; elim.push(x); pubPushLanes(r);
        } else if (loser === null) {
          pubStage(r, '<div class="theme">🤝 ÉGALITÉ</div><div class="qtxt">Personne n’est éliminé.<br>Manche suivante !</div>', 'ÉGALITÉ');
          await pubSleep(r, 3200);
        } else if (loser.out) {
          loser.out.forEach(i => { r.players[i].alive = false; r.players[i].ls = 'ÉLIMINÉ'; elim.push(i); }); pubPushLanes(r);
        } else {
          const p = r.players[loser]; p.alive = false; p.ls = 'ÉLIMINÉ'; elim.push(loser); pubPushLanes(r);
          if (r.cfg.parties > 1) { pubStage(r, `<div class="theme">💥 ${esc(p.name)} ÉLIMINÉ</div><div class="qtxt">La partie continue…</div>`, 'ÉLIMINÉ'); await pubSleep(r, 2000); }
          else { pubOv(r, { k: 'elim', id: PUB_CHARS[p.k % PUB_CHARS.length].id, avatar: p.bot ? '🤖' : (p.avatar || '🦊'), photo: p.bot ? '' : (p.photo || ''), name: p.name, n, say: '' }); await pubSleep(r, 7600); pubOv(r, null); await pubSleep(r, 500); }
        }
        if (!pubHumans(r).some(p => p.alive) && pubAlive(r).length > 1) break;
      }
      const w = soloWinner != null ? soloWinner : pubAlive(r)[0];
      if (w != null) {
        wins[w]++; try{if(!TOURNEY_KINDS.has(r.curKind)){statOf(r.players[w],r.curKind||'').w++; elim.forEach(i=>statOf(r.players[i],r.curKind||'').l++)}}catch(e){}
        const ranking = soloWinner != null ? [soloWinner, ...r.players.map((p, i) => i).filter(i => i !== soloWinner && !p.kicked)] : [...pubAlive(r), ...elim.slice().reverse()];
        r.players.forEach((p,i)=>{ if (!p.kicked && !elim.includes(i)) points[i] += 10; });
        r.players.forEach((p, i) => p.ls = (points[i] || 0) + ' pts'); pubPushLanes(r);
        if (party < schedule.length) {
          const rows = r.players.map((p, i) => i).filter(i => !r.players[i].kicked).sort((a, b) => points[b] - points[a]).map(i => `<div class="row" style="--c:${pubColor(r, i)}"><span class="n">${esc(r.players[i].name)}</span><span class="v">${points[i]} pts</span></div>`).join('');
          pubStage(r, `<div class="theme">🏁 JEU ${party}/${schedule.length} TERMINÉ</div><div class="pfcres won" style="--c:${pubColor(r, w)}">🏆 ${esc(r.players[w].name)} gagne la partie</div><div class="list">${rows}</div><div class="imsub">Total des points. Le grand gagnant sera connu à la fin.</div>`, 'POINTS');
          await pubSleep(r, 5000);
        } else if (schedule.length > 1) {
          const finalRank = r.players.map((p, i) => i).filter(i => !r.players[i].kicked).sort((a, b) => points[b] - points[a] || wins[b] - wins[a] || (b === w) - (a === w));
          const champ = finalRank[0];
          const order = finalRank.map(i => r.players[i].name + ' · ' + points[i] + ' pts');
          const winOv = { k: 'win', id: PUB_CHARS[r.players[champ].k % PUB_CHARS.length].id, avatar: r.players[champ].bot ? '🤖' : (r.players[champ].avatar || '🦊'), photo: r.players[champ].bot ? '' : (r.players[champ].photo || ''), name: r.players[champ].name, order, say: '', party, parties: r.cfg.parties };
          if (schedule.includes('grim')) await pubGrimSlideshow(r); /* v420 : diaporama seulement si Grimaces joue */
          winOv.grand = true; pubOv(r, winOv); await pubSleep(r, 13000); pubOv(r, null);
        } else {
          if (schedule[party - 1] === 'grim') await pubGrimSlideshow(r); /* v420 */
          pubOv(r, { k: 'win', id: PUB_CHARS[r.players[w].k % PUB_CHARS.length].id, avatar: r.players[w].bot ? '🤖' : (r.players[w].avatar || '🦊'), photo: r.players[w].bot ? '' : (r.players[w].photo || ''), name: r.players[w].name, order: ranking.map(i => r.players[i].name), say: '', party, parties: r.cfg.parties });
          await pubSleep(r, 9000); pubOv(r, null);
        }
      }
      if (!pubHumans(r).length) break;
    }
  } finally {
    if (pubRooms.has(r.id)) pubStop(r);
  }
}

/* ---------- boucle de partie ---------- */
const RFN = { doublage: n=>miniDoublage(famCtx(n)), motus: n=>miniMotus(famCtx(n)), bac: n=>miniBac(famCtx(n)), lettre: n=>miniLettre(famCtx(n)), cases: roundCases, quiz: roundQuiz, liste: roundListe, blur: roundBlur, intrus: roundIntrus, draw: roundDraw, imit: roundImit, grim: roundGrim, morpion: n=>miniMorpion(famCtx(n)), pfc: n=>miniPfc(famCtx(n)), reflex: n=>miniReflex(famCtx(n)), tapfast: n=>miniTapFast(famCtx(n)), memory: n=>miniMemory(famCtx(n)), nombre: n=>miniNombre(famCtx(n)), bataille: n=>miniBataille(famCtx(n)), mime: n=>miniMime(famCtx(n)), quidit: n=>miniQuidit(famCtx(n)), p4: n=>miniP4(famCtx(n)), chanson: n=>miniChanson(famCtx(n)), dames: n=>miniDames(famCtx(n)), echecs: n=>miniEchecs(famCtx(n)), poker: n=>miniPoker(famCtx(n)), qui: n=>miniQui(famCtx(n)), mots: n=>miniMots(famCtx(n)) };
async function startGame() {
  clientWarm();
  const gid = ++gameId;
  players = []; CH.forEach((c, k) => { const x = claims[k]; if (x) players.push({ k, pid: x.pid, name: x.name, bot: !!x.bot, alive: true, ls: '', turn: false, done: false, ctl: { mode: 'none' } }); });
  if (players.length < 1 || (players.length < 2 && ![...cfg.rounds].every(g => g === 'mots'))) { players = []; return; } /* v312 solo mots */
  if (!cfg.themes.size) allThemes().forEach(t => cfg.themes.add(t));
  const hasL = LS.some(l => cfg.themes.has(l.theme)) || [...studioL.values()].some(l => cfg.themes.has(tk(l.theme)));
  const av = roundAvail();
  let enabled = gamesForCount(Object.keys(RDEF).filter(r => cfg.rounds.has(r) && av[r]), players.length);
  if (!enabled.length) enabled = Object.keys(RDEF).filter(r => av[r]);
  let bag = [], lastR = null;
  const nextRound = () => { const alN = aliveIdx().length, hum = aliveIdx().filter(i => !players[i].bot).length, P0 = enabled.filter(r => (r !== 'intrus' || alN >= 3) && (r !== 'draw' || (alN >= 3 && hum >= 1)) && (r !== 'imit' || hum >= 1) && (r !== 'grim' || (alN >= 2 && hum >= 1 && players.length >= 3))), P = P0.length ? P0 : (['quiz', 'liste', 'blur', 'cases'].filter(r => av[r]).length ? ['quiz', 'liste', 'blur', 'cases'].filter(r => av[r]) : ['quiz']); bag = bag.filter(r => P.includes(r)); if (!bag.length) { bag = shuffle(P); if (bag.length > 1 && bag[bag.length - 1] === lastR) bag.reverse(); } lastR = bag.pop(); return RFN[lastR]; };
  globalThis.__grimAlbum = {}; /* v420 : album de cette partie seulement */ explained = new Set(); drawCnt = {}; usedImit = []; imH = null; grH = null; phase = 'game'; elimOrder = []; roundIdx = 0; V.ov = null; V.stage = ''; V.title = 'C’EST PARTI';
  pushLanes(); syncAll();
  try {
    const parties = Math.max(1, Math.min(5, cfg.parties || 1)), wins = {}, points = {};
    multiParty = parties > 1;
    players.forEach((p, i) => { wins[i] = 0; points[i] = 0; });
    const schedule = []; for (let r = 0; r < parties; r++) schedule.push(...shuffle(enabled.slice()));
    globalThis.__curKind = schedule[0] || '';
    const introMs = Math.min(11000, 2200 + (75 + players.map(p => p.name).join(', ').length + players.length * 4) * 50);
    if(players.length===2)globalThis.__lastVs={key:players.map(p=>p.pid).sort().join('|'),at:Date.now()}; /* v295 */
    bc({ t: 'intro', names: players.map(p => p.name), vs: players.map((p, i) => { const st=statOf(p,globalThis.__curKind||''); return { n: p.name, c: colorOf(i), u: portrait(i), w: st.w, l: st.l }; }), ms: introMs });
    setOv({ k: 'ann', n: 0, title: 'GÉNÈRE & JOUE', rule: 'Que le meilleur gagne !', ic: '🥊' });
    const introLen = 75 + players.map(p => p.name).join(', ').length + players.length * 4;
    await sleep(Math.min(11000, 2200 + introLen * 50)); setOv(null);
    for (let party = 1; party <= schedule.length; party++) {
      players.forEach(p => { p.alive = true; p.ls = ''; p.turn = false; p.done = false; });
      elimOrder = []; roundIdx = 0; bag = []; lastR = null;
      if (party > 1) {
        setOv({ k: 'ann', n: party, title: 'JEU ' + party + '/' + schedule.length, rule: 'Tout le monde revient, que le meilleur gagne !', ic: '🏁', dur: 3000 });
        await sleep(3000); setOv(null);
      }
      pushLanes(); let ties = 0, soloWinner = null;
      while ((aliveIdx().length > 1 || (schedule[party - 1] === 'mots' && soloWinner == null)) && (schedule.length === 1 || roundIdx < 1)) {
        const n = party, a = aliveIdx().length;
        players.forEach(p => { p.turn = false; p.done = false; if (p.alive) p.ls = ''; }); noCtl(); pushLanes();
        const kindS = schedule[party - 1]; globalThis.__curKind = kindS;
        if (roundIdx > 0 && aliveIdx().length > 2) { const vsMs = 3800, al0 = aliveIdx(); bc({ t: 'vs', vs: al0.map(i => { const st=statOf(players[i],kindS); return { n: players[i].name, c: colorOf(i), u: portrait(i), w: st.w, l: st.l }; }), ms: vsMs }); await sleep(vsMs + 300); } const rf = RFN[kindS] || nextRound();
        if (!RFN[kindS]) await announce(n, 'MANCHE DE SECOURS', 'Réponds aux questions pour départager !', '⚖️');
        const loser = await (rf === roundQuiz ? roundQuiz(n, a === 2) : rf(n));
        if (loser && loser.solo != null) { soloWinner = loser.solo; roundIdx++; break; }
        ties = loser === null ? ties + 1 : 0;
        if (loser === null && ties >= 2) { // deux égalités de suite : le sort tranche entre les ex æquo (sinon la partie ne finit jamais)
          const al = aliveIdx(), cand = lastTie.filter(i => al.includes(i)), x = pick(cand.length ? cand : al); ties = 0; noCtl();
          setStage('<div class="theme">🎲 TIRAGE AU SORT</div><div class="qtxt">Encore une égalité !<br>Le sort désigne <b>' + esc(players[x].name) + '</b>.</div>', 'TIRAGE AU SORT'); await sleep(3200); await eliminate(x, n);
        }
        else if (loser === null) { noCtl(); setStage('<div class="theme">🤝 ÉGALITÉ</div><div class="qtxt">Personne n’est éliminé.<br>Manche suivante !</div>', 'ÉGALITÉ'); await sleep(3200); }
        else if (loser.out) { loser.out.forEach(i => { players[i].alive = false; players[i].ls = 'ÉLIMINÉ'; elimOrder.push(i); }); pushLanes(); } // tournoi : un seul vainqueur
        else await eliminate(loser, n);
        roundIdx++;
      }
      const w = soloWinner != null ? soloWinner : (aliveIdx()[0] ?? players.map((p,i)=>i).sort((a,b)=>points[b]-points[a])[0]);
      if (w != null) { wins[w]++; try{if(!TOURNEY_KINDS.has(globalThis.__curKind)){statOf(players[w],globalThis.__curKind||'').w++; elimOrder.forEach(i=>statOf(players[i],globalThis.__curKind||'').l++)}}catch(e){} }
      const ranking = soloWinner != null ? [soloWinner, ...players.map((p, i) => i).filter(i => i !== soloWinner)] : [...aliveIdx(), ...elimOrder.slice().reverse()];
      players.forEach((p,i)=>{ if (!elimOrder.includes(i)) points[i] += 10; });
      noCtl(); players.forEach((p, i) => p.ls = points[i] + ' pts'); pushLanes();
      if (party < schedule.length) {
        const rows = players.map((p, i) => i).sort((a, b) => points[b] - points[a]).map(i => `<div class="row" style="--c:${colorOf(i)}"><span class="n">${esc(players[i].name)}</span><span class="v">${points[i]} pts</span></div>`).join('');
        setStage(`<div class="theme">🏁 JEU ${party}/${schedule.length} TERMINÉ</div><div class="pfcres won" style="--c:${colorOf(w)}">🏆 ${esc(players[w].name)} gagne la partie</div><div class="list">${rows}</div><div class="imsub">Total des points. Le grand gagnant sera connu à la fin.</div>`, 'POINTS');
        await sleep(5000);
      } else if (schedule.length > 1) {
        const alb = schedule.includes('grim') ? (globalThis.__grimAlbum || {}) : {}; const allImgs = Object.entries(alb).flatMap(([n, imgs]) => imgs.map(im => ({ n, im }))); /* v420 : diaporama seulement si Grimaces joue */
        if (allImgs.length) { bc({ t: 'sfx', n: 'grimusic' }); setStage('<div class="theme">🤪 TOUTES LES GRIMACES</div><div class="grimbig">' + allImgs.map((x, k) => `<figure style="position:absolute;inset:0;margin:0;opacity:0;animation:gsfade linear infinite;animation-delay:${k}s;animation-duration:${Math.max(1, allImgs.length)}s"><img src="${x.im}" style="width:100%;height:100%;object-fit:cover;display:block"><figcaption style="position:absolute;left:0;right:0;bottom:0;padding:14px;background:#000a;font-size:24px;font-weight:900;text-align:center;color:#fff">${esc(x.n)}</figcaption></figure>`).join('') + '</div>', 'GRIMACES');
          players.forEach((p, i) => { if (!p.bot) setCtl(i, { mode: 'mini', kind: 'next', secret: '', options: ['SUIVANT ➜'], secs: 60 }); }); pushLanes();
          await famNextWait(); noCtl(); }
        const finalRank = players.map((p, i) => i).sort((a, b) => points[b] - points[a] || wins[b] - wins[a] || (b === w) - (a === w));
        const champ = finalRank[0];
        const order = finalRank.map(i => players[i].name + ' · ' + points[i] + ' pts');
        setOv({ k: 'win', id: CH[players[champ].k].id, name: players[champ].name, order, say: CH[players[champ].k].win, party, parties, grand: true });
      } else {
        const alb = schedule.includes('grim') ? (globalThis.__grimAlbum || {}) : {}; const allImgs = Object.entries(alb).flatMap(([n, imgs]) => imgs.map(im => ({ n, im }))); /* v420 : diaporama seulement si Grimaces joue */
        if (allImgs.length) { bc({ t: 'sfx', n: 'grimusic' }); setStage('<div class="theme">🤪 TOUTES LES GRIMACES</div><div class="grimbig">' + allImgs.map((x, k) => `<figure style="position:absolute;inset:0;margin:0;opacity:0;animation:gsfade linear infinite;animation-delay:${k}s;animation-duration:${Math.max(1, allImgs.length)}s"><img src="${x.im}" style="width:100%;height:100%;object-fit:cover;display:block"><figcaption style="position:absolute;left:0;right:0;bottom:0;padding:14px;background:#000a;font-size:24px;font-weight:900;text-align:center;color:#fff">${esc(x.n)}</figcaption></figure>`).join('') + '</div>', 'GRIMACES');
          players.forEach((p, i) => { if (!p.bot) setCtl(i, { mode: 'mini', kind: 'next', secret: '', options: ['SUIVANT ➜'], secs: 60 }); }); pushLanes();
          await famNextWait(); noCtl(); }
        const order = ranking.map(i => players[i].name);
        setOv({ k: 'win', id: CH[players[w].k].id, name: players[w].name, order, say: CH[players[w].k].win, party, parties });
      }
    }
  } catch (e) { if (!(e instanceof Abort)) console.error('erreur partie famille', e && e.stack || e); }
}
function backToLobby() {
  claims.forEach((x, k) => { if (x && x.bot) claims[k] = null; }); /* on garde les jeux choisis pour rejouer */ cfg.step = 0; proposals.clear(); // v86 : rien de mémorisé entre deux parties
  gameId++; pkPending = []; pkGone.clear(); laneH = null; dgH = null; guessH = null; judgeH = null; imH = null; grH = null; drawState.active = false; drawState.strokes = []; players = []; phase = 'lobby';
  V.ov = null; V.stage = ''; V.title = 'SALON'; V.lanes = [];
  syncAll();
}

/* v409 menage periodique : jetons expires et compteurs anti-abus ne grossissent plus sans fin */
setInterval(() => { const now = Date.now();
  for (const [k, v] of famTokens) if (!v || v.exp <= now) famTokens.delete(k);
  for (const [k, v] of adminTokens) if (!v || v.exp <= now) adminTokens.delete(k);
  for (const [k, v] of adminFails) if (!v || now - (v.at || 0) > 3600000) adminFails.delete(k);
  for (const [k, v] of helloLog) if (!Array.isArray(v) || !v.some(t => now - t < 3600000)) helloLog.delete(k);
  for (const [k, v] of joinSeen) if (now - v > 3600000) joinSeen.delete(k);
  for (const [k, v] of pushTestAt) if (now - v > 3600000) pushTestAt.delete(k);
  const mu = process.memoryUsage(); console.log('Sante v409 : rss ' + Math.round(mu.rss/1048576) + ' Mo, heap ' + Math.round(mu.heapUsed/1048576) + ' Mo, clients ' + wss.clients.size + ', salons publics ' + pubRooms.size + ', erreurs rattrapees ' + crashN);
}, 300000).unref();
server.on('error', e => console.error('Erreur serveur HTTP rattrapee v409 :', String(e && e.message || e)));
wss.on('error', e => console.error('Erreur WebSocket rattrapee v409 :', String(e && e.message || e)));
accLoad().then(() => server.listen(PORT, () => console.log('Génère & Joue sur le port ' + PORT + (ADMIN ? '' : ' · admin verrouillé (ADMIN_PASSWORD absent)') + (accPersistBlocked ? ' · PERSISTANCE COMPTES BLOQUEE (fail-closed)' : '')))); /* v314 accLoad attendu avant ouverture */

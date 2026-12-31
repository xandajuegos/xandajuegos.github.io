// Cuenta + progreso de Casi Perfecto (Torre Perfecta). Se enchufa a la API de XandA Juegos (misma cuenta que Casino Fortuna).
// Rutas (todas con sesión Bearer):
//   GET  /api/games/casi-perfecto/save            -> { exists, revision, updatedAt, firebaseUid, data }
//   PUT  /api/games/casi-perfecto/save            -> { baseRevision, force?, idToken?, data } -> { revision }   (409 conflict si otro dispositivo guardó antes)
//   POST /api/games/casi-perfecto/firebase-token  -> { customToken | null }  (para entrar a Firebase con la MISMA identidad en otro teléfono)
// Variables de entorno opcionales en Render (sin ellas todo funciona, pero el ranking/amigos quedan ligados a cada teléfono):
//   FIREBASE_SERVICE_ACCOUNT_JSON  = llave de cuenta de servicio del proyecto de Firebase (SECRETA; si no existe se prueba GOOGLE_SERVICE_ACCOUNT_JSON)
//   FIREBASE_PROJECT_ID            = id del proyecto de Firebase (si no se pone, se toma de la llave)
import { createSign, createVerify, X509Certificate } from 'node:crypto';

const b64url = (b) => Buffer.from(b).toString('base64url');
const MAX_BYTES = 300000;

/* ---------- limpieza del guardado: nunca se confía en el cliente ---------- */
const int = (v, max = 1e9) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.min(Math.max(n, 0), max) : 0; };
const str = (v, max = 60) => String(v ?? '').slice(0, max);
const strList = (v, n, max = 40) => (Array.isArray(v) ? v.slice(0, n).map((x) => str(x, max)) : []);
const bool = (v) => v === true;

export function cleanCpSave(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { const e = new Error('Guardado inválido.'); e.status = 400; e.code = 'invalid_save'; throw e; }
  if (Buffer.byteLength(JSON.stringify(raw)) > MAX_BYTES) { const e = new Error('El guardado es demasiado grande.'); e.status = 413; e.code = 'too_large'; throw e; }
  const best = {};
  for (const [k, v] of Object.entries(raw.best && typeof raw.best === 'object' ? raw.best : {}).slice(0, 60)) {
    if (/^[a-z0-9_-]{1,30}$/i.test(k)) best[k] = { score: int(v?.score), height: int(v?.height) };
  }
  const achievements = {};
  for (const [k, v] of Object.entries(raw.achievements && typeof raw.achievements === 'object' ? raw.achievements : {}).slice(0, 200)) {
    if (/^[a-z0-9_-]{1,40}$/i.test(k)) achievements[k] = v && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : !!v;
  }
  const small = (v, n) => (Array.isArray(v) ? JSON.parse(JSON.stringify(v.slice(0, n))) : []);   // regalos / amigos: listas acotadas (el tamaño total ya está limitado)
  /* misiones, racha y estadísticas de 1 vs 1 (todo acotado: el cliente nunca decide el formato) */
  const dayS = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '')) ? String(v) : '');
  const mlist = (v) => (Array.isArray(v) ? v.slice(0, 6).map((x) => ({
    id: str(x?.id, 40), type: str(x?.type, 20), tier: int(x?.tier, 2), goal: int(x?.goal, 1e6), reward: int(x?.reward, 1000), prog: int(x?.prog, 1e9), claimed: bool(x?.claimed)
  })) : []);
  const mraw = raw.missions && typeof raw.missions === 'object' && !Array.isArray(raw.missions) ? raw.missions : null;
  const missions = mraw ? {
    day: dayS(mraw.day), list: mlist(mraw.list), week: dayS(mraw.week), wlist: mlist(mraw.wlist),
    md: strList(mraw.md, 30, 30), mw: strList(mraw.mw, 30, 30), wd: strList(mraw.wd, 8, 12)
  } : null;
  const sraw = raw.streak && typeof raw.streak === 'object' ? raw.streak : {};
  const streak = { count: int(sraw.count, 100000), best: int(sraw.best, 100000), last: dayS(sraw.last) };
  const vraw = raw.vs && typeof raw.vs === 'object' ? raw.vs : {};
  const vs = { played: int(vraw.played, 1e7), wins: int(vraw.wins, 1e7), losses: int(vraw.losses, 1e7), draws: int(vraw.draws, 1e7), bestFloors: int(vraw.bestFloors, 100000) };
  const data = {
    coins: int(raw.coins), xp: int(raw.xp), selectedTheme: str(raw.selectedTheme, 30) || 'city',
    unlocked: strList(raw.unlocked, 60, 30), best, totalGames: int(raw.totalGames),
    reachedSpace: bool(raw.reachedSpace), reachedOlympus: bool(raw.reachedOlympus), perfectSpaceRun: bool(raw.perfectSpaceRun),
    username: str(raw.username, 16) || 'Usuario', nameKey: str(raw.nameKey, 60), avatar: int(raw.avatar, 200),
    unlockedAvatars: (Array.isArray(raw.unlockedAvatars) ? raw.unlockedAvatars.slice(0, 60).map((x) => int(x, 200)) : [0, 1, 2]),
    totalCoinsEarned: int(raw.totalCoinsEarned), everChangedAvatar: bool(raw.everChangedAvatar), everChangedUsername: bool(raw.everChangedUsername),
    achievements, friendId: str(raw.friendId, 30), friends: small(raw.friends, 200), gifts: small(raw.gifts, 100), giftMaps: strList(raw.giftMaps, 60, 30),
    missions, streak, vs
  };
  return data;
}

/* ---------- Firebase: verificar el idToken del jugador y firmar custom tokens ---------- */
function serviceAccount() {
  for (const k of ['FIREBASE_SERVICE_ACCOUNT_JSON', 'GOOGLE_SERVICE_ACCOUNT_JSON']) {
    try { const sa = JSON.parse(process.env[k] || ''); if (sa.client_email && sa.private_key) return sa; } catch { /* siguiente */ }
  }
  return null;
}
const projectId = () => process.env.FIREBASE_PROJECT_ID || serviceAccount()?.project_id || '';

let certs = { map: null, exp: 0 };
async function googleCerts() {
  if (certs.map && Date.now() < certs.exp) return certs.map;
  const r = await fetch('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com');
  if (!r.ok) throw new Error('certs ' + r.status);
  const m = Number(/max-age=(\d+)/.exec(r.headers.get('cache-control') || '')?.[1]) || 3600;
  certs = { map: await r.json(), exp: Date.now() + m * 1000 };
  return certs.map;
}

/** Devuelve el uid de Firebase si el idToken es auténtico; si no, null. */
export async function verifyFirebaseIdToken(idToken) {
  try {
    const pid = projectId();
    if (!pid || typeof idToken !== 'string' || idToken.length > 4000) return null;
    const [h, p, s] = idToken.split('.');
    const head = JSON.parse(Buffer.from(h, 'base64url').toString()), pay = JSON.parse(Buffer.from(p, 'base64url').toString());
    if (head.alg !== 'RS256') return null;
    const pem = (await googleCerts())[head.kid];
    if (!pem) return null;
    const ok = createVerify('RSA-SHA256').update(h + '.' + p).verify(new X509Certificate(pem).publicKey, Buffer.from(s, 'base64url'));
    const now = Math.floor(Date.now() / 1000);
    if (!ok || pay.aud !== pid || pay.iss !== 'https://securetoken.google.com/' + pid || pay.exp < now || pay.iat > now + 300 || !pay.sub) return null;
    return String(pay.sub);
  } catch { return null; }
}

function signCustomToken(uid) {
  const sa = serviceAccount(); if (!sa) return null;
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' + b64url(JSON.stringify({
    iss: sa.client_email, sub: sa.client_email, aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    iat: now, exp: now + 3000, uid
  }));
  return unsigned + '.' + createSign('RSA-SHA256').update(unsigned).sign(sa.private_key).toString('base64url');
}

/* ---------- rutas ---------- */
export default function casiPerfecto(app, { pool, requireAuth, wrap, fail, limiter }) {
  const BASE = '/api/games/casi-perfecto';
  const saveLimit = limiter({ max: 60, windowMs: 60000 });
  const tokenLimit = limiter({ max: 10, windowMs: 60000 });

  const describe = (r) => ({ exists: true, revision: Number(r.revision), updatedAt: r.updated_at, firebaseUid: r.firebase_uid || null, data: r.data });

  app.get(BASE + '/save', requireAuth, wrap(async (req, res) => {
    const r = (await pool.query('SELECT revision, data, firebase_uid, updated_at FROM cp_saves WHERE user_id = $1', [req.user.id])).rows[0];
    res.json(r ? describe(r) : { exists: false });
  }));

  app.put(BASE + '/save', requireAuth, saveLimit((r) => 'cps:' + r.ip), wrap(async (req, res) => {
    const { baseRevision = null, force = false } = req.body ?? {};
    let data;
    try { data = cleanCpSave(req.body?.data); } catch (e) { throw fail(e.status || 400, e.code || 'invalid_save', e.message); }
    const uid = req.body?.idToken ? await verifyFirebaseIdToken(req.body.idToken) : null;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const cur = (await client.query('SELECT revision, data, firebase_uid, updated_at FROM cp_saves WHERE user_id = $1 FOR UPDATE', [req.user.id])).rows[0];
      if (cur && !force && Number(baseRevision) !== Number(cur.revision)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: { code: 'conflict', message: 'Tu cuenta tiene un progreso más reciente guardado desde otro dispositivo.' }, current: describe(cur) });
      }
      // La identidad de Firebase solo se fija al crear la fila o cuando el jugador decide quedarse con este dispositivo (force)
      const setUid = uid && (!cur || force) ? uid : (cur?.firebase_uid || null);
      await client.query('SAVEPOINT u');
      let saved;
      try {
        saved = (await client.query(
          `INSERT INTO cp_saves (user_id, firebase_uid, data, revision, updated_at) VALUES ($1,$2,$3,1,now())
           ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, firebase_uid = EXCLUDED.firebase_uid, revision = cp_saves.revision + 1, updated_at = now()
           RETURNING revision, firebase_uid`, [req.user.id, setUid, data])).rows[0];
      } catch (e) {
        if (e.code !== '23505') throw e;
        await client.query('ROLLBACK TO SAVEPOINT u');          // esa identidad de Firebase ya pertenece a otra cuenta: se guarda sin ligarla
        saved = (await client.query(
          `INSERT INTO cp_saves (user_id, firebase_uid, data, revision, updated_at) VALUES ($1,$2,$3,1,now())
           ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, revision = cp_saves.revision + 1, updated_at = now()
           RETURNING revision, firebase_uid`, [req.user.id, cur?.firebase_uid || null, data])).rows[0];
      }
      await client.query('COMMIT');
      res.json({ revision: Number(saved.revision), firebaseUid: saved.firebase_uid || null });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { client.release(); }
  }));

  app.post(BASE + '/firebase-token', requireAuth, tokenLimit((r) => 'cpt:' + r.ip), wrap(async (req, res) => {
    const r = (await pool.query('SELECT firebase_uid FROM cp_saves WHERE user_id = $1', [req.user.id])).rows[0];
    if (!r?.firebase_uid) return res.json({ customToken: null, uid: null });
    let customToken = null;
    try { customToken = signCustomToken(r.firebase_uid); } catch (e) { console.warn('[casi-perfecto] custom token:', e.message); }
    res.json({ customToken, uid: r.firebase_uid });
  }));
}

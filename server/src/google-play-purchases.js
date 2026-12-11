// Verificación de compras de Google Play (monedas de Torre Perfecta / Casi Perfecto).
// Sin dependencias nuevas: usa solo Node (crypto + fetch) y el pool de PostgreSQL que ya tienes.
// Rutas:  GET  /api/purchases/health
//         POST /api/purchases/google/verify   { productId, purchaseToken, uid }
//         POST /api/purchases/google/confirm  { purchaseToken, uid }
// Variables de entorno en Render:
//   PLAY_PACKAGE_NAME            = el applicationId de la app (ej. com.xanda.torreperfecta)
//   GOOGLE_SERVICE_ACCOUNT_JSON  = contenido COMPLETO del .json de la cuenta de servicio (secreto)
import express from 'express';
import { createSign } from 'node:crypto';

/* Monedas por producto. DEBE coincidir con js/billing-config.js del juego. El cliente nunca decide cuántas monedas recibe. */
const CATALOG = {
  coins_3000: 3000,
  coins_6000: 6100,
  coins_10000: 10500,
  coins_15000: 18000,
};

const b64url = (b) => Buffer.from(b).toString('base64url');
let cached = { token: null, exp: 0 };

async function googleAccessToken() {
  if (cached.token && Date.now() < cached.exp - 60000) return cached.token;
  const sa = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '{}');
  if (!sa.client_email || !sa.private_key) throw new Error('Falta GOOGLE_SERVICE_ACCOUNT_JSON');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' + b64url(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/androidpublisher',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  }));
  const sig = createSign('RSA-SHA256').update(unsigned).sign(sa.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + sig }),
  });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error('token de Google: ' + (j.error_description || j.error || r.status));
  cached = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return cached.token;
}

async function getGoogleProductPurchase(packageName, productId, purchaseToken) {
  const at = await googleAccessToken();
  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`;
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + at } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error('Google respondió ' + r.status + ': ' + (j.error?.message || '')), { googleStatus: r.status });
  return j;
}

export default function playPurchases(pool) {
  const router = express.Router();
  const bad = (res, code, error) => res.status(code).json({ ok: false, error });
  const str = (v, max = 600) => typeof v === 'string' && v.length > 0 && v.length <= max;

  router.get('/health', (req, res) => res.json({ ok: true }));

  router.post('/google/verify', async (req, res) => {
    try {
      const { productId, purchaseToken, uid } = req.body || {};
      if (!str(productId, 80) || !str(purchaseToken) || !str(uid, 128)) return bad(res, 400, 'datos inválidos');
      const coins = CATALOG[productId];
      if (!coins) return bad(res, 400, 'producto desconocido');
      const packageName = process.env.PLAY_PACKAGE_NAME;
      if (!packageName) return bad(res, 500, 'servidor sin configurar');

      const prev = (await pool.query('SELECT uid, coins, delivered FROM play_purchases WHERE purchase_token = $1', [purchaseToken])).rows[0];
      if (prev) {
        if (prev.uid !== uid) return bad(res, 409, 'compra de otro usuario');
        return res.json({ ok: true, coins: prev.coins, delivered: prev.delivered });
      }

      const data = await getGoogleProductPurchase(packageName, productId, purchaseToken);
      if (data.purchaseState !== 0) return bad(res, 402, 'compra no completada');   // 0 = pagada, 1 = cancelada, 2 = pendiente
      if (data.productId && data.productId !== productId) return bad(res, 400, 'producto no coincide');

      await pool.query(
        `INSERT INTO play_purchases (purchase_token, order_id, product_id, uid, coins, test_purchase)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (purchase_token) DO NOTHING`,
        [purchaseToken, data.orderId || null, productId, uid, coins, data.purchaseType === 0]);
      res.json({ ok: true, coins, delivered: false });
    } catch (e) {
      console.error('[play] verify:', e.message);
      bad(res, 502, 'no se pudo verificar con Google');
    }
  });

  router.post('/google/confirm', async (req, res) => {
    try {
      const { purchaseToken, uid } = req.body || {};
      if (!str(purchaseToken) || !str(uid, 128)) return bad(res, 400, 'datos inválidos');
      const r = await pool.query('UPDATE play_purchases SET delivered = TRUE, delivered_at = NOW() WHERE purchase_token = $1 AND uid = $2', [purchaseToken, uid]);
      if (!r.rowCount) return bad(res, 404, 'orden no encontrada');
      res.json({ ok: true });
    } catch (e) { console.error('[play] confirm:', e.message); bad(res, 500, 'error'); }
  });

  return router;
}

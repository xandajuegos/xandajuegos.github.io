/* Récord global de Casi Perfecto por mapa, leído directo de Firestore
   (el mismo lugar donde el juego guarda los récords:
   leaderboards/<mapa>/entries/<uid>). Gratis y sin pasar por Render.
   Expone window.XA_CP.fetchMap(mapId) -> Promise<[{rank,name,avatar,score,country}]> */
import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.17.1/firebase-app.js';
import { getAuth, signInAnonymously } from 'https://www.gstatic.com/firebasejs/12.17.1/firebase-auth.js';
import { getFirestore, collection, query, orderBy, limit, getDocs } from 'https://www.gstatic.com/firebasejs/12.17.1/firebase-firestore.js';

const firebaseConfig = {
  apiKey: "AIzaSyC57xldG2n-Vp4JYXsIq0cZmExP_vOuvp4",
  authDomain: "casi-perfecto.firebaseapp.com",
  projectId: "casi-perfecto",
  storageBucket: "casi-perfecto.firebasestorage.app",
  messagingSenderId: "265418265090",
  appId: "1:265418265090:web:0cfeee09bdfb3803364d1b"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

async function read(mapId) {
  const q = query(collection(db, 'leaderboards', mapId, 'entries'), orderBy('score', 'desc'), limit(25));
  return getDocs(q);
}

async function fetchMap(mapId) {
  let snap;
  try {
    snap = await read(mapId);
  } catch (e) {
    // Si las reglas piden sesión, entramos como anónimo (igual que el juego) y reintentamos
    if (e && e.code === 'permission-denied') {
      await signInAnonymously(auth);
      snap = await read(mapId);
    } else throw e;
  }
  const out = [];
  snap.forEach((d) => {
    const x = d.data();
    out.push({ name: x.username || 'Usuario', avatarIndex: Number(x.avatar) || 0, score: Number(x.score) || 0 });
  });
  return out.map((p, i) => ({ rank: i + 1, name: p.name, avatarIndex: p.avatarIndex, score: p.score, country: '' }));
}

window.XA_CP = { fetchMap };
window.dispatchEvent(new Event('xa-cp-ready'));

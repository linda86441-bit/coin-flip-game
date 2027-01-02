// Vercel 서버 함수: 카드 대결 결과를 서버에서 정합니다. (브라우저에서 조작 불가)
// (파일 이름은 rps.js 그대로 둡니다. 화면이 /api/rps 로 요청합니다.)
// 위치: 프로젝트 맨 위 폴더의 api/rps.js  (src 폴더 안이 아님!)
// 필요한 설정: Vercel 환경변수 FIREBASE_SERVICE_ACCOUNT = 서비스 계정 키 JSON 파일의 전체 내용
const crypto = require('crypto');
const { initializeApp, getApps, cert } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');

const DAILY_GAMES = 3;

// 환급 배율: 승리 2배, 무승부 1배, 패배 0.5배 (소수점은 버림)
// 카드 3종(J < Q < K)에서 각자 한 장씩 무작위로 뽑아 높은 쪽이 이김 → 승·무·패가 정확히 1/3씩
const RANKS = ['J', 'Q', 'K'];
const refund = (outcome, bet) => (outcome === 'win' ? bet * 2 : outcome === 'draw' ? bet : Math.floor(bet * 0.5));
const today = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); // KST

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

let projectId = '';
function init() {
  if (getApps().length) return;
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) throw new HttpError(500, '서버 설정이 아직 끝나지 않았습니다. (FIREBASE_SERVICE_ACCOUNT)');
  const key = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  projectId = key.project_id;
  initializeApp({ credential: cert(key) });
}

// 로그인 확인: firebase-admin 의 인증 모듈(jwks-rsa/jose 충돌) 대신, 구글이 공개한 인증서로 직접 검증합니다.
let certCache = { certs: null, exp: 0 };
async function getCerts() {
  if (certCache.certs && Date.now() < certCache.exp) return certCache.certs;
  const r = await fetch('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com');
  if (!r.ok) throw new Error('인증서를 가져오지 못했습니다.');
  const certs = await r.json();
  const m = /max-age=(\d+)/.exec(r.headers.get('cache-control') || '');
  certCache = { certs, exp: Date.now() + (m ? Number(m[1]) : 3600) * 1000 };
  return certs;
}
async function verifyIdToken(token) {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('bad token');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  if (header.alg !== 'RS256') throw new Error('bad alg');
  const cert = (await getCerts())[header.kid];
  if (!cert) throw new Error('unknown kid');
  const ok = crypto.createVerify('RSA-SHA256').update(`${parts[0]}.${parts[1]}`).verify(cert, Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('bad signature');
  const now = Math.floor(Date.now() / 1000);
  if (!(payload.exp > now) || payload.iat > now + 300) throw new Error('expired');
  if (payload.aud !== projectId || payload.iss !== `https://securetoken.google.com/${projectId}`) throw new Error('wrong project');
  if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('no sub');
  return payload.sub;
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST 요청만 가능합니다.' });
  try {
    init();

    // 1) 로그인한 사람인지 확인
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!m) throw new HttpError(401, '로그인이 필요합니다.');
    let uid;
    try { uid = await verifyIdToken(m[1]); }
    catch (e) { throw new HttpError(401, '로그인 정보가 만료되었습니다. 새로고침 후 다시 로그인해 주십시오.'); }

    // 2) 입력 검사
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const bet = body.bet;
    if (!Number.isSafeInteger(bet) || bet < 1 || bet > 1e9) throw new HttpError(400, '베팅할 개수가 올바르지 않습니다.');
    // body.pick (고른 카드 위치)은 화면 연출용이라 결과에 쓰지 않습니다.

    // 3) 트랜잭션: 최신 값을 읽고 → 결과를 정하고 → 달러/횟수/내역을 한 번에 저장
    const db = getFirestore();
    const ref = db.doc(`users/${uid}`);
    const maint = await db.doc('config/maintenance').get();
    const maintenanceOn = maint.exists && maint.data().on === true;
    const postOnlySnap = await db.doc('config/postonly').get();
    const postOnlyOn = postOnlySnap.exists && postOnlySnap.data().on === true;
    const out = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HttpError(404, '계정 정보를 찾을 수 없습니다.');
      const d = snap.data();
      const isAdmin = d.isAdmin === true;
      if (maintenanceOn && !isAdmin) throw new HttpError(503, '시스템 점검 중입니다. 잠시 후 이용해 주십시오.');
      if (postOnlyOn && !isAdmin) throw new HttpError(503, '지금은 우체국만 이용할 수 있습니다.');
      const t = today();
      const games = d.lastPlayDate === t ? (d.remainingGames ?? DAILY_GAMES) : DAILY_GAMES;
      const stickers = d.gold ?? 0; // 저장 필드 이름은 gold 그대로 (화면에서만 '달러'로 표시)

      if (games <= 0) throw new HttpError(400, '오늘 남은 게임 횟수가 없습니다.');
      if (!isAdmin && bet > stickers) throw new HttpError(400, '달러가 부족합니다.');

      const me = crypto.randomInt(3);
      const dealer = crypto.randomInt(3);
      const outcome = me === dealer ? 'draw' : (me > dealer ? 'win' : 'lose');
      const payout = refund(outcome, bet);
      const delta = isAdmin ? 0 : payout - bet; // 베팅한 만큼 내고 환급을 받음 (승리 +베팅, 무승부 0, 패배 -절반)
      const newStickers = stickers + delta;
      const remainingGames = games - 1;

      tx.update(ref, { gold: newStickers, remainingGames, lastPlayDate: t });
      if (!isAdmin) {
        tx.set(db.collection('transfers').doc(), {
          type: 'card',
          uids: [uid],
          fromUid: uid,
          fromId: d.userId || '',
          outcome,
          player: RANKS[me],
          dealer: RANKS[dealer],
          bet,
          amount: delta,
          createdAt: FieldValue.serverTimestamp(),
        });
      }
      return { player: RANKS[me], dealer: RANKS[dealer], outcome, payout, delta, gold: newStickers, remainingGames };
    });

    return res.status(200).json(out);
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error('rps error:', e);
    return res.status(500).json({ error: '서버 오류가 발생했습니다. 잠시 후 다시 시도해 주십시오.' });
  }
};

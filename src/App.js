import React, { useState, useEffect } from 'react';
import { 
  signInWithEmailAndPassword, 
  signOut, 
  onAuthStateChanged 
} from 'firebase/auth';
import { 
  doc, 
  getDoc, 
  setDoc, 
  collection, 
  query, 
  where, 
  getDocs, 
  onSnapshot,
  runTransaction,
  orderBy,
  limit,
  startAfter,
  serverTimestamp
} from 'firebase/firestore';
import { getStorage, ref as storageRef, uploadBytes, getDownloadURL } from 'firebase/storage';
import { auth, db } from './firebase';
import { SHOP_ITEMS, itemLabel, usageOf, TICKET_ID, packOf, freeSendOf } from './shopItems';

// 시스템(관리자) 계정이 유저 대신 사용 처리할 수 있는 아이템
const SYSTEM_ITEMS = SHOP_ITEMS.filter((i) => i.usage === 'system');

// 인벤토리: { 아이템이름: 개수 } (예전 배열 형식도 자동 변환)
const toInv = (v) => Array.isArray(v)
  ? v.reduce((a, n) => ({ ...a, [n]: (a[n] || 0) + 1 }), {})
  : (v ?? {});

// 오류 안내 문구 (Firebase 사용량 초과 등)
const errMsg = (e) => {
  const code = e && e.code;
  if (code === 'resource-exhausted') return '접속자가 많아 지금은 처리할 수 없습니다. 잠시 후 다시 시도해 주십시오.';
  if (code === 'permission-denied') return '권한 오류가 발생했습니다. 새 버전이 배포된 직후라면 Ctrl+Shift+R(모바일은 페이지 새로고침) 후 다시 시도해 주십시오.';
  if (code === 'unavailable') return '네트워크 연결이 불안정합니다. 잠시 후 다시 시도해 주십시오.';
  return (e && e.message) || '알 수 없는 오류가 발생했습니다.';
};

// 달러 표시: 00개
const fmt = (n) => `$${(n || 0).toLocaleString()}`;

// 카드 대결: J < Q < K 세 종류만 사용하므로 승·무·패가 정확히 1/3씩입니다.
const OUTCOME_TEXT = { win: '승리', draw: '무승부', lose: '패배' };

// 내역 한 줄에 보여줄 문구/값/색상
const historyView = (h, myUid) => {
  const sent = h.fromUid === myUid;
  const qty = h.qty || 1;
  const stk = fmt(h.amount);
  switch (h.type) {
    case 'buy':
      return { label: `🛒 ${itemLabel(h.item)} ×${qty} 구매${packOf(h.item) > 1 ? ` (${qty * packOf(h.item)}개 지급)` : ''}`, value: h.amount > 0 ? `-${stk}` : '무료', color: '#CFE0FF' };
    case 'rps': {
      const o = h.outcome || (h.amount > 0 ? 'win' : h.amount < 0 ? 'lose' : 'draw');
      return {
        label: `🎮 가위바위보 · ${OUTCOME_TEXT[o]}`,
        value: o === 'draw' ? '±$0' : `${h.amount > 0 ? '+' : '-'}${fmt(Math.abs(h.amount || 0))}`,
        color: o === 'win' ? '#FBBF24' : o === 'lose' ? '#FF4D6D' : '#CFE0FF',
      };
    }
    case 'card': {
      const o = h.outcome || (h.amount > 0 ? 'win' : h.amount < 0 ? 'lose' : 'draw');
      return {
        label: `카드 대결 · ${OUTCOME_TEXT[o]}`,
        value: o === 'draw' ? '±$0' : `${h.amount > 0 ? '+' : '-'}${fmt(Math.abs(h.amount || 0))}`,
        color: o === 'win' ? '#FBBF24' : o === 'lose' ? '#FF4D6D' : '#CFE0FF',
      };
    }
    case 'flip': // 예전 동전 던지기 기록
      return {
        label: h.amount > 0 ? '🎲 동전 던지기 · 승리' : '🎲 동전 던지기 · 패배',
        value: `${h.amount > 0 ? '+' : '-'}${fmt(Math.abs(h.amount || 0))}`,
        color: h.amount > 0 ? '#FBBF24' : '#FF4D6D',
      };
    case 'use':
      return { label: `✓ ${itemLabel(h.item)} 사용`, value: `-${itemLabel(h.item)} ×${qty}`, color: '#9DB0D6' };
    case 'adminuse':
      return {
        label: sent ? `🛠 ${h.toId}의 ${itemLabel(h.item)} 사용 처리` : `✓ ${itemLabel(h.item)} 사용 처리됨 (시스템)`,
        value: `-${itemLabel(h.item)} ×${qty}`,
        color: '#9DB0D6',
      };
    case 'letter':
      return { label: `📮 ${h.toId}에게 편지 (${h.anon ? '익명' : '본인 이름'})`, value: `-${itemLabel(TICKET_ID)} ×1`, color: '#FF4D6D' };
    case 'grant':
      return { label: `${sent ? `🎁 ${h.toId}에게 달러 지급` : '🎁 달러 지급'}${h.reason ? ` (${h.reason})` : ''}`, value: `+${stk}`, color: '#FBBF24' };
    case 'item':
      return {
        label: sent ? `→ ${h.toId}에게 보냄` : `← ${h.fromId}에게 받음`,
        value: `${sent ? '-' : '+'}${itemLabel(h.item)} ×${qty}`,
        color: sent ? '#FF4D6D' : '#CFE0FF',
      };
    default: // 'gold' (달러 양도)
      return {
        label: sent ? `→ ${h.toId}에게 보냄` : `← ${h.fromId}에게 받음`,
        value: `${sent ? '-' : '+'}${stk}`,
        color: sent ? '#FF4D6D' : '#CFE0FF',
      };
  }
};

// 편지 글씨체 (id 는 firestore.rules 의 font 목록과 같게 유지)
const LETTER_FONTS = [
  { id: 'default', label: '기본', family: "'Pretendard', sans-serif", size: 14, weight: 300 },
  { id: 'myeongjo', label: '나눔명조', family: "'Nanum Myeongjo', serif", size: 14, weight: 400 },
  { id: 'pen', label: '나눔펜', family: "'Nanum Pen Script', cursive", size: 19, weight: 400 },
  { id: 'gaegu', label: '개구', family: "'Gaegu', cursive", size: 17, weight: 300 },
];
const letterTextStyle = (fontId) => {
  const f = LETTER_FONTS.find((x) => x.id === fontId) || LETTER_FONTS[0];
  return { color: '#E8EEFF', whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.7, fontWeight: f.weight, fontFamily: f.family, fontSize: `${f.size}px` };
};

// [관리자] 캐릭터 스티커 지급 항목
const GRANT_KINDS = [
  { id: 'log', label: '로그', amount: 10 },
  { id: 'event', label: '이벤트', amount: 30 },
  { id: 'report', label: '일일보고서', amount: 30, daily: true }, // 캐릭터당 하루 1회
];
// 이름의 첫 글자를 ㄱㄴㄷ 초성으로 (한글이 아니면 그대로)
const CHOSEONG = ['ㄱ', 'ㄲ', 'ㄴ', 'ㄷ', 'ㄸ', 'ㄹ', 'ㅁ', 'ㅂ', 'ㅃ', 'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅉ', 'ㅊ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'];
const CHOSEONG_GROUP = { 'ㄲ': 'ㄱ', 'ㄸ': 'ㄷ', 'ㅃ': 'ㅂ', 'ㅆ': 'ㅅ', 'ㅉ': 'ㅈ' };
const initialOf = (name) => {
  const c = (name || '').charCodeAt(0);
  if (c >= 0xAC00 && c <= 0xD7A3) {
    const cho = CHOSEONG[Math.floor((c - 0xAC00) / 588)];
    return CHOSEONG_GROUP[cho] || cho;
  }
  const ch = (name || '').charAt(0).toUpperCase();
  return ch || '#';
};

// 하루에 주어지는 게임 횟수
const DAILY_GAMES = 3;

// 오늘 날짜 문자열 (예: 2026-10-20) - 한국 시간(KST) 기준
const getTodayString = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);

// 전역 CSS (폰트, 레이아웃, 애니메이션)
const globalCss = `
@import url('https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/static/pretendard.css');
@import url('https://fonts.googleapis.com/css2?family=Gaegu:wght@300;400&family=Nanum+Myeongjo&family=Nanum+Pen+Script&display=swap');
body {
  margin: 0; background-attachment: fixed;
  background:
    radial-gradient(ellipse at 25% 0%, #33509F 0%, rgba(51,80,159,0) 55%),
    radial-gradient(ellipse at 90% 95%, #22388A 0%, rgba(34,56,138,0) 50%),
    #0B1330;
}
* { font-family: 'Pretendard', -apple-system, 'Segoe UI', 'Noto Sans KR', sans-serif; }
@keyframes handShake {
  0%, 100% { transform: translateY(0) rotate(0deg); }
  20% { transform: translateY(-14px) rotate(-8deg); }
  40% { transform: translateY(0) rotate(6deg); }
  60% { transform: translateY(-14px) rotate(-6deg); }
  80% { transform: translateY(0) rotate(4deg); }
}
@keyframes fadeUp { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
.hand-shake { animation: handShake 0.8s ease-in-out; }
@keyframes cardReveal { from { transform: rotateY(90deg); } to { transform: rotateY(0deg); } }
.card-reveal { animation: cardReveal 0.45s ease-out; }
.app { display: flex; flex-direction: column; align-items: stretch; gap: 12px; }
button { transition: transform .12s ease, filter .12s ease; }
button:not(:disabled):hover { filter: brightness(1.12); }
button:not(:disabled):active { transform: scale(.97); }
input:focus, select:focus { border-color: #CFE0FF !important; }
`;

// 편지 첨부 이미지는 Firebase Storage 에 원본 그대로 저장합니다.
const storage = getStorage(auth.app);
const IMAGE_MAX_BYTES = 10 * 1024 * 1024; // 한 장 최대 10MB
const IMAGE_MAX_COUNT = 5; // 편지 한 통에 최대 5장
const IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

// 편지에 첨부된 이미지를 보여 주고, 다운로드 버튼을 제공합니다.
const letterImageCache = new Map();
function LetterImage({ path, fallback, lazy }) {
  const [url, setUrl] = useState(letterImageCache.get(path) || '');
  const [state, setState] = useState(letterImageCache.has(path) ? 'done' : lazy ? 'idle' : 'loading');
  const [errCode, setErrCode] = useState('');
  const load = async () => {
    setState('loading');
    try {
      let u;
      try {
        u = await getDownloadURL(storageRef(storage, path));
      } catch (e1) {
        // 예전 방식으로 올린 이미지는 옛 경로에 있을 수 있음
        if (fallback && e1 && e1.code === 'storage/object-not-found') u = await getDownloadURL(storageRef(storage, fallback));
        else throw e1;
      }
      letterImageCache.set(path, u);
      setUrl(u);
      setState('done');
    } catch (e) {
      console.error('편지 이미지 불러오기 실패:', e);
      setErrCode((e && e.code) || 'unknown');
      setState(e && e.code === 'storage/object-not-found' ? 'none' : 'error');
    }
  };
  useEffect(() => {
    if (!lazy && state === 'loading') load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  if (state === 'idle') {
    return <button onClick={load} style={{ ...styles.logoutBtn, marginTop: '8px' }}>첨부 이미지 보기</button>;
  }
  if (state === 'loading') return <p style={{ fontSize: '12px', color: '#9DB0D6', margin: '8px 0 0' }}>이미지를 불러오는 중...</p>;
  if (state === 'none') return <p style={{ fontSize: '12px', color: '#9DB0D6', margin: '8px 0 0' }}>첨부 이미지를 찾을 수 없습니다.</p>;
  if (state === 'error') {
    return (
      <p style={{ fontSize: '12px', color: '#FF4D6D', margin: '8px 0 0' }}>
        이미지를 불러오지 못했습니다. <button onClick={load} style={{ ...styles.logoutBtn, marginLeft: '6px' }}>다시 시도</button>
        <span style={{ display: 'block', marginTop: '4px', fontSize: '11px', color: '#9DB0D6' }}>오류 코드: {errCode}</span>
      </p>
    );
  }
  return (
    <div style={{ marginTop: '10px' }}>
      <img src={url} alt="편지 첨부 이미지" style={{ maxWidth: '100%', borderRadius: '6px', display: 'block' }} />
      <a href={url} style={{ ...styles.logoutBtn, display: 'inline-block', marginTop: '8px', textDecoration: 'none' }}>
        원본 이미지 다운로드
      </a>
    </div>
  );
}

// 카드 한 장 (rank 가 없으면 뒷면)
function PlayingCard({ rank, selected, dim, shake, onClick, disabled }) {
  const up = !!rank;
  const Tag = onClick ? 'button' : 'div';
  const look = up
    ? { background: '#F3EBDD', color: rank === 'K' ? '#8B1E2D' : '#1A1F3A', fontFamily: "Georgia, 'Times New Roman', serif", fontSize: '40px', fontWeight: 700 }
    : { background: 'repeating-linear-gradient(45deg, rgba(201,162,75,0.22) 0 2px, transparent 2px 9px), linear-gradient(135deg, #0B1B3F, #16275A)', color: '#C9A24B', fontSize: '16px' };
  return (
    <Tag
      className={shake ? 'hand-shake' : up ? 'card-reveal' : ''}
      onClick={onClick}
      disabled={onClick ? disabled : undefined}
      style={{
        width: '64px', height: '92px', borderRadius: '8px', boxSizing: 'border-box', padding: 0,
        display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
        border: '2px solid #C9A24B', cursor: onClick && !disabled ? 'pointer' : 'default',
        opacity: dim ? 0.4 : 1, transition: 'opacity 0.2s, box-shadow 0.2s',
        boxShadow: selected ? '0 0 0 2px #C9A24B, 0 0 14px rgba(201,162,75,0.55)' : 'none',
        ...look,
      }}
    >
      {up ? rank : '◆'}
    </Tag>
  );
}

// 편지에 첨부된 이미지 여러 장 (lazy 면 버튼을 눌러야 불러옴)
function LetterImages({ id, base, names, lazy }) {
  const [open, setOpen] = useState(!lazy);
  if (!names || names.length === 0) return null;
  if (!open) {
    return <button onClick={() => setOpen(true)} style={{ ...styles.logoutBtn, marginTop: '8px' }}>첨부 이미지 보기 ({names.length}장)</button>;
  }
  return names.map((n) => <LetterImage key={n} path={`${base}/${n}`} fallback={`letterImages/${id}/${n}`} />);
}

export default function App() {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  // 현재 메뉴 탭: 'game' | 'shop' | 'transfer' | 'ranking'
  const [activeTab, setActiveTab] = useState('game');

  // 로그인 입력값
  const [inputId, setInputId] = useState('');
  const [inputPw, setInputPw] = useState('');

  // 유저 데이터
  const [gold, setGold] = useState(1000);
  const [remainingGames, setRemainingGames] = useState(5);
  const [inventory, setInventory] = useState({});
  const [lastPlayDate, setLastPlayDate] = useState('');
  const [isAdmin, setIsAdmin] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [buyQty, setBuyQty] = useState({});
  const [imgFailed, setImgFailed] = useState({}); // 이미지 파일이 없는 아이템 (이모지로 대체)

  // 날짜가 바뀌었으면 자동으로 하루 횟수로 초기화된 값으로 계산
  const currentRemaining = lastPlayDate === getTodayString() ? remainingGames : DAILY_GAMES;

  // 카드 대결 상태
  const [pickedCard, setPickedCard] = useState(1); // 내가 고른 카드 위치 (0~2, 연출용)
  const [betAmount, setBetAmount] = useState(5);
  const [isFlipping, setIsFlipping] = useState(false); // 게임 진행 중
  const [cardMine, setCardMine] = useState(null);
  const [cardDealer, setCardDealer] = useState(null);
  const [resultMessage, setResultMessage] = useState('');
  const [resultType, setResultType] = useState(''); // 'win' | 'draw' | 'lose'

  // 양도 서브 탭: 'gold' | 'item'
  const [transferType, setTransferType] = useState('gold');

  // 시스템(관리자) 전용: 유저의 아이템 사용 처리
  const [adminUseTarget, setAdminUseTarget] = useState('');
  const [adminUseItem, setAdminUseItem] = useState(SYSTEM_ITEMS.length > 0 ? SYSTEM_ITEMS[0].id : '');
  const [adminUseQty, setAdminUseQty] = useState(1);
  const [adminUseInfo, setAdminUseInfo] = useState('');

  // 달러 양도 상태
  const [targetUserId, setTargetUserId] = useState('');
  const [transferAmount, setTransferAmount] = useState(1);

  // 아이템 양도 상태
  const [targetItemUserId, setTargetItemUserId] = useState('');
  const [selectedItemToTransfer, setSelectedItemToTransfer] = useState('');
  const [transferItemQty, setTransferItemQty] = useState(1);

  // 상점 아이템 목록은 shopItems.js 에서 고칩니다
  // 판매 종료(ended: true)된 물건은 상점 맨 아래로 (각 묶음 안의 순서는 shopItems.js 순서 그대로)
  const shopItems = [...SHOP_ITEMS.filter((i) => !i.ended), ...SHOP_ITEMS.filter((i) => i.ended)];

  // 한글 아이디를 이메일 형식으로 변환
  const getFakeEmail = (id) => `${encodeURIComponent(id.trim())}@mygame.com`;

  // 로그인 상태 감지 및 DB 조회 (없으면 자동 생성)
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
      if (currentUser) {
        setUser(currentUser);
        setLoadError(false);
        try {
          const userDocRef = doc(db, 'users', currentUser.uid);
          const userDoc = await getDoc(userDocRef);
          
          const displayId = currentUser.email ? decodeURIComponent(currentUser.email.split('@')[0]) : '';

          const today = getTodayString();

          if (userDoc.exists()) {
            const data = userDoc.data();
            setGold(data.gold ?? 1000);
            setInventory(toInv(data.inventory));
            setIsAdmin(data.isAdmin === true);

            // 오늘 던진 기록이 있으면 저장된 횟수, 날짜가 바뀌었으면 하루 횟수 (초기화는 서버가 던질 때 처리)
            setRemainingGames(data.lastPlayDate === today ? (data.remainingGames ?? DAILY_GAMES) : DAILY_GAMES);
            setLastPlayDate(today);
          } else {
            // 문서가 없으면 기본값으로 자동 생성
            await setDoc(userDocRef, {
              userId: displayId,
              gold: 1000,
              remainingGames: DAILY_GAMES,
              lastPlayDate: today,
              inventory: {}
            });
            setGold(1000);
            setRemainingGames(DAILY_GAMES);
            setLastPlayDate(today);
            setInventory({});
          }
        } catch (error) {
          console.error("데이터 불러오기 에러:", error);
          setLoadError(true);
        }
      } else {
        setUser(null);
      }
      setLoading(false);
    });
    return () => unsubscribe();
  }, []);

  // 로그인 처리
  const handleLoginSubmit = async (e) => {
    e.preventDefault();
    if (!inputId || !inputPw) {
      alert('아이디와 비밀번호를 모두 입력해 주십시오.');
      return;
    }

    const fakeEmail = getFakeEmail(inputId);

    try {
      await signInWithEmailAndPassword(auth, fakeEmail, inputPw);
    } catch (error) {
      alert('로그인 실패: 등록되지 않은 아이디이거나 비밀번호가 틀렸습니다.');
    }
  };

  // 로그아웃
  const handleLogout = async () => {
    await signOut(auth);
    setInputId('');
    setInputPw('');
  };

  // 카드 대결: 결과는 서버(/api/rps)가 정합니다 (브라우저에서 조작 불가)
  const handleCardDuel = async () => {
    if (isFlipping) return;
    if (currentRemaining <= 0) {
      alert('오늘 남은 게임 횟수가 없습니다!');
      return;
    }
    const bet = Math.floor(Number(betAmount));
    if (!bet || bet <= 0 || (!isAdmin && bet > gold)) {
      alert('베팅할 금액을 다시 확인해 주십시오.');
      return;
    }

    setIsFlipping(true);
    setResultMessage('');
    setResultType('');
    setCardMine(null);
    setCardDealer(null);

    try {
      const idToken = await user.getIdToken();
      const request = fetch('/api/rps', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({ bet, pick: pickedCard })
      }).then(async (resp) => {
        const body = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(body.error || '서버와 연결하지 못했습니다. 잠시 후 다시 시도해 주십시오.');
        return body;
      });
      // 카드가 흔들리는 연출(0.8초)과 서버 응답을 함께 기다림
      const [data] = await Promise.all([request, new Promise((r) => setTimeout(r, 800))]);

      const vs = `나 ${data.player} · 딜러 ${data.dealer}`;
      const change = data.delta > 0 ? `+${fmt(data.delta)}` : data.delta < 0 ? `-${fmt(Math.abs(data.delta))}` : '변동 없음';
      const tail = isAdmin ? '' : ` → ${change}`;
      if (data.outcome === 'win') setResultMessage(`승리 · ${vs} · 2배 환급${tail}`);
      else if (data.outcome === 'draw') setResultMessage(`무승부 · ${vs} · 1배 환급${tail}`);
      else setResultMessage(`패배 · ${vs} · 0.5배 환급${tail}`);
      setResultType(data.outcome);
      setCardMine(data.player);
      setCardDealer(data.dealer);
      setGold(data.gold);
      setRemainingGames(data.remainingGames);
      setLastPlayDate(getTodayString());
    } catch (error) {
      console.error('카드 대결 실패:', error);
      alert(`게임을 진행하지 못했습니다. 달러와 횟수는 그대로입니다.\n${errMsg(error)}`);
    }
    setIsFlipping(false);
  };

  // 아이템 구매 로직 (저장된 최신 달러/아이템을 읽어서 계산 → 다른 사람에게 받은 것이 덮어써지지 않음)
  const handleBuyItem = async (item, qty = 1) => {
    if (item.ended) { alert('판매가 종료된 아이템입니다.'); return; }
    const totalPrice = item.price * qty;
    if (!isAdmin && gold < totalPrice) {
      alert('달러가 부족합니다!');
      return;
    }

    try {
      const userDocRef = doc(db, 'users', user.uid);
      const displayId = user.email ? decodeURIComponent(user.email.split('@')[0]) : '';
      let result = null;
      await runTransaction(db, async (transaction) => {
        const snap = await transaction.get(userDocRef);
        if (!snap.exists()) throw new Error('내 계정 정보를 찾을 수 없습니다.');
        const data = snap.data();
        const nowGold = data.gold ?? 0;
        if (!isAdmin && nowGold < totalPrice) throw new Error('달러가 부족합니다!');
        const inv = toInv(data.inventory);
        const newGold = isAdmin ? nowGold : nowGold - totalPrice;
        const newInventory = { ...inv, [item.id]: (inv[item.id] || 0) + qty * packOf(item.id) };

        const logRef = doc(collection(db, 'transfers'));
        transaction.update(userDocRef, { gold: newGold, inventory: newInventory, lastLogId: logRef.id });
        transaction.set(logRef, {
          type: 'buy',
          uids: [user.uid],
          fromUid: user.uid,
          fromId: displayId,
          item: item.id,
          qty,
          amount: isAdmin ? 0 : totalPrice,
          createdAt: serverTimestamp()
        });
        result = { newGold, newInventory };
      });
      setGold(result.newGold);
      setInventory(result.newInventory);
      alert(`[${item.name}] ${qty}개를 성공적으로 구매하셨습니다!${packOf(item.id) > 1 ? ` (${qty * packOf(item.id)}개 지급)` : ''}`);
    } catch (error) {
      console.error('구매 저장 실패:', error);
      alert(`구매에 실패했습니다. 달러는 차감되지 않았습니다.\n${errMsg(error)}`);
    }
  };

  // 달러 양도(송금) 로직
  const handleTransferGold = async (e) => {
    e.preventDefault();
    const cleanTargetId = targetUserId.trim();

    if (!cleanTargetId) {
      alert('상대방 아이디를 입력해 주십시오.');
      return;
    }

    const currentDisplayId = user && user.email ? decodeURIComponent(user.email.split('@')[0]) : '';
    if (cleanTargetId === currentDisplayId) {
      alert('본인 계정으로는 달러를 보낼 수 없습니다.');
      return;
    }

    if (transferAmount <= 0 || (!isAdmin && transferAmount > gold)) {
      alert('양도할 금액을 다시 확인해 주십시오.');
      return;
    }

    try {
      const q = query(collection(db, 'users'), where('userId', '==', cleanTargetId));
      const querySnapshot = await getDocs(q);

      if (querySnapshot.empty) {
        alert('존재하지 않는 상대방 아이디입니다.');
        return;
      }

      const targetDoc = querySnapshot.docs[0];
      const targetDocRef = targetDoc.ref;
      const myDocRef = doc(db, 'users', user.uid);

      let goldAfter = null;
      await runTransaction(db, async (transaction) => {
        const myDoc = await transaction.get(myDocRef);
        if (!myDoc.exists()) throw new Error("내 계정 정보를 찾을 수 없습니다.");

        const myData = myDoc.data();
        if (!isAdmin && (myData.gold ?? 0) < transferAmount) {
          throw new Error("달러가 부족합니다.");
        }

        const targetData = targetDoc.data();
        const newMyGold = isAdmin ? (myData.gold ?? 0) : (myData.gold ?? 0) - transferAmount;
        const newTargetGold = (targetData.gold ?? 0) + transferAmount;

        const logRef = doc(collection(db, 'transfers'));
        if (!isAdmin) transaction.update(myDocRef, { gold: newMyGold, lastLogId: logRef.id });
        transaction.update(targetDocRef, { gold: newTargetGold });
        transaction.set(logRef, {
          type: isAdmin ? 'grant' : 'gold',
          uids: [user.uid, targetDoc.id],
          fromUid: user.uid,
          fromId: currentDisplayId,
          toUid: targetDoc.id,
          toId: cleanTargetId,
          amount: transferAmount,
          createdAt: serverTimestamp()
        });

        goldAfter = newMyGold;
      });
      if (goldAfter !== null) setGold(goldAfter);

      alert(`[${cleanTargetId}] 님에게 ${fmt(transferAmount)}를 성공적으로 전달했습니다!`);
      setTargetUserId('');
    } catch (error) {
      console.error("달러 양도 실패:", error);
      alert(`달러 양도 실패: ${errMsg(error)}`);
    }
  };

  // 아이템 양도 로직
  const handleTransferItem = async (e) => {
    e.preventDefault();
    const cleanTargetId = targetItemUserId.trim();

    if (!cleanTargetId) {
      alert('상대방 아이디를 입력해 주십시오.');
      return;
    }

    if (!selectedItemToTransfer) {
      alert('양도할 아이템을 선택해 주십시오.');
      return;
    }

    const qty = Math.floor(Number(transferItemQty));
    if (!qty || qty < 1 || qty > 99) {
      alert('양도할 개수를 1~99 사이로 입력해 주십시오.');
      return;
    }
    if (!freeSendOf(selectedItemToTransfer) && ticketCount < 1) {
      alert(`아이템을 양도하려면 ${itemLabel(TICKET_ID)} 1개가 필요합니다. 상점에서 구매해 주십시오.`);
      return;
    }
    if (qty > maxSendable(selectedItemToTransfer)) {
      alert(selectedItemToTransfer === TICKET_ID
        ? `${itemLabel(TICKET_ID)}을(를) 보낼 때는 수수료로 쓸 ${itemLabel(TICKET_ID)} 1개가 남아 있어야 합니다.`
        : '보유한 개수보다 많이 보낼 수 없습니다.');
      return;
    }

    const currentDisplayId = user && user.email ? decodeURIComponent(user.email.split('@')[0]) : '';
    if (cleanTargetId === currentDisplayId) {
      alert('본인 계정으로는 아이템을 보낼 수 없습니다.');
      return;
    }

    try {
      const q = query(collection(db, 'users'), where('userId', '==', cleanTargetId));
      const querySnapshot = await getDocs(q);

      if (querySnapshot.empty) {
        alert('존재하지 않는 상대방 아이디입니다.');
        return;
      }

      const targetDoc = querySnapshot.docs[0];
      const targetDocRef = targetDoc.ref;
      const myDocRef = doc(db, 'users', user.uid);

      let invAfter = null;
      await runTransaction(db, async (transaction) => {
        const myDoc = await transaction.get(myDocRef);
        if (!myDoc.exists()) throw new Error("내 계정 정보를 찾을 수 없습니다.");

        const myData = myDoc.data();
        const myInv = toInv(myData.inventory);
        if ((myInv[selectedItemToTransfer] || 0) < qty) {
          throw new Error("보유한 개수가 부족합니다.");
        }
        const targetInv = toInv(targetDoc.data().inventory);
        const newMyInv = { ...myInv, [selectedItemToTransfer]: myInv[selectedItemToTransfer] - qty };
        // 양도할 때마다 전달권 1개 사용
        if (!freeSendOf(selectedItemToTransfer)) newMyInv[TICKET_ID] = (newMyInv[TICKET_ID] || 0) - 1;
        if ((newMyInv[TICKET_ID] || 0) < 0) {
          throw new Error(`아이템을 양도하려면 ${itemLabel(TICKET_ID)} 1개가 필요합니다.`);
        }
        const newTargetInv = { ...targetInv, [selectedItemToTransfer]: (targetInv[selectedItemToTransfer] || 0) + qty };

        const logRef = doc(collection(db, 'transfers'));
        transaction.update(myDocRef, { inventory: newMyInv, lastLogId: logRef.id });
        transaction.update(targetDocRef, { inventory: newTargetInv });
        transaction.set(logRef, {
          type: 'item',
          uids: [user.uid, targetDoc.id],
          fromUid: user.uid,
          fromId: currentDisplayId,
          toUid: targetDoc.id,
          toId: cleanTargetId,
          item: selectedItemToTransfer,
          qty,
          createdAt: serverTimestamp()
        });

        invAfter = newMyInv;
      });
      if (invAfter !== null) setInventory(invAfter);

      alert(`[${cleanTargetId}] 님에게 [${itemLabel(selectedItemToTransfer)}] ${qty}개를 전달했습니다!${freeSendOf(selectedItemToTransfer) ? '' : ` (${itemLabel(TICKET_ID)} 1개 사용)`}`);
      setTargetItemUserId('');
      setSelectedItemToTransfer('');
      setTransferItemQty(1);
    } catch (error) {
      console.error("아이템 양도 실패:", error);
      alert(`아이템 양도 실패: ${errMsg(error)}`);
    }
  };

  // 아이템 사용: 개수 1 차감 + 사용 기록 저장 (되돌릴 수 없음)
  const handleUseItem = async (itemName) => {
    if ((inventory[itemName] || 0) < 1) return;
    if (!window.confirm(`[${itemLabel(itemName)}] 1개를 사용하시겠습니까?\n사용하면 되돌릴 수 없습니다.`)) return;

    try {
      const myDocRef = doc(db, 'users', user.uid);
      const currentDisplayId = user.email ? decodeURIComponent(user.email.split('@')[0]) : '';
      let invAfter = null;
      await runTransaction(db, async (transaction) => {
        const myDoc = await transaction.get(myDocRef);
        if (!myDoc.exists()) throw new Error('내 계정 정보를 찾을 수 없습니다.');
        const myInv = toInv(myDoc.data().inventory);
        if ((myInv[itemName] || 0) < 1) throw new Error('보유하지 않은 아이템입니다.');
        const newInv = { ...myInv, [itemName]: myInv[itemName] - 1 };

        const logRef = doc(collection(db, 'transfers'));
        transaction.update(myDocRef, { inventory: newInv, lastLogId: logRef.id });
        transaction.set(logRef, {
          type: 'use',
          uids: [user.uid],
          fromUid: user.uid,
          fromId: currentDisplayId,
          item: itemName,
          qty: 1,
          createdAt: serverTimestamp()
        });
        invAfter = newInv;
      });
      if (invAfter !== null) setInventory(invAfter);
      alert(`[${itemLabel(itemName)}]을(를) 사용했습니다.`);
    } catch (error) {
      console.error('아이템 사용 실패:', error);
      alert(`아이템 사용 실패: ${errMsg(error)}`);
    }
  };

  // [시스템 전용] 유저가 가진 아이디로 문서를 찾음
  const findUserByLoginId = async (loginId) => {
    const snap = await getDocs(query(collection(db, 'users'), where('userId', '==', loginId)));
    return snap.empty ? null : snap.docs[0];
  };

  // [시스템 전용] 유저의 보유 아이템 조회
  const handleAdminLookup = async () => {
    const id = adminUseTarget.trim();
    if (!id) { alert('유저 아이디를 입력해 주십시오.'); return; }
    try {
      const d = await findUserByLoginId(id);
      if (!d) { setAdminUseInfo('존재하지 않는 아이디입니다.'); return; }
      const inv = toInv(d.data().inventory);
      setAdminUseInfo(`${id}님 보유: ${SYSTEM_ITEMS.map((i) => `${i.name} ×${inv[i.id] || 0}`).join(' · ')}`);
    } catch (error) {
      setAdminUseInfo(`조회 실패: ${errMsg(error)}`);
    }
  };

  // [시스템 전용] 유저의 아이템을 사용 처리 (개수 차감 + 사용 처리 기록)
  const handleAdminUse = async (e) => {
    e.preventDefault();
    if (!isAdmin) return;
    const id = adminUseTarget.trim();
    if (!id) { alert('유저 아이디를 입력해 주십시오.'); return; }
    if (!adminUseItem) { alert('사용 처리할 아이템을 선택해 주십시오.'); return; }
    const qty = Math.floor(Number(adminUseQty));
    if (!qty || qty < 1 || qty > 99) { alert('개수를 1~99 사이로 입력해 주십시오.'); return; }
    const adminLoginId = user.email ? decodeURIComponent(user.email.split('@')[0]) : '';
    if (id === adminLoginId) { alert('본인 계정의 아이템은 처리할 수 없습니다.'); return; }
    if (!window.confirm(`${id}님의 [${itemLabel(adminUseItem)}] ${qty}개를 사용 처리하시겠습니까?\n되돌릴 수 없습니다.`)) return;

    try {
      const targetDoc = await findUserByLoginId(id);
      if (!targetDoc) { alert('존재하지 않는 아이디입니다.'); return; }
      const targetRef = targetDoc.ref;
      await runTransaction(db, async (transaction) => {
        const snap = await transaction.get(targetRef);
        if (!snap.exists()) throw new Error('상대 계정 정보를 찾을 수 없습니다.');
        const inv = toInv(snap.data().inventory);
        const have = inv[adminUseItem] || 0;
        if (have < qty) throw new Error(`상대가 보유한 개수(${have}개)보다 많이 처리할 수 없습니다.`);

        const logRef = doc(collection(db, 'transfers'));
        transaction.update(targetRef, { inventory: { ...inv, [adminUseItem]: have - qty }, lastLogId: logRef.id });
        transaction.set(logRef, {
          type: 'adminuse',
          uids: [user.uid, targetDoc.id],
          fromUid: user.uid,
          fromId: adminLoginId,
          toUid: targetDoc.id,
          toId: id,
          item: adminUseItem,
          qty,
          createdAt: serverTimestamp()
        });
      });
      alert(`${id}님의 [${itemLabel(adminUseItem)}] ${qty}개를 사용 처리했습니다.`);
      setAdminUseInfo('');
      setAdminUseQty(1);
    } catch (error) {
      console.error('사용 처리 실패:', error);
      alert(`사용 처리 실패: ${errMsg(error)}`);
    }
  };

  const setQty = (id, v) =>
    setBuyQty((prev) => ({ ...prev, [id]: Math.min(99, Math.max(1, Math.floor(v) || 1)) }));

  // 내역 (최근 40건씩 읽어 4건씩 페이지로 보여주고, 끝에서 다음을 누르면 이어서 불러옴)
  const HISTORY_VIEW = 4; // 화면에 한 페이지로 보여주는 개수
  const PAGER_GROUP = 10; // 페이지 번호를 한 묶음에 보여주는 개수
  const HISTORY_PAGE = HISTORY_VIEW * PAGER_GROUP; // 서버에서 한 번에 읽어오는 개수 (번호 한 묶음 분량)
  const [history, setHistory] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyMoreLoading, setHistoryMoreLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [historyCursor, setHistoryCursor] = useState(null);
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [historyPage, setHistoryPage] = useState(1);
  const [sidePanel, setSidePanel] = useState('info'); // 'info' | 'history'

  const loadHistory = async (more = false) => {
    if (!user) return 0;
    if (more) setHistoryMoreLoading(true);
    else { setHistoryLoading(true); setHistoryPage(1); }
    setHistoryError('');
    let fetched = 0;
    try {
      const constraints = [
        where('uids', 'array-contains', user.uid),
        orderBy('createdAt', 'desc'),
      ];
      if (more && historyCursor) constraints.push(startAfter(historyCursor));
      constraints.push(limit(HISTORY_PAGE));

      const snap = await getDocs(query(collection(db, 'transfers'), ...constraints));
      const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      fetched = rows.length;
      setHistory((prev) => (more ? [...prev, ...rows] : rows));
      setHistoryCursor(snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : historyCursor);
      setHistoryHasMore(snap.docs.length === HISTORY_PAGE);
    } catch (error) {
      console.error('내역 불러오기 실패:', error);
      setHistoryError(error && error.code === 'failed-precondition' ? 'index' : 'error');
    }
    setHistoryLoading(false);
    setHistoryMoreLoading(false);
    return fetched;
  };

  // 페이지 계산 (한 묶음에 번호 4개씩 보여줌)
  const historyTotalPages = Math.max(1, Math.ceil(history.length / HISTORY_VIEW));
  const pagerStart = Math.floor((historyPage - 1) / PAGER_GROUP) * PAGER_GROUP + 1;
  const pagerNumbers = Array.from({ length: PAGER_GROUP }, (_, i) => pagerStart + i).filter((n) => n <= historyTotalPages);
  const historyCanNext = historyPage < historyTotalPages || historyHasMore;

  const goPrevPage = () => setHistoryPage((p) => Math.max(1, p - 1));
  const goNextPage = async () => {
    if (historyPage < historyTotalPages) {
      setHistoryPage((p) => p + 1);
    } else if (historyHasMore) {
      // 읽어둔 내역을 다 봤으면 다음 내역을 이어서 불러온 뒤 넘어감
      const added = await loadHistory(true);
      if (added > 0) setHistoryPage((p) => p + 1);
    }
  };

  useEffect(() => {
    if (sidePanel === 'history') loadHistory(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sidePanel, user]);

  // 🔔︎ 알림함: 양도/지급을 받으면 보낸 사람과 항목을 보여줌. 읽음 시각은 서버(mailbox/{uid})에 저장되어 기기끼리 공유됨
  const [mailRows, setMailRows] = useState([]);
  const [mailLetters, setMailLetters] = useState([]);
  const [mailSeen, setMailSeen] = useState(null); // null = 아직 불러오는 중
  const [mailOpen, setMailOpen] = useState(false);
  const MAIL_VIEW = 5; // 한 페이지에 보여주는 알림 수
  const MAIL_GROUP = 10; // 페이지 번호 한 묶음
  const MAIL_FETCH = 50; // 더 불러올 때 한 번에 읽는 수
  const [mailPage, setMailPage] = useState(1);
  const [mailExtra, setMailExtra] = useState([]);
  const [mailLiveLast, setMailLiveLast] = useState(null);
  const [mailCursor, setMailCursor] = useState(null);
  const [mailHasMore, setMailHasMore] = useState(false);
  const [mailMoreLoading, setMailMoreLoading] = useState(false);

  useEffect(() => {
    if (!user) { setMailRows([]); setMailLetters([]); setMailSeen(null); setMailOpen(false); setMailExtra([]); setMailPage(1); return undefined; }
    const unsubSeen = onSnapshot(doc(db, 'mailbox', user.uid), async (snap) => {
      if (snap.exists()) {
        setMailSeen(snap.data().seenAt || 0);
      } else {
        // 처음 사용하는 계정: 예전 내역이 한꺼번에 알림으로 뜨지 않도록 지금부터 기록
        const now = Date.now();
        setMailSeen(now);
        try { await setDoc(doc(db, 'mailbox', user.uid), { seenAt: now }); } catch (e) { console.error(e); }
      }
    }, (err) => { console.error('알림 상태 확인 실패:', err); setMailSeen(Date.now()); });
    const q = query(
      collection(db, 'transfers'),
      where('uids', 'array-contains', user.uid),
      orderBy('createdAt', 'desc'),
      limit(20)
    );
    const unsubRows = onSnapshot(q, (snap) => {
      setMailLiveLast(snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null);
      setMailHasMore(snap.docs.length === 20);
      setMailRows(
        snap.docs.map((d) => ({ id: d.id, ...d.data() }))
          .filter((h) => h.toUid === user.uid && ['gold', 'grant', 'item'].includes(h.type)
            && h.createdAt && h.createdAt.toMillis)
      );
    }, (err) => { console.error('알림 확인 실패:', err); });
    // 받은 편지도 알림에 표시 (최근 10통)
    const unsubLetters = onSnapshot(query(
      collection(db, 'letters'),
      where('toUid', '==', user.uid),
      orderBy('createdAt', 'desc'),
      limit(10)
    ), (snap) => {
      setMailLetters(snap.docs
        .map((d) => ({ id: `letter_${d.id}`, type: 'letter', fromId: d.data().fromName, body: d.data().body, font: d.data().font, createdAt: d.data().createdAt, toUid: user.uid }))
        .filter((h) => h.createdAt && h.createdAt.toMillis));
    }, (err) => { console.error('편지 알림 확인 실패:', err); });
    return () => { unsubSeen(); unsubRows(); unsubLetters(); };
  }, [user]);

  const mailIsMine = (h) => h.toUid === user.uid && ['gold', 'grant', 'item'].includes(h.type) && h.createdAt && h.createdAt.toMillis;
  const mailBase = [...mailRows, ...mailLetters].sort((a, b) => b.createdAt.toMillis() - a.createdAt.toMillis());
  const mailAll = [...mailBase, ...mailExtra.filter((x) => !mailBase.some((r) => r.id === x.id))];
  // 🛠 시스템 점검 모드: 켜져 있으면 관리자만 이용 가능
  const [maintenance, setMaintenance] = useState(false);
  const [showAdminLogin, setShowAdminLogin] = useState(false);
  useEffect(() => {
    const unsub = onSnapshot(doc(db, 'config', 'maintenance'),
      (snap) => setMaintenance(snap.exists() && snap.data().on === true),
      (err) => { console.error('점검 상태 확인 실패:', err); });
    return () => unsub();
  }, []);

  // 📮 우체국 전용 모드: 켜져 있으면 일반 유저는 우체국(편지)만 이용 가능하고, 편지에 전달권이 필요 없음
  const [postOnly, setPostOnly] = useState(false);
  useEffect(() => {
    const unsub = onSnapshot(doc(db, 'config', 'postonly'),
      (snap) => setPostOnly(snap.exists() && snap.data().on === true),
      (err) => { console.error('우체국 전용 상태 확인 실패:', err); });
    return () => unsub();
  }, []);
  const lockOther = postOnly && !isAdmin;
  useEffect(() => { if (lockOther) setActiveTab('post'); }, [lockOther]);

  const togglePostOnly = async () => {
    const next = !postOnly;
    if (!window.confirm(next
      ? '우체국 전용 모드를 켭니다.\n관리자를 제외한 모든 이용자는 편지 보내기·받기만 할 수 있고, 편지에 전달권이 필요 없어집니다. 계속하시겠습니까?'
      : '우체국 전용 모드를 끄고 모든 기능을 다시 열겠습니까?')) return;
    try {
      await setDoc(doc(db, 'config', 'postonly'), { on: next });
    } catch (e) {
      console.error(e);
      alert(errMsg(e));
    }
  };

  const toggleMaintenance = async () => {
    const next = !maintenance;
    if (!window.confirm(next
      ? '점검 모드를 켭니다.\n관리자를 제외한 모든 이용자가 이용할 수 없게 됩니다. 계속하시겠습니까?'
      : '점검 모드를 끄고 이용자의 접속을 다시 허용하시겠습니까?')) return;
    try {
      await setDoc(doc(db, 'config', 'maintenance'), { on: next });
    } catch (e) {
      console.error(e);
      alert(errMsg(e));
    }
  };

  const mailUnread = mailSeen === null ? [] : mailBase.filter((h) => h.createdAt.toMillis() > mailSeen);
  const mailTotalPages = Math.max(1, Math.ceil(mailAll.length / MAIL_VIEW));
  const mailPageNow = Math.min(mailPage, mailTotalPages);
  const mailShown = mailAll.slice((mailPageNow - 1) * MAIL_VIEW, mailPageNow * MAIL_VIEW);
  const mailPagerStart = Math.floor((mailPageNow - 1) / MAIL_GROUP) * MAIL_GROUP + 1;
  const mailPagerNumbers = Array.from({ length: MAIL_GROUP }, (_, i) => mailPagerStart + i).filter((n) => n <= mailTotalPages);
  const mailCanNext = mailPageNow < mailTotalPages || mailHasMore;

  // 읽어둔 알림을 다 봤으면 이어서 불러옴 (내가 받은 것만 골라내므로 비어 있으면 몇 번 더 읽음)
  const loadMoreMail = async () => {
    let cursor = mailCursor || mailLiveLast;
    let more = mailHasMore;
    let added = 0;
    setMailMoreLoading(true);
    try {
      for (let i = 0; i < 4 && more && added === 0; i += 1) {
        const snap = await getDocs(query(
          collection(db, 'transfers'),
          where('uids', 'array-contains', user.uid),
          orderBy('createdAt', 'desc'),
          startAfter(cursor),
          limit(MAIL_FETCH)
        ));
        const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter(mailIsMine);
        if (snap.docs.length > 0) cursor = snap.docs[snap.docs.length - 1];
        more = snap.docs.length === MAIL_FETCH;
        added += rows.length;
        if (rows.length > 0) setMailExtra((prev) => [...prev, ...rows]);
      }
    } catch (e) { console.error('알림 더 불러오기 실패:', e); more = false; }
    setMailCursor(cursor);
    setMailHasMore(more);
    setMailMoreLoading(false);
    return added;
  };

  const goMailPrev = () => setMailPage((p) => Math.max(1, p - 1));
  const goMailNext = async () => {
    if (mailPageNow < mailTotalPages) setMailPage(mailPageNow + 1);
    else if (mailHasMore) {
      const added = await loadMoreMail();
      if (added > 0) setMailPage(mailPageNow + 1);
    }
  };

  const markMailRead = async () => {
    let latest = mailSeen || 0;
    mailBase.forEach((h) => { const t = h.createdAt.toMillis(); if (t > latest) latest = t; });
    try { await setDoc(doc(db, 'mailbox', user.uid), { seenAt: latest }); } catch (e) { console.error(e); }
  };

  const toggleMail = () => {
    if (mailOpen) { setMailOpen(false); } else { setMailOpen(true); }
  };

  // 📮 우체국 (편지 전달): 편지를 보낼 때 전달권 1개가 자동으로 사용됨
  const LETTER_MAX = 1000;
  const LETTER_VIEW = 5;
  const LETTER_GROUP = 10;
  const LETTER_FETCH = 50;
  const [postView, setPostView] = useState('write'); // 'write' | 'inbox'
  const [letterTo, setLetterTo] = useState('');
  const [letterBody, setLetterBody] = useState('');
  const [letterAnon, setLetterAnon] = useState(true);
  const [letterFont, setLetterFont] = useState('default');
  const [letterFiles, setLetterFiles] = useState([]); // 첨부할 원본 파일들 [{ file, preview }]
  const [letterImageBusy, setLetterImageBusy] = useState(false);

  const clearLetterFiles = () => {
    letterFiles.forEach((f) => URL.revokeObjectURL(f.preview));
    setLetterFiles([]);
  };

  const removeLetterFile = (idx) => {
    const target = letterFiles[idx];
    if (target) URL.revokeObjectURL(target.preview);
    setLetterFiles(letterFiles.filter((_, i) => i !== idx));
  };

  const handlePickLetterImage = (e) => {
    const picked = Array.from(e.target.files || []);
    e.target.value = '';
    if (picked.length === 0) return;
    const room = IMAGE_MAX_COUNT - letterFiles.length;
    if (picked.length > room) alert(`이미지는 최대 ${IMAGE_MAX_COUNT}장까지 첨부할 수 있습니다. 앞에서부터 ${room}장만 추가합니다.`);
    const added = [];
    for (const file of picked.slice(0, Math.max(room, 0))) {
      if (!IMAGE_TYPES[file.type]) { alert(`${file.name}: PNG, JPG, GIF, WEBP 이미지만 첨부할 수 있습니다.`); continue; }
      if (file.size > IMAGE_MAX_BYTES) { alert(`${file.name}: 10MB 이하의 이미지만 첨부할 수 있습니다.`); continue; }
      added.push({ file, preview: URL.createObjectURL(file) });
    }
    if (added.length) setLetterFiles([...letterFiles, ...added]);
  };
  const [letterSending, setLetterSending] = useState(false);
  const [letters, setLetters] = useState([]);
  const [letterLoading, setLetterLoading] = useState(false);
  const [letterMoreLoading, setLetterMoreLoading] = useState(false);
  const [letterError, setLetterError] = useState('');
  const [letterCursor, setLetterCursor] = useState(null);
  const [letterHasMore, setLetterHasMore] = useState(false);
  const [letterPage, setLetterPage] = useState(1);

  // [관리자 전용] 모든 편지 기록 (보낸 사람 포함)
  const [allLetters, setAllLetters] = useState([]);
  const [allLoading, setAllLoading] = useState(false);
  const [allMoreLoading, setAllMoreLoading] = useState(false);
  const [allError, setAllError] = useState('');
  const [allCursor, setAllCursor] = useState(null);
  const [allHasMore, setAllHasMore] = useState(false);
  const [allPage, setAllPage] = useState(1);

  const loadAllLetters = async (more = false) => {
    if (!user || !isAdmin) return 0;
    if (more) setAllMoreLoading(true);
    else { setAllLoading(true); setAllPage(1); }
    setAllError('');
    let fetched = 0;
    try {
      const constraints = [where('type', '==', 'letter'), orderBy('createdAt', 'desc')];
      if (more && allCursor) constraints.push(startAfter(allCursor));
      constraints.push(limit(LETTER_FETCH));
      const snap = await getDocs(query(collection(db, 'transfers'), ...constraints));
      const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      fetched = rows.length;
      setAllLetters((prev) => (more ? [...prev, ...rows] : rows));
      setAllCursor(snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : allCursor);
      setAllHasMore(snap.docs.length === LETTER_FETCH);
    } catch (e) {
      console.error('전체 편지 기록 불러오기 실패:', e);
      setAllError(e && e.code === 'failed-precondition' ? 'index' : 'error');
    }
    setAllLoading(false);
    setAllMoreLoading(false);
    return fetched;
  };

  const allTotalPages = Math.max(1, Math.ceil(allLetters.length / LETTER_VIEW));
  const allPageNow = Math.min(allPage, allTotalPages);
  const allShown = allLetters.slice((allPageNow - 1) * LETTER_VIEW, allPageNow * LETTER_VIEW);
  const allPagerStart = Math.floor((allPageNow - 1) / LETTER_GROUP) * LETTER_GROUP + 1;
  const allPagerNumbers = Array.from({ length: LETTER_GROUP }, (_, i) => allPagerStart + i).filter((n) => n <= allTotalPages);
  const allCanNext = allPageNow < allTotalPages || allHasMore;
  const goAllPrev = () => setAllPage((p) => Math.max(1, p - 1));
  const goAllNext = async () => {
    if (allPageNow < allTotalPages) setAllPage(allPageNow + 1);
    else if (allHasMore) {
      const added = await loadAllLetters(true);
      if (added > 0) setAllPage(allPageNow + 1);
    }
  };

  const loadLetters = async (more = false) => {
    if (!user) return 0;
    if (more) setLetterMoreLoading(true);
    else { setLetterLoading(true); setLetterPage(1); }
    setLetterError('');
    let fetched = 0;
    try {
      const constraints = [where('toUid', '==', user.uid), orderBy('createdAt', 'desc')];
      if (more && letterCursor) constraints.push(startAfter(letterCursor));
      constraints.push(limit(LETTER_FETCH));
      const snap = await getDocs(query(collection(db, 'letters'), ...constraints));
      const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      fetched = rows.length;
      setLetters((prev) => (more ? [...prev, ...rows] : rows));
      setLetterCursor(snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : letterCursor);
      setLetterHasMore(snap.docs.length === LETTER_FETCH);
    } catch (e) {
      console.error('편지 불러오기 실패:', e);
      setLetterError(e && e.code === 'failed-precondition' ? 'index' : 'error');
    }
    setLetterLoading(false);
    setLetterMoreLoading(false);
    return fetched;
  };

  const letterTotalPages = Math.max(1, Math.ceil(letters.length / LETTER_VIEW));
  const letterPageNow = Math.min(letterPage, letterTotalPages);
  const letterShown = letters.slice((letterPageNow - 1) * LETTER_VIEW, letterPageNow * LETTER_VIEW);
  const letterPagerStart = Math.floor((letterPageNow - 1) / LETTER_GROUP) * LETTER_GROUP + 1;
  const letterPagerNumbers = Array.from({ length: LETTER_GROUP }, (_, i) => letterPagerStart + i).filter((n) => n <= letterTotalPages);
  const letterCanNext = letterPageNow < letterTotalPages || letterHasMore;
  const goLetterPrev = () => setLetterPage((p) => Math.max(1, p - 1));
  const goLetterNext = async () => {
    if (letterPageNow < letterTotalPages) setLetterPage(letterPageNow + 1);
    else if (letterHasMore) {
      const added = await loadLetters(true);
      if (added > 0) setLetterPage(letterPageNow + 1);
    }
  };

  // 내가 보낸 편지 (내가 남긴 발송 기록에서 불러옵니다)
  const [sentLetters, setSentLetters] = useState([]);
  const [sentLoading, setSentLoading] = useState(false);
  const [sentMoreLoading, setSentMoreLoading] = useState(false);
  const [sentError, setSentError] = useState('');
  const [sentCursor, setSentCursor] = useState(null);
  const [sentHasMore, setSentHasMore] = useState(false);
  const [sentPage, setSentPage] = useState(1);

  const loadSentLetters = async (more = false) => {
    if (!user) return 0;
    if (more) setSentMoreLoading(true);
    else { setSentLoading(true); setSentPage(1); }
    setSentError('');
    let fetched = 0;
    try {
      const constraints = [where('uids', 'array-contains', user.uid), where('type', '==', 'letter'), orderBy('createdAt', 'desc')];
      if (more && sentCursor) constraints.push(startAfter(sentCursor));
      constraints.push(limit(LETTER_FETCH));
      const snap = await getDocs(query(collection(db, 'transfers'), ...constraints));
      const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      fetched = rows.length;
      setSentLetters((prev) => (more ? [...prev, ...rows] : rows));
      setSentCursor(snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : sentCursor);
      setSentHasMore(snap.docs.length === LETTER_FETCH);
    } catch (e) {
      console.error('보낸 편지 불러오기 실패:', e);
      setSentError(e && e.code === 'failed-precondition' ? 'index' : 'error');
    }
    setSentLoading(false);
    setSentMoreLoading(false);
    return fetched;
  };

  const sentTotalPages = Math.max(1, Math.ceil(sentLetters.length / LETTER_VIEW));
  const sentPageNow = Math.min(sentPage, sentTotalPages);
  const sentShown = sentLetters.slice((sentPageNow - 1) * LETTER_VIEW, sentPageNow * LETTER_VIEW);
  const sentPagerStart = Math.floor((sentPageNow - 1) / LETTER_GROUP) * LETTER_GROUP + 1;
  const sentPagerNumbers = Array.from({ length: LETTER_GROUP }, (_, i) => sentPagerStart + i).filter((n) => n <= sentTotalPages);
  const sentCanNext = sentPageNow < sentTotalPages || sentHasMore;
  const goSentPrev = () => setSentPage((p) => Math.max(1, p - 1));
  const goSentNext = async () => {
    if (sentPageNow < sentTotalPages) setSentPage(sentPageNow + 1);
    else if (sentHasMore) {
      const added = await loadSentLetters(true);
      if (added > 0) setSentPage(sentPageNow + 1);
    }
  };

  useEffect(() => {
    if (activeTab === 'post' && postView === 'sent') loadSentLetters(false);
    if (activeTab === 'post' && postView === 'inbox') loadLetters(false);
    if (activeTab === 'post' && postView === 'all') loadAllLetters(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, postView, user]);

  const handleSendLetter = async () => {
    if (letterSending || letterImageBusy) return;
    const toId = letterTo.trim();
    const body = letterBody.trim();
    const myId = user && user.email ? decodeURIComponent(user.email.split('@')[0]) : '';
    const myTickets = (inventory && inventory[TICKET_ID]) || 0;
    if (!toId) { alert('받는 사람 아이디를 입력해 주십시오.'); return; }
    if (toId === myId) { alert('본인에게는 편지를 보낼 수 없습니다.'); return; }
    if (!body) { alert('편지 내용을 입력해 주십시오.'); return; }
    if (body.length > LETTER_MAX) { alert(`편지는 ${LETTER_MAX}자까지 쓸 수 있습니다.`); return; }
    if (!postOnly && myTickets < 1) {
      alert(`편지를 보내려면 ${itemLabel(TICKET_ID)} 1개가 필요합니다. 상점에서 구매해 주십시오.`);
      return;
    }
    if (!window.confirm(`[${toId}] 님에게 ${letterAnon ? '익명' : '본인 이름'}으로 편지를 보냅니다.\n${postOnly ? '' : `${itemLabel(TICKET_ID)} 1개가 사용되며 `}되돌릴 수 없습니다. 보내시겠습니까?`)) return;

    setLetterSending(true);
    try {
      const targetDoc = await findUserByLoginId(toId);
      if (!targetDoc) { alert('존재하지 않는 상대방 아이디입니다.'); setLetterSending(false); return; }
      const myDocRef = doc(db, 'users', user.uid);
      const logRef = doc(collection(db, 'transfers')); // 편지·이미지 경로에 같이 쓰는 번호
      let imageNames = [];
      if (letterFiles.length > 0) {
        // 이미지를 먼저 올립니다 (원본 그대로)
        imageNames = letterFiles.map((f, i) => `${i + 1}.${IMAGE_TYPES[f.file.type]}`);
        setLetterImageBusy(true);
        try {
          await Promise.all(letterFiles.map((f, i) =>
            uploadBytes(storageRef(storage, `letterImages/${targetDoc.id}/${logRef.id}/${imageNames[i]}`), f.file, {
              contentType: f.file.type,
              contentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(f.file.name)}`,
            })
          ));
        } finally {
          setLetterImageBusy(false);
        }
      }
      let invAfter = null;
      await runTransaction(db, async (transaction) => {
        let newInv = null;
        if (!postOnly) {
          const mySnap = await transaction.get(myDocRef);
          if (!mySnap.exists()) throw new Error('내 계정 정보를 찾을 수 없습니다.');
          const myInv = toInv(mySnap.data().inventory);
          if ((myInv[TICKET_ID] || 0) < 1) throw new Error(`편지를 보내려면 ${itemLabel(TICKET_ID)} 1개가 필요합니다.`);
          newInv = { ...myInv, [TICKET_ID]: myInv[TICKET_ID] - 1 };
          transaction.update(myDocRef, { inventory: newInv, lastLogId: logRef.id });
        }
        // 보낸 사람 기록 (받는 사람은 읽을 수 없음)
        transaction.set(logRef, {
          type: 'letter',
          ...(imageNames.length ? { hasImage: true, imageNames, imageDir: `letterImages/${targetDoc.id}/${logRef.id}` } : {}),
          uids: [user.uid],
          fromUid: user.uid,
          fromId: myId,
          toId,
          anon: letterAnon,
          body,
          createdAt: serverTimestamp()
        });
        // 받는 사람이 읽는 편지 (보낸 사람 정보는 이름 또는 '익명'만 담김)
        transaction.set(doc(db, 'letters', logRef.id), {
          toUid: targetDoc.id,
          fromName: letterAnon ? '익명' : myId,
          body,
          font: letterFont,
          ...(imageNames.length ? { hasImage: true, imageNames } : {}),
          logId: logRef.id,
          createdAt: serverTimestamp()
        });
        invAfter = newInv;
      });
      if (invAfter !== null) setInventory(invAfter);
      alert(`[${toId}] 님에게 편지를 보냈습니다.${postOnly ? '' : ` (${itemLabel(TICKET_ID)} 1개 사용)`}`);
      setLetterBody('');
      setLetterTo('');
      setLetterFont('default');
      clearLetterFiles();
    } catch (error) {
      console.error('편지 보내기 실패:', error);
      alert(`편지 보내기 실패: ${errMsg(error)}`);
    }
    setLetterSending(false);
  };

  // 🎁 [관리자] 캐릭터별 스티커 지급: 로그 / 이벤트 / 일일보고서를 체크하고 한 번에 지급
  const [grantChars, setGrantChars] = useState([]);
  const [grantLoading, setGrantLoading] = useState(false);
  const [grantError, setGrantError] = useState('');
  const [grantLoadedAt, setGrantLoadedAt] = useState(0);
  const [grantSearch, setGrantSearch] = useState('');
  const [grantPick, setGrantPick] = useState({}); // { uid: ['log', 'event', 'report'] }
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantMode, setGrantMode] = useState('check'); // 'check' 체크 지급 | 'custom' 개수 직접 지정
  const [customPick, setCustomPick] = useState({}); // { uid: true }
  const [customAmount, setCustomAmount] = useState('');
  const [customReason, setCustomReason] = useState('');

  const loadGrantChars = async (force = false) => {
    if (!user || !isAdmin) return;
    if (!force && grantChars.length > 0 && Date.now() - grantLoadedAt < 60000) return;
    setGrantLoading(true);
    setGrantError('');
    try {
      const snap = await getDocs(collection(db, 'users'));
      const rows = snap.docs
        .filter((d) => d.data().isAdmin !== true && d.data().userId)
        .map((d) => ({ uid: d.id, userId: d.data().userId, lastReportDay: d.data().lastReportDay || '' }))
        .sort((a, b) => a.userId.localeCompare(b.userId, 'ko'));
      setGrantChars(rows);
      setGrantLoadedAt(Date.now());
    } catch (e) {
      console.error('캐릭터 목록 불러오기 실패:', e);
      setGrantError('error');
    }
    setGrantLoading(false);
  };

  useEffect(() => {
    if (isAdmin && activeTab === 'transfer' && transferType === 'gold') loadGrantChars(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin, activeTab, transferType, user]);

  const toggleGrantPick = (uid, kind) => {
    setGrantPick((prev) => {
      const cur = prev[uid] || [];
      const next = cur.includes(kind) ? cur.filter((k) => k !== kind) : [...cur, kind];
      const copy = { ...prev };
      if (next.length === 0) delete copy[uid]; else copy[uid] = next;
      return copy;
    });
  };

  const grantSum = (kinds) => kinds.reduce((s, k) => s + (GRANT_KINDS.find((g) => g.id === k)?.amount || 0), 0);
  const grantPickCount = Object.keys(grantPick).length;
  const grantPickTotal = Object.values(grantPick).reduce((s, kinds) => s + grantSum(kinds), 0);

  // 캐릭터 목록 (ㄱㄴㄷ 순, 검색 포함). mode 'check': 항목 체크 / 'custom': 지급 대상만 선택
  const renderGrantList = (mode) => (
    <>
              <input
                type="text"
                value={grantSearch}
                onChange={(e) => setGrantSearch(e.target.value)}
                placeholder="캐릭터 이름 검색"
                style={{ ...styles.input, padding: '10px', fontSize: '14px', marginBottom: '10px' }}
              />

              <div style={{ maxHeight: '420px', overflowY: 'auto', border: '1px solid rgba(160,190,255,0.2)', borderRadius: '4px' }}>
                {grantLoading && grantChars.length === 0 ? (
                  <p style={{ ...styles.subText, textAlign: 'center', padding: '16px' }}>불러오는 중...</p>
                ) : grantError ? (
                  <p style={{ ...styles.subText, textAlign: 'center', color: '#FF4D6D', padding: '16px' }}>
                    목록을 불러오지 못했습니다. 잠시 후 다시 시도해 주십시오.
                  </p>
                ) : (() => {
                  const q = grantSearch.trim();
                  const list = grantChars.filter((c) => !q || c.userId.includes(q));
                  if (list.length === 0) {
                    return <p style={{ ...styles.subText, textAlign: 'center', padding: '16px' }}>캐릭터가 없습니다.</p>;
                  }
                  let lastInitial = '';
                  return list.map((c) => {
                    const ini = initialOf(c.userId);
                    const head = ini !== lastInitial;
                    lastInitial = ini;
                    const picked = grantPick[c.uid] || [];
                    const reportDone = c.lastReportDay === getTodayString();
                    return (
                      <div key={c.uid}>
                        {head && (
                          <div style={{ padding: '4px 12px', fontSize: '12px', fontWeight: '800', color: '#CFE0FF', background: 'rgba(160,190,255,0.12)' }}>{ini}</div>
                        )}
                        <div style={{ padding: '10px 12px', borderBottom: '1px solid rgba(160,190,255,0.12)', textAlign: 'left' }}>
                          <div style={{ fontSize: '14px', fontWeight: '700', color: '#FFFFFF', marginBottom: '6px', wordBreak: 'break-all' }}>{c.userId}</div>
                          {mode === 'custom' ? (
                            <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13px', color: '#CFE0FF', cursor: grantBusy ? 'not-allowed' : 'pointer' }}>
                              <input
                                type="checkbox"
                                checked={!!customPick[c.uid]}
                                disabled={grantBusy}
                                onChange={() => toggleCustomPick(c.uid)}
                              />
                              선택
                            </label>
                          ) : (
                          <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
                              {GRANT_KINDS.map((g) => {
                                const disabled = grantBusy || (g.daily && reportDone);
                                return (
                                  <label key={g.id} style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '13px', color: disabled ? '#6B7BA6' : '#CFE0FF', cursor: disabled ? 'not-allowed' : 'pointer' }}>
                                    <input
                                      type="checkbox"
                                      checked={picked.includes(g.id)}
                                      disabled={disabled}
                                      onChange={() => toggleGrantPick(c.uid, g.id)}
                                    />
                                    {g.label} +{g.amount}
                                    {g.daily && reportDone && <span style={{ fontSize: '11px' }}>(오늘 완료)</span>}
                                  </label>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  });
                })()}
              </div>
    </>
  );

  const toggleCustomPick = (uid) => setCustomPick((prev) => {
    const copy = { ...prev };
    if (copy[uid]) delete copy[uid]; else copy[uid] = true;
    return copy;
  });
  const customPickCount = Object.keys(customPick).length;

  // 개수와 사유를 직접 정해서 여러 명에게 지급
  const handleCustomGrant = async () => {
    if (grantBusy) return;
    const amount = Number(customAmount);
    const reason = customReason.trim();
    const byUid = new Map(grantChars.map((c) => [c.uid, c]));
    const targets = Object.keys(customPick).filter((uid) => byUid.has(uid)).map((uid) => byUid.get(uid));
    if (targets.length === 0) { alert('지급할 유저를 선택해 주십시오.'); return; }
    if (!Number.isInteger(amount) || amount < 1 || amount > 100000) { alert('지급할 금액은 1 이상의 정수로 입력해 주십시오.'); return; }
    if (reason.length > 40) { alert('사유는 40자까지 입력할 수 있습니다.'); return; }
    if (!window.confirm(`${targets.length}명에게 ${fmt(amount)}씩 지급합니다. (합계 ${fmt(targets.length * amount)})\n사유: ${reason || '(없음)'}\n\n${targets.map((t) => t.userId).join(', ')}\n\n지급하시겠습니까? 되돌릴 수 없습니다.`)) return;

    setGrantBusy(true);
    const myId = user && user.email ? decodeURIComponent(user.email.split('@')[0]) : '';
    const okNames = [];
    const failList = [];
    for (const c of targets) {
      const name = c.userId;
      try {
        const targetRef = doc(db, 'users', c.uid);
        await runTransaction(db, async (transaction) => {
          const snap = await transaction.get(targetRef);
          if (!snap.exists()) throw new Error('계정을 찾을 수 없습니다.');
          const d = snap.data();
          transaction.update(targetRef, { gold: (d.gold ?? 0) + amount });
          transaction.set(doc(collection(db, 'transfers')), {
            type: 'grant',
            uids: [user.uid, c.uid],
            fromUid: user.uid,
            fromId: myId,
            toUid: c.uid,
            toId: d.userId,
            amount,
            ...(reason ? { reason } : {}),
            createdAt: serverTimestamp()
          });
        });
        okNames.push(name);
      } catch (e) {
        console.error('지급 실패:', name, e);
        failList.push(`${name}: ${e && e.message ? e.message : errMsg(e)}`);
      }
    }
    setGrantBusy(false);
    // 지급이 끝난 유저는 선택을 풀고, 실패한 유저만 선택 상태로 남겨 다시 시도하기 쉽게 함
    const doneUids = new Set(targets.filter((t) => okNames.includes(t.userId)).map((t) => t.uid));
    setCustomPick((prev) => {
      const copy = { ...prev };
      doneUids.forEach((uid) => { delete copy[uid]; });
      return copy;
    });
    if (failList.length === 0) { setCustomAmount(''); setCustomReason(''); }
    alert(`지급 완료: ${okNames.length}명${failList.length ? `\n\n실패 ${failList.length}명\n${failList.join('\n')}` : ''}`);
  };

  const handleGrantSubmit = async () => {
    if (grantBusy || grantPickCount === 0) return;
    const myId = user && user.email ? decodeURIComponent(user.email.split('@')[0]) : '';
    const entries = Object.entries(grantPick);
    const names = new Map(grantChars.map((c) => [c.uid, c.userId]));
    const summary = entries
      .map(([uid, kinds]) => `${names.get(uid) || uid}: ${kinds.map((k) => GRANT_KINDS.find((g) => g.id === k).label).join('·')} (+${fmt(grantSum(kinds))})`)
      .join('\n');
    if (!window.confirm(`아래 내용으로 달러를 지급합니다. (총 ${grantPickCount}명, ${fmt(grantPickTotal)})\n\n${summary}\n\n지급하시겠습니까? 되돌릴 수 없습니다.`)) return;

    setGrantBusy(true);
    const today = getTodayString();
    const okList = [];
    const failList = [];
    for (const [uid, kinds] of entries) {
      const label = kinds.map((k) => GRANT_KINDS.find((g) => g.id === k).label).join(', ');
      const amount = grantSum(kinds);
      const withReport = kinds.includes('report');
      try {
        const targetRef = doc(db, 'users', uid);
        await runTransaction(db, async (transaction) => {
          const snap = await transaction.get(targetRef);
          if (!snap.exists()) throw new Error('계정을 찾을 수 없습니다.');
          const d = snap.data();
          if (withReport && d.lastReportDay === today) throw new Error('오늘 일일보고서는 이미 지급했습니다.');
          const update = { gold: (d.gold ?? 0) + amount };
          if (withReport) update.lastReportDay = today;
          transaction.update(targetRef, update);
          transaction.set(doc(collection(db, 'transfers')), {
            type: 'grant',
            uids: [user.uid, uid],
            fromUid: user.uid,
            fromId: myId,
            toUid: uid,
            toId: d.userId,
            amount,
            reason: label,
            createdAt: serverTimestamp()
          });
        });
        okList.push({ uid, withReport });
      } catch (e) {
        console.error('지급 실패:', uid, e);
        failList.push(`${names.get(uid) || uid}: ${e && e.message ? e.message : errMsg(e)}`);
      }
    }
    // 화면 갱신: 지급이 끝난 캐릭터는 선택을 풀고, 일일보고서 완료 표시
    setGrantChars((prev) => prev.map((c) => (okList.some((o) => o.uid === c.uid && o.withReport) ? { ...c, lastReportDay: today } : c)));
    setGrantPick((prev) => {
      const copy = { ...prev };
      okList.forEach((o) => { delete copy[o.uid]; });
      return copy;
    });
    setGrantBusy(false);
    alert(`지급 완료: ${okList.length}명${failList.length ? `\n\n실패 ${failList.length}명\n${failList.join('\n')}` : ''}`);
  };

  // 달러 순위 (내역처럼 5명씩 페이지로 보여주고, 끝에서 다음을 누르면 이어서 불러옴)
  // 읽기 횟수를 아끼려고 탭을 열 때 50명(번호 10개 분량)씩만 읽고, 1분 안에는 다시 읽지 않음
  const RANK_VIEW = 5; // 한 페이지에 보여주는 인원
  const RANK_GROUP = 10; // 페이지 번호를 한 묶음에 보여주는 개수
  const RANK_FETCH = RANK_VIEW * RANK_GROUP; // 서버에서 한 번에 읽어오는 인원
  const [rankRaw, setRankRaw] = useState([]);
  const [rankCursor, setRankCursor] = useState(null);
  const [rankHasMore, setRankHasMore] = useState(false);
  const [rankingLoading, setRankingLoading] = useState(false);
  const [rankingMoreLoading, setRankingMoreLoading] = useState(false);
  const [rankingError, setRankingError] = useState(false);
  const [rankingAt, setRankingAt] = useState(0);
  const [rankPage, setRankPage] = useState(1);

  const loadRanking = async (more = false, force = false) => {
    if (!user) return 0;
    if (!more && !force && Date.now() - rankingAt < 60000) return 0;
    if (more) setRankingMoreLoading(true);
    else { setRankingLoading(true); setRankPage(1); }
    setRankingError(false);
    let fetched = 0;
    try {
      const constraints = [orderBy('gold', 'desc')];
      if (more && rankCursor) constraints.push(startAfter(rankCursor));
      constraints.push(limit(RANK_FETCH));
      const snap = await getDocs(query(collection(db, 'users'), ...constraints));
      const rows = snap.docs.map((d) => ({
        uid: d.id, userId: d.data().userId || '', gold: d.data().gold ?? 0, isAdmin: d.data().isAdmin === true,
      }));
      fetched = rows.length;
      setRankRaw((prev) => (more ? [...prev, ...rows] : rows));
      setRankCursor(snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : rankCursor);
      setRankHasMore(snap.docs.length === RANK_FETCH);
      if (!more) setRankingAt(Date.now());
    } catch (error) {
      console.error('순위 불러오기 실패:', error);
      setRankingError(true);
    }
    setRankingLoading(false);
    setRankingMoreLoading(false);
    return fetched;
  };

  useEffect(() => {
    if (activeTab === 'ranking') loadRanking(false, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, user]);

  // 관리자 계정은 순위에서 빼고, 같은 개수는 같은 순위 (예: 1, 1, 3)
  let rankPrevGold = null;
  let rankPrevRank = 0;
  const rankList = rankRaw.filter((u) => !u.isAdmin).map((u, i) => {
    const rank = u.gold === rankPrevGold ? rankPrevRank : i + 1;
    rankPrevGold = u.gold;
    rankPrevRank = rank;
    return { ...u, rank };
  });
  const rankTotalPages = Math.max(1, Math.ceil(rankList.length / RANK_VIEW));
  const rankPageNow = Math.min(rankPage, rankTotalPages);
  const rankPagerStart = Math.floor((rankPageNow - 1) / RANK_GROUP) * RANK_GROUP + 1;
  const rankPagerNumbers = Array.from({ length: RANK_GROUP }, (_, i) => rankPagerStart + i).filter((n) => n <= rankTotalPages);
  const rankCanNext = rankPageNow < rankTotalPages || rankHasMore;
  const myRank = rankList.find((r) => user && r.uid === user.uid);

  const goRankPrev = () => setRankPage(Math.max(1, rankPageNow - 1));
  const goRankNext = async () => {
    if (rankPageNow < rankTotalPages) {
      setRankPage(rankPageNow + 1);
    } else if (rankHasMore) {
      const added = await loadRanking(true);
      if (added > 0) setRankPage(rankPageNow + 1);
    }
  };

  // 아이템 양도: 전달권 1개가 필요 (양도할 때마다 1개 사용). 전달권 자체를 보낼 때는 수수료용 1개를 남겨야 함
  const ticketCount = inventory[TICKET_ID] || 0;
  const maxSendable = (k) => Math.min(99, (inventory[k] || 0) - (k === TICKET_ID ? 1 : 0));
  const sendableItems = Object.keys(inventory).filter((k) => maxSendable(k) > 0 && (freeSendOf(k) || ticketCount >= 1));

  const hasItems = Object.values(inventory).some((c) => c > 0);
  const displayUserId = user && user.email ? decodeURIComponent(user.email.split('@')[0]) : '플레이어';

  if (loading) {
    return <div style={{ color: '#fff', textAlign: 'center', marginTop: '50px' }}>로딩 중...</div>;
  }

  // 점검 중 화면: 관리자만 통과 (로그인 전에는 '관리자 로그인'을 눌러야 로그인 창이 보임)
  if (maintenance && !(user && isAdmin) && !(!user && showAdminLogin)) {
    return (
      <div style={styles.container}>
        <style>{globalCss}</style>
        <div style={{ ...styles.gameCard, maxWidth: '380px' }}>
          <div style={{ fontSize: '40px', marginBottom: '8px' }}>⚠️</div>
          <h1 style={{ fontSize: '22px', fontWeight: 'bold', marginBottom: '8px' }}>시스템 점검 중입니다.</h1>
          <p style={{ ...styles.subtitle, lineHeight: 1.6, textAlign: 'center' }}>
            더 나은 서비스를 위해 점검하고 있습니다.<br />
            잠시 후 다시 이용해 주십시오.
          </p>
          {user ? (
            <button onClick={handleLogout} style={{ ...styles.logoutBtn, marginTop: '12px' }}>로그아웃</button>
          ) : (
            <button onClick={() => setShowAdminLogin(true)} style={{ ...styles.logoutBtn, marginTop: '12px', opacity: 0.6 }}>관리자 로그인</button>
          )}
        </div>
      </div>
    );
  }

  // 데이터 불러오기 실패 화면 (기본값을 보여주지 않고 이용을 막음)
  if (user && loadError) {
    return (
      <div style={styles.container}>
        <style>{globalCss}</style>
        <div style={{ ...styles.gameCard, maxWidth: '380px' }}>
          <div style={{ fontSize: '32px', marginBottom: '8px' }}>⚠️</div>
          <h1 style={{ fontSize: '20px', fontWeight: 'bold', marginBottom: '8px' }}>데이터를 불러오지 못했습니다</h1>
          <p style={{ ...styles.subtitle, lineHeight: 1.6, textAlign: 'center' }}>
            접속자가 많거나 일시적인 문제일 수 있습니다.<br />
            내 달러와 아이템은 안전하게 저장되어 있으니 잠시 후 다시 시도해 주십시오.
          </p>
          <button onClick={() => window.location.reload()} style={styles.actionBtn}>다시 시도</button>
          <button onClick={handleLogout} style={{ ...styles.logoutBtn, marginTop: '12px' }}>로그아웃</button>
        </div>
      </div>
    );
  }

  // 로그인 화면
  if (!user) {
    return (
      <div style={styles.container}>
      <style>{globalCss}</style>
        <div style={{ ...styles.gameCard, maxWidth: '380px' }}>
          <div style={{ fontSize: '32px', marginBottom: '8px' }}>🛒</div>
          <h1 style={{ fontSize: '24px', fontWeight: 'bold', marginBottom: '4px' }}>Fix-d-Store 로그인</h1>
          <p style={styles.subtitle}>발급받은 아이디로 로그인하십시오</p>

          <form onSubmit={handleLoginSubmit} style={{ width: '100%' }}>
            <div style={{ marginBottom: '14px', textAlign: 'left' }}>
              <label style={{ fontSize: '12px', color: '#9CA3AF', display: 'block', marginBottom: '4px' }}>아이디</label>
              <input
                type="text"
                placeholder="아이디 입력 (한글 가능)"
                value={inputId}
                onChange={(e) => setInputId(e.target.value)}
                style={styles.input}
              />
            </div>
            <div style={{ marginBottom: '20px', textAlign: 'left' }}>
              <label style={{ fontSize: '12px', color: '#9CA3AF', display: 'block', marginBottom: '4px' }}>비밀번호</label>
              <input
                type="password"
                placeholder="비밀번호 입력"
                value={inputPw}
                onChange={(e) => setInputPw(e.target.value)}
                style={styles.input}
              />
            </div>

            <button type="submit" style={styles.actionBtn}>
              로그인하기
            </button>
          </form>
        </div>
      </div>
    );
  }

  // 로그인 후 메인 화면
  return (
    <div className="app" style={styles.pageBg}>
      <style>{globalCss}</style>
      {/* 상단 헤더 */}
      <div className="hdr" style={styles.header}>
        <div style={styles.headerTitle}>Fix-d-Store</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          <span style={{ fontSize: '12px', color: '#9DB0D6', whiteSpace: 'nowrap' }}>
            {displayUserId}{isAdmin && <span style={styles.adminBadge}>ADMIN</span>}
          </span>
          {isAdmin && (
            <button onClick={togglePostOnly} style={{ ...styles.logoutBtn, ...(postOnly ? { background: '#1D4ED8', color: '#FFFFFF' } : null) }}>
              📮 우체국 전용 {postOnly ? 'ON' : 'OFF'}
            </button>
          )}
          {isAdmin && (
            <button onClick={toggleMaintenance} style={{ ...styles.logoutBtn, ...(maintenance ? { background: '#B45309', color: '#FFFFFF' } : null) }}>
              🛠 점검 {maintenance ? 'ON' : 'OFF'}
            </button>
          )}
          <button onClick={toggleMail} style={styles.logoutBtn}>
            🔔︎{mailUnread.length > 0 ? ` ${mailUnread.length}` : ''}
          </button>
          <button onClick={handleLogout} style={styles.logoutBtn}>로그아웃</button>
        </div>
      </div>

      {mailOpen && (
        <div style={{ ...styles.dashboardCard, maxHeight: '480px', overflowY: 'auto' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
            <b style={{ fontSize: '14px', color: '#FFFFFF' }}>🔔︎ 알림함</b>
            <div style={{ display: 'flex', gap: '6px' }}>
              {mailUnread.length > 0 && (
                <button onClick={markMailRead} style={styles.logoutBtn}>모두 읽음</button>
              )}
              <button onClick={() => setMailOpen(false)} style={styles.logoutBtn}>닫기</button>
            </div>
          </div>
          {mailAll.length === 0 ? (
            <p style={{ fontSize: '13px', color: '#9DB0D6', margin: 0 }}>받은 알림이 없습니다.</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {mailShown.map((h) => {
                const unread = mailSeen !== null && h.createdAt.toMillis() > mailSeen;
                const when = h.createdAt.toDate().toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
                return (
                  <div key={h.id} style={{ background: 'rgba(11,19,48,0.6)', borderRadius: '6px', padding: '10px 12px', fontSize: '13px', borderLeft: unread ? '3px solid #CFE0FF' : '3px solid transparent' }}>
                    <div style={{ color: '#9DB0D6', fontSize: '12px', marginBottom: '4px' }}>
                      {h.type === 'letter' ? '💌 우체국' : h.type === 'grant' ? `🎁 시스템 지급${h.reason ? ` · ${h.reason}` : ''}` : `✉️ ${h.fromId || '알 수 없음'} 님의 양도`} · {when}
                    </div>
                    {h.type === 'letter' ? (
                      <b style={{ color: '#CFE0FF' }}>
                        {h.fromId === '익명' ? '익명의 편지가 도착했습니다.' : `${h.fromId} 님에게서 편지가 도착했습니다.`}
                      </b>
                    ) : (
                      <b style={{ color: '#CFE0FF' }}>
                        {h.type === 'item' ? `${itemLabel(h.item)} ×${h.qty || 1}` : fmt(h.amount)}
                      </b>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {mailAll.length > 0 && (mailTotalPages > 1 || mailHasMore) && (
            <div style={{ ...styles.pager, width: '100%', marginTop: '10px' }}>
              <button onClick={goMailPrev} disabled={mailPageNow <= 1 || mailMoreLoading} aria-label="이전 페이지"
                style={{ ...styles.pagerArrow, opacity: mailPageNow <= 1 ? 0.3 : 1 }}>‹</button>
              <div style={styles.pagerNums}>
                {mailPagerNumbers.map((n) => (
                  <button key={n} onClick={() => setMailPage(n)}
                    style={{ ...styles.pagerNum, ...(n === mailPageNow ? styles.pagerNumOn : null) }}>{n}</button>
                ))}
              </div>
              <button onClick={goMailNext} disabled={!mailCanNext || mailMoreLoading} aria-label="다음 페이지"
                style={{ ...styles.pagerArrow, opacity: !mailCanNext || mailMoreLoading ? 0.3 : 1 }}>›</button>
            </div>
          )}
        </div>
      )}

      {lockOther && (
        <div className="main" style={{ ...styles.dashboardCard, textAlign: 'center', fontSize: '13px', color: '#CFE0FF', lineHeight: 1.6 }}>
          지금은 <b>우체국</b>만 이용할 수 있습니다.<br />
          편지를 보내고 받을 수 있습니다.
        </div>
      )}

      {/* 내 정보 / 내역 패널 */}
      {!lockOther && (
      <div className="side" style={styles.dashboardCard}>
        <div style={{ display: 'flex', gap: '4px', marginBottom: '10px' }}>
          <button
            onClick={() => setSidePanel('info')}
            style={{ ...styles.infoLabel, ...(sidePanel === 'info' ? styles.infoLabelOn : null) }}
          >
            내 정보
          </button>
          <button
            onClick={() => setSidePanel('history')}
            style={{ ...styles.infoLabel, ...(sidePanel === 'history' ? styles.infoLabelOn : null) }}
          >
            📜 내역
          </button>
        </div>

        {sidePanel === 'info' && (
          <>
            <div style={styles.infoRow}>
              <span>보유 금액</span>
              <b style={{ color: '#FBBF24', fontSize: '18px' }}>{isAdmin ? '∞ 무제한' : fmt(gold)}</b>
            </div>
            <div style={{ ...styles.infoRow, alignItems: 'flex-start' }}>
              <span style={{ whiteSpace: 'nowrap' }}>보유 아이템</span>
              {hasItems ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', alignItems: 'flex-end' }}>
                  {Object.keys(inventory).filter((k) => inventory[k] > 0).map((name) => {
                    const usage = usageOf(name);
                    return (
                      <div key={name} style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <b style={{ color: '#FFFFFF' }}>{itemLabel(name)} ×{inventory[name]}</b>
                        {usage === 'self' ? (
                          <button onClick={() => handleUseItem(name)} style={styles.useBtn}>사용</button>
                        ) : (
                          <span style={{ fontSize: '11px', color: '#9DB0D6' }}>
                            {usage === 'system' ? '시스템 처리' : name === TICKET_ID ? '자동 사용' : '소장용'}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <b style={{ color: '#FFFFFF' }}>없음</b>
              )}
            </div>
          </>
        )}

        {sidePanel === 'history' && (
          <div>
            {historyLoading ? (
              <p style={{ ...styles.subText, textAlign: 'center' }}>불러오는 중...</p>
            ) : historyError ? (
              <p style={{ ...styles.subText, textAlign: 'center', color: '#FF4D6D', lineHeight: 1.6 }}>
                {historyError === 'index'
                  ? '내역을 보려면 관리자의 초기 설정(색인 만들기)이 필요합니다.'
                  : '내역을 불러오지 못했습니다. 잠시 후 다시 시도해 주십시오.'}
              </p>
            ) : history.length === 0 ? (
              <p style={{ ...styles.subText, textAlign: 'center' }}>내역이 없습니다.</p>
            ) : (
              history.slice((historyPage - 1) * HISTORY_VIEW, historyPage * HISTORY_VIEW).map((h) => {
                const view = historyView(h, user.uid);
                const when = h.createdAt?.toDate
                  ? h.createdAt.toDate().toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
                  : '';
                return (
                  <div key={h.id} style={styles.historyRow}>
                    <div>
                      <div style={{ fontWeight: '700', color: view.color }}>{view.label}</div>
                      <div style={{ fontSize: '11px', color: '#9DB0D6', marginTop: '2px' }}>{when}</div>
                    </div>
                    <div style={{ fontWeight: '800' }}>{view.value}</div>
                  </div>
                );
              })
            )}
            {!historyLoading && !historyError && history.length > 0 && (historyTotalPages > 1 || historyHasMore) && (
              <div style={styles.pager}>
                <button
                  onClick={goPrevPage}
                  disabled={historyPage <= 1 || historyMoreLoading}
                  aria-label="이전 페이지"
                  style={{ ...styles.pagerArrow, opacity: historyPage <= 1 ? 0.3 : 1 }}
                >
                  ‹
                </button>
                <div style={styles.pagerNums}>
                  {pagerNumbers.map((n) => (
                    <button
                      key={n}
                      onClick={() => setHistoryPage(n)}
                      style={{ ...styles.pagerNum, ...(n === historyPage ? styles.pagerNumOn : null) }}
                    >
                      {n}
                    </button>
                  ))}
                </div>
                <button
                  onClick={goNextPage}
                  disabled={!historyCanNext || historyMoreLoading}
                  aria-label="다음 페이지"
                  style={{ ...styles.pagerArrow, opacity: !historyCanNext || historyMoreLoading ? 0.3 : 1 }}
                >
                  ›
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      )}

      {/* 메뉴 탭 */}
      {!lockOther && (
      <div className="main" style={styles.tabGroup}>
        <button
          onClick={() => setActiveTab('game')}
          style={{
            ...styles.tabBtn,
            backgroundColor: activeTab === 'game' ? 'rgba(160,190,255,0.22)' : 'rgba(10,20,50,0.55)',
            color: activeTab === 'game' ? '#CFE0FF' : '#9DB0D6',
          }}
        >
          🎲 게임
        </button>
        <button
          onClick={() => setActiveTab('shop')}
          style={{
            ...styles.tabBtn,
            backgroundColor: activeTab === 'shop' ? 'rgba(160,190,255,0.22)' : 'rgba(10,20,50,0.55)',
            color: activeTab === 'shop' ? '#CFE0FF' : '#9DB0D6',
          }}
        >
          🛒 상점
        </button>
        <button
          onClick={() => setActiveTab('transfer')}
          style={{
            ...styles.tabBtn,
            backgroundColor: activeTab === 'transfer' ? 'rgba(160,190,255,0.22)' : 'rgba(10,20,50,0.55)',
            color: activeTab === 'transfer' ? '#CFE0FF' : '#9DB0D6',
          }}
        >
          💸 양도
        </button>
        <button
          onClick={() => setActiveTab('post')}
          style={{
            ...styles.tabBtn,
            backgroundColor: activeTab === 'post' ? 'rgba(160,190,255,0.22)' : 'rgba(10,20,50,0.55)',
            color: activeTab === 'post' ? '#CFE0FF' : '#9DB0D6',
          }}
        >
          📮 우체국
        </button>
        <button
          onClick={() => setActiveTab('ranking')}
          style={{
            ...styles.tabBtn,
            backgroundColor: activeTab === 'ranking' ? 'rgba(160,190,255,0.22)' : 'rgba(10,20,50,0.55)',
            color: activeTab === 'ranking' ? '#CFE0FF' : '#9DB0D6',
          }}
        >
          🏆 순위
        </button>
      </div>

      )}

      {/* TAB 1: 게임 */}
      {(lockOther ? 'post' : activeTab) === 'game' && (
        <div className="main" style={styles.gameCard}>
          <div style={styles.gameTitle}>[ 카드 대결 ]</div>
          <p style={{ ...styles.subText, marginTop: 0, marginBottom: '4px' }}>딜러와 카드를 한 장씩 겨룹니다 · J &lt; Q &lt; K · 높은 쪽이 이기고 같으면 무승부입니다</p>
          <p style={{ ...styles.subText, marginTop: 0, marginBottom: '10px' }}>승리 2배 · 무승부 1배 · 패배 0.5배 환급 (소수점은 버림)</p>

          <div style={{
            display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '6px 14px',
            borderRadius: '4px', fontSize: '13px', fontWeight: '700',
            backgroundColor: 'rgba(8,15,40,0.7)', border: '1px solid rgba(160,190,255,0.25)',
            color: currentRemaining > 0 ? '#CFE0FF' : '#FF4D6D',
          }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7v5l3 2" />
              </svg>
              오늘 남은 횟수
            </span>
            <b style={{ fontSize: '16px', color: currentRemaining > 0 ? '#FFFFFF' : '#FF4D6D' }}>{currentRemaining}회</b>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '14px', margin: '16px 0 14px', width: '100%' }}>
            <div style={{ textAlign: 'center' }}>
              <div style={{ ...styles.handWho, marginBottom: '6px' }}>딜러</div>
              <PlayingCard key={`dealer-${cardDealer || 'x'}`} rank={cardDealer} shake={isFlipping} />
            </div>
            <div style={{ textAlign: 'center' }}>
              <div style={{ ...styles.handWho, marginBottom: '6px' }}>나 · 카드를 한 장 고르십시오</div>
              <div style={{ display: 'flex', gap: '10px', justifyContent: 'center' }}>
                {[0, 1, 2].map((i) => (
                  <PlayingCard
                    key={`me-${i}-${i === pickedCard ? (cardMine || 'x') : 'x'}`}
                    rank={i === pickedCard ? cardMine : null}
                    selected={i === pickedCard}
                    dim={!!cardMine && i !== pickedCard}
                    shake={isFlipping && i === pickedCard}
                    disabled={isFlipping}
                    onClick={() => {
                      if (isFlipping) return;
                      setPickedCard(i);
                      setCardMine(null);
                      setCardDealer(null);
                      setResultMessage('');
                      setResultType('');
                    }}
                  />
                ))}
              </div>
            </div>
          </div>

          <div style={{ width: '100%', marginBottom: '16px' }}>
            <label style={{ display: 'block', fontSize: '12px', color: '#9CA3AF', marginBottom: '6px' }}>베팅할 금액</label>
            <input
              type="number"
              min="1"
              value={betAmount}
              onChange={(e) => setBetAmount(Number(e.target.value))}
              style={styles.input}
            />
          </div>

          <button
            onClick={handleCardDuel}
            disabled={isFlipping || currentRemaining <= 0}
            style={{
              ...styles.actionBtn,
              opacity: (isFlipping || currentRemaining <= 0) ? 0.5 : 1,
            }}
          >
            {isFlipping ? '카드를 여는 중...' : '카드 오픈'}
          </button>

          {resultMessage && (
            <div style={{
              ...styles.resultBox,
              borderColor: resultType === 'win' ? '#10B981' : resultType === 'draw' ? '#7C9CFF' : '#EF4444',
              color: resultType === 'win' ? '#6EE7B7' : resultType === 'draw' ? '#CFE0FF' : '#FCA5A5'
            }}>
              {resultMessage}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: 상점 */}
      {(lockOther ? 'post' : activeTab) === 'shop' && (
        <div className="main" style={styles.gameCard}>
          <div style={styles.gameTitle}>[ 아이템 상점 ]</div>
          <p style={styles.subText}>달러로 필요한 아이템을 구매할 수 있습니다</p>
          <p style={{ ...styles.subText, color: '#FFD76A', fontWeight: 'bold' }}>
            📢 리뉴얼 시, 소지 달러는 모두 리셋됩니다.<br />
            소지 물품은 유지됩니다.
          </p>

          <div style={styles.shopGrid}>
            {shopItems.map((item) => {
              const owned = inventory[item.id] || 0;
              const qty = buyQty[item.id] || 1;
              const total = item.price * qty;
              const cantBuy = item.ended || (!isAdmin && gold < total);
              return (
                <div key={item.id} style={{ ...styles.shopCard, ...(item.ended ? { opacity: 0.6 } : {}) }}>
                  <div style={styles.priceTag}>{item.ended ? '판매 종료' : fmt(item.price)}</div>
                  <div style={styles.thumb}>
                    {item.img && !imgFailed[item.id] ? (
                      <img
                        src={`${process.env.PUBLIC_URL}/images/${item.img}`}
                        alt={item.name}
                        style={styles.thumbImg}
                        onError={() => setImgFailed((prev) => ({ ...prev, [item.id]: true }))}
                      />
                    ) : (
                      <span>{item.icon || '🎁'}</span>
                    )}
                  </div>
                  <div style={{ fontWeight: '800', fontSize: '14px' }}>{item.name}</div>
                  <div style={{ fontSize: '11px', color: '#9DB0D6', margin: '2px 0 4px', whiteSpace: 'pre-line' }}>{item.desc}</div>
                  {item.useNote && <div style={{ fontSize: '10.5px', color: '#8FA6D8', marginBottom: '4px' }}>· {item.useNote}</div>}
                  <div style={{ fontSize: '11px', color: '#CFE0FF', marginBottom: '8px' }}>보유 {owned}개</div>
                  <div style={styles.qtyRow}>
                    <button onClick={() => setQty(item.id, qty - 1)} style={styles.qtyBtn}>−</button>
                    <input
                      type="number"
                      min="1"
                      max="99"
                      value={qty}
                      onChange={(e) => setQty(item.id, Number(e.target.value))}
                      style={styles.qtyInput}
                    />
                    <button onClick={() => setQty(item.id, qty + 1)} style={styles.qtyBtn}>+</button>
                  </div>
                  <button
                    onClick={() => handleBuyItem(item, qty)}
                    disabled={cantBuy}
                    style={{ ...styles.buyBtn, opacity: cantBuy ? 0.45 : 1, cursor: cantBuy ? 'not-allowed' : 'pointer' }}
                  >
                    {item.ended ? '판매 종료' : isAdmin ? `${qty}개 구매 (무료)` : `${qty}개 구매 · ${fmt(total)}`}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* TAB 3: 양도 센터 */}
      {(lockOther ? 'post' : activeTab) === 'transfer' && (
        <div className="main" style={styles.gameCard}>
          <div style={styles.gameTitle}>[ 양도 센터 ]</div>

          <div style={{ display: 'flex', gap: '6px', width: '100%', marginBottom: '16px' }}>
            <button
              onClick={() => setTransferType('gold')}
              style={{
                ...styles.subTabBtn,
                backgroundColor: transferType === 'gold' ? 'rgba(160,190,255,0.22)' : 'rgba(10,20,50,0.55)',
                color: transferType === 'gold' ? '#CFE0FF' : '#9DB0D6',
              }}
            >
              {isAdmin ? '🎁 달러 지급' : '💰 달러 양도'}
            </button>
            <button
              onClick={() => setTransferType('item')}
              style={{
                ...styles.subTabBtn,
                backgroundColor: transferType === 'item' ? 'rgba(160,190,255,0.22)' : 'rgba(10,20,50,0.55)',
                color: transferType === 'item' ? '#CFE0FF' : '#9DB0D6',
              }}
            >
              🎒 아이템 양도
            </button>
            {isAdmin && (
              <button
                onClick={() => setTransferType('adminuse')}
                style={{
                  ...styles.subTabBtn,
                  backgroundColor: transferType === 'adminuse' ? 'rgba(160,190,255,0.22)' : 'rgba(10,20,50,0.55)',
                  color: transferType === 'adminuse' ? '#CFE0FF' : '#9DB0D6',
                }}
              >
                🛠 사용 처리
              </button>
            )}
          </div>


          {transferType === 'gold' && isAdmin && (
            <div style={{ width: '100%' }}>
              <div style={{ display: 'flex', gap: '6px', marginBottom: '12px' }}>
                {[['check', '체크 지급'], ['custom', '금액 직접 지정']].map(([k, label]) => (
                  <button
                    key={k}
                    onClick={() => setGrantMode(k)}
                    style={{
                      ...styles.subTabBtn,
                      backgroundColor: grantMode === k ? 'rgba(160,190,255,0.22)' : 'rgba(10,20,50,0.55)',
                      color: grantMode === k ? '#CFE0FF' : '#9DB0D6',
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {grantMode === 'custom' && (
                <div style={{ textAlign: 'left' }}>
                  <p style={{ ...styles.subText, margin: '0 0 10px', lineHeight: 1.6 }}>
                    지급할 유저를 목록에서 선택하고, 금액과 사유를 직접 정해서 한꺼번에 지급합니다.
                  </p>
                  {renderGrantList('custom')}
                  <div style={{ display: 'flex', gap: '8px', marginTop: '12px' }}>
                    <div style={{ flex: '0 0 110px' }}>
                      <label style={{ fontSize: '12px', color: '#9DB0D6', display: 'block', marginBottom: '4px' }}>1명당 금액</label>
                      <input
                        type="number"
                        min="1"
                        value={customAmount}
                        onChange={(e) => setCustomAmount(e.target.value)}
                        placeholder="금액"
                        style={{ ...styles.input, padding: '10px', fontSize: '14px' }}
                      />
                    </div>
                    <div style={{ flex: 1 }}>
                      <label style={{ fontSize: '12px', color: '#9DB0D6', display: 'block', marginBottom: '4px' }}>사유 ({customReason.length}/40)</label>
                      <input
                        type="text"
                        value={customReason}
                        onChange={(e) => setCustomReason(e.target.value.slice(0, 40))}
                        placeholder="예) 이벤트 보상"
                        style={{ ...styles.input, padding: '10px', fontSize: '14px', fontWeight: 400, textAlign: 'left' }}
                      />
                    </div>
                  </div>
                  <button
                    onClick={handleCustomGrant}
                    disabled={grantBusy || customPickCount === 0}
                    style={{ ...styles.actionBtn, marginTop: '14px', opacity: grantBusy || customPickCount === 0 ? 0.5 : 1 }}
                  >
                    {grantBusy ? '지급 중...' : customPickCount === 0 ? '지급할 유저 선택' : `지급하기 (${customPickCount}명)`}
                  </button>
                  <p style={{ ...styles.subText, marginTop: '8px' }}>지급한 내용은 내 정보 옆의 내역 탭에서 확인할 수 있습니다.</p>
                </div>
              )}

              {grantMode === 'check' && (
              <div>
              <p style={{ ...styles.subText, margin: '0 0 10px', textAlign: 'left', lineHeight: 1.6 }}>
                캐릭터를 ㄱㄴㄷ 순으로 보여드립니다. 지급할 항목을 체크하고 [지급하기]를 누르십시오.<br />
                {GRANT_KINDS.map((g) => `${g.label} ${fmt(g.amount)}${g.daily ? '(하루 1회)' : ''}`).join(' · ')}
              </p>
              {renderGrantList('check')}

              <div style={{ marginTop: '12px', display: 'flex', gap: '8px', alignItems: 'center' }}>
                <button
                  onClick={handleGrantSubmit}
                  disabled={grantBusy || grantPickCount === 0}
                  style={{ ...styles.actionBtn, flex: 1, marginTop: 0, opacity: grantBusy || grantPickCount === 0 ? 0.5 : 1 }}
                >
                  {grantBusy ? '지급 중...' : grantPickCount === 0 ? '지급할 항목 체크' : `지급하기 (${grantPickCount}명 · ${fmt(grantPickTotal)})`}
                </button>
                <button onClick={() => setGrantPick({})} disabled={grantBusy || grantPickCount === 0} style={{ ...styles.logoutBtn, opacity: grantPickCount === 0 ? 0.4 : 1 }}>선택 해제</button>
                <button onClick={() => loadGrantChars(true)} disabled={grantLoading} style={styles.logoutBtn}>새로고침</button>
              </div>
              <p style={{ ...styles.subText, marginTop: '8px', textAlign: 'left' }}>지급한 내용은 내 정보 옆의 내역 탭에서 확인할 수 있습니다.</p>
              </div>
              )}
            </div>
          )}

          {transferType === 'gold' && !isAdmin && (
            <form onSubmit={handleTransferGold} style={{ width: '100%' }}>
              <div style={{ marginBottom: '14px', textAlign: 'left' }}>
                <label style={{ fontSize: '12px', color: '#9CA3AF', display: 'block', marginBottom: '4px' }}>받는 플레이어 아이디</label>
                <input
                  type="text"
                  placeholder="상대방 아이디 입력"
                  value={targetUserId}
                  onChange={(e) => setTargetUserId(e.target.value)}
                  style={styles.input}
                />
              </div>

              <div style={{ marginBottom: '20px', textAlign: 'left' }}>
                <label style={{ fontSize: '12px', color: '#9CA3AF', display: 'block', marginBottom: '4px' }}>{isAdmin ? '지급할 금액' : '보낼 금액'}</label>
                <input
                  type="number"
                  value={transferAmount}
                  onChange={(e) => setTransferAmount(Number(e.target.value))}
                  style={styles.input}
                />
              </div>

              <button type="submit" style={styles.actionBtn}>
                {isAdmin ? '달러 지급하기' : '달러 전달하기'}
              </button>
            </form>
          )}

          {transferType === 'adminuse' && isAdmin && (
            <form onSubmit={handleAdminUse} style={{ width: '100%' }}>
              <p style={{ ...styles.subText, margin: '0 0 14px', textAlign: 'left', lineHeight: 1.5 }}>
                유저가 가진 {SYSTEM_ITEMS.map((i) => i.name).join('·')}을(를) 사용 처리합니다. 처리하면 유저의 개수가 줄고 내역에 남습니다.
              </p>

              <div style={{ marginBottom: '14px', textAlign: 'left' }}>
                <label style={{ fontSize: '12px', color: '#9CA3AF', display: 'block', marginBottom: '4px' }}>유저 아이디</label>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <input
                    type="text"
                    placeholder="유저 아이디 입력"
                    value={adminUseTarget}
                    onChange={(e) => { setAdminUseTarget(e.target.value); setAdminUseInfo(''); }}
                    style={styles.input}
                  />
                  <button type="button" onClick={handleAdminLookup} style={{ ...styles.qtyBtn, width: 'auto', padding: '0 12px', fontSize: '12px', whiteSpace: 'nowrap' }}>
                    보유 조회
                  </button>
                </div>
                {adminUseInfo && <p style={{ ...styles.subText, margin: '6px 0 0', color: '#CFE0FF' }}>{adminUseInfo}</p>}
              </div>

              <div style={{ marginBottom: '14px', textAlign: 'left' }}>
                <label style={{ fontSize: '12px', color: '#9CA3AF', display: 'block', marginBottom: '4px' }}>사용 처리할 아이템</label>
                <select value={adminUseItem} onChange={(e) => setAdminUseItem(e.target.value)} style={styles.input}>
                  {SYSTEM_ITEMS.map((i) => (
                    <option key={i.id} value={i.id}>{i.name}</option>
                  ))}
                </select>
              </div>

              <div style={{ marginBottom: '20px', textAlign: 'left' }}>
                <label style={{ fontSize: '12px', color: '#9CA3AF', display: 'block', marginBottom: '4px' }}>개수</label>
                <input
                  type="number"
                  min="1"
                  max="99"
                  value={adminUseQty}
                  onChange={(e) => setAdminUseQty(Number(e.target.value))}
                  style={styles.input}
                />
              </div>

              <button type="submit" style={styles.actionBtn}>사용 처리하기</button>
            </form>
          )}

          {transferType === 'item' && (
            <form onSubmit={handleTransferItem} style={{ width: '100%' }}>
              <div style={{ marginBottom: '14px', textAlign: 'left' }}>
                <label style={{ fontSize: '12px', color: '#9CA3AF', display: 'block', marginBottom: '4px' }}>받는 플레이어 아이디</label>
                <input
                  type="text"
                  placeholder="상대방 아이디 입력"
                  value={targetItemUserId}
                  onChange={(e) => setTargetItemUserId(e.target.value)}
                  style={styles.input}
                />
              </div>

              <p style={{ ...styles.subText, margin: '0 0 14px', textAlign: 'left', lineHeight: 1.5 }}>
                아이템을 양도하려면 <b style={{ color: '#CFE0FF' }}>{itemLabel(TICKET_ID)}</b> 1개가 필요합니다 (양도할 때마다 1개 사용, 구형통신기는 전달권 없이 양도 가능) · 보유 {ticketCount}개
              </p>

              <div style={{ marginBottom: '20px', textAlign: 'left' }}>
                <label style={{ fontSize: '12px', color: '#9CA3AF', display: 'block', marginBottom: '4px' }}>보낼 아이템 선택</label>
                {sendableItems.length > 0 ? (
                  <select
                    value={selectedItemToTransfer}
                    onChange={(e) => { setSelectedItemToTransfer(e.target.value); setTransferItemQty(1); }}
                    style={styles.input}
                  >
                    <option value="">-- 아이템을 선택하십시오 --</option>
                    {sendableItems.map((itemName) => (
                      <option key={itemName} value={itemName}>
                        {itemLabel(itemName)} (×{inventory[itemName]})
                      </option>
                    ))}
                  </select>
                ) : (
                  <p style={{ fontSize: '12px', color: '#EF4444', textAlign: 'center', margin: '8px 0' }}>
                    {ticketCount < 1
                      ? `${itemLabel(TICKET_ID)}이(가) 없습니다. 상점에서 구매하면 아이템을 양도할 수 있습니다.`
                      : '보낼 수 있는 아이템이 없습니다.'}
                  </p>
                )}
              </div>

              {sendableItems.length > 0 && selectedItemToTransfer && (
                <div style={{ marginBottom: '20px', textAlign: 'left' }}>
                  <label style={{ fontSize: '12px', color: '#9CA3AF', display: 'block', marginBottom: '4px' }}>
                    보낼 개수 (최대 {Math.max(0, maxSendable(selectedItemToTransfer))}개)
                  </label>
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <button
                      type="button"
                      onClick={() => setTransferItemQty((q) => Math.max(1, (Number(q) || 1) - 1))}
                      style={styles.qtyBtn}
                    >−</button>
                    <input
                      type="number"
                      min="1"
                      value={transferItemQty}
                      onChange={(e) => {
                        const max = Math.max(1, maxSendable(selectedItemToTransfer));
                        setTransferItemQty(Math.min(max, Math.max(1, Math.floor(Number(e.target.value)) || 1)));
                      }}
                      style={styles.qtyInput}
                    />
                    <button
                      type="button"
                      onClick={() => setTransferItemQty((q) => Math.min(Math.max(1, maxSendable(selectedItemToTransfer)), (Number(q) || 1) + 1))}
                      style={styles.qtyBtn}
                    >+</button>
                    <button
                      type="button"
                      onClick={() => setTransferItemQty(Math.max(1, maxSendable(selectedItemToTransfer)))}
                      style={{ ...styles.qtyBtn, width: 'auto', padding: '0 12px', fontSize: '12px' }}
                    >최대</button>
                  </div>
                </div>
              )}

              <button
                type="submit"
                disabled={sendableItems.length === 0}
                style={{
                  ...styles.actionBtn,
                  opacity: sendableItems.length === 0 ? 0.5 : 1,
                  cursor: sendableItems.length === 0 ? 'not-allowed' : 'pointer',
                }}
              >
                아이템 전달하기
              </button>
            </form>
          )}
        </div>
      )}

      {/* TAB 4: 달러 순위 */}
      {(lockOther ? 'post' : activeTab) === 'post' && (
        <div className="main" style={styles.gameCard}>
          <div style={styles.gameTitle}>[ 우체국 ]</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', width: '100%', marginBottom: '16px' }}>
            {[['write', '✏️ 편지 쓰기'], ['inbox', '📥 받은 편지'], ['sent', '📤 보낸 편지'], ...(isAdmin ? [['all', '🛠 전체 기록']] : [])].map(([k, label]) => (
              <button
                key={k}
                onClick={() => setPostView(k)}
                style={{
                  ...styles.subTabBtn,
                  flex: '1 1 auto', padding: '10px 6px', whiteSpace: 'nowrap',
                  backgroundColor: postView === k ? 'rgba(160,190,255,0.22)' : 'rgba(10,20,50,0.55)',
                  color: postView === k ? '#CFE0FF' : '#9DB0D6',
                }}
              >
                {label}
              </button>
            ))}
          </div>

          {postView === 'write' && (
            <div style={{ width: '100%' }}>
              <p style={{ ...styles.subText, marginTop: 0, lineHeight: 1.6 }}>
                {postOnly
                  ? '지금은 전달권 없이 편지를 보낼 수 있습니다.'
                  : <>편지를 보내려면 <b style={{ color: '#CFE0FF' }}>{itemLabel(TICKET_ID)}</b> 1개가 필요합니다 (보낼 때 자동 사용) · 보유 {ticketCount}개</>}
              </p>
              <label style={{ fontSize: '12px', color: '#9DB0D6', display: 'block', marginBottom: '4px' }}>받는 사람 아이디</label>
              <input type="text" value={letterTo} onChange={(e) => setLetterTo(e.target.value)} placeholder="상대방 아이디" style={styles.input} />
              <label style={{ fontSize: '12px', color: '#9DB0D6', display: 'block', margin: '12px 0 4px' }}>보내는 사람 표시</label>
              <div style={{ display: 'flex', gap: '6px' }}>
                {[[true, '익명'], [false, '본인 이름']].map(([v, label]) => (
                  <button
                    key={String(v)}
                    onClick={() => setLetterAnon(v)}
                    style={{
                      ...styles.subTabBtn,
                      backgroundColor: letterAnon === v ? 'rgba(160,190,255,0.22)' : 'rgba(10,20,50,0.55)',
                      color: letterAnon === v ? '#CFE0FF' : '#9DB0D6',
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <label style={{ fontSize: '12px', color: '#9DB0D6', display: 'block', margin: '12px 0 4px' }}>글씨체</label>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {LETTER_FONTS.map((f) => (
                  <button
                    key={f.id}
                    onClick={() => setLetterFont(f.id)}
                    style={{
                      ...styles.subTabBtn,
                      flex: '1 1 auto',
                      padding: '8px 12px',
                      fontFamily: f.family,
                      fontSize: `${f.size}px`,
                      fontWeight: f.weight,
                      backgroundColor: letterFont === f.id ? 'rgba(160,190,255,0.22)' : 'rgba(10,20,50,0.55)',
                      color: letterFont === f.id ? '#CFE0FF' : '#9DB0D6',
                    }}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
              <label style={{ fontSize: '12px', color: '#9DB0D6', display: 'block', margin: '12px 0 4px' }}>
                편지 내용 ({letterBody.length}/{LETTER_MAX})
              </label>
              <textarea
                value={letterBody}
                onChange={(e) => setLetterBody(e.target.value.slice(0, LETTER_MAX))}
                placeholder="내용을 입력하세요."
                rows={6}
                style={{ ...styles.input, ...letterTextStyle(letterFont), color: '#FFFFFF', resize: 'vertical', textAlign: 'left' }}
              />
              <label style={{ fontSize: '12px', color: '#9DB0D6', display: 'block', margin: '12px 0 4px' }}>이미지 첨부 (선택, 최대 {IMAGE_MAX_COUNT}장 · 현재 {letterFiles.length}장)</label>
              {letterFiles.map((f, i) => (
                <div key={f.preview} style={{ marginBottom: '10px' }}>
                  <img src={f.preview} alt={`첨부할 이미지 ${i + 1}`} style={{ maxWidth: '100%', maxHeight: '160px', borderRadius: '6px', display: 'block' }} />
                  <p style={{ ...styles.subText, margin: '6px 0 0' }}>{i + 1}. {f.file.name} · {(f.file.size / 1024 / 1024).toFixed(2)}MB (원본 그대로 전송)</p>
                  <button onClick={() => removeLetterFile(i)} style={{ ...styles.logoutBtn, marginTop: '6px' }}>이 이미지 빼기</button>
                </div>
              ))}
              {letterFiles.length < IMAGE_MAX_COUNT && (
                <label style={{ ...styles.logoutBtn, display: 'inline-block', padding: '8px 14px', fontSize: '12px', cursor: 'pointer' }}>
                  이미지 선택 (PNG·JPG·GIF·WEBP, 장당 10MB 이하)
                  <input type="file" multiple accept="image/png,image/jpeg,image/gif,image/webp" onChange={handlePickLetterImage} style={{ display: 'none' }} />
                </label>
              )}
              <button
                onClick={handleSendLetter}
                disabled={letterSending || (!postOnly && ticketCount < 1)}
                style={{ ...styles.actionBtn, marginTop: '14px', opacity: letterSending || (!postOnly && ticketCount < 1) ? 0.5 : 1 }}
              >
                {letterSending ? (letterImageBusy ? '이미지 올리는 중...' : '보내는 중...') : postOnly ? '📮 편지 보내기' : `📮 편지 보내기 (${itemLabel(TICKET_ID)} 1개 사용)`}
              </button>
              {!postOnly && ticketCount < 1 && (
                <p style={{ ...styles.subText, color: '#FF4D6D', marginTop: '8px' }}>
                  {itemLabel(TICKET_ID)}이(가) 없습니다. 상점에서 구매해 주십시오.
                </p>
              )}
            </div>
          )}

          {postView === 'all' && isAdmin && (
            <div style={{ width: '100%' }}>
              <p style={{ ...styles.subText, marginTop: 0, lineHeight: 1.6 }}>
                모든 편지의 보낸 사람·받는 사람·내용을 볼 수 있습니다 (익명 편지도 보낸 사람이 표시됩니다).
              </p>
              {allLoading && allLetters.length === 0 ? (
                <p style={{ ...styles.subText, textAlign: 'center' }}>불러오는 중...</p>
              ) : allError ? (
                <p style={{ ...styles.subText, textAlign: 'center', color: '#FF4D6D', lineHeight: 1.6 }}>
                  {allError === 'index'
                    ? '전체 기록을 보려면 색인(transfers: type, createdAt)이 필요합니다. 브라우저 콘솔(F12)의 오류 링크로 만들 수 있습니다.'
                    : '기록을 불러오지 못했습니다. 잠시 후 다시 시도해 주십시오.'}
                </p>
              ) : allLetters.length === 0 ? (
                <p style={{ ...styles.subText, textAlign: 'center' }}>편지 기록이 없습니다.</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {allShown.map((l) => {
                    const when = l.createdAt && l.createdAt.toDate
                      ? l.createdAt.toDate().toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
                      : '';
                    return (
                      <div key={l.id} style={{ background: 'rgba(11,19,48,0.6)', borderRadius: '6px', padding: '10px 12px', fontSize: '13px' }}>
                        <div style={{ color: '#9DB0D6', fontSize: '12px', marginBottom: '6px', lineHeight: 1.5 }}>
                          📮 <b style={{ color: '#CFE0FF' }}>{l.fromId}</b> → <b style={{ color: '#CFE0FF' }}>{l.toId}</b>
                          {' '}({l.anon ? '익명으로 보냄' : '본인 이름으로 보냄'}) · {when}
                        </div>
                        <div style={letterTextStyle(postView === 'all' ? undefined : l.font)}>{l.body}</div>
                        {l.hasImage && l.imageNames && <LetterImages id={l.id} base={l.imageDir || `letterImages/${l.id}`} names={l.imageNames} lazy />}
                      </div>
                    );
                  })}
                </div>
              )}
              {!allLoading && !allError && allLetters.length > 0 && (allTotalPages > 1 || allHasMore) && (
                <div style={{ ...styles.pager, width: '100%', marginTop: '10px' }}>
                  <button onClick={goAllPrev} disabled={allPageNow <= 1 || allMoreLoading} aria-label="이전 페이지"
                    style={{ ...styles.pagerArrow, opacity: allPageNow <= 1 ? 0.3 : 1 }}>‹</button>
                  <div style={styles.pagerNums}>
                    {allPagerNumbers.map((n) => (
                      <button key={n} onClick={() => setAllPage(n)}
                        style={{ ...styles.pagerNum, ...(n === allPageNow ? styles.pagerNumOn : null) }}>{n}</button>
                    ))}
                  </div>
                  <button onClick={goAllNext} disabled={!allCanNext || allMoreLoading} aria-label="다음 페이지"
                    style={{ ...styles.pagerArrow, opacity: !allCanNext || allMoreLoading ? 0.3 : 1 }}>›</button>
                </div>
              )}
              <button
                onClick={() => loadAllLetters(false)}
                disabled={allLoading}
                style={{ ...styles.logoutBtn, marginTop: '12px', opacity: allLoading ? 0.5 : 1 }}
              >
                새로고침
              </button>
            </div>
          )}

          {postView === 'sent' && (
            <div style={{ width: '100%' }}>
              <p style={{ ...styles.subText, marginTop: 0, lineHeight: 1.6 }}>
                내가 보낸 편지를 다시 볼 수 있습니다. 익명으로 보낸 편지도 보낸 사람은 나로 확인됩니다.
              </p>
              {sentLoading && sentLetters.length === 0 ? (
                <p style={{ ...styles.subText, textAlign: 'center' }}>불러오는 중...</p>
              ) : sentError ? (
                <p style={{ ...styles.subText, textAlign: 'center', color: '#FF4D6D', lineHeight: 1.6 }}>
                  {sentError === 'index'
                    ? '보낸 편지를 보려면 관리자의 초기 설정(색인 만들기)이 필요합니다.'
                    : '보낸 편지를 불러오지 못했습니다. 잠시 후 다시 시도해 주십시오.'}
                </p>
              ) : sentLetters.length === 0 ? (
                <p style={{ ...styles.subText, textAlign: 'center' }}>보낸 편지가 없습니다.</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {sentShown.map((l) => {
                    const when = l.createdAt && l.createdAt.toDate
                      ? l.createdAt.toDate().toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
                      : '';
                    return (
                      <div key={l.id} style={{ background: 'rgba(11,19,48,0.6)', borderRadius: '6px', padding: '10px 12px', fontSize: '13px' }}>
                        <div style={{ color: '#9DB0D6', fontSize: '12px', marginBottom: '6px', lineHeight: 1.5 }}>
                          📤 <b style={{ color: '#CFE0FF' }}>{l.toId}</b> 님에게 ({l.anon ? '익명으로 보냄' : '본인 이름으로 보냄'}) · {when}
                        </div>
                        <div style={letterTextStyle(undefined)}>{l.body}</div>
                        {l.hasImage && l.imageNames && <LetterImages id={l.id} base={l.imageDir || `letterImages/${l.id}`} names={l.imageNames} lazy />}
                      </div>
                    );
                  })}
                </div>
              )}
              {!sentLoading && !sentError && sentLetters.length > 0 && (sentTotalPages > 1 || sentHasMore) && (
                <div style={{ ...styles.pager, width: '100%', marginTop: '10px' }}>
                  <button onClick={goSentPrev} disabled={sentPageNow <= 1 || sentMoreLoading} aria-label="이전 페이지"
                    style={{ ...styles.pagerArrow, opacity: sentPageNow <= 1 ? 0.3 : 1 }}>‹</button>
                  <div style={styles.pagerNums}>
                    {sentPagerNumbers.map((n) => (
                      <button key={n} onClick={() => setSentPage(n)}
                        style={{ ...styles.pagerNum, ...(n === sentPageNow ? styles.pagerNumOn : null) }}>{n}</button>
                    ))}
                  </div>
                  <button onClick={goSentNext} disabled={!sentCanNext || sentMoreLoading} aria-label="다음 페이지"
                    style={{ ...styles.pagerArrow, opacity: !sentCanNext || sentMoreLoading ? 0.3 : 1 }}>›</button>
                </div>
              )}
              <button
                onClick={() => loadSentLetters(false)}
                disabled={sentLoading}
                style={{ ...styles.logoutBtn, marginTop: '12px', opacity: sentLoading ? 0.5 : 1 }}
              >
                새로고침
              </button>
            </div>
          )}

          {postView === 'inbox' && (
            <div style={{ width: '100%' }}>
              {letterLoading && letters.length === 0 ? (
                <p style={{ ...styles.subText, textAlign: 'center' }}>불러오는 중...</p>
              ) : letterError ? (
                <p style={{ ...styles.subText, textAlign: 'center', color: '#FF4D6D', lineHeight: 1.6 }}>
                  {letterError === 'index'
                    ? '편지를 보려면 관리자의 초기 설정(색인 만들기)이 필요합니다.'
                    : '편지를 불러오지 못했습니다. 잠시 후 다시 시도해 주십시오.'}
                </p>
              ) : letters.length === 0 ? (
                <p style={{ ...styles.subText, textAlign: 'center' }}>받은 편지가 없습니다.</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {letterShown.map((l) => {
                    const when = l.createdAt && l.createdAt.toDate
                      ? l.createdAt.toDate().toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
                      : '';
                    return (
                      <div key={l.id} style={{ background: 'rgba(11,19,48,0.6)', borderRadius: '6px', padding: '10px 12px', fontSize: '13px' }}>
                        <div style={{ color: '#9DB0D6', fontSize: '12px', marginBottom: '6px' }}>
                          {l.fromName === '익명' ? '💌 익명의 편지' : `💌 ${l.fromName} 님의 편지`} · {when}
                        </div>
                        <div style={letterTextStyle(postView === 'all' ? undefined : l.font)}>{l.body}</div>
                        {l.hasImage && l.imageNames && <LetterImages id={l.id} base={`letterImages/${l.toUid}/${l.id}`} names={l.imageNames} />}
                      </div>
                    );
                  })}
                </div>
              )}
              {!letterLoading && !letterError && letters.length > 0 && (letterTotalPages > 1 || letterHasMore) && (
                <div style={{ ...styles.pager, width: '100%', marginTop: '10px' }}>
                  <button onClick={goLetterPrev} disabled={letterPageNow <= 1 || letterMoreLoading} aria-label="이전 페이지"
                    style={{ ...styles.pagerArrow, opacity: letterPageNow <= 1 ? 0.3 : 1 }}>‹</button>
                  <div style={styles.pagerNums}>
                    {letterPagerNumbers.map((n) => (
                      <button key={n} onClick={() => setLetterPage(n)}
                        style={{ ...styles.pagerNum, ...(n === letterPageNow ? styles.pagerNumOn : null) }}>{n}</button>
                    ))}
                  </div>
                  <button onClick={goLetterNext} disabled={!letterCanNext || letterMoreLoading} aria-label="다음 페이지"
                    style={{ ...styles.pagerArrow, opacity: !letterCanNext || letterMoreLoading ? 0.3 : 1 }}>›</button>
                </div>
              )}
              <button
                onClick={() => loadLetters(false)}
                disabled={letterLoading}
                style={{ ...styles.logoutBtn, marginTop: '12px', opacity: letterLoading ? 0.5 : 1 }}
              >
                새로고침
              </button>
            </div>
          )}
        </div>
      )}

      {(lockOther ? 'post' : activeTab) === 'ranking' && (
        <div className="main" style={styles.gameCard}>
          <div style={styles.gameTitle}>[ 달러 순위 ]</div>
          <p style={{ ...styles.subText, marginTop: 0, marginBottom: '12px' }}>
            같은 개수는 공동 순위입니다{myRank ? ` · 내 순위 ${myRank.rank}위` : ''}
          </p>

          <div style={{ width: '100%' }}>
            {rankingLoading && rankList.length === 0 ? (
              <p style={{ ...styles.subText, textAlign: 'center' }}>불러오는 중...</p>
            ) : rankingError ? (
              <p style={{ ...styles.subText, textAlign: 'center', color: '#FF4D6D', lineHeight: 1.6 }}>
                순위를 불러오지 못했습니다. 잠시 후 다시 시도해 주십시오.
              </p>
            ) : rankList.length === 0 ? (
              <p style={{ ...styles.subText, textAlign: 'center' }}>아직 순위가 없습니다.</p>
            ) : (
              rankList.slice((rankPageNow - 1) * RANK_VIEW, rankPageNow * RANK_VIEW).map((r) => {
                const mine = r.uid === user.uid;
                const medal = r.rank === 1 ? '#FBBF24' : r.rank === 2 ? '#D5DCE8' : r.rank === 3 ? '#D9A06B' : null;
                return (
                  <div
                    key={r.uid}
                    style={{
                      ...styles.rankRow,
                      borderColor: mine ? '#CFE0FF' : 'rgba(160,190,255,0.22)',
                      backgroundColor: mine ? 'rgba(160,190,255,0.22)' : 'rgba(40,62,130,0.4)',
                    }}
                  >
                    <div style={{ ...styles.rankNum, color: medal || '#9DB0D6', borderColor: medal || 'rgba(160,190,255,0.25)' }}>{r.rank}</div>
                    <div style={{ flex: 1, fontWeight: '700', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {r.userId}{mine && <span style={styles.meBadge}>나</span>}
                    </div>
                    <div style={{ fontWeight: '800', color: '#FBBF24' }}>{fmt(r.gold)}</div>
                  </div>
                );
              })
            )}
          </div>

          {!rankingLoading && !rankingError && rankList.length > 0 && (rankTotalPages > 1 || rankHasMore) && (
            <div style={{ ...styles.pager, width: '100%' }}>
              <button
                onClick={goRankPrev}
                disabled={rankPageNow <= 1 || rankingMoreLoading}
                aria-label="이전 페이지"
                style={{ ...styles.pagerArrow, opacity: rankPageNow <= 1 ? 0.3 : 1 }}
              >
                ‹
              </button>
              <div style={styles.pagerNums}>
                {rankPagerNumbers.map((n) => (
                  <button
                    key={n}
                    onClick={() => setRankPage(n)}
                    style={{ ...styles.pagerNum, ...(n === rankPageNow ? styles.pagerNumOn : null) }}
                  >
                    {n}
                  </button>
                ))}
              </div>
              <button
                onClick={goRankNext}
                disabled={!rankCanNext || rankingMoreLoading}
                aria-label="다음 페이지"
                style={{ ...styles.pagerArrow, opacity: !rankCanNext || rankingMoreLoading ? 0.3 : 1 }}
              >
                ›
              </button>
            </div>
          )}

          <button
            onClick={() => loadRanking(false, true)}
            disabled={rankingLoading}
            style={{ ...styles.logoutBtn, marginTop: '12px', opacity: rankingLoading ? 0.5 : 1 }}
          >
            {rankingLoading ? '불러오는 중...' : '새로고침'}
          </button>
        </div>
      )}
    </div>
  );
}

const panel = {
  backgroundColor: 'rgba(22,36,84,0.62)',
  border: '1px solid rgba(160,190,255,0.25)',
  borderRadius: '6px',
  boxShadow: 'inset 0 0 0 3px rgba(10,20,50,0.35)',
};

const styles = {
  container: {
    minHeight: '100vh', color: '#FFFFFF', display: 'flex', flexDirection: 'column',
    alignItems: 'center', justifyContent: 'center', padding: '24px 16px', boxSizing: 'border-box',
  },
  pageBg: {
    width: '100%', maxWidth: '380px', margin: '0 auto', padding: '16px 16px 48px',
    boxSizing: 'border-box', color: '#FFFFFF', minHeight: '100vh',
  },
  header: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', padding: '4px 2px 6px' },
  headerTitle: { fontSize: '20px', fontWeight: '800', letterSpacing: '0.5px', whiteSpace: 'nowrap' },
  adminBadge: {
    marginLeft: '6px', padding: '2px 6px', borderRadius: '4px', fontSize: '10px',
    fontWeight: '800', backgroundColor: '#FBBF24', color: '#0B1430',
  },
  dashboardCard: { ...panel, padding: '16px', boxSizing: 'border-box' },
  infoLabel: {
    padding: '6px 18px', fontWeight: '800', fontSize: '14px', cursor: 'pointer',
    color: '#9DB0D6', backgroundColor: 'transparent', border: 'none', borderBottom: '2px solid transparent',
  },
  infoLabelOn: {
    color: '#FFFFFF', backgroundColor: 'rgba(160,190,255,0.2)', borderBottom: '2px solid #CFE0FF',
  },
  infoRow: {
    display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px',
    padding: '11px 4px', fontSize: '13px', color: '#9DB0D6',
    borderBottom: '1px solid rgba(160,190,255,0.12)',
  },
  tabGroup: {
    display: 'flex', width: '100%', boxSizing: 'border-box', backgroundColor: 'rgba(10,18,48,0.6)',
    border: '1px solid rgba(160,190,255,0.25)', borderRadius: '6px', overflow: 'hidden',
  },
  tabBtn: {
    flex: 1, padding: '14px 0', border: 'none', borderRadius: 0,
    fontWeight: '700', fontSize: '14px', cursor: 'pointer',
  },
  subTabBtn: {
    flex: 1, padding: '10px 0', borderRadius: '4px', border: '1px solid rgba(160,190,255,0.22)',
    fontWeight: '700', fontSize: '12px', cursor: 'pointer',
  },
  gameCard: {
    ...panel, width: '100%', padding: '22px', display: 'flex', flexDirection: 'column',
    alignItems: 'center', boxSizing: 'border-box', animation: 'fadeUp .3s ease both',
  },
  gameTitle: { fontSize: '18px', fontWeight: '800', marginBottom: '8px', color: '#FFFFFF' },
  subText: { fontSize: '12px', color: '#9DB0D6' },
  subtitle: { fontSize: '13px', color: '#9DB0D6', marginBottom: '22px' },
  vsRow: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '14px', margin: '18px 0 14px' },
  handBox: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '6px' },
  handWho: { fontSize: '12px', color: '#9DB0D6', fontWeight: '700' },
  handFace: {
    width: '96px', height: '96px', borderRadius: '6px', boxSizing: 'border-box',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    fontSize: '52px', lineHeight: 1, fontWeight: '800', color: '#FFFFFF',
    background: 'linear-gradient(160deg, rgba(130,160,235,0.4), rgba(25,40,100,0.7))',
    border: '1px solid rgba(160,190,255,0.35)', boxShadow: 'inset 0 0 0 3px rgba(10,20,50,0.35)',
  },
  vsText: { fontSize: '14px', fontWeight: '800', color: '#9DB0D6', marginTop: '18px' },
  rankRow: {
    display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 12px', marginBottom: '8px',
    border: '1px solid', borderRadius: '4px', fontSize: '13px',
  },
  rankNum: {
    width: '28px', height: '28px', borderRadius: '50%', border: '1.5px solid', boxSizing: 'border-box',
    display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '13px', fontWeight: '800', flexShrink: 0,
  },
  meBadge: {
    marginLeft: '6px', padding: '1px 6px', borderRadius: '3px', fontSize: '10px', fontWeight: '800',
    backgroundColor: '#CFE0FF', color: '#0B1430',
  },
  buttonGroup: { display: 'flex', gap: '10px', width: '100%', maxWidth: '420px', marginTop: '8px', marginBottom: '16px' },
  choiceBtn: {
    flex: 1, padding: '13px', borderRadius: '4px', color: '#FFFFFF',
    fontWeight: '700', border: '1.5px solid rgba(160,190,255,0.22)', cursor: 'pointer', fontSize: '13px',
  },
  input: {
    width: '100%', backgroundColor: 'rgba(8,15,40,0.7)', border: '1px solid rgba(160,190,255,0.25)',
    borderRadius: '4px', padding: '14px', color: '#FFFFFF', fontSize: '16px',
    fontWeight: '700', textAlign: 'center', boxSizing: 'border-box', outline: 'none',
  },
  actionBtn: {
    width: '100%', maxWidth: '420px', background: 'linear-gradient(180deg, #E4EEFF, #A9C4FF)', border: 'none',
    borderRadius: '4px', padding: '15px', color: '#0B1430', fontSize: '15px', fontWeight: '800', cursor: 'pointer',
  },
  shopGrid: {
    display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))',
    gap: '10px', width: '100%', marginTop: '14px',
  },
  shopCard: {
    position: 'relative', padding: '10px', borderRadius: '4px', boxSizing: 'border-box',
    backgroundColor: 'rgba(40,62,130,0.45)', border: '1px solid rgba(160,190,255,0.25)',
  },
  priceTag: { position: 'absolute', top: '14px', right: '16px', fontSize: '13px', fontWeight: '800', color: '#FBBF24' },
  thumbImg: { position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain' },
  thumb: {
    position: 'relative', overflow: 'hidden', height: '96px', borderRadius: '3px', marginBottom: '8px', fontSize: '42px',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    background: 'linear-gradient(160deg, rgba(130,160,235,0.4), rgba(25,40,100,0.7))',
  },
  qtyRow: { display: 'flex', gap: '6px', marginBottom: '8px' },
  qtyBtn: {
    width: '32px', border: '1px solid rgba(160,190,255,0.3)', borderRadius: '4px',
    backgroundColor: 'rgba(10,20,50,0.55)', color: '#FFFFFF', fontSize: '16px', fontWeight: '800', cursor: 'pointer',
  },
  qtyInput: {
    flex: 1, minWidth: 0, textAlign: 'center', padding: '7px 0', fontSize: '14px', fontWeight: '700',
    color: '#FFFFFF', backgroundColor: 'rgba(8,15,40,0.7)', border: '1px solid rgba(160,190,255,0.3)',
    borderRadius: '4px', outline: 'none',
  },
  buyBtn: {
    width: '100%', border: 'none', borderRadius: '4px', padding: '10px 6px', color: '#0B1430',
    fontSize: '12px', fontWeight: '800', background: 'linear-gradient(180deg, #E4EEFF, #A9C4FF)',
  },
  pager: { display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '6px', marginTop: '10px', maxWidth: '100%' },
  pagerArrow: {
    width: '28px', height: '32px', flexShrink: 0, fontSize: '22px', lineHeight: 1, cursor: 'pointer',
    color: '#CFE0FF', backgroundColor: 'transparent', border: 'none',
  },
  pagerNums: {
    display: 'flex', border: '1px solid rgba(160,190,255,0.3)', borderRadius: '4px', overflow: 'hidden',
    minWidth: 0, flex: '0 1 auto',
  },
  pagerNum: {
    minWidth: '18px', flex: '1 1 auto', height: '32px', padding: '0 3px', fontSize: '12px', fontWeight: '700', cursor: 'pointer',
    color: '#9DB0D6', backgroundColor: 'rgba(10,20,50,0.55)', border: 'none',
    borderRight: '1px solid rgba(160,190,255,0.2)',
  },
  pagerNumOn: { color: '#FFFFFF', backgroundColor: 'rgba(160,190,255,0.3)' },
  useBtn: {
    padding: '4px 10px', borderRadius: '4px', fontSize: '11px', fontWeight: '800', cursor: 'pointer',
    color: '#0B1430', border: 'none', background: 'linear-gradient(180deg, #E4EEFF, #A9C4FF)',
  },
  logoutBtn: {
    backgroundColor: 'transparent', border: '1px solid rgba(160,190,255,0.3)', color: '#CFE0FF',
    padding: '5px 12px', borderRadius: '4px', fontSize: '11px', cursor: 'pointer',
    whiteSpace: 'nowrap', flexShrink: 0,
  },
  resultBox: {
    width: '100%', maxWidth: '420px', padding: '13px', backgroundColor: 'rgba(8,15,40,0.7)', border: '1px solid',
    borderRadius: '4px', textAlign: 'center', fontSize: '13px', fontWeight: '700',
    marginTop: '14px', boxSizing: 'border-box', animation: 'fadeUp .3s ease both',
  },
  historyRow: {
    display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px',
    padding: '12px', marginBottom: '8px', backgroundColor: 'rgba(40,62,130,0.4)',
    border: '1px solid rgba(160,190,255,0.22)', borderRadius: '4px', fontSize: '13px',
  },
};

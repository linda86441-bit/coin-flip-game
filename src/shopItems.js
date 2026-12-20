// 상점 아이템 목록 - 클라이언트에서 아이템을 고칠 때는 이 파일만 고치면 됩니다.
//
// ★ id 는 한 번 정하면 바꾸지 마세요. (보유 아이템·내역이 id 로 저장됩니다)
//   이름(name)·설명(desc)·이미지(img)는 언제든 자유롭게 바꿔도 됩니다.
// ★ 가격(price)은 '칭찬 스티커 개수'입니다. 가격을 바꾸거나 아이템을 추가하면 firestore.rules 맨 위의 prices() 도 같은 값으로 고치세요.
//
// img: public/images 폴더에 넣은 파일 이름 (파일이 없으면 icon 이모지가 대신 보입니다)
// usage: 아이템을 누가 '사용'할 수 있는지
//   'self'   유저가 직접 사용 (내 정보의 [사용] 버튼)
//   'system' 시스템(관리자) 계정만 유저의 아이템을 사용 처리할 수 있음
//   'none'   사용 불가 (소장용이거나 자동으로 쓰이는 아이템)
// ★ 'self'/'system' 을 바꾸면 firestore.rules 의 selfUsable() / adminUsable() 도 같이 고치세요.
export const SHOP_ITEMS = [
  { id: 'item_01', name: '확성기', price: 25, desc: '나를 봐라!\n사용 시, 본인의 게시글 1개를 하루 동안 공지에 올릴 수 있다.\n러닝 도중 1번만 사용이 가능하다.', img: 'item1.png', icon: '🎁', usage: 'system', useNote: '시스템 계정이 사용 처리합니다' },
  { id: 'item_02', name: '사탕', price: 5, desc: 'Eat me!\n알록달록한 사탕이 잔뜩이다.\n호감 쌓기엔 단것만 한 것이 없을 테다.', img: 'item2.png', icon: '🎁', usage: 'none', useNote: '소장용 (사용 불가)' },
  { id: 'item_03', name: '구형통신기', price: 30, desc: '모시모시?\n2개가 한 쌍으로, 나눠 가질 수 있다.\n구형이기에 지도 내 거리만큼의 범위에서만 통신이 가능하다.', img: 'item3.png', icon: '🎁', usage: 'none', pack: 2, freeSend: true, useNote: '소장용 (사용 불가) · 1개 구매 시 2개 지급, 양도에 전달권 불필요' },
  { id: 'item_04', name: '전달권', price: 5, desc: '이 편지는 경계구역에서 시작되었으며·······.\n아이템 양도 및 편지 전달이 가능하다.', img: 'item4.png', icon: '🎁', usage: 'none', useNote: '아이템을 양도할 때 자동으로 사용됩니다' },
];

// 아이템 양도에 필요한 '전달권' 아이템의 id. (양도할 때마다 전달권 1개가 사용됩니다)
// ★ firestore.rules 의 ticket() 도 같은 id 로 맞춰 두어야 합니다.
export const TICKET_ID = 'item_04';

const BY_ID = Object.fromEntries(SHOP_ITEMS.map((i) => [i.id, i]));

// 저장된 키(id) → 화면에 보여줄 이름. 예전 기록(이름으로 저장된 것)은 그대로 보여줍니다.
// pack: 1개를 구매할 때 지급되는 개수 (기본 1) / freeSend: 양도할 때 전달권이 필요 없는 아이템
// ★ firestore.rules 의 packOf() / freeSend() 도 같게 맞춰 두어야 합니다.
export const packOf = (key) => (BY_ID[key] && BY_ID[key].pack) || 1;
export const freeSendOf = (key) => !!(BY_ID[key] && BY_ID[key].freeSend);
export const usageOf = (key) => (BY_ID[key] ? BY_ID[key].usage : 'none');
export const useNoteOf = (key) => (BY_ID[key] ? BY_ID[key].useNote || '' : '');

export const itemLabel = (key) => (BY_ID[key] ? BY_ID[key].name : key);

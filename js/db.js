// 명함첩 저장소: 휴대폰 브라우저 안(IndexedDB)에만 저장한다. 서버로 보내지 않는다.
const DB_NAME = "bizcard", STORE = "cards";
let dbp = null;

function open() {
  if (!dbp) {
    dbp = new Promise((ok, fail) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "id", autoIncrement: true });
      req.onsuccess = () => ok(req.result);
      req.onerror = () => fail(req.error);
    });
  }
  return dbp;
}

async function tx(mode, fn) {
  const db = await open();
  return new Promise((ok, fail) => {
    const t = db.transaction(STORE, mode);
    const r = fn(t.objectStore(STORE));
    t.oncomplete = () => ok(r?.result);
    t.onerror = () => fail(t.error);
  });
}

// 이 기기의 현지 시각 (toISOString 은 UTC라 한국 시각과 9시간 차이)
const now = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace("T", " "); };

export const db = {
  all: async () => ((await tx("readonly", (s) => s.getAll())) || []).sort((a, b) => b.id - a.id),
  get: (id) => tx("readonly", (s) => s.get(id)),
  add: (card) => tx("readwrite", (s) => s.add({ ...card, created_at: now(), updated_at: now() })),
  put: (card) => tx("readwrite", (s) => s.put({ ...card, updated_at: now() })),
  remove: (id) => tx("readwrite", (s) => s.delete(id)),
  /** 백업 복원용: id를 새로 매겨 추가 */
  importMany: (cards) => tx("readwrite", (s) => { for (const c of cards) { const { id, ...rest } = c; s.add(rest); } }),
};

/** 브라우저가 공간 부족 시 데이터를 지우지 않도록 요청 (홈 화면에 설치하면 대부분 허용) */
export async function requestPersist() {
  try { return navigator.storage?.persist ? await navigator.storage.persist() : false; } catch { return false; }
}

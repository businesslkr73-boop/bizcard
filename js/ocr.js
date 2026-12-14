// 휴대폰 브라우저 안에서 동작하는 OCR (Tesseract.js, 한국어+영어). 사진이 밖으로 나가지 않는다.
// 첫 실행 때 인식 모델(약 10MB)을 내려받고, 이후에는 휴대폰에 저장된 모델을 쓴다(오프라인 가능).

const TESSERACT_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
let workerPromise = null;
let onProgress = () => {};

export function setProgressHandler(fn) { onProgress = fn; }

function loadScript(src) {
  return new Promise((ok, fail) => {
    if (window.Tesseract) return ok();
    const s = document.createElement("script");
    s.src = src; s.onload = ok;
    s.onerror = () => fail(new Error("인식 엔진을 내려받지 못했습니다. 인터넷 연결을 확인하세요 (처음 한 번 필요)."));
    document.head.appendChild(s);
  });
}

const STEP = {
  "loading tesseract core": "인식 엔진 불러오는 중",
  "initializing tesseract": "인식 엔진 준비 중",
  "loading language traineddata": "한글 인식 모델 내려받는 중(처음 한 번)",
  "loading language traineddata (from cache)": "한글 인식 모델 불러오는 중",
  "initializing api": "인식 준비 중",
  "recognizing text": "글자 인식 중",
};

export function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      await loadScript(TESSERACT_URL);
      const w = await window.Tesseract.createWorker(["kor", "eng"], 1, {
        logger: (m) => onProgress(STEP[m.status] || m.status, m.progress),
      });
      await w.setParameters({ preserve_interword_spaces: "1", tessedit_pageseg_mode: "6" });
      return w;
    })().catch((e) => { workerPromise = null; throw e; });
  }
  return workerPromise;
}

/** 사진 → 회색조·대비 보정 캔버스 (긴 변 maxSide) */
export async function prepareImage(blob, maxSide = 2000) {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((ok, fail) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => fail(new Error("사진을 열 수 없습니다")); i.src = url; });
    const scale = Math.min(maxSide / Math.max(img.naturalWidth, img.naturalHeight), 2);
    const c = document.createElement("canvas");
    c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(img, 0, 0, c.width, c.height);
    // 회색조 + 자동 대비(하위·상위 1% 잘라 늘리기): 그늘진 사진의 글자를 또렷하게
    const d = g.getImageData(0, 0, c.width, c.height), px = d.data, hist = new Uint32Array(256);
    for (let i = 0; i < px.length; i += 4) {
      const y = (px[i] * 299 + px[i + 1] * 587 + px[i + 2] * 114) / 1000 | 0;
      px[i] = y; hist[y]++;
    }
    const n = px.length / 4, cut = n * 0.01;
    let lo = 0, hi = 255, acc = 0;
    while (lo < 255 && (acc += hist[lo]) < cut) lo++;
    acc = 0;
    while (hi > 0 && (acc += hist[hi]) < cut) hi--;
    const span = Math.max(1, hi - lo);
    for (let i = 0; i < px.length; i += 4) {
      const v = Math.max(0, Math.min(255, ((px[i] - lo) * 255) / span));
      px[i] = px[i + 1] = px[i + 2] = v;
    }
    g.putImageData(d, 0, 0);
    return c;
  } finally {
    URL.revokeObjectURL(url);
  }
}

const coreText = (t) => t.replace(/[^0-9A-Za-z가-힣@]/g, "");

// 잡음 줄: 글자 없음, 신뢰도 낮은 짧은 조각, 의미 없는 짧은 영문(테두리·로고를 글자로 읽은 것)
function isNoise(text, conf) {
  const core = coreText(text);
  if (!core) return true;
  if (conf < 60 && core.length <= 3) return true;
  if (/^[A-Za-z]{1,2}$/.test(core) || /^[a-z]{3}$/.test(core)) return true;
  return false;
}

// 글자 높이가 비슷한 단어끼리 묶기 (큰 이름 + 작은 직함 → 두 묶음)
// 잘못 읽은 조각('=', '，' 같이 글자가 없거나 신뢰도가 아주 낮은 것)은 따로 묶지 않고 다음 묶음에 붙인다
// ('홍'을 '='로 읽으면 크기가 작게 잡혀 이름 묶음에서 떨어져 나가기 때문)
export function segmentsBySize(words) {
  const segs = [];
  let pending = [];
  for (const w of words) {
    const h = w.bbox.y1 - w.bbox.y0;
    if (!/[0-9A-Za-z가-힣]/.test(w.text) || w.confidence < 40) { pending.push(w); continue; }
    const last = segs[segs.length - 1];
    if (last && !pending.length && h / last.h > 0.7 && h / last.h < 1.4) { last.words.push(w); last.h = Math.max(last.h, h); }
    else if (last && pending.length && h / last.h > 0.7 && h / last.h < 1.4) { last.words.push(...pending, w); last.h = Math.max(last.h, h); }
    else segs.push({ words: [...pending, w], h });
    pending = [];
  }
  if (pending.length) {
    if (segs.length) segs[segs.length - 1].words.push(...pending);
    else segs.push({ words: pending, h: Math.max(...pending.map((w) => w.bbox.y1 - w.bbox.y0)) });
  }
  return segs;
}

// Tesseract는 글자 높이 30~50px에서 가장 정확하다. 조각을 이 크기로 맞추고 흰 여백을 둘러 새 캔버스로 만든다.
const TARGET_H = 40;
function cropScaled(canvas, x0, y0, x1, y1) {
  const h = Math.max(1, y1 - y0), w = Math.max(1, x1 - x0);
  const pad = Math.round(h * 0.2);
  const sx = Math.max(0, x0 - pad), sy = Math.max(0, y0 - pad);
  const sw = Math.min(canvas.width, x1 + pad) - sx, sh = Math.min(canvas.height, y1 + pad) - sy;
  const scale = Math.min(2, Math.max(0.2, TARGET_H / h));
  const margin = 16;
  const c = document.createElement("canvas");
  c.width = Math.round(sw * scale) + margin * 2; c.height = Math.round(sh * scale) + margin * 2;
  const g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
  g.imageSmoothingQuality = "high";
  g.drawImage(canvas, sx, sy, sw, sh, margin, margin, c.width - margin * 2, c.height - margin * 2);
  return c;
}

// 글자 사이 넓은 빈칸 줄이기: '홍  길  동'처럼 자간이 넓은 이름은 그대로 읽으면 'BES'처럼 틀린다.
// 잉크가 없는 세로줄이 이어진 구간을 짧게 줄여 글자를 붙인다 (TARGET_H 기준 높이에서).
function closeGaps(src) {
  const g0 = src.getContext("2d", { willReadFrequently: true });
  const { width: W, height: H } = src;
  const px = g0.getImageData(0, 0, W, H).data;
  const ink = new Uint8Array(W);
  for (let x = 0; x < W; x++) for (let y = 0; y < H; y++) if (px[(y * W + x) * 4] < 110) { ink[x] = 1; break; }
  const keepGap = Math.round(TARGET_H * 0.12);
  const cols = []; // 남길 세로줄 구간 [시작, 끝)
  let x = 0;
  while (x < W) {
    const start = x, on = ink[x];
    while (x < W && ink[x] === on) x++;
    if (on || x - start <= keepGap || start === 0 || x === W) cols.push([start, x]);
    else cols.push([start, start + keepGap]);
  }
  const c = document.createElement("canvas");
  c.width = cols.reduce((a, [s0, e]) => a + e - s0, 0); c.height = H;
  const g = c.getContext("2d");
  let dx = 0;
  for (const [s0, e] of cols) { g.drawImage(src, s0, 0, e - s0, H, dx, 0, e - s0, H); dx += e - s0; }
  return c;
}

// 2단계: 큰 글씨 줄·신뢰도 낮은 줄을 다시 읽는다. 여러 방법 중 신뢰도가 높은 쪽을 쓴다.
//  ① 글자 크기별 조각으로 나눠 읽기 (큰 이름 + 작은 직함이 섞인 줄에 강함)
//  ② 줄 전체를 한 번에 읽기 (명조체처럼 단어 상자가 글자 조각으로 쪼개지는 줄에 강함)
//  ③ (큰 글씨) 글자 사이 빈칸을 줄여 읽기 — 한글이 나올 때만 채택
async function readBox(worker, canvas, boxes, tight = false) {
  const x0 = Math.min(...boxes.map((b) => b.bbox.x0)), x1 = Math.max(...boxes.map((b) => b.bbox.x1));
  const y0 = Math.min(...boxes.map((b) => b.bbox.y0)), y1 = Math.max(...boxes.map((b) => b.bbox.y1));
  let crop = cropScaled(canvas, x0, y0, x1, y1);
  if (tight) crop = closeGaps(crop);
  const { data } = await worker.recognize(crop);
  return { text: data.text.replace(/\s+/g, " ").trim(), conf: data.confidence, h: y1 - y0 };
}

export async function rereadLine(worker, canvas, line, big = false) {
  const segs = segmentsBySize(line.words || []);
  const tries = [];
  await worker.setParameters({ tessedit_pageseg_mode: "7" });
  try {
    tries.push([await readBox(worker, canvas, [line])]);                       // ② 줄 전체
    if (segs.length >= 2 && segs.length <= 4) {                                // ① 크기별 조각 (조각이 너무 많으면 글자 단위로 쪼개진 것)
      const parts = [];
      for (const seg of segs) parts.push(await readBox(worker, canvas, seg.words));
      tries.push(parts);
    }
    if (big) {                                                                 // ③ 큰 글씨: 빈칸 줄여 조각별
      const groups = segs.length >= 2 && segs.length <= 4 ? segs.map((sg) => sg.words) : [[line]];
      const parts = [];
      for (const grp of groups) {
        const t = await readBox(worker, canvas, grp, true);
        parts.push(/[가-힣]/.test(t.text) ? t : await readBox(worker, canvas, grp));
      }
      tries.push(parts);
    }
  } finally {
    await worker.setParameters({ tessedit_pageseg_mode: "6" });
  }
  const scored = tries.map((parts) => ({
    text: parts.map((p) => p.text).filter(Boolean).join(" "),
    conf: parts.reduce((a, p) => a + p.conf, 0) / parts.length,
  }));
  scored.sort((a, b) => b.conf - a.conf);
  console.debug("재인식 후보", JSON.stringify(scored.map((x) => [x.text, Math.round(x.conf)])));
  return scored[0];
}

// ---------- 방향 자동 맞춤 ----------
// 세로 명함을 가로로 찍거나 옆으로 누운 사진: 글자가 누워 있으면 신뢰도 높은 단어가 거의 없다.
export function rotateCanvas(src, deg) {
  if (!deg) return src;
  const c = document.createElement("canvas");
  const side = deg % 180 !== 0;
  c.width = side ? src.height : src.width; c.height = side ? src.width : src.height;
  const g = c.getContext("2d");
  g.translate(c.width / 2, c.height / 2); g.rotate((deg * Math.PI) / 180);
  g.drawImage(src, -src.width / 2, -src.height / 2);
  return c;
}

function shrink(src, maxSide) {
  const k = Math.min(1, maxSide / Math.max(src.width, src.height));
  if (k === 1) return src;
  const c = document.createElement("canvas");
  c.width = Math.round(src.width * k); c.height = Math.round(src.height * k);
  c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
  return c;
}

// 읽기 점수: 신뢰도 75 이상인 단어의 글자 수 합
function readScore(data) {
  let n = 0;
  for (const w of data.words || []) {
    const core = coreText(w.text);
    if (w.confidence >= 75 && core.length >= 2) n += core.length;
  }
  return n;
}

const GOOD_ENOUGH = 40; // 이만큼 읽히면 방향이 맞다고 본다

async function chooseRotation(worker, canvas, firstScore) {
  if (firstScore >= GOOD_ENOUGH) return 0;
  const small = shrink(canvas, 1200);
  const scores = [];
  for (const deg of [0, 90, 270, 180]) {
    const { data } = await worker.recognize(rotateCanvas(small, deg), {}, { text: true, blocks: true });
    scores.push([readScore(data), deg]);
  }
  scores.sort((a, b) => b[0] - a[0]);
  const zero = scores.find((x) => x[1] === 0)[0];
  console.debug("방향 점수", JSON.stringify(scores));
  return scores[0][1] !== 0 && scores[0][0] > Math.max(8, zero * 1.5) ? scores[0][1] : 0;
}

const junkCount = (t) => t.split(/\s+/).filter((w) => w && !/[0-9A-Za-z가-힣]/.test(w)).length;

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };

/** 사진 → [{text, height, confidence}] (위→아래 줄 순서) */
export async function recognize(blob) {
  const t0 = performance.now();
  let canvas = await prepareImage(blob);
  const worker = await getWorker();
  let { data } = await worker.recognize(canvas, {}, { blocks: true, text: true });
  const rotation = await chooseRotation(worker, canvas, readScore(data));
  if (rotation) {
    console.debug("사진을", rotation, "도 돌려서 다시 읽음");
    canvas = rotateCanvas(canvas, rotation);
    ({ data } = await worker.recognize(canvas, {}, { blocks: true, text: true }));
  }
  const raw = [];
  for (const b of data.blocks || []) for (const p of b.paragraphs) for (const l of p.lines) raw.push(l);
  const medH = median(raw.map((l) => l.bbox.y1 - l.bbox.y0));
  const lines = [];
  for (const l of raw) {
    let text = l.text.replace(/\s+/g, " ").trim(), conf = l.confidence, height = l.bbox.y1 - l.bbox.y0;
    const big = height > medH * 1.5; // 이름·회사명처럼 크게 인쇄된 줄
    // 잡음 판정보다 먼저 다시 읽는다: 큰 이름을 'S23'처럼 잘못 읽은 줄도 살릴 수 있게
    if (conf < 88 || big) {
      const again = await rereadLine(worker, canvas, l, big);
      // 큰 글씨는 알맞은 크기로 다시 읽은 쪽이 더 믿을 만하다 → 신뢰도가 같거나 높으면 채택
      // 글자 없는 조각('=' 등)이 줄어들면 신뢰도가 조금(5 이내) 낮아도 채택: '= 길 동' → '홍길동'
      const cleaner = !!again && junkCount(again.text || "") < junkCount(text) && again.conf >= conf - 5;
      const better = again && again.text && (again.conf > conf + (big ? 0 : 3) || (big && again.conf === conf) || cleaner
        || (isNoise(text, conf) && !isNoise(again.text, again.conf)));
      if (better) {
        console.debug("2단계 재인식", JSON.stringify(text), "→", JSON.stringify(again.text), Math.round(conf), "→", Math.round(again.conf));
        text = again.text; conf = again.conf;
      }
    }
    if (isNoise(text, conf)) continue;
    lines.push({ text, height, confidence: conf / 100, y: l.bbox.y0 });
  }
  lines.sort((a, b) => a.y - b.y);
  return { lines, rotation, elapsed_ms: Math.round(performance.now() - t0), engine: "tesseract.js" };
}

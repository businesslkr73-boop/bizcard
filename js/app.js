// 명함인식 웹앱: 촬영 → (휴대폰 안에서) 인식 → 확인·수정 → 명함첩 저장
import { CARD_FIELDS, loadParser } from "./parser.js";
import { recognize, setProgressHandler, getWorker } from "./ocr.js";
import { db, requestPersist } from "./db.js";
import { toCsv, toVcard, toBackup, fromBackup, saveFile, saveContact, telHref } from "./exporter.js";
import { openCamera, backCameras, focusAt, sharpness, FocusTracker } from "./camera.js";

export const MAKER = "feedback loop for everything";

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const FIELDS = [
  ["name", "이름"], ["company", "회사"], ["department", "부서"], ["title", "직함"],
  ["mobile", "휴대폰", "tel"], ["tel", "전화", "tel"], ["fax", "팩스", "tel"], ["email", "이메일", "email"],
  ["address", "주소", "", true], ["website", "홈페이지", "url", true], ["memo", "메모", "", true],
];
const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isMobile = isIOS || /Android|Mobile/i.test(navigator.userAgent);
const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

const video = $("#video"), box = $("#cameraBox"), preview = $("#preview");
const form = $("#cardForm"), statusEl = $("#status"), progressEl = $("#progress");
let parser, stream = null, current = null, currentImage = null, version = "";

// ---------- 공통 ----------
function setStatus(msg, kind = "") { statusEl.textContent = msg; statusEl.className = "status " + kind; }
function setProgress(p) {
  progressEl.classList.toggle("hidden", p == null);
  if (p != null) progressEl.firstElementChild.style.width = Math.round(p * 100) + "%";
}
function buildGrid(el) {
  el.innerHTML = FIELDS.map(([k, label, type, wide]) => `<label class="${wide ? "wide" : ""}">${label}` +
    (k === "memo" ? `<textarea name="${k}" rows="2" placeholder="만난 곳, 용건 등"></textarea>`
      : `<input name="${k}" ${type ? `type="${type === "url" ? "text" : type}" inputmode="${type === "url" ? "url" : type}"` : ""}>`) + `</label>`).join("");
}
buildGrid($("#scanGrid"));
buildGrid($("#editGrid"));

// ---------- 탭 ----------
function showView(name) {
  document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x.dataset.view === name));
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === "view-" + name));
  if (name === "list") loadList();
  if (name === "more") showStorage();
}
document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => showView(t.dataset.view)));

// ---------- 카메라 ----------
const canLiveCamera = !!navigator.mediaDevices?.getUserMedia && window.isSecureContext;
if (!canLiveCamera) $("#btnCamera").classList.add("hidden");

const focusBadge = $("#focusBadge"), camSelect = $("#camSelect"), btnOrient = $("#btnOrient");

// 명함 방향: 가로(기본) / 세로. 마지막 선택을 기억한다
function setOrientation(portrait) {
  $(".guide").classList.toggle("portrait", portrait);
  btnOrient.textContent = portrait ? "▯ 세로 명함 → 가로로" : "▭ 가로 명함 → 세로로";
  localStorage.setItem("bizcard.portrait", portrait ? "1" : "0");
  tracker?.reset?.();
}
btnOrient.addEventListener("click", (e) => {
  e.stopPropagation(); // 화면 터치 초점과 겹치지 않게
  setOrientation(!$(".guide").classList.contains("portrait"));
});
const tracker = new FocusTracker();
let meterTimer = null;

async function startCamera(deviceId) {
  stopCamera(true);
  stream = await openCamera(deviceId);
  video.srcObject = stream;
  await video.play();
  box.className = "camera-box live";
  $("#btnCamera").classList.add("hidden");
  $("#btnShot").classList.remove("hidden");
  $("#btnRetake").classList.add("hidden");
  tracker.reset();
  btnOrient.classList.remove("hidden");
  setOrientation(localStorage.getItem("bizcard.portrait") === "1");
  startFocusMeter();
  fillCameraList();
  $("#camTip").textContent = isIOS
    ? "명함에서 15~20cm 떨어져 찍으세요. 너무 가까우면 초점이 안 맞습니다. 틀이 초록색이 되면 촬영하세요."
    : "화면을 누르면 그 위치에 초점을 맞춥니다. 틀이 초록색이 되면 촬영하세요.";
  getWorker().catch(() => {}); // 촬영하는 동안 인식 엔진을 미리 준비
}

// 후면 카메라가 여러 개면 고를 수 있게 (초점이 안 맞을 때 다른 렌즈로)
async function fillCameraList() {
  const cams = backCameras(await navigator.mediaDevices.enumerateDevices());
  const cur = stream?.getVideoTracks()[0]?.getSettings().deviceId;
  if (cams.length < 2) { camSelect.classList.add("hidden"); return; }
  camSelect.innerHTML = cams.map((c, i) => `<option value="${esc(c.deviceId)}" ${c.deviceId === cur ? "selected" : ""}>${esc(c.label || `카메라 ${i + 1}`)}</option>`).join("");
  camSelect.classList.remove("hidden");
}
camSelect.addEventListener("change", () => startCamera(camSelect.value).catch((e) => setStatus("카메라 전환 실패: " + e.message, "error")));

$("#btnCamera").addEventListener("click", async () => {
  try {
    await startCamera();
  } catch (e) {
    const how = isIOS ? "설정 → 앱 → Safari → 카메라 → '허용'으로 바꾼 뒤 다시 여세요."
      : "주소창 왼쪽 자물쇠(또는 ⓘ) → 권한 → 카메라 '허용' 후 새로고침하세요.";
    setStatus(`카메라를 열 수 없습니다 (${e.name}). ${how} 또는 '사진 선택'을 쓰세요.`, "error");
  }
});

// 화면을 누르면 그 위치에 초점 (지원 기기: 안드로이드 Chrome 등)
box.addEventListener("click", async (e) => {
  if (!stream || !box.classList.contains("live")) return;
  const r = box.getBoundingClientRect();
  const ring = document.createElement("div");
  ring.className = "focus-ring"; ring.style.left = `${e.clientX - r.left}px`; ring.style.top = `${e.clientY - r.top}px`;
  box.appendChild(ring); setTimeout(() => ring.remove(), 700);
  tracker.reset();
  await focusAt(stream.getVideoTracks()[0], (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
});

const FOCUS_TEXT = { good: "초점 맞음 ✓ 촬영하세요", mid: "조금만 더… 흔들리지 않게", bad: "초점이 흐립니다 · 조금 멀리", none: "명함을 틀 안에 맞춰 주세요" };
function startFocusMeter() {
  clearInterval(meterTimer);
  focusBadge.classList.remove("hidden");
  meterTimer = setInterval(() => {
    if (!video.videoWidth) return;
    const r = guideRect();
    const { level } = tracker.update(sharpness(video, r.sx, r.sy, r.sw, r.sh));
    focusBadge.className = `focus-badge ${level}`;
    focusBadge.textContent = FOCUS_TEXT[level];
    $(".guide").classList.toggle("good", level === "good");
  }, 250);
}

function stopCamera(keepButtons) {
  clearInterval(meterTimer); meterTimer = null;
  focusBadge.classList.add("hidden");
  btnOrient.classList.add("hidden");
  $(".guide").classList.remove("good");
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  if (keepButtons) return;
  camSelect.classList.add("hidden");
  $("#btnShot").classList.add("hidden");
  if (canLiveCamera) $("#btnCamera").classList.remove("hidden");
}

// 화면의 안내 틀이 비디오 원본에서 차지하는 영역
function guideRect() {
  const vw = video.videoWidth, vh = video.videoHeight;
  const br = box.getBoundingClientRect(), gr = $(".guide").getBoundingClientRect();
  const scale = Math.max(br.width / vw, br.height / vh);
  const ox = (br.width - vw * scale) / 2, oy = (br.height - vh * scale) / 2;
  const m = 0.04 * gr.width;
  let sx = (gr.left - br.left - m - ox) / scale, sy = (gr.top - br.top - m - oy) / scale;
  let sw = (gr.width + 2 * m) / scale, sh = (gr.height + 2 * m) / scale;
  sx = Math.max(0, sx); sy = Math.max(0, sy); sw = Math.min(vw - sx, sw); sh = Math.min(vh - sy, sh);
  return { sx, sy, sw, sh };
}

// 촬영: 약 0.8초 동안 여러 장면을 보고 가장 선명한 장면을 고른다 (흔들림·초점 이동 보정)
async function captureSharpest(frames = 8, gap = 100) {
  const r = guideRect();
  const c = document.createElement("canvas");
  c.width = Math.round(r.sw); c.height = Math.round(r.sh);
  const g = c.getContext("2d");
  let best = -1;
  for (let i = 0; i < frames; i++) {
    const s = sharpness(video, r.sx, r.sy, r.sw, r.sh);
    if (s > best) { best = s; g.drawImage(video, r.sx, r.sy, r.sw, r.sh, 0, 0, c.width, c.height); }
    await new Promise((ok) => setTimeout(ok, gap));
  }
  console.debug("촬영 선명도", Math.round(best));
  return new Promise((ok) => c.toBlob(ok, "image/jpeg", 0.92));
}

$("#btnShot").addEventListener("click", async () => {
  $("#btnShot").disabled = true;
  focusBadge.textContent = "가장 선명한 장면 고르는 중…";
  try {
    const blob = await captureSharpest();
    stopCamera();
    run(blob);
  } finally {
    $("#btnShot").disabled = false;
  }
});
$("#fileInput").addEventListener("change", (e) => {
  const f = e.target.files[0];
  e.target.value = "";
  if (f) { stopCamera(); run(f); }
});
$("#btnRetake").addEventListener("click", () => {
  box.className = "camera-box";
  form.classList.add("hidden");
  $("#btnRetake").classList.add("hidden");
  setStatus("명함을 촬영하면 여기에서 인식 결과를 확인하고 고칠 수 있습니다.");
  if (canLiveCamera) $("#btnCamera").click();
});
$("#btnCancel").addEventListener("click", () => $("#btnRetake").click());

// 저장용 사진: 긴 변 1200px JPEG (휴대폰 저장 공간 절약)
async function thumbnail(blob, maxSide = 1200) {
  try {
    const url = URL.createObjectURL(blob);
    const img = await new Promise((ok, fail) => { const i = new Image(); i.onload = () => ok(i); i.onerror = fail; i.src = url; });
    URL.revokeObjectURL(url);
    const s = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement("canvas");
    c.width = Math.round(img.naturalWidth * s); c.height = Math.round(img.naturalHeight * s);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    return await new Promise((r) => c.toBlob(r, "image/jpeg", 0.85));
  } catch { return null; }
}

// ---------- 인식 ----------
setProgressHandler((label, p) => {
  if (statusEl.classList.contains("busy")) { setStatus(label + "…", "busy"); setProgress(p ?? 0); }
});

async function run(blob) {
  if (preview.src) URL.revokeObjectURL(preview.src);
  preview.src = URL.createObjectURL(blob);
  box.className = "camera-box shot";
  $("#btnRetake").classList.remove("hidden");
  form.classList.add("hidden");
  setStatus("인식 준비 중…", "busy");
  setProgress(0);
  try {
    const [ocr, thumb] = await Promise.all([recognize(blob), thumbnail(blob)]);
    current = { ...parser.parse(ocr.lines), lines: ocr.lines, engine: ocr.engine, elapsed_ms: ocr.elapsed_ms };
    currentImage = thumb;
    fillForm(form, current, true);
    const n = CARD_FIELDS.filter((k) => current[k]).length;
    setStatus(n ? `인식 완료 – ${n}개 항목을 찾았습니다. 틀린 곳을 고친 뒤 저장하세요.`
      : "글자를 찾지 못했습니다. 밝은 곳에서 명함을 틀에 꽉 차게 다시 찍어 보세요.", n ? "ok" : "error");
    if (window.innerWidth <= 800) statusEl.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) {
    console.error(e);
    setStatus("인식 실패: " + e.message, "error");
  } finally {
    setProgress(null);
  }
}

function fillForm(f, c, fromScan = false) {
  for (const [k] of FIELDS) {
    const el = f.elements[k];
    el.value = c[k] || "";
    el.classList.toggle("filled", fromScan && !!c[k]);
    const warn = fromScan && (c.warnings || []).includes(k);
    el.classList.toggle("warn", warn);
    el.title = warn ? "국번이 일반적이지 않습니다. 명함과 비교해 확인하세요." : "";
  }
  if (fromScan) {
    const extra = (c.extra || []).filter(Boolean);
    if (extra.length) f.elements.memo.value = "기타: " + extra.join(", ");
    $("#rawLines").innerHTML = (c.lines || []).map((l) => `<li>${esc(l.text)}<span>${Math.round(l.confidence * 100)}%</span></li>`).join("");
    $("#meta").textContent = `(${(c.elapsed_ms / 1000).toFixed(1)}초)`;
    f.classList.remove("hidden");
  }
}
const formData = (f) => Object.fromEntries(FIELDS.map(([k]) => [k, f.elements[k].value.trim()]));

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const data = formData(form);
  if (!data.name && !data.company) return setStatus("이름이나 회사 중 하나는 입력해 주세요.", "error");
  await db.add({ ...data, raw_text: current?.raw_text || "", image: currentImage });
  requestPersist();
  setStatus(`'${data.name || data.company}' 명함을 저장했습니다. 다음 명함을 촬영하세요.`, "ok");
  form.classList.add("hidden");
  box.className = "camera-box";
  current = currentImage = null;
  refreshCount();
  window.scrollTo({ top: 0, behavior: "smooth" });
});

// ---------- 명함첩 ----------
let listCache = [], thumbUrls = [];
const matches = (c, q) => !q || [...CARD_FIELDS, "memo"].some((k) => (c[k] || "").toLowerCase().includes(q.toLowerCase()));
let searchTimer;
$("#search").addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(loadList, 200); });

async function loadList() {
  const q = $("#search").value.trim();
  const all = await db.all();
  listCache = all.filter((c) => matches(c, q));
  thumbUrls.forEach(URL.revokeObjectURL);
  thumbUrls = [];
  $("#cardList").innerHTML = listCache.length ? listCache.map((c) => {
    let thumb = "";
    if (c.image) { const u = URL.createObjectURL(c.image); thumbUrls.push(u); thumb = `<img class="thumb" src="${u}" alt="">`; }
    return `<div class="biz" data-id="${c.id}">${thumb}
      <div class="n">${esc(c.name || "(이름 없음)")}<span class="t">${esc([c.department, c.title].filter(Boolean).join(" · "))}</span></div>
      <div class="c">${esc(c.company)}</div>
      <div class="r">${[
        c.mobile && `<a href="tel:${telHref(c.mobile)}">📱 ${esc(c.mobile)}</a>`,
        c.tel && `<a href="tel:${telHref(c.tel)}">☎ ${esc(c.tel)}</a>`,
        c.email && `<a href="mailto:${esc(c.email)}">✉ ${esc(c.email)}</a>`,
      ].filter(Boolean).join("<br>")}</div>
      <div class="acts">${contactButtons(c)}</div>
    </div>`;
  }).join("") : `<div class="empty">${q ? "검색 결과가 없습니다." : "저장된 명함이 없습니다. 촬영 탭에서 명함을 찍어 보세요."}</div>`;
  $("#count").textContent = `(${all.length})`;
  document.querySelectorAll(".biz").forEach((el) => el.addEventListener("click", (e) => {
    const card = listCache.find((c) => c.id == el.dataset.id);
    if (e.target.closest("a")) return; // 전화·문자·메일 링크는 그대로 동작
    const btn = e.target.closest("button[data-act]");
    if (btn) { e.stopPropagation(); if (btn.dataset.act === "contact") addToContacts(card); return; }
    openEdit(card);
  }));
}
// 명함 카드의 빠른 버튼: 전화(휴대폰·회사), 문자, 메일, 연락처 저장
function contactButtons(c) {
  const b = [];
  if (c.mobile) b.push(`<a class="call" href="tel:${telHref(c.mobile)}">📞 휴대폰</a>`);
  if (c.tel) b.push(`<a class="${c.mobile ? "" : "call"}" href="tel:${telHref(c.tel)}">☎ 회사</a>`);
  if (c.mobile) b.push(`<a href="sms:${telHref(c.mobile)}">💬 문자</a>`);
  if (c.email) b.push(`<a href="mailto:${esc(c.email)}">✉ 메일</a>`);
  b.push(`<button type="button" data-act="contact">👤 연락처 저장</button>`);
  return b.join("");
}

// 전화 걸기: 휴대폰 → 회사 번호 순
function callNumber(c) {
  const n = c.mobile || c.tel;
  if (!n) return false;
  window.location.href = `tel:${telHref(n)}`;
  return true;
}

async function addToContacts(c, statusTarget) {
  if (!c.name && !c.company) { alert("이름이나 회사를 먼저 입력해 주세요."); return; }
  if (!c.mobile && !c.tel && !c.email && !confirm("전화번호·이메일이 없습니다. 그래도 연락처에 저장할까요?")) return;
  try {
    const msg = await saveContact(c);
    if (msg) (statusTarget ? setStatus(msg, "ok") : toast(msg));
  } catch (e) {
    alert("연락처 저장 실패: " + e.message);
  }
}

let toastTimer;
function toast(msg) {
  let el = $("#toast");
  if (!el) { el = document.createElement("div"); el.id = "toast"; el.className = "toast"; document.body.appendChild(el); }
  el.textContent = msg; el.classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove("show"), 4000);
}

// 인식 결과 화면의 버튼
$("#btnScanCall").addEventListener("click", () => {
  if (!callNumber(formData(form))) setStatus("전화번호가 없습니다. 휴대폰 또는 전화 칸을 확인하세요.", "error");
});
$("#btnScanContact").addEventListener("click", () => addToContacts(formData(form), true));

async function refreshCount() { $("#count").textContent = `(${(await db.all()).length})`; }

const stamp = () => new Date().toISOString().slice(0, 10).replace(/-/g, "");
$("#btnCsv").addEventListener("click", () => saveFile(toCsv(listCache), `명함첩_${stamp()}.csv`));
$("#btnVcf").addEventListener("click", () => saveFile(toVcard(listCache), `명함첩_${stamp()}.vcf`));

// ---------- 수정·삭제 ----------
const dlg = $("#editDialog"), editForm = $("#editForm");
let editing = null;
function openEdit(card) {
  editing = card;
  fillForm(editForm, card);
  const img = $("#editImage");
  if (img.src) URL.revokeObjectURL(img.src);
  img.style.display = card.image ? "" : "none";
  if (card.image) img.src = URL.createObjectURL(card.image);
  dlg.showModal();
}
dlg.addEventListener("close", async () => {
  if (!editing) return;
  const action = dlg.returnValue;
  const edited = { ...editing, ...formData(editForm) };
  if (action === "save") await db.put(edited);
  else if (action === "vcf" || action === "call") {
    await db.put(edited); // 고친 내용을 먼저 저장
    if (action === "call" && !callNumber(edited)) toast("전화번호가 없습니다.");
    if (action === "vcf") await addToContacts(edited);
  }
  else if (action === "delete") {
    if (!confirm("이 명함을 삭제할까요? 되돌릴 수 없습니다.")) return;
    await db.remove(editing.id);
  } else return;
  loadList();
});

// ---------- 설정: 백업·복원 ----------
$("#btnBackup").addEventListener("click", async () => {
  const cards = await db.all();
  if (!cards.length) return alert("백업할 명함이 없습니다.");
  await saveFile(await toBackup(cards), `명함첩_백업_${stamp()}.json`);
});
$("#restoreInput").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  e.target.value = "";
  if (!f) return;
  try {
    const cards = await fromBackup(f);
    const existing = await db.all();
    const key = (c) => [c.name, c.mobile, c.email].join("|");
    const have = new Set(existing.map(key));
    const fresh = cards.filter((c) => !have.has(key(c)));
    if (!confirm(`백업의 명함 ${cards.length}장 중 새 명함 ${fresh.length}장을 추가할까요? (이미 있는 명함은 건너뜁니다)`)) return;
    await db.importMany(fresh);
    alert(`${fresh.length}장을 복원했습니다.`);
    refreshCount();
    showStorage();
  } catch (err) {
    alert("복원 실패: " + err.message);
  }
});
async function showStorage() {
  const n = (await db.all()).length;
  let s = `저장된 명함 ${n}장`;
  try {
    const est = await navigator.storage?.estimate?.();
    if (est) s += ` · 사용 공간 ${(est.usage / 1048576).toFixed(1)}MB`;
    const persisted = await navigator.storage?.persisted?.();
    s += persisted ? " · 자동 삭제 보호됨" : (isIOS && !standalone ? " · ⚠ 홈 화면에 추가하지 않으면 Safari가 오래 안 쓴 데이터를 지울 수 있습니다" : "");
  } catch { /* 지원하지 않는 브라우저 */ }
  $("#storageInfo").textContent = s;
}
$("#btnWarmup").addEventListener("click", async () => {
  const b = $("#btnWarmup");
  b.disabled = true; b.textContent = "내려받는 중…";
  try { await getWorker(); b.textContent = "준비 완료 ✓"; } catch (e) { b.textContent = "실패: " + e.message; b.disabled = false; }
});

// ---------- 홈 화면 설치 안내 ----------
let deferredPrompt = null;
const bar = $("#installBar");
const dismissed = () => localStorage.getItem("installDismissed") === "1";
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredPrompt = e;
  if (!dismissed()) { $("#btnInstall").classList.remove("hidden"); bar.classList.remove("hidden"); }
});
$("#btnInstall").addEventListener("click", async () => {
  deferredPrompt?.prompt();
  await deferredPrompt?.userChoice;
  deferredPrompt = null;
  bar.classList.add("hidden");
});
$("#btnInstallClose").addEventListener("click", () => { localStorage.setItem("installDismissed", "1"); bar.classList.add("hidden"); });
if (isIOS && !standalone && !dismissed()) {
  $("#installText").innerHTML = "Safari 아래 <b>공유 □↑</b> → <b>홈 화면에 추가</b>를 누르면 앱처럼 쓰고 명함첩이 지워지지 않습니다.";
  bar.classList.remove("hidden");
}

// ---------- 시작 ----------
(async () => {
  try {
    version = (await (await fetch("version.json", { cache: "no-store" })).json()).version;
  } catch { /* 오프라인 */ }
  $("#about").innerHTML = `<b>${esc(MAKER)}</b><br>명함인식 웹앱 v${esc(version)} · 인식: Tesseract.js(휴대폰 안에서 처리) · 저장: 이 기기 브라우저<br>
    명함 사진과 정보는 이 기기 밖으로 전송되지 않습니다.`;
  parser = await loadParser("./");
  refreshCount();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch((e) => console.warn("SW 등록 실패", e));
  if (standalone) requestPersist();
})().catch((e) => setStatus("앱을 시작하지 못했습니다: " + e.message, "error"));

// 시험 페이지·디버깅용
window.bizcard = { run, db, get parser() { return parser; } };

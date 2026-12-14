// 내보내기: CSV(엑셀) / vCard(휴대폰 연락처) / 백업 JSON. 휴대폰에서는 공유 시트로 보낼 수 있다.
import { CARD_FIELDS, FIELD_LABELS } from "./parser.js";

const csvCell = (v) => /[",\n\r]/.test(v = String(v ?? "")) ? `"${v.replace(/"/g, '""')}"` : v;

export function toCsv(cards) {
  const rows = [["번호", ...CARD_FIELDS.map((k) => FIELD_LABELS[k]), "메모", "등록일"]];
  for (const c of cards) rows.push([c.id, ...CARD_FIELDS.map((k) => c[k] || ""), c.memo || "", c.created_at || ""]);
  return new Blob(["\ufeff" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n")], { type: "text/csv;charset=utf-8" });
}

const esc = (s) => String(s || "").replace(/\\/g, "\\\\").replace(/,/g, "\\,").replace(/;/g, "\\;").replace(/\n/g, "\\n");

export function toVcard(cards) {
  const out = [];
  for (const c of cards) {
    const name = c.name || c.company || "이름 없음";
    let n;
    if (/^[가-힣]{2,4}$/.test(name)) n = `${name[0]};${name.slice(1)};;;`;
    else if (name.trim().includes(" ")) { const i = name.trim().lastIndexOf(" "); n = `${esc(name.trim().slice(i + 1))};${esc(name.trim().slice(0, i))};;;`; }
    else n = `${esc(name)};;;;`;
    const L = ["BEGIN:VCARD", "VERSION:3.0", `FN:${esc(name)}`, `N:${n}`];
    if (c.company || c.department) L.push(`ORG:${esc(c.company)};${esc(c.department)}`);
    if (c.title) L.push(`TITLE:${esc(c.title)}`);
    if (c.mobile) L.push(`TEL;TYPE=CELL:${c.mobile}`);
    if (c.tel) L.push(`TEL;TYPE=WORK,VOICE:${c.tel}`);
    if (c.fax) L.push(`TEL;TYPE=WORK,FAX:${c.fax}`);
    if (c.email) L.push(`EMAIL;TYPE=WORK:${c.email}`);
    if (c.address) L.push(`ADR;TYPE=WORK:;;${esc(c.address)};;;;`);
    if (c.website) L.push(`URL:${/^https?:/.test(c.website) ? c.website : "http://" + c.website}`);
    if (c.memo) L.push(`NOTE:${esc(c.memo)}`);
    L.push("END:VCARD");
    out.push(L.join("\r\n"));
  }
  return new Blob([out.join("\r\n") + "\r\n"], { type: "text/vcard;charset=utf-8" });
}

const blobToDataUrl = (b) => new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(b); });

export async function toBackup(cards) {
  const items = [];
  for (const c of cards) items.push({ ...c, image: c.image ? await blobToDataUrl(c.image) : null });
  return new Blob([JSON.stringify({ app: "bizcard", version: 1, exported_at: new Date().toISOString(), cards: items })],
    { type: "application/json" });
}

export async function fromBackup(file) {
  const data = JSON.parse(await file.text());
  if (data.app !== "bizcard" || !Array.isArray(data.cards)) throw new Error("명함인식 백업 파일이 아닙니다");
  const cards = [];
  for (const c of data.cards) cards.push({ ...c, image: c.image ? await (await fetch(c.image)).blob() : null });
  return cards;
}

/** 파일 저장: 휴대폰은 공유 시트(카카오톡·메일·파일 앱 등), 안 되면 다운로드 */
export async function saveFile(blob, filename) {
  const file = new File([blob], filename, { type: blob.type });
  if (navigator.canShare?.({ files: [file] }) && /Android|iPhone|iPad/i.test(navigator.userAgent)) {
    try { await navigator.share({ files: [file], title: filename }); return; } catch (e) { if (e.name === "AbortError") return; }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

const IOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

/** 명함 한 장을 휴대폰 연락처에 저장한다 (웹은 연락처에 직접 쓸 수 없어 vCard 로 연락처 앱에 넘긴다).
 *  - 아이폰: vCard 를 열면 Safari 가 연락처 미리보기를 띄운다 → '새로운 연락처 생성'
 *  - 안드로이드: 공유 창 → '연락처' 앱 선택 → 저장 (공유가 안 되면 파일로 받아 열기)
 *  돌려주는 값: 사용자에게 보여 줄 안내 문구 */
export async function saveContact(card) {
  const blob = toVcard([card]);
  const filename = `${(card.name || card.company || "연락처").replace(/[\\/:*?"<>|]/g, "")}.vcf`;
  if (IOS) {
    const url = URL.createObjectURL(new Blob([blob], { type: "text/vcard" }));
    window.location.href = url; // 페이지는 그대로 두고 연락처 미리보기 창이 뜬다
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return "연락처 화면이 뜨면 아래로 내려 '새로운 연락처 생성'을 누르세요.";
  }
  const file = new File([blob], filename, { type: "text/x-vcard" });
  if (navigator.canShare?.({ files: [file] }) && /Android/i.test(navigator.userAgent)) {
    try {
      await navigator.share({ files: [file], title: filename });
      return "공유 창에서 '연락처'를 고른 뒤 저장하세요.";
    } catch (e) {
      if (e.name === "AbortError") return "";
    }
  }
  await saveFile(blob, filename);
  return "받은 연락처 파일(.vcf)을 열면 연락처에 추가됩니다.";
}

/** 전화·문자 링크용: 숫자와 + 만 남긴다 */
export const telHref = (n) => String(n || "").replace(/[^\d+]/g, "");

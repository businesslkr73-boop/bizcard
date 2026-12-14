// 명함 항목 추출 (app/parser.py 의 JS 이식판). 규칙은 rules.json(= config/parse_rules YAML)을 같이 쓴다.
// 구형 아이폰 Safari 호환을 위해 정규식 lookbehind((?<=), (?<!))는 쓰지 않는다.

export const CARD_FIELDS = ["name", "company", "department", "title", "mobile", "tel", "fax", "email", "address", "website"];
export const FIELD_LABELS = {
  name: "이름", company: "회사", department: "부서", title: "직함", mobile: "휴대폰",
  tel: "전화", fax: "팩스", email: "이메일", address: "주소", website: "홈페이지",
};

const EMAIL_RE = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)+/g;
const URL_RE = /(?:https?:\/\/)?(?:www\.)?[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)*\.(?:co\.kr|go\.kr|or\.kr|ac\.kr|re\.kr|ne\.kr|com|net|org|kr|io|biz|info|ai|app|dev|me|co)(?:\/[^\s]*)?(?![A-Za-z0-9])/gi;
const PHONE_RE = /(?:\+\s?82[\s.\-]*(?:\(0\)|0)?|\(?0)\d{1,3}\)?[\s.\-)]*\d{3,4}[\s.\-]*\d{4}(?!\d)|82[\s.\-]+(?:\(0\)|0)?1\d[\s.\-]+\d{3,4}[\s.\-]+\d{4}(?!\d)|82[\s.\-]+(?:\(0\)|0)?[2-6]\d?[\s.\-]+\d{3,4}[\s.\-]+\d{4}(?!\d)|1[5-9]\d{2}[\s.\-]\d{4}(?!\d)/g;
const HANGUL_NAME_RE = /^[가-힣]{2,4}$/;
const EN_NAME_RE = /^[A-Z][a-z]+(?:[ \-][A-Z][a-z]+){1,2}$|^[A-Z]{2,}(?: [A-Z][a-z]+)+$/;
const OTHER_LABELS = new Set(["E", "EMAIL", "MAIL", "이메일", "메일", "W", "WEB", "WWW", "URL", "HOMEPAGE", "홈페이지", "WEBSITE", "H"]);
// 영문 주소 조각: Pangyo-ro, 255beon-gil, Bundang-gu, Seongnam-si, Gyeonggi-do
const EN_ADDR_RE = /[A-Za-z]+-(?:ro|gil|daero|gu|si|do|dong|eup|myeon|gun)\b|Republic of Korea/gi;
const STRONG_COMPANY = ["(주)", "㈜", "주식회사", "(유)", "유한회사", "(사)", "(재)", "사단법인", "재단법인", "Co.", "Ltd", "LTD", "Inc", "INC", "Corp", "CORP"];
const DOMAIN_TAILS = ["co.kr", "or.kr", "go.kr", "ac.kr", "re.kr", "ne.kr", "com", "net", "org", "kr", "io"];
const VALID_PREFIXES = ["02", "031", "032", "033", "041", "042", "043", "044", "051", "052", "053", "054", "055",
  "061", "062", "063", "064", "070", "080", "010", "011", "016", "017", "018", "019", "050", "15", "16", "18"];

const normLabel = (s) => s.replace(/[\s.:;,\-]/g, "").toUpperCase();
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isHangul = (s) => /^[가-힣]+$/.test(s);
const splitWs = (s) => s.trim().split(/\s+/).filter(Boolean);

export function phoneSuspicious(n) {
  return !!n && !VALID_PREFIXES.some((p) => n.startsWith(p));
}

export function formatPhone(raw) {
  let d = raw.replace(/\D/g, "");
  if (raw.includes("+") || raw.trim().startsWith("82")) {
    d = d.slice(2);
    if (!d.startsWith("0")) d = "0" + d;
  }
  if (d.startsWith("02")) return `02-${d.slice(2, -4)}-${d.slice(-4)}`;
  if (d.length === 8 && d[0] === "1") return `${d.slice(0, 4)}-${d.slice(4)}`;
  if (d.startsWith("050") && d.length === 11) return `${d.slice(0, 4)}-${d.slice(4, 7)}-${d.slice(7)}`;
  if (d.length === 12) return `${d.slice(0, 4)}-${d.slice(4, 8)}-${d.slice(8)}`;
  if (d.length === 10 || d.length === 11) return `${d.slice(0, 3)}-${d.slice(3, -4)}-${d.slice(-4)}`;
  return raw.trim();
}

export function repairEmail(text) {
  text = text.replace(/\s*@\s*/g, "@");
  return text.replace(/((?:[a-z0-9._%+\-]{2,}\s)?[a-z0-9._%+\-]+)@([A-Za-z0-9.\-]+)/g, (_, local, domain) => {
    local = local.replace(/([a-z0-9])\s(?=[a-z0-9])/g, "$1.");
    if (!domain.includes(".")) {
      for (const tail of DOMAIN_TAILS) {
        const bare = tail.replace(/\./g, "");
        if (domain.toLowerCase().endsWith(bare) && domain.length > bare.length) {
          domain = domain.slice(0, -bare.length) + "." + tail;
          break;
        }
      }
    }
    return `${local}@${domain}`;
  });
}

export function joinSpacedHangul(toks) {
  const out = [];
  let run = [];
  for (const t of [...toks, ""]) {
    if (/^[가-힣]$/.test(t)) { run.push(t); continue; }
    if (run.length >= 2) out.push(run.join("")); else out.push(...run);
    run = [];
    if (t) out.push(t);
  }
  return out;
}

function emptyCard(raw) {
  const c = { memo: "", raw_text: raw, extra: [] };
  for (const k of CARD_FIELDS) c[k] = "";
  return c;
}

export class CardParser {
  constructor(rules) {
    this.version = rules.version;
    this.labelKind = {};
    for (const [kind, labels] of Object.entries(rules.phone_labels)) for (const lb of labels) this.labelKind[normLabel(lb)] = kind;
    this.companyKw = rules.company_keywords;
    this.titles = [...rules.title_keywords].sort((a, b) => b.length - a.length);
    this.titleSet = new Set(rules.title_keywords);
    this.deptSuffixes = rules.department_suffixes;
    this.deptWeak = rules.department_weak_suffixes || [];
    this.deptWords = new Set(rules.department_words || []);
    this.addrKw = rules.address_keywords;
    this.addrPats = rules.address_patterns.map((p) => new RegExp(p.source, p.flags));
    this.stopwords = new Set(rules.name_stopwords);
    this.surnames = new Set(rules.surnames || []);
    this.surnamesTwo = new Set(rules.surnames_two || []);
    this.fixes = (rules.ocr_fixes || []).map((f) => [new RegExp(f.source, f.flags + "g"), f.replace]);
  }

  fixOcr(text) {
    for (const [re, rep] of this.fixes) text = text.replace(re, rep);
    return text;
  }

  // ---------- 연락처 ----------
  takeContacts(text, card) {
    let found = false;
    if (text.includes("@")) text = repairEmail(text);
    for (const m of text.match(EMAIL_RE) || []) {
      found = true;
      if (!card.email) card.email = m; else card.extra.push(m);
      text = text.replace(m, " ");
    }
    for (const m of [...text.matchAll(URL_RE)]) {
      const url = m[0];
      if (/^\d+(\.\d+)+$/.test(url)) continue;
      found = true;
      if (!card.website) card.website = url;
      text = text.replace(url, " ");
    }
    const out = [];
    let pos = 0;
    PHONE_RE.lastIndex = 0;
    let m;
    while ((m = PHONE_RE.exec(text))) {
      if (m.index > 0 && /\d/.test(text[m.index - 1])) { PHONE_RE.lastIndex = m.index + 1; continue; } // 더 긴 숫자의 일부
      found = true;
      let before = text.slice(pos, m.index);
      const lm = before.match(/([A-Za-z가-힣.]+)[\s:.\-)(]*$/);
      let kind = null;
      if (lm) {
        kind = this.labelKind[normLabel(lm[1])] || null;
        if (kind) before = before.slice(0, lm.index);
      }
      const number = formatPhone(m[0]);
      if (!kind) kind = number.startsWith("01") ? "mobile" : "tel";
      if (!card[kind]) card[kind] = number;
      else if (![card.mobile, card.tel, card.fax].includes(number)) card.extra.push(number);
      out.push(before);
      pos = m.index + m[0].length;
    }
    out.push(text.slice(pos));
    let rest = out.join(" ");
    if (found) {
      // 라벨을 잘못 읽은 한 글자(E→6)도 지운다
      rest = splitWs(rest).filter((t) => !OTHER_LABELS.has(normLabel(t)) && !(normLabel(t) in this.labelKind) && normLabel(t).length > 1).join(" ");
      rest = rest.replace(/^[\s|/·•:,.\-]+|[\s|/·•:,.\-]+$/g, "");
    } else {
      rest = rest.replace(/^[ |]+|[ |]+$/g, "");
    }
    return [rest, found];
  }

  // ---------- 분류 ----------
  addrScore(text) {
    const kw = this.addrKw.some((k) => text.includes(k)) ? 1 : 0;
    return kw + this.addrPats.filter((p) => p.test(text)).length;
  }

  isTitle(tok) {
    if (this.titleSet.has(tok)) return true;
    return this.titles.some((t) => t.length >= 2 && tok.endsWith(t) && tok.length - t.length > 0 && tok.length - t.length <= 4 && isHangul(tok));
  }

  isDept(tok) {
    if (this.deptWords.has(tok)) return true;
    if (this.deptSuffixes.some((s) => tok.endsWith(s) && tok.length > s.length)) return true;
    return this.deptWeak.some((s) => tok.endsWith(s)) && tok.length >= 4 && isHangul(tok);
  }

  // ---------- 이름 ----------
  static nameOf(tok) { return tok.replace(/^[^가-힣]+|[^가-힣]+$/g, ""); } // '홍길동.' → '홍길동'

  isName(tok) {
    const n = CardParser.nameOf(tok);
    return HANGUL_NAME_RE.test(n) && !this.stopwords.has(n) && !this.titleSet.has(n) && !this.isDept(n);
  }

  hasSurname(name) {
    if (name.length === 4) return this.surnamesTwo.has(name.slice(0, 2)); // 네 글자는 두 글자 성
    return this.surnames.has(name[0]);
  }

  // 글자가 클수록, 성씨로 시작할수록 이름일 가능성이 높다
  nameScore(height, name) { return height + (this.hasSurname(name) ? 8 : -8); }

  // 쪼개 읽은 이름 합치기: ['박지','민'] → ['박지민']
  mergeNamePieces(toks) {
    const out = [];
    for (const t of toks) {
      if (out.length) {
        const a = out[out.length - 1], b = t;
        if (isHangul(a) && isHangul(b) && Math.min(a.length, b.length) === 1 && a.length + b.length >= 3 && a.length + b.length <= 4
            && ![a, b].some((x) => this.isTitle(x) || this.isDept(x))) {
          out[out.length - 1] = a + b;
          continue;
        }
      }
      out.push(t);
    }
    return out;
  }

  splitGlued(toks) {
    const out = [];
    for (const tok of toks) {
      if (this.titleSet.has(tok) || !/^[가-힣]{3,}$/.test(tok)) { out.push(tok); continue; }
      let done = false;
      for (const t of this.titles) {
        if (t.length >= 2 && tok.endsWith(t) && tok.length > t.length) {
          const head = tok.slice(0, -t.length);
          if (this.isDept(head) || (head.length === 3 && !this.titleSet.has(head))) {
            out.push(head, t);
            done = true;
            break;
          }
        }
      }
      if (!done) out.push(tok);
    }
    return out;
  }

  enTitle(text) {
    return this.titles.some((t) => /[A-Za-z]/.test(t) && new RegExp(`(^|[^A-Za-z])${escRe(t)}(?![A-Za-z])`).test(text)) ? text : null;
  }

  static crossCheckDomain(card) {
    if (!card.email.includes("@") || !card.website) return;
    const [local, dom] = card.email.split("@");
    const site = card.website.replace(/^(?:https?:\/\/)?(?:www\.)?/i, "").split("/")[0];
    if (dom !== site && dom.replace(/\./g, "").toLowerCase() === site.replace(/\./g, "").toLowerCase()) card.email = `${local}@${site}`;
  }

  // 회사 키워드가 없을 때: 이메일·홈페이지 도메인과 글자가 같은 줄을 회사로 ('ABC Nova1' ↔ abcnova1.com).
  // OCR이 1↔l, 0↔o 를 헷갈리므로 그 차이는 같은 글자로 보고, 숫자 쪽을 맞는 것으로 고친다.
  static companyFromDomain(card, enLines) {
    const doms = [];
    if (card.email.includes("@")) doms.push(card.email.split("@")[1]);
    if (card.website) doms.push(card.website.replace(/^(?:https?:\/\/)?(?:www\.)?/i, ""));
    const bases = doms.map((d) => d.split(".")[0]).filter(Boolean);
    if (!bases.length) return;
    const fold = (k) => k.replace(/[li]/g, "1").replace(/o/g, "0");
    for (const line of [...card.extra, ...enLines.filter((t) => t !== card.name)]) {
      const key = line.toLowerCase().replace(/[^0-9a-z]/g, "");
      const base = bases.find((b) => key.length >= 3 && fold(key) === fold(b.toLowerCase()));
      if (!base) continue;
      const chars = [...line], nb = [...base];
      let bi = 0;
      chars.forEach((ch, ci) => {
        if (!/[0-9A-Za-z]/.test(ch)) return;
        const b = base[bi];
        if (/\d/.test(b) && !/\d/.test(ch)) chars[ci] = b;
        else if (/\d/.test(ch) && !/\d/.test(b)) nb[bi] = ch;
        bi++;
      });
      card.company = chars.join("");
      const i = card.extra.indexOf(line);
      if (i >= 0) card.extra.splice(i, 1);
      const fixed = nb.join("");
      if (fixed !== base) {
        card.email = card.email.replace("@" + base, "@" + fixed);
        card.website = card.website.replace(base, fixed);
      }
      return;
    }
  }

  /** lines: [{text, height?}] → 명함 항목 */
  parse(lines) {
    const card = emptyCard(lines.map((l) => l.text).join("\n"));
    const nameCands = []; // [점수, 줄번호, 이름]
    const addrParts = [];
    const companies = [];
    let lastAddr = -9;
    const enLines = [];

    lines.forEach((line, idx) => {
      const height = line.height || 0;
      let [text] = this.takeContacts(this.fixOcr(line.text.trim()), card);
      if (!text) return;
      const scoreA = this.addrScore(text);
      const enAddr = (text.match(EN_ADDR_RE) || []).length >= 2; // 'Gil-Dong' 같은 이름 하나로는 주소로 보지 않음
      if (scoreA >= 2 && (/\d/.test(text) || enAddr)) { addrParts.push(text); lastAddr = idx; return; }
      if (scoreA >= 1 && lastAddr === idx - 1) { addrParts.push(text); lastAddr = idx; return; } // 두 줄로 나뉜 주소의 다음 줄
      if (STRONG_COMPANY.some((k) => text.includes(k))) { companies.push(text); return; }

      // '팀장/수석연구원', '개발단.3팀' 처럼 붙은 것도 나눈다
      const splitText = text.replace(/\//g, " ").replace(/([가-힣])\.(?=[0-9가-힣])/g, "$1 ");
      const clean = splitWs(splitText).filter((t) => /[0-9A-Za-z가-힣]/.test(t)); // '_' '|' 같은 잡음 토큰 제거
      if (!clean.length) return;
      text = clean.join(" ");
      const toks = this.mergeNamePieces(this.splitGlued(joinSpacedHangul(clean)));
      let titleToks = toks.filter((t) => this.isTitle(t));
      const krTitles = titleToks.filter((t) => /[가-힣]/.test(t));
      if (krTitles.length) titleToks = krTitles; // 'Chief Research Engineer/팀장' → 한글 직함만, 영문 구절은 기타로
      const deptToks = toks.filter((t) => !titleToks.includes(t) && this.isDept(t));
      const rest = toks.filter((t) => !titleToks.includes(t) && !deptToks.includes(t));
      const enTitle = titleToks.length ? null : this.enTitle(text);

      if (titleToks.length || deptToks.length) {
        if (titleToks.length && !card.title) {
          card.title = /^[A-Za-z .,&/\-]+$/.test(text) ? text : titleToks.join(" ");
          if (card.title === text) return;
        }
        if (deptToks.length && !card.department) card.department = deptToks.join(" ");
        const leftover = [];
        for (const t of rest) {
          if (this.isName(t)) { const n = CardParser.nameOf(t); nameCands.push([this.nameScore(height, n) + 5, idx, n]); }
          else leftover.push(t);
        }
        if (leftover.length) {
          const lo = leftover.join(" ");
          (this.companyKw.some((k) => lo.includes(k)) ? companies : card.extra).push(lo);
        }
        return;
      }
      if (enTitle) { if (!card.title) card.title = enTitle; return; }
      if (this.companyKw.some((k) => text.includes(k))) { companies.push(text); return; }
      if (scoreA >= 1 && /\d/.test(text)) { addrParts.push(text); return; }
      if (toks.length === 1 && this.isName(toks[0])) { const n = CardParser.nameOf(toks[0]); nameCands.push([this.nameScore(height, n), idx, n]); return; }
      // 한글 이름 + 영문 이름이 같은 줄: '홍길동 Hong Gil-dong'
      const kr = toks.filter((t) => /[가-힣]/.test(t));
      if (kr.length === 1 && this.isName(kr[0]) && toks.every((t) => t === kr[0] || /^[A-Za-z.,\-]+$/.test(t))) {
        const n = CardParser.nameOf(kr[0]); nameCands.push([this.nameScore(height, n), idx, n]); return;
      }
      if (EN_NAME_RE.test(text)) { nameCands.push([height - 1000, idx, text]); enLines.push(text); return; }
      card.extra.push(text);
    });

    if (nameCands.length) {
      nameCands.sort((a, b) => b[0] - a[0] || a[1] - b[1]);
      card.name = nameCands[0][2];
    }
    if (companies.length) {
      card.company = companies[0];
      card.extra.push(...companies.slice(1));
    } else {
      CardParser.companyFromDomain(card, enLines);
    }
    card.address = addrParts.join(" ");
    CardParser.crossCheckDomain(card);
    card.warnings = ["mobile", "tel", "fax"].filter((k) => phoneSuspicious(card[k]));
    return card;
  }
}

export async function loadParser(base = "./") {
  const rules = await (await fetch(base + "rules.json")).json();
  return new CardParser(rules);
}

export function parseText(parser, text) {
  return parser.parse(text.split("\n").filter((t) => t.trim()).map((t) => ({ text: t })));
}

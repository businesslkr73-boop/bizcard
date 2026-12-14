// 서비스 워커: 앱 화면과 인식 엔진을 휴대폰에 저장해 인터넷 없이도 실행되게 한다.
// 앱을 고치면 CACHE 버전을 올린다 (tools/build_webapp.py 가 VERSION 으로 자동 갱신).
const CACHE = "bizcard-v1.5.0";
const SHELL = [
  "./", "index.html", "css/style.css", "manifest.webmanifest", "rules.json", "version.json",
  "js/app.js", "js/parser.js", "js/ocr.js", "js/camera.js", "js/db.js", "js/exporter.js",
  "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith("bizcard-v") && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // 인식 엔진(CDN, 버전 고정 주소): 한 번 받으면 저장본 사용
  if (url.hostname === "cdn.jsdelivr.net") {
    e.respondWith(caches.open("bizcard-cdn").then(async (c) => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      // <script>·importScripts 로 받은 CDN 파일은 '불투명(opaque)' 응답이라 ok가 false → 따로 허용
      if (res.ok || res.type === "opaque") c.put(req, res.clone());
      return res;
    }));
    return;
  }

  // 앱 화면: 인터넷이 되면 최신본, 안 되면 저장본
  if (url.origin === self.location.origin) {
    e.respondWith(fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match("index.html"))));
  }
});

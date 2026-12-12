// 카메라: 초점이 잘 맞는 렌즈 고르기, 연속 자동초점, 선명도 측정, 가장 선명한 장면 촬영
//
// 아이폰 Safari는 웹에서 초점을 직접 제어할 수 없다(focusMode 미지원). 그래서
//  ① 가까운 거리 초점(매크로)을 자동 전환하는 '가상 다중 카메라'(트리플/듀얼 광각)를 고르고
//  ② 화면의 선명도를 계속 재서 "초점 맞음" 표시를 보여 주고
//  ③ 촬영 버튼을 누르면 짧은 연속 촬영 중 가장 선명한 장면을 고른다.
// 안드로이드 Chrome은 연속 자동초점·터치 초점(pointsOfInterest)을 직접 켠다.

export const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

// 후면 카메라 우선순위 (영문·한글 이름 모두). 앞쪽일수록 우선
const PREFERRED = [
  /triple|트리플/i,           // 아이폰 Pro: 광각·초광각·망원 자동 전환 → 가까이 대면 매크로
  /dual wide|듀얼 광각/i,      // 아이폰 13 이후 일반 모델: 광각·초광각 자동 전환
  /dual|듀얼/i,
];
const AVOID = /front|전면|user|facetime|ultra|초광각|telephoto|망원/i;
const BACK = /back|rear|후면|environment|camera2 0|camera 0/i;

export function pickBackCamera(devices) {
  const cams = devices.filter((d) => d.kind === "videoinput");
  for (const re of PREFERRED) {
    const hit = cams.find((d) => re.test(d.label));
    if (hit) return hit;
  }
  return cams.find((d) => BACK.test(d.label) && !AVOID.test(d.label)) || cams.find((d) => !/front|전면|user|facetime/i.test(d.label)) || null;
}

export function backCameras(devices) {
  return devices.filter((d) => d.kind === "videoinput" && !/front|전면|user|facetime/i.test(d.label));
}

/** 카메라 열기. deviceId 가 있으면 그 카메라, 없으면 후면 카메라 중 초점이 좋은 것을 고른다 */
export async function openCamera(deviceId) {
  const size = { width: { ideal: 3840 }, height: { ideal: 2160 } }; // 높은 해상도: 조금 떨어져 찍어도 글자가 선명
  let stream = await navigator.mediaDevices.getUserMedia({
    video: deviceId ? { deviceId: { exact: deviceId }, ...size } : { facingMode: { ideal: "environment" }, ...size },
    audio: false,
  });
  if (!deviceId) {
    // 권한을 받은 뒤에야 카메라 이름(label)이 보인다 → 더 좋은 카메라가 있으면 바꿔 연다
    const devices = await navigator.mediaDevices.enumerateDevices();
    const best = pickBackCamera(devices);
    const current = stream.getVideoTracks()[0].getSettings().deviceId;
    if (best && best.deviceId && best.deviceId !== current) {
      stream.getTracks().forEach((t) => t.stop());
      stream = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: best.deviceId }, ...size }, audio: false });
    }
  }
  await enableAutoFocus(stream.getVideoTracks()[0]);
  return stream;
}

/** 연속 자동초점 켜기 (안드로이드 Chrome 등 지원 기기만) */
export async function enableAutoFocus(track) {
  const caps = track.getCapabilities?.() || {};
  const adv = {};
  if (caps.focusMode?.includes("continuous")) adv.focusMode = "continuous";
  if (caps.exposureMode?.includes("continuous")) adv.exposureMode = "continuous";
  if (caps.whiteBalanceMode?.includes("continuous")) adv.whiteBalanceMode = "continuous";
  if (Object.keys(adv).length) {
    try { await track.applyConstraints({ advanced: [adv] }); } catch { /* 일부 기기는 거부 */ }
  }
  return !!adv.focusMode;
}

/** 화면을 누른 곳에 초점 (지원 기기만). x,y 는 0~1 */
export async function focusAt(track, x, y) {
  const caps = track.getCapabilities?.() || {};
  if (!("pointsOfInterest" in (track.getSettings?.() || {})) && !caps.focusMode?.includes("single-shot")) return false;
  try {
    await track.applyConstraints({ advanced: [{ pointsOfInterest: [{ x, y }], focusMode: "single-shot" }] });
    setTimeout(() => enableAutoFocus(track), 1500);
    return true;
  } catch { return false; }
}

/** 선명도: 회색조 라플라시안 분산. 초점이 맞을수록(글자 가장자리가 또렷할수록) 커진다 */
const meter = document.createElement("canvas");
export function sharpness(source, sx, sy, sw, sh, width = 400) {
  const w = width, h = Math.max(1, Math.round((width * sh) / sw));
  meter.width = w; meter.height = h;
  const g = meter.getContext("2d", { willReadFrequently: true });
  g.drawImage(source, sx, sy, sw, sh, 0, 0, w, h);
  const px = g.getImageData(0, 0, w, h).data;
  const gray = new Float32Array(w * h);
  for (let i = 0, j = 0; i < px.length; i += 4, j++) gray[j] = px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114;
  let sum = 0, sum2 = 0, n = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const k = y * w + x;
      const lap = 4 * gray[k] - gray[k - 1] - gray[k + 1] - gray[k - w] - gray[k + w];
      sum += lap; sum2 += lap * lap; n++;
    }
  }
  const mean = sum / n;
  return sum2 / n - mean * mean;
}

/** 실시간 초점 상태: 최근 최고 선명도 대비 현재 값으로 판정 (기기·조명마다 절대값이 달라서) */
export class FocusTracker {
  constructor() { this.peak = 0; this.history = []; }
  update(score) {
    this.peak = Math.max(this.peak * 0.995, score);
    this.history.push(score);
    if (this.history.length > 6) this.history.shift();
    const ratio = this.peak ? score / this.peak : 0;
    const steady = this.history.length >= 3 && Math.min(...this.history.slice(-3)) / Math.max(...this.history.slice(-3)) > 0.8;
    if (score < 15) return { level: "none", ratio };              // 글자가 거의 없음 (명함이 틀 밖)
    if (ratio > 0.8 && steady) return { level: "good", ratio };
    if (ratio > 0.5) return { level: "mid", ratio };
    return { level: "bad", ratio };
  }
  reset() { this.peak = 0; this.history = []; }
}

// 외형 재식별(Re-ID) 및 같은 팀 몸싸움·가려짐 뒤 번호 바뀜(ID 스왑) 방지 테스트 (js/vision.js, js/track.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import { detect, extractPlayerReID } from '../js/vision.js';
import { setup, analyzeFrames } from '../js/pipeline.js';
import { findReviewSegments } from '../js/review.js';

function makeTurf(w, h) {
  const bg = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    bg[i * 4] = 42; bg[i * 4 + 1] = 112; bg[i * 4 + 2] = 68; bg[i * 4 + 3] = 255;
  }
  return bg;
}

function fillCircle(buf, w, h, cx, cy, r, rgb) {
  const r2 = r * r;
  const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(w - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(h - 1, Math.ceil(cy + r));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= r2) {
        const p = (y * w + x) * 4;
        buf[p] = rgb[0]; buf[p + 1] = rgb[1]; buf[p + 2] = rgb[2]; buf[p + 3] = 255;
      }
    }
  }
}

/**
 * 탑뷰 선수 합성 렌더링 (angleRad 방향으로 다리·신발이 뻗음):
 * - 공통 파랑 조끼: [28, 138, 232]
 * - outfit 'dark': 검은 긴바지 + 검은 축구화 + 검은 머리
 * - outfit 'light': 반바지(살구색 다리 노출) + 밝은 흰 양말·운동화 + 회색 긴소매
 */
function drawTopViewPlayer(buf, w, h, cx, cy, angleRad, outfit) {
  const ux = Math.cos(angleRad), uy = Math.sin(angleRad);
  const px = -uy, py = ux;
  if (outfit === 'dark') {
    // 검은 긴바지 두 다리 + 검은 신발 (중심에서 바깥 링까지 뻗음)
    for (const side of [-3.5, 3.5]) {
      fillCircle(buf, w, h, cx + ux * 11 + px * side, cy + uy * 11 + py * side, 4.2, [22, 24, 28]);
      fillCircle(buf, w, h, cx + ux * 18 + px * side, cy + uy * 18 + py * side, 3.8, [18, 20, 24]);
    }
    // 파랑 조끼 몸통 + 검은 머리
    fillCircle(buf, w, h, cx, cy, 7.5, [28, 138, 232]);
    fillCircle(buf, w, h, cx - ux * 4, cy - uy * 4, 3.6, [20, 20, 22]);
  } else {
    // 회색 소매 + 반바지 아래 살구색 다리 + 밝은 흰 운동화
    for (const side of [-5.5, 5.5]) {
      fillCircle(buf, w, h, cx + px * side * 1.4, cy + py * side * 1.4, 3.5, [165, 170, 175]);
    }
    for (const side of [-3.5, 3.5]) {
      fillCircle(buf, w, h, cx + ux * 11 + px * side, cy + uy * 11 + py * side, 3.8, [214, 162, 126]); // 피부색 다리
      fillCircle(buf, w, h, cx + ux * 18.5 + px * side, cy + uy * 18.5 + py * side, 4.0, [246, 248, 250]); // 흰 운동화
    }
    fillCircle(buf, w, h, cx, cy, 7.5, [28, 138, 232]);
    fillCircle(buf, w, h, cx - ux * 4, cy - uy * 4, 3.6, [185, 145, 95]); // 밝은 모자/염색 머리
  }
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

test('extractPlayerReID: 360° 방향 회전에는 불변(>0.95)이고 같은 파랑 조끼의 다른 하의·신발은 명확히 구분한다', () => {
  const w = 480, h = 300;
  const bg = makeTurf(w, h);
  const cfg = {
    width: w, height: h, court: [16, 10],
    corners: [[0, 0], [w, 0], [w, h], [0, h]],
    teams: [{ name: '파랑', color: '#1c8ae8', hue: [190, 230], sat: [130, 255], mid: [210, 210] }],
  };
  const s = setup(cfg, bg, { engine: 'classical-v3' });
  s.det.bodyPx = [160];

  const f1 = new Uint8ClampedArray(bg);
  drawTopViewPlayer(f1, w, h, 140, 150, 0.0, 'dark');        // 오른쪽을 보고 달리는 검은 바지 선수
  drawTopViewPlayer(f1, w, h, 340, 150, Math.PI / 2, 'light'); // 아래쪽을 보고 달리는 반바지+흰 신발 선수
  const d1 = detect(f1, s.det);

  const f2 = new Uint8ClampedArray(bg);
  drawTopViewPlayer(f2, w, h, 140, 150, Math.PI * 1.25, 'dark'); // 225° 반대 방향으로 몸을 돌린 검은 바지 선수
  drawTopViewPlayer(f2, w, h, 340, 150, -Math.PI / 3, 'light');  // 다른 방향으로 몸을 돌린 반바지+흰 신발 선수
  const d2 = detect(f2, s.det);

  assert.ok(d1.reid && d2.reid, 'v3 검출에서 reid 특징 출력');
  const darkA = d1.reid.p[0][0], lightA = d1.reid.p[0][1];
  const darkB = d2.reid.p[0][0], lightB = d2.reid.p[0][1];

  const sameDark = dot(darkA, darkB);
  const sameLight = dot(lightA, lightB);
  const cross1 = dot(darkA, lightB);
  const cross2 = dot(lightA, darkB);

  assert.ok(sameDark > 0.95, `검은 바지 선수 회전 후 자기 유사도: ${sameDark.toFixed(3)}`);
  assert.ok(sameLight > 0.95, `흰 신발 선수 회전 후 자기 유사도: ${sameLight.toFixed(3)}`);
  assert.ok(cross1 < 0.82 && cross2 < 0.82, `같은 조끼 다른 복장 교차 유사도: ${cross1.toFixed(3)}, ${cross2.toFixed(3)}`);
});

test('같은 팀 몸싸움·가려짐 뒤 자리 교차: 기존 v2는 번호가 뒤바뀌지만 Re-ID(v3)는 원래 선수 번호를 끝까지 유지한다', () => {
  // 24m × 14m 코트 (720×420, 30 px/m), 10fps 8초(81장)
  // 선수 0(파랑 조끼 + 검은 긴바지): 왼쪽(x=7m)에서 중앙(12m)으로 접근 → 3.0~4.0초 혼전·가려짐 동안 방향을 꺾어 오른쪽(x=17m)으로 빠져나감
  // 선수 1(파랑 조끼 + 반바지·흰 신발): 오른쪽(x=17m)에서 중앙(12m)으로 접근 → 혼전·가려짐 동안 멈칫했다가 왼쪽(x=7m)으로 빠져나감
  // 혼전이 0.9초 지속되어 속도 예측이 감쇠(vHold=0.5s)된 상태에서, 선수 0이 선수 1의 직전 자리(오른쪽)에서 먼저 나타나고 선수 1이 왼쪽에서 나타나므로
  // 위치만 보는 classical-v2는 100% 두 선수의 번호를 바꿔 버린다!
  const w = 720, h = 420, ppm = 30;
  const bg = makeTurf(w, h);
  const cfg = {
    width: w, height: h, court: [24, 14],
    corners: [[0, 0], [w, 0], [w, h], [0, h]],
    teams: [{ name: '파랑', color: '#1c8ae8', hue: [190, 230], sat: [130, 255], mid: [210, 210], count: 2 }],
  };
  const sV2 = setup(cfg, bg, { engine: 'classical-v2' });
  const sV3 = setup(cfg, bg, { engine: 'classical-v3' });
  sV2.det.bodyPx = [175];
  sV3.det.bodyPx = [175];

  const truePos = (t) => {
    // 0 ~ 3.0초: 서로를 향해 접근 (7 -> 11.7, 17 -> 12.3)
    // 3.1 ~ 3.9초: 심한 몸싸움/가림으로 한 덩어리 또는 미검출 후, 안 보이는 사이 서로 자리를 넘어가서 빠져나옴!
    //   3.9초 직후: 선수 0(dark)은 x=12.9m(선수 1이 있던 오른쪽!)에서 오른쪽으로 달리고, 선수 1(light)은 x=11.1m(선수 0이 있던 왼쪽!)에서 왼쪽으로 달림
    if (t <= 3.0) {
      const u = t / 3.0;
      return {
        occluded: false,
        p0: [7.0 + u * 4.7, 6.8],
        p1: [17.0 - u * 4.7, 7.2],
        a0: 0,
        a1: Math.PI,
      };
    }
    if (t < 4.0) {
      return { occluded: true, p0: [12.0, 7.0], p1: [12.0, 7.0], a0: 0.4, a1: -2.5 };
    }
    const u = Math.min(1, (t - 4.0) / 4.0);
    return {
      occluded: false,
      p0: [12.8 + u * 4.5, 7.1], // 선수 0(dark) -> 오른쪽(17.3m)으로 이동
      p1: [11.2 - u * 4.5, 6.9], // 선수 1(light) -> 왼쪽(6.7m)으로 이동
      a0: 0,
      a1: Math.PI,
    };
  };

  const detsV2 = [], detsV3 = [];
  for (let i = 0; i <= 80; i++) {
    const t = +(i * 0.1).toFixed(2);
    const st = truePos(t);
    const frm = new Uint8ClampedArray(bg);
    if (!st.occluded) {
      drawTopViewPlayer(frm, w, h, st.p0[0] * ppm, st.p0[1] * ppm, st.a0, 'dark');
      drawTopViewPlayer(frm, w, h, st.p1[0] * ppm, st.p1[1] * ppm, st.a1, 'light');
    }
    detsV2.push({ t, ...sV2.toMeters(detect(frm, sV2.det)) });
    detsV3.push({ t, ...sV3.toMeters(detect(frm, sV3.det)) });
  }

  const resV2 = analyzeFrames(detsV2, cfg, { engine: 'classical-v2' });
  const resV3 = analyzeFrames(detsV3, cfg, { engine: 'classical-v3' });

  // 마지막 프레임(8.0초): 진짜 선수 0(dark)은 오른쪽(~17.3m), 진짜 선수 1(light)은 왼쪽(~6.7m)에 있어야 한다!
  const lastIdx = 80;
  const v2End0 = resV2.players[0].path[2 * lastIdx];
  const v2End1 = resV2.players[1].path[2 * lastIdx];
  assert.ok(v2End0 < 9.0 && v2End1 > 15.0, `외형이 없는 v2는 가까운 자리로 잘못 이어 번호가 바뀜 (v2 끝 x: ${v2End0}, ${v2End1})`);

  const v3End0 = resV3.players[0].path[2 * lastIdx];
  const v3End1 = resV3.players[1].path[2 * lastIdx];
  assert.ok(v3End0 > 16.0 && v3End1 < 8.0, `Re-ID가 탑재된 v3는 하의·신발 외형으로 원래 번호를 정확히 지킴 (v3 끝 x: ${v3End0}, ${v3End1})`);

  // 복원 경계에서 비물리적 순간이동(jump) 검수 경고가 발생하지 않아야 함
  const jumps = findReviewSegments(resV3).filter(g => g.reason === 'jump');
  assert.equal(jumps.length, 0, '스왑 방지 후 순간 이동(jump) 오류 0건');
});

test('사후 스왑 복원 가드: 복장까지 완전히 똑같은 두 선수는 억지로 번호를 뒤집지 않는다', () => {
  const w = 720, h = 420, ppm = 30;
  const bg = makeTurf(w, h);
  const cfg = {
    width: w, height: h, court: [24, 14],
    corners: [[0, 0], [w, 0], [w, h], [0, h]],
    teams: [{ name: '파랑', color: '#1c8ae8', hue: [190, 230], sat: [130, 255], mid: [210, 210], count: 2 }],
  };
  const sV3 = setup(cfg, bg, { engine: 'classical-v3' });
  sV3.det.bodyPx = [175];

  // 두 선수 모두 'dark' 복장으로 평행하게 달렸다 스쳐 지나감 (스왑 없음)
  const dets = [];
  for (let i = 0; i <= 40; i++) {
    const t = +(i * 0.1).toFixed(2);
    const frm = new Uint8ClampedArray(bg);
    const y0 = 7.0 - 2.2 * Math.cos((t / 4.0) * Math.PI);
    const y1 = 7.0 + 2.2 * Math.cos((t / 4.0) * Math.PI);
    drawTopViewPlayer(frm, w, h, (6 + t * 2.5) * ppm, y0 * ppm, 0, 'dark');
    drawTopViewPlayer(frm, w, h, (7.2 + t * 2.5) * ppm, y1 * ppm, 0, 'dark');
    dets.push({ t, ...sV3.toMeters(detect(frm, sV3.det)) });
  }
  const res = analyzeFrames(dets, cfg, { engine: 'classical-v3' });
  assert.equal(res.players.length, 2);
  assert.ok(res.players[0].path[80] < res.players[1].path[80], '동일 복장 스침 시 기존 물리 궤적 유지');
});

// classical-v3 비전·추적 시험: 드론 미세 흔들림 정합, 강사·제외 인물 분리, 흰 선 위 공·운동화 붙은 공 분리, 드리블 유지·정지 예비공 억제
import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateShift, shiftFrame, alignedMedianBackground, detect, cornerAnchors } from '../js/vision.js';
import { stripExcludedFrames, trackBallV3, ballSize, BALL_V3 } from '../js/track.js';
import { setup, analyzeFrames } from '../js/pipeline.js';

function blankFrame(w, h, [r, g, b]) {
  const f = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h * 4; i += 4) { f[i] = r; f[i + 1] = g; f[i + 2] = b; f[i + 3] = 255; }
  return f;
}
function drawRect(f, w, h, x0, y0, x1, y1, [r, g, b]) {
  for (let y = Math.max(0, y0); y <= Math.min(h - 1, y1); y++) {
    for (let x = Math.max(0, x0); x <= Math.min(w - 1, x1); x++) {
      const p = (y * w + x) * 4; f[p] = r; f[p + 1] = g; f[p + 2] = b;
    }
  }
}
function drawDisk(f, w, h, cx, cy, rad, [r, g, b]) {
  for (let y = Math.max(0, Math.floor(cy - rad)); y <= Math.min(h - 1, Math.ceil(cy + rad)); y++) {
    for (let x = Math.max(0, Math.floor(cx - rad)); x <= Math.min(w - 1, Math.ceil(cx + rad)); x++) {
      if (Math.hypot(x - cx, y - cy) <= rad) { const p = (y * w + x) * 4; f[p] = r; f[p + 1] = g; f[p + 2] = b; }
    }
  }
}

test('드론 흔들림 정합: 코트 라인이 (±4, ±3)px 흔들린 장면에서 밀림을 추정해 기준 좌표로 되돌린다', () => {
  const w = 320, h = 200, corners = [[40, 35], [280, 35], [280, 165], [40, 165]];
  const baseCourt = () => {
    const f = blankFrame(w, h, [34, 96, 72]);
    // 2px 흰 코트 테두리 선
    drawRect(f, w, h, 40, 35, 280, 36, [235, 240, 238]);
    drawRect(f, w, h, 40, 164, 280, 165, [235, 240, 238]);
    drawRect(f, w, h, 40, 35, 41, 165, [235, 240, 238]);
    drawRect(f, w, h, 279, 35, 280, 165, [235, 240, 238]);
    return f;
  };
  const ref = baseCourt();
  // 카메라가 왼쪽 위로 움직여 화면 속 코트가 오른쪽으로 +4px, 아래로 +3px 밀린 장면 (= shiftFrame(ref, -4, -3))
  const drifted = shiftFrame(ref, w, h, -4, -3);
  const anchors = cornerAnchors(corners, w, h);
  const [dx, dy] = estimateShift(ref, drifted, w, h, anchors);
  assert.deepEqual([dx, dy], [4, 3]);

  // 흔들린 여러 장면으로 만든 정합 배경은 선이 번지지 않고, 흔들린 장면 위 공 좌표도 기준 좌표로 정확히 복원됨 (10px/m 축척에서 공 반지름 ~1.6px)
  const bg = alignedMedianBackground([ref, drifted, shiftFrame(ref, w, h, 2, -2)], w, h, corners);
  const cfg = { width: w, height: h, corners, court: [24, 13], teams: [{ name: '파랑', color: '#1f8fe0', hue: [190, 225], sat: [120, 255] }] };
  const s3 = setup(cfg, bg, { engine: 'classical-v3' });
  s3.det.bodyPx = [80];
  // 원래 코트 가운데 (160, 100)에 있는 공이 카메라 흔들림(+4, +3) 때문에 장면에서는 (164, 103)에 찍힘
  const scene = blankFrame(w, h, [34, 96, 72]);
  const courtDrifted = baseCourt();
  drawDisk(courtDrifted, w, h, 160, 100, 1.8, [242, 245, 246]);
  scene.set(shiftFrame(courtDrifted, w, h, -4, -3));
  const d = detect(scene, s3.det);
  assert.equal(d.ball.length, 1);
  assert.ok(Math.hypot(d.ball[0][0] - 160, d.ball[0][1] - 100) < 1.0, `정합 후 공 좌표: ${d.ball[0]}`);
});

test('흰 코트 라인 위 공 복원 & 얇은 선 떨림 거부 (classical-v3)', () => {
  // 실제 드론 분석 해상도(약 30px/m: 780px = 26m)에서 반지름 4.2px 공이 2px 흰 중앙선 위를 지남
  const w = 840, h = 480, corners = [[30, 30], [810, 30], [810, 450], [30, 450]];
  const bg = blankFrame(w, h, [34, 96, 72]);
  drawRect(bg, w, h, 30, 30, 810, 31, [225, 230, 228]); // 위쪽 사이드라인 (2px 두께)
  drawRect(bg, w, h, 419, 30, 420, 450, [225, 230, 228]); // 중앙선 (2px 두께)
  const cfg = { width: w, height: h, corners, court: [26, 14], teams: [{ name: '파랑', color: '#1f8fe0', hue: [190, 225], sat: [120, 255] }] };
  const s2 = setup(cfg, bg, { engine: 'classical-v2' }), s3 = setup(cfg, bg, { engine: 'classical-v3' });
  s2.det.bodyPx = [200]; s3.det.bodyPx = [200];

  // 1) 중앙선(x=419.5) 한가운데를 지나가는 반지름 4.2px 흰 공: v2는 nearWhite로 버리지만 v3는 샌드위치 복원으로 살림
  const fLine = new Uint8ClampedArray(bg);
  drawDisk(fLine, w, h, 420, 240, 4.2, [245, 248, 250]);
  assert.equal(detect(fLine, s2.det).ball.length, 0, 'v2는 흰 라인 위 공을 버림');
  const d3Line = detect(fLine, s3.det);
  assert.equal(d3Line.ball.length, 1, 'v3는 흰 라인 양옆 잔디로 볼록한 실제 공을 살림');
  assert.ok(Math.hypot(d3Line.ball[0][0] - 420, d3Line.ball[0][1] - 240) < 1.2);

  // 2) 공 없이 선이 1px 떨린 경우는 v3도 공으로 잡지 않음
  const fJitter = shiftFrame(bg, w, h, 0, -1);
  const noAnchorDet = { ...s3.det, anchors: [] };
  assert.equal(detect(fJitter, noAnchorDet).ball.length, 0, '얇은 선 떨림은 공으로 안 잡음');
});

test('강사·제외 인물 분리: 같은 팀 조끼를 입은 강사가 코트 안을 걸어 다녀도 excludes 한 번 지정으로 인원·추적에서 빠진다', () => {
  const cfg = {
    width: 350, height: 140, corners: [[0, 0], [350, 0], [350, 140], [0, 140]], court: [35, 14],
    teams: [{ name: '파랑', color: '#1f8fe0', hue: [190, 225], sat: [120, 255] }, { name: '분홍', color: '#e0367f', hue: [290, 355], sat: [90, 255] }],
    excludes: [{ t: 1.0, x: 40, y: 120 }], // 1.0초에 (4m, 12m)에 서 있는 파랑 조끼 강사를 클릭
  };
  const dets = Array.from({ length: 30 }, (_, i) => {
    const t = +(i * 0.1).toFixed(2);
    const coach = [3 + t, 12]; // 코트 안 (3~6m, 12m)을 걸어 다니는 파랑 조끼 강사
    const blueKids = [[10 + 0.5 * t, 4], [18, 7]];
    const pinkKids = [[24, 5], [28, 9]];
    return { t, players: [[...blueKids, coach], pinkKids], ball: [[15, 7, 1, 28]] };
  });
  // excludes가 없으면 파랑이 3명으로 잡히지만, excludes가 있으면 강사 경로가 제거돼 파랑 2명·분홍 2명으로 정확히 추적됨
  const noEx = analyzeFrames(dets, { ...cfg, excludes: undefined }, { engine: 'classical-v3' });
  assert.deepEqual(noEx.counts, [3, 2]);
  const withEx = analyzeFrames(dets, cfg, { engine: 'classical-v3' });
  assert.deepEqual(withEx.counts, [2, 2]);
  assert.equal(withEx.players.length, 4);
});

test('trackBallV3: 정지한 코트 밖 예비 공을 무시하고, 발밑 드리블(iso=0)은 유지하며, 공이 사라졌을 때 먼 신발로 점프하지 않는다', () => {
  const court = [35, 14], scale = () => 1000; // 1m² = 1000px² → 실제 공 35px (0.035m²)
  const frames = [];
  for (let i = 0; i < 60; i++) {
    const t = +(i * 0.1).toFixed(2);
    const spareBall = [10, 14.8, 1, 35]; // 코트 밖 0.8m에 내내 놓여 있는 정지 예비 공
    const distantShoe = [28, 3 + 0.1 * (i % 3), 0, 34]; // 멀리 있는 다른 선수의 흰 운동화(iso=0)
    const cands = [spareBall, distantShoe];
    if (i < 15) cands.push([5 + i * 0.4, 7, 1, 35]); // 0~1.4초: 초속 4m로 굴러가는 자유 공
    else if (i < 40) cands.push([11 + (i - 15) * 0.15, 7, 0, 36]); // 1.5~3.9초: 선수 발밑 드리블(iso=0, 2.5초 지속!)
    // 4.0~5.9초(i >= 40): 공이 펜스 너머로 완전히 사라짐 (예비 공과 먼 운동화만 남음)
    frames.push({ t, ball: cands });
  }
  // 밝은 옷을 입고 초속 3.5m로 뛰는 어른(넓이 450px = 0.45m²)이 섞여도 BALL_V3 공 크기 추정은 실제 공(0.035m²)을 잰다
  const framesWithAdult = frames.map((f, i) => ({
    ...f,
    ball: [...f.ball, ...(i < 20 ? [[4 + i * 0.35, 2, 1, 450]] : [])],
  }));
  const am = ballSize(framesWithAdult, court, scale, BALL_V3);
  assert.ok(am > 0.025 && am < 0.05, `어른 흰 옷에 오염되지 않은 공 넓이: ${am}`);

  const out = trackBallV3(frames, { court, size: { am, scale } });
  // 0~3.9초: 자유 비행과 발밑 드리블(iso=0) 모두 실제 공을 놓치지 않고 따라감 (정지 예비 공으로 안 감)
  for (let i = 0; i < 40; i++) {
    const expX = i < 15 ? 5 + i * 0.4 : 11 + (i - 15) * 0.15;
    assert.ok(Math.hypot(out[2 * i] - expX, out[2 * i + 1] - 7) < 0.2, `${i}번째 칸 공 추적 유지`);
  }
  // 4.5초 이후: 공이 사라졌을 때 정지 예비 공(10, 14.8)이나 먼 선수 신발(28, 3)로 점프하지 않고 모름(NaN)으로 둠
  for (let i = 45; i < 60; i++) {
    assert.ok(Number.isNaN(out[2 * i]), `${i}번째 칸은 억지 추측 대신 NaN이어야 함 (실제: ${out[2 * i]}, ${out[2 * i + 1]})`);
  }
});

test('trackBallV3 검은 하의 운동화 방어: 다른 선수의 흰 운동화가 몸과 끊어져 iso=1로 잡혀도 발밑 드리블 중인 실제 공을 빼앗기지 않는다', () => {
  const court = [35, 14], scale = () => 1000;
  const frames = [];
  for (let i = 0; i < 50; i++) {
    const t = +(i * 0.1).toFixed(2);
    const playerA = [8 + i * 0.1, 6]; // 공을 실제로 드리블하는 선수 A
    const playerC = [24, 10]; // 멀리 있는 선수 C (검은 바지 때문에 흰 운동화가 몸 덩어리와 분리돼 iso=1로 검출됨!)
    const fakeDetachedShoeC = [24.35, 10.15, 1, 35]; // 선수 C에서 0.38m 거리(0.72m 이내), iso=1!
    const cands = [fakeDetachedShoeC];
    if (i < 10) cands.push([4 + i * 0.4, 6, 1, 35]); // A에게 굴러 들어오는 패스 (자유 공)
    else if (i < 40) cands.push([playerA[0] + 0.3, 6, 0, 35]); // 3초 동안 A 발밑 드리블 (iso=0)
    else cands.push([playerA[0] + 0.3 + (i - 39) * 0.5, 6, 1, 35]); // A가 다시 밖으로 패스 (자유 공)
    frames.push({ t, players: [[playerA], [playerC]], ball: cands });
  }
  const out = trackBallV3(frames, { court, size: { am: 0.035, scale } });
  for (let i = 10; i < 40; i++) {
    const expX = 8 + i * 0.1 + 0.3;
    assert.ok(Math.hypot(out[2 * i] - expX, out[2 * i + 1] - 6) < 0.25, `${i}번째 칸에서 C의 운동화로 튀지 않고 A 발밑 유지 (실제: ${out[2 * i]}, ${out[2 * i + 1]})`);
  }
});

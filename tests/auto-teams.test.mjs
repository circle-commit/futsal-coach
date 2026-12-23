// 비지도 AI 팀 자동 감지(vision.autoDetectTeams) 약속:
// - 클릭 없이 2팀(0° 경계 빨강·분홍 포함) 및 3팀 조끼 색상을 스스로 구분하고 잔디 그림자에 오염되지 않음
// - 한 팀만 조끼를 입고 상대 팀은 무채색 사복을 입은 수업에서 '조끼없음' 팀을 자동으로 함께 구성
// - targetTeams(2팀으로 / 3팀으로) 지정이 동작하고, 결과는 늘 결정적이며 analysis-file.js 설정 검사를 통과
// - 실제 드론 샘플 영상(samples/sample.mp4가 있을 때)에서도 클릭 없이 파랑·분홍·보라 팀을 정확히 찾아냄
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { autoDetectTeams, detect } from '../js/vision.js';
import { validateAnalysisConfig } from '../js/analysis-file.js';
import { setup } from '../js/pipeline.js';
import { decodeFrames, buildBackground } from '../tools/local-analysis.mjs';

function makeTurf(w, h, [r, g, b] = [32, 92, 86]) {
  const f = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h * 4; i += 4) { f[i] = r; f[i + 1] = g; f[i + 2] = b; f[i + 3] = 255; }
  return f;
}

function drawPlayer(f, w, h, cx, cy, shirtRgb, withShadow = true) {
  // 잔디 그림자 (배경과 같은 청록 계열이되 어두움)
  if (withShadow) {
    for (let dy = 3; dy <= 13; dy++) for (let dx = -7; dx <= 7; dx++) {
      const x = Math.round(cx + dx), y = Math.round(cy + dy);
      if (x >= 0 && y >= 0 && x < w && y < h) { const p = (y * w + x) * 4; f[p] = 16; f[p + 1] = 48; f[p + 2] = 46; }
    }
  }
  // 흰 운동화 양쪽
  for (const ox of [-5, 5]) {
    for (let dy = 5; dy <= 8; dy++) for (let dx = -2; dx <= 2; dx++) {
      const x = Math.round(cx + ox + dx), y = Math.round(cy + dy);
      if (x >= 0 && y >= 0 && x < w && y < h) { const p = (y * w + x) * 4; f[p] = 240; f[p + 1] = 242; f[p + 2] = 245; }
    }
  }
  // 상의 조끼/유니폼
  for (let dy = -6; dy <= 5; dy++) for (let dx = -6; dx <= 6; dx++) {
    if (dx * dx + dy * dy > 42) continue;
    const x = Math.round(cx + dx), y = Math.round(cy + dy);
    if (x >= 0 && y >= 0 && x < w && y < h) {
      const p = (y * w + x) * 4;
      f[p] = shirtRgb[0]; f[p + 1] = shirtRgb[1]; f[p + 2] = shirtRgb[2];
    }
  }
}

test('2팀·3팀 조끼 자동 감지 및 targetTeams 전환, 설정 형식 검사 통과', () => {
  const w = 640, h = 360, corners = [[40, 30], [600, 30], [600, 330], [40, 330]], court = [35, 18];
  const bg = makeTurf(w, h);
  const frames3 = Array.from({ length: 6 }, (_, k) => {
    const f = new Uint8ClampedArray(bg);
    // 빨강(0° 경계: [225, 38, 48]) 3명, 파랑([30, 140, 225]) 3명, 노랑([230, 205, 35]) 2명
    drawPlayer(f, w, h, 120 + k * 8, 90, [225, 38, 48]);
    drawPlayer(f, w, h, 180 + k * 6, 170, [218, 42, 55]);
    drawPlayer(f, w, h, 240 - k * 5, 250, [230, 35, 45]);
    drawPlayer(f, w, h, 360 + k * 5, 100, [30, 140, 225]);
    drawPlayer(f, w, h, 420 - k * 7, 190, [35, 132, 218]);
    drawPlayer(f, w, h, 470 + k * 4, 260, [28, 148, 230]);
    drawPlayer(f, w, h, 300 + k * 6, 140, [232, 205, 35]);
    drawPlayer(f, w, h, 310 - k * 6, 230, [225, 198, 40]);
    return f;
  });

  const teams = autoDetectTeams(frames3, { bg, w, h, corners, court });
  assert.equal(teams.length, 3, `3가지 조끼 색 자동 발견: ${JSON.stringify(teams)}`);
  assert.deepEqual(teams, autoDetectTeams(frames3, { bg, w, h, corners, court }), '결정적 출력');

  const names = new Set(teams.map(t => t.name));
  assert.ok(names.has('빨강') && names.has('파랑') && names.has('노랑'), `팀 이름: ${[...names]}`);

  // 반환된 팀 설정이 작업 설정 형식 검사(validateAnalysisConfig)를 그대로 통과해야 함
  const valid = validateAnalysisConfig({ width: w, height: h, corners, court, teams });
  assert.equal(valid.teams.length, 3);

  // 실제로 setup → detect에 넣었을 때 8명이 모두 잡혀야 함
  const s = setup(valid, bg);
  const d = detect(frames3[0], s.det);
  assert.equal(d.players.reduce((a, l) => a + l.length, 0), 8);

  // 사용자가 '2팀으로' 버튼을 눌렀을 때(targetTeams: 2) 2팀으로 묶어 줌
  const two = autoDetectTeams(frames3, { bg, w, h, corners, court, targetTeams: 2 });
  assert.equal(two.length, 2);
});

test('한 팀만 조끼(형광 노랑)를 입고 상대 팀은 무채색 사복(회색)을 입은 경기도 2팀으로 자동 구성', () => {
  const w = 640, h = 360, corners = [[40, 30], [600, 30], [600, 330], [40, 330]], court = [35, 18];
  const bg = makeTurf(w, h);
  const frames = Array.from({ length: 5 }, (_, k) => {
    const f = new Uint8ClampedArray(bg);
    drawPlayer(f, w, h, 140 + k * 8, 120, [230, 210, 35]);
    drawPlayer(f, w, h, 200 + k * 6, 220, [225, 202, 40]);
    // 조끼 안 입은 회색 상의 선수 2명 (채도 낮음, 명도 중간)
    drawPlayer(f, w, h, 400 - k * 7, 130, [135, 138, 140]);
    drawPlayer(f, w, h, 450 - k * 5, 230, [125, 128, 132]);
    return f;
  });

  const teams = autoDetectTeams(frames, { bg, w, h, corners, court });
  assert.equal(teams.length, 2, `조끼 팀 + 조끼없음 팀: ${JSON.stringify(teams)}`);
  assert.equal(teams[0].name, '노랑');
  assert.equal(teams[1].name, '조끼없음');
  validateAnalysisConfig({ width: w, height: h, corners, court, teams });
});

const hasSampleAndFfmpeg = fs.existsSync('samples/sample.mp4') && fs.existsSync('samples/sample.config.json')
  && spawnSync('ffmpeg', ['-version']).status === 0;

test('실제 드론 샘플 영상(samples/sample.mp4): 클릭 없이 파랑·분홍·보라 팀을 스스로 찾아낸다', { skip: !hasSampleAndFfmpeg && '샘플 영상 또는 ffmpeg 없음' }, async () => {
  const cfg = JSON.parse(fs.readFileSync('samples/sample.config.json', 'utf8'));
  const W = cfg.width, H = cfg.height;
  const frames = [];
  for (let k = 0; k < 10; k++) {
    const t = (298.7 * (k * 3 + 1.5)) / 30; // analyzer.buildBackground가 모으는 10장과 같은 시각
    await decodeFrames({
      ffmpeg: 'ffmpeg', W, H,
      args: ['-ss', t.toFixed(3), '-i', 'samples/sample.mp4', '-frames:v', '1', '-vf', `scale=${W}:${H}`],
      onFrame: f => { frames.push(new Uint8ClampedArray(f)); return false; },
    });
  }
  const { bg } = await buildBackground({ ffmpeg: 'ffmpeg', video: 'samples/sample.mp4', duration: 298.7, W, H, n: 15, corners: cfg.corners });
  const teams = autoDetectTeams(frames, { bg, w: W, h: H, corners: cfg.corners, court: cfg.court });
  assert.equal(teams.length, 3, `실제 영상 자동 감지 팀: ${JSON.stringify(teams)}`);
  const names = new Set(teams.map(t => t.name));
  assert.ok(names.has('파랑') && names.has('분홍') && names.has('보라'), `팀 이름: ${[...names]}`);
  validateAnalysisConfig({ width: W, height: H, corners: cfg.corners, court: cfg.court, teams });

  const twoTeams = autoDetectTeams(frames, { bg, w: W, h: H, corners: cfg.corners, court: cfg.court, targetTeams: 2 });
  assert.equal(twoTeams.length, 2);
});

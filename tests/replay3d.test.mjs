// EPL SAOT 3D 전술 리플레이 엔진 & 자동 VAR 라인 판독 시퀀스 단위 테스트 (js/replay3d.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCamera3D,
  project3D,
  clipSegment3D,
  clipPolygon3D,
  createSplineSampler,
  computeSaotSnapshot,
  planHighlightDirector,
  createReplay3DController,
} from '../js/replay3d.js';
import { fillStats } from '../js/stats.js';
import { computeBriefing } from '../js/briefing.js';

function makeMockCanvas(w = 960, h = 520) {
  const texts = [];
  const polys = [];
  let curPath = [];
  const ctx = {
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    lineJoin: 'round',
    lineCap: 'round',
    globalAlpha: 1,
    font: '12px sans-serif',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    style: {},
    save() {},
    restore() {},
    setTransform() {},
    setLineDash() {},
    createLinearGradient() {
      return { addColorStop() {} };
    },
    beginPath() { curPath = []; },
    closePath() {},
    moveTo(x, y) { curPath.push([x, y]); },
    lineTo(x, y) { curPath.push([x, y]); },
    arc(x, y, r) { curPath.push([x, y, r]); },
    arcTo(x1, y1, x2, y2) { curPath.push([x1, y1, x2, y2]); },
    ellipse(x, y, rx, ry) { curPath.push([x, y, rx, ry]); },
    fill() { if (curPath.length) polys.push({ pts: curPath.length, fill: this.fillStyle }); },
    stroke() {},
    fillRect() {},
    strokeRect() {},
    measureText(s) { return { width: Array.from(String(s)).length * 8 }; },
    fillText(s, x, y) { texts.push({ text: String(s), x, y }); },
  };
  return {
    clientWidth: w,
    width: w,
    height: h,
    style: {},
    _texts: texts,
    _polys: polys,
    getContext: () => ctx,
  };
}

function makeTacticalMatch() {
  const dt = 0.1, N = 120, court = [35, 14];
  const mkPath = fn => {
    const out = [];
    for (let i = 0; i < N; i++) {
      const [x, y] = fn(i * dt);
      out.push(+x.toFixed(3), +y.toFixed(3));
    }
    return out;
  };
  // 팀 0 (파랑, 왼쪽 진영 ownGoalLeft=true → +x 방향 공격)
  // 0: 파랑 GK (x=2.0), 1: 파랑 침투 공격수 (t=3~6초 사이 x=15m → 31m 전력질주, t≈4.56초에 수비 라인 x=25m 돌파!), 2: 파랑 미드필더
  // 팀 1 (분홍, 오른쪽 진영 ownGoalLeft=false)
  // 3: 분홍 GK (x=33.2), 4: 분홍 최종 수비수 (x=25.0 고정), 5: 분홍 전방 수비수 (x=19.0)
  // 팀 2 (보라, 조커 1인 팀 — 3팀 경기 엣지 케이스 검증용)
  // 6: 보라 1 (x=12 → 28 질주)
  const paths = [
    mkPath(t => [2.0, 7.0 + Math.sin(t) * 0.2]),
    mkPath(t => (t < 3 ? [15.0, 4.5] : t < 6.2 ? [15.0 + (t - 3) * 6.4, 4.5] : [32.0, 5.0])),
    mkPath(t => [14.0 + Math.cos(t) * 1.5, 9.5]),
    mkPath(t => [33.2, 7.0]),
    mkPath(() => [25.0, 6.2]),
    mkPath(() => [19.0, 10.2]),
    mkPath(t => (t < 7 ? [12.0, 11.5] : [12.0 + (t - 7) * 5.8, 11.5])),
  ];

  const ball = [];
  for (let i = 0; i < N; i++) {
    const t = i * dt;
    if (t < 2.2) ball.push(paths[0][2 * i] + 0.2, paths[0][2 * i + 1]);
    else if (t < 3.6) ball.push(paths[2][2 * i] + 0.2, paths[2][2 * i + 1]);
    else ball.push(paths[1][2 * i] + 0.25, paths[1][2 * i + 1]);
  }

  const labels = ['파랑 1', '파랑 2', '파랑 3', '분홍 1', '분홍 2', '분홍 3', '보라 1'];
  const teamsIdx = [0, 0, 0, 1, 1, 1, 2];
  const players = paths.map((path, id) => ({
    id,
    team: teamsIdx[id],
    label: labels[id],
    distance: 0, topSpeed: 0, sprints: 0, possession: 0, touches: 0, passes: 0, received: 0, lost: 0,
    path,
    hidden: new Array(N).fill(0),
  }));

  const R = fillStats({
    duration: N * dt,
    dt,
    court,
    teams: [
      { name: '파랑', color: '#1b7fdb' },
      { name: '분홍', color: '#d62872' },
      { name: '보라', color: '#7048e8' },
    ],
    players,
    ball,
    passes: [],
    turnovers: [],
  });
  const brf = computeBriefing(R);
  return { R, brf };
}

test('3D 카메라 원근 투영: 2D 코트와 좌우(x)·상하(y)·높이(z) 방향이 일치하고 근평면 뒤쪽 선분을 안전하게 클리핑한다', () => {
  const cam = buildCamera3D({ target: [17.5, 7, 0.4], yaw: 0, pitch: 0.55, dist: 26, width: 960, height: 540 });
  const pLeft = project3D(cam, 2, 7, 0);
  const pRight = project3D(cam, 33, 7, 0);
  const pTopTouch = project3D(cam, 17.5, 0, 0);
  const pBotTouch = project3D(cam, 17.5, 14, 0);
  const pGround = project3D(cam, 17.5, 7, 0);
  const pCrossbar = project3D(cam, 17.5, 7, 2.0);

  assert.ok(pLeft.visible && pRight.visible);
  assert.ok(pRight.sx > pLeft.sx, '+x 방향은 화면 오른쪽으로 투영되어야 함');
  assert.ok(pTopTouch.sy < pBotTouch.sy, 'y=0(위쪽 터치라인)이 y=W(아래쪽 터치라인)보다 화면 위쪽에 위치해야 함');
  assert.ok(pCrossbar.sy < pGround.sy, '+z(높이 2m 골대 크로스바)는 바닥보다 화면 위쪽으로 투영되어야 함');

  // 카메라 뒤쪽 점과 앞쪽 점을 잇는 선분 클리핑 시 NaN이나 역전 없이 유한 좌표 반환
  const behindPt = [cam.pos[0], cam.pos[1] + 5, cam.pos[2]];
  const seg = clipSegment3D(cam, behindPt, [17.5, 7, 0]);
  assert.ok(Array.isArray(seg));
  assert.ok(Number.isFinite(seg[0][0]) && Number.isFinite(seg[1][1]));

  const completelyBehind = clipSegment3D(cam, behindPt, [cam.pos[0] + 1, cam.pos[1] + 6, cam.pos[2]]);
  assert.equal(completelyBehind, null);

  const clippedPoly = clipPolygon3D(cam, [[0, 0, 0], [35, 0, 0], behindPt]);
  assert.ok(clippedPoly.length >= 3);
});

test('60fps Catmull-Rom 보간기: 0.1초 사이 중간 시각을 매끄럽게 보간하고 번호 교정(reviewBreaks) 경계를 가로질러 튀지 않는다', () => {
  const { R, brf } = makeTacticalMatch();
  // 선수 2에게 t=5.0초(인덱스 50)에서 인위적 번호 맞바꾸기 점프 부여
  R.players[2].reviewBreaks = [50];
  for (let i = 50; i < 120; i++) {
    R.players[2].path[2 * i] = 30.0;
    R.players[2].path[2 * i + 1] = 2.0;
  }
  const sampler = createSplineSampler(R, brf);

  // 연속 질주 구간(선수 1, t=4.05초) 스플라인 중간 위치 검증
  const s40 = sampler.samplePlayer(1, 4.0);
  const s405 = sampler.samplePlayer(1, 4.05);
  const s41 = sampler.samplePlayer(1, 4.1);
  assert.ok(s405.x > s40.x && s405.x < s41.x, '0.05초 서브프레임 보간 좌표가 단조 전진해야 함');
  assert.ok(Math.abs(s405.heading) < 0.2, '+x 방향 질주 중 헤딩 각도는 0 rad 부근이어야 함');

  // 교정 경계 직전(t=4.95초, 인덱스 49~50 사이)에서 30m 위치로 스플라인이 끌려가지 않고 직전 위치를 유지해야 함
  const beforeCut = sampler.samplePlayer(2, 4.95);
  assert.ok(beforeCut.x < 18.0, `교정 경계 직전 보간이 건너편 좌표(30m)로 튀면 안 됨: got ${beforeCut.x}`);
});

test('EPL SAOT 라인 판독(computeSaotSnapshot): 상대 GK를 제외한 최종 필드 수비수(제2최후방 수비수) 기준으로 온사이드/라인 돌파를 판정한다', () => {
  const { R, brf } = makeTacticalMatch();
  const sampler = createSplineSampler(R, brf);

  // t=3.8초: 파랑 2(id=1)의 x ≈ 20.1m, 분홍 GK(id=3)는 x=33.2m, 분홍 최종 수비수(id=4)는 x=25.0m → 아직 수비 라인 뒤(ONSIDE, margin < 0)
  const snapBefore = computeSaotSnapshot(R, brf, sampler, 3.8, { attackerId: 1 });
  assert.equal(snapBefore.defenderId, 4, '골키퍼(id=3)를 제외하고 최종 필드 수비수(id=4, x=25m)를 기준선으로 잡아야 함');
  assert.equal(snapBefore.status, 'ONSIDE');
  assert.ok(snapBefore.margin < -3.0);

  // t=5.0초: 파랑 2(id=1)의 x ≈ 27.8m > 분홍 최종 수비수(x=25.0m) → 수비 라인 돌파(BREAK, margin > +2.5m)
  const snapAfter = computeSaotSnapshot(R, brf, sampler, 5.0, { attackerId: 1 });
  assert.equal(snapAfter.defenderId, 4);
  assert.equal(snapAfter.status, 'BREAK');
  assert.equal(snapAfter.verdictKo, '수비 라인 돌파');
  assert.ok(snapAfter.margin > 2.5);

  // 3번째 조커 팀(보라 1, id=6) 질주 판독도 오류 없이 동작
  const snapThirdTeam = computeSaotSnapshot(R, brf, sampler, 9.2, { attackerId: 6 });
  assert.equal(snapThirdTeam.attackerId, 6);
  assert.equal(snapThirdTeam.attackDir, 1);
  assert.ok(Number.isFinite(snapThirdTeam.margin));
});

test('3D 리플레이 컨트롤러 & 하이라이트 VAR 디렉터: 접근 → 프리즈·측면 스윕·레이저 월 렌더링 → 재생 재개 흐름 검증', () => {
  const { R, brf } = makeTacticalMatch();
  const ctrl = createReplay3DController({
    R,
    brf,
    nameOf: p => p.label,
    numOf: p => p.label.split(' ').pop(),
  });

  const sprintEv = brf.highlights.find(h => h.kind === 'sprint' && h.playerId === 1) || {
    kind: 'sprint', playerId: 1, team: 0, start: 3.1, end: 6.0, peakT: 5.2, seekT: 3.0, kmh: 23.0, meters: 18.0,
  };
  const seq = planHighlightDirector(R, brf, ctrl.sampler, sprintEv);
  assert.ok(seq, '하이라이트 디렉터 시퀀스가 생성되어야 함');
  // x=25m 수비 라인 돌파 시점(t ≈ 4.5~4.7초) 근처에서 프리즈 포인트를 포착해야 함
  assert.ok(seq.freezeT >= 4.4 && seq.freezeT <= 5.2, `라인 돌파 교차 시점 포착 확인: freezeT=${seq.freezeT}`);

  ctrl.startHighlightSequence(sprintEv);

  // 1) 접근 단계 (freezeT 이전): 프리즈 없음
  const st1 = ctrl.stepDirector(seq.freezeT - 0.4, 1000, true);
  assert.equal(st1.freezing, false);
  assert.equal(st1.saotAlpha, 0);

  // 2) 판독 시점 도달: 프리즈 시작
  const st2 = ctrl.stepDirector(seq.freezeT + 0.02, 1400, true);
  assert.equal(st2.freezing, true);
  assert.equal(st2.freezeT, seq.freezeT);

  // 3) 프리즈 900ms 경과: 카메라 측면 스윕 완료 & 수직 레이저 월 불투명도 1 도달
  const st3 = ctrl.stepDirector(seq.freezeT, 1400 + 900, true);
  assert.equal(st3.freezing, true);
  assert.equal(st3.saotAlpha, 1);

  // 모의 캔버스에 전체 3D 장면(코트·골대·마네킹·수직 레이저 월·SAOT HUD) 렌더링 검증
  const cv = makeMockCanvas(960, 520);
  ctrl.render(cv, seq.freezeT, st3, {
    sel: 1,
    show: { spot: true, speed: true, trail: true, hull: true },
    isPlaying: true,
  });
  const allTxt = cv._texts.map(t => t.text).join(' | ');
  assert.ok(allTxt.includes('SAOT TACTICAL LINE CHECK'), 'SAOT 판독 헤더가 렌더링되어야 함');
  assert.ok(allTxt.includes('수비 라인 돌파'), '수비 라인 돌파 판정 문구가 렌더링되어야 함');
  assert.ok(allTxt.includes('파랑 2'), '침투 선수 이름이 표시되어야 함');
  assert.ok(cv._polys.length > 40, '3D 코트 스트라이프, 마네킹, 수직 레이저 월 다각형들이 렌더링되어야 함');

  // 4) 홀드 시간 종료 후 프리즈 해제 및 재생 재개 신호 확인
  const st4 = ctrl.stepDirector(seq.freezeT, 1400 + seq.sweepMs + seq.holdMs + 20, true);
  assert.equal(st4.freezing, false);
  assert.equal(st4.justReleased, true);
});

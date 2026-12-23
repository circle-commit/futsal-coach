// 선수 매치 카드(1080×1440) 및 스쿼드 통합 포스터(1600×가변) PNG 렌더러 단위 테스트 (js/card-image.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  playerCardFilename,
  squadPosterFilename,
  buildSmoothHeatData,
  prepareCardContext,
  renderPlayerCardCanvas,
  renderSquadPosterCanvas,
} from '../js/card-image.js';
import { fillStats } from '../js/stats.js';

function makeMockCanvasFactory() {
  return (w, h) => {
    const texts = [];
    const rects = [];
    const ctx = {
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      font: '16px sans-serif',
      textAlign: 'left',
      textBaseline: 'alphabetic',
      save() {},
      restore() {},
      translate() {},
      scale() {},
      beginPath() {},
      closePath() {},
      moveTo() {},
      lineTo() {},
      arc() {},
      arcTo() {},
      fill() {},
      stroke() {},
      fillRect(x, y, rw, rh) { rects.push({ x, y, rw, rh, fill: this.fillStyle }); },
      strokeRect() {},
      drawImage() {},
      createImageData(iw, ih) { return { width: iw, height: ih, data: new Uint8ClampedArray(iw * ih * 4) }; },
      putImageData() {},
      measureText(s) { return { width: Array.from(String(s)).length * 11 }; },
      fillText(s, x, y) { texts.push({ text: String(s), x, y }); },
    };
    return { width: w, height: h, _texts: texts, _rects: rects, getContext: () => ctx };
  };
}

function makeSampleSession() {
  const dt = 0.1, N = 150, court = [35, 14];
  const mkPath = fn => {
    const out = [];
    for (let i = 0; i < N; i++) {
      const [x, y] = fn(i * dt);
      out.push(+x.toFixed(2), +y.toFixed(2));
    }
    return out;
  };
  const paths = [
    mkPath(t => [2.2, 7.0 + Math.sin(t) * 0.4]),
    mkPath(t => (t < 4 ? [10, 4] : t < 7 ? [10 + (t - 4) * 6.4, 4] : [29.2, 5])),
    mkPath(t => [16 + Math.cos(t) * 3, 10]),
    mkPath(t => [32.5, 7.0]),
    mkPath(t => [24 - Math.sin(t) * 4, 6]),
    mkPath(t => [22, 11]),
  ];
  const ball = [];
  for (let i = 0; i < N; i++) {
    const t = i * dt;
    if (t < 2.0) ball.push(paths[0][2 * i] + 0.2, paths[0][2 * i + 1]);
    else if (t < 4.5) ball.push(paths[2][2 * i] + 0.2, paths[2][2 * i + 1]);
    else if (t < 7.0) ball.push(paths[1][2 * i] + 0.2, paths[1][2 * i + 1]);
    else ball.push(null, null);
  }
  const players = paths.map((path, id) => ({
    id, team: id < 3 ? 0 : 1, label: `${id < 3 ? '파랑' : '분홍'} ${(id % 3) + 1}`,
    distance: 0, topSpeed: 0, sprints: 0, possession: 0, touches: 0, passes: 0, received: 0, lost: 0,
    path, hidden: new Array(N).fill(0),
  }));
  const result = fillStats({
    dt, court, duration: (N - 1) * dt,
    teams: [{ name: '파랑', color: '#1f8fe0' }, { name: '분홍', color: '#e0367f' }],
    counts: [3, 3], players, ball, passes: [], turnovers: [], hiddenRate: 0, ballSeen: 0.5,
    video: { width: 1280, height: 720, corners: [[100, 100], [1180, 100], [1180, 620], [100, 620]] },
  });
  return {
    id: 'sess-cur',
    title: '중등부 주말 리그 1쿼터',
    date: '2026-12-22',
    groupId: 'g1',
    assign: { 1: 'kid-minjun' },
    result,
  };
}

test('파일명 생성: 금지 문자 제거, UTF-8 240바이트 이내 절단, .png 확장자 유지', () => {
  const fn1 = playerCardFilename({ date: '2026-12-22', title: '중등부/A반:주말*매치?' }, '김민준');
  assert.ok(fn1.endsWith('.png'));
  assert.ok(!/[\\/:*?"<>|]/.test(fn1));
  assert.ok(fn1.includes('김민준') && fn1.includes('2026-12-22'));

  const hugeTitle = '가나다라마바사아자차카타파하'.repeat(10);
  const fn2 = playerCardFilename({ date: '2026-12-22', title: hugeTitle }, '선수이름길게'.repeat(6));
  const fn3 = squadPosterFilename({ date: '2026-12-22', title: hugeTitle });
  const enc = new TextEncoder();
  assert.ok(enc.encode(fn2).length <= 240 && fn2.endsWith('.png'));
  assert.ok(enc.encode(fn3).length <= 240 && fn3.endsWith('.png'));
});

test('순수 JS 히트맵 블러(buildSmoothHeatData): 머문 위치는 불투명 열 색상, 빈 곳은 투명으로 생성', () => {
  const path = [];
  for (let i = 0; i < 40; i++) path.push(10, 7);
  const heat = buildSmoothHeatData([path], 40, 20, 120);
  assert.equal(heat.width, 120);
  assert.equal(heat.height, 60);
  const hotIdx = (Math.floor((7 / 20) * 60) * 120 + Math.floor((10 / 40) * 120)) * 4;
  const coldIdx = (55 * 120 + 115) * 4;
  assert.ok(heat.data[hotIdx + 3] > 180, `밀집 지점 알파: ${heat.data[hotIdx + 3]}`);
  assert.equal(heat.data[coldIdx + 3], 0, '방문하지 않은 먼 모서리는 완전 투명');
});

test('개인 선수 카드(1080×1440) 및 스쿼드 포스터(1600×가변): 이름·신기록(PB)·능력치·리더보드 렌더링 검증', () => {
  const session = makeSampleSession();
  const prev = {
    id: 'sess-prev',
    date: '2026-12-10',
    assign: { 0: 'kid-minjun' },
    result: { duration: 15, players: [{ id: 0, distance: 10, topSpeed: 4.5 }] },
  };
  const cardCtx = prepareCardContext({
    session,
    kids: [{ id: 'kid-minjun', name: '김민준' }],
    groupLabel: '한빛중 · A반',
    allSessions: [prev, session],
  });

  const createCanvas = makeMockCanvasFactory();
  const pCard = renderPlayerCardCanvas(cardCtx, 1, { createCanvas });
  assert.equal(pCard.width, 1080);
  assert.equal(pCard.height, 1440);

  const allText = pCard._texts.map(t => t.text).join(' | ');
  assert.ok(allText.includes('김민준'), '연결된 선수 실명 표시');
  assert.ok(allText.includes('PB 경신'), '개인 최고 속도 PB 배지 포함');
  for (const attr of ['PAC', 'SHO', 'PAS', 'DRI', 'DEF', 'PHY']) {
    assert.ok(allText.includes(attr), `6대 공식 능력치 ${attr} 포함`);
  }
  assert.ok(allText.includes('xG'), '기대득점(xG) 지표 포함');
  // 모든 텍스트 좌표가 카드 캔버스 경계 안에 위치해야 함
  for (const t of pCard._texts) {
    assert.ok(t.x >= 0 && t.x <= 1080 && t.y >= 0 && t.y <= 1440, `텍스트 좌표 범위 내: ${t.text} (${t.x}, ${t.y})`);
  }

  const poster = renderSquadPosterCanvas(cardCtx, { createCanvas });
  assert.equal(poster.width, 1600);
  assert.ok(poster.height >= 1000 && poster.height <= 2000, `6명 스쿼드 포스터 높이: ${poster.height}`);
  const posterText = poster._texts.map(t => t.text).join(' | ');
  assert.ok(posterText.includes('중등부 주말 리그 1쿼터'));
  assert.ok(posterText.includes('김민준'));
  assert.ok(posterText.includes('최고 스피드 기록'));
});

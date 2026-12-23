// 선수 브리핑 엔진(js/briefing.js) 약속:
// - TOP 스프린트·연속 패스 빌드업·볼 운반 돌파 자동 하이라이트 추출
// - 검수·교정 경계(reviewBreaks)의 순간 점프가 가짜 스프린트 하이라이트로 잡히지 않음
// - 모든 선수에게 풋살 포지션·플레이 스타일 아키타입·5대 지수(55~98)·단짝 파트너 부여
// - 이전 수업 기록 대비 최고 속도 PB 경신 및 분당 활동량 상승 배지 계산
// - 수 시간 분량(15만 칸) 결과에서도 스택 넘침(RangeError) 없이 동작
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeBriefing, computeFrameSpeeds } from '../js/briefing.js';
import { fillStats } from '../js/stats.js';
import { swapPlayerSegment } from '../js/review.js';

function makeSampleMatch() {
  const dt = 0.1, N = 200, court = [36, 16]; // 20초 경기
  const mkPath = fn => {
    const out = [];
    for (let i = 0; i < N; i++) { const [x, y] = fn(i * dt, i); out.push(+x.toFixed(2), +y.toFixed(2)); }
    return out;
  };
  // 팀 0 (왼쪽 진영): 0번 GK, 1번 스프린터(5~8초에 6.5m/s 질주), 2번 빌드업 미드필더
  const p0 = mkPath(t => [2.0 + 0.2 * Math.sin(t), 8.0]);
  const p1 = mkPath(t => (t < 5 ? [10, 3] : t < 8 ? [10 + (t - 5) * 6.5, 3] : [29.5, 3]));
  const p2 = mkPath(t => [15 + 0.5 * Math.cos(t), 11]);
  // 팀 1 (오른쪽 진영): 3번 GK, 4번 볼 운반 스트라이커(12~15초에 공을 몰고 6m 전진), 5번 수비수
  const p3 = mkPath(t => [34.0, 8.0 + 0.2 * Math.cos(t)]);
  const p4 = mkPath(t => (t < 12 ? [24, 8] : t < 15 ? [24 - (t - 12) * 2.2, 8] : [17.4, 8]));
  const p5 = mkPath(() => [27, 12]);

  // 공 경로: 0~1.5초 0번 소유 → 2.0~3.2초 2번 소유(패스 1) → 3.8~5.2초 1번 소유(패스 2: 2연속 빌드업!)
  // → 12~15초 4번이 공을 달고 6.6m 드리블 운반
  const ball = [];
  for (let i = 0; i < N; i++) {
    const t = i * dt;
    if (t < 1.5) ball.push(p0[2 * i] + 0.2, p0[2 * i + 1]);
    else if (t >= 2.0 && t < 3.2) ball.push(p2[2 * i] + 0.2, p2[2 * i + 1]);
    else if (t >= 3.8 && t < 5.2) ball.push(p1[2 * i] + 0.2, p1[2 * i + 1]);
    else if (t >= 12.0 && t < 15.0) ball.push(p4[2 * i] - 0.2, p4[2 * i + 1]);
    else ball.push(null, null);
  }

  const players = [p0, p1, p2, p3, p4, p5].map((path, id) => ({
    id, team: id < 3 ? 0 : 1, label: `${id < 3 ? '파랑' : '분홍'} ${(id % 3) + 1}`,
    distance: 0, topSpeed: 0, sprints: 0, possession: 0, touches: 0, passes: 0, received: 0, lost: 0,
    path, hidden: new Array(N).fill(0),
  }));

  return fillStats({
    dt, court, duration: (N - 1) * dt,
    teams: [{ name: '파랑', color: '#1f8fe0' }, { name: '분홍', color: '#e0367f' }],
    counts: [3, 3], players, ball, passes: [], turnovers: [], hiddenRate: 0, ballSeen: 0.5,
    video: { width: 1280, height: 720, corners: [[100, 100], [1180, 100], [1180, 620], [100, 620]] },
  });
}

test('하이라이트·포지션·아키타입·패스 케미·신기록(PB) 통합 검증', () => {
  const R = makeSampleMatch();
  const prevSession = {
    id: 'prev-1',
    date: '2026-12-10',
    assign: { 0: 'kid-sprinter' },
    result: {
      duration: 20,
      players: [{ id: 0, distance: 12, topSpeed: 5.0 }], // 이전 최고 속도 18.0km/h, 분당 36m
    },
  };

  const brf = computeBriefing(R, {
    assign: { 1: 'kid-sprinter' },
    currentSessionId: 'cur-1',
    currentDate: '2026-12-19',
    historySessions: [prevSession],
  });

  // 1) 포지션 & 아키타입 & 5대 스탯 범위
  assert.equal(brf.profiles.length, 6);
  assert.equal(brf.profiles[0].position.code, 'GK');
  assert.equal(brf.profiles[3].position.code, 'GK');
  for (const pf of brf.profiles) {
    assert.ok(pf.archetype?.tag.length > 2);
    for (const k of ['ovr', 'pac', 'sta', 'spr', 'pas', 'dri']) {
      assert.ok(pf.ratings[k] >= 55 && pf.ratings[k] <= 98, `${k}=${pf.ratings[k]}`);
    }
  }

  // 2) 하이라이트 3종(스프린트, 연속 패스 빌드업, 드리블 돌파) 모두 포착
  const kinds = new Set(brf.highlights.map(h => h.kind));
  assert.ok(kinds.has('sprint'), '스프린트 하이라이트 추출');
  assert.ok(kinds.has('buildup'), '연속 패스 빌드업 하이라이트 추출');
  assert.ok(kinds.has('carry'), '볼 드리블 운반 하이라이트 추출');

  const topSprint = brf.highlights.find(h => h.kind === 'sprint');
  assert.equal(topSprint.playerId, 1);
  assert.ok(topSprint.kmh > 22 && topSprint.kmh < 25, `질주 속도 km/h: ${topSprint.kmh}`);
  assert.ok(topSprint.seekT <= topSprint.peakT - 1.5, '점프 시각은 피크 약 2초 전');

  // 3) 패스 듀오 & 개인 신기록(PB) 배지
  assert.ok(brf.topDuo && brf.topDuo.count >= 1);
  const gBadges = brf.profiles[1].growth;
  assert.equal(gBadges.length, 2, '최고 속도 PB + 분당 활동량 상승 2개 배지');
  assert.ok(gBadges.some(b => b.type === 'pb' && b.text.includes('PB 경신')));
});

test('교정 경계(reviewBreaks)의 순간 점프는 가짜 스프린트 하이라이트로 잡히지 않는다', () => {
  // 전원 천천히 걷는 경기(최고 1m/s)에서 멀리 떨어진 같은 팀 두 선수의 구간을 맞바꿔 경계 점프(15m)를 만듦
  const dt = 0.1, N = 120;
  const walk = (x0, y0) => Array.from({ length: N }, (_, i) => [+(x0 + i * 0.05).toFixed(2), y0]).flat();
  const base = fillStats({
    dt, court: [36, 16], duration: (N - 1) * dt,
    teams: [{ name: '파랑', color: '#1f8fe0' }], counts: [2],
    players: [
      { id: 0, team: 0, label: '파랑 1', distance: 0, topSpeed: 0, sprints: 0, possession: 0, touches: 0, passes: 0, received: 0, lost: 0, path: walk(4, 4), hidden: new Array(N).fill(0) },
      { id: 1, team: 0, label: '파랑 2', distance: 0, topSpeed: 0, sprints: 0, possession: 0, touches: 0, passes: 0, received: 0, lost: 0, path: walk(20, 12), hidden: new Array(N).fill(0) },
    ],
    ball: new Array(2 * N).fill(null), passes: [], turnovers: [], hiddenRate: 0, ballSeen: 0,
    video: { width: 1280, height: 720, corners: [[0, 0], [1280, 0], [1280, 720], [0, 720]] },
  });
  const swapped = swapPlayerSegment(base, { playerA: 0, playerB: 1, start: 4.0, end: 8.0 });
  assert.ok(swapped.players[0].reviewBreaks?.length > 0);
  const brf = computeBriefing(swapped);
  assert.equal(brf.highlights.filter(h => h.kind === 'sprint').length, 0, '교정 경계 점프는 스프린트가 아님');
});

test('긴 경기(15만 칸)에서도 computeFrameSpeeds가 스택 오류 없이 돈다', () => {
  const N = 150000;
  const path = new Float32Array(2 * N);
  for (let i = 0; i < N; i++) { path[2 * i] = 10 + (i % 50) * 0.05; path[2 * i + 1] = 7; }
  const R = { dt: 0.1, ball: new Float32Array(2 * N), players: [{ id: 0, team: 0, path, hidden: new Uint8Array(N) }] };
  const sp = computeFrameSpeeds(R);
  assert.equal(sp[0].length, N);
});

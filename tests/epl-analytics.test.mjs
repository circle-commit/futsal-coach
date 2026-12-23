// EPL 5대 경기 분석 엔진(js/epl-analytics.js) 단위 테스트:
// - 트래킹 기반 기대득점(Tracking xG): 거리·각도·GK 커버·수비 블로커 인원 반영 단조성 검증
// - 슈팅 자동 감지·슈팅 시속(km/h)·유효슈팅·라인 브레이킹 패스·키패스(xA)·기대 위협도(xT) 통합 검증
// - 전방 압박 탈취(High Turnovers)·5초 내 재탈취(Counter-Press)·볼 리커버리·PPDA 검증
// - 실시간 피치 컨트롤(Pitch Control 보로노이 격자)·필드 틸트·5단계 속도 존·급가속/급감속(교정 경계 보호) 검증
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calcTrackingXg,
  xtValueAt,
  computePitchControlAt,
  computeEplAnalytics,
} from '../js/epl-analytics.js';
import { computeTactics } from '../js/tactics.js';
import { computeBriefing } from '../js/briefing.js';
import { fillStats } from '../js/stats.js';
import { swapPlayerSegment } from '../js/review.js';

test('트래킹 기대득점(calcTrackingXg) & xT 격자: 골문에 가깝고 수비 블로커가 없을수록 xG가 단조 증가한다', () => {
  const L = 36, W = 16, goalX = 36;
  const openTapIn = calcTrackingXg({
    sx: 32.5, sy: 8.0, goalX, L, W,
    gkPos: [35.0, 12.0], // GK가 골문을 비움
    oppOutfieldPositions: [],
  });
  const boxOneOnOne = calcTrackingXg({
    sx: 29.5, sy: 8.0, goalX, L, W,
    gkPos: [35.3, 8.0],
    oppOutfieldPositions: [],
  });
  const crowdedLongShot = calcTrackingXg({
    sx: 22.0, sy: 3.0, goalX, L, W,
    gkPos: [35.3, 7.6],
    oppOutfieldPositions: [[26.0, 5.2], [29.0, 6.4], [22.7, 3.3]],
  });

  assert.ok(openTapIn.xg > 0.65, `오픈 골문 근거리 xG=${openTapIn.xg}`);
  assert.ok(openTapIn.xg > boxOneOnOne.xg, '오픈 찬스가 GK 정면 1대1보다 xG가 높아야 함');
  assert.ok(boxOneOnOne.xg > crowdedLongShot.xg * 2.5, `6.5m 1대1(${boxOneOnOne.xg})이 수비 블록 장거리 슛(${crowdedLongShot.xg})보다 훨씬 높아야 함`);
  assert.ok(crowdedLongShot.blockers >= 2 && crowdedLongShot.underPressure);

  // 기대 위협도(xT): 자기 진영보다 상대 골문 정면 페널티 아크의 가치가 훨씬 높아야 함
  const xtOwn = xtValueAt(4, 8, L, W, true);
  const xtBox = xtValueAt(33, 8, L, W, true);
  assert.ok(xtBox > xtOwn * 20);
});

test('라인 브레이킹 키패스 → 고속 유효슈팅(km/h, xG) & 전방 압박 재탈취(Counter-Press · PPDA) 통합 시나리오', () => {
  const dt = 0.1, N = 220, court = [36, 16];
  const mkPath = fn => {
    const out = [];
    for (let i = 0; i < N; i++) {
      const [x, y] = fn(i * dt);
      out.push(+x.toFixed(2), +y.toFixed(2));
    }
    return out;
  };

  // 파랑 팀 (team 0, 왼쪽 진영 ownLeft=true → x=36 공격):
  // 0: 파랑 GK (x=2.0)
  // 1: 파랑 미드필더 (x=15, y=8) → t=4.0초에 분홍 수비 둘(y=6.2, y=9.8, x=22) 사이를 가르는 라인 브레이킹 패스!
  // 2: 파랑 스트라이커 (x=20→28 침투) → t=4.6~5.5초 볼 소유 후 t=5.5초에 x=28.5, y=8.0에서 골문(36, 8.0)으로 시속 ~68km/h(19m/s) 강슛!
  // 분홍 팀 (team 1, 오른쪽 진영 ownLeft=false → x=0 공격):
  // 3: 분홍 GK (x=34.8, y=8.0)
  // 4: 분홍 수비수 A (x=22.0, y=6.0)
  // 5: 분홍 수비수 B (x=22.0, y=10.0) — t=12초에 파랑에게 공 뺏았다가 t=14.5초(2.5초 뒤, x=26m 전방 구역)에 파랑 스트라이커(2번)에게 다시 재탈취당함!
  const paths = [
    mkPath(() => [2.0, 8.0]),
    mkPath(t => [15.0 + Math.sin(t * 0.4) * 0.5, 8.0]),
    mkPath(t => {
      if (t < 4.0) return [20.5, 7.8];
      if (t < 5.6) return [20.5 + (t - 4.0) * 5.2, 8.0]; // 28.8m까지 전력질주 침투
      if (t >= 13.0 && t <= 15.5) return [30.0 - (t - 13.0) * 2.0, 10.0]; // 분홍 5번에게 압박 접근
      return [26.0, 9.0];
    }),
    mkPath(() => [34.8, 9.4]),
    mkPath(() => [22.0, 6.0]),
    mkPath(t => (t >= 12.0 && t < 14.5 ? [26.5, 10.0] : [22.0, 10.0])),
  ];

  const ball = [];
  for (let i = 0; i < N; i++) {
    const t = i * dt;
    if (t >= 2.5 && t < 4.0) {
      // 파랑 1번 미드필더 소유
      ball.push(paths[1][2 * i] + 0.2, paths[1][2 * i + 1]);
    } else if (t >= 4.0 && t < 4.6) {
      // 라인 브레이킹 패스 비행 (15.2, 8.0 → 23.6, 8.0)
      const u = (t - 4.0) / 0.6;
      ball.push(+(15.2 + u * 8.4).toFixed(2), 8.0);
    } else if (t >= 4.6 && t <= 5.5) {
      // 파랑 2번 스트라이커 소유 및 전진
      ball.push(paths[2][2 * i] + 0.25, paths[2][2 * i + 1]);
    } else if (t > 5.5 && t <= 5.9) {
      // 고속 유효슈팅! (0.4초 동안 29.0m → 36.0m = 17.5 m/s = 63.0 km/h)
      const u = (t - 5.5) / 0.4;
      ball.push(+(29.0 + u * 7.0).toFixed(2), 8.0);
    } else if (t >= 11.0 && t < 12.2) {
      // 파랑 2번이 잠깐 공 소유 후 분홍 5번에게 뺏김
      ball.push(paths[2][2 * i] + 0.2, paths[2][2 * i + 1]);
    } else if (t >= 12.4 && t < 14.4) {
      // 분홍 5번 소유 (자기 골문 앞 26.5m = 파랑 기준 전방 압박 구역)
      ball.push(paths[5][2 * i] - 0.2, paths[5][2 * i + 1]);
    } else if (t >= 14.6 && t < 16.5) {
      // 파랑 2번이 2.4초 만에 전방에서 공 재탈취 (High Turnover + Counter-Press Win!)
      ball.push(paths[2][2 * i] + 0.2, paths[2][2 * i + 1]);
    } else {
      ball.push(null, null);
    }
  }

  const players = paths.map((path, id) => ({
    id,
    team: id < 3 ? 0 : 1,
    label: `${id < 3 ? '파랑' : '분홍'} ${(id % 3) + 1}`,
    distance: 0, topSpeed: 0, sprints: 0, possession: 0, touches: 0, passes: 0, received: 0, lost: 0,
    path,
    hidden: new Array(N).fill(0),
  }));

  const R = fillStats({
    dt, court, duration: (N - 1) * dt,
    teams: [{ name: '파랑', color: '#1b7fdb' }, { name: '분홍', color: '#d62872' }],
    counts: [3, 3], players, ball, passes: [], turnovers: [], hiddenRate: 0, ballSeen: 0.5,
    video: { width: 1280, height: 720, corners: [[0, 0], [1280, 0], [1280, 720], [0, 720]] },
  });

  const tc = computeTactics(R);
  const epl = computeEplAnalytics(R, tc);
  const brf = computeBriefing(R);

  // 1) 슈팅 & xG & 시속 검증
  assert.ok(epl.shots.length >= 1, '고속 유효슈팅이 자동 감지되어야 함');
  const sh = epl.shots[0];
  assert.equal(sh.playerId, 2, '슈터는 파랑 3(id=2)');
  assert.equal(sh.onTarget, true, '골문 정면 유효슈팅 판정');
  assert.ok(sh.kmh >= 55 && sh.kmh <= 80, `슈팅 시속 검증: ${sh.kmh} km/h`);
  assert.ok(sh.xg >= 0.25, `페널티 아크 정면 슈팅 xG 검증: ${sh.xg}`);

  // 2) 라인 브레이킹 패스 & 키패스(xA) 검증
  const playmaker = epl.players[1];
  assert.ok(playmaker.lineBreakingPasses >= 1, '두 수비수 사이를 관통한 라인 브레이킹 패스 포착');
  assert.ok(playmaker.keyPasses >= 1 && playmaker.xa >= 0.25, '슈팅 직전 키패스 및 기대 어시스트(xA) 부여');

  // 3) 전방 압박 탈취(High Turnover) & 5초 내 재탈취(Counter-Press) & PPDA 검증
  const strikerDef = epl.players[2];
  assert.ok(strikerDef.interceptions >= 1 && strikerDef.recoveries >= 1, '공 탈취·리커버리 집계');
  assert.ok(strikerDef.highTurnovers >= 1, '상대 진영 40% 이내 전방 압박 탈취 집계');
  assert.ok(strikerDef.counterPressWins >= 1, '공 뺏긴 뒤 5초 이내 게겐프레싱 재탈취 집계');
  assert.ok(epl.teams[0].ppda != null && Number.isFinite(epl.teams[0].ppda), 'PPDA 압박 강도 산출');

  // 4) 브리핑 6대 능력치(PAC·SHO·PAS·DRI·DEF·PHY) & 슈팅 하이라이트 연동 검증
  assert.ok(brf.highlights.some(h => h.kind === 'shot'), '브리핑 하이라이트에 슈팅 장면 포함');
  for (const pf of brf.profiles) {
    for (const k of ['ovr', 'pac', 'sho', 'pas', 'dri', 'def', 'phy']) {
      assert.ok(pf.ratings[k] >= 55 && pf.ratings[k] <= 98, `${k}=${pf.ratings[k]}`);
    }
  }
});

test('실시간 피치 컨트롤(Pitch Control) & 교정 경계(reviewBreaks) 가감속 방어 검증', () => {
  const dt = 0.1, N = 120, court = [36, 16];
  const walk = (x0, y0, vx = 0) => Array.from({ length: N }, (_, i) => [+(x0 + i * dt * vx).toFixed(2), y0]).flat();
  const base = fillStats({
    dt, court, duration: (N - 1) * dt,
    teams: [{ name: '파랑', color: '#1b7fdb' }, { name: '분홍', color: '#d62872' }],
    counts: [3, 2],
    players: [
      { id: 0, team: 0, label: '파랑 1', distance: 0, topSpeed: 0, sprints: 0, possession: 0, touches: 0, passes: 0, received: 0, lost: 0, path: walk(4, 8), hidden: new Array(N).fill(0) },
      { id: 1, team: 0, label: '파랑 2', distance: 0, topSpeed: 0, sprints: 0, possession: 0, touches: 0, passes: 0, received: 0, lost: 0, path: walk(16, 4, 0.4), hidden: new Array(N).fill(0) },
      { id: 2, team: 0, label: '파랑 3', distance: 0, topSpeed: 0, sprints: 0, possession: 0, touches: 0, passes: 0, received: 0, lost: 0, path: walk(18, 12, 0.4), hidden: new Array(N).fill(0) },
      { id: 3, team: 1, label: '분홍 1', distance: 0, topSpeed: 0, sprints: 0, possession: 0, touches: 0, passes: 0, received: 0, lost: 0, path: walk(33, 7), hidden: new Array(N).fill(0) },
      { id: 4, team: 1, label: '분홍 2', distance: 0, topSpeed: 0, sprints: 0, possession: 0, touches: 0, passes: 0, received: 0, lost: 0, path: walk(31, 10), hidden: new Array(N).fill(0) },
    ],
    ball: new Array(2 * N).fill(null), passes: [], turnovers: [], hiddenRate: 0, ballSeen: 0,
    video: { width: 1280, height: 720, corners: [[0, 0], [1280, 0], [1280, 720], [0, 720]] },
  });

  const tc = computeTactics(base);
  const pc = computePitchControlAt(base, tc, 50, 24, 12);
  assert.equal(pc.shareA + pc.shareB, 100);
  // 파랑 3명이 코트 좌·중앙을 넓게 점유하고 분홍 2명은 우측 골문 앞에 밀집해 있으므로 파랑의 공간 지배율이 60% 이상이어야 함
  assert.ok(pc.shareA >= 60, `넓게 포진한 팀의 피치 컨트롤 우위 확인: shareA=${pc.shareA}%`);

  // 멀리 떨어진 파랑 1번·2번 구간을 수동 교환해 인위적 점프를 만들어도 급가속/급감속 버스트가 0회여야 함
  const swapped = swapPlayerSegment(base, { playerA: 0, playerB: 1, start: 3.0, end: 7.0 });
  const epl = computeEplAnalytics(swapped);
  assert.equal(epl.players[0].accelerations, 0, '교정 경계 점프는 가짜 급가속으로 집계되지 않음');
  assert.equal(epl.players[0].decelerations, 0, '교정 경계 점프는 가짜 급감속으로 집계되지 않음');
});

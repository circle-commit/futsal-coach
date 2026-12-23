// EPL(Opta · StatsBomb · Second Spectrum) 규격 풀 매치 분석 엔진 (순수 계산, 외부 의존성 0):
// 저장된 결과(R)의 0.1초 선수·공 궤적만으로 아래 5대 EPL 분석 지표를 온더플라이 계산한다.
// 1. 슈팅 · 기대득점(Tracking xG): 슈팅 자동 감지, 슈팅 시속(km/h), 유효슈팅/수비블록/추정득점, 골문 사잇각·수비수 차단 콘 반영 xG, 누적 xG 타임라인
// 2. 패스 퀄리티 · 공격 전개: 패스 성공률(%), 전진 패스(Progressive), 라인 브레이킹 패스(Line-Breaking), 키패스, 기대 위협도(12×8 xT), 파이널 서드 진입, 좌·중·우 공격 채널 비중(%)
// 3. 압박 · 수비 지능: 볼 리커버리(Recoveries), 인터셉트/탈취(Interceptions), 전방 압박 탈취(High Turnovers), 5초 내 재탈취(Counter-Press), 클로징다운 압박, PPDA(압박 강도)
// 4. 공간 지배력 · 전술 구조: 속도 벡터 반영 실시간 피치 컨트롤(Pitch Control 보로노이 격자), 필드 틸트(Field Tilt %), 3구역(수비·중원·공격) 터치 분포
// 5. 스포츠 사이언스 · 피지컬: 5단계 속도 존(걷기·조깅·러닝·고속러닝·스프린트) 거리/비율, 급가속·급감속(Accel/Decel) 횟수, 1분 단위 페이스 및 체력 유지율
import { possession } from './track.js';
import { reviewBreakIndices } from './stats.js';
import { computeTactics } from './tactics.js';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const r1 = v => Math.round(v * 10) / 10;
const r2 = v => Math.round(v * 100) / 100;
const r3 = v => Math.round(v * 1000) / 1000;

// Karun Singh 스타일 12(전진 방향 0→11) × 8(측면 0→7) 기대 위협도(xT) 가치 격자
const XT_LON = [0.004, 0.006, 0.009, 0.013, 0.018, 0.025, 0.035, 0.050, 0.075, 0.115, 0.180, 0.285];
const XT_LAT = [0.74, 0.86, 0.98, 1.12, 1.12, 0.98, 0.86, 0.74];

/** 공격 방향(ownLeft=true면 +x가 상대 골문) 기준 좌표 (x, y)의 기대 위협도(xT, 0.003 ~ 0.32) */
export function xtValueAt(x, y, L, W, ownLeft = true) {
  const ax = ownLeft ? x : L - x;
  const gx = clamp(Math.floor((clamp(ax, 0, L - 1e-6) / Math.max(1, L)) * 12), 0, 11);
  const gy = clamp(Math.floor((clamp(y, 0, W - 1e-6) / Math.max(1, W)) * 8), 0, 7);
  return XT_LON[gx] * XT_LAT[gy];
}

// 점 P가 삼각형 A-B-C(슈팅 콘) 내부 또는 margin(m) 이내에 있는지 판정
function pointInShotCone(px, py, sx, sy, gx, postY1, postY2, margin = 0.42) {
  const minX = Math.min(sx, gx), maxX = Math.max(sx, gx);
  if (px < minX + 0.25 || px > maxX + 0.35) return false;
  const dx = gx - sx;
  if (Math.abs(dx) < 0.4) return false;
  const u = clamp((px - sx) / dx, 0, 1);
  const yLo = sy + (Math.min(postY1, postY2) - sy) * u - margin;
  const yHi = sy + (Math.max(postY1, postY2) - sy) * u + margin;
  return py >= yLo && py <= yHi;
}

/**
 * 슈팅 위치 (sx, sy) 및 상대 선수 위치로부터 트래킹 기반 기대득점(Tracking xG, 0.02 ~ 0.92) 계산.
 * StatsBomb 360 / Second Spectrum 방식: 골문 가시 각도 + 정규화 거리 + GK 커버 여부 + 슈팅 콘 내 수비 블록 인원 + 근접 압박 반영.
 */
export function calcTrackingXg({ sx, sy, goalX, L, W, gkPos, oppOutfieldPositions = [] }) {
  const halfGoal = Math.min(1.55, W * 0.16);
  const p1y = W / 2 - halfGoal, p2y = W / 2 + halfGoal;
  const dist = Math.hypot(goalX - sx, W / 2 - sy);
  // 풋살(35~40m)과 축구 코트 스케일을 모두 일관되게 보정 (6m 페널티 스팟 ≈ 정규화 6.5m)
  const dNorm = dist * (20 / Math.max(12, L * 0.55));

  const a1 = Math.atan2(p1y - sy, goalX - sx);
  const a2 = Math.atan2(p2y - sy, goalX - sx);
  let angle = Math.abs(a2 - a1);
  if (angle > Math.PI) angle = Math.PI * 2 - angle;

  const gkInCone = gkPos
    ? pointInShotCone(gkPos[0], gkPos[1], sx, sy, goalX, p1y, p2y, 0.65) || Math.hypot(gkPos[0] - goalX, gkPos[1] - W / 2) < 1.9 && dist > 3.2
    : false;

  let blockers = 0;
  let minOppDist = Infinity;
  for (const [ox, oy] of oppOutfieldPositions) {
    const od = Math.hypot(ox - sx, oy - sy);
    if (od < minOppDist) minOppDist = od;
    if (pointInShotCone(ox, oy, sx, sy, goalX, p1y, p2y, 0.42)) blockers++;
  }
  const underPressure = minOppDist <= 1.35;

  const logit =
    -0.42 +
    2.32 * angle -
    0.145 * dNorm +
    (gkInCone ? -0.32 : (gkPos ? 0.58 : 0.15)) -
    0.38 * Math.min(3, blockers) +
    (underPressure ? -0.24 : 0);

  return {
    xg: r3(clamp(1 / (1 + Math.exp(-logit)), 0.02, 0.92)),
    dist: r1(dist),
    angleDeg: r1((angle * 180) / Math.PI),
    blockers,
    gkInCone,
    underPressure,
  };
}

/**
 * 선수별 스무딩 속도(m/s)와 가속도(m/s²) 시계열 계산 (교정 경계·가려짐 보호, 15만 칸 안전).
 */
function buildKinematics(R) {
  const P = R.players, N = R.ball.length / 2, dt = R.dt, half = 2;
  const win = Math.max(1, Math.round(0.5 / dt));

  return P.map(p => {
    const vx = new Float32Array(N);
    const vy = new Float32Array(N);
    const speed = new Float32Array(N);
    const accel = new Float32Array(N);
    const blocked = new Uint8Array(N);

    for (let i = 0; i < N; i++) {
      if (p.hidden[i] || p.path[2 * i] == null || Number.isNaN(p.path[2 * i])) blocked[i] = 1;
    }
    for (const j of reviewBreakIndices(p, dt)) {
      for (let i = Math.max(0, j - half - 2); i <= Math.min(N - 1, j + half + 2); i++) blocked[i] = 1;
    }
    if (N < 6) return { vx, vy, speed, accel, blocked };

    const preX = new Float64Array(N + 1), preY = new Float64Array(N + 1);
    for (let i = 0; i < N; i++) {
      preX[i + 1] = preX[i] + (p.path[2 * i] || 0);
      preY[i + 1] = preY[i] + (p.path[2 * i + 1] || 0);
    }
    const sx = new Float32Array(N), sy = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const lo = Math.max(0, i - half), hi = Math.min(N, i + half + 1), cnt = hi - lo;
      sx[i] = (preX[hi] - preX[lo]) / cnt;
      sy[i] = (preY[hi] - preY[lo]) / cnt;
    }

    const rawSp = new Float32Array(N);
    for (let i = 1; i < N; i++) {
      let bad = false;
      for (let k = Math.max(0, i - half - 1); k <= Math.min(N - 1, i + half); k++) {
        if (blocked[k]) { bad = true; break; }
      }
      if (bad) continue;
      const dx = (sx[i] - sx[i - 1]) / dt;
      const dy = (sy[i] - sy[i - 1]) / dt;
      const v = Math.hypot(dx, dy);
      if (v <= 9.2) {
        vx[i] = dx;
        vy[i] = dy;
        rawSp[i] = v;
      }
    }

    let sum = 0;
    for (let i = 0; i < N; i++) {
      sum += rawSp[i];
      if (i >= win) sum -= rawSp[i - win];
      speed[i] = blocked[i] ? 0 : sum / Math.min(i + 1, win);
    }

    const aGap = Math.max(2, Math.round(0.3 / dt));
    for (let i = aGap; i < N; i++) {
      let bad = false;
      for (let k = i - aGap; k <= i; k++) if (blocked[k]) { bad = true; break; }
      if (!bad) {
        const a = (speed[i] - speed[i - aGap]) / (aGap * dt);
        accel[i] = Math.abs(a) <= 8.5 ? a : 0;
      }
    }
    return { vx, vy, speed, accel, blocked };
  });
}

/**
 * 특정 프레임 i에서의 실시간 피치 컨트롤(Second Spectrum 보로노이 + 속도 선행 투영) 격자 계산.
 * 반환값: { gx, gy, grid: Float32Array(gx*gy, 0=팀B 지배 .. 1=팀A 지배), shareA, shareB, teamA, teamB }
 */
export function computePitchControlAt(R, tc, frameIdx, gx = 28, gy = 14) {
  const P = R.players, [L, W] = R.court, N = R.ball.length / 2, dt = R.dt;
  const [teamA, teamB] = tc.teams;
  const grid = new Float32Array(gx * gy).fill(0.5);
  if (teamA == null || teamB == null || N === 0) {
    return { gx, gy, grid, shareA: 50, shareB: 50, teamA: teamA ?? 0, teamB: teamB ?? 1 };
  }
  const i = clamp(frameIdx, 0, N - 1);
  const iPrev = Math.max(0, i - 2);
  const dtSpan = Math.max(dt, (i - iPrev) * dt);

  const unitsA = [], unitsB = [];
  for (const p of P) {
    if (p.team !== teamA && p.team !== teamB) continue;
    if (p.hidden[i]) continue;
    const x = p.path[2 * i], y = p.path[2 * i + 1];
    let vx = (x - p.path[2 * iPrev]) / dtSpan;
    let vy = (y - p.path[2 * iPrev + 1]) / dtSpan;
    const sp = Math.hypot(vx, vy);
    if (sp > 8.5 || p.hidden[iPrev]) { vx = 0; vy = 0; }
    // 반응 시간 0.35초 동안 현재 속도 방향으로 선행 이동한 지점을 제어 중심점으로 사용
    const proj = [clamp(x + vx * 0.35, -0.5, L + 0.5), clamp(y + vy * 0.35, -0.5, W + 0.5)];
    if (p.team === teamA) unitsA.push(proj);
    else unitsB.push(proj);
  }
  if (!unitsA.length || !unitsB.length) {
    return { gx, gy, grid, shareA: 50, shareB: 50, teamA, teamB };
  }

  const vmax = 6.4;
  let sumA = 0;
  for (let row = 0; row < gy; row++) {
    const cy = ((row + 0.5) / gy) * W;
    for (let col = 0; col < gx; col++) {
      const cx = ((col + 0.5) / gx) * L;
      let tA = Infinity, tB = Infinity;
      for (let k = 0; k < unitsA.length; k++) {
        const t = Math.hypot(cx - unitsA[k][0], cy - unitsA[k][1]) / vmax;
        if (t < tA) tA = t;
      }
      for (let k = 0; k < unitsB.length; k++) {
        const t = Math.hypot(cx - unitsB[k][0], cy - unitsB[k][1]) / vmax;
        if (t < tB) tB = t;
      }
      // 로지스틱 도달 시간 차 확률 (tau = 0.38초)
      const probA = 1 / (1 + Math.exp((tA - tB) / 0.38));
      grid[row * gx + col] = probA;
      sumA += probA;
    }
  }
  const shareA = Math.round((sumA / (gx * gy)) * 100);
  return { gx, gy, grid, shareA, shareB: 100 - shareA, teamA, teamB };
}

/**
 * 경기 결과(R) 전체에서 EPL 5대 분석 지표를 일괄 산출한다.
 */
export function computeEplAnalytics(R, existingTactics = null) {
  const P = R.players, [L, W] = R.court, dt = R.dt, N = R.ball.length / 2, T = R.teams;
  const tc = existingTactics || computeTactics(R);
  const kin = buildKinematics(R);

  // 팀별 기본 공격 방향 (ownLeft = true → +x(x=L) 골대 공격, false → -x(x=0) 골대 공격)
  // 두 주요 대결 팀(tc.teams = [A, B])이 같은 골대를 수비하는 것으로 겹치지 않도록 GK 보유/평균 X 위치 우위 팀 기준으로 반대 진영 배정
  const teamMeanX = T.map((_, tid) => {
    const ps = P.filter(p => p.team === tid);
    if (!ps.length || !N) return L / 2;
    let sx = 0, cnt = 0;
    const step = Math.max(1, Math.floor(N / 120));
    for (const p of ps) {
      for (let i = 0; i < N; i += step) {
        if (!p.hidden[i]) { sx += p.path[2 * i]; cnt++; }
      }
    }
    return cnt ? sx / cnt : L / 2;
  });
  const teamOwnLeft = T.map((_, tid) => (tc.ownGoalLeft?.[tid] != null ? tc.ownGoalLeft[tid] : teamMeanX[tid] <= L / 2));
  if (tc.teams.length >= 2) {
    const [tA, tB] = tc.teams;
    if (teamOwnLeft[tA] === teamOwnLeft[tB]) {
      const hasGkA = tc.gk?.[tA] != null, hasGkB = tc.gk?.[tB] != null;
      if (hasGkA && !hasGkB) teamOwnLeft[tB] = !teamOwnLeft[tA];
      else if (hasGkB && !hasGkA) teamOwnLeft[tA] = !teamOwnLeft[tB];
      else {
        const aIsLeft = teamMeanX[tA] <= teamMeanX[tB];
        teamOwnLeft[tA] = aIsLeft;
        teamOwnLeft[tB] = !aIsLeft;
      }
    }
  }

  const ballArr = Float32Array.from(R.ball, v => (typeof v === 'number' ? v : NaN));
  const pz = possession(ballArr, P.map(p => ({ team: p.team, pos: Float32Array.from(p.path, v => (typeof v === 'number' ? v : NaN)) })), dt);

  // 선수별 누적 EPL 카운터 초기화
  const pStats = P.map(p => ({
    playerId: p.id,
    team: p.team,
    shots: 0,
    shotsOnTarget: 0,
    shotsBlocked: 0,
    goalsEst: 0,
    xg: 0,
    maxShotKmh: 0,
    passAttempts: p.passes + p.lost,
    passCompleted: p.passes,
    passAccPct: p.passes + p.lost > 0 ? Math.round((p.passes / (p.passes + p.lost)) * 100) : 0,
    progressivePasses: 0,
    lineBreakingPasses: 0,
    keyPasses: 0,
    xa: 0,
    xtPass: 0,
    xtCarry: 0,
    xtTotal: 0,
    finalThirdEntries: 0,
    boxTouches: 0,
    progressiveCarries: 0,
    interceptions: 0,
    recoveries: 0,
    highTurnovers: 0,
    counterPressWins: 0,
    pressingActions: 0,
    // 5단계 속도 존 거리(m): [walk, jog, run, hsr, sprint]
    zoneMeters: [0, 0, 0, 0, 0],
    zonePct: [0, 0, 0, 0, 0],
    hsrMeters: 0,
    accelerations: 0,
    decelerations: 0,
    thirdTouches: [0, 0, 0], // [수비 1/3, 중원 1/3, 공격 1/3]
  }));

  const teamStats = T.map((tm, tid) => ({
    team: tid,
    name: tm.name,
    color: tm.color,
    ownLeft: teamOwnLeft[tid],
    shots: 0,
    shotsOnTarget: 0,
    goalsEst: 0,
    xg: 0,
    maxShotKmh: 0,
    passes: 0,
    passAttempts: 0,
    passAccPct: 0,
    progressivePasses: 0,
    lineBreakingPasses: 0,
    keyPasses: 0,
    xt: 0,
    finalThirdEntries: 0,
    boxTouches: 0,
    attackChannels: { left: 0, center: 0, right: 0, leftPct: 33, centerPct: 34, rightPct: 33 },
    interceptions: 0,
    recoveries: 0,
    highTurnovers: 0,
    counterPressWins: 0,
    pressingActions: 0,
    ppda: null,
    possessionPct: 50,
    fieldTiltPct: 50,
    pitchControlPct: 50,
    thirdPresencePct: [33, 34, 33],
  }));

  // ==========================================================================
  // 1) 5단계 속도 존 거리(m) · 급가속/급감속(Accel/Decel) · 1분 단위 페이스
  // ==========================================================================
  const numMinutes = Math.max(1, Math.ceil(R.duration / 60));
  const teamMinuteDist = T.map(() => new Float32Array(numMinutes));
  const playerMinuteDist = P.map(() => new Float32Array(numMinutes));
  const minBurstCells = Math.max(2, Math.round(0.3 / dt));

  P.forEach((p, pid) => {
    const k = kin[pid];
    const ps = pStats[pid];
    let totM = 0;
    for (let i = 1; i < N; i++) {
      if (k.blocked[i] || k.blocked[i - 1]) continue;
      const sp = k.speed[i];
      const dm = sp * dt;
      totM += dm;
      const z = sp < 1.5 ? 0 : sp < 3.0 ? 1 : sp < 4.2 ? 2 : sp < 5.4 ? 3 : 4;
      ps.zoneMeters[z] += dm;
      const minIdx = Math.min(numMinutes - 1, Math.floor((i * dt) / 60));
      playerMinuteDist[pid][minIdx] += dm;
      teamMinuteDist[p.team][minIdx] += dm;
    }
    ps.zoneMeters = ps.zoneMeters.map(m => Math.round(m));
    ps.hsrMeters = ps.zoneMeters[3] + ps.zoneMeters[4];
    const denom = Math.max(1, totM);
    ps.zonePct = ps.zoneMeters.map(m => Math.round((m / denom) * 100));

    // 급가속(>= +2.2 m/s²) 및 급감속(<= -2.2 m/s²) 버스트 카운트
    let i = 0;
    while (i < N) {
      if (k.accel[i] >= 2.2) {
        let e = i;
        while (e + 1 < N && k.accel[e + 1] >= 1.6) e++;
        if (e - i + 1 >= minBurstCells) ps.accelerations++;
        i = e + 1;
      } else {
        i++;
      }
    }
    i = 0;
    while (i < N) {
      if (k.accel[i] <= -2.2) {
        let e = i;
        while (e + 1 < N && k.accel[e + 1] <= -1.6) e++;
        if (e - i + 1 >= minBurstCells) ps.decelerations++;
        i = e + 1;
      } else {
        i++;
      }
    }
  });

  // ==========================================================================
  // 2) 소유 구간 기반 터치 구역 · 드리블 전진(xT Carry) · 공격 채널 · 클로징다운 압박
  // ==========================================================================
  const addChannel = (tid, y, ownLeft) => {
    const ch = teamStats[tid].attackChannels;
    // 공격 팀 시점 좌/중/우: +x 공격 시 y<W/3이 좌측, -x 공격 시 y>2W/3이 좌측
    const relY = ownLeft ? y / W : 1 - y / W;
    if (relY < 0.333) ch.left++;
    else if (relY > 0.667) ch.right++;
    else ch.center++;
  };

  const pressCooldown = new Float32Array(P.length).fill(-10);

  for (const seg of pz.segments) {
    const pid = seg.p, p = P[pid];
    if (!p) continue;
    const tid = p.team, ownLeft = teamOwnLeft[tid];
    const s = clamp(seg.s, 0, N - 1), e = clamp(seg.e - 1, s, N - 1);
    const sx = p.path[2 * s], sy = p.path[2 * s + 1];
    const ex = p.path[2 * e], ey = p.path[2 * e + 1];

    // 3구역 터치 분류
    const attProgS = ownLeft ? sx / L : (L - sx) / L;
    const attProgE = ownLeft ? ex / L : (L - ex) / L;
    const zIdx = attProgE < 0.333 ? 0 : attProgE < 0.667 ? 1 : 2;
    pStats[pid].thirdTouches[zIdx]++;

    // 상대 페널티 아크/박스(골문 반경 6.5m) 내 터치
    const goalX = ownLeft ? L : 0;
    if (Math.hypot(ex - goalX, ey - W / 2) <= Math.min(6.8, L * 0.22) || Math.hypot(sx - goalX, sy - W / 2) <= Math.min(6.8, L * 0.22)) {
      pStats[pid].boxTouches++;
      teamStats[tid].boxTouches++;
    }

    // 드리블 파이널 서드 진입 & 전진 드리블 & 드리블 기대 위협도(xT)
    let hasBreak = false;
    for (const b of reviewBreakIndices(p, dt)) if (b > s && b <= e) hasBreak = true;
    if (!hasBreak) {
      if (attProgS < 0.667 && attProgE >= 0.667) {
        pStats[pid].finalThirdEntries++;
        teamStats[tid].finalThirdEntries++;
      }
      if (attProgE >= 0.667) addChannel(tid, ey, ownLeft);

      const dStart = Math.hypot(goalX - sx, W / 2 - sy);
      const dEnd = Math.hypot(goalX - ex, W / 2 - ey);
      if (dStart - dEnd >= Math.max(2.8, 0.16 * dStart)) {
        pStats[pid].progressiveCarries++;
      }
      const dXt = Math.max(0, xtValueAt(ex, ey, L, W, ownLeft) - xtValueAt(sx, sy, L, W, ownLeft));
      pStats[pid].xtCarry += dXt;
    }

    // 상대 수비수들의 클로징다운 압박(Pressing Actions): 소유자에게 3.2m/s 이상으로 달려들어 2.1m 이내 접근
    for (const opp of P) {
      if (opp.team === tid) continue;
      if (s * dt - pressCooldown[opp.id] < 2.2) continue;
      for (let f = s; f <= e; f++) {
        if (opp.hidden[f]) continue;
        const dist = Math.hypot(opp.path[2 * f] - p.path[2 * f], opp.path[2 * f + 1] - p.path[2 * f + 1]);
        if (dist <= 2.1 && kin[opp.id].speed[f] >= 3.1) {
          // 실제로 거리를 좁히며 달려들었는지 확인
          const f0 = Math.max(0, f - 3);
          const prevDist = Math.hypot(opp.path[2 * f0] - p.path[2 * f0], opp.path[2 * f0 + 1] - p.path[2 * f0 + 1]);
          if (prevDist >= dist + 0.45) {
            pStats[opp.id].pressingActions++;
            teamStats[opp.team].pressingActions++;
            pressCooldown[opp.id] = f * dt;
            break;
          }
        }
      }
    }
  }

  // ==========================================================================
  // 3) 패스 퀄리티: 전진 패스 · 라인 브레이킹 패스 · 파이널 서드 진입 · 패스 xT
  // ==========================================================================
  const enrichedPasses = [];
  for (const ps of R.passes || []) {
    const pa = P[ps.from], pb = P[ps.to];
    if (!pa || !pb || pa.team !== pb.team) continue;
    const tid = pa.team, ownLeft = teamOwnLeft[tid], attDir = ownLeft ? 1 : -1;
    const goalX = ownLeft ? L : 0;
    const i0 = clamp(Math.round(ps.t / dt), 0, N - 1);
    // 패스 도달 시각 추정 (다음 0.2~1.2초 내 받는 선수가 공과 가장 가까운 시점)
    let i1 = Math.min(N - 1, i0 + 4);
    let bestD = Infinity;
    for (let k = i0 + 1; k <= Math.min(N - 1, i0 + Math.round(1.6 / dt)); k++) {
      if (!Number.isNaN(ballArr[2 * k])) {
        const d = Math.hypot(pb.path[2 * k] - ballArr[2 * k], pb.path[2 * k + 1] - ballArr[2 * k + 1]);
        if (d < bestD) { bestD = d; i1 = k; }
        if (d <= 0.95) break;
      }
    }

    const x0 = pa.path[2 * i0], y0 = pa.path[2 * i0 + 1];
    const x1 = pb.path[2 * i1], y1 = pb.path[2 * i1 + 1];
    const forwardDx = (x1 - x0) * attDir;
    const d0 = Math.hypot(goalX - x0, W / 2 - y0);
    const d1 = Math.hypot(goalX - x1, W / 2 - y1);

    const isProgressive = forwardDx >= 2.2 && (d0 - d1 >= Math.max(3.0, 0.18 * d0));

    // 라인 브레이킹 패스 판정: 전진 패스(>= 2.0m)이면서
    // (a) 두 상대 수비수 사이 간격(폭 <= 7.5m)을 관통했거나, (b) 상대 필드 수비수의 수비선 뒤로 통과(측면 반경 4.5m 이내)
    let isLineBreaking = false;
    if (forwardDx >= 2.0) {
      const oppField = P.filter(q => q.team !== tid && tc.gk[q.team] !== q.id && !q.hidden[i0]);
      const betweenOpps = [];
      for (const q of oppField) {
        const qx = q.path[2 * i0], qy = q.path[2 * i0 + 1];
        const relX = (qx - x0) * attDir;
        if (relX >= -0.3 && relX <= forwardDx + 0.4) {
          const u = clamp(relX / Math.max(0.5, forwardDx), 0, 1);
          const lineY = y0 + (y1 - y0) * u;
          const latDiff = qy - lineY;
          betweenOpps.push(latDiff);
          if (Math.abs(latDiff) <= 3.8 && relX >= 0.4) {
            isLineBreaking = true;
          }
        }
      }
      // 패스 선 좌우 양쪽에 모두 상대 수비수가 존재(= 수비 두 명 사이 패스 길 관통)
      const leftOpp = betweenOpps.filter(d => d < 0 && d >= -4.8);
      const rightOpp = betweenOpps.filter(d => d > 0 && d <= 4.8);
      if (leftOpp.length && rightOpp.length) isLineBreaking = true;
    }

    const prog0 = ownLeft ? x0 / L : (L - x0) / L;
    const prog1 = ownLeft ? x1 / L : (L - x1) / L;
    const enteredFinalThird = prog0 < 0.667 && prog1 >= 0.667;
    if (enteredFinalThird) {
      pStats[pa.id].finalThirdEntries++;
      teamStats[tid].finalThirdEntries++;
    }
    if (prog1 >= 0.667) addChannel(tid, y1, ownLeft);

    const dXt = Math.max(0, xtValueAt(x1, y1, L, W, ownLeft) - xtValueAt(x0, y0, L, W, ownLeft));
    pStats[pa.id].xtPass += dXt;
    if (isProgressive) {
      pStats[pa.id].progressivePasses++;
      teamStats[tid].progressivePasses++;
    }
    if (isLineBreaking) {
      pStats[pa.id].lineBreakingPasses++;
      teamStats[tid].lineBreakingPasses++;
    }

    enrichedPasses.push({
      ...ps,
      team: tid,
      fromPos: [r2(x0), r2(y0)],
      toPos: [r2(x1), r2(y1)],
      receiveT: r1(i1 * dt),
      isProgressive,
      isLineBreaking,
      enteredFinalThird,
      xt: r3(dXt),
    });
  }

  // ==========================================================================
  // 4) 수비 · 압박: 인터셉트 · 볼 리커버리 · 하이 턴오버 · 게겐프레싱 · PPDA
  // ==========================================================================
  // 팀별 최근 공 상실 시각 추적 (5초 내 재탈취 = 게겐프레싱 성공 판정용)
  const lastTeamLossT = new Float32Array(T.length).fill(-99);

  for (const tv of R.turnovers || []) {
    const loser = P[tv.from], winner = P[tv.to];
    if (!loser || !winner || loser.team === winner.team) continue;
    const winTid = winner.team, lossTid = loser.team;
    const idx = clamp(Math.round(tv.t / dt), 0, N - 1);
    const wx = winner.path[2 * idx], wy = winner.path[2 * idx + 1];

    pStats[winner.id].interceptions++;
    pStats[winner.id].recoveries++;
    teamStats[winTid].interceptions++;
    teamStats[winTid].recoveries++;

    // 전방 압박 탈취(High Turnover): 상대 골문으로부터 코트 길이 40% 이내에서 공 탈취
    const ownLeft = teamOwnLeft[winTid];
    const oppGoalX = ownLeft ? L : 0;
    if (Math.abs(oppGoalX - wx) <= L * 0.40) {
      pStats[winner.id].highTurnovers++;
      teamStats[winTid].highTurnovers++;
    }

    // 5초 내 재탈취(Counter-Pressing)
    if (tv.t - lastTeamLossT[winTid] <= 5.0) {
      pStats[winner.id].counterPressWins++;
      teamStats[winTid].counterPressWins++;
    }
    lastTeamLossT[lossTid] = tv.t;
  }

  // 루즈볼 리커버리 (4초 초과 공백 후 상대 팀으로부터 공격권 회수)
  for (let k = 1; k < pz.segments.length; k++) {
    const prev = pz.segments[k - 1], cur = pz.segments[k];
    const pPrev = P[prev.p], pCur = P[cur.p];
    if (pPrev && pCur && pPrev.team !== pCur.team && (cur.s - prev.e) * dt > 4.0) {
      pStats[pCur.id].recoveries++;
      teamStats[pCur.team].recoveries++;
    }
  }

  // PPDA 계산: (상대 진영 60% 구역에서 허용한 상대 성공 패스 수) / (같은 구역에서 우리 팀의 탈취 + 압박 액션 수)
  for (let tid = 0; tid < T.length; tid++) {
    const ownLeft = teamOwnLeft[tid];
    // 우리가 전방 압박하는 구역 = 우리 골문에서 40% 이상 떨어진 구역
    const inPressZone = x => (ownLeft ? x >= L * 0.40 : x <= L * 0.60);

    let oppPassesInZone = 0;
    for (const ep of enrichedPasses) {
      if (ep.team !== tid && inPressZone(ep.fromPos[0])) oppPassesInZone++;
    }

    let defActsInZone = 0;
    for (const tv of R.turnovers || []) {
      const w = P[tv.to];
      if (w && w.team === tid) {
        const idx = clamp(Math.round(tv.t / dt), 0, N - 1);
        if (inPressZone(w.path[2 * idx])) defActsInZone++;
      }
    }
    // 압박 액션 중 전방 구역 비중 가산
    defActsInZone += Math.round(teamStats[tid].pressingActions * 0.65);

    if (oppPassesInZone > 0 || defActsInZone > 0) {
      teamStats[tid].ppda = r1(oppPassesInZone / Math.max(1, defActsInZone));
    }
  }

  // ==========================================================================
  // 5) 슈팅 감지 · 슈팅 시속(km/h) · 유효슈팅 · 트래킹 xG · 키패스 연동
  // ==========================================================================
  const shots = [];
  const halfGoal = Math.min(1.55, W * 0.16);
  let lastShotT = -10;

  // 각 소유 구간 종료 시점 + 원터치 논스톱 타격 시점을 후보로 모은 뒤,
  // 1.5초 클러스터 안에서 직후 0.2초 볼 이탈 속도가 가장 폭발적인 실제 임팩트 프레임을 선정
  const rawStrikes = [];
  for (const seg of pz.segments) {
    const endI = clamp(seg.e - 1, 0, N - 3);
    rawStrikes.push({ pid: seg.p, idx: endI });
  }
  for (let i = 1; i < N - 3; i++) {
    if (Number.isNaN(ballArr[2 * i]) || Number.isNaN(ballArr[2 * (i + 2)])) continue;
    const bSpd = Math.hypot(ballArr[2 * (i + 2)] - ballArr[2 * i], ballArr[2 * (i + 2) + 1] - ballArr[2 * i + 1]) / (2 * dt);
    if (bSpd >= 8.5) {
      let nearPid = -1, nearD = 1.2;
      for (const p of P) {
        if (p.hidden[i]) continue;
        const d = Math.hypot(p.path[2 * i] - ballArr[2 * i], p.path[2 * i + 1] - ballArr[2 * i + 1]);
        if (d < nearD) { nearD = d; nearPid = p.id; }
      }
      if (nearPid >= 0) rawStrikes.push({ pid: nearPid, idx: i });
    }
  }
  rawStrikes.sort((a, b) => a.idx - b.idx);

  // 연속된 프레임마다 공이 끊기지 않고 물리적 한계(0.1초당 3.3m = 118.8km/h) 안에서 실제로 날아갔는지 검사
  const stepBallSpeed = k => {
    if (k < 0 || k + 1 >= N || Number.isNaN(ballArr[2 * k]) || Number.isNaN(ballArr[2 * (k + 1)])) return -1;
    const d = Math.hypot(ballArr[2 * (k + 1)] - ballArr[2 * k], ballArr[2 * (k + 1) + 1] - ballArr[2 * k + 1]);
    const sp = d / dt;
    return sp <= 33.5 ? sp : -1;
  };

  const launchSpeedAt = idx => {
    const s0 = stepBallSpeed(idx), s1 = stepBallSpeed(idx + 1);
    if (s0 < 0 || s1 < 0) return 0;
    return (s0 + s1) * 0.5;
  };

  const candidateStrikes = [];
  for (const c of rawStrikes) {
    const sp = launchSpeedAt(c.idx);
    const prev = candidateStrikes[candidateStrikes.length - 1];
    if (prev && (c.idx - prev.idx) * dt <= 1.5) {
      if (sp >= prev.sp) { prev.pid = c.pid; prev.idx = c.idx; prev.sp = sp; }
    } else {
      candidateStrikes.push({ pid: c.pid, idx: c.idx, sp });
    }
  }

  for (const cand of candidateStrikes) {
    const i0 = cand.idx;
    const t0 = r1(i0 * dt);
    if (t0 - lastShotT < 2.0) continue;

    const shooter = P[cand.pid];
    if (!shooter || shooter.hidden[i0]) continue;
    const tid = shooter.team;
    // 중립/3번째 팀(1인 조커 등)은 타격 위치가 오른쪽 반코트면 오른쪽 골대, 왼쪽 반코트면 왼쪽 골대 공격도 허용
    const isMainTeam = tc.teams.includes(tid);
    const rawSx = !Number.isNaN(ballArr[2 * i0]) ? ballArr[2 * i0] : shooter.path[2 * i0];
    const ownLeft = isMainTeam ? teamOwnLeft[tid] : (rawSx >= L * 0.5);
    const attDir = ownLeft ? 1 : -1;
    const goalX = ownLeft ? L : 0;

    const sx = rawSx;
    const sy = !Number.isNaN(ballArr[2 * i0 + 1]) ? ballArr[2 * i0 + 1] : shooter.path[2 * i0 + 1];

    // 공격 진영(상대 골문까지 코트 길이의 56% 이내)에서 이뤄진 타격만 슈팅 후보로 평가
    const distToGoal = Math.hypot(goalX - sx, W / 2 - sy);
    if (distToGoal > L * 0.56 || distToGoal < 0.4) continue;

    // 향후 최대 0.7초 동안 끊김·순간이동 없는 연속 볼 비행 궤적 추적
    let bestSpd = 0;
    let endIdx = i0;
    let endX = sx, endY = sy;
    let validSteps = 0;
    for (let step = 1; step <= Math.min(7, N - 1 - i0); step++) {
      const spStep = stepBallSpeed(i0 + step - 1);
      if (spStep < 0) break; // 공 추적 끊김 또는 비물리적 재획득 점프 시 비행 종료
      validSteps = step;
      const k = i0 + step;
      endIdx = k;
      endX = ballArr[2 * k];
      endY = ballArr[2 * k + 1];
      if (step >= 2) {
        const win2 = (stepBallSpeed(k - 2) + spStep) * 0.5;
        if (win2 > bestSpd) bestSpd = win2;
      }
      if (Math.abs(goalX - endX) <= 0.8) break;
    }
    if (validSteps < 2) continue;

    const forwardMove = (endX - sx) * attDir;
    // 최소 슈팅 비행 속도(7.4 m/s ≈ 26.6 km/h) 및 골문 방향 전진 확인
    if (bestSpd < 7.4 || forwardMove < 1.5) continue;

    // 골라인(x = goalX) 연장선 투영 Y좌표
    const dx = endX - sx;
    if (Math.abs(dx) < 0.5 || dx * attDir <= 0) continue;
    const tRay = (goalX - sx) / dx;
    if (tRay < 0) continue;
    const projY = sy + (endY - sy) * tRay;
    const goalOffset = Math.abs(projY - W / 2);

    // 골문 중심에서 너무 크게 벗어난 방향(> halfGoal + 2.6m)이면 크로스 또는 측면 패스로 제외
    if (goalOffset > halfGoal + 2.6) continue;

    // 동료에게 정상 연결된 일반 패스(골문 앞 3.2m 바깥에서 동료가 받은 패스)는 슈팅에서 제외
    const isRoutinePass = enrichedPasses.some(ep =>
      ep.from === shooter.id &&
      Math.abs(ep.t - t0) <= 0.45 &&
      Math.hypot(goalX - ep.toPos[0], W / 2 - ep.toPos[1]) > 3.2
    );
    if (isRoutinePass) continue;

    // 상대 GK 및 필드 수비수 위치 추출 → 트래킹 xG 계산
    const oppGkId = P.find(q => q.team !== tid && tc.gk[q.team] === q.id)?.id ?? null;
    const gkPos = oppGkId != null && !P[oppGkId].hidden[i0]
      ? [P[oppGkId].path[2 * i0], P[oppGkId].path[2 * i0 + 1]]
      : null;
    const oppOutfieldPositions = P
      .filter(q => q.team !== tid && q.id !== oppGkId && !q.hidden[i0])
      .map(q => [q.path[2 * i0], q.path[2 * i0 + 1]]);

    const xgInfo = calcTrackingXg({ sx, sy, goalX, L, W, gkPos, oppOutfieldPositions });

    // 슈팅 결과 판정: 수비 블록 vs 유효슈팅(On Target) vs 빗나감(Off Target)
    const onFrameRay = goalOffset <= halfGoal + 0.28;
    const endDistGoalX = Math.abs(goalX - endX);

    // 골문에서 2.0m 이상 떨어진 위치에서 상대 필드 수비수가 가로막았는지 확인
    let blockedBy = null;
    if (endDistGoalX > 2.0) {
      for (const q of P) {
        if (q.team === tid || q.id === oppGkId || q.hidden[endIdx]) continue;
        if (Math.hypot(q.path[2 * endIdx] - endX, q.path[2 * endIdx + 1] - endY) <= 1.25) {
          blockedBy = q.id;
          break;
        }
      }
    }

    const onTarget = onFrameRay && blockedBy == null;
    // 추정 득점: 유효슈팅이 골문 1.2m 안까지 진입했고, 이후 4~14초 사이에 공이나 선수들이 센터 서클 부근으로 리셋되는 패턴
    let isGoalEst = false;
    if (onTarget && endDistGoalX <= 1.3 && Math.abs(endY - W / 2) <= halfGoal + 0.35) {
      const checkStart = Math.min(N - 1, endIdx + Math.round(3.0 / dt));
      const checkEnd = Math.min(N - 1, endIdx + Math.round(13.0 / dt));
      for (let k = checkStart; k <= checkEnd; k += 3) {
        if (!Number.isNaN(ballArr[2 * k]) && Math.hypot(ballArr[2 * k] - L / 2, ballArr[2 * k + 1] - W / 2) <= 3.2) {
          isGoalEst = true;
          break;
        }
      }
    }

    // 직전 4초 이내에 이 슈터에게 연결된 동료 패스가 있다면 키패스(Key Pass) 및 기대 어시스트(xA) 부여!
    let assistPass = null;
    for (let k = enrichedPasses.length - 1; k >= 0; k--) {
      const ep = enrichedPasses[k];
      if (ep.to === shooter.id && ep.t <= t0 && t0 - ep.t <= 4.2) {
        assistPass = ep;
        break;
      }
    }
    if (assistPass) {
      assistPass.isKeyPass = true;
      pStats[assistPass.from].keyPasses++;
      pStats[assistPass.from].xa += xgInfo.xg;
      teamStats[tid].keyPasses++;
    }

    const kmh = r1(clamp(bestSpd * 3.6, 25, 118));
    const outcome = isGoalEst ? 'GOAL_EST' : onTarget ? 'ON_TARGET' : blockedBy != null ? 'BLOCKED' : 'OFF_TARGET';
    const outcomeKo = isGoalEst ? '득점 추정' : onTarget ? '유효슈팅' : blockedBy != null ? '수비 블록' : '골문 벗어남';

    const shotEv = {
      id: shots.length,
      t: t0,
      endT: r1(endIdx * dt),
      playerId: shooter.id,
      team: tid,
      from: [r2(sx), r2(sy)],
      to: [r2(clamp(goalX, 0, L)), r2(clamp(projY, -1.5, W + 1.5))],
      ballEnd: [r2(endX), r2(endY)],
      goalX,
      kmh,
      xg: xgInfo.xg,
      dist: xgInfo.dist,
      angleDeg: xgInfo.angleDeg,
      blockers: xgInfo.blockers,
      onTarget,
      blocked: blockedBy != null,
      isGoalEst,
      outcome,
      outcomeKo,
      keyPassFrom: assistPass ? assistPass.from : null,
    };
    shots.push(shotEv);
    lastShotT = t0;

    // 선수·팀 집계 반영
    const ps = pStats[shooter.id];
    const ts = teamStats[tid];
    ps.shots++;
    ts.shots++;
    ps.xg = r2(ps.xg + xgInfo.xg);
    ts.xg = r2(ts.xg + xgInfo.xg);
    if (kmh > ps.maxShotKmh) ps.maxShotKmh = kmh;
    if (kmh > ts.maxShotKmh) ts.maxShotKmh = kmh;
    if (onTarget) { ps.shotsOnTarget++; ts.shotsOnTarget++; }
    if (blockedBy != null) ps.shotsBlocked++;
    if (isGoalEst) { ps.goalsEst++; ts.goalsEst++; }
  }

  // ==========================================================================
  // 6) 팀 점유율 · 필드 틸트 · 경기 평균 피치 컨트롤 · 누적 xG 타임라인 마감
  // ==========================================================================
  for (const ps of pStats) {
    ps.xtPass = r3(ps.xtPass);
    ps.xtCarry = r3(ps.xtCarry);
    ps.xtTotal = r3(ps.xtPass + ps.xtCarry);
    ps.xa = r2(ps.xa);
  }

  const [teamA, teamB] = tc.teams;
  let possA = 0, possB = 0;
  for (let i = 0; i < N; i++) {
    if (tc.ownerTeam[i] === teamA) possA++;
    else if (tc.ownerTeam[i] === teamB) possB++;
  }
  if (teamA != null && teamB != null && possA + possB > 0) {
    teamStats[teamA].possessionPct = Math.round((possA / (possA + possB)) * 100);
    teamStats[teamB].possessionPct = 100 - teamStats[teamA].possessionPct;
  }

  // 필드 틸트(Field Tilt): 두 주요 팀의 공격 1/3(파이널 서드) 터치 점유 비율
  const ftA = teamA != null ? P.filter(p => p.team === teamA).reduce((s, p) => s + pStats[p.id].thirdTouches[2], 0) : 0;
  const ftB = teamB != null ? P.filter(p => p.team === teamB).reduce((s, p) => s + pStats[p.id].thirdTouches[2], 0) : 0;
  if (teamA != null && teamB != null && ftA + ftB > 0) {
    teamStats[teamA].fieldTiltPct = Math.round((ftA / (ftA + ftB)) * 100);
    teamStats[teamB].fieldTiltPct = 100 - teamStats[teamA].fieldTiltPct;
  }

  // 경기 평균 피치 컨트롤 공간 지배율 (최대 40개 균등 샘플 프레임 평균)
  if (teamA != null && teamB != null && N > 0) {
    const sampleStep = Math.max(1, Math.floor(N / 40));
    let sumShareA = 0, cntShare = 0;
    for (let i = 0; i < N; i += sampleStep) {
      const pc = computePitchControlAt(R, tc, i, 20, 10);
      sumShareA += pc.shareA;
      cntShare++;
    }
    if (cntShare > 0) {
      teamStats[teamA].pitchControlPct = Math.round(sumShareA / cntShare);
      teamStats[teamB].pitchControlPct = 100 - teamStats[teamA].pitchControlPct;
    }
  }

  // 팀별 패스·채널·3구역 비율 정리
  for (let tid = 0; tid < T.length; tid++) {
    const ts = teamStats[tid];
    const teamPlayers = P.filter(p => p.team === tid);
    ts.passes = teamPlayers.reduce((s, p) => s + p.passes, 0);
    ts.passAttempts = teamPlayers.reduce((s, p) => s + p.passes + p.lost, 0);
    ts.passAccPct = ts.passAttempts > 0 ? Math.round((ts.passes / ts.passAttempts) * 100) : 0;
    ts.xt = r2(teamPlayers.reduce((s, p) => s + pStats[p.id].xtTotal, 0));

    const ch = ts.attackChannels;
    const chTot = ch.left + ch.center + ch.right;
    if (chTot > 0) {
      ch.leftPct = Math.round((ch.left / chTot) * 100);
      ch.rightPct = Math.round((ch.right / chTot) * 100);
      ch.centerPct = Math.max(0, 100 - ch.leftPct - ch.rightPct);
    }

    const z0 = teamPlayers.reduce((s, p) => s + pStats[p.id].thirdTouches[0], 0);
    const z1 = teamPlayers.reduce((s, p) => s + pStats[p.id].thirdTouches[1], 0);
    const z2 = teamPlayers.reduce((s, p) => s + pStats[p.id].thirdTouches[2], 0);
    const zTot = z0 + z1 + z2;
    if (zTot > 0) {
      const p0 = Math.round((z0 / zTot) * 100);
      const p2 = Math.round((z2 / zTot) * 100);
      ts.thirdPresencePct = [p0, Math.max(0, 100 - p0 - p2), p2];
    }
  }

  // 누적 xG 계단형 타임라인 (EPL 경기 후 xG Race Chart 렌더링용)
  const xgTimeline = T.map((_, tid) => {
    const pts = [{ t: 0, xg: 0 }];
    let acc = 0;
    for (const sh of shots) {
      if (sh.team === tid) {
        pts.push({ t: sh.t, xg: r2(acc) });
        acc += sh.xg;
        pts.push({ t: sh.t, xg: r2(acc), shot: sh });
      }
    }
    pts.push({ t: r1(R.duration), xg: r2(acc) });
    return pts;
  });

  // 자동 전술 브리핑 인사이트 3줄 요약 (수업 시작 전 강사 코칭 멘트용)
  const coachingNotes = buildCoachingInsights(R, tc, teamStats, pStats, shots, teamMinuteDist);

  return {
    shots,
    passes: enrichedPasses,
    players: pStats,
    teams: teamStats,
    xgTimeline,
    minuteLoad: {
      minutes: numMinutes,
      teams: teamMinuteDist,
      players: playerMinuteDist,
    },
    coachingNotes,
  };
}

function buildCoachingInsights(R, tc, teamStats, pStats, shots, teamMinuteDist) {
  const notes = [];
  const [A, B] = tc.teams;
  const P = R.players;

  if (A != null && B != null) {
    const ta = teamStats[A], tb = teamStats[B];
    // 1) 기대득점(xG) & 공간 지배율 요약
    if (ta.shots + tb.shots > 0) {
      const lead = ta.xg >= tb.xg ? ta : tb;
      const trail = ta.xg >= tb.xg ? tb : ta;
      notes.push(
        `${lead.name} 팀이 기대득점 ${lead.xg.toFixed(2)} xG(슈팅 ${lead.shots}회 · 유효 ${lead.shotsOnTarget}회)와 공간 지배율 ${lead.pitchControlPct}%를 기록했습니다 (${trail.name} ${trail.xg.toFixed(2)} xG).`
      );
    } else if (shots.length > 0) {
      const topTeam = [...teamStats].sort((a, b) => b.xg - a.xg)[0];
      notes.push(
        `${topTeam.name} 소속 선수가 기대득점 ${topTeam.xg.toFixed(2)} xG(슈팅 ${topTeam.shots}회 · 최고 ${topTeam.maxShotKmh}km/h)를 기록했으며, 팀 공간 지배율은 ${ta.name} ${ta.pitchControlPct}% : ${tb.pitchControlPct}% ${tb.name}입니다.`
      );
    } else {
      const dom = ta.pitchControlPct >= tb.pitchControlPct ? ta : tb;
      notes.push(
        `${dom.name} 팀이 실시간 공간 지배율 ${dom.pitchControlPct}% · 공격 진영 필드 틸트 ${dom.fieldTiltPct}%로 코트 주도권을 잡았습니다.`
      );
    }

    // 2) 패스 전개 & 공격 채널 비대칭성
    const activePassTeam = (ta.lineBreakingPasses + ta.progressivePasses) >= (tb.lineBreakingPasses + tb.progressivePasses) ? ta : tb;
    const ch = activePassTeam.attackChannels;
    const mainLane = ch.leftPct >= ch.rightPct && ch.leftPct >= ch.centerPct
      ? `좌측 채널(${ch.leftPct}%)`
      : ch.rightPct >= ch.centerPct
        ? `우측 채널(${ch.rightPct}%)`
        : `중앙 채널(${ch.centerPct}%)`;
    notes.push(
      `${activePassTeam.name} 팀은 라인 브레이킹 패스 ${activePassTeam.lineBreakingPasses}회 · 패스 성공률 ${activePassTeam.passAccPct}%를 기록했으며, 주로 ${mainLane}을 통해 공격 진영에 진입했습니다.`
    );
  }

  // 3) 압박·수비 MVP 또는 후반 체력 페이스 변화
  const topDef = [...pStats].sort((a, b) => (b.interceptions * 2 + b.recoveries + b.pressingActions) - (a.interceptions * 2 + a.recoveries + a.pressingActions))[0];
  if (topDef && (topDef.interceptions + topDef.recoveries + topDef.pressingActions) > 0) {
    const who = P[topDef.playerId]?.label || '수비 리더';
    notes.push(
      `수비·압박 최다 기여는 ${who} 선수로 볼 리커버리 ${topDef.recoveries}회(인터셉트 ${topDef.interceptions}회 · 압박 질주 ${topDef.pressingActions}회)를 기록했습니다.`
    );
  } else if (A != null && teamMinuteDist[A].length >= 3) {
    const arr = teamMinuteDist[A];
    const first = arr[0], last = arr[arr.length - 1];
    if (first > 10) {
      const diffPct = Math.round(((last - first) / first) * 100);
      notes.push(`경기 초반 대비 막판 팀 활동 페이스가 ${diffPct >= 0 ? '+' + diffPct : diffPct}% 변화했습니다.`);
    }
  }

  return notes;
}

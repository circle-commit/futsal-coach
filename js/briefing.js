// 선수 브리핑 엔진 (순수 계산, 화면 없음):
// - 실시간 선수별 프레임 속도(km/h, 교정 경계·가려짐 제외)
// - 수업 시작 전 5분 브리핑용 자동 하이라이트 타임스탬프 (최고 스프린트·연속 패스 빌드업·장거리 볼 운반)
// - 중·고등학생 눈높이의 프로 선수 매치 프로필 (풋살 포지션·플레이 스타일 아키타입·5대 퍼포먼스 지수·패스 케미·개인 신기록 PB)
import { possession } from './track.js';
import { reviewBreakIndices } from './stats.js';
import { computeTactics, convexHull, polyArea } from './tactics.js';
import { computeEplAnalytics } from './epl-analytics.js';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const r1 = v => Math.round(v * 10) / 10;

/** 선수별 매 프레임 속도(m/s, 길이 N). 0.5초 중심 이동평균 위치에서 재고, 가려짐·교정 경계·9m/s 초과 튐은 0으로 둔다.
 * 긴 영상(수십만 칸)에서도 인자 수 한계(RangeError)가 나지 않도록 스프레드를 쓰지 않는다. */
export function computeFrameSpeeds(R) {
  const P = R.players, N = R.ball.length / 2, dt = R.dt, half = 2;
  return P.map(p => {
    const out = new Float32Array(N);
    if (N < 6) return out;
    const preX = new Float64Array(N + 1), preY = new Float64Array(N + 1);
    for (let i = 0; i < N; i++) {
      preX[i + 1] = preX[i] + p.path[2 * i];
      preY[i + 1] = preY[i] + p.path[2 * i + 1];
    }
    const sx = new Float32Array(N), sy = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const lo = Math.max(0, i - half), hi = Math.min(N, i + half + 1), cnt = hi - lo;
      sx[i] = (preX[hi] - preX[lo]) / cnt;
      sy[i] = (preY[hi] - preY[lo]) / cnt;
    }
    const cut = new Uint8Array(N);
    for (const j of reviewBreakIndices(p, dt)) {
      for (let i = Math.max(0, j - half - 1); i <= Math.min(N - 1, j + half + 1); i++) cut[i] = 1;
    }
    const raw = new Float32Array(N);
    for (let i = 1; i < N; i++) {
      let hidNear = cut[i] === 1;
      for (let k = Math.max(0, i - half - 1); !hidNear && k <= Math.min(N - 1, i + half); k++) {
        if (p.hidden[k]) hidNear = true;
      }
      if (hidNear) continue;
      const v = Math.hypot(sx[i] - sx[i - 1], sy[i] - sy[i - 1]) / dt;
      raw[i] = v <= 9 ? v : 0;
    }
    // 0.5초 이동평균으로 화면 게이지 떨림 완화
    let sum = 0;
    const win = Math.max(1, Math.round(0.5 / dt));
    for (let i = 0; i < N; i++) {
      sum += raw[i];
      if (i >= win) sum -= raw[i - win];
      out[i] = sum / Math.min(i + 1, win);
    }
    return out;
  });
}

// 선수별 스프린트 구간 추출: 속도 > sprintMs(기본 4.0m/s = 14.4km/h)가 최소 0.4초 이상 이어진 알짜 질주만
function extractSprintEvents(R, speeds, sprintMs = 4.0) {
  const dt = R.dt, N = R.ball.length / 2, minCells = Math.max(3, Math.round(0.4 / dt));
  const perPlayer = R.players.map(() => []);
  const all = [];
  R.players.forEach((p, pid) => {
    const sp = speeds[pid];
    let i = 0;
    while (i < N) {
      if (sp[i] <= sprintMs) { i++; continue; }
      let e = i, peakI = i, peakV = sp[i];
      while (e + 1 < N && sp[e + 1] > sprintMs * 0.88) {
        e++;
        if (sp[e] > peakV) { peakV = sp[e]; peakI = e; }
      }
      if (e - i + 1 >= minCells) {
        const dist = Math.hypot(p.path[2 * e] - p.path[2 * i], p.path[2 * e + 1] - p.path[2 * i + 1]);
        const ev = {
          kind: 'sprint',
          playerId: pid,
          team: p.team,
          start: r1(i * dt),
          end: r1(e * dt),
          peakT: r1(peakI * dt),
          seekT: r1(Math.max(0, peakI * dt - 2.0)),
          kmh: r1(peakV * 3.6),
          meters: r1(dist),
          score: peakV * 3.6 + Math.min(6, dist * 0.4),
        };
        perPlayer[pid].push(ev);
        all.push(ev);
      }
      i = e + 1;
    }
    perPlayer[pid].sort((a, b) => b.kmh - a.kmh || b.meters - a.meters);
  });
  // 전체 TOP 스프린트는 한 선수가 독식하지 않도록 선수당 최고 1개씩 먼저 고른 뒤 보충
  all.sort((a, b) => b.score - a.score || a.peakT - b.peakT);
  const top = [], usedP = new Set();
  for (const ev of all) {
    if (!usedP.has(ev.playerId)) { top.push(ev); usedP.add(ev.playerId); if (top.length >= 3) break; }
  }
  for (const ev of all) {
    if (top.length >= 3) break;
    if (!top.includes(ev)) top.push(ev);
  }
  return { perPlayer, top };
}

// 연속 패스 빌드업 구간 추출: 같은 팀 안에서 5초 이내 간격으로 2회 이상 연속 이어진 패스 체인
function extractPassChains(R) {
  const P = R.players, passes = R.passes || [];
  if (!passes.length) return [];
  const chains = [];
  let cur = null;
  for (const ps of passes) {
    const team = P[ps.from]?.team;
    if (team == null || P[ps.to]?.team !== team) continue;
    // 사이에 상대 팀 뺏김이 없었고 직전 받은 선수가 다시 보냈으며 5.5초 이내일 때 한 빌드업으로 연결
    const hasTurnoverBetween = cur && (R.turnovers || []).some(tv => tv.t >= cur.endT && tv.t <= ps.t);
    if (cur && !hasTurnoverBetween && cur.lastTo === ps.from && ps.t - cur.endT <= 5.5) {
      cur.count++;
      cur.endT = ps.t;
      cur.lastTo = ps.to;
      cur.players.push(ps.to);
    } else {
      if (cur && cur.count >= 2) chains.push(cur);
      cur = { team, startT: ps.t, endT: ps.t, count: 1, lastTo: ps.to, players: [ps.from, ps.to] };
    }
  }
  if (cur && cur.count >= 2) chains.push(cur);
  return chains
    .sort((a, b) => b.count - a.count || (a.endT - a.startT) - (b.endT - b.startT))
    .slice(0, 3)
    .map(c => ({
      kind: 'buildup',
      team: c.team,
      playerId: c.players[0],
      players: c.players,
      count: c.count,
      start: r1(Math.max(0, c.startT - 1.0)),
      end: r1(Math.min(R.duration, c.endT + 1.5)),
      peakT: r1(c.startT),
      seekT: r1(Math.max(0, c.startT - 2.0)),
    }));
}

// 볼 드리블 운반 구간 추출: 공을 소유한 채로 3.5m 이상 전진/이동한 구간
function extractDribbleCarries(R) {
  const dt = R.dt, P = R.players, N = R.ball.length / 2;
  const ball = Float32Array.from(R.ball, v => (v == null ? NaN : v));
  const pz = possession(ball, P.map(p => ({ team: p.team, pos: p.path })), dt);
  const carries = [];
  for (const seg of pz.segments) {
    const p = P[seg.p], s = seg.s, e = Math.min(N - 1, seg.e - 1);
    if (e <= s) continue;
    let anyBreak = false;
    for (const b of reviewBreakIndices(p, dt)) if (b > s && b <= e) anyBreak = true;
    if (anyBreak) continue;
    const disp = Math.hypot(p.path[2 * e] - p.path[2 * s], p.path[2 * e + 1] - p.path[2 * s + 1]);
    const dur = (seg.e - seg.s) * dt;
    if (disp >= 3.5 && dur >= 0.8) {
      carries.push({
        kind: 'carry',
        playerId: seg.p,
        team: p.team,
        start: r1(s * dt),
        end: r1(e * dt),
        peakT: r1(((s + e) / 2) * dt),
        seekT: r1(Math.max(0, s * dt - 1.5)),
        meters: r1(disp),
        seconds: r1(dur),
      });
    }
  }
  return carries.sort((a, b) => b.meters - a.meters).slice(0, 3);
}

// EPL / EA FC 규격 6대 공식 퍼포먼스 능력치 (PAC·SHO·PAS·DRI·DEF·PHY, 55~98 스케일 + 하위 호환용 STA·SPR 유지)
function calcRatings(p, ep, posCode, defDepth, durMin, areaRatio) {
  const kmh = p.topSpeed * 3.6;
  const mPerMin = durMin > 0 ? p.distance / durMin : 0;
  const sprPer5 = durMin > 0 ? (p.sprints / durMin) * 5 : 0;
  const hsrPer5 = durMin > 0 ? ((ep?.hsrMeters || 0) / durMin) * 5 : 0;
  const burstPer5 = durMin > 0 ? (((ep?.accelerations || 0) + (ep?.decelerations || 0)) / durMin) * 5 : 0;
  const linkPer5 = durMin > 0 ? ((p.passes + p.received + (ep?.lineBreakingPasses || 0) * 1.6 + (ep?.progressivePasses || 0) * 1.1 + (ep?.keyPasses || 0) * 2.0) / durMin) * 5 : 0;
  const touchPer5 = durMin > 0 ? ((p.touches + p.possession * 0.4 + (ep?.progressiveCarries || 0) * 1.8) / durMin) * 5 : 0;
  const defPer5 = durMin > 0 ? (((ep?.interceptions || 0) * 2.1 + (ep?.recoveries || 0) * 1.4 + (ep?.pressingActions || 0) * 1.3 + (ep?.highTurnovers || 0) * 1.5 + (ep?.counterPressWins || 0) * 1.5) / durMin) * 5 : 0;
  const shoScore = (ep?.shots || 0) * 4.2 + (ep?.shotsOnTarget || 0) * 4.5 + (ep?.xg || 0) * 26 + ((ep?.maxShotKmh || 0) > 25 ? (ep.maxShotKmh - 25) * 0.28 : 0) + (ep?.boxTouches || 0) * 1.5 + (ep?.xtTotal || 0) * 18;

  const scale = (val, lo, hi) => Math.round(clamp(58 + ((val - lo) / Math.max(1e-6, hi - lo)) * 39, 55, 98));
  const pac = scale(kmh * 0.82 + Math.min(10, hsrPer5 * 0.12), 11, 26);
  const sta = scale(mPerMin, 45, 125);
  const spr = scale(sprPer5, 1, 22);
  const sho = scale(shoScore + (1 - defDepth) * 3.5, 1.0, 26);
  const pas = scale(linkPer5 + ((ep?.passAccPct || 0) * 0.06) + (ep?.xtPass || 0) * 16, 2.0, 21);
  const dri = scale(touchPer5 + areaRatio * 8 + (ep?.xtCarry || 0) * 16, 2.0, 28);
  const def = scale(defPer5 + defDepth * 7.5 + (posCode === 'GK' ? 10 : 0), 2.0, 22);
  const phy = Math.round(clamp(sta * 0.52 + spr * 0.26 + scale(burstPer5, 1, 24) * 0.22, 55, 98));

  let ovr;
  if (posCode === 'GK' || posCode === 'DF') {
    ovr = Math.round(def * 0.28 + phy * 0.24 + pas * 0.20 + pac * 0.13 + dri * 0.09 + sho * 0.06);
  } else if (posCode === 'ST' || posCode === 'LW' || posCode === 'RW') {
    ovr = Math.round(sho * 0.23 + pac * 0.24 + dri * 0.22 + pas * 0.15 + phy * 0.11 + def * 0.05);
  } else {
    ovr = Math.round(pas * 0.23 + dri * 0.20 + phy * 0.20 + pac * 0.14 + def * 0.13 + sho * 0.10);
  }
  return { ovr: clamp(ovr, 55, 98), pac, sho, pas, dri, def, phy, sta, spr, mPerMin: r1(mPerMin), kmh: r1(kmh) };
}

// 평균 위치와 자기 진영 방향(ownGoalLeft)으로 풋살/축구 전술 포지션 판정
function classifyPosition(p, isGk, ownLeft, meanX, meanY, L, W) {
  if (isGk) return { code: 'GK', role: '스위퍼 키퍼' };
  // 공격 방향 기준 전진 비율 (0 = 자기 골라인, 1 = 상대 골라인), 좌우 비율 (0 = 왼쪽 터치라인, 1 = 오른쪽 터치라인)
  const attX = ownLeft ? meanX / L : (L - meanX) / L;
  const latY = ownLeft ? meanY / W : (W - meanY) / W;
  if (attX < 0.36) return { code: 'DF', role: '픽소 · 후방 빌드업' };
  if (attX > 0.64) return { code: 'ST', role: '피보 · 최전방 타겟' };
  if (latY < 0.33) return { code: 'LW', role: '좌측 아라 · 윙어' };
  if (latY > 0.67) return { code: 'RW', role: '우측 아라 · 윙어' };
  return { code: 'CM', role: '중원 플레이메이커' };
}

const ARCHETYPES = [
  { key: 'shot', tag: '박스 피니셔', desc: '과감한 슈팅과 박스 침투로 기대득점(xG)을 창출' },
  { key: 'speed', tag: '라인 브레이커', desc: '폭발적인 최고 속도로 수비 뒷공간을 타격' },
  { key: 'stamina', tag: '박스 투 박스 엔진', desc: '공수 전 구역을 쉼 없이 커버하는 활동량' },
  { key: 'pass', tag: '빌드업 마에스트로', desc: '전진·라인 브레이킹 패스로 공격을 전개' },
  { key: 'press', tag: '볼 위닝 프레서', desc: '강한 압박과 인터셉트로 상대 공격을 차단' },
  { key: 'sprint', tag: '하이프레싱 러너', desc: '반복적인 스프린트로 공수 전환을 주도' },
  { key: 'control', tag: '볼 키핑 스페셜리스트', desc: '높은 볼 터치와 탈압박 운반으로 템포를 조율' },
  { key: 'space', tag: '공간 크리에이터', desc: '넓은 활동 반경으로 팀의 패스 길을 개척' },
  { key: 'defense', tag: '수비 밸런서', desc: '후방 라인을 안정적으로 지키는 수비 헌신' },
];

/**
 * 수업 결과(R)에서 브리핑 모드에 필요한 모든 데이터를 한 번에 계산한다.
 * opts.assign: { [playerId]: kidId }
 * opts.currentSessionId: 현재 세션 id (신기록 비교 시 자기 자신 제외용)
 * opts. currentDate: 'YYYY-MM-DD'
 * opts.historySessions: 저장소의 전체 세션 배열 (개인 신기록 PB 및 성장률 계산용, 선택)
 */
export function computeBriefing(R, opts = {}) {
  const P = R.players, [L, W] = R.court, N = R.ball.length / 2, dt = R.dt;
  const durMin = Math.max(0.1, R.duration / 60);
  const tc = computeTactics(R);
  const epl = computeEplAnalytics(R, tc);
  const speeds = computeFrameSpeeds(R);
  const sprintData = extractSprintEvents(R, speeds);
  const buildups = extractPassChains(R);
  const carries = extractDribbleCarries(R);
  const shotHighlights = [...epl.shots]
    .sort((a, b) => (b.xg * 40 + b.kmh * 0.4 + (b.onTarget ? 10 : 0)) - (a.xg * 40 + a.kmh * 0.4 + (a.onTarget ? 10 : 0)))
    .slice(0, 3)
    .map(sh => ({
      kind: 'shot',
      playerId: sh.playerId,
      team: sh.team,
      start: r1(Math.max(0, sh.t - 0.8)),
      end: r1(Math.min(R.duration, sh.endT + 1.4)),
      peakT: sh.t,
      seekT: r1(Math.max(0, sh.t - 2.0)),
      kmh: sh.kmh,
      xg: sh.xg,
      onTarget: sh.onTarget,
      outcomeKo: sh.outcomeKo,
      shot: sh,
    }));

  // 선수별 평균 위치 & 활동 반경(샘플링 볼록 껍질 면적)
  const step = Math.max(1, Math.floor(N / 300));
  const geom = P.map(p => {
    let sx = 0, sy = 0, cnt = 0;
    const pts = [];
    for (let i = 0; i < N; i++) {
      if (p.hidden[i]) continue;
      sx += p.path[2 * i]; sy += p.path[2 * i + 1]; cnt++;
      if (i % step === 0) pts.push([p.path[2 * i], p.path[2 * i + 1]]);
    }
    const mx = cnt ? sx / cnt : L / 2, my = cnt ? sy / cnt : W / 2;
    const hull = pts.length >= 3 ? convexHull(pts) : [];
    const area = hull.length >= 3 ? polyArea(hull) : 0;
    return { meanX: mx, meanY: my, coverArea: area, areaRatio: clamp(area / (L * W), 0, 1) };
  });

  // 패스 단짝(듀오) 집계
  const pairCount = new Map();
  for (const ps of R.passes || []) {
    if (P[ps.from]?.team !== P[ps.to]?.team) continue;
    const a = Math.min(ps.from, ps.to), b = Math.max(ps.from, ps.to), k = `${a}-${b}`;
    pairCount.set(k, (pairCount.get(k) || 0) + 1);
  }
  const bestPartnerOf = pid => {
    let bestId = null, bestN = 0;
    for (const [k, n] of pairCount.entries()) {
      const [a, b] = k.split('-').map(Number);
      if (a === pid && n > bestN) { bestN = n; bestId = b; }
      else if (b === pid && n > bestN) { bestN = n; bestId = a; }
    }
    return bestId != null ? { partnerId: bestId, count: bestN } : null;
  };

  // 과거 기록 대비 개인 신기록(PB) 및 성장 지표 계산
  const assign = opts.assign || {};
  const prevSessions = (opts.historySessions || []).filter(s =>
    s && s.id !== opts.currentSessionId && s.result?.duration > 0 && (!opts.currentDate || s.date <= opts.currentDate)
  );
  function calcGrowth(p) {
    const kidId = assign[p.id];
    if (!kidId || !prevSessions.length) return [];
    const past = [];
    for (const s of prevSessions) {
      const entry = Object.entries(s.assign || {}).find(([, v]) => v === kidId);
      if (!entry) continue;
      const pp = s.result.players?.[+entry[0]];
      if (pp) past.push({ mPerMin: pp.distance / Math.max(0.1, s.result.duration / 60), kmh: pp.topSpeed * 3.6 });
    }
    if (!past.length) return [];
    const badges = [];
    const maxKmh = past.reduce((m, x) => Math.max(m, x.kmh), 0);
    const avgMpm = past.reduce((a, x) => a + x.mPerMin, 0) / past.length;
    const curKmh = p.topSpeed * 3.6, curMpm = p.distance / durMin;
    if (curKmh > maxKmh + 0.3) badges.push({ type: 'pb', text: `최고 속도 PB 경신 (+${(curKmh - maxKmh).toFixed(1)} km/h)` });
    if (avgMpm > 10 && curMpm > avgMpm * 1.05) badges.push({ type: 'up', text: `활동량 평균 대비 +${Math.round(((curMpm - avgMpm) / avgMpm) * 100)}%` });
    return badges;
  }

  // 모든 선수가 각자 돋보이는 플레이 스타일 아키타입 배정 (팀/경기 내 상대 강점 기반)
  const maxBy = fn => Math.max(1e-6, ...P.map(fn));
  const mDist = maxBy(p => p.distance), mSpd = maxBy(p => p.topSpeed), mSpr = maxBy(p => p.sprints);
  const mPass = maxBy(p => p.passes + p.received + (epl.players[p.id]?.lineBreakingPasses || 0) * 2), mCtrl = maxBy(p => p.touches + p.possession * 0.5);
  const mShot = Math.max(1e-6, ...epl.players.map(ep => ep.shots + ep.xg * 3));
  const mPress = Math.max(1e-6, ...epl.players.map(ep => ep.interceptions * 2 + ep.recoveries + ep.pressingActions));
  const mArea = Math.max(1e-6, ...geom.map(g => g.coverArea));

  const usedArch = new Map();
  const profiles = P.map((p, pid) => {
    const g = geom[pid];
    const ep = epl.players[pid];
    const isGk = tc.gk[p.team] === p.id;
    const ownLeft = tc.ownGoalLeft[p.team] ?? (g.meanX < L / 2);
    const pos = classifyPosition(p, isGk, ownLeft, g.meanX, g.meanY, L, W);
    const defDepth = ownLeft ? 1 - g.meanX / L : g.meanX / L;
    const ratings = calcRatings(p, ep, pos.code, defDepth, durMin, g.areaRatio);

    const scores = {
      shot: ep.shots > 0 ? ((ep.shots + ep.xg * 3) / mShot) * 0.98 : 0,
      speed: p.topSpeed / mSpd,
      stamina: p.distance / mDist,
      pass: (p.passes + p.received) > 0 ? (p.passes + p.received + ep.lineBreakingPasses * 2) / mPass : 0,
      press: (ep.interceptions + ep.recoveries + ep.pressingActions) > 0 ? ((ep.interceptions * 2 + ep.recoveries + ep.pressingActions) / mPress) * 0.95 : 0,
      sprint: p.sprints > 0 ? p.sprints / mSpr : 0,
      control: (p.touches + p.possession * 0.5) > 0 ? (p.touches + p.possession * 0.5) / mCtrl : 0,
      space: g.coverArea / mArea,
      defense: isGk ? 1.1 : defDepth * 0.9,
    };
    // 한 경기에 똑같은 칭호만 몰리지 않도록 이미 배정된 아키타입은 미세 감점(0.08/명)해 학생마다 각자의 개성이 드러나게 함
    const bestArch = [...ARCHETYPES].sort((a, b) => {
      const sa = (scores[a.key] || 0) - (usedArch.get(a.key) || 0) * 0.08;
      const sb = (scores[b.key] || 0) - (usedArch.get(b.key) || 0) * 0.08;
      return sb - sa;
    })[0];
    if (!isGk) usedArch.set(bestArch.key, (usedArch.get(bestArch.key) || 0) + 1);

    const myShot = shotHighlights.find(sh => sh.playerId === pid);
    const mySprints = sprintData.perPlayer[pid];
    const myCarry = carries.find(c => c.playerId === pid);
    const myBuildup = buildups.find(b => b.players.includes(pid));
    const bestMoment = myShot || mySprints[0] || myCarry || myBuildup || null;

    return {
      playerId: pid,
      team: p.team,
      position: pos,
      archetype: isGk ? { key: 'gk', tag: '라스트 가디언', desc: '골문과 후방 빌드업의 시작점을 책임지는 수문장' } : bestArch,
      ratings,
      epl: ep,
      coverArea: Math.round(g.coverArea),
      meanPos: [r1(g.meanX), r1(g.meanY)],
      bestPartner: bestPartnerOf(pid),
      growth: calcGrowth(p),
      bestMoment,
      sprintsList: mySprints.slice(0, 3),
    };
  });

  // 경기 전체 대표 명장면 타임라인 (슈팅/xG + TOP 스프린트 + 패스 빌드업 + 드리블 돌파)
  const highlights = [
    ...shotHighlights,
    ...sprintData.top,
    ...buildups,
    ...carries.slice(0, 2),
  ];

  // 베스트 패스 케미 듀오 (경기 전체 1위)
  let topDuo = null;
  for (const [k, n] of pairCount.entries()) {
    if (!topDuo || n > topDuo.count) {
      const [a, b] = k.split('-').map(Number);
      topDuo = { playerA: a, playerB: b, team: P[a].team, count: n };
    }
  }

  return { tactics: tc, epl, speeds, profiles, highlights, topDuo };
}

// EPL 반자동 오프사이드 판독(SAOT) / 호크아이 스타일 3D 전술 리플레이 엔진 (외부 의존성 0):
// - 3D 핀홀 원근 투영 카메라 & 근평면(near-plane) 폴리곤/선분 클리핑
// - 0.1초(10Hz) 트래킹 경로 → 60fps Catmull-Rom 스플라인 보간 (가려짐·번호 교정 경계 보호)
// - 무관절 3D 전술 마네킹 (방향성 V-테이퍼 실루엣 체스말 + 전경사 스프린트 린 + 발밑 전술 링)
// - 깊이 분할(Painter's Z-slicing) 반투명 수직 레이저 월 & 수비 라인 브레이킹 자동 판독 카메라 디렉터
import { reviewBreakIndices } from './stats.js';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const lerp = (a, b, t) => a + (b - a) * t;
const easeInOutCubic = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const easeOutCubic = t => 1 - Math.pow(1 - t, 3);

function normAngle(a) {
  let x = a;
  while (x > Math.PI) x -= Math.PI * 2;
  while (x < -Math.PI) x += Math.PI * 2;
  return x;
}
function lerpAngle(a, b, t) {
  return a + normAngle(b - a) * t;
}

function hexToRgb(hex) {
  const s = String(hex || '#3ce093').replace('#', '');
  const full = s.length === 3 ? s.split('').map(c => c + c).join('') : s;
  const n = parseInt(full, 16);
  if (!Number.isFinite(n)) return [60, 224, 147];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function rgbaStr(rgb, a = 1) {
  return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${clamp(a, 0, 1).toFixed(3)})`;
}
function shadeRgb(rgb, factor) {
  if (factor >= 0) {
    return rgb.map(c => Math.round(clamp(c + (255 - c) * factor, 0, 255)));
  }
  return rgb.map(c => Math.round(clamp(c * (1 + factor), 0, 255)));
}

function roundRect(ctx, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

// ============================================================================
// 1. 3D 원근 투영 카메라 (2D 코트와 좌우·상하 일치: x 0→L 좌→우, y 0→W 상→하, z 0→H 위)
// ============================================================================
export function buildCamera3D({
  target = [17.5, 6.85, 0.45],
  yaw = 0,
  pitch = 0.56,
  dist = 27,
  fovDeg = 42,
  width = 960,
  height = 540,
} = {}) {
  const p = clamp(pitch, 0.14, 1.42);
  const d = Math.max(4, dist);
  const [tx, ty, tz] = target;
  const cp = Math.cos(p), sp = Math.sin(p);
  const sy = Math.sin(yaw), cy = Math.cos(yaw);

  // yaw=0 일 때 y > ty(아래쪽 터치라인) 상공에서 y=0(위쪽 터치라인)을 바라봄
  const pos = [tx + d * cp * sy, ty + d * cp * cy, tz + d * sp];

  let fx = tx - pos[0], fy = ty - pos[1], fz = tz - pos[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl; fy /= fl; fz /= fl;

  // R = normalize(U_world(0,0,1) × F) = (-fy, fx, 0) / hypot(fx, fy)
  // yaw=0 (F = (0, -cp, -sp)) → R = (+1, 0, 0) → +x가 화면 오른쪽
  let rx = -fy, ry = fx, rz = 0;
  const rl = Math.hypot(rx, ry) || 1;
  rx /= rl; ry /= rl;

  // U = F × R → +z가 화면 위쪽(Canvas sy 감소)
  const ux = fy * rz - fz * ry;
  const uy = fz * rx - fx * rz;
  const uz = fx * ry - fy * rx;

  const fovRad = (clamp(fovDeg, 18, 85) * Math.PI) / 180;
  const focal = (height * 0.5) / Math.tan(fovRad * 0.5);

  return {
    pos,
    target: [tx, ty, tz],
    yaw,
    pitch: p,
    dist: d,
    width,
    height,
    cx: width * 0.5,
    cy: height * 0.515,
    focal,
    near: 0.65,
    F: [fx, fy, fz],
    R: [rx, ry, rz],
    U: [ux, uy, uz],
  };
}

export function toCameraSpace(cam, x, y, z = 0) {
  const dx = x - cam.pos[0], dy = y - cam.pos[1], dz = z - cam.pos[2];
  return [
    dx * cam.R[0] + dy * cam.R[1] + dz * cam.R[2],
    dx * cam.U[0] + dy * cam.U[1] + dz * cam.U[2],
    dx * cam.F[0] + dy * cam.F[1] + dz * cam.F[2],
  ];
}

export function projectCameraPoint(cam, cx, cy, cz) {
  const safeZ = Math.max(0.05, cz);
  const scale = cam.focal / safeZ;
  return {
    sx: cam.cx + cx * scale,
    sy: cam.cy - cy * scale,
    depth: cz,
    scale,
    visible: cz >= cam.near,
  };
}

export function project3D(cam, x, y, z = 0) {
  const [cx, cy, cz] = toCameraSpace(cam, x, y, z);
  return projectCameraPoint(cam, cx, cy, cz);
}

/** 근평면(cz >= cam.near)에 대해 3D 선분을 클리핑해 화면 좌표 쌍 [[x0,y0],[x1,y1]] 반환 (뒤쪽이면 null) */
export function clipSegment3D(cam, a, b) {
  let [ax, ay, az] = toCameraSpace(cam, a[0], a[1], a[2] || 0);
  let [bx, by, bz] = toCameraSpace(cam, b[0], b[1], b[2] || 0);
  const near = cam.near;
  if (az < near && bz < near) return null;
  if (az < near) {
    const t = (near - az) / (bz - az);
    ax += (bx - ax) * t; ay += (by - ay) * t; az = near;
  } else if (bz < near) {
    const t = (near - bz) / (az - bz);
    bx += (ax - bx) * t; by += (ay - by) * t; bz = near;
  }
  const p0 = projectCameraPoint(cam, ax, ay, az);
  const p1 = projectCameraPoint(cam, bx, by, bz);
  return [[p0.sx, p0.sy], [p1.sx, p1.sy]];
}

/** Sutherland-Hodgman 근평면 클리핑 후 투영된 2D 다각형 꼭짓점 배열 반환 */
export function clipPolygon3D(cam, pts3d) {
  if (!pts3d || pts3d.length < 3) return [];
  const near = cam.near;
  const camPts = pts3d.map(p => toCameraSpace(cam, p[0], p[1], p[2] || 0));
  const out = [];
  for (let i = 0; i < camPts.length; i++) {
    const cur = camPts[i];
    const prev = camPts[(i + camPts.length - 1) % camPts.length];
    const curIn = cur[2] >= near;
    const prevIn = prev[2] >= near;
    if (curIn !== prevIn) {
      const t = (near - prev[2]) / (cur[2] - prev[2]);
      out.push([prev[0] + (cur[0] - prev[0]) * t, prev[1] + (cur[1] - prev[1]) * t, near]);
    }
    if (curIn) out.push(cur);
  }
  if (out.length < 3) return [];
  return out.map(([cx, cy, cz]) => {
    const p = projectCameraPoint(cam, cx, cy, cz);
    return [p.sx, p.sy];
  });
}

// ============================================================================
// 2. 60fps Catmull-Rom 궤적 보간기 (번호 교정 경계 & 가려짐 구간 보호)
// ============================================================================
function catmullRom(p0, p1, p2, p3, u) {
  const u2 = u * u, u3 = u2 * u;
  return 0.5 * (
    (2 * p1) +
    (-p0 + p2) * u +
    (2 * p0 - 5 * p1 + 4 * p2 - p3) * u2 +
    (-p0 + 3 * p1 - 3 * p2 + p3) * u3
  );
}
function catmullRomDeriv(p0, p1, p2, p3, u) {
  const u2 = u * u;
  return 0.5 * (
    (-p0 + p2) +
    2 * (2 * p0 - 5 * p1 + 4 * p2 - p3) * u +
    3 * (-p0 + 3 * p1 - 3 * p2 + p3) * u2
  );
}

export function createSplineSampler(R, brf) {
  const P = R.players, [L, W] = R.court, dt = R.dt, N = R.ball.length / 2;
  const tc = brf?.tactics;

  const cuts = P.map(p => {
    const c = new Uint8Array(N);
    for (const j of reviewBreakIndices(p, dt)) {
      if (j >= 0 && j < N) c[j] = 1;
    }
    return c;
  });

  // 정지 상태에서도 자연스러운 시선 방향을 유지하기 위해 프레임별 안정 헤딩 각도를 미리 계산
  const headings = P.map((p, pid) => {
    const arr = new Float32Array(N);
    const ownLeft = tc?.ownGoalLeft?.[p.team] ?? true;
    let lastH = ownLeft ? 0 : Math.PI;
    for (let i = 0; i < N; i++) {
      const i0 = Math.max(0, i - 2), i1 = Math.min(N - 1, i + 2);
      let crossedCut = false;
      for (let k = i0 + 1; k <= i1; k++) if (cuts[pid][k]) crossedCut = true;
      if (!crossedCut && !p.hidden[i]) {
        const dx = p.path[2 * i1] - p.path[2 * i0];
        const dy = p.path[2 * i1 + 1] - p.path[2 * i0 + 1];
        if (Math.hypot(dx, dy) > 0.16) {
          const targetH = Math.atan2(dy, dx);
          lastH = lerpAngle(lastH, targetH, 0.55);
        }
      }
      arr[i] = lastH;
    }
    return arr;
  });

  function safeIdx(pid, baseIdx, targetIdx) {
    const k = clamp(targetIdx, 0, N - 1);
    if (k === baseIdx) return k;
    const step = k > baseIdx ? 1 : -1;
    for (let m = baseIdx; m !== k; m += step) {
      const next = m + step;
      const cutEdge = step > 0 ? cuts[pid][next] : cuts[pid][m];
      if (cutEdge) return m;
      const jump = Math.hypot(
        P[pid].path[2 * next] - P[pid].path[2 * m],
        P[pid].path[2 * next + 1] - P[pid].path[2 * m + 1]
      );
      if (jump / dt > 12) return m;
    }
    return k;
  }

  function samplePlayer(pid, t) {
    const p = P[pid];
    if (!p || N === 0) return { x: L / 2, y: W / 2, vx: 0, vy: 0, speed: 0, kmh: 0, heading: 0, hidden: true };
    const clampedT = clamp(t, 0, Math.max(0, (N - 1) * dt));
    const f = clampedT / dt;
    const i1 = Math.min(N - 1, Math.floor(f));
    const u = f - i1;

    const i2 = safeIdx(pid, i1, i1 + 1);
    const i0 = safeIdx(pid, i1, i1 - 1);
    const i3 = safeIdx(pid, i2, i1 + 2);

    const x0 = p.path[2 * i0], y0 = p.path[2 * i0 + 1];
    const x1 = p.path[2 * i1], y1 = p.path[2 * i1 + 1];
    const x2 = p.path[2 * i2], y2 = p.path[2 * i2 + 1];
    const x3 = p.path[2 * i3], y3 = p.path[2 * i3 + 1];

    const x = clamp(i1 === i2 ? x1 : catmullRom(x0, x1, x2, x3, u), -1.5, L + 1.5);
    const y = clamp(i1 === i2 ? y1 : catmullRom(y0, y1, y2, y3, u), -1.5, W + 1.5);
    const vx = i1 === i2 ? 0 : catmullRomDeriv(x0, x1, x2, x3, u) / dt;
    const vy = i1 === i2 ? 0 : catmullRomDeriv(y0, y1, y2, y3, u) / dt;

    const spArr = brf?.speeds?.[pid];
    const s1 = spArr ? spArr[i1] : Math.hypot(vx, vy);
    const s2 = spArr ? spArr[i2] : s1;
    const speed = lerp(s1, s2, u);

    let heading = lerpAngle(headings[pid][i1], headings[pid][i2], u);
    if (Math.hypot(vx, vy) > 0.75) {
      heading = lerpAngle(heading, Math.atan2(vy, vx), 0.65);
    }

    return {
      x,
      y,
      vx,
      vy,
      speed,
      kmh: speed * 3.6,
      heading,
      hidden: Boolean(p.hidden[i1] && p.hidden[i2]),
    };
  }

  function sampleBall(t) {
    if (N === 0) return { x: L / 2, y: W / 2, z: 0.11, speed: 0, visible: false };
    const clampedT = clamp(t, 0, Math.max(0, (N - 1) * dt));
    const f = clampedT / dt;
    const i1 = Math.min(N - 1, Math.floor(f));
    const i2 = Math.min(N - 1, i1 + 1);
    const u = f - i1;

    const bx1 = R.ball[2 * i1], by1 = R.ball[2 * i1 + 1];
    const bx2 = R.ball[2 * i2], by2 = R.ball[2 * i2 + 1];
    if (bx1 == null && bx2 == null) {
      return { x: L / 2, y: W / 2, z: 0.11, speed: 0, visible: false };
    }
    if (bx1 == null) return { x: bx2, y: by2, z: 0.11, speed: 0, visible: true };
    if (bx2 == null) return { x: bx1, y: by1, z: 0.11, speed: 0, visible: true };

    const i0 = Math.max(0, i1 - 1), i3 = Math.min(N - 1, i1 + 2);
    const bx0 = R.ball[2 * i0] ?? bx1, by0 = R.ball[2 * i0 + 1] ?? by1;
    const bx3 = R.ball[2 * i3] ?? bx2, by3 = R.ball[2 * i3 + 1] ?? by2;

    const x = clamp(catmullRom(bx0, bx1, bx2, bx3, u), -1.5, L + 1.5);
    const y = clamp(catmullRom(by0, by1, by2, by3, u), -1.5, W + 1.5);
    const vx = (bx2 - bx1) / Math.max(1e-3, dt);
    const vy = (by2 - by1) / Math.max(1e-3, dt);
    const speed = Math.hypot(vx, vy);

    // 풋살 저탄성 공(반지름 0.11m): 빠른 장거리 패스 비행 구간에서만 살짝(최대 0.34m) 바운스 탄도 부여
    let loft = 0;
    for (const ps of R.passes || []) {
      const dtPass = clampedT - ps.t;
      if (dtPass >= -0.05 && dtPass <= 0.55) {
        const pa = P[ps.from], pb = P[ps.to];
        if (pa && pb) {
          const pDist = Math.hypot(pa.path[2 * i1] - pb.path[2 * i1], pa.path[2 * i1 + 1] - pb.path[2 * i1 + 1]);
          if (pDist > 5.0) {
            const ph = clamp((dtPass + 0.05) / 0.6, 0, 1);
            loft = Math.max(loft, Math.sin(ph * Math.PI) * Math.min(0.36, (pDist - 4.0) * 0.032));
          }
        }
      }
    }
    return { x, y, z: 0.11 + loft, speed, visible: true };
  }

  return { samplePlayer, sampleBall };
}

// ============================================================================
// 3. EPL SAOT 라인 브레이킹 판독 엔진 & 하이라이트 자동 카메라 디렉터
// ============================================================================
export function computeSaotSnapshot(R, brf, sampler, t, opts = {}) {
  const P = R.players, [L, W] = R.court, dt = R.dt, N = R.ball.length / 2;
  const tc = brf?.tactics;
  if (!P.length) return null;

  const idx = clamp(Math.round(t / dt), 0, N - 1);
  const ball = sampler.sampleBall(t);

  // 1) 판독 대상 공격 선수 선정
  let attackerId = opts.attackerId;
  let passerId = opts.passerId ?? null;

  if (attackerId == null) {
    // 현재 시각 직전/직후 패스가 있다면 받는 선수를 판독 대상으로 선정
    const nearPass = (R.passes || []).find(ps => Math.abs(ps.t - t) <= 0.35 && P[ps.from]?.team === P[ps.to]?.team);
    if (nearPass) {
      attackerId = nearPass.to;
      passerId = nearPass.from;
    } else if (ball.visible) {
      // 공과 가장 가까운 선수 또는 가장 빠르게 달리는 선수
      let bestId = 0, bestScore = -1e9;
      for (const p of P) {
        const s = sampler.samplePlayer(p.id, t);
        if (s.hidden) continue;
        const dBall = Math.hypot(s.x - ball.x, s.y - ball.y);
        const sc = s.speed * 1.4 - dBall * 0.45;
        if (sc > bestScore) { bestScore = sc; bestId = p.id; }
      }
      attackerId = bestId;
    } else {
      attackerId = 0;
    }
  }
  if (passerId == null) {
    const nearPass = (R.passes || []).find(ps => ps.to === attackerId && Math.abs(ps.t - t) <= 0.45 && P[ps.from]?.team === P[attackerId]?.team);
    if (nearPass) passerId = nearPass.from;
  }

  const attPlayer = P[attackerId] || P[0];
  const attTeam = attPlayer.team;
  const attSample = sampler.samplePlayer(attPlayer.id, t);

  // 2) 공격 전진 방향 판정 (+1: x→L 방향 공격, -1: x→0 방향 공격)
  let attackDir = opts.attackDir;
  if (attackDir !== 1 && attackDir !== -1) {
    const sBefore = sampler.samplePlayer(attPlayer.id, Math.max(0, t - 0.5));
    const sAfter = sampler.samplePlayer(attPlayer.id, Math.min(R.duration, t + 0.7));
    const dx = sAfter.x - sBefore.x;
    if (Math.abs(dx) > 1.15) {
      attackDir = dx > 0 ? 1 : -1;
    } else if (tc?.ownGoalLeft?.[attTeam] != null) {
      attackDir = tc.ownGoalLeft[attTeam] ? 1 : -1;
    } else {
      const meanX = brf?.profiles?.[attPlayer.id]?.meanPos?.[0] ?? L / 2;
      attackDir = meanX <= L / 2 ? 1 : -1;
    }
  }

  // 3) 최종 수비수(FIFA 제2최후방 수비수 규칙: 골문 지키는 GK 제외 가장 깊은 수비수) 탐색
  const goalX = attackDir === 1 ? L : 0;
  let opp = P.filter(q => q.team !== attTeam && !q.hidden[idx]);
  if (!opp.length) opp = P.filter(q => q.team !== attTeam);
  if (!opp.length) opp = P.filter(q => q.id !== attPlayer.id);

  let defender = null;
  if (opp.length) {
    const withPos = opp.map(q => {
      const s = sampler.samplePlayer(q.id, t);
      const distToGoal = Math.abs(goalX - s.x);
      const isRegisteredGk = tc?.gk?.[q.team] === q.id;
      return { player: q, sample: s, distToGoal, isRegisteredGk };
    }).sort((a, b) => a.distToGoal - b.distToGoal);

    if (withPos.length >= 2 && (withPos[0].isRegisteredGk || withPos[0].distToGoal < 5.2)) {
      defender = withPos[1];
    } else {
      defender = withPos[0];
    }
  }

  const defSample = defender ? defender.sample : { x: L / 2, y: W / 2, speed: 0, kmh: 0 };
  const defenderId = defender ? defender.player.id : null;

  // 어깨/상체 리딩 엣지 보정 (마네킹 상체 두께 반영)
  const defLineX = clamp(defSample.x + attackDir * 0.14, 0.3, L - 0.3);
  const attLineX = clamp(attSample.x + attackDir * 0.17, 0.3, L - 0.3);
  const margin = (attLineX - defLineX) * attackDir; // 양수면 수비 라인 돌파, 음수면 수비 라인 뒤(온사이드 출발)

  let status, verdictKo;
  if (margin > 0.08) {
    status = 'BREAK';
    verdictKo = '수비 라인 돌파';
  } else if (margin >= -0.08) {
    status = 'EVEN';
    verdictKo = '동일 선상 타이밍';
  } else {
    status = 'ONSIDE';
    verdictKo = '온사이드 침투 출발';
  }

  // SAOT 판독 측면 카메라 목표값 (3.2도 미세 패럴랙스로 수직 레이저 월의 입체 격자면을 선명히 노출)
  const midX = clamp((defLineX + attLineX) * 0.5, L * 0.14, L * 0.86);
  const midY = clamp((attSample.y + defSample.y) * 0.5, W * 0.25, W * 0.75);
  const gapSpan = Math.abs(attLineX - defLineX);
  const camTarget = [midX, midY, 0.78];
  const camYaw = -0.058 * attackDir;
  const camPitch = 0.34;
  const camDist = clamp(18.5 + gapSpan * 0.95, 17.5, 29);

  return {
    t,
    attackerId: attPlayer.id,
    defenderId,
    passerId,
    attackDir,
    defLineX,
    attLineX,
    attPos: [attSample.x, attSample.y],
    defPos: [defSample.x, defSample.y],
    attKmh: attSample.kmh,
    margin,
    status,
    verdictKo,
    camTarget,
    camYaw,
    camPitch,
    camDist,
  };
}

/** 하이라이트 이벤트 클릭 시 재생할 EPL SAOT 라인 판독 시퀀스 설계 */
export function planHighlightDirector(R, brf, sampler, ev) {
  if (!ev) return null;
  const dt = R.dt;

  let freezeT = ev.peakT;
  let attackerId = ev.playerId;
  let passerId = null;

  if (ev.kind === 'shot' && ev.shot) {
    const sh = ev.shot;
    freezeT = sh.t;
    attackerId = sh.playerId;
    passerId = sh.keyPassFrom ?? null;
    const seekT = Math.max(0, Math.min(ev.seekT ?? freezeT - 1.8, freezeT - 1.1));
    const snapshot = computeSaotSnapshot(R, brf, sampler, freezeT, { attackerId, passerId });
    const lookRight = sh.goalX > R.court[0] * 0.5;
    if (snapshot) {
      snapshot.shot = sh;
      snapshot.camTarget = [(sh.from[0] + sh.goalX) * 0.5, R.court[1] * 0.5, 0.72];
      snapshot.camYaw = lookRight ? -0.78 : 0.78;
      snapshot.camPitch = 0.40;
      snapshot.camDist = clamp(16.5 + sh.dist * 0.55, 16, 26);
    }
    return {
      kind: 'shot',
      seekT,
      freezeT,
      endT: Math.max(ev.end || freezeT + 2.0, freezeT + 1.8),
      sweepMs: 720,
      holdMs: 2500,
      outroMs: 750,
      snapshot,
    };
  }

  if (ev.kind === 'buildup') {
    // 빌드업 체인 안의 마지막 전진 패스 릴리즈 순간을 판독 포인트로 선택
    const chainPasses = (R.passes || []).filter(ps =>
      ps.t >= ev.start + 0.5 && ps.t <= ev.end - 0.5 && R.players[ps.from]?.team === ev.team
    );
    const keyPass = chainPasses[chainPasses.length - 1];
    if (keyPass) {
      freezeT = keyPass.t;
      passerId = keyPass.from;
      attackerId = keyPass.to;
    } else if (ev.players?.length >= 2) {
      passerId = ev.players[ev.players.length - 2];
      attackerId = ev.players[ev.players.length - 1];
    }
  } else {
    // 스프린트·드리블 돌파: 수비 라인을 막 뚫고 나가는 교차 순간(margin 0.05~0.75m)이 있으면 그 프레임을 포착
    const sStart = sampler.samplePlayer(attackerId, ev.start);
    const sEnd = sampler.samplePlayer(attackerId, ev.end);
    const dx = sEnd.x - sStart.x;
    const attackDir = Math.abs(dx) > 0.8 ? (dx > 0 ? 1 : -1) : undefined;

    let crossSnap = null;
    let prevMargin = null;
    for (let t = ev.start; t <= ev.end + 1e-6; t += dt) {
      const snap = computeSaotSnapshot(R, brf, sampler, t, { attackerId, attackDir });
      if (snap && prevMargin != null && prevMargin <= 0.12 && snap.margin > 0.12) {
        crossSnap = snap;
        break;
      }
      if (snap) prevMargin = snap.margin;
    }
    if (crossSnap) {
      freezeT = crossSnap.t;
    } else {
      freezeT = clamp(ev.peakT - 0.2, ev.start, ev.end);
    }
  }

  const seekT = Math.max(0, Math.min(ev.seekT ?? freezeT - 1.8, freezeT - 1.1));
  const snapshot = computeSaotSnapshot(R, brf, sampler, freezeT, { attackerId, passerId });

  return {
    kind: ev.kind,
    seekT,
    freezeT,
    endT: Math.max(ev.end || freezeT + 2.0, freezeT + 1.8),
    sweepMs: 720,
    holdMs: 2500,
    outroMs: 750,
    snapshot,
  };
}

// ============================================================================
// 4. 3D 스타디움 · 무관절 전술 마네킹 · 수직 레이저 월 캔버스 렌더러
// ============================================================================
function fillPoly2D(ctx, pts, fill, stroke, lineWidth = 1) {
  if (!pts || pts.length < 3) return;
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.closePath();
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth; ctx.stroke(); }
}

function strokePolyline3D(ctx, cam, pts3d, stroke, lineWidth = 1.5, dash = null) {
  if (!pts3d || pts3d.length < 2) return;
  ctx.save();
  ctx.strokeStyle = stroke;
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  if (dash) ctx.setLineDash(dash);
  ctx.beginPath();
  let penAt = null;
  for (let i = 1; i < pts3d.length; i++) {
    const seg = clipSegment3D(cam, pts3d[i - 1], pts3d[i]);
    if (!seg) { penAt = null; continue; }
    if (!penAt || Math.hypot(penAt[0] - seg[0][0], penAt[1] - seg[0][1]) > 0.5) {
      ctx.moveTo(seg[0][0], seg[0][1]);
    }
    ctx.lineTo(seg[1][0], seg[1][1]);
    penAt = seg[1];
  }
  ctx.stroke();
  ctx.restore();
}

function circle3DPoints(cx, cy, cz, radius, segments = 32, a0 = 0, a1 = Math.PI * 2) {
  const pts = [];
  for (let i = 0; i <= segments; i++) {
    const a = a0 + ((a1 - a0) * i) / segments;
    pts.push([cx + Math.cos(a) * radius, cy + Math.sin(a) * radius, cz]);
  }
  return pts;
}

function drawStadiumPitch3D(ctx, cam, L, W) {
  // 1) 매트 카본 아레나 배경
  const bg = ctx.createLinearGradient(0, 0, 0, cam.height);
  bg.addColorStop(0, '#090c0b');
  bg.addColorStop(0.45, '#101513');
  bg.addColorStop(1, '#0b0e0d');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, cam.width, cam.height);

  // 아레나 바닥 테크니컬 그리드 (코트 주변 공간감 부여)
  const padOut = 5.0;
  for (let gx = -5; gx <= L + 5; gx += 5) {
    strokePolyline3D(ctx, cam, [[gx, -padOut, -0.02], [gx, W + padOut, -0.02]], 'rgba(255,255,255,0.035)', 1);
  }
  for (let gy = -4; gy <= W + 4; gy += 4) {
    strokePolyline3D(ctx, cam, [[-padOut, gy, -0.02], [L + padOut, gy, -0.02]], 'rgba(255,255,255,0.035)', 1);
  }

  // 2) 코트 외곽 에이프런 잔디 & 스타디움 펜스 보드
  const apron = 1.65;
  const apronPoly = clipPolygon3D(cam, [
    [-apron, -apron, 0], [L + apron, -apron, 0], [L + apron, W + apron, 0], [-apron, W + apron, 0],
  ]);
  fillPoly2D(ctx, apronPoly, '#132c1e', 'rgba(255,255,255,0.14)', 1.2);

  // 뒤쪽 터치라인 낮은 전술 광고/계측 보드 (z = 0 → 0.55m)
  const boardY = cam.pos[1] >= W * 0.5 ? -apron : W + apron;
  const bPoly = clipPolygon3D(cam, [
    [-apron, boardY, 0], [L + apron, boardY, 0], [L + apron, boardY, 0.58], [-apron, boardY, 0.58],
  ]);
  fillPoly2D(ctx, bPoly, '#151917', '#2f3733', 1.2);
  strokePolyline3D(ctx, cam, [[-apron, boardY, 0.58], [L + apron, boardY, 0.58]], 'rgba(200,249,4,0.45)', 1.4);

  // 3) 투톤 잔디 스트라이프 (10등분 원근 사각형)
  const stripes = 10;
  for (let k = 0; k < stripes; k++) {
    const x0 = (L * k) / stripes, x1 = (L * (k + 1)) / stripes;
    const quad = clipPolygon3D(cam, [[x0, 0, 0], [x1, 0, 0], [x1, W, 0], [x0, W, 0]]);
    fillPoly2D(ctx, quad, k % 2 === 0 ? '#1d462f' : '#225036', null);
  }

  // 4) 풋살 코트 규격 라인
  const lineCol = 'rgba(246,248,244,0.86)';
  // 외곽 터치라인·골라인 + 하프라인
  strokePolyline3D(ctx, cam, [[0, 0, 0.01], [L, 0, 0.01], [L, W, 0.01], [0, W, 0.01], [0, 0, 0.01]], lineCol, 2.0);
  strokePolyline3D(ctx, cam, [[L / 2, 0, 0.01], [L / 2, W, 0.01]], lineCol, 1.7);
  // 센터 서클 (반지름 3m)
  const cr = Math.min(3.0, W * 0.24);
  strokePolyline3D(ctx, cam, circle3DPoints(L / 2, W / 2, 0.01, cr, 36), lineCol, 1.6);

  // 양쪽 페널티 에어리어 (6m D-아크)
  const pr = Math.min(6.0, W * 0.36);
  strokePolyline3D(ctx, cam, circle3DPoints(0, W / 2, 0.01, pr, 24, -Math.PI / 2, Math.PI / 2), lineCol, 1.5);
  strokePolyline3D(ctx, cam, circle3DPoints(L, W / 2, 0.01, pr, 24, Math.PI / 2, (Math.PI * 3) / 2), lineCol, 1.5);

  // 터치라인 5m 거리 눈금 마커
  const tickY = cam.pos[1] >= W * 0.5 ? W + 0.32 : -0.32;
  ctx.save();
  ctx.font = '700 10px "Barlow Condensed", sans-serif';
  ctx.fillStyle = 'rgba(210,218,212,0.46)';
  ctx.textAlign = 'center';
  for (let mx = 0; mx <= L + 0.01; mx += 5) {
    strokePolyline3D(ctx, cam, [[mx, W, 0.01], [mx, W + 0.22, 0.01]], 'rgba(255,255,255,0.28)', 1.1);
    strokePolyline3D(ctx, cam, [[mx, 0, 0.01], [mx, -0.22, 0.01]], 'rgba(255,255,255,0.28)', 1.1);
    const tp = project3D(cam, mx, tickY, 0);
    if (tp.visible && tp.sx > 24 && tp.sx < cam.width - 24) {
      ctx.fillText(`${Math.round(mx)}m`, tp.sx, tp.sy + 4);
    }
  }
  ctx.restore();
}

/** 3D 풋살 골대 (폭 3.0m × 높이 2.0m × 깊이 1.0m + 그물 격자) */
function makeGoalRenderItem(cam, L, W, isLeft) {
  const gx = isLeft ? 0 : L;
  const backX = isLeft ? -1.05 : L + 1.05;
  const y0 = W / 2 - 1.5, y1 = W / 2 + 1.5, gh = 2.0;
  const center = project3D(cam, (gx + backX) * 0.5, W / 2, gh * 0.5);

  return {
    depth: center.depth,
    draw(ctx) {
      // 바닥 골대 그림자
      const floorPoly = clipPolygon3D(cam, [[gx, y0, 0.008], [backX, y0, 0.008], [backX, y1, 0.008], [gx, y1, 0.008]]);
      fillPoly2D(ctx, floorPoly, 'rgba(6,10,8,0.34)', 'rgba(255,255,255,0.22)', 1);

      // 뒷그물·옆그물 반투명 면 & 메쉬 라인
      const backNet = clipPolygon3D(cam, [[backX, y0, 0], [backX, y1, 0], [backX, y1, gh], [backX, y0, gh]]);
      const sideA = clipPolygon3D(cam, [[gx, y0, 0], [backX, y0, 0], [backX, y0, gh], [gx, y0, gh]]);
      const sideB = clipPolygon3D(cam, [[gx, y1, 0], [backX, y1, 0], [backX, y1, gh], [gx, y1, gh]]);
      const topNet = clipPolygon3D(cam, [[gx, y0, gh], [backX, y0, gh], [backX, y1, gh], [gx, y1, gh]]);
      const netFill = 'rgba(235,242,238,0.08)';
      const netEdge = 'rgba(255,255,255,0.24)';
      fillPoly2D(ctx, backNet, netFill, netEdge, 1);
      fillPoly2D(ctx, sideA, netFill, netEdge, 1);
      fillPoly2D(ctx, sideB, netFill, netEdge, 1);
      fillPoly2D(ctx, topNet, 'rgba(235,242,238,0.06)', netEdge, 1);

      for (let z = 0.4; z < gh; z += 0.4) {
        strokePolyline3D(ctx, cam, [[backX, y0, z], [backX, y1, z]], 'rgba(255,255,255,0.14)', 0.8);
        strokePolyline3D(ctx, cam, [[gx, y0, z], [backX, y0, z]], 'rgba(255,255,255,0.13)', 0.8);
        strokePolyline3D(ctx, cam, [[gx, y1, z], [backX, y1, z]], 'rgba(255,255,255,0.13)', 0.8);
      }
      for (let y = y0 + 0.5; y < y1; y += 0.5) {
        strokePolyline3D(ctx, cam, [[backX, y, 0], [backX, y, gh]], 'rgba(255,255,255,0.14)', 0.8);
        strokePolyline3D(ctx, cam, [[gx, y, gh], [backX, y, gh]], 'rgba(255,255,255,0.12)', 0.8);
      }

      // 전면 골포스트 & 크로스바 (굵고 선명한 흰색 프레임)
      strokePolyline3D(ctx, cam, [[gx, y0, 0], [gx, y0, gh], [gx, y1, gh], [gx, y1, 0]], '#ffffff', 3.0);
    },
  };
}

/**
 * 1번 선택 사양: 깔끔한 무관절 3D 전술 마네킹 (방향성 V-테이퍼 실루엣 체스말 형태)
 * 카메라 각도에 따라 넓은 어깨 정면/등 뷰와 슬림한 측면 질주 실루엣이 입체적으로 자동 변환됨
 */
function makeMannequinRenderItem(cam, info) {
  const {
    x, y, heading, speed, kmh, color, label, numberTxt,
    focused, dimmed, sprinting, saotRole, showSpeed,
  } = info;

  const baseProj = project3D(cam, x, y, 0.85);
  if (!baseProj.visible) return null;

  // 질주 속도에 비례한 상체 전경사(lean, 최대 0.18m)
  const lean = clamp(speed / 7.5, 0, 1) * 0.18;
  const fx = Math.cos(heading), fy = Math.sin(heading);
  const rx = -fy, ry = fx; // 어깨 좌우 축

  // 카메라 화면 수평축(cam.R)과 마네킹 어깨축/전후축 내적으로 임의 각도에서의 타원 외곽 실루엣 반폭 계산
  const rDot = rx * cam.R[0] + ry * cam.R[1];
  const fDot = fx * cam.R[0] + fy * cam.R[1];
  const contourVec = (halfW, halfD) => {
    const A = halfW * rDot, B = halfD * fDot;
    const denom = Math.hypot(A, B);
    if (denom < 1e-5) return [cam.R[0] * halfW, cam.R[1] * halfW];
    return [
      (halfW * halfW * rDot * rx + halfD * halfD * fDot * fx) / denom,
      (halfW * halfW * rDot * ry + halfD * halfD * fDot * fy) / denom,
    ];
  };

  const atZ = z => [x + fx * lean * (z / 1.65), y + fy * lean * (z / 1.65), z];
  const rgb = hexToRgb(color);
  const alpha = dimmed ? 0.34 : 1;

  return {
    depth: baseProj.depth,
    draw(ctx) {
      ctx.save();
      ctx.globalAlpha = alpha;

      // 1) 바닥 접지 그림자 + 3D 원근 전술 발판 링 + 진행 방향 셰브론
      const shadowPts = circle3DPoints(x + 0.08, y + 0.06, 0.006, 0.34, 18);
      fillPoly2D(ctx, clipPolygon3D(cam, shadowPts), 'rgba(5,8,7,0.48)', null);

      const ringR = focused || saotRole ? 0.56 : 0.43;
      const ringPts = circle3DPoints(x, y, 0.014, ringR, 24);
      const ringCol = saotRole === 'attacker'
        ? '#c8f904'
        : saotRole === 'defender'
          ? '#38bdf8'
          : focused
            ? '#ffffff'
            : sprinting
              ? '#c8f904'
              : color;
      fillPoly2D(
        ctx,
        clipPolygon3D(cam, ringPts),
        rgbaStr(rgb, focused || saotRole ? 0.30 : 0.16),
        ringCol,
        focused || saotRole ? 2.4 : 1.6
      );

      // 발밑 전진 방향 포인터 삼각형 (정지/프리즈 상태에서도 침투 방향 즉시 식별)
      const tip = [x + fx * (ringR + 0.22), y + fy * (ringR + 0.22), 0.016];
      const wingL = [x + fx * (ringR - 0.04) - rx * 0.15, y + fy * (ringR - 0.04) - ry * 0.15, 0.016];
      const wingR = [x + fx * (ringR - 0.04) + rx * 0.15, y + fy * (ringR - 0.04) + ry * 0.15, 0.016];
      fillPoly2D(ctx, clipPolygon3D(cam, [wingL, tip, wingR]), ringCol, null);

      // 2) 체스말 몰딩 베이스 페데스탈 (z = 0.02 → 0.10m)
      const pedBot = clipPolygon3D(cam, circle3DPoints(x, y, 0.02, 0.20, 16));
      const pedTop = clipPolygon3D(cam, circle3DPoints(x, y, 0.09, 0.17, 16));
      fillPoly2D(ctx, pedBot, '#141816', '#2c332f', 1);
      fillPoly2D(ctx, pedTop, '#1f2522', rgbaStr(rgb, 0.75), 1.1);

      // 3) 하부 테이퍼드 전술 필라 (무관절 하체 실루엣: z = 0.09 → 0.82m)
      const cAnkle = atZ(0.09), cHip = atZ(0.82), cWaist = atZ(0.96), cShoulder = atZ(1.43);
      const [awx, awy] = contourVec(0.115, 0.095);
      const [hwx, hwy] = contourVec(0.155, 0.108);
      const [wwx, wwy] = contourVec(0.145, 0.102);
      const [swx, swy] = contourVec(0.245, 0.122);

      const lowerQuad = clipPolygon3D(cam, [
        [cAnkle[0] - awx, cAnkle[1] - awy, cAnkle[2]],
        [cAnkle[0] + awx, cAnkle[1] + awy, cAnkle[2]],
        [cHip[0] + hwx, cHip[1] + hwy, cHip[2]],
        [cHip[0] - hwx, cHip[1] - hwy, cHip[2]],
      ]);
      fillPoly2D(ctx, lowerQuad, '#1c211f', '#101312', 1.2);

      // 하체 중앙 입체 하이라이트 립
      const lowerLit = clipPolygon3D(cam, [
        [cAnkle[0] - awx * 0.15, cAnkle[1] - awy * 0.15, cAnkle[2]],
        [cAnkle[0] + awx * 0.72, cAnkle[1] + awy * 0.72, cAnkle[2]],
        [cHip[0] + hwx * 0.72, cHip[1] + hwy * 0.72, cHip[2]],
        [cHip[0] - hwx * 0.15, cHip[1] - hwy * 0.15, cHip[2]],
      ]);
      fillPoly2D(ctx, lowerLit, '#262d2a', null);

      // 4) 상부 V-테이퍼 유니폼 토르소 (z = 0.82 → 1.43m, 3톤 디렉셔널 셰이딩)
      const darkJersey = rgbaStr(shadeRgb(rgb, -0.26), 1);
      const midJersey = rgbaStr(rgb, 1);
      const litJersey = rgbaStr(shadeRgb(rgb, 0.24), 1);

      const torsoPoly = clipPolygon3D(cam, [
        [cHip[0] - hwx, cHip[1] - hwy, cHip[2]],
        [cHip[0] + hwx, cHip[1] + hwy, cHip[2]],
        [cWaist[0] + wwx, cWaist[1] + wwy, cWaist[2]],
        [cShoulder[0] + swx, cShoulder[1] + swy, cShoulder[2]],
        [cShoulder[0] - swx, cShoulder[1] - swy, cShoulder[2]],
        [cWaist[0] - wwx, cWaist[1] - wwy, cWaist[2]],
      ]);
      fillPoly2D(ctx, torsoPoly, darkJersey, '#101312', 1.35);

      const torsoLit = clipPolygon3D(cam, [
        [cHip[0] - hwx * 0.32, cHip[1] - hwy * 0.32, cHip[2]],
        [cHip[0] + hwx * 0.88, cHip[1] + hwy * 0.88, cHip[2]],
        [cWaist[0] + wwx * 0.88, cWaist[1] + wwy * 0.88, cWaist[2]],
        [cShoulder[0] + swx * 0.90, cShoulder[1] + swy * 0.90, cShoulder[2]],
        [cShoulder[0] - swx * 0.28, cShoulder[1] - swy * 0.28, cShoulder[2]],
        [cWaist[0] - wwx * 0.32, cWaist[1] - wwy * 0.32, cWaist[2]],
      ]);
      fillPoly2D(ctx, torsoLit, midJersey, null);

      // 어깨 상단 캡 타원 (위쪽 각도에서도 입체 두께 유지)
      const shCap = [];
      for (let i = 0; i < 16; i++) {
        const a = (i / 16) * Math.PI * 2;
        const ca = Math.cos(a) * 0.24, sa = Math.sin(a) * 0.12;
        shCap.push([
          cShoulder[0] + rx * ca + fx * sa,
          cShoulder[1] + ry * ca + fy * sa,
          cShoulder[2] + 0.015,
        ]);
      }
      fillPoly2D(ctx, clipPolygon3D(cam, shCap), litJersey, '#121514', 1.1);

      // 토르소 중앙 등번호 (마네킹이 충분히 크게 보일 때 깔끔하게 각인)
      const torsoCenter = project3D(cam, (cWaist[0] + cShoulder[0]) * 0.5, (cWaist[1] + cShoulder[1]) * 0.5, 1.16);
      if (torsoCenter.scale > 22 && Math.abs(rDot) > 0.42 && numberTxt) {
        const fontPx = clamp(Math.round(torsoCenter.scale * 0.24), 9, 16);
        ctx.font = `800 ${fontPx}px "Barlow Condensed", sans-serif`;
        ctx.fillStyle = 'rgba(255,255,255,0.92)';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(numberTxt), torsoCenter.sx, torsoCenter.sy);
      }

      // 5) 플로팅 조형 마네킹 헤드 (z = 1.53 → 1.75m, 무관절 아키텍처 실루엣)
      const headC = atZ(1.63);
      const hp = project3D(cam, headC[0], headC[1], headC[2]);
      if (hp.visible) {
        const hr = Math.max(2.6, 0.112 * hp.scale);
        ctx.beginPath();
        ctx.ellipse(hp.sx, hp.sy, hr * 0.92, hr * 1.06, 0, 0, Math.PI * 2);
        ctx.fillStyle = '#e7e9e4';
        ctx.fill();
        ctx.lineWidth = 1.25;
        ctx.strokeStyle = '#121514';
        ctx.stroke();

        // 헤드 상단 라이트 하이라이트
        ctx.beginPath();
        ctx.arc(hp.sx + hr * 0.22, hp.sy - hr * 0.25, hr * 0.34, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
      }

      // 6) 머리 위 브로드캐스트 네임플레이트 & 실시간 속도 태그 (비포커스 감광 시 생략)
      if (!dimmed) {
        const tagPos = project3D(cam, headC[0], headC[1], 1.93);
        if (tagPos.visible) {
          const isKey = focused || Boolean(saotRole);
          const tagTxt = numberTxt ? `${numberTxt}  ${label}` : label;
          ctx.font = `${isKey ? '800 12px' : '700 11px'} "Pretendard Variable", Pretendard, -apple-system, sans-serif`;
          const tw = ctx.measureText(tagTxt).width;
          const pw = tw + 16, ph = isKey ? 20 : 18;
          const px = clamp(tagPos.sx - pw / 2, 8, Math.max(8, cam.width - pw - 8));
          const py = Math.max(22, tagPos.sy - ph);

          roundRect(ctx, px, py, pw, ph, 3);
          ctx.fillStyle = '#111413';
          ctx.fill();
          ctx.lineWidth = isKey ? 1.5 : 1.1;
          ctx.strokeStyle = saotRole === 'attacker'
            ? '#c8f904'
            : saotRole === 'defender'
              ? '#38bdf8'
              : isKey
                ? '#ffffff'
                : rgbaStr(rgb, 0.85);
          ctx.stroke();

          // 좌측 팀 컬러 인덱스 바
          ctx.fillStyle = saotRole === 'attacker' ? '#c8f904' : color;
          ctx.fillRect(px + 1, py + 1, 3.5, ph - 2);

          ctx.fillStyle = '#ffffff';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(tagTxt, px + pw / 2 + 1.5, py + ph / 2 + 0.5);

          if (showSpeed && (sprinting || (isKey && kmh >= 4.0))) {
            const spTxt = `${kmh.toFixed(1)} KM/H`;
            ctx.font = '800 11px "Barlow Condensed", sans-serif';
            const sw = ctx.measureText(spTxt).width + 10, sh = 15;
            const sx = clamp(px + pw / 2 - sw / 2, 8, Math.max(8, cam.width - sw - 8));
            const sy = Math.max(4, py - sh - 3);
            roundRect(ctx, sx, sy, sw, sh, 2);
            ctx.fillStyle = sprinting || saotRole === 'attacker' ? '#c8f904' : '#1b201e';
            ctx.fill();
            ctx.fillStyle = sprinting || saotRole === 'attacker' ? '#10130e' : '#e4e8e5';
            ctx.fillText(spTxt, sx + sw / 2, sy + sh / 2 + 0.5);
          }
        }
      }

      ctx.restore();
    },
  };
}

/** 3D 풋살 공 (반지름 0.11m + 바운스 고도 분리 그림자) */
function makeBallRenderItem(cam, ball) {
  if (!ball.visible) return null;
  const bp = project3D(cam, ball.x, ball.y, ball.z);
  if (!bp.visible) return null;

  return {
    depth: bp.depth - 0.04,
    draw(ctx) {
      const sp = project3D(cam, ball.x + 0.05, ball.y + 0.04, 0.008);
      const r = clamp(0.125 * bp.scale, 3.6, 11);
      if (sp.visible) {
        const sr = r * clamp(1 - (ball.z - 0.11) * 0.6, 0.5, 1.05);
        ctx.beginPath();
        ctx.ellipse(sp.sx, sp.sy, sr * 1.15, sr * 0.65, 0, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(5,8,7,0.52)';
        ctx.fill();
      }
      ctx.beginPath();
      ctx.arc(bp.sx, bp.sy, r, 0, Math.PI * 2);
      ctx.fillStyle = '#f8faf7';
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#121514';
      ctx.stroke();

      // 풋살 공인구 그래픽 포인트 도트
      ctx.beginPath();
      ctx.arc(bp.sx - r * 0.24, bp.sy - r * 0.22, r * 0.28, 0, Math.PI * 2);
      ctx.fillStyle = '#1e2421';
      ctx.fill();
    },
  };
}

/**
 * EPL SAOT 수직 레이저 판독 월 (Painter 깊이 정렬과 자연스럽게 교차하도록 Y축 14개 슬라이스 분할)
 * - 월 뒤쪽 선수는 반투명 글래스 커튼 너머로 보이고, 라인을 돌파한 앞쪽 선수는 커튼 앞에 선명히 렌더링됨
 */
function makeSaotWallRenderItems(cam, W, snap, wallAlpha) {
  if (!snap || wallAlpha <= 0.01) return [];
  const items = [];
  const slices = 14;
  const yMin = -0.35, yMax = W + 0.35;
  const wallH = 2.35;
  const x = snap.defLineX;
  const isBreak = snap.status === 'BREAK';
  const mainRgb = isBreak ? [200, 249, 4] : [56, 189, 248];

  for (let k = 0; k < slices; k++) {
    const ya = lerp(yMin, yMax, k / slices);
    const yb = lerp(yMin, yMax, (k + 1) / slices);
    const mid = project3D(cam, x, (ya + yb) * 0.5, wallH * 0.45);
    if (!mid.visible) continue;

    items.push({
      depth: mid.depth,
      draw(ctx) {
        const quad = clipPolygon3D(cam, [
          [x, ya, 0], [x, yb, 0], [x, yb, wallH], [x, ya, wallH],
        ]);
        if (quad.length < 3) return;
        ctx.save();
        // 반투명 글래스 수직 평면
        fillPoly2D(ctx, quad, rgbaStr(mainRgb, 0.14 * wallAlpha), null);

        // 수직·수평 정밀 계측 격자선
        strokePolyline3D(ctx, cam, [[x, ya, 0], [x, ya, wallH]], rgbaStr(mainRgb, 0.30 * wallAlpha), 0.9);
        for (const hz of [0.6, 1.2, 1.8]) {
          strokePolyline3D(ctx, cam, [[x, ya, hz], [x, yb, hz]], rgbaStr(mainRgb, 0.24 * wallAlpha), 0.8);
        }
        // 상단 엣지 레이저 빔 & 바닥 접지 기준선
        strokePolyline3D(ctx, cam, [[x, ya, wallH], [x, yb, wallH]], rgbaStr(mainRgb, 0.92 * wallAlpha), 2.1);
        strokePolyline3D(ctx, cam, [[x, ya, 0.015], [x, yb, 0.015]], rgbaStr([255, 255, 255], 0.95 * wallAlpha), 2.6);
        ctx.restore();
      },
    });
  }

  // 공격자 리딩 엣지 수직 타겟 마커 폴 (침투 선수 위치에 세워지는 비교 기준선)
  const attX = snap.attLineX;
  const attY = snap.attPos[1];
  const attMid = project3D(cam, attX, attY, 1.1);
  if (attMid.visible) {
    items.push({
      depth: attMid.depth - 0.02,
      draw(ctx) {
        const col = isBreak ? `rgba(200,249,4,${(0.95 * wallAlpha).toFixed(3)})` : `rgba(255,255,255,${(0.88 * wallAlpha).toFixed(3)})`;
        strokePolyline3D(ctx, cam, [[attX, 0, 0.018], [attX, W, 0.018]], col, 2.0, [7, 5]);
        strokePolyline3D(ctx, cam, [[attX, attY, 0], [attX, attY, 2.15]], col, 2.2);
      },
    });
  }

  return items;
}

/** 바닥 위 수비 라인 ↔ 공격 라인 비교 밴드 및 거리 치수 표시 */
function drawSaotGroundZone(ctx, cam, W, snap, wallAlpha) {
  if (!snap || wallAlpha <= 0.01) return;
  const isBreak = snap.status === 'BREAK';
  const bandRgb = isBreak ? [200, 249, 4] : [56, 189, 248];
  const x0 = snap.defLineX, x1 = snap.attLineX;

  if (Math.abs(x1 - x0) > 0.04) {
    const band = clipPolygon3D(cam, [
      [x0, 0, 0.01], [x1, 0, 0.01], [x1, W, 0.01], [x0, W, 0.01],
    ]);
    fillPoly2D(ctx, band, rgbaStr(bandRgb, 0.16 * wallAlpha), null);

    // 빗금 해칭 스트라이프로 EPL 판독 밴드 질감 구현
    for (let y = 0.5; y < W; y += 1.1) {
      strokePolyline3D(ctx, cam, [[x0, y, 0.012], [x1, y, 0.012]], rgbaStr(bandRgb, 0.34 * wallAlpha), 1.0);
    }
  }

  // 공격 선수와 최종 수비수 각각에서 기준선으로 내려오는 포지션 연결선
  strokePolyline3D(
    ctx, cam,
    [[snap.defPos[0], snap.defPos[1], 0.02], [snap.defLineX, snap.defPos[1], 0.02]],
    `rgba(56,189,248,${(0.9 * wallAlpha).toFixed(3)})`, 2.0
  );
  strokePolyline3D(
    ctx, cam,
    [[snap.attPos[0], snap.attPos[1], 0.02], [snap.attLineX, snap.attPos[1], 0.02]],
    `rgba(200,249,4,${(0.95 * wallAlpha).toFixed(3)})`, 2.2
  );

  // 바닥 위 치수 화살표 라벨
  const callY = clamp((snap.attPos[1] + snap.defPos[1]) * 0.5, 1.4, W - 1.4);
  strokePolyline3D(
    ctx, cam,
    [[x0, callY, 0.03], [x1, callY, 0.03]],
    `rgba(255,255,255,${(0.92 * wallAlpha).toFixed(3)})`, 2.0
  );
  const midP = project3D(cam, (x0 + x1) * 0.5, callY, 0.12);
  if (midP.visible) {
    const sign = snap.margin >= 0 ? '+' : '';
    const txt = `${sign}${snap.margin.toFixed(2)} m`;
    ctx.save();
    ctx.globalAlpha = wallAlpha;
    ctx.font = '800 13px "Barlow Condensed", sans-serif';
    const tw = ctx.measureText(txt).width + 14;
    roundRect(ctx, midP.sx - tw / 2, midP.sy - 10, tw, 20, 2);
    ctx.fillStyle = isBreak ? '#c8f904' : '#111413';
    ctx.fill();
    ctx.strokeStyle = isBreak ? '#111413' : '#38bdf8';
    ctx.lineWidth = 1.3;
    ctx.stroke();
    ctx.fillStyle = isBreak ? '#111413' : '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(txt, midP.sx, midP.sy + 0.5);
    ctx.restore();
  }
}

/** 좌측 상단 에디토리얼 EPL SAOT / SHOT xG 판독 그래픽 카드 (이모지·네온 번짐 없음) */
function drawSaotHudCard(ctx, width, snap, wallAlpha, holdProgress, nameOf, P) {
  if (!snap || wallAlpha <= 0.02) return;
  const sh = snap.shot || null;
  const isBreak = sh ? sh.onTarget : snap.status === 'BREAK';
  const accent = isBreak ? '#c8f904' : '#38bdf8';
  const attName = P[snap.attackerId] ? nameOf(P[snap.attackerId]) : '-';
  const defName = snap.defenderId != null && P[snap.defenderId] ? nameOf(P[snap.defenderId]) : '수비 기준선';
  const passName = snap.passerId != null && P[snap.passerId] ? nameOf(P[snap.passerId]) : null;
  const sign = snap.margin >= 0 ? '+' : '';

  const cardW = Math.min(372, width - 28);
  const cardH = passName ? 106 : 90;
  const x = 14, y = 14;

  ctx.save();
  ctx.globalAlpha = clamp(wallAlpha * 1.08, 0, 1);

  roundRect(ctx, x, y, cardW, cardH, 3);
  ctx.fillStyle = 'rgba(15, 18, 17, 0.94)';
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = '#2f3632';
  ctx.stroke();

  // 좌측 5px 플랫 액센트 바
  ctx.fillStyle = accent;
  ctx.fillRect(x, y, 5, cardH);

  // 상단 킥커
  ctx.font = '800 11px "Barlow Condensed", sans-serif';
  ctx.fillStyle = accent;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(sh ? 'EPL SHOT & xG TELEMETRY' : 'SAOT TACTICAL LINE CHECK', x + 15, y + 10);

  // 우측 상단 수치 배지 (슈팅일 때는 xG, 라인 판독일 때는 m 마진)
  const mTxt = sh ? `${sh.xg.toFixed(2)} xG` : `${sign}${snap.margin.toFixed(2)} m`;
  ctx.font = '800 16px "Barlow Condensed", sans-serif';
  const mw = ctx.measureText(mTxt).width + 14;
  roundRect(ctx, x + cardW - mw - 12, y + 8, mw, 22, 2);
  ctx.fillStyle = accent;
  ctx.fill();
  ctx.fillStyle = '#10130e';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(mTxt, x + cardW - mw / 2 - 12, y + 19.5);

  // 메인 판독 헤드라인
  ctx.font = '800 18px "Pretendard Variable", Pretendard, -apple-system, sans-serif';
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(sh ? `${sh.outcomeKo}  ·  ${sh.kmh.toFixed(1)} km/h` : snap.verdictKo, x + 15, y + 28);

  // 세부 분석 메타
  ctx.font = '600 12px "Pretendard Variable", Pretendard, -apple-system, sans-serif';
  ctx.fillStyle = '#c5cbc7';
  if (sh) {
    ctx.fillText(`슈터: ${attName}  ·  거리 ${sh.dist}m (각도 ${sh.angleDeg}° · 블록 ${sh.blockers}명)`, x + 15, y + 55);
    if (passName) {
      ctx.fillStyle = '#959c98';
      ctx.fillText(`키패스 어시스트: ${passName} → ${attName}`, x + 15, y + 74);
    }
  } else {
    const spPart = snap.attKmh >= 3 ? ` (${snap.attKmh.toFixed(1)} km/h)` : '';
    ctx.fillText(`침투: ${attName}${spPart}  ·  최종 수비: ${defName}`, x + 15, y + 55);
    if (passName) {
      ctx.fillStyle = '#959c98';
      ctx.fillText(`패스 배급 타이밍: ${passName} → ${attName}`, x + 15, y + 74);
    }
  }

  // 프리즈 진행 바
  if (holdProgress != null && holdProgress > 0 && holdProgress < 1) {
    ctx.fillStyle = '#232825';
    ctx.fillRect(x + 5, y + cardH - 3, cardW - 5, 3);
    ctx.fillStyle = accent;
    ctx.fillRect(x + 5, y + cardH - 3, (cardW - 5) * clamp(holdProgress, 0, 1), 3);
  }

  ctx.restore();
}

// ============================================================================
// 5. 인터랙티브 3D 리플레이 컨트롤러 (프리셋·마우스 회전·자동 VAR 프리즈 시퀀스)
// ============================================================================
export function createReplay3DController({ R, brf, nameOf, numOf }) {
  const [L, W] = R.court, P = R.players, T = R.teams;
  const tc = brf.tactics;
  const sampler = createSplineSampler(R, brf);

  const camState = {
    preset: 'broadcast', // 'broadcast' | 'sideline' | 'endline' | 'follow' | 'orbit'
    target: [L / 2, W / 2, 0.45],
    yaw: 0,
    pitch: 0.56,
    dist: Math.max(23, L * 0.78),
    initialized: false,
  };

  let varAutoEnabled = true;
  // activeSeq: { seq, phase: 'approach'|'freeze'|'outro', freezeStartMs, outroStartMs }
  let activeSeq = null;
  let drag = null;

  function presetCameraGoal(t, selPid) {
    const ball = sampler.sampleBall(t);
    const focusSample = selPid != null && P[selPid] ? sampler.samplePlayer(selPid, t) : null;
    const fx = focusSample ? focusSample.x : ball.visible ? lerp(L / 2, ball.x, 0.42) : L / 2;
    const fy = focusSample ? focusSample.y : ball.visible ? lerp(W / 2, ball.y, 0.30) : W / 2;

    if (camState.preset === 'sideline') {
      return {
        target: [clamp(fx, L * 0.18, L * 0.82), W * 0.5, 0.55],
        yaw: 0,
        pitch: 0.34,
        dist: Math.max(21, L * 0.66),
      };
    }
    if (camState.preset === 'endline') {
      const lookRight = fx <= L * 0.5;
      return {
        target: [clamp(fx, L * 0.22, L * 0.78), W * 0.5, 0.55],
        yaw: lookRight ? -Math.PI / 2 : Math.PI / 2,
        pitch: 0.44,
        dist: Math.max(22, L * 0.72),
      };
    }
    if (camState.preset === 'follow') {
      const pid = selPid ?? 0;
      const ps = sampler.samplePlayer(pid, t);
      const h = ps.heading;
      // 질주 선수 대각선 뒤쪽에서 따라가는 대칭 로우 앵글 체이스 캠
      const chaseYaw = Math.atan2(-Math.cos(h) * 0.9, -Math.sin(h) * 0.85 + 0.32);
      return {
        target: [clamp(ps.x + Math.cos(h) * 2.2, 1, L - 1), clamp(ps.y + Math.sin(h) * 1.4, 1, W - 1), 0.75],
        yaw: chaseYaw,
        pitch: 0.38,
        dist: 14.5,
      };
    }
    // 기본 'broadcast' (중계석 3D 쿼터뷰: 공/선수를 부드럽게 패닝)
    const panX = clamp(fx, L * 0.26, L * 0.74);
    const panY = clamp(fy, W * 0.32, W * 0.68);
    return {
      target: [lerp(L / 2, panX, 0.50), lerp(W / 2, panY, 0.35), 0.45],
      yaw: (panX - L / 2) * -0.011,
      pitch: 0.56,
      dist: Math.max(25.5, L * 0.82),
    };
  }

  function setPreset(preset) {
    camState.preset = preset;
    if (activeSeq && activeSeq.phase === 'outro') activeSeq = null;
  }

  function setVarAuto(on) {
    varAutoEnabled = Boolean(on);
    if (!varAutoEnabled) activeSeq = null;
  }

  function clearDirector() {
    activeSeq = null;
  }

  function startHighlightSequence(ev) {
    if (!varAutoEnabled || !ev) {
      activeSeq = null;
      return null;
    }
    const seq = planHighlightDirector(R, brf, sampler, ev);
    if (!seq) return null;
    activeSeq = {
      seq,
      phase: 'approach',
      freezeStartMs: null,
      outroStartMs: null,
    };
    return seq;
  }

  /** 현재 시점 t에서 즉시 EPL SAOT 라인 판독 프리즈 & 측면 카메라 스윕 실행 */
  function triggerInstantVar(t, selPid, nowMs = performance.now()) {
    const snapshot = computeSaotSnapshot(R, brf, sampler, t, {
      attackerId: selPid != null ? selPid : undefined,
    });
    if (!snapshot) return null;
    activeSeq = {
      seq: {
        kind: 'manual',
        seekT: t,
        freezeT: t,
        endT: t + 2.0,
        sweepMs: 620,
        holdMs: 2100,
        outroMs: 650,
        snapshot,
      },
      phase: 'freeze',
      freezeStartMs: nowMs,
      outroStartMs: null,
      fromCam: {
        target: [...camState.target],
        yaw: camState.yaw,
        pitch: camState.pitch,
        dist: camState.dist,
      },
    };
    return snapshot;
  }

  /**
   * 매 애니메이션 프레임마다 시계 및 VAR 프리즈 상태를 갱신한다.
   * 반환값: { freezing: boolean, freezeT: number|null, saotAlpha: number, snapshot, holdProgress }
   */
  function stepDirector(simT, nowMs, isPlaying) {
    if (!activeSeq) {
      return { freezing: false, freezeT: null, saotAlpha: 0, snapshot: null, holdProgress: null };
    }
    const { seq } = activeSeq;

    if (activeSeq.phase === 'approach') {
      // 사용자가 타임라인을 전혀 다른 곳으로 옮겼다면 시퀀스 해제
      if (simT < seq.seekT - 1.0 || simT > seq.freezeT + 1.8) {
        activeSeq = null;
        return { freezing: false, freezeT: null, saotAlpha: 0, snapshot: null, holdProgress: null };
      }
      if (isPlaying && simT >= seq.freezeT) {
        activeSeq.phase = 'freeze';
        activeSeq.freezeStartMs = nowMs;
        activeSeq.fromCam = {
          target: [...camState.target],
          yaw: camState.yaw,
          pitch: camState.pitch,
          dist: camState.dist,
        };
      } else {
        return { freezing: false, freezeT: null, saotAlpha: 0, snapshot: seq.snapshot, holdProgress: null };
      }
    }

    if (activeSeq.phase === 'freeze') {
      const elapsed = Math.max(0, nowMs - activeSeq.freezeStartMs);
      const totalFreeze = seq.sweepMs + seq.holdMs;
      const sweepT = easeInOutCubic(clamp(elapsed / seq.sweepMs, 0, 1));
      const snap = seq.snapshot;
      const fc = activeSeq.fromCam || camState;

      camState.target = [
        lerp(fc.target[0], snap.camTarget[0], sweepT),
        lerp(fc.target[1], snap.camTarget[1], sweepT),
        lerp(fc.target[2], snap.camTarget[2], sweepT),
      ];
      camState.yaw = lerpAngle(fc.yaw, snap.camYaw, sweepT);
      camState.pitch = lerp(fc.pitch, snap.camPitch, sweepT);
      camState.dist = lerp(fc.dist, snap.camDist, sweepT);

      const wallAlpha = easeOutCubic(clamp((elapsed - seq.sweepMs * 0.32) / (seq.sweepMs * 0.68), 0, 1));
      const holdProgress = elapsed <= seq.sweepMs ? 0 : clamp((elapsed - seq.sweepMs) / seq.holdMs, 0, 1);

      if (elapsed >= totalFreeze) {
        activeSeq.phase = 'outro';
        activeSeq.outroStartMs = nowMs;
        return { freezing: false, freezeT: seq.freezeT, saotAlpha: 1, snapshot: snap, holdProgress: 1, justReleased: true };
      }
      return { freezing: true, freezeT: seq.freezeT, saotAlpha: wallAlpha, snapshot: snap, holdProgress };
    }

    if (activeSeq.phase === 'outro') {
      const elapsed = Math.max(0, nowMs - activeSeq.outroStartMs);
      if (elapsed >= seq.outroMs) {
        activeSeq = null;
        return { freezing: false, freezeT: null, saotAlpha: 0, snapshot: null, holdProgress: null };
      }
      const fade = 1 - easeOutCubic(clamp(elapsed / seq.outroMs, 0, 1));
      return { freezing: false, freezeT: null, saotAlpha: fade, snapshot: seq.snapshot, holdProgress: null };
    }

    return { freezing: false, freezeT: null, saotAlpha: 0, snapshot: null, holdProgress: null };
  }

  /** 캔버스 포인터 드래그 360° 회전 & 휠 줌 바인딩 */
  function attachInteraction(canvas, onChange) {
    const onDown = e => {
      if (e.button != null && e.button !== 0) return;
      drag = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        yaw: camState.yaw,
        pitch: camState.pitch,
      };
      canvas.setPointerCapture?.(e.pointerId);
    };
    const onMove = e => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.hypot(dx, dy) > 3) {
        if (activeSeq?.phase === 'outro') activeSeq = null;
        if (!activeSeq || activeSeq.phase !== 'freeze') {
          camState.preset = 'orbit';
          camState.yaw = normAngle(drag.yaw - dx * 0.0075);
          camState.pitch = clamp(drag.pitch + dy * 0.0055, 0.16, 1.36);
          onChange?.();
        }
      }
    };
    const onUp = e => {
      if (drag && e.pointerId === drag.id) {
        drag = null;
        canvas.releasePointerCapture?.(e.pointerId);
      }
    };
    const onWheel = e => {
      e.preventDefault();
      camState.dist = clamp(camState.dist + e.deltaY * 0.022, 10, 48);
      onChange?.();
    };

    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });

    return () => {
      canvas.removeEventListener('pointerdown', onDown);
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerup', onUp);
      canvas.removeEventListener('pointercancel', onUp);
      canvas.removeEventListener('wheel', onWheel);
    };
  }

  /** 메인 3D 캔버스 프레임 렌더링 */
  function render(canvas, t, dirState, opts = {}) {
    const w = canvas.clientWidth || canvas.width || 800;
    if (!w) return;
    const h = opts.height || Math.round(clamp(w * 0.54, 300, 520));
    const dpr = typeof devicePixelRatio !== 'undefined' ? Math.min(devicePixelRatio || 1, 2) : 1;
    const pw = Math.round(w * dpr), ph = Math.round(h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
      if (canvas.style) canvas.style.height = h + 'px';
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const sel = opts.sel ?? null;
    const show = opts.show || { spot: true, speed: true, trail: true, hull: false };

    // 프리셋 카메라 부드러운 추적 보간 (프리즈 중이 아닐 때)
    if (!dirState?.freezing && camState.preset !== 'orbit') {
      const goal = presetCameraGoal(t, sel);
      const k = camState.initialized ? 0.11 : 1.0;
      camState.target[0] = lerp(camState.target[0], goal.target[0], k);
      camState.target[1] = lerp(camState.target[1], goal.target[1], k);
      camState.target[2] = lerp(camState.target[2], goal.target[2], k);
      camState.yaw = lerpAngle(camState.yaw, goal.yaw, k);
      camState.pitch = lerp(camState.pitch, goal.pitch, k);
      camState.dist = lerp(camState.dist, goal.dist, k);
      camState.initialized = true;
    } else {
      camState.initialized = true;
    }

    // 측면 라인 뷰를 수동 선택했고 일시정지 상태라면 실시간 SAOT 보조 라인도 은은하게 표시
    let snap = dirState?.snapshot || null;
    let saotAlpha = dirState?.saotAlpha || 0;
    if (saotAlpha <= 0.01 && camState.preset === 'sideline' && !opts.isPlaying) {
      snap = computeSaotSnapshot(R, brf, sampler, t, { attackerId: sel ?? undefined });
      saotAlpha = 0.88;
    }

    const cam = buildCamera3D({
      target: camState.target,
      yaw: camState.yaw,
      pitch: camState.pitch,
      dist: camState.dist,
      width: w,
      height: h,
    });

    // 1) 3D 스타디움 코트 바닥 & 규격선
    drawStadiumPitch3D(ctx, cam, L, W);

    const frameIdx = clamp(Math.round(t / R.dt), 0, (R.ball.length / 2) - 1);

    // 2) 팀 대형 볼록 다각형 (바닥 투영)
    if (show.hull) {
      for (const tm of tc.teams) {
        const hull = tc.hulls[tm]?.[frameIdx];
        if (!hull || hull.length < 3) continue;
        const rgb = hexToRgb(T[tm]?.color || '#3ce093');
        const poly = clipPolygon3D(cam, hull.map(([hx, hy]) => [hx, hy, 0.018]));
        fillPoly2D(ctx, poly, rgbaStr(rgb, 0.17), rgbaStr(rgb, 0.78), 1.8);
      }
    }

    // 3) SAOT 바닥 수비↔공격 비교 밴드 (슈팅 시퀀스가 아닐 때) 또는 슈팅 xG 각도 콘
    if (snap && saotAlpha > 0.01 && !snap.shot) {
      drawSaotGroundZone(ctx, cam, W, snap, saotAlpha);
    }
    if (snap?.shot && saotAlpha > 0.01) {
      const sh = snap.shot;
      const halfG = Math.min(1.5, W * 0.16);
      const conePoly = clipPolygon3D(cam, [
        [sh.from[0], sh.from[1], 0.015],
        [sh.goalX, W / 2 - halfG, 0.015],
        [sh.goalX, W / 2 + halfG, 0.015],
      ]);
      fillPoly2D(ctx, conePoly, `rgba(200,249,4,${(0.18 * saotAlpha).toFixed(3)})`, `rgba(200,249,4,${(0.55 * saotAlpha).toFixed(3)})`, 1.4);
    }

    // 슈팅 탄도 레이저 궤적 (최근 1.4초 이내 발생 슈팅 또는 프리즈 중인 슈팅)
    for (const sh of brf.epl?.shots || []) {
      const age = t - sh.t;
      const isFrozenShot = saotAlpha > 0.05 && snap?.shot?.id === sh.id;
      if ((age >= -0.1 && age <= 1.35) || isFrozenShot) {
        const a = isFrozenShot ? saotAlpha : clamp(1 - Math.max(0, age) / 1.35, 0.2, 0.96);
        const targetY = clamp(sh.to[1], W / 2 - 2.4, W / 2 + 2.4);
        const targetZ = sh.onTarget ? 0.95 : 1.35;
        const shotArc = [];
        for (let k = 0; k <= 14; k++) {
          const u = k / 14;
          shotArc.push([
            lerp(sh.from[0], sh.goalX, u),
            lerp(sh.from[1], targetY, u),
            0.12 + u * targetZ + Math.sin(u * Math.PI) * 0.22,
          ]);
        }
        const beamCol = sh.onTarget ? `rgba(200,249,4,${a.toFixed(3)})` : `rgba(56,189,248,${a.toFixed(3)})`;
        strokePolyline3D(ctx, cam, [[sh.from[0], sh.from[1], 0.02], [sh.goalX, targetY, 0.02]], `rgba(255,255,255,${(a * 0.35).toFixed(3)})`, 1.5, [5, 4]);
        strokePolyline3D(ctx, cam, shotArc, beamCol, 3.2);
        const imp = project3D(cam, sh.goalX, targetY, 0.12 + targetZ);
        if (imp.visible) {
          ctx.save();
          ctx.strokeStyle = beamCol;
          ctx.lineWidth = 2.2;
          ctx.beginPath();
          ctx.arc(imp.sx, imp.sy, 7, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    // 4) 선수 이동 리본 궤적 & 패스 아크
    if (show.trail) {
      for (const p of P) {
        const focused = sel === p.id || snap?.attackerId === p.id;
        const dimmed = sel != null && sel !== p.id && !saotAlpha;
        if (dimmed) continue;
        const spanSec = focused ? 2.2 : 1.25;
        const steps = focused ? 18 : 10;
        const rgb = hexToRgb(T[p.team]?.color || '#3ce093');
        let prev = null;
        for (let s = steps; s >= 0; s--) {
          const ts = t - (spanSec * s) / steps;
          if (ts < 0) continue;
          const sp = sampler.samplePlayer(p.id, ts);
          if (sp.hidden) { prev = null; continue; }
          const cur = [sp.x, sp.y, 0.02];
          if (prev && Math.hypot(cur[0] - prev[0], cur[1] - prev[1]) < 3.2) {
            const frac = 1 - s / (steps + 1);
            strokePolyline3D(
              ctx, cam, [prev, cur],
              rgbaStr(rgb, frac * (focused ? 0.85 : 0.45)),
              1.2 + frac * (focused ? 2.8 : 1.6)
            );
          }
          prev = cur;
        }
      }
    }

    // 패스 연결 벡터 (최근 1.25초 내 패스 또는 SAOT 판독 대상 패스)
    for (const ps of R.passes || []) {
      const age = t - ps.t;
      const isSaotPass = saotAlpha > 0.1 && snap?.passerId === ps.from && snap?.attackerId === ps.to && Math.abs(age) <= 0.6;
      if ((age >= -0.15 && age <= 1.2) || isSaotPass) {
        const pa = sampler.samplePlayer(ps.from, ps.t);
        const pb = sampler.samplePlayer(ps.to, Math.min(R.duration, ps.t + 0.35));
        const a = isSaotPass ? saotAlpha : clamp(1 - Math.max(0, age) / 1.2, 0.15, 0.9);
        // 바닥 그림자 점선 + 살짝 솟은 입체 패스 아크
        strokePolyline3D(ctx, cam, [[pa.x, pa.y, 0.02], [pb.x, pb.y, 0.02]], `rgba(255,255,255,${(a * 0.32).toFixed(3)})`, 1.4, [6, 4]);
        const arcPts = [];
        const pDist = Math.hypot(pb.x - pa.x, pb.y - pa.y);
        const peakZ = Math.min(0.45, 0.08 + pDist * 0.026);
        for (let k = 0; k <= 12; k++) {
          const u = k / 12;
          arcPts.push([
            lerp(pa.x, pb.x, u),
            lerp(pa.y, pb.y, u),
            0.08 + Math.sin(u * Math.PI) * peakZ,
          ]);
        }
        strokePolyline3D(ctx, cam, arcPts, isSaotPass ? `rgba(200,249,4,${a.toFixed(3)})` : `rgba(255,255,255,${(a * 0.85).toFixed(3)})`, isSaotPass ? 2.6 : 2.0);
      }
    }

    // 5) 깊이 정렬(Painter's Algorithm) 3D 오브젝트 큐: 양쪽 골대 + 수직 레이저 월 슬라이스 + 마네킹 + 공
    const queue = [
      makeGoalRenderItem(cam, L, W, true),
      makeGoalRenderItem(cam, L, W, false),
      ...(snap?.shot ? [] : makeSaotWallRenderItems(cam, W, snap, saotAlpha)),
    ];

    for (const p of P) {
      const ps = sampler.samplePlayer(p.id, t);
      if (ps.hidden) continue;
      const saotRole = saotAlpha > 0.15
        ? (snap?.attackerId === p.id ? 'attacker' : snap?.defenderId === p.id ? 'defender' : null)
        : null;
      const focused = sel === p.id || Boolean(saotRole);
      const dimmed = show.spot && (
        saotAlpha > 0.35
          ? (!saotRole && snap?.passerId !== p.id)
          : (sel != null && sel !== p.id)
      );
      const item = makeMannequinRenderItem(cam, {
        x: ps.x,
        y: ps.y,
        heading: ps.heading,
        speed: ps.speed,
        kmh: ps.kmh,
        color: T[p.team]?.color || '#3ce093',
        label: nameOf(p),
        numberTxt: numOf(p),
        focused,
        dimmed,
        sprinting: ps.kmh >= 14.4,
        saotRole,
        showSpeed: show.speed,
      });
      if (item) queue.push(item);
    }

    const ballItem = makeBallRenderItem(cam, sampler.sampleBall(t));
    if (ballItem) queue.push(ballItem);

    // 먼 것(depth 큰 값)부터 가까운 것(depth 작은 값) 순서로 렌더링
    queue.sort((a, b) => b.depth - a.depth);
    for (const item of queue) item.draw(ctx);

    // 6) 상단 EPL SAOT 판독 결과 HUD 카드
    if (snap && saotAlpha > 0.02) {
      drawSaotHudCard(ctx, w, snap, saotAlpha, dirState?.holdProgress, nameOf, P);
    }

    // 7) 우측 하단 카메라 상태 인디케이터
    const camLabels = {
      broadcast: '3D BROADCAST CAM',
      sideline: 'SAOT LINE CAM',
      endline: 'BEHIND GOAL CAM',
      follow: 'PLAYER CHASE CAM',
      orbit: 'FREE 360° ORBIT',
    };
    const tagTxt = dirState?.freezing
      ? (snap?.shot ? 'VAR FREEZE · SHOT & xG ANALYSIS' : 'VAR FREEZE · SAOT LINE ANALYSIS')
      : `${camLabels[camState.preset] || '3D VIEW'} · 드래그 회전`;
    ctx.save();
    ctx.font = '700 11px "Barlow Condensed", "Pretendard Variable", sans-serif';
    const tw = ctx.measureText(tagTxt).width + 16;
    roundRect(ctx, w - tw - 12, h - 30, tw, 20, 2);
    ctx.fillStyle = 'rgba(15,18,17,0.82)';
    ctx.fill();
    ctx.strokeStyle = dirState?.freezing ? '#c8f904' : '#2e3431';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = dirState?.freezing ? '#c8f904' : '#a8b0ac';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(tagTxt, w - tw / 2 - 12, h - 19.5);
    ctx.restore();
  }

  return {
    sampler,
    get preset() { return camState.preset; },
    get varAutoEnabled() { return varAutoEnabled; },
    get isDirectorActive() { return Boolean(activeSeq); },
    setPreset,
    setVarAuto,
    clearDirector,
    startHighlightSequence,
    triggerInstantVar,
    stepDirector,
    attachInteraction,
    render,
  };
}

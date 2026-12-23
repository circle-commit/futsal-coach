// 선수 개인 매치 카드(1080×1440, 3:4 모바일·단톡방·스토리 공유용) 및
// 팀 전체 스쿼드 요약 포스터(1600×가변 높이, 단톡방 1장 공유용) PNG 렌더러.
// 외부 라이브러리 없이 순수 Canvas 2D로 그리며, 이모지·네온 번짐 없는 에디토리얼 스포츠 매치시트 톤을 유지한다.
import { drawCourt, fmtTime } from './court.js';
import { computeBriefing } from './briefing.js';

const FONT_UI = '"Pretendard Variable", Pretendard, -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Malgun Gothic", sans-serif';
const FONT_NUM = '"Barlow Condensed", "Pretendard Variable", sans-serif';

const enc = new TextEncoder(), MAX_BYTES = 240, EXT = '.png';
const cleanPart = s => Array.from(
  String(s ?? '').replace(/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim().replace(/\s+/g, '_')
).slice(0, 50).join('');
const cutBytes = (s, max) => {
  let out = '', n = 0;
  for (const ch of s) {
    n += enc.encode(ch).length;
    if (n > max) break;
    out += ch;
  }
  return out;
};

/** 개인 선수 카드 PNG 파일명 (UTF-8 240바이트 이내 안전 보장) */
export function playerCardFilename(session, playerName) {
  const date = cleanPart(session?.date) || '날짜없음';
  const title = cleanPart(session?.title) || '경기';
  const who = cleanPart(playerName) || '선수';
  const base = `풋살코치-선수카드-${date}-${who}-${title}`;
  return cutBytes(base, MAX_BYTES - enc.encode(EXT).length) + EXT;
}

/** 스쿼드 통합 포스터 PNG 파일명 (UTF-8 240바이트 이내 안전 보장) */
export function squadPosterFilename(session) {
  const date = cleanPart(session?.date) || '날짜없음';
  const title = cleanPart(session?.title) || '경기';
  const base = `풋살코치-스쿼드포스터-${date}-${title}`;
  return cutBytes(base, MAX_BYTES - enc.encode(EXT).length) + EXT;
}

// Safari/iOS/Node 어디서나 동일하게 동작하는 순수 JS 분리형 가우시안 근사 블러 히트맵 생성기
export function buildSmoothHeatData(paths, L, W, gx = 160) {
  const gy = Math.max(12, Math.round((gx * W) / L));
  let grid = new Float32Array(gx * gy);
  for (const p of paths) {
    for (let k = 0; k < p.length; k += 2) {
      if (p[k] == null || p[k + 1] == null) continue;
      const i = Math.floor((p[k] / L) * gx), j = Math.floor((p[k + 1] / W) * gy);
      if (i >= 0 && i < gx && j >= 0 && j < gy) grid[j * gx + i] += 1;
    }
  }
  // 3패스 분리형 박스 블러 (= 가우시안 근사, 해상도에 비례한 커널 반경)
  const rad = Math.max(3, Math.round(gx / 26));
  const tmp = new Float32Array(gx * gy);
  for (let pass = 0; pass < 3; pass++) {
    for (let y = 0; y < gy; y++) {
      const off = y * gx;
      for (let x = 0; x < gx; x++) {
        let s = 0, c = 0;
        for (let dx = -rad; dx <= rad; dx++) {
          const nx = x + dx;
          if (nx >= 0 && nx < gx) { s += grid[off + nx]; c++; }
        }
        tmp[off + x] = s / c;
      }
    }
    for (let x = 0; x < gx; x++) {
      for (let y = 0; y < gy; y++) {
        let s = 0, c = 0;
        for (let dy = -rad; dy <= rad; dy++) {
          const ny = y + dy;
          if (ny >= 0 && ny < gy) { s += tmp[ny * gx + x]; c++; }
        }
        grid[y * gx + x] = s / c;
      }
    }
  }
  let mx = 1e-6;
  for (let k = 0; k < grid.length; k++) if (grid[k] > mx) mx = grid[k];

  const rgba = new Uint8ClampedArray(gx * gy * 4);
  const lerp = (u, v, t) => Math.round(u + (v - u) * t);
  const floorA = 0.03;
  for (let k = 0; k < gx * gy; k++) {
    const a = Math.min(1, (grid[k] / mx) * 1.12);
    if (a <= floorA) continue;
    const u = (a - floorA) / (1 - floorA);
    let r, g, b;
    if (u < 0.48) {
      const t = u / 0.48;
      r = lerp(245, 239, t); g = lerp(188, 92, t); b = lerp(36, 28, t);
    } else {
      const t = (u - 0.48) / 0.52;
      r = lerp(239, 255, t); g = lerp(92, 236, t); b = lerp(28, 130, t);
    }
    rgba[k * 4] = r;
    rgba[k * 4 + 1] = g;
    rgba[k * 4 + 2] = b;
    rgba[k * 4 + 3] = Math.min(234, Math.round(Math.pow(u, 0.82) * 234));
  }
  return { width: gx, height: gy, data: rgba };
}

function makeCanvas(w, h, createCanvas) {
  if (typeof createCanvas === 'function') return createCanvas(w, h);
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  throw new Error('캔버스를 만들 수 없는 환경이에요.');
}

function heatLayerCanvas(paths, L, W, createCanvas) {
  const { width, height, data } = buildSmoothHeatData(paths, L, W, 160);
  const c = makeCanvas(width, height, createCanvas);
  const ctx = c.getContext('2d');
  if (typeof ImageData !== 'undefined') {
    ctx.putImageData(new ImageData(data, width, height), 0, 0);
  } else if (typeof ctx.createImageData === 'function') {
    const img = ctx.createImageData(width, height);
    img.data.set(data);
    ctx.putImageData(img, 0, 0);
  }
  return c;
}

function truncText(ctx, text, maxW) {
  const s = String(text ?? '');
  if (!maxW || ctx.measureText(s).width <= maxW) return s;
  let lo = 0, hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(s.slice(0, mid) + '…').width <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return s.slice(0, Math.max(1, lo)) + '…';
}

function drawBrandMark(ctx, x, y, w, h, color = '#c8f904') {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 2.4;
  ctx.strokeRect(x, y, w, h);
  ctx.beginPath();
  ctx.moveTo(x + w / 2, y);
  ctx.lineTo(x + w / 2, y + h);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(x + w / 2, y + h / 2, Math.min(w, h) * 0.22, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

function drawFittedPitch(ctx, boxX, boxY, boxW, boxH, L, W, heatCv, marker, createCanvas) {
  const aspect = (L + 2) / (W + 2);
  let drawW = boxW, drawH = boxW / aspect;
  if (drawH > boxH) {
    drawH = boxH;
    drawW = boxH * aspect;
  }
  const px = Math.round(boxX + (boxW - drawW) / 2);
  const py = Math.round(boxY + (boxH - drawH) / 2);
  const pitchW = Math.max(80, Math.round(drawW));

  const sub = makeCanvas(pitchW, Math.max(50, Math.round(drawH)), createCanvas);
  const sctx = sub.getContext('2d');
  const { X, s, pad, h: realH } = drawCourt(sctx, pitchW, L, W);
  if (heatCv) sctx.drawImage(heatCv, pad, pad, L * s, W * s);

  if (marker) {
    const mx = X(marker.pos[0]), my = X(marker.pos[1]), rad = Math.max(9, Math.round(pitchW * 0.017));
    sctx.beginPath();
    sctx.arc(mx, my, rad + 4, 0, Math.PI * 2);
    sctx.fillStyle = 'rgba(18, 20, 19, 0.45)';
    sctx.fill();
    sctx.beginPath();
    sctx.arc(mx, my, rad, 0, Math.PI * 2);
    sctx.fillStyle = marker.color || '#1f8fe0';
    sctx.fill();
    sctx.lineWidth = 2.4;
    sctx.strokeStyle = '#ffffff';
    sctx.stroke();
    if (marker.code) {
      sctx.fillStyle = '#ffffff';
      sctx.font = `800 ${Math.max(10, Math.round(rad * 0.92))}px ${FONT_NUM}`;
      sctx.textAlign = 'center';
      sctx.textBaseline = 'middle';
      sctx.fillText(marker.code, mx, my + 0.5);
    }
  }

  ctx.drawImage(sub, px, py, pitchW, Math.round(realH));
  ctx.strokeStyle = '#141615';
  ctx.lineWidth = 2;
  ctx.strokeRect(px, py, pitchW, Math.round(realH));
  return { x: px, y: py, w: pitchW, h: Math.round(realH) };
}

/** 세션·명단·이전 기록으로부터 카드 렌더링에 필요한 통합 컨텍스트 생성 */
export function prepareCardContext({ session, kids = [], groupLabel = '', allSessions = [] }) {
  if (!session?.result?.players?.length) throw new Error('선수 기록이 없는 경기예요.');
  const R = session.result;
  const brf = computeBriefing(R, {
    assign: session.assign,
    currentSessionId: session.id,
    currentDate: session.date,
    historySessions: allSessions,
  });
  const kidMap = new Map((kids || []).map(k => [k.id, k.name]));
  const nameOf = p => kidMap.get(session.assign?.[p.id]) || p.label;
  const rankMap = new Map();
  [...R.players].sort((a, b) => b.distance - a.distance).forEach((p, idx) => rankMap.set(p.id, idx + 1));
  return { session, R, brf, nameOf, groupLabel: String(groupLabel || ''), rankMap };
}

/**
 * 개인 선수 매치 카드 캔버스 생성 (1080 × 1440 px, 3:4 세로형).
 * opts.createCanvas: Node 단위 테스트용 커스텀 캔버스 팩토리(생략 시 브라우저 Canvas).
 */
export function renderPlayerCardCanvas(cardCtx, playerId, opts = {}) {
  const { session, R, brf, nameOf, groupLabel, rankMap } = cardCtx;
  const p = R.players[playerId];
  if (!p) throw new Error('선택한 선수를 찾을 수 없어요.');
  const pf = brf.profiles[playerId], rt = pf.ratings;
  const [L, W] = R.court;
  const teamName = R.teams[p.team]?.name || '팀';
  const teamCol = R.teams[p.team]?.color || '#1f8fe0';
  const playerName = nameOf(p);
  const rank = rankMap.get(p.id) || 1;
  const isElite = rt.ovr >= 86;

  const CW = 1080, CH = 1440, M = 36, IW = CW - 2 * M;
  const canvas = makeCanvas(CW, CH, opts.createCanvas);
  const ctx = canvas.getContext('2d');

  // 1) 에디토리얼 초크 지면 & 메인 시트
  ctx.fillStyle = '#f2f1ec';
  ctx.fillRect(0, 0, CW, CH);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(M, M, IW, CH - 2 * M - 48);

  // 상단 팀 유니폼 컬러 스트라이프 (16px)
  ctx.fillStyle = teamCol;
  ctx.fillRect(M, M, IW, 16);

  // 2) 상단 매스트헤드 바 (카본 블랙)
  const topY = M + 16, topH = 74;
  ctx.fillStyle = '#121413';
  ctx.fillRect(M, topY, IW, topH);
  drawBrandMark(ctx, M + 32, topY + 24, 36, 26, '#c8f904');
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#ffffff';
  ctx.font = `800 30px ${FONT_NUM}`;
  ctx.fillText('FUTSAL COACH', M + 82, topY + 38);
  ctx.fillStyle = '#6f7571';
  ctx.font = `700 20px ${FONT_NUM}`;
  ctx.fillText('/  PLAYER MATCH REPORT', M + 252, topY + 38);

  const dateStr = String(session.date || '').replaceAll('-', '.');
  ctx.textAlign = 'right';
  ctx.fillStyle = '#c8f904';
  ctx.font = `800 24px ${FONT_NUM}`;
  ctx.fillText(`${dateStr}  ·  ${fmtTime(R.duration)}`, CW - M - 32, topY + 38);

  // 3) 선수 프로필 & OVR 헤더 블록
  const heroY = topY + topH, heroH = 216;
  const ovrX = M + 36, ovrY = heroY + 28, ovrS = 160;
  ctx.fillStyle = isElite ? '#c8f904' : '#121413';
  ctx.fillRect(ovrX, ovrY, ovrS, ovrS);
  if (!isElite) {
    ctx.fillStyle = teamCol;
    ctx.fillRect(ovrX, ovrY, 10, ovrS);
  }
  ctx.strokeStyle = '#141615';
  ctx.lineWidth = 3;
  ctx.strokeRect(ovrX, ovrY, ovrS, ovrS);

  ctx.textAlign = 'center';
  ctx.fillStyle = isElite ? '#10130e' : '#ffffff';
  ctx.font = `italic 800 84px ${FONT_NUM}`;
  ctx.fillText(String(rt.ovr), ovrX + ovrS / 2 + (isElite ? 0 : 3), ovrY + 72);
  ctx.font = `800 28px ${FONT_NUM}`;
  ctx.fillStyle = isElite ? '#252a12' : '#c8f904';
  ctx.fillText(pf.position.code, ovrX + ovrS / 2 + (isElite ? 0 : 3), ovrY + 132);

  // 우측 선수명·소속·포지션
  const infoX = ovrX + ovrS + 34, maxInfoW = CW - M - 36 - infoX;
  ctx.textAlign = 'left';
  ctx.fillStyle = '#5c605c';
  ctx.font = `700 21px ${FONT_UI}`;
  const matchMeta = [groupLabel, session.title].filter(Boolean).join('  ·  ');
  ctx.fillText(truncText(ctx, matchMeta, maxInfoW - 140), infoX, ovrY + 22);

  // 활동량 순위 배지 (우측 상단)
  const rkTxt = `활동량 #${String(rank).padStart(2, '0')}`;
  ctx.font = `800 21px ${FONT_NUM}`;
  const rkW = ctx.measureText(rkTxt).width + 24;
  const rkX = CW - M - 36 - rkW, rkY = ovrY + 4;
  ctx.fillStyle = rank === 1 ? '#c8f904' : '#f2f1ec';
  ctx.fillRect(rkX, rkY, rkW, 34);
  ctx.strokeStyle = '#141615';
  ctx.lineWidth = 2;
  ctx.strokeRect(rkX, rkY, rkW, 34);
  ctx.fillStyle = '#121413';
  ctx.textAlign = 'center';
  ctx.fillText(rkTxt, rkX + rkW / 2, rkY + 18);

  // 큰 선수 이름
  ctx.textAlign = 'left';
  ctx.fillStyle = '#121413';
  ctx.font = `800 56px ${FONT_UI}`;
  ctx.fillText(truncText(ctx, playerName, maxInfoW), infoX, ovrY + 86);

  // 팀 스워치 + 포지션 역할
  ctx.fillStyle = teamCol;
  ctx.fillRect(infoX, ovrY + 132, 18, 18);
  ctx.strokeStyle = '#141615';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(infoX, ovrY + 132, 18, 18);
  ctx.fillStyle = '#262927';
  ctx.font = `700 24px ${FONT_UI}`;
  ctx.fillText(truncText(ctx, `${teamName}  ·  ${pf.position.role}`, maxInfoW - 30), infoX + 28, ovrY + 141);

  ctx.fillStyle = '#141615';
  ctx.fillRect(M, heroY + heroH, IW, 2);

  // 4) 플레이 스타일 아키타입 & 개인 신기록(PB) 배지 바 (카본 블록)
  const archY = heroY + heroH + 2, archH = 106;
  ctx.fillStyle = '#181b19';
  ctx.fillRect(M, archY, IW, archH);
  ctx.fillStyle = '#c8f904';
  ctx.fillRect(M, archY, 10, archH);

  ctx.textAlign = 'left';
  ctx.fillStyle = '#c8f904';
  ctx.font = `800 17px ${FONT_NUM}`;
  ctx.fillText('PLAYSTYLE ARCHETYPE', M + 36, archY + 26);

  const badgeTxt = pf.growth?.[0]?.text || '';
  let badgeW = 0;
  if (badgeTxt) {
    ctx.font = `700 19px ${FONT_UI}`;
    badgeW = Math.min(390, ctx.measureText(badgeTxt).width + 30);
    const bx = CW - M - 32 - badgeW, by = archY + 30;
    ctx.fillStyle = pf.growth[0].type === 'pb' ? '#c8f904' : '#2a302d';
    ctx.fillRect(bx, by, badgeW, 44);
    ctx.fillStyle = pf.growth[0].type === 'pb' ? '#10130e' : '#ffffff';
    ctx.textAlign = 'center';
    ctx.fillText(truncText(ctx, badgeTxt, badgeW - 20), bx + badgeW / 2, by + 23);
  }

  ctx.textAlign = 'left';
  ctx.fillStyle = '#ffffff';
  ctx.font = `800 27px ${FONT_UI}`;
  const archMaxW = IW - 76 - (badgeW ? badgeW + 24 : 0);
  ctx.fillText(truncText(ctx, `${pf.archetype.tag}  —  ${pf.archetype.desc}`, archMaxW), M + 36, archY + 68);

  // 5) 중앙 2단 스위스 그리드: 좌측 5대 능력치 바 | 우측 6대 실측 기록
  const midY = archY + archH, midH = 382, splitX = M + Math.round(IW * 0.48);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(M, midY, IW, midH);
  ctx.fillStyle = '#d6d4cb';
  ctx.fillRect(splitX, midY, 2, midH);
  ctx.fillStyle = '#141615';
  ctx.fillRect(M, midY + midH, IW, 2);

  // 5-A) 좌측 EPL / EA FC 6대 공식 능력치
  ctx.textAlign = 'left';
  ctx.fillStyle = '#5c605c';
  ctx.font = `800 18px ${FONT_NUM}`;
  ctx.fillText('EPL PERFORMANCE ATTRIBUTES', M + 36, midY + 32);

  const ep = pf.epl || {};
  const bars = [
    ['PAC', '스피드', rt.pac],
    ['SHO', '슈팅·위협', rt.sho ?? rt.spr],
    ['PAS', '패스·전개', rt.pas],
    ['DRI', '드리블', rt.dri],
    ['DEF', '수비·압박', rt.def ?? rt.sta],
    ['PHY', '피지컬', rt.phy ?? rt.sta],
  ];
  bars.forEach(([code, kor, val], idx) => {
    const ry = midY + 72 + idx * 51;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#121413';
    ctx.font = `800 23px ${FONT_NUM}`;
    ctx.fillText(code, M + 36, ry);
    ctx.fillStyle = '#5c605c';
    ctx.font = `700 17px ${FONT_UI}`;
    ctx.fillText(kor, M + 84, ry);

    const barX = M + 162, barW = splitX - barX - 78, barH = 13;
    ctx.fillStyle = '#eae8e1';
    ctx.fillRect(barX, ry - barH / 2, barW, barH);
    ctx.fillStyle = val >= 88 ? '#121413' : teamCol;
    ctx.fillRect(barX, ry - barH / 2, Math.round((val / 100) * barW), barH);
    if (val >= 88) {
      ctx.fillStyle = '#c8f904';
      ctx.fillRect(barX + Math.max(0, Math.round((val / 100) * barW) - 10), ry - barH / 2, 10, barH);
    }

    ctx.textAlign = 'right';
    ctx.fillStyle = '#121413';
    ctx.font = `italic 800 32px ${FONT_NUM}`;
    ctx.fillText(String(val), splitX - 26, ry + 1);
  });

  // 5-B) 우측 2×3 EPL 실측 텔레메트리 격자
  const rightW = CW - M - splitX, cellW = rightW / 2, cellH = midH / 3;
  const stats = [
    ['활동 거리 · 페이스', `${Math.round(p.distance)}m · ${rt.mPerMin}m/분`, ''],
    ['최고 스피드', `${rt.kmh.toFixed(1)}`, 'km/h'],
    ['슈팅 · 기대득점(xG)', `${ep.shots || 0}회 · ${(ep.xg || 0).toFixed(2)} xG`, ''],
    ['패스 성공 · 라인돌파', `${ep.passAccPct ?? 0}% · ${(ep.lineBreakingPasses || 0) + (ep.progressivePasses || 0)}전진`, ''],
    ['볼 리커버리 · 압박', `${ep.recoveries || 0}탈취 · ${ep.pressingActions || 0}압박`, ''],
    ['스프린트 · 가감속', `${p.sprints}회 · ${(ep.accelerations || 0) + (ep.decelerations || 0)}버스트`, ''],
  ];
  stats.forEach(([lab, numStr, unit], idx) => {
    const col = idx % 2, row = Math.floor(idx / 2);
    const cx0 = splitX + col * cellW, cy0 = midY + row * cellH;
    if (col === 1) { ctx.fillStyle = '#e2e0d8'; ctx.fillRect(cx0, cy0, 1.5, cellH); }
    if (row > 0) { ctx.fillStyle = '#e2e0d8'; ctx.fillRect(splitX, cy0, rightW, 1.5); }

    ctx.textAlign = 'left';
    ctx.fillStyle = '#5c605c';
    ctx.font = `700 18px ${FONT_UI}`;
    ctx.fillText(lab, cx0 + 28, cy0 + 34);

    ctx.fillStyle = '#121413';
    const bigFont = unit ? `italic 800 48px ${FONT_NUM}` : `800 34px ${FONT_NUM}`;
    ctx.font = bigFont;
    ctx.fillText(numStr, cx0 + 28, cy0 + 84);
    if (unit) {
      const nw = ctx.measureText(numStr).width;
      ctx.fillStyle = '#5c605c';
      ctx.font = `700 21px ${FONT_UI}`;
      ctx.fillText(unit, cx0 + 36 + nw, cy0 + 86);
    }
  });

  // 6) 하단 개인 히트맵 & 평균 포지션 코트
  const botY = midY + midH + 2, botEnd = CH - M - 48, botH = botEnd - botY;
  ctx.fillStyle = '#f8f7f3';
  ctx.fillRect(M, botY, IW, botH);

  ctx.textAlign = 'left';
  ctx.fillStyle = '#121413';
  ctx.font = `800 20px ${FONT_NUM}`;
  ctx.fillText('MATCH HEATMAP & AVERAGE POSITION', M + 36, botY + 34);

  const partnerTxt = pf.bestPartner
    ? `주요 패스 파트너: ${nameOf(R.players[pf.bestPartner.partnerId])} (${pf.bestPartner.count}회)  ·  커버 면적: ${pf.coverArea} m²`
    : `활동 커버 면적: ${pf.coverArea} m²  ·  코트 규격: ${L}×${W}m`;
  ctx.textAlign = 'right';
  ctx.fillStyle = '#5c605c';
  ctx.font = `700 18px ${FONT_UI}`;
  ctx.fillText(truncText(ctx, partnerTxt, IW - 420), CW - M - 36, botY + 34);

  const heatCv = heatLayerCanvas([p.path], L, W, opts.createCanvas);
  drawFittedPitch(
    ctx,
    M + 36, botY + 60, IW - 72, botH - 84,
    L, W, heatCv,
    { pos: pf.meanPos, color: teamCol, code: pf.position.code },
    opts.createCanvas,
  );

  // 외곽 프레임 보더
  ctx.strokeStyle = '#141615';
  ctx.lineWidth = 3;
  ctx.strokeRect(M, M, IW, CH - 2 * M - 48);

  // 7) 최하단 크레딧 바
  const footY = CH - M - 18;
  ctx.textAlign = 'left';
  ctx.fillStyle = '#5c605c';
  ctx.font = `700 17px ${FONT_NUM}`;
  ctx.fillText(`COURT ${L} × ${W} M  ·  DRONE PERFORMANCE TELEMETRY`, M + 4, footY);
  ctx.textAlign = 'right';
  ctx.fillStyle = '#121413';
  ctx.font = `800 18px ${FONT_NUM}`;
  ctx.fillText('FUTSAL COACH', CW - M - 4, footY);

  return canvas;
}

/**
 * 단톡방 1장 공유용 매치 스쿼드 통합 포스터 캔버스 생성 (1600 × 가변 높이).
 * 상단에 경기 제목 + 부문별 1위 스코어보드를 배치하고, 아래에 출전 선수 전원의 미니 매치 카드를 4열 그리드로 배열한다.
 */
export function renderSquadPosterCanvas(cardCtx, opts = {}) {
  const { session, R, brf, nameOf, groupLabel, rankMap } = cardCtx;
  const P = R.players, [L, W] = R.court;
  const cols = Math.min(4, Math.max(2, P.length <= 3 ? P.length : 4));
  const rows = Math.ceil(P.length / cols);

  const CW = 1600, M = 40, GAP = 20;
  const headH = 250;
  const cardW = (CW - 2 * M - (cols - 1) * GAP) / cols;
  const cardH = 440;
  const CH = M + headH + 28 + rows * cardH + (rows - 1) * GAP + 58 + M;

  const canvas = makeCanvas(CW, CH, opts.createCanvas);
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#f2f1ec';
  ctx.fillRect(0, 0, CW, CH);

  // 1) 상단 매치 포스터 & 부문별 1위 스코어보드 블록
  ctx.fillStyle = '#121413';
  ctx.fillRect(M, M, CW - 2 * M, headH);
  ctx.strokeStyle = '#141615';
  ctx.lineWidth = 3;
  ctx.strokeRect(M, M, CW - 2 * M, headH);

  drawBrandMark(ctx, M + 32, M + 28, 36, 26, '#c8f904');
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#c8f904';
  ctx.font = `800 22px ${FONT_NUM}`;
  ctx.fillText('FUTSAL COACH  /  SQUAD MATCH SUMMARY', M + 80, M + 41);

  const leftW = 680;
  ctx.fillStyle = '#ffffff';
  ctx.font = `800 44px ${FONT_UI}`;
  ctx.fillText(truncText(ctx, session.title || '경기 리포트', leftW), M + 32, M + 108);

  const metaLine = [
    groupLabel,
    String(session.date || '').replaceAll('-', '.'),
    `경기 시간 ${fmtTime(R.duration)}`,
    `코트 ${L}×${W}m`,
    `출전 ${P.length}명`,
  ].filter(Boolean).join('  ·  ');
  ctx.fillStyle = '#a7ada9';
  ctx.font = `600 20px ${FONT_UI}`;
  ctx.fillText(truncText(ctx, metaLine, leftW), M + 32, M + 164);

  // 팀별 합산 활동량
  const teamLine = R.teams.map((t, ti) => {
    const ps = P.filter(x => x.team === ti);
    const km = (ps.reduce((a, x) => a + x.distance, 0) / 1000).toFixed(2);
    return `${t.name} ${ps.length}명 (${km}km)`;
  }).join('   /   ');
  ctx.fillStyle = '#c8f904';
  ctx.font = `700 19px ${FONT_UI}`;
  ctx.fillText(truncText(ctx, teamLine, leftW), M + 32, M + 206);

  // 우측 2×2 리더 스코어보드
  const sbX = M + 740, sbW = CW - M - sbX, sbCellW = sbW / 2, sbCellH = headH / 2;
  const topDist = [...P].sort((a, b) => b.distance - a.distance)[0];
  const topSpd = [...P].sort((a, b) => b.topSpeed - a.topSpeed)[0];
  const topSpr = [...P].sort((a, b) => b.sprints - a.sprints)[0];
  const duo = brf.topDuo;
  const leaders = [
    { label: '최다 활동량', who: nameOf(topDist), val: `${Math.round(topDist.distance)} m`, volt: false },
    { label: '최고 스피드 기록', who: nameOf(topSpd), val: `${(topSpd.topSpeed * 3.6).toFixed(1)} km/h`, volt: true },
    { label: '최다 전력질주', who: nameOf(topSpr), val: `${topSpr.sprints}회`, volt: false },
    {
      label: '최다 패스 호흡',
      who: duo ? `${nameOf(P[duo.playerA])} ↔ ${nameOf(P[duo.playerB])}` : '집계 중',
      val: duo ? `${duo.count}회 연결` : `${R.passes.length}패스`,
      volt: false,
    },
  ];
  leaders.forEach((ld, idx) => {
    const col = idx % 2, row = Math.floor(idx / 2);
    const lx = sbX + col * sbCellW, ly = M + row * sbCellH;
    ctx.fillStyle = ld.volt ? '#c8f904' : '#191c1a';
    ctx.fillRect(lx, ly, sbCellW, sbCellH);
    ctx.strokeStyle = '#2d322f';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(lx, ly, sbCellW, sbCellH);

    ctx.textAlign = 'left';
    ctx.fillStyle = ld.volt ? '#2b3016' : '#969c98';
    ctx.font = `700 16px ${FONT_UI}`;
    ctx.fillText(ld.label, lx + 22, ly + 28);

    ctx.fillStyle = ld.volt ? '#10130e' : '#ffffff';
    ctx.font = `800 24px ${FONT_UI}`;
    ctx.fillText(truncText(ctx, ld.who, sbCellW - 44), lx + 22, ly + 62);

    ctx.fillStyle = ld.volt ? '#10130e' : '#c8f904';
    ctx.font = `italic 800 32px ${FONT_NUM}`;
    ctx.fillText(ld.val, lx + 22, ly + 98);
  });

  // 2) 선수별 미니 카드 그리드 (활동 거리 순)
  const sorted = [...P].sort((a, b) => b.distance - a.distance);
  const gridY = M + headH + 28;

  sorted.forEach((p, idx) => {
    const col = idx % cols, row = Math.floor(idx / cols);
    const x = M + col * (cardW + GAP), y = gridY + row * (cardH + GAP);
    const pf = brf.profiles[p.id], rt = pf.ratings;
    const tc = R.teams[p.team]?.color || '#1f8fe0';
    const rk = rankMap.get(p.id) || idx + 1;

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x, y, cardW, cardH);
    ctx.fillStyle = tc;
    ctx.fillRect(x, y, cardW, 10);
    ctx.strokeStyle = '#141615';
    ctx.lineWidth = 2.5;
    ctx.strokeRect(x, y, cardW, cardH);

    // 순위 + 선수명 + OVR 배지
    const rkBoxW = 42, rkBoxH = 30;
    ctx.fillStyle = rk === 1 ? '#c8f904' : '#121413';
    ctx.fillRect(x + 18, y + 22, rkBoxW, rkBoxH);
    ctx.fillStyle = rk === 1 ? '#10130e' : '#ffffff';
    ctx.textAlign = 'center';
    ctx.font = `italic 800 22px ${FONT_NUM}`;
    ctx.fillText(String(rk).padStart(2, '0'), x + 18 + rkBoxW / 2, y + 38);

    // 우측 OVR + 포지션
    const ovrBoxW = 78;
    ctx.fillStyle = rt.ovr >= 86 ? '#c8f904' : '#f2f1ec';
    ctx.fillRect(x + cardW - 18 - ovrBoxW, y + 20, ovrBoxW, 34);
    ctx.strokeStyle = '#141615';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x + cardW - 18 - ovrBoxW, y + 20, ovrBoxW, 34);
    ctx.fillStyle = '#121413';
    ctx.font = `800 22px ${FONT_NUM}`;
    ctx.fillText(`${rt.ovr} ${pf.position.code}`, x + cardW - 18 - ovrBoxW / 2, y + 38);

    ctx.textAlign = 'left';
    ctx.fillStyle = '#121413';
    ctx.font = `800 25px ${FONT_UI}`;
    ctx.fillText(truncText(ctx, nameOf(p), cardW - 160), x + 70, y + 37);

    // 칭호 줄
    ctx.fillStyle = '#5c605c';
    ctx.font = `700 15px ${FONT_UI}`;
    ctx.fillText(truncText(ctx, `${R.teams[p.team]?.name || ''} · ${pf.archetype.tag}`, cardW - 36), x + 18, y + 72);

    // 2×2 핵심 수치
    const gTop = y + 94, gH = 124;
    ctx.fillStyle = '#e2e0d8';
    ctx.fillRect(x + 18, gTop, cardW - 36, 1.5);
    ctx.fillRect(x + 18, gTop + gH / 2, cardW - 36, 1);
    ctx.fillRect(x + 18, gTop + gH, cardW - 36, 1.5);
    ctx.fillRect(x + cardW / 2, gTop, 1, gH);

    const ep = pf.epl || {};
    const cells = [
      ['활동 거리', `${Math.round(p.distance)} m`],
      ['최고 스피드', `${rt.kmh.toFixed(1)} km/h`],
      ['패스 / 전진', `${ep.passAccPct ?? 0}% · ${(ep.lineBreakingPasses || 0) + (ep.progressivePasses || 0)}회`],
      ['슈팅·xG / 탈취', `${(ep.xg || 0).toFixed(2)}xG · ${ep.recoveries || 0}탈취`],
    ];
    cells.forEach(([cl, cv], ci) => {
      const cx0 = x + (ci % 2 === 0 ? 18 : cardW / 2 + 12);
      const cy0 = gTop + (ci < 2 ? 0 : gH / 2);
      ctx.fillStyle = '#5c605c';
      ctx.font = `600 13.5px ${FONT_UI}`;
      ctx.fillText(cl, cx0, cy0 + 18);
      ctx.fillStyle = '#121413';
      ctx.font = `italic 800 26px ${FONT_NUM}`;
      ctx.fillText(cv, cx0, cy0 + 45);
    });

    // 미니 히트맵 코트
    const heatCv = heatLayerCanvas([p.path], L, W, opts.createCanvas);
    drawFittedPitch(
      ctx,
      x + 18, gTop + gH + 14, cardW - 36, cardH - (gTop - y + gH + 28),
      L, W, heatCv,
      { pos: pf.meanPos, color: tc, code: '' },
      opts.createCanvas,
    );
  });

  // 하단 크레딧
  const footY = CH - M - 12;
  ctx.textAlign = 'left';
  ctx.fillStyle = '#5c605c';
  ctx.font = `700 17px ${FONT_NUM}`;
  ctx.fillText(`FUTSAL COACH  ·  DRONE MATCH TELEMETRY  ·  ${String(session.date || '').replaceAll('-', '.')}`, M + 2, footY);
  ctx.textAlign = 'right';
  ctx.fillStyle = '#121413';
  ctx.font = `800 17px ${FONT_NUM}`;
  ctx.fillText(`TOTAL ${P.length} PLAYERS`, CW - M - 2, footY);

  return canvas;
}

async function waitFonts() {
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 600))]);
  }
}

export function canvasToPngBlob(canvas) {
  if (typeof canvas.convertToBlob === 'function') return canvas.convertToBlob({ type: 'image/png' });
  return new Promise((res, rej) => {
    canvas.toBlob(b => (b ? res(b) : rej(new Error('PNG 이미지를 생성하지 못했어요.'))), 'image/png');
  });
}

export async function downloadPngCanvas(canvas, filename) {
  const blob = await canvasToPngBlob(canvas);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2500);
  return blob;
}

/** 브라우저 원클릭 다운로드: 개인 선수 카드 1장 */
export async function exportPlayerCardPng(params, playerId) {
  await waitFonts();
  const cardCtx = params.R ? params : prepareCardContext(params);
  const name = cardCtx.nameOf(cardCtx.R.players[playerId]);
  const filename = playerCardFilename(cardCtx.session, name);
  const cv = renderPlayerCardCanvas(cardCtx, playerId);
  await downloadPngCanvas(cv, filename);
  return filename;
}

/** 브라우저 원클릭 다운로드: 스쿼드 통합 포스터 1장 */
export async function exportSquadPosterPng(params) {
  await waitFonts();
  const cardCtx = params.R ? params : prepareCardContext(params);
  const filename = squadPosterFilename(cardCtx.session);
  const cv = renderSquadPosterCanvas(cardCtx);
  await downloadPngCanvas(cv, filename);
  return filename;
}

/** 브라우저 일괄 다운로드: 출전 선수 전원의 개인 카드 PNG 순차 저장 */
export async function exportAllPlayerCardsPng(params, { onProgress, delayMs = 140 } = {}) {
  await waitFonts();
  const cardCtx = params.R ? params : prepareCardContext(params);
  const sorted = [...cardCtx.R.players].sort((a, b) => b.distance - a.distance);
  const files = [];
  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i];
    onProgress?.(i + 1, sorted.length, cardCtx.nameOf(p));
    const fname = await exportPlayerCardPng(cardCtx, p.id);
    files.push(fname);
    if (i + 1 < sorted.length && delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
  }
  return files;
}

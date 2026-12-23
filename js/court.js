// 코트·히트맵 그리기 (m 좌표 → 캔버스)
export function fit(c, w, h) {
  const r = devicePixelRatio || 1;
  c.width = Math.round(w * r); c.height = Math.round(h * r);
  c.style.height = h + 'px';
  const x = c.getContext('2d'); x.setTransform(r, 0, 0, r, 0, 0);
  return x;
}
export const courtHeight = (w, L, W) => (w * (W + 2)) / (L + 2); // 둘레 1m 여백

/** 코트를 그리고 m→px 변환을 돌려준다 (매트 투톤 잔디 + 초크 라인) */
export function drawCourt(ctx, w, L, W) {
  const pad = w / (L + 2), s = (w - 2 * pad) / L, h = W * s + 2 * pad;
  ctx.fillStyle = '#143826'; ctx.fillRect(0, 0, w, h);
  ctx.save(); ctx.translate(pad, pad); ctx.scale(s, s);

  // 매트 투톤 잔디 스트라이프
  const stripes = 10, sw = L / stripes;
  for (let i = 0; i < stripes; i++) {
    ctx.fillStyle = i % 2 === 0 ? '#1b4b33' : '#20553a';
    ctx.fillRect(i * sw, 0, sw + 0.02, W);
  }

  // 코트 라인
  const cr = Math.min(3, W * 0.15);
  ctx.strokeStyle = 'rgba(244, 243, 238, 0.86)'; ctx.lineWidth = 1.8 / s;
  ctx.strokeRect(0, 0, L, W);
  ctx.beginPath(); ctx.moveTo(L / 2, 0); ctx.lineTo(L / 2, W); ctx.stroke();
  ctx.beginPath(); ctx.arc(L / 2, W / 2, cr, 0, Math.PI * 2); ctx.stroke();
  ctx.fillStyle = 'rgba(244, 243, 238, 0.9)';
  ctx.beginPath(); ctx.arc(L / 2, W / 2, Math.max(2.4 / s, 0.15), 0, Math.PI * 2); ctx.fill();

  const r = Math.min(6, W * 0.3, L * 0.15), off = 1.5 * Math.min(1, W / 20), H = Math.PI / 2;
  for (const [gx, dir] of [[0, 1], [L, -1]]) {
    const ccw = dir < 0;
    ctx.beginPath();
    ctx.arc(gx, W / 2 - off, r, -H, ccw ? -Math.PI : 0, ccw);
    ctx.lineTo(gx + dir * r, W / 2 + off);
    ctx.arc(gx, W / 2 + off, r, ccw ? Math.PI : 0, H, ccw);
    ctx.stroke();
    ctx.fillStyle = 'rgba(244, 243, 238, 0.78)';
    ctx.beginPath(); ctx.arc(gx + dir * r, W / 2, Math.max(2 / s, 0.12), 0, Math.PI * 2); ctx.fill();
    const gw = 0.55, x0 = gx - (dir > 0 ? gw : 0);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.16)'; ctx.fillRect(x0, W / 2 - off, gw, 2 * off);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)'; ctx.strokeRect(x0, W / 2 - off, gw, 2 * off);
    ctx.strokeStyle = 'rgba(244, 243, 238, 0.86)';
  }
  ctx.restore();
  return { X: m => pad + m * s, s, pad, h };
}

/** 머문 곳 밀도 → 에디토리얼 웜 앰버·버밀리온 히트맵 캔버스. paths: [x0,y0,x1,y1,...] 배열들 */
export function heatCanvas(paths, L, W) {
  const gx = 140, gy = Math.max(10, Math.round((gx * W) / L)), g = new Float32Array(gx * gy);
  for (const p of paths) for (let k = 0; k < p.length; k += 2) {
    if (p[k] == null) continue;
    const i = Math.floor((p[k] / L) * gx), j = Math.floor((p[k + 1] / W) * gy);
    if (i >= 0 && i < gx && j >= 0 && j < gy) g[j * gx + i]++;
  }
  const raw = new OffscreenCanvas(gx, gy), rc = raw.getContext('2d'), rd = rc.createImageData(gx, gy);
  let mx = 1; g.forEach(v => { if (v > mx) mx = v; });
  g.forEach((v, k) => { rd.data[k * 4 + 3] = Math.min(255, (v / mx) * 255 * 3); });
  rc.putImageData(rd, 0, 0);
  const c = document.createElement('canvas'); c.width = gx; c.height = gy;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.filter = 'blur(3px)'; x.drawImage(raw, 0, 0); x.filter = 'none';
  const b = x.getImageData(0, 0, gx, gy); let m2 = 1;
  for (let k = 3; k < b.data.length; k += 4) m2 = Math.max(m2, b.data[k]);
  const lerp = (u, v, t) => Math.round(u + (v - u) * t);
  for (let k = 0; k < gx * gy; k++) {
    const a = b.data[k * 4 + 3] / m2;
    if (a <= 0.04) { b.data.set([0, 0, 0, 0], k * 4); continue; }
    let r, gg, bl;
    if (a < 0.5) {
      const t = (a - 0.04) / 0.46;
      r = lerp(245, 239, t); gg = lerp(188, 92, t); bl = lerp(36, 28, t);
    } else {
      const t = (a - 0.5) / 0.5;
      r = lerp(239, 255, t); gg = lerp(92, 236, t); bl = lerp(28, 130, t);
    }
    b.data.set([r, gg, bl, Math.min(232, Math.round(54 + Math.pow(a, 0.82) * 176))], k * 4);
  }
  x.putImageData(b, 0, 0);
  return c;
}

export const fmtTime = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// 픽셀 처리 (순수 함수). 브라우저 워커와 node 도구가 같이 쓴다.
// 프레임은 RGBA Uint8ClampedArray(w*h*4), 색상은 H 0~360, S·V 0~255.

// 4점 대응으로 3x3 호모그래피 (src → dst). 코트 모서리(px) ↔ 실제 좌표(m)
export function homography(src, dst) {
  const A = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  for (let c = 0; c < 8; c++) { // 가우스 소거
    let p = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]];
    if (Math.abs(A[c][c]) < 1e-12) throw new Error('코트 모서리 4점이 한 줄 위에 있어요');
    for (let r = 0; r < 8; r++) if (r !== c) {
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 9; k++) A[r][k] -= f * A[c][k];
    }
  }
  return [...A.map((r, i) => r[8] / r[i]), 1];
}
export function applyH(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
}

export function hsv(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) h = mx === r ? 60 * (((g - b) / d) % 6) : mx === g ? 60 * ((b - r) / d + 2) : 60 * ((r - g) / d + 4);
  if (h < 0) h += 360;
  return [h, mx ? (d / mx) * 255 : 0, mx];
}
const inHue = (h, [lo, hi]) => (lo <= hi ? h >= lo && h <= hi : h >= lo || h <= hi); // lo>hi면 0°를 넘어가는 범위(분홍·빨강)

// 여러 프레임의 픽셀별 중앙값 = 움직이는 사람이 지워진 빈 코트
export function medianBackground(frames) {
  const n = frames.length, len = frames[0].length, out = new Uint8ClampedArray(len), buf = new Uint8Array(n);
  for (let i = 0; i < len; i++) {
    if ((i & 3) === 3) { out[i] = 255; continue; }
    for (let k = 0; k < n; k++) buf[k] = frames[k][i];
    buf.sort();
    out[i] = buf[n >> 1];
  }
  return out;
}

// ---------- classical-v3: 드론 미세 흔들림(드리프트) 정수 픽셀 정합 ----------
/** 코트 네 모서리와 긴 변 중점 주변의 정합 기준점들 (화면 안쪽으로 여유를 둔 좌표) */
export function cornerAnchors(corners, w, h, pad = 28) {
  if (!Array.isArray(corners) || corners.length !== 4) return [];
  const clamp = (v, hi) => Math.round(Math.max(pad, Math.min(hi - 1 - pad, v)));
  const mids = [[(corners[0][0] + corners[1][0]) / 2, (corners[0][1] + corners[1][1]) / 2],
    [(corners[2][0] + corners[3][0]) / 2, (corners[2][1] + corners[3][1]) / 2]];
  return [...corners, ...mids]
    .filter(() => w > 2 * pad + 8 && h > 2 * pad + 8)
    .map(([x, y]) => [clamp(x, w), clamp(y, h)]);
}

/** ref(배경·기준 장면)의 기준점들이 frame에서 몇 px 밀렸는지([dx, dy]) 추정. 대비가 없는 단색 패치는 건너뜀 */
export function estimateShift(ref, frame, w, h, anchors, win = 18, search = 7) {
  if (!anchors?.length) return [0, 0];
  const dxs = [], dys = [];
  for (const [cx, cy] of anchors) {
    if (cx - win - search < 0 || cy - win - search < 0 || cx + win + search >= w || cy + win + search >= h) continue;
    let zeroSad = 0, best = Infinity, bx = 0, by = 0, contrast = 0;
    for (let y = cy - win; y <= cy + win; y += 3) {
      for (let x = cx - win; x <= cx + win; x += 3) {
        const p = (y * w + x) * 4, pr = p + 12;
        contrast += Math.abs(ref[p] - ref[pr]) + Math.abs(ref[p + 1] - ref[pr + 1]);
      }
    }
    if (contrast < 400) continue; // 선·모서리가 없는 평탄한 영역은 제외
    for (let dy = -search; dy <= search; dy++) {
      for (let dx = -search; dx <= search; dx++) {
        let sad = 0;
        for (let y = cy - win; y <= cy + win; y += 3) {
          const rRow = y * w, fRow = (y + dy) * w;
          for (let x = cx - win; x <= cx + win; x += 3) {
            const p1 = (rRow + x) * 4, p2 = (fRow + x + dx) * 4;
            sad += Math.abs(ref[p1] - frame[p2]) + Math.abs(ref[p1 + 1] - frame[p2 + 1]) + Math.abs(ref[p1 + 2] - frame[p2 + 2]);
          }
        }
        if (dx === 0 && dy === 0) zeroSad = sad;
        if (sad < best || (sad === best && Math.hypot(dx, dy) < Math.hypot(bx, by))) { best = sad; bx = dx; by = dy; }
      }
    }
    if (best < zeroSad * 0.92) { dxs.push(bx); dys.push(by); } else { dxs.push(0); dys.push(0); }
  }
  if (!dxs.length) return [0, 0];
  dxs.sort((a, b) => a - b); dys.sort((a, b) => a - b);
  return [dxs[dxs.length >> 1], dys[dys.length >> 1]];
}

/** frame에서 (dx, dy)만큼 밀린 장면을 기준 좌표계로 되돌린 새 버퍼: out(x, y) = frame(x + dx, y + dy) */
export function shiftFrame(frame, w, h, dx, dy) {
  if (!dx && !dy) return frame;
  const out = new Uint8ClampedArray(frame.length);
  for (let y = 0; y < h; y++) {
    const sy = Math.max(0, Math.min(h - 1, y + dy)), rOut = y * w * 4, rSrc = sy * w * 4;
    for (let x = 0; x < w; x++) {
      const sx = Math.max(0, Math.min(w - 1, x + dx)), p = rOut + x * 4, q = rSrc + sx * 4;
      out[p] = frame[q]; out[p + 1] = frame[q + 1]; out[p + 2] = frame[q + 2]; out[p + 3] = 255;
    }
  }
  return out;
}

/** 드론 흔들림을 첫 장면(또는 가운데 장면) 기준으로 맞춘 뒤 중앙값 배경 생성 (classical-v3) */
export function alignedMedianBackground(frames, w, h, corners) {
  const anchors = cornerAnchors(corners, w, h);
  if (!anchors.length || frames.length < 2) return medianBackground(frames);
  const ref = frames[0];
  const aligned = frames.map((f, i) => {
    if (i === 0) return f;
    const [dx, dy] = estimateShift(ref, f, w, h, anchors);
    return shiftFrame(f, w, h, dx, dy);
  });
  return medianBackground(aligned);
}

// 정사각 커널 팽창/침식. 가로·세로를 따로 돌며 창 안의 1 개수를 센다 (O(픽셀))
export function morph(mask, w, h, r, dilate) {
  if (r <= 0) return mask;
  const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const o = y * w; let s = 0;
    for (let x = 0; x < Math.min(r, w); x++) s += mask[o + x];
    for (let x = 0; x < w; x++) {
      if (x + r < w) s += mask[o + x + r];
      if (x - r - 1 >= 0) s -= mask[o + x - r - 1];
      const n = Math.min(w - 1, x + r) - Math.max(0, x - r) + 1;
      tmp[o + x] = dilate ? (s > 0 ? 1 : 0) : (s === n ? 1 : 0);
    }
  }
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let y = 0; y < Math.min(r, h); y++) s += tmp[y * w + x];
    for (let y = 0; y < h; y++) {
      if (y + r < h) s += tmp[(y + r) * w + x];
      if (y - r - 1 >= 0) s -= tmp[(y - r - 1) * w + x];
      const n = Math.min(h - 1, y + r) - Math.max(0, y - r) + 1;
      out[y * w + x] = dilate ? (s > 0 ? 1 : 0) : (s === n ? 1 : 0);
    }
  }
  return out;
}

// 8방향 연결 덩어리 번호 매기기
export function components(mask, w, h) {
  const lab = new Int32Array(w * h), stack = new Int32Array(w * h);
  let n = 0;
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || lab[i]) continue;
    lab[i] = ++n; let sp = 0; stack[sp++] = i;
    while (sp) {
      const p = stack[--sp], x = p % w, y = (p - x) / w;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const q = ny * w + nx;
        if (mask[q] && !lab[q]) { lab[q] = n; stack[sp++] = q; }
      }
    }
  }
  return { lab, n };
}

// 코트(여유 pad m 포함) 안쪽만 1인 마스크
export function courtMask(Hpx2m, w, h, L, W, pad) {
  const m = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const [u, v] = applyH(Hpx2m, x, y);
    m[y * w + x] = u > -pad && u < L + pad && v > -pad && v < W + pad ? 1 : 0;
  }
  return m;
}

// 배경과 다른(=움직이는) 픽셀
export function foreground(frame, bg, roi, w, h, thr, openR) {
  const fg = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    if (!roi[i]) continue;
    const d = Math.max(Math.abs(frame[p] - bg[p]), Math.abs(frame[p + 1] - bg[p + 1]), Math.abs(frame[p + 2] - bg[p + 2]));
    fg[i] = d > thr ? 1 : 0;
  }
  return morph(morph(fg, w, h, openR, false), w, h, openR, true); // 열기: 라인 떨림·잡티 제거
}

// 붙은 같은 팀 덩어리 나누기 (classical-v2): 덩어리 안 그 팀 색 픽셀이 몸 크기의 ratio배 이상이면 k = round(픽셀 ÷ 몸 크기)명(2~maxK)으로 보고
// 그 팀 색 픽셀을 k-평균으로 나눈 후보를 함께 낸다. 나눈 조각이 몸 크기의 minPart배보다 작으면 k를 줄인다(팔·자세로 커진 한 아이를 둘로 만들지 않게).
// 후보를 실제로 쓸지는 추적 단계가 정한다: 팀이 모자라고, 그 덩어리를 이어 온 트랙이 있고, 그 트랙이 혼자서도 큰 사람이 아닐 때만 (track.js runTeamV2)
export const SPLIT = Object.freeze({ ratio: 1.6, maxK: 4, minPart: 0.5 });

// 결정적 k-평균: 덩어리 중심에서 가장 먼 점, 그다음 이미 고른 점들에서 가장 먼 점… 을 시작점으로 10번 반복 (같으면 번호 작은 쪽)
function kmeans2(xs, ys, k) {
  const n = xs.length; let cx = 0, cy = 0;
  for (let i = 0; i < n; i++) { cx += xs[i]; cy += ys[i]; }
  cx /= n; cy /= n;
  const C = []; let bi = 0, bv = -1;
  for (let i = 0; i < n; i++) { const d = (xs[i] - cx) ** 2 + (ys[i] - cy) ** 2; if (d > bv) { bv = d; bi = i; } }
  C.push([xs[bi], ys[bi]]);
  while (C.length < k) {
    bi = 0; bv = -1;
    for (let i = 0; i < n; i++) { let m = Infinity; for (const c of C) m = Math.min(m, (xs[i] - c[0]) ** 2 + (ys[i] - c[1]) ** 2); if (m > bv) { bv = m; bi = i; } }
    C.push([xs[bi], ys[bi]]);
  }
  const lab = new Int32Array(n);
  for (let it = 0; it < 10; it++) {
    for (let i = 0; i < n; i++) { let b = 0, d0 = Infinity; for (let j = 0; j < C.length; j++) { const d = (xs[i] - C[j][0]) ** 2 + (ys[i] - C[j][1]) ** 2; if (d < d0) { d0 = d; b = j; } } lab[i] = b; }
    const S = C.map(() => [0, 0, 0]);
    for (let i = 0; i < n; i++) { S[lab[i]][0] += xs[i]; S[lab[i]][1] += ys[i]; S[lab[i]][2]++; }
    S.forEach((s, j) => { if (s[2]) C[j] = [s[0] / s[2], s[1] / s[2]]; });
  }
  const sz = C.map(() => 0); for (let i = 0; i < n; i++) sz[lab[i]]++;
  return C.map((c, j) => ({ x: c[0], y: c[1], n: sz[j] })).filter(c => c.n > 0);
}

// 팀 색 덩어리: 픽셀마다 팀을 정하고 조끼 조각을 한 사람으로 묶어, 덩어리마다 남길 팀 검출을 고른다 (detect·bodySizes가 같이 씀)
function teamBlobs(frame, cfg) {
  const { w, h, teams } = cfg, N = w * h;
  const fg = foreground(frame, cfg.bg, cfg.roi, w, h, cfg.thr, cfg.openR);
  const T = teams.length, teamOf = new Int8Array(N).fill(-1), any = new Uint8Array(N), white = new Uint8Array(N);
  for (let i = 0, p = 0; i < N; i++, p += 4) {
    if (!fg[i]) continue;
    const [H, S, V] = hsv(frame[p], frame[p + 1], frame[p + 2]);
    if (V > 60) {
      // 범위 안에 드는 팀 중 색 중심이 가장 가까운 팀 (파랑 조끼 그늘 vs 연보라 옷처럼 범위가 겹칠 때)
      let best = -1, bd = Infinity;
      for (let t = 0; t < T; t++) {
        const tm = teams[t];
        if (!inHue(H, tm.hue) || S < tm.sat[0] || S > tm.sat[1]) continue;
        const dh = (((H - tm.mid[0] + 540) % 360) - 180) / 15, ds = (S - tm.mid[1]) / 60, d = dh * dh + ds * ds;
        if (d < bd) { bd = d; best = t; }
      }
      if (best >= 0) { teamOf[i] = best; any[i] = 1; }
    }
    if (S < 60 && V > 170) white[i] = 1;
  }
  // 조끼 조각을 한 사람으로 묶고, 붙어 있는 다른 팀 선수는 색별로 따로 센다
  const { lab, n } = components(morph(any, w, h, cfg.joinR, true), w, h);
  const cnt = new Float64Array((n + 1) * T), sx = new Float64Array((n + 1) * T), sy = new Float64Array((n + 1) * T);
  for (let i = 0; i < N; i++) {
    const t = teamOf[i]; if (t < 0) continue;
    const k = lab[i] * T + t; cnt[k]++; sx[k] += i % w; sy[k] += (i / w) | 0;
  }
  const kept = []; // 남길 팀 검출 { t, n: 색 픽셀 수, x, y, key: 덩어리×팀 } (players에 들어갈 순서 그대로)
  for (let l = 1; l <= n; l++) {
    let top = 0; for (let t = 0; t < T; t++) top = Math.max(top, cnt[l * T + t]);
    // 한 덩어리 안의 적은 쪽 색은 옷 가장자리·그늘일 가능성이 커서, 큰 쪽의 30% 이상이고
    // 중심이 떨어져 있을 때(=실제로 두 아이가 붙어 있을 때)만 따로 센다
    const keep = [];
    for (let t = 0; t < T; t++) {
      const k = l * T + t;
      if (cnt[k] >= cfg.minPx && cnt[k] >= 0.3 * top) keep.push({ t, n: cnt[k], x: sx[k] / cnt[k], y: sy[k] / cnt[k], key: k });
    }
    keep.sort((a, b) => b.n - a.n);
    const near = 2.5 * cfg.joinR; // 약 0.4m
    keep.forEach((c, i) => { if (keep.slice(0, i).every(o => Math.hypot(o.x - c.x, o.y - c.y) > near)) kept.push(c); });
  }
  return { fg, white, teamOf, lab, T, kept };
}

// 큰 덩어리(몸 크기 ratio배 이상)의 나누기 후보: [[팀, players[팀]에서의 번호, [[x,y],…]], …] (덩어리 번호 순)
function splitBlobs(kept, teamOf, lab, T, w, N, bodyPx) {
  const big = new Map(), seen = new Array(T).fill(0);
  for (const c of kept) {
    const j = seen[c.t]++, s1 = bodyPx[c.t];
    if (s1 > 0 && c.n >= SPLIT.ratio * s1) big.set(c.key, { c, j, k: Math.min(SPLIT.maxK, Math.max(2, Math.round(c.n / s1))) });
  }
  if (!big.size) return [];
  const pts = new Map([...big.keys()].map(k => [k, { xs: [], ys: [] }])); // 큰 덩어리만 그 팀 색 픽셀을 모은다
  for (let i = 0; i < N; i++) { const t = teamOf[i]; if (t < 0) continue; const q = pts.get(lab[i] * T + t); if (q) { q.xs.push(i % w); q.ys.push((i / w) | 0); } }
  const out = [];
  for (const [key, { c, j, k }] of [...big.entries()].sort((a, b) => a[0] - b[0])) {
    const { xs, ys } = pts.get(key);
    for (let kk = k; kk >= 2; kk--) {
      const parts = kmeans2(xs, ys, kk);
      if (parts.length === kk && parts.every(p => p.n >= SPLIT.minPart * bodyPx[c.t])) {
        out.push([c.t, j, parts.sort((a, b) => a.x - b.x || a.y - b.y).map(p => [p.x, p.y])]);
        break;
      }
    }
  }
  return out;
}

/** 팀별 몸 크기(조끼 색 픽셀 수): 영상 전체에서 고르게 고른 장면들(배경을 만든 30장)에서, 그 팀 검출 수가 가장 흔한 수(=인원)인
 * 장면들의 검출 색 픽셀 수 중앙값. 팀이 안 보이면 0(나누지 않음). cfg = setup(...).det (배경 포함) */
export function bodySizes(frames, cfg) {
  const T = cfg.teams.length, per = Array.from({ length: T }, () => []);
  for (const f of frames) {
    const by = Array.from({ length: T }, () => []);
    for (const c of teamBlobs(f, cfg).kept) by[c.t].push(c.n);
    by.forEach((l, t) => per[t].push(l));
  }
  return per.map(lists => {
    const freq = new Map(); for (const l of lists) freq.set(l.length, (freq.get(l.length) || 0) + 1);
    let mode = 0, best = -1;
    for (const [len, c] of [...freq].sort((a, b) => a[0] - b[0])) if (c > best || (c === best && len > mode)) { best = c; mode = len; } // 같으면 큰 수
    const ns = lists.filter(l => l.length === mode).flat().sort((a, b) => a - b);
    return mode > 0 && ns.length ? ns[ns.length >> 1] : 0;
  });
}

export const REID_DIM = 28;

/**
 * 회전 불변 동심원(3링 × 8채널) 비조끼 외형 + 체형 비율 Re-ID 특징 벡터 (길이 28, L2 정규화).
 * - 드론 수직 탑뷰(-70°~-90°)에서 선수가 360° 어느 방향으로 돌거나 뛰어도 불변인 동심원 링(머리/어깨, 소매/바지, 다리/양말/신발) 사용
 * - 같은 팀 전원이 공유하는 조끼 픽셀(teamOf === myTeam)을 색상 히스토그램에서 분리해 하의·신발·소매·피부 노출(반바지 여부)·머리색 차이를 극대화
 * - 인접 선수가 가까울 때는 보로노이(Voronoi) 최근접 중심 게이팅으로 상대방 신발·다리 픽셀 섞임을 차단
 */
export function extractPlayerReID(frame, fg, teamOf, w, h, ppm, centers, myIdx, myTeam) {
  const [cx, cy] = centers[myIdx];
  const rad = Math.max(8, Math.round(0.92 * (ppm || 30))), r2Max = rad * rad;
  const x0 = Math.max(0, Math.floor(cx - rad)), x1 = Math.min(w - 1, Math.ceil(cx + rad));
  const y0 = Math.max(0, Math.floor(cy - rad)), y1 = Math.min(h - 1, Math.ceil(cy + rad));

  const near = [];
  const nearLim2 = (2.1 * rad) ** 2;
  for (let k = 0; k < centers.length; k++) {
    if (k === myIdx) continue;
    const dx = centers[k][0] - cx, dy = centers[k][1] - cy;
    if (dx * dx + dy * dy <= nearLim2) near.push(centers[k]);
  }

  const hist = new Float32Array(24), ringCnt = [0, 0, 0];
  let totFg = 0, nonBibFg = 0, ring2Fg = 0, sumV = 0;

  for (let y = y0; y <= y1; y++) {
    const dy = y - cy, dy2 = dy * dy, rowOff = y * w;
    for (let x = x0; x <= x1; x++) {
      const idx = rowOff + x;
      if (!fg[idx]) continue;
      const dx = x - cx, d2 = dx * dx + dy2;
      if (d2 > r2Max) continue;
      let mine = true;
      for (let k = 0; k < near.length; k++) {
        const ndx = x - near[k][0], ndy = y - near[k][1];
        if (ndx * ndx + ndy * ndy < d2 - 1e-3) { mine = false; break; }
      }
      if (!mine) continue;

      const rn = Math.sqrt(d2) / rad;
      const ring = rn < 0.34 ? 0 : rn < 0.66 ? 1 : 2;
      totFg++;
      if (ring === 2) ring2Fg++;
      if (teamOf[idx] === myTeam) continue;

      const p = idx * 4;
      const [H, S, V] = hsv(frame[p], frame[p + 1], frame[p + 2]);
      nonBibFg++;
      ringCnt[ring]++;
      sumV += V;

      let bin;
      if (V < 68) bin = 0;
      else if (S < 62) bin = V < 126 ? 1 : V < 184 ? 2 : 3;
      else if (V < 126 && S < 82) bin = 1;
      else if (V >= 78 && V < 232 && S < 136 && H >= 6 && H <= 44) bin = 4;
      else if (H >= 330 || H < 65) bin = 5;
      else if (H < 190) bin = 6;
      else bin = 7;
      hist[ring * 8 + bin] += 1;
    }
  }

  if (totFg < 6) return null;
  const vec = new Float32Array(REID_DIM);
  for (let ring = 0; ring < 3; ring++) {
    const denom = ringCnt[ring] + 4.0;
    for (let b = 0; b < 8; b++) vec[ring * 8 + b] = Math.sqrt(hist[ring * 8 + b] / denom);
  }
  const sc = 0.45;
  vec[24] = sc * Math.sqrt(nonBibFg / (totFg + 6.0));
  vec[25] = sc * Math.sqrt(ring2Fg / (totFg + 6.0));
  vec[26] = sc * Math.min(1.3, Math.sqrt(totFg) / Math.max(8.0, 0.75 * (ppm || 30)));
  vec[27] = sc * (nonBibFg > 0 ? (sumV / nonBibFg) / 255.0 : 0.35);

  let norm2 = 0;
  for (let i = 0; i < REID_DIM; i++) norm2 += vec[i] * vec[i];
  if (norm2 < 1e-9) return null;
  const inv = 1 / Math.sqrt(norm2);
  const out = new Array(REID_DIM);
  for (let i = 0; i < REID_DIM; i++) out[i] = Math.round(vec[i] * inv * 10000) / 10000;
  return out;
}

/** 한 프레임에서 팀별 선수 위치와 공 후보(px)를 찾는다.
 * cfg: { bg, roi, w, h, thr, openR, joinR, minPx, teams:[{hue:[lo,hi], sat:[lo,hi]}], ball:{minA, maxA}, bodyPx? }
 * cfg.bodyPx(팀별 몸 크기, classical-v2)가 있으면 v2 검출(검출 버전 4)로 붙은 덩어리 나누기 후보 split(있을 때만)과
 * 색 없는 움직임 덩어리 uncol·아이 한 명 몸덩어리 넓이 kidFg(bodyBlobs)도 내고, 공 후보 줄에 넷째 칸(흰 점 넓이 px)을 더한다.
 * cfg.v3가 켜져 있으면 같은 팀 충돌·가려짐 뒤 번호 유지용 회전 불변 외형 특징(reid)도 함께 낸다.
 * players와 공 후보 줄의 앞 세 칸 [x, y, 혼자]는 v1과 늘 같다 */
export function detect(frame, cfg) {
  const { w, h, teams } = cfg, N = w * h, v2 = !!cfg.bodyPx, v3 = !!cfg.v3;
  const workFrame = v3 && cfg.anchors?.length ? (() => {
    const [dx, dy] = estimateShift(cfg.bg, frame, w, h, cfg.anchors);
    return shiftFrame(frame, w, h, dx, dy);
  })() : frame;
  const { fg, white, teamOf, lab: tlab, T, kept } = teamBlobs(workFrame, cfg);
  const players = teams.map(() => []);
  for (const c of kept) players[c.t].push([c.x, c.y]);
  const split = v2 ? splitBlobs(kept, teamOf, tlab, T, w, N, cfg.bodyPx) : [];
  let reid = null;
  if (v3 && kept.length) {
    const ppm = cfg.ppm || Math.sqrt(cfg.minPx * 10);
    const allCenters = kept.map(c => [c.x, c.y]);
    const pReid = teams.map(() => []);
    kept.forEach((c, idx) => {
      pReid[c.t].push(extractPlayerReID(workFrame, fg, teamOf, w, h, ppm, allCenters, idx, c.t));
    });
    let sReid;
    if (split.length) {
      // split 후보 [팀, 팀내번호, [[x,y],...]] 각각에 대해 원래 덩어리 대신 나뉜 중심들을 넣어 보로노이 분할 외형 추출
      const flatIdxOf = teams.map(() => []);
      kept.forEach((c, idx) => flatIdxOf[c.t].push(idx));
      sReid = split.map(([t, j, parts]) => {
        const targetFlat = flatIdxOf[t][j];
        const modCenters = [];
        for (let k = 0; k < allCenters.length; k++) if (k !== targetFlat) modCenters.push(allCenters[k]);
        const baseIdx = modCenters.length;
        for (const pt of parts) modCenters.push(pt);
        const embs = parts.map((_, pIdx) => extractPlayerReID(workFrame, fg, teamOf, w, h, ppm, modCenters, baseIdx + pIdx, t));
        return [t, j, embs];
      });
    }
    reid = { p: pReid, ...(sReid ? { s: sReid } : {}) };
  }
  // 움직임 덩어리(몸): 공 판정과 v2 색 없는 덩어리에 같이 쓴다
  const body = cfg.ball || v2 ? components(fg, w, h) : null, bodyArea = body ? new Int32Array(body.n + 1) : null;
  if (body) for (let i = 0; i < N; i++) if (body.lab[i]) bodyArea[body.lab[i]]++;
  const ball = [];
  if (cfg.ball) {
    // v3: 흰 라인 위를 지나가는 밝은 공 중심부도 white 후보에 포함(배경 대비 밝기·채도 변화가 뚜렷하거나 인접 전경이 있을 때)
    const wMask = v3 ? enrichBallWhite(workFrame, cfg.bg, cfg.roi, fg, white, w, h) : white;
    const { lab, n } = components(wMask, w, h);
    // 흰 점이 아이 몸(다리)과 이어진 덩어리면 양말·신발이거나 발밑 공, 따로 떨어져 있으면 굴러가는 공
    const first = new Int32Array(n + 1).fill(-1);
    const cnt = new Float64Array(n + 1), sx = new Float64Array(n + 1), sy = new Float64Array(n + 1);
    const x0 = new Float64Array(n + 1).fill(1e9), x1 = new Float64Array(n + 1).fill(-1), y0 = new Float64Array(n + 1).fill(1e9), y1 = new Float64Array(n + 1).fill(-1);
    for (let i = 0; i < N; i++) {
      const l = lab[i]; if (!l) continue;
      const x = i % w, y = (i / w) | 0;
      cnt[l]++; sx[l] += x; sy[l] += y; if (first[l] < 0) first[l] = i;
      if (x < x0[l]) x0[l] = x; if (x > x1[l]) x1[l] = x; if (y < y0[l]) y0[l] = y; if (y > y1[l]) y1[l] = y;
    }
    const maxAspect = v3 ? 2.8 : 2, minFill = v3 ? 0.36 : 0.45;
    for (let l = 1; l <= n; l++) {
      const bw = x1[l] - x0[l] + 1, bh = y1[l] - y0[l] + 1;
      const okSize = cnt[l] >= cfg.ball.minA && cnt[l] <= cfg.ball.maxA;
      const okShape = Math.max(bw, bh) <= maxAspect * Math.min(bw, bh) && cnt[l] >= minFill * bw * bh;
      if (!okSize || !okShape) {
        // v3: 흰 운동화와 흰 공이 맞닿아 한 덩어리로 커졌거나 모양이 찌그러졌을 때 더 밝은 중심 핵(V>206, S<46)으로 분리 시도
        if (v3 && cnt[l] > cfg.ball.minA * 2 && bw <= 48 && bh <= 48) {
          const core = extractBrightBallCore(workFrame, cfg, body, bodyArea, x0[l], y0[l], x1[l], y1[l]);
          if (core) ball.push(core);
        }
        continue;
      }
      const bx = Math.round(sx[l] / cnt[l]), by = Math.round(sy[l] / cnt[l]);
      if (!v3) {
        if (nearWhite(cfg.bg, w, h, bx, by, 3)) continue; // 원래 흰 라인이 있던 자리(라인 떨림)
      } else if (nearWhite(cfg.bg, w, h, bx, by, 2) && !isBallOnLine(workFrame, cfg.bg, w, h, x0[l], y0[l], x1[l], y1[l], cnt[l], cfg.ball.minA)) {
        continue; // v3: 얇은 라인 떨림은 버리되, 라인 밖 잔디까지 둥글게 삐져나온 실제 공은 살린다
      }
      const bLab = body.lab[first[l]];
      const iso = bLab && bodyArea[bLab] < 3 * cnt[l] ? 1 : !bLab && v3 ? 1 : 0;
      // 셋째 값: 1 = 혼자 떨어진 공. 넷째 값(v2·v3, 검출 버전 4+): 흰 점 넓이 px (공 크기 비용, track.ballSize·trackBall). v1 줄은 예전처럼 3칸
      ball.push([sx[l] / cnt[l], sy[l] / cnt[l], iso, ...(v2 ? [cnt[l]] : [])]);
    }
  }
  if (!v2) return { players, ball }; // v1: 예전과 같은 모양
  return { players, ball, ...(split.length ? { split } : {}), ...bodyBlobs(body, bodyArea, teamOf, kept, T, w, N, cfg.minPx), ...(reid ? { reid } : {}) };
}

// 조끼 색을 잠깐 놓친 아이 잇기용 (classical-v2, 검출 버전 3부터. 쓰는 규칙은 track.js TRACK_V2 bridge…)
// uncol: 조끼 색 픽셀이 minPx(팀 검출 최소 크기)보다 적은 움직임 덩어리 [[x, y, 넓이px], …] (덩어리 번호 순, 넓이 0.3×minPx 미만 잡티는 뺌)
// kidFg: 팀 검출이 딱 하나 든 움직임 덩어리의 넓이 (팀마다 [넓이px, …]). 추적이 영상 전체 중앙값을 그 팀 "아이 한 명 몸 넓이"로 쓴다
function bodyBlobs(body, area, teamOf, kept, T, w, N, minPx) {
  const n = body.n, colored = new Int32Array(n + 1), sx = new Float64Array(n + 1), sy = new Float64Array(n + 1);
  for (let i = 0; i < N; i++) { const l = body.lab[i]; if (!l) continue; sx[l] += i % w; sy[l] += (i / w) | 0; if (teamOf[i] >= 0) colored[l]++; }
  const uncol = [];
  for (let l = 1; l <= n; l++) if (area[l] >= 0.3 * minPx && colored[l] < minPx) uncol.push([sx[l] / area[l], sy[l] / area[l], area[l]]);
  const per = new Map(); // 움직임 덩어리 → 그 안에 중심이 있는 팀 검출들의 팀
  for (const c of kept) { const l = body.lab[Math.round(c.y) * w + Math.round(c.x)]; if (l) per.set(l, [...(per.get(l) || []), c.t]); }
  const kidFg = Array.from({ length: T }, () => []);
  for (const [l, ts] of per) if (ts.length === 1) kidFg[ts[0]].push(area[l]);
  return { uncol, kidFg };
}

function nearWhite(bg, w, h, cx, cy, r) {
  for (let y = Math.max(0, cy - r); y <= Math.min(h - 1, cy + r); y++) for (let x = Math.max(0, cx - r); x <= Math.min(w - 1, cx + r); x++) {
    const p = (y * w + x) * 4, [, S, V] = hsv(bg[p], bg[p + 1], bg[p + 2]);
    if (S < 70 && V > 150) return true;
  }
  return false;
}

// v3: 흰 라인·페널티 스팟 위를 지나는 공은 라인 위(2~4px) 픽셀이 배경도 흰색이라 fg에서 빠져 두 조각으로 쪼개진다.
// 양쪽(가로 또는 세로 1~3px 안)에 움직이는 흰 전경(white)이 동시에 샌드위치처럼 맞닿은 밝은 흰 픽셀만 이어 붙여, 선 전체는 켜지 않고 공 원형만 복원한다.
function enrichBallWhite(frame, bg, roi, fg, white, w, h) {
  const out = new Uint8Array(white);
  const hasH = (row, x, dir) => white[row + x + dir] || white[row + x + 2 * dir] || white[row + x + 3 * dir];
  const hasV = (y, x, dir) => white[(y + dir) * w + x] || white[(y + 2 * dir) * w + x] || white[(y + 3 * dir) * w + x];
  for (let y = 3; y < h - 3; y++) {
    const row = y * w;
    for (let x = 3; x < w - 3; x++) {
      const i = row + x;
      if (out[i] || !roi[i]) continue;
      const sandwiched = (hasH(row, x, -1) && hasH(row, x, 1)) || (hasV(y, x, -1) && hasV(y, x, 1));
      if (!sandwiched) continue;
      const p = i * 4, [, S, V] = hsv(frame[p], frame[p + 1], frame[p + 2]);
      if (S < 58 && V > 180) out[i] = 1;
    }
  }
  return out;
}

// v3: 배경 흰 선 근처에 있는 흰 덩어리가 단순 선 떨림(1차원 얇은 줄)인지, 선 양옆 초록 잔디까지 볼록하게 덮은 실제 공(2차원 원형)인지 판별
function isBallOnLine(frame, bg, w, h, x0, y0, x1, y1, cnt, minA) {
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  if (Math.min(bw, bh) < 4 || Math.max(bw, bh) > 2.2 * Math.min(bw, bh) || cnt < 0.45 * bw * bh) return false;
  let fresh = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const p = (y * w + x) * 4;
      const [, fS, fV] = hsv(frame[p], frame[p + 1], frame[p + 2]);
      if (fS >= 58 || fV <= 180) continue;
      const [, bS, bV] = hsv(bg[p], bg[p + 1], bg[p + 2]);
      const d = Math.max(Math.abs(frame[p] - bg[p]), Math.abs(frame[p + 1] - bg[p + 1]), Math.abs(frame[p + 2] - bg[p + 2]));
      if ((bS >= 65 || bV <= 148) && d > 55) fresh++;
    }
  }
  return fresh >= Math.max(8, minA * 0.9);
}

// v3: 흰 운동화·양말과 공이 맞닿아 큰 흰 덩어리가 됐을 때, 가장 밝고 채도가 낮은 공 중심 핵(V>206, S<46)만 떼어 낸다
function extractBrightBallCore(frame, cfg, body, bodyArea, x0, y0, x1, y1) {
  const { w, h } = cfg, sw = x1 - x0 + 1, sh = y1 - y0 + 1, sub = new Uint8Array(sw * sh);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const p = (y * w + x) * 4, [, S, V] = hsv(frame[p], frame[p + 1], frame[p + 2]);
      if (S < 46 && V > 206) sub[(y - y0) * sw + (x - x0)] = 1;
    }
  }
  const { lab, n } = components(sub, sw, sh);
  let best = null, bScore = Infinity;
  for (let l = 1; l <= n; l++) {
    let cnt = 0, sx = 0, sy = 0, lx0 = 1e9, lx1 = -1, ly0 = 1e9, ly1 = -1, fIdx = -1;
    for (let k = 0; k < sw * sh; k++) {
      if (lab[k] !== l) continue;
      const lx = x0 + (k % sw), ly = y0 + ((k / sw) | 0);
      cnt++; sx += lx; sy += ly; if (fIdx < 0) fIdx = ly * w + lx;
      if (lx < lx0) lx0 = lx; if (lx > lx1) lx1 = lx; if (ly < ly0) ly0 = ly; if (ly > ly1) ly1 = ly;
    }
    const bw = lx1 - lx0 + 1, bh = ly1 - ly0 + 1;
    if (cnt < cfg.ball.minA * 0.8 || cnt > cfg.ball.maxA * 0.85) continue;
    const aspect = Math.max(bw, bh) / Math.min(bw, bh), fill = cnt / (bw * bh);
    if (aspect > 2.2 || fill < 0.45) continue;
    const cx = Math.round(sx / cnt), cy = Math.round(sy / cnt);
    if (nearWhite(cfg.bg, w, h, cx, cy, 2) && !isBallOnLine(frame, cfg.bg, w, h, lx0, ly0, lx1, ly1, cnt, cfg.ball.minA)) continue;
    if (aspect < bScore) {
      bScore = aspect;
      const bLab = body?.lab[fIdx] ?? 0;
      best = [sx / cnt, sy / cnt, bLab && bodyArea[bLab] < 3 * cnt ? 1 : 0, ...(cfg.bodyPx ? [cnt] : [])];
    }
  }
  return best;
}

// 선생님이 찍은 점 주변의 움직이는 색 픽셀로 팀 색 범위를 잡는다
export function colorFromClick(frame, bg, w, h, cx, cy, r) {
  const hs = [], ss = [];
  for (let y = Math.max(0, cy - r); y < Math.min(h, cy + r); y++) for (let x = Math.max(0, cx - r); x < Math.min(w, cx + r); x++) {
    const p = (y * w + x) * 4;
    const d = Math.max(Math.abs(frame[p] - bg[p]), Math.abs(frame[p + 1] - bg[p + 1]), Math.abs(frame[p + 2] - bg[p + 2]));
    if (d < 40) continue;
    const [H, S, V] = hsv(frame[p], frame[p + 1], frame[p + 2]);
    if (S > 50 && V > 60) { hs.push(H); ss.push(S); }
  }
  if (hs.length < 15) return null;
  // 색상은 원형이라 가장 많이 모인 곳을 중심으로 잡고 거기서 ±각도를 잰다
  const bins = new Array(36).fill(0); hs.forEach(x => bins[Math.floor(x / 10) % 36]++);
  const c = (bins.indexOf(Math.max(...bins)) + 0.5) * 10;
  const near = hs.map((x, i) => [((x - c + 540) % 360) - 180, ss[i]]).filter(([d]) => Math.abs(d) < 35);
  const pct = (a, q) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(q * (s.length - 1))]; };
  const dh = near.map(a => a[0]), sv = near.map(a => a[1]);
  const lo = (c + pct(dh, 0.1) - 6 + 360) % 360, hi = (c + pct(dh, 0.9) + 6) % 360;
  const rgb = hsvToRgb(c, 200, 220);
  return {
    hue: [Math.round(lo), Math.round(hi)], sat: [Math.max(40, Math.round(pct(sv, 0.1) - 25)), Math.min(255, Math.round(pct(sv, 0.9) + 25))],
    mid: [Math.round((c + pct(dh, 0.5) + 360) % 360), Math.round(pct(sv, 0.5))], color: rgb,
  };
}

const span = ([lo, hi]) => (lo <= hi ? [[lo, hi]] : [[lo, 360], [0, hi]]);
export const hueOverlap = (a, b) => span(a).some(([x0, x1]) => span(b).some(([y0, y1]) => x0 <= y1 && y0 <= x1));
export const colorsOverlap = (a, b) => hueOverlap(a.hue, b.hue) && a.sat[0] <= b.sat[1] && b.sat[0] <= a.sat[1];

export function hsvToRgb(h, s, v) {
  s /= 255; const c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return '#' + [r, g, b].map(q => Math.round(q + m).toString(16).padStart(2, '0')).join('');
}

// ---------- 비지도 AI 팀 자동 감지 (클릭 없이 영상 샘플에서 팀 색상·조끼 유무 군집화) ----------
export function teamColorName(h, s) {
  if (s < 58) return '조끼없음';
  if (h < 15 || h >= 346) return '빨강';
  if (h < 42) return '주황';
  if (h < 72) return '노랑';
  if (h < 160) return '초록';
  if (h < 192) return '하늘';
  if (h < 225) return '파랑';
  if (h < 278) return '보라';
  return '분홍';
}

/**
 * 여러 샘플 장면에서 코트 안 선수들의 상의 색상을 스스로 군집화해 팀 설정 배열을 돌려준다 (결정적 순수 함수).
 * - 잔디 그림자·압축 번짐(배경 색상과 비슷한 픽셀), 머리·검은 하의, 흰 운동화·소매를 제거한 순수 상의 픽셀만 추출
 * - 원통형 (Hue, Sat) 공간에서 최적 팀 수(2~4팀)를 실루엣 점수·색상 분리도로 자동 판정 (targetTeams로 2팀/3팀 지정도 가능)
 * - 한 팀만 조끼를 입고 상대 팀은 무채색 사복을 입은 수업도 자동 감지('조끼없음' 팀 추가)
 */
export function autoDetectTeams(frames, { bg, w, h, corners, court, targetTeams = 0, maxTeams = 4 } = {}) {
  if (!frames?.length || !bg || !(w > 0 && h > 0) || !Array.isArray(corners) || corners.length !== 4 || !Array.isArray(court)) return [];
  const [L, Wc] = court;
  const Hm = homography(corners, [[0, 0], [L, 0], [L, Wc], [0, Wc]]);
  const Hp = homography([[0, 0], [L, 0], [L, Wc], [0, Wc]], corners);
  const [ax, ay] = applyH(Hp, L / 2, Wc / 2), [bx, by] = applyH(Hp, L / 2 + 1, Wc / 2);
  const ppm = Math.hypot(bx - ax, by - ay);
  const roi = courtMask(Hm, w, h, L, Wc, 0.45);
  const openR = Math.max(1, Math.round(0.04 * ppm));
  const minBodyPx = Math.max(30, 0.14 * ppm * ppm);
  const minVestPx = Math.max(12, 0.035 * ppm * ppm);

  const samples = [];
  let neutralPersons = 0;

  for (const f of frames) {
    const fg = foreground(f, bg, roi, w, h, 40, openR);
    const { lab, n: nc } = components(morph(fg, w, h, Math.max(1, Math.round(0.06 * ppm)), true), w, h);
    const per = Array.from({ length: nc + 1 }, () => ({ fgN: 0, hs: [], ss: [] }));
    for (let i = 0; i < w * h; i++) {
      const l = lab[i];
      if (!l || !fg[i]) continue;
      per[l].fgN++;
      const p = i * 4, [fh, fs, fv] = hsv(f[p], f[p + 1], f[p + 2]);
      if (fv <= 58 || fs < 44 || (fs < 60 && fv > 170)) continue; // 검은 머리/하의 및 흰 운동화/소매 제외
      const [bh, bs, bv] = hsv(bg[p], bg[p + 1], bg[p + 2]);
      const dhBg = Math.abs(((fh - bh + 540) % 360) - 180);
      if (dhBg < 22 && (fv < bv + 35 || fs < bs + 25)) continue; // 잔디 그림자·배경 색 번짐 제외
      per[l].hs.push(fh);
      per[l].ss.push(fs);
    }
    for (let l = 1; l <= nc; l++) {
      const b = per[l];
      if (b.fgN < minBodyPx) continue;
      if (b.hs.length < minVestPx || b.hs.length < 0.09 * b.fgN) {
        if (b.fgN >= minBodyPx * 1.15) neutralPersons++;
        continue;
      }
      const bins = new Array(36).fill(0);
      b.hs.forEach(hv => bins[Math.floor(hv / 10) % 36]++);
      let bestBin = 0, bestSum = -1;
      for (let k = 0; k < 36; k++) {
        const sum = bins[(k + 35) % 36] + bins[k] + bins[(k + 1) % 36];
        if (sum > bestSum) { bestSum = sum; bestBin = k; }
      }
      const c = (bestBin + 0.5) * 10;
      const pix = [];
      for (let idx = 0; idx < b.hs.length; idx++) {
        if (Math.abs(((b.hs[idx] - c + 540) % 360) - 180) < 35) pix.push([b.hs[idx], b.ss[idx]]);
      }
      if (pix.length < minVestPx) continue;
      const dhs = pix.map(([x]) => ((x - c + 540) % 360) - 180).sort((u, v) => u - v);
      const svs = pix.map(([, y]) => y).sort((u, v) => u - v);
      const mh = (c + dhs[dhs.length >> 1] + 360) % 360, ms = svs[svs.length >> 1];
      const rad = (mh * Math.PI) / 180;
      const step = Math.max(1, Math.floor(pix.length / 40));
      samples.push({
        h: mh, s: ms,
        z: [2.2 * Math.cos(rad), 2.2 * Math.sin(rad), 1.5 * (ms / 255)],
        pix: pix.filter((_, idx) => idx % step === 0),
      });
    }
  }

  if (!samples.length) return [];
  const distZ = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const minCount = frames.length <= 2 ? 1 : Math.max(2, Math.floor(frames.length * 0.4));

  function clusterK(k) {
    if (samples.length < k) return null;
    if (k === 1) {
      let cx = 0, cy = 0;
      samples.forEach(x => { cx += Math.cos((x.h * Math.PI) / 180); cy += Math.sin((x.h * Math.PI) / 180); });
      const mh = ((Math.atan2(cy, cx) * 180) / Math.PI + 360) % 360;
      const ss = samples.map(x => x.s).sort((u, v) => u - v);
      return { k: 1, groups: [samples], centers: [{ mh, ms: ss[ss.length >> 1], g: samples }], sil: 1, minSep: Infinity };
    }
    let b0 = 0, minSum = Infinity;
    samples.forEach((s, i) => {
      let sum = 0; for (const o of samples) sum += distZ(s.z, o.z);
      if (sum < minSum) { minSum = sum; b0 = i; }
    });
    const C = [[...samples[b0].z]];
    while (C.length < k) {
      let bi = 0, bv = -1;
      samples.forEach((s, i) => {
        let d = Infinity; for (const c of C) d = Math.min(d, distZ(s.z, c));
        if (d > bv) { bv = d; bi = i; }
      });
      C.push([...samples[bi].z]);
    }
    const asg = new Int32Array(samples.length);
    for (let it = 0; it < 15; it++) {
      samples.forEach((s, i) => {
        let best = 0, bd = Infinity;
        C.forEach((c, j) => { const d = distZ(s.z, c); if (d < bd) { bd = d; best = j; } });
        asg[i] = best;
      });
      for (let j = 0; j < k; j++) {
        const grp = samples.filter((_, i) => asg[i] === j);
        if (grp.length) C[j] = [0, 1, 2].map(d => grp.reduce((a, x) => a + x.z[d], 0) / grp.length);
      }
    }
    const groups = Array.from({ length: k }, (_, j) => samples.filter((_, i) => asg[i] === j)).filter(g => g.length >= minCount);
    if (groups.length !== k) return null;

    let sil = 0;
    samples.forEach((s, i) => {
      const my = asg[i];
      const myGrp = samples.filter((_, idx) => asg[idx] === my && idx !== i);
      const a = myGrp.length ? myGrp.reduce((acc, o) => acc + distZ(s.z, o.z), 0) / myGrp.length : 0;
      let b = Infinity;
      for (let j = 0; j < k; j++) {
        if (j === my) continue;
        const oGrp = samples.filter((_, idx) => asg[idx] === j);
        if (oGrp.length) b = Math.min(b, oGrp.reduce((acc, o) => acc + distZ(s.z, o.z), 0) / oGrp.length);
      }
      sil += b < Infinity ? (b - a) / Math.max(1e-6, Math.max(a, b)) : 0;
    });
    sil /= samples.length;

    const centers = groups.map(g => {
      let cx = 0, cy = 0;
      g.forEach(x => { cx += Math.cos((x.h * Math.PI) / 180); cy += Math.sin((x.h * Math.PI) / 180); });
      const mh = ((Math.atan2(cy, cx) * 180) / Math.PI + 360) % 360;
      const ss = g.map(x => x.s).sort((u, v) => u - v);
      return { mh, ms: ss[ss.length >> 1], g };
    });
    let minSep = Infinity;
    for (let a = 0; a < centers.length; a++) {
      for (let b = a + 1; b < centers.length; b++) {
        const dh = Math.abs(((centers[a].mh - centers[b].mh + 540) % 360) - 180) / 15;
        const ds = Math.abs(centers[a].ms - centers[b].ms) / 60;
        minSep = Math.min(minSep, Math.hypot(dh, ds));
      }
    }
    return { k, groups, centers, sil, minSep };
  }

  const hasNeutralTeam = neutralPersons >= Math.max(1, frames.length * 0.75);
  let chosen = null, addNeutral = false;

  if (targetTeams >= 2 && targetTeams <= 4) {
    const ck = clusterK(targetTeams);
    if (targetTeams === 2 && hasNeutralTeam && (!ck || ck.minSep < 1.35)) {
      chosen = clusterK(1); addNeutral = true;
    } else {
      chosen = ck || clusterK(targetTeams - 1) || clusterK(1);
    }
  } else {
    const ks = [2, 3, 4].filter(k => k <= maxTeams);
    const valid = ks.map(clusterK).filter(Boolean);
    const strong = valid.filter(c => c.minSep >= 1.95 && c.sil >= 0.72);
    if (strong.length) {
      // 모든 군집이 뚜렷이 다른 색(sil >= 0.75, minSep >= 1.95)이면 실제 존재하는 세 번째 조끼/상의 색을 놓치지 않게 큰 k를 우선
      const veryStrong = strong.filter(c => c.sil >= 0.75);
      chosen = veryStrong.length ? veryStrong[veryStrong.length - 1] : strong.sort((a, b) => b.sil - a.sil)[0];
    } else {
      const ok2 = valid.filter(c => c.minSep >= 1.4).sort((a, b) => b.sil - a.sil)[0];
      if (ok2) chosen = ok2;
      else {
        chosen = clusterK(1);
        if (hasNeutralTeam) addNeutral = true;
      }
    }
  }

  if (!chosen) return [];
  const pct = (arr, q) => arr[Math.min(arr.length - 1, Math.max(0, Math.floor(q * (arr.length - 1))))];
  const usedNames = new Set();
  const teams = [...chosen.centers].sort((a, b) => b.g.length - a.g.length).map(c => {
    const allPix = c.g.flatMap(x => x.pix);
    const dhs = allPix.map(([hv]) => ((hv - c.mh + 540) % 360) - 180).sort((u, v) => u - v);
    const svs = allPix.map(([, sv]) => sv).sort((u, v) => u - v);
    const dLo = Math.max(-46, Math.min(-10, pct(dhs, 0.05) - 7));
    const dHi = Math.min(46, Math.max(10, pct(dhs, 0.95) + 7));
    const lo = Math.round((c.mh + dLo + 360) % 360);
    const hi = Math.round((c.mh + dHi + 360) % 360);
    const sLo = Math.max(38, Math.round(pct(svs, 0.05) - 22));
    const sHi = Math.min(255, c.ms >= 130 ? 255 : Math.round(pct(svs, 0.95) + 25));
    const base = teamColorName(c.mh, c.ms);
    let name = base, n = 2;
    while (usedNames.has(name)) name = `${base}${n++}`;
    usedNames.add(name);
    return {
      name,
      color: hsvToRgb(c.mh, Math.max(125, Math.min(225, c.ms)), 220),
      hue: [lo, hi],
      sat: [sLo, Math.max(sLo + 20, sHi)],
      mid: [Math.round(c.mh) % 360, Math.round(c.ms)],
    };
  });

  if (addNeutral && teams.length < maxTeams) {
    teams.push({ name: '조끼없음', color: '#6b7280', hue: [0, 360], sat: [8, 56], mid: [0, 28] });
  }
  return teams.slice(0, maxTeams);
}

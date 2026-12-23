#!/usr/bin/env python3
"""
풋살 코치 Google Colab GPU 30fps 정밀 분석 엔진 (colab-v1)

웹 앱에서 만든 작업 설정 파일(…-작업.json)과 드론 수업 영상을 읽어,
30fps 전체 프레임에서:
  1) 코트 라인·모서리 기준 프레임별 카메라 흔들림(드리프트) 보정
  2) YOLO 사람 검출(GPU 가속) + 정합 전경·몸통 색상 하이브리드 선수 검출 (어두운 옷 누락 방지)
  3) 강사·제외 인물(config.excludes) 경로 분리
  4) 30fps 등속 예측 + 헝가리안 매칭 + 붙은 선수 분할 + 색 소실 몸통 브리지 추적
  5) 연속 프레임 시간 차분(|I_t - I_{t-1}|) + 흰 라인 샌드위치 복원 + 운동화 밝은 핵 분리 + 30fps 관성 비터비 공 추적
을 수행한 뒤, 웹 앱이 바로 읽을 수 있는 0.1초 격자 결과 파일(…-결과.json, app='futsal-coach-analysis')로 저장합니다.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from scipy.optimize import linear_sum_assignment

RESULT_APP = "futsal-coach-analysis"
JOB_APP = "futsal-coach-job"
FILE_VERSION = 1
ENGINE_NAME = "colab-v1"
RESULT_DT = 0.1


# ---------- 기하 · 호모그래피 ----------

def compute_homography(src: list[list[float]], dst: list[list[float]]) -> np.ndarray:
    src_arr = np.asarray(src, dtype=np.float64)
    dst_arr = np.asarray(dst, dtype=np.float64)
    H, _ = cv2.findHomography(src_arr, dst_arr, method=0)
    if H is None or not np.all(np.isfinite(H)):
        raise ValueError("코트 모서리 4점으로 화면↔코트 변환을 만들 수 없어요.")
    return H


def apply_h(H: np.ndarray, pts: np.ndarray) -> np.ndarray:
    """pts: (M, 2) -> (M, 2)"""
    if len(pts) == 0:
        return np.zeros((0, 2), dtype=np.float64)
    p = np.asarray(pts, dtype=np.float64).reshape(-1, 1, 2)
    out = cv2.perspectiveTransform(p, H).reshape(-1, 2)
    return out


def apply_h_pt(H: np.ndarray, x: float, y: float) -> tuple[float, float]:
    w = H[2, 0] * x + H[2, 1] * y + H[2, 2]
    return float((H[0, 0] * x + H[0, 1] * y + H[0, 2]) / w), float((H[1, 0] * x + H[1, 1] * y + H[1, 2]) / w)


def area_scale_fn(corners: list[list[float]], court: list[float]):
    L, W = court
    Hp = compute_homography([[0, 0], [L, 0], [L, W], [0, W]], corners)

    def scale(X: float, Y: float) -> float:
        d = 0.1
        x0, y0 = apply_h_pt(Hp, X, Y)
        x1, y1 = apply_h_pt(Hp, X + d, Y)
        x2, y2 = apply_h_pt(Hp, X, Y + d)
        return abs((x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)) / (d * d)

    return scale


def outside_of(pt: tuple[float, float] | np.ndarray, court: list[float]) -> float:
    L, W = court
    x, y = float(pt[0]), float(pt[1])
    return max(0.0, -x, x - L, -y, y - W)


# ---------- 카메라 흔들림(드리프트) 정합 & 배경 ----------

def corner_anchors(corners: list[list[float]], w: int, h: int, pad: int = 28) -> list[tuple[int, int]]:
    if w <= 2 * pad + 10 or h <= 2 * pad + 10:
        return []
    mids = [
        [(corners[0][0] + corners[1][0]) * 0.5, (corners[0][1] + corners[1][1]) * 0.5],
        [(corners[2][0] + corners[3][0]) * 0.5, (corners[2][1] + corners[3][1]) * 0.5],
    ]
    pts = list(corners) + mids
    out = []
    for x, y in pts:
        cx = int(round(max(pad, min(w - 1 - pad, x))))
        cy = int(round(max(pad, min(h - 1 - pad, y))))
        out.append((cx, cy))
    return out


def estimate_shift(ref_gray: np.ndarray, cur_gray: np.ndarray, anchors: list[tuple[int, int]],
                   win: int = 20, search: int = 9) -> tuple[float, float]:
    """코트 모서리·사이드라인 기준점 템플릿 매칭으로 프레임 드리프트(dx, dy) 부화소 추정."""
    if not anchors:
        return 0.0, 0.0
    h, w = ref_gray.shape
    dxs, dys = [], []
    for cx, cy in anchors:
        if cx - win - search < 0 or cy - win - search < 0 or cx + win + search >= w or cy + win + search >= h:
            continue
        tmpl = ref_gray[cy - win:cy + win + 1, cx - win:cx + win + 1]
        if float(np.std(tmpl)) < 8.0:
            continue
        roi = cur_gray[cy - win - search:cy + win + search + 1, cx - win - search:cx + win + search + 1]
        res = cv2.matchTemplate(roi, tmpl, cv2.TM_CCOEFF_NORMED)
        _, max_val, _, max_loc = cv2.minMaxLoc(res)
        if max_val < 0.55:
            continue
        mx, my = max_loc
        # 1D 포물선 부화소 보간
        fx, fy = float(mx), float(my)
        if 0 < mx < res.shape[1] - 1:
            l_v, c_v, r_v = float(res[my, mx - 1]), float(res[my, mx]), float(res[my, mx + 1])
            denom = 2.0 * (l_v - 2.0 * c_v + r_v)
            if abs(denom) > 1e-6:
                fx += max(-0.5, min(0.5, (l_v - r_v) / denom))
        if 0 < my < res.shape[0] - 1:
            u_v, c_v, d_v = float(res[my - 1, mx]), float(res[my, mx]), float(res[my + 1, mx])
            denom = 2.0 * (u_v - 2.0 * c_v + d_v)
            if abs(denom) > 1e-6:
                fy += max(-0.5, min(0.5, (u_v - d_v) / denom))
        dxs.append(fx - search)
        dys.append(fy - search)
    if not dxs:
        return 0.0, 0.0
    return float(np.median(dxs)), float(np.median(dys))


def warp_shift(frame: np.ndarray, dx: float, dy: float) -> np.ndarray:
    """out(x, y) = frame(x + dx, y + dy)"""
    if abs(dx) < 0.08 and abs(dy) < 0.08:
        return frame
    h, w = frame.shape[:2]
    M = np.float32([[1.0, 0.0, -dx], [0.0, 1.0, -dy]])
    return cv2.warpAffine(frame, M, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)


def build_aligned_background(video_path: str, W: int, H: int, corners: list[list[float]], n_samples: int = 32) -> tuple[np.ndarray, np.ndarray, list[np.ndarray]]:
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        raise RuntimeError(f"영상을 열 수 없어요: {video_path}")
    total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    fps = float(cap.get(cv2.CAP_PROP_FPS) or 30.0)
    dur = total_frames / fps if total_frames > 0 else 0.0
    anchors = corner_anchors(corners, W, H)
    samples: list[np.ndarray] = []
    for k in range(n_samples):
        if total_frames > 0:
            idx = int(((k + 0.5) / n_samples) * total_frames)
            cap.set(cv2.CAP_PROP_POS_FRAMES, max(0, min(total_frames - 1, idx)))
        elif dur > 0:
            cap.set(cv2.CAP_PROP_POS_MSEC, ((k + 0.5) / n_samples) * dur * 1000.0)
        ok, frm = cap.read()
        if not ok or frm is None:
            continue
        if frm.shape[1] != W or frm.shape[0] != H:
            frm = cv2.resize(frm, (W, H), interpolation=cv2.INTER_AREA)
        samples.append(frm)
    cap.release()
    if not samples:
        raise RuntimeError("영상에서 배경 장면을 읽지 못했어요.")

    ref_gray = cv2.cvtColor(samples[0], cv2.COLOR_BGR2GRAY)
    aligned = [samples[0]]
    for frm in samples[1:]:
        g = cv2.cvtColor(frm, cv2.COLOR_BGR2GRAY)
        dx, dy = estimate_shift(ref_gray, g, anchors)
        aligned.append(warp_shift(frm, dx, dy))
    bg = np.median(np.stack(aligned, axis=0), axis=0).astype(np.uint8)
    bg_gray = cv2.cvtColor(bg, cv2.COLOR_BGR2GRAY)
    return bg, bg_gray, aligned


# ---------- 색상 · 비지도 AI 팀 자동 감지 · 선수 · 공 검출 ----------

def hsv_to_hex(h_deg: float, s_255: float, v_255: float = 220.0) -> str:
    s = max(0.0, min(1.0, s_255 / 255.0))
    c = v_255 * s
    x = c * (1.0 - abs(((h_deg / 60.0) % 2.0) - 1.0))
    m = v_255 - c
    if h_deg < 60:
        r, g, b = c, x, 0.0
    elif h_deg < 120:
        r, g, b = x, c, 0.0
    elif h_deg < 180:
        r, g, b = 0.0, c, x
    elif h_deg < 240:
        r, g, b = 0.0, x, c
    elif h_deg < 300:
        r, g, b = x, 0.0, c
    else:
        r, g, b = c, 0.0, x
    return "#" + "".join(f"{int(round(q + m)):02x}" for q in (r, g, b))


def korean_team_color_name(h: float, s: float) -> str:
    if s < 58:
        return "조끼없음"
    if h < 15 or h >= 346:
        return "빨강"
    if h < 42:
        return "주황"
    if h < 72:
        return "노랑"
    if h < 160:
        return "초록"
    if h < 192:
        return "하늘"
    if h < 225:
        return "파랑"
    if h < 278:
        return "보라"
    return "분홍"


def auto_detect_teams_colab(
    sample_frames: list[np.ndarray],
    bg: np.ndarray,
    corners: list[list[float]],
    court: list[float],
    yolo_model=None,
    target_teams: int = 0,
    max_teams: int = 4,
) -> list[dict[str, Any]]:
    """
    사람의 클릭 없이 정합된 샘플 장면들에서 YOLO 사람 몸통(또는 움직임 전경 몸통)의 상의 색상을
    원통형 (Hue, Sat) 공간에서 비지도 군집화해 팀 설정 배열을 자동으로 생성한다.
    """
    if not sample_frames:
        return []
    h, w = bg.shape[:2]
    L, Wc = float(court[0]), float(court[1])
    Hm = compute_homography(corners, [[0, 0], [L, 0], [L, Wc], [0, Wc]])
    Hp = compute_homography([[0, 0], [L, 0], [L, Wc], [0, Wc]], corners)
    ax, ay = apply_h_pt(Hp, L * 0.5, Wc * 0.5)
    bx, by = apply_h_pt(Hp, L * 0.5 + 1.0, Wc * 0.5)
    ppm = math.hypot(bx - ax, by - ay)

    ys_g, xs_g = np.mgrid[0:h, 0:w]
    m_pts = apply_h(Hm, np.stack([xs_g.ravel(), ys_g.ravel()], axis=1).astype(np.float64))
    roi = ((m_pts[:, 0] > -0.45) & (m_pts[:, 0] < L + 0.45) & (m_pts[:, 1] > -0.45) & (m_pts[:, 1] < Wc + 0.45)).reshape(h, w)

    open_r = max(1, int(round(0.04 * ppm)))
    close_r = max(1, int(round(0.06 * ppm)))
    min_body_px = max(30, int(0.14 * ppm * ppm))
    min_vest_px = max(12, int(0.035 * ppm * ppm))

    bg_hsv = cv2.cvtColor(bg, cv2.COLOR_BGR2HSV)
    bg_H = bg_hsv[:, :, 0].astype(np.float32) * 2.0
    bg_S = bg_hsv[:, :, 1].astype(np.float32)
    bg_V = bg_hsv[:, :, 2].astype(np.float32)

    samples: list[dict[str, Any]] = []
    neutral_persons = 0

    for frm in sample_frames:
        diff = np.max(np.abs(frm.astype(np.int16) - bg.astype(np.int16)), axis=2)
        fg = ((diff > 40) & roi).astype(np.uint8)
        fg = cv2.morphologyEx(fg, cv2.MORPH_OPEN, np.ones((2 * open_r + 1, 2 * open_r + 1), np.uint8))
        hsv_img = cv2.cvtColor(frm, cv2.COLOR_BGR2HSV)
        f_H = hsv_img[:, :, 0].astype(np.float32) * 2.0
        f_S = hsv_img[:, :, 1].astype(np.float32)
        f_V = hsv_img[:, :, 2].astype(np.float32)

        dh_bg = np.abs(((f_H - bg_H + 540.0) % 360.0) - 180.0)
        valid_col = (fg > 0) & (f_V > 58.0) & (f_S >= 44.0) & ~((f_S < 60.0) & (f_V > 170.0)) & ~((dh_bg < 22.0) & ((f_V < bg_V + 35.0) | (f_S < bg_S + 25.0)))

        # YOLO가 있으면 사람 박스의 중심 몸통(60%) 마스크를 추출하고, 없으면 전경 연결 요소로 추출
        person_regions: list[tuple[int, np.ndarray, np.ndarray]] = []
        if yolo_model is not None:
            res = yolo_model.predict(frm, imgsz=max(640, ((max(w, h) + 31) // 32) * 32), conf=0.2, classes=[0], verbose=False)
            if res and res[0].boxes is not None and len(res[0].boxes) > 0:
                for x0, y0, x1, y1 in res[0].boxes.xyxy.cpu().numpy():
                    cx, cy = int(round(0.5 * (x0 + x1))), int(round(0.5 * (y0 + y1)))
                    if 0 <= cx < w and 0 <= cy < h and roi[cy, cx]:
                        bw, bh = x1 - x0, y1 - y0
                        tx0, ty0 = max(0, int(round(x0 + 0.15 * bw))), max(0, int(round(y0 + 0.15 * bh)))
                        tx1, ty1 = min(w, int(round(x1 - 0.15 * bw))), min(h, int(round(y1 - 0.15 * bh)))
                        fg_cnt = int(np.count_nonzero(fg[ty0:ty1, tx0:tx1]))
                        cm = valid_col[ty0:ty1, tx0:tx1]
                        person_regions.append((fg_cnt, f_H[ty0:ty1, tx0:tx1][cm], f_S[ty0:ty1, tx0:tx1][cm]))

        if not person_regions:
            joined = cv2.dilate(fg, np.ones((2 * close_r + 1, 2 * close_r + 1), np.uint8))
            nc, lab, stats, _ = cv2.connectedComponentsWithStats(joined, connectivity=8)
            for l in range(1, nc):
                x0, y0, bw, bh, _ = [int(v) for v in stats[l]]
                sub_l = (lab[y0:y0 + bh, x0:x0 + bw] == l) & (fg[y0:y0 + bh, x0:x0 + bw] > 0)
                fg_cnt = int(np.count_nonzero(sub_l))
                cm = sub_l & valid_col[y0:y0 + bh, x0:x0 + bw]
                person_regions.append((fg_cnt, f_H[y0:y0 + bh, x0:x0 + bw][cm], f_S[y0:y0 + bh, x0:x0 + bw][cm]))

        for fg_cnt, hs, ss in person_regions:
            if fg_cnt < min_body_px:
                continue
            if len(hs) < min_vest_px or len(hs) < 0.09 * fg_cnt:
                if fg_cnt >= int(min_body_px * 1.15):
                    neutral_persons += 1
                continue
            bins, _ = np.histogram(hs % 360.0, bins=36, range=(0.0, 360.0))
            best_bin = max(range(36), key=lambda k: int(bins[(k - 1) % 36] + bins[k] + bins[(k + 1) % 36]))
            c = (best_bin + 0.5) * 10.0
            d_arr = ((hs - c + 540.0) % 360.0) - 180.0
            keep = np.abs(d_arr) < 35.0
            if int(np.count_nonzero(keep)) < min_vest_px:
                continue
            hs_k, ss_k, d_k = hs[keep], ss[keep], d_arr[keep]
            mh = float((c + np.median(d_k) + 360.0) % 360.0)
            ms = float(np.median(ss_k))
            rad = math.radians(mh)
            step = max(1, len(hs_k) // 40)
            pix = list(zip(hs_k[::step].tolist(), ss_k[::step].tolist()))
            samples.append({
                "h": mh, "s": ms,
                "z": np.array([2.2 * math.cos(rad), 2.2 * math.sin(rad), 1.5 * (ms / 255.0)], dtype=np.float64),
                "pix": pix,
            })

    if not samples:
        return []

    Z = np.stack([s["z"] for s in samples], axis=0)
    min_count = 1 if len(sample_frames) <= 2 else max(2, int(len(sample_frames) * 0.4))

    def cluster_k(k: int):
        if len(samples) < k:
            return None
        if k == 1:
            cx = sum(math.cos(math.radians(x["h"])) for x in samples)
            cy = sum(math.sin(math.radians(x["h"])) for x in samples)
            mh = (math.degrees(math.atan2(cy, cx)) + 360.0) % 360.0
            ms = float(np.median([x["s"] for x in samples]))
            return {"k": 1, "centers": [{"mh": mh, "ms": ms, "g": samples}], "sil": 1.0, "minSep": math.inf}

        dmat = np.linalg.norm(Z[:, None, :] - Z[None, :, :], axis=2)
        b0 = int(np.argmin(np.sum(dmat, axis=1)))
        C = [Z[b0].copy()]
        while len(C) < k:
            min_d = np.min(np.stack([np.linalg.norm(Z - c, axis=1) for c in C], axis=0), axis=0)
            C.append(Z[int(np.argmax(min_d))].copy())
        C_arr = np.stack(C, axis=0)
        asg = np.zeros(len(samples), dtype=np.int32)
        for _ in range(15):
            dists = np.linalg.norm(Z[:, None, :] - C_arr[None, :, :], axis=2)
            asg = np.argmin(dists, axis=1)
            for j in range(k):
                m = asg == j
                if np.any(m):
                    C_arr[j] = np.mean(Z[m], axis=0)
        groups = [[samples[i] for i in range(len(samples)) if asg[i] == j] for j in range(k)]
        groups = [g for g in groups if len(g) >= min_count]
        if len(groups) != k:
            return None

        sil_sum = 0.0
        for i in range(len(samples)):
            my = asg[i]
            same_m = (asg == my)
            same_m[i] = False
            a = float(np.mean(dmat[i, same_m])) if np.any(same_m) else 0.0
            b = min((float(np.mean(dmat[i, asg == j])) for j in range(k) if j != my and np.any(asg == j)), default=math.inf)
            sil_sum += (b - a) / max(1e-6, max(a, b)) if b < math.inf else 0.0
        sil = sil_sum / len(samples)

        centers = []
        for g in groups:
            cx = sum(math.cos(math.radians(x["h"])) for x in g)
            cy = sum(math.sin(math.radians(x["h"])) for x in g)
            mh = (math.degrees(math.atan2(cy, cx)) + 360.0) % 360.0
            ms = float(np.median([x["s"] for x in g]))
            centers.append({"mh": mh, "ms": ms, "g": g})

        min_sep = math.inf
        for a_i in range(len(centers)):
            for b_i in range(a_i + 1, len(centers)):
                dh = abs(((centers[a_i]["mh"] - centers[b_i]["mh"] + 540.0) % 360.0) - 180.0) / 15.0
                ds = abs(centers[a_i]["ms"] - centers[b_i]["ms"]) / 60.0
                min_sep = min(min_sep, math.hypot(dh, ds))
        return {"k": k, "centers": centers, "sil": sil, "minSep": min_sep}

    has_neutral = neutral_persons >= max(1, int(len(sample_frames) * 0.75))
    chosen = None
    add_neutral = False
    if 2 <= target_teams <= 4:
        ck = cluster_k(target_teams)
        if target_teams == 2 and has_neutral and (ck is None or ck["minSep"] < 1.35):
            chosen = cluster_k(1)
            add_neutral = True
        else:
            chosen = ck or cluster_k(target_teams - 1) or cluster_k(1)
    else:
        valid = [c for c in (cluster_k(k) for k in (2, 3, 4) if k <= max_teams) if c is not None]
        strong = [c for c in valid if c["minSep"] >= 1.95 and c["sil"] >= 0.72]
        if strong:
            v_strong = [c for c in strong if c["sil"] >= 0.75]
            chosen = v_strong[-1] if v_strong else sorted(strong, key=lambda c: -c["sil"])[0]
        else:
            ok2 = sorted([c for c in valid if c["minSep"] >= 1.4], key=lambda c: -c["sil"])
            if ok2:
                chosen = ok2[0]
            else:
                chosen = cluster_k(1)
                if has_neutral:
                    add_neutral = True

    if chosen is None:
        return []

    used_names: set[str] = set()
    teams = []
    for c in sorted(chosen["centers"], key=lambda x: -len(x["g"])):
        all_pix = [pt for s in c["g"] for pt in s["pix"]]
        dhs = sorted(((hv - c["mh"] + 540.0) % 360.0) - 180.0 for hv, _ in all_pix)
        svs = sorted(sv for _, sv in all_pix)
        q05_h = dhs[max(0, int(0.05 * (len(dhs) - 1)))]
        q95_h = dhs[min(len(dhs) - 1, int(0.95 * (len(dhs) - 1)))]
        q05_s = svs[max(0, int(0.05 * (len(svs) - 1)))]
        q95_s = svs[min(len(svs) - 1, int(0.95 * (len(svs) - 1)))]
        lo = int(round((c["mh"] + max(-46.0, min(-10.0, q05_h - 7.0)) + 360.0) % 360.0))
        hi = int(round((c["mh"] + min(46.0, max(10.0, q95_h + 7.0)) + 360.0) % 360.0))
        s_lo = max(38, int(round(q05_s - 22.0)))
        s_hi = min(255, 255 if c["ms"] >= 130 else int(round(q95_s + 25.0)))
        base = korean_team_color_name(c["mh"], c["ms"])
        name, n_idx = base, 2
        while name in used_names:
            name = f"{base}{n_idx}"
            n_idx += 1
        used_names.add(name)
        teams.append({
            "name": name,
            "color": hsv_to_hex(c["mh"], max(125.0, min(225.0, c["ms"])), 220.0),
            "hue": [lo, hi],
            "sat": [s_lo, max(s_lo + 20, s_hi)],
            "mid": [int(round(c["mh"])) % 360, int(round(c["ms"]))],
        })

    if add_neutral and len(teams) < max_teams:
        teams.append({"name": "조끼없음", "color": "#6b7280", "hue": [0, 360], "sat": [8, 56], "mid": [0, 28]})
    return teams[:max_teams]

def team_gates(teams: list[dict[str, Any]]) -> list[dict[str, Any]]:
    gates = []
    for t in teams:
        h0, h1 = float(t["hue"][0]), float(t["hue"][1])
        s0, s1 = float(t["sat"][0]), float(t["sat"][1])
        if "mid" in t and t["mid"] is not None:
            mh, ms = float(t["mid"][0]), float(t["mid"][1])
        else:
            mh = (h0 + h1) * 0.5 if h0 <= h1 else ((h0 + h1 + 360.0) * 0.5) % 360.0
            ms = (s0 + s1) * 0.5
        gates.append({"hue": (h0, h1), "sat": (s0, s1), "mid": (mh, ms)})
    return gates


def classify_team_pixels(bgr: np.ndarray, fg_mask: np.ndarray, gates: list[dict[str, Any]],
                         hsv_img: np.ndarray | None = None) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """
    OpenCV HSV: H in [0..179] -> *2.0 for [0..360], S, V in [0..255].
    반환: (team_of int8 [-1..T-1], any_team uint8, white_fg uint8, hsv_img uint8)
    """
    if hsv_img is None:
        hsv_img = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
    H = hsv_img[:, :, 0].astype(np.float32) * 2.0
    S = hsv_img[:, :, 1].astype(np.float32)
    V = hsv_img[:, :, 2].astype(np.float32)

    fg_bool = fg_mask > 0
    team_of = np.full(H.shape, -1, dtype=np.int8)
    best_d = np.full(H.shape, np.inf, dtype=np.float32)
    valid_v = fg_bool & (V > 56.0)

    for idx, g in enumerate(gates):
        lo, hi = g["hue"]
        s0, s1 = g["sat"]
        mh, ms = g["mid"]
        in_h = (H >= lo) & (H <= hi) if lo <= hi else (H >= lo) | (H <= hi)
        in_s = (S >= max(35.0, s0 - 6.0)) & (S <= min(255.0, s1 + 6.0))
        m = valid_v & in_h & in_s
        if not np.any(m):
            continue
        dh = (((H - mh + 540.0) % 360.0) - 180.0) / 15.0
        ds = (S - ms) / 60.0
        d = dh * dh + ds * ds
        better = m & (d < best_d)
        best_d[better] = d[better]
        team_of[better] = idx

    any_team = (team_of >= 0).astype(np.uint8)
    white_fg = (fg_bool & (S < 60.0) & (V > 170.0)).astype(np.uint8)
    return team_of, any_team, white_fg, hsv_img


REID_DIM = 28


def extract_player_reid_radial(
    hsv_img: np.ndarray,
    fg_mask: np.ndarray,
    team_of: np.ndarray,
    ppm: float,
    centers: list[list[float]],
    my_idx: int,
    my_team: int,
) -> tuple[np.ndarray | None, np.ndarray | None, tuple[int, int, int, int]]:
    """
    회전 불변 3중 동심원(머리·어깨 / 소매·바지 / 다리·양말·신발) 비조끼 외형 + 체형 비율 28차원 Re-ID 벡터 추출.
    - 같은 팀 전원이 공유하는 조끼 픽셀(team_of == my_team)을 색상 히스토그램에서 분리
    - 인접 선수는 보로노이(Voronoi) 최근접 경계로 마스킹해 몸싸움 직전·직후 상대 신발/다리 혼입 차단
    반환: (vec_28d float32 | None, non_bib_voronoi_mask bool | None, (x0, y0, x1, y1))
    """
    h, w = fg_mask.shape
    cx, cy = float(centers[my_idx][0]), float(centers[my_idx][1])
    rad = max(8, int(round(0.92 * max(10.0, ppm))))
    r2_max = float(rad * rad)
    x0, x1 = max(0, int(math.floor(cx - rad))), min(w - 1, int(math.ceil(cx + rad)))
    y0, y1 = max(0, int(math.floor(cy - rad))), min(h - 1, int(math.ceil(cy + rad)))
    if x1 <= x0 or y1 <= y0:
        return None, None, (x0, y0, x1, y1)

    fg_sub = fg_mask[y0:y1 + 1, x0:x1 + 1] > 0
    if int(np.count_nonzero(fg_sub)) < 6:
        return None, None, (x0, y0, x1, y1)

    ys, xs = np.mgrid[y0:y1 + 1, x0:x1 + 1]
    d2 = (xs - cx) ** 2 + (ys - cy) ** 2
    mine = fg_sub & (d2 <= r2_max)

    near_lim2 = (2.1 * rad) ** 2
    for k, (ox, oy) in enumerate(centers):
        if k == my_idx:
            continue
        if (ox - cx) ** 2 + (oy - cy) ** 2 <= near_lim2:
            nd2 = (xs - ox) ** 2 + (ys - oy) ** 2
            mine &= (nd2 >= d2 - 1e-3)

    tot_fg = int(np.count_nonzero(mine))
    if tot_fg < 6:
        return None, None, (x0, y0, x1, y1)

    rn = np.sqrt(d2[mine]) / float(rad)
    rings = np.where(rn < 0.34, 0, np.where(rn < 0.66, 1, 2))
    ring2_fg = int(np.count_nonzero(rings == 2))

    t_sub = team_of[y0:y1 + 1, x0:x1 + 1]
    non_bib_mask = mine & (t_sub != my_team)
    nb_in_mine = t_sub[mine] != my_team
    non_bib_fg = int(np.count_nonzero(nb_in_mine))

    hist = np.zeros(24, dtype=np.float32)
    ring_cnt = np.zeros(3, dtype=np.float32)
    mean_v = 0.35

    if non_bib_fg > 0:
        hsv_nb = hsv_img[y0:y1 + 1, x0:x1 + 1][non_bib_mask]
        H = hsv_nb[:, 0].astype(np.float32) * 2.0
        S = hsv_nb[:, 1].astype(np.float32)
        V = hsv_nb[:, 2].astype(np.float32)
        mean_v = float(np.mean(V)) / 255.0
        rings_nb = rings[nb_in_mine]
        ring_cnt = np.bincount(rings_nb, minlength=3).astype(np.float32)

        bins = np.full(non_bib_fg, 7, dtype=np.int32)
        m_warm = (H >= 330.0) | (H < 65.0)
        m_green = (H >= 65.0) & (H < 190.0)
        bins[m_green] = 6
        bins[m_warm] = 5
        m_skin = (V >= 78.0) & (V < 232.0) & (S < 136.0) & (H >= 6.0) & (H <= 44.0)
        bins[m_skin] = 4
        m_low_dark = (V < 126.0) & (S < 82.0)
        bins[m_low_dark] = 1
        m_achrom = S < 62.0
        bins[m_achrom & (V >= 184.0)] = 3
        bins[m_achrom & (V >= 126.0) & (V < 184.0)] = 2
        bins[m_achrom & (V < 126.0)] = 1
        bins[V < 68.0] = 0

        counts24 = np.bincount(rings_nb * 8 + bins, minlength=24).astype(np.float32)
        for rg in range(3):
            denom = float(ring_cnt[rg]) + 4.0
            hist[rg * 8:(rg + 1) * 8] = np.sqrt(counts24[rg * 8:(rg + 1) * 8] / denom)

    vec = np.zeros(REID_DIM, dtype=np.float32)
    vec[:24] = hist
    sc = 0.45
    vec[24] = sc * math.sqrt(non_bib_fg / (tot_fg + 6.0))
    vec[25] = sc * math.sqrt(ring2_fg / (tot_fg + 6.0))
    vec[26] = sc * min(1.3, math.sqrt(tot_fg) / max(8.0, 0.75 * max(10.0, ppm)))
    vec[27] = sc * mean_v

    nrm = float(np.linalg.norm(vec))
    if nrm < 1e-6:
        return None, None, (x0, y0, x1, y1)
    return (vec / nrm).astype(np.float32), non_bib_mask, (x0, y0, x1, y1)


class DeepRotationReID:
    """
    Colab GPU 가속 C4(0°/90°/180°/270° 평균) 회전 불변 비조끼 외형 임베딩 추출기.
    배경 잔디와 팀 공통 조끼 픽셀을 중립 회색으로 마스킹한 64x64 패치를 4방향 회전 배치 추론해
    하의·양말·신발·소매·머리의 세밀한 질감 특징을 추출하고 28차원 동심원 특징과 융합한다.
    """
    def __init__(self, enabled: bool = True):
        self.model = None
        self.device = "cpu"
        self.half = False
        if not enabled:
            return
        try:
            import torch
            import torchvision.models as tvm
            self.torch = torch
            self.device = "cuda" if torch.cuda.is_available() else "cpu"
            self.half = self.device == "cuda"
            weights = tvm.MobileNet_V3_Small_Weights.DEFAULT
            net = tvm.mobilenet_v3_small(weights=weights)
            net.classifier = torch.nn.Identity()
            net.eval().to(self.device)
            if self.half:
                net.half()
            self.model = net
            self.mean = torch.tensor([0.485, 0.456, 0.406], device=self.device).view(1, 3, 1, 1)
            self.std = torch.tensor([0.229, 0.224, 0.225], device=self.device).view(1, 3, 1, 1)
            if self.half:
                self.mean = self.mean.half()
                self.std = self.std.half()
        except Exception:
            self.model = None

    @property
    def active(self) -> bool:
        return self.model is not None

    def fuse_batch(
        self,
        bgr: np.ndarray,
        radials: list[np.ndarray | None],
        masks: list[np.ndarray | None],
        boxes: list[tuple[int, int, int, int]],
    ) -> list[np.ndarray | None]:
        if not self.active or not radials:
            return radials
        valid_idxs = [i for i, (r, m) in enumerate(zip(radials, masks)) if r is not None and m is not None and int(np.count_nonzero(m)) >= 6]
        if not valid_idxs:
            return radials
        patches = []
        neutral = np.array([104, 116, 124], dtype=np.uint8)
        for i in valid_idxs:
            x0, y0, x1, y1 = boxes[i]
            crop = bgr[y0:y1 + 1, x0:x1 + 1].copy()
            crop[~masks[i]] = neutral
            patch = cv2.resize(crop, (64, 64), interpolation=cv2.INTER_LINEAR)
            rgb = cv2.cvtColor(patch, cv2.COLOR_BGR2RGB)
            patches.append(rgb)

        torch = self.torch
        with torch.inference_mode():
            arr = np.stack(patches, axis=0)  # (B, 64, 64, 3)
            t0 = torch.from_numpy(arr).to(self.device).permute(0, 3, 1, 2)
            t0 = t0.half() / 255.0 if self.half else t0.float() / 255.0
            t0 = (t0 - self.mean) / self.std
            # 4방향 회전 배치(4B, 3, 64, 64) -> 90° 단위 방향 회전 완전 불변
            t4 = torch.cat([t0, torch.rot90(t0, 1, [2, 3]), torch.rot90(t0, 2, [2, 3]), torch.rot90(t0, 3, [2, 3])], dim=0)
            feats4 = self.model(t4).float()  # (4B, 576)
            B = len(valid_idxs)
            feats = 0.25 * (feats4[0:B] + feats4[B:2 * B] + feats4[2 * B:3 * B] + feats4[3 * B:4 * B])
            feats = torch.nn.functional.normalize(feats, p=2, dim=1).cpu().numpy()

        out = list(radials)
        for k, idx in enumerate(valid_idxs):
            fused = np.concatenate([0.82 * radials[idx], 0.57 * feats[k]]).astype(np.float32)
            nrm = float(np.linalg.norm(fused))
            if nrm > 1e-6:
                out[idx] = fused / nrm
        return out


def kmeans_2d_deterministic(xs: np.ndarray, ys: np.ndarray, k: int) -> list[tuple[float, float, int]]:
    cx, cy = float(np.mean(xs)), float(np.mean(ys))
    pts = np.stack([xs, ys], axis=1).astype(np.float64)
    d0 = (pts[:, 0] - cx) ** 2 + (pts[:, 1] - cy) ** 2
    centers = [pts[int(np.argmax(d0))].copy()]
    while len(centers) < k:
        min_d = np.min(np.stack([(pts[:, 0] - c[0]) ** 2 + (pts[:, 1] - c[1]) ** 2 for c in centers], axis=0), axis=0)
        centers.append(pts[int(np.argmax(min_d))].copy())
    C = np.stack(centers, axis=0)
    lab = np.zeros(len(pts), dtype=np.int32)
    for _ in range(10):
        dists = np.stack([(pts[:, 0] - C[j, 0]) ** 2 + (pts[:, 1] - C[j, 1]) ** 2 for j in range(len(C))], axis=1)
        lab = np.argmin(dists, axis=1)
        for j in range(len(C)):
            m = lab == j
            if np.any(m):
                C[j] = np.mean(pts[m], axis=0)
    out = []
    for j in range(len(C)):
        cnt = int(np.sum(lab == j))
        if cnt > 0:
            out.append((float(C[j, 0]), float(C[j, 1]), cnt))
    return out


class HybridDetector:
    def __init__(self, cfg: dict[str, Any], bg: np.ndarray, use_yolo: bool = True, yolo_model_name: str = "yolo11m.pt",
                 use_reid: bool = True, use_deep_reid: bool = True):
        self.cfg = cfg
        self.bg = bg
        self.w = int(cfg["width"])
        self.h = int(cfg["height"])
        self.court = [float(cfg["court"][0]), float(cfg["court"][1])]
        self.corners = cfg["corners"]
        self.Hm = compute_homography(self.corners, [[0, 0], [self.court[0], 0], [self.court[0], self.court[1]], [0, self.court[1]]])
        self.Hp = compute_homography([[0, 0], [self.court[0], 0], [self.court[0], self.court[1]], [0, self.court[1]]], self.corners)
        ax, ay = apply_h_pt(self.Hp, self.court[0] * 0.5, self.court[1] * 0.5)
        bx, by = apply_h_pt(self.Hp, self.court[0] * 0.5 + 1.0, self.court[1] * 0.5)
        self.ppm = math.hypot(bx - ax, by - ay)
        self.ball_a = math.pi * (0.1 * self.ppm) ** 2
        self.open_r = max(1, int(round(0.04 * self.ppm)))
        self.join_r = max(2, int(round(0.15 * self.ppm)))
        self.min_px = max(15.0, 0.1 * self.ppm * self.ppm)
        self.ball_min_a = max(4.0, 0.3 * self.ball_a)
        self.ball_max_a = 8.5 * self.ball_a
        self.gates = team_gates(cfg["teams"])
        self.n_teams = len(self.gates)
        self.anchors = corner_anchors(self.corners, self.w, self.h)
        self.bg_gray = cv2.cvtColor(bg, cv2.COLOR_BGR2GRAY)

        # ROI 마스크 (코트 밖 2.6m 여유: 펜스 근처 아웃플레이 공까지 추적)
        ys, xs = np.mgrid[0:self.h, 0:self.w]
        grid_pts = np.stack([xs.ravel(), ys.ravel()], axis=1).astype(np.float64)
        m_pts = apply_h(self.Hm, grid_pts)
        pad = 2.6
        in_roi = (m_pts[:, 0] > -pad) & (m_pts[:, 0] < self.court[0] + pad) & (m_pts[:, 1] > -pad) & (m_pts[:, 1] < self.court[1] + pad)
        self.roi = in_roi.reshape(self.h, self.w).astype(np.uint8)

        bg_hsv = cv2.cvtColor(bg, cv2.COLOR_BGR2HSV)
        self.bg_white = ((bg_hsv[:, :, 1] < 70) & (bg_hsv[:, :, 2] > 150)).astype(np.uint8)
        self.bg_white_near2 = cv2.dilate(self.bg_white, np.ones((5, 5), np.uint8))

        self.body_px: list[float] = [0.0] * self.n_teams
        self.yolo = None
        self.yolo_half = False
        if use_yolo:
            try:
                import torch
                from ultralytics import YOLO
                self.yolo = YOLO(yolo_model_name)
                self.yolo_half = bool(torch.cuda.is_available())
            except Exception as exc:
                print(f"[안내] YOLO 모델을 불러오지 못해 정합 비전 모드로 계속 진행합니다: {exc}")
                self.yolo = None

        self.use_reid = bool(use_reid)
        self.deep_reid = DeepRotationReID(enabled=(use_reid and use_deep_reid))

    def foreground(self, aligned: np.ndarray) -> np.ndarray:
        diff = np.max(cv2.absdiff(aligned, self.bg), axis=2)
        fg = ((diff > 38) & (self.roi > 0)).astype(np.uint8)
        k = 2 * self.open_r + 1
        kernel = np.ones((k, k), np.uint8)
        fg = cv2.morphologyEx(fg, cv2.MORPH_OPEN, kernel)
        return fg

    def measure_body_sizes(self, sample_frames: list[np.ndarray]) -> list[float]:
        per: list[list[list[float]]] = [[] for _ in range(self.n_teams)]
        for frm in sample_frames:
            fg = self.foreground(frm)
            team_of, any_team, _, _ = classify_team_pixels(frm, fg, self.gates)
            kept, _ = self._extract_team_blobs(team_of, any_team)
            by: list[list[float]] = [[] for _ in range(self.n_teams)]
            for c in kept:
                by[c["t"]].append(c["n"])
            for t in range(self.n_teams):
                per[t].append(by[t])
        out = []
        for lists in per:
            freq: dict[int, int] = {}
            for l in lists:
                freq[len(l)] = freq.get(len(l), 0) + 1
            mode, best = 0, -1
            for length, cnt in sorted(freq.items()):
                if cnt > best or (cnt == best and length > mode):
                    best, mode = cnt, length
            ns = sorted([v for l in lists if len(l) == mode for v in l])
            out.append(float(ns[len(ns) // 2]) if mode > 0 and ns else 0.0)
        self.body_px = out
        return out

    def _extract_team_blobs(self, team_of: np.ndarray, any_team: np.ndarray):
        jk = 2 * self.join_r + 1
        joined = cv2.dilate(any_team, np.ones((jk, jk), np.uint8))
        n_lab, lab, stats, _ = cv2.connectedComponentsWithStats(joined, connectivity=8)
        kept = []
        for l in range(1, n_lab):
            x0, y0, bw, bh, area_l = [int(v) for v in stats[l]]
            if area_l < self.min_px:
                continue
            sub_l = lab[y0:y0 + bh, x0:x0 + bw] == l
            sub_t = team_of[y0:y0 + bh, x0:x0 + bw]
            top = 0
            counts_t = []
            for t in range(self.n_teams):
                m_lt = sub_l & (sub_t == t)
                c = int(np.count_nonzero(m_lt))
                if c > top:
                    top = c
                counts_t.append((t, c, m_lt))
            cands = []
            for t, c, m_lt in counts_t:
                if c >= self.min_px and c >= 0.3 * top:
                    ys, xs = np.nonzero(m_lt)
                    gx = xs.astype(np.float64) + x0
                    gy = ys.astype(np.float64) + y0
                    cands.append({"t": t, "n": float(c), "x": float(np.mean(gx)), "y": float(np.mean(gy)), "coords": (gx, gy)})
            cands.sort(key=lambda z: -z["n"])
            near = 2.5 * self.join_r
            for i, c in enumerate(cands):
                if all(math.hypot(o["x"] - c["x"], o["y"] - c["y"]) > near for o in cands[:i]):
                    kept.append(c)
        return kept, lab

    def _fuse_yolo_persons(self, aligned: np.ndarray, hsv_img: np.ndarray, fg: np.ndarray, kept: list[dict[str, Any]], uncol: list[list[float]]):
        """YOLO 사람 박스로 어두운/저채도 조끼 선수나 그림자 속 인물 검출을 보강한다."""
        if self.yolo is None:
            return
        res = self.yolo.predict(
            aligned,
            imgsz=max(640, ((max(self.w, self.h) + 31) // 32) * 32),
            conf=0.18,
            classes=[0],
            half=self.yolo_half,
            verbose=False,
        )
        if not res or res[0].boxes is None or len(res[0].boxes) == 0:
            return
        boxes = res[0].boxes.xyxy.cpu().numpy()
        near_px = 0.45 * self.ppm
        for x0, y0, x1, y1 in boxes:
            cx, cy = 0.5 * (x0 + x1), 0.5 * (y0 + y1)
            ix, iy = int(round(cx)), int(round(cy))
            if ix < 0 or iy < 0 or ix >= self.w or iy >= self.h or not self.roi[iy, ix]:
                continue
            if any(math.hypot(c["x"] - cx, c["y"] - cy) <= near_px for c in kept):
                continue
            # 박스 안쪽 중심 60%(신발·소매 제외 몸통)에서 팀 색상 점수 확인
            bw, bh = x1 - x0, y1 - y0
            tx0, ty0 = max(0, int(round(x0 + 0.2 * bw))), max(0, int(round(y0 + 0.2 * bh)))
            tx1, ty1 = min(self.w, int(round(x1 - 0.2 * bw))), min(self.h, int(round(y1 - 0.2 * bh)))
            if tx1 - tx0 < 3 or ty1 - ty0 < 3:
                continue
            crop_hsv = hsv_img[ty0:ty1, tx0:tx1]
            crop_fg = fg[ty0:ty1, tx0:tx1] > 0
            if np.count_nonzero(crop_fg) < max(6, int(0.15 * self.min_px)):
                continue
            H = crop_hsv[:, :, 0].astype(np.float32) * 2.0
            S = crop_hsv[:, :, 1].astype(np.float32)
            V = crop_hsv[:, :, 2].astype(np.float32)
            best_t, best_cnt = -1, 0
            for t, g in enumerate(self.gates):
                lo, hi = g["hue"]
                s0, s1 = g["sat"]
                in_h = (H >= lo) & (H <= hi) if lo <= hi else (H >= lo) | (H <= hi)
                # 어두운 상의(보라 등) 보강을 위해 YOLO 사람 박스 내부에서는 채도·명도 하한을 약간 완화
                m = crop_fg & (V > 42.0) & in_h & (S >= max(28.0, s0 - 15.0)) & (S <= min(255.0, s1 + 15.0))
                cnt = int(np.count_nonzero(m))
                if cnt > best_cnt:
                    best_cnt, best_t = cnt, t
            if best_t >= 0 and best_cnt >= max(8, int(0.45 * self.min_px)):
                kept.append({"t": best_t, "n": float(best_cnt), "x": float(cx), "y": float(cy), "coords": None})
            elif not any(math.hypot(u[0] - cx, u[1] - cy) <= near_px for u in uncol):
                uncol.append([float(cx), float(cy), float(max(self.min_px, 0.5 * bw * bh))])

    def detect_frame(self, frame_bgr: np.ndarray, prev_aligned_gray: np.ndarray | None = None) -> tuple[dict[str, Any], np.ndarray]:
        cur_gray = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2GRAY)
        dx, dy = estimate_shift(self.bg_gray, cur_gray, self.anchors)
        aligned = warp_shift(frame_bgr, dx, dy)
        aligned_gray = cv2.cvtColor(aligned, cv2.COLOR_BGR2GRAY) if (abs(dx) >= 0.08 or abs(dy) >= 0.08) else cur_gray

        fg = self.foreground(aligned)
        team_of, any_team, white_fg, hsv_img = classify_team_pixels(aligned, fg, self.gates)
        kept, _ = self._extract_team_blobs(team_of, any_team)

        # 움직임 몸통 덩어리(body) 및 무색 덩어리(uncol)
        n_body, body_lab, body_stats, body_centroids = cv2.connectedComponentsWithStats(fg, connectivity=8)
        body_area = body_stats[:, cv2.CC_STAT_AREA]
        uncol: list[list[float]] = []
        for l in range(1, n_body):
            area = int(body_area[l])
            if area < 0.3 * self.min_px:
                continue
            x0, y0, bw, bh, _ = body_stats[l]
            sub_lab = body_lab[y0:y0 + bh, x0:x0 + bw] == l
            colored = int(np.count_nonzero(team_of[y0:y0 + bh, x0:x0 + bw][sub_lab] >= 0))
            if colored < self.min_px:
                cx, cy = body_centroids[l]
                uncol.append([float(cx), float(cy), float(area)])

        self._fuse_yolo_persons(aligned, hsv_img, fg, kept, uncol)

        # 붙은 선수 분할 후보 (split) — YOLO 보강 뒤 최종 kept 순서 기준으로 인덱스(j) 기록
        split = []
        seen_t = [0] * self.n_teams
        for c in kept:
            t = c["t"]
            j = seen_t[t]
            seen_t[t] += 1
            s1 = self.body_px[t]
            if c["coords"] is not None and s1 > 0 and c["n"] >= 1.6 * s1:
                k_max = min(4, max(2, int(round(c["n"] / s1))))
                xs, ys = c["coords"]
                for kk in range(k_max, 1, -1):
                    parts = kmeans_2d_deterministic(xs, ys, kk)
                    if len(parts) == kk and all(p[2] >= 0.5 * s1 for p in parts):
                        parts.sort(key=lambda p: (p[0], p[1]))
                        split.append([t, j, [[p[0], p[1]] for p in parts]])
                        break

        per_body: dict[int, list[int]] = {}
        for c in kept:
            ix, iy = min(self.w - 1, max(0, int(round(c["x"])))), min(self.h - 1, max(0, int(round(c["y"]))))
            bl = int(body_lab[iy, ix])
            if bl > 0:
                per_body.setdefault(bl, []).append(c["t"])
        kid_fg: list[list[float]] = [[] for _ in range(self.n_teams)]
        for bl, ts in per_body.items():
            if len(ts) == 1:
                kid_fg[ts[0]].append(float(body_area[bl]))

        players_px: list[list[list[float]]] = [[] for _ in range(self.n_teams)]
        for c in kept:
            players_px[c["t"]].append([c["x"], c["y"]])

        # 회전 불변 비조끼 외형(Re-ID) 추출 (+ Colab GPU 딥러닝 C4 특징 융합)
        reid_payload = None
        if self.use_reid and kept:
            all_centers = [[c["x"], c["y"]] for c in kept]
            radials: list[np.ndarray | None] = []
            masks: list[np.ndarray | None] = []
            boxes_r: list[tuple[int, int, int, int]] = []
            for idx, c in enumerate(kept):
                rv, mk, bx = extract_player_reid_radial(hsv_img, fg, team_of, self.ppm, all_centers, idx, c["t"])
                radials.append(rv)
                masks.append(mk)
                boxes_r.append(bx)
            fused_main = self.deep_reid.fuse_batch(aligned, radials, masks, boxes_r)

            p_reid: list[list[np.ndarray | None]] = [[] for _ in range(self.n_teams)]
            flat_idx_of: list[list[int]] = [[] for _ in range(self.n_teams)]
            for idx, c in enumerate(kept):
                p_reid[c["t"]].append(fused_main[idx])
                flat_idx_of[c["t"]].append(idx)

            s_reid = []
            if split:
                for t, j, parts in split:
                    target_flat = flat_idx_of[t][j]
                    mod_centers = [pt for k_i, pt in enumerate(all_centers) if k_i != target_flat]
                    base_idx = len(mod_centers)
                    mod_centers.extend(parts)
                    sp_rad, sp_mk, sp_bx = [], [], []
                    for p_i in range(len(parts)):
                        rv, mk, bx = extract_player_reid_radial(hsv_img, fg, team_of, self.ppm, mod_centers, base_idx + p_i, t)
                        sp_rad.append(rv)
                        sp_mk.append(mk)
                        sp_bx.append(bx)
                    sp_fused = self.deep_reid.fuse_batch(aligned, sp_rad, sp_mk, sp_bx)
                    s_reid.append([t, j, sp_fused])
            reid_payload = {"p": p_reid, **({"s": s_reid} if s_reid else {})}

        # 공 후보 검출: 배경 흰 선 위 시간 차분(|I_t - I_{t-1}|) + 샌드위치 브리지 + 밝은 핵 분리
        ball_px = self._detect_balls(aligned, hsv_img, aligned_gray, prev_aligned_gray, white_fg, body_lab, body_area)

        # 모두 코트 m 좌표로 변환
        def to_m(pts_list: list[list[float]]) -> list[list[float]]:
            if not pts_list:
                return []
            xy = np.array([[p[0], p[1]] for p in pts_list], dtype=np.float64)
            m_xy = apply_h(self.Hm, xy)
            return [[float(m_xy[i, 0]), float(m_xy[i, 1]), *pts_list[i][2:]] for i in range(len(pts_list))]

        det_m: dict[str, Any] = {
            "players": [to_m(pl) for pl in players_px],
            "ball": to_m(ball_px),
            "uncol": to_m(uncol),
            "kidFg": kid_fg,
        }
        if split:
            det_m["split"] = [[t, j, to_m(parts)] for t, j, parts in split]
        if reid_payload is not None:
            det_m["reid"] = reid_payload
        return det_m, aligned_gray

    def _detect_balls(self, aligned: np.ndarray, hsv_img: np.ndarray, aligned_gray: np.ndarray, prev_gray: np.ndarray | None,
                      white_fg: np.ndarray, body_lab: np.ndarray, body_area: np.ndarray) -> list[list[float]]:
        S = hsv_img[:, :, 1]
        V = hsv_img[:, :, 2]
        bright_white = (self.roi > 0) & (S < 58) & (V > 180)

        w_mask = white_fg.copy()
        # 1) 30fps 시간 차분: 흰 코트 라인·페널티 스팟 위를 굴러가는 공은 배경과 색이 같아도 직전 프레임과는 뚜렷이 다름!
        if prev_gray is not None:
            mot = cv2.absdiff(aligned_gray, prev_gray) > 28
            line_ball = bright_white & (self.bg_white_near2 > 0) & mot & (V > 192) & (S < 52)
            w_mask = np.maximum(w_mask, line_ball.astype(np.uint8))

        # 2) 샌드위치 복원: 흰 라인 양옆에 흰 전경이 동시에 맞닿은 라인 픽셀 연결
        wf_h1 = np.pad(white_fg[:, :-1], ((0, 0), (1, 0))) | np.pad(white_fg[:, :-2], ((0, 0), (2, 0)))
        wf_h2 = np.pad(white_fg[:, 1:], ((0, 0), (0, 1))) | np.pad(white_fg[:, 2:], ((0, 0), (0, 2)))
        wf_v1 = np.pad(white_fg[:-1, :], ((1, 0), (0, 0))) | np.pad(white_fg[:-2, :], ((2, 0), (0, 0)))
        wf_v2 = np.pad(white_fg[1:, :], ((0, 1), (0, 0))) | np.pad(white_fg[2:, :], ((0, 2), (0, 0)))
        sandwiched = bright_white & (((wf_h1 > 0) & (wf_h2 > 0)) | ((wf_v1 > 0) & (wf_v2 > 0)))
        w_mask = np.maximum(w_mask, sandwiched.astype(np.uint8))

        n_c, lab, stats, centroids = cv2.connectedComponentsWithStats(w_mask, connectivity=8)
        bg_diff = np.max(cv2.absdiff(aligned, self.bg), axis=2)
        balls: list[list[float]] = []

        for l in range(1, n_c):
            x0, y0, bw, bh, cnt = [int(v) for v in stats[l]]
            cx, cy = float(centroids[l][0]), float(centroids[l][1])
            ok_size = self.ball_min_a <= cnt <= self.ball_max_a
            aspect = max(bw, bh) / max(1, min(bw, bh))
            fill = cnt / max(1, bw * bh)
            ok_shape = aspect <= 2.8 and fill >= 0.36

            if not ok_size or not ok_shape:
                if cnt > self.ball_min_a * 2.0 and bw <= 48 and bh <= 48:
                    core = self._extract_bright_core(S, V, bg_diff, body_lab, body_area, x0, y0, bw, bh)
                    if core is not None:
                        balls.append(core)
                continue

            ix, iy = min(self.w - 1, max(0, int(round(cx)))), min(self.h - 1, max(0, int(round(cy))))
            if self.bg_white_near2[iy, ix]:
                if min(bw, bh) < 4 or aspect > 2.2 or fill < 0.44:
                    continue
                sub_s = S[y0:y0 + bh, x0:x0 + bw] < 58
                sub_v = V[y0:y0 + bh, x0:x0 + bw] > 180
                sub_non_bgw = self.bg_white[y0:y0 + bh, x0:x0 + bw] == 0
                sub_diff = bg_diff[y0:y0 + bh, x0:x0 + bw] > 52
                fresh = int(np.count_nonzero(sub_s & sub_v & sub_non_bgw & sub_diff))
                mot_ok = False
                if prev_gray is not None:
                    sub_mot = cv2.absdiff(aligned_gray[y0:y0 + bh, x0:x0 + bw], prev_gray[y0:y0 + bh, x0:x0 + bw]) > 32
                    mot_ok = int(np.count_nonzero(sub_s & sub_v & sub_mot)) >= max(6, int(self.ball_min_a * 0.7))
                if fresh < max(8, int(self.ball_min_a * 0.85)) and not mot_ok:
                    continue

            sub_m = lab[y0:y0 + bh, x0:x0 + bw] == l
            b_ids = body_lab[y0:y0 + bh, x0:x0 + bw][sub_m]
            nz = b_ids[b_ids > 0]
            b_id = int(nz[0]) if len(nz) > 0 else 0
            iso = 1 if (b_id == 0 or body_area[b_id] < 3 * cnt) else 0
            balls.append([cx, cy, iso, float(cnt)])

        return balls

    def _extract_bright_core(self, S: np.ndarray, V: np.ndarray, bg_diff: np.ndarray,
                             body_lab: np.ndarray, body_area: np.ndarray, x0: int, y0: int, bw: int, bh: int) -> list[float] | None:
        sub = ((S[y0:y0 + bh, x0:x0 + bw] < 46) & (V[y0:y0 + bh, x0:x0 + bw] > 206)).astype(np.uint8)
        n_c, lab, stats, centroids = cv2.connectedComponentsWithStats(sub, connectivity=8)
        best = None
        best_aspect = 1e9
        for l in range(1, n_c):
            lx, ly, lbw, lbh, cnt = [int(v) for v in stats[l]]
            if cnt < self.ball_min_a * 0.8 or cnt > self.ball_max_a * 0.85:
                continue
            aspect = max(lbw, lbh) / max(1, min(lbw, lbh))
            fill = cnt / max(1, lbw * lbh)
            if aspect > 2.2 or fill < 0.45:
                continue
            cx = float(x0 + centroids[l][0])
            cy = float(y0 + centroids[l][1])
            ix, iy = min(self.w - 1, max(0, int(round(cx)))), min(self.h - 1, max(0, int(round(cy))))
            if self.bg_white_near2[iy, ix]:
                gx0, gy0 = x0 + lx, y0 + ly
                fresh = int(np.count_nonzero((self.bg_white[gy0:gy0 + lbh, gx0:gx0 + lbw] == 0) & (bg_diff[gy0:gy0 + lbh, gx0:gx0 + lbw] > 52)))
                if fresh < max(8, int(self.ball_min_a * 0.85)):
                    continue
            if aspect < best_aspect:
                best_aspect = aspect
                b_id = int(body_lab[iy, ix])
                iso = 1 if (b_id == 0 or body_area[b_id] < 3 * cnt) else 0
                best = [cx, cy, iso, float(cnt)]
        return best


# ---------- 30fps 추적 & 강사 제외 & 공 관성 비터비 ----------

def strip_excluded_frames(frames: list[dict[str, Any]], excludes_m: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if not excludes_m or not frames:
        return frames
    out = []
    for f in frames:
        nf = {
            **f,
            "players": [list(pl) for pl in f["players"]],
            **({"split": list(f["split"])} if "split" in f else {}),
            "uncol": list(f.get("uncol", [])),
        }
        if "reid" in f and f["reid"] is not None:
            nf["reid"] = {
                "p": [list(pl) for pl in f["reid"]["p"]],
                **({"s": list(f["reid"]["s"])} if "s" in f["reid"] else {}),
            }
        out.append(nf)

    def trace(ex_t: float, ex_pos: list[float], idxs: list[int]):
        x, y = ex_pos[0], ex_pos[1]
        vx, vy = 0.0, 0.0
        lt = ex_t
        seen = True
        for i in idxs:
            f = out[i]
            dt = abs(f["t"] - lt)
            held = min(dt, 2.5)
            px = x + vx * min(dt, 0.5)
            py = y + vy * min(dt, 0.5)
            max_r = (1.1 + 7.0 * dt) if (seen and dt <= 0.25) else (0.9 + 3.5 * held)
            best = None
            for t_idx, pl in enumerate(f["players"]):
                for j, d in enumerate(pl):
                    c = math.hypot(d[0] - px, d[1] - py)
                    if c <= max_r and (best is None or c < best["c"]):
                        best = {"kind": "p", "t": t_idx, "j": j, "d": d, "c": c}
            for q, u in enumerate(f.get("uncol", [])):
                c = math.hypot(u[0] - px, u[1] - py)
                if c <= max_r * 0.85 and (best is None or c + 0.15 < best["c"]):
                    best = {"kind": "u", "q": q, "d": [u[0], u[1]], "c": c}
            if best is not None:
                if 0 < dt <= 0.4 and seen:
                    vx = 0.5 * ((best["d"][0] - x) / dt) + 0.5 * vx
                    vy = 0.5 * ((best["d"][1] - y) / dt) + 0.5 * vy
                else:
                    vx, vy = 0.0, 0.0
                x, y = best["d"][0], best["d"][1]
                lt = f["t"]
                seen = True
                if best["kind"] == "p":
                    f["players"][best["t"]].pop(best["j"])
                    if "reid" in f and f["reid"] is not None and best["t"] < len(f["reid"]["p"]):
                        f["reid"]["p"][best["t"]].pop(best["j"])
                    if "split" in f:
                        new_sp = []
                        for sp in f["split"]:
                            if sp[0] == best["t"] and sp[1] == best["j"]:
                                continue
                            if sp[0] == best["t"] and sp[1] > best["j"]:
                                new_sp.append([sp[0], sp[1] - 1, sp[2]])
                            else:
                                new_sp.append(sp)
                        if new_sp:
                            f["split"] = new_sp
                        else:
                            del f["split"]
                    if "reid" in f and f["reid"] is not None and "s" in f["reid"]:
                        new_rs = []
                        for sp in f["reid"]["s"]:
                            if sp[0] == best["t"] and sp[1] == best["j"]:
                                continue
                            if sp[0] == best["t"] and sp[1] > best["j"]:
                                new_rs.append([sp[0], sp[1] - 1, sp[2]])
                            else:
                                new_rs.append(sp)
                        if new_rs:
                            f["reid"]["s"] = new_rs
                        else:
                            del f["reid"]["s"]
                else:
                    f["uncol"].pop(best["q"])
            else:
                seen = False

    for ex in excludes_m:
        s0 = min(range(len(out)), key=lambda i: abs(out[i]["t"] - ex["t"]))
        trace(out[s0]["t"], ex["pos"], list(range(s0, len(out))))
        if s0 > 0:
            trace(out[s0]["t"], ex["pos"], list(range(s0 - 1, -1, -1)))
    return out


def roster_counts(frames: list[dict[str, Any]], n_teams: int, court: list[float], roster_out: float = 0.75) -> list[int]:
    counts = []
    for t in range(n_teams):
        freq: dict[int, int] = {}
        best, arg = 0, 0
        for f in frames:
            k = sum(1 for d in f["players"][t] if outside_of(d, court) <= roster_out)
            freq[k] = freq.get(k, 0) + 1
            if freq[k] > best or (freq[k] == best and k > arg):
                best, arg = freq[k], k
        counts.append(arg)
    return counts


def assign_hungarian(cost: np.ndarray, far: float = 1e9) -> list[int]:
    n, m = cost.shape
    if n == 0 or m == 0:
        return [-1] * n
    r_ind, c_ind = linear_sum_assignment(cost)
    out = [-1] * n
    for r, c in zip(r_ind, c_ind):
        if cost[r, c] < far:
            out[int(r)] = int(c)
    return out


def _norm_vec(v: np.ndarray | list[float] | None) -> np.ndarray | None:
    if v is None:
        return None
    arr = np.asarray(v, dtype=np.float32)
    if arr.ndim != 1 or arr.size == 0:
        return None
    nrm = float(np.linalg.norm(arr))
    if nrm < 1e-6 or not math.isfinite(nrm):
        return None
    return arr / nrm


def _cos_sim(a: np.ndarray | None, b: np.ndarray | None) -> float:
    if a is None or b is None or a.shape != b.shape:
        return 0.0
    return float(max(-1.0, min(1.0, float(np.dot(a, b)))))


def _blend_vec(a: np.ndarray, wa: float, b: np.ndarray, wb: float) -> np.ndarray:
    c = a * wa + b * wb
    nrm = float(np.linalg.norm(c))
    return (c / nrm).astype(np.float32) if nrm > 1e-6 else a.copy()


def resolve_same_team_swaps(
    pos: np.ndarray,
    hid: np.ndarray,
    clean_obs: list[list[np.ndarray | None]],
    frames: list[dict[str, Any]],
    idxs: list[int],
    vmax: float = 9.5,
    margin: float = 0.8,
    min_sep: float = 0.032,
    swap_gain: float = 0.052,
    anchor: list[np.ndarray | None] | None = None,
) -> int:
    """
    몸싸움·교차·가려짐 이벤트(두 트랙 거리 <= 1.5m 또는 가려짐 중 <= 3.0m) 전후의
    순수 고립 외형(clean_obs)을 2x2 교차 대조해 번호가 뒤바뀐 구간을 물리 점프 없이 자동 복원한다.
    """
    M = pos.shape[0]
    K = len(idxs)
    if M < 2 or K < 6:
        return 0

    def p_at(r: int, step: int) -> tuple[float, float]:
        fi = idxs[step]
        return float(pos[r, 2 * fi]), float(pos[r, 2 * fi + 1])

    def h_at(r: int, step: int) -> int:
        return int(hid[r, idxs[step]])

    def t_at(step: int) -> float:
        return float(frames[idxs[step]]["t"])

    events: list[dict[str, int]] = []
    for a in range(M):
        for b in range(a + 1, M):
            cur = None
            for s in range(1, K - 1):
                ax, ay = p_at(a, s)
                bx, by = p_at(b, s)
                d = math.hypot(ax - bx, ay - by)
                ha, hb = h_at(a, s), h_at(b, s)
                if d <= 1.50 or ((ha or hb) and d <= 3.0):
                    if cur is not None and abs(t_at(s) - t_at(cur["e"])) <= 0.45:
                        cur["e"] = s
                    else:
                        if cur is not None:
                            events.append(cur)
                        cur = {"a": a, "b": b, "s": s, "e": s}
            if cur is not None:
                events.append(cur)

    if not events:
        return 0
    events.sort(key=lambda ev: (ev["e"], ev["s"], ev["a"], ev["b"]))

    cur_anchor = list(anchor) if anchor is not None else None

    def gather_pre(r: int, before_step: int) -> np.ndarray | None:
        t_ref = t_at(before_step)
        acc = None
        cnt = 0
        if cur_anchor is not None and cur_anchor[r] is not None:
            a0 = _norm_vec(cur_anchor[r])
            if a0 is not None:
                acc = a0.astype(np.float64) * 1.2
                cnt += 1
        for s in range(before_step):
            emb = clean_obs[r][idxs[s]]
            if emb is None:
                continue
            w = 1.0 if abs(t_ref - t_at(s)) <= 6.0 else 0.45
            acc = (emb.astype(np.float64) * w) if acc is None else (acc + emb.astype(np.float64) * w)
            cnt += 1
        return _norm_vec(acc) if cnt >= 2 else None

    def gather_post(r: int, partner: int, after_step: int) -> np.ndarray | None:
        t_ref = t_at(after_step)
        acc = None
        cnt = 0
        for s in range(after_step, K):
            if abs(t_at(s) - t_ref) > 8.0:
                break
            rx, ry = p_at(r, s)
            tangled = False
            for o in range(M):
                if o == r:
                    continue
                ox, oy = p_at(o, s)
                lim = 1.45 if o == partner else 1.25
                if math.hypot(rx - ox, ry - oy) <= lim or (h_at(r, s) and h_at(o, s)):
                    tangled = True
                    break
            if tangled and cnt >= 2:
                break
            emb = clean_obs[r][idxs[s]]
            if emb is None:
                continue
            acc = emb.astype(np.float64) if acc is None else (acc + emb.astype(np.float64))
            cnt += 1
        return _norm_vec(acc) if cnt >= 2 else None

    fixed = 0
    for ev in events:
        a, b, s, e = ev["a"], ev["b"], ev["s"], ev["e"]
        pre_a, pre_b = gather_pre(a, s), gather_pre(b, s)
        if pre_a is None or pre_b is None:
            continue
        if 1.0 - _cos_sim(pre_a, pre_b) < min_sep:
            continue

        post_a, post_b = gather_post(a, b, e + 1), gather_post(b, a, e + 1)
        if post_a is None or post_b is None:
            continue

        aa, bb = _cos_sim(pre_a, post_a), _cos_sim(pre_b, post_b)
        ab, ba = _cos_sim(pre_a, post_b), _cos_sim(pre_b, post_a)
        gain = (ab + ba) - (aa + bb)
        if not (ab > aa and ba > bb and gain >= swap_gain):
            continue

        best_piv = -1
        best_score = math.inf
        for p in range(max(1, s), e + 1):
            dt = max(0.02, abs(t_at(p) - t_at(p - 1)))
            max_step = margin + vmax * dt
            ax0, ay0 = p_at(a, p - 1)
            bx0, by0 = p_at(b, p - 1)
            ax1, ay1 = p_at(a, p)
            bx1, by1 = p_at(b, p)
            d_ab = math.hypot(bx1 - ax0, by1 - ay0)
            d_ba = math.hypot(ax1 - bx0, ay1 - by0)
            if not h_at(a, p - 1) and not h_at(b, p) and d_ab > max_step:
                continue
            if not h_at(b, p - 1) and not h_at(a, p) and d_ba > max_step:
                continue
            score = math.hypot(ax1 - bx1, ay1 - by1) + 0.25 * (d_ab + d_ba) - 0.2 * (h_at(a, p) + h_at(b, p))
            if score < best_score:
                best_score = score
                best_piv = p

        if best_piv < 1:
            continue

        for step in range(best_piv, K):
            fi = idxs[step]
            tx, ty = float(pos[a, 2 * fi]), float(pos[a, 2 * fi + 1])
            pos[a, 2 * fi], pos[a, 2 * fi + 1] = pos[b, 2 * fi], pos[b, 2 * fi + 1]
            pos[b, 2 * fi], pos[b, 2 * fi + 1] = tx, ty
            th = int(hid[a, fi])
            hid[a, fi] = hid[b, fi]
            hid[b, fi] = th
            clean_obs[a][fi], clean_obs[b][fi] = clean_obs[b][fi], clean_obs[a][fi]
        fixed += 1

    return fixed


def track_players_30fps(
    frames: list[dict[str, Any]],
    counts: list[int],
    court: list[float],
    names: list[str],
    return_stats: bool = False,
) -> list[dict[str, Any]] | tuple[list[dict[str, Any]], dict[str, Any]]:
    N = len(frames)
    L, W = court
    ROSTER_OUT = 0.75
    VMAX, MARGIN, TAU, VHOLD = 9.5, 0.8, 0.5, 0.5
    EDGE, TIGHT, CONFIRM = 1.0, 0.8, max(3, int(round(0.25 / max(0.02, frames[1]["t"] - frames[0]["t"])) if N > 1 else 3))
    HOLD_MAX, SPLIT_NEAR, BIG_SHARE = 2.0, 1.0, 0.25
    BR_TOL, BR_SEP, BR_LEN, BR_MIN, BR_MAX = 0.6, 0.5, 1.5, 0.3, 2.0
    ISO_DIST, MATE_NEAR = 1.12, 1.80
    W_OPEN, W_CLOSE, W_REACQ = 0.28, 2.45, 3.25
    EXT_HOLD, EXT_SIM = 3.6, 0.78
    sample_dt = (frames[-1]["t"] - frames[0]["t"]) / max(1, N - 1) if N > 1 else 0.1
    FILL_GAP = max(3, int(round(0.32 / max(0.01, sample_dt))))
    has_reid = any("reid" in f and f["reid"] is not None for f in frames)

    in_play = [[
        [d for d in f["players"][t] if outside_of(d, court) <= ROSTER_OUT]
        for t in range(len(counts))
    ] for f in frames]

    all_idx = next((i for i in range(N) if all(len(in_play[i][t]) == counts[t] for t in range(len(counts)))), -1)
    starts = []
    for t, c in enumerate(counts):
        s = all_idx if all_idx >= 0 else next((i for i in range(N) if len(in_play[i][t]) == c), -1)
        if s < 0:
            raise RuntimeError(f"'{names[t]}' 팀 선수 {c}명이 코트 안에서 동시에 보이는 장면이 없어요. 팀 색이나 인원을 확인해 주세요.")
        starts.append((s, sorted(in_play[s][t], key=lambda p: p[0])))

    kid_areas = []
    for t in range(len(counts)):
        vals = sorted([v for f in frames for v in f.get("kidFg", [[] for _ in counts])[t]])
        kid_areas.append(vals[len(vals) // 2] if vals else 0.0)

    used_uncol: dict[int, set[int]] = {}
    FAR = 1e9

    def g_of(dt: float) -> float:
        return TAU * (1.0 - math.exp(-min(dt, VHOLD) / TAU)) * max(0.0, 1.0 - max(0.0, dt - VHOLD) / VHOLD)

    def is_edge(d: list[float]) -> bool:
        return d[0] < EDGE or d[1] < EDGE or d[0] > L - EDGE or d[1] > W - EDGE

    def run_team(
        team: int,
        init: list[list[float]],
        idxs: list[int],
        pos: np.ndarray,
        hid: np.ndarray,
        seed_embs: list[np.ndarray | None] | None = None,
        clean_obs: list[list[np.ndarray | None]] | None = None,
    ) -> list[np.ndarray | None] | None:
        tr = [{"x": p[0], "y": p[1], "vx": 0.0, "vy": 0.0, "lt": frames[idxs[0]]["t"], "seen": True, "chain": None, "br": None} for p in init]
        alone = [0] * len(tr)
        big_n = [0] * len(tr)
        use_reid = has_reid and clean_obs is not None
        bank = []
        if use_reid:
            for r in range(len(init)):
                sd = _norm_vec(seed_embs[r]) if (seed_embs is not None and r < len(seed_embs)) else None
                bank.append({"long": sd, "rec": sd.copy() if sd is not None else None, "n": 3 if sd is not None else 0})

        def id_vec(r: int) -> np.ndarray | None:
            if not use_reid or bank[r]["n"] < 1:
                return None
            return _blend_vec(bank[r]["long"], 0.65, bank[r]["rec"], 0.35)

        def observe(r: int, emb_raw) -> np.ndarray | None:
            v = _norm_vec(emb_raw)
            if v is None or not use_reid:
                return None
            b = bank[r]
            if b["n"] == 0:
                b["long"] = v
                b["rec"] = v.copy()
                b["n"] = 1
            else:
                a_l = (1.0 / (b["n"] + 1)) if b["n"] < 18 else 0.025
                b["long"] = _blend_vec(b["long"], 1.0 - a_l, v, a_l)
                b["rec"] = _blend_vec(b["rec"], 0.86, v, 0.14)
                b["n"] += 1
            return v

        def ahead(k: dict[str, Any], t: float):
            dt = abs(t - k["lt"])
            g = g_of(dt)
            return k["x"] + k["vx"] * g, k["y"] + k["vy"] * g, dt

        def take(k: dict[str, Any], d: list[float], t: float):
            dt = abs(t - k["lt"])
            if k["seen"] and 0 < dt <= 0.35:
                vx = 0.5 * ((d[0] - k["x"]) / dt) + 0.5 * k["vx"]
                vy = 0.5 * ((d[1] - k["y"]) / dt) + 0.5 * k["vy"]
                sp = math.hypot(vx, vy)
                if sp > VMAX:
                    vx *= VMAX / sp
                    vy *= VMAX / sp
                k["vx"], k["vy"] = vx, vy
            else:
                k["vx"], k["vy"] = 0.0, 0.0
            k["x"], k["y"], k["lt"] = d[0], d[1], t

        for i in idxs:
            f = frames[i]
            raw = f["players"][team]
            raw_emb = (f.get("reid") or {}).get("p", [[] for _ in counts])[team] if use_reid else None
            ok, used_det = set(), set()
            preds = [ahead(k, f["t"]) for k in tr]
            cands = [s for s in f.get("split", []) if s[0] == team]
            det = raw
            det_emb = [raw_emb[j] if (raw_emb is not None and j < len(raw_emb)) else None for j in range(len(raw))] if use_reid else None
            det_split = [False] * len(raw)

            if cands and len(raw) < len(tr):
                use_map: dict[int, list[list[float]]] = {}
                cur_n = len(raw)
                for _, j, parts in cands:
                    owners = [r for r in range(len(tr)) if tr[r]["seen"] and any(math.hypot(p[0] - preds[r][0], p[1] - preds[r][1]) <= SPLIT_NEAR for p in parts)]
                    is_big = any(alone[r] > 0 and big_n[r] >= BIG_SHARE * alone[r] for r in owners)
                    if not owners or is_big or cur_n + len(parts) - 1 > len(tr):
                        continue
                    use_map[j] = parts
                    cur_n += len(parts) - 1
                if use_map:
                    det = [pt for j, d in enumerate(raw) for pt in use_map.get(j, [d])]
                    det_split = [ (j in use_map) for j in range(len(raw)) for _ in use_map.get(j, [raw[j]]) ]
                    if use_reid:
                        s_map = {s[1]: s[2] for s in (f.get("reid") or {}).get("s", []) if s[0] == team}
                        new_embs = []
                        for j in range(len(raw)):
                            if j in use_map:
                                new_embs.extend(s_map.get(j, [None] * len(use_map[j])))
                            else:
                                new_embs.append(raw_emb[j] if (raw_emb is not None and j < len(raw_emb)) else None)
                        det_emb = new_embs

            if det:
                norm_det_emb = [_norm_vec(e) for e in det_emb] if (use_reid and det_emb is not None) else None
                cost = np.full((len(tr), len(det)), FAR, dtype=np.float64)
                for r, k in enumerate(tr):
                    held = min(preds[r][2], HOLD_MAX)
                    iv = id_vec(r) if use_reid else None
                    min_mate = math.inf
                    if use_reid:
                        for r2 in range(len(tr)):
                            if r2 != r:
                                min_mate = min(min_mate, math.hypot(preds[r][0] - preds[r2][0], preds[r][1] - preds[r2][1]))
                    for j, d in enumerate(det):
                        emb = norm_det_emb[j] if norm_det_emb is not None else None
                        sim = _cos_sim(iv, emb) if (iv is not None and emb is not None) else None
                        can_ext = use_reid and (not k["seen"]) and HOLD_MAX < preds[r][2] <= EXT_HOLD and sim is not None and sim >= EXT_SIM
                        h_lim = min(preds[r][2], EXT_HOLD) if can_ext else held
                        if math.hypot(d[0] - k["x"], d[1] - k["y"]) > MARGIN + VMAX * h_lim:
                            continue
                        c = math.hypot(d[0] - preds[r][0], d[1] - preds[r][1])
                        if is_edge(d) and (not k["seen"] or c > TIGHT):
                            continue
                        if sim is not None:
                            if not k["seen"]:
                                w_r = W_REACQ if preds[r][2] > 0.25 else W_CLOSE
                            elif min_mate < MATE_NEAR or det_split[j]:
                                w_r = W_CLOSE * max(0.4, 1.0 - min_mate / (MATE_NEAR * 1.25))
                            else:
                                w_r = W_OPEN
                            c += w_r * max(0.0, 1.0 - sim)
                        cost[r, j] = c
                full = len(raw) == len(tr)
                others_all = [op for t_i, pl in enumerate(f["players"]) if t_i != team for op in pl] if use_reid else []
                for r, j in enumerate(assign_hungarian(cost, FAR)):
                    if j >= 0:
                        take(tr[r], det[j], f["t"])
                        tr[r]["chain"] = None
                        ok.add(r)
                        used_det.add(j)
                        if full:
                            alone[r] += 1
                            if any(s[1] == j for s in cands):
                                big_n[r] += 1
                        if use_reid and norm_det_emb is not None and norm_det_emb[j] is not None and (not det_split[j]) and outside_of(det[j], court) <= 0.4:
                            d_pt = det[j]
                            near_d = math.inf
                            for q, dq in enumerate(det):
                                if q != j:
                                    near_d = min(near_d, math.hypot(d_pt[0] - dq[0], d_pt[1] - dq[1]))
                            for op in others_all:
                                near_d = min(near_d, math.hypot(d_pt[0] - op[0], d_pt[1] - op[1]))
                            if near_d >= ISO_DIST:
                                unit_v = observe(r, norm_det_emb[j])
                                if unit_v is not None and clean_obs is not None:
                                    clean_obs[r][i] = unit_v

            # 가장자리 재획득 확인
            edge_cand = []
            for r, k in enumerate(tr):
                if r in ok:
                    continue
                last = k["chain"][-1] if k["chain"] else None
                held = min(preds[r][2], HOLD_MAX)
                for j, d in enumerate(det):
                    if j in used_det or not is_edge(d) or outside_of(d, court) > ROSTER_OUT:
                        continue
                    if math.hypot(d[0] - k["x"], d[1] - k["y"]) > MARGIN + VMAX * held:
                        continue
                    c = math.hypot(d[0] - preds[r][0], d[1] - preds[r][1])
                    if c > 1.5 + 3.0 * held:
                        continue
                    cont = last is not None and math.hypot(d[0] - last["d"][0], d[1] - last["d"][1]) <= MARGIN + VMAX * abs(f["t"] - last["t"])
                    edge_cand.append((0 if cont else 1, c, r, j, cont))
            edge_cand.sort()
            got = set()
            for _, _, r, j, cont in edge_cand:
                if r in got or j in used_det:
                    continue
                got.add(r)
                used_det.add(j)
                k, d = tr[r], det[j]
                chain = [*k["chain"], {"i": i, "t": f["t"], "d": d}] if cont else [{"i": i, "t": f["t"], "d": d}]
                if len(chain) < CONFIRM:
                    k["chain"] = chain
                    continue
                for e in chain[:-1]:
                    pos[r, 2 * e["i"]] = e["d"][0]
                    pos[r, 2 * e["i"] + 1] = e["d"][1]
                    hid[r, e["i"]] = 0
                c0 = chain[0]
                dt_c = abs(f["t"] - c0["t"])
                k["x"], k["y"], k["lt"], k["chain"] = d[0], d[1], f["t"], None
                ok.add(r)
                vx = (d[0] - c0["d"][0]) / dt_c if dt_c > 0 else 0.0
                vy = (d[1] - c0["d"][1]) / dt_c if dt_c > 0 else 0.0
                sp = math.hypot(vx, vy)
                if sp > VMAX:
                    vx *= VMAX / sp
                    vy *= VMAX / sp
                k["vx"], k["vy"] = vx, vy

            # 조끼 색 일시 소실 브리지
            bridged = set()
            kid_a = kid_areas[team]
            uncol = f.get("uncol", [])
            if uncol and kid_a > 0:
                colored = [pt for pl in f["players"] for pt in pl]
                bc = []
                for r, k in enumerate(tr):
                    if r in ok or r in got or not (k["br"] or k["seen"]):
                        continue
                    t0_ref = k["br"]["t0"] if k["br"] else k["lt"]
                    if abs(f["t"] - t0_ref) > BR_LEN + 1e-9:
                        continue
                    px, py, _ = ahead(k["br"], f["t"]) if k["br"] else preds[r]
                    for q, u in enumerate(uncol):
                        if q in used_uncol.get(i, set()):
                            continue
                        z = u[2] / kid_a
                        c = math.hypot(u[0] - px, u[1] - py)
                        if BR_MIN <= z <= BR_MAX and c <= BR_TOL and all(math.hypot(cd[0] - u[0], cd[1] - u[1]) >= BR_SEP for cd in colored):
                            bc.append((c, r, q))
                bc.sort()
                taken = set()
                for _, r, q in bc:
                    if q in taken or r in bridged:
                        continue
                    taken.add(q)
                    bridged.add(r)
                    k, u = tr[r], uncol[q]
                    if k["br"] is None:
                        dt_o = abs(f["t"] - k["lt"])
                        o1 = [u[0] - (k["x"] + k["vx"] * dt_o), u[1] - (k["y"] + k["vy"] * dt_o)]
                        k["br"] = {"t0": k["lt"], "x": k["x"], "y": k["y"], "vx": k["vx"], "vy": k["vy"], "lt": k["lt"], "seen": True, "o1": o1, "cells": []}
                    take(k["br"], u, f["t"])
                    k["br"]["cells"].append((i, u[0], u[1], q))

            for r, k in enumerate(tr):
                if r not in ok and r not in got:
                    k["chain"] = None
                if k["br"] is not None and r in ok:
                    b = k["br"]
                    ex, ey, _ = ahead(b, f["t"])
                    if len(b["cells"]) > FILL_GAP and math.hypot(k["x"] - ex, k["y"] - ey) <= BR_TOL:
                        dt_e = abs(f["t"] - b["lt"])
                        o2 = [(b["x"] + b["vx"] * dt_e) - k["x"], (b["y"] + b["vy"] * dt_e) - k["y"]]
                        t1 = frames[b["cells"][0][0]]["t"]
                        denom = max(1e-6, f["t"] - t1)
                        for ci, ux, uy, q in b["cells"]:
                            a = (frames[ci]["t"] - t1) / denom
                            pos[r, 2 * ci] = ux - (b["o1"][0] + (o2[0] - b["o1"][0]) * a)
                            pos[r, 2 * ci + 1] = uy - (b["o1"][1] + (o2[1] - b["o1"][1]) * a)
                            hid[r, ci] = 0
                            used_uncol.setdefault(ci, set()).add(q)
                if k["br"] is not None and r not in bridged:
                    k["br"] = None
                pos[r, 2 * i] = k["x"]
                pos[r, 2 * i + 1] = k["y"]
                hid[r, i] = 0 if r in ok else 1
                k["seen"] = r in ok
        return [b["long"] for b in bank] if use_reid else None

    players_out = []
    total_swaps_fixed = 0
    for team, c in enumerate(counts):
        start_idx, init = starts[team]
        pos = np.zeros((len(init), 2 * N), dtype=np.float32)
        hid = np.zeros((len(init), N), dtype=np.uint8)
        fwd_idxs = list(range(start_idx, N))
        bwd_idxs = list(range(start_idx, -1, -1))
        if not has_reid:
            run_team(team, init, fwd_idxs, pos, hid)
            run_team(team, init, bwd_idxs, pos, hid)
        else:
            clean_obs: list[list[np.ndarray | None]] = [[None] * N for _ in range(len(init))]
            f0 = frames[start_idx]
            raw0 = f0["players"][team]
            emb0 = (f0.get("reid") or {}).get("p", [[] for _ in counts])[team]
            init_seed: list[np.ndarray | None] = []
            for ix, iy in init:
                j_match = next((j for j, d in enumerate(raw0) if d[0] == ix and d[1] == iy), -1)
                if j_match < 0 or j_match >= len(emb0) or emb0[j_match] is None:
                    init_seed.append(None)
                    continue
                near_d = math.inf
                for t_i, pl in enumerate(f0["players"]):
                    for q, op in enumerate(pl):
                        if t_i == team and q == j_match:
                            continue
                        near_d = min(near_d, math.hypot(ix - op[0], iy - op[1]))
                init_seed.append(_norm_vec(emb0[j_match]) if near_d >= ISO_DIST else None)

            learned = run_team(team, init, fwd_idxs, pos, hid, seed_embs=init_seed, clean_obs=clean_obs)
            total_swaps_fixed += resolve_same_team_swaps(pos, hid, clean_obs, frames, fwd_idxs, vmax=VMAX, margin=MARGIN, anchor=init_seed)

            refined_seed: list[np.ndarray | None] = []
            for r in range(len(init)):
                acc = None
                cnt = 0
                for fi in fwd_idxs:
                    e_v = clean_obs[r][fi]
                    if e_v is None:
                        continue
                    acc = e_v.astype(np.float64) if acc is None else (acc + e_v.astype(np.float64))
                    cnt += 1
                    if cnt >= 40:
                        break
                if cnt >= 2:
                    refined_seed.append(_norm_vec(acc))
                else:
                    refined_seed.append(learned[r] if (learned is not None and r < len(learned) and learned[r] is not None) else init_seed[r])

            run_team(team, init, bwd_idxs, pos, hid, seed_embs=refined_seed, clean_obs=clean_obs)
            if len(bwd_idxs) >= 6:
                total_swaps_fixed += resolve_same_team_swaps(pos, hid, clean_obs, frames, bwd_idxs, vmax=VMAX, margin=MARGIN, anchor=refined_seed)

        # 짧은 가려짐 직선 보간 (0.3초 이하, 초속 7m 이하)
        for r in range(len(init)):
            k = 0
            while k < N:
                if hid[r, k] == 0:
                    k += 1
                    continue
                e = k
                while e + 1 < N and hid[r, e + 1] == 1:
                    e += 1
                a, b = k - 1, e + 1
                if a >= 0 and b < N and (e - k + 1) <= FILL_GAP:
                    dt_g = frames[b]["t"] - frames[a]["t"]
                    dist = math.hypot(float(pos[r, 2 * b] - pos[r, 2 * a]), float(pos[r, 2 * b + 1] - pos[r, 2 * a + 1]))
                    if dt_g > 0 and dist / dt_g <= 7.0:
                        for j in range(k, e + 1):
                            u = (frames[j]["t"] - frames[a]["t"]) / dt_g
                            pos[r, 2 * j] = pos[r, 2 * a] + (pos[r, 2 * b] - pos[r, 2 * a]) * u
                            pos[r, 2 * j + 1] = pos[r, 2 * a + 1] + (pos[r, 2 * b + 1] - pos[r, 2 * a + 1]) * u
                            hid[r, j] = 0
                k = e + 1
            players_out.append({"team": team, "pos": pos[r], "hidden": hid[r]})
    if return_stats:
        return players_out, {"reidUsed": has_reid, "reidSwapsFixed": total_swaps_fixed}
    return players_out


def estimate_ball_size(frames: list[dict[str, Any]], court: list[float], scale_fn) -> float | None:
    open_ch: list[list[tuple[list[float], float]]] = []
    done_ch: list[list[tuple[list[float], float]]] = []
    for f in frames:
        p_pts = [pt for pl in f.get("players", []) for pt in pl]
        pts = [
            b for b in f["ball"]
            if b[2] == 1 and len(b) >= 4 and b[3] > 0 and outside_of(b, court) <= 0.0
            and all(math.hypot(p[0] - b[0], p[1] - b[1]) > 0.58 for p in p_pts)
        ]
        used = set()
        nxt = []
        for ch in open_ch:
            last, _ = ch[-1]
            v = [last[0] - ch[-2][0][0], last[1] - ch[-2][0][1]] if len(ch) > 1 else None
            best_k, bd = -1, 1e9
            for k, q in enumerate(pts):
                if k in used:
                    continue
                s = math.hypot(q[0] - last[0], q[1] - last[1])
                if s > 2.5:
                    continue
                acc = math.hypot(q[0] - last[0] - v[0], q[1] - last[1] - v[1]) if v else 0.0
                if acc > 1.0:
                    continue
                if acc + 0.1 * s < bd:
                    bd = acc + 0.1 * s
                    best_k = k
            if best_k >= 0:
                used.add(best_k)
                ch.append((pts[best_k], f["t"]))
                nxt.append(ch)
            else:
                done_ch.append(ch)
        for k, q in enumerate(pts):
            if k not in used:
                nxt.append([(q, f["t"])])
        open_ch = nxt
    done_ch.extend(open_ch)
    vals = []
    for ch in done_ch:
        if len(ch) < 5:
            continue
        for k in range(1, len(ch)):
            q, t = ch[k]
            p, t0 = ch[k - 1]
            dt = round((t - t0) * 1e6) / 1e6
            if dt > 0 and math.hypot(q[0] - p[0], q[1] - p[1]) / dt >= 3.0:
                am = q[3] / scale_fn(q[0], q[1])
                if 0.006 <= am <= 0.22:
                    vals.append(am)
    vals.sort()
    return vals[len(vals) // 2] if len(vals) >= 10 else None


def track_ball_v3(frames: list[dict[str, Any]], court: list[float], am: float | None, scale_fn) -> np.ndarray:
    N = len(frames)
    if N == 0:
        return np.zeros(0, dtype=np.float32)
    sample_dt = (frames[-1]["t"] - frames[0]["t"]) / max(1, N - 1) if N > 1 else 0.1
    step_scale = sample_dt / 0.1  # 30fps에서는 프레임당 비용을 시간 비례로 스케일링

    GRID = 0.35
    freq: dict[tuple[int, int], int] = {}
    for f in frames:
        seen_c = set()
        for b in f["ball"]:
            key = (int(math.floor(b[0] / GRID)), int(math.floor(b[1] / GRID)))
            if key not in seen_c:
                seen_c.add(key)
                freq[key] = freq.get(key, 0) + 1

    def is_static(b: list[float]) -> bool:
        if N < int(4.0 / max(0.01, sample_dt)):
            return False
        out = outside_of(b, court)
        lim = max(int(round(1.4 / max(0.01, sample_dt))), int(math.ceil((0.08 if out > 0.15 else 0.24) * N)))
        gx, gy = int(math.floor(b[0] / GRID)), int(math.floor(b[1] / GRID))
        cnt = max((freq.get((gx + dx, gy + dy), 0) for dx in (-1, 0, 1) for dy in (-1, 0, 1)), default=0)
        return cnt >= lim

    tol = math.log(1.5)

    def size_pen(c: list[float]) -> float:
        if am is None or len(c) < 4 or c[3] <= 0:
            return 0.0
        area_m = c[3] / scale_fn(c[0], c[1])
        if area_m > 0.31:
            return 4.0
        return max(-0.45, 1.5 * (abs(math.log(c[3] / (am * scale_fn(c[0], c[1])))) - tol))

    MISS = 1.05 * step_scale
    REACQ_FREE = 0.85
    REACQ_ATT = 1.8
    CONT_ATT = 0.34 * step_scale
    max_dribble_frames = int(round(6.5 / max(0.01, sample_dt)))

    prev = [{"cost": 0.0, "back": -1, "pos": None, "vx": 0.0, "vy": 0.0, "hasV": False, "seeded": False, "att": 0}]
    hist = []
    for i, f in enumerate(frames):
        dt = max(0.015, f["t"] - frames[i - 1]["t"] if i > 0 else sample_dt)
        p_pts = [pt for pl in f.get("players", []) for pt in pl]
        cands = [b for b in f["ball"] if not is_static(b)]
        cur = [{"cost": math.inf, "back": 0, "pos": None, "vx": 0.0, "vy": 0.0, "hasV": False, "seeded": False, "att": 0, "free": False}] + [
            {
                "cost": math.inf, "back": 0, "pos": p, "vx": 0.0, "vy": 0.0, "hasV": False, "seeded": False, "att": 0,
                "free": (p[2] == 1 and all(math.hypot(pt[0] - p[0], pt[1] - p[1]) > 0.58 for pt in p_pts)),
            } for p in cands
        ]
        for k, p in enumerate(prev):
            if p["cost"] + MISS < cur[0]["cost"]:
                cur[0]["cost"] = p["cost"] + MISS
                cur[0]["back"] = k

        for j in range(1, len(cur)):
            c = cur[j]
            cp = c["pos"]
            out = outside_of(cp, court)
            sz = size_pen(cp) * step_scale
            free = c["free"]
            for k, p in enumerate(prev):
                pp = p["pos"]
                if pp is None:
                    if out > 1.2:
                        continue
                    tr = REACQ_FREE if free else REACQ_ATT
                    e = (sz + 0.14 * out * step_scale) if free else (MISS + 0.08 * step_scale + max(0.0, sz))
                    tot = p["cost"] + tr + e
                    if tot < c["cost"]:
                        c.update({"cost": tot, "back": k, "vx": 0.0, "vy": 0.0, "hasV": False, "seeded": free, "att": 0 if free else 1})
                    continue
                d = math.hypot(cp[0] - pp[0], cp[1] - pp[1])
                if d > 0.65 + 22.0 * dt:
                    continue
                near_prev = d <= 1.15 + 8.0 * dt
                seeded = free or (p["seeded"] and near_prev)
                att = 0 if free else p["att"] + 1
                if free:
                    e = sz + 0.14 * out * step_scale
                elif seeded and att <= max_dribble_frames:
                    e = CONT_ATT + 0.5 * sz + 0.14 * out * step_scale
                else:
                    e = MISS + 0.06 * step_scale + max(0.0, sz)
                if p["hasV"]:
                    px, py = pp[0] + p["vx"] * dt, pp[1] + p["vy"] * dt
                    pred_err = math.hypot(cp[0] - px, cp[1] - py)
                    tr = 0.14 * d + 0.16 * pred_err
                else:
                    tr = 0.26 * d
                tot = p["cost"] + tr + e
                if tot < c["cost"]:
                    c.update({"cost": tot, "back": k, "vx": (cp[0] - pp[0]) / dt, "vy": (cp[1] - pp[1]) / dt, "hasV": True, "seeded": seeded, "att": att})
        hist.append(cur)
        prev = cur

    out_arr = np.full(2 * N, np.nan, dtype=np.float32)
    best_k = min(range(len(prev)), key=lambda idx: prev[idx]["cost"])
    for i in range(N - 1, -1, -1):
        node = hist[i][best_k]
        if node["pos"] is not None:
            out_arr[2 * i] = node["pos"][0]
            out_arr[2 * i + 1] = node["pos"][1]
        best_k = node["back"]

    last = -1
    for i in range(N):
        if math.isnan(float(out_arr[2 * i])):
            continue
        if last >= 0 and i - last > 1:
            dt_g = frames[i]["t"] - frames[last]["t"]
            if 0 < dt_g <= 0.8:
                dist = math.hypot(float(out_arr[2 * i] - out_arr[2 * last]), float(out_arr[2 * i + 1] - out_arr[2 * last + 1]))
                if dist / dt_g <= 18.0:
                    for j in range(last + 1, i):
                        a = (frames[j]["t"] - frames[last]["t"]) / dt_g
                        out_arr[2 * j] = out_arr[2 * last] + (out_arr[2 * i] - out_arr[2 * last]) * a
                        out_arr[2 * j + 1] = out_arr[2 * last + 1] + (out_arr[2 * i + 1] - out_arr[2 * last + 1]) * a
        last = i
    return out_arr


# ---------- 0.1초 격자 리샘플링 & 웹 앱(js/stats.js) 동일 통계 계산 ----------

def resample_pos(times: list[float], pos: np.ndarray, dt: float = RESULT_DT) -> np.ndarray:
    T = times[-1]
    n = int(math.floor(T / dt)) + 1
    out = np.full(2 * n, np.nan, dtype=np.float32)
    k = 0
    m = len(times)
    for i in range(n):
        t = i * dt
        while k < m - 2 and times[k + 1] < t:
            k += 1
        k1 = min(k + 1, m - 1)
        denom = (times[k1] - times[k]) if k1 > k else 1.0
        a = min(1.0, max(0.0, (t - times[k]) / (denom or 1.0)))
        for d in (0, 1):
            p0, p1 = float(pos[2 * k + d]), float(pos[2 * k1 + d])
            if math.isnan(p0) or math.isnan(p1):
                out[2 * i + d] = p1 if math.isnan(p0) else p0
            else:
                out[2 * i + d] = p0 + (p1 - p0) * a
    return out


def resample_flags(times: list[float], flags: np.ndarray, dt: float = RESULT_DT) -> list[int]:
    n = int(math.floor(times[-1] / dt)) + 1
    out = [0] * n
    k = 0
    m = len(times)
    for i in range(n):
        t = i * dt
        while k < m - 1 and times[k + 1] <= t:
            k += 1
        out[i] = int(flags[k])
    return out


def round2_list(arr: np.ndarray) -> list[float | None]:
    out: list[float | None] = []
    for v in arr:
        fv = float(v)
        out.append(None if math.isnan(fv) else round(fv * 100.0) / 100.0)
    return out


def mov_avg(vals: list[float], k: int) -> list[float]:
    if len(vals) < k:
        return []
    out = []
    s = sum(vals[:k])
    out.append(s / k)
    for i in range(k, len(vals)):
        s += vals[i] - vals[i - k]
        out.append(s / k)
    return out


def fill_stats_exact(result: dict[str, Any]) -> dict[str, Any]:
    """js/stats.js의 fillStats 및 js/track.js의 playerStats·possession과 수학적으로 100% 동일한 통계 계산."""
    dt = float(result["dt"])
    players = result["players"]
    ball = [float("nan") if v is None else float(v) for v in result["ball"]]
    n_cells = len(ball) // 2

    pos_list = [[float("nan") if v is None else float(v) for v in p["path"]] for p in players]

    # 공 소유 및 패스 (POSSESSION: near=1.0, minCells=2, mergeGap=1.0, passGap=4.0)
    owner = [-1] * n_cells
    for i in range(n_cells):
        bx, by = ball[2 * i], ball[2 * i + 1]
        if math.isnan(bx):
            continue
        bd, best = 1.0, -1
        for k, pos in enumerate(pos_list):
            d = math.hypot(pos[2 * i] - bx, pos[2 * i + 1] - by)
            if d < bd:
                bd, best = d, k
        owner[i] = best

    segs = []
    i = 0
    while i < n_cells:
        j = i
        while j < n_cells and owner[j] == owner[i]:
            j += 1
        if owner[i] >= 0 and (j - i) >= 2:
            segs.append({"p": owner[i], "s": i, "e": j})
        i = j

    merged: list[dict[str, int]] = []
    for g in segs:
        if merged and merged[-1]["p"] == g["p"] and (g["s"] - merged[-1]["e"]) * dt <= 1.0 + 1e-9:
            merged[-1]["e"] = g["e"]
        else:
            merged.append(dict(g))

    passes, turnovers = [], []
    for k in range(1, len(merged)):
        a, b = merged[k - 1], merged[k]
        if a["p"] == b["p"]:
            continue
        if (b["s"] - a["e"]) * dt > 4.0:
            continue
        ev = {"from": a["p"], "to": b["p"], "t": round(a["e"] * dt, 1)}
        if players[a["p"]]["team"] == players[b["p"]]["team"]:
            passes.append(ev)
        else:
            turnovers.append(ev)

    for k, p in enumerate(players):
        pos = pos_list[k]
        hid = p["hidden"]
        mask = [1 if (hid[idx] or math.isnan(pos[2 * idx]) or math.isnan(pos[2 * idx + 1])) else 0 for idx in range(n_cells)]
        if n_cells < 12:
            dist, top_speed, sprints = 0.0, 0.0, 0
        else:
            xs = [pos[2 * idx] for idx in range(n_cells)]
            ys = [pos[2 * idx + 1] for idx in range(n_cells)]
            sx = mov_avg(xs, 5)
            sy = mov_avg(ys, 5)
            hid_w = mov_avg([float(m) for m in mask], 6)
            v = []
            for idx in range(len(sx) - 1):
                sp = math.hypot(sx[idx + 1] - sx[idx], sy[idx + 1] - sy[idx]) / dt
                if sp > 9.0 or hid_w[idx] > 0:
                    sp = 0.0
                v.append(sp)
            sprints = sum(1 for idx, sp in enumerate(v) if sp > 4.0 and not (idx > 0 and v[idx - 1] > 4.0))
            v1 = mov_avg(v, int(round(1.0 / dt)))
            dist = sum(v) * dt
            top_speed = max(v1) if v1 else 0.0

        poss_time = sum((g["e"] - g["s"]) * dt for g in merged if g["p"] == k)
        touches = sum(1 for g in merged if g["p"] == k)
        p.update({
            "distance": float(dist),
            "topSpeed": float(top_speed),
            "sprints": int(sprints),
            "possession": float(poss_time),
            "touches": int(touches),
            "passes": sum(1 for x in passes if x["from"] == k),
            "received": sum(1 for x in passes if x["to"] == k),
            "lost": sum(1 for x in turnovers if x["from"] == k),
        })

    result["passes"] = passes
    result["turnovers"] = turnovers
    result["hiddenRate"] = sum(sum(1 for h in p["hidden"] if h) / len(p["hidden"]) for p in players) / len(players)
    return result


# ---------- 전체 파이프라인 실행 ----------

def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def analyze_video(video_path: str, job_path: str, output_path: str,
                  use_yolo: bool = True, yolo_model: str = "yolo11m.pt",
                  sample_fps: float = 30.0, auto_teams: int | None = None,
                  use_reid: bool = True, use_deep_reid: bool = True) -> dict[str, Any]:
    t0 = time.time()
    started_at = datetime.now(timezone.utc).isoformat()
    with open(job_path, "r", encoding="utf-8") as f:
        raw_job = json.load(f)

    if isinstance(raw_job, dict) and raw_job.get("app") == JOB_APP:
        is_job = True
        cfg = dict(raw_job["config"])
        session = raw_job["session"]
        source_name = raw_job.get("sourceName") or os.path.basename(video_path)
    else:
        is_job = False
        cfg = dict(raw_job)
        session = None
        source_name = os.path.basename(video_path)

    W, H = int(cfg["width"]), int(cfg["height"])
    print(f"[1/4] 배경 정합 및 빈 코트 생성 중 ({W}×{H})…")
    bg, _, aligned_samples = build_aligned_background(video_path, W, H, cfg["corners"], n_samples=30)

    # 팀 목록이 비어 있거나 --auto-teams가 지정되면 AI가 스스로 팀 색상·조끼 유무를 군집화해 결정
    need_auto = (auto_teams is not None) or not cfg.get("teams")
    if need_auto:
        yolo_tmp = None
        if use_yolo:
            try:
                from ultralytics import YOLO
                yolo_tmp = YOLO(yolo_model)
            except Exception:
                yolo_tmp = None
        target_k = int(auto_teams) if (auto_teams is not None and auto_teams >= 2) else 0
        detected_teams = auto_detect_teams_colab(aligned_samples, bg, cfg["corners"], cfg["court"], yolo_model=yolo_tmp, target_teams=target_k)
        if not detected_teams:
            raise RuntimeError("영상에서 자동으로 팀 색상을 찾지 못했어요. 웹에서 팀 조끼를 한 번씩 찍어 작업 파일을 만들어 주세요.")
        cfg["teams"] = detected_teams
        print(f"      자동 팀 감지 완료: {' · '.join(t['name'] for t in detected_teams)} ({len(detected_teams)}팀)")

    det_engine = HybridDetector(
        cfg, bg, use_yolo=use_yolo, yolo_model_name=yolo_model,
        use_reid=use_reid, use_deep_reid=use_deep_reid,
    )
    reid_mode = "off" if not use_reid else ("hybrid-c4-deep" if det_engine.deep_reid.active else "radial-28d")
    body_px = det_engine.measure_body_sizes(aligned_samples)
    print(f"      팀별 기준 몸 크기: {' / '.join(str(int(round(x))) for x in body_px)} px · 외형 Re-ID: {reid_mode}")

    cap = cv2.VideoCapture(video_path)
    src_fps = float(cap.get(cv2.CAP_PROP_FPS) or 30.0)
    total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    step = max(1, int(round(src_fps / sample_fps))) if sample_fps > 0 else 1

    print(f"[2/4] 프레임 정합 및 선수·공 검출 중 (원본 {src_fps:.1f}fps, 분석 간격 {step}프레임)…")
    dets: list[dict[str, Any]] = []
    prev_gray = None
    frame_idx = 0
    while True:
        ok, frm = cap.read()
        if not ok or frm is None:
            break
        if frame_idx % step == 0:
            t_sec = frame_idx / src_fps
            if frm.shape[1] != W or frm.shape[0] != H:
                frm = cv2.resize(frm, (W, H), interpolation=cv2.INTER_AREA)
            d, prev_gray = det_engine.detect_frame(frm, prev_gray)
            d["t"] = round(t_sec, 6)
            dets.append(d)
            if len(dets) % 150 == 0 and total_frames > 0:
                pct = min(100, int(round(100.0 * frame_idx / total_frames)))
                print(f"      진행 {pct}% ({frame_idx}/{total_frames} 프레임)")
        frame_idx += 1
    cap.release()
    if not dets:
        raise RuntimeError("영상에서 분석할 프레임을 읽지 못했어요.")

    print(f"[3/4] 30fps 다중 객체 추적 및 공 물리 비터비 추적 중 ({len(dets)}장)…")
    work_dets = dets
    if cfg.get("excludes"):
        ex_m = [{"t": float(e["t"]), "pos": list(apply_h_pt(det_engine.Hm, float(e["x"]), float(e["y"])))} for e in cfg["excludes"]]
        work_dets = strip_excluded_frames(dets, ex_m)

    auto_counts = roster_counts(work_dets, len(cfg["teams"]), det_engine.court)
    counts = [int(t.get("count") or auto_counts[idx]) for idx, t in enumerate(cfg["teams"])]
    team_names = [str(t["name"]) for t in cfg["teams"]]

    tracked, reid_stats = track_players_30fps(work_dets, counts, det_engine.court, team_names, return_stats=True)
    if reid_stats["reidSwapsFixed"] > 0:
        print(f"      외형 Re-ID 검증: 몸싸움·교차 뒤 번호 바뀜 {reid_stats['reidSwapsFixed']}회 자동 복원")
    times = [float(d["t"]) for d in work_dets]
    scale_fn = area_scale_fn(cfg["corners"], det_engine.court)
    am = estimate_ball_size(work_dets, det_engine.court, scale_fn)
    ball_raw = track_ball_v3(work_dets, det_engine.court, am, scale_fn)

    players_grid = [
        {"team": p["team"], "pos": resample_pos(times, p["pos"], RESULT_DT), "hidden": resample_flags(times, p["hidden"], RESULT_DT)}
        for p in tracked
    ]
    ball_grid = resample_pos(times, ball_raw, RESULT_DT)

    team_num: dict[int, int] = {}
    players_out = []
    for pid, p in enumerate(players_grid):
        t_id = p["team"]
        team_num[t_id] = team_num.get(t_id, 0) + 1
        path_r2 = [0.0 if v is None else float(v) for v in round2_list(p["pos"])]
        players_out.append({
            "id": pid,
            "team": t_id,
            "label": f"{cfg['teams'][t_id]['name']} {team_num[t_id]}",
            "distance": 0.0, "topSpeed": 0.0, "sprints": 0,
            "possession": 0.0, "touches": 0, "passes": 0, "received": 0, "lost": 0,
            "path": path_r2,
            "hidden": p["hidden"],
        })

    ball_r2 = round2_list(ball_grid)
    seen_ball = sum(1 for i in range(0, len(ball_r2), 2) if ball_r2[i] is not None)
    n_grid = len(ball_r2) // 2

    result = fill_stats_exact({
        "dt": RESULT_DT,
        "court": [float(cfg["court"][0]), float(cfg["court"][1])],
        "teams": [{"name": str(t["name"]), "color": str(t["color"])} for t in cfg["teams"]],
        "counts": counts,
        "duration": float(times[-1]),
        "players": players_out,
        "ball": ball_r2,
        "passes": [],
        "turnovers": [],
        "hiddenRate": 0.0,
        "ballSeen": float(seen_ball / max(1, n_grid)),
        "video": {
            "width": W,
            "height": H,
            "corners": [[float(pt[0]), float(pt[1])] for pt in cfg["corners"]],
        },
    })

    elapsed_s = int(round(time.time() - t0))
    if is_job:
        doc = {
            "app": RESULT_APP,
            "version": FILE_VERSION,
            "session": session,
            "result": result,
            "analysis": {
                "engine": ENGINE_NAME,
                "sourceName": source_name,
                "tool": "colab/colab_analyzer.py",
                "yoloUsed": det_engine.yolo is not None,
                "reidUsed": bool(reid_stats["reidUsed"]),
                "reidMode": reid_mode,
                "reidSwapsFixed": int(reid_stats["reidSwapsFixed"]),
                "sampleFps": round(src_fps / step, 2),
                "frames": len(dets),
                "video": {
                    "file": os.path.basename(video_path),
                    "sha256": sha256_file(video_path),
                    "width": W,
                    "height": H,
                    "duration": round(float(times[-1]), 3),
                },
                "bodyPx": [round(x, 1) for x in body_px],
                "startedAt": started_at,
                "finishedAt": datetime.now(timezone.utc).isoformat(),
                "seconds": elapsed_s,
            },
        }
    else:
        doc = result

    Path(output_path).parent.mkdir(parents=True, exist_ok=True)
    tmp_path = f"{output_path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False)
    os.replace(tmp_path, output_path)

    print(f"[4/4] 완료! ({elapsed_s}초) -> {output_path}")
    print(f"      인원 {'/'.join(map(str, result['counts']))} · 가려짐 {result['hiddenRate']*100:.1f}% · 공 보임 {result['ballSeen']*100:.1f}%")
    return doc


def main():
    ap = argparse.ArgumentParser(description="풋살 코치 Colab GPU 30fps 정밀 분석기 (colab-v1)")
    ap.add_argument("video", help="원본 드론 수업 영상 경로 (mp4/mov)")
    ap.add_argument("job", help="웹에서 받은 작업 설정 파일(…-작업.json) 또는 설정 JSON")
    ap.add_argument("output", help="저장할 결과 파일 경로(…-결과.json)")
    ap.add_argument("--no-yolo", action="store_true", help="YOLO 없이 고속 정합 비전 모드로만 실행")
    ap.add_argument("--yolo-model", default="yolo11m.pt", help="사용할 Ultralytics YOLO 가중치 (기본 yolo11m.pt)")
    ap.add_argument("--fps", type=float, default=30.0, help="분석 샘플링 FPS (기본 30.0)")
    ap.add_argument("--auto-teams", type=int, nargs="?", const=0, default=None,
                    help="AI가 스스로 팀 색상을 감지해 나눔 (값 생략 또는 0이면 팀 수 자동, 2~4면 해당 팀 수로 군집화)")
    ap.add_argument("--no-reid", action="store_true", help="선수 외형 재식별(Re-ID) 비활성화")
    ap.add_argument("--no-deep-reid", action="store_true", help="딥러닝 패치 Re-ID 융합 없이 고속 28차원 동심원 외형 Re-ID만 사용")
    args = ap.parse_args()
    analyze_video(args.video, args.job, args.output, use_yolo=not args.no_yolo, yolo_model=args.yolo_model,
                  sample_fps=args.fps, auto_teams=args.auto_teams,
                  use_reid=not args.no_reid, use_deep_reid=not args.no_deep_reid)


if __name__ == "__main__":
    main()

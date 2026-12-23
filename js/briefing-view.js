// 선수 브리핑 모드 화면 (#b-<sessionId>):
// 다음 수업 시작 전 5~10분 동안 중·고등학생들과 함께 보며 몰입할 수 있는 TV 중계 스타일 매치 센터.
// 선생님 편집/검수 메뉴를 숨기고, 중계 그래픽 오버레이·슬로모션 리플레이·자동 하이라이트 점프·프로 선수 카드를 보여 준다.
import { $, mount, onLeave, esc, sessionVideos, orgIndex } from './app.js';
import * as store from './store.js';
import { fit, drawCourt, courtHeight, heatCanvas, fmtTime } from './court.js';
import { homography, applyH } from './vision.js';
import { computeBriefing } from './briefing.js';
import { prepareCardContext, exportPlayerCardPng, exportSquadPosterPng, exportAllPlayerCardsPng } from './card-image.js';
import { createReplay3DController } from './replay3d.js';

const hexA = (hex, a) => hex + Math.round(Math.max(0, Math.min(1, a)) * 255).toString(16).padStart(2, '0');

function roundRect(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

export async function renderBriefing(id) {
  mount('t-briefing');
  let left = false, stop = null;
  onLeave(() => { left = true; stop?.(); });

  const [s, allSessions, kids, org] = await Promise.all([
    store.getSession(id), store.listSessions(), store.listKids(), orgIndex(),
  ]);
  if (left) return false;
  if (!s) throw new Error('이 수업 기록을 찾을 수 없어요');

  const R = s.result, P = R.players, [L, W] = R.court, dt = R.dt, N = R.ball.length / 2, T = R.teams;
  const brf = computeBriefing(R, {
    assign: s.assign,
    currentSessionId: s.id,
    currentDate: s.date,
    historySessions: allSessions,
  });
  const tc = brf.tactics;

  const col = p => T[p.team]?.color || '#3ce093';
  const teamCol = t => T[t]?.color || '#3ce093';
  const num = p => (tc.gk[p.team] === p.id ? 'GK' : p.label.split(' ').pop());
  const nameOf = p => kids.find(k => k.id === s.assign?.[p.id])?.name || p.label;

  let sel = null; // null = 전체 보기, 숫자 = 스포트라이트 선수 id
  let rate = 1.0;
  let bannerTimer = null;
  const show = { spot: true, speed: true, trail: true, hull: false };

  $('#bBack').href = '#s-' + id;
  $('#bToTac').href = '#t-' + id;
  $('#bTitle').textContent = s.title;
  $('#bMeta').textContent = `${org.groupLabel(s.groupId)} · ${s.date} · 코트 ${L}×${W}m · 선수 ${P.length}명`;
  $('#bMiniSize').textContent = `${L} × ${W} m`;
  $('#bDur').textContent = `/ ${fmtTime(R.duration)}`;

  // ---------- 시계 · 3D SAOT 컨트롤러 · 영상 연결 ----------
  const v = $('#bv');
  const pitchCv = $('#bPitch');
  const replay3d = createReplay3DController({ R, brf, nameOf, numOf: num });
  let url = sessionVideos.get(id), ct = 0, playing = false, pausedForVar = false, lastNow = null, lastKey = '';
  let stageMode = url ? 'video' : '3d'; // '3d' | '2d' | 'video'

  function syncCamButtons() {
    const cur = replay3d.preset;
    document.querySelectorAll('#bCamBar [data-bcam]').forEach(btn => {
      btn.classList.toggle('on', btn.dataset.bcam === cur);
    });
    const autoBtn = $('#bVarAuto');
    if (autoBtn) {
      autoBtn.setAttribute('aria-pressed', replay3d.varAutoEnabled);
      autoBtn.textContent = replay3d.varAutoEnabled ? '자동 VAR: ON' : '자동 VAR: OFF';
    }
  }

  function syncStageLayout() {
    const hasVid = !!url;
    if (stageMode === 'video' && !hasVid) stageMode = '3d';
    const showVideo = stageMode === 'video' && hasVid;
    $('#bModeVideo').hidden = !hasVid;
    $('#bVideoBox').hidden = !showVideo;
    $('#bPitchMain').hidden = showVideo;
    $('#bCamBar').hidden = stageMode !== '3d';
    $('#bMiniBox').hidden = !hasVid;
    $('#bLinkWrap').hidden = hasVid;
    pitchCv.classList.toggle('mode-3d', stageMode === '3d');
    document.querySelectorAll('#bStageBar [data-bmode]').forEach(btn => {
      btn.setAttribute('aria-selected', btn.dataset.bmode === stageMode);
    });
    syncCamButtons();
    lastKey = '';
  }

  function setStageMode(mode) {
    if (mode === 'video' && !url) return;
    if (stageMode !== mode) {
      replay3d.clearDirector();
      if (pausedForVar && url) { pausedForVar = false; }
      stageMode = mode;
      syncStageLayout();
    }
  }

  const detach3D = replay3d.attachInteraction(pitchCv, () => {
    syncCamButtons();
    lastKey = '';
  });

  document.querySelectorAll('#bStageBar [data-bmode]').forEach(btn => {
    btn.onclick = () => setStageMode(btn.dataset.bmode);
  });
  document.querySelectorAll('#bCamBar [data-bcam]').forEach(btn => {
    btn.onclick = () => {
      replay3d.setPreset(btn.dataset.bcam);
      syncCamButtons();
      lastKey = '';
    };
  });
  $('#bVarAuto').onclick = () => {
    replay3d.setVarAuto(!replay3d.varAutoEnabled);
    syncCamButtons();
    flashBanner(replay3d.varAutoEnabled ? '자동 VAR 라인 판독 연출 켜짐' : '자동 VAR 라인 판독 연출 꺼짐');
  };

  const attach = u => {
    url = u; sessionVideos.set(id, u);
    v.src = u; v.playbackRate = rate;
    stageMode = 'video';
    syncStageLayout();
  };
  if (url) attach(url); else syncStageLayout();
  $('#bFile').onchange = e => { const f = e.target.files[0]; if (f) attach(URL.createObjectURL(f)); };

  const getT = () => (url ? v.currentTime : ct);
  const setT = (t, keepDirector = false) => {
    const clamped = Math.max(0, Math.min(R.duration, t));
    if (!keepDirector) {
      replay3d.clearDirector();
      pausedForVar = false;
    }
    if (url) v.currentTime = clamped; else ct = clamped;
    lastKey = '';
  };
  const play = () => {
    pausedForVar = false;
    if (url) { v.playbackRate = rate; v.play().catch(() => {}); }
    else playing = true;
  };
  const togglePlay = () => {
    replay3d.clearDirector();
    if (pausedForVar && url) { pausedForVar = false; v.pause(); return; }
    if (url) { if (v.paused) play(); else v.pause(); }
    else playing = !playing;
  };

  function runManualVarCheck() {
    if (stageMode !== '3d') setStageMode('3d');
    const snap = replay3d.triggerInstantVar(getT(), sel, performance.now());
    if (snap) {
      const sign = snap.margin >= 0 ? '+' : '';
      flashBanner(`VAR 판독 · ${snap.verdictKo} (${sign}${snap.margin.toFixed(2)}m)`);
      lastKey = '';
    }
  }
  $('#bVarNow').onclick = runManualVarCheck;

  const clock = $('#bClock');
  clock.max = R.duration;
  clock.oninput = () => setT(+clock.value);
  $('#bPlay').onclick = togglePlay;
  $('#bPrev3').onclick = () => setT(getT() - 3);
  $('#bRate').onclick = () => {
    rate = rate === 1.0 ? 0.5 : 1.0;
    $('#bRate').textContent = rate === 1.0 ? '1.0×' : '0.5× 슬로';
    $('#bRate').setAttribute('aria-pressed', rate !== 1.0);
    if (url) v.playbackRate = rate;
  };
  $('#bFull').onclick = () => {
    const root = $('#brfRoot');
    if (document.fullscreenElement) document.exitFullscreen?.();
    else root.requestFullscreen?.().catch(() => {});
  };
  document.querySelectorAll('#view [data-btg]').forEach(btn => {
    btn.onclick = () => {
      const k = btn.dataset.btg;
      show[k] = !show[k];
      btn.setAttribute('aria-pressed', show[k]);
      lastKey = '';
    };
  });

  function flashBanner(text) {
    const el = $('#bBanner');
    el.textContent = text;
    el.hidden = false;
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => { if (!left) el.hidden = true; }, 3800);
  }

  // ---------- 상단 선수 선택 로스터 바 ----------
  function selectPlayer(pid) {
    sel = pid;
    renderRoster();
    renderCard();
    lastKey = '';
  }

  function renderRoster() {
    const el = $('#bRoster'); el.innerHTML = '';
    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = 'brf-chip' + (sel == null ? ' on' : '');
    allBtn.innerHTML = '<span>전체 코트</span>';
    allBtn.onclick = () => selectPlayer(null);
    el.append(allBtn);

    P.forEach(p => {
      const prof = brf.profiles[p.id];
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'brf-chip' + (sel === p.id ? ' on' : '');
      b.innerHTML = `<span class="dot" style="background:${col(p)}"></span><span>${esc(nameOf(p))}</span><small>${esc(prof.position.code)}</small>`;
      b.onclick = () => selectPlayer(sel === p.id ? null : p.id);
      el.append(b);
    });
  }

  // ---------- 하이라이트 타임라인 마커 & 명장면 카드 ----------
  function hlText(ev) {
    if (ev.kind === 'shot') {
      const tag = ev.onTarget ? 'SHOT ON TARGET' : 'SHOT · xG';
      return {
        tag,
        cls: 'shot',
        title: `${nameOf(P[ev.playerId])} · ${ev.kmh.toFixed(1)} km/h`,
        sub: `${ev.outcomeKo} · ${ev.xg.toFixed(2)} xG (${fmtTime(ev.peakT)})`,
      };
    }
    if (ev.kind === 'sprint') return { tag: 'TOP SPRINT', cls: 'sprint', title: `${nameOf(P[ev.playerId])} · ${ev.kmh.toFixed(1)} km/h`, sub: `${ev.meters}m 질주 (${fmtTime(ev.peakT)})` };
    if (ev.kind === 'buildup') {
      const names = [...new Set(ev.players)].slice(0, 3).map(pid => nameOf(P[pid])).join(' → ');
      return { tag: `${ev.count}연속 패스`, cls: 'buildup', title: `${T[ev.team]?.name || '팀'} 빌드업`, sub: `${names} (${fmtTime(ev.peakT)})` };
    }
    return { tag: '드리블 돌파', cls: 'carry', title: `${nameOf(P[ev.playerId])} · ${ev.meters}m 전진`, sub: `${ev.seconds}초 볼 운반 (${fmtTime(ev.peakT)})` };
  }

  function jumpHighlight(ev) {
    selectPlayer(ev.kind === 'buildup' ? null : ev.playerId);
    if (ev.kind === 'buildup') { show.trail = true; document.querySelector('[data-btg="trail"]')?.setAttribute('aria-pressed', 'true'); }
    const seq = stageMode === '3d' ? replay3d.startHighlightSequence(ev) : null;
    setT(seq ? seq.seekT : ev.seekT, Boolean(seq));
    const info = hlText(ev);
    flashBanner(`${info.tag} · ${info.title}`);
    play();
  }

  function renderHighlights() {
    const mk = $('#bMarkers'), box = $('#bHighlights');
    mk.innerHTML = ''; box.innerHTML = '';
    if (!brf.highlights.length) {
      box.innerHTML = '<p class="empty">감지된 하이라이트 구간이 아직 없어요. 아래 재생 바로 자유롭게 돌려 보세요.</p>';
      return;
    }
    for (const ev of brf.highlights) {
      const pct = Math.max(0, Math.min(100, (ev.peakT / Math.max(1, R.duration)) * 100));
      const dot = document.createElement('i');
      const mkCol = ev.kind === 'shot' ? '#ff5c8a' : ev.kind === 'buildup' ? '#7dd3fc' : ev.kind === 'carry' ? '#fbbf24' : '#c8f904';
      dot.className = 'brf-mk';
      dot.style.left = pct + '%';
      dot.style.background = mkCol;
      mk.append(dot);

      const info = hlText(ev);
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'brf-hl';
      card.innerHTML = `<div class="brf-hl-top"><span class="brf-hl-tag ${info.cls}">${esc(info.tag)}</span><span>${fmtTime(ev.peakT)}</span></div>
        <b>${esc(info.title)}</b><span>${esc(info.sub)}</span>`;
      card.onclick = () => jumpHighlight(ev);
      box.append(card);
    }
  }

  // ---------- 우측 프로 매치 카드 (개인 선택 시 EA FC/Opta 카드 · 전체 보기 시 매치 리더보드) ----------
  const heatCache = new Map();
  const heatOf = pid => {
    if (!heatCache.has(pid)) heatCache.set(pid, heatCanvas([P[pid].path], L, W));
    return heatCache.get(pid);
  };
  let exporting = false;
  const makeCardCtx = () => prepareCardContext({
    session: s, kids, groupLabel: org.groupLabel(s.groupId), allSessions,
  });

  function renderCard() {
    const box = $('#bCard');
    if (sel == null) {
      const topDist = [...P].sort((a, b) => b.distance - a.distance)[0];
      const topSpd = [...P].sort((a, b) => b.topSpeed - a.topSpeed)[0];
      const topDefP = [...P].sort((a, b) => ((brf.epl?.players[b.id]?.recoveries || 0) + (brf.epl?.players[b.id]?.pressingActions || 0)) - ((brf.epl?.players[a.id]?.recoveries || 0) + (brf.epl?.players[a.id]?.pressingActions || 0)))[0];
      const duo = brf.topDuo;
      const eplTeams = brf.epl?.teams || [];
      const [tA, tB] = tc.teams;
      const xgCompare = tA != null && tB != null && eplTeams[tA] && eplTeams[tB]
        ? `<div class="pcard-duo"><b>EPL 매치 요약</b> · 기대득점 <b>${esc(T[tA].name)} ${eplTeams[tA].xg.toFixed(2)}</b> vs <b>${eplTeams[tB].xg.toFixed(2)} ${esc(T[tB].name)}</b> · 공간 지배 <b>${eplTeams[tA].pitchControlPct}% : ${eplTeams[tB].pitchControlPct}%</b></div>`
        : '';
      const defCount = (brf.epl?.players[topDefP.id]?.recoveries || 0) + (brf.epl?.players[topDefP.id]?.pressingActions || 0);
      box.innerHTML = `
        <div class="tac-label">경기 부문별 1위 <small>상단에서 선수를 선택하면 6대 공식 능력치 카드와 스포트라이트가 켜집니다</small></div>
        <div class="pcard-stats">
          <div class="pstat"><small>최다 활동량</small><b>${esc(nameOf(topDist))}</b><small>${Math.round(topDist.distance)} m</small></div>
          <div class="pstat"><small>최고 스피드</small><b>${esc(nameOf(topSpd))}</b><small>${(topSpd.topSpeed * 3.6).toFixed(1)} km/h</small></div>
          <div class="pstat"><small>수비·압박 1위</small><b>${esc(nameOf(topDefP))}</b><small>탈취·압박 ${defCount}회</small></div>
        </div>
        ${xgCompare}
        ${duo ? `<div class="pcard-duo"><b>최다 패스 호흡</b> · ${esc(nameOf(P[duo.playerA]))} ↔ ${esc(nameOf(P[duo.playerB]))} (${duo.count}회 연결)</div>` : ''}
        ${brf.epl?.coachingNotes?.length ? `<div class="pcard-arch"><b>EPL TACTICAL BRIEFING</b><span>${brf.epl.coachingNotes.map(esc).join('<br>')}</span></div>` : ''}
        <div class="pcard-export-row">
          <button type="button" class="btn pcard-btn" id="bSavePoster">스쿼드 포스터 PNG</button>
          <button type="button" class="btn pcard-btn-sec" id="bSaveAllCards">개인 카드 일괄 (${P.length}장)</button>
        </div>
        <div class="tac-label" style="margin-top:4px">선수별 플레이 유형</div>
        <div class="list" style="margin-top:0">
          ${P.map(p => {
            const pf = brf.profiles[p.id];
            return `<button type="button" class="brf-hl" data-pick="${p.id}" style="flex-direction:row;justify-content:space-between;align-items:center">
              <span><span class="dot" style="background:${col(p)};margin-right:6px;vertical-align:-1px"></span><b>${esc(nameOf(p))}</b> <small style="color:#8c918d">${esc(pf.position.code)} · OVR ${pf.ratings.ovr}</small></span>
              <span style="color:#c8f904;font-weight:700;font-size:12px">${esc(pf.archetype.tag)}</span>
            </button>`;
          }).join('')}
        </div>`;
      box.querySelectorAll('[data-pick]').forEach(b => { b.onclick = () => selectPlayer(+b.dataset.pick); });
      const bPoster = $('#bSavePoster'), bAll = $('#bSaveAllCards');
      if (bPoster) bPoster.onclick = async () => {
        if (exporting || left) return;
        exporting = true; bPoster.disabled = true; if (bAll) bAll.disabled = true;
        try {
          const fname = await exportSquadPosterPng(makeCardCtx());
          if (!left) flashBanner(`스쿼드 통합 포스터 저장 완료 (${fname})`);
        } catch (e) {
          if (!left) flashBanner(`포스터 저장 실패: ${e.message}`);
        } finally {
          exporting = false; if (!left) { bPoster.disabled = false; if (bAll) bAll.disabled = false; }
        }
      };
      if (bAll) bAll.onclick = async () => {
        if (exporting || left) return;
        exporting = true; bAll.disabled = true; if (bPoster) bPoster.disabled = true;
        const origTxt = bAll.textContent;
        try {
          await exportAllPlayerCardsPng(makeCardCtx(), {
            onProgress: (k, n) => { if (!left) bAll.textContent = `저장 중 (${k}/${n})…`; },
          });
          if (!left) flashBanner(`출전 선수 ${P.length}명의 개인 카드를 모두 저장했습니다`);
        } catch (e) {
          if (!left) flashBanner(`카드 저장 실패: ${e.message}`);
        } finally {
          exporting = false;
          if (!left) { bAll.textContent = origTxt; bAll.disabled = false; if (bPoster) bPoster.disabled = false; }
        }
      };
      return;
    }

    const p = P[sel], pf = brf.profiles[sel], rt = pf.ratings, ep = pf.epl || {}, isElite = rt.ovr >= 86;
    const bars = [
      ['PAC 스피드', rt.pac],
      ['SHO 슈팅·위협', rt.sho ?? rt.spr],
      ['PAS 패스·전개', rt.pas],
      ['DRI 드리블', rt.dri],
      ['DEF 수비·압박', rt.def ?? rt.sta],
      ['PHY 피지컬', rt.phy ?? rt.sta],
    ];
    const partner = pf.bestPartner ? `${nameOf(P[pf.bestPartner.partnerId])} (${pf.bestPartner.count}회 연결)` : '패스 데이터 집계 중';
    box.innerHTML = `
      <div class="pcard-head">
        <div class="pcard-ovr${isElite ? ' elite' : ''}" style="background:${col(p)}">
          <b>${rt.ovr}</b><span>${esc(pf.position.code)}</span>
        </div>
        <div class="pcard-who">
          <h2>${esc(nameOf(p))}</h2>
          <div class="pcard-role">${esc(T[p.team]?.name || '')} · ${esc(pf.position.role)}</div>
        </div>
      </div>
      <div class="pcard-arch">
        <b>${esc(pf.archetype.tag)}</b>
        <span>${esc(pf.archetype.desc)}</span>
      </div>
      ${pf.growth.length ? `<div class="pcard-badges">${pf.growth.map(g => `<span class="pcard-badge ${g.type === 'pb' ? 'pb' : ''}">${esc(g.text)}</span>`).join('')}</div>` : ''}
      <div class="pcard-bars">
        ${bars.map(([lab, val]) => {
          const bCol = val >= 88 ? '#c8f904' : col(p);
          return `<div class="pbar-row"><span>${lab}</span><div class="pbar-track"><i style="width:${val}%;background:${bCol}"></i></div><b${val >= 88 ? ' style="color:#c8f904"' : ''}>${val}</b></div>`;
        }).join('')}
      </div>
      <div class="pcard-stats">
        <div class="pstat"><small>뛴 거리 · 페이스</small><b>${Math.round(p.distance)}m</b><small>${rt.mPerMin} m/분</small></div>
        <div class="pstat"><small>최고 속도</small><b>${rt.kmh.toFixed(1)} km/h</b><small>고속 ${ep.hsrMeters || 0}m</small></div>
        <div class="pstat"><small>슈팅 · 기대득점</small><b>${ep.shots || 0}회 · ${(ep.xg || 0).toFixed(2)}</b><small>${ep.maxShotKmh ? `최고 ${ep.maxShotKmh}km/h` : `위협 ${ep.xtTotal || 0} xT`}</small></div>
        <div class="pstat"><small>패스 성공 · 전진</small><b>${ep.passAccPct ?? 0}%</b><small>라인돌파 ${(ep.lineBreakingPasses || 0) + (ep.progressivePasses || 0)}회</small></div>
        <div class="pstat"><small>리커버리 · 압박</small><b>${ep.recoveries || 0}회</b><small>압박 ${ep.pressingActions || 0} · 탈취 ${ep.interceptions || 0}</small></div>
        <div class="pstat"><small>질주 · 가감속</small><b>${p.sprints}회</b><small>가감속 ${(ep.accelerations || 0) + (ep.decelerations || 0)}회</small></div>
      </div>
      <div class="pcard-duo"><b>주요 패스 파트너</b> · ${esc(partner)} · 활동 면적 <b>${pf.coverArea} m²</b></div>
      <div>
        <div class="tac-label">개인 히트맵</div>
        <canvas id="pHeatCv"></canvas>
      </div>
      <div class="pcard-export-col">
        ${pf.bestMoment ? '<button type="button" class="btn pcard-btn" id="bMyBest">▶ 이 선수 대표 장면 리플레이</button>' : ''}
        <button type="button" class="btn ${pf.bestMoment ? 'pcard-btn-sec' : 'pcard-btn'}" id="bSaveOneCard">이 선수 카드 PNG 저장 (1080×1440)</button>
      </div>`;

    const hcv = $('#pHeatCv');
    if (hcv) {
      const hw = hcv.clientWidth || 280, hctx = fit(hcv, hw, courtHeight(hw, L, W)), { X, s: sc, pad } = drawCourt(hctx, hw, L, W);
      hctx.drawImage(heatOf(p.id), pad, pad, L * sc, W * sc);
      // 평균 포지션 마커
      const [mx, my] = pf.meanPos;
      hctx.beginPath(); hctx.arc(X(mx), X(my), 7, 0, 7);
      hctx.fillStyle = col(p); hctx.fill(); hctx.lineWidth = 2; hctx.strokeStyle = '#fff'; hctx.stroke();
    }
    const bestBtn = $('#bMyBest');
    if (bestBtn && pf.bestMoment) bestBtn.onclick = () => jumpHighlight(pf.bestMoment);
    const saveOneBtn = $('#bSaveOneCard');
    if (saveOneBtn) saveOneBtn.onclick = async () => {
      if (exporting || left) return;
      exporting = true; saveOneBtn.disabled = true;
      try {
        const fname = await exportPlayerCardPng(makeCardCtx(), p.id);
        if (!left) flashBanner(`${nameOf(p)} 선수 카드 저장 완료 (${fname})`);
      } catch (e) {
        if (!left) flashBanner(`카드 저장 실패: ${e.message}`);
      } finally {
        exporting = false; if (!left) saveOneBtn.disabled = false;
      }
    };
  }

  // ---------- TV 중계 그래픽 오버레이 (드론 영상 위) ----------
  const Hp = homography([[0, 0], [L, 0], [L, W], [0, W]], R.video.corners);
  function drawVideoBroadcast(i, t) {
    if (!url) return;
    const ov = $('#bov'), vw = v.clientWidth, vh = v.clientHeight;
    if (!vw || !vh) return;
    const ctx = fit(ov, vw, vh);
    ov.style.height = '100%';
    const ar = R.video.width / R.video.height, dw = Math.min(vw, vh * ar), dh = dw / ar;
    const ox = (vw - dw) / 2, oy = (vh - dh) / 2, k = dw / R.video.width;
    const at = (mx, my) => { const [px, py] = applyH(Hp, mx, my); return [ox + px * k, oy + py * k]; };
    const baseR = Math.max(10, (0.55 * dw) / L);

    // 1) 팀 대형 폴리곤 (켜졌을 때)
    if (show.hull) {
      for (const tm of tc.teams) {
        const h = tc.hulls[tm]?.[i]; if (!h || h.length < 3) continue;
        ctx.beginPath();
        h.map(([x, y]) => at(x, y)).forEach(([x, y], j) => (j ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        ctx.closePath();
        ctx.fillStyle = hexA(teamCol(tm), 0.14); ctx.fill();
        ctx.strokeStyle = hexA(teamCol(tm), 0.7); ctx.lineWidth = 2; ctx.stroke();
      }
    }

    // 2) 스포트라이트 비네팅 (특정 선수 선택 시)
    if (sel != null && show.spot) {
      const sp = P[sel], [sx, sy] = at(sp.path[2 * i], sp.path[2 * i + 1]);
      const grad = ctx.createRadialGradient(sx, sy, baseR * 1.4, sx, sy, baseR * 5.8);
      grad.addColorStop(0, 'rgba(0,0,0,0)');
      grad.addColorStop(0.55, 'rgba(0,0,0,0.12)');
      grad.addColorStop(1, 'rgba(4,8,6,0.52)');
      ctx.fillStyle = grad;
      ctx.fillRect(ox, oy, dw, dh);
    }

    // 3) 방금 일어난 패스 연결 화살표 (1.1초 동안 표시)
    for (const ps of R.passes || []) {
      const age = t - ps.t;
      if (age >= -0.15 && age <= 1.1) {
        const pa = P[ps.from], pb = P[ps.to];
        if (!pa || !pb) continue;
        const [ax, ay] = at(pa.path[2 * i], pa.path[2 * i + 1]), [bx, by] = at(pb.path[2 * i], pb.path[2 * i + 1]);
        const alpha = Math.max(0.15, 1 - Math.max(0, age) / 1.1);
        ctx.save();
        ctx.strokeStyle = hexA('#ffffff', alpha * 0.85);
        ctx.lineWidth = 2.5;
        ctx.setLineDash([7, 5]);
        ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
        ctx.restore();
      }
    }

    // 4) 공 코멧(혜성) 궤적 & 네온 링
    if (show.trail) {
      const tail = 14;
      for (let j = Math.max(1, i - tail); j <= i; j++) {
        const bx0 = R.ball[2 * (j - 1)], bx1 = R.ball[2 * j];
        if (bx0 == null || bx1 == null) continue;
        const [x0, y0] = at(bx0, R.ball[2 * (j - 1) + 1]), [x1, y1] = at(bx1, R.ball[2 * j + 1]);
        const frac = (j - (i - tail)) / tail;
        ctx.strokeStyle = `rgba(69,255,158,${(frac * 0.85).toFixed(2)})`;
        ctx.lineWidth = 1.5 + frac * 2.5;
        ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
      }
    }
    if (R.ball[2 * i] != null) {
      const [bx, by] = at(R.ball[2 * i], R.ball[2 * i + 1]);
      ctx.beginPath(); ctx.arc(bx, by, 8, 0, 7);
      ctx.strokeStyle = '#45ff9e'; ctx.lineWidth = 2.5; ctx.stroke();
      ctx.beginPath(); ctx.arc(bx, by, 3, 0, 7);
      ctx.fillStyle = '#fff'; ctx.fill();
    }

    // 5) 선수별 이동 궤적 + 입체 발밑 링 + 중계 네임태그 + 실시간 속도 배지
    const order = sel != null ? [...P.filter(p => p.id !== sel), P[sel]] : P;
    for (const p of order) {
      const focused = sel === p.id, dimmed = sel != null && !focused;
      const [x, y] = at(p.path[2 * i], p.path[2 * i + 1]);
      const kmh = brf.speeds[p.id][i] * 3.6;
      const sprinting = kmh >= 14.4;

      if (show.trail && (!dimmed || focused)) {
        const len = focused ? 26 : 16;
        for (let j = Math.max(1, i - len); j <= i; j++) {
          if (p.hidden[j] || p.hidden[j - 1]) continue;
          const [x0, y0] = at(p.path[2 * (j - 1)], p.path[2 * (j - 1) + 1]);
          const [x1, y1] = at(p.path[2 * j], p.path[2 * j + 1]);
          const frac = (j - (i - len)) / len;
          ctx.strokeStyle = hexA(col(p), frac * (focused ? 0.9 : 0.55));
          ctx.lineWidth = 1.5 + frac * (focused ? 3.2 : 2.0);
          ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
        }
      }

      ctx.save();
      ctx.globalAlpha = dimmed ? 0.35 : 1;
      // 3D 원근 타원형 발밑 링 (TV 전술 중계 스타일)
      const rx = baseR * (focused ? 1.35 : 1.05), ry = rx * 0.68;
      ctx.beginPath(); ctx.ellipse(x, y + baseR * 0.25, rx, ry, 0, 0, Math.PI * 2);
      ctx.fillStyle = hexA(col(p), focused ? 0.32 : 0.18); ctx.fill();
      ctx.lineWidth = focused ? 3 : sprinting ? 2.5 : 2;
      ctx.strokeStyle = focused ? '#ffffff' : sprinting ? '#ffd666' : col(p);
      ctx.stroke();

      if (focused) {
        ctx.beginPath(); ctx.ellipse(x, y + baseR * 0.25, rx + 5, ry + 3.5, 0, 0, Math.PI * 2);
        ctx.strokeStyle = hexA(col(p), 0.75); ctx.lineWidth = 1.5; ctx.stroke();
      }

      // 선수 머리 위 네임태그 알약 (선택됐거나 전체 보기일 때 선명하게)
      if (!dimmed) {
        const tag = focused ? `${num(p)} · ${nameOf(p)}` : nameOf(p);
        ctx.font = `bold ${focused ? 12 : 11}px -apple-system,"Apple SD Gothic Neo",sans-serif`;
        const tw = ctx.measureText(tag).width;
        const pw = tw + 14, ph = 18, px = x - pw / 2, py = y - baseR - 22;
        roundRect(ctx, px, py, pw, ph, 6);
        ctx.fillStyle = 'rgba(10,16,14,0.84)'; ctx.fill();
        ctx.strokeStyle = focused ? '#45d492' : hexA(col(p), 0.85); ctx.lineWidth = 1.3; ctx.stroke();
        ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(tag, x, py + ph / 2 + 0.5);

        // 실시간 속도 배지 (스프린트 중이거나 포커스된 선수)
        if (show.speed && (sprinting || (focused && kmh >= 5.0))) {
          const spTxt = `${kmh.toFixed(1)} km/h`;
          ctx.font = '800 11px "Barlow Condensed", sans-serif';
          const sw = ctx.measureText(spTxt).width + 10, sh = 15;
          roundRect(ctx, x - sw / 2, py - sh - 3, sw, sh, 3);
          ctx.fillStyle = sprinting ? '#c8f904' : 'rgba(18,20,19,0.9)';
          ctx.fill();
          ctx.fillStyle = sprinting ? '#10130e' : '#fff';
          ctx.fillText(spTxt, x, py - sh / 2 - 2.5);
        }
      }
      ctx.restore();
    }
  }

  // ---------- 2D 스타디움 전술 보드 (영상이 없을 때는 메인 무대, 영상이 있을 때는 우측 레이더) ----------
  function drawPitchView(canvas, i, t, detailed) {
    const w = canvas.clientWidth;
    if (!w) return;
    const ctx = fit(canvas, w, courtHeight(w, L, W)), { X } = drawCourt(ctx, w, L, W);

    if (show.hull) {
      for (const tm of tc.teams) {
        const h = tc.hulls[tm]?.[i]; if (!h || h.length < 3) continue;
        ctx.beginPath();
        h.forEach(([mx, my], j) => (j ? ctx.lineTo(X(mx), X(my)) : ctx.moveTo(X(mx), X(my))));
        ctx.closePath();
        ctx.fillStyle = hexA(teamCol(tm), 0.2); ctx.fill();
        ctx.strokeStyle = teamCol(tm); ctx.lineWidth = 2; ctx.stroke();
      }
    }

    for (const ps of R.passes || []) {
      const age = t - ps.t;
      if (age >= -0.15 && age <= 1.1) {
        const pa = P[ps.from], pb = P[ps.to];
        if (!pa || !pb) continue;
        ctx.save();
        ctx.strokeStyle = 'rgba(255,255,255,0.8)'; ctx.lineWidth = 2; ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(X(pa.path[2 * i]), X(pa.path[2 * i + 1]));
        ctx.lineTo(X(pb.path[2 * i]), X(pb.path[2 * i + 1]));
        ctx.stroke();
        ctx.restore();
      }
    }

    const order = sel != null ? [...P.filter(p => p.id !== sel), P[sel]] : P;
    for (const p of order) {
      const focused = sel === p.id, dimmed = sel != null && !focused;
      const x = X(p.path[2 * i]), y = X(p.path[2 * i + 1]);
      const kmh = brf.speeds[p.id][i] * 3.6, sprinting = kmh >= 14.4;

      if (show.trail && (!dimmed || focused)) {
        const len = focused ? 24 : 14;
        ctx.beginPath();
        ctx.strokeStyle = col(p);
        ctx.globalAlpha = focused ? 0.85 : 0.45;
        ctx.lineWidth = focused ? 3 : 2;
        let started = false;
        for (let j = Math.max(0, i - len); j <= i; j++) {
          const px = X(p.path[2 * j]), py = X(p.path[2 * j + 1]);
          if (!started) { ctx.moveTo(px, py); started = true; } else ctx.lineTo(px, py);
        }
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      ctx.save();
      ctx.globalAlpha = dimmed ? 0.3 : 1;
      if (focused) {
        ctx.beginPath(); ctx.arc(x, y, detailed ? 16 : 12, 0, 7);
        ctx.fillStyle = hexA(col(p), 0.28); ctx.fill();
      }
      const rad = detailed ? (focused ? 11 : 9) : (focused ? 9 : 7);
      ctx.beginPath(); ctx.arc(x, y, rad, 0, 7);
      ctx.fillStyle = col(p); ctx.fill();
      ctx.lineWidth = sprinting ? 2.5 : 1.8;
      ctx.strokeStyle = sprinting ? '#ffd666' : '#fff'; ctx.stroke();
      ctx.fillStyle = '#fff';
      ctx.font = `bold ${detailed ? 10 : 8.5}px sans-serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(num(p), x, y + 0.5);

      if (detailed && !dimmed) {
        const labelTxt = show.speed && (sprinting || (focused && kmh >= 5))
          ? `${nameOf(p)} · ${kmh.toFixed(1)}km/h`
          : nameOf(p);
        ctx.font = 'bold 11px -apple-system,"Apple SD Gothic Neo",sans-serif';
        ctx.shadowColor = 'rgba(0,0,0,0.85)'; ctx.shadowBlur = 4;
        ctx.fillStyle = sprinting ? '#ffe58f' : '#fff';
        ctx.fillText(labelTxt, x, y - rad - 8);
        ctx.shadowBlur = 0;
      }
      ctx.restore();
    }

    if (R.ball[2 * i] != null) {
      if (show.trail) {
        for (let j = Math.max(1, i - 10); j <= i; j++) {
          if (R.ball[2 * (j - 1)] == null || R.ball[2 * j] == null) continue;
          ctx.strokeStyle = 'rgba(255,255,255,0.65)'; ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(X(R.ball[2 * (j - 1)]), X(R.ball[2 * (j - 1) + 1]));
          ctx.lineTo(X(R.ball[2 * j]), X(R.ball[2 * j + 1]));
          ctx.stroke();
        }
      }
      ctx.beginPath(); ctx.arc(X(R.ball[2 * i]), X(R.ball[2 * i + 1]), detailed ? 5.5 : 4, 0, 7);
      ctx.fillStyle = '#fff'; ctx.fill(); ctx.strokeStyle = '#111'; ctx.lineWidth = 1.5; ctx.stroke();
    }
  }

  // ---------- 단축키 & 애니메이션 루프 ----------
  const onKey = e => {
    if (e.target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); setT(getT() - 3); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); setT(getT() + 3); }
    else if (e.key === 'v' || e.key === 'V') { e.preventDefault(); runManualVarCheck(); }
    else if (e.key === '0' || e.key === 'Escape') { if (sel != null) selectPlayer(null); }
    else if (/^[1-9]$/.test(e.key)) {
      const idx = +e.key - 1;
      if (idx < P.length) selectPlayer(sel === idx ? null : idx);
    }
  };
  addEventListener('keydown', onKey);

  let raf = 0;
  function loop(now) {
    const isPlayingBefore = url ? (!v.paused || pausedForVar) : playing;
    const dirPre = stageMode === '3d' ? replay3d.stepDirector(getT(), now, isPlayingBefore) : null;

    if (dirPre?.freezing) {
      if (url && !v.paused) {
        pausedForVar = true;
        v.pause();
      }
      if (!url && dirPre.freezeT != null) ct = dirPre.freezeT;
    } else {
      if (dirPre?.justReleased && pausedForVar && url) {
        pausedForVar = false;
        v.playbackRate = rate;
        v.play().catch(() => {});
      }
      if (!url && playing && lastNow != null) {
        ct = Math.min(R.duration, ct + (Math.max(0, now - lastNow) / 1000) * rate);
        if (ct >= R.duration) playing = false;
      }
    }
    lastNow = now;

    const rawT = getT();
    const t = dirPre?.freezing && dirPre.freezeT != null ? dirPre.freezeT : rawT;
    const i = Math.max(0, Math.min(N - 1, Math.round(t / dt)));
    const isPlayingUi = url ? (!v.paused || pausedForVar) : playing;

    $('#bPlay').textContent = isPlayingUi ? '❚❚' : '▶';
    if (document.activeElement !== clock) clock.value = t;
    $('#bTime').textContent = fmtTime(t);

    if (stageMode === '3d') {
      replay3d.render(pitchCv, t, dirPre, { sel, show, isPlaying: isPlayingUi });
      if (url) drawPitchView($('#bMini'), i, t, false);
    } else {
      const stateKey = `${stageMode}:${i}:${sel}:${show.spot}:${show.speed}:${show.trail}:${show.hull}:${!!url}`;
      if (stateKey !== lastKey) {
        lastKey = stateKey;
        if (stageMode === 'video' && url) {
          drawVideoBroadcast(i, t);
          drawPitchView($('#bMini'), i, t, false);
        } else {
          drawPitchView(pitchCv, i, t, true);
          if (url) drawPitchView($('#bMini'), i, t, false);
        }
      }
    }
    raf = requestAnimationFrame(loop);
  }

  renderRoster();
  renderHighlights();
  renderCard();
  raf = requestAnimationFrame(loop);

  const onResize = () => { lastKey = ''; renderCard(); };
  addEventListener('resize', onResize);
  v.addEventListener('loadedmetadata', () => { lastKey = ''; });

  stop = () => {
    cancelAnimationFrame(raf);
    clearTimeout(bannerTimer);
    detach3D();
    removeEventListener('keydown', onKey);
    removeEventListener('resize', onResize);
    v.pause();
  };
  return true;
}

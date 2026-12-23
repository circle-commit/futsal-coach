// 화면 전환(#주소)과 홈·학교·반·아이 화면
import * as store from './store.js';
import { fit, fmtTime } from './court.js';

const view = document.getElementById('view');
let cleanup = null;
export const $ = s => view.querySelector(s);
export function mount(id) {
  cleanup?.(); cleanup = null;
  view.replaceChildren(document.getElementById(id).content.cloneNode(true));
}
export const onLeave = fn => { cleanup = fn; };
export const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const sessionVideos = new Map(); // 이번 접속에서 연결한 영상 (저장하지 않음)

/** JSON 파일을 이 컴퓨터로 내려받는다 (어디로도 보내지 않음) */
export function downloadJSON(name, data) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** 확인창 (input이 있으면 입력값, 없으면 true/false) */
export function ask(msg, { input = null, ok = '확인' } = {}) {
  const d = document.getElementById('dialog'), inp = document.getElementById('dlgInput'), yes = document.getElementById('dlgYes'), no = document.getElementById('dlgNo');
  document.getElementById('dlgMsg').textContent = msg;
  yes.textContent = ok; inp.hidden = input === null; inp.value = input ?? '';
  d.hidden = false; (input === null ? yes : inp).focus();
  return new Promise(res => {
    const close = v => { d.hidden = true; yes.onclick = no.onclick = inp.onkeydown = d.onkeydown = null; res(v); };
    yes.onclick = () => close(input === null ? true : inp.value.trim() || null);
    no.onclick = () => close(input === null ? false : null);
    inp.onkeydown = e => { if (e.key === 'Enter') yes.click(); };
    d.onkeydown = e => { if (e.key === 'Escape') no.click(); };
  });
}

// 학교·반 이름표: "한빛초 · 3학년 2반"
export async function orgIndex() {
  const [schools, groups] = await Promise.all([store.listSchools(), store.listGroups()]);
  const school = Object.fromEntries(schools.map(x => [x.id, x])), group = Object.fromEntries(groups.map(g => [g.id, g]));
  const groupLabel = id => (group[id] ? `${school[group[id].schoolId]?.name ?? '?'} · ${group[id].name}` : '반 없음');
  return { schools, groups, school, group, groupLabel };
}
const storeGet = k => { try { return localStorage.getItem(k); } catch { return null; } };
const storeSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };

/** 반환: 다 그렸으면 true, 불러오는 사이 다른 화면으로 가서 그리지 않았으면 false */
async function home() {
  mount('t-home');
  // 불러오는 사이(또는 결과 가져오기 중) 다른 화면으로 가면 그 화면을 덮거나 끌고 가지 않게
  let left = false; onLeave(() => { left = true; });
  const [sessions, kids, org] = await Promise.all([store.listSessions(), store.listKids(), orgIndex()]);
  if (left) return false;

  // 상단 아레나 실시간 KPI 집계
  const kpiEl = $('#heroKpis');
  if (kpiEl) {
    let totalDist = 0, totalDur = 0, totalApps = 0, topSpd = 0, topHolder = '';
    const kidById = Object.fromEntries(kids.map(k => [k.id, k.name]));
    for (const s of sessions) {
      totalDur += s.result?.duration || 0;
      const ps = s.result?.players || [], tms = s.result?.teams || [];
      totalApps += ps.length;
      for (const p of ps) {
        totalDist += p.distance || 0;
        if ((p.topSpeed || 0) > topSpd) {
          topSpd = p.topSpeed;
          const kidId = s.assign?.[p.id];
          topHolder = (kidId && kidById[kidId]) ? kidById[kidId] : (p.label || `${tms[p.team]?.name ?? '선수'} ${(p.id ?? 0) + 1}`);
        }
      }
    }
    const clubCnt = org.schools.filter(sc => sc.id !== store.UNSORTED).length || org.schools.length;
    kpiEl.innerHTML = `
      <div class="kpi-box"><small>분석한 경기</small><b>${sessions.length}<em>경기</em></b><span>${totalDur ? `누적 ${fmtTime(totalDur)}` : '기록 대기 중'}</span></div>
      <div class="kpi-box"><small>등록 선수</small><b>${kids.length}<em>명</em></b><span>소속 ${clubCnt}곳 · ${org.groups.length}개 반</span></div>
      <div class="kpi-box"><small>누적 활동 거리</small><b>${(totalDist / 1000).toFixed(1)}<em>km</em></b><span>연인원 ${totalApps}명 합산</span></div>
      <div class="kpi-box accent"><small>최고 스피드 기록</small><b>${topSpd > 0 ? (topSpd * 3.6).toFixed(1) : '0.0'}<em>km/h</em></b><span>${topHolder ? `기록 보유 · ${esc(topHolder)}` : '첫 경기 분석 후 집계'}</span></div>`;
  }

  const f = $('#filter');
  f.innerHTML = '<option value="">전체</option>' + org.schools.map(sc => `<optgroup label="${esc(sc.name)}"><option value="s:${sc.id}">${esc(sc.name)} 전체</option>` +
    org.groups.filter(g => g.schoolId === sc.id).map(g => `<option value="g:${g.id}">${esc(g.name)}</option>`).join('') + '</optgroup>').join('');
  f.value = storeGet('futsal-filter') || '';
  if (f.selectedIndex < 0) f.value = '';
  const draw = () => {
    storeSet('futsal-filter', f.value);
    const [k, id] = f.value.split(':');
    const list = sessions.filter(s => !k || (k === 'g' ? s.groupId === id : org.group[s.groupId]?.schoolId === id));
    const el = $('#sessions'); el.innerHTML = '';
    if (!list.length) el.innerHTML = sessions.length ? '<p class="empty">선택한 소속의 경기 기록이 아직 없습니다.</p>' : '<p class="empty">아직 등록된 경기가 없습니다. 먼저 <a class="link" href="#orgs">학교 · 명단</a>을 만들고 <b>새 경기 분석</b> 또는 <b>분석 결과 가져오기</b>로 시작하세요.</p>';
    for (const s of list) {
      const a = document.createElement('a'); a.className = 'item'; a.href = '#s-' + s.id;
      const named = Object.values(s.assign || {}).filter(x => kids.some(y => y.id === x)).length;
      const slashes = (s.result.teams || []).map(t => `<i style="background:${esc(t.color || '#121413')}" title="${esc(t.name)}"></i>`).join('');
      const dateTxt = String(s.date || '').replaceAll('-', '.');
      a.innerHTML = `<div class="match-row-left">${slashes ? `<span class="team-slashes">${slashes}</span>` : ''}<span class="match-date-col">${esc(dateTxt)}</span><div><b>${esc(s.title)}</b><div class="match-meta-row"><span>${esc(org.groupLabel(s.groupId))} · ${fmtTime(s.result.duration)} · 선수 ${s.result.players.length}명${named ? ` (이름 연결 ${named}명)` : ''}</span></div></div></div><span class="match-go">브리핑 · 리포트 →</span>`;
      el.append(a);
    }
  };
  f.onchange = draw; draw();
  $('#bExport').onclick = async () => {
    downloadJSON(`풋살코치-백업-${new Date().toISOString().slice(0, 10)}.json`, await store.exportAll()); // 누른 뒤 떠나도 파일은 받음
    if (!left) $('#backupMsg').textContent = '백업 파일을 받았어요.';
  };
  $('#fImport').onchange = async e => {
    const file = e.target.files[0]; if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (left) return;
      if (!(await ask(`백업의 학교 ${data.schools?.length ?? 0}곳, 아이 ${data.kids?.length ?? 0}명, 수업 ${data.sessions?.length ?? 0}개를 불러올까요? 같은 기록은 백업 내용으로 바뀌어요.`, { ok: '불러오기' })) || left) return;
      const r = await store.importAll(data);
      if (left) return; // 그사이 다른 화면으로 갔으면 홈을 다시 그려 덮지 않음 (불러오기는 끝남)
      if (await home()) $('#backupMsg').textContent = `학교 ${r.schools}곳, 아이 ${r.kids}명, 수업 ${r.sessions}개를 불러왔어요.`;
    } catch (err) { if (!left) $('#backupMsg').textContent = '불러오지 못했어요: ' + err.message; }
  };
  // 따로 분석한 결과 파일 가져오기 (백업과 별개, 늘 새 기록)
  try { const imp = await import('./import-analysis.js'); if (left) return false; imp.setupImport({ org, isLeft: () => left }); }
  catch (e) { if (left) return false; $('#impMsg').textContent = '결과 가져오기를 준비하지 못했어요: ' + e.message; }
  return true;
}

// 학교·반 목록
async function orgs() {
  mount('t-orgs');
  const [org, kids, sessions] = await Promise.all([orgIndex(), store.listKids(), store.listSessions()]);
  const el = $('#orgList');
  if (!org.schools.length) el.innerHTML = '<p class="empty">수업하는 학교를 추가하고, 그 아래에 반을 만들어 주세요.</p>';
  for (const sc of org.schools) {
    const box = document.createElement('div'); box.className = 'school';
    const groups = org.groups.filter(g => g.schoolId === sc.id);
    box.innerHTML = `<div class="school-head"><div><b>${esc(sc.name)}</b> <span>${sc.court ? `코트 ${sc.court[0]}×${sc.court[1]}m` : '코트 크기 아직 없음'}</span></div>
      <div class="row-btns"><button class="btn small" data-a="group">반 추가</button>${sc.id === store.UNSORTED ? '' : '<button class="btn small" data-a="rename">이름 바꾸기</button><button class="btn small danger" data-a="del">지우기</button>'}</div></div>
      <div class="list"></div>`;
    const list = box.querySelector('.list');
    if (!groups.length) list.innerHTML = '<p class="empty">아직 반이 없어요.</p>';
    for (const g of groups) {
      const a = document.createElement('a'); a.className = 'item'; a.href = '#g-' + g.id;
      a.innerHTML = `<b>${esc(g.name)}</b><span>아이 ${kids.filter(k => k.groupIds?.includes(g.id)).length}명 · 수업 ${sessions.filter(s => s.groupId === g.id).length}번 ›</span>`;
      list.append(a);
    }
    box.querySelector('[data-a=group]').onclick = async () => {
      const name = await ask(`${sc.name}에 만들 반 이름 (예: 3학년 2반, 방과후 A반)`, { input: '' });
      if (name) { await store.putGroup({ id: store.uid(), schoolId: sc.id, name }); orgs(); }
    };
    box.querySelector('[data-a=rename]')?.addEventListener('click', async () => {
      const name = await ask('학교 이름', { input: sc.name }); if (name) { await store.putSchool({ ...sc, name }); orgs(); }
    });
    box.querySelector('[data-a=del]')?.addEventListener('click', async () => {
      if (!(await ask(`${sc.name}을(를) 지울까요?`, { ok: '지우기' }))) return;
      try { await store.deleteSchool(sc.id); orgs(); } catch (e) { await ask(e.message, { ok: '확인' }); }
    });
    el.append(box);
  }
  $('#bAddSchool').onclick = async () => {
    const name = await ask('학교 이름', { input: '' });
    if (name) { await store.putSchool({ id: store.uid(), name }); orgs(); }
  };
}

const perMin = (s, p) => p.distance / (s.result.duration / 60);

// 반 한 곳: 아이 명단 + 수업별 비교 표
async function group(id) {
  mount('t-group');
  const [org, kids, sessions] = await Promise.all([orgIndex(), store.listKids(), store.listSessions()]);
  const g = org.group[id];
  if (!g) { $('#gName').textContent = '없는 반이에요'; return; }
  const mine = kids.filter(k => k.groupIds?.includes(id)), ss = sessions.filter(s => s.groupId === id).sort((a, b) => a.date.localeCompare(b.date));
  $('#gSchool').textContent = org.school[g.schoolId]?.name ?? '';
  $('#gName').textContent = g.name;
  $('#gMeta').textContent = `아이 ${mine.length}명 · 수업 ${ss.length}번`;
  // 다른 반 아이는 "이름 (학교 · 반)"으로 골라서 같은 아이로 잇는다
  const others = kids.filter(k => !k.groupIds?.includes(id)), label = k => `${k.name} (${k.groupIds.map(org.groupLabel).join(', ')})`;
  $('#allKids').innerHTML = others.map(k => `<option value="${esc(label(k))}">`).join('');
  $('#gKidForm').onsubmit = async e => {
    e.preventDefault();
    const v = $('#gKidName').value.trim(); if (!v) return;
    const ex = others.find(k => label(k) === v);
    await store.putKid(ex ? { ...ex, groupIds: [...ex.groupIds, id] } : { id: store.uid(), name: v, groupIds: [id] });
    group(id);
  };
  const el = $('#gKids');
  if (!mine.length) el.innerHTML = '<p class="empty">아이를 추가하면 수업 결과에서 이름을 고를 때 이 반 아이들이 먼저 나와요.</p>';
  for (const k of mine) {
    const n = ss.filter(s => Object.values(s.assign || {}).includes(k.id)).length;
    const row = document.createElement('div'); row.className = 'item';
    row.innerHTML = `<a href="#k-${k.id}"><b>${esc(k.name)}</b></a><span>이 반 수업 ${n}번 <button class="link">이 반에서 빼기</button></span>`;
    row.querySelector('button').onclick = async () => {
      if (!(await ask(`${k.name}을(를) ${g.name}에서 뺄까요? 기록은 그대로 남아요.`, { ok: '빼기' }))) return;
      await store.putKid({ ...k, groupIds: k.groupIds.filter(x => x !== id) }); group(id);
    };
    el.append(row);
  }
  const t = $('#gTable');
  if (!ss.length) { t.innerHTML = '<tr><td class="empty">이 반에서 분석한 수업이 아직 없어요.</td></tr>'; }
  else {
    t.innerHTML = `<tr><th>아이</th>${ss.map(s => `<th>${esc(s.date.slice(5))}</th>`).join('')}<th>평균</th></tr>` + mine.map(k => {
      const vals = ss.map(s => { const pid = Object.entries(s.assign || {}).find(([, v]) => v === k.id)?.[0]; return pid == null ? null : { s, v: perMin(s, s.result.players[+pid]) }; });
      const got = vals.filter(Boolean);
      return `<tr><td>${esc(k.name)}</td>${vals.map(x => (x ? `<td class="num"><a href="#s-${x.s.id}">${Math.round(x.v)}</a></td>` : '<td>–</td>')).join('')}<td><b>${got.length ? Math.round(got.reduce((a, x) => a + x.v, 0) / got.length) : '–'}</b></td></tr>`;
    }).join('');
  }
  $('#bGRename').onclick = async () => { const n = await ask('반 이름', { input: g.name }); if (n) { await store.putGroup({ ...g, name: n }); group(id); } };
  $('#bGDel').onclick = async () => {
    if (!(await ask(`${g.name}을(를) 지울까요? 아이들은 다른 반에 그대로 남아요.`, { ok: '지우기' }))) return;
    try { await store.deleteGroup(id); location.hash = '#orgs'; } catch (e) { await ask(e.message, { ok: '확인' }); }
  };
}

// 아이 한 명의 수업별 기록 (여러 반에 걸쳐)
async function kid(id) {
  mount('t-kid');
  const [k, sessions, org] = await Promise.all([store.listKids().then(l => l.find(x => x.id === id)), store.listSessions(), orgIndex()]);
  if (!k) { $('#kName').textContent = '명단에 없는 아이예요'; return; }
  const rows = sessions.flatMap(s => Object.entries(s.assign || {}).filter(([, kid]) => kid === id)
    .map(([pid]) => ({ s, p: s.result.players[+pid] }))).filter(r => r.p).sort((a, b) => a.s.date.localeCompare(b.s.date));
  $('#kName').textContent = k.name;
  $('#kGroups').innerHTML = k.groupIds.map(g => `<a class="chip" href="#g-${g}">${esc(org.groupLabel(g))}</a>`).join('');
  $('#kMeta').textContent = rows.length ? `통산 ${rows.length}경기 출전 · 경기당 평균 ${Math.round(rows.reduce((a, r) => a + r.p.distance, 0) / rows.length)}m 활동` : '아직 연결된 매치가 없어요. 매치 결과 화면의 선수 카드 이름 칸에서 이 선수를 지정해 주세요.';

  const vals = rows.map(r => perMin(r.s, r.p));
  const kKpis = $('#kKpis');
  if (kKpis) {
    if (rows.length) {
      const totalM = rows.reduce((a, r) => a + (r.p.distance || 0), 0);
      const pbSpd = Math.max(0, ...rows.map(r => r.p.topSpeed || 0));
      const totalSpr = rows.reduce((a, r) => a + (r.p.sprints || 0), 0);
      const avgPace = vals.reduce((a, v) => a + v, 0) / vals.length;
      const bestPace = Math.max(...vals);
      kKpis.innerHTML = `
        <div class="kpi-box"><small>출전 경기</small><b>${rows.length}<em>경기</em></b><span>소속 반 ${k.groupIds.length}개</span></div>
        <div class="kpi-box"><small>통산 활동 거리</small><b>${totalM >= 1000 ? (totalM / 1000).toFixed(2) : Math.round(totalM)}<em>${totalM >= 1000 ? 'km' : 'm'}</em></b><span>경기당 평균 ${Math.round(totalM / rows.length)}m</span></div>
        <div class="kpi-box accent"><small>개인 최고 스피드</small><b>${(pbSpd * 3.6).toFixed(1)}<em>km/h</em></b><span>통산 전력질주 ${totalSpr}회</span></div>
        <div class="kpi-box"><small>평균 분당 페이스</small><b>${Math.round(avgPace)}<em>m/분</em></b><span>최고 ${Math.round(bestPace)}m/분</span></div>`;
    } else kKpis.innerHTML = '';
  }

  const t = $('#kTable');
  t.innerHTML = '<tr><th>날짜</th><th>소속</th><th>경기</th><th>뛴 거리</th><th>분당 거리</th><th>최고 속도</th><th>전력질주</th><th>공 소유 (베타)</th><th>패스 (베타)</th></tr>' +
    rows.map(({ s, p }) => `<tr data-href="#s-${s.id}"><td>${esc(s.date)}</td><td>${esc(org.groupLabel(s.groupId))}</td><td>${esc(s.title)}</td><td>${Math.round(p.distance)} m</td><td>${Math.round(perMin(s, p))} m</td><td>${(p.topSpeed * 3.6).toFixed(1)} km/h</td><td>${p.sprints}회</td><td>${p.possession.toFixed(0)}초</td><td>${p.passes}</td></tr>`).join('');
  t.onclick = e => { const r = e.target.closest('tr[data-href]'); if (r) location.hash = r.dataset.href; };
  // 막대그래프: 에디토리얼 라이트 시트 바 차트
  const c = $('#kChart'), w = c.clientWidth || 640, h = 220, ctx = fit(c, w, h);
  const bestVal = vals.length ? Math.max(...vals) : 0;
  const mx = Math.max(1, bestVal) * 1.22, bw = Math.min(52, Math.max(18, (w - 56) / Math.max(1, vals.length) - 12));
  ctx.strokeStyle = '#e3e1d8'; ctx.lineWidth = 1;
  for (const frac of [0.25, 0.5, 0.75]) {
    const gy = Math.round(h - 28 - frac * (h - 62)) + 0.5;
    ctx.beginPath(); ctx.moveTo(16, gy); ctx.lineTo(w - 16, gy); ctx.stroke();
  }
  ctx.fillStyle = '#d6d4cb'; ctx.fillRect(16, h - 28, w - 32, 1);
  ctx.font = '700 11.5px "Pretendard Variable", Pretendard, sans-serif'; ctx.fillStyle = '#5c605c'; ctx.textAlign = 'left';
  ctx.fillText('분당 활동 거리 (m/분)', 16, 20);
  if (!vals.length) {
    ctx.textAlign = 'center'; ctx.font = '500 13px "Pretendard Variable", Pretendard, sans-serif';
    ctx.fillText('경기 리포트 카드에서 선수 이름을 연결하면 추이 그래프가 표시됩니다.', w / 2, h / 2 + 6);
  }
  vals.forEach((v, i) => {
    const x = 28 + i * (bw + 12), bh = Math.max(4, (v / mx) * (h - 66)), y = h - 28 - bh;
    const isPB = vals.length > 1 && v === bestVal;
    ctx.fillStyle = '#121413';
    ctx.fillRect(x, y, bw, bh);
    if (isPB) {
      ctx.fillStyle = '#c8f904';
      ctx.fillRect(x, y, bw, 5);
    }
    ctx.fillStyle = '#121413';
    ctx.font = '800 14px "Barlow Condensed", sans-serif'; ctx.textAlign = 'center';
    ctx.fillText(isPB ? `PB ${Math.round(v)}` : String(Math.round(v)), x + bw / 2, y - 6);
    ctx.fillStyle = '#5c605c'; ctx.font = '700 12px "Barlow Condensed", sans-serif';
    ctx.fillText(rows[i].s.date.slice(5).replace('-', '.'), x + bw / 2, h - 10);
  });
  $('#bRename').onclick = async () => { const n = await ask('새 이름', { input: k.name }); if (n) { await store.putKid({ ...k, name: n }); kid(id); } };
  $('#bKidDel').onclick = async () => {
    if (!(await ask(`${k.name}을(를) 모든 반 명단에서 뺄까요? 수업 기록 자체는 남고, 이름 연결만 풀려요.`, { ok: '빼기' }))) return;
    await store.deleteKid(id); location.hash = '#orgs';
  };
}

async function route() {
  const h = location.hash || '#home';
  const tab = h.startsWith('#g-') || h.startsWith('#k-') ? '#orgs' : h.startsWith('#s-') || h.startsWith('#t-') || h.startsWith('#b-') ? '#home' : h;
  document.querySelectorAll('.top nav a').forEach(a => a.toggleAttribute('aria-current', a.getAttribute('href') === tab));
  try {
    if (h === '#new') await (await import('./new.js')).renderNew();
    else if (h.startsWith('#s-')) await (await import('./session.js')).renderSession(h.slice(3));
    else if (h.startsWith('#t-')) await (await import('./tactics-view.js')).renderTactics(h.slice(3));
    else if (h.startsWith('#b-')) await (await import('./briefing-view.js')).renderBriefing(h.slice(3));
    else if (h === '#orgs' || h === '#kids') await orgs();
    else if (h.startsWith('#g-')) await group(h.slice(3));
    else if (h.startsWith('#k-')) await kid(h.slice(3));
    else await home();
  } catch (e) {
    console.error(e);
    view.innerHTML = `<section class="panel"><h1>문제가 생겼어요</h1><p class="err">${esc(e.message)}</p><a class="btn" href="#home">처음으로</a></section>`;
  }
  scrollTo(0, 0);
}
addEventListener('hashchange', route);
route();

// 공 추적 정확도 재기: 분석 결과 vs 사람이 표시한 정답 (+ --split 초 로 개발/검증 구간 분리 채점, --players 로 선수 추적 안정성 요약)
// 사용: node tools/eval-ball.mjs 결과.json 공정답.json [허용오차m=0.75] [--split 150] [--players]
//   결과.json: tools/analyze.mjs 출력(결과 파일 RESULT 또는 예전 설정 파일로 돌린 결과 그대로), 또는 앱 백업 파일(수업이 여럿이면 SESSION=제목일부 로 고르기)
import { readFileSync } from 'node:fs';
import { homography, applyH } from '../js/vision.js';
import { findReviewSegments } from '../js/review.js';

const rawArgs = process.argv.slice(2);
let splitSec = null, showPlayers = false;
const posArgs = [];
for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === '--split') { splitSec = Number(rawArgs[++i]); if (!(splitSec > 0)) { console.error('--split 뒤에는 0보다 큰 초(숫자)를 넣어 주세요'); process.exit(1); } }
  else if (rawArgs[i] === '--players') showPlayers = true;
  else posArgs.push(rawArgs[i]);
}
const [resPath, labPath, tolArg] = posArgs;
if (!resPath || !labPath) { console.error('사용: node tools/eval-ball.mjs 결과.json 공정답.json [허용오차m] [--split 초] [--players]'); process.exit(1); }
let R = JSON.parse(readFileSync(resPath, 'utf8')), engine = null;
if (R.app === 'futsal-coach') { // 앱 백업 파일
  const ss = R.sessions.filter(s => !process.env.SESSION || (s.title + ' ' + s.date).includes(process.env.SESSION));
  if (ss.length !== 1) { console.error('수업을 하나로 골라 주세요 (SESSION=제목일부):', R.sessions.map(s => s.title + ' ' + s.date).join(', ')); process.exit(1); }
  engine = ss[0].analysis?.engine ?? null;
  R = ss[0].result;
} else if (R.app === 'futsal-coach-analysis') { // 로컬 분석 도구의 결과 파일(RESULT): 분석 결과가 result 안에 들어 있음
  engine = R.analysis?.engine ?? null;
  R = R.result;
}
const tol = +(tolArg ?? 0.75);
if (engine) console.log(`분석 방식: ${engine}`);
const lab = JSON.parse(readFileSync(labPath, 'utf8'));
const [L, W] = R.court, Hm = homography(R.video.corners, [[0, 0], [L, 0], [L, W], [0, W]]);

function scoreLabels(list) {
  const c = { ball: 0, hit: 0, wrong: 0, miss: 0, hidden: 0, hiddenShown: 0 }, errs = [], bad = [];
  for (const l of list) {
    const i = Math.round(l.t / R.dt), bx = R.ball[2 * i], by = R.ball[2 * i + 1], has = bx != null && !Number.isNaN(bx);
    if (l.state === 'hidden') { c.hidden++; if (has) c.hiddenShown++; continue; }
    if (l.state !== 'ball') continue;
    c.ball++;
    const [gx, gy] = applyH(Hm, l.x * R.video.width, l.y * R.video.height);
    if (!has) { c.miss++; bad.push(`${l.t}s 놓침`); continue; }
    const d = Math.hypot(bx - gx, by - gy);
    if (d <= tol) { c.hit++; errs.push(d); } else { c.wrong++; bad.push(`${l.t}s ${d.toFixed(1)}m 틀림`); }
  }
  return { c, errs, bad };
}

const pct = (a, b) => (b ? ((a / b) * 100).toFixed(1) + '%' : '-');
const mean = a => (a.length ? (a.reduce((s, x) => s + x, 0) / a.length).toFixed(2) : '-');
const { c, errs, bad } = scoreLabels(lab.labels);
console.log(`공이 보이는 장면 ${c.ball}개 (허용 오차 ${tol}m)`);
console.log(`  맞음   ${c.hit}  ${pct(c.hit, c.ball)}   평균 오차 ${mean(errs)}m`);
console.log(`  틀림   ${c.wrong}  ${pct(c.wrong, c.ball)}   (엉뚱한 곳)`);
console.log(`  놓침   ${c.miss}  ${pct(c.miss, c.ball)}   (공 없다고 함)`);
console.log(`가려진 장면 ${c.hidden}개 중 위치를 추정해 보여 준 곳 ${c.hiddenShown}개`);
if (splitSec != null) {
  const dev = scoreLabels(lab.labels.filter(l => l.t < splitSec));
  const hold = scoreLabels(lab.labels.filter(l => l.t >= splitSec));
  console.log(`구간 분리 (${splitSec}초 기준):`);
  console.log(`  개발 (<${splitSec}s, ${dev.c.ball}장): 맞음 ${dev.c.hit} (${pct(dev.c.hit, dev.c.ball)}) · 틀림 ${dev.c.wrong} (${pct(dev.c.wrong, dev.c.ball)}) · 놓침 ${dev.c.miss} (${pct(dev.c.miss, dev.c.ball)})`);
  console.log(`  검증 (≥${splitSec}s, ${hold.c.ball}장): 맞음 ${hold.c.hit} (${pct(hold.c.hit, hold.c.ball)}) · 틀림 ${hold.c.wrong} (${pct(hold.c.wrong, hold.c.ball)}) · 놓침 ${hold.c.miss} (${pct(hold.c.miss, hold.c.ball)})`);
}
if (showPlayers && Array.isArray(R.players) && R.players.length) {
  const segs = findReviewSegments(R, { limit: Infinity });
  const hid = segs.filter(s => s.reason === 'hidden').length, jmp = segs.filter(s => s.reason === 'jump').length;
  const counts = Array.isArray(R.counts) ? R.counts.join('/') : R.players.length;
  console.log(`선수 추적 요약: 인원 ${counts} · 가려짐 ${((R.hiddenRate ?? 0) * 100).toFixed(2)}% · 검수 후보 ${segs.length}곳 (가려짐 ${hid}, 순간이동 ${jmp})`);
}
if (bad.length) console.log('틀린 장면:', bad.slice(0, 30).join(', '), bad.length > 30 ? '…' : '');

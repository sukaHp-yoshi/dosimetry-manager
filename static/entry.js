"use strict";
/* 問診票記入ソフト: 管理ソフトの名簿(健診対象者)から選び、選択式で記入 → 管理ソフトへ自動保存 */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = _fesc;

async function api(path, method = "GET", body) {
  let r;
  try { r = await fetch(path, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined }); }
  catch (e) { setConn(false); throw new Error("管理ソフトに接続できません。管理ソフトが起動しているか確認してください"); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error || ("通信エラー " + r.status));
  setConn(true);
  return j;
}
function setConn(ok) {
  const c = $("#conn"), sh = S.init && S.init.share;
  if (!c) return;
  c.textContent = ok ? (sh ? "● 共有フォルダ方式（名簿の更新: " + _dtj(S.init.published_at) + "）" : "● 管理ソフトに接続中") : "● 接続できません";
  c.className = "conn" + (ok ? "" : " err");
}
let tt;
function toast(msg, err = false) { const t = $("#toast"); t.textContent = msg; t.className = "toast" + (err ? " err" : ""); t.hidden = false; clearTimeout(tt); tt = setTimeout(() => t.hidden = true, err ? 5000 : 2500); }

const S = { init: null, key: null, roster: null, pid: null, info: null, ans: {}, prof: {}, showMiss: false, dirty: false };   // dirty=記入中で未提出の変更あり
const ymAdd = (ym, n) => { const t = +ym.slice(0, 4) * 12 + (+ym.slice(5, 7) - 1) + n; return `${Math.floor(t / 12)}-${String(t % 12 + 1).padStart(2, "0")}`; };

/* ---- 健診の選択肢 ---- */
function examOptions() {
  const y = S.init.year, opts = [];
  for (const e of S.init.exams) for (let yy = y - 1; yy <= y + 1; yy++) opts.push({ key: `${e.id}:${yy}`, ord: yy * 12 + e.exam_month, e, y: yy });
  return opts.sort((a, b) => a.ord - b.ord);
}
function defaultExamKey() {
  const t = new Date(), cur = t.getFullYear() * 12 + t.getMonth() + 1, o = examOptions();
  return (o.find(x => x.ord >= cur) || o[o.length - 1]).key;
}
/* 健診は記入者が選ばない: 日付から自動で決める(管理ソフトで固定指定もできる) */
function chooseExam() {
  const o = examOptions(), ov = S.init.override;
  const t = new Date(), cur = t.getFullYear() * 12 + t.getMonth() + 1;
  const pick = (ov && o.find(x => x.key === ov)) || o.find(x => x.ord >= cur - 1) || o[o.length - 1];
  S.key = pick.key;
  const from = `${pick.y - 1}-${String(pick.e.start_month).padStart(2, "0")}`, to = ymAdd(from, pick.e.months - 1);
  $("#examBanner").innerHTML = `${pick.y}年 ${esc(pick.e.name)}　<span style="font-weight:400">（対象期間: ${+from.slice(0, 4)}年${+from.slice(5)}月 〜 ${+to.slice(0, 4)}年${+to.slice(5)}月）</span>`;
}
const keyParts = () => { const [id, y] = S.key.split(":"); return { exam_id: +id, year: +y }; };

/* ---- 名簿(部署→氏名) ---- */
async function loadRoster() {
  const { exam_id, year } = keyParts();
  S.roster = await api(`/api/entry/roster?exam_id=${exam_id}&year=${year}`);
  const deps = S.roster.departments;
  const savedDept = localStorage.getItem("entry-dept");
  const cur = $("#selDept").value;
  $("#selDept").innerHTML = `<option value="">（部署を選んでください）</option>` + deps.map(d => {
    const n = d.persons.length, done = d.persons.filter(p => p.submitted).length;
    return `<option value="${esc(d.name)}">${esc(d.name)}　（提出 ${done}/${n}名）</option>`;
  }).join("");
  const want = cur || savedDept || "";
  if (deps.some(d => d.name === want)) $("#selDept").value = want;
  fillPersons();
  const total = deps.reduce((a, d) => a + d.persons.length, 0), done = deps.reduce((a, d) => a + d.persons.filter(p => p.submitted).length, 0);
  $("#whoHint").innerHTML = total ? `全体: 提出済み <b>${done}</b> / 対象 <b>${total}</b> 名　（対象者は管理ソフトの名簿と連動しています）` : `問診票の対象者がいません。管理ソフトの名簿を確認してください。`;
}
function fillPersons() {
  const dn = $("#selDept").value, d = (S.roster.departments.find(x => x.name === dn) || { persons: [] });
  $("#selPerson").innerHTML = `<option value="">（氏名を選んでください）</option>` + d.persons.map(p =>
    `<option value="${p.id}" ${p.id === S.pid ? "selected" : ""}>${p.submitted ? "✔ " : "　 "}${esc(p.name)}${p.submitted ? "　（提出済み）" : ""}</option>`).join("");
  $("#selPerson").disabled = !dn;
}

/* ---- 回答フォーム ---- */
const chip = (k, v, t, cls = "") => `<button type="button" class="chip ${cls} ${S.ans[k] === v ? "on" : ""}" data-k="${k}" data-v="${esc(v)}">${esc(t ?? v)}</button>`;
const mchip = (k, v, cls = "") => `<button type="button" class="chip ${cls} ${(S.ans[k] || []).includes(v) ? "on" : ""}" data-m="${k}" data-v="${esc(v)}">${esc(v)}</button>`;
const miss = k => (S.showMiss && S.missing && S.missing.includes(k) ? " miss" : "");
function ymSel(key) {
  const [y, m] = (S.ans[key] || "").split("-"), cy = S.init.year;
  return `<span class="inline"><select data-ym="${key}" data-part="y">${Array.from({ length: 7 }, (_, i) => cy - 4 + i).map(v => `<option ${v == y ? "selected" : ""}>${v}</option>`).join("")}</select>年
    <select data-ym="${key}" data-part="m">${Array.from({ length: 12 }, (_, i) => i + 1).map(v => `<option ${v == +m ? "selected" : ""}>${v}</option>`).join("")}</select>月</span>`;
}
function renderQuestion(q) {
  const hint = q.hint ? `<small>${esc(q.hint)}</small>` : "";
  const req = q.required ? `<small style="color:var(--danger)">※必須</small>` : "";
  let body = "";
  if (q.type === "text") {
    body = `<input type="text" data-text="${esc(q.key)}" value="${esc(S.ans[q.key] || "")}" style="width:100%">`;
  } else if (q.type === "single") {
    body = `<div class="chips">${q.options.map(o => chip(q.key, optV(o), optT(o), (q.text_when && optV(o) === q.text_when) ? "warn" : "")).join("")}</div>` +
      (q.text_when ? `<div data-tw="${esc(q.key)}" data-when="${esc(q.text_when)}" style="margin-top:8px;${S.ans[q.key] === q.text_when ? "" : "display:none"}"><input type="text" data-text="${esc(q.key)}_text" value="${esc(S.ans[q.key + "_text"] || "")}" placeholder="${esc(q.text_label || "内容を入力")}" style="width:100%"></div>` : "");
  } else {
    const mn = q.type === "multi_none";
    const one = (v, t2, cls) => `<button type="button" class="chip ${cls} ${(S.ans[q.key] || []).includes(v) ? "on" : ""}" data-m="${esc(q.key)}" data-v="${esc(v)}" ${mn ? 'data-mn="1"' : ""}>${esc(t2)}</button>`;
    body = `<div class="chips">${mn ? one("なし", "なし", "none") : ""}${q.options.map(o => one(optV(o), optT(o), mn ? "warn" : "")).join("")}</div>`;
  }
  return `<div class="q${miss(q.key)}"><span class="lab">${esc(q.label)}${hint}${req}</span>${body}</div>`;
}
function renderForm() {
  const f = $("#formArea");
  if (!S.info) { f.innerHTML = ""; return; }
  const p = S.info.person;
  const ymj = ym => `${+ym.slice(0, 4)}年${+ym.slice(5, 7)}月`;
  const jobs = FORMDEF.jobs || [];
  f.innerHTML = `
  <section class="card">
    <h2><span class="n">2</span>基本情報${S.info.submitted_at ? `<span class="tag">提出済み（${_dtj(S.info.submitted_at)}）修正できます</span>` : ""}${S.info.confirmed ? `<span class="tag warn">医師確認済み（修正すると再確認になります）</span>` : ""}</h2>
    <div class="row">
      <label class="fld"><span>氏名</span><input type="text" value="${esc(p.name)}" disabled></label>
      <label class="fld"><span>所属</span><input type="text" value="${esc(p.dept)}" disabled></label>
      <label class="fld"><span>記入日</span><input type="date" id="fDate" value="${esc(S.ans.date || "")}"></label>
      <label class="fld"><span>職種</span><input type="text" id="fJob" list="jobs" value="${esc(S.prof.job || "")}" placeholder="選ぶか入力"><datalist id="jobs">${jobs.map(j => `<option>${esc(j)}</option>`).join("")}</datalist></label>
    </div>
    <div class="q${miss("gender")}" style="margin-top:8px"><span class="lab">性別</span><div class="chips">
      <button type="button" class="chip ${S.prof.gender === "男" ? "on" : ""}" data-prof="gender" data-v="男">男</button>
      <button type="button" class="chip ${S.prof.gender === "女" ? "on" : ""}" data-prof="gender" data-v="女">女</button></div></div>
  </section>
  ${FORMDEF.sections.map((s, si) => `
  <section class="card">
    <h2><span class="n">${si + 3}</span>${esc(s.title)}${s.note ? `<small style="font-weight:400;color:var(--sub);margin-left:8px">${esc(s.note)}</small>` : ""}</h2>
    ${si === 0 ? `<div class="q"><span class="lab">放射線作業期間（西暦）<small>健診の対象期間と同じです（自動で入ります）</small></span><div class="period">${ymj(S.info.from)} 〜 ${ymj(S.info.to)}</div></div>` : ""}
    ${s.questions.map(renderQuestion).join("")}
    ${si === 0 && S.info.last ? `<div class="hint"><button type="button" class="btn" id="btnCopy">前回の回答（選択式の項目）をコピー</button></div>` : ""}
  </section>`).join("")}
  <div class="bar"><span class="st" id="saveSt">入力が終わったら「保存して提出」を押してください</span><button class="btn pri" id="btnSubmit">保存して提出</button></div>`;
  $("#doneArea").innerHTML = "";
}

/* ---- 回答の初期値 ---- */
const allQuestions = () => FORMDEF.sections.flatMap(s => s.questions);
function initAnswers(info) {
  S.prof = { gender: info.person.gender, job: info.person.job };
  const base = { date: S.init.today, work_from: info.from, work_to: info.to };     // 作業期間は健診の対象期間(自動)
  if (info.answers) S.ans = { ...info.answers, ...base, date: info.answers.date || base.date };
  else {
    S.ans = { ...base };
    for (const q of allQuestions()) S.ans[q.key] = (q.type === "multi" || q.type === "multi_none") ? [] : "";
  }
  S.showMiss = false; S.missing = []; S.dirty = false;
}
function missingKeys() {
  const a = S.ans, miss = [];
  if (!S.prof.gender) miss.push("gender");
  for (const q of allQuestions()) {
    if (!q.required) continue;
    const v = a[q.key];
    if ((q.type === "multi" || q.type === "multi_none") ? !(v || []).length : !String(v || "").trim()) miss.push(q.key);
  }
  return miss;
}

/* ---- イベント ---- */
document.addEventListener("input", e => { if (e.target.closest("#formArea")) S.dirty = true; });
document.addEventListener("click", e => {
  const c = e.target.closest(".chip"); if (!c) return;
  S.dirty = true;
  if (c.dataset.k) {            // 単一選択
    S.ans[c.dataset.k] = c.dataset.v;
    $$(`.chip[data-k="${c.dataset.k}"]`).forEach(x => x.classList.toggle("on", x === c));
    $$(`[data-tw="${c.dataset.k}"]`).forEach(el => { el.style.display = el.dataset.when === c.dataset.v ? "" : "none"; });
  } else if (c.dataset.prof) {  // 性別
    S.prof[c.dataset.prof] = c.dataset.v;
    $$(`.chip[data-prof="${c.dataset.prof}"]`).forEach(x => x.classList.toggle("on", x === c));
    if (c.dataset.prof === "gender") { collect(); renderForm(); }   // 女性腹部の項目を出し入れ
  } else if (c.dataset.m) {     // 複数選択 (症状の「なし」は排他)
    const k = c.dataset.m, v = c.dataset.v, arr = S.ans[k] = S.ans[k] || [];
    const i = arr.indexOf(v);
    if (i >= 0) arr.splice(i, 1);
    else {
      if (c.dataset.mn === "1") { if (v === "なし") arr.length = 0; else if (arr.includes("なし")) arr.splice(arr.indexOf("なし"), 1); }
      arr.push(v);
    }
    $$(`.chip[data-m="${k}"]`).forEach(x => x.classList.toggle("on", arr.includes(x.dataset.v)));
  }
  if (S.showMiss) { S.missing = missingKeys(); }
});
document.addEventListener("change", e => {
  const t = e.target;
  if (t.closest("#formArea")) S.dirty = true;
  if (t.dataset.ym) {
    const key = t.dataset.ym, [y, m] = (S.ans[key] || "2000-01").split("-");
    const ny = t.dataset.part === "y" ? t.value : y, nm = t.dataset.part === "m" ? String(t.value).padStart(2, "0") : m;
    S.ans[key] = `${ny}-${nm}`;
  }
});
function collect() {
  if ($("#fDate")) S.ans.date = $("#fDate").value;
  if ($("#fKana")) S.prof.kana = $("#fKana").value.trim();
  if ($("#fJob")) S.prof.job = $("#fJob").value.trim();
  $$("input[data-text]").forEach(i => { S.ans[i.dataset.text] = i.value.trim(); });
  for (const q of allQuestions()) if (q.type === "single" && q.text_when && S.ans[q.key] !== q.text_when) delete S.ans[q.key + "_text"];
}
document.addEventListener("click", async e => {
  if (e.target.id === "btnCopy") {
    const l = S.info.last || {};
    for (const q of allQuestions()) if ((q.type === "multi" || q.type === "single") && l[q.key] !== undefined) S.ans[q.key] = JSON.parse(JSON.stringify(l[q.key]));
    collect(); renderForm(); toast("前回の回答をコピーしました（内容を確認してください）");
  }
  if (e.target.id === "btnSubmit") await submit();
});
async function submit() {
  collect();
  S.missing = missingKeys();
  if (S.missing.length) {
    S.showMiss = true; const sc = window.scrollY; renderForm(); window.scrollTo(0, sc);
    const el = $(".q.miss"); if (el) el.scrollIntoView({ block: "center", behavior: "smooth" });
    toast("まだ選んでいない項目があります（赤い枠）", true); return;
  }
  const btn = $("#btnSubmit"); btn.disabled = true;
  try {
    const { exam_id, year } = keyParts();
    const r = await api("/api/entry/submit", "POST", { exam_id, year, person_id: S.pid, answers: S.ans, profile: { gender: S.prof.gender, job: S.prof.job }, by: "記入ソフト" });
    S.dirty = false;
    $("#formArea").innerHTML = "";
    $("#doneArea").innerHTML = `<section class="card done"><div class="big">✔ 保存しました</div>
      <div>${esc(S.info.person.name)} さんの問診票を、${r.queued ? "共有フォルダに提出しました。管理ソフトに自動で取り込まれます" : "管理ソフトに保存しました"}。（${_dtj(r.submitted_at)}）</div>
      <div style="margin-top:20px;display:flex;gap:12px;justify-content:center"><button class="btn pri" id="btnNext">次の人を記入する</button><button class="btn" id="btnEdit">この人の内容を見直す</button></div></section>`;
    $("#btnNext").onclick = () => { S.pid = null; S.info = null; $("#doneArea").innerHTML = ""; loadRoster().then(() => { $("#selPerson").value = ""; $("#selPerson").focus(); }); window.scrollTo(0, 0); };
    $("#btnEdit").onclick = () => loadPerson(S.pid);
    window.scrollTo(0, 0);
    loadRoster();
  } catch (e) { toast(e.message, true); btn.disabled = false; }
}
async function loadPerson(pid) {
  S.pid = pid; $("#doneArea").innerHTML = "";
  if (!pid) { S.info = null; renderForm(); return; }
  const { exam_id, year } = keyParts();
  try { S.info = await api(`/api/entry/person?exam_id=${exam_id}&year=${year}&person_id=${pid}`); }
  catch (e) { toast(e.message, true); S.info = null; }
  if (S.info) initAnswers(S.info);
  renderForm();
  if (S.info) window.scrollTo({ top: $("#stepWho").offsetHeight + 60, behavior: "smooth" });
}

/* ---- 起動 ---- */
$("#btnHelp").onclick = () => {          // 使い方(管理者が編集した内容)を表示
  const G = (S.init && S.init.guide) || null;
  if (!G) { toast("使い方の情報がありません", true); return; }
  const ov = document.createElement("div"); ov.className = "help-ov";
  ov.innerHTML = `<div class="help-card"><div class="help-hd"><b>${esc(G.title)}</b><button class="btn" id="helpClose">閉じる</button></div><div class="help-body">${guideInner(G, "screen")}</div></div>`;
  document.body.appendChild(ov);
  const close = () => ov.remove();
  $("#helpClose", ov).onclick = close; ov.addEventListener("mousedown", e => { if (e.target === ov) close(); });
};
$("#selDept").onchange = e => { localStorage.setItem("entry-dept", e.target.value); S.pid = null; S.info = null; renderForm(); fillPersons(); };
$("#selPerson").onchange = e => loadPerson(+e.target.value || null);
$("#btnQuit").onclick = async () => {       // 記入ソフトを完全に終了する(ウィンドウも閉じる)
  if (S.dirty && S.info && !confirm("記入中の内容がまだ提出されていません。\nこのまま終了すると、入力した内容は失われます。終了しますか？")) return;   // 未提出の入力があるときだけ確認
  const local = ["127.0.0.1", "localhost"].includes(location.hostname);
  try {
    if (local) await fetch("/api/entry/quit", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    else await fetch("http://127.0.0.1:8768/quit", { method: "POST", mode: "no-cors" });   // 別PCの管理ソフトにつないでいる場合は、このPCの記入ソフトに終了を伝える
  } catch (err) { }
  document.body.innerHTML = `<div style="padding:90px 20px;text-align:center;font-size:20px">終了しています…</div>`;
  window.close();
};
setInterval(() => fetch("/api/ping?src=entry").catch(() => setConn(false)), 10000);
/* 管理ソフトで健診対象者(名簿)を更新したら、記入画面にも自動で反映する(1分ごと・画面に戻ったとき) */
async function refreshRoster() { if (!S.init || document.hidden) return; try { await loadRoster(); } catch (err) { } }
setInterval(refreshRoster, 60000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshRoster(); });
(async () => {
  try {
    S.init = await api("/api/entry/init");
    FORMDEF = (S.init.form && S.init.form.sections) ? S.init.form : FORM_DEFAULT;      // 項目は管理ソフトの設定に従う
    chooseExam();
    await loadRoster();
  } catch (e) { toast(e.message, true); }
})();

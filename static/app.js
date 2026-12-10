"use strict";
/* ================= 共通 ================= */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = v => (v === null || v === undefined || v === "") ? "" : String(Math.round(v * 1000) / 1000);
const rnd = x => Math.round((x + 1e-9) * 1000) / 1000;

async function api(path, method = "GET", body) {
  const r = await fetch(path, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && j.auth) { await promptLogin(); return api(path, method, body); }      // 管理者パスワードが必要
  if (r.status === 401 && j.unlock) { await promptUnlock(j.error); return api(path, method, body); }   // 重要な操作: ロック解除が必要
  if (!r.ok || j.error) throw new Error(j.error || ("通信エラー " + r.status));
  return j;
}
let toastTimer;
function toast(msg, err = false) {
  const t = $("#toast");
  t.textContent = msg; t.className = "toast" + (err ? " err" : ""); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidden = true, err ? 5000 : 2200);
}
function setSave(state, msg) {
  const s = $("#saveState");
  s.className = "savestate " + state; s.textContent = msg;
}

/* 年月ユーティリティ */
const ymAdd = (ym, n) => { const t = +ym.slice(0, 4) * 12 + (+ym.slice(5, 7) - 1) + n; return `${Math.floor(t / 12)}-${String(t % 12 + 1).padStart(2, "0")}`; };
const monthsFrom = (start, n) => Array.from({ length: n }, (_, i) => ymAdd(start, i));
const mOf = ym => +ym.slice(5, 7);
const yOf = ym => +ym.slice(0, 4);
const ymJp = ym => `${yOf(ym)}年${mOf(ym)}月`;
const fyStart = ym => `${mOf(ym) >= 4 ? yOf(ym) : yOf(ym) - 1}-04`;

/* ================= 状態 ================= */
let M = null;                  // マスタ
let page = "judge";
const ui = JSON.parse(localStorage.getItem("dose-ui") || "{}");
const saveUi = () => localStorage.setItem("dose-ui", JSON.stringify(ui));
let doses = new Map();         // key "p|m|ym" -> {v,k}
const dk = (p, m, ym) => `${p}|${m}|${ym}`;

/* 色分け(赤=血液検査の基準超過 / 橙=目標超過)の色。設定(マスタ設定 > 判定基準)で変えられる */
const LVL_DEFAULT = { red: "#c62828", amber: "#a85d00" };
function applyLevelColors(S) {
  const ok = c => /^#[0-9a-f]{6}$/i.test(c || ""), st = document.documentElement.style;
  const red = ok(S && S.color_red) ? S.color_red : LVL_DEFAULT.red, amb = ok(S && S.color_amber) ? S.color_amber : LVL_DEFAULT.amber;
  st.setProperty("--lvl-red", red); st.setProperty("--lvl-red-bg", `color-mix(in srgb, ${red} 13%, white)`);
  st.setProperty("--lvl-amber", amb); st.setProperty("--lvl-amber-bg", `color-mix(in srgb, ${amb} 13%, white)`);
}
async function loadMaster() { M = await api("/api/master"); api("/api/settings").then(applyLevelColors).catch(() => { }); }
const byId = (arr, id) => arr.find(x => x.id === id);
const activeMeasures = () => M.measures.filter(x => x.active);

/* ================= 期間セレクタ ================= */
function periodOptions() {
  const now = new Date(), cy = now.getFullYear();
  const opts = [];
  for (const e of M.exams.filter(e => e.active)) for (let y = cy - 1; y <= cy + 1; y++) opts.push({ key: `e:${e.id}:${y}`, ord: y * 12 + e.exam_month, e, y });
  opts.sort((a, b) => a.ord - b.ord);
  return opts;
}
function defaultPeriod() {
  const now = new Date(), cur = now.getFullYear() * 12 + now.getMonth() + 1;
  const o = periodOptions();
  return (o.find(x => x.ord >= cur) || o[o.length - 1] || { key: "f:" + now.getFullYear() }).key;
}
function curYm() { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, "0")}`; }
const RANGE_PRESETS = [["p:fy", "今年度（4月〜今月まで）"], ["p:fyfull", "今年度（4月〜3月）"], ["p:lfy", "前年度（4月〜3月）"],
  ["p:cy", "今年（1月〜12月）"], ["p:ly", "昨年（1月〜12月）"], ["p:r12", "直近12か月"], ["p:r6", "直近6か月"], ["c", "任意の期間を指定…"]];
function rangePeriod(key, from, to, name) {
  if (from > to) [from, to] = [to, from];
  const months = []; for (let ym = from; ym <= to && months.length < 60; ym = ymAdd(ym, 1)) months.push(ym);
  const span = `${ymJp(months[0])}〜${ymJp(months[months.length - 1])}`;
  return { key, type: "c", year: null, label: name ? `${name}（${span}）` : span, start: months[0], months, exam: null, prev: [] };
}
function parsePeriod(key) {
  const cur = curYm();
  if (key && key.startsWith("p:")) {
    const fy = fyStart(cur), fyN = +fy.slice(0, 4), cy = cur.slice(0, 4);
    const R = {
      fy: [fy, cur, "今年度"], fyfull: [fy, ymAdd(fy, 11), "今年度"], lfy: [`${fyN - 1}-04`, `${fyN}-03`, "前年度"],
      cy: [`${cy}-01`, `${cy}-12`, "今年"], ly: [`${+cy - 1}-01`, `${+cy - 1}-12`, "昨年"], r12: [ymAdd(cur, -11), cur, "直近12か月"], r6: [ymAdd(cur, -5), cur, "直近6か月"],
    }[key.slice(2)];
    if (R) return rangePeriod(key, R[0], R[1], R[2]);
  }
  if (key === "c") return rangePeriod("c", ui.cfrom || ymAdd(cur, -11), ui.cto || cur);  if (key && key.startsWith("f:")) {
    const y = +key.slice(2); const start = `${y}-04`;
    return { key, type: "f", year: y, label: `${y}年度（${y}年4月〜${y + 1}年3月）`, start, months: monthsFrom(start, 12), exam: null, prev: [] };
  }
  const [, id, y] = (key || "").split(":");
  const exam = byId(M.exams, +id);
  if (!exam) return parsePeriod(defaultPeriod());
  const proj = +exam.proj_year > 0 && +y >= +exam.proj_year;      // 見込み判定: その年の開始月から○か月の線量を○倍して基準と比べる
  const start = proj ? `${+y}-${String(exam.proj_start || 4).padStart(2, "0")}` : `${+y - 1}-${String(exam.start_month).padStart(2, "0")}`;
  const months = monthsFrom(start, proj ? (exam.proj_months || 6) : exam.months);
  const mult = proj ? (+exam.proj_mult || 2) : 1;
  const base = proj && +exam.proj_base_months > 0 ? monthsFrom(`${+y - 1}-${String(exam.proj_base_start || 4).padStart(2, "0")}`, +exam.proj_base_months) : [];      // 倍率をかけずに足す期間(前年4月から12か月など)
  const prev = exam.show_prev ? monthsFrom(`${+y - 1}-04`, 12) : [];
  return { key, type: "e", year: +y, exam, mult, base, label: `${y}年${exam.name}（${ymJp(months[0])}〜${ymJp(months[months.length - 1])}）`, start, months, prev };
}
function periodSelect(examOnly, selKey) {
  if (!ui.period) ui.period = defaultPeriod();
  const cur = selKey || ui.period, cy = new Date().getFullYear();
  let h = `<select id="period" title="表示する期間">`;
  if (!examOnly) h += `<optgroup label="よく使う期間">${RANGE_PRESETS.map(([k, t]) => `<option value="${k}" ${k === cur ? "selected" : ""}>${t}</option>`).join("")}</optgroup>`;
  h += `<optgroup label="健康診断の対象期間">`;
  for (const o of periodOptions()) h += `<option value="${o.key}" ${o.key === cur ? "selected" : ""}>${o.y}年${esc(o.e.name)}　${esc(parsePeriod(o.key).label.replace(/^.*?（/, "（"))}</option>`;
  h += `</optgroup>`;
  if (!examOnly) {
    h += `<optgroup label="年度（4月〜3月）">`;
    for (let y = cy - 4; y <= cy + 1; y++) h += `<option value="f:${y}" ${("f:" + y) === cur ? "selected" : ""}>${y}年度（${y}年4月〜${y + 1}年3月）</option>`;
    h += `</optgroup>`;
  }
  return h + `</select>`;
}
/* 「任意の期間」を選んだときの開始月・終了月 */
function customRange() {
  if (ui.period !== "c") return "";
  const P = parsePeriod("c");
  return `<input type="month" class="mi" id="cFrom" value="${P.months[0]}"> 〜 <input type="month" class="mi" id="cTo" value="${P.months[P.months.length - 1]}">`;
}
function wireRange(rerender) {
  const f = $("#period"); if (f) f.onchange = e => { ui.period = e.target.value; saveUi(); rerender(); };
  const a = $("#cFrom"), b = $("#cTo");
  if (a && b) a.onchange = b.onchange = () => { if (a.value && b.value) { ui.cfrom = a.value; ui.cto = b.value; saveUi(); rerender(); } };
}
/* ================= ナビ・ルーティング ================= */
const ICONS = {
  judge: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3 8-8"/><path d="M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9"/></svg>',
  sum: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 20V10M10 20V4M16 20v-8M22 20H2"/></svg>',
  grid: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 4v16M15 4v16"/></svg>',
  month: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h10"/><path d="M18 15v6M15 18h6"/></svg>',
  master: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
};
ICONS.review = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3h6l1 2h3a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h3z"/><path d="M9 14l2 2 4-4"/></svg>';
const PAGES = [
  { id: "judge", name: "健診対象者リスト", title: "問診票・血液検査 対象者リスト" },
  { id: "review", name: "問診票の確認（医師）", title: "問診票の確認（医師）" },
  { id: "sum", name: "期間集計（任意の範囲）", title: "期間集計（任意の範囲）" },
  { id: "grid", name: "線量入力・照会", title: "線量入力・照会（月別表）" },
  { id: "month", name: "月別かんたん入力", title: "月別かんたん入力" },
  { id: "master", name: "マスタ設定", title: "マスタ設定（職員・ルール）" },
];
function renderNav() {
  $("#nav").innerHTML = PAGES.map(p => `<a data-p="${p.id}" class="${p.id === page ? "on" : ""}">${ICONS[p.id]}<span>${p.name}</span></a>`).join("");
}
$("#nav").addEventListener("click", e => { const a = e.target.closest("a"); if (a) go(a.dataset.p); });
function go(p) { page = p; location.hash = p; render(); }
async function render() {
  renderNav();
  $("#pageTitle").textContent = PAGES.find(p => p.id === page).title;
  setSave("", "");
  const v = $("#view"); v.className = "view pg-" + (page === "sum" || page === "review" ? "judge" : page);
  try {
    await ({ judge: renderJudge, review: renderReview, sum: renderSummary, grid: renderGrid, month: renderMonth, master: renderMaster }[page])(v);
  } catch (e) { v.innerHTML = `<div class="empty">読み込みに失敗しました: ${esc(e.message)}</div>`; }
}

/* ================= モーダル ================= */
function closeModal() { const m = $("#modal"); m.hidden = true; m.innerHTML = ""; const cb = window._modalClosed; window._modalClosed = null; if (cb) cb(); }
document.addEventListener("keydown", e => {
  if (e.key !== "Escape") return;
  if (!$("#modal").hidden) closeModal();
  else { const pv = $("#preview"); if (pv) { pv.remove(); document.body.classList.remove("pv-open"); } }
});
$("#modal").addEventListener("mousedown", e => { if (e.target.id === "modal") closeModal(); });

function openForm({ title, fields, values, onSave, onDelete }) {
  const v = { ...values };
  const h = fields.map(f => {
    const id = "f_" + f.key, val = v[f.key];
    let inp = "";
    if (f.type === "text") inp = `<input type="text" id="${id}" value="${esc(val)}" ${f.ph ? `placeholder="${esc(f.ph)}"` : ""}>`;
    else if (f.type === "number") inp = `<input type="number" id="${id}" value="${val ?? ""}" step="${f.step || 1}" ${f.min != null ? `min="${f.min}"` : ""} ${f.max != null ? `max="${f.max}"` : ""}>`;
    else if (f.type === "textarea") inp = `<textarea id="${id}" rows="2">${esc(val)}</textarea>`;
    else if (f.type === "select") inp = `<select id="${id}">${f.options.map(o => `<option value="${esc(o.v)}" ${String(o.v) === String(val) ? "selected" : ""}>${esc(o.t)}</option>`).join("")}</select>`;
    else if (f.type === "check") inp = `<label class="toggle"><input type="checkbox" id="${id}" ${val ? "checked" : ""}> ${esc(f.text)}</label>`;
    else if (f.type === "multi") inp = `<div class="checks" id="${id}">${f.options.map(o => `<label><input type="checkbox" value="${o.v}" ${(val || []).includes(o.v) ? "checked" : ""}> ${esc(o.t)}</label>`).join("")}</div>`;
    return `<div class="fld">${f.type === "check" ? "" : `<label class="l" for="${id}">${esc(f.label)}</label>`}${inp}${f.hint ? `<div class="hint">${f.hint}</div>` : ""}</div>`;
  }).join("");
  const m = $("#modal");
  m.innerHTML = `<div class="modal"><h3>${esc(title)}</h3><div class="body">${h}</div>
    <div class="foot"><div>${onDelete ? `<button class="btn danger" id="mDel">削除</button>` : ""}</div>
    <div style="display:flex;gap:8px"><button class="btn" id="mCancel">キャンセル</button><button class="btn pri" id="mSave">保存</button></div></div></div>`;
  m.hidden = false;
  const first = $("input[type=text],input[type=number],select", m); if (first) first.focus();
  $("#mCancel").onclick = closeModal;
  const collect = () => {
    const out = {};
    for (const f of fields) {
      const el = $("#f_" + f.key);
      if (f.type === "check") out[f.key] = el.checked ? 1 : 0;
      else if (f.type === "multi") out[f.key] = $$("input:checked", el).map(i => +i.value);
      else if (f.type === "number") out[f.key] = el.value === "" ? null : +el.value;
      else if (f.type === "select") out[f.key] = /^-?\d+(\.\d+)?$/.test(el.value) && f.numeric ? +el.value : el.value;
      else out[f.key] = el.value;
    }
    return out;
  };
  const save = async () => {
    try { await onSave(collect()); closeModal(); } catch (e) { toast(e.message, true); }
  };
  $("#mSave").onclick = save;
  m.querySelectorAll("input[type=text],input[type=number]").forEach(i => i.addEventListener("keydown", e => { if (e.key === "Enter") save(); }));
  if (onDelete) $("#mDel").onclick = async () => { try { await onDelete(); closeModal(); } catch (e) { toast(e.message, true); } };
}

/* ================= 健診対象者リスト ================= */
async function renderJudge(v) {
  if (!M.exams.some(e => e.active)) { v.innerHTML = `<div class="empty">マスタ設定で「健診区分」を登録してください</div>`; return; }
  const jkey = ui.jperiod && ui.jperiod.startsWith("e:") ? ui.jperiod : defaultPeriod();
  const P = parsePeriod(jkey);
  const J = await api(`/api/judge?exam_id=${P.exam.id}&year=${P.year}`);
  const S = J.summary, fl = ui.jfilter || "all", q = (ui.jq || "").trim();
  const hasLens = J.rows.some(r => r.lens !== null), showPrev = !!J.exam.show_prev;
  let rows = J.rows.filter(r => {
    if (q && !(r.name + r.dept).includes(q)) return false;
    return fl === "all" || (fl === "q" && r.questionnaire) || (fl === "rec" && !r.questionnaire) || (fl === "blood" && r.blood) || (fl === "warn" && r.warn);
  });
  const sel = periodSelect(true, jkey);
  v.innerHTML = `
  <div class="bar no-print">${sel}
    <div class="seg" id="jf">${[["all", "全員"], ["q", "問診票あり"], ["blood", "血液検査 要"], ["warn", "目標超過"]].map(([k, t]) => `<button data-k="${k}" class="${fl === k ? "on" : ""}">${t}</button>`).join("")}</div>
    <input type="text" id="jq" placeholder="氏名・所属で検索" value="${esc(q)}" style="width:190px">
    <span class="sp"></span>
    <a class="btn" href="/api/export/judge?exam_id=${P.exam.id}&year=${P.year}" download="問診票対象者_${P.year}年${esc(P.exam.name)}.csv">Excel(CSV)出力</a>
    <button class="btn" onclick="window.print()">一覧を印刷</button><button class="btn pri" id="btnForm">記入用紙を印刷</button>
  </div>
  <div class="print-title"><h2 style="margin:0">${esc(P.label)} 問診票対象者リスト</h2></div>
  <div class="stats">
    <div class="card stat"><div class="n">${S.total}</div><div class="l">対象職員（健診対象外を除く）</div></div>
    <div class="card stat blue"><div class="n">${S.questionnaire}</div><div class="l">問診票 あり</div></div>
    
    <div class="card stat red"><div class="n">${S.blood}</div><div class="l">血液検査 要${J.exam.all_blood ? "（全員）" : ""}</div></div>
    <div class="card stat ${S.blood_threshold ? "red" : ""}"><div class="n">${S.blood_threshold}</div><div class="l">基準超過による血液検査</div></div>
    <div class="card stat amber"><div class="n">${S.warn}</div><div class="l">目標超過（注意）</div></div>
  </div>
  <div class="tbl-wrap"><table class="t"><thead><tr>
    <th>No.</th><th>氏名</th><th>所属</th><th>線量計</th><th>問診票</th>
    <th class="num">実効線量 合計<br><small>(mSv)</small></th>${hasLens ? `<th class="num">水晶体 合計<br><small>(mSv)</small></th>` : ""}
    ${J.projected ? `<th class="num">実効線量 見込み<br><small>(×${J.mult}・mSv)</small></th>` : ""}
    ${showPrev ? `<th class="num">前年度 実効線量<br><small>${J.prev_months && J.prev_months.length ? `${ymJp(J.prev_months[0])}〜${ymJp(J.prev_months[J.prev_months.length - 1])}<br>` : ""}(mSv)</small></th>` : ""}
    <th>血液検査</th><th>理由・備考</th></tr></thead><tbody>
    ${rows.map((r, i) => `<tr data-pid="${r.person_id}" title="ダブルクリックで個人の詳細を開く" class="${r.blood_threshold ? "flag-red" : r.warn ? "flag-amber" : ""}">
      <td>${i + 1}</td><td><b>${esc(r.name)}</b></td><td>${esc(r.dept)}</td>
      <td><span class="chip ${r.questionnaire ? "blue" : "gray"}">${esc(r.device)}</span></td>
      <td>${r.questionnaire ? `<span class="chip green">要</span>` : `<span class="chip gray">不要（記録のみ）</span>`}</td>
      <td class="num"><b>${r.blank_if_none && !r.entries ? "" : fmt(r.effective)}</b></td>${hasLens ? `<td class="num">${r.lens === null ? "－" : fmt(r.lens)}</td>` : ""}
      ${J.projected ? `<td class="num">${r.blank_if_none && !r.entries ? "" : fmt(r.effective_proj)}</td>` : ""}
      ${showPrev ? `<td class="num">${fmt(r.prev)}</td>` : ""}
      <td>${r.blood ? `<span class="chip red">要</span>` : `<span class="muted">－</span>`}</td>
      <td class="reason">${[...r.reasons.map(x => esc(x)), ...r.flags.filter(f => f.action === "warn").map(f => `<span class="chip amber">${esc(f.label || f.name)}</span>`)].join("<br>")}${r.note ? `<br>${esc(r.note)}` : ""}</td></tr>`).join("") || `<tr><td colspan="12" class="empty">該当者がいません</td></tr>`}
  </tbody></table></div>
  <div class="legend no-print"><span><b>人の行をダブルクリック</b>すると、その人の詳細（今年度の月別線量・過去5年の合計）を開いて印刷できます</span><span>対象期間: ${esc(P.label)}</span>${J.projected ? `<span><b>線量超過見込み</b>: ${J.base_months && J.base_months.length ? `前年の分（${ymJp(J.base_months[0])}〜${ymJp(J.base_months[J.base_months.length - 1])}）＋ ` : ""}対象期間（${J.months.length}か月）の線量×${J.mult} を、判定基準と比べています</span>` : ""}${showPrev ? `<span>前年度: ${P.year - 1}年4月〜${P.year}年3月の実効線量合計</span>` : ""}
   ${J.thresholds.map(t => `<span>${esc(t.name)}</span>`).join("")}</div>`;
  $("#period").onchange = e => { ui.jperiod = e.target.value; saveUi(); renderJudge(v); };
  $("#btnForm").onclick = () => openFormDialog(P, J);
  $("#jf").onclick = e => { const b = e.target.closest("button"); if (b) { ui.jfilter = b.dataset.k; saveUi(); renderJudge(v); } };
  $("#jq").oninput = e => { ui.jq = e.target.value; const pos = e.target.selectionStart; renderJudge(v).then(() => { const i = $("#jq"); i.focus(); i.setSelectionRange(pos, pos); }); };
}

/* ================= 線量入力（年間表） ================= */
function parseDose(raw) {
  let s = String(raw).normalize("NFKC").trim();
  if (s === "") return { empty: true };
  if (/^(nd|-|ー|－|検出されず|検出せず|未検出)$/i.test(s)) return { value: 0, mark: "ND" };
  if (/^\d+(\.\d+)?$/.test(s) || /^\.\d+$/.test(s)) return { value: Math.round(parseFloat(s) * 1000) / 1000, mark: null };
  return { bad: true };
}
async function loadDoses(from, to) {
  const rows = await api(`/api/doses?from=${from}&to=${to}`);
  doses = new Map(rows.map(r => [dk(r[0], r[1], r[2]), { v: r[3], k: r[4] }]));
}
const getV = (p, m, ym) => { const d = doses.get(dk(p, m, ym)); return d ? (d.v || 0) : 0; };
const csvIds = x => String(x || "").split(",").filter(Boolean).map(Number);
function inScope(t, p) {      // 判定基準を、線量計・所属で絞っているとき、その人に当てはまるか
  if (!p) return true;
  const ds = csvIds(t.dev_ids), ps = csvIds(t.dept_ids);
  return !((ds.length && !ds.includes(p.device_id)) || (ps.length && !ps.includes(p.dept_id)));
}
const hitLimit = (t, v) => t.cmp === "ge" ? v >= t.limit_value : v > t.limit_value;
function levelFor(kind, total, p) {
  let lv = "";
  for (const t of M.thresholds) {
    if (!t.active || (t.period_type || "exam") !== "exam" || !inScope(t, p)) continue;      // 期間を別に決めた基準(過去○年度の合計など)は、健診対象者リストで判定する
    if ((t.basis === "effective" && kind !== "effective") || (t.basis === "lens" && kind !== "lens")) continue;
    if (hitLimit(t, total)) { if (t.action === "blood") return "red"; lv = "amber"; }
  }
  return lv;
}
function personBadge(pid, months) {
  let eff = 0, lens = 0, hasLens = false;
  const p = byId(M.persons, pid);
  for (const mid of p.measure_ids) {
    const me = byId(M.measures, mid); if (!me) continue;
    const s = months.reduce((a, ym) => a + getV(pid, mid, ym), 0);
    if (me.kind === "effective") eff += s; if (me.kind === "lens") { lens += s; hasLens = true; }
  }
  let red = false, amber = false;
  for (const t of M.thresholds) {
    if (!t.active || (t.period_type || "exam") !== "exam" || !inScope(t, p)) continue;
    const val = t.basis === "effective" ? eff : (hasLens ? lens : 0);
    if (hitLimit(t, val)) { if (t.action === "blood") red = true; else amber = true; }
  }
  return red ? `<span class="chip red">血液検査</span>` : amber ? `<span class="chip amber">目標超過</span>` : "";
}
function visiblePersons(showInactive = false) {
  const q = (ui.gq || "").trim(), dep = ui.gdept || "";
  return M.persons.filter(p => (showInactive || p.active) && (!dep || String(p.dept_id) === dep) && (!q || p.name.includes(q)));
}
function deptSelect() {
  return `<select id="gdept"><option value="">所属: すべて</option>${M.departments.filter(d => d.active).map(d => `<option value="${d.id}" ${String(d.id) === ui.gdept ? "selected" : ""}>${esc(d.name)}</option>`).join("")}</select>`;
}

async function renderGrid(v) {
  if (!ui.period) ui.period = defaultPeriod();
  const P = parsePeriod(ui.period);
  const loadFrom = P.prev.length ? P.prev[0] < P.months[0] ? P.prev[0] : P.months[0] : P.months[0];
  const loadTo = P.prev.length && P.prev[11] > P.months[P.months.length - 1] ? P.prev[11] : P.months[P.months.length - 1];
  await loadDoses(loadFrom, loadTo);
  const meas = activeMeasures();
  const persons = visiblePersons();
  const ms = P.months, chunks = [];
  for (let i = 0; i < ms.length; i += 6) chunks.push(ms.slice(i, i + 6));   // 6か月ごとに小計(半期計)
  const multi = chunks.length > 1, showPrev = P.prev.length > 0;

  // ヘッダ
  const yearCells = s => { const out = []; for (const ym of s) { const y = yOf(ym); const l = out[out.length - 1]; if (l && l.y === y) l.n++; else out.push({ y, n: 1 }); } return out.map(o => `<th colspan="${o.n}">${o.y}年</th>`).join(""); };
  let head1 = `<tr class="r1"><th class="sticky" rowspan="2">氏名</th><th class="s2" rowspan="2">項目</th>`;
  head1 += chunks.map(c => yearCells(c) + (multi ? `<th rowspan="2">${c.length === 6 ? "半期計" : "小計"}</th>` : "")).join("") + `<th rowspan="2">期間合計</th>${showPrev ? `<th rowspan="2">前年度合計<br><small>(実効)</small></th>` : ""}</tr>`;
  const order = [];
  chunks.forEach((c, i) => { c.forEach(ym => order.push({ t: "m", ym })); if (multi) order.push({ t: "s", i }); });
  const thead = `<thead>${head1}<tr class="r2">${order.filter(o => o.t === "m").map(o => `<th>${mOf(o.ym)}月</th>`).join("")}</tr></thead>`;

  // 本体
  let body = "", ri = 0;
  for (const p of persons) {
    const pms = meas.filter(m => p.measure_ids.includes(m.id));
    if (!pms.length) continue;
    const dept = byId(M.departments, p.dept_id), dev = byId(M.devices, p.device_id);
    pms.forEach((m, k) => {
      body += `<tr class="${k === 0 ? "first" : ""}" data-p="${p.id}" data-m="${m.id}" data-kind="${m.kind}" data-blank="${dev && dev.blank_if_none ? 1 : 0}">`;
      if (k === 0) body += `<td class="sticky" rowspan="${pms.length}"><div class="pname">${esc(p.name)}</div><div class="pdept">${esc(dept ? dept.name : "")}${dev ? "・" + esc(dev.name) : ""}</div><div class="pbadge" data-p="${p.id}">${ms.length === 12 ? personBadge(p.id, ms) : ""}</div></td>`;
      body += `<td class="s2" title="${esc(m.name)}">${esc(m.code)}</td>`;
      let ci = 0;
      for (const o of order) {
        if (o.t === "m") {
          const d = doses.get(dk(p.id, m.id, o.ym));
          body += `<td><input class="cell ${d && d.k ? "nd" : ""}" data-r="${ri}" data-c="${ci}" data-ym="${o.ym}" value="${d ? (d.k ? "ND" : fmt(d.v)) : ""}" inputmode="decimal" autocomplete="off"></td>`; ci++;
        } else body += `<td class="sub" data-sub="${o.i}"></td>`;
      }
      body += `<td class="tot" data-tot></td>`;
      if (showPrev) body += `<td class="prev" data-prev>${m.kind === "effective" ? fmt(rnd(P.prev.reduce((a, ym) => a + getV(p.id, m.id, ym), 0))) : ""}</td>`;
      body += `</tr>`; ri++;
    });
  }
  const tools = `<div class="bar no-print">${periodSelect()}${customRange()}${deptSelect()}
    <input type="text" id="gq" placeholder="氏名で検索" value="${esc(ui.gq || "")}" style="width:160px">
    <span class="sp"></span>
    <a class="btn" href="/api/export/doses?from=${ms[0]}&to=${ms[ms.length - 1]}" download="線量一覧_${ms[0]}_${ms[ms.length - 1]}.csv">Excel(CSV)出力</a><button class="btn pri" onclick="window.print()">印刷（A4横）</button></div><div class="print-title"><h2 style="margin:0 0 6px">${esc(P.label)}　線量一覧（mSv）</h2></div>`;
  v.innerHTML = tools + (body ? `<div class="tbl-wrap"><table class="g" id="grid">${thead}<tbody>${body}</tbody></table></div>` : `<div class="empty">表示する職員がいません。マスタ設定で職員を登録してください。</div>`) +
    `<div class="legend"><span>表示期間: ${esc(P.label)}（${ms.length}か月）</span><span>入力: 数値を入力して <b>Enter</b>（下へ） / <b>Tab</b>（右へ） / 矢印キー。Excelからの<b>コピー＆貼り付け</b>も可</span><span>ND・「-」＝検出されず(0扱い)</span><span>空欄＝未入力</span>${ms.length === 12 ? `<span><b style="color:var(--danger)">赤</b>=血液検査基準超過 / <b style="color:var(--warn)">橙</b>=目標超過（12か月の期間のみ判定）</span>` : ""}<span>入力は自動保存されます</span></div>`;
  wireRange(() => renderGrid(v));
  $("#gdept").onchange = e => { ui.gdept = e.target.value; saveUi(); renderGrid(v); };
  $("#gq").oninput = e => { ui.gq = e.target.value; clearTimeout(window._gqt); window._gqt = setTimeout(() => { const pos = e.target.selectionStart; renderGrid(v).then(() => { const i = $("#gq"); i.focus(); i.setSelectionRange(pos, pos); }); }, 250); };
  const grid = $("#grid");
  if (!grid) return;
  $$("tbody tr", grid).forEach(tr => refreshRow(tr, ms, chunks));
  wireCells(grid, { onCommit: (el, res) => commitDose(el, res, ms, chunks) });
}

function refreshRow(tr, ms, chunks) {
  const pid = +tr.dataset.p, mid = +tr.dataset.m, kind = tr.dataset.kind;
  const blank = tr.dataset.blank === "1", has = ym => doses.has(dk(pid, mid, ym));
  const subs = $$("[data-sub]", tr);
  let tot = 0, nAll = 0;
  chunks.forEach((c, i) => {
    const s = rnd(c.reduce((a, ym) => a + getV(pid, mid, ym), 0)), n = c.filter(has).length;   // n=入力のあった月数
    tot += s; nAll += n;
    if (subs[i]) subs[i].textContent = blank && !n ? "" : fmt(s);
  });
  tot = rnd(tot);
  const tt = $("[data-tot]", tr);
  tt.textContent = blank && !nAll ? "" : fmt(tot);
  tt.className = "tot " + (ms.length === 12 ? levelFor(kind, tot, byId(M.persons, pid)) : "");
}

/* セル入力共通: キー移動・貼り付け・確定 */
function wireCells(root, { onCommit, cols }) {
  const find = (r, c) => root.querySelector(`input.cell[data-r="${r}"][data-c="${c}"]`);
  root.addEventListener("focusin", e => { if (e.target.matches("input.cell")) setTimeout(() => e.target.select(), 0); });
  root.addEventListener("change", e => { if (e.target.matches("input.cell")) onCommit(e.target, parseDose(e.target.value)); });
  root.addEventListener("keydown", e => {
    const el = e.target; if (!el.matches("input.cell")) return;
    const r = +el.dataset.r, c = +el.dataset.c; let n = null;
    const vert = d => { for (let i = r + d, k = 0; k < 300; i += d, k++) { const t = find(i, c); if (t) return t; } return null; };
    if (e.key === "Enter" || e.key === "ArrowDown") n = e.key === "Enter" && e.shiftKey ? vert(-1) : vert(1);
    else if (e.key === "ArrowUp") n = vert(-1);
    else if (e.key === "ArrowRight" && (el.selectionStart === el.value.length)) n = find(r, c + 1);
    else if (e.key === "ArrowLeft" && (el.selectionEnd === 0)) n = find(r, c - 1);
    else return;
    e.preventDefault();
    if (n) n.focus(); else if (e.key === "Enter") el.blur();   // 移動(blur)で確定・保存される
  });
  root.addEventListener("paste", e => {
    const el = e.target; if (!el.matches("input.cell")) return;
    const text = (e.clipboardData || window.clipboardData).getData("text");
    if (!/[\t\n]/.test(text.trim())) return;       // 単一セルは通常の貼り付け
    e.preventDefault();
    const lines = text.replace(/\r/g, "").replace(/\n+$/, "").split("\n").map(l => l.split("\t"));
    const r0 = +el.dataset.r, c0 = +el.dataset.c;
    lines.forEach((cells, i) => cells.forEach((val, j) => {
      const t = find(r0 + i, c0 + j);
      if (t && !t.disabled) { t.value = val.trim(); onCommit(t, parseDose(t.value), true); }
    }));
    flushSave();
  });
}

/* 保存キュー */
let pending = [], saveT = null;
function queueSave(item) {
  pending = pending.filter(x => !(x.person_id === item.person_id && x.measure_id === item.measure_id && x.ym === item.ym));
  pending.push(item); setSave("", "保存中…");
  clearTimeout(saveT); saveT = setTimeout(flushSave, 250);
}
async function flushSave() {
  clearTimeout(saveT);
  if (!pending.length) return;
  const items = pending; pending = [];
  try { await api("/api/doses/bulk", "POST", { items }); const t = new Date(); setSave("ok", `✓ 保存しました ${t.toTimeString().slice(0, 5)}`); }
  catch (e) { pending = items.concat(pending); setSave("err", "保存に失敗: " + e.message); toast("保存に失敗しました: " + e.message, true); }
}
window.addEventListener("beforeunload", () => { if (pending.length) navigator.sendBeacon && navigator.sendBeacon("/api/doses/bulk", new Blob([JSON.stringify({ items: pending })], { type: "application/json" })); });

function applyDose(el, res, pid, mid, ym) {
  if (res.bad) { el.classList.add("bad"); toast("数値で入力してください（例: 0.1 ／ 検出されずは ND）", true); return false; }
  el.classList.remove("bad");
  const key = dk(pid, mid, ym);
  if (res.empty) { doses.delete(key); el.value = ""; el.classList.remove("nd"); queueSave({ person_id: pid, measure_id: mid, ym, value: null, mark: null }); }
  else {
    doses.set(key, { v: res.value, k: res.mark });
    el.value = res.mark ? "ND" : fmt(res.value); el.classList.toggle("nd", !!res.mark);
    queueSave({ person_id: pid, measure_id: mid, ym, value: res.value, mark: res.mark });
  }
  el.defaultValue = el.value;
  return true;
}
function commitDose(el, res, ms, chunks) {
  const tr = el.closest("tr");
  if (!applyDose(el, res, +tr.dataset.p, +tr.dataset.m, el.dataset.ym)) return;
  const pid = +tr.dataset.p;
  $$(`tr[data-p="${pid}"]`, $("#grid")).forEach(t => refreshRow(t, ms, chunks));
  const b = $(`.pbadge[data-p="${pid}"]`); if (b) b.innerHTML = ms.length === 12 ? personBadge(pid, ms) : "";
}

/* 入力月数: ポケット線量計は「入力した月(0を含む)」だけ数える。ガラスバッジ所有者は、未入力の月も含めて数える。
   ただし、まだ入力できない未来の月(今月以降)は数えない(入力済みの月は数える)。months=期間の月、has(ym)=その月に入力があるか */
function monthCount(dev, entered, months, has) {
  if (dev && dev.blank_if_none) return entered;
  const t = new Date(), prev = new Date(t.getFullYear(), t.getMonth() - 1, 1);
  const lim = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, "0")}`;
  return months.filter(ym => ym <= lim || has(ym)).length;
}

/* ================= 期間集計（任意の範囲） ================= */
async function renderSummary(v) {
  if (!ui.period) ui.period = defaultPeriod();
  const P = parsePeriod(ui.period), ms = P.months;
  const prevMs = P.type === "e" ? monthsFrom(`${P.year - 1}-04`, 12) : [], mult = P.mult || 1, baseMs = P.base || [];      // 5月・11月健診のときだけ、前年度(4月〜3月)の実効線量も出す
  const allM = [...ms, ...prevMs, ...baseMs].sort();
  await loadDoses(allM[0], allM[allM.length - 1]);
  const meas = activeMeasures(), sort = ui.ssort || "list";
  const prevInfo = (p, dev) => {
    if (!prevMs.length) return {};
    const em = meas.filter(m => m.kind === "effective" && p.measure_ids.includes(m.id));
    const n = prevMs.filter(ym => em.some(m => doses.has(dk(p.id, m.id, ym)))).length;
    return { prevTot: rnd(em.reduce((a, m) => a + prevMs.reduce((b, ym) => b + getV(p.id, m.id, ym), 0), 0)), prevBlank: !em.length || (!!(dev && dev.blank_if_none) && !n) };
  };
  let rows = visiblePersons().map(p => {
    const dev = byId(M.devices, p.device_id), dept = byId(M.departments, p.dept_id);
    const cells = meas.map(m => {
      if (!p.measure_ids.includes(m.id)) return { na: true };
      const n = ms.filter(ym => doses.has(dk(p.id, m.id, ym))).length;
      const tot = rnd(ms.reduce((a, ym) => a + getV(p.id, m.id, ym), 0));
      const mx = Math.max(0, ...ms.map(ym => getV(p.id, m.id, ym)));
      const base = rnd(baseMs.reduce((a, ym) => a + getV(p.id, m.id, ym), 0));
      return { kind: m.kind, n, tot, mx, base, blank: !!(dev && dev.blank_if_none) && !n };
    });
    const eff = cells.filter(c => !c.na && c.kind === "effective");
    return { p, dept, dev, cells, effTot: rnd(eff.reduce((a, c) => a + c.tot, 0)), effMax: Math.max(0, ...eff.map(c => c.mx)), nMonths: monthCount(dev, Math.max(0, ...cells.filter(c => !c.na).map(c => c.n)), ms, ym => meas.some(m => p.measure_ids.includes(m.id) && doses.has(dk(p.id, m.id, ym)))), ...prevInfo(p, dev) };
  }).filter(r => r.cells.some(c => !c.na))
    .filter(r => !(r.dev && r.dev.blank_if_none && !r.nMonths));      // ポケット線量計の人は、この期間に入力(0を含む)が1つもなければ表に出さない(画面・印刷・CSV共通)
  if (sort === "eff") rows.sort((a, b) => b.effTot - a.effTot);
  const judge12 = ms.length === 12 || mult > 1;      // 12か月、または見込み判定(線量を○倍して判定)のとき色分けする
  const cellHtml = (c, p) => c.na ? `<td class="num muted">－</td>` : `<td class="num ${judge12 ? "lvl-" + levelFor(c.kind, rnd(c.tot * mult + c.base), p) : ""}"${mult > 1 && !c.blank ? ` title="見込み: ${baseMs.length ? `前年の分 ${fmt(c.base)} ＋ ` : ""}${fmt(c.tot)}×${mult} ＝ ${fmt(rnd(c.tot * mult + c.base))} mSv"` : ""}>${c.blank ? "" : fmt(c.tot)}</td>`;
  v.innerHTML = `<div class="bar no-print">${periodSelect()}${customRange()}${deptSelect()}
    <input type="text" id="gq" placeholder="氏名で検索" value="${esc(ui.gq || "")}" style="width:160px">
    <div class="seg" id="sSort"><button data-k="list" class="${sort === "list" ? "on" : ""}">名簿順</button><button data-k="eff" class="${sort === "eff" ? "on" : ""}">実効線量が多い順</button></div>
    <span class="sp"></span><button class="btn" id="sCsv">Excel(CSV)出力</button><button class="btn pri" onclick="window.print()">印刷</button></div>
    <div class="print-title"><h2 style="margin:0 0 6px">${esc(P.label)}　線量集計（mSv）</h2></div>
    <div class="help no-print" style="margin-bottom:12px">${esc(P.label)}（${ms.length}か月）の合計です。「よく使う期間」から今年度・前年度などを選べるほか、<b>「任意の期間を指定」</b>で開始月と終了月を自由に決められます。</div>
    ${rows.length ? `<div class="tbl-wrap"><table class="t"><thead><tr><th>No.</th><th>氏名</th><th>所属</th><th>線量計</th>${meas.map(m => `<th class="num" title="${esc(m.name)}">${esc(m.code)} 合計<br><small>(mSv)</small></th>`).join("")}<th class="num">入力月数</th>${prevMs.length ? `<th class="num">前年度 実効線量<br><small>${ymJp(prevMs[0])}〜${ymJp(prevMs[prevMs.length - 1])}<br>(mSv)</small></th>` : ""}</tr></thead><tbody>
    ${rows.map((r, i) => `<tr data-pid="${r.p.id}" title="ダブルクリックで個人の詳細を開く"><td>${i + 1}</td><td><b>${esc(r.p.name)}</b></td><td>${esc(r.dept ? r.dept.name : "")}</td><td>${esc(r.dev ? r.dev.name : "")}</td>${r.cells.map(c => cellHtml(c, r.p)).join("")}<td class="num">${r.nMonths}</td>${prevMs.length ? `<td class="num">${r.prevBlank ? "" : fmt(r.prevTot)}</td>` : ""}</tr>`).join("")}
    </tbody></table></div>` : `<div class="empty">表示する職員がいません</div>`}
    <div class="period-note"><div>合計の期間: ${esc(P.label)}（${ms.length}か月）</div>${prevMs.length ? `<div>前年度 実効線量の期間: ${ymJp(prevMs[0])}〜${ymJp(prevMs[prevMs.length - 1])}</div>` : ""}${mult > 1 ? `<div>線量超過見込み: ${baseMs.length ? `前年の分（${ymJp(baseMs[0])}〜${ymJp(baseMs[baseMs.length - 1])}）に、` : ""}期間の線量を${mult}倍した値を${baseMs.length ? "足した" : ""}値を、判定基準と比べています（色付きの欄）</div>` : ""}</div>
    <div class="legend no-print"><span><b>人の行をダブルクリック</b>すると、その人の詳細（今年度の月別線量・過去5年の合計）を開いて印刷できます</span><span>期間: ${esc(P.label)}</span><span>入力月数: ガラスバッジは、未入力の月も含めて数えます（まだ入力できない今月以降は除く）／ポケット線量計は、入力した月（0を含む）。この期間に入力がないポケット線量計の人は、表に出しません</span>${mult > 1 ? `<span><b style="color:var(--lvl-red)">赤</b>=血液検査基準の線量超過見込み / <b style="color:var(--lvl-amber)">橙</b>=目標の線量超過見込み（期間の線量×${mult}で判定）</span>` : ms.length === 12 ? `<span><b style="color:var(--lvl-red)">赤</b>=血液検査基準超過 / <b style="color:var(--lvl-amber)">橙</b>=目標超過（12か月の期間のみ判定）</span>` : `<span>基準超過の色分けは、期間がちょうど12か月のときだけ付きます</span>`}</div>`;
  wireRange(() => renderSummary(v));
  $("#gdept").onchange = e => { ui.gdept = e.target.value; saveUi(); renderSummary(v); };
  $("#gq").oninput = e => { ui.gq = e.target.value; clearTimeout(window._gqt); window._gqt = setTimeout(() => { const pos = e.target.selectionStart; renderSummary(v).then(() => { const i = $("#gq"); i.focus(); i.setSelectionRange(pos, pos); }); }, 250); };
  $("#sSort").onclick = e => { const b = e.target.closest("button"); if (b) { ui.ssort = b.dataset.k; saveUi(); renderSummary(v); } };
  $("#sCsv").onclick = () => {
    const q = s => `"${String(s).replace(/"/g, '""')}"`;
    const lines = [[`${P.label} 線量集計(mSv)`].map(q).join(","), ["氏名", "所属", "線量計", ...meas.map(m => m.code + "合計"), "入力月数", ...(prevMs.length ? ["前年度実効線量(mSv)"] : [])].map(q).join(",")];
    for (const r of rows) lines.push([r.p.name, r.dept ? r.dept.name : "", r.dev ? r.dev.name : "", ...r.cells.map(c => c.na || c.blank ? "" : c.tot), r.nMonths, ...(prevMs.length ? [r.prevBlank ? "" : r.prevTot] : [])].map(q).join(","));
    lines.push("", [`合計の期間: ${P.label}（${ms.length}か月）`].map(q).join(","));
    if (prevMs.length) lines.push([`前年度 実効線量の期間: ${ymJp(prevMs[0])}〜${ymJp(prevMs[prevMs.length - 1])}`].map(q).join(","));
    if (mult > 1) lines.push([`線量超過見込み: ${baseMs.length ? `前年の分（${ymJp(baseMs[0])}〜${ymJp(baseMs[baseMs.length - 1])}）＋ ` : ""}期間の線量×${mult} で判定基準と比べています`].map(q).join(","));
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv" }));
    a.download = `線量集計_${ms[0]}_${ms[ms.length - 1]}.csv`; document.body.appendChild(a); a.click(); a.remove();
  };
}

/* ================= 月別かんたん入力 ================= */
async function renderMonth(v) {
  const now = new Date();
  if (!ui.ym) ui.ym = ymAdd(`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`, -1);
  const ym = ui.ym, prev = ymAdd(ym, -1), fy = fyStart(ym);
  await loadDoses(ymAdd(ym, -13), ym);
  const meas = activeMeasures();
  const persons = visiblePersons();
  let ri = 0, missing = 0;
  const rows = persons.map(p => {
    const pms = meas.filter(m => p.measure_ids.includes(m.id));
    if (!pms.length) return "";
    const has = pms.some(m => doses.has(dk(p.id, m.id, ym)));
    if (!has) missing++;
    const dept = byId(M.departments, p.dept_id), dev = byId(M.devices, p.device_id);
    const fyMonths = monthsFrom(fy, 12).filter(x => x <= ym);
    const effMs = pms.filter(m => m.kind === "effective");
    const cum = rnd(effMs.reduce((a, m) => a + fyMonths.reduce((b, x) => b + getV(p.id, m.id, x), 0), 0));
    const cnt = effMs.reduce((a, m) => a + fyMonths.filter(x => doses.has(dk(p.id, m.id, x))).length, 0);
    const cumTxt = !effMs.length || (dev && dev.blank_if_none && !cnt) ? "" : fmt(cum);
    const r = ri++;
    return `<tr data-p="${p.id}" data-has="${has ? 1 : 0}"><td class="sticky"><div class="pname">${esc(p.name)}</div><div class="pdept">${esc(dept ? dept.name : "")}${dev ? "・" + esc(dev.name) : ""}</div></td>
      ${meas.map((m, ci) => {
      if (!p.measure_ids.includes(m.id)) return `<td><input class="cell" disabled tabindex="-1"></td>`;
      const d = doses.get(dk(p.id, m.id, ym));
      return `<td><input class="cell ${d && d.k ? "nd" : ""}" data-r="${r}" data-c="${ci}" data-m="${m.id}" value="${d ? (d.k ? "ND" : fmt(d.v)) : ""}" inputmode="decimal" autocomplete="off"></td>`;
    }).join("")}
      <td class="tot" data-cum>${cumTxt}</td><td class="s-state" data-state>${has ? `<span class="chip green">入力済</span>` : `<span class="chip gray">未入力</span>`}</td></tr>`;
  }).join("");
  v.innerHTML = `<div class="bar">
    <button class="btn" id="mPrev">◀ 前月</button>
    <input type="month" id="mYm" value="${ym}" style="padding:6px 10px;border:1px solid var(--line2);border-radius:8px;font-weight:700;font-size:15px">
    <button class="btn" id="mNext">翌月 ▶</button>${deptSelect()}
    <input type="text" id="gq" placeholder="氏名で検索" value="${esc(ui.gq || "")}" style="width:160px">
    <span class="sp"></span><span class="chip ${missing ? "amber" : "green"}" id="missChip">${missing ? `未入力 ${missing} 名` : "全員入力済み"}</span></div>
    <div class="help no-print">${ymJp(ym)}分の線量を上から順に入力します。<b>Enter</b>で次の人へ。何も無い月は空欄のまま、「検出されず」は <b>ND</b> と入力してください。</div>
    ${rows ? `<div class="tbl-wrap"><table class="g mgrid" id="mgrid"><thead><tr><th class="sticky">氏名</th>${meas.map(m => `<th title="${esc(m.name)}">${esc(m.code)}<br><small>${esc(m.name)}</small></th>`).join("")}<th>${fy.slice(0, 4)}年度累計<br><small>実効(mSv)</small></th><th>状況</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="empty">表示する職員がいません</div>`}`;
  const go2 = n => { ui.ym = ymAdd(ui.ym, n); saveUi(); flushSave().then(() => renderMonth(v)); };
  $("#mPrev").onclick = () => go2(-1); $("#mNext").onclick = () => go2(1);
  $("#mYm").onchange = e => { if (e.target.value) { ui.ym = e.target.value; saveUi(); flushSave().then(() => renderMonth(v)); } };
  $("#gdept").onchange = e => { ui.gdept = e.target.value; saveUi(); renderMonth(v); };
  $("#gq").oninput = e => { ui.gq = e.target.value; clearTimeout(window._gqt); window._gqt = setTimeout(() => { const pos = e.target.selectionStart; renderMonth(v).then(() => { const i = $("#gq"); i.focus(); i.setSelectionRange(pos, pos); }); }, 250); };
  const g = $("#mgrid"); if (!g) return;
  wireCells(g, {
    onCommit: (el, res) => {
      const tr = el.closest("tr"), pid = +tr.dataset.p;
      if (!applyDose(el, res, pid, +el.dataset.m, ym)) return;
      const p = byId(M.persons, pid), fyMonths = monthsFrom(fy, 12).filter(x => x <= ym);
      const cum = rnd(meas.filter(m => m.kind === "effective" && p.measure_ids.includes(m.id)).reduce((a, m) => a + fyMonths.reduce((b, x) => b + getV(pid, m.id, x), 0), 0));
      const dv = byId(M.devices, p.device_id), cnt = meas.filter(m => m.kind === "effective" && p.measure_ids.includes(m.id)).reduce((a, m) => a + fyMonths.filter(x => doses.has(dk(pid, m.id, x))).length, 0);
      $("[data-cum]", tr).textContent = dv && dv.blank_if_none && !cnt ? "" : fmt(cum);
      const has = meas.some(m => doses.has(dk(pid, m.id, ym)));
      tr.dataset.has = has ? 1 : 0; $("[data-state]", tr).innerHTML = has ? `<span class="chip green">入力済</span>` : `<span class="chip gray">未入力</span>`;
      const miss = $$("tr[data-has='0']", g).length; const chip = $("#missChip");
      chip.className = "chip " + (miss ? "amber" : "green"); chip.textContent = miss ? `未入力 ${miss} 名` : "全員入力済み";
    }
  });
  const f = $("input.cell:not([disabled])", g); if (f && !ui.gq) f.focus();
}

/* ================= マスタ設定 ================= */
const NO = [{ v: 0, t: "使用しない" }, { v: 1, t: "使用する" }];
const chipAct = a => a ? `<span class="chip green">使用中</span>` : `<span class="chip gray">停止中</span>`;
const MT = {
  persons: { label: "職員（対象者）" }, departments: { label: "所属" }, devices: { label: "線量計区分" },
  measures: { label: "測定項目" }, exams: { label: "健診区分" }, thresholds: { label: "判定基準" }, forms: { label: "記入用紙の設定" }, import: { label: "Excel取り込み" }, link: { label: "問診票記入ソフト連携" },
  qform: { label: "問診票の項目" }, guide: { label: "記入ソフトの使い方" }, layout: { label: "印刷の見た目" }, security: { label: "管理者パスワード" }, oplog: { label: "操作ログ" },
};
async function renderMaster(v) {
  window.UNSAVED_EDIT = false;       // タブを切り替えたら、編集中の目印はいったんリセット
  await loadMaster();
  const tab = ui.mtab || "persons";
  v.innerHTML = `<div class="tabs" id="mtabs">${Object.entries(MT).map(([k, o]) => `<button data-k="${k}" class="${k === tab ? "on" : ""}">${o.label}</button>`).join("")}</div><div id="mbody"></div>`;
  $("#mtabs").onclick = e => { const b = e.target.closest("button"); if (b) { ui.mtab = b.dataset.k; saveUi(); renderMaster(v); } };
  const body = $("#mbody");
  await ({ persons: tabPersons, departments: tabSimple, devices: tabSimple, measures: tabSimple, exams: tabSimple, thresholds: tabSimple, forms: tabForms, import: tabImport, link: tabLink, qform: tabQform, guide: tabGuide, layout: tabLayout, security: tabSecurity, oplog: tabOplog }[tab])(body, tab);
}
async function reloadMaster() { await loadMaster(); render(); }

function moveBtns(table, arr, i) {
  return `<button class="btn sm ico" data-mv="${table}:${i}:-1" ${i === 0 ? "disabled" : ""} title="上へ">▲</button><button class="btn sm ico" data-mv="${table}:${i}:1" ${i === arr.length - 1 ? "disabled" : ""} title="下へ">▼</button>`;
}
function wireMove(root, getArr) {
  root.addEventListener("click", async e => {
    const b = e.target.closest("[data-mv]"); if (!b) return;
    const [t, i, d] = b.dataset.mv.split(":"); const arr = getArr(t).slice(); const a = +i, bb = a + +d;
    [arr[a], arr[bb]] = [arr[bb], arr[a]];
    await api("/api/reorder", "POST", { table: t, ids: arr.map(x => x.id) }); reloadMaster();
  });
}

/* ===== 一覧の共通部品: ドラッグで並べ替え / チェックした行を編集・削除 ===== */
function enableDrag(container, itemSel, onDrop) {
  let drag = null;
  container.addEventListener("mousedown", e => {            // 「⠿」をつかんだときだけドラッグ開始
    const h = e.target.closest(".dh"); if (!h) return;
    const it = h.closest(itemSel); if (it) it.draggable = true;
  });
  container.addEventListener("mouseup", () => $$(itemSel + "[draggable=true]", container).forEach(x => { x.draggable = false; }));
  container.addEventListener("dragstart", e => {
    const it = e.target.closest ? e.target.closest(itemSel) : null;
    if (!it || !it.draggable) return;
    drag = it; it.classList.add("dragging"); e.dataTransfer.effectAllowed = "move";
    try { e.dataTransfer.setData("text/plain", it.dataset.id || ""); } catch (_) { }
  });
  container.addEventListener("dragover", e => {
    if (!drag) return;
    const it = e.target.closest(itemSel);
    if (!it || it === drag || it.parentNode !== drag.parentNode) return;
    e.preventDefault();
    const r = it.getBoundingClientRect(), before = e.clientY < r.top + r.height / 2;
    drag.parentNode.insertBefore(drag, before ? it : it.nextSibling);
  });
  container.addEventListener("drop", e => { if (drag) e.preventDefault(); });
  container.addEventListener("dragend", () => {
    if (!drag) return;
    const d = drag; drag = null; d.classList.remove("dragging"); d.draggable = false;
    onDrop([...d.parentNode.children].filter(c => c.matches(itemSel)).map(c => c.dataset.id));
  });
}
/* チェックした行を順番に編集(「1/3」と表示)。1つ閉じるたびに次を開く */
function editQueue(ids, openOne) {
  const total = ids.length, q = ids.slice();
  const run = () => {
    const id = q.shift(); if (id === undefined) { window._modalClosed = null; return; }
    window._modalClosed = () => setTimeout(run, 60);
    openOne(id, total > 1 ? `（${total - q.length}/${total}）` : "");
  };
  run();
}
/* 一覧の上のツールバー(編集・使用しない・使用する・削除)とチェックボックスの連動 */
function bindSelection(root, opt) {
  const boxes = () => $$("input.rsel", root);
  const sel = () => boxes().filter(b => b.checked).map(b => b.dataset.id);
  const upd = () => {
    const n = sel().length;
    $$("[data-needsel]", root).forEach(b => { b.disabled = n === 0; });
    const c = $("#selCnt", root); if (c) c.textContent = n ? `${n}件を選択中` : "チェックを入れた行を、編集・削除できます";
    const all = $("input.rall", root); if (all) { all.checked = n > 0 && n === boxes().length; all.indeterminate = n > 0 && n < boxes().length; }
  };
  root.addEventListener("change", e => {
    if (e.target.matches("input.rall")) boxes().forEach(b => { b.checked = e.target.checked; });
    if (e.target.matches("input.rall, input.rsel")) upd();
  });
  const on = (id, fn) => { const b = $(id, root); if (b) b.onclick = () => { const s = sel(); if (s.length) fn(s); }; };
  on("#bEdit", ids => opt.onEdit(ids));
  on("#bDel", ids => opt.onDelete(ids));
  on("#bOn", ids => opt.onActive && opt.onActive(ids, 1));
  on("#bOff", ids => opt.onActive && opt.onActive(ids, 0));
  root.addEventListener("dblclick", e => { const tr = e.target.closest("tr[data-id]"); if (tr && !e.target.closest("input,button,.dh")) { getSelection().removeAllRanges(); opt.onEdit([tr.dataset.id]); } });
  upd();
}
const selBarHtml = (extra = "") => `<div class="bar seltool"><button class="btn" id="bEdit" data-needsel disabled>✎ 編集</button>
  <button class="btn" id="bOff" data-needsel disabled>使用しない</button><button class="btn" id="bOn" data-needsel disabled>使用する</button>
  <button class="btn danger" id="bDel" data-needsel disabled>🗑 削除</button>${extra}<span class="muted" id="selCnt" style="margin-left:8px"></span></div>`;
async function bulkDelete(table, ids, nameOf, warn = "") {
  const names = ids.map(nameOf);
  if (!confirm(`チェックした ${ids.length} 件を削除します。\n\n${names.slice(0, 8).join("、")}${names.length > 8 ? " ほか" : ""}\n\n${warn}よろしいですか？`)) return;
  let ok = 0; const errs = [];
  for (const id of ids) { try { await api(`/api/${table}/${id}`, "DELETE"); ok++; } catch (e) { errs.push(`${nameOf(id)}: ${e.message}`); } }
  await reloadMaster();
  toast(`${ok}件を削除しました${errs.length ? `（${errs.length}件は削除できませんでした）` : ""}`, errs.length > 0);
  if (errs.length) alert("削除できなかったもの:\n\n" + errs.join("\n"));
}
async function bulkActive(table, ids, v) {
  for (const id of ids) await api("/api/" + table, "POST", { id: +id, active: v });
  await reloadMaster(); toast(`${ids.length}件を「${v ? "使用する" : "使用しない"}」にしました`);
}

/* --- 職員 --- */
function tabPersons(body) {
  const q = (ui.pq || "").trim(), inc = !!ui.pinc, dep = ui.pdep || "";
  const list = M.persons.filter(p => (inc || p.active) && (!q || p.name.includes(q)) && (!dep || String(p.dept_id) === dep));
  body.innerHTML = `<div class="help">検査対象者の追加・変更はここで行います。退職・異動などで外す場合は<b>削除せず「使用しない」</b>にすると、過去の線量データは残ります。測定項目（内・外・眼）は職員ごとに選べます。<br>・<b>「⠿」をドラッグ</b>すると並べ替えができます。<b>チェックを入れた行</b>を「編集」「使用しない」「削除」できます（行のダブルクリックでも編集）。</div>
  <div id="dupBar"></div><div class="bar"><button class="btn pri" id="addP">＋ 職員を追加</button><button class="btn" id="dupBtn">同じ名前の重複を確認</button>
   <select id="pdep"><option value="">所属: すべて</option>${M.departments.map(d => `<option value="${d.id}" ${String(d.id) === dep ? "selected" : ""}>${esc(d.name)}</option>`).join("")}</select>
   <input type="text" id="pq" placeholder="氏名で検索" value="${esc(q)}" style="width:170px">
   <label class="toggle"><input type="checkbox" id="pinc" ${inc ? "checked" : ""}> 使用しない職員も表示</label><span class="sp"></span><span class="muted">${list.length} 名</span></div>
  ${selBarHtml()}
  <div class="tbl-wrap"><table class="t"><thead><tr><th class="ck"><input type="checkbox" class="rall"></th><th class="dhh"></th><th>No.</th><th>氏名</th><th>所属</th><th>線量計</th><th>測定項目</th><th>健診</th><th>状態</th><th>備考</th></tr></thead><tbody>
  ${list.map((p, i) => { const d = byId(M.departments, p.dept_id), dv = byId(M.devices, p.device_id);
    return `<tr data-id="${p.id}" class="${p.active ? "" : "dim"}"><td class="ck"><input type="checkbox" class="rsel" data-id="${p.id}"></td><td class="dh" title="ドラッグで並べ替え">⠿</td><td>${i + 1}</td><td><b>${esc(p.name)}</b></td><td>${esc(d ? d.name : "")}</td><td>${esc(dv ? dv.name : "")}</td>
    <td>${p.measure_ids.map(id => { const m = byId(M.measures, id); return m ? `<span class="chip gray">${esc(m.code)}</span>` : ""; }).join(" ")}</td>
    <td>${p.exam_exclude || (dv && !dv.exam_target) ? `<span class="chip amber">健診対象外</span>` : dv && dv.questionnaire ? `<span class="chip blue">問診票あり</span>` : `<span class="chip gray">記録のみ</span>`}</td>
    <td>${chipAct(p.active)}</td><td class="reason">${esc(p.note)}</td></tr>`; }).join("") || `<tr><td colspan="10" class="empty">該当者がいません</td></tr>`}
  </tbody></table></div>`;
  const form = (p, suf = "") => openForm({
    title: (p ? "職員を編集" : "職員を追加") + suf,
    values: p || { active: 1, exam_exclude: 0, measure_ids: M.measures.filter(m => m.active && m.kind !== "lens").map(m => m.id), dept_id: ui.pdep ? +ui.pdep : (M.departments[0] || {}).id, device_id: (M.devices[0] || {}).id, note: "" },
    fields: [
      { key: "name", label: "氏名", type: "text", ph: "例: 山田　太郎" },
      { key: "dept_id", label: "所属", type: "select", numeric: true, options: M.departments.filter(d => d.active || (p && d.id === p.dept_id)).map(d => ({ v: d.id, t: d.name })) },
      { key: "device_id", label: "線量計区分", type: "select", numeric: true, options: M.devices.filter(d => d.active || (p && d.id === p.device_id)).map(d => ({ v: d.id, t: d.name + (!d.exam_target ? "（健診対象外）" : d.questionnaire ? "（問診票あり）" : "（問診票なし）") })) },
      { key: "measure_ids", label: "測定項目（入力する行）", type: "multi", options: M.measures.filter(m => m.active).map(m => ({ v: m.id, t: `${m.code}：${m.name}` })) },
      { key: "kana", label: "フリガナ（問診票に自動入力）", type: "text", ph: "例: ヤマダ タロウ" },
      { key: "gender", label: "性別（問診票に自動入力）", type: "select", options: [{ v: "", t: "（未設定）" }, { v: "男", t: "男" }, { v: "女", t: "女" }] },
      { key: "job", label: "職種（問診票に自動入力）", type: "text", ph: "例: 診療放射線技師" },
      { key: "exam_exclude", type: "check", text: "健診の対象外にする（一覧に出さない）" },
      { key: "active", type: "check", text: "使用する（外すと入力表・一覧から非表示）" },
      { key: "note", label: "備考", type: "text" },
    ],
    onSave: async v2 => { if (!v2.name.trim()) throw new Error("氏名を入力してください"); await api("/api/persons", "POST", { ...(p ? { id: p.id } : {}), ...v2 }); await reloadMaster(); toast("保存しました"); },
    onDelete: p ? async () => { if (!confirm(`「${p.name}」を完全に削除します。この人の線量データもすべて消えます。\n（退職などは「使用しない」にすることをお勧めします）\n本当に削除しますか？`)) throw new Error("キャンセルしました"); const r = await api("/api/persons/" + p.id, "DELETE"); await reloadMaster(); } : null,
  });
  $("#addP").onclick = () => form(null);
  $("#dupBtn").onclick = () => openDupDialog();
  api("/api/persons/duplicates").then(g => {
    const bar = $("#dupBar");
    if (bar && g.length) { bar.innerHTML = `<div class="help" style="background:var(--warn-l);color:var(--warn)"><b>同じ名前の職員が ${g.length} 組あります。</b>（斉藤/齋藤・渡辺/渡邊などの表記ゆれを含む）<button class="btn sm" id="dupFix" style="margin-left:10px">確認して1人にまとめる</button></div>`; $("#dupFix").onclick = () => openDupDialog(); }
  }).catch(() => { });
  bindSelection(body, {
    onEdit: ids => editQueue(ids, (id, suf) => form(byId(M.persons, +id), suf)),
    onDelete: ids => bulkDelete("persons", ids, id => (byId(M.persons, +id) || {}).name || id, "この人の線量データもすべて消えます（退職などは「使用しない」をお勧めします）。\n"),
    onActive: (ids, v) => bulkActive("persons", ids, v),
  });
  enableDrag($("tbody", body), "tr[data-id]", ids => {          // ドラッグ後の並び(表示中の人だけ)を、全体の並びに反映
    const disp = ids.map(Number), set = new Set(disp); let k = 0;
    const out = M.persons.map(p => p.id).map(id => (set.has(id) ? disp[k++] : id));
    api("/api/reorder", "POST", { table: "persons", ids: out }).then(reloadMaster);
  });
  $("#pdep").onchange = e => { ui.pdep = e.target.value; saveUi(); render(); };
  $("#pinc").onchange = e => { ui.pinc = e.target.checked; saveUi(); render(); };
  $("#pq").oninput = e => { ui.pq = e.target.value; clearTimeout(window._pqt); window._pqt = setTimeout(() => { const pos = e.target.selectionStart; render().then(() => { const i = $("#pq"); i.focus(); i.setSelectionRange(pos, pos); }); }, 250); };
}
function wireMovePersons(body, list) {
  body.addEventListener("click", async e => {
    const b = e.target.closest("[data-mv]"); if (!b) return;
    const [, i, d] = b.dataset.mv.split(":"); const a = +i, bb = a + +d;
    const ids = M.persons.map(p => p.id);                 // 全体順を維持して list 内の2件を入れ替え
    const x = ids.indexOf(list[a].id), y = ids.indexOf(list[bb].id);
    [ids[x], ids[y]] = [ids[y], ids[x]];
    await api("/api/reorder", "POST", { table: "persons", ids }); reloadMaster();
  }, true);
}

/* --- その他のマスタ(共通) --- */
const SIMPLE = {
  departments: {
    help: "職員の「所属」の選択肢です。追加・名称変更・使用停止ができます。",
    heads: ["名称", "記入用紙での表示名", "状態"], row: r => [`<b>${esc(r.name)}</b>`, esc(r.form_name) || "－", chipAct(r.active)],
    fields: [{ key: "name", label: "所属名", type: "text" }, { key: "form_name", label: "記入用紙での表示名（任意）", type: "text", hint: "問診票の記入のお願い用紙に載せる部署名です。同じ表示名の所属は1枚にまとめます（例: カテ室　ME）。空欄なら所属名を使います。" }, { key: "active", type: "check", text: "使用する" }],
    blank: { name: "", form_name: "", active: 1 }, add: "所属を追加", sort: true,
  },
  devices: {
    help: "線量計の種類ごとに<b>「問診票を出すか」</b>を決めます。例: ガラスバッジ＝健診対象・問診票あり／ポケット線量計＝健診対象外（線量の記録のみ）。対象者の入れ替え（ガラスバッジ管理に変更など）は、職員の線量計区分を変えるだけです。",
    heads: ["名称", "健康診断", "問診票", "0と空白の扱い", "説明", "状態"], row: r => [`<b>${esc(r.name)}</b>`, r.exam_target ? `<span class="chip blue">対象</span>` : `<span class="chip amber">対象外</span>`, !r.exam_target ? "－" : r.questionnaire ? `<span class="chip blue">あり</span>` : `<span class="chip gray">なし（記録のみ）</span>`, r.blank_if_none ? `<span class="chip blue">0は「0」／未入力は空白</span>` : `<span class="chip gray">通常</span>`, esc(r.note), chipAct(r.active)],
    fields: [{ key: "name", label: "線量計区分名", type: "text" }, { key: "exam_target", type: "check", text: "この線量計の使用者は健康診断の対象にする（外すと対象者リストに出ない。線量の記録は可能）" }, { key: "questionnaire", type: "check", text: "対象者には問診票を出す" }, { key: "blank_if_none", type: "check", text: "線量が0なら「0」と表記し、1回も入力のない月・期間は空白にする（合計欄も同様）" }, { key: "note", label: "説明（任意）", type: "text" }, { key: "active", type: "check", text: "使用する" }],
    blank: { name: "", exam_target: 1, questionnaire: 1, blank_if_none: 0, note: "", active: 1 }, add: "線量計区分を追加", sort: true,
  },
  measures: {
    help: "線量入力表の<b>行（測定項目）</b>です。<b>集計の扱い</b>で判定への使われ方が決まります。<br>・実効線量: 合計して「実効線量の基準」と比較（例: 内）　・水晶体: 合計して「水晶体の基準」と比較（例: 眼）　・参考値: 記録のみで判定に使わない（例: 外）",
    heads: ["略称（行ラベル）", "名称", "集計の扱い", "状態"], row: r => [`<b>${esc(r.code)}</b>`, esc(r.name), { effective: `<span class="chip blue">実効線量</span>`, lens: `<span class="chip amber">水晶体</span>`, other: `<span class="chip gray">参考値</span>` }[r.kind], chipAct(r.active)],
    fields: [{ key: "code", label: "略称（表の行ラベル）", type: "text", ph: "例: 内" }, { key: "name", label: "名称", type: "text", ph: "例: プロテクター内(実効線量)" },
      { key: "kind", label: "集計の扱い", type: "select", options: [{ v: "effective", t: "実効線量として集計" }, { v: "lens", t: "水晶体等価線量として集計" }, { v: "other", t: "参考値（判定に使わない）" }] }, { key: "active", type: "check", text: "使用する" }],
    blank: { code: "", name: "", kind: "other", active: 1 }, add: "測定項目を追加", sort: true,
  },
  exams: {
    help: "健康診断の種類ごとに<b>集計する期間</b>と<b>血液検査のルール</b>を決めます。対象期間は「<b>健診の前年の開始月から○か月間</b>」です（例: 5月・11月健診＝前年4月から12か月）。",
    heads: ["名称", "健診月", "対象期間", "血液検査", "前年度併記", "説明", "状態"],
    row: r => [`<b>${esc(r.name)}</b>`, r.exam_month + "月", `前年${r.start_month}月〜 ${r.months}か月` + (+r.proj_year ? `<br><small>${r.proj_year}年分〜: ${+r.proj_base_months ? `前年${r.proj_base_start}月から${r.proj_base_months}か月 ＋ ` : ""}その年の${r.proj_start}月から${r.proj_months}か月×${r.proj_mult}（見込み判定）</small>` : ""), r.all_blood ? `<span class="chip red">全員</span>` : `<span class="chip gray">基準超過のみ</span>`, r.show_prev ? "あり" : "－", esc(r.note), chipAct(r.active)],
    fields: [{ key: "name", label: "健診名", type: "text", ph: "例: 5月健診" },
      { key: "exam_month", label: "健診を行う月", type: "number", min: 1, max: 12 },
      { key: "start_month", label: "対象期間の開始月（前年）", type: "number", min: 1, max: 12, hint: "5月健診→4（前年4月〜今年3月）／11月健診→4（前年4月〜今年3月・長さ12か月。5月健診と同じ）" },
      { key: "months", label: "対象期間の長さ（か月）", type: "number", min: 1, max: 36 },
      { key: "all_blood", type: "check", text: "この健診は全員が血液検査あり" },
      { key: "show_prev", type: "check", text: "前年度（4月〜3月）の実効線量合計を併記する" },
      { key: "proj_year", label: "見込み判定を始める健診の年（0＝使わない）", type: "number", min: 0, max: 2100, hint: "例: 2027 → 2027年分から、その年の「開始月」から「長さ」の線量を○倍して、判定基準と比べます（文言は「線量超過見込み」）" },
      { key: "proj_start", label: "見込み判定: 対象期間の開始月（健診と同じ年）", type: "number", min: 1, max: 12, hint: "11月健診→4（その年の4月〜9月）" },
      { key: "proj_months", label: "見込み判定: 対象期間の長さ（か月）", type: "number", min: 1, max: 36 },
      { key: "proj_mult", label: "見込み判定: 線量にかける倍率", type: "number", step: "any", min: 1 },
      { key: "proj_base_months", label: "見込み判定: 前年の分をそのまま足す長さ（か月・0＝足さない）", type: "number", min: 0, max: 36, hint: "例: 12 → 前年の開始月から12か月分を、倍にせずに足します（判定値 ＝ 前年の分 ＋ 今年の期間×倍率）" },
      { key: "proj_base_start", label: "見込み判定: 前年の分の開始月（前年）", type: "number", min: 1, max: 12, hint: "4 → 前年4月から" },
      { key: "note", label: "説明（任意）", type: "text" }, { key: "active", type: "check", text: "使用する" }],
    blank: { name: "", exam_month: 5, start_month: 4, months: 12, all_blood: 0, show_prev: 0, proj_year: 0, proj_start: 4, proj_months: 6, proj_mult: 2, proj_base_start: 4, proj_base_months: 0, note: "", active: 1 }, add: "健診区分を追加", sort: true,
  },
  thresholds: {
    help: "合計線量が<b>基準を超えた</b>人を自動判定します。基準ごとに、<b>どの期間の合計か</b>（健診の対象期間・過去○年度の合計・任意の期間）、<b>超える／以上</b>、<b>対象の線量計・所属</b>を決められます。「血液検査 必須」にすると血液検査 要、「注意表示」は目標超過として黄色く表示されます。",
    heads: ["名称", "対象の線量", "期間", "基準値", "対象の人", "判定結果", "状態"],
    row: r => [`<b>${esc(r.name)}</b>`, r.basis === "effective" ? "実効線量" : "水晶体", esc(periodText(r)), `${r.cmp === "ge" ? "" : ""}${fmt(r.limit_value)} mSv ${r.cmp === "ge" ? "以上" : "を超える"}`, esc(scopeText(r)), r.action === "blood" ? `<span class="chip red">血液検査 必須</span>` : `<span class="chip amber">注意表示</span>`, chipAct(r.active)],
    get fields() {
      return [{ key: "name", label: "基準の名称", type: "text", ph: "例: 年間総実効線量 5mSv超 ／ 5年間の水晶体等価線量 100mSv超" },
        { key: "basis", label: "対象の線量", type: "select", options: [{ v: "effective", t: "実効線量（集計の扱い＝実効線量の項目の合計）" }, { v: "lens", t: "水晶体等価線量（集計の扱い＝水晶体の項目の合計）" }] },
        { key: "limit_value", label: "基準値 (mSv)", type: "number", step: "any", min: 0 },
        { key: "cmp", label: "基準値との比べ方", type: "select", options: [{ v: "gt", t: "基準値を超える（＞）" }, { v: "ge", t: "基準値以上（≧）" }] },
        { key: "period_type", label: "合計する期間", type: "select", options: [{ v: "exam", t: "健診の対象期間（健診区分の設定どおり。見込み判定の倍率も適用）" }, { v: "fy_n", t: "過去○年度の合計（前年度までの○年度分・4月〜3月）" }, { v: "custom", t: "任意の期間（下の「任意の期間」で指定）" }] },
        { key: "period_n", label: "「過去○年度」の○（年度の数）", type: "number", min: 1, max: 50, hint: "例: 5 → 健診の年が2027年なら、2022年度〜2026年度の5年度分（2022年4月〜2027年3月）" },
        { key: "period_off", label: "任意の期間: 開始の年（健診の年から何年ずらすか）", type: "number", min: -50, max: 10, hint: "例: -5 → 健診の年の5年前の年から始める（健診の年が2027年なら2022年）" },
        { key: "period_start", label: "任意の期間: 開始の月", type: "number", min: 1, max: 12 },
        { key: "period_months", label: "任意の期間: 長さ（か月）", type: "number", min: 1, max: 600, hint: "例: 60 → 5年間" },
        { key: "action", label: "該当した場合", type: "select", options: [{ v: "blood", t: "血液検査 必須" }, { v: "warn", t: "注意表示（目標超過）" }] },
        { key: "dev_ids", label: "対象の線量計（チェックなし＝すべて）", type: "multi", options: M.devices.map(d => ({ v: d.id, t: d.name })) },
        { key: "dept_ids", label: "対象の所属（チェックなし＝すべて）", type: "multi", options: M.departments.map(d => ({ v: d.id, t: d.name })) },
        { key: "active", type: "check", text: "使用する" }];
    },
    blank: { name: "", basis: "effective", limit_value: 5, action: "blood", cmp: "gt", period_type: "exam", period_n: 5, period_off: -5, period_start: 4, period_months: 60, dev_ids: [], dept_ids: [], active: 1 }, add: "判定基準を追加", sort: true,
  },
};
const periodText = r => ({ exam: "健診の対象期間", fy_n: `過去${r.period_n || 5}年度の合計`, custom: `任意（健診の年${(r.period_off || 0) >= 0 ? "+" : ""}${r.period_off || 0}年の${r.period_start || 4}月から${r.period_months || 12}か月）` })[r.period_type || "exam"];
const scopeText = r => {
  const ds = csvIds(r.dev_ids).map(i => (byId(M.devices, i) || {}).name).filter(Boolean), ps = csvIds(r.dept_ids).map(i => (byId(M.departments, i) || {}).name).filter(Boolean);
  return [ds.length ? ds.join("・") : "", ps.length ? ps.join("・") : ""].filter(Boolean).join(" ／ ") || "全員";
};
function tabSimple(body, t) {
  const S = SIMPLE[t], list = M[t];
  body.innerHTML = `<div class="help">${S.help}<br>・<b>「⠿」をドラッグ</b>すると並べ替えができます。<b>チェックを入れた行</b>を「編集」「使用しない」「削除」できます（行のダブルクリックでも編集）。</div>
  <div class="bar"><button class="btn pri" id="addM">＋ ${S.add}</button></div>${selBarHtml()}
  <div class="tbl-wrap"><table class="t"><thead><tr><th class="ck"><input type="checkbox" class="rall"></th><th class="dhh"></th>${S.heads.map(h => `<th>${h}</th>`).join("")}</tr></thead><tbody>
  ${list.map(r => `<tr data-id="${r.id}" class="${r.active ? "" : "dim"}"><td class="ck"><input type="checkbox" class="rsel" data-id="${r.id}"></td><td class="dh" title="ドラッグで並べ替え">⠿</td>${S.row(r).map(c => `<td>${c}</td>`).join("")}</tr>`).join("") || `<tr><td colspan="9" class="empty">未登録です</td></tr>`}
  </tbody></table></div>`;
  const nameOf = id => { const r = byId(list, +id) || {}; return r.name || r.code || id; };
  const form = (r, suf = "") => openForm({
    title: (r ? "編集: " : "追加: ") + MT[t].label + suf, values: t === "thresholds" && r ? { ...r, dev_ids: csvIds(r.dev_ids), dept_ids: csvIds(r.dept_ids) } : (r || S.blank), fields: S.fields,
    onSave: async v2 => { await api("/api/" + t, "POST", { ...(r ? { id: r.id } : {}), ...v2 }); await reloadMaster(); toast("保存しました"); },
    onDelete: r ? async () => { if (!confirm(`「${r.name}」を削除しますか？`)) throw new Error("キャンセルしました"); await api(`/api/${t}/${r.id}`, "DELETE"); await reloadMaster(); } : null,
  });
  $("#addM").onclick = () => form(null);
  bindSelection(body, {
    onEdit: ids => editQueue(ids, (id, suf) => form(byId(list, +id), suf)),
    onDelete: ids => bulkDelete(t, ids, nameOf, "使用中のものは削除できません（その場合は「使用しない」を使ってください）。\n"),
    onActive: (ids, v) => bulkActive(t, ids, v),
  });
  enableDrag($("tbody", body), "tr[data-id]", ids => api("/api/reorder", "POST", { table: t, ids: ids.map(Number) }).then(reloadMaster));
  if (t === "thresholds") colorBox(body);
}
/* 色分けの色(判定基準の下) */
async function colorBox(body) {
  let S = {}; try { S = await api("/api/settings"); } catch (e) { }
  const red = /^#[0-9a-f]{6}$/i.test(S.color_red || "") ? S.color_red : LVL_DEFAULT.red, amb = /^#[0-9a-f]{6}$/i.test(S.color_amber || "") ? S.color_amber : LVL_DEFAULT.amber;
  const box = document.createElement("div");
  box.className = "card"; box.style.cssText = "margin-top:16px;padding:14px 16px";
  box.innerHTML = `<b>色分けの色</b>
    <div class="muted" style="font-size:12px;margin:4px 0 10px">基準を超えたときの色です。表・印刷・個人線量記録に使います。</div>
    <div style="display:flex;gap:18px;flex-wrap:wrap;align-items:center">
      <label>赤（血液検査の基準超過・見込み） <input type="color" id="cRed" value="${red}"></label>
      <label>橙（目標超過・見込み） <input type="color" id="cAmb" value="${amb}"></label>
      <button class="btn pri" id="cSave">保存</button><button class="btn" id="cReset">もとの色に戻す</button>
      <span class="lvl-sample"><span style="color:var(--lvl-red);font-weight:700">赤の例 12.3</span>　<span style="color:var(--lvl-amber);font-weight:700">橙の例 6.5</span></span>
    </div>`;
  body.appendChild(box);
  const live = () => applyLevelColors({ color_red: $("#cRed").value, color_amber: $("#cAmb").value });
  $("#cRed").oninput = $("#cAmb").oninput = live;
  $("#cSave").onclick = async () => { try { await api("/api/settings", "POST", { color_red: $("#cRed").value, color_amber: $("#cAmb").value }); toast("色を保存しました"); } catch (e) { toast(e.message, true); } };
  $("#cReset").onclick = async () => { try { await api("/api/settings", "POST", { color_red: LVL_DEFAULT.red, color_amber: LVL_DEFAULT.amber }); applyLevelColors({}); $("#cRed").value = LVL_DEFAULT.red; $("#cAmb").value = LVL_DEFAULT.amber; toast("もとの色に戻しました"); } catch (e) { toast(e.message, true); } };
}

/* ================= 記入用紙（印刷） ================= */
async function openFormDialog(P, J) {
  const rows = J.rows.filter(r => r.questionnaire);
  if (!rows.length) { toast("問診票の対象者がいません", true); return; }
  const dep = {}; M.departments.forEach(d => dep[d.name] = d);
  const groups = [], gm = {};
  for (const r of rows) {
    const d = dep[r.dept], gname = (d && d.form_name) || r.dept || "(所属なし)";
    if (!gm[gname]) { gm[gname] = { name: gname, order: d ? d.sort_no : 999, people: [] }; groups.push(gm[gname]); }
    gm[gname].people.push(r);
  }
  groups.sort((a, b) => a.order - b.order);
  const dd = new Date(Date.now() + 14 * 864e5), pad = n => String(n).padStart(2, "0");
  const dl = ui.formDeadline || `${dd.getFullYear()}-${pad(dd.getMonth() + 1)}-${pad(dd.getDate())}`;
  const m = $("#modal");
  m.innerHTML = `<div class="modal" style="width:min(640px,100%)"><h3>記入用紙（問診票の記入のお願い）を印刷</h3><div class="body">
    <div class="help" style="margin:0">${esc(P.label)} の問診票対象者から、部署ごとに1枚ずつ用紙を作ります。用紙に載せる人を選んで、プレビューで確認してから印刷します。</div>
    <div class="fld"><label class="l">提出期限</label><input type="date" id="fDate" value="${dl}" style="width:200px;padding:7px 10px;border:1px solid var(--line2);border-radius:8px"></div>
    <div class="checks"><label><input type="checkbox" id="fCover" ${ui.formCover ? "checked" : ""}> 表紙を付ける</label><label><input type="checkbox" id="fNotice" ${ui.formNotice === false ? "" : "checked"}> 「医療監視に使用します」の文を入れる</label><label><input type="checkbox" id="fGuide" ${ui.formGuide === false ? "" : "checked"}> 記入ソフトの使い方を1枚付ける</label></div>
    <div class="fld"><label class="l">用紙を作る部署・人（チェックした人だけ載ります）</label>
    <div style="max-height:300px;overflow:auto;border:1px solid var(--line);border-radius:8px;padding:8px 12px">
    ${groups.map((g, gi) => `<div style="margin:6px 0"><label class="toggle"><input type="checkbox" class="gAll" data-g="${gi}" checked> ${esc(g.name)}　<span class="muted">${g.people.length}名</span></label>
      <div class="checks" style="margin:4px 0 4px 26px">${g.people.map(p => `<label><input type="checkbox" class="gP" data-g="${gi}" value="${p.person_id}" checked> ${esc(p.name)}</label>`).join("")}</div></div>`).join("")}
    </div></div></div>
    <div class="foot"><div><span class="muted" style="font-size:12px">文面は「マスタ設定 > 記入用紙の設定」で変更できます</span></div><div style="display:flex;gap:8px"><button class="btn" id="mCancel">キャンセル</button><button class="btn pri" id="fMake">プレビュー・印刷</button></div></div></div>`;
  m.hidden = false;
  $("#mCancel").onclick = closeModal;
  $$(".gAll", m).forEach(c => c.onchange = () => $$(`.gP[data-g="${c.dataset.g}"]`, m).forEach(x => x.checked = c.checked));
  $$(".gP", m).forEach(c => c.onchange = () => { const all = $$(`.gP[data-g="${c.dataset.g}"]`, m); $(`.gAll[data-g="${c.dataset.g}"]`, m).checked = all.some(x => x.checked); });
  $("#fMake").onclick = async () => {
    const sel = groups.map((g, gi) => ({ name: g.name, people: g.people.filter(p => $(`.gP[data-g="${gi}"][value="${p.person_id}"]`, m).checked) })).filter(g => g.people.length);
    if (!sel.length) { toast("対象者を選んでください", true); return; }
    const opt = { deadline: $("#fDate").value, cover: $("#fCover").checked, notice: $("#fNotice").checked, guide: $("#fGuide").checked };
    ui.formDeadline = opt.deadline; ui.formCover = opt.cover; ui.formNotice = opt.notice; ui.formGuide = opt.guide; saveUi();
    try { const S = await api("/api/settings"); closeModal(); let g = ""; if (opt.guide) { try { g = guideSheet((await api("/api/guide")).guide, LAYOUT); } catch (e) { } } showPreview(buildSheets(S, P, J, sel, opt) + g, () => openFormDialog(P, J)); }
    catch (e) { toast(e.message, true); }
  };
}

/* A4用紙のHTML（画面プレビューと印刷で同じものを使うので形が崩れない） */
function buildSheets(S, P, J, sel, opt) {
  const ms = J.months, y0 = +ms[0].slice(0, 4), m0 = mOf(ms[0]), y1 = +ms[ms.length - 1].slice(0, 4), m1 = mOf(ms[ms.length - 1]);
  const period = `${y0}/${m0}/1………${y1}/${m1}/${new Date(y1, m1, 0).getDate()}`;
  let dl = "　／　（　）";
  if (opt.deadline) { const d = new Date(opt.deadline + "T00:00:00"); dl = `${d.getMonth() + 1}/${d.getDate()}（${"日月火水木金土"[d.getDay()]}）`; }
  const nm = n => esc(n).replace(/ /g, "　") + esc(S.form_suffix);
  let h = "";
  if (opt.cover) h += `<section class="sheet" style="--ff:${esc(S.form_font)}"><div class="cv-title">${esc(S.form_cover_title)}</div><div class="cv-sub">令和${P.year - 2018}年度　${esc(P.exam.name)}</div></section>`;
  for (const g of sel) {
    h += `<section class="sheet" style="--ff:${esc(S.form_font)}">
      ${LAYOUT.hospital ? `<div class="f-hosp">${esc(LAYOUT.hospital)}</div>` : ""}
      <div class="f-title">${esc(S.form_title)}</div>
      <p class="f-body">${esc(S.form_body)}</p>
      ${opt.notice && S.form_notice ? `<p class="f-body">${esc(S.form_notice)}</p>` : ""}
      <div class="f-dl ${dl.length > 6 ? "sm" : ""}"><span>${dl}</span><small>までに</small></div>
      <div class="f-deliver"><span class="big">${esc(S.form_deliver)}</span>${esc(S.form_deliver2)}</div>
      <div class="f-sender">${esc(S.form_sender)}</div>
      <div class="f-group">${esc(g.name)}　${g.people.length}名</div>
      <div class="f-names">${g.people.map(p => `<div>${nm(p.name)}</div>`).join("")}</div>
      <div class="f-period">対象使用期間　　${period}</div></section>`;
  }
  return h;
}

function showPreview(sheets, back, extra, title) {
  let pv = $("#preview"); if (pv) pv.remove();
  pv = document.createElement("div"); pv.id = "preview";
  const n = (sheets.match(/<section/g) || []).length;
  pv.innerHTML = `<div class="pv-bar"><button class="btn" id="pvBack">◀ 戻る</button><b>${title || "印刷プレビュー"}（A4縦・${n}枚）</b>${extra ? extra.html : ""}<span class="muted">用紙サイズA4、余白は設定済み。印刷ダイアログで「拡大縮小: 100%（実際のサイズ）」「ヘッダーとフッター: なし」にしてください</span><span class="sp"></span><button class="btn pri" id="pvPrint">印刷</button></div><div class="pv-pages">${sheets}</div>`;
  document.body.appendChild(pv);
  document.body.classList.add("pv-open");
  const close = () => { pv.remove(); document.body.classList.remove("pv-open"); };
  $("#pvBack", pv).onclick = () => { close(); back && back(); };
  $("#pvPrint", pv).onclick = () => window.print();
  if (extra && extra.wire) extra.wire(pv);
  pv.addEventListener("keydown", e => { if (e.key === "Escape") { close(); } });
}
/* --- 記入用紙の設定 --- */
async function tabForms(body) {
  const S = await api("/api/settings");
  const F = [["form_title", "タイトル", 1], ["form_body", "本文", 3], ["form_notice", "医療監視の文（用紙作成時にON/OFF選択）", 2], ["form_deliver", "提出先の文（大きい字）", 1], ["form_deliver2", "提出先の文（続き・小さい字）", 1],
    ["form_sender", "差出人", 1], ["form_suffix", "氏名の敬称", 1], ["form_cover_title", "表紙のタイトル", 1], ["form_font", "フォント", 1]];
  body.innerHTML = `<div class="help">「健診対象者リスト」の<b>「記入用紙を印刷」</b>で印刷される、問診票記入のお願い用紙の文面です。提出期限・部署・氏名・対象使用期間は自動で入ります。部署ごとの用紙の表示名は「所属」マスタで設定します。</div>
  <div class="card" style="padding:18px;max-width:760px;display:grid;gap:12px">${F.map(([k, l, r]) => `<div class="fld"><label class="l">${l}</label>${r > 1 ? `<textarea id="s_${k}" rows="${r}">${esc(S[k])}</textarea>` : `<input type="text" id="s_${k}" value="${esc(S[k])}">`}</div>`).join("")}
  <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn pri" id="sSave">保存</button>
    <button class="btn" id="sNew">システム入力用の文言にする（おすすめ）</button><button class="btn" id="sOld">紙で配布する文言にする</button></div>
  <div class="hint">「〜の文言にする」を押すと、入力欄の文言が入れ替わります。<b>「保存」を押すまで確定しません</b>。氏名・提出期限・対象使用期間は、用紙を印刷するときに自動で入ります。</div></div>`;
  const PRESET = {
    new: { form_title: "放射線業務従事者健康診断 問診票 入力のお願い",
      form_body: "電離放射線障害防止規則の半年ごとの健康診断に使用しますので、下記の方は、パソコンの「問診票記入ソフト」から問診票の入力をお願いします。（紙への記入は不要です）",
      form_notice: "この問診票は、医療監視に使用しますので、必ず入力・提出をお願いします。", form_deliver: "「問診票記入ソフト」で入力", form_deliver2: "してください。" },
    old: { form_title: "放射線業務従事者健康診断問診票記入のお願い",
      form_body: "電離放射線障害防止規則の半年ごとの健康診断表に使用しますので、ガラスバッチ使用者の方は放射線業務従事者健康診断問診票の記入をお願いします。",
      form_notice: "この問診票は、医療監視に使用しますので必ず記入、提出お願いします。", form_deliver: "各部署まとめて放射線科まで", form_deliver2: "お願いいたします。" },
  };
  const applyPreset = p => { Object.entries(p).forEach(([k, v]) => { const el = $("#s_" + k); if (el) el.value = v; }); toast("文言を入れ替えました。内容を確認して「保存」を押してください"); };
  $("#sNew").onclick = () => applyPreset(PRESET.new);
  $("#sOld").onclick = () => applyPreset(PRESET.old);
  $("#sSave").onclick = async () => { const d = {}; F.forEach(([k]) => d[k] = $("#s_" + k).value); try { await api("/api/settings", "POST", d); toast("保存しました"); } catch (e) { toast(e.message, true); } };
}
/* --- Excel取り込み（追加のみ・重複なし） --- */
function tabImport(body) {
  let file = null;
  body.innerHTML = `<div class="help"><b>Excelの線量データを、今のデータに「追加」で取り込みます。</b><br>
    ・すでに入っている値は<b>上書きしません</b>。同じ人・同じ項目・同じ月で<b>同じ値は重複して入りません</b>（1つのまま）。<br>
    ・同じ月に<b>違う値</b>がある場合は、今のデータを優先します（一覧で確認できます）。<br>
    ・次の2つの形式を読み取れます。<br>　①氏名・所属・月（4月〜）の見出しがある「月×人」の表（今の運用のExcelの形式）<br>　②1行目が「2018.9, 10, 11, 12, 2019.1 …」の見出しで、A列が氏名の表（「ガラスバッチ線量2018.9～」の形式）。1人につき内・外・眼の順に1〜3行です。<br>・期間が重なるシート（例: 年度シートと半期シート）は、同じ値を1つにまとめます。<br>
    ・取り込む直前に、データを自動でバックアップします。</div>
  <div class="card" style="padding:18px;max-width:900px;display:grid;gap:14px">
    <div class="fld"><label class="l">Excelファイル（.xlsx）</label><input type="file" id="impFile" accept=".xlsx"></div>
    <div class="fld"><label class="l">名簿にいない人の扱い</label><select id="impAdd"><option value="0">取り込まない（名簿にいる人の分だけ追加する）</option><option value="2">過去の人として追加する（「使用しない」職員として登録。過去データだけ残る）</option><option value="1">現在の職員として追加する（使用中）</option></select></div>
    <div id="impOut"></div></div>`;
  const out = $("#impOut");
  const run = async apply => {
    if (!file) return;
    const r = await fetch(`/api/import/xlsx?add_persons=${$("#impAdd").value}&apply=${apply ? 1 : 0}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file });
    const j = await r.json();
    if (!r.ok || j.error) throw new Error(j.error || "読み込みに失敗しました");
    return j;
  };
  const show = (j, done) => {
    const sheetsOk = j.sheets.filter(s => s.ok);
    out.innerHTML = `${done ? `<div class="help" style="background:var(--ok-l);color:var(--ok)"><b>取り込みました。</b>（取り込み前のバックアップ済み）</div>` : ""}
      <div class="stats" style="margin:0">
        <div class="card stat blue"><div class="n">${j.added}</div><div class="l">${done ? "追加しました" : "追加される値"}（件）</div></div>
        <div class="card stat"><div class="n">${j.same}</div><div class="l">同じ値のため重複せずスキップ（件）</div></div>
        <div class="card stat ${j.conflicts.length ? "amber" : ""}"><div class="n">${j.conflicts.length}</div><div class="l">値が違うため今のデータを優先（件）</div></div>
        <div class="card stat"><div class="n">${j.new_persons}</div><div class="l">${done ? "追加した職員" : "新規に追加する職員"}（名）</div></div></div>
      <div class="muted" style="font-size:12.5px">${j.dup_in_file ? `ファイル内で重複していた ${j.dup_in_file} 件は、1つにまとめました。${j.file_diff ? `（シート間で値が違う ${j.file_diff} 件は、先のシートの値を採用）` : ""}<br>` : ""}読み取ったシート: ${sheetsOk.map(s => `${esc(s.name.trim())}（${s.people}名${s.range ? "・" + s.range : ""}）`).join(" ／ ") || "なし"}${j.sheets.some(s => !s.ok) ? `　※読み取れなかったシート: ${j.sheets.filter(s => !s.ok).map(s => esc(s.name)).join("、")}` : ""}</div>
      ${j.variants && j.variants.length ? `<div class="help" style="margin:0"><b>表記が少し違う名前を、同じ人として扱いました（新しい職員は作っていません）:</b><br>${j.variants.map(v => `${esc(v.file)}（ファイル） → ${esc(v.db)}（登録済み）`).join("<br>")}</div>` : ""}
      ${j.unknown.length ? `<div class="help" style="background:var(--warn-l);color:var(--warn);margin:0"><b>名簿にいない人（取り込まれません）:</b> ${j.unknown.map(esc).join("、")}<br>この人たちの分も入れるには、上の「名簿にいない人の扱い」を変更してください。</div>` : ""}
      ${j.conflicts.length ? `<div class="tbl-wrap" style="max-height:260px"><table class="t"><thead><tr><th>氏名</th><th>項目</th><th>月</th><th class="num">今のデータ</th><th class="num">ファイルの値</th></tr></thead><tbody>${j.conflicts.map(c => `<tr><td>${esc(c.name)}</td><td>${esc(c.code)}</td><td>${esc(c.ym)}</td><td class="num"><b>${fmt(c.db)}</b></td><td class="num muted">${fmt(c.file)}</td></tr>`).join("")}</tbody></table></div><div class="muted" style="font-size:12.5px">↑ 太字の「今のデータ」を残します。ファイルの値に変えたい場合は、取り込み後に「線量入力・照会」で直接修正してください。</div>` : ""}
      ${done ? "" : `<div><button class="btn pri" id="impGo" ${j.added || j.new_persons ? "" : "disabled"}>この内容で取り込む</button></div>`}`;
    const go = $("#impGo");
    if (go) go.onclick = async () => {
      if (!confirm(`${j.added}件の値${j.new_persons ? `と${j.new_persons}名の職員` : ""}を追加します。今あるデータは変更しません。よろしいですか？`)) return;
      go.disabled = true;
      try { show(await run(true), true); toast("取り込みました"); await loadMaster(); } catch (e) { toast(e.message, true); go.disabled = false; }
    };
  };
  const preview = async () => { try { out.innerHTML = `<div class="muted">確認中…</div>`; show(await run(false), false); } catch (e) { out.innerHTML = ""; toast(e.message, true); } };
  $("#impFile").onchange = async e => { const f = e.target.files[0]; if (!f) return; file = await f.arrayBuffer(); preview(); };
  $("#impAdd").onchange = () => preview();
}

/* ================= 個人の詳細（月別線量・過去5年の合計）: 行をダブルクリック ================= */
async function openPersonReport(pid, fy) {
  const p = byId(M.persons, pid);
  if (!p) return;
  const curFy = +fyStart(curYm()).slice(0, 4);
  fy = fy || curFy;
  const rows = await api(`/api/doses?from=${fy - 4}-04&to=${fy + 1}-03`);
  const map = new Map(rows.map(r => [dk(r[0], r[1], r[2]), { v: r[3], k: r[4] }]));
  const fyOpts = Array.from({ length: 6 }, (_, i) => curFy + 1 - i).filter(y => y <= curFy + 1);
  const extra = {
    html: `<label class="muted" style="font-size:13px">年度: <select id="rptFy" style="padding:5px 8px">${fyOpts.map(y => `<option value="${y}" ${y === fy ? "selected" : ""}>${y}年度${y === curFy ? "（今年度）" : ""}</option>`).join("")}</select></label>`,
    wire: pv => { $("#rptFy", pv).onchange = e => openPersonReport(pid, +e.target.value); },
  };
  showPreview(buildPersonReport(p, fy, map), null, extra, "個人線量記録");
}

function buildPersonReport(p, fy, map) {
  const dept = byId(M.departments, p.dept_id), dev = byId(M.devices, p.device_id);
  const meas = activeMeasures().filter(m => p.measure_ids.includes(m.id));
  const months = monthsFrom(`${fy}-04`, 12);
  const val = (mid, ym) => map.get(dk(p.id, mid, ym));
  const tot = (mid, mons) => { let s = 0, n = 0; for (const ym of mons) { const d = val(mid, ym); if (d) { n++; s += d.v || 0; } } return { s: rnd(s), n }; };
  const today = new Date(), todayTxt = `${today.getFullYear()}年${today.getMonth() + 1}月${today.getDate()}日`;
  const yearCell = ym => `<th>${mOf(ym)}月${mOf(ym) === 4 || mOf(ym) === 1 ? `<small>${yOf(ym)}年</small>` : ""}</th>`;
  // 1) 当年度の月別
  const monthly = meas.map(m => {
    const t = tot(m.id, months);
    return `<tr><th>${esc(m.code)}<small>${esc(m.name)}</small></th>${months.map(ym => { const d = val(m.id, ym); return `<td>${d ? (d.k ? "ND" : fmt(d.v)) : ""}</td>`; }).join("")}<td class="tot">${t.n ? fmt(t.s) : ""}</td></tr>`;
  }).join("");
  // 2) 過去5年(当年度含む)の年度別合計: 縦=項目、横=年度。最後の列に5年度の合計、最下行に年度ごとの入力月数
  const fys = [0, 1, 2, 3, 4].map(i => fy - i);
  let flagged = false;
  const per = fys.map(y => {
    const ms = monthsFrom(`${y}-04`, 12);
    return { y, ms, n: monthCount(dev, Math.max(0, ...meas.map(m => tot(m.id, ms).n)), ms, ym => meas.some(m => val(m.id, ym))) };
  });
  const yrows = meas.map(m => {
    let sum = 0, any = false;
    const cells = per.map(o => {
      const t = tot(m.id, o.ms), lv = t.n ? levelFor(m.kind, t.s, p) : "";
      if (lv) flagged = true;
      if (t.n) { any = true; sum += t.s; }
      return `<td class="${lv ? "rl-" + lv : ""}">${t.n ? fmt(t.s) : "－"}</td>`;
    }).join("");
    return `<tr><th>${esc(m.code)}<small>${esc(m.name)}</small></th>${cells}<td class="tot">${any ? fmt(rnd(sum)) : "－"}</td></tr>`;
  }).join("");
  const nrow = `<tr><th>入力月数</th>${per.map(o => `<td>${o.n || "－"}</td>`).join("")}<td class="tot">－</td></tr>`;
  return `<section class="sheet rpt">
    <h1><span>個人線量記録</span><small>出力日 ${todayTxt}</small></h1>
    <div class="who">${esc(p.name)}</div>
    <div class="meta">所属: ${esc(dept ? dept.name : "－")}　／　線量計: ${esc(dev ? dev.name : "－")}　／　測定項目: ${meas.map(m => esc(m.code) + "（" + esc(m.name) + "）").join("、") || "－"}</div>
    <h2>${fy}年度（${fy}年4月〜${fy + 1}年3月）の月別線量　<small>単位: mSv</small></h2>
    <table class="mt"><colgroup><col style="width:24mm"></colgroup><thead><tr><th>項目</th>${months.map(yearCell).join("")}<th>年度合計</th></tr></thead><tbody>${monthly || `<tr><td colspan="14">測定項目がありません</td></tr>`}</tbody></table>
    <div class="note">空欄＝未入力　／　ND＝検出されず（0として集計）</div>
    <h2>年度別の合計線量（過去5年）　<small>単位: mSv</small></h2>
    <table class="yt"><thead><tr><th>項目</th>${per.map(o => `<th>${o.y}年度${o.y === fy ? "<small>（当年度）</small>" : ""}</th>`).join("")}<th>5年度合計</th></tr></thead><tbody>${yrows}${nrow}</tbody></table>
    <div class="note">5年度合計＝表示している5年度の合計（入力のある年度のみ）　／　入力月数: ガラスバッジは、未入力の月も含めて数えます（今月以降は除く）／ポケット線量計は、入力した月数（0を含む）　／　－＝データなし　${flagged ? "／　<span class=\"rl-red\">赤</span>＝血液検査の基準を超過、<span class=\"rl-amber\">橙</span>＝目標値を超過（年間合計）" : ""}</div>
  </section>`;
}

/* --- 同じ名前の職員を1人にまとめる --- */
async function openDupDialog() {
  const g = await api("/api/persons/duplicates");
  if (!g.length) { toast("同じ名前の職員は見つかりませんでした"); return; }
  const m = $("#modal");
  m.innerHTML = `<div class="modal" style="width:min(700px,100%)"><h3>同じ名前の職員を1人にまとめる</h3><div class="body">
    <div class="help" style="margin:0">表記のゆれ（斉藤/齋藤、渡辺/渡邊、全角/半角スペースなど）も同じ人として探します。<b>残す人</b>を選んで「まとめる」を押すと、線量データは残す人に集約されます（同じ月に両方の値がある場合は、残す人の値を使います）。まとめる前に、データを自動でバックアップします。</div>
    ${g.map((grp, gi) => `<div class="card" style="padding:10px 14px"><b>${esc(grp.members[0].name)}</b> <span class="muted">${grp.members.length}件</span>
      ${grp.members.map(mm => `<label class="toggle" style="display:block;margin:5px 0"><input type="radio" name="keep${gi}" value="${mm.id}" ${mm.id === grp.keep ? "checked" : ""}> ${esc(mm.name)}　<span class="muted">${esc(mm.dept)}${mm.device ? "・" + esc(mm.device) : ""}・データ ${mm.doses} 件・${mm.active ? "使用中" : "使用しない"}</span></label>`).join("")}
      <button class="btn pri sm dupGo" data-g="${gi}" style="margin-top:4px">この人を1人にまとめる（選んだ人を残す）</button></div>`).join("")}
    </div><div class="foot"><div><button class="btn pri" id="dupAll">すべてまとめる（各組で選んだ人を残す）</button></div><div><button class="btn" id="mCancel">閉じる</button></div></div></div>`;
  m.hidden = false;
  $("#mCancel").onclick = closeModal;
  const mergeOne = async gi => {
    const keep = +$(`input[name="keep${gi}"]:checked`, m).value;
    await api("/api/persons/merge", "POST", { keep, remove: g[gi].members.map(x => x.id).filter(id => id !== keep) });
  };
  $$(".dupGo", m).forEach(b => b.onclick = async () => {
    try { await mergeOne(+b.dataset.g); toast("1人にまとめました"); await loadMaster(); closeModal(); render(); } catch (e) { toast(e.message, true); }
  });
  $("#dupAll").onclick = async () => {
    if (!confirm(`${g.length}組すべてを、選択した人を残して1人にまとめます。よろしいですか？（まとめる前に自動でバックアップします）`)) return;
    try { for (let gi = 0; gi < g.length; gi++) await mergeOne(gi); toast("すべてまとめました"); await loadMaster(); closeModal(); render(); } catch (e) { toast(e.message, true); }
  };
}

/* ================= 問診票の確認（医師）: 記入ソフトの回答 + 線量 → 医師が確認 ================= */
async function renderReview(v) {
  if (!M.exams.some(e => e.active)) { v.innerHTML = `<div class="empty">マスタ設定で「健診区分」を登録してください</div>`; return; }
  const key = ui.rperiod && ui.rperiod.startsWith("e:") ? ui.rperiod : defaultPeriod();
  const P = parsePeriod(key);
  const R = await api(`/api/q/list?exam_id=${P.exam.id}&year=${P.year}`);
  const fl = ui.rfilter || "all", q = (ui.rq || "").trim(), S = R.summary;
  const rows = R.rows.filter(r => {
    if (q && !(r.name + r.dept).includes(q)) return false;
    return fl === "all" || (fl === "unsub" && !r.submitted) || (fl === "unconf" && r.submitted && !r.confirmed) ||
      (fl === "conf" && r.confirmed) || (fl === "sym" && (r.symptoms.length || r.disorder)) || (fl === "need" && (r.need_blood || r.need_eye || r.need_skin));
  });
  const fmt1 = x => x === null || x === undefined ? "－" : fmt(x);
  const sel = periodSelect(true, key);
  v.innerHTML = `<div class="bar no-print">${sel}
    <div class="seg" id="rf">${[["all", "全員"], ["unsub", "未提出"], ["unconf", "未確認"], ["conf", "確認済み"], ["sym", "症状あり"], ["need", "要検査"]].map(([k, t]) => `<button data-k="${k}" class="${fl === k ? "on" : ""}">${t}</button>`).join("")}</div>
    <input type="text" id="rq" placeholder="氏名・所属で検索" value="${esc(q)}" style="width:170px">
    <span class="sp"></span><button class="btn" onclick="window.print()">一覧を印刷</button><button class="btn pri" id="rPrintAll">問診票をまとめて印刷</button></div>
    <div class="bar seltool no-print"><button class="btn danger" id="rReset" disabled>↺ チェックした問診票を初期状態（未提出）に戻す</button><span class="muted" id="rSel" style="margin-left:8px">戻すと、記入ソフトでも未提出になります（ロック解除が必要です）</span></div>
    <div class="print-title"><h2 style="margin:0 0 6px">${esc(P.label)}　問診票の提出・医師確認の状況</h2></div>
    <div class="stats">
      <div class="card stat"><div class="n">${S.total}</div><div class="l">対象者（問診票あり）</div></div>
      <div class="card stat blue"><div class="n">${S.submitted}</div><div class="l">提出済み</div></div>
      <div class="card stat ${S.unsubmitted ? "amber" : ""}"><div class="n">${S.unsubmitted}</div><div class="l">未提出</div></div>
      <div class="card stat"><div class="n">${S.confirmed}</div><div class="l">医師確認済み</div></div>
      <div class="card stat ${S.unconfirmed ? "red" : ""}"><div class="n">${S.unconfirmed}</div><div class="l">提出済みで未確認</div></div>
      <div class="card stat amber"><div class="n">${S.symptoms}</div><div class="l">症状の申告あり</div></div></div>
    <div class="tbl-wrap"><table class="t"><thead><tr><th class="ck no-print"><input type="checkbox" class="rall"></th><th>No.</th><th>氏名</th><th>所属</th><th>問診票</th><th>自覚症状</th><th class="num">実効線量<br><small>(mSv)</small></th><th class="num">水晶体<br><small>(mSv)</small></th><th>血液検査<br><small>(線量基準)</small></th><th>医師の判定</th><th>医師確認</th><th class="no-print"></th></tr></thead><tbody>
    ${rows.map((r, i) => `<tr data-qpid="${r.person_id}" title="ダブルクリックで問診票を確認" class="${r.confirmed ? "" : r.submitted ? "flag-amber" : "dim"}">
      <td class="ck no-print"><input type="checkbox" class="rsel" data-id="${r.person_id}" ${r.submitted || r.confirmed ? "" : "disabled"}></td><td>${i + 1}</td><td><b>${esc(r.name)}</b></td><td>${esc(r.dept)}</td>
      <td>${r.submitted ? `<span class="chip green">提出済</span><div class="muted" style="font-size:11px">${_dtj(r.submitted_at)}</div>` : `<span class="chip gray">未提出</span>`}</td>
      <td class="reason">${r.submitted ? (r.symptoms.length || r.disorder ? `<span class="chip amber">${r.symptoms.length + (r.disorder ? 1 : 0)}件</span> ${esc(r.symptoms.slice(0, 2).join("、"))}${r.symptoms.length > 2 ? "…" : ""}` : `<span class="muted">なし</span>`) : ""}</td>
      <td class="num"><b>${fmt1(r.effective)}</b></td><td class="num">${fmt1(r.lens)}</td>
      <td>${r.blood ? `<span class="chip red">要</span>` : `<span class="muted">－</span>`}</td>
      <td>${r.abnormal ? `異常${esc(r.abnormal)}` : ""}${r.need_blood ? ` <span class="chip blue">血液検査</span>` : ""}${r.need_eye ? ` <span class="chip blue">眼</span>` : ""}${r.need_skin ? ` <span class="chip blue">皮膚</span>` : ""}</td>
      <td>${r.confirmed ? `<span class="chip green">確認済</span><div class="muted" style="font-size:11px">${esc(r.doctor)}　${_dtj(r.confirmed_at)}</div>` : r.submitted ? `<span class="chip amber">未確認</span>` : `<span class="muted">－</span>`}</td>
      <td class="no-print"><button class="btn sm ${r.submitted && !r.confirmed ? "pri" : ""}" data-qopen="${r.person_id}">${r.confirmed ? "確認内容" : "確認する"}</button></td></tr>`).join("") || `<tr><td colspan="11" class="empty">該当者がいません</td></tr>`}
    </tbody></table></div>
    <div class="legend no-print"><span><b>行をダブルクリック</b>、または「確認する」で、問診票の回答と線量を見ながら医師が確認します</span><span>対象期間: ${esc(P.label)}</span><span>問診票は「問診票記入ソフト」で記入すると自動でここに入ります</span></div>`;
  $("#period").onchange = e => { ui.rperiod = e.target.value; saveUi(); renderReview(v); };
  $("#rf").onclick = e => { const b = e.target.closest("button"); if (b) { ui.rfilter = b.dataset.k; saveUi(); renderReview(v); } };
  $("#rq").oninput = e => { ui.rq = e.target.value; const pos = e.target.selectionStart; renderReview(v).then(() => { const i = $("#rq"); i.focus(); i.setSelectionRange(pos, pos); }); };
  v.onclick = e => { const b = e.target.closest("[data-qopen]"); if (b) openReview(P, +b.dataset.qopen); };
  const rsel = () => $$("input.rsel", v).filter(b => b.checked).map(b => +b.dataset.id);
  const rupd = () => { const n = rsel().length; $("#rReset").disabled = n === 0; $("#rSel").textContent = n ? `${n}件を選択中` : "戻すと、記入ソフトでも未提出になります（ロック解除が必要です）"; };
  v.addEventListener("change", e => { if (e.target.matches("input.rall")) { $$("input.rsel:not(:disabled)", v).forEach(b => { b.checked = e.target.checked; }); } if (e.target.matches("input.rall, input.rsel")) rupd(); });
  $("#rReset").onclick = async () => {
    const ids = rsel();
    const names = rows.filter(r => ids.includes(r.person_id)).map(r => r.name);
    if (!confirm(`次の ${ids.length} 名の問診票を、初期状態（未提出）に戻します。\n\n${names.slice(0, 8).join("、")}${names.length > 8 ? " ほか" : ""}\n\n・入力された回答と、医師の確認・記入欄が消えます\n・記入ソフトでも「未提出」になり、入力し直せます\n・元の内容は、控えとして保管されます\n\nよろしいですか？`)) return;
    if (window._resetBusy) return; window._resetBusy = true;      // 二重実行の防止
    try { const r = await api("/api/q/reset", "POST", { exam_id: P.exam.id, year: P.year, person_ids: ids }); toast(r.reset ? `${r.reset}名の問診票を初期状態に戻しました` : "対象の問診票はありませんでした"); renderReview(v); } catch (e) { toast(e.message, true); } finally { window._resetBusy = false; }
  };
  $("#rPrintAll").onclick = async () => {
    const ids = rows.filter(r => r.submitted).map(r => r.person_id);
    if (!ids.length) { toast("提出済みの問診票がありません", true); return; }
    try {
      const sheets = [];
      for (const id of ids) sheets.push(questionnaireSheet(reviewCtx(await api(`/api/q/detail?exam_id=${P.exam.id}&year=${P.year}&person_id=${id}`))));
      showPreview(sheets.join(""), null, null, `問診票（${ids.length}名）`);
    } catch (err) { toast(err.message, true); }
  };
}
document.getElementById("view").addEventListener("dblclick", e => {
  const tr = e.target.closest("tr[data-qpid]"); if (!tr) return;
  getSelection().removeAllRanges();
  const key = ui.rperiod && ui.rperiod.startsWith("e:") ? ui.rperiod : defaultPeriod();
  openReview(parsePeriod(key), +tr.dataset.qpid).catch(err => toast(err.message, true));
});

function reviewCtx(info, over = {}) {
  return {
    person: info.person, answers: info.answers || {}, review: info.review || {}, exam: info.exam, year: info.year, from: info.from, to: info.to,
    doses: info.doses, confirmed: info.confirmed, confirmed_at: info.confirmed_at, doctor: info.doctor, judge_date: info.judge_date,
    flags: info.flags, form: info.form, layout: info.layout, ...over,
  };
}

/* 判定医師の候補: 職員マスタの所属「医局」の職員(職種が「医師」の職員も含む) */
function doctorNames() {
  const isDoc = x => x.active && (x.job === "医師" || (byId(M.departments, x.dept_id) || {}).name === "医局");
  return [...new Set(M.persons.filter(isDoc).map(x => x.name))];
}

/* 医師の確認画面: 左=問診票の回答 / 右=線量 + 判定医師記入欄 */
async function openReview(P, pid) {
  const info = await api(`/api/q/detail?exam_id=${P.exam.id}&year=${P.year}&person_id=${pid}`);
  const a = info.answers || {}, p = info.person, d = info.doses, submitted = !!info.submitted_at;
  const saved = info.review && Object.keys(info.review).length > 0;
  const symFor = re => (info.form.sections || []).flatMap(s => s.questions).filter(q => q.type === "multi_none" && re.test(q.label)).flatMap(q => (a[q.key] || []).filter(x => x !== "なし"));
  const symAny = k => k === "sym_eye" ? symFor(/眼/) : k === "sym_skin" ? symFor(/皮膚/) : (a[k] || []).filter(x => x !== "なし");
  // 初期値の提案(未保存のときだけ): 線量と症状から。医師が変更する
  const lensOver = (d.lens || 0) > 50;
  const rv = saved ? info.review : {
    blood: info.flags.blood ? "必要" : "不必要", eye: (symAny("sym_eye").length || lensOver) ? "必要" : "不必要", skin: symAny("sym_skin").length ? "必要" : "不必要",
    blood_note: "", eye_note: "", skin_note: "", abnormal: "",
    tests: { none: !info.flags.blood && !symAny("sym_eye").length && !symAny("sym_skin").length, blood: !!info.flags.blood, hct: "", eye: !!(symAny("sym_eye").length || lensOver), skin: !!symAny("sym_skin").length }, comment: "",
  };
  const t = rv.tests || {};
  const sg = info.suggest || {};      // 被ばく歴・線量(管理者記入)の初期値: 線量記録から自動
  const ad = {};
  ["exposure_history", "dose_eff", "dose_lens", "dose_skin", "dose_abd"].forEach(k => ad[k] = rv[k] !== undefined && rv[k] !== "" ? rv[k] : sg[k]);
  const radKV = (name, pairs, cur) => pairs.map(([v, t2]) => `<label class="toggle" style="margin-right:12px"><input type="radio" name="${name}" value="${esc(v)}" ${cur === v ? "checked" : ""}> ${esc(t2)}</label>`).join("");
  const female = (p.gender || a.gender) === "女";
  const f1 = x => x === null || x === undefined ? "－" : fmt(x);
  const yes = (cond, txt) => cond ? `<span class="chip amber">${esc(txt)}</span>` : "";
  const rad = (name, vals, cur) => vals.map(vv => `<label class="toggle" style="margin-right:14px"><input type="radio" name="${name}" value="${esc(vv)}" ${cur === vv ? "checked" : ""}> ${esc(vv)}</label>`).join("");
  const today = new Date().toISOString().slice(0, 10);
  const row = (label, content) => `<div style="display:grid;grid-template-columns:150px 1fr;gap:8px;padding:5px 0;border-bottom:1px dashed var(--line)"><div class="muted" style="font-size:12.5px;font-weight:700">${label}</div><div>${content}</div></div>`;
  const doseTxt = k => a[k] === "gt" ? `<span class="chip red">超える</span>` : a[k] === "le" ? "以下／該当しない" : "－";
  // 判定医師: 職員マスタの職種「医師」から選択。受診者本人は候補から外す(本人の問診票は本人が判定しない)
  const nk = s => String(s || "").replace(/[\s　]/g, "");
  const _s = await api("/api/settings");
  const docs = doctorNames().filter(n => nk(n) !== nk(p.name));
  const isSelf = n => nk(n) === nk(p.name);
  // 基本の判定医師 → 本人のときは代替医師 → それも本人/未設定なら候補の先頭
  const docCur = [info.doctor, _s.doctor_name, _s.doctor_alt].find(n => n && !isSelf(n) && docs.includes(n)) || (info.doctor && !isSelf(info.doctor) ? info.doctor : "") || docs[0] || "";
  const docField = docs.length
    ? `<select id="rvDoc" style="width:190px">${(docs.includes(docCur) || !docCur ? docs : [docCur, ...docs]).map(n => `<option ${n === docCur ? "selected" : ""}>${esc(n)}</option>`).join("")}</select>`
    : `<input type="text" id="rvDoc" placeholder="判定医師の氏名" value="${esc(docCur)}" style="width:170px">`;
  const m = $("#modal");
  m.innerHTML = `<div class="modal" style="width:min(1180px,100%)"><h3>問診票の確認（医師）　<span style="font-weight:400">${esc(p.name)}　${esc(p.dept)}　／　${esc(P.label)}</span></h3>
    <div class="body" style="grid-template-columns:1fr 1fr;gap:22px;align-items:start">
      <div><div class="muted" style="font-weight:800;margin-bottom:4px">① 問診票の回答 ${submitted ? `<span class="chip green">提出済 ${_dtj(info.submitted_at)}</span>` : `<span class="chip amber">未提出（記入ソフトで提出されていません）</span>`}</div>
        ${row("記入日 / 性別 / 職種", `${_dj(a.date)}　${esc(p.gender || a.gender || "－")}　${esc(p.job || "－")}`)}
        ${row("放射線作業期間", `${_ymj(info.from)} 〜 ${_ymj(info.to)}`)}
        ${answerRows(info, row)}
      </div>
      <div><div class="muted" style="font-weight:800;margin-bottom:4px">② 線量管理システムの記録</div>
        ${row("対象期間", `${_ymj(info.from)} 〜 ${_ymj(info.to)}`)}
        ${row("実効線量", `<b>${f1(d.effective)}</b> mSv`)}
        ${row("水晶体等価線量", `<b>${f1(d.lens)}</b> mSv`)}
        ${d.prev !== null && d.prev !== undefined ? row("前年度の実効線量", `${f1(d.prev)} mSv`) : ""}
        ${row("線量基準による判定", info.flags.blood ? `<span class="chip red">血液検査 要</span> <span class="muted" style="font-size:12px">${esc((info.flags.reasons || []).join(" / "))}</span>` : `<span class="muted">基準超過なし</span>`)}
        <div class="muted" style="font-weight:800;margin:14px 0 4px">③ 被ばく歴・線量（管理者が記入）<span class="muted" style="font-weight:400">（線量記録から初期値を自動入力しています。確認して変更できます）</span></div>
        ${row("被ばく歴の有無<br><small>（期間中・0.1mSv以上が「あり」）</small>", radKV("adHist", [["なし", "なし"], ["あり", "あり"]], ad.exposure_history))}
        ${FORM.doses.filter(([k]) => k !== "dose_abd" || female).map(([k, l, lim]) => row(l, radKV("ad_" + k, [["le", `${lim}mSv以下又は該当しない`], ["gt", `${lim}mSvを超える`]], ad[k]))).join("")}
        <div class="muted" style="font-weight:800;margin:14px 0 4px">④ 判定医師記入欄 ${saved ? "" : `<span class="muted" style="font-weight:400">（線量・症状から初期値を提案しています。医師が確認して変更してください）</span>`}</div>
        ${row("血液検査", `${rad("rvBlood", ["不必要", "必要"], rv.blood)}<input type="text" id="rvBloodN" placeholder="所見" value="${esc(rv.blood_note || "")}" style="width:160px">`)}
        ${row("眼の検査", `${rad("rvEye", ["不必要", "必要"], rv.eye)}<input type="text" id="rvEyeN" placeholder="所見" value="${esc(rv.eye_note || "")}" style="width:160px">`)}
        ${row("皮膚の検査", `${rad("rvSkin", ["不必要", "必要"], rv.skin)}<input type="text" id="rvSkinN" placeholder="所見" value="${esc(rv.skin_note || "")}" style="width:160px">`)}
        ${row("必要な検査項目", `<label class="toggle"><input type="checkbox" id="tNone" ${t.none ? "checked" : ""}> なし</label>　<label class="toggle" style="display:inline-flex"><input type="checkbox" id="tBlood" ${t.blood ? "checked" : ""}> 末梢血液検査（白血球数・百分率・赤血球数・血色素量）</label><br>
          <span class="muted" style="font-size:12.5px">又はヘマトクリット値：</span>${rad("tHct", ["有", "無"], t.hct)}<br>
          <label class="toggle" style="display:inline-flex"><input type="checkbox" id="tEye" ${t.eye ? "checked" : ""}> 白内障に関する眼の検査</label>　<label class="toggle" style="display:inline-flex"><input type="checkbox" id="tSkin" ${t.skin ? "checked" : ""}> 皮膚の検査</label>`)}
        ${row("判定欄　異常の有無", `${rad("rvAbn", ["なし", "あり"], rv.abnormal)}<input type="text" id="rvCom" placeholder="コメント（任意）" value="${esc(rv.comment || "")}" style="width:200px">`)}
        ${row("判定年月日 / 判定医師", `<input type="date" id="rvDate" value="${esc(info.judge_date || today)}"> ${docField}<div class="muted" style="font-size:12px;margin-top:3px">${docs.length ? "所属「医局」の職員から選択。本人の問診票は本人以外の医師が自動で入ります。" : "所属「医局」の職員がいないため、氏名を直接入力してください。"}</div>`)}
        <div style="margin-top:12px;padding:12px;border-radius:10px;background:${info.confirmed ? "var(--ok-l)" : "var(--warn-l)"}">
          <label class="toggle" style="font-size:15px"><input type="checkbox" id="rvConf" ${info.confirmed ? "checked" : ""} ${submitted ? "" : "disabled"}> <b>問診票の回答と線量を確認しました（医師確認済み）</b></label>
          <div class="muted" style="font-size:12.5px;margin-top:4px">${info.confirmed ? `確認日時: ${_dtj(info.confirmed_at)}　判定医師: ${esc(info.doctor)}` : submitted ? "チェックして保存すると、確認した日時・医師名が記録され、印刷物に残ります。" : "問診票が提出されるまで確認できません。"}</div></div>
        ${info.audit && info.audit.length ? `<details style="margin-top:10px"><summary class="muted" style="cursor:pointer">記録の履歴（${info.audit.length}件）</summary><div style="font-size:12.5px;margin-top:4px">${info.audit.slice().reverse().map(x => `${_dtj(x.t)}　${esc(x.ev)}${x.by ? "（" + esc(x.by) + "）" : ""}`).join("<br>")}</div></details>` : ""}
      </div>
    </div>
    <div class="foot"><div style="display:flex;gap:8px"><button class="btn" id="rvPrint">この問診票を印刷</button>${submitted || info.confirmed ? `<button class="btn danger" id="rvReset">↺ 初期状態に戻す</button>` : ""}</div><div style="display:flex;gap:8px"><button class="btn" id="mCancel">閉じる</button><button class="btn pri" id="rvSave">保存</button></div></div></div>`;
  m.hidden = false;
  $("#mCancel").onclick = closeModal;
  const val = n => { const e = $(`input[name="${n}"]:checked`, m); return e ? e.value : ""; };
  const collect = () => ({
    review: { blood: val("rvBlood"), blood_note: $("#rvBloodN").value.trim(), eye: val("rvEye"), eye_note: $("#rvEyeN").value.trim(), skin: val("rvSkin"), skin_note: $("#rvSkinN").value.trim(),
      tests: { none: $("#tNone").checked, blood: $("#tBlood").checked, hct: val("tHct"), eye: $("#tEye").checked, skin: $("#tSkin").checked },
      abnormal: val("rvAbn"), comment: $("#rvCom").value.trim(),
      exposure_history: val("adHist"), dose_eff: val("ad_dose_eff"), dose_lens: val("ad_dose_lens"), dose_skin: val("ad_dose_skin"), dose_abd: val("ad_dose_abd") },
    confirmed: $("#rvConf").checked, doctor: $("#rvDoc").value.trim(), judge_date: $("#rvDate").value,
  });
  $("#tNone").onchange = e => { if (e.target.checked) ["tBlood", "tEye", "tSkin"].forEach(i => $("#" + i).checked = false); };
  ["tBlood", "tEye", "tSkin"].forEach(i => $("#" + i).onchange = e => { if (e.target.checked) $("#tNone").checked = false; });
  if ($("#rvReset")) $("#rvReset").onclick = async () => {
    if (!confirm(`「${p.name}」さんの問診票を、初期状態（未提出）に戻します。\n\n・入力された回答と、医師の確認・記入欄が消えます\n・記入ソフトでも「未提出」になり、入力し直せます\n・元の内容は、控えとして保管されます\n\nよろしいですか？`)) return;
    try { await api("/api/q/reset", "POST", { exam_id: P.exam.id, year: P.year, person_ids: [pid] }); toast("初期状態に戻しました"); closeModal(); render(); } catch (e) { toast(e.message, true); }
  };
  $("#rvSave").onclick = async () => {
    const c = collect();
    if (c.confirmed && !c.doctor) { toast("判定医師の氏名を入力してください", true); return; }
    try {
      await api("/api/q/review", "POST", { exam_id: P.exam.id, year: P.year, person_id: pid, ...c });
      toast(c.confirmed ? "医師確認済みとして保存しました" : "保存しました"); closeModal(); render();
    } catch (e) { toast(e.message, true); }
  };
  $("#rvPrint").onclick = () => {
    const c = collect();
    closeModal();
    showPreview(questionnaireSheet(reviewCtx(info, { review: c.review, confirmed: c.confirmed, doctor: c.doctor, judge_date: c.judge_date,
      confirmed_at: info.confirmed_at || (c.confirmed ? new Date().toISOString().replace("T", " ").slice(0, 16) : null) })),
      () => openReview(P, pid), null, "問診票（医師確認）");
  };
}

/* --- 問診票記入ソフトとの連携設定 --- */
async function tabLink(body) {
  const [S, L] = await Promise.all([api("/api/settings"), api("/api/lan")]);
  body.innerHTML = `<div class="help"><b>問診票記入ソフト</b>は、職員が自分で問診票を記入するための別のソフトです。氏名は、この管理ソフトの「健診対象者」から選びます（名簿を更新すると自動で連動します）。記入した内容は、このソフトの「問診票の確認（医師）」に自動で保存されます。</div>
  <div class="card" style="padding:18px;max-width:820px;display:grid;gap:16px">
    <div class="fld"><label class="l">判定医師（基本。問診票の確認画面に自動で入ります）</label><select id="lkDoc"><option value="">（指定しない: 医師の先頭を自動選択）</option>${doctorNames().map(n => `<option ${S.doctor_name === n ? "selected" : ""}>${esc(n)}</option>`).join("")}</select>
      <div class="hint" style="margin-top:4px">職員マスタの所属「医局」の職員から選びます（登録の手間はありません）。</div></div>
    <div class="fld"><label class="l">代わりの判定医師（基本の医師が本人のときに自動で入ります）</label><select id="lkAlt"><option value="">（指定しない: 本人以外の医師の先頭）</option>${doctorNames().map(n => `<option ${S.doctor_alt === n ? "selected" : ""}>${esc(n)}</option>`).join("")}</select></div>
    <div class="fld"><label class="l">記入ソフトで受け付ける健診</label><select id="lkExam"><option value="">自動（日付から判断: 直近の健診）</option>${M.exams.filter(e => e.active).flatMap(e => [new Date().getFullYear() - 1, new Date().getFullYear(), new Date().getFullYear() + 1].map(y => `<option value="${e.id}:${y}" ${S.entry_exam === e.id + ":" + y ? "selected" : ""}>${y}年${esc(e.name)}に固定する</option>`)).join("")}</select>
      <div class="hint" style="margin-top:4px">記入者は健診を選びません。通常は「自動」で、健診が近づくと自動で切り替わります。</div></div>
    <div class="fld"><label class="toggle"><input type="checkbox" id="lkLan" ${S.lan_enabled === "1" ? "checked" : ""}> 他のPCの問診票記入ソフトから、このPCに接続できるようにする</label>
      <div class="hint" style="margin-top:6px">OFFのときは、このPCの中だけで動きます（通常はOFFのままで構いません）。ONにすると、同じネットワークの他のPCから<b>記入画面だけ</b>使えます（管理画面や線量データは見えません）。変更後は、アプリを再起動してください。初回に、Windowsの通信許可の確認が出ることがあります。</div>
      ${L.enabled ? `<div class="help" style="margin-top:8px">他のPCの記入ソフトの接続先:<br>${L.addresses.length ? L.addresses.map(a => `<b>${esc(a)}</b>`).join("<br>") : "（このPCのアドレスを取得できませんでした）"}<br><span class="muted">他のPCの記入ソフトのフォルダに「問診票記入_接続先.txt」を作り、上のアドレスを1行書いてください。</span></div>` : ""}</div>
    <div><button class="btn pri" id="lkSave">保存</button></div></div>
  <div class="card" style="padding:18px;max-width:820px;display:grid;gap:12px;margin-top:16px" id="shareCard">
    <h3 style="margin:0">院内の共有フォルダに記入ソフトを置く方法（各PCへのインストールが不要）</h3>
    <div class="hint">共有フォルダに「問診票記入ソフト.exe」を置くと、各部署のPCはダブルクリックするだけで記入できます。記入した内容は共有フォルダの「受信箱」に保存され、<b>このPC（管理ソフト）に自動で取り込まれます</b>（約15秒ごと）。管理ソフトがOFFのときに記入された分も、起動後に取り込まれます。名簿・線量の自動入力に必要な情報は、変更のたびに共有フォルダへ書き出されます。</div>
    <div class="fld"><label class="l">共有フォルダのパス</label><input type="text" id="shDir" placeholder="例: \\病院サーバー\共有\問診票記入" value=""></div>
    <div class="row" style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn pri" id="shPrep">フォルダを準備する（記入ソフトをコピー・名簿を書き出し）</button><button class="btn" id="shSync">今すぐ取り込み・名簿を更新</button></div>
    <div id="shStat" class="hint"></div></div>`;
  const showShare = st => {
    $("#shDir").value = st.dir || $("#shDir").value;
    const bits = [];
    if (st.dir) bits.push(st.exists ? "共有フォルダ: 接続できています" : `<span style="color:var(--danger)">共有フォルダにアクセスできません</span>`);
    if (st.published_at) bits.push(`名簿の書き出し: ${_dtj(st.published_at)}`);
    if (st.dir && st.exists) bits.push(`記入ソフトのexe: ${st.exe_in_share ? "置いてあります" : `<span style="color:var(--warn)">未配置（${st.exe_source ? "「準備する」でコピーされます" : "管理ソフトと同じ場所か、記入ソフトをインストールしたPCから手動でコピーしてください"}）</span>`}`);
    bits.push(`受信箱の未取り込み: ${st.pending || 0}件 ／ 取り込み済み(今回の起動後): ${st.imported || 0}件${st.last_import ? "（最終 " + _dtj(st.last_import) + "）" : ""}`);
    if (st.last_error) bits.push(`<span style="color:var(--danger)">取り込みエラー: ${esc(st.last_error)}</span>`);
    $("#shStat").innerHTML = bits.join("<br>");
  };
  api("/api/share/status").then(showShare).catch(() => { });
  $("#shPrep").onclick = async () => {
    try { const st = await api("/api/share/prepare", "POST", { dir: $("#shDir").value }); showShare(st); toast(st.copied_exe ? "フォルダを準備しました（記入ソフトをコピーしました）" : "フォルダを準備しました"); }
    catch (e) { toast(e.message, true); }
  };
  $("#shSync").onclick = async () => {
    try { const r = await api("/api/share/sync", "POST", {}); showShare(r); toast(`取り込み ${r.imported || 0}件`); } catch (e) { toast(e.message, true); }
  };
  $("#lkSave").onclick = async () => {
    try { await api("/api/settings", "POST", { doctor_name: $("#lkDoc").value.trim(), doctor_alt: $("#lkAlt").value.trim(), entry_exam: $("#lkExam").value, lan_enabled: $("#lkLan").checked ? "1" : "0" }); toast("保存しました" + ($("#lkLan").checked !== (L.enabled) ? "（接続設定はアプリの再起動後に有効になります）" : "")); }
    catch (e) { toast(e.message, true); }
  };
}

/* ================= 管理者ログイン ================= */
let AUTH_REQUIRED = false, loginPromise = null;
function promptLogin() {
  if (loginPromise) return loginPromise;
  loginPromise = new Promise(resolve => {
    const ov = document.createElement("div");
    ov.className = "login-ov";
    ov.innerHTML = `<div class="login-card">
      <div class="login-logo">🔒</div><h2>管理者ログイン</h2>
      <p class="muted" style="margin:0 0 14px">線量管理システムを使うには、管理者パスワードが必要です。</p>
      <input type="password" id="lgPw" placeholder="パスワード" autocomplete="current-password">
      <div class="login-err" id="lgErr"></div>
      <button class="btn pri" id="lgGo" style="width:100%">ログイン</button>
      <a id="lgRec" class="login-link">パスワードを忘れた（回復コードで再設定）</a>
      <div id="lgRecBox" hidden style="margin-top:12px;display:none;gap:8px">
        <input type="text" id="lgCode" placeholder="回復コード（例: AB12-CD34-EF56）">
        <input type="password" id="lgNew" placeholder="新しいパスワード（4文字以上）" style="margin-top:6px">
        <button class="btn" id="lgRecGo" style="width:100%;margin-top:6px">再設定する</button></div></div>`;
    document.body.appendChild(ov);
    const err = m => { $("#lgErr", ov).textContent = m || ""; };
    const done = () => { ov.remove(); loginPromise = null; resolve(); };
    const go = async () => {
      err("");
      const r = await fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: $("#lgPw", ov).value }) });
      if (r.ok) { AUTH_REQUIRED = true; done(); updateLogoutBtn(); } else { err("パスワードが違います"); $("#lgPw", ov).select(); }
    };
    $("#lgGo", ov).onclick = go;
    $("#lgPw", ov).addEventListener("keydown", e => { if (e.key === "Enter") go(); });
    $("#lgRec", ov).onclick = () => { const b = $("#lgRecBox", ov); b.hidden = false; b.style.display = "block"; };
    $("#lgRecGo", ov).onclick = async () => {
      const r = await fetch("/api/auth/recover", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: $("#lgCode", ov).value, new: $("#lgNew", ov).value }) });
      const j = await r.json();
      if (!r.ok) { err(j.error || "再設定に失敗しました"); return; }
      alert("パスワードを再設定しました。\n新しい回復コード（今度こそ控えてください）:\n\n" + j.recovery + "\n\nこのあとログインしてください。");
      $("#lgRecBox", ov).style.display = "none";
      err("");
    };
    setTimeout(() => $("#lgPw", ov).focus(), 50);
  });
  return loginPromise;
}
function updateLogoutBtn() {
  const b = $("#btnLogout");
  if (b) b.hidden = !AUTH_REQUIRED;
}
async function loadFormDef() {
  const j = await api("/api/formdef");
  FORMDEF = j.form; LAYOUT = { ...LAYOUT_DEFAULT, ...j.layout };
  window.FORM_DEFAULT_SRV = j.default_form;
}

/* ================= 問診票の項目エディタ ================= */
const QTYPE_LABEL = { single: "1つ選ぶ（ラジオ）", multi: "複数選べる", multi_none: "複数選べる（「なし」付き・症状向け）", text: "自由記入" };
async function tabQform(body) {
  await loadFormDef();
  let FD = JSON.parse(JSON.stringify(FORMDEF));
  let dirty = false;
  const setDirty = () => { dirty = true; window.UNSAVED_EDIT = true; const e = $("#qfDirty"); if (e) e.textContent = "● 未保存の変更があります"; };
  const newKey = () => "q" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const optTxt = q => (q.options || []).map(optT).join(" / ");
  function render() {
    body.innerHTML = `<div class="help">職員が記入する<b>問診票の質問と選択肢</b>を、ここで自由に変更できます（追加・削除・文言の変更・並べ替え・必須の設定）。変更は、記入ソフト・確認画面・印刷に反映されます。<br>
      ・<b>「⠿」をドラッグ</b>すると、質問・セクションの順番を入れ替えられます。<br>・<b>チェックを入れた行</b>を「編集」「削除」できます（行をダブルクリックでも編集できます）。<br>
      ※すでに提出された問診票は、<b>提出した時点の項目</b>のまま保存されます（印刷も当時の様式）。氏名・性別・記入日・作業期間・被ばく線量・判定医師欄は固定です。</div>
    <div class="bar"><button class="btn pri" id="qfSave">保存</button><button class="btn" id="qfPrev">印刷イメージを見る</button><button class="btn" id="qfReset">初期設定（原本）に戻す</button><span class="sp"></span><span id="qfDirty" class="muted">${dirty ? "● 未保存の変更があります" : ""}</span></div>
    <div class="bar seltool"><button class="btn" id="qfEdit" disabled>✎ 編集（チェックした質問）</button><button class="btn danger" id="qfDel" disabled>🗑 削除（チェックしたもの）</button><span class="muted" id="qfSel" style="margin-left:8px">チェックを入れた行を、編集・削除できます</span></div>
    <div class="card" style="padding:14px 18px;margin-bottom:14px"><div class="fld"><label class="l">職種の候補（記入画面で選べます。1行に1つ）</label><textarea id="qfJobs" rows="3">${esc((FD.jobs || []).join("\n"))}</textarea></div></div>
    <div id="secList">${FD.sections.map((s, si) => `<div class="card sec-card" data-id="${si}" style="padding:14px 18px;margin-bottom:14px">
      <div style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;margin-bottom:8px">
        <span class="dh" title="ドラッグでセクションの順番を入れ替え" style="padding-bottom:8px">⠿</span><input type="checkbox" class="qsec" data-si="${si}" style="margin-bottom:10px" title="セクションを削除する場合はチェック">
        <div class="fld" style="flex:1;min-width:200px"><label class="l">セクション名</label><input type="text" data-st="${si}" value="${esc(s.title)}"></div>
        <div class="fld" style="flex:2;min-width:240px"><label class="l">補足（任意）</label><input type="text" data-sn="${si}" value="${esc(s.note)}"></div></div>
      <div class="tbl-wrap" style="max-height:none"><table class="t"><thead><tr><th class="ck"></th><th class="dhh"></th><th>質問</th><th>種類</th><th>選択肢</th><th>必須</th></tr></thead><tbody data-si="${si}">
      ${s.questions.map((q, qi) => `<tr data-id="${qi}"><td class="ck"><input type="checkbox" class="qsel" data-si="${si}" data-qi="${qi}"></td><td class="dh" title="ドラッグで順番を入れ替え">⠿</td>
        <td><b>${esc(q.label)}</b>${q.hint ? `<div class="muted" style="font-size:11.5px">${esc(q.hint)}</div>` : ""}</td><td>${esc(QTYPE_LABEL[q.type])}</td>
        <td class="reason">${q.type === "text" ? "－" : esc(optTxt(q))}${q.text_when ? `<div class="muted" style="font-size:11.5px">「${esc(q.text_when)}」を選ぶと${esc(q.text_label || "内容")}の記入欄が出ます</div>` : ""}</td>
        <td>${q.required ? `<span class="chip red">必須</span>` : `<span class="chip gray">任意</span>`}</td></tr>`).join("") || `<tr><td colspan="6" class="empty">質問がありません</td></tr>`}
      </tbody></table></div>
      <div style="margin-top:8px"><button class="btn sm" data-qadd="${si}">＋ このセクションに質問を追加</button></div></div>`).join("")}</div>
    <button class="btn" id="qfAddSec">＋ セクションを追加</button>`;
    wire();
  }
  const checkedQ = () => $$("input.qsel:checked", body).map(b => [+b.dataset.si, +b.dataset.qi]);
  const checkedS = () => $$("input.qsec:checked", body).map(b => +b.dataset.si);
  const updSel = () => {
    const nq = checkedQ().length, ns = checkedS().length;
    $("#qfEdit").disabled = nq === 0; $("#qfDel").disabled = nq + ns === 0;
    $("#qfSel").textContent = (nq + ns) ? `質問${nq}件・セクション${ns}件を選択中` : "チェックを入れた行を、編集・削除できます";
  };
  function editQuestion(si, qi, suffix = "") {
    const isNew = qi === null;
    const q = isNew ? { key: newKey(), type: "single", label: "", hint: "", required: false, options: [], text_when: "", text_label: "" } : FD.sections[si].questions[qi];
    openForm({
      title: (isNew ? "質問を追加" : "質問を編集") + suffix,
      values: { label: q.label, hint: q.hint, type: q.type, options: (q.options || []).map(optT).join("\n"), required: q.required ? 1 : 0, text_when: q.text_when || "", text_label: q.text_label || "" },
      fields: [
        { key: "label", label: "質問の文言", type: "text", ph: "例: 放射線障害の有無" },
        { key: "hint", label: "補足の文言（任意）", type: "text", ph: "例: 複数選択できます" },
        { key: "type", label: "回答のしかた", type: "select", options: Object.entries(QTYPE_LABEL).map(([v, t]) => ({ v, t })) },
        { key: "options", label: "選択肢（1行に1つ）", type: "textarea", hint: "「自由記入」のときは不要です。「なし」付きの複数選択では「なし」は自動で付きます" },
        { key: "required", type: "check", text: "必須にする（未回答だと提出できない）" },
        { key: "text_when", label: "（1つ選ぶ場合）この選択肢を選んだら記入欄を出す", type: "text", ph: "例: あり　※選択肢と同じ文言", hint: "不要なら空欄" },
        { key: "text_label", label: "記入欄の見出し", type: "text", ph: "例: 症状" },
      ],
      onSave: async v2 => {
        if (!v2.label.trim()) throw new Error("質問の文言を入力してください");
        const lines = v2.options.split("\n").map(s => s.trim()).filter(Boolean);
        if (v2.type !== "text" && !lines.length) throw new Error("選択肢を1つ以上入力してください");
        const old = new Map((q.options || []).map(o => [optT(o), o]));
        const opts = v2.type === "text" ? [] : lines.map(t => old.get(t) || t);      // 既存の選択肢は内部の値(v)を保つ
        if (v2.text_when && v2.type === "single" && !lines.includes(v2.text_when)) throw new Error("「記入欄を出す選択肢」は、選択肢と同じ文言にしてください");
        const nq = { key: q.key, type: v2.type, label: v2.label.trim(), hint: v2.hint.trim(), required: !!v2.required, options: opts,
          text_when: v2.type === "single" ? v2.text_when.trim() : "", text_label: v2.type === "single" ? v2.text_label.trim() : "" };
        if (isNew) FD.sections[si].questions.push(nq); else FD.sections[si].questions[qi] = nq;
        setDirty(); render();
      },
    });
  }
  function editMany(list) {       // list: [[si,qi],...] を順番に編集
    editQueue(list.map(x => x.join(":")), (id, suf) => { const [si, qi] = id.split(":").map(Number); editQuestion(si, qi, suf); });
  }
  function wire() {
    $("#qfJobs").oninput = e => { FD.jobs = e.target.value.split("\n").map(s => s.trim()).filter(Boolean); setDirty(); };
    $$("[data-st]", body).forEach(i => i.oninput = () => { FD.sections[+i.dataset.st].title = i.value; setDirty(); });
    $$("[data-sn]", body).forEach(i => i.oninput = () => { FD.sections[+i.dataset.sn].note = i.value; setDirty(); });
    body.onchange = e => { if (e.target.matches("input.qsel, input.qsec")) updSel(); };
    body.ondblclick = e => { const tr = e.target.closest("tbody tr[data-id]"); if (tr && !e.target.closest("input,button,.dh")) { getSelection().removeAllRanges(); editMany([[+tr.parentNode.dataset.si, +tr.dataset.id]]); } };
    body.onclick = e => { const b = e.target.closest("button[data-qadd]"); if (b) editQuestion(+b.dataset.qadd, null); };
    // ドラッグ: 質問(同じセクション内) / セクション
    $$("tbody[data-si]", body).forEach(tb => enableDrag(tb, "tr[data-id]", ids => {
      const si = +tb.dataset.si, qs = FD.sections[si].questions;
      FD.sections[si].questions = ids.map(i => qs[+i]); setDirty(); render();
    }));
    enableDrag($("#secList"), ".sec-card", ids => { const old = FD.sections; FD.sections = ids.map(i => old[+i]); setDirty(); render(); });
    $("#qfEdit").onclick = () => editMany(checkedQ());
    $("#qfDel").onclick = () => {
      const qs = checkedQ(), ss = checkedS();
      const names = [...ss.map(i => `セクション「${FD.sections[i].title}」（質問ごと）`), ...qs.filter(([si]) => !ss.includes(si)).map(([si, qi]) => `質問「${FD.sections[si].questions[qi].label}」`)];
      if (!confirm(`チェックした次のものを削除します。\n\n${names.join("\n")}\n\n（提出済みの問診票には、当時の項目が残ります）\nよろしいですか？`)) return;
      const delQ = new Set(qs.map(([si, qi]) => si + ":" + qi));
      FD.sections.forEach((s, si) => { s.questions = s.questions.filter((_, qi) => !delQ.has(si + ":" + qi)); });
      FD.sections = FD.sections.filter((_, si) => !ss.includes(si));
      if (!FD.sections.length) FD.sections.push({ id: "s" + Date.now().toString(36), title: "新しいセクション", note: "", questions: [] });
      setDirty(); render();
    };
    $("#qfAddSec").onclick = () => { FD.sections.push({ id: "s" + Date.now().toString(36), title: "新しいセクション", note: "", questions: [] }); setDirty(); render(); };
    $("#qfSave").onclick = async () => {
      try {
        FD.sections.forEach(s => { if (!s.questions.length) throw new Error(`セクション「${s.title}」に質問がありません（質問を追加するか、セクションを削除してください）`); });
        const r = await api("/api/formdef", "POST", FD); FORMDEF = r.form; dirty = false; window.UNSAVED_EDIT = false; toast("保存しました（記入ソフトに反映されます）"); render();
      } catch (e) { toast(e.message, true); }
    };
    $("#qfReset").onclick = async () => {
      if (!confirm("問診票の項目を、初期設定（原本の様式）に戻します。よろしいですか？\n（提出済みの問診票には影響しません）")) return;
      try { const r = await api("/api/formdef/reset", "POST", {}); FORMDEF = r.form; FD = JSON.parse(JSON.stringify(FORMDEF)); dirty = false; toast("初期設定に戻しました"); render(); } catch (e) { toast(e.message, true); }
    };
    $("#qfPrev").onclick = () => {
      const ans = { date: new Date().toISOString().slice(0, 10) };
      FD.sections.forEach(s => s.questions.forEach(q => { ans[q.key] = q.type === "text" ? "（記入例）" : q.type === "single" ? optV(q.options[0]) : q.type === "multi_none" ? ["なし"] : q.options.slice(0, 1).map(optV); }));
      showPreview(questionnaireSheet({ person: { name: "（氏名）", dept: "（所属）", gender: "男", job: "診療放射線技師" }, answers: ans, review: {}, exam: { name: "（健診名）" }, year: new Date().getFullYear(), from: "2025-10", to: "2026-09",
        doses: { effective: 0, lens: null, prev: null }, confirmed: false, doctor: "", judge_date: "", flags: {}, form: FD, layout: LAYOUT }), null, null, "印刷イメージ");
    };
    updSel();
  }
  render();
}

/* ================= 印刷の見た目 ================= */
async function tabLayout(body) {
  await loadFormDef();
  const L = { ...LAYOUT };
  body.innerHTML = `<div class="help">問診票（確認画面から印刷）の<b>見た目</b>を調整します。病院名、タイトル、押印欄、文字の大きさ、余白、下に出す文言などを変更できます。右のプレビューで確認しながら調整してください。</div>
  <div style="display:grid;grid-template-columns:minmax(300px,380px) 1fr;gap:18px;align-items:start">
    <div class="card" style="padding:16px;display:grid;gap:12px">
      <div class="fld"><label class="l">病院名・施設名（用紙の上に表示）</label><input type="text" id="lyHosp" value="${esc(L.hospital)}" placeholder="例: ○○病院"></div>
      <div class="fld"><label class="l">タイトル</label><input type="text" id="lyTitle" value="${esc(L.title)}"></div>
      <div class="row" style="display:flex;gap:10px"><div class="fld"><label class="l">文字の大きさ(pt、7〜24)</label><input type="number" id="lyFont" min="7" max="24" step="0.5" value="${L.font_pt}"></div>
        <div class="fld"><label class="l">余白(mm)</label><input type="number" id="lyMargin" min="5" max="25" step="1" value="${L.margin_mm}"></div></div>
      <div class="fld"><label class="l">押印欄（1行に1つ。空欄なら押印欄なし）</label><textarea id="lyStamps" rows="3">${esc((L.stamps || []).join("\n"))}</textarea><div class="hint">例: 判定医師 / 放射線管理者 / 部署長</div></div>
      <div class="fld"><label class="l">押印欄の大きさ(mm)</label><input type="number" id="lyStampMm" min="15" max="35" value="${L.stamp_mm}"></div>
      <label class="toggle"><input type="checkbox" id="lyDoses" ${L.show_doses ? "checked" : ""}> 被ばく歴・線量の欄を載せる</label>
      <label class="toggle"><input type="checkbox" id="lyRef" ${L.show_ref ? "checked" : ""}> 線量管理システムの記録（参考）を載せる</label>
      <label class="toggle"><input type="checkbox" id="lyConf" ${L.show_confirm ? "checked" : ""}> 医師確認（日時・医師名）の欄を載せる</label>
      <div class="fld"><label class="l">用紙の一番下の文言（任意）</label><input type="text" id="lyFoot" value="${esc(L.footer)}" placeholder="例: ○○病院 放射線科　TEL 000-000"></div>
      <div style="display:flex;gap:8px"><button class="btn pri" id="lySave">保存</button><button class="btn" id="lyReset">初期設定に戻す</button></div></div>
    <div><div class="muted" style="margin-bottom:6px">プレビュー（サンプルの内容です）</div><div id="lyPrev" style="transform:scale(.62);transform-origin:top left;width:210mm;min-height:215mm"></div></div></div>`;
  const read = () => ({
    hospital: $("#lyHosp").value.trim(), title: $("#lyTitle").value.trim() || FORM.title, font_pt: +$("#lyFont").value || 9, margin_mm: +$("#lyMargin").value || 12,
    stamps: $("#lyStamps").value.split("\n").map(s => s.trim()).filter(Boolean), stamp_mm: +$("#lyStampMm").value || 22,
    show_doses: $("#lyDoses").checked, show_ref: $("#lyRef").checked, show_confirm: $("#lyConf").checked, footer: $("#lyFoot").value.trim(),
  });
  const preview = () => {
    const ans = { date: new Date().toISOString().slice(0, 10), work_from: "2025-10", work_to: "2026-09", exposure_history: "あり", dose_eff: "le" };
    FORMDEF.sections.forEach(s => s.questions.forEach(q => { ans[q.key] = q.type === "text" ? "" : q.type === "single" ? optV(q.options[0]) : q.type === "multi_none" ? ["なし"] : q.options.slice(0, 1).map(optV); }));
    $("#lyPrev").innerHTML = questionnaireSheet({ person: { name: "山田 太郎", dept: "放射線科", gender: "男", job: "診療放射線技師" }, answers: ans, review: { blood: "不必要", eye: "不必要", skin: "不必要", abnormal: "なし", tests: { none: true }, dose_eff: "le", dose_lens: "le", dose_skin: "le", exposure_history: "あり" },
      exam: { name: "11月健診" }, year: new Date().getFullYear(), from: "2025-10", to: "2026-09", doses: { effective: 1.2, lens: 2.4, prev: null },
      confirmed: true, confirmed_at: "2026-11-10 14:22", doctor: "山田 医師", judge_date: "2026-11-10", flags: {}, form: FORMDEF, layout: read() });
  };
  body.querySelectorAll("input,textarea").forEach(i => i.addEventListener("input", preview));
  preview();
  $("#lySave").onclick = async () => { try { const r = await api("/api/layout", "POST", read()); LAYOUT = { ...LAYOUT_DEFAULT, ...r.layout }; toast("保存しました"); } catch (e) { toast(e.message, true); } };
  $("#lyReset").onclick = async () => { if (!confirm("印刷の見た目を初期設定に戻します。よろしいですか？")) return; try { const r = await api("/api/layout", "POST", LAYOUT_DEFAULT); LAYOUT = { ...LAYOUT_DEFAULT, ...r.layout }; toast("初期設定に戻しました"); tabLayout(body); } catch (e) { toast(e.message, true); } };
}

/* ================= 管理者パスワード ================= */
async function tabSecurity(body) {
  const st = await fetch("/api/auth/status").then(r => r.json());
  AUTH_REQUIRED = st.required; updateLogoutBtn(); refreshLock();
  const MODE_TXT = {
    always: ["常時ロック", "管理ソフトを開くときに、パスワードが必要です。さらに重要な操作は、その都度ロック解除（10分間有効）が必要です。"],
    partial: ["部分ロック", "開くときはパスワード不要で、日常の閲覧・線量入力・医師確認は自由にできます。重要な操作だけ、ロック解除が必要です。"],
    off: ["ロックしない", "パスワードは保存したまま、ロックを使いません。すべての操作を自由にできます（操作ログは記録されます）。"],
  };
  const showCode = code => {
    const m = $("#modal");
    m.innerHTML = `<div class="modal" style="width:min(520px,100%)"><h3>回復コード</h3><div class="body"><div class="help" style="margin:0">パスワードを忘れたときに、ログイン画面の「回復コードで再設定」で使います。<b>この画面を閉じると二度と表示されません。</b>紙に書いて、施設の決まった場所に保管してください。</div>
      <div style="text-align:center;font-size:28px;font-weight:800;letter-spacing:.1em;padding:18px;border:2px dashed var(--line2);border-radius:10px">${esc(code)}</div></div>
      <div class="foot"><div></div><button class="btn pri" id="mCancel">控えました（閉じる）</button></div></div>`;
    m.hidden = false; $("#mCancel").onclick = () => { closeModal(); tabSecurity(body); };
  };
  const itemsHtml = (sel, dis = false) => `<div style="margin:6px 0 0 26px;display:grid;gap:4px">
      <div class="muted" style="font-size:12.5px">ロックする操作（チェックしたものは、ロックを解除しないと実行できません）</div>
      ${Object.entries(st.labels).map(([k, t]) => `<label class="toggle"><input type="checkbox" class="lkItem" value="${k}" ${sel.includes(k) ? "checked" : ""} ${dis ? "disabled" : ""}> ${esc(t)}</label>`).join("")}
      <label class="toggle" style="opacity:.75"><input type="checkbox" checked disabled> 操作ログの削除（常にロック）</label>
      <label class="toggle" style="opacity:.75"><input type="checkbox" checked disabled> 問診票を初期状態に戻す（常にロック）</label></div>`;
  const modeRadios = (cur, items) => Object.entries(MODE_TXT).map(([k, [t, d]]) => `<label style="display:block;padding:8px 10px;border:1.5px solid ${k === cur ? "var(--pri)" : "var(--line)"};border-radius:10px;margin-bottom:8px;cursor:pointer;background:${k === cur ? "var(--pri-l)" : "#fff"}">
      <input type="radio" name="lkMode" value="${k}" ${k === cur ? "checked" : ""}> <b>${t}</b><div class="muted" style="font-size:12.5px;margin-left:22px">${d}</div>${k === "off" ? "" : ""}</label>`).join("") + itemsHtml(items);
  body.innerHTML = `<div class="help"><b>管理者パスワード</b>とロックの設定です。<b>操作の絶対的な権限は、この線量管理ソフトだけ</b>にあります（記入ソフトからは、設定・操作ログ・問診票の初期化などはできません）。職員が使う記入ソフトはパスワード不要のままです。</div>
  <div class="card" style="padding:18px;max-width:700px;display:grid;gap:14px">
    <div>現在の状態: ${st.has_password ? `<span class="chip green">パスワード設定済み</span> <span class="chip blue">${MODE_TXT[st.mode][0]}</span>${(st.mode !== "off" && st.unlocked) ? ` <span class="chip amber">ロック解除中（残り約${Math.ceil(st.unlock_left / 60)}分）</span>` : ""}` : `<span class="chip amber">未設定（誰でも操作できます）</span>`}</div>
    ${st.has_password ? `
      <div><div class="muted" style="font-weight:800;margin-bottom:6px">ロックの方式</div>${modeRadios(st.mode, st.items)}
        <div class="fld" style="margin-top:8px"><label class="l">現在のパスワード（方式を変えるときに必要）</label><input type="password" id="scCurM" autocomplete="current-password"></div>
        <div style="margin-top:8px"><button class="btn pri" id="scMode">ロックの方式を保存</button></div></div>
      <hr style="border:0;border-top:1px solid var(--line);width:100%">
      <div class="fld"><label class="l">パスワードを変更する場合</label><input type="password" id="scCur" placeholder="現在のパスワード" autocomplete="current-password"></div>
      <div class="fld"><input type="password" id="scNew" placeholder="新しいパスワード（4文字以上）" autocomplete="new-password"></div>
      <div class="fld"><input type="password" id="scNew2" placeholder="もう一度入力" autocomplete="new-password"></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn pri" id="scSet">パスワードを変更</button><button class="btn danger" id="scRemove">パスワードを解除</button>${st.required ? `<button class="btn" id="scOut">ログアウト</button>` : ""}</div>`
    : `<div class="fld"><label class="l">パスワード（4文字以上）</label><input type="password" id="scNew" autocomplete="new-password"></div>
      <div class="fld"><label class="l">もう一度入力</label><input type="password" id="scNew2" autocomplete="new-password"></div>
      <div><div class="muted" style="font-weight:800;margin-bottom:6px">ロックの方式</div>${modeRadios("partial", Object.keys(st.labels))}</div>
      <div><button class="btn pri" id="scSet">パスワードを設定</button></div>
      <div class="hint">設定すると<b>回復コード</b>が表示されます。パスワードを忘れたときの再設定に必要なので、必ず控えてください。</div>`}
  </div>`;
  const pickMode = () => { const r = $('input[name="lkMode"]:checked'); return r ? r.value : "partial"; };
  const pickItems = () => $$("input.lkItem:checked").map(i => i.value);
  $$('input[name="lkMode"]').forEach(r => r.onchange = () => { $$("input.lkItem").forEach(i => { i.disabled = pickMode() === "off"; }); });
  $$("input.lkItem").forEach(i => { i.disabled = pickMode() === "off"; });
  $("#scSet").onclick = async () => {
    const n = $("#scNew").value;
    if (n !== $("#scNew2").value) { toast("確認用のパスワードが一致しません", true); return; }
    try {
      const body2 = st.has_password ? { current: $("#scCur").value, new: n } : { current: "", new: n, mode: pickMode() };
      const r = await api("/api/auth/set", "POST", body2);
      if (!st.has_password) await api("/api/auth/mode", "POST", { mode: pickMode(), items: pickItems(), current: n });
      await fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: n }) });
      showCode(r.recovery);
    } catch (e) { toast(e.message, true); }
  };
  if (st.has_password) {
    $("#scMode").onclick = async () => {
      try { await api("/api/auth/mode", "POST", { mode: pickMode(), items: pickItems(), current: $("#scCurM").value }); toast("ロックの方式を保存しました"); tabSecurity(body); }
      catch (e) { toast(e.message, true); }
    };
    $("#scRemove").onclick = async () => {
      if (!confirm("管理者パスワードを解除します。以後、誰でも管理ソフトのすべての操作ができるようになります。よろしいですか？")) return;
      try { await api("/api/auth/remove", "POST", { current: $("#scCur").value || $("#scCurM").value }); AUTH_REQUIRED = false; updateLogoutBtn(); toast("解除しました"); tabSecurity(body); } catch (e) { toast(e.message, true); }
    };
    if ($("#scOut")) $("#scOut").onclick = () => doLogout();
  }
}
async function doLogout() {
  try { await fetch("/api/auth/logout", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }); } catch (e) { }
  location.reload();
}

/* ================= 操作ログ ================= */
async function tabOplog(body) {
  const f = ui.olf || { from: "", to: "", kw: "", action: "" };
  let limit = 300;
  async function load() {
    const qs = new URLSearchParams({ from: f.from, to: f.to, kw: f.kw, action: f.action, limit });
    const R = await api("/api/oplog?" + qs.toString());
    body.innerHTML = `<div class="help">誰が・いつ・何を変更したかの記録です（線量の入力、職員や設定の変更、問診票の提出、医師確認、ログインなど）。監査の際の確認にご利用ください。<br>
      ・<b>削除</b>するには、<b>ロック解除</b>（パスワード）が必要です。削除したこと自体は、記録に残ります。</div>
    <div class="bar"><input type="date" id="olFrom" value="${esc(f.from)}" class="mi"> 〜 <input type="date" id="olTo" value="${esc(f.to)}" class="mi">
      <select id="olAct"><option value="">操作: すべて</option>${R.actions.map(a => `<option ${a === f.action ? "selected" : ""}>${esc(a)}</option>`).join("")}</select>
      <input type="text" id="olKw" placeholder="キーワード（氏名など）" value="${esc(f.kw)}" style="width:190px">
      <button class="btn" id="olGo">絞り込む</button><span class="sp"></span><button class="btn" id="olCsv">CSV出力</button><button class="btn" onclick="window.print()">印刷</button></div>
    <div class="bar seltool no-print"><button class="btn danger" id="olDelSel" disabled>🗑 チェックした行を削除</button>
      <button class="btn danger" id="olDelRange">🗑 上の期間（開始日〜終了日）のログをすべて削除</button><span class="muted" id="olSel" style="margin-left:8px">削除には、ロック解除（パスワード）が必要です</span></div>
    <div class="print-title"><h2 style="margin:0 0 6px">操作ログ</h2></div>
    <div class="tbl-wrap"><table class="t"><thead><tr><th class="ck no-print"><input type="checkbox" class="rall"></th><th>日時</th><th>操作者</th><th>操作</th><th>対象</th><th>内容</th></tr></thead><tbody>
    ${R.rows.map(r => `<tr data-id="${r.id}"><td class="ck no-print"><input type="checkbox" class="rsel" data-id="${r.id}"></td><td>${esc(r.at)}</td><td>${esc(r.who)}</td><td><b>${esc(r.action)}</b></td><td class="reason">${esc(r.target)}</td><td class="reason">${esc(r.detail)}</td></tr>`).join("") || `<tr><td colspan="6" class="empty">記録がありません</td></tr>`}
    </tbody></table></div>
    <div class="legend no-print"><span>全${R.total}件中、新しい順に${R.rows.length}件を表示</span>${R.rows.length >= limit ? `<button class="btn sm" id="olMore">さらに表示</button>` : ""}</div>`;
    const apply = () => { f.from = $("#olFrom").value; f.to = $("#olTo").value; f.action = $("#olAct").value; f.kw = $("#olKw").value.trim(); ui.olf = f; saveUi(); limit = 300; load(); };
    $("#olGo").onclick = apply; $("#olKw").addEventListener("keydown", e => { if (e.key === "Enter") apply(); });
    if ($("#olMore")) $("#olMore").onclick = () => { limit += 500; load(); };
    const sel = () => $$("input.rsel", body).filter(b => b.checked).map(b => +b.dataset.id);
    const upd = () => { const n = sel().length; $("#olDelSel").disabled = n === 0; $("#olSel").textContent = n ? `${n}件を選択中` : "削除には、ロック解除（パスワード）が必要です"; const all = $("input.rall", body); all.checked = n > 0 && n === $$("input.rsel", body).length; all.indeterminate = n > 0 && n < $$("input.rsel", body).length; };
    body.onchange = e => { if (e.target.matches("input.rall")) $$("input.rsel", body).forEach(b => { b.checked = e.target.checked; }); if (e.target.matches("input.rall, input.rsel")) upd(); };
    $("#olDelSel").onclick = async () => {
      const ids = sel();
      if (!confirm(`チェックした ${ids.length} 件の操作ログを削除します。\n削除したことは、操作ログに記録されます。よろしいですか？`)) return;
      try { const r = await api("/api/oplog/delete", "POST", { ids }); toast(`${r.deleted}件を削除しました`); load(); } catch (e) { toast(e.message, true); }
    };
    $("#olDelRange").onclick = async () => {
      if (!f.from && !f.to) { toast("上の「開始日〜終了日」を指定してから押してください", true); return; }
      if (!confirm(`期間 ${f.from || "最初"} 〜 ${f.to || "最後"} の操作ログを、すべて削除します。\nこの操作は元に戻せません。削除したことは、操作ログに記録されます。\n\nよろしいですか？`)) return;
      try { const r = await api("/api/oplog/delete", "POST", { from: f.from, to: f.to }); toast(`${r.deleted}件を削除しました`); load(); } catch (e) { toast(e.message, true); }
    };
    $("#olCsv").onclick = () => {
      const q = s => `"${String(s ?? "").replace(/"/g, '""')}"`;
      const lines = [["日時", "操作者", "操作", "対象", "内容"].map(q).join(",")].concat(R.rows.map(r => [r.at, r.who, r.action, r.target, r.detail].map(q).join(",")));
      const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv" }));
      a.download = "操作ログ.csv"; document.body.appendChild(a); a.click(); a.remove();
    };
    upd();
  }
  await load();
}

/* 確認画面: 問診票の回答を、項目の定義に沿って表示する */
function answerRows(info, row) {
  const a = info.answers || {};
  return info.form.sections.flatMap(s => s.questions.map(q => {
    const v = a[q.key], lab = esc(q.label);
    let c;
    if (q.type === "text") c = esc(v || "－");
    else if (q.type === "single") {
      const o = q.options.find(x => optV(x) === v);
      c = !v ? "－" : (q.text_when && v === q.text_when ? `<span class="chip amber">${esc(o ? optT(o) : v)}</span> ${esc(a[q.key + "_text"] || "")}` : esc(o ? optT(o) : v));
    } else {
      const picks = (v || []).filter(x => x !== "なし");
      c = picks.length ? picks.map(x => `<span class="chip amber">${esc(x)}</span>`).join(" ") : (q.type === "multi_none" && (v || []).includes("なし")) ? "なし" : (v || []).length ? "" : "－";
    }
    return row(lab, c);
  })).join("");
}

/* ================= 記入ソフトの使い方 (編集) ================= */
async function tabGuide(body) {
  const R = await api("/api/guide");
  let G = JSON.parse(JSON.stringify(R.guide));
  const read = () => ({
    title: $("#gdTitle").value, intro: $("#gdIntro").value, launch: $("#gdLaunch").value, contact: $("#gdContact").value,
    notes: $("#gdNotes").value.split("\n").map(s => s.trim()).filter(Boolean),
    steps: $$("#gdSteps .gd-edit").map(el => ({ title: $(".gdt", el).value, body: $(".gdb", el).value, where: $(".gdw", el).value })),
  });
  function render() {
    body.innerHTML = `<div class="help">記入ソフトの<b>使い方</b>を、ここで自由に書き換えられます。記入ソフトの「？ 使い方」ボタンで職員に表示され、<b>印刷して配る</b>こともできます（「記入のお願い」用紙にも1枚付けられます）。<br>・手順ごとに<b>「表示する場所」</b>を選べます。ソフトの開き方など、<b>すでに開いている画面では不要な手順は「印刷物だけ」</b>にしてください。「起動する場所」の枠は、印刷物にだけ載ります。<br>・手順は<b>「⠿」をドラッグ</b>して順番を入れ替えます。番号は自動で振られます。</div>
    <div class="bar"><button class="btn pri" id="gdSave">保存</button><button class="btn" id="gdPrev">印刷イメージ・印刷</button><button class="btn" id="gdReset">初期設定に戻す</button></div>
    <div class="card" style="padding:16px 18px;max-width:900px;display:grid;gap:12px">
      <div class="fld"><label class="l">タイトル</label><input type="text" id="gdTitle" value="${esc(G.title)}"></div>
      <div class="fld"><label class="l">はじめの説明</label><textarea id="gdIntro" rows="3">${esc(G.intro)}</textarea></div>
      <div class="fld"><label class="l">起動する場所（任意）</label><input type="text" id="gdLaunch" value="${esc(G.launch)}" placeholder="例: デスクトップの「問診票記入ソフト」／共有フォルダ \\\\病院サーバー\\共有\\問診票記入"><div class="hint">枠で目立つように表示されます。</div></div>
      <div class="fld"><label class="l">手順</label><div id="gdSteps" style="display:grid;gap:8px">${G.steps.map((s, i) => `<div class="gd-edit card" data-id="${i}" style="padding:10px 12px;display:grid;grid-template-columns:auto 1fr auto;gap:10px;align-items:start">
          <span class="dh" title="ドラッグで順番を入れ替え" style="padding-top:8px">⠿</span>
          <div style="display:grid;gap:6px"><input type="text" class="gdt" value="${esc(s.title)}" placeholder="手順の見出し"><textarea class="gdb" rows="2" placeholder="説明">${esc(s.body)}</textarea>
            <label class="muted" style="font-size:12.5px">表示する場所：<select class="gdw"><option value="both" ${(s.where || "both") === "both" ? "selected" : ""}>記入ソフトの画面と印刷物</option><option value="screen" ${s.where === "screen" ? "selected" : ""}>記入ソフトの画面だけ</option><option value="print" ${s.where === "print" ? "selected" : ""}>印刷物だけ（例: ソフトの開き方）</option></select></label></div>
          <button class="btn sm danger" data-del="${i}">削除</button></div>`).join("")}</div>
        <div><button class="btn sm" id="gdAdd">＋ 手順を追加</button></div></div>
      <div class="fld"><label class="l">ご注意（1行に1つ）</label><textarea id="gdNotes" rows="4">${esc((G.notes || []).join("\n"))}</textarea></div>
      <div class="fld"><label class="l">問い合わせ先（任意）</label><input type="text" id="gdContact" value="${esc(G.contact)}" placeholder="例: 放射線科　齋藤（内線 1234）"></div></div>`;
    enableDrag($("#gdSteps"), ".gd-edit", ids => { const cur = read().steps; G = { ...read(), steps: ids.map(i => cur[+i]) }; render(); });
    $("#gdSteps").onclick = e => { const b = e.target.closest("[data-del]"); if (b) { G = read(); G.steps.splice(+b.dataset.del, 1); render(); } };
    $("#gdAdd").onclick = () => { G = read(); G.steps.push({ title: "", body: "" }); render(); };
    $("#gdSave").onclick = async () => { try { const r = await api("/api/guide", "POST", read()); G = r.guide; toast("保存しました（記入ソフトに反映されます）"); render(); } catch (e) { toast(e.message, true); } };
    $("#gdPrev").onclick = () => showPreview(guideSheet(read(), LAYOUT), null, null, "記入ソフトの使い方");
    $("#gdReset").onclick = async () => {
      if (!confirm("記入ソフトの使い方を、初期の文面に戻します。よろしいですか？")) return;
      try { const r = await api("/api/guide/reset", "POST", {}); G = r.guide; toast("初期設定に戻しました"); render(); } catch (e) { toast(e.message, true); }
    };
  }
  render();
}

/* ================= ロック解除（重要な操作の前に、パスワードを確認） ================= */
let unlockPromise = null;
function promptUnlock(msg) {
  if (unlockPromise) return unlockPromise;
  unlockPromise = new Promise((resolve, reject) => {
    const ov = document.createElement("div"); ov.className = "login-ov";
    ov.innerHTML = `<div class="login-card"><div class="login-logo">🔓</div><h2>ロックの解除</h2>
      <p class="muted" style="margin:0 0 12px">${esc(msg || "この操作を行うには、パスワードが必要です。")}</p>
      <input type="password" id="ulPw" placeholder="管理者パスワード" autocomplete="current-password"><div class="login-err" id="ulErr"></div>
      <button class="btn pri" id="ulGo" style="width:100%">ロックを解除する</button>
      <button class="btn" id="ulNo" style="width:100%;margin-top:8px">キャンセル</button>
      <div class="muted" style="font-size:12px;margin-top:10px">解除したあとは、約10分間（操作のたびに延長）、他の重要な操作もできます。</div></div>`;
    document.body.appendChild(ov);
    const end = () => { ov.remove(); unlockPromise = null; };
    const go = async () => {
      $("#ulErr", ov).textContent = "";
      const r = await fetch("/api/auth/unlock", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: $("#ulPw", ov).value }) });
      if (r.ok) { end(); refreshLock(); resolve(); } else { $("#ulErr", ov).textContent = "パスワードが違います"; $("#ulPw", ov).select(); }
    };
    $("#ulGo", ov).onclick = go;
    $("#ulPw", ov).addEventListener("keydown", e => { if (e.key === "Enter") go(); if (e.key === "Escape") $("#ulNo", ov).click(); });
    $("#ulNo", ov).onclick = () => { end(); reject(new Error("ロックを解除しなかったため、実行しませんでした")); };
    setTimeout(() => $("#ulPw", ov).focus(), 50);
  });
  return unlockPromise;
}
async function refreshLock() {
  const b = $("#btnLock"); if (!b) return;
  try {
    const s = await fetch("/api/auth/status").then(r => r.json());
    if (!s.has_password || s.mode === "off") { b.hidden = true; return; }
    b.hidden = false;
    b.textContent = s.unlocked ? `🔓 ロック解除中（残り約${Math.ceil(s.unlock_left / 60)}分）` : "🔒 ロック中（クリックで解除）";
    b.dataset.unlocked = s.unlocked ? "1" : "";
  } catch (e) { }
}
if ($("#btnLock")) {
  $("#btnLock").onclick = async () => {
    if ($("#btnLock").dataset.unlocked) { await fetch("/api/auth/lock", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }); refreshLock(); toast("ロックしました"); }
    else { try { await promptUnlock("重要な操作（マスタ・設定の変更、操作ログの削除など）を行うための、ロック解除です。"); toast("ロックを解除しました"); } catch (e) { } }
  };
  setInterval(refreshLock, 20000);
}

/* ================= 起動 ================= */
$("#btnBackup").onclick = async () => { try { const r = await api("/api/backup", "POST", {}); toast("バックアップしました: " + r.path); } catch (e) { toast(e.message, true); } };
// 保存したバックアップファイル(dosimetry_日時_タグ.db)を指定して、データを戻す(ソフトを入れ直した後でも使える)
$("#btnRestore").onclick = () => $("#restoreFile").click();
$("#restoreFile").onchange = async ev => {
  const file = ev.target.files[0];
  ev.target.value = "";
  if (!file) return;
  if (!confirm(`「${file.name}」の内容に、データを戻します。\n\n今のデータはすべて、このバックアップの内容に置き換わります（戻す直前の状態は、自動で別にバックアップします）。\nよろしいですか？`)) return;
  try {
    const post = () => fetch("/api/restore", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file });
    let r = await post();
    let j = await r.json().catch(() => ({}));
    if (r.status === 401 && j.auth) { await promptLogin(); r = await post(); j = await r.json().catch(() => ({})); }
    if (r.status === 401 && j.unlock) { await promptUnlock(j.error); r = await post(); j = await r.json().catch(() => ({})); }
    if (!r.ok || j.error) throw new Error(j.error || ("通信エラー " + r.status));
    alert(`戻しました。職員${j.persons}名・線量${j.doses}件。\n画面を読み込み直します。`);
    location.reload();
  } catch (e) { toast(e.message, true); }
};
$("#btnQuit").onclick = async () => {       // 1回押すだけで終了(確認なし)。入力済みのデータはその都度保存されている
  if (window.UNSAVED_EDIT && !confirm("保存していない変更があります（問診票の項目・使い方など）。\nこのまま終了すると、その変更は失われます。終了しますか？")) return;   // 未保存の編集があるときだけ確認
  try { await flushSave(); } catch (e) { }
  try { fetch("/api/shutdown", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }); } catch (e) { }
  document.body.innerHTML = `<div class="empty" style="padding:90px 20px;font-size:20px">終了しています…</div>`;
  setTimeout(() => window.close(), 600);
};
fetch("/api/ping?src=admin").then(r => r.json()).then(j => {
  const e = $("#verLabel"); if (e) e.innerHTML = esc((j.conference ? "学会用 " : "Ver ") + j.version) + (j.company ? `<br>開発元 ${esc(j.company)}` : "");
  if (!j.conference) return;
  document.body.classList.add("has-conf");
  document.title = "線量管理システム（学会発表用・架空データ）";
  const sm = document.querySelector(".brand small");
  if (sm) sm.textContent = "学会発表用・架空データ";
  const b = document.createElement("button");
  b.className = "btn ghost sm";
  b.textContent = "デモを初期状態に戻す";
  b.onclick = async () => {
    if (!confirm("架空のデモデータだけを、発表前の状態に戻します。\n職場の実データは変わりません。")) return;
    try { await api("/api/conference/reset", "POST", {}); location.reload(); }
    catch (err) { toast(err.message, true); }
  };
  $("#btnBackup").before(b);
}).catch(() => { });
$("#view").addEventListener("dblclick", e => { const tr = e.target.closest("tr[data-pid]"); if (tr) { getSelection().removeAllRanges(); openPersonReport(+tr.dataset.pid).catch(err => toast(err.message, true)); } });
setInterval(() => fetch("/api/ping?src=admin").catch(() => { }), 10000);
$("#btnLogout").onclick = () => doLogout();
refreshLock();
(async () => {
  try {
    const st = await fetch("/api/auth/status").then(r => r.json());
    AUTH_REQUIRED = st.required; updateLogoutBtn();
    if (st.required && !st.ok) await promptLogin();
  } catch (e) { }
  await loadMaster();
  try { await loadFormDef(); } catch (e) { }
  const h = location.hash.slice(1); if (PAGES.some(p => p.id === h)) page = h;
  render();
})();
window.addEventListener("hashchange", () => { const h = location.hash.slice(1); if (PAGES.some(p => p.id === h) && h !== page) { page = h; render(); } });

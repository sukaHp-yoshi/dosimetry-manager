"use strict";
/* 問診票の定義(記入ソフトと管理ソフトで共通)。既定は原本「健康診断問診票.xls」。
   実際の項目は管理ソフトの「問診票の項目」で変更でき、サーバーから FORMDEF として配られる */
const FORM_DEFAULT = {
  jobs: ["診療放射線技師", "看護師", "医師", "臨床検査技師", "臨床工学技士", "薬剤師", "助産師", "准看護師", "看護助手", "事務"],
  sections: [
    { id: "work", title: "放射線作業の状況", note: "（該当□欄にチェック）", questions: [
      { key: "disorder", type: "single", label: "放射線障害の有無", hint: "", required: true, options: ["なし", "あり"], text_when: "あり", text_label: "症状" },
      { key: "places", type: "multi", label: "放射線作業の場所", hint: "複数選択できます", required: false,
        options: ["一般撮影室", "X線CT室", "X線透視室", "診療放射性同位元素（RI）検査室", "血管撮影室", "ポータブルX線撮影（病室 または 手術室）"] },
      { key: "contents", type: "multi", label: "放射線作業の内容", hint: "複数選択できます", required: false,
        options: ["X線撮影", "診療放射性同位元素（RI）の取り扱い", "血管撮影", "X線透視下での造影検査,手術（透視室、手術室）"] },
      { key: "change", type: "single", label: "取り扱い内容の変化", hint: "放射線作業内容、頻度等から今後の被ばく線量の増減を推定してください", required: true,
        options: [{ v: "same", t: "被ばく線量は同じか又は減少が予想される" }, { v: "increase", t: "被ばく線量の増加が予想される" }] },
    ] },
    { id: "sym", title: "自覚症状の有無", note: "放射線取り扱いに起因すると思われる症状について。複数回答可", questions: [
      { key: "sym_general", type: "multi_none", label: "全身症状", hint: "", required: true, options: ["疲れやすい", "立ちくらみ又はめまいがする", "熱が出やすくなった", "急に体重が減った"] },
      { key: "sym_blood", type: "multi_none", label: "血液の症状", hint: "", required: true, options: ["血が止まりにくくなった", "皮下出血がある"] },
      { key: "sym_eye", type: "multi_none", label: "眼の症状", hint: "", required: true, options: ["目がかすんだり、物が見えにくくなった", "医師に白内障又は水晶体の混濁があると言われた"] },
      { key: "sym_skin", type: "multi_none", label: "皮膚の症状", hint: "", required: true,
        options: ["傷ができ易い", "傷がなおりにくい", "発疹がよくできる", "毛髪が抜けやすい", "皮膚がうすく、つるつるしてきた", "爪がもろい", "爪が厚くなった", "爪が縦に割れる"] },
    ] },
  ],
};
/* 管理者(医師)が記入する固定の項目 */
const FORM = {
  title: "放射線業務従事者健康診断問診票",
  doses: [["dose_eff", "実効線量", 5], ["dose_lens", "水晶体等価線量", 150], ["dose_skin", "皮膚等価線量", 500], ["dose_abd", "女性腹部の等価線量", 2]],
  tests: [["blood", "末梢血液中の白血球数及び白血球百分率・赤血球数・血色素量"], ["eye", "白内障に関する眼の検査"], ["skin", "皮膚の検査"]],
};
const LAYOUT_DEFAULT = { hospital: "", title: "放射線業務従事者健康診断問診票", font_pt: 9, margin_mm: 12, stamps: ["判定医師"], stamp_mm: 22,
  show_ref: true, show_confirm: true, show_doses: true, footer: "" };
let FORMDEF = FORM_DEFAULT;          // 現在の項目(サーバーから取得して差し替える)
let LAYOUT = { ...LAYOUT_DEFAULT };  // 現在の印刷の見た目

/* ---- 小さな共通関数 ---- */
const optV = o => (typeof o === "string" ? o : o.v);
const optT = o => (typeof o === "string" ? o : (o.t ?? o.v));
const _fesc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const _ymj = ym => ym ? `${ym.slice(0, 4)}年${+ym.slice(5, 7)}月` : "　　年　月";
const _dj = iso => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || ""); return m ? `${m[1]}年${+m[2]}月${+m[3]}日` : "　　　年　　月　　日"; };
const _dtj = s => { const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(s || ""); return m ? `${m[1]}/${m[2]}/${m[3]} ${m[4]}:${m[5]}` : ""; };

/* ---- 印刷用の問診票 (A4縦1枚。回答・線量・判定医師欄・医師確認を1枚に) ----
   ctx: { person, answers, review, exam, year, from, to, doses, confirmed, confirmed_at, doctor, judge_date, flags, form, layout } */
function questionnaireSheet(ctx) {
  const a = ctx.answers || {}, r = ctx.review || {}, p = ctx.person || {}, tests = r.tests || {};
  const L = { ...LAYOUT_DEFAULT, ...(ctx.layout || LAYOUT) };
  const fd = ctx.form && ctx.form.sections ? ctx.form : FORMDEF;
  const box = on => (on ? "■" : "□");
  const ad = k => (r[k] !== undefined && r[k] !== "" ? r[k] : a[k]);        // 被ばく歴・線量は管理者(医師)記入。旧データは回答側を使う
  const has = (key, val) => (a[key] || []).includes(val);
  const fem = (p.gender || a.gender) === "女";
  const chk = (on, text) => `<span class="qo${String(text).length > 26 ? " long" : ""}">${box(on)} ${text}</span>`;
  const doseRow = ([key, label, lim]) => {
    if (key === "dose_abd" && !fem) return "";
    return `<tr><th>${label}</th><td colspan="5">${chk(ad(key) === "le", `${lim}mSv以下又は該当しない`)}${chk(ad(key) === "gt", `${lim}mSvを超える`)}</td></tr>`;
  };
  const qRow = q => {
    const v = a[q.key];
    let body = "";
    if (q.type === "text") body = _fesc(v || "");
    else if (q.type === "single") {
      body = q.options.map(o => {
        const ov = optV(o);
        return chk(v === ov, _fesc(optT(o))) + (q.text_when && ov === q.text_when ? `（${_fesc(q.text_label || "")}：${_fesc(a[q.key + "_text"] || "")}）` : "");
      }).join("");
    } else {
      const opts = q.options.map(o => chk(has(q.key, optV(o)), _fesc(optT(o)))).join("");
      body = (q.type === "multi_none" ? chk(has(q.key, "なし"), "なし") : "") + opts;
    }
    return `<tr><th>${_fesc(q.label)}${q.hint ? `<br><small>${_fesc(q.hint)}</small>` : ""}</th><td colspan="5">${body}</td></tr>`;
  };
  const sections = fd.sections.map((s, i) => `
    <div class="qs-sec">${_fesc(s.title)}${s.note ? `　${_fesc(s.note)}` : ""}</div>
    <table class="qt">
      ${i === 0 ? `<tr><th>放射線作業期間</th><td colspan="5">（西暦）${_ymj(a.work_from || ctx.from)} 〜 ${_ymj(a.work_to || ctx.to)}</td></tr>` : ""}
      ${i === 0 && L.show_doses ? `<tr><th>被ばく歴の有無<br><small>（上記期間中）</small></th><td colspan="5">${chk(ad("exposure_history") === "なし", "なし")}${chk(ad("exposure_history") === "あり", "あり")}<span class="qo long note">（「あり」とは、実効線量又は等価線量が0.1mSv以上）</span></td></tr>${FORM.doses.map(doseRow).join("")}` : ""}
      ${s.questions.map(qRow).join("")}
    </table>`).join("");
  const rv = (k, label) => `<tr><th>${label}</th><td colspan="5">${chk(r[k] === "不必要", "不必要")}${chk(r[k] === "必要", "必要")}<span class="qo">（所見：${_fesc(r[k + "_note"] || "")}）</span></td></tr>`;
  const d = ctx.doses || {};
  const stamps = (L.stamps || []).map(s => `<div style="display:inline-block;margin-left:6mm;text-align:center;font-size:.9em"><div>${_fesc(s)}</div><div style="width:${L.stamp_mm}mm;height:${L.stamp_mm}mm;border:1px solid #333;margin-top:1px"></div></div>`).join("");
  const confirmedBlock = !L.show_confirm ? "" : ctx.confirmed
    ? `<div class="qs-conf ok">■ 医師確認済み　判定医師: ${_fesc(ctx.doctor)}　確認日時: ${_dtj(ctx.confirmed_at)}（問診票の回答と線量を確認）</div>`
    : `<div class="qs-conf">□ 医師確認 未実施</div>`;
  return `<section class="sheet qs" style="padding:${L.margin_mm}mm;font-size:${L.font_pt}pt">
    ${L.hospital ? `<div class="qs-hosp">${_fesc(L.hospital)}</div>` : ""}
    <h1>${_fesc(L.title || FORM.title)}</h1>
    <div class="qs-sub">令和${ctx.year - 2018}年度　${_fesc((ctx.exam || {}).name || "")}　（対象期間 ${_ymj(ctx.from)} 〜 ${_ymj(ctx.to)}）</div>
    <table class="qt">
      <tr><th>氏名</th><td><span class="qo"><b>${_fesc(p.name || "")}</b></span></td><th>所属</th><td>${_fesc(p.dept || "")}</td></tr>
      <tr><th>性別</th><td>${chk((p.gender || a.gender) === "男", "男")}${chk((p.gender || a.gender) === "女", "女")}</td><th>記入日</th><td><span class="qo">${_dj(a.date)}</span></td></tr>
      <tr><th>職種</th><td colspan="3">${_fesc(p.job || "")}</td></tr>
    </table>
    ${sections}
    <div class="qs-sec">以下は判定医師記入欄</div>
    <table class="qt">
      ${rv("blood", "血液検査")}${rv("eye", "眼の検査")}${rv("skin", "皮膚の検査")}
      <tr><th>必要な検査項目</th><td colspan="5"><div class="qline">${chk(tests.none, "なし")}</div>
        <div class="qline">${chk(tests.blood, "末梢血液中の白血球数及び白血球百分率・赤血球数・血色素量")}<span class="qo">（又はヘマトクリット値　${chk(tests.hct === "有", "有")}${chk(tests.hct === "無", "無")}）</span></div>
        <div class="qline">${chk(tests.eye, "白内障に関する眼の検査")}${chk(tests.skin, "皮膚の検査")}</div></td></tr>
      <tr><th>判定欄　異常の有無</th><td colspan="5">${chk(r.abnormal === "なし", "なし")}${chk(r.abnormal === "あり", "あり")}${r.comment ? `<span class="qo long">（${_fesc(r.comment)}）</span>` : ""}</td></tr>
      <tr><th>判定年月日</th><td colspan="2">${_dj(ctx.judge_date)}</td><th>判定医師</th><td colspan="2">${_fesc(ctx.doctor || "")}</td></tr>
    </table>
    ${stamps ? `<div style="text-align:right;margin-top:2mm">${stamps}</div>` : ""}
    ${L.show_ref ? `<div class="qs-ref"><b>線量管理システムの記録（参考）</b>　対象期間の実効線量 ${d.effective ?? "－"} mSv${d.mult > 1 ? `（線量超過見込み: ${d.base_eff ? `前年の分 ${d.base_eff} ＋ ` : ""}期間の線量×${d.mult} ＝ ${d.effective_proj} mSv）` : ""}　／　水晶体等価線量 ${d.lens ?? "－"} mSv${d.prev !== null && d.prev !== undefined ? `　／　前年度の実効線量 ${d.prev} mSv` : ""}${ctx.flags && ctx.flags.blood ? "　／　<b>血液検査の対象（線量基準または健診の規定）</b>" : ""}</div>` : ""}
    ${confirmedBlock}
    ${L.footer ? `<div style="text-align:center;font-size:.9em;margin-top:2mm">${_fesc(L.footer)}</div>` : ""}
  </section>`;
}

/* ---- 記入ソフトの使い方 (管理者が編集。記入ソフトの「使い方」と、印刷用紙の両方で使う) ---- */
/* mode: "screen"(記入ソフトの画面) / "print"(印刷物)。手順ごとの「表示する場所」で出し分け。起動する場所の枠は印刷物だけ */
function guideInner(G, mode) {
  const e = _fesc, nl = s => e(s).replace(/\n/g, "<br>");
  const steps = (G.steps || []).filter(s => !s.where || s.where === "both" || s.where === mode);
  return `${G.intro ? `<p class="gd-intro">${nl(G.intro)}</p>` : ""}
    ${G.launch && mode !== "screen" ? `<div class="gd-launch"><b>起動する場所</b><div>${nl(G.launch)}</div></div>` : ""}
    <ol class="gd-steps">${steps.map((s, i) => `<li><div class="gd-n">${i + 1}</div><div class="gd-c"><div class="gd-t">${e(s.title)}</div><div class="gd-b">${nl(s.body)}</div></div></li>`).join("")}</ol>
    ${(G.notes || []).length ? `<div class="gd-notes"><b>ご注意</b><ul>${G.notes.map(n => `<li>${e(n)}</li>`).join("")}</ul></div>` : ""}
    ${G.contact ? `<div class="gd-contact">問い合わせ先: <b>${e(G.contact)}</b></div>` : ""}`;
}
function guideSheet(G, L) {
  return `<section class="sheet gd">${L && L.hospital ? `<div class="qs-hosp">${_fesc(L.hospital)}</div>` : ""}<h1>${_fesc(G.title || "問診票記入ソフトの使い方")}</h1>${guideInner(G, "print")}</section>`;
}

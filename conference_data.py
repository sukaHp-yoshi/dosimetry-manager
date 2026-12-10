# -*- coding: utf-8 -*-
"""学会発表用の架空データ。

実在の職員名は入れない。線量は判定ルール（5mSv / 20mSv / 水晶体50mSv）が
画面で分かるように組んである。2026年11月健診を開いたときの目安:

  デモ青木 蓮   実効 6.6 mSv   血液検査（5mSv超）。20mSv目標には届かない
  デモ遠藤 凛   水晶体 52.8    血液検査（水晶体50mSv超）。実効は低い
  デモ中村 律   実効 22.8      血液検査（5mSv超）と目標超過（20mSv）の両方
  ポケット線量計の職員は健診リストに出ない（記録のみ）
"""


MONTHS = []
y, m = 2025, 4
for _ in range(18):  # 2025-04 .. 2026-09
    MONTHS.append("%04d-%02d" % (y, m))
    m += 1
    if m == 13:
        y, m = y + 1, 1


def _ym():
    return list(MONTHS)


def seed_conference(con):
    if con.execute("SELECT COUNT(*) FROM departments WHERE name='手術室'").fetchone()[0] == 0:
        con.execute("INSERT INTO departments(name, form_name, sort_no) VALUES('手術室','手術室',10)")
    for r in con.execute("SELECT id, name, form_name FROM departments"):
        if not (r["form_name"] or "").strip():
            con.execute("UPDATE departments SET form_name=? WHERE id=?", (r["name"], r["id"]))

    dept = {r["name"]: r["id"] for r in con.execute("SELECT id, name FROM departments")}
    glass, pocket = 1, 2
    inn, out, eye = 1, 2, 3

    # (name, dept, device, measures, active, exam_exclude, note, eff, out, eye)
    # eff/out/eye: None=その項目なし, float=毎月同じ, "nd"=検出されず, list=月ごとの値（長さ18）
    low_e, low_o, low_l = 0.08, 0.15, 0.12
    aoki_e = [0.55] * 18
    endo_l = [0.20] * 6 + [4.40] * 12
    naka_e = [0.20] * 6 + [1.90] * 12
    people = [
        ("デモ青木 蓮", "放射線科", glass, (inn, out, eye), 1, 0, "", aoki_e, 0.20, 0.20),
        ("デモ井上 碧", "放射線科", glass, (inn, out, eye), 1, 0, "", low_e, low_o, low_l),
        ("デモ遠藤 凛", "放射線科", glass, (inn, out, eye), 1, 0, "", low_e, low_o, endo_l),
        ("デモ上田 颯", "放射線科", glass, (inn, out, eye), 1, 0, "検出されずの入力例", "nd", "nd", "nd"),
        ("デモ加藤 樹", "外来", glass, (inn, out, eye), 1, 0, "", low_e, low_o, low_l),
        ("デモ木村 陽", "外来", glass, (inn, out, eye), 1, 0, "", 0.10, 0.18, 0.11),
        ("デモ佐々木 葵", "検査科", glass, (inn, out, eye), 1, 0, "", low_e, low_o, low_l),
        ("デモ高橋 湊", "透析", glass, (inn, out, eye), 1, 0, "", 0.06, 0.10, 0.08),
        ("デモ中村 律", "医局", glass, (inn, out, eye), 1, 0, "", naka_e, 0.30, 0.25),
        ("デモ藤田 結", "ME", glass, (inn, out, eye), 1, 0, "", low_e, low_o, low_l),
        ("デモ松本 蒼", "中材", glass, (inn, out, eye), 1, 0, "", 0.04, 0.07, 0.05),
        ("デモ山口 泉", "3F", glass, (inn, out, eye), 1, 0, "", low_e, low_o, low_l),
        ("デモ小林 新", "手術室", glass, (inn, out, eye), 1, 0, "", 0.12, 0.22, 0.16),
        ("デモ森田 直", "4F", glass, (inn, out, eye), 1, 1, "健診の対象から外している例（産休など）", low_e, low_o, low_l),
        ("デモ旧姓 一", "放射線科", glass, (inn, out, eye), 0, 0, "使用しない（退職）。過去の線量は残す", low_e, low_o, low_l),
        ("デモ石田 航", "放射線科", pocket, (inn,), 1, 0, "", 0.30, None, None),
        ("デモ西村 舞", "外来", pocket, (inn,), 1, 0, "線量の記録が無い月は合計を空欄にする例", None, None, None),
        ("デモ原田 陸", "検査科", pocket, (inn,), 1, 0, "", [0.40] * 8 + [None] * 10, None, None),
        ("デモ岡田 光", "透析", pocket, (inn,), 1, 0, "", 0.15, None, None),
        ("デモ三浦 玲", "ME", pocket, (inn,), 1, 0, "", None, None, None),
    ]
    for i, row in enumerate(people, 1):
        name, dep, dev, measures, active, excl, note, eff, outer, lens = row
        cur = con.execute(
            "INSERT INTO persons(name, dept_id, device_id, exam_exclude, note, sort_no, active) VALUES(?,?,?,?,?,?,?)",
            (name, dept[dep], dev, excl, note, i, active))
        pid = cur.lastrowid
        for mid in measures:
            con.execute("INSERT INTO person_measures(person_id, measure_id) VALUES(?,?)", (pid, mid))
        by_m = {inn: eff, out: outer, eye: lens}
        for mid in measures:
            spec = by_m[mid]
            if spec is None:
                continue
            for idx, ym in enumerate(_ym()):
                cell = spec[idx] if isinstance(spec, list) else spec
                if cell is None:
                    continue
                if cell == "nd":
                    con.execute(
                        "INSERT INTO doses(person_id, measure_id, ym, value, mark) VALUES(?,?,?,?,?)",
                        (pid, mid, ym, 0, "検出されず"))
                else:
                    con.execute(
                        "INSERT INTO doses(person_id, measure_id, ym, value, mark) VALUES(?,?,?,?,?)",
                        (pid, mid, ym, cell, ""))

    con.execute("INSERT OR REPLACE INTO settings(key, value) VALUES('form_sender', '放射線科')")
    con.execute("INSERT OR REPLACE INTO settings(key, value) VALUES('form_body', "
                "'電離放射線障害防止規則の半年ごとの健康診断表に使用しますので、ガラスバッジ使用者の方は放射線業務従事者健康診断問診票の記入をお願いします。（この用紙の氏名は学会発表用の架空データです）')")

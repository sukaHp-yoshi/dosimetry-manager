# -*- coding: utf-8 -*-
"""放射線従事者 線量管理システム (単一アプリ / SQLite / 標準ライブラリのみ)

開発時:   python app.py [--app] [--no-browser] [--port 8765]   (データは ./data)
配布版:   exe 化すると データは %LOCALAPPDATA%\\線量管理システム\\data に保存
"""
import calendar
import csv
import io
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser
import zipfile
from datetime import date, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer as _ThreadingHTTPServer


class ThreadingHTTPServer(_ThreadingHTTPServer):
    allow_reuse_address = False      # Windowsでは、ほかのソフトが使っているポートに重ねて待ち受けてしまうのを防ぐ(別のソフトの画面が開く原因になる)
from urllib.parse import parse_qs, urlparse

FROZEN = getattr(sys, "frozen", False)
BASE_DIR = os.path.dirname(sys.executable) if FROZEN else os.path.dirname(os.path.abspath(__file__))
RES_DIR = getattr(sys, "_MEIPASS", BASE_DIR)
STATIC_DIR = os.path.join(RES_DIR, "static")
CONFERENCE = "--conference" in sys.argv   # 学会発表用。実データのフォルダは開かない
ENTRY = "--entry" in sys.argv or (getattr(sys, "frozen", False) and "問診票記入" in os.path.basename(sys.executable))   # 記入ソフトとして起動
APP_ID = "dosimetry-conference" if CONFERENCE else "dosimetry-manager"
if CONFERENCE:
    # 実データ (data/ やインストール先 data) とは別フォルダ。氏名入りDBを同梱しない
    if FROZEN:
        DATA_DIR = os.path.join(os.environ.get("LOCALAPPDATA", BASE_DIR), "線量管理システム", "data_conference")
    else:
        DATA_DIR = os.path.join(BASE_DIR, "data_conference")
elif FROZEN:   # インストール版: プログラムとデータを分離 (アンインストールしてもデータは残る)
    DATA_DIR = os.path.join(os.environ.get("LOCALAPPDATA", BASE_DIR), "線量管理システム", "data")
else:
    DATA_DIR = os.path.join(BASE_DIR, "data")
BACKUP_DIR = os.path.join(DATA_DIR, "backups")
DB_PATH = os.path.join(DATA_DIR, "dosimetry.db")
VERSION = "4.19"   # 画面左下に表示。修正を配布するたびに上げる
COMPANY = ""   # 開発元。installer.py の Publisher・画面左下・ホームページと同じ表記にする

SCHEMA = """
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS departments(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, form_name TEXT DEFAULT '',
  sort_no INTEGER DEFAULT 0, active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS devices(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE,
  questionnaire INTEGER DEFAULT 1, exam_target INTEGER DEFAULT 1, blank_if_none INTEGER DEFAULT 0, note TEXT DEFAULT '',
  sort_no INTEGER DEFAULT 0, active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS measures(
  id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL, name TEXT NOT NULL UNIQUE,
  kind TEXT DEFAULT 'other', sort_no INTEGER DEFAULT 0, active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS exams(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE,
  exam_month INTEGER NOT NULL, start_month INTEGER NOT NULL, months INTEGER DEFAULT 12,
  all_blood INTEGER DEFAULT 0, show_prev INTEGER DEFAULT 0, note TEXT DEFAULT '',
  sort_no INTEGER DEFAULT 0, active INTEGER DEFAULT 1,
  proj_year INTEGER DEFAULT 0, proj_start INTEGER DEFAULT 4, proj_months INTEGER DEFAULT 6, proj_mult REAL DEFAULT 2,
  proj_base_start INTEGER DEFAULT 4, proj_base_months INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS thresholds(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
  basis TEXT NOT NULL, limit_value REAL NOT NULL, action TEXT NOT NULL,
  sort_no INTEGER DEFAULT 0, active INTEGER DEFAULT 1,
  period_type TEXT DEFAULT 'exam', period_n INTEGER DEFAULT 5, period_off INTEGER DEFAULT -5,
  period_start INTEGER DEFAULT 4, period_months INTEGER DEFAULT 60, cmp TEXT DEFAULT 'gt',
  dev_ids TEXT DEFAULT '', dept_ids TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS persons(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
  dept_id INTEGER REFERENCES departments(id), device_id INTEGER REFERENCES devices(id),
  exam_exclude INTEGER DEFAULT 0, note TEXT DEFAULT '',
  sort_no INTEGER DEFAULT 0, active INTEGER DEFAULT 1,
  kana TEXT DEFAULT '', gender TEXT DEFAULT '', job TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS person_measures(
  person_id INTEGER NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
  measure_id INTEGER NOT NULL REFERENCES measures(id),
  PRIMARY KEY(person_id, measure_id));
CREATE TABLE IF NOT EXISTS doses(
  person_id INTEGER NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
  measure_id INTEGER NOT NULL REFERENCES measures(id),
  ym TEXT NOT NULL, value REAL, mark TEXT,
  PRIMARY KEY(person_id, measure_id, ym));
CREATE INDEX IF NOT EXISTS idx_doses_ym ON doses(ym);
CREATE TABLE IF NOT EXISTS questionnaires(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  exam_id INTEGER NOT NULL, year INTEGER NOT NULL,
  person_id INTEGER NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
  answers TEXT DEFAULT '{}', submitted_at TEXT, updated_at TEXT,
  review TEXT DEFAULT '{}', confirmed INTEGER DEFAULT 0, confirmed_at TEXT,
  doctor TEXT DEFAULT '', judge_date TEXT DEFAULT '', audit TEXT DEFAULT '[]', form TEXT DEFAULT '',
  UNIQUE(exam_id, year, person_id));
CREATE TABLE IF NOT EXISTS oplog(
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, who TEXT, action TEXT, target TEXT, detail TEXT);
CREATE INDEX IF NOT EXISTS idx_oplog_at ON oplog(at);
CREATE TABLE IF NOT EXISTS q_archive(
  id INTEGER PRIMARY KEY AUTOINCREMENT, removed_at TEXT, removed_by TEXT,
  exam_id INTEGER, year INTEGER, person_id INTEGER, data TEXT);
"""

# テーブルごとの編集可能列
TABLES = {
    "departments": ["name", "form_name", "sort_no", "active"],
    "devices": ["name", "questionnaire", "exam_target", "blank_if_none", "note", "sort_no", "active"],
    "measures": ["code", "name", "kind", "sort_no", "active"],
    "exams": ["name", "exam_month", "start_month", "months", "all_blood", "show_prev", "note", "sort_no", "active",
              "proj_year", "proj_start", "proj_months", "proj_mult", "proj_base_start", "proj_base_months"],
    "thresholds": ["name", "basis", "limit_value", "action", "sort_no", "active",
                   "period_type", "period_n", "period_off", "period_start", "period_months", "cmp", "dev_ids", "dept_ids"],
    "persons": ["name", "dept_id", "device_id", "exam_exclude", "note", "sort_no", "active", "kana", "gender", "job"],
}
# 使用中チェック (削除不可条件)
REFS = {
    "departments": [("persons", "dept_id", "職員")],
    "devices": [("persons", "device_id", "職員")],
    "measures": [("person_measures", "measure_id", "職員の測定項目"), ("doses", "measure_id", "線量データ")],
}

_lock = threading.RLock()
last_ping = [0.0]
last_admin_ping = [0.0]


def db():
    con = sqlite3.connect(DB_PATH, timeout=10)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys=ON")
    return con


def init_db():
    os.makedirs(DATA_DIR, exist_ok=True)
    os.makedirs(BACKUP_DIR, exist_ok=True)
    seed_db = os.path.join(RES_DIR, "seed.db")
    # 学会用は同梱の実データをコピーしない
    if not CONFERENCE and not os.path.exists(DB_PATH) and os.path.exists(seed_db):
        shutil.copy(seed_db, DB_PATH)   # 初期データを同梱した場合のみ
    con = db()
    con.execute("PRAGMA journal_mode=WAL")
    con.executescript(SCHEMA)
    if "form_name" not in [r[1] for r in con.execute("PRAGMA table_info(departments)")]:
        con.execute("ALTER TABLE departments ADD COLUMN form_name TEXT DEFAULT ''")
    if "form" not in [r[1] for r in con.execute("PRAGMA table_info(questionnaires)")]:   # 提出時点の問診票の項目を保存(監査用)
        con.execute("ALTER TABLE questionnaires ADD COLUMN form TEXT DEFAULT ''")
    pcols = [r[1] for r in con.execute("PRAGMA table_info(persons)")]
    for col in ("kana", "gender", "job"):                       # 問診票の自動入力用(記入ソフトからも更新される)
        if col not in pcols:
            con.execute("ALTER TABLE persons ADD COLUMN %s TEXT DEFAULT ''" % col)
    if "blank_if_none" not in [r[1] for r in con.execute("PRAGMA table_info(devices)")]:
        con.execute("ALTER TABLE devices ADD COLUMN blank_if_none INTEGER DEFAULT 0")
        con.execute("UPDATE devices SET blank_if_none=1 WHERE name LIKE '%ポケット%'")
    if "exam_target" not in [r[1] for r in con.execute("PRAGMA table_info(devices)")]:   # 旧DBの移行
        con.execute("ALTER TABLE devices ADD COLUMN exam_target INTEGER DEFAULT 1")
        con.execute("UPDATE devices SET exam_target=0, note='健診対象外・線量の記録のみ' WHERE questionnaire=0")
    if "proj_year" not in [r[1] for r in con.execute("PRAGMA table_info(exams)")]:   # 見込み判定(期間の線量を○倍して基準と比べる)
        for col, typ, dflt in (("proj_year", "INTEGER", 0), ("proj_start", "INTEGER", 4), ("proj_months", "INTEGER", 6), ("proj_mult", "REAL", 2)):
            con.execute("ALTER TABLE exams ADD COLUMN %s %s DEFAULT %s" % (col, typ, dflt))
        con.execute("UPDATE exams SET proj_year=2027 WHERE exam_month=11")
    if "proj_base_months" not in [r[1] for r in con.execute("PRAGMA table_info(exams)")]:   # 見込み判定に『前年の○月から○か月分』をそのまま足す
        con.execute("ALTER TABLE exams ADD COLUMN proj_base_start INTEGER DEFAULT 4")
        con.execute("ALTER TABLE exams ADD COLUMN proj_base_months INTEGER DEFAULT 0")
        con.execute("UPDATE exams SET proj_base_months=12 WHERE exam_month=11 AND proj_year>0")
    if not con.execute("SELECT 1 FROM settings WHERE key='migr_nov_range'").fetchone():     # 11月健診の対象期間を『前年4月〜9月(6か月)』に直す(1回だけ。あとはマスタ設定で変えられる)
        con.execute("UPDATE exams SET start_month=4, months=6, note=REPLACE(note,'前年10月〜今年9月','前年4月〜9月') WHERE exam_month=11 AND start_month=10 AND months=12")
        con.execute("INSERT OR REPLACE INTO settings(key,value) VALUES('migr_nov_range','1')")
    if not con.execute("SELECT 1 FROM settings WHERE key='migr_nov_range2'").fetchone():     # 11月健診の対象期間は『前年4月から12か月』(5月健診と同じ)。1回だけ直す(あとはマスタ設定で変えられる)
        con.execute("UPDATE exams SET start_month=4, months=12, note=REPLACE(REPLACE(note,'前年10月〜今年9月','前年4月〜今年3月'),'前年4月〜9月','前年4月〜今年3月') "
                    "WHERE exam_month=11 AND ((start_month=10 AND months=12) OR (start_month=4 AND months=6))")
        con.execute("INSERT OR REPLACE INTO settings(key,value) VALUES('migr_nov_range2','1')")
    tcols = [r[1] for r in con.execute("PRAGMA table_info(thresholds)")]
    for col, typ, dflt in (("period_type", "TEXT", "'exam'"), ("period_n", "INTEGER", 5), ("period_off", "INTEGER", -5),
                           ("period_start", "INTEGER", 4), ("period_months", "INTEGER", 60), ("cmp", "TEXT", "'gt'"),
                           ("dev_ids", "TEXT", "''"), ("dept_ids", "TEXT", "''")):      # 判定基準ごとに、期間・比べ方・対象(線量計/所属)を選べる
        if col not in tcols:
            con.execute("ALTER TABLE thresholds ADD COLUMN %s %s DEFAULT %s" % (col, typ, dflt))
    if not con.execute("SELECT 1 FROM settings WHERE key='migr_prev_may'").fetchone():     # 5月健診にも『前年度 実効線量』を出す(1回だけ。あとはマスタ設定で変えられる)
        con.execute("UPDATE exams SET show_prev=1 WHERE exam_month=5")
        con.execute("INSERT OR REPLACE INTO settings(key,value) VALUES('migr_prev_may','1')")
    if con.execute("SELECT COUNT(*) FROM measures").fetchone()[0] == 0:
        seed(con)
    if CONFERENCE and con.execute("SELECT COUNT(*) FROM persons").fetchone()[0] == 0:
        from conference_data import seed_conference
        seed_conference(con)
    con.commit()
    con.close()


def seed(con):
    """初期マスタ (Excelの運用ルールをそのまま初期値に)"""
    for i, n in enumerate(["放射線科", "外来", "検査科", "透析", "医局", "ME", "中材", "3F", "4F"], 1):
        con.execute("INSERT INTO departments(name,sort_no) VALUES(?,?)", (n, i))
    con.execute("INSERT INTO devices(name,questionnaire,exam_target,note,sort_no) VALUES('ガラスバッジ',1,1,'健診対象・問診票あり',1)")
    con.execute("INSERT INTO devices(name,questionnaire,exam_target,blank_if_none,note,sort_no) VALUES('ポケット線量計',0,0,1,'健診対象外・線量の記録のみ',2)")
    con.execute("INSERT INTO measures(code,name,kind,sort_no) VALUES('内','プロテクター内(実効線量)','effective',1)")
    con.execute("INSERT INTO measures(code,name,kind,sort_no) VALUES('外','頭頸部外','other',2)")
    con.execute("INSERT INTO measures(code,name,kind,sort_no) VALUES('眼','水晶体(眼)','lens',3)")
    con.execute("INSERT INTO exams(name,exam_month,start_month,months,all_blood,show_prev,note,sort_no) "
                "VALUES('5月健診',5,4,12,1,1,'前年4月〜今年3月 + 前年度実効線量を併記 / 全員血液検査あり',1)")
    con.execute("INSERT INTO exams(name,exam_month,start_month,months,all_blood,show_prev,note,sort_no) "
                "VALUES('11月健診',11,4,12,0,1,'2026年分まで: 前年4月〜今年3月(5月健診と同じ) / 2027年分から: 前年4月〜12か月の線量 + その年の4月〜9月の線量×2 で判定 + 前年度実効線量を併記',2)")
    con.execute("UPDATE exams SET proj_year=2027, proj_base_months=12 WHERE exam_month=11")
    con.execute("INSERT INTO thresholds(name,basis,limit_value,action,sort_no) VALUES('年間総実効線量 5mSv超(血液検査必須)','effective',5,'blood',1)")
    con.execute("INSERT INTO thresholds(name,basis,limit_value,action,sort_no) VALUES('年間水晶体等価線量 50mSv超(血液検査必須)','lens',50,'blood',2)")
    con.execute("INSERT INTO thresholds(name,basis,limit_value,action,sort_no) VALUES('年間20mSv以内目標','effective',20,'warn',3)")


# ---------- 集計 ----------
def ym_add(ym, n):
    y, m = int(ym[:4]), int(ym[5:7])
    t = y * 12 + (m - 1) + n
    return "%04d-%02d" % (t // 12, t % 12 + 1)


def months_list(start, n):
    return [ym_add(start, i) for i in range(n)]


def exam_plan(exam, year):
    """健診の対象期間と、判定のときに線量へかける倍率(見込み判定)。
    見込み判定(proj_year 以降): その年の proj_start 月から proj_months か月の線量を proj_mult 倍して基準と比べる"""
    k = exam.keys() if hasattr(exam, "keys") else []
    py = int(exam["proj_year"] or 0) if "proj_year" in k else 0
    if py and year >= py:
        return (months_list("%04d-%02d" % (year, int(exam["proj_start"] or 4)), int(exam["proj_months"] or 6)),
                float(exam["proj_mult"] or 2))
    return months_list("%04d-%02d" % (year - 1, exam["start_month"]), exam["months"]), 1.0


def exam_base(exam, year):
    """見込み判定のとき、倍率をかけずにそのまま足す期間(例: 前年4月から12か月)。見込み判定でなければ空"""
    k = exam.keys() if hasattr(exam, "keys") else []
    py = int(exam["proj_year"] or 0) if "proj_year" in k else 0
    n = int(exam["proj_base_months"] or 0) if "proj_base_months" in k else 0
    if py and year >= py and n > 0:
        return months_list("%04d-%02d" % (year - 1, int(exam["proj_base_start"] or 4)), n)
    return []


def exam_period(exam, year):
    return exam_plan(exam, year)[0]


def rnd(x):
    return round(x + 1e-9, 3)


def _ids(txt):
    return {int(x) for x in str(txt or "").split(",") if x.strip().lstrip("-").isdigit()}


def th_window(t, year, ms):
    """判定基準ごとの、線量を合計する期間(月のリスト)。exam=健診の対象期間 / fy_n=前年度までの○年度分 / custom=任意"""
    pt = t.get("period_type") or "exam"
    if pt == "fy_n":
        n = min(max(int(t.get("period_n") or 5), 1), 50)
        return months_list("%04d-04" % (year - n), 12 * n)
    if pt == "custom":
        st = min(max(int(t.get("period_start") or 4), 1), 12)
        n = min(max(int(t.get("period_months") or 12), 1), 600)
        return months_list("%04d-%02d" % (year + int(t.get("period_off") or 0), st), n)
    return ms


def judge(exam_id, year):
    con = db()
    exam = con.execute("SELECT * FROM exams WHERE id=?", (exam_id,)).fetchone()
    if not exam:
        con.close()
        raise ValueError("健診区分が見つかりません")
    ms, mult = exam_plan(exam, year)
    base_ms = exam_base(exam, year)
    prev_ms = months_list("%04d-04" % (year - 1), 12) if exam["show_prev"] else []
    ths = [dict(r) for r in con.execute("SELECT * FROM thresholds WHERE active=1 ORDER BY sort_no,id")]
    kinds = {r["id"]: r["kind"] for r in con.execute("SELECT id,kind FROM measures")}
    persons = con.execute(
        "SELECT p.*, d.name AS dept, v.name AS device, v.questionnaire AS q, v.blank_if_none AS bn "
        "FROM persons p LEFT JOIN departments d ON d.id=p.dept_id LEFT JOIN devices v ON v.id=p.device_id "
        "WHERE p.active=1 AND p.exam_exclude=0 AND COALESCE(v.exam_target,1)=1 ORDER BY p.sort_no,p.id").fetchall()
    pm = {}
    for r in con.execute("SELECT * FROM person_measures"):
        pm.setdefault(r["person_id"], set()).add(r["measure_id"])
    wins = {}
    for t in ths:
        w = th_window(t, year, ms)
        wins[t["id"]] = w
        t["window_label"] = "%d年%d月〜%d年%d月・%dか月" % (int(w[0][:4]), int(w[0][5:7]), int(w[-1][:4]), int(w[-1][5:7]), len(w))
    allm = list(ms) + list(prev_ms) + list(base_ms) + [m for w in wins.values() for m in w]
    lo = min(allm)
    hi = max(allm)
    sums = {}
    cnt = {}
    pk = {}
    for r in con.execute("SELECT * FROM doses WHERE ym>=? AND ym<=?", (lo, hi)):
        k = kinds.get(r["measure_id"])
        v = r["value"] or 0
        pk[(r["person_id"], k, r["ym"])] = pk.get((r["person_id"], k, r["ym"]), 0) + v
        if r["ym"] in ms:
            sums[(r["person_id"], k, "cur")] = sums.get((r["person_id"], k, "cur"), 0) + v
            if k == "effective":
                cnt[r["person_id"]] = cnt.get(r["person_id"], 0) + 1
        if r["ym"] in base_ms:
            sums[(r["person_id"], k, "base")] = sums.get((r["person_id"], k, "base"), 0) + v
        if r["ym"] in prev_ms:
            sums[(r["person_id"], k, "prev")] = sums.get((r["person_id"], k, "prev"), 0) + v
    con.close()
    rows = []
    for p in persons:
        pid = p["id"]
        has_lens = any(kinds.get(m) == "lens" for m in pm.get(pid, ()))
        eff = rnd(sums.get((pid, "effective", "cur"), 0))
        lens = rnd(sums.get((pid, "lens", "cur"), 0)) if has_lens else None
        prev = rnd(sums.get((pid, "effective", "prev"), 0)) if exam["show_prev"] else None
        flags = []
        blood = False
        reasons = []
        base_eff = rnd(sums.get((pid, "effective", "base"), 0))
        base_lens = rnd(sums.get((pid, "lens", "base"), 0))
        eff_j = rnd(eff * mult + base_eff)                         # 判定に使う値(見込み判定のときは 前年の分 + 期間の線量×倍率)
        lens_j = None if lens is None else rnd(lens * mult + base_lens)
        if exam["all_blood"]:
            blood = True
            reasons.append("%s は全員血液検査あり" % exam["name"])
        for t in ths:
            dv, dp = _ids(t.get("dev_ids")), _ids(t.get("dept_ids"))
            if (dv and p["device_id"] not in dv) or (dp and p["dept_id"] not in dp):
                continue                                           # 線量計・所属で絞った基準は、その人だけに当てる
            pt = t.get("period_type") or "exam"
            if pt == "exam":
                val = eff_j if t["basis"] == "effective" else lens_j
            elif t["basis"] == "lens" and not has_lens:
                val = None
            else:
                kd = "effective" if t["basis"] == "effective" else "lens"
                val = rnd(sum(pk.get((pid, kd, ym), 0) for ym in wins[t["id"]]))
            if val is None:
                continue
            ge = (t.get("cmp") == "ge")
            if not (val >= t["limit_value"] if ge else val > t["limit_value"]):
                continue
            proj = pt == "exam" and mult > 1
            label = t["name"] + ("（線量超過見込み）" if proj else ("（%s）" % t["window_label"] if pt != "exam" else ""))
            flags.append({"name": t["name"], "label": label, "action": t["action"], "basis": t["basis"], "value": val, "limit": t["limit_value"]})
            if t["action"] == "blood":
                blood = True
                bs = (base_eff if t["basis"] == "effective" else base_lens) if base_ms else 0
                extra = ""
                if proj:
                    extra = "（%s%dか月の線量 %s mSv の%g倍）" % (("前年の%dか月分 %s mSv ＋ " % (len(base_ms), bs)) if base_ms else "", len(ms), rnd((val - bs) / mult), mult)
                reasons.append("%s: %s mSv%s" % (label, val, extra))
        rows.append({
            "person_id": pid, "name": p["name"], "dept": p["dept"] or "", "device": p["device"] or "",
            "questionnaire": bool(p["q"]), "blank_if_none": bool(p["bn"]), "effective": eff, "lens": lens, "prev": prev,
            "effective_proj": eff_j, "lens_proj": lens_j, "mult": mult, "base_eff": base_eff, "base_lens": base_lens,
            "blood": blood, "blood_threshold": any(f["action"] == "blood" for f in flags),
            "warn": any(f["action"] == "warn" for f in flags), "flags": flags, "reasons": reasons,
            "entries": cnt.get(pid, 0), "note": p["note"] or "",
        })
    summary = {
        "total": len(rows),
        "questionnaire": sum(1 for r in rows if r["questionnaire"]),
        "record_only": sum(1 for r in rows if not r["questionnaire"]),
        "blood": sum(1 for r in rows if r["blood"]),
        "blood_threshold": sum(1 for r in rows if r["blood_threshold"]),
        "warn": sum(1 for r in rows if r["warn"]),
    }
    return {"exam": dict(exam), "year": year, "months": ms, "prev_months": prev_ms, "base_months": base_ms, "mult": mult, "projected": mult > 1,
            "thresholds": ths, "rows": rows, "summary": summary}


def judge_csv(exam_id, year):
    j = judge(exam_id, year)
    out = io.StringIO()
    w = csv.writer(out)
    e = j["exam"]
    w.writerow(["%d年 %s 問診票対象者リスト" % (year, e["name"]), "対象期間 %s 〜 %s" % (j["months"][0], j["months"][-1])])
    head = ["No.", "氏名", "所属", "線量計", "問診票", "実効線量合計(mSv)", "水晶体合計(mSv)"]
    if j["projected"]:
        head += ["実効線量 見込み(%g倍)(mSv)" % j["mult"]]
    if e["show_prev"]:
        head.append("前年度実効線量(mSv)")
    head += ["血液検査", "備考(理由)"]
    w.writerow(head)
    for i, r in enumerate(j["rows"], 1):
        row = [i, r["name"], r["dept"], r["device"], "要" if r["questionnaire"] else "不要",
               r["effective"], "" if r["lens"] is None else r["lens"]]
        if j["projected"]:
            row.append(r["effective_proj"])
        if e["show_prev"]:
            row.append(r["prev"])
        row += ["要" if r["blood"] else "", " / ".join(r["reasons"] + [f.get("label", f["name"]) for f in r["flags"] if f["action"] == "warn"])]
        w.writerow(row)
    return out.getvalue()


def doses_csv(frm, to):
    con = db()
    ms = months_list(frm, 1)
    while ms[-1] < to:
        ms.append(ym_add(ms[-1], 1))
    meas = con.execute("SELECT * FROM measures ORDER BY sort_no,id").fetchall()
    persons = con.execute("SELECT p.*, d.name AS dept, v.name AS device, v.blank_if_none AS bn FROM persons p "
                          "LEFT JOIN departments d ON d.id=p.dept_id LEFT JOIN devices v ON v.id=p.device_id "
                          "ORDER BY p.sort_no,p.id").fetchall()
    pm = {}
    for r in con.execute("SELECT * FROM person_measures"):
        pm.setdefault(r["person_id"], set()).add(r["measure_id"])
    data = {(r["person_id"], r["measure_id"], r["ym"]): r for r in
            con.execute("SELECT * FROM doses WHERE ym>=? AND ym<=?", (frm, to))}
    con.close()
    out = io.StringIO()
    w = csv.writer(out)
    w.writerow(["氏名", "所属", "線量計", "項目"] + ms + ["合計(mSv)"])
    for p in persons:
        for m in meas:
            if m["id"] not in pm.get(p["id"], ()):
                continue
            row, tot, n = [], 0, 0
            for ym in ms:
                r = data.get((p["id"], m["id"], ym))
                if r is None:
                    row.append("")
                elif r["mark"]:
                    row.append("検出されず")
                else:
                    row.append(r["value"])
                    tot += r["value"] or 0
                if r is not None:
                    n += 1
            w.writerow([p["name"], p["dept"], p["device"], m["code"]] + row + ["" if (p["bn"] and not n) else rnd(tot)])
    return out.getvalue()


# ---------- 記入用紙 (Word / 外部ライブラリ不要の最小docx) ----------
SETTING_DEFAULTS = {
    "form_title": "放射線業務従事者健康診断 問診票 入力のお願い",
    "form_body": "電離放射線障害防止規則の半年ごとの健康診断に使用しますので、下記の方は、パソコンの「問診票記入ソフト」から問診票の入力をお願いします。（紙への記入は不要です）",
    "form_notice": "この問診票は、医療監視に使用しますので、必ず入力・提出をお願いします。",
    "form_deliver": "「問診票記入ソフト」で入力",
    "form_deliver2": "してください。",
    "form_sender": "放射線科　齋藤",
    "form_suffix": "さん",
    "form_cover_title": "放射線業務従事者健康診断問診票",
    "form_font": "ＭＳ Ｐゴシック",
    "doctor_name": "",
    "doctor_alt": "",
    "doctor_list": "",
    "color_red": "#c62828",
    "color_amber": "#a85d00",
    "lan_enabled": "0",
    "share_dir": "",
    "entry_exam": "",
    "form_def": "",
    "print_layout": "",
    "usage_guide": "",
}


def get_settings():
    con = db()
    s = dict(SETTING_DEFAULTS)
    for r in con.execute("SELECT key,value FROM settings"):
        if not r["key"].startswith("auth_"):          # パスワード(ハッシュ)は画面側に出さない
            s[r["key"]] = r["value"]
    con.close()
    return s


def save_settings(d):
    con = db()
    changed = []
    for k, v in d.items():
        if k in SETTING_DEFAULTS and k not in ("form_def", "print_layout", "usage_guide"):
            con.execute("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)", (k, str(v)))
            changed.append(k)
    con.commit()
    con.close()
    if changed:
        oplog("設定を変更", "", "項目: " + "、".join(changed))


def _x(s):
    return str(s).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


class Docx:
    def __init__(self, font):
        self.font = font
        self.body = []

    def run(self, text, size=14, bold=False, ul=False):
        rpr = '<w:rFonts w:ascii="{0}" w:hAnsi="{0}" w:eastAsia="{0}"/>'.format(_x(self.font))
        rpr += "<w:b/>" if bold else ""
        rpr += '<w:sz w:val="%d"/><w:szCs w:val="%d"/>' % (size * 2, size * 2)
        rpr += '<w:u w:val="single"/>' if ul else ""
        parts = str(text).split("\t")
        inner = "<w:tab/>".join('<w:t xml:space="preserve">%s</w:t>' % _x(p) for p in parts)
        return "<w:r><w:rPr>%s</w:rPr>%s</w:r>" % (rpr, inner)

    def para(self, runs=(), align=None, after=0, page_break=False, tab=None):
        ppr = ""
        if page_break:
            ppr += "<w:pageBreakBefore/>"
        if tab:
            ppr += '<w:tabs><w:tab w:val="left" w:pos="%d"/></w:tabs>' % tab
        ppr += '<w:spacing w:after="%d"/>' % (after * 20)
        if align:
            ppr += '<w:jc w:val="%s"/>' % align
        self.body.append("<w:p><w:pPr>%s</w:pPr>%s</w:p>" % (ppr, "".join(runs)))

    def blank(self, n=1, size=14, page_break=False):
        for i in range(n):
            self.para([self.run("", size)], page_break=page_break and i == 0)

    def save(self):
        ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
        sect = ('<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
                '<w:pgMar w:top="1985" w:right="1701" w:bottom="1985" w:left="1701" w:header="851" w:footer="992" w:gutter="0"/></w:sectPr>')
        doc = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document %s><w:body>%s%s</w:body></w:document>' % (ns, "".join(self.body), sect)
        styles = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles %s><w:docDefaults><w:rPrDefault><w:rPr>'
                  '<w:rFonts w:ascii="%s" w:hAnsi="%s" w:eastAsia="%s"/><w:sz w:val="28"/></w:rPr></w:rPrDefault>'
                  '<w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault>'
                  '</w:docDefaults></w:styles>') % (ns, _x(self.font), _x(self.font), _x(self.font))
        ct = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
              '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
              '<Default Extension="xml" ContentType="application/xml"/>'
              '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
              '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>')
        rels = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        drels = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                 '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>')
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("[Content_Types].xml", ct)
            z.writestr("_rels/.rels", rels)
            z.writestr("word/document.xml", doc)
            z.writestr("word/styles.xml", styles)
            z.writestr("word/_rels/document.xml.rels", drels)
        return buf.getvalue()


def forms_docx(d):
    """記入のお願い用紙 (部署ごとに1枚) を作成して docx のバイト列を返す"""
    s = get_settings()
    con = db()
    exam = con.execute("SELECT * FROM exams WHERE id=?", (d["exam_id"],)).fetchone()
    year = int(d["year"])
    ms = exam_period(exam, year)
    y0, m0 = int(ms[0][:4]), int(ms[0][5:7])
    y1, m1 = int(ms[-1][:4]), int(ms[-1][5:7])
    period = "%d/%d/1………%d/%d/%d" % (y0, m0, y1, m1, calendar.monthrange(y1, m1)[1])
    dl = d.get("deadline") or ""
    if dl:
        dt = date(int(dl[:4]), int(dl[5:7]), int(dl[8:10]))
        dl_text = "%d/%d（%s）" % (dt.month, dt.day, "月火水木金土日"[dt.weekday()])
    else:
        dl_text = "　／　（　）"
    doc = Docx(s["form_font"])
    first = True
    if d.get("cover"):
        doc.para([doc.run(s["form_cover_title"], 28, True)])
        doc.blank(14)
        doc.para([doc.run("令和%d年度　%s" % (year - 2018, exam["name"]), 28, True)], align="center")
        first = False
    suffix = s["form_suffix"]
    for g in d["groups"]:
        ids = g["person_ids"]
        if not ids:
            continue
        names = []
        for pid in ids:
            r = con.execute("SELECT name FROM persons WHERE id=?", (pid,)).fetchone()
            if r:
                names.append(r["name"].replace(" ", "　") + suffix)
        pb = not first
        first = False
        doc.para([doc.run(s["form_title"], 20, True)], page_break=pb)
        doc.blank()
        doc.para([doc.run(s["form_body"], 14)])
        if d.get("notice") and s["form_notice"]:
            doc.para([doc.run(s["form_notice"], 14)])
        doc.blank()
        doc.para([doc.run(dl_text, 72 if len(dl_text) <= 7 else 54, True, True), doc.run("までに", 22)])
        doc.para([doc.run(s["form_deliver"], 22), doc.run(s["form_deliver2"], 14)])
        doc.blank()
        doc.para([doc.run(s["form_sender"], 14)], align="right")
        doc.blank(2)
        doc.para([doc.run("%s　%d名" % (g["name"], len(names)), 14)])
        for i in range(0, len(names), 2):
            doc.para([doc.run("\t".join(names[i:i + 2]), 14)], tab=4200)
        doc.blank()
        doc.para([doc.run("対象使用期間　　" + period, 14)])
    con.close()
    return doc.save()


def backup(tag="manual"):
    os.makedirs(BACKUP_DIR, exist_ok=True)
    dst = os.path.join(BACKUP_DIR, "dosimetry_%s_%s.db" % (datetime.now().strftime("%Y%m%d_%H%M%S"), tag))
    src = db()
    dstc = sqlite3.connect(dst)
    src.backup(dstc)
    dstc.close()
    src.close()
    # 古い自動バックアップだけを整理する(手動・戻す前・取込前・パッチ前は消さない)
    files = sorted(f for f in os.listdir(BACKUP_DIR) if f.endswith(".db") and f.endswith(("_start.db", "_auto.db")))
    for f in files[:-30]:
        try:
            os.remove(os.path.join(BACKUP_DIR, f))
        except OSError:
            pass
    return dst


def list_backups():
    os.makedirs(BACKUP_DIR, exist_ok=True)
    out = []
    for f in sorted((f for f in os.listdir(BACKUP_DIR) if f.endswith(".db")), reverse=True):
        st = os.stat(os.path.join(BACKUP_DIR, f))
        out.append({"name": f, "size": st.st_size, "mtime": datetime.fromtimestamp(st.st_mtime).strftime("%Y-%m-%d %H:%M:%S")})
    return out


def restore_backup(raw=None, name=None):
    """保存したバックアップ(.db)でデータを戻す。raw=ファイルの中身(ソフトを消した後でも、残したファイルを指定できる)、
    name=backups フォルダ内のファイル名。戻す前に今のデータを before-restore として保存する。"""
    os.makedirs(BACKUP_DIR, exist_ok=True)
    tmp = os.path.join(BACKUP_DIR, "_restore_check.tmp")
    try:
        if raw is None:
            if not name or name != os.path.basename(name) or not name.endswith(".db"):
                raise ValueError("バックアップファイルの指定が正しくありません")
            p = os.path.join(BACKUP_DIR, name)
            if not os.path.isfile(p):
                raise ValueError("バックアップファイルが見つかりません")
            shutil.copyfile(p, tmp)
        else:
            with open(tmp, "wb") as f:
                f.write(raw)
        with open(tmp, "rb") as f:
            if f.read(16) != b"SQLite format 3\x00":
                raise ValueError("バックアップファイル(dosimetry_日時_タグ.db)ではありません")
        chk = sqlite3.connect(tmp)
        try:
            if chk.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise ValueError("バックアップファイルが壊れています")
            tabs = {r[0] for r in chk.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            miss = [t for t in ("persons", "doses", "measures", "settings") if t not in tabs]
            if miss:
                raise ValueError("線量管理システムのバックアップではありません(%s がありません)" % "、".join(miss))
            n_persons = chk.execute("SELECT COUNT(*) FROM persons").fetchone()[0]
            n_doses = chk.execute("SELECT COUNT(*) FROM doses").fetchone()[0]
        finally:
            chk.close()
        with _lock:
            saved = backup("before-restore") if os.path.exists(DB_PATH) else ""
            srcc = sqlite3.connect(tmp)
            dstc = sqlite3.connect(DB_PATH, timeout=10)
            try:
                srcc.backup(dstc)       # 稼働中でも安全に丸ごと置き換える
            finally:
                dstc.close()
                srcc.close()
            init_db()                   # 古い版のバックアップは、足りない列を補う
        return {"ok": True, "persons": n_persons, "doses": n_doses, "before": saved}
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass


# ---------- Excel取り込み (追加のみ・重複なし / 外部ライブラリ不要) ----------
def read_xlsx(data):
    """xlsx(zip+XML) を読み {シート名: {(行,列): 値}} を返す。列・行は1始まり"""
    import re
    import xml.etree.ElementTree as ET
    ns = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
          "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships"}
    z = zipfile.ZipFile(io.BytesIO(data))
    shared = []
    if "xl/sharedStrings.xml" in z.namelist():
        for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall("m:si", ns):
            parts = []                      # ふりがな(rPh)は除き、本文(t / r>t)だけを使う
            for ch in si:
                if ch.tag.endswith("}t"):
                    parts.append(ch.text or "")
                elif ch.tag.endswith("}r"):
                    parts.extend(t.text or "" for t in ch if t.tag.endswith("}t"))
            shared.append("".join(parts))
    wb = ET.fromstring(z.read("xl/workbook.xml"))
    rels = {r.get("Id"): r.get("Target") for r in ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))}
    out = {}
    for sh in wb.find("m:sheets", ns):
        target = rels[sh.get("{%s}id" % ns["r"])].lstrip("/")
        path = target if target.startswith("xl/") else "xl/" + target
        cells = {}
        for c in ET.fromstring(z.read(path)).iter("{%s}c" % ns["m"]):
            ref = re.match(r"([A-Z]+)(\d+)", c.get("r"))
            col = 0
            for ch in ref.group(1):
                col = col * 26 + ord(ch) - 64
            row = int(ref.group(2))
            t = c.get("t")
            v = c.find("m:v", ns)
            if t == "s" and v is not None:
                val = shared[int(v.text)]
            elif t == "inlineStr":
                val = "".join(x.text or "" for x in c.iter("{%s}t" % ns["m"]))   # (inlineStrにふりがなは通常なし)
            elif t in ("str", "e", "b"):
                val = v.text if v is not None else None
            elif v is not None and v.text not in (None, ""):
                val = float(v.text)
            else:
                val = None
            if val is not None and val != "":
                cells[(row, col)] = val
        out[sh.get("name")] = cells
    return out


_KANJI_VARIANTS = str.maketrans({
    "齋": "斎", "斉": "斎", "齊": "斎", "邊": "辺", "邉": "辺", "髙": "高", "﨑": "崎", "嵜": "崎", "寶": "宝", "澤": "沢",
    "濱": "浜", "國": "国", "嶋": "島", "嶌": "島", "櫻": "桜", "廣": "広", "德": "徳", "惠": "恵", "眞": "真", "龍": "竜",
    "瀧": "滝", "淵": "渕", "藏": "蔵", "冨": "富", "榮": "栄", "兒": "児", "圓": "円", "與": "与", "關": "関", "澁": "渋",
    "增": "増", "賴": "頼", "曾": "曽", "禮": "礼", "聰": "聡", "靑": "青", "𠮷": "吉", "舘": "館", "館": "館", "橋": "橋",
})


def _plain(s):
    return str(s or "").replace("\u3000", "").replace(" ", "").strip()


def _nname(s):
    """同じ人かどうかを判定するための名前。スペース(全角/半角)・斉/齋/斎、辺/邊/邉、高/髙 などの表記ゆれを同一視する"""
    import unicodedata
    return unicodedata.normalize("NFKC", _plain(s)).translate(_KANJI_VARIANTS)


def find_duplicate_persons():
    """同じ名前(表記ゆれ含む)の職員グループを返す"""
    con = db()
    rows = con.execute("SELECT p.*, d.name AS dept, v.name AS device, "
                       "(SELECT COUNT(*) FROM doses x WHERE x.person_id=p.id) AS n "
                       "FROM persons p LEFT JOIN departments d ON d.id=p.dept_id LEFT JOIN devices v ON v.id=p.device_id "
                       "ORDER BY p.id").fetchall()
    con.close()
    groups = {}
    for r in rows:
        groups.setdefault(_nname(r["name"]), []).append(r)
    out = []
    for k, mem in groups.items():
        if len(mem) > 1:
            keep = sorted(mem, key=lambda r: (-r["active"], -r["n"], r["id"]))[0]["id"]   # 使用中の人を優先して残す
            out.append({"key": k, "keep": keep, "members": [
                {"id": r["id"], "name": r["name"], "active": r["active"], "doses": r["n"],
                 "dept": r["dept"] or "", "device": r["device"] or ""} for r in mem]})
    return out


def merge_persons(keep, remove_ids):
    """重複した職員を1人にまとめる。線量データは残す人へ集約(同じ月に値がある場合は残す人の値を優先)"""
    remove_ids = [int(i) for i in remove_ids if int(i) != int(keep)]
    if not remove_ids:
        return {"merged": 0}
    backup("before-merge")
    con = db()
    moved = 0
    kp = con.execute("SELECT * FROM persons WHERE id=?", (keep,)).fetchone()
    if kp is None:
        con.close()
        raise ValueError("残す職員が見つかりません")
    for rid in remove_ids:
        rp = con.execute("SELECT * FROM persons WHERE id=?", (rid,)).fetchone()
        if rp is None:
            continue
        for d in con.execute("SELECT * FROM doses WHERE person_id=?", (rid,)).fetchall():
            ex = con.execute("SELECT 1 FROM doses WHERE person_id=? AND measure_id=? AND ym=?", (keep, d["measure_id"], d["ym"])).fetchone()
            if ex is None:
                con.execute("UPDATE doses SET person_id=? WHERE person_id=? AND measure_id=? AND ym=?", (keep, rid, d["measure_id"], d["ym"]))
                moved += 1
        for m in con.execute("SELECT measure_id FROM person_measures WHERE person_id=?", (rid,)).fetchall():
            con.execute("INSERT OR IGNORE INTO person_measures VALUES(?,?)", (keep, m["measure_id"]))
        if rp["active"] and not kp["active"]:
            con.execute("UPDATE persons SET active=1 WHERE id=?", (keep,))
        if kp["dept_id"] is None and rp["dept_id"] is not None:
            con.execute("UPDATE persons SET dept_id=? WHERE id=?", (rp["dept_id"], keep))
        for qr in con.execute("SELECT id, exam_id, year FROM questionnaires WHERE person_id=?", (rid,)).fetchall():
            ex = con.execute("SELECT 1 FROM questionnaires WHERE person_id=? AND exam_id=? AND year=?", (keep, qr["exam_id"], qr["year"])).fetchone()
            if ex is None:
                con.execute("UPDATE questionnaires SET person_id=? WHERE id=?", (keep, qr["id"]))
        con.execute("DELETE FROM persons WHERE id=?", (rid,))      # 残りのデータ(重複分)は一緒に削除される
    con.commit()
    con.close()
    return {"merged": len(remove_ids), "moved": moved}


def parse_dose_sheet(cells):
    """月×人の線量表 (氏名/所属/4月〜 の見出し + 1人2〜3行) を読み取る。
    戻り値: (people=[{name,dept,rows:[{code,values:{ym:(value,mark)}}]}], device_hint)"""
    import re
    maxr = max((r for r, c in cells), default=0)
    hdr = None
    for r in range(1, min(maxr, 15) + 1):
        if any(isinstance(v, str) and v.replace(" ", "").replace("　", "") == "氏名" for (rr, c), v in cells.items() if rr == r):
            hdr = r
            break
    if hdr is None:
        return None, ""
    name_col = [c for (r, c), v in cells.items() if r == hdr and _nname(v) == "氏名"][0]
    dept_col = name_col + 1
    no_col = name_col - 1
    cols = []                      # (列, 月)
    for (r, c), v in sorted(cells.items(), key=lambda x: x[0][1]):
        if r == hdr and isinstance(v, str):
            m = re.match(r"^\s*(\d{1,2})\s*月\s*$", v)
            if m:
                cols.append((c, int(m.group(1))))
    # 年: 見出しの上の行にある最初の年を起点に、月が戻る(12→1)たびに +1
    year0 = None
    for r in range(max(1, hdr - 3), hdr):
        for (rr, c), v in sorted(cells.items(), key=lambda x: x[0][1]):
            if rr == r and isinstance(v, float) and 2000 <= v <= 2100 and (year0 is None or c < year0[1]):
                year0 = (int(v), c)
    if not cols or year0 is None:
        return None, ""
    colym, y, prev = {}, year0[0], None
    for c, mo in cols:
        if prev is not None and mo < prev:
            y += 1
        colym[c] = "%04d-%02d" % (y, mo)
        prev = mo
    device_hint = " ".join(str(v) for (r, c), v in cells.items() if r < hdr and isinstance(v, str))
    people, cur, nxt = [], None, None
    for r in range(hdr + 1, maxr + 1):
        no = cells.get((r, no_col))
        nm = cells.get((r, name_col))
        if isinstance(no, float) and isinstance(nm, str):            # 新しい人の1行目 (内)
            cur = {"name": str(nm).replace("\u3000", " ").strip(), "dept": str(cells.get((r, dept_col), "")).strip(), "rows": []}
            people.append(cur)
        elif cur is not None and r == nxt and not isinstance(no, float) and (
                (len(cur["rows"]) == 1 and nm is None) or (len(cur["rows"]) == 2 and nm is not None and "眼" in str(nm))):
            pass                                                      # 続きの行 (外 / 眼)
        else:
            continue
        vals = {}
        for c, ym in colym.items():
            v = cells.get((r, c))
            if isinstance(v, float):
                vals[ym] = (v, None)
            elif isinstance(v, str) and "検出" in v:
                vals[ym] = (0.0, "ND")
        cur["rows"].append({"code": ["内", "外", "眼"][len(cur["rows"])], "values": vals})
        nxt = r + 1
    return people, device_hint


def _month_candidates(v):
    """ヘッダの『年.月』(例 2018.9 / 2019.1 / 2019.12) -> (年, [月の候補])。2019.1 は 1月か10月か区別できないので両方返す"""
    y = int(v)
    mm = round((v - y) * 100)
    if mm == 10:
        return y, [1, 10]
    if mm in (11, 12) or 1 <= mm <= 9:
        return y, [mm]
    if mm % 10 == 0 and 20 <= mm <= 90:
        return y, [mm // 10]
    return y, []


def parse_dose_sheet_b(cells):
    """形式B: 1行目が見出し(2018.9 / 10 / 11 / 12 / 2019.1 ...)、A列が氏名、1人につき1〜3行(内/外/眼)。
    例: ガラスバッチ線量2018.9～.xlsx"""
    heads = sorted((c, v) for (r, c), v in cells.items() if r == 1 and isinstance(v, float))
    if not heads or not any(v >= 1000 for _, v in heads):
        return None, ""
    colym, year, prev = {}, None, None
    for idx, (c, v) in enumerate(heads):
        if v >= 1000:
            y, cand = _month_candidates(v)
            if not cand:
                continue
            if prev is not None and (prev % 12) + 1 in cand:
                mo = (prev % 12) + 1
            elif prev is None and len(cand) > 1 and idx + 1 < len(heads):
                nv = heads[idx + 1][1]
                nxt = _month_candidates(nv)[1] if nv >= 1000 else [int(nv)]
                mo = next((m for m in cand if (m % 12) + 1 in nxt), cand[0])
            else:
                mo = cand[0]
            year = y
        else:
            mo = int(v)
            if year is None or not 1 <= mo <= 12:
                continue
            if prev is not None and mo < prev:
                year += 1
        colym[c] = "%04d-%02d" % (year, mo)
        prev = mo
    if not colym:
        return None, ""
    people, cur = [], None
    maxr = max((r for r, c in cells), default=0)
    for r in range(2, maxr + 1):
        nm = cells.get((r, 1))
        if isinstance(nm, str) and nm.strip():
            cur = {"name": nm.replace("　", " ").strip(), "dept": "", "rows": [], "_last": r}
            people.append(cur)
        elif cur is not None and r == cur["_last"] + 1 and len(cur["rows"]) < 3:
            cur["_last"] = r
        else:
            continue
        vals = {}
        for c, ym in colym.items():
            v = cells.get((r, c))
            if isinstance(v, float):
                vals[ym] = (v, None)
            elif isinstance(v, str) and "検出" in v:
                vals[ym] = (0.0, "ND")
        cur["rows"].append({"code": ["内", "外", "眼"][len(cur["rows"])], "values": vals})
    for p in people:
        p.pop("_last", None)
    return people, "ガラスバッジ"


def parse_any(cells):
    people, hint = parse_dose_sheet(cells)
    if people is None:
        people, hint = parse_dose_sheet_b(cells)
    return people, hint


def import_plan(data, add_persons=0, apply=False):
    """線量ExcelをDBへ『追加のみ』で取り込む (rawデータ形式 / ガラスバッチ線量2018.9～形式 の両対応)。
    既存の値は上書きしない / 同じ値は重複させない / 値が違うものは既存を優先して報告。
    add_persons: 0=名簿にいない人は取り込まない / 1=職員として追加(使用中) / 2=過去の人として追加(使用しない)"""
    add_persons = int(add_persons or 0)
    book = read_xlsx(data)
    con = db()
    meas = {r["code"]: r["id"] for r in con.execute("SELECT * FROM measures")}
    persons, pname = {}, {}
    for r in con.execute("SELECT * FROM persons ORDER BY active DESC, id"):
        persons.setdefault(_nname(r["name"]), r["id"])
        pname[r["id"]] = r["name"]
    have = {(r["person_id"], r["measure_id"], r["ym"]): r["value"] for r in con.execute("SELECT * FROM doses")}
    report = {"sheets": [], "added": 0, "same": 0, "conflicts": [], "unknown": [], "new_persons": 0, "applied": apply,
              "dup_in_file": 0, "file_diff": 0, "variants": []}
    adds, new_people, new_by_name, seen = [], [], {}, {}
    for sname, cells in book.items():
        people, hint = parse_any(cells)
        if people is None:
            report["sheets"].append({"name": sname, "ok": False, "people": 0})
            continue
        yms = sorted({ym for p in people for r in p["rows"] for ym in r["values"]})
        report["sheets"].append({"name": sname, "ok": True, "people": len(people),
                                 "range": (yms[0] + "〜" + yms[-1]) if yms else ""})
        for p in people:
            nn = _nname(p["name"])
            pid = persons.get(nn)
            if pid is not None and _plain(pname[pid]) != _plain(p["name"]):      # 表記ゆれ(斉藤/齋藤など)を同一人物として扱った
                v = {"file": p["name"], "db": pname[pid]}
                if v not in report["variants"]:
                    report["variants"].append(v)
            if pid is None:
                if not any(r["values"] for r in p["rows"]):
                    continue                              # 値のない未登録者は対象外
                if add_persons:
                    if nn not in new_by_name:
                        new_people.append({"name": p["name"], "dept": p["dept"], "hint": hint, "codes": set()})
                        new_by_name[nn] = -len(new_people)   # 仮ID(取り込み時に採番)。同じ人は1人にまとめる
                    pid = new_by_name[nn]
                    new_people[-pid - 1]["codes"].update(r["code"] for r in p["rows"] if r["values"])
                else:
                    if p["name"] not in report["unknown"]:
                        report["unknown"].append(p["name"])
                    continue
            for row in p["rows"]:
                mid = meas.get(row["code"])
                if mid is None:
                    continue
                for ym, (val, mark) in row["values"].items():
                    key = (pid, mid, ym)
                    if key in seen:                       # ファイル内で重複(期間が重なるシート)
                        if abs(seen[key] - val) < 1e-9:
                            report["dup_in_file"] += 1
                        else:
                            report["file_diff"] += 1
                        continue
                    seen[key] = val
                    if key in have:
                        if abs((have[key] or 0) - val) < 1e-9:
                            report["same"] += 1
                        else:
                            report["conflicts"].append({"name": p["name"], "code": row["code"], "ym": ym, "db": have[key], "file": val})
                    else:
                        adds.append((pid, mid, ym, val, mark))
                        report["added"] += 1
    report["new_persons"] = len(new_people)
    if apply:
        backup("before-import")
        newid = {}
        for i, np_ in enumerate(new_people, 1):
            did = None
            if np_["dept"]:
                d = con.execute("SELECT id FROM departments WHERE name=?", (np_["dept"],)).fetchone()
                did = d["id"] if d else con.execute("INSERT INTO departments(name,sort_no) VALUES(?,?)", (np_["dept"], 99)).lastrowid
            dev = con.execute("SELECT id FROM devices WHERE name LIKE ?", ("%ポケット%" if "ポケット" in np_["hint"] else "%ガラス%",)).fetchone()
            sn = con.execute("SELECT COALESCE(MAX(sort_no),0)+1 FROM persons").fetchone()[0]
            pid = con.execute("INSERT INTO persons(name,dept_id,device_id,note,sort_no,active) VALUES(?,?,?,?,?,?)",
                              (np_["name"], did, dev["id"] if dev else None, "過去データ取込" if add_persons == 2 else "",
                               sn, 0 if add_persons == 2 else 1)).lastrowid
            newid[-i] = pid
            for code in np_["codes"]:
                if code in meas:
                    con.execute("INSERT OR IGNORE INTO person_measures VALUES(?,?)", (pid, meas[code]))
        for (pid, mid, ym, val, mark) in adds:
            pid = newid.get(pid, pid)
            con.execute("INSERT OR IGNORE INTO person_measures VALUES(?,?)", (pid, mid))
            con.execute("INSERT OR IGNORE INTO doses(person_id,measure_id,ym,value,mark) VALUES(?,?,?,?,?)", (pid, mid, ym, val, mark))
        con.commit()
    con.close()
    return report


# ---------- 問診票 (記入ソフト連携 / 医師確認) ----------
SYMPTOM_GROUPS = ["sym_general", "sym_blood", "sym_eye", "sym_skin"]


def _now():
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _jload(s, default):
    try:
        v = json.loads(s) if s else default
        return v if isinstance(v, type(default)) else default
    except Exception:
        return default


def _judge_row(exam_id, year, person_id):
    j = judge(exam_id, year)
    row = next((r for r in j["rows"] if r["person_id"] == person_id), None)
    return j, row


def entry_init():
    """記入ソフトの初期情報 (健診区分・年)"""
    con = db()
    exams = [dict(r) for r in con.execute("SELECT * FROM exams WHERE active=1 ORDER BY sort_no,id")]
    con.close()
    today = date.today()
    return {"exams": exams, "today": today.isoformat(), "year": today.year, "version": VERSION,
            "conference": CONFERENCE, "override": get_settings().get("entry_exam", "") or "", "form": get_form_def(), "guide": get_guide()}


def entry_roster(exam_id, year):
    """問診票の対象者(健診対象で問診票ありの人)を部署ごとにまとめて返す。管理ソフトの名簿と常に連動"""
    j = judge(exam_id, year)
    con = db()
    sub = {r["person_id"]: r["submitted_at"] for r in con.execute(
        "SELECT person_id, submitted_at FROM questionnaires WHERE exam_id=? AND year=? AND submitted_at IS NOT NULL",
        (exam_id, year))}
    dsort = {r["name"]: r["sort_no"] for r in con.execute("SELECT name, sort_no FROM departments")}
    con.close()
    deps = {}
    for r in j["rows"]:
        if not r["questionnaire"]:
            continue
        deps.setdefault(r["dept"] or "(所属なし)", []).append(
            {"id": r["person_id"], "name": r["name"], "submitted": r["person_id"] in sub,
             "submitted_at": sub.get(r["person_id"])})
    out = [{"name": k, "persons": v} for k, v in sorted(deps.items(), key=lambda kv: (dsort.get(kv[0], 999), kv[0]))]
    return {"exam": j["exam"], "year": year, "from": j["months"][0], "to": j["months"][-1], "departments": out}


def entry_person(exam_id, year, person_id, _j=None):
    j = _j or judge(exam_id, year)
    row = next((r for r in j["rows"] if r["person_id"] == person_id), None)
    if row is None or not row["questionnaire"]:
        raise ValueError("この人は問診票の対象者ではありません(管理ソフトの対象者名簿をご確認ください)")
    con = db()
    p = con.execute("SELECT p.*, d.name AS dept, v.name AS device FROM persons p "
                    "LEFT JOIN departments d ON d.id=p.dept_id LEFT JOIN devices v ON v.id=p.device_id WHERE p.id=?",
                    (person_id,)).fetchone()
    exam = j["exam"]
    ms = j["months"]
    mx = con.execute("SELECT MAX(value) FROM doses WHERE person_id=? AND ym>=? AND ym<=?",
                     (person_id, ms[0], ms[-1])).fetchone()[0] or 0
    q = con.execute("SELECT * FROM questionnaires WHERE exam_id=? AND year=? AND person_id=?",
                    (exam_id, year, person_id)).fetchone()
    last = con.execute("SELECT answers FROM questionnaires WHERE person_id=? AND submitted_at IS NOT NULL "
                       "AND NOT (exam_id=? AND year=?) ORDER BY submitted_at DESC LIMIT 1",
                       (person_id, exam_id, year)).fetchone()
    con.close()
    eff, lens = row["effective_proj"], row["lens_proj"] or 0      # 判定に使う値(見込み判定のときは期間の線量を○倍)
    suggest = {
        "work_from": ms[0], "work_to": ms[-1],
        "exposure_history": "あり" if mx >= 0.1 else "なし",
        "dose_eff": "gt" if eff > 5 else "le", "dose_lens": "gt" if lens > 150 else "le",
        "dose_skin": "le", "dose_abd": "le",
    }
    return {
        "person": {"id": p["id"], "name": p["name"], "kana": p["kana"] or "", "gender": p["gender"] or "",
                   "job": p["job"] or "", "dept": p["dept"] or "", "device": p["device"] or ""},
        "exam": exam, "year": year, "from": ms[0], "to": ms[-1],
        "doses": {"effective": row["effective"], "lens": row["lens"], "prev": row["prev"], "max_month": mx,
                  "mult": row["mult"], "base_eff": row["base_eff"], "effective_proj": row["effective_proj"], "lens_proj": row["lens_proj"]},
        "suggest": suggest,
        "answers": _jload(q["answers"], {}) if q and q["submitted_at"] else None,
        "submitted_at": q["submitted_at"] if q else None,
        "confirmed": bool(q["confirmed"]) if q else False,
        "last": _jload(last["answers"], {}) if last else None,
    }


def entry_submit(d):
    exam_id, year, pid = int(d["exam_id"]), int(d["year"]), int(d["person_id"])
    j, row = _judge_row(exam_id, year, pid)
    if row is None or not row["questionnaire"]:
        raise ValueError("この人は問診票の対象者ではありません")
    answers = dict(d.get("answers") or {})
    prof = d.get("profile") or {}
    answers["work_from"], answers["work_to"] = j["months"][0], j["months"][-1]      # 作業期間は健診の対象期間(自動)
    for k in ("exposure_history", "dose_eff", "dose_lens", "dose_skin", "dose_abd"):   # 被ばく歴・線量は管理者(医師)が記入
        answers.pop(k, None)
    con = db()
    cur = con.execute("SELECT * FROM questionnaires WHERE exam_id=? AND year=? AND person_id=?", (exam_id, year, pid)).fetchone()
    form_snapshot = json.dumps(get_form_def(), ensure_ascii=False)       # 提出した時点の項目を残す(後で項目を変えても印刷は当時のまま)
    now = str(d.get("at") or _now())
    audit = _jload(cur["audit"], []) if cur else []
    new_json = json.dumps(answers, ensure_ascii=False, sort_keys=True)
    old_json = json.dumps(_jload(cur["answers"], {}), ensure_ascii=False, sort_keys=True) if cur else ""
    confirmed = cur["confirmed"] if cur else 0
    ev = "記入(新規提出)" if not (cur and cur["submitted_at"]) else "記入(修正して再提出)"
    if cur and cur["submitted_at"] and new_json != old_json and confirmed:
        confirmed = 0                                    # 内容が変わったので医師確認を解除して再確認を求める
        ev += "・内容変更のため医師確認を解除"
    audit.append({"t": now, "ev": ev, "by": str(d.get("by") or "記入ソフト")})
    if cur:
        con.execute("UPDATE questionnaires SET answers=?, submitted_at=?, updated_at=?, confirmed=?, confirmed_at=?, audit=?, form=? WHERE id=?",
                    (json.dumps(answers, ensure_ascii=False), cur["submitted_at"] or now, now, confirmed,
                     cur["confirmed_at"] if confirmed else None, json.dumps(audit, ensure_ascii=False), form_snapshot, cur["id"]))
    else:
        con.execute("INSERT INTO questionnaires(exam_id,year,person_id,answers,submitted_at,updated_at,audit,form) VALUES(?,?,?,?,?,?,?,?)",
                    (exam_id, year, pid, json.dumps(answers, ensure_ascii=False), now, now, json.dumps(audit, ensure_ascii=False), form_snapshot))
    for col in ("kana", "gender", "job"):                    # 氏名と同様に名簿(管理ソフト)側へも反映
        if prof.get(col) is not None and str(prof.get(col)).strip() != "":
            con.execute("UPDATE persons SET %s=? WHERE id=?" % col, (str(prof[col]).strip(), pid))
    pname = con.execute("SELECT name FROM persons WHERE id=?", (pid,)).fetchone()
    con.commit()
    con.close()
    oplog("問診票の提出", pname["name"] if pname else pid, ev, who=str(d.get("by") or "記入ソフト"))
    return {"ok": True, "submitted_at": now}


def q_list(exam_id, year):
    """医師確認用の一覧: 問診票の提出状況・症状・線量・確認状況"""
    j = judge(exam_id, year)
    con = db()
    qs = {r["person_id"]: r for r in con.execute("SELECT * FROM questionnaires WHERE exam_id=? AND year=?", (exam_id, year))}
    con.close()
    fd = get_form_def()
    sym_keys = {x["key"] for s in fd["sections"] for x in s["questions"] if x["type"] == "multi_none"} | set(SYMPTOM_GROUPS)
    rows = []
    for r in j["rows"]:
        if not r["questionnaire"]:
            continue
        q = qs.get(r["person_id"])
        ans = _jload(q["answers"], {}) if q else {}
        rev = _jload(q["review"], {}) if q else {}
        syms = [s for g in sym_keys for s in ans.get(g, []) if s != "なし"]
        rows.append({
            "person_id": r["person_id"], "name": r["name"], "dept": r["dept"], "device": r["device"],
            "submitted": bool(q and q["submitted_at"]), "submitted_at": q["submitted_at"] if q else None,
            "symptoms": syms, "disorder": ans.get("disorder") == "あり", "increase": ans.get("change") == "increase",
            "confirmed": bool(q and q["confirmed"]), "confirmed_at": q["confirmed_at"] if q else None,
            "doctor": q["doctor"] if q else "", "judge_date": q["judge_date"] if q else "",
            "need_blood": rev.get("blood") == "必要", "need_eye": rev.get("eye") == "必要", "need_skin": rev.get("skin") == "必要",
            "abnormal": rev.get("abnormal") or "",
            "effective": r["effective"], "lens": r["lens"], "prev": r["prev"], "blood": r["blood"],
            "blood_threshold": r["blood_threshold"], "warn": r["warn"], "reasons": r["reasons"],
        })
    summary = {
        "total": len(rows), "submitted": sum(1 for x in rows if x["submitted"]),
        "unsubmitted": sum(1 for x in rows if not x["submitted"]),
        "confirmed": sum(1 for x in rows if x["confirmed"]),
        "unconfirmed": sum(1 for x in rows if x["submitted"] and not x["confirmed"]),
        "symptoms": sum(1 for x in rows if x["symptoms"] or x["disorder"]),
    }
    return {"exam": j["exam"], "year": year, "from": j["months"][0], "to": j["months"][-1],
            "rows": rows, "summary": summary}


def q_detail(exam_id, year, person_id):
    info = entry_person(exam_id, year, person_id)
    con = db()
    q = con.execute("SELECT * FROM questionnaires WHERE exam_id=? AND year=? AND person_id=?", (exam_id, year, person_id)).fetchone()
    con.close()
    j, row = _judge_row(exam_id, year, person_id)
    info["review"] = _jload(q["review"], {}) if q else {}
    info["audit"] = _jload(q["audit"], []) if q else []
    info["confirmed_at"] = q["confirmed_at"] if q else None
    info["doctor"] = (q["doctor"] if q and q["doctor"] else get_settings().get("doctor_name", ""))
    info["judge_date"] = q["judge_date"] if q else ""
    info["flags"] = {"blood": row["blood"], "reasons": row["reasons"], "warn": row["warn"]}
    info["thresholds"] = j["thresholds"]
    snap = _jload(q["form"], {}) if q and q["form"] else {}
    info["form"] = snap if snap.get("sections") else get_form_def()      # 提出時点の項目(なければ現在の項目)
    info["layout"] = get_layout()
    return info


def q_review(d):
    exam_id, year, pid = int(d["exam_id"]), int(d["year"]), int(d["person_id"])
    review = d.get("review") or {}
    confirmed = 1 if d.get("confirmed") else 0
    doctor = str(d.get("doctor") or "").strip()
    judge_date = str(d.get("judge_date") or "").strip()
    if confirmed and not doctor:
        raise ValueError("医師確認済みにするには『判定医師』の氏名を入力してください")
    con = db()
    pn = con.execute("SELECT name FROM persons WHERE id=?", (pid,)).fetchone()
    if doctor and pn and _nname(doctor) == _nname(pn["name"]):
        con.close()
        raise ValueError("本人の問診票は、本人を判定医師にできません。別の医師を選んでください")
    cur =con.execute("SELECT * FROM questionnaires WHERE exam_id=? AND year=? AND person_id=?", (exam_id, year, pid)).fetchone()
    now = _now()
    audit = _jload(cur["audit"], []) if cur else []
    was = cur["confirmed"] if cur else 0
    if confirmed and not was:
        audit.append({"t": now, "ev": "医師確認済み(判定医師: %s)" % doctor, "by": doctor})
    elif not confirmed and was:
        audit.append({"t": now, "ev": "医師確認を解除", "by": doctor})
    else:
        audit.append({"t": now, "ev": "医師記入欄を更新", "by": doctor})
    if cur:
        con.execute("UPDATE questionnaires SET review=?, confirmed=?, confirmed_at=?, doctor=?, judge_date=?, updated_at=?, audit=? WHERE id=?",
                    (json.dumps(review, ensure_ascii=False), confirmed,
                     (now if confirmed and not was else cur["confirmed_at"]) if confirmed else None,
                     doctor, judge_date, now, json.dumps(audit, ensure_ascii=False), cur["id"]))
    else:
        con.execute("INSERT INTO questionnaires(exam_id,year,person_id,answers,review,confirmed,confirmed_at,doctor,judge_date,updated_at,audit) "
                    "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                    (exam_id, year, pid, "{}", json.dumps(review, ensure_ascii=False), confirmed, now if confirmed else None,
                     doctor, judge_date, now, json.dumps(audit, ensure_ascii=False)))
    pname = con.execute("SELECT name FROM persons WHERE id=?", (pid,)).fetchone()
    con.commit()
    con.close()
    oplog("医師確認" if confirmed and not was else "医師確認を解除" if (not confirmed and was) else "医師記入欄を更新",
          pname["name"] if pname else pid, "判定医師: %s" % doctor, who=("医師: " + doctor) if doctor else None)
    return {"ok": True}


def lan_info(port):
    import socket
    addrs = []
    try:
        for ip in socket.gethostbyname_ex(socket.gethostname())[2]:
            if not ip.startswith("127."):
                addrs.append("http://%s:%d" % (ip, port))
    except Exception:
        pass
    return {"enabled": get_settings().get("lan_enabled") == "1", "addresses": addrs, "port": port}


# ---------- 院内共有フォルダ方式 (記入ソフトを共有フォルダに置き、提出を管理ソフトへ自動で取り込む) ----------
SHARE_DIR = None            # 記入ソフトが共有フォルダ方式で動いているときの共有フォルダ(記入ソフト側)
SHARE_LOCAL = {}            # 記入ソフト側: このPCで提出した内容(名簿が更新されるまでの表示用)
_share_state = {"dirty": True, "last_pub": 0.0, "last_import": "", "last_error": "", "imported": 0}


SHARE_DATA = "データ"        # 共有フォルダの中の、名簿・受信箱などをまとめる(隠し属性の)フォルダ


def _share_base(root):
    """名簿・受信箱などの置き場。旧方式(共有フォルダ直下に名簿フォルダ)のものはそのまま使う"""
    if not os.path.isdir(os.path.join(root, SHARE_DATA)) and os.path.isdir(os.path.join(root, "名簿")):
        return root
    return os.path.join(root, SHARE_DATA)


def _hide(path):
    """フォルダを『隠しフォルダ』にする(エクスプローラーに表示されない。中身は通常どおり読み書きできる)"""
    try:
        import ctypes
        ctypes.windll.kernel32.SetFileAttributesW(str(path), 0x2)
    except Exception:
        pass


def _share_paths(root):
    b = _share_base(root)
    return {"roster": os.path.join(b, "名簿", "roster.json"), "inbox": os.path.join(b, "受信箱"),
            "done": os.path.join(b, "取込済み"), "err": os.path.join(b, "取込エラー"), "base": b}


def _share_migrate(root):
    """旧方式(直下に名簿・受信箱…)を、隠しフォルダ『データ』の中へ移す"""
    new = os.path.join(root, SHARE_DATA)
    if os.path.isdir(new) or not os.path.isdir(os.path.join(root, "名簿")):
        return
    os.makedirs(new, exist_ok=True)
    for n in ("名簿", "受信箱", "取込済み", "取込エラー"):
        src = os.path.join(root, n)
        if os.path.isdir(src):
            shutil.move(src, os.path.join(new, n))
    old = os.path.join(root, "はじめにお読みください.txt")
    if os.path.exists(old):
        os.remove(old)


def _atomic_write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


# --- 管理ソフト側 ---
def _minimize_person(info):
    """共有フォルダに置く名簿から、記入に不要な個人情報(線量の数値・判定の提案・過去の回答)を外す。
    線量・被ばく歴などは管理ソフトの中だけで扱い(管理者/医師が記入)、記入ソフトには渡さない"""
    out = dict(info)
    for k in ("doses", "suggest"):
        out.pop(k, None)
    out["answers"] = None
    out["last"] = None
    return out


def publish_roster(root):
    """記入ソフトが読む名簿(健診対象者・氏名・問診票の項目だけ。線量などは含めない)を共有フォルダへ書き出す"""
    pth = _share_paths(root)
    con = db()
    exams = [dict(r) for r in con.execute("SELECT * FROM exams WHERE active=1 ORDER BY sort_no,id")]
    con.close()
    year = date.today().year
    rosters = {}
    for e in exams:
        for y in (year - 1, year, year + 1):
            j = judge(e["id"], y)
            roster = entry_roster(e["id"], y)
            persons = {}
            for dep in roster["departments"]:
                for p in dep["persons"]:
                    persons[str(p["id"])] = _minimize_person(entry_person(e["id"], y, p["id"], j))
            rosters["%d:%d" % (e["id"], y)] = {"roster": roster, "persons": persons}
    doc = {"version": 1, "published_at": _now(), "admin_version": VERSION, "year": year, "exams": exams, "rosters": rosters,
           "override": get_settings().get("entry_exam", "") or "", "form": get_form_def(), "guide": get_guide()}
    _atomic_write(pth["roster"], json.dumps(doc, ensure_ascii=False))
    _share_state["last_pub"] = time.time()
    _share_state["dirty"] = False
    return doc["published_at"]


def import_inbox(root):
    """共有フォルダの『受信箱』にたまった提出ファイルを取り込み、『取込済み』へ移す"""
    import glob
    pth = _share_paths(root)
    n = 0
    for f in sorted(glob.glob(os.path.join(pth["inbox"], "*.json"))):
        try:
            with open(f, encoding="utf-8") as fh:
                d = json.load(fh)
            entry_submit(d)
            os.makedirs(pth["done"], exist_ok=True)
            shutil.move(f, os.path.join(pth["done"], os.path.basename(f)))
            n += 1
        except Exception as e:  # noqa
            os.makedirs(pth["err"], exist_ok=True)
            try:
                shutil.move(f, os.path.join(pth["err"], os.path.basename(f)))
                with open(os.path.join(pth["err"], os.path.basename(f) + ".txt"), "w", encoding="utf-8") as fh:
                    fh.write(str(e))
            except Exception:
                pass
            _share_state["last_error"] = "%s: %s" % (os.path.basename(f), e)
    if n:
        _share_state["imported"] += n
        _share_state["last_import"] = _now()
        _share_state["dirty"] = True
    return n


def share_sync():
    root = get_settings().get("share_dir", "").strip()
    if not root or not os.path.isdir(root):
        return {"imported": 0, "published_at": None}
    n = import_inbox(root)
    pub = None
    if n or _share_state["dirty"] or time.time() - _share_state["last_pub"] > 300:
        pub = publish_roster(root)
    return {"imported": n, "published_at": pub}


def share_worker():
    """管理ソフト側の常駐処理: 受信箱の取り込み + 名簿の書き出し(変更があったときだけ)"""
    while True:
        time.sleep(15)
        try:
            with _lock:
                share_sync()
        except Exception as e:  # noqa
            _share_state["last_error"] = str(e)


def share_status():
    s = get_settings()
    root = s.get("share_dir", "").strip()
    out = {"dir": root, "exists": bool(root) and os.path.isdir(root), "published_at": None, "pending": 0,
           "imported": _share_state["imported"], "last_import": _share_state["last_import"],
           "last_error": _share_state["last_error"], "exe_in_share": False, "exe_source": ""}
    if out["exists"]:
        pth = _share_paths(root)
        try:
            with open(pth["roster"], encoding="utf-8") as f:
                out["published_at"] = json.load(f).get("published_at")
        except Exception:
            pass
        import glob
        out["pending"] = len(glob.glob(os.path.join(pth["inbox"], "*.json")))
        out["exe_in_share"] = os.path.exists(os.path.join(root, "問診票記入ソフト.exe"))
    for c in (os.path.join(BASE_DIR, "問診票記入ソフト.exe"),
              os.path.join(os.environ.get("LOCALAPPDATA", ""), "Programs", "問診票記入ソフト", "問診票記入ソフト.exe")):
        if os.path.exists(c):
            out["exe_source"] = c
            break
    return out


def share_prepare(root):
    root = str(root or "").strip().strip('"')
    if not root:
        raise ValueError("共有フォルダのパスを入力してください")
    if not os.path.isdir(root):
        raise ValueError("そのフォルダが見つかりません（ネットワークに接続されているか、パスが正しいか確認してください）: " + root)
    _share_migrate(root)
    pth = _share_paths(root)
    for k in ("inbox", "done", "err"):
        os.makedirs(pth[k], exist_ok=True)
    if os.path.basename(pth["base"]) == SHARE_DATA:
        _hide(pth["base"])
    os.makedirs(os.path.dirname(pth["roster"]), exist_ok=True)
    save_settings({"share_dir": root})
    st = share_status()
    copied = False
    if st["exe_source"]:
        try:
            shutil.copy2(st["exe_source"], os.path.join(root, "問診票記入ソフト.exe"))
            copied = True
        except Exception:
            copied = False
    with open(os.path.join(pth["base"], "はじめにお読みください.txt"), "w", encoding="utf-8") as f:
        f.write("問診票記入ソフト（共有フォルダ方式）\r\n\r\n"
                "・インストールは不要です。「問診票記入ソフト.exe」をダブルクリックして起動します。\r\n"
                "・氏名は部署から選択します。記入した内容は「受信箱」に保存され、管理ソフトのPCに自動で取り込まれます。\r\n"
                "・このフォルダのファイルを移動・削除しないでください。「データ」フォルダは隠しフォルダです（消さないでください）。\r\n"
                "（データ内: 名簿=管理ソフトが書き出す名簿 / 受信箱=提出された問診票 / 取込済み・取込エラー=管理ソフトが整理）\r\n")
    pub = publish_roster(root)
    st = share_status()
    st["copied_exe"] = copied
    st["published_at"] = pub
    return st


# --- 記入ソフト側 (共有フォルダ方式) ---
def _share_doc():
    pth = _share_paths(SHARE_DIR)
    try:
        with open(pth["roster"], encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        raise ValueError("名簿ファイルを読み込めません。管理ソフトで『問診票記入ソフト連携』の名簿を書き出してください（共有フォルダ: %s）" % SHARE_DIR)


def share_entry_init():
    d = _share_doc()
    return {"exams": d["exams"], "today": date.today().isoformat(), "year": date.today().year,
            "version": d.get("admin_version", ""), "conference": False, "share": True, "published_at": d.get("published_at"),
            "override": d.get("override", ""), "form": d.get("form"), "guide": d.get("guide")}


def share_entry_roster(exam_id, year):
    d = _share_doc()
    r = d["rosters"].get("%d:%d" % (exam_id, year))
    if r is None:
        raise ValueError("この健診・年の名簿がありません。管理ソフトで名簿を書き出し直してください")
    roster = json.loads(json.dumps(r["roster"]))
    for dep in roster["departments"]:
        for p in dep["persons"]:
            loc = SHARE_LOCAL.get((exam_id, year, p["id"]))
            if loc and loc["submitted_at"] > (d.get("published_at") or ""):      # 名簿より新しい提出だけ上書き表示(初期化の反映)
                p["submitted"] = True
                p["submitted_at"] = loc["submitted_at"]
    return roster


def share_entry_person(exam_id, year, pid):
    d = _share_doc()
    r = d["rosters"].get("%d:%d" % (exam_id, year))
    info = r["persons"].get(str(pid)) if r else None
    if info is None:
        raise ValueError("この人は問診票の対象者ではありません(名簿を更新してください)")
    info = json.loads(json.dumps(info))
    loc = SHARE_LOCAL.get((exam_id, year, pid))
    if loc and loc["submitted_at"] > (d.get("published_at") or ""):
        info["answers"], info["submitted_at"] = loc["answers"], loc["submitted_at"]
    return info


def share_entry_submit(data):
    import socket
    exam_id, year, pid = int(data["exam_id"]), int(data["year"]), int(data["person_id"])
    now = _now()
    host = socket.gethostname()
    doc = {"exam_id": exam_id, "year": year, "person_id": pid, "answers": data.get("answers") or {},
           "profile": data.get("profile") or {}, "by": "記入ソフト(%s)" % host, "at": now}
    pth = _share_paths(SHARE_DIR)
    name = "%d_%d_%d_%s_%s.json" % (exam_id, year, pid, datetime.now().strftime("%Y%m%d-%H%M%S"), host)
    _atomic_write(os.path.join(pth["inbox"], name), json.dumps(doc, ensure_ascii=False))
    SHARE_LOCAL[(exam_id, year, pid)] = {"answers": doc["answers"], "submitted_at": now}
    return {"ok": True, "submitted_at": now, "queued": True}


# ---------- 問診票の項目(エディタ) / 印刷レイアウト / 管理者パスワード / 操作ログ ----------
_ctx = threading.local()          # 今の操作をした人(操作ログ用)


def _who():
    return getattr(_ctx, "who", "") or "システム"


def oplog(action, target="", detail="", who=None):
    """操作ログに1行追加する(失敗しても本来の処理は止めない)"""
    try:
        con = db()
        con.execute("INSERT INTO oplog(at,who,action,target,detail) VALUES(?,?,?,?,?)",
                    (_now(), who or _who(), action, str(target)[:200], str(detail)[:1000]))
        con.commit()
        con.close()
    except Exception:
        pass


def oplog_list(q):
    sql, args = "SELECT * FROM oplog WHERE 1=1", []
    if q.get("from"):
        sql += " AND at>=?"
        args.append(q["from"] + " 00:00:00")
    if q.get("to"):
        sql += " AND at<=?"
        args.append(q["to"] + " 23:59:59")
    if q.get("kw"):
        sql += " AND (action LIKE ? OR target LIKE ? OR detail LIKE ? OR who LIKE ?)"
        args += ["%" + q["kw"] + "%"] * 4
    if q.get("action"):
        sql += " AND action=?"
        args.append(q["action"])
    sql += " ORDER BY id DESC LIMIT ? OFFSET ?"
    args += [min(int(q.get("limit") or 300), 5000), int(q.get("offset") or 0)]
    con = db()
    rows = [dict(r) for r in con.execute(sql, args)]
    actions = [r[0] for r in con.execute("SELECT DISTINCT action FROM oplog ORDER BY action")]
    total = con.execute("SELECT COUNT(*) FROM oplog").fetchone()[0]
    con.close()
    return {"rows": rows, "actions": actions, "total": total}


# --- 管理者パスワード ---
_tokens = {}                      # token -> {"exp": セッション期限, "unlock": ロック解除の期限}
TOKEN_HOURS = 12
UNLOCK_MIN = 10                   # ロック解除の有効時間(操作するたびに延長)
ALWAYS_LOCKED = ("oplog_delete", "q_reset", "restore")                    # パスワードを設定していれば、常にロック解除が必要な操作
LOCK_LABELS = {"master": "マスタの変更（職員・所属・線量計区分・測定項目・健診区分・判定基準）",
               "settings": "設定の変更（問診票の項目・印刷の見た目・使い方・記入用紙・連携）",
               "import": "Excel取り込み・職員の統合"}


def _hash_pw(pw, salt=None, iters=120000):
    import hashlib
    import secrets
    salt = salt or secrets.token_hex(16)
    h = hashlib.pbkdf2_hmac("sha256", pw.encode("utf-8"), bytes.fromhex(salt), iters).hex()
    return "pbkdf2$%d$%s$%s" % (iters, salt, h)


def _check_pw(pw, stored):
    import hmac
    try:
        _, iters, salt, h = stored.split("$")
        return hmac.compare_digest(_hash_pw(pw, salt, int(iters)).split("$")[3], h)
    except Exception:
        return False


def _auth_get(key):
    con = db()
    r = con.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
    con.close()
    return r["value"] if r else ""


def _auth_set(key, value):
    con = db()
    if value:
        con.execute("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)", (key, value))
    else:
        con.execute("DELETE FROM settings WHERE key=?", (key,))
    con.commit()
    con.close()


def has_password():
    if CONFERENCE:
        return False
    try:
        return bool(_auth_get("auth_hash"))
    except Exception:
        return False


def auth_mode():
    """always=常時ロック(開くときにパスワード) / partial=部分ロック(重要な操作だけ) / off=設定したがロックしない"""
    m = _auth_get("auth_mode") or "always"
    return m if m in ("always", "partial", "off") else "always"


def lock_items():
    raw = _auth_get("auth_items")
    d = _jload(raw, []) if raw else list(LOCK_LABELS)
    return [x for x in d if x in LOCK_LABELS]


def auth_required():
    """ログイン(パスワード)を求めるか: 常時ロックのときだけ"""
    return has_password() and auth_mode() == "always"


def auth_unlocked(tok):
    t = _tokens.get(tok or "")
    return bool(t and t["exp"] > time.time() and t["unlock"] > time.time())


def auth_unlock(pw, tok=None):
    """パスワードを確認して、ロックを解除する(トークンを返す)"""
    import secrets
    if not _check_pw(pw or "", _auth_get("auth_hash")):
        time.sleep(1.0)
        return None
    t = _tokens.get(tok or "")
    if not (t and t["exp"] > time.time()):
        tok = secrets.token_hex(24)
        _tokens[tok] = {"exp": time.time() + TOKEN_HOURS * 3600, "unlock": 0}
    _tokens[tok]["unlock"] = time.time() + UNLOCK_MIN * 60
    return tok


def lock_category(path, method, q):
    """操作がどの『ロック対象』にあたるか"""
    if path == "/api/oplog/delete":
        return "oplog_delete"
    if path == "/api/q/reset":
        return "q_reset"
    if method == "POST" and path == "/api/restore":
        return "restore"
    if method == "POST" and path in ("/api/settings", "/api/formdef", "/api/formdef/reset", "/api/layout", "/api/guide", "/api/guide/reset", "/api/share/prepare"):
        return "settings"
    if path == "/api/import/xlsx" and (q or {}).get("apply") == "1":
        return "import"
    parts = path.strip("/").split("/")
    if method == "POST" and parts[0] == "api" and (path == "/api/persons/merge" or (len(parts) == 2 and (parts[1] in TABLES or parts[1] == "reorder"))):
        return "master"
    if method == "DELETE" and len(parts) == 3 and parts[1] in TABLES:
        return "master"
    return None


def auth_login(pw):
    import secrets
    stored = _auth_get("auth_hash")
    if not stored:
        return None
    if _check_pw(pw or "", stored):
        tok = secrets.token_hex(24)
        _tokens[tok] = {"exp": time.time() + TOKEN_HOURS * 3600, "unlock": time.time() + UNLOCK_MIN * 60}
        return tok
    time.sleep(1.0)               # 総当たり対策
    return None


def auth_token_ok(tok):
    t = _tokens.get(tok or "")
    if t and t["exp"] > time.time():
        return True
    _tokens.pop(tok or "", None)
    return False


def _set_password(new):
    import secrets
    new = str(new or "")
    if len(new) < 4:
        raise ValueError("パスワードは4文字以上にしてください")
    code = "-".join(secrets.token_hex(2).upper() for _ in range(3))      # 回復コード(1度だけ表示)
    _auth_set("auth_hash", _hash_pw(new))
    _auth_set("auth_recovery", _hash_pw(code))
    _tokens.clear()
    return code


def auth_set(current, new):
    stored = _auth_get("auth_hash")
    if stored and not _check_pw(current or "", stored):
        raise ValueError("現在のパスワードが違います")
    return _set_password(new)


def auth_remove(current):
    stored = _auth_get("auth_hash")
    if stored and not _check_pw(current or "", stored):
        raise ValueError("現在のパスワードが違います")
    _auth_set("auth_hash", "")
    _auth_set("auth_recovery", "")
    _auth_set("auth_mode", "")
    _auth_set("auth_items", "")
    _tokens.clear()


def auth_recover(code, new):
    rec = _auth_get("auth_recovery")
    if not rec or not _check_pw(str(code or "").strip().upper(), rec):
        time.sleep(1.0)
        raise ValueError("回復コードが違います")
    return _set_password(new)



def oplog_delete(d):
    """操作ログの削除(ロック解除が必要)。削除したこと自体を、操作ログに残す"""
    ids = [int(i) for i in (d.get("ids") or [])]
    con = db()
    if ids:
        n = 0
        for i in range(0, len(ids), 500):
            chunk = ids[i:i + 500]
            n += con.execute("DELETE FROM oplog WHERE id IN (%s)" % ",".join("?" * len(chunk)), chunk).rowcount
        cond = "選択した%d件" % len(ids)
    else:
        sql, args = "DELETE FROM oplog WHERE 1=1", []
        if d.get("from"):
            sql += " AND at>=?"
            args.append(str(d["from"]) + " 00:00:00")
        if d.get("to"):
            sql += " AND at<=?"
            args.append(str(d["to"]) + " 23:59:59")
        if not d.get("from") and not d.get("to"):
            con.close()
            raise ValueError("削除する期間(または行)を指定してください")
        n = con.execute(sql, args).rowcount
        cond = "期間 %s 〜 %s" % (d.get("from") or "最初", d.get("to") or "最後")
    con.commit()
    con.close()
    oplog("操作ログを削除", "", "%d件（%s）" % (n, cond))
    return {"deleted": n}


def q_reset(d):
    """問診票を初期状態(未提出)に戻す。記入ソフトの表示にも反映される。元の内容は控え(q_archive)に残す"""
    exam_id, year = int(d["exam_id"]), int(d["year"])
    pids = [int(x) for x in (d.get("person_ids") or [])]
    if not pids:
        raise ValueError("対象者を選んでください")
    con = db()
    done = []
    for pid in pids:
        row = con.execute("SELECT * FROM questionnaires WHERE exam_id=? AND year=? AND person_id=?", (exam_id, year, pid)).fetchone()
        if row is None:
            continue
        con.execute("INSERT INTO q_archive(removed_at,removed_by,exam_id,year,person_id,data) VALUES(?,?,?,?,?,?)",
                    (_now(), _who(), exam_id, year, pid, json.dumps(dict(row), ensure_ascii=False)))
        con.execute("DELETE FROM questionnaires WHERE id=?", (row["id"],))
        nm = con.execute("SELECT name FROM persons WHERE id=?", (pid,)).fetchone()
        done.append((nm["name"] if nm else str(pid), "医師確認済み" if row["confirmed"] else "提出済み" if row["submitted_at"] else "医師欄のみ"))
    con.commit()
    con.close()
    _share_state["dirty"] = True           # 共有フォルダ方式の記入ソフトにも名簿を書き出し直して反映
    for nm, st in done:
        oplog("問診票を初期状態に戻す", nm, "戻す前: " + st)
    return {"reset": len(done)}


# --- 問診票の項目(既定=原本「健康診断問診票.xls」) ---
DEFAULT_FORM_DEF = {
    "jobs": ["診療放射線技師", "看護師", "医師", "臨床検査技師", "臨床工学技士", "薬剤師", "助産師", "准看護師", "看護助手", "事務"],
    "sections": [
        {"id": "work", "title": "放射線作業の状況", "note": "（該当□欄にチェック）", "questions": [
            {"key": "disorder", "type": "single", "label": "放射線障害の有無", "hint": "", "required": True,
             "options": ["なし", "あり"], "text_when": "あり", "text_label": "症状"},
            {"key": "places", "type": "multi", "label": "放射線作業の場所", "hint": "複数選択できます", "required": False,
             "options": ["一般撮影室", "X線CT室", "X線透視室", "診療放射性同位元素（RI）検査室", "血管撮影室", "ポータブルX線撮影（病室 または 手術室）"]},
            {"key": "contents", "type": "multi", "label": "放射線作業の内容", "hint": "複数選択できます", "required": False,
             "options": ["X線撮影", "診療放射性同位元素（RI）の取り扱い", "血管撮影", "X線透視下での造影検査,手術（透視室、手術室）"]},
            {"key": "change", "type": "single", "label": "取り扱い内容の変化",
             "hint": "放射線作業内容、頻度等から今後の被ばく線量の増減を推定してください", "required": True,
             "options": [{"v": "same", "t": "被ばく線量は同じか又は減少が予想される"}, {"v": "increase", "t": "被ばく線量の増加が予想される"}]},
        ]},
        {"id": "sym", "title": "自覚症状の有無", "note": "放射線取り扱いに起因すると思われる症状について。複数回答可", "questions": [
            {"key": "sym_general", "type": "multi_none", "label": "全身症状", "hint": "", "required": True,
             "options": ["疲れやすい", "立ちくらみ又はめまいがする", "熱が出やすくなった", "急に体重が減った"]},
            {"key": "sym_blood", "type": "multi_none", "label": "血液の症状", "hint": "", "required": True,
             "options": ["血が止まりにくくなった", "皮下出血がある"]},
            {"key": "sym_eye", "type": "multi_none", "label": "眼の症状", "hint": "", "required": True,
             "options": ["目がかすんだり、物が見えにくくなった", "医師に白内障又は水晶体の混濁があると言われた"]},
            {"key": "sym_skin", "type": "multi_none", "label": "皮膚の症状", "hint": "", "required": True,
             "options": ["傷ができ易い", "傷がなおりにくい", "発疹がよくできる", "毛髪が抜けやすい", "皮膚がうすく、つるつるしてきた",
                         "爪がもろい", "爪が厚くなった", "爪が縦に割れる"]},
        ]},
    ],
}
QTYPES = ("single", "multi", "multi_none", "text")


def get_form_def():
    raw = get_settings().get("form_def", "")
    d = _jload(raw, {}) if raw else {}
    return d if d.get("sections") else json.loads(json.dumps(DEFAULT_FORM_DEF))


def validate_form_def(d):
    if not isinstance(d, dict) or not isinstance(d.get("sections"), list) or not d["sections"]:
        raise ValueError("項目の定義が正しくありません")
    keys = set()
    out = {"jobs": [str(j).strip() for j in (d.get("jobs") or []) if str(j).strip()], "sections": []}
    for si, s in enumerate(d["sections"]):
        sec = {"id": str(s.get("id") or "s%d" % si), "title": str(s.get("title") or "").strip() or "（無題）",
               "note": str(s.get("note") or "").strip(), "questions": []}
        for q in s.get("questions") or []:
            key = str(q.get("key") or "").strip()
            label = str(q.get("label") or "").strip()
            typ = q.get("type")
            if not key or not label:
                raise ValueError("質問の文言が空です")
            if typ not in QTYPES:
                raise ValueError("質問の種類が正しくありません: " + label)
            if key in keys:
                raise ValueError("質問のキーが重複しています: " + key)
            keys.add(key)
            opts = []
            for o in q.get("options") or []:
                if isinstance(o, dict):
                    v, t = str(o.get("v") or "").strip(), str(o.get("t") or o.get("v") or "").strip()
                    if v:
                        opts.append({"v": v, "t": t})
                elif str(o).strip():
                    opts.append(str(o).strip())
            if typ != "text" and not opts:
                raise ValueError("選択肢がありません: " + label)
            sec["questions"].append({"key": key, "type": typ, "label": label, "hint": str(q.get("hint") or "").strip(),
                                     "required": bool(q.get("required")), "options": opts,
                                     "text_when": str(q.get("text_when") or "").strip(), "text_label": str(q.get("text_label") or "").strip()})
        out["sections"].append(sec)
    return out


def save_form_def(d):
    v = validate_form_def(d)
    con = db()
    con.execute("INSERT OR REPLACE INTO settings(key,value) VALUES('form_def',?)", (json.dumps(v, ensure_ascii=False),))
    con.commit()
    con.close()
    _share_state["dirty"] = True
    nq = sum(len(s["questions"]) for s in v["sections"])
    oplog("問診票の項目を変更", "", "セクション%d・質問%d" % (len(v["sections"]), nq))
    return v


def reset_form_def():
    con = db()
    con.execute("DELETE FROM settings WHERE key='form_def'")
    con.commit()
    con.close()
    _share_state["dirty"] = True
    oplog("問診票の項目を初期設定に戻す")


# --- 印刷の見た目 ---
DEFAULT_LAYOUT = {
    "hospital": "", "title": "放射線業務従事者健康診断問診票", "font_pt": 9, "margin_mm": 12,
    "stamps": ["判定医師"], "stamp_mm": 22, "show_ref": True, "show_confirm": True, "show_doses": True, "footer": "",
}


def get_layout():
    d = dict(DEFAULT_LAYOUT)
    raw = get_settings().get("print_layout", "")
    if raw:
        d.update(_jload(raw, {}))
    return d


def save_layout(d):
    v = dict(DEFAULT_LAYOUT)
    v["hospital"] = str(d.get("hospital") or "").strip()[:60]
    v["title"] = str(d.get("title") or "").strip()[:60] or DEFAULT_LAYOUT["title"]
    v["font_pt"] = max(7, min(24, float(d.get("font_pt") or 9)))
    v["margin_mm"] = max(5, min(25, float(d.get("margin_mm") or 12)))
    v["stamps"] = [str(s).strip()[:12] for s in (d.get("stamps") or []) if str(s).strip()][:5]
    v["stamp_mm"] = max(15, min(35, float(d.get("stamp_mm") or 22)))
    for k in ("show_ref", "show_confirm", "show_doses"):
        v[k] = bool(d.get(k, True))
    v["footer"] = str(d.get("footer") or "").strip()[:100]
    con = db()
    con.execute("INSERT OR REPLACE INTO settings(key,value) VALUES('print_layout',?)", (json.dumps(v, ensure_ascii=False),))
    con.commit()
    con.close()
    oplog("印刷の見た目を変更", "", "病院名=%s 押印欄=%s" % (v["hospital"] or "(なし)", "・".join(v["stamps"]) or "(なし)"))
    return v


# ---------- 記入ソフトの使い方 (管理者が編集できる) ----------
DEFAULT_GUIDE = {
    "title": "問診票記入ソフトの使い方",
    "intro": "放射線業務従事者健康診断の問診票は、パソコンの「問診票記入ソフト」から入力します。紙への記入は不要です。所要時間は2〜3分ほどです。",
    "launch": "",
    "steps": [
        {"title": "ソフトを開く", "body": "「問診票記入ソフト」をダブルクリックして起動します。（起動する場所は上の枠をご覧ください）", "where": "print"},
        {"title": "部署と氏名を選ぶ", "body": "「部署」を選び、次に「氏名」を選びます。氏名には健康診断の対象者だけが表示されます。\n自分の名前が出ない場合は、下の問い合わせ先にご連絡ください。"},
        {"title": "基本情報を確認する", "body": "氏名・所属は自動で入ります。記入日（今日の日付）、性別、職種を確認します。"},
        {"title": "放射線作業の状況を選ぶ", "body": "放射線障害の有無、作業の場所・内容（複数選べます）、取り扱い内容の変化を、ボタンを押して選びます。\n放射線作業期間は自動で入ります。"},
        {"title": "自覚症状を選ぶ", "body": "症状の種類ごとに、当てはまるものを選びます。症状がなければ「なし」を選びます。\n選び忘れの項目は、赤い枠で知らせます。"},
        {"title": "「保存して提出」を押す", "body": "「保存しました」と表示されたら完了です。続けて他の方が入力する場合は「次の人を記入する」を押します。"},
    ],
    "notes": [
        "提出したあとでも、期限までは同じ手順で修正できます。",
        "入力の途中で終了すると、入力した内容は保存されません。",
        "被ばく線量や判定の欄は、管理者・医師が記入しますので、入力は不要です。",
    ],
    "contact": "",
}


def get_guide():
    raw = get_settings().get("usage_guide", "")
    d = _jload(raw, {}) if raw else {}
    g = json.loads(json.dumps(DEFAULT_GUIDE))
    if d.get("steps") is not None:
        g.update({k: d[k] for k in g if k in d})
    return g


def save_guide(d):
    s = lambda v, n: str(v or "").strip()[:n]
    g = {"title": s(d.get("title"), 80) or DEFAULT_GUIDE["title"], "intro": s(d.get("intro"), 600), "launch": s(d.get("launch"), 300),
         "steps": [{"title": s(x.get("title"), 80), "body": s(x.get("body"), 600),
                    "where": x.get("where") if x.get("where") in ("both", "print", "screen") else "both"} for x in (d.get("steps") or []) if s(x.get("title"), 80) or s(x.get("body"), 600)][:20],
         "notes": [s(n, 300) for n in (d.get("notes") or []) if s(n, 300)][:20], "contact": s(d.get("contact"), 120)}
    con = db()
    con.execute("INSERT OR REPLACE INTO settings(key,value) VALUES('usage_guide',?)", (json.dumps(g, ensure_ascii=False),))
    con.commit()
    con.close()
    _share_state["dirty"] = True
    oplog("記入ソフトの使い方を変更", "", "手順%d・注意%d" % (len(g["steps"]), len(g["notes"])))
    return g


def reset_guide():
    con = db()
    con.execute("DELETE FROM settings WHERE key='usage_guide'")
    con.commit()
    con.close()
    _share_state["dirty"] = True
    oplog("記入ソフトの使い方を初期設定に戻す")


# ---------- HTTP ----------
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="application/json; charset=utf-8", extra=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False))

    def _err(self, msg, code=400):
        self._json({"error": msg}, code)

    def _read_raw(self):
        """リクエスト本体を最初に必ず読み切る(認証エラーなどで応答するときも。読み残すと、次のリクエストが壊れる)"""
        if getattr(self, "_rawbody", None) is None:
            n = int(self.headers.get("Content-Length") or 0)
            self._rawbody = self.rfile.read(n) if n else b""
        return self._rawbody

    def _body(self):
        raw = self._read_raw()
        return json.loads(raw.decode("utf-8") or "{}") if raw else {}

    def _remote_denied(self, path):
        """他のPC(LAN)からは、記入ソフトに必要なものだけ許可する。管理画面・データは見せない"""
        if SHARE_DIR:      # 共有フォルダ方式の記入ソフト: 記入画面と記入用APIだけ
            return not (path in ("/", "/entry.html", "/entry.js", "/entry.css", "/form_def.js", "/icon.png", "/entry-icon.png",
                                 "/api/ping", "/api/shutdown") or path.startswith("/api/entry/"))
        if self.client_address[0] in ("127.0.0.1", "::1"):
            return False
        ok = path in ("/entry.html", "/entry.js", "/entry.css", "/form_def.js", "/icon.png", "/api/ping") or path.startswith("/api/entry/")
        return not ok

    def _tok(self):
        ck = self.headers.get("Cookie") or ""
        tok = ""
        for part in ck.split(";"):
            k, _, v = part.strip().partition("=")
            if k == "dos_auth":
                tok = v
        return tok

    def _authed(self):
        return auth_token_ok(self._tok())

    def _gate(self, path, method="GET", q=None):
        """管理者パスワードが設定されているときの認証。記入ソフト用API・静的ファイル・ping・認証APIは対象外。
        戻り値: 認証エラーなら True(応答済み)"""
        local = self.client_address[0] in ("127.0.0.1", "::1")
        if path.startswith("/api/entry/") or path.startswith("/api/auth/"):
            _ctx.who = "記入ソフト" if path.startswith("/api/entry/") else "管理者"
            return False
        _ctx.who = "管理者"
        if not path.startswith("/api/") or path == "/api/ping":
            return False
        if path == "/api/shutdown" and local:         # インストーラ/パッチが終了させるため(このPC内のみ)
            return False
        if auth_required() and not self._authed():
            self._json({"error": "ログインが必要です", "auth": True}, 401)
            return True
        cat = lock_category(path, method, q)               # 重要な操作: ロック解除(パスワード)が必要
        if cat and has_password() and auth_mode() != "off" and (cat in ALWAYS_LOCKED or cat in lock_items()):
            tok = self._tok()
            if not auth_unlocked(tok):
                self._json({"error": "この操作はロックされています。パスワードでロックを解除してください", "unlock": True, "category": cat}, 401)
                return True
            _tokens[tok]["unlock"] = time.time() + UNLOCK_MIN * 60      # 操作するたびに延長
        return False

    def do_GET(self):
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            if self._remote_denied(u.path):
                return self._err("この画面は管理ソフトのあるPCからのみ使えます", 403)
            if self._gate(u.path):
                return
            if u.path == "/api/auth/status":
                tok = self._tok()
                t = _tokens.get(tok) or {}
                left = max(0, int(t.get("unlock", 0) - time.time())) if auth_token_ok(tok) else 0
                return self._json({"required": auth_required(), "ok": (not auth_required()) or self._authed(), "has_password": has_password(),
                                   "mode": auth_mode(), "items": lock_items(), "labels": LOCK_LABELS, "always": list(ALWAYS_LOCKED),
                                   "unlocked": left > 0, "unlock_left": left})
            if u.path == "/api/formdef":
                with _lock:
                    return self._json({"form": get_form_def(), "layout": get_layout(), "default_form": DEFAULT_FORM_DEF, "default_layout": DEFAULT_LAYOUT})
            if u.path == "/api/guide":
                with _lock:
                    return self._json({"guide": get_guide(), "default": DEFAULT_GUIDE})
            if u.path == "/api/backups":
                return self._json({"items": list_backups(), "dir": BACKUP_DIR})
            if u.path == "/api/oplog":
                with _lock:
                    return self._json(oplog_list(q))
            if u.path == "/api/entry/init":
                with _lock:
                    return self._json(share_entry_init() if SHARE_DIR else entry_init())
            if u.path == "/api/entry/roster":
                with _lock:
                    return self._json(share_entry_roster(int(q["exam_id"]), int(q["year"])) if SHARE_DIR
                                      else entry_roster(int(q["exam_id"]), int(q["year"])))
            if u.path == "/api/entry/person":
                with _lock:
                    return self._json(share_entry_person(int(q["exam_id"]), int(q["year"]), int(q["person_id"])) if SHARE_DIR
                                      else entry_person(int(q["exam_id"]), int(q["year"]), int(q["person_id"])))
            if u.path == "/api/share/status":
                with _lock:
                    return self._json(share_status())
            if u.path == "/api/q/list":
                with _lock:
                    return self._json(q_list(int(q["exam_id"]), int(q["year"])))
            if u.path == "/api/q/detail":
                with _lock:
                    return self._json(q_detail(int(q["exam_id"]), int(q["year"]), int(q["person_id"])))
            if u.path == "/api/lan":
                with _lock:
                    return self._json(lan_info(self.server.server_address[1]))
            if u.path == "/api/ping":
                last_ping[0] = time.time()
                if q.get("src") == "admin":
                    last_admin_ping[0] = time.time()
                return self._json({"app": APP_ID, "version": VERSION, "company": COMPANY, "conference": CONFERENCE})
            if u.path == "/api/master":
                with _lock:
                    return self._json(master())
            if u.path == "/api/doses":
                with _lock:
                    con = db()
                    rows = [[r["person_id"], r["measure_id"], r["ym"], r["value"], r["mark"]] for r in
                            con.execute("SELECT * FROM doses WHERE ym>=? AND ym<=?", (q["from"], q["to"]))]
                    con.close()
                return self._json(rows)
            if u.path == "/api/persons/duplicates":
                with _lock:
                    return self._json(find_duplicate_persons())
            if u.path == "/api/settings":
                with _lock:
                    return self._json(get_settings())
            if u.path == "/api/judge":
                with _lock:
                    return self._json(judge(int(q["exam_id"]), int(q["year"])))
            if u.path == "/api/export/judge":
                with _lock:
                    body = "\ufeff" + judge_csv(int(q["exam_id"]), int(q["year"]))
                return self._send(200, body, "text/csv; charset=utf-8",
                                  {"Content-Disposition": "attachment; filename=judge.csv"})
            if u.path == "/api/export/doses":
                with _lock:
                    body = "\ufeff" + doses_csv(q["from"], q["to"])
                return self._send(200, body, "text/csv; charset=utf-8",
                                  {"Content-Disposition": "attachment; filename=doses.csv"})
            return self._static(u.path)
        except Exception as e:  # noqa
            return self._err(str(e), 500)

    def _static(self, path):
        if path in ("", "/"):
            path = "/index.html"
        fp = os.path.normpath(os.path.join(STATIC_DIR, path.lstrip("/")))
        if not fp.startswith(os.path.normpath(STATIC_DIR)) or not os.path.isfile(fp):
            return self._send(404, "not found", "text/plain")
        ext = os.path.splitext(fp)[1].lower()
        ct = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
              ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon",
              ".png": "image/png"}.get(ext, "application/octet-stream")
        with open(fp, "rb") as f:
            self._send(200, f.read(), ct)

    def do_POST(self):
        self._rawbody = None
        self._read_raw()
        u = urlparse(self.path)
        parts = [p for p in u.path.split("/") if p]
        try:
            if self._remote_denied(u.path):
                return self._err("この操作は管理ソフトのあるPCからのみ使えます", 403)
            if self._gate(u.path, "POST", {k: v[0] for k, v in parse_qs(u.query).items()}):
                return
            if u.path == "/api/import/xlsx":          # Excelファイル(バイナリ)を受け取り、追加のみで取り込む
                q = {k: v[0] for k, v in parse_qs(u.query).items()}
                raw = self._read_raw()
                with _lock:
                    rep_ = import_plan(raw, int(q.get("add_persons") or 0), q.get("apply") == "1")
                    if q.get("apply") == "1":
                        oplog("Excel取り込み", "", "追加%d件・新規職員%d名・既存優先%d件" % (rep_["added"], rep_["new_persons"], len(rep_["conflicts"])))
                    return self._json(rep_)
            if u.path == "/api/restore":              # バックアップファイル(.db)の中身を受け取り、データを戻す
                q = {k: v[0] for k, v in parse_qs(u.query).items()}
                raw = self._read_raw()
                try:
                    r_ = restore_backup(raw=raw) if raw else restore_backup(name=q.get("name"))
                except ValueError as e:
                    return self._err(str(e), 400)
                oplog("バックアップから復元", q.get("name") or "ファイル指定",
                      "職員%d名・線量%d件" % (r_["persons"], r_["doses"]))
                return self._json(r_)
            data = self._body()
            if u.path == "/api/auth/login":
                tok = auth_login(data.get("password"))
                if not tok:
                    oplog("ログイン失敗", "", "", who="（不明）")
                    return self._err("パスワードが違います", 401)
                oplog("ログイン", "", "", who="管理者")
                return self._send(200, json.dumps({"ok": True}), extra={"Set-Cookie": "dos_auth=%s; Path=/; SameSite=Strict; Max-Age=%d" % (tok, TOKEN_HOURS * 3600)})
            if u.path == "/api/auth/logout":
                ck = self.headers.get("Cookie") or ""
                for part in ck.split(";"):
                    k, _, v = part.strip().partition("=")
                    if k == "dos_auth":
                        _tokens.pop(v, None)
                oplog("ログアウト", "", "", who="管理者")
                return self._send(200, json.dumps({"ok": True}), extra={"Set-Cookie": "dos_auth=; Path=/; Max-Age=0"})
            if u.path == "/api/auth/unlock":
                if not has_password():
                    return self._json({"ok": True})
                tok = auth_unlock(data.get("password"), self._tok())
                if not tok:
                    oplog("ロック解除に失敗", "", "", who="（不明）")
                    return self._err("パスワードが違います", 401)
                oplog("ロック解除", "", "", who="管理者")
                return self._send(200, json.dumps({"ok": True}), extra={"Set-Cookie": "dos_auth=%s; Path=/; SameSite=Strict; Max-Age=%d" % (tok, TOKEN_HOURS * 3600)})
            if u.path == "/api/auth/lock":
                t_ = _tokens.get(self._tok())
                if t_:
                    t_["unlock"] = 0
                return self._json({"ok": True})
            if u.path == "/api/auth/mode":
                if not has_password():
                    return self._err("先にパスワードを設定してください")
                if not _check_pw(data.get("current") or "", _auth_get("auth_hash")):
                    time.sleep(1.0)
                    return self._err("現在のパスワードが違います", 401)
                m = data.get("mode")
                if m not in ("always", "partial", "off"):
                    return self._err("ロック方式が正しくありません")
                _auth_set("auth_mode", m)
                _auth_set("auth_items", json.dumps([x for x in (data.get("items") or []) if x in LOCK_LABELS], ensure_ascii=False) or "[]")
                oplog("ロック方式を変更", "", {"always": "常時ロック", "partial": "部分ロック", "off": "ロックしない"}[m], who="管理者")
                return self._json({"ok": True})
            if u.path == "/api/auth/recover":
                code = auth_recover(data.get("code"), data.get("new"))
                oplog("パスワードを回復コードで再設定", "", "", who="（回復コード）")
                return self._json({"ok": True, "recovery": code})
            if u.path in ("/api/auth/set", "/api/auth/remove"):
                if auth_required() and not self._authed():
                    return self._json({"error": "ログインが必要です", "auth": True}, 401)
                if u.path == "/api/auth/set":
                    first = not has_password()
                    code = auth_set(data.get("current"), data.get("new"))
                    if first and data.get("mode") in ("always", "partial", "off"):
                        _auth_set("auth_mode", data["mode"])
                        _auth_set("auth_items", json.dumps(list(LOCK_LABELS)))
                    oplog("管理者パスワードを設定・変更", "", "")
                    return self._json({"ok": True, "recovery": code})
                auth_remove(data.get("current"))
                oplog("管理者パスワードを解除", "", "")
                return self._json({"ok": True})
            _share_state["dirty"] = True
            with _lock:
                if u.path == "/api/doses/bulk":
                    con = db()
                    for d in data["items"]:
                        v, mk = d.get("value"), d.get("mark")
                        try:
                            old = con.execute("SELECT value,mark FROM doses WHERE person_id=? AND measure_id=? AND ym=?",
                                              (d["person_id"], d["measure_id"], d["ym"])).fetchone()
                            lab = con.execute("SELECT p.name AS n, m.code AS c FROM persons p, measures m WHERE p.id=? AND m.id=?",
                                              (d["person_id"], d["measure_id"])).fetchone()
                            fo = (("ND" if old["mark"] else old["value"]) if old else "(なし)")
                            fn = (("ND" if mk else v) if (v is not None or mk) else "(なし)")
                            if fo != fn and lab:
                                oplog("線量入力", "%s %s %s" % (lab["n"], lab["c"], d["ym"]), "%s → %s" % (fo, fn))
                        except Exception:
                            pass
                        if v is None and not mk:
                            con.execute("DELETE FROM doses WHERE person_id=? AND measure_id=? AND ym=?",
                                        (d["person_id"], d["measure_id"], d["ym"]))
                        else:
                            con.execute("INSERT OR REPLACE INTO doses(person_id,measure_id,ym,value,mark) VALUES(?,?,?,?,?)",
                                        (d["person_id"], d["measure_id"], d["ym"], v, mk))
                    con.commit()
                    con.close()
                    return self._json({"ok": True})
                if u.path == "/api/entry/quit":
                    if self.client_address[0] not in ("127.0.0.1", "::1"):
                        return self._json({"ok": True, "remote": True})     # 他のPCからは何もしない(このPCのウィンドウは閉じない)
                    self._json({"ok": True})
                    threading.Thread(target=entry_quit_now, daemon=True).start()
                    return
                if u.path == "/api/entry/submit":
                    return self._json(share_entry_submit(data) if SHARE_DIR else entry_submit(data))
                if u.path == "/api/share/prepare":
                    return self._json(share_prepare(data.get("dir")))
                if u.path == "/api/share/sync":
                    r = share_sync()
                    r.update(share_status())
                    return self._json(r)
                if u.path == "/api/q/review":
                    return self._json(q_review(data))
                if u.path == "/api/q/reset":
                    if self.client_address[0] not in ("127.0.0.1", "::1"):
                        return self._err("この操作は管理ソフトからのみ行えます", 403)
                    return self._json(q_reset(data))
                if u.path == "/api/oplog/delete":
                    if self.client_address[0] not in ("127.0.0.1", "::1"):
                        return self._err("この操作は管理ソフトからのみ行えます", 403)
                    return self._json(oplog_delete(data))
                if u.path == "/api/persons/merge":
                    r_ = merge_persons(data["keep"], data["remove"])
                    oplog("職員の統合", "", "%d件を1人にまとめた" % r_.get("merged", 0))
                    return self._json(r_)
                if u.path == "/api/settings":
                    save_settings(data)
                    return self._json({"ok": True})
                if u.path == "/api/formdef":
                    return self._json({"ok": True, "form": save_form_def(data)})
                if u.path == "/api/formdef/reset":
                    reset_form_def()
                    return self._json({"ok": True, "form": get_form_def()})
                if u.path == "/api/guide":
                    return self._json({"ok": True, "guide": save_guide(data)})
                if u.path == "/api/guide/reset":
                    reset_guide()
                    return self._json({"ok": True, "guide": get_guide()})
                if u.path == "/api/layout":
                    return self._json({"ok": True, "layout": save_layout(data)})
                if u.path == "/api/forms/docx":
                    body = forms_docx(data)
                    return self._send(200, body, "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                                      {"Content-Disposition": "attachment; filename=form.docx"})
                if u.path == "/api/conference/reset":
                    if not CONFERENCE:
                        return self._err("学会用モードではありません", 403)
                    reset_conference()
                    return self._json({"ok": True})
                if u.path == "/api/backup":
                    r_ = {"path": backup("manual")}
                    oplog("バックアップ", "", r_["path"])
                    return self._json(r_)
                if u.path == "/api/reorder":
                    t = data["table"]
                    if t not in TABLES or "sort_no" not in TABLES[t]:
                        return self._err("invalid table")
                    con = db()
                    for i, _id in enumerate(data["ids"], 1):
                        con.execute("UPDATE %s SET sort_no=? WHERE id=?" % t, (i, _id))
                    con.commit()
                    con.close()
                    oplog("並べ替え", t, "")
                    return self._json({"ok": True})
                if u.path == "/api/shutdown":
                    self._json({"ok": True})
                    threading.Thread(target=lambda: (time.sleep(0.3), close_ui(), quit_app()), daemon=True).start()
                    return
                if len(parts) == 2 and parts[0] == "api" and parts[1] in TABLES:
                    r_ = upsert(parts[1], data)
                    nm = data.get("name") or data.get("code") or ""
                    oplog("マスタ変更" if data.get("id") else "マスタ追加", "%s: %s" % (parts[1], nm),
                          "変更項目: " + "、".join(k for k in data if k not in ("id", "measure_ids")))
                    return self._json(r_)
            return self._err("not found", 404)
        except sqlite3.IntegrityError as e:
            return self._err("同じ名称が既に登録されています、または参照エラーです (%s)" % e, 409)
        except Exception as e:  # noqa
            return self._err(str(e), 500)

    def do_DELETE(self):
        u = urlparse(self.path)
        parts = [p for p in u.path.split("/") if p]
        try:
            if self._remote_denied(u.path):
                return self._err("この操作は管理ソフトのあるPCからのみ使えます", 403)
            if self._gate(u.path, "DELETE"):
                return
            if len(parts) == 3 and parts[0] == "api" and parts[1] in TABLES:
                with _lock:
                    con = db()
                    nm = con.execute("SELECT * FROM %s WHERE id=?" % parts[1], (int(parts[2]),)).fetchone()
                    con.close()
                    r_ = delete(parts[1], int(parts[2]))
                    if not r_.get("error"):
                        oplog("マスタ削除", "%s: %s" % (parts[1], (nm["name"] if nm and "name" in nm.keys() else parts[2])), "")
                    return self._json(r_)
            return self._err("not found", 404)
        except Exception as e:  # noqa
            return self._err(str(e), 500)


def master():
    con = db()
    out = {}
    for t in TABLES:
        out[t] = [dict(r) for r in con.execute("SELECT * FROM %s ORDER BY sort_no,id" % t)]
    pm = {}
    for r in con.execute("SELECT * FROM person_measures"):
        pm.setdefault(r["person_id"], []).append(r["measure_id"])
    for p in out["persons"]:
        p["measure_ids"] = pm.get(p["id"], [])
    con.close()
    return out


def upsert(table, d):
    cols = TABLES[table]
    con = db()
    vals = {c: d[c] for c in cols if c in d}
    for c, v in list(vals.items()):
        if isinstance(v, (list, tuple)):
            vals[c] = ",".join(str(x) for x in v)
    if "name" in vals:
        vals["name"] = str(vals["name"]).strip()
        if not vals["name"]:
            con.close()
            raise ValueError("名称を入力してください")
    _id = d.get("id")
    if _id:
        sets = ",".join("%s=?" % c for c in vals)
        con.execute("UPDATE %s SET %s WHERE id=?" % (table, sets), list(vals.values()) + [_id])
    else:
        if "sort_no" in cols and "sort_no" not in vals:
            vals["sort_no"] = (con.execute("SELECT COALESCE(MAX(sort_no),0)+1 FROM %s" % table).fetchone()[0])
        cur = con.execute("INSERT INTO %s(%s) VALUES(%s)" % (table, ",".join(vals), ",".join("?" * len(vals))),
                          list(vals.values()))
        _id = cur.lastrowid
    if table == "persons" and "measure_ids" in d:
        con.execute("DELETE FROM person_measures WHERE person_id=?", (_id,))
        for m in d["measure_ids"]:
            con.execute("INSERT OR IGNORE INTO person_measures VALUES(?,?)", (_id, m))
    con.commit()
    con.close()
    return {"id": _id}


def delete(table, _id):
    con = db()
    for (rt, col, label) in REFS.get(table, []):
        n = con.execute("SELECT COUNT(*) FROM %s WHERE %s=?" % (rt, col), (_id,)).fetchone()[0]
        if n:
            con.close()
            return {"error": "%s %d件で使用中のため削除できません。『使用しない』に切り替えてください。" % (label, n)}
    con.execute("DELETE FROM %s WHERE id=?" % table, (_id,))
    con.commit()
    con.close()
    return {"ok": True}


# ---------- 起動 ----------
def already_running(port):
    try:
        with urllib.request.urlopen("http://127.0.0.1:%d/api/ping" % port, timeout=1) as r:
            return json.loads(r.read()).get("app") == APP_ID
    except Exception:
        return False


BROWSER = [None]   # 起動した専用ウィンドウ(ブラウザ)のプロセス


def open_ui(url, app_mode):
    """アプリ用ウィンドウを開く。専用プロファイルで起動するので、ウィンドウを閉じる/終了ボタンで確実に閉じられる"""
    if app_mode:
        for exe in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"):
            if os.path.exists(exe):
                prof = _profile_dir()
                mark_clean_exit(prof)
                for sub in ("Cache", "Code Cache"):      # 以前に同じ番号のポートを使っていた別のソフトの画面が、キャッシュから表示されるのを防ぐ
                    shutil.rmtree(os.path.join(prof, "Default", sub), ignore_errors=True)
                BROWSER[0] = subprocess.Popen([exe, "--app=" + url, "--window-size=%s" % ("1100,900" if ENTRY else "1400,900"),
                                               "--user-data-dir=" + prof,
                                               "--no-first-run", "--no-default-browser-check",
                                               "--disable-session-crashed-bubble", "--hide-crash-restore-bubble"])
                return
    webbrowser.open(url)


def _profile_dir():
    """記入ソフトと管理ソフトは別のウィンドウ(別プロファイル)。片方を閉じてももう片方は閉じない"""
    return os.path.join(DATA_DIR, "browser_entry" if ENTRY else "browser")


def mark_clean_exit(prof):
    """前回が強制終了扱いだと『ページを復元しますか？』が出るので、正常終了の状態に直してから起動する"""
    try:
        f = os.path.join(prof, "Default", "Preferences")
        if os.path.exists(f):
            with open(f, encoding="utf-8") as fh:
                d = json.load(fh)
            d.setdefault("profile", {})["exit_type"] = "Normal"
            d["profile"]["exited_cleanly"] = True
            with open(f, "w", encoding="utf-8") as fh:
                json.dump(d, fh)
    except Exception:
        pass


def _post_close(pid):
    """そのプロセスのウィンドウに『閉じる(×)』を送る (WM_CLOSE)。強制終了ではないので正常終了として扱われる"""
    try:
        import ctypes
        from ctypes import wintypes
        user32 = ctypes.windll.user32
        n = [0]
        proc_t = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

        def cb(hwnd, lp):
            owner = wintypes.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
            if owner.value == pid and user32.IsWindowVisible(hwnd):
                user32.PostMessageW(hwnd, 0x0010, 0, 0)
                n[0] += 1
            return True

        user32.EnumWindows(proc_t(cb), 0)
        return n[0]
    except Exception:
        return 0


def hard_exit():
    """終了。単一exeの親プロセス(後始末係)を先に止める: ウイルス対策ソフトが一時フォルダを検査中でも
    『一時ディレクトリの削除に失敗しました』の警告を出さない。消し残しは次回の起動時に片づける(clean_stale_temp)"""
    if FROZEN and os.name == "nt":
        try:
            import ctypes
            from ctypes import wintypes
            k32 = ctypes.windll.kernel32

            class PE(ctypes.Structure):
                _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ProcessID", wintypes.DWORD),
                            ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", wintypes.DWORD),
                            ("cntThreads", wintypes.DWORD), ("th32ParentProcessID", wintypes.DWORD),
                            ("pcPriClassBase", ctypes.c_long), ("dwFlags", wintypes.DWORD), ("szExeFile", ctypes.c_wchar * 260)]
            k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
            snap = k32.CreateToolhelp32Snapshot(2, 0)
            pe = PE()
            pe.dwSize = ctypes.sizeof(PE)
            me, ppid, names = os.getpid(), 0, {}
            ok = k32.Process32FirstW(snap, ctypes.byref(pe))
            while ok:
                names[pe.th32ProcessID] = pe.szExeFile
                if pe.th32ProcessID == me:
                    ppid = pe.th32ParentProcessID
                ok = k32.Process32NextW(snap, ctypes.byref(pe))
            k32.CloseHandle(snap)
            if ppid and names.get(ppid, "").lower() == os.path.basename(sys.executable).lower():
                try:      # 消し残しになる一時フォルダを記録しておく(次回の起動時に片づける)
                    os.makedirs(DATA_DIR, exist_ok=True)
                    with io.open(STALE_FILE, "a", encoding="utf-8") as f:
                        f.write(getattr(sys, "_MEIPASS", "") + "\n")
                except Exception:
                    pass
                h = k32.OpenProcess(0x0001, False, ppid)      # PROCESS_TERMINATE
                if h:
                    k32.TerminateProcess(h, 0)
                    k32.CloseHandle(h)
        except Exception:
            pass
    os._exit(0)


def quit_app():
    """終了。取り込みや保存の途中で切らないよう、処理中なら終わるのを(最大10秒)待ってから終了する"""
    try:
        _lock.acquire(timeout=10)
    except Exception:
        pass
    time.sleep(0.5)         # ウィンドウ(ブラウザ)や通信の後始末が終わってから終了する
    hard_exit()


STALE_FILE = os.path.join(DATA_DIR, "stale_temp.txt")


def clean_stale_temp():
    """前回の終了時にこのソフトが残した一時フォルダ(終了前に stale_temp.txt へ記録したもの)だけを片づける。
    他のソフト・実行中のものには触らない"""
    if not FROZEN:
        return
    try:
        import shutil
        if not os.path.exists(STALE_FILE):
            return
        me = os.path.normcase(os.path.abspath(getattr(sys, "_MEIPASS", "")))
        keep = []
        for ln in io.open(STALE_FILE, encoding="utf-8").read().splitlines():
            d = ln.strip()
            if not d or not os.path.basename(d).startswith("_MEI") or os.path.normcase(os.path.abspath(d)) == me:
                continue
            shutil.rmtree(d, ignore_errors=True)
            if os.path.isdir(d):
                keep.append(d)
        with io.open(STALE_FILE, "w", encoding="utf-8") as f:
            f.write("".join(k + "\n" for k in keep))
    except Exception:
        pass


def close_ui():
    """ウィンドウ(専用ブラウザ)を『×ボタンと同じ方法で』閉じる。次回の起動で復元の確認が出ない"""
    p = BROWSER[0]
    if p and p.poll() is None:
        _post_close(p.pid)
        try:
            p.wait(timeout=8)
        except Exception:
            try:    # どうしても閉じない場合だけ強制終了
                subprocess.run(["taskkill", "/F", "/T", "/PID", str(p.pid)], capture_output=True, timeout=5,
                               creationflags=0x08000000)
            except Exception:
                pass
    if not ENTRY:      # 窓がまだ残っていれば(ブラウザの起動が別プロセスに引き継がれた場合など)、タイトルで探して閉じる
        for _ in range(3):
            if not _close_windows_by_title("線量管理システム", exact=True):
                break
            time.sleep(1)
    mark_clean_exit(_profile_dir())


def _close_windows_by_title(prefix, exact=False):
    """タイトルが prefix で始まるウィンドウに『閉じる(×)』を送る。閉じた数を返す"""
    try:
        import ctypes
        from ctypes import wintypes
        user32 = ctypes.windll.user32
        n = [0]
        proc_t = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

        def cb(hwnd, lp):
            if user32.IsWindowVisible(hwnd):
                buf = ctypes.create_unicode_buffer(256)
                user32.GetWindowTextW(hwnd, buf, 256)
                if (buf.value == prefix) if exact else buf.value.startswith(prefix):
                    user32.PostMessageW(hwnd, 0x0010, 0, 0)
                    n[0] += 1
            return True

        user32.EnumWindows(proc_t(cb), 0)
        return n[0]
    except Exception:
        return 0


def close_entry_windows():
    """記入ソフトのウィンドウだけを『×』と同じ方法で閉じる(別のプロファイルなので管理ソフトの画面は閉じない)"""
    prof = os.path.join(DATA_DIR, "browser_entry")
    if _close_windows_by_title("問診票記入ソフト"):          # まずタイトルで探して即閉じる(通常はこれで終わり)
        time.sleep(0.8)
        mark_clean_exit(prof)
        return
    ps = ("Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'msedge.exe' -or $_.Name -eq 'chrome.exe') -and "
          "$_.CommandLine -like '*browser_entry*' -and $_.CommandLine -notlike '*--type=*' } | ForEach-Object { $_.ProcessId }")
    try:
        r = subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, text=True, timeout=15,
                           creationflags=0x08000000)
        pids = [int(x) for x in r.stdout.split() if x.strip().isdigit()]
    except Exception:
        pids = []
    for pid in pids:
        _post_close(pid)
    deadline = time.time() + 8
    while time.time() < deadline and pids:
        time.sleep(0.5)
        alive = []
        for pid in pids:
            try:
                out = subprocess.run(["tasklist", "/FI", "PID eq %d" % pid, "/NH"], capture_output=True, text=True,
                                     timeout=5, creationflags=0x08000000).stdout
                if str(pid) in out:
                    alive.append(pid)
            except Exception:
                pass
        pids = alive
    for pid in pids:      # どうしても閉じない場合だけ強制終了
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)], capture_output=True, creationflags=0x08000000)
    mark_clean_exit(prof)


def entry_quit_now():
    """記入ソフトの『終了』: 記入ソフトのウィンドウを閉じ、このプロセスが記入ソフトのためだけに動いているなら完全に終了する"""
    close_entry_windows()
    admin_alive = time.time() - last_admin_ping[0] < 30
    if SHARE_DIR or (ENTRY and not admin_alive):
        hard_exit()
    BROWSER[0] = None      # 管理ソフトが同じサーバーを使っている間は、サーバーは残す(管理ソフトを閉じたら終了)


def reset_conference():
    """学会用の架空データだけを作り直す。実データの data/ は触らない"""
    if not CONFERENCE:
        raise RuntimeError("学会用モードではありません")
    for suffix in ("", "-wal", "-shm"):
        p = DB_PATH + suffix
        if os.path.exists(p):
            os.remove(p)
    init_db()


def main():
    args = sys.argv[1:]
    clean_stale_temp()
    port = int(args[args.index("--port") + 1]) if "--port" in args else (8766 if CONFERENCE else 8765)
    app_mode = "--app" in args or FROZEN
    page = "entry.html" if ENTRY else ""
    url = "http://127.0.0.1:%d/%s" % (port, page)
    global SHARE_DIR
    if ENTRY:      # 共有フォルダ方式か、別PCの管理ソフトに接続するか
        if "--share" in args:
            SHARE_DIR = args[args.index("--share") + 1]
        elif FROZEN and (os.path.isdir(os.path.join(BASE_DIR, SHARE_DATA, "名簿")) or os.path.isdir(os.path.join(BASE_DIR, "名簿"))):
            SHARE_DIR = BASE_DIR                      # exeが置かれている共有フォルダ(中に「名簿」フォルダがある)
        else:
            f0 = os.path.join(BASE_DIR, "問診票記入_接続先.txt")
            if os.path.exists(f0) and os.path.getsize(f0):
                v0 = io.open(f0, encoding="utf-8-sig").read().strip().splitlines()[0].strip()
                if v0 and not v0.lower().startswith("http"):
                    SHARE_DIR = v0                    # フォルダのパスが書かれている場合も共有フォルダ方式
    if SHARE_DIR:
        port = 8767
        url = "http://127.0.0.1:%d/entry.html" % port
        os.makedirs(DATA_DIR, exist_ok=True)
        if not already_running(port):
            srv0 = ThreadingHTTPServer(("127.0.0.1", port), Handler)
            threading.Thread(target=srv0.serve_forever, daemon=True).start()
        if "--no-browser" not in args:
            open_ui(url, app_mode)
        while BROWSER[0] is not None and BROWSER[0].poll() is None:
            time.sleep(1)
        if BROWSER[0] is None:      # ウィンドウ(専用ブラウザ)が使えない環境
            try:
                while True:
                    time.sleep(1)
            except KeyboardInterrupt:
                pass
        hard_exit()
    if ENTRY:      # 別PCの管理ソフトに接続する場合: 『問診票記入_接続先.txt』(例 http://192.168.1.10:8765) があればそちらへ
        remote = ""
        if "--server" in args:
            remote = args[args.index("--server") + 1]
        else:
            f = os.path.join(BASE_DIR, "問診票記入_接続先.txt")
            if os.path.exists(f):
                remote = io.open(f, encoding="utf-8-sig").read().strip().splitlines()[0].strip() if os.path.getsize(f) else ""
        if remote:
            os.makedirs(DATA_DIR, exist_ok=True)

            class QuitHandler(BaseHTTPRequestHandler):      # この記入ソフトのウィンドウを閉じて終了するだけ
                def log_message(self, *a):
                    pass

                def _ok(self):
                    self.send_response(200)
                    self.send_header("Access-Control-Allow-Origin", "*")
                    self.send_header("Access-Control-Allow-Private-Network", "true")
                    self.send_header("Content-Length", "0")
                    self.end_headers()

                def do_OPTIONS(self):
                    self._ok()

                def do_POST(self):
                    self._ok()
                    threading.Thread(target=lambda: (close_entry_windows(), time.sleep(0.5), hard_exit()), daemon=True).start()

                do_GET = do_POST
            try:
                threading.Thread(target=ThreadingHTTPServer(("127.0.0.1", 8768), QuitHandler).serve_forever, daemon=True).start()
            except OSError:
                pass
            open_ui(remote.rstrip("/") + "/entry.html", app_mode)
            while BROWSER[0] is not None and BROWSER[0].poll() is None:
                time.sleep(1)
            hard_exit()      # 普通に return すると、一時フォルダの削除失敗の警告が出る
    cands = [port + 10 * i for i in range(6)]      # 8765が別のソフトに使われているときは、8775・8785…を使う
    for pt in cands:
        if already_running(pt):        # すでにこのソフトが動いていれば、その画面を開くだけ
            if "--no-browser" not in args:
                open_ui("http://127.0.0.1:%d/%s" % (pt, page), app_mode)
            hard_exit()
    init_db()
    # 自動バックアップは取らない(手動の「データをバックアップ」、パッチ適用前、取り込み・復元の直前だけ)
    try:      # 「他のPCからの記入を許可」がONのときだけ、LANからの接続を受け付ける(OFFなら起動時のファイアウォール確認も出ない)
        host = "0.0.0.0" if get_settings().get("lan_enabled") == "1" and not CONFERENCE else "127.0.0.1"
    except Exception:
        host = "127.0.0.1"
    srv = None
    for pt in cands:
        try:
            srv = ThreadingHTTPServer((host, pt), Handler)
            port = pt
            break
        except OSError:
            continue
    if srv is None:
        raise OSError("使えるポートがありません(%s)" % ", ".join(str(c) for c in cands))
    url = "http://127.0.0.1:%d/%s" % (port, page)
    if "--no-browser" not in args:
        threading.Timer(0.6, open_ui, args=(url, app_mode)).start()
    if not CONFERENCE:      # 共有フォルダ方式: 受信箱の取り込みと名簿の書き出しを自動で行う
        threading.Thread(target=share_worker, daemon=True).start()
    if app_mode:  # ウィンドウを閉じたら自動終了 (専用ウィンドウが無い環境は通信が途絶えたら終了)
        started = time.time()

        def watchdog():
            while True:
                time.sleep(1)
                p = BROWSER[0]
                if p is not None:
                    if p.poll() is not None:
                        if time.time() - started < 15:   # 起動直後に終了=既存のウィンドウに引き継がれた場合。通信の有無で判断
                            BROWSER[0] = None
                        elif ENTRY and time.time() - last_admin_ping[0] < 30:
                            BROWSER[0] = None            # 記入ソフトを閉じたが、管理ソフトが使用中 → 管理ソフトが閉じるまで残す
                        else:
                            quit_app()
                elif last_ping[0] and time.time() - last_ping[0] > 180:
                    quit_app()
        threading.Thread(target=watchdog, daemon=True).start()
    label = "線量管理システム（学会発表用・架空データ）" if CONFERENCE else "線量管理システム"
    print(label + " 起動中: " + url + "  (終了: Ctrl+C)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()

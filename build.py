# -*- coding: utf-8 -*-
"""配布物を作成する (python build.py)
  dist/線量管理システム_セットアップ.exe        管理ソフト(線量・判定・医師確認)  ※職員データは同梱しない(--with-data のときだけ開発PCの data/dosimetry.db を同梱)
  dvd/                                           院内へ持ち込むDVD用フォルダ(セットアップ2つ+導入のご案内+ファイル確認値)
  dist/問診票記入ソフト_セットアップ.exe        記入ソフト(職員が問診票を記入。管理ソフトへ自動保存)
  dist/線量管理システム_パッチ_vX.Y.exe         インストール済みの管理ソフトを、データを消さずに新しい版へ更新
"""
import os
import re
import shutil
import sqlite3
import subprocess
import sys

os.chdir(os.path.dirname(os.path.abspath(__file__)))
# --inhouse : 院内導入用(屋号を出さない版)。販売用の dist\ と dvd\ は、そのまま残し、dist_院内\ と 院内導入用\ に作る
#   --company=表記  開発元の表示(既定: 表示しない)
EDITION = "inhouse" if "--inhouse" in sys.argv else ""
INHOUSE_COMPANY = ""      # 院内版は、開発元を表示しない(必要なら --company=表記)
for _a in sys.argv:
    if _a.startswith("--company="):
        INHOUSE_COMPANY = _a.split("=", 1)[1]
DOCS_ONLY = "--docs-only" in sys.argv          # exe は作り直さず、配布フォルダの、文書(導入のご案内・PDF・確認値)だけを、作り直す
DIST = "dist_院内" if EDITION else "dist"
WORK = "build_院内" if EDITION else "build"
OUTDVD = "院内導入用" if EDITION else "dvd"
DOCDIR = os.path.join("資料", "院内版") if EDITION else "資料"
ADMIN = "線量管理システム"
ENTRY = "問診票記入ソフト"


_src = open("app.py", encoding="utf-8").read()
VER = re.search(r'VERSION = "([^"]+)"', _src).group(1)
COMPANY = INHOUSE_COMPANY if EDITION else re.search(r'COMPANY = "([^"]*)"', _src).group(1)


def version_file(desc, exe_name):
    """exe のプロパティ(詳細)に出る、会社名・製品名・バージョンなどの情報"""
    nums = (tuple(int(x) for x in VER.split(".")) + (0, 0, 0, 0))[:4]
    s = lambda k, v: "StringStruct(u'%s', u'%s')" % (k, v)
    path = os.path.join("build_version_%s.txt" % abs(hash(exe_name)))
    with open(path, "w", encoding="utf-8") as f:
        f.write("""VSVersionInfo(
  ffi=FixedFileInfo(filevers=%s, prodvers=%s, mask=0x3f, flags=0x0, OS=0x40004, fileType=0x1, subtype=0x0, date=(0, 0)),
  kids=[
    StringFileInfo([StringTable(u'041104b0', [%s])]),
    VarFileInfo([VarStruct(u'Translation', [0x0411, 1200])])
  ]
)
""" % (nums, nums, ", ".join([s("CompanyName", COMPANY), s("FileDescription", desc), s("FileVersion", VER),
                              s("InternalName", exe_name), s("LegalCopyright", u"" if EDITION else u"© 2026 " + COMPANY),
                              s("OriginalFilename", exe_name + ".exe"), s("ProductName", desc), s("ProductVersion", VER)])))
    return path


if EDITION:
    import atexit as _atexit
    _orig = {}
    for _f in ("app.py", "installer.py"):
        _orig[_f] = open(_f, encoding="utf-8").read()
        _new = re.sub(r'COMPANY = "[^"]*"', 'COMPANY = "%s"' % INHOUSE_COMPANY, _orig[_f], count=1)
        assert 'COMPANY = "' in _orig[_f]
        open(_f, "w", encoding="utf-8").write(_new)
    def _restore():
        for _f, _s in _orig.items():
            open(_f, "w", encoding="utf-8").write(_s)
    _atexit.register(_restore)


def run(icon, *a):
    name = a[a.index("--name") + 1]
    desc = name.replace("_セットアップ", " セットアップ")
    subprocess.run([sys.executable, "-m", "PyInstaller", "--noconfirm", "--onefile", "--noconsole",
                    "--icon", icon, "--version-file", version_file(desc, name),
                    "--distpath", DIST, "--workpath", WORK, *a], check=True)


WITH_DATA = "--with-data" in sys.argv
ver = VER
if not DOCS_ONLY:
    for ico, script in (("icon.ico", "make_icon.py"), ("icon_entry.ico", "make_icon_entry.py")):
        if not os.path.exists(ico):
            subprocess.run([sys.executable, script], check=True)
    for d in (WORK, DIST, "payload_admin", "payload_entry", "payload_patch"):
        shutil.rmtree(d, ignore_errors=True)
    import atexit, glob
    atexit.register(lambda: [os.remove(p) for p in glob.glob("build_version_*.txt")])
    data_files = ["--add-data", "static;static"]
    run("icon.ico", "--name", ADMIN, *data_files, "app.py")            # 1) 管理ソフト本体
    run("icon_entry.ico", "--name", ENTRY, *data_files, "app.py")      # 2) 記入ソフト本体(同じコードを記入画面で起動)
    for pdir, name, product in (("payload_admin", ADMIN, "admin"), ("payload_entry", ENTRY, "entry")):
        os.makedirs(pdir)
        shutil.copy(os.path.join(DIST, name + ".exe"), os.path.join(pdir, name + ".exe"))
        with open(os.path.join(pdir, "product.txt"), "w", encoding="utf-8") as f:
            f.write(product)
    WITH_DATA = "--with-data" in sys.argv                               # 既定は職員データを同梱しない(空の状態で入る)。開発用の確認のときだけ指定
    if WITH_DATA and os.path.exists(os.path.join("data", "dosimetry.db")):
        s = sqlite3.connect(os.path.join("data", "dosimetry.db"))
        d = sqlite3.connect(os.path.join("payload_admin", "dosimetry.db"))
        s.backup(d)
        d.close()
        s.close()
    ver = re.search(r'VERSION = "([^"]+)"', open("app.py", encoding="utf-8").read()).group(1)
    os.makedirs("payload_patch")                                         # パッチ: 管理ソフト+記入ソフトの本体だけ(データは含めない)
    for name in (ADMIN, ENTRY):
        shutil.copy(os.path.join(DIST, name + ".exe"), os.path.join("payload_patch", name + ".exe"))
    with open(os.path.join("payload_patch", "version.txt"), "w", encoding="utf-8") as f:
        f.write(ver)
    run("icon.ico", "--name", ADMIN + "_パッチ_v" + ver, "--add-data", "payload_patch;payload", "patch.py")
    run("icon.ico", "--name", ADMIN + "_セットアップ", "--add-data", "payload_admin;payload", "installer.py")
    run("icon_entry.ico", "--name", ENTRY + "_セットアップ", "--add-data", "payload_entry;payload", "installer.py")
    for pdir in ("payload_admin", "payload_entry", "payload_patch"):
        shutil.rmtree(pdir, ignore_errors=True)
    for name in (ADMIN, ENTRY):
        os.remove(os.path.join(DIST, name + ".exe"))                  # 配布物はセットアップのみ
    print("\n完了: %s\\%s_セットアップ.exe / %s\\%s_セットアップ.exe / %s\\%s_パッチ_v%s.exe" % (DIST, ADMIN, DIST, ENTRY, DIST, ADMIN, ver))

# ---- DVD(院内への持ち込み用)フォルダ: dvd\ を作る。職員データは含まない ----
if not WITH_DATA:
    import hashlib
    company = COMPANY
    shutil.rmtree(OUTDVD, ignore_errors=True)
    os.makedirs(OUTDVD)
    files = ["%s_セットアップ.exe" % ADMIN, "%s_セットアップ.exe" % ENTRY]
    for f in files:
        shutil.copy(os.path.join(DIST, f), os.path.join(OUTDVD, f))
    docs = [f for f in ("導入手順書.pdf", "使い方ガイド.pdf") if os.path.exists(os.path.join(DOCDIR, f))]
    for f in docs:
        shutil.copy(os.path.join(DOCDIR, f), os.path.join(OUTDVD, f))
    sums = []
    for f in files + docs:
        h = hashlib.sha256(open(os.path.join(OUTDVD, f), "rb").read()).hexdigest()
        sums.append("%s  %s" % (h, f))
    guide = """%(ADMIN)s Ver %(ver)s  導入のご案内
%(company_line)s連絡先: %(contact)s

【このディスクの内容】
  %(ADMIN)s_セットアップ.exe    管理ソフト(線量の入力・判定・医師確認)
  %(ENTRY)s_セットアップ.exe    記入ソフト(職員が問診票を記入)
  導入手順書.pdf                    院内の情報システム担当の方へ(インストール・ネットワーク・バックアップ)
  使い方ガイド.pdf                  管理者・職員の方へ(毎年の健診の流れと、画面の使い方)
  ファイル確認値.txt                各ファイルの SHA-256。PowerShell で
                                    Get-FileHash <ファイル名> を実行して一致を確認できます

【用途】
  放射線業務従事者の線量管理と、健康診断(問診票・血液検査対象者)の判定・記録。

【導入について】
  ・管理者権限は不要です。使うユーザーのアカウントに入ります。
  ・プログラムの場所: %%LOCALAPPDATA%%\\Programs\\<ソフト名>
  ・データの保存場所: %%LOCALAPPDATA%%\\%(ADMIN)s\\data  (データは院内のPCにだけ残ります)
  ・外部のネットワークへの通信はありません。院内LANでの使用は、設定で有効にした場合のみです。
  ・このディスクに、職員の氏名・線量などのデータは入っていません(空の状態で入ります)。
  ・アンインストール後も、データは残ります(削除は選択式)。

【バックアップ】
  ・起動時に自動でバックアップします(データの保存場所の backups フォルダ)。
  ・管理画面の「データをバックアップ」で、いつでも保存できます。
  ・「バックアップから復元」で、保存したファイル(.db)を指定して戻せます。

【ご注意】
  ・このソフトの実行ファイルには、電子署名が付いていません。Windows の画面や
    ウイルス対策ソフトで警告が出る場合があります。ファイル確認値で一致を確認のうえ、
    院内の手順に従って許可してください。
""" % {"ADMIN": ADMIN, "ENTRY": ENTRY, "ver": ver, "company_line": ("開発元: %s\n" % company) if company else "", "contact": ("放射線科　担当者（　　　　　　　）" if EDITION else "info@alder-systems.jp")}
    with open(os.path.join(OUTDVD, "導入のご案内.txt"), "w", encoding="utf-8-sig") as f:
        f.write(guide)
    with open(os.path.join(OUTDVD, "ファイル確認値.txt"), "w", encoding="utf-8-sig") as f:
        f.write("\n".join(sums) + "\n")
    print("配布用フォルダ: %s\\ (職員データなし)" % OUTDVD)




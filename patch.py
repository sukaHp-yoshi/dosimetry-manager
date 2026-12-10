# -*- coding: utf-8 -*-
"""線量管理システム パッチ適用プログラム

すでにインストール済みの管理ソフトを、データ(線量・職員・問診票など)を一切消さずに、新しい版へ入れ替える。
  - プログラム(exe)だけを入れ替える。データフォルダ(%LOCALAPPDATA%\\線量管理システム\\data)には触れない
  - 適用の直前に、データを自動でバックアップする(data\\backups\\ ... before-patch.db)
  - 問題が起きたときは、元のプログラムに自動で戻す
オプション: --silent (確認なし)
"""
import os
import shutil
import sqlite3
import subprocess
import sys
import time
import urllib.request
import winreg
from datetime import datetime

NAME = "線量管理システム"
ENTRY = "問診票記入ソフト"
LOCAL = os.environ.get("LOCALAPPDATA", os.path.expanduser("~"))
INSTALL_DIR = os.path.join(LOCAL, "Programs", NAME)
ENTRY_DIR = os.path.join(LOCAL, "Programs", ENTRY)
DATA_DIR = os.path.join(LOCAL, NAME, "data")
REG_KEY = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\\" + NAME
SILENT = "--silent" in sys.argv
BASE = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
PAYLOAD = os.path.join(BASE, "payload")


def _tk():
    import tkinter as tk
    r = tk.Tk()
    r.withdraw()
    r.attributes("-topmost", True)
    return r


def ask(title, msg):
    if SILENT:
        return True
    from tkinter import messagebox
    r = _tk()
    ok = messagebox.askyesno(title, msg, parent=r)
    r.destroy()
    return ok


def info(title, msg, error=False):
    if SILENT:
        print(msg)
        return
    from tkinter import messagebox
    r = _tk()
    (messagebox.showerror if error else messagebox.showinfo)(title, msg, parent=r)
    r.destroy()


def installed_dir():
    if os.path.exists(os.path.join(INSTALL_DIR, NAME + ".exe")):
        return INSTALL_DIR
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, REG_KEY) as k:
            d = winreg.QueryValueEx(k, "InstallLocation")[0]
            if os.path.exists(os.path.join(d, NAME + ".exe")):
                return d
    except OSError:
        pass
    return None


def current_version():
    try:                                    # 起動中ならアプリ自身に聞く
        with urllib.request.urlopen("http://127.0.0.1:8765/api/ping", timeout=1) as r:
            import json
            return json.loads(r.read()).get("version") or ""
    except Exception:
        pass
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, REG_KEY) as k:
            return winreg.QueryValueEx(k, "DisplayVersion")[0]
    except OSError:
        return ""


def stop_app(exe_name):
    try:
        req = urllib.request.Request("http://127.0.0.1:8765/api/shutdown", data=b"{}", method="POST",
                                     headers={"Content-Type": "application/json"})
        urllib.request.urlopen(req, timeout=2).read()
        time.sleep(2.0)
    except Exception:
        pass
    subprocess.run(["taskkill", "/F", "/T", "/IM", exe_name], capture_output=True, creationflags=0x08000000)
    time.sleep(0.8)


def backup_data():
    db = os.path.join(DATA_DIR, "dosimetry.db")
    if not os.path.exists(db):
        return ""
    os.makedirs(os.path.join(DATA_DIR, "backups"), exist_ok=True)
    dst = os.path.join(DATA_DIR, "backups", "dosimetry_%s_before-patch.db" % datetime.now().strftime("%Y%m%d_%H%M%S"))
    s = sqlite3.connect(db)
    d = sqlite3.connect(dst)
    s.backup(d)
    d.close()
    s.close()
    return dst


def swap(new_path, target):
    """target を new_path で入れ替える。失敗したら元に戻す"""
    old = target + ".old"
    if os.path.exists(old):
        os.remove(old)
    had = os.path.exists(target)
    if had:
        os.replace(target, old)
    try:
        shutil.copy2(new_path, target)
    except Exception:
        if had:
            os.replace(old, target)
        raise
    if os.path.exists(old):                   # 1世代だけ残す(*.bak)
        bak = target + ".bak"
        if os.path.exists(bak):
            os.remove(bak)
        os.replace(old, bak)


def main():
    new_ver = open(os.path.join(PAYLOAD, "version.txt"), encoding="utf-8").read().strip()
    inst = installed_dir()
    if not inst:
        info(NAME + " パッチ", "管理ソフトがインストールされていません。\n先に「%s_セットアップ.exe」でインストールしてください。\n（このパッチはデータを引き継ぐための更新用です）" % NAME, True)
        return 1
    cur = current_version() or "不明"
    if not ask(NAME + " パッチの適用",
               "管理ソフトを新しい版に更新します。\n\n現在の版: %s\n更新後の版: %s\n\n"
               "・入力済みのデータ（線量・職員・問診票など）は消えません\n・更新の前に、データを自動でバックアップします\n"
               "・起動中の場合は、自動で終了します\n\nよろしいですか？" % (cur, new_ver)):
        return 0
    bk = backup_data()
    stop_app(NAME + ".exe")
    swap(os.path.join(PAYLOAD, NAME + ".exe"), os.path.join(inst, NAME + ".exe"))
    # 記入ソフト: 管理ソフトと同じ場所に置く(共有フォルダの準備でコピーされる) / 別途インストール済みならそちらも更新
    ent_new = os.path.join(PAYLOAD, ENTRY + ".exe")
    if os.path.exists(ent_new):
        shutil.copy2(ent_new, os.path.join(inst, ENTRY + ".exe"))
        if os.path.exists(os.path.join(ENTRY_DIR, ENTRY + ".exe")):
            stop_app(ENTRY + ".exe")
            swap(ent_new, os.path.join(ENTRY_DIR, ENTRY + ".exe"))
    try:
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, REG_KEY) as k:
            winreg.SetValueEx(k, "DisplayVersion", 0, winreg.REG_SZ, new_ver)
    except OSError:
        pass
    if SILENT:
        print("patched %s -> %s" % (cur, new_ver))
        return 0
    msg = "更新が完了しました。（%s → %s）\nデータはそのまま残っています。" % (cur, new_ver)
    if bk:
        msg += "\n\n更新前のバックアップ:\n" + bk
    info(NAME + " パッチ", msg)
    if ask(NAME, "今すぐ管理ソフトを起動しますか？"):
        subprocess.Popen([os.path.join(inst, NAME + ".exe")], cwd=inst)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:  # noqa
        info(NAME + " パッチ", "更新に失敗しました。元の状態のままです。\n\n%s" % e, True)
        sys.exit(1)

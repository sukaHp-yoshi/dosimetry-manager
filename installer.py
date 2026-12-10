# -*- coding: utf-8 -*-
"""線量管理システム インストーラ兼アンインストーラ (管理者権限不要)

build.bat で exe 化。アプリ本体(payload)を同梱し、
  インストール先: %LOCALAPPDATA%\\Programs\\線量管理システム
  データ保存先:   %LOCALAPPDATA%\\線量管理システム\\data  (アンインストールしても残す)
オプション: --silent (確認なし) / --uninstall
"""
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
import winreg



def _product():
    """このセットアップが入れるもの: admin=線量管理システム(管理ソフト) / entry=問診票記入ソフト"""
    b = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
    try:
        with open(os.path.join(b, "payload", "product.txt"), encoding="utf-8") as f:
            return f.read().strip() or "admin"
    except OSError:
        return "admin"


PRODUCT = _product()
NAME = "問診票記入ソフト" if PRODUCT == "entry" else "線量管理システム"
DATA_NAME = "線量管理システム"          # 記入ソフトも同じPCの管理ソフトのデータを使う
VERSION = "4.19"
COMPANY = ""          # 開発元。app.py の COMPANY・画面左下・ホームページと同じ表記にする
APP_EXE = NAME + ".exe"
UNINST_EXE = "アンインストール.exe"
LOCAL = os.environ.get("LOCALAPPDATA", os.path.expanduser("~"))
INSTALL_DIR = os.path.join(LOCAL, "Programs", NAME)
DATA_DIR = os.path.join(LOCAL, DATA_NAME)
REG_KEY = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\\" + NAME
def _shell_folder(csidl):
    """Windows に、特別なフォルダの場所を聞く(OneDrive に移されたデスクトップでも、正しい場所が分かる)"""
    try:
        import ctypes
        buf = ctypes.create_unicode_buffer(260)
        if ctypes.windll.shell32.SHGetFolderPathW(None, csidl, None, 0, buf) == 0 and buf.value:
            return buf.value
    except Exception:
        pass
    return ""


def real_desktop():
    """本当のデスクトップの場所。ふつうのとき(ユーザーフォルダが、Windowsの認識と同じ)は、Windowsに聞いた場所。
    動作確認などで、ユーザーフォルダを、置き換えているときは、そのフォルダの Desktop"""
    home = os.path.expanduser("~")
    prof = _shell_folder(0x28)        # CSIDL_PROFILE
    desk = _shell_folder(0x10)        # CSIDL_DESKTOPDIRECTORY
    if desk and (not prof or os.path.normcase(os.path.normpath(prof)) == os.path.normcase(os.path.normpath(home))):
        return desk
    return os.path.join(home, "Desktop")


DESKTOP = real_desktop()
DESKTOP_ALT = os.path.join(os.path.expanduser("~"), "Desktop")      # 古い版が作った場所(消すときだけ使う)
STARTMENU = os.path.join(os.environ.get("APPDATA", ""), r"Microsoft\Windows\Start Menu\Programs")
SILENT = "--silent" in sys.argv


def ask(title, msg):
    if SILENT:
        return True
    import tkinter as tk
    from tkinter import messagebox
    r = tk.Tk()
    r.withdraw()
    r.attributes("-topmost", True)
    ok = messagebox.askyesno(title, msg, parent=r)
    r.destroy()
    return ok


def info(title, msg, error=False):
    if SILENT:
        print(msg)
        return
    import tkinter as tk
    from tkinter import messagebox
    r = tk.Tk()
    r.withdraw()
    r.attributes("-topmost", True)
    (messagebox.showerror if error else messagebox.showinfo)(title, msg, parent=r)
    r.destroy()


def stop_running_app():
    if PRODUCT == "entry":     # 記入ソフトの入れ替え: 管理ソフト(同じPCで使用中かも)は止めない
        subprocess.run(["taskkill", "/F", "/T", "/IM", APP_EXE], capture_output=True, creationflags=0x08000000)
        time.sleep(0.5)
        return
    try:
        with urllib.request.urlopen("http://127.0.0.1:8765/api/ping", timeout=1):
            pass
        req = urllib.request.Request("http://127.0.0.1:8765/api/shutdown", data=b"{}", method="POST",
                                     headers={"Content-Type": "application/json"})
        urllib.request.urlopen(req, timeout=2).read()
        time.sleep(1.2)
    except Exception:
        pass
    # 応答しない/古い版が残っている場合に備え、アプリ本体を強制終了(入れ替えできるように)
    subprocess.run(["taskkill", "/F", "/T", "/IM", APP_EXE], capture_output=True, creationflags=0x08000000)
    time.sleep(0.5)


WARNINGS = []         # 導入は終わったが、できなかったこと(ショートカットなど)。完了画面に出す

if "LOG" not in globals():
    LOG = os.path.join(os.environ.get("TEMP") or LOCAL, NAME + "_セットアップ.log")


def _log(msg):
    try:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write("%s  %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg))
    except OSError:
        pass


def make_shortcut(path, target, workdir, icon):
    """ショートカットを作る。作れたら、その場所を返す。作れなければ None(導入は、止めない)。
    1) 通常のショートカット(.lnk): PowerShell。 2) それができない環境(PowerShellの制限など)では、.url 形式で作る"""
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
    except OSError as e:
        _log("ショートカットの置き場所を作れません: %s: %r" % (path, e))
        return None
    ps = ("$s=(New-Object -ComObject WScript.Shell).CreateShortcut('%s');"
          "$s.TargetPath='%s';$s.WorkingDirectory='%s';$s.IconLocation='%s,0';$s.Save()") % (
        path.replace("'", "''"), target.replace("'", "''"), workdir.replace("'", "''"), icon.replace("'", "''"))
    try:
        r = subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, text=True, timeout=60, creationflags=0x08000000)
        if r.returncode == 0 and os.path.exists(path):
            return path
        _log("ショートカット(.lnk)を作れませんでした: 終了コード=%s %s" % (r.returncode, (r.stderr or r.stdout or "").strip()[:300]))
    except Exception as e:  # noqa
        _log("ショートカット(.lnk)の作成で例外: %r" % (e,))
    url = os.path.splitext(path)[0] + ".url"
    try:
        # 日本語の名前のフォルダでも動くように、URL は、文字をそのまま書く(パーセント符号にすると、開けない。実機で確認済み)
        body = "[InternetShortcut]\r\nURL=file:///%s\r\nIconFile=%s\r\nIconIndex=0\r\n" % (target.replace("\\", "/").replace(" ", "%20"), icon)
        try:
            data = body.encode("cp932")
        except UnicodeEncodeError:
            data = body.encode("utf-8")
        with open(url, "wb") as f:
            f.write(data)
        _log("代わりに、.url 形式のショートカットを作りました: %s" % url)
        return url
    except Exception as e:  # noqa
        _log("ショートカット(.url)も作れませんでした: %r" % (e,))
        return None


def setup_server_file(url_text=None):
    """記入ソフト: 管理ソフトが別のPCにある場合の接続先を設定(同じPCなら空欄のまま)。
    url_text: セットアップ画面で入力済みのときの値(None なら、従来どおり引数または入力ダイアログ)"""
    f = os.path.join(INSTALL_DIR, "問診票記入_接続先.txt")
    url = ""
    for i, a in enumerate(sys.argv):
        if a == "--server" and i + 1 < len(sys.argv):
            url = sys.argv[i + 1]
    if url_text is not None:
        url = url_text.strip()
    elif not url and not SILENT and not os.path.exists(f):
        import tkinter as tk
        from tkinter import simpledialog
        r = tk.Tk()
        r.withdraw()
        r.attributes("-topmost", True)
        url = simpledialog.askstring(
            NAME + " 接続先",
            "管理ソフトが【別のPC】にある場合は、そのPCのアドレスを入力してください。\n例: http://192.168.1.10:8765\n\n"
            "管理ソフトと同じPCで使う場合は、空欄のまま［OK］を押してください。", parent=r) or ""
        r.destroy()
    if url:
        with open(f, "w", encoding="utf-8") as fh:
            fh.write(url.strip() + "\n")


def _payload_dir():
    base = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
    return os.path.join(base, "payload")


def do_install(step, server_url=None):
    """インストール本体。step(進み具合0-100, 説明) を各段階で呼ぶ。戻り値: 起動するexeのパス"""
    pdir = _payload_dir()
    payload = os.path.join(pdir, APP_EXE)
    step(5, "実行中のアプリを終了しています…")
    stop_running_app()
    step(25, "プログラムをコピーしています…")
    os.makedirs(INSTALL_DIR, exist_ok=True)
    shutil.copy2(payload, os.path.join(INSTALL_DIR, APP_EXE))
    shutil.copy2(sys.executable, os.path.join(INSTALL_DIR, UNINST_EXE))   # 自分自身をアンインストーラとして配置
    exe = os.path.join(INSTALL_DIR, APP_EXE)
    step(55, "データの保存先を準備しています…")
    seed = os.path.join(pdir, "dosimetry.db")                   # 同梱の初期データ(あれば)
    db_dir = os.path.join(DATA_DIR, "data")
    if PRODUCT == "entry":
        setup_server_file(server_url)
    elif os.path.exists(seed) and not os.path.exists(os.path.join(db_dir, "dosimetry.db")):
        os.makedirs(db_dir, exist_ok=True)                       # 既存データがある場合は上書きしない
        shutil.copy2(seed, os.path.join(db_dir, "dosimetry.db"))
    step(70, "ショートカットを作成しています…")
    WARNINGS[:] = []
    if not make_shortcut(os.path.join(DESKTOP, NAME + ".lnk"), exe, INSTALL_DIR, exe):
        WARNINGS.append("デスクトップのショートカットを作れませんでした。")
    if not make_shortcut(os.path.join(STARTMENU, NAME + ".lnk"), exe, INSTALL_DIR, exe):
        WARNINGS.append("スタートメニューのショートカットを作れませんでした。")
    step(90, "アプリの一覧に登録しています…")
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, REG_KEY) as k:
        for n, v in (("DisplayName", NAME), ("DisplayVersion", VERSION), ("Publisher", COMPANY),
                     ("InstallLocation", INSTALL_DIR), ("DisplayIcon", exe),
                     ("UninstallString", '"%s" --uninstall' % os.path.join(INSTALL_DIR, UNINST_EXE))):
            if n == "Publisher" and not v:       # 院内版: 開発元を表示しない
                continue
            winreg.SetValueEx(k, n, 0, winreg.REG_SZ, v)
        winreg.SetValueEx(k, "NoModify", 0, winreg.REG_DWORD, 1)
    step(100, "完了しました。")
    return exe


def install_window():
    """インストール画面(確認 → 進行 → 完了)。戻り値: 終了コード"""
    import queue
    import threading
    import tkinter as tk
    from tkinter import ttk

    DEEP, ACC, BG, INK, SUB = "#0c2f33", "#4fc3b8", "#f6f8f9", "#14202b", "#55646f"
    root = tk.Tk()
    root.title(NAME + " セットアップ")
    W, H = 520, 430
    root.geometry("%dx%d+%d+%d" % (W, H, (root.winfo_screenwidth() - W) // 2, (root.winfo_screenheight() - H) // 3))
    root.resizable(False, False)
    root.configure(bg=BG)
    root.attributes("-topmost", True)
    root.after(400, lambda: root.attributes("-topmost", False))
    font = ("Yu Gothic UI", 10)
    result = {"code": 0, "exe": "", "launch": tk.BooleanVar(value=True)}

    head = tk.Frame(root, bg=DEEP, height=78)
    head.pack(fill="x")
    head.pack_propagate(False)
    if COMPANY:
        tk.Label(head, text=COMPANY, bg=DEEP, fg=ACC, font=("Yu Gothic UI", 9, "bold")).pack(anchor="w", padx=22, pady=(14, 0))
    tk.Label(head, text="%s  Ver %s" % (NAME, VERSION), bg=DEEP, fg="#eaf5f4", font=("Yu Gothic UI", 15, "bold")).pack(anchor="w", padx=22, pady=(0 if COMPANY else 26, 0))

    body = tk.Frame(root, bg=BG)
    body.pack(fill="both", expand=True, padx=22, pady=16)
    foot = tk.Frame(root, bg=BG)
    foot.pack(fill="x", padx=22, pady=(0, 16))

    def clear():
        for w in list(body.winfo_children()) + list(foot.winfo_children()):
            w.destroy()

    def label(text, bold=False, sub=False, wrap=476, pady=(0, 6)):
        tk.Label(body, text=text, bg=BG, fg=SUB if sub else INK, justify="left", anchor="w", wraplength=wrap,
                 font=("Yu Gothic UI", 10, "bold") if bold else font).pack(anchor="w", pady=pady)

    server = tk.StringVar()

    def page_confirm():
        clear()
        label("%s をインストールします。" % NAME, bold=True, pady=(0, 10))
        label("インストール先", sub=True, pady=(0, 0))
        label(INSTALL_DIR, pady=(0, 8))
        label("データの保存先（アンインストールしても残せます）", sub=True, pady=(0, 0))
        label(os.path.join(DATA_DIR, "data"), pady=(0, 8))
        label("デスクトップとスタートメニューにショートカットを作成します。管理者権限は不要です。", sub=True)
        if PRODUCT == "entry":
            label("管理ソフトが【別のPC】にある場合は、そのPCのアドレスを入力してください（同じPCなら空欄）", sub=True, pady=(8, 2))
            tk.Entry(body, textvariable=server, font=font, relief="solid", bd=1).pack(fill="x", ipady=3)
            label("例: http://192.168.1.10:8765", sub=True, pady=(2, 0))
        ttk.Button(foot, text="インストール", command=page_run).pack(side="right", padx=(8, 0), ipadx=10, ipady=2)
        ttk.Button(foot, text="キャンセル", command=root.destroy).pack(side="right", ipadx=6, ipady=2)

    q = queue.Queue()

    def page_run():
        clear()
        label("インストールしています…", bold=True, pady=(8, 14))
        bar = ttk.Progressbar(body, length=476, maximum=100, mode="determinate")
        bar.pack(anchor="w")
        msg = tk.Label(body, text="準備しています…", bg=BG, fg=SUB, font=font, anchor="w")
        msg.pack(anchor="w", pady=(8, 0))
        root.protocol("WM_DELETE_WINDOW", lambda: None)       # 実行中は閉じさせない

        server_url = server.get()                              # 画面の値は、メインスレッドで読む

        def work():
            try:
                result["exe"] = do_install(lambda p, t: q.put(("step", p, t)), server_url)
                q.put(("done", 0, ""))
            except Exception as e:  # noqa
                q.put(("error", 0, str(e)))

        def poll():
            try:
                while True:
                    kind, p, t = q.get_nowait()
                    if kind == "step":
                        bar["value"] = p
                        msg.config(text=t)
                    elif kind == "done":
                        return page_done()
                    else:
                        return page_error(t)
            except queue.Empty:
                pass
            root.after(80, poll)

        threading.Thread(target=work, daemon=True).start()
        poll()

    def page_done():
        root.protocol("WM_DELETE_WINDOW", root.destroy)
        clear()
        label("インストールが完了しました。", bold=True, pady=(8, 10))
        if WARNINGS:
            label("ショートカットは、一部、作れませんでした（導入そのものは、完了しています）。", sub=True)
            label("次のファイルから、起動できます：%s" % result["exe"], sub=True)
        else:
            label("デスクトップとスタートメニューの「%s」から起動できます。" % NAME, sub=True)
        if COMPANY:
            label("開発元: %s" % COMPANY, sub=True, pady=(0, 14))
        ttk.Checkbutton(body, text="今すぐ起動する", variable=result["launch"]).pack(anchor="w")

        def close():
            if result["launch"].get() and result["exe"]:
                subprocess.Popen([result["exe"]], cwd=INSTALL_DIR)
            root.destroy()
        ttk.Button(foot, text="閉じる", command=close).pack(side="right", ipadx=14, ipady=2)

    def page_error(text):
        root.protocol("WM_DELETE_WINDOW", root.destroy)
        result["code"] = 1
        clear()
        label("インストールに失敗しました。", bold=True, pady=(8, 10))
        label(text, sub=True, wrap=476)
        ttk.Button(foot, text="閉じる", command=root.destroy).pack(side="right", ipadx=14, ipady=2)

    page_confirm()
    root.mainloop()
    return result["code"]


def install():
    if not os.path.exists(os.path.join(_payload_dir(), APP_EXE)):
        info(NAME, "インストール用ファイルが見つかりません。", True)
        return 1
    if SILENT:
        do_install(lambda p, t: None)
        print("installed" + ("  (注意: " + " ".join(WARNINGS) + ")" if WARNINGS else ""))
        return 0
    return install_window()


def do_uninstall(delete_data, step):
    """アンインストール本体。delete_data=True で、保存したデータも削除する(管理ソフトのみ)"""
    step(10, "実行中のアプリを終了しています…")
    stop_running_app()
    step(35, "ショートカットを削除しています…")
    for p in [os.path.join(d, NAME + ext) for d in dict.fromkeys((DESKTOP, DESKTOP_ALT, STARTMENU)) for ext in (".lnk", ".url")]:
        try:
            os.remove(p)
        except OSError:
            pass
    step(60, "アプリの一覧から削除しています…")
    try:
        winreg.DeleteKey(winreg.HKEY_CURRENT_USER, REG_KEY)
    except OSError:
        pass
    if delete_data and PRODUCT == "admin" and os.path.isdir(DATA_DIR):
        step(80, "保存したデータを削除しています…")
        shutil.rmtree(DATA_DIR, ignore_errors=True)
    step(95, "プログラムを削除しています…")
    # 自分自身(実行中のexe)を含むフォルダは、終了後にcmdで削除する
    subprocess.Popen('cmd /c ping 127.0.0.1 -n 3 >nul & rmdir /s /q "%s"' % INSTALL_DIR,
                     shell=True, creationflags=0x08000000)
    step(100, "完了しました。")


def uninstall_window():
    """アンインストール画面(確認 → 進行 → 完了)。インストール画面と同じ見た目"""
    import queue
    import threading
    import tkinter as tk
    from tkinter import ttk

    DEEP, ACC, BG, INK, SUB = "#0c2f33", "#4fc3b8", "#f6f8f9", "#14202b", "#55646f"
    root = tk.Tk()
    root.title(NAME + " アンインストール")
    W, H = 520, 400
    root.geometry("%dx%d+%d+%d" % (W, H, (root.winfo_screenwidth() - W) // 2, (root.winfo_screenheight() - H) // 3))
    root.resizable(False, False)
    root.configure(bg=BG)
    root.attributes("-topmost", True)
    root.after(400, lambda: root.attributes("-topmost", False))
    font = ("Yu Gothic UI", 10)
    delete_var = tk.IntVar(value=0)

    head = tk.Frame(root, bg=DEEP, height=78)
    head.pack(fill="x")
    head.pack_propagate(False)
    if COMPANY:
        tk.Label(head, text=COMPANY, bg=DEEP, fg=ACC, font=("Yu Gothic UI", 9, "bold")).pack(anchor="w", padx=22, pady=(14, 0))
    tk.Label(head, text="%s  Ver %s" % (NAME, VERSION), bg=DEEP, fg="#eaf5f4", font=("Yu Gothic UI", 15, "bold")).pack(anchor="w", padx=22, pady=(0 if COMPANY else 26, 0))
    body = tk.Frame(root, bg=BG)
    body.pack(fill="both", expand=True, padx=22, pady=16)
    foot = tk.Frame(root, bg=BG)
    foot.pack(fill="x", padx=22, pady=(0, 16))

    def clear():
        for w in list(body.winfo_children()) + list(foot.winfo_children()):
            w.destroy()

    def label(text, bold=False, sub=False, pady=(0, 6)):
        tk.Label(body, text=text, bg=BG, fg=SUB if sub else INK, justify="left", anchor="w", wraplength=476,
                 font=("Yu Gothic UI", 10, "bold") if bold else font).pack(anchor="w", pady=pady)

    q = queue.Queue()

    def page_confirm():
        clear()
        label("%s をアンインストールします。" % NAME, bold=True, pady=(0, 10))
        label("デスクトップとスタートメニューのショートカット、プログラム、アプリの一覧の登録を削除します。", sub=True, pady=(0, 10))
        if PRODUCT == "admin" and os.path.isdir(DATA_DIR):
            label("保存した線量データ", bold=True, pady=(4, 4))
            ttk.Radiobutton(body, text="データを残す（再インストールで、引き続き使えます）", variable=delete_var, value=0).pack(anchor="w")
            ttk.Radiobutton(body, text="データも完全に削除する（元に戻せません）", variable=delete_var, value=1).pack(anchor="w", pady=(4, 0))
            label(os.path.join(DATA_DIR, "data"), sub=True, pady=(8, 0))
        ttk.Button(foot, text="アンインストール", command=page_run).pack(side="right", padx=(8, 0), ipadx=6, ipady=2)
        ttk.Button(foot, text="キャンセル", command=root.destroy).pack(side="right", ipadx=6, ipady=2)

    def page_run():
        remove = bool(delete_var.get())
        if remove:
            from tkinter import messagebox
            if not messagebox.askyesno(NAME, "保存した線量データも、完全に削除します。\n元に戻せません。よろしいですか？", parent=root):
                return
        clear()
        label("アンインストールしています…", bold=True, pady=(8, 14))
        bar = ttk.Progressbar(body, length=476, maximum=100, mode="determinate")
        bar.pack(anchor="w")
        msg = tk.Label(body, text="準備しています…", bg=BG, fg=SUB, font=font, anchor="w")
        msg.pack(anchor="w", pady=(8, 0))
        root.protocol("WM_DELETE_WINDOW", lambda: None)

        def work():
            try:
                do_uninstall(remove, lambda p, t: q.put(("step", p, t)))
                q.put(("done", 0, ""))
            except Exception as e:  # noqa
                q.put(("error", 0, str(e)))

        def poll():
            try:
                while True:
                    kind, p, t = q.get_nowait()
                    if kind == "step":
                        bar["value"] = p
                        msg.config(text=t)
                    elif kind == "done":
                        return page_done(remove)
                    else:
                        return page_end("アンインストールに失敗しました。", t)
            except queue.Empty:
                pass
            root.after(80, poll)

        threading.Thread(target=work, daemon=True).start()
        poll()

    def page_end(title, text=""):
        root.protocol("WM_DELETE_WINDOW", root.destroy)
        clear()
        label(title, bold=True, pady=(8, 10))
        if text:
            label(text, sub=True)
        ttk.Button(foot, text="閉じる", command=root.destroy).pack(side="right", ipadx=14, ipady=2)

    def page_done(removed):
        page_end("アンインストールが完了しました。",
                 ("保存したデータも削除しました。" if removed else "保存した線量データは、残してあります。再インストールで、引き続き使えます。")
                 if PRODUCT == "admin" else "線量管理システム（管理ソフト）のデータには、影響しません。")

    page_confirm()
    root.mainloop()
    return 0


def uninstall():
    if SILENT:
        do_uninstall(False, lambda p, t: None)
        print("uninstalled")
        return 0
    return uninstall_window()


if __name__ == "__main__":
    try:
        sys.exit(uninstall() if "--uninstall" in sys.argv else install())
    except Exception as e:  # noqa
        info(NAME, "処理に失敗しました:\n%s" % e, True)
        sys.exit(1)

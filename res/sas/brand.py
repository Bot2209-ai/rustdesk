#!/usr/bin/env python3
"""Apply SAS Remote branding and server settings before a build.

Runs in CI after checkout (submodules included). The server address and
public key come from environment variables (GitHub Actions secrets), so
they never live in the repository:

  RENDEZVOUS_SERVER  host of the self-hosted hbbs, e.g. remote.example.com
  RS_PUB_KEY         contents of id_ed25519.pub from the server
  APP_NAME           internal app name (no spaces), default SASRemote
  DISPLAY_NAME       name shown in Windows file properties, default "SAS Remote"
  COMPANY_NAME       company shown in Windows file properties
"""
import os
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SAS = ROOT / "res" / "sas"


def die(msg):
    print(f"::error::{msg}")
    sys.exit(1)


def sub(path, pattern, repl, count=1):
    p = ROOT / path
    text = p.read_text(encoding="utf-8")
    new, n = re.subn(pattern, repl, text, count=count)
    if n == 0:
        die(f"brand.py: pattern not found in {path}: {pattern}")
    p.write_text(new, encoding="utf-8")
    print(f"patched {path} ({n})")


def rs_str(s):
    return s.replace("\\", "\\\\").replace('"', '\\"')


def main():
    server = os.environ.get("RENDEZVOUS_SERVER", "").strip()
    key = os.environ.get("RS_PUB_KEY", "").strip()
    app = os.environ.get("APP_NAME", "").strip() or "SASRemote"
    display = os.environ.get("DISPLAY_NAME", "").strip() or "SAS Remote"
    company = os.environ.get("COMPANY_NAME", "").strip() or "SAS IT Services"
    if not server or not key:
        die("RENDEZVOUS_SERVER and RS_PUB_KEY secrets must be set")
    if not re.fullmatch(r"[A-Za-z0-9]+", app):
        die("APP_NAME must be letters and digits only")

    # Server, key and app name compiled into the client.
    cfg = "libs/hbb_common/src/config.rs"
    sub(cfg, r'pub const RENDEZVOUS_SERVERS: &\[&str\] = &\[[^\]]*\];',
        f'pub const RENDEZVOUS_SERVERS: &[&str] = &["{rs_str(server)}"];')
    sub(cfg, r'pub const RS_PUB_KEY: &str = "[^"]*";',
        f'pub const RS_PUB_KEY: &str = "{rs_str(key)}";')
    sub(cfg, r'APP_NAME: RwLock<String> = RwLock::new\("RustDesk"\.to_owned\(\)\)',
        f'APP_NAME: RwLock<String> = RwLock::new("{app}".to_owned())')

    # Without these the client falls back to RustDesk's own account server
    # (admin.rustdesk.com) for login, address book and heartbeats.
    api = os.environ.get("API_SERVER", "").strip() or f"https://{server}:8050"
    if not re.fullmatch(r"https?://[A-Za-z0-9.\-]+(:\d+)?", api):
        die("API_SERVER must look like https://host:8050")
    sub(cfg, r'PROD_RENDEZVOUS_SERVER: RwLock<String> = RwLock::new\("".to_owned\(\)\)',
        f'PROD_RENDEZVOUS_SERVER: RwLock<String> = RwLock::new("{rs_str(server)}".to_owned())')
    sub("src/common.rs", r'\n    "https://admin\.rustdesk\.com"\.to_owned\(\)\n\}',
        f'\n    "{api}".to_owned()\n}}')

    # Turns on the plan limits for unattended access.
    sub("src/hbbs_http/unattended.rs", r'const ACCOUNTS_SERVER: &str = "";',
        f'const ACCOUNTS_SERVER: &str = "{api}";')

    # Windows runner: default window/app name and file properties.
    sub("flutter/windows/runner/main.cpp", r'std::wstring app_name = L"RustDesk";',
        f'std::wstring app_name = L"{app}";')
    rc = "flutter/windows/runner/Runner.rc"
    sub(rc, r'VALUE "CompanyName", "[^"]*"', f'VALUE "CompanyName", "{company}"')
    sub(rc, r'VALUE "FileDescription", "[^"]*"', f'VALUE "FileDescription", "{display}"')
    sub(rc, r'VALUE "ProductName", "[^"]*"', f'VALUE "ProductName", "{display}"')
    sub(rc, r'VALUE "LegalCopyright", "[^"]*"',
        f'VALUE "LegalCopyright", "{company}. Based on RustDesk (AGPL-3.0)."')

    # Icons.
    copies = {
        "icon.ico": ["res/icon.ico", "res/tray-icon.ico",
                     "flutter/windows/runner/resources/app_icon.ico",
                     "flutter/assets/icon.ico"],
        "icon.png": ["res/icon.png", "res/mac-icon.png"],
        "32x32.png": ["res/32x32.png"],
        "128x128.png": ["res/128x128.png", "res/64x64.png"],
        "128x128@2x.png": ["res/128x128@2x.png"],
        "mac-tray-dark-x2.png": ["res/mac-tray-dark-x2.png", "res/mac-tray-light-x2.png"],
        "icon.svg": ["flutter/assets/icon.svg"],
    }
    for src, dsts in copies.items():
        for d in dsts:
            shutil.copyfile(SAS / src, ROOT / d)
            print(f"copied {src} -> {d}")

    # Android: app name, install id, launcher and notification icons.
    android_id = os.environ.get("ANDROID_APP_ID", "").strip() or "com.sasitservices.sasremote"
    if not re.fullmatch(r"[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+", android_id):
        die("ANDROID_APP_ID must look like com.example.app")
    sub("flutter/android/app/build.gradle", r'applicationId "com\.carriez\.flutter_hbb"',
        f'applicationId "{android_id}"')
    man = "flutter/android/app/src/main/AndroidManifest.xml"
    sub(man, r'android:label="RustDesk"', f'android:label="{display}"')
    sub(man, r'android:label="RustDesk Input"', f'android:label="{display} Input"')
    sub("flutter/android/app/src/main/res/values/strings.xml", r"RustDesk", display, count=0)
    sub("flutter/android/app/src/main/res/values/ic_launcher_background.xml",
        r'<color name="ic_launcher_background">#[0-9a-fA-F]+</color>',
        '<color name="ic_launcher_background">#111111</color>')
    res = ROOT / "flutter/android/app/src/main/res"
    for d in (SAS / "android").iterdir():
        for f in d.iterdir():
            shutil.copyfile(f, res / d.name / f.name)
    print("copied Android icons")

    print(f"Branding applied: app={app}, server={server}")


if __name__ == "__main__":
    main()

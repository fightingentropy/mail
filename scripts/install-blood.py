#!/usr/bin/env python3
"""Check the packaged Mail client and publish it on the destination volume."""
import argparse
import ctypes
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
BUILT = ROOT/"blood/dist/Mail.app"
APP = Path("/Applications/Mail.app")
ID = "org.erlin.mail"


def identity(app):
    if app.is_symlink() or not app.is_dir():
        raise SystemExit(f"Refusing to update {app}")
    data = plistlib.loads((app/"Contents/Info.plist").read_bytes())
    if data["CFBundleIdentifier"] != ID or data["CFBundleExecutable"] != "mail":
        raise SystemExit(f"Refusing to replace an unrelated bundle at {app}")
    text = subprocess.check_output(["codesign", "-dv", app], text=True, stderr=subprocess.STDOUT)
    match = re.search(r"^TeamIdentifier=(.+)$", text, re.M)
    return match[1] if match else None


def verify(app):
    identity(app)
    subprocess.run(["codesign", "--verify", "--strict", "--deep", app], check=True)
    if not (app/"Contents/MacOS/mail").is_file():
        raise SystemExit("Missing executable")


def smoke(app):
    verify(app)
    exe = app/"Contents/MacOS/mail"
    with tempfile.TemporaryDirectory(prefix="mail-check.") as folder:
        env = dict(HOME=folder, CFFIXED_USER_HOME=folder, TMPDIR=folder+"/",
                   PATH="/usr/bin:/bin:/usr/sbin:/sbin", LANG="en_US.UTF-8")
        profile = Path(folder).resolve()
        rules = ('(version 1)(allow default)(deny network*)(deny file-write*)'
                 '(allow file-write* (subpath (param "WORK")) (literal "/dev/null"))')
        command = ["/usr/bin/sandbox-exec", "-D", f"WORK={profile.resolve()}", "-p", rules, exe]
        env.update(MAIL_BLOOD_TEST="1")
        screen = profile/"inbox.png"
        subprocess.run([*command,"--demo","--screenshot",screen],
                       env=env,cwd=profile,timeout=30,check=True)
        if not screen.is_file() or screen.stat().st_size<15000:
            raise SystemExit("Mail did not render the demo inbox")
        print(f"Passed isolated launch of {app}")


def exchange(source, dest, replace):
    # RENAME_EXCL avoids an unexpected overwrite on first install. RENAME_SWAP
    # holds the previous app in the staging directory until smoke tests pass.
    call = ctypes.CDLL(None, use_errno=True).renamex_np
    if call(os.fsencode(source), os.fsencode(dest), 2 if replace else 4):
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err), dest)


def publish(source, target):
    verify(source)
    if target == APP and identity(source) in (None, "", "not set"):
        raise SystemExit("Select a stable signing identity for installation")
    replace = os.path.lexists(target)
    if replace:
        old_team = identity(target)
        if target == APP:
            if identity(source) in (None, "", "not set") or old_team not in ("not set", identity(source)):
                raise SystemExit("The new app uses a different signing team")
            running = subprocess.check_output(["/bin/ps", "-axo", "comm="], text=True)
            if str(target/"Contents/MacOS/mail") in map(str.strip, running.splitlines()):
                raise SystemExit("Quit Mail after active operations finish and retry.")
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.parent.is_symlink():
        raise SystemExit("Refusing symlinked destination folder")
    scratch = Path(tempfile.mkdtemp(prefix=".mail-install.", dir=target.parent))
    stage = scratch/target.name
    recover = False
    try:
        subprocess.run(["/usr/bin/ditto", "--noextattr", "--noqtn", source, stage], check=True)
        verify(stage)
        exchange(stage, target, replace)
        try:
            smoke(target)
        except BaseException:
            recover = True
            if replace:
                exchange(stage, target, True)
            else:
                exchange(target, stage, False)
            recover = False
            raise
    finally:
        if recover:
            print(f"Rollback incomplete. Recovery bundle retained at {scratch}")
        else:
            shutil.rmtree(scratch)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", action="store_true", help="Publish to the project's dist directory")
    parser.add_argument("--install", action="store_true", help="Install in /Applications")
    args = parser.parse_args()
    smoke(BUILT)
    if args.dist:
        dist = ROOT/"dist"
        publish(BUILT, dist/BUILT.name)
    if args.install:
        publish(BUILT, APP)


if __name__ == "__main__":
    main()

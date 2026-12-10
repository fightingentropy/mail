#!/bin/bash
# Gives the web version the Gmail accounts the Mac app is signed in to.
#
# Reads Mail's Google OAuth client (oauth-client.json) and each Gmail
# account's refresh token from the login Keychain, and stores them as the
# Worker's GOOGLE_CLIENT and ACCOUNTS secrets; for an iCloud account, its
# IMAP user name and app-specific password. Nothing is printed or written to
# disk. macOS asks once per account before handing out a Keychain item.
#
# Run it again after adding an account on the Mac or signing in again.
set -euo pipefail

DATA="$HOME/Library/Application Support/org.erlin.mail"
[ -f "$DATA/oauth-client.json" ] || { echo "No $DATA/oauth-client.json: run 'mail auth' on the Mac first." >&2; exit 1; }
[ -f "$DATA/mail.sqlite3" ] || { echo "No mail database in $DATA." >&2; exit 1; }

exec python3 -I - "$DATA" <<'PY'
import json, subprocess, sys

data = sys.argv[1]
client = json.load(open(f"{data}/oauth-client.json"))
emails = subprocess.run(
    ["sqlite3", "-readonly", f"{data}/mail.sqlite3", "SELECT email FROM accounts ORDER BY id"],
    check=True, capture_output=True, text=True,
).stdout.split()

accounts = []
for email in emails:
    found = subprocess.run(
        ["security", "find-generic-password", "-s", "org.erlin.mail", "-a", email, "-w"],
        capture_output=True, text=True,
    )
    token = found.stdout.strip()
    if found.returncode != 0 or not token:
        print(f"  {email}: no Keychain item (or access refused), skipped")
        continue
    if token.startswith("{"):
        login = json.loads(token)
        accounts.append({"email": email, "icloud": {"user": login["user"], "password": login["password"]}})
        print(f"  {email}: iCloud, added")
        continue
    accounts.append({"email": email, "refresh_token": token})
    print(f"  {email}: Gmail, added")

if not accounts:
    sys.exit("No accounts to add.")

def put(name, value):
    body = json.dumps({"name": name, "type": "secret_text", "text": value})
    subprocess.run(["cf", "workers", "secrets", "update", name, "--worker", "mail", "--body", body],
                   check=True, stdout=subprocess.DEVNULL)
    print(f"Set {name}.")

put("GOOGLE_CLIENT", json.dumps({"client_id": client["client_id"], "client_secret": client["client_secret"]}))
put("ACCOUNTS", json.dumps(accounts))
print("Done. The Worker starts syncing within a minute; the first pass over 90 days takes a few minutes per account.")
PY

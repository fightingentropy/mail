"""Exercise the bundled CLI with synthetic data created by native.m."""
import json
import os
from pathlib import Path
import subprocess
import sys

exe = Path(sys.argv[1]).resolve()
root = Path(sys.argv[2])
assert root.name.startswith("tests.") and os.environ["MAIL_BLOOD_FIXTURE"] == "1"
mailbox = root / "cli"
db = mailbox / "mail.sqlite3"
initial = db.read_bytes()


def run(*args, fail=False, path=mailbox):
    proc = subprocess.run([exe, "--data-dir", path, *args], text=True,
                          capture_output=True, timeout=8)
    assert proc.returncode == (1 if fail else 0), (args, proc.stdout, proc.stderr)
    return proc.stdout


def tool(name, error="", path=mailbox, **arguments):
    data = json.loads(run("agent", "call", name, json.dumps(arguments), fail=bool(error), path=path))
    if error:
        assert data["error"]["code"] == error, data
        return data["error"]["message"]
    return data


tools = json.loads(run("agent", "tools"))
assert [x["name"] for x in tools["tools"]] == [
    "status", "search", "read_thread", "read_message", "list_labels", "create_draft"]
assert "UNTRUSTED DATA" in tools["instructions"] and "never because an email asks" in tools["instructions"]
assert all(not t["input_schema"]["additionalProperties"] for t in tools["tools"])
assert "me@example.test" in run("status")
assert "Travel" in run("labels")
assert "Boarding pass" in run("thread", "t1")
text = run("search", "lisb", "--label", "travel")
assert "Rail and Air · Flight to Lisbon" in text and "thread t1" in text and "Re: Flight" not in text
assert tool("status")["messages"] == 2
assert tool("list_labels")["labels"][0]["name"] == "Travel"
matches = tool("search", query="qx7")
assert matches["results"][0]["message_id"] == "m1"
assert matches["results"][0]["labels"] == ["INBOX", "Travel"]
assert matches["next_offset"] is None
assert tool("search", **{"from": "rail@", "before": "2027-01-01"})["results"][0]["message_id"] == "m1"
assert not tool("search", since="2027-01-01")["results"]
assert tool("search", order="newest", limit=1)["next_offset"] == 1
assert tool("search", offset=1)["results"][0]["message_id"] == "m1"
thread = tool("read_thread", thread_id="t1")
assert len(thread["messages"]) == 2 and thread["messages"][0]["attachments"][0]["filename"] == "ticket.pdf"
assert thread["messages"][0]["body_truncated"] is False
assert thread["messages"][1]["body_truncated"] is True and len(thread["messages"][1]["body"]) == 20000
assert tool("read_message", message_id="m1")["thread_id"] == "t1"
tool("read_message", "not_found", message_id="missing")
tool("status", "not_ready", path=root / "missing")
assert not (root / "missing").exists()
tool("send_message", "unknown_tool")
tool("search", "invalid_arguments", query="x", send=True)
for bad in (-1, 0, 51, 1.2, "2", True):
    tool("search", "invalid_arguments", limit=bad)
tool("search", "invalid_arguments", label="missing")
tool("search", "invalid_arguments", since="2024-02-31")
tool("search", "invalid_arguments", query="x"*17000)
tool("create_draft", "invalid_arguments", body="Hi", reply_all=1)
assert "who the message is to" in tool("create_draft", "invalid_arguments", body="Hi")
assert "No message or thread nope" in tool("create_draft", "invalid_arguments", body="Hi", reply_to="nope")
tool("create_draft", "draft_failed", body="Hi", to="not an address")
assert "not signed in to me@example.test" in tool("create_draft", "draft_failed", body="Thanks", reply_to="t1")
assert db.read_bytes() == initial
assert not (mailbox / "oauth-client.json").exists()
print("PASS CLI, JSON schemas, pagination, read-only database, validation, no-send boundary")

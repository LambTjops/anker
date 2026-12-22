#!/usr/bin/env python3
"""Claude Code SessionStart hook: this repo's STATUS.md and Nico's open dashboard notes.

Installed in each project repo as .claude/hooks/dashboard-notes.py by
projects-dashboard/deploy/notes-hook/install.py, and run at every session start
with the repo's full name:  dashboard-notes.py OWNER/REPO

A note is an open GitHub issue labelled "note", mostly written on the projects
dashboard (hub.onsnet.nz). Claude Code adds what a SessionStart hook prints
to the session's context, so every session in the repo starts out knowing them.

Reads through `gh api` only (works on alpha and in cloud sessions). Never blocks a
session: if gh is missing, signed out or offline, it prints nothing and exits 0.
"""

import json
import os
import shutil
import subprocess
import sys

FOOTER_MARK = "\n\n---\n_Added from the projects dashboard"
MAX_NOTE, MAX_REPLY, MAX_NOTES = 3000, 1500, 30


def gh_api(path):
    out = subprocess.run(["gh", "api", path], capture_output=True, text=True, timeout=15)
    if out.returncode != 0:
        raise RuntimeError(out.stderr.strip()[:200])
    return json.loads(out.stdout)


def status_reminder():
    """Remind the session to keep STATUS.md (the project's card on the hub) current."""
    root = os.environ.get("CLAUDE_PROJECT_DIR") or os.getcwd()
    path = os.path.join(root, "STATUS.md")
    try:
        with open(path, encoding="utf-8") as f:
            current = f.read().strip()[:1500]
    except OSError:
        current = ""
    lines = ["## This project's STATUS.md", "",
             "The projects hub shows this project's card from STATUS.md (format in CLAUDE.md, "
             "\"Keep STATUS.md current\"). Update it before you finish if this session changes "
             "what's happening, what's next or what waits on Nico."]
    lines += ["", "Current STATUS.md:", "", current] if current else ["", "There is no STATUS.md yet: create one."]
    print("\n".join(lines) + "\n")


def main():
    status_reminder()
    if len(sys.argv) != 2 or not shutil.which("gh"):
        return
    repo = sys.argv[1]
    issues = gh_api(f"repos/{repo}/issues?labels=note&state=open&per_page={MAX_NOTES}&sort=created&direction=asc")
    notes = [i for i in issues if isinstance(i, dict) and "pull_request" not in i]
    if not notes:
        return
    lines = [
        "## Open notes from Nico for this project",
        "",
        "Nico left these notes on his projects dashboard for whenever this project is worked on next.",
        f'They are open GitHub issues in {repo} with the label "note". Take them into account in this session:',
        "mention any that affect the work you're asked to do, and follow them unless he says otherwise now.",
        f'When you have acted on a note, reply with what you did (gh api repos/{repo}/issues/N/comments -f body="...")',
        f"and close it (gh api -X PATCH repos/{repo}/issues/N -f state=closed). Leave notes you haven't acted on open.",
        "",
    ]
    for n in notes:
        body = (n.get("body") or "").split(FOOTER_MARK)[0].strip()[:MAX_NOTE]
        lines += [f"### #{n['number']} {n.get('title', '')} ({(n.get('created_at') or '')[:10]})", n.get("html_url", ""), "", body]
        if n.get("comments"):
            for c in gh_api(f"repos/{repo}/issues/{n['number']}/comments?per_page=50"):
                who = (c.get("user") or {}).get("login", "someone")
                lines.append(f"- Reply from {who} on {(c.get('created_at') or '')[:10]}: {(c.get('body') or '').strip()[:MAX_REPLY]}")
        lines.append("")
    print("\n".join(lines))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass  # a broken hook must never stop a session from starting
    sys.exit(0)

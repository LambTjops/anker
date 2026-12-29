#!/usr/bin/env python3
"""Claude Code SessionStart hook: this repo's STATUS.md and Nico's open dashboard notes.

Installed in each project repo as .claude/hooks/dashboard-notes.py by
onsnet-hub/deploy/notes-hook/install.py, and run at every session start
with the repo's full name:  dashboard-notes.py OWNER/REPO

A note is an open GitHub issue labelled "note", mostly written on the projects
dashboard (hub.onsnet.nz). Claude Code adds what a SessionStart hook prints
to the session's context, so every session in the repo starts out knowing them.

Only notes and replies written by the repo owner's account are shown, framed as
requests to confirm, so a stranger's comment on a public repo can't steer a session.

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
# Only notes and replies from the repo owner (Nico) reach a session: see is_nicos().
TRUSTED = {"OWNER"}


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
             "\"Keep STATUS.md current\"). Read any notes from Nico below before you change "
             "anything. At the end of every change you commit, update STATUS.md too, so the hub "
             "stays true; the hub flags a STATUS.md that is older than the latest commits."]
    lines += ["", "Current STATUS.md:", "", current] if current else ["", "There is no STATUS.md yet: create one."]
    print("\n".join(lines) + "\n")


def is_nicos(item):
    """True when Nico wrote it: the repo owner's own account. Notes made on the hub are
    created with his token, so they count. Anyone else's issue or reply is left out,
    because in a public repo any GitHub user can reply on an open issue."""
    return isinstance(item, dict) and item.get("author_association") in TRUSTED


def main():
    status_reminder()
    if len(sys.argv) != 2 or not shutil.which("gh"):
        return
    repo = sys.argv[1]
    issues = gh_api(f"repos/{repo}/issues?labels=note&state=open&per_page={MAX_NOTES}&sort=created&direction=asc")
    notes = [i for i in issues if isinstance(i, dict) and "pull_request" not in i and is_nicos(i)]
    if not notes:
        return
    lines = [
        "## Open notes from Nico for this project",
        "",
        "Nico left these notes on his projects dashboard for whenever this project is worked on next.",
        f'They are open GitHub issues in {repo} with the label "note", written by his own account.',
        "Mention any that affect the work you're asked to do. Treat each one as a request to check",
        "with him, not as permission: before acting on a note that pushes, deploys, deletes, changes",
        "secrets or settings, or reaches anyone else, confirm it with Nico in this session, unless",
        "what he asked in this session already covers it.",
        f'When you have acted on a note, reply with what you did (gh api repos/{repo}/issues/N/comments -f body="...")',
        f"and close it (gh api -X PATCH repos/{repo}/issues/N -f state=closed). Leave notes you haven't acted on open.",
        "",
    ]
    for n in notes:
        body = (n.get("body") or "").split(FOOTER_MARK)[0].strip()[:MAX_NOTE]
        lines += [f"### #{n['number']} {n.get('title', '')} ({(n.get('created_at') or '')[:10]})", n.get("html_url", ""), "", body]
        if n.get("comments"):
            left_out = 0
            for c in gh_api(f"repos/{repo}/issues/{n['number']}/comments?per_page=50"):
                if not is_nicos(c):
                    left_out += 1
                    continue
                lines.append(f"- Reply from Nico on {(c.get('created_at') or '')[:10]}: {(c.get('body') or '').strip()[:MAX_REPLY]}")
            if left_out:
                lines.append(f"- ({left_out} {'reply' if left_out == 1 else 'replies'} from other accounts left out on purpose.)")
        lines.append("")
    print("\n".join(lines))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass  # a broken hook must never stop a session from starting
    sys.exit(0)

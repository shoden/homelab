#!/usr/bin/env python3
"""Tells Telegram when this host is behind the repository's branch on GitHub.

Installed by deploy.yml (tasks/update_check.yml) and run by a oneshot systemd unit that cron
starts (update_check_cron). It compares the commit of the
host's last successful deploy (DEPLOY_COMMIT_FILE, written by deploy.yml) with the head of BRANCH in REPO
(owner/name, a public GitHub repository) and, when there are commits that are not deployed, sends their list.
The head it last told about is kept in STATE_FILE, so the same set of commits is reported once: the next
message comes only when the branch has moved again (and the host is still behind).

Settings come from the environment (the unit's EnvironmentFile): REPO, BRANCH, ENVIRONMENT, DEPLOY_COMMIT_FILE,
STATE_FILE, MAX_COMMITS, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID. Standard library only.

--dry-run prints the message instead of sending it and does not update STATE_FILE.
Exit codes: 0 up to date / already reported / reported now, 1 GitHub or Telegram failed (retried on the next run).
"""
import html
import json
import os
import re
import sys
import urllib.error
import urllib.request

GITHUB_API = "https://api.github.com"
SHA = re.compile(r"^[0-9a-f]{40,64}$")


def log(msg):
    print(msg, flush=True)


def read_sha(path):
    try:
        with open(path, encoding="utf-8") as f:
            value = f.read().strip()
    except FileNotFoundError:
        return ""
    return value if SHA.match(value) else ""


def github(path):
    req = urllib.request.Request(
        GITHUB_API + path,
        headers={
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "homelab-update-check",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.load(resp)


def telegram(token, chat_id, text):
    body = json.dumps(
        {"chat_id": chat_id, "text": text, "parse_mode": "HTML", "disable_web_page_preview": True}
    ).encode()
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{token}/sendMessage",
        data=body,
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return resp.status == 200


def link(url, label):
    return f'<a href="{html.escape(url)}">{html.escape(label)}</a>'


def message(env, repo, branch, deployed, head, cmp, max_commits):
    base = f"https://github.com/{repo}"
    lines = [
        f"⏳ Homelab {html.escape(env)} is not up to date",
        f"  🎯 Environment: {html.escape(env)}",
        f"  🏷️ Deployed: {link(f'{base}/commit/{deployed}', deployed[:7])}",
        f"  🆕 Latest on {html.escape(branch)}: {link(f'{base}/commit/{head}', head[:7])}",
        "",
    ]
    if cmp is None:
        lines.append(f"Cannot list the commits: the deployed {deployed[:7]} is not on GitHub.")
        return "\n".join(lines)

    total = int(cmp.get("ahead_by", 0))
    commits = list(reversed(cmp.get("commits", [])))  # GitHub lists oldest first (at most 250)
    lines.append(f"Pending commits ({total}):")
    for c in commits[:max_commits]:
        subject = c["commit"]["message"].split("\n", 1)[0]
        if len(subject) > 100:
            subject = subject[:97] + "..."
        sha = c["sha"]  # no quotes nested in the f-string: the host's Python may be older than 3.12
        lines.append(f"• {link(f'{base}/commit/{sha}', sha[:7])} {html.escape(subject)}")
    if total > max_commits:
        lines.append(f"…and {total - max_commits} more.")
    if cmp.get("status") == "diverged":
        lines.append(f"⏪ {cmp.get('behind_by', 0)} deployed commit(s) are not on {html.escape(branch)}.")
    lines.append(link(f"{base}/compare/{deployed[:12]}...{head[:12]}", "Compare on GitHub"))
    return "\n".join(lines)


def main():
    dry_run = "--dry-run" in sys.argv[1:]
    repo = os.environ["REPO"]
    branch = os.environ.get("BRANCH", "main")
    env = os.environ.get("ENVIRONMENT", "?")
    state_file = os.environ["STATE_FILE"]
    max_commits = int(os.environ.get("MAX_COMMITS", "20"))

    deployed = read_sha(os.environ["DEPLOY_COMMIT_FILE"])
    if not deployed:
        log("No record of a deployed commit on this host (deploy it once first); nothing to compare.")
        return 0

    try:
        head = github(f"/repos/{repo}/commits/{branch}")["sha"]
    except (urllib.error.URLError, OSError, KeyError, ValueError) as e:
        log(f"Cannot read the head of {repo}@{branch} from GitHub: {e}")
        return 1

    if head == deployed:
        log(f"Up to date: {deployed[:7]} is the head of {branch}.")
        return 0
    if head == read_sha(state_file):
        log(f"Behind {branch} ({deployed[:7]} deployed, {head[:7]} latest), already reported.")
        return 0

    try:
        cmp = github(f"/repos/{repo}/compare/{deployed}...{head}")
    except urllib.error.HTTPError as e:
        if e.code not in (404, 422):  # 404/422: the deployed commit is not on GitHub (never pushed)
            log(f"Cannot compare {deployed[:7]}...{head[:7]} on GitHub: {e}")
            return 1
        cmp = None
    except (urllib.error.URLError, OSError, ValueError) as e:
        log(f"Cannot compare {deployed[:7]}...{head[:7]} on GitHub: {e}")
        return 1

    if cmp is not None and int(cmp.get("ahead_by", 0)) == 0:
        # the host has commits the branch does not (deployed from a newer local main): nothing pending
        log(f"Nothing pending: {head[:7]} on {branch} is already in the deployed {deployed[:7]}.")
        return 0

    text = message(env, repo, branch, deployed, head, cmp, max_commits)
    if dry_run:
        log(text)
        return 0

    try:
        sent = telegram(os.environ["TELEGRAM_BOT_TOKEN"], os.environ["TELEGRAM_CHAT_ID"], text)
    except (urllib.error.URLError, OSError) as e:
        sent = False
        log(f"Telegram: {e}")
    if not sent:
        log("The Telegram message was not delivered; trying again on the next run.")
        return 1

    with open(state_file + ".tmp", "w", encoding="utf-8") as f:
        f.write(head + "\n")
    os.replace(state_file + ".tmp", state_file)
    log(f"Reported: {deployed[:7]} deployed, {head[:7]} latest on {branch}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())

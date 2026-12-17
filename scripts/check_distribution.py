"""Check the exact staged snapshot. Never print a matched credential or document."""
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def inspect(path, data, assets):
    name = path.name.lower()
    if name.startswith(".env") and str(path) not in {".env.example", "server/.env.example"}:
        return "local environment"
    if name.endswith((".key", ".pem", ".p12", ".p8", ".pfx", ".sqlite", ".sqlite3",
                      ".zip", ".csv", ".tsv", ".har", ".pdf", ".gz", ".tgz", ".7z",
                      ".tar", ".log", ".dump", ".dmg", ".map", ".bak", ".mobileprovision",
                      ".db", ".db-wal", ".db-shm", ".patch", ".ndjson", ".jsonl")):
        return "private or generated file type"
    if name in {"credentials.json", "check_output.json", ".npmrc", ".netrc", ".ds_store"}:
        return "local state"
    if set(path.parts).intersection({"target", ".venv", "node_modules", "dist", ".astro", ".claude", ".codex", "output"}):
        return "build or operator directory"
    if path.parts[0] == "public" and str(path)[7:] not in assets:
        return "unreviewed static asset"
    if path.parts[0] == "artifacts" and str(path) != "artifacts/ida-openapi.json":
        return "unexpected artifact"
    if name.startswith("tauri.conf.") and name != "tauri.conf.json":
        return "deployment configuration"
    # Diagnostics can contain a JSON-escaped newline immediately before a key.
    # Its literal n makes a word boundary unreliable.
    if re.search(rb"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|sk-proj-|gsk_|AIza|GOCSPX-|(?:\b|\\[nrt])sk-)[a-zA-Z0-9_-]{24,}", data):
        return "possible credential"
    if re.search(rb"/Users/[A-Za-z0-9_.-]+/|/home/[A-Za-z0-9_.-]+/", data):
        return "absolute user path"
    if re.search(rb"(?i)https?://[^/\s]+\.fly\.dev\b|\b(?:DEV_ORG_ID|SPONSORED_WORKSPACE_ID)\s*=\s*[\"']?[0-9a-f-]{36}", data):
        return "deployment identifier"
    if b"\0" in data and not (str(path).startswith(("src-tauri/icons/", "packages/ui/themes/fonts/")) or path.parts[0] == "public" or str(path) in {"src/assets/ida-full-no-bg.png", "src/assets/ida-plus-no-bg.png", "src/assets/ida-alt-no-bg-white.png"}):
        return "unexpected binary"
    return None


def main():
    tree = git("write-tree").strip().decode()
    assets = set(re.findall(r'^  \["([^"/]+)", "', git("show", tree + ":vite.public.ts").decode(), re.M))
    if not assets or any(not a.endswith((".png", ".svg", ".webmanifest")) and a != "sw.js" for a in assets):
        sys.exit("Invalid static asset manifest")
    records = git("ls-tree", "-rz", tree).split(b"\0")
    failed = False
    with subprocess.Popen(["git", "cat-file", "--batch"], cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        for record in filter(None, records):
            header, raw = record.split(b"\t", 1)
            mode, kind, oid = header.split()
            path = PurePosixPath(raw.decode())
            reason = "symlink or nested repository"
            if mode in (b"100644", b"100755") and kind == b"blob":
                proc.stdin.write(oid + b"\n")
                proc.stdin.flush()
                size = int(proc.stdout.readline().split()[2])
                data = proc.stdout.read(size)
                if len(data) != size or proc.stdout.read(1) != b"\n":
                    sys.exit("Incomplete Git object")
                reason = inspect(path, data, assets)
            if reason:
                print(f"{path} — {reason}", file=sys.stderr)
                failed = True
        proc.stdin.close()
        if proc.wait() or failed:
            sys.exit(1)
    print(f"Checked {len(records) - 1} staged files")


if __name__ == "__main__":
    main()

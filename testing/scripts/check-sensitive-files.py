"""Inspect versioned source without writing or printing matched values.

Use --history for a local review of reachable Git blobs. The default checks
the index, including staged additions, and leaves working files untouched.
"""
import argparse
import re
import subprocess
import sys


def git(*args):
    return subprocess.check_output(["git", *args])


import os

CREDENTIALS = {
    "MongoDB credential": re.compile(rb"mongodb(?:\+srv)?://[^/\s:<>{}]+:([^@/\s<>{}]+)@[a-zA-Z0-9.-]+\.mongodb\.net", re.I),
    "private key": re.compile(rb"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\r\n]+[A-Za-z0-9+/]{32}"),
    "GitHub token": re.compile(rb"gh[pousr]_[A-Za-z0-9]{36,}"),
    "Google API key": re.compile(rb"AIza[0-9A-Za-z_-]{35}"),
}


def find_credential_categories(blob: bytes):
    if b"\0" in blob[:4096]:
        return []
    return [category for category, pattern in CREDENTIALS.items() if pattern.search(blob)]


def is_blocked_backup_path(path: str) -> bool:
    norm = path.replace("\\", "/")
    return (norm.endswith("_prod_backup.json") and norm != "server/tracks_prod_backup.json") or (
        "/dump/" in "/" + norm and ".bson" in norm
    )


def inspect(mode="index"):
    findings = set()
    if mode == "working":
        paths = git("ls-files", "-co", "--exclude-standard", "-z").split(b"\0")
        for raw_path in paths:
            if not raw_path:
                continue
            path = raw_path.decode("utf-8", "replace")
            if is_blocked_backup_path(path):
                findings.add(("database export", path))
            if not os.path.isfile(path):
                continue
            with open(path, "rb") as fh:
                blob = fh.read()
            for category in find_credential_categories(blob):
                findings.add((category, path))
    else:
        if mode == "history":
            records = [line.split(b" ", 1) for line in git("rev-list", "--objects", "--all").splitlines() if b" " in line]
        else:
            records = []
            for entry in git("ls-files", "-s", "-z").split(b"\0"):
                if entry:
                    header, path = entry.split(b"\t", 1)
                    records.append((header.split()[1], path))
        reader = subprocess.Popen(["git", "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        for oid, raw_path in records:
            path = raw_path.decode("utf-8", "replace")
            if is_blocked_backup_path(path):
                findings.add(("database export", path))
            reader.stdin.write(oid + b"\n")
            reader.stdin.flush()
            header = reader.stdout.readline().split()
            blob = reader.stdout.read(int(header[2]))
            reader.stdout.read(1)
            if header[1] != b"blob":
                continue
            for category in find_credential_categories(blob):
                findings.add((category, path))
        reader.stdin.close()
        reader.wait()

    for category, path in sorted(findings):
        print(f"{category} | {path}")
    print(f"{len(findings)} category/path finding(s)")
    return bool(findings)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--history", action="store_true")
    parser.add_argument("--working-tree", action="store_true")
    args = parser.parse_args()
    scan_mode = "history" if args.history else "working" if args.working_tree else "index"
    sys.exit(inspect(scan_mode))

"""Identify the Git base and exact source bytes in this checkout."""
import hashlib
import pathlib
import subprocess


root = pathlib.Path(subprocess.check_output(["git", "rev-parse", "--show-toplevel"], text=True).strip())
paths = subprocess.check_output(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], cwd=root
).split(b"\0")
manifest = hashlib.sha256()
count = 0
for name in sorted(set(filter(None, paths))):
    if name.startswith(b"docs/"):
        continue
    path = root / name.decode("utf-8")
    if path.is_file():
        manifest.update(name + b"\0" + hashlib.sha256(path.read_bytes()).digest())
        count += 1
print("Git base", subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip())
print("Source files", count)
print("Source SHA-256", manifest.hexdigest())

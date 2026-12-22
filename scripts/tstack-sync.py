"""Sync one explicit harness. Keep transaction data outside skill discovery."""
import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import uuid

PACK = Path(__file__).resolve().parents[1] / "skills/polymania"
MARK = ".tstack"


def require(condition, message):
    if not condition:
        raise ValueError(message)


@contextmanager
def lock(home):
    if os.name == "nt":
        # The named object disappears when the last handle closes, including on a crash.
        import ctypes
        from ctypes import wintypes

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        create = kernel.CreateMutexW
        create.argtypes = (ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR)
        create.restype = wintypes.HANDLE
        kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
        ctypes.set_last_error(0)
        handle = create(None, False, r"Global\PolyMania-tstack-sync")
        error = ctypes.get_last_error()
        if not handle:
            raise ctypes.WinError(error)
        try:
            require(error != 183, "Another sync is active")
            yield
        finally:
            kernel.CloseHandle(handle)
    else:
        import fcntl

        fd = os.open(home, os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield
        finally:
            os.close(fd)


def inspect_path(path, kind, *, exact=True):
    if os.name == "nt" and path.name:
        name = path.name
        require(not name.endswith((" ", ".")) and not (
                    os.path.isreserved(name) if hasattr(os.path, "isreserved") else path.is_reserved())
                and not re.search(r'[<>:"|?*\x00-\x1f]', name), f"Unsafe name {path}")
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    require((os.name != "nt" or not info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)
            and kind(info.st_mode), f"Unsafe path {path}")
    if exact and path.name and (os.name == "nt" or sys.platform == "darwin"):
        # A case-insensitive lookup or short DOS name can select an unrelated folder.
        with os.scandir(path.parent) as siblings:
            require(any(entry.name == path.name for entry in siblings), f"Path alias {path}")
    return True


def directory(path):
    if os.name == "nt":
        require(re.fullmatch("[A-Za-z]:", path.drive), f"Use a local drive for {path}")
    for part in [*reversed(path.parents), path]:
        inspect_path(part, stat.S_ISDIR, exact=part == path or os.name == "nt")


def tree(path):
    directory(path)
    if not path.exists():
        return None
    result = {}
    for item in sorted(path.iterdir()):
        key = item.name
        inspect_path(item, lambda mode: stat.S_ISREG(mode) or stat.S_ISDIR(mode), exact=False)
        if item.is_dir():
            result[key] = None
            for sub, value in tree(item).items():
                result[f"{key}/{sub}"] = value
        else:
            require(item.is_file(), f"Special file in {path}")
            mode = item.stat().st_mode & 0o777
            if os.name == "nt":
                mode = 0o644 if mode & stat.S_IWRITE else 0o444
            result[key] = (mode, item.read_bytes())
    return result


def digest(files):
    if files is None:
        return None
    rows = [[key, None if value is None else
             [value[0], hashlib.sha256(value[1]).hexdigest()]]
            for key, value in sorted(files.items())]
    return hashlib.sha256(json.dumps(rows).encode()).hexdigest()


def write_tree(path, files):
    path.mkdir()
    for name, value in sorted(files.items()):
        item = path / name
        if value is None:
            item.mkdir()
        else:
            with item.open("xb") as stream:
                stream.write(value[1])
            item.chmod(value[0])
    require(digest(tree(path)) == digest(files), f"Stage mismatch {path}")


def targets(profile, home):
    pm = profile == "pm"

    def base(var, name):
        if profile == "env" and os.environ.get(var):
            return Path(os.environ[var])
        return home / (".polymania/" + name if pm else "." + name)

    return {
        "claude": base("CLAUDE_CONFIG_DIR", "claude") / "skills",
        "codex": base("CODEX_HOME", "codex") / "skills",
        "kimi": base("KIMI_CODE_HOME", "kimi") / "skills",
        "hermes": base("HERMES_HOME", "hermes") / "skills/tstack",
        "shared": home / ".agents/skills",
        "opencode": base("XDG_CONFIG_HOME", "config") / "opencode/skills" if not pm
                    else home / ".config/opencode/skills",
        "gemini": base("GEMINI_HOME", "gemini") / "config/skills" if not pm
                  else home / ".gemini/config/skills",
    }


def valid(name):
    return isinstance(name, str) and re.fullmatch("[a-z0-9]+(-[a-z0-9]+)*", name) and (
        name != "synced" and not re.fullmatch(r"con|prn|aux|nul|(?:com|lpt)[1-9]", name))


def legacy_digest(files):
    # NTFS has no POSIX execute bit. Only the pinned upstream helper was executable.
    if os.name == "nt" and files.get("scripts/pr-wait"):
        mode, data = files["scripts/pr-wait"]
        if mode == 0o644:
            files = {**files, "scripts/pr-wait": (0o755, data)}
    return digest(files)


def plan(root, renames):
    directory(PACK)
    for name in ("legacy.json", "VERSION", "LICENSE", "README.md"):
        require(inspect_path(PACK / name, stat.S_ISREG), f"Invalid {name}")
    legacy = json.loads((PACK / "legacy.json").read_text())
    version = (PACK / "VERSION").read_text().strip()
    require(re.fullmatch(r"\d+\.\d+\.\d+", version), "Invalid pack version")
    source = PACK / "skills"
    directory(source)
    names = sorted(p.name for p in source.iterdir())
    expected = set(legacy["b4260d887cf22bd26617cdf86847138577d46414"]) | {"pr-sweep"}
    require(all(valid(n) for n in names) and set(names) == expected,
            "Incomplete pack")
    mapping = {}
    for pair in renames:
        old, _, new = pair.partition("=")
        require(old in names and old not in mapping and valid(new) and new not in names,
                f"Invalid rename {pair}")
        mapping[old] = new
    require(len(set(mapping.values())) == len(mapping), "Duplicate destination")
    changes = {}
    blocked = False
    for name in names:
        dest = mapping.get(name, name)
        files = tree(source / name)
        require(files and MARK not in files, f"Invalid source {name}")
        checkout = digest(files) if dest == name else None
        for key, value in files.items():
            if value and key.endswith(".md"):
                files[key] = value[0], value[1].replace(b"\r\n", b"\n")
        mode, body = files["SKILL.md"]
        header = f"name: {name}\n".encode()
        require(body.startswith(b"---\n" + header), f"Invalid name {name}")
        files["SKILL.md"] = mode, body.replace(header, f"name: {dest}\n".encode(), 1)
        plain = digest(files)
        files["LICENSE"] = 0o644, (PACK / "LICENSE").read_bytes().replace(b"\r\n", b"\n")
        files["PROVENANCE.md"] = 0o644, (PACK / "README.md").read_bytes().replace(b"\r\n", b"\n")
        payload = digest(files)
        files[MARK] = 0o644, f"polymania {version} {name} {dest} {payload}\n".encode()
        path = root / dest
        current = tree(path)
        before = digest(current)
        if current == files:
            print("OK", path)
            continue
        action = "INSTALL"
        if current is not None:
            marked = MARK in current
            marker = current.pop(MARK, (0, b""))
            data = marker[1] if marker else b"invalid"
            actual = digest(current)
            managed = rf"polymania \d+\.\d+\.\d+ {name} {dest} {actual}\n".encode()
            exact = actual in (payload, plain, checkout) or (
                dest == name and legacy_digest(current) in {v.get(name) for v in legacy.values()})
            if re.fullmatch(managed, data) and marker[0] == 0o644:
                action = "UPDATE"
            elif exact and (not marked or re.fullmatch(rb"tstack (?:[0-9a-f]{4,40}|unknown)\r?\n", data)):
                action = "ADOPT"
            else:
                print("BLOCK drift or collision", path)
                blocked = True
                continue
        print(action, path)
        changes[dest] = (before, files)
    require(not blocked, "Resolve all conflicts before sync")
    return changes


def fingerprint(path):
    return digest(tree(path))


def journal(tx):
    path = tx / "journal.json"
    directory(tx)
    require(inspect_path(path, stat.S_ISREG), f"Missing journal {tx}")
    entries = json.loads(path.read_text())
    require(isinstance(entries, dict) and entries and all(valid(n) for n in entries),
            "Invalid journal")
    return entries


def restore(root, tx):
    # Validate all paths before moving anything. A second attempt can resume each step.
    entries = journal(tx)
    starting = (tx / "complete").exists() and not (tx / "rolling-back").exists()
    for name, (old, new) in entries.items():
        live = fingerprint(root / name)
        backup = fingerprint(tx / "old" / name)
        removed = fingerprint(tx / "removed" / name)
        if starting:
            require((live, backup, removed) == (new, old, None), f"Drift before rollback {name}")
        require(new and old != new and (live, backup, removed) in [
            (old, None, None), (None, old, None), (new, old, None),
            (None, old, new), (old, None, new)], f"Unsafe rollback {name}")
    if starting:
        (tx / "rolling-back").touch(exist_ok=False)
    for name, (old, new) in entries.items():
        live = root / name
        backup = tx / "old" / name
        removed = tx / "removed" / name
        if fingerprint(live) == new:
            require(fingerprint(removed) is None, "Occupied recovery path")
            live.rename(removed)
        if old and fingerprint(live) is None:
            require(fingerprint(backup) == old, f"Invalid backup {name}")
            backup.rename(live)
        require(fingerprint(live) == old, f"Recovery failed {name}")
    (tx / "restored").touch(exist_ok=False)


def apply(root, state, changes):
    root.mkdir(parents=True, exist_ok=True)
    state.mkdir(parents=True, exist_ok=True)
    require(root.stat().st_dev == state.stat().st_dev, "Different filesystems")
    tx = state / uuid.uuid4().hex
    print("Transaction", tx, flush=True)
    tx.mkdir()
    for folder in ("old", "stage", "removed"):
        (tx / folder).mkdir()
    entries = {}
    for name, (old, files) in changes.items():
        write_tree(tx / "stage" / name, files)
        entries[name] = [old, digest(files)]
    (tx / "pending").write_text(json.dumps(entries))
    (tx / "pending").rename(tx / "journal.json")
    try:
        for name, (old, new) in entries.items():
            live = root / name
            require(fingerprint(live) == old, f"Concurrent edit {name}")
            if old:
                live.rename(tx / "old" / name)
            require(fingerprint(live) is None, f"Occupied destination {name}")
            (tx / "stage" / name).rename(live)
            require(fingerprint(live) == new, f"Invalid replacement {name}")
        (tx / "complete").touch(exist_ok=False)
    except BaseException:
        restore(root, tx)
        raise


def main():
    if os.name == "nt":
        home = Path.home()
    else:
        home = Path(os.environ["HOME"])
    require(home.is_absolute() and ".." not in home.parts, "Use an absolute home directory")
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("--profile", choices=["default", "pm", "env"], required=True)
    parser.add_argument("--target", choices=list(targets("default", home)), required=True)
    parser.add_argument("--rename", action="append", default=[])
    group = parser.add_mutually_exclusive_group(required=True)
    for mode in ("dry-run", "verify", "apply", "recover"):
        group.add_argument("--" + mode, action="store_true")
    group.add_argument("--rollback", metavar="ID")
    args = parser.parse_args()
    root = targets(args.profile, home)[args.target]
    require(root.is_absolute() and ".." not in root.parts, "Unsafe root")
    directory(home)
    require(home.is_dir(), "Missing home directory")
    with lock(home):
        sync(args, root)


def sync(args, root):
    directory(root)
    parent = root.parent.parent if args.target == "hermes" else root.parent
    state = parent / ".tstack-sync" / args.target
    directory(state)
    print(args.profile, args.target, root)
    history = list(state.iterdir()) if state.exists() else []
    # Finder adds this file when someone browses the folder. Links and folders with the name still fail.
    history = [tx for tx in history
               if tx.name != ".DS_Store" or not inspect_path(tx, stat.S_ISREG)]
    for tx in history:
        directory(tx)
        require(re.fullmatch("[a-f0-9]{32}", tx.name), "Unknown transaction")
        for flag in ("journal.json", "restored", "complete", "rolling-back"):
            item = tx / flag
            inspect_path(item, stat.S_ISREG)
    pending = [tx for tx in history if (tx / "journal.json").exists()
               and not (tx / "restored").exists() and
               (not (tx / "complete").exists() or (tx / "rolling-back").exists())]
    if args.recover:
        require(not args.rename and len(pending) <= 1, "Ambiguous recovery")
        for tx in pending:
            restore(root, tx)
        return
    require(not pending, "Interrupted transaction. Use --recover")
    if args.rollback is not None:
        tx = state / args.rollback
        require(not args.rename and re.fullmatch("[a-f0-9]{32}", args.rollback)
                and tx in history and (tx / "complete").exists()
                and not (tx / "restored").exists(), "Invalid rollback ID")
        restore(root, tx)
        return
    changes = plan(root, args.rename)
    if args.verify and changes:
        sys.exit(1)
    if args.apply and changes:
        apply(root, state, changes)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError, RuntimeError) as error:
        sys.exit(str(error))

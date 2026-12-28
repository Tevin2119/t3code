# PolyMania agent skills

Use the [versioned pack](../../skills/polymania/README.md) from a reviewed fork checkout.
The pack contains ten tstack adaptations and a separate PR sweep.
Use Python 3.9 or later on macOS, Linux or native Windows. Run commands from the fork root.
On Windows, use the Python script directly from PowerShell. On macOS and Linux, use either shell launcher.
The shell launchers are the [machine entry point](machines/tstack-sync) and [the canonical launcher](../../scripts/tstack-sync.sh).
All entry points require the checkout. Retire old standalone copies with the owner's permission.
The tool never pulls upstream. Review source updates separately.

## Select one profile and one target

Check the harness home in the selected T3 provider instance. A provider override takes precedence.
Do not inspect credentials, dump a process environment or change T3 settings.
Use `--profile pm` for the machine layout below. Use `--profile default` for standard homes.
Both ignore provider variables. Use `--profile env` for explicit provider overrides.
Export the relevant absolute path first. Unset variables use the default column.

Windows uses the signed-in user's USERPROFILE, with HOMEDRIVE and HOMEPATH as the fallback.
macOS and Linux use HOME. Use the exact spelling of each existing directory.
On Windows, use absolute local drive paths. Avoid short names, junctions and other reparse points.
Use lowercase letters, digits and single internal hyphens for new names. Avoid Windows device names and `synced`.

| Target   | Default under home      | pm under home                   | Variable for env  |
| -------- | ----------------------- | ------------------------------- | ----------------- |
| claude   | .claude/skills          | .polymania/claude/skills        | CLAUDE_CONFIG_DIR |
| codex    | .codex/skills           | .polymania/codex/skills         | CODEX_HOME        |
| kimi     | .kimi/skills            | .polymania/kimi/skills          | KIMI_CODE_HOME    |
| hermes   | .hermes/skills/tstack   | .polymania/hermes/skills/tstack | HERMES_HOME       |
| shared   | .agents/skills          | .agents/skills                  | Same home         |
| opencode | .config/opencode/skills | .config/opencode/skills         | XDG_CONFIG_HOME   |
| gemini   | .gemini/config/skills   | .gemini/config/skills           | GEMINI_HOME       |

Use shared for Pi and DeepSeek. Check shared discovery before adding provider copies.
Avoid duplicate names across roots. Shared, OpenCode and Gemini can affect multiple profiles.
Never write to Claude's synced folder. Leave running servers and databases alone.

## Inspect and apply

```sh
scripts/tstack-sync.sh --profile pm --target codex --dry-run
scripts/tstack-sync.sh --profile pm --target codex --verify
```

In PowerShell, use the same options with a verified Python executable.
Do not assume that `py` or `python` works. Some machines lack `py.exe`, and `python` can open the Microsoft Store stub.
Set `$python` to the full path of an installed Python. Adjust this example for a different version or location.

```powershell
$python = "$env:LOCALAPPDATA\Programs\Python\Python311\python.exe"
& $python --version
```

Continue only if the command prints Python 3.9 or later. Set `$python` again in each new PowerShell session.
All PowerShell commands in this guide use it.

```powershell
& $python -B .\scripts\tstack-sync.py --profile pm --target codex --dry-run
& $python -B .\scripts\tstack-sync.py --profile pm --target codex --verify
```

Both commands are read-only. Review the displayed path and every proposed change.
Verify exits nonzero for missing, outdated, unowned, interrupted or changed copies.
Dry run permits planned changes. Both reject conflicts and links.
The tool checks the entire target plan before staging. It preserves unrelated folders.
It adopts exact pack copies and known upstream trees with no marker or a legacy marker.
Sync converts CRLF to LF in pack Markdown and license files before installation.
It also recognizes an exact unmarked copy of the checkout. Live fingerprints include every byte.
Legacy trees must match a pinned fingerprint, including helper contents and line endings.
On Windows, writable files count as 0644 and read-only files as 0444.
Only the writable legacy helper `scripts/pr-wait` counts as 0755 for legacy comparison.
On macOS and Linux, sync checks the actual permission bits.
An old marker alone proves nothing. A local change blocks the whole target.
Keep the local copy or add `--rename council=pm-council` to each planning, apply and verify command.
A rename changes the folder and front matter. It leaves the original in place.

After authorization, run the following commands. Apply prints `Transaction` and a path when it changes files.
Record the path. The transaction ID is its final folder name, which has 32 characters.

```sh
scripts/tstack-sync.sh --profile pm --target codex --apply
scripts/tstack-sync.sh --profile pm --target codex --verify
```

```powershell
& $python -B .\scripts\tstack-sync.py --profile pm --target codex --apply
& $python -B .\scripts\tstack-sync.py --profile pm --target codex --verify
```

Repeat only for approved targets. Check discovery in a fresh harness session.
Record the profile, target, pack version, missing names and unverified providers.
File verification alone cannot prove discovery. Do not launch delegates without authority.

## Recovery

Keep editors and other installers idle during replacement. Windows permits one sync process per machine through a named mutex.
On macOS and Linux, sync locks the home directory.
It stages all changes on the target filesystem before moving any live folder.
Each replacement uses two renames. A reader can briefly see a missing folder.
The tool retains journals and backups in `.tstack-sync/<target>` beside the skills directory.
A failed swap triggers automatic restoration. After an interruption, use the original profile and target.

```sh
scripts/tstack-sync.sh --profile pm --target codex --recover
scripts/tstack-sync.sh --profile pm --target codex --rollback "$transaction_id"
```

In PowerShell, select only the operation you need. Set `$transaction_id` before rollback.

```powershell
& $python -B .\scripts\tstack-sync.py --profile pm --target codex --recover
& $python -B .\scripts\tstack-sync.py --profile pm --target codex --rollback $transaction_id
```

Use recovery for an incomplete transaction. Use rollback separately to undo a completed transaction.
Set `transaction_id` to the final 32-character ID only. Rollback rejects the full path. Undo updates in reverse order.
Recovery preserves incomplete staging folders that have no journal. They never changed live skills.
If a backup or live copy differs, preserve all files for owner review.
After restoration, compare with the prior release. Verify against the new release can report pending changes.
No command prunes backups. Remove them only with authority and the recorded transaction path.

## Independent QA

Run `python3 scripts/tstack-sync.test.py` in a review checkout.
In PowerShell, run `& $python -B .\scripts\tstack-sync.test.py` instead.
The fixtures use temporary homes and a temporary copy of the pack and launchers.
Check the selected harness separately after any approved installation.

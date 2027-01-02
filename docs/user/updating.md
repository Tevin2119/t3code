# Updating T3 Code

On web or desktop hover over **Update** in the sidebar to preview affected apps, servers and providers. Check active threads before confirming. Choose **Later** to postpone desktop restart.

Use **Settings → Environments** for a single server or **Settings → Providers → Update** for one agent. Running chats keep their CLI until the session ends. On mobile use **Update all** in either section and the app store for the app itself.

## Switch between Stable and Nightly

In the desktop app, change **Settings → About → Update track** to switch connected machines together.

- Moving a background service to an older Stable release requires running `t3 update --channel stable --allow-downgrade` on that host.
- A switch is blocked if the machine's database has schema changes the target track doesn't support yet. macOS desktop apps must switch on that Mac.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an update, crash, or reboot (once T3 Code starts again), supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval/answer/secret—or archived, snoozed, or settled—are not auto-resumed.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.

## Update a connected server manually

| Situation                           | Action                                                                                                |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Background service / desktop server | Click **Update server** in **Settings → Environments** (desktop hosts relaunch automatically).        |
| Installed `t3` CLI                  | Run `t3 update <version>` on the host (then `t3 service restart` if you declined the restart prompt). |
| `npx` server                        | Stop the server and relaunch with `npx t3@<version>` and your usual flags.                            |
| Package manager (Nix, AUR)          | Update via your package manager.                                                                      |

Each server checks npm/Homebrew/pnpm using its own local registry and proxy settings.

## Troubleshooting

For a version mismatch, update the side named in the notice. Reload the web app. Check that only one server owns the T3 home. If desktop reports incompatible migrations, use the last build that wrote the database or a compatible update.

### Update refused: old service launcher

If the error gives a `t3 service restart` command, run it on the host including any `--base-dir`, wait for reconnect and retry the app update. Otherwise, for an unverified launcher or database timeout directing you to update manually, follow these steps.

**Manual updates make no automatic database backup.** Work from a terminal outside T3 Code. Stopping the service closes integrated terminals.

1. Identify the home with `t3 service status`. Check `T3CODE_HOME` in the systemd unit or macOS LaunchAgent, or `--base-dir` in Windows Task Scheduler. Substitute that path throughout.
2. Disconnect all desktop SSH environments for this home until recovery finishes. Stop the service without uninstalling it. Wait for both launcher and server to exit.
   - If you ran `__service-launcher` in the foreground, press `Ctrl-C` in its terminal.
   - Linux: `systemctl --user stop t3code.service` then check `systemctl --user status t3code.service` for inactive.
   - macOS: `launchctl bootout gui/$(id -u)/com.t3tools.t3code.service` then wait until `launchctl print gui/$(id -u)/com.t3tools.t3code.service` reports no service.
   - Windows: disable then end `t3code-<domain>-<user>` in Task Scheduler. Verify no `t3.exe` for this home remains.
3. Copy the database and any `-wal` and `-shm` files to a **new directory**. Verify all copies before proceeding. Before 0.1.0 use `state.sqlite`. For the default home on Linux or macOS:

   ```sh
   mkdir -m 700 ~/t3-backup && cp ~/.t3/userdata/statev2.sqlite* ~/t3-backup/
   ```

   On Windows use PowerShell:

   ```powershell
   New-Item -ItemType Directory "$HOME\t3-backup" -ErrorAction Stop | Out-Null
   Copy-Item "$HOME\.t3\userdata\statev2.sqlite*" "$HOME\t3-backup\" -ErrorAction Stop
   ```

4. Run the host's update command, typically `t3 update --yes --base-dir ~/.t3`. Use `"$HOME\.t3"` in PowerShell. Keep the correct home and add `--channel nightly` for Nightly. Follow database progress in `userdata/logs/boot-service.log`.
5. Check `t3 service status --base-dir <home>`. If stopped, disabled or missing, run `t3 service install --base-dir <home>` with the updated CLI. Reconnect SSH once running.

## Recover V1 threads

First launch copies `state.sqlite` to `statev2.sqlite`. Later changes don't sync. Messages carry over, live sessions and checkpoints don't. Repeat key constraints on the next turn.

T3 Code does not have a whole-thread export command. Before a major server update, stop the server and back up your `userdata` directory (`~/.t3/userdata` by default, or `<base-dir>/userdata`).

If a migrated transcript is missing, inspect your backup read-only without pointing a server at it:

```sh
sqlite3 -readonly /path/to/recovery-copy/state.sqlite
```

```sql
-- List legacy threads
.headers on
.mode tabs
SELECT thread_id, title, updated_at
FROM projection_threads
ORDER BY updated_at DESC;

-- Print one transcript
SELECT role, text, created_at
FROM projection_thread_messages
WHERE thread_id = '<thread-id>'
  AND role IN ('user', 'assistant')
ORDER BY created_at, message_id;
```

## Track merged commits through deployment

When Delivery is enabled, open **Deployments** in the sidebar to compare each
repository's latest merged revision with the revision running in each release
environment. A matching revision is not a health check; a failed live check is
shown first. Choose **Add deployment**, then pick a repository, branch and
release environment from the lists. A T3 project or folder the engine does not
know yet is added to the engine when you choose it. Use **Discover commits** to
create release candidates. Their revisions stay pinned while they are
qualified, deployed and verified.

Start with **Manual** mode to approve each step. **Auto-qualify** checks new
candidates and waits before deployment. **Full auto** also deploys and verifies;
changing to it requires explicit consent. Dependencies can require another
release to be live first. The Deployments page asks for the engine's approval
passphrase on each change, even while an approval window is open. While one release for an
environment is running, the others there can only be cancelled.

For a Firebase Hosting site, choose the **Firebase Hosting** adapter. After you
pick the repository and branch, T3 lists the hosting targets the engine read from
`.firebaserc` and `firebase.json` on that branch; choose one, and nothing else is
typed. The engine deploys only that target, with the Firebase sign-in already on
its host. A target the engine cannot deploy is listed with its reason. Live state
is the engine's own reading of the release stamp on the site. A site deployed
before this has no stamp, so choose **Adopt** on a qualified release once to say
what runs there now, either a known commit or "Unknown, accept once".

Other repositories use **Repository commands**: a JSON object of argument arrays,
`qualify`, `deploy` and `verify`, with optional `setup`. Each array begins with
the executable followed by its arguments. Keep secrets out of this
configuration. Leaving commands blank keeps the saved ones. The built-in engine
adapter is offered only for the engine's own checkout in production, when the
engine has it configured. A missing command configuration or a failed check
appears on the deployment rather than being reported as a successful release.

Ask an agent in a local full-access thread to configure an instance or run a deployment.
It uses the approval key saved in **Settings → Threads → Board**. Review its dry run
and give your explicit approval and name before it changes saved commands, the adapter,
or the target, enables automatic work, adopts an unknown release, deploys, or promotes.
The preview shows the instance's configured command arguments and marks any truncation.
Steps managed by the adapter may have no configured arguments. You can ask an agent to
inspect deployment status without saving a key.

### Link a board and follow a task's deployment

On a custom repository-bound board, open **Board delivery settings → Link deployment**.
The settings also list the board repository's deployments with their releases and
actions, and **Add instance** starts one for that repository. Choose the exact
deployment project for the repository and release environment; its watched
branch must match the board target. Linking an existing project leaves its mode unchanged.
**Create a new project and link** defaults to auto-qualify, with deployment still manual.
If creation fails, inspect Deployments before retrying: the project may have been created
without the board link being saved. Link that existing project's ID rather than creating it again.

An invalid link explains what changed. Explicitly relink or unlink it; T3 never substitutes
another environment. Existing publications retain their original project, environment and run,
even after a board move, retarget or unlink. Open a task's **About → Deployment** for its
host-observed merge commit, candidate, evidence and history. An earlier run's publication is
history, not proof that the current run shipped. Queued, unknown, blocked and stale readings
are not live deployments.

### Automatic merge permission

Use **Engine → Global automatic merge permission**, **Board delivery settings**, or a saved
task's **About → Automatic merge permission** to set On, Off or Inherit. Drafts offer the same
control in their editor. The effective source is shown: exact task, nearest triage ancestor,
board, global, or the default Off. Built-in board summaries are read-only.

Every change requires a saved approval passphrase and your name; On also requires explicit
confirmation. Inherit removes only that override and can reveal inherited On permission.
Policy eligibility is not merge readiness: full-auto mode and the engine's independent merge
checks still apply. Merge permission never enables automatic deployment.

### What agents can do with boards

When Delivery is on, an agent in any thread can do with boards and tasks what you can do
from the board. It can list boards and tasks, create, edit and remove a board, and edit,
submit, move, close or discard a task. Ask it in plain words, for example "close every task
on the Old board that hasn't moved since October". The task's history records the agent's
thread as the one who made the change. An agent on another machine can do the same through a
linked environment paired with full access.

- **Anything that can't be undone previews first.** Removing a board, discarding a draft,
  and closing or moving many tasks (up to 200 per call) start as a dry run that shows
  exactly what would change. The agent acts only after you agree, and only on that same list.
  Just before each change it reads the task again, and leaves alone any task that changed.
- **Some things can't be undone.** A closed task stays closed: file a new one to restart the
  work. A discarded draft is gone. Removing a board keeps its tasks, which end up on no
  board, but loses the board's seats, mode and merge settings.
- **Live and protected work needs your word.** An agent won't close, discard or re-board a
  task with a run in progress, or change a deployment-linked board or one bound to a
  protected repository, unless you tell it to.
- **Engine controls.** With the approval key saved in **Settings → Threads → Board**, the
  Engine panel's Stop, Restart, Update, Defer and release channel no longer ask for the
  passphrase. An agent in a thread here, running with full access, can stop or restart the
  engine when you ask; a linked machine or outside client can't. Restarting pauses running
  seats until the engine is back. The key stays on the server.
- **Serving updates.** The same agent can check for and install this server's checkout
  update, install the engine's offered update, and read or set who runs a board's model
  steps. Each shows a preview first (the running and offered commit, or the new mode) and
  acts only after you agree and give your name. A T3 update restarts the server; running
  turns continue afterwards. The agent reports that the update started, not that it finished.

### Board execution

**Board delivery settings → Board execution** chooses who runs a board's model steps: the
engine's workers or T3 threads. Runs admitted after the change take the new mode; runs in
flight keep theirs. It uses the saved approval key and your name. Engines that don't report
the current mode show **Not reported**; their runs default to engine workers.

## Fork baseline: nightly integration for delivery work

The `integrate/nightly-20261028-deployment-board` branch combines the fork's deployment
board at `7a9abca8df` with upstream tag `v0.1.4-nightly.20261028.3814`, commit
`ce66aab13fabde01b82deac4b4b3eaae53641988`. This is a fork built from that nightly's source,
not a switch to the stock nightly update channel. The running checkout follows the fork's
configured remote and branch. Integrating an upstream tag does not install it or restart T3.

Delivery tasks that reuse native T3 code should use this integrated baseline once it is merged.
In particular:

- Web and mobile provider clients now share `packages/client-runtime/src/providerClients.ts`.
  Kimi, Hermes and DeepSeek belong there alongside the upstream providers. Web's
  `providerDriverMeta.ts` reexports that registry; do not build another provider list there.
- Existing mobile thread settings read their thread and draft state in
  `ThreadSettingsSheet.tsx`. Delivery binding and model-lock checks follow that route. The
  composer no longer passes an ephemeral settings-session object through navigation.
- Sidebar project grouping uses the upstream sidebar. Keep the Board, Deployments and
  profile navigation entries when reusing its layout.
- Core WebSocket handlers are split by method prefix. Delivery handlers remain in the
  fork RPC group, with the same server authorization middleware. Keep both groups when
  adding native interactions.
- The active PM profile uses `~/Projects/t3code-board/.t3/userdata/statev2.sqlite`.
  `~/.t3/userdata` is a different home. Read the configured profile and running server's
  descriptor before inspecting data. Code worktrees and installed releases do not determine
  which database is active.

The nightly adds migrations 068 through 072, including message search and peer links.
Migration 067 is already upstream and must not be renumbered. Preserve the old database and
provider resume artifacts: successful V2 transcript import is not permission to delete them.
Validate upgrades on a consistent SQLite backup without starting agent recovery on the copy.
Keep a pre-upgrade backup for rollback rather than assuming an older executable can undo newer
migrations. Attachments and provider-owned resume files retain their own formats.

### Context for queued and completed native-reuse work

The first verified integration is `b092ce8a949c2cb27b93eb15a8d8c7c6cd867a9a`.
On 2026-10-28, the engine's repository notes for `t3-code-fork` and `delivery-engine`
were updated through the existing repository-notes API. Those notes are included in each
new seat attempt. This reaches queued tasks and later attempts on existing runs without
rewriting task history, changing acceptance criteria or moving pinned candidates.

Audit #1197 is historical evidence, not a current file map. Its native-reuse follow-ups
include Markdown and previews (#1269), provider/model pickers (#1270), Combobox controls
(#1271), composer drafts (#1273), toasts (#1274), and Settings (#1275). Recheck their
component paths and findings against the integration before accepting an older candidate.
The same applies to native update notifications (#1337, #1611), delegation identities
(#1347), and sync verification (#1827). Completed upstream-sync work (#1242, #1596)
remains part of the fork; this local integration does not change its configured schedule,
remote branch or publication permissions.

The separate completed responsive-web orchestrator/team-chat changes were integrated as
T3 commit `81eac5bee6d08b2d42cbe9e5e649b12b11b11094` and engine commit
`694480474331ded8921d9b924d3c9e7c386441c2`. The integrated checks passed 121 web tests,
web typecheck and production build, 30 engine flow tests, and 21 upstream-sync helper tests.
React Native and live blocked-draft recovery were not verified. The UI port retains existing
lint findings rather than bundling unrelated cleanup. Keep those original uncommitted edits until their owner
reconciles them with the integrated commits. A task marked completed, code committed,
a release published and a version running are separate facts; report each independently.

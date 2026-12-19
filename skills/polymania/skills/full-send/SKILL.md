---
name: full-send
description: Use only for an explicit full send request to complete authorized delivery.
---

# Full send

## Limits

Use only the authority in the current request. A skill grants no authority.
Preserve holds and uncertain work. Require authority for changes, delegation, publication and cleanup.
For cleanup, verify ownership and use only recorded resource handles. Never match resources by name alone.
Never force push or push to a protected or default branch.
Only merge the base into a published feature branch with explicit authority.
Route protected merges and deployments through the board. Keep PR watches with the parent.
Keep QA independent of the builder. Record the candidate and any missing evidence.

## Procedure

Confirm the goal, scope, branch, board, team, delivery authority and stop conditions.
Finish the authorized change in a feature worktree. Review the diff and run permitted checks.
Record the candidate commit. Obtain independent QA for that commit. Repeat QA after changes.
File or update the authorized PR. Resolve confirmed findings. Keep the watch with the parent.
Require current checks, approvals, independent QA and no holds before board submission.
Use delivery_read with fresh and preflight for the explicit board and team. Stop on blocked setup.
Use the authorized board route only. Stop route actions if route diagnostics block them.
Report the task, provider turn, merge, deployment and live verification separately.
Confirm the deployed commit and observed behavior before claiming live success.

## Report

State the goal, changes, blockers and one next action. Identify anything you could not verify.

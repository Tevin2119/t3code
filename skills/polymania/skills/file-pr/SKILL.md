---
name: file-pr
description: Use when the user requests a new pull request.
---

# File pr

## Limits

Use only the authority in the current request. A skill grants no authority.
Preserve holds and uncertain work. Require authority for changes, delegation, publication and cleanup.
For cleanup, verify ownership and use only recorded resource handles. Never match resources by name alone.
Never force push or push to a protected or default branch.
Only merge the base into a published feature branch with explicit authority.
Route protected merges and deployments through the board. Keep PR watches with the parent.
Keep QA independent of the builder. Record the candidate and any missing evidence.

## Procedure

Verify the forge, repository, base, feature branch and current remote commit.
Search for an existing PR for the same head and base. Return its link if it exists.
Inspect the full diff against the merge base. Exclude unrelated edits and secrets.
Check repository title rules. Explain the user problem and the effect of the change.
List evidence, missing checks, retained tests, credit, model and harness. Mark incomplete work as draft.
Confirm authority to publish the branch and open the PR. Use T3 pull_request_create when available.
Link each new or updated PR in T3. Return its URL, commit and review state.

## Report

State the goal, changes, blockers and one next action. Identify anything you could not verify.

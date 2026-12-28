---
name: babysit-pr
description: Use when the user asks to watch a PR through checks and review.
---

# Babysit pr

## Limits

Use only the authority in the current request. A skill grants no authority.
Preserve holds and uncertain work. Require authority for changes, delegation, publication and cleanup.
For cleanup, verify ownership and use only recorded resource handles. Never match resources by name alone.
Never force push or push to a protected or default branch.
Only merge the base into a published feature branch with explicit authority.
Route protected merges and deployments through the board. Keep PR watches with the parent.
Keep QA independent of the builder. Record the candidate and any missing evidence.

## Procedure

Read the latest commit, checks, reviews, conflicts and holds. Use T3 PR tools.
Inspect failure logs. Verify each finding against the current code. Separate unrelated failures.
Fix only authorized defects. Refresh checks after a push. Keep unresolved objections visible.
Only the parent can call watch_pull_request. Children return the PR URL, commit, checks and reviews.
The parent handles current work first. Register one watch per PR and end the turn.
Never poll or sleep. On wake, read the latest commit again. Stay quiet if nothing changed.
The parent calls unwatch_pull_request before handoff, a blocking question or completion.
Report unavailable watches. A green check does not grant merge authority.

## Report

State the goal, changes, blockers and one next action. Identify anything you could not verify.

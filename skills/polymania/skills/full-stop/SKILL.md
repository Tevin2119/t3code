---
name: full-stop
description: Use for an explicit full stop handoff before merge. Respect a literal stop immediately.
---

# Full stop

## Limits

Use only the authority in the current request. A skill grants no authority.
Preserve holds and uncertain work. Require authority for changes, delegation, publication and cleanup.
For cleanup, verify ownership and use only recorded resource handles. Never match resources by name alone.
Never force push or push to a protected or default branch.
Only merge the base into a published feature branch with explicit authority.
Route protected merges and deployments through the board. Keep PR watches with the parent.
Keep QA independent of the builder. Record the candidate and any missing evidence.

## Procedure

If the user tells you to stop work, stop immediately. Preserve uncertain intent as a hold.
For a requested pre-merge handoff, inspect the current PR, queue and automatic merge state.
Report active merge settings immediately. Do not change them without authority.
Finish only permitted feature work. Record focused proof, independent QA and unresolved findings.
Use a draft for incomplete work if the user authorizes publication. Keep existing review holds.
Never merge, queue, enable automatic merge, deploy or delegate these actions.
Give the parent the PR link, candidate commit, checks and outstanding decisions.

## Report

State the goal, changes, blockers and one next action. Identify anything you could not verify.

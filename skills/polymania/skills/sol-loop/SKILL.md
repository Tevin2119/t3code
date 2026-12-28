---
name: sol-loop
description: Use for sol loop. Ask one independent reviewer to check a bounded change.
---

# Sol loop

## Limits

Use only the authority in the current request. A skill grants no authority.
Preserve holds and uncertain work. Require authority for changes, delegation, publication and cleanup.
For cleanup, verify ownership and use only recorded resource handles. Never match resources by name alone.
Never force push or push to a protected or default branch.
Only merge the base into a published feature branch with explicit authority.
Route protected merges and deployments through the board. Keep PR watches with the parent.
Keep QA independent of the builder. Record the candidate and any missing evidence.

## Procedure

Define the goal, candidate commit, exclusions, checks and risk before review.
With delegation authority, use the requested model or an available Sol reviewer. Report missing access.
Use one read-only reviewer per round. Prohibit further delegation.
Request evidence, severity and a minimal reproduction for each finding.
Verify findings against the code. Reject scope changes with reasons. Apply only authorized fixes.
Record the new candidate and focused proof. Start a fresh review for each recheck.
Limit review to three rounds. Stop on a clean review, repeated findings, scope growth or a hold.
Report remaining objections. Keep the independent QA decision separate.

## Report

State the goal, changes, blockers and one next action. Identify anything you could not verify.

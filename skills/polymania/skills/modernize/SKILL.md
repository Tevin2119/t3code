---
name: modernize
description: Use to evaluate or update an old PR or feature branch.
---

# Modernize

## Limits

Use only the authority in the current request. A skill grants no authority.
Preserve holds and uncertain work. Require authority for changes, delegation, publication and cleanup.
For cleanup, verify ownership and use only recorded resource handles. Never match resources by name alone.
Never force push or push to a protected or default branch.
Only merge the base into a published feature branch with explicit authority.
Route protected merges and deployments through the board. Keep PR watches with the parent.
Keep QA independent of the builder. Record the candidate and any missing evidence.

## Procedure

Recover the original goal. Compare the current base, PR diff, reviews and replacement work.
Verify the remote head and branch owner. Preserve local edits in their original worktree.
Recommend retain, revise, replace or retire. Explain obsolete code and current gaps.
If the goal remains valid, obtain authority for the branch update.
For a published feature branch, merge the verified base into that branch only with authorization.
Never rebase published history. Stop on uncertain conflicts, changed ownership or a moved remote head.
Review the resulting diff against the base. Repeat checks and independent QA on the new commit.
Use a normal authorized feature push. Report the old and new commits and unresolved risks.

## Report

State the goal, changes, blockers and one next action. Identify anything you could not verify.

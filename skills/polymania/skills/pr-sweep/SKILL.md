---
name: pr-sweep
description: Use for a read-only comparison of open PRs, overlaps and dependencies.
---

# Pr sweep

## Limits

Use only the authority in the current request. A skill grants no authority.
Preserve holds and uncertain work. Require authority for changes, delegation, publication and cleanup.
For cleanup, verify ownership and use only recorded resource handles. Never match resources by name alone.
Never force push or push to a protected or default branch.
Only merge the base into a published feature branch with explicit authority.
Route protected merges and deployments through the board. Keep PR watches with the parent.
Keep QA independent of the builder. Record the candidate and any missing evidence.

## Procedure

Confirm the repository and selection criteria. List open PRs, including drafts and holds.
Record each URL, base, head commit, owner, review state and checks. Report incomplete pagination.
Assess each PR independently before ranking. Ignore author reputation and previous rankings.
Rate benefit and shipping risk separately for each PR. Use high, medium or low for each rating.
Identify affected users and evidence that the problem still exists. Explain the benefit rating.
Explain the shipping risk rating. Consider failure modes, affected surfaces, test gaps and recovery cost.
For duplication, compare behavior and diffs with the base, merged work and other PRs.
For dependencies, trace stacked branches, shared changes, prerequisites and conflicts. Flag cycles.
Do not edit, comment, close, merge, start watches or change the board.

## Independent reviews

Require separate reviews of the same recorded head commits before you claim agreement.
Start reviewers only with explicit authority. Check the available capacity and the authorized limit first.
Use the lower limit. Use batches if necessary. Never exceed the limit.
Give each reviewer the same PR list, base commits, head commits and criteria.
Keep each review independent of the authors and other reviewers. Withhold earlier ratings until each reviewer responds.
Check the heads again before you combine results. Exclude stale reviews from agreement.
List every missing review and its reason, including authorization, capacity, failure or a changed head.
Report dissent and the evidence for each position. Do not count silence as agreement.

## Report

Give each PR a recommendation, evidence, uncertainty and one next action.
Then propose a dependency order. Keep held or uncertain work visible. Preserve independent QA.
State the goal, changes, blockers and one next action. Identify anything you could not verify.

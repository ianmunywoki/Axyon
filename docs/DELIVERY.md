# How a change reaches `main`

Written by the build agents under the authority Ian Munywoki gave on 2 Dec 2026 (RADD approvals register, AP-003 and AP-009). The merge rule is Ian's. The rest is working practice, and Ian can change any of it. It applies to every build session, person or AI agent.

Ian's standing rules for Axyon come first. Read them before this file: [`docs/STANDING_RULES.md`](STANDING_RULES.md) is a copy of them. The master is Ian's file `CLAUDE.md` in `Radd WIP/Axyon` on his Mac, and where the two differ the master is right.

This repository has no branch protection, so these steps hold only when every session follows them.

## 1. Approved scope, then a branch

- Build only a scope Ian has approved (standing rules, section 3: the scope, the UI options and the security plan are proposed, Ian approves, and building starts only after he says to build). No approval, no branch.
- Fixing a review finding on a scope Ian has approved is part of that scope (standing rules, section 3, step 3). This is the build agents' reading of that step, for Ian to confirm: he has not said it himself, and he can say otherwise. Anything new, and anything that changes who may do what, needs its own approval.
- Clone `ianmunywoki/Axyon` and branch from the latest `main`.
- One part of the work, one branch, one pull request. Name the branch `axyon/<phase>-<part>`, for example `axyon/gate1-recovery-codes`.
- Never push straight to `main`. Never force-push. Never change repository settings.

## 2. Pull request

The description holds five things:

1. **What changed**, and why.
2. **Tests added**, with the test count before and after.
3. **Security checklist** (standing rules, section 1): sign-in, sessions and permissions; tenant isolation; data exposure; uploads and parsing; secrets and keys; dependencies. State for each whether the change touches it and how it is covered.
4. **Rollback**: how to undo the change, including any database migration.
5. **Decision entry**: the text added to `docs/DECISIONS.md`, or "none".

## 3. Automated checks

CI runs on every pull request (`.github/workflows/ci.yml`):

- `test`: a clean install, type checks, every test, and the build of every package, including the web app.
- `secrets`: gitleaks, pinned and checksum-verified, across the full history.

Run `npm ci`, `npm run typecheck`, `npm test` and `npm run build` before pushing. Node.js 22 or later is required. These four commands are not the whole of CI: CI also runs the secret scan, which they do not. Fix a failure at its cause. Never skip, switch off or weaken a test or the secret scan.

## 4. Independent review

- A reviewer in a separate context opens the pull request and reads it. Nobody reviews work they helped to write.
- A review names the commit it read, and counts for that commit only (section 5).
- Findings are graded Critical, High, Medium or Low.
- A change to sign-in, permissions, tenant isolation, uploads, secrets or payments also gets an independent security review before merge.
- **Which findings block the merge.** Critical and High are fixed before merge. Every other finding is fixed before release, or accepted by Ian. Until then it is listed under "Still to do" in `docs/DECISIONS.md`, so that a merge never loses it.
- A risk Ian should weigh goes to him before that change is merged. That change waits for his answer. Other work carries on. This is the cautious reading of AP-009 ("you could always let me know and you can go through it at that time") and of the Autonomy Schedule; Ian can say otherwise.
- This merge review is not the phase review. Before a phase ships, Fable carries out the phase security review (standing rules, section 1), whatever the phase touched. Release waits for it.

## 5. Merge

Only Dan, Theo or Ava merges (Autonomy Schedule, AP-009), or the run acting for one of them. No other agent merges, and building a change gives no right to merge it.

They merge once all of these hold:

- Every check has passed on the head commit.
- The reviews cover the head commit. A commit added after a review, a fix for a finding included, is reviewed before merge.
- The reviews leave nothing Critical or High unresolved.
- Nothing in the change is waiting for Ian's answer (section 4).

Use a squash merge, so `main` gains one commit for each part. Leave merged branches in place: deleting them is Ian's choice.

## 6. What agents never do

- Deploy to `axyon.radd.co.ke` or any live server. Going live is Ian's approval, each time.
- Hold, type or store a password, token or key. Access comes only through the GitHub connection Ian granted.
- Open, print or copy `.axyon-dev/secret.key`, an `.env` file or any other credential.

## 7. Dependabot pull requests (proposal, for Ian to confirm)

Ian has not yet said whether agents may merge Dependabot's pull requests. AP-009 covers the agents' own pull requests, and Dependabot's carry other people's code. Until he answers, the build agent on duty reviews each one and reports it to Ian, and leaves the merge to his word.

Proposal: the build agent on duty handles them each week under the same rule: checks passed, independent review, squash merge. An update to the CI workflow, or to a package used for sign-in, sessions, encryption, uploads or payments, also gets the security review. When an update needs code changes, make them on an `axyon/deps-<name>` branch, never on Dependabot's own branch.

## 8. The Mac copy (proposal, for Ian to confirm)

GitHub holds the main copy. `Radd WIP/Axyon` on Ian's Mac is a reference copy of `main`, never a place to build. Proposal: after each merge, the run copies the files of `main` over it and writes `SOURCE_COMMIT.txt` at its top, with the full commit hash, the commit date and the time of the copy. To tell which commit the Mac copy matches, read that file. Agents cannot delete files or run git in that folder, so the same file lists any file that has left the repository, for Ian to remove.

One file in that folder is not a copy and is never written by a run: `CLAUDE.md` at its top is Ian's master of the standing rules. The repository holds a copy of it under another name (`docs/STANDING_RULES.md`) so that the two cannot be confused or overwrite each other. When the copy and the master differ, the run reports it to Ian and changes neither.

## 9. When a change reaches `main` without a pull request

It should not happen (section 1). When it has:

- Do not rewrite history. No force-push, and no undoing the commit behind Ian's back.
- Record it in `docs/DECISIONS.md`: the commit, the date and what it changed. Tell Ian.
- Have it reviewed after the fact under section 4, with the security review if it touches the areas listed there. Findings are handled as section 4 says. A fix goes through a branch and a pull request like any other change.
- Until that review is done the commit counts as unreviewed. Say so in any go-live check that includes it.

The known case is `34d7183` (Version 5, 2 Dec 2026), which reached `main` as a direct commit before this document existed, as did every commit before it. `docs/DECISIONS.md` records two Fable security reviews of its sign-in part (recovery codes). No review of the rest of that commit is recorded in this repository. Whether it is reviewed after the fact before Gate 1 goes live is a question for Ian (`docs/DECISIONS.md`, 4 Dec 2026, "Still to do").

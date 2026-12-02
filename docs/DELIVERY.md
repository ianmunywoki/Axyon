# How a change reaches `main`

Set under Ian Munywoki's instructions of 2 Dec 2026 (RADD approvals register, AP-003 and AP-009). It applies to every build session, person or AI agent. Ian's standing rules for Axyon (`CLAUDE.md`, kept with the copy at `Radd WIP/Axyon`) come first. This repository has no branch protection, so these steps hold only when every session follows them.

## 1. Branch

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

Run `npm ci`, `npm run typecheck`, `npm test` and `npm run build` before pushing. Fix a failure at its cause. Never skip, switch off or weaken a test or the secret scan.

## 4. Independent review

- A reviewer in a separate context opens the pull request and reads it. Nobody reviews work they helped to write.
- Findings are graded Critical, High, Medium or Low.
- A change to sign-in, permissions, tenant isolation, uploads, secrets or payments also gets an independent security review before merge.
- Every finding is fixed, or accepted by Ian and recorded in `docs/DECISIONS.md`.
- A risk Ian should weigh goes to him before that change is merged. Other work carries on.

## 5. Merge

The building agent, or the run that started it, merges once both hold: every check has passed on the head commit, and the reviews leave nothing Critical or High unresolved. Use a squash merge, so `main` gains one commit for each part. Leave merged branches in place: deleting them is Ian's choice.

## 6. What agents never do

- Deploy to `axyon.radd.co.ke` or any live server. Going live is Ian's approval, each time.
- Hold, type or store a password, token or key. Access comes only through the GitHub connection Ian granted.
- Open, print or copy `.axyon-dev/secret.key`, an `.env` file or any other credential.

## 7. Dependabot pull requests

The build agent on duty handles them each week under the same rule: checks passed, independent review, squash merge. An update to the CI workflow, or to a package used for sign-in, sessions, encryption, uploads or payments, also gets the security review. When an update needs code changes, make them on an `axyon/deps-<name>` branch, never on Dependabot's own branch.

## 8. The Mac copy (proposal, for Ian to confirm)

GitHub holds the main copy. `Radd WIP/Axyon` on Ian's Mac is a reference copy of `main`, never a place to build. Proposal: after each merge, the run copies the files of `main` over it and writes `SOURCE_COMMIT.txt` at its top, with the full commit hash, the commit date and the time of the copy. To tell which commit the Mac copy matches, read that file. Agents cannot delete files or run git in that folder, so the same file lists any file that has left the repository, for Ian to remove.

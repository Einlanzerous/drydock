# DRY-146: a first tier of checks on every pull request

CI compiled and nothing more, while the daemon had come to hold tokens that
approve commands and start unattended runs. `pr-checks.yml` now also runs unit
tests (`daemon/test/`) and the harnesses listed in `scripts/verify/ci.mts`.
`scripts/verify/README.md` has the list and what is still by hand.

## Decisions

- **GitHub-hosted runners, no secrets.** The ticket assumed the runner on the
  production host. These jobs run a pull request's own code, on a public repo,
  and the harnesses signal processes. A hosted runner is a fresh machine with
  neither production nor a credential on it.
- **A SKIP fails the run.** The harnesses exit 0 when they skip a part, which
  by hand is a line somebody reads. An expected skip is named in `ci.mts`; so is
  a skip nobody expected, in the failure.
- **So does a process left behind.** `ci.mts` looks after each harness. The
  runner is thrown away anyway; a harness that leaks is a problem on the
  developer's machine, where it also runs.
- **`node:test` for unit tests**, no dependency added. `config.ts` reads the
  environment once at import, so each parsing case is its own process.
- **`STUB_ONLY=1`, never a real CLI.** What a real `claude` does with a hook's
  answer is still checked by hand, and CI's green says nothing about it.
- **Flaky means left out.** A required check that fails on its own is worse than
  none, so run a harness several times over before adding it.

## Traps

- **The matrix job names change when a group is added.** Branch protection should
  require `pr-checks passed`, which covers every job.
- **A new harness needs one line in `ci.mts`**, and nothing tells you if it is
  missing: a harness that is not listed is simply not run.

---
# How work lands and when a release is proposed. Soot's factory and bbs read it.
delivery:
  flow: trunk
  base: main
  production: main
  pr: true
  land: auto
  check:
    - scripts/land-check.sh
  release:
    by: ci
    when: manual
    tag: v
    version: semver
---

# Releasing 2server

Work lands on `main` through a pull request once `scripts/land-check.sh` and the
[Publish CLI workflow](.github/workflows/publish.yml) pass, and releases nothing.
A new `version` in `package.json` on `main` is the release: with the owner's yes it
is pushed there by itself. [The release runbook](docs/release.md) has the steps,
the checks before it and the way back.

# Ship Night

An overnight release crew. It reads the PRs merged since the last tag, checks the public API instead of trusting PR labels, has Tirion write the changelog and the version bump, waits for SonarQube to pass the release branch, and leaves one release PR, one draft release and an honest morning brief.

Built for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift) with Tirion, Omega and SonarQube Cloud.

## The problem

Release tools trust the label. If a PR that removes a public function is tagged `fix:`, semantic-release, release-please and changesets all ship it as a patch, and every user on `^1.4` breaks the next morning.

Ship Night checks the code instead of the label. It diffs the public API for every merged PR, forces a major version when the evidence says so, has Tirion write the changelog and the bump, refuses to open the release PR until SonarQube passes it, and survives being killed at any step without creating a second PR, tag or release.

## Status

Work in progress. The crew is being built with Tirion during the hackathon (17–23 December 2026).

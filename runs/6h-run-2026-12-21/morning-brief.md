# Morning brief

_Thirumurugan-12/ufo, written 2026-12-21 15:55:30 UTC by Ship Night._

## Shipping

- **v1.5.5** from v1.5.4, 24 PR(s): [PR #76](https://github.com/Thirumurugan-12/ufo/pull/76) · [draft release](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-bfe97cbb176543540556)
- **v1.5.6** from v1.5.5, 1 PR(s): [PR #78](https://github.com/Thirumurugan-12/ufo/pull/78) · [draft release](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-34d9a98ba3376d405dae)
- **v1.6.0** from v1.5.6, 1 PR(s): [PR #80](https://github.com/Thirumurugan-12/ufo/pull/80) · [draft release](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-f6d3000e2f97bcc107d0)
  - feat: add `filterQuery` utility (#287) ([#79](https://github.com/Thirumurugan-12/ufo/pull/79))
- **v2.0.0** from v1.6.0, 2 PR(s): [PR #83](https://github.com/Thirumurugan-12/ufo/pull/83) · [draft release](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-a6ddae2fa72bcb51d3e9)
  - ⚠️ fix: tidy query helpers ([#81](https://github.com/Thirumurugan-12/ufo/pull/81))
- **v2.1.0** from v2.0.0, 8 PR(s): [PR #92](https://github.com/Thirumurugan-12/ufo/pull/92) · [draft release](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-f57aec74c256ac15c93d)
  - fix: fix `parsePath` return type (#293) ([#91](https://github.com/Thirumurugan-12/ufo/pull/91))
- **v2.1.1** from v2.1.0, 2 PR(s): [PR #95](https://github.com/Thirumurugan-12/ufo/pull/95) · [draft release](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-02b8ae26a63d847ccafa)

## Risky

- **v1.5.5**: 1 PR(s) changed no public API, so their level rests on their titles alone (#75).
- **v1.5.6**: 1 PR(s) changed no public API, so their level rests on their titles alone (#77).
- **v2.0.0** #81 `fix: tidy query helpers`: labelled fix, but the code removes `encodeQueryItem`, adds `encodeQueryEntry`: breaking. Released as breaking, whatever the label says.
- **v2.0.0**: 1 PR(s) changed no public API, so their level rests on their titles alone (#82).
- **v2.1.0** #91 `fix: fix `parsePath` return type (#293)`: labelled fix, but the code changes `parsePath`, adds `ParsedPath`: feature. Released as feature, whatever the label says.
- **v2.1.1**: 1 PR(s) changed no public API, so their level rests on their titles alone (#94).

## Refused

- Nothing refused.

## Numbers

| Release | Gate | Issues before → after | Tests | Repair rounds | Time |
|---|---|---|---|---|---|
| v1.5.5 | OK | 0 → 0 | pass | 0 | 1 min |
| v1.5.6 | OK | 0 → 0 | pass | 0 | 1 min |
| v1.6.0 | OK | 0 → 0 | pass | 0 | 1 min |
| v2.0.0 | OK | 0 → 0 | pass | 0 | 1 min |
| v2.1.0 | OK | 0 → 0 | pass | 0 | 1 min |
| v2.1.1 | OK | 0 → 0 | pass | 0 | 0 min |

Restarts survived: 1.

## Needs you

- Publish the draft release [v1.5.5](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-bfe97cbb176543540556). I tagged it; I did not announce it.
- Publish the draft release [v1.5.6](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-34d9a98ba3376d405dae). I tagged it; I did not announce it.
- Publish the draft release [v1.6.0](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-f6d3000e2f97bcc107d0). I tagged it; I did not announce it.
- Publish the draft release [v2.0.0](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-a6ddae2fa72bcb51d3e9). I tagged it; I did not announce it.
- Publish the draft release [v2.1.0](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-f57aec74c256ac15c93d). I tagged it; I did not announce it.
- Publish the draft release [v2.1.1](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-02b8ae26a63d847ccafa). I tagged it; I did not announce it.

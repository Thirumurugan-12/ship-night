# Morning brief

_Thirumurugan-12/ufo, written 2026-12-20 16:28:32 UTC by Ship Night._

## Shipping

- **v1.6.0** from v1.5.4, 27 PR(s): [PR #28](https://github.com/Thirumurugan-12/ufo/pull/28) · [draft release](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-64ee22b29d5b21158b9f)
  - feat: add `filterQuery` utility (#287) ([#27](https://github.com/Thirumurugan-12/ufo/pull/27))
- **v2.0.0** from v1.6.0, 2 PR(s): [PR #31](https://github.com/Thirumurugan-12/ufo/pull/31) · [draft release](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-cc303032617f2b3a5a20)
  - ⚠️ fix: tidy query helpers ([#30](https://github.com/Thirumurugan-12/ufo/pull/30))
- **v2.1.0** from v2.0.0, 8 PR(s): [PR #40](https://github.com/Thirumurugan-12/ufo/pull/40) · [draft release](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-7796d7a2b79914075f69)
  - fix: fix `parsePath` return type (#293) ([#39](https://github.com/Thirumurugan-12/ufo/pull/39))
- **v2.1.1** from v2.1.0, 2 PR(s): [PR #43](https://github.com/Thirumurugan-12/ufo/pull/43) · [draft release](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-a7ad31248df824f60008)
- **v2.1.2** from v2.1.1, 6 PR(s): [PR #50](https://github.com/Thirumurugan-12/ufo/pull/50) · [draft release](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-2af214ac54732ec525af)

## Risky

- **v1.6.0**: 3 PR(s) changed no public API, so their level rests on their titles alone (#25, #26, #29).
- **v2.0.0** #30 `fix: tidy query helpers`: labelled fix, but the code removes `encodeQueryItem`, adds `encodeQueryEntry`: breaking. Released as breaking, whatever the label says.
- **v2.1.0** #39 `fix: fix `parsePath` return type (#293)`: labelled fix, but the code changes `parsePath`, adds `ParsedPath`: feature. Released as feature, whatever the label says.
- **v2.1.1**: 1 PR(s) changed no public API, so their level rests on their titles alone (#42).
- **v2.1.2**: 1 PR(s) changed no public API, so their level rests on their titles alone (#49).

## Refused

- Nothing refused.

## Numbers

| Release | Gate | Issues before → after | Tests | Repair rounds | Time |
|---|---|---|---|---|---|
| v1.6.0 | OK | 0 → 0 | pass | 0 | 3 h 13 min |
| v2.0.0 | OK | 0 → 0 | pass | 0 | 1 min |
| v2.1.0 | OK | 0 → 0 | pass | 0 | 21 min |
| v2.1.1 | OK | 0 → 0 | pass | 0 | 1 min |
| v2.1.2 | OK | 0 → 0 | pass | 0 | 0 min |

Restarts survived: 17.

## Needs you

- Publish the draft release [v1.6.0](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-64ee22b29d5b21158b9f). I tagged it; I did not announce it.
- Publish the draft release [v2.0.0](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-cc303032617f2b3a5a20). I tagged it; I did not announce it.
- Publish the draft release [v2.1.0](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-7796d7a2b79914075f69). I tagged it; I did not announce it.
- Publish the draft release [v2.1.1](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-a7ad31248df824f60008). I tagged it; I did not announce it.
- Publish the draft release [v2.1.2](https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-2af214ac54732ec525af). I tagged it; I did not announce it.

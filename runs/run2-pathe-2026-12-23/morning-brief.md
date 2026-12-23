# Morning brief

_Thirumurugan-12/pathe, written 2026-12-23 10:54:44 UTC by Ship Night._

## Shipping

- **v1.1.3** from v1.1.2, 10 PR(s): [PR #13](https://github.com/Thirumurugan-12/pathe/pull/13) · [draft release](https://github.com/Thirumurugan-12/pathe/releases/tag/untagged-807ff250480854ee7da5)
- **v2.0.0** from v1.1.3, 2 PR(s): [PR #17](https://github.com/Thirumurugan-12/pathe/pull/17) · [draft release](https://github.com/Thirumurugan-12/pathe/releases/tag/untagged-5de68e675fde92acd4d6)
  - ⚠️ feat: add `posix` and `win32` exports to match `node:path` (#193) ([#15](https://github.com/Thirumurugan-12/pathe/pull/15))
- **v3.0.0** from v2.0.0, 1 PR(s): [PR #19](https://github.com/Thirumurugan-12/pathe/pull/19) · [draft release](https://github.com/Thirumurugan-12/pathe/releases/tag/untagged-25f3d89def54aa402fea)
  - ⚠️ feat!: set `delimiter` to `;` in windows (#176) ([#18](https://github.com/Thirumurugan-12/pathe/pull/18))
- **v4.0.0** from v3.0.0, 2 PR(s): [PR #22](https://github.com/Thirumurugan-12/pathe/pull/22) · [draft release](https://github.com/Thirumurugan-12/pathe/releases/tag/untagged-9359ad1d375d8137abd8)
  - ⚠️ fix(join)!: preserve normalized unc paths (#196) ([#21](https://github.com/Thirumurugan-12/pathe/pull/21))
- **v4.1.0** from v4.0.0, 1 PR(s): [PR #24](https://github.com/Thirumurugan-12/pathe/pull/24) · [draft release](https://github.com/Thirumurugan-12/pathe/releases/tag/untagged-aaa65691d4e42d0b880d)
  - feat(utils): add `reverseResolveAlias` util (#173) ([#23](https://github.com/Thirumurugan-12/pathe/pull/23))
- **v4.1.1** from v4.1.0, 3 PR(s): [PR #28](https://github.com/Thirumurugan-12/pathe/pull/28) · [draft release](https://github.com/Thirumurugan-12/pathe/releases/tag/untagged-3fd24e2bd47a2c1ba04a)
- **v4.1.2** from v4.1.1, 1 PR(s): [PR #30](https://github.com/Thirumurugan-12/pathe/pull/30) · [draft release](https://github.com/Thirumurugan-12/pathe/releases/tag/untagged-60f8aef66f659b30f1af)
- **v4.1.3** from v4.1.2, 4 PR(s): [PR #35](https://github.com/Thirumurugan-12/pathe/pull/35) · [draft release](https://github.com/Thirumurugan-12/pathe/releases/tag/untagged-b3ffddcd371f9ca600aa)

## Risky

- **v1.1.3**: 1 PR(s) changed no public API, so their level rests on their titles alone (#10).
- **v2.0.0** #15 `feat: add `posix` and `win32` exports to match `node:path` (#193)`: labelled feature, but the code changes `default`, adds `Pathe`, `posix`, `win32`: breaking. Released as breaking, whatever the label says.
- **v2.0.0**: the type checker could not judge 1 changed export(s), so the strict text rule did: #15 `default` (kind changed from namespace to unknown).
- **v4.1.0**: 1 PR(s) changed no public API, so their level rests on their titles alone (#23).
- **v4.1.1**: 1 PR(s) changed no public API, so their level rests on their titles alone (#27).
- **v4.1.2**: 1 PR(s) changed no public API, so their level rests on their titles alone (#29).
- **v4.1.3**: 1 PR(s) changed no public API, so their level rests on their titles alone (#34).

## Refused

- Nothing refused.

## Numbers

| Release | Gate | Issues before → after | Tests | Repair rounds | Time |
|---|---|---|---|---|---|
| v1.1.3 | OK | 0 → 0 | pass | 0 | 10 min |
| v2.0.0 | OK | 0 → 0 | pass | 0 | 1 min |
| v3.0.0 | OK | 0 → 0 | pass | 0 | 1 min |
| v4.0.0 | OK | 0 → 0 | pass | 0 | 1 min |
| v4.1.0 | OK | 0 → 0 | pass | 0 | 1 min |
| v4.1.1 | OK | 0 → 0 | pass | 0 | 1 min |
| v4.1.2 | OK | 0 → 0 | pass | 0 | 1 min |
| v4.1.3 | OK | 0 → 0 | pass | 0 | 0 min |

Restarts survived: 4.

## Needs you

- Publish the draft release [v1.1.3](https://github.com/Thirumurugan-12/pathe/releases/tag/untagged-807ff250480854ee7da5). I tagged it; I did not announce it.
- Publish the draft release [v2.0.0](https://github.com/Thirumurugan-12/pathe/releases/tag/untagged-5de68e675fde92acd4d6). I tagged it; I did not announce it.
- Publish the draft release [v3.0.0](https://github.com/Thirumurugan-12/pathe/releases/tag/untagged-25f3d89def54aa402fea). I tagged it; I did not announce it.
- Publish the draft release [v4.0.0](https://github.com/Thirumurugan-12/pathe/releases/tag/untagged-9359ad1d375d8137abd8). I tagged it; I did not announce it.
- Publish the draft release [v4.1.0](https://github.com/Thirumurugan-12/pathe/releases/tag/untagged-aaa65691d4e42d0b880d). I tagged it; I did not announce it.
- Publish the draft release [v4.1.1](https://github.com/Thirumurugan-12/pathe/releases/tag/untagged-3fd24e2bd47a2c1ba04a). I tagged it; I did not announce it.
- Publish the draft release [v4.1.2](https://github.com/Thirumurugan-12/pathe/releases/tag/untagged-60f8aef66f659b30f1af). I tagged it; I did not announce it.
- Publish the draft release [v4.1.3](https://github.com/Thirumurugan-12/pathe/releases/tag/untagged-b3ffddcd371f9ca600aa). I tagged it; I did not announce it.

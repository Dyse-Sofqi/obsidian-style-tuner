# Style Tuner — handover notes

This repository is the independent maintenance fork of
[mgmeyers/obsidian-style-settings](https://github.com/mgmeyers/obsidian-style-settings),
renamed to **Style Tuner** (`style-tuner`).

## What was changed during handover

### Identity (branding surface)

- `manifest.json`: plugin id `obsidian-style-settings` → `style-tuner`,
  display name "Style Settings" → "Style Tuner", author set to Sofqi
  (`Dyse-Sofqi`), funding URL carried over from the maintainer's other plugin,
  version reset to `1.0.0`.
- `package.json`: package name, author, and license field fixed to `GPL-3.0`
  (upstream `LICENSE.md` is GPL-3.0 while the upstream package.json said `MIT`
  — that was an upstream metadata mistake; GPL-3.0 is authoritative).
  Duplicate `test` script entry removed. Version reset to `1.0.0`.
- `versions.json`: reset to `{ "1.0.0": "0.11.5" }` so the new plugin starts a
  clean version history.
- `README.md`: rewritten for Style Tuner with fork attribution, installation
  instructions (BRAT + manual), and the full `/* @settings` documentation
  carried over from upstream.
- `CONTRIBUTING.md`: expanded with dev setup and GPL-3.0 contribution terms.

### Code (user-visible strings only)

- Command `show-style-settings-leaf` → `show-style-tuner-leaf` → `show-view`
  (the command id no longer repeats the plugin id, per Obsidian's
  `obsidianmd/commands/no-plugin-id-in-command-id` rule; Obsidian adds the
  plugin id namespace itself). Display name "Show style settings view" →
  "Show Style Tuner view" and unchanged since.
  **Note**: renaming the id drops any hotkey the user had bound to the old id.
- Item view `getDisplayText()` → "Style Tuner".
- Settings-search integration: registers under tab id `style-tuner`
  and name "Style Tuner"; also unregisters the legacy
  `obsidian-style-settings` and `obsidian-style-tuner` tab resources to
  clean up stale entries.
- Log/warning prefixes: "Style Settings: ..." → "Style Tuner: ...".
- Console locale error message updated.

### Deliberately kept for ecosystem compatibility

- `/* @settings` comment format — the YAML schema is a de-facto standard used
  by themes and snippets.
- Workspace event `parse-style-settings` (and the `css-change` source filter
  value `style-settings`) — documented plugin interface; third-party plugins
  already trigger it by that name.
- `body.css-settings-manager`, `body.theme-light.css-settings-manager`,
  `body.theme-dark.css-settings-manager` classes — themes reference them in
  CSS (see the README themed-color example).
- Internal `style-settings-*` CSS class names and `.modal-style-settings` —
  plugin-internal styling hooks; renaming them would only churn CSS.
- Settings storage still uses section/setting ids parsed from `@settings`
  blocks, so existing user configurations remain valid.

## Release process

1. **Version step is always 0.0.1 (patch only)** — every release bumps just the
   last digit, no matter how big the change is (`1.3.6` → `1.3.7`). `npm version
   patch --no-git-tag-version`, then `npm run bump` (which refuses any other
   step and tells you the expected next version), and add a CHANGELOG entry for
   the version.
2. Commit, tag, and push. If `github.com` git endpoints are unreachable, the
   REST-API object push (blobs → tree → commit → tag → refs, replicating local
   shas byte-exactly, as done for 1.3.2/1.3.3) works over `api.github.com`.
3. Create the GitHub Release: `gh release create <tag> main.js manifest.json
   styles.css --notes-file <notes>` (notes = the CHANGELOG section + a CHANGELOG
   link). The Gitee mirror is supposed to sync code and tags automatically, but
   it has silently stalled before (main stuck at an older commit, releases'
   tags resolving to that stale commit). **Verify with
   `git ls-remote https://gitee.com/sofqi/obsidian-style-tuner.git`** and, if it
   lags, push directly: `git push https://gitee.com/<owner>/<repo>.git main:main
   "+refs/tags/<tag>:refs/tags/<tag>"` (git over https to gitee.com works even
   when github.com TLS is broken; credentials come from the OS credential store).
   Releases never follow the mirror — they must be created on the Gitee side.
4. Mirror the release to Gitee: `npm run gitee-release -- <tag>` (or
   `node gitee-release.mjs <tag>`). Idempotent: reuses an existing Gitee release,
   skips already-uploaded assets, and re-aligns the body with CHANGELOG. It
   creates the release only — the tag itself must already exist on Gitee (that's
   what step 3's check is for).
5. Keep the `versions.json` ↔ `manifest.json` mapping consistent for every release.

## Local development

```bash
yarn install
npm run dev      # esbuild watch
npm run test     # vitest
npm run build    # typecheck + production bundle
npm run lint
```

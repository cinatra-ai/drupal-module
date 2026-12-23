# `.drupalorg/` — Drupal.org project-page source material

This directory holds everything needed to create and dress the module's
**drupal.org project page + Project Browser listing**. The drupal.org project is
currently **parked** (not yet created); this material is staged so it is ready to
paste/promote the moment the project is created.

Nothing here ships to end users: the whole directory is `export-ignore`d in
`../.gitattributes`, so `git archive` (the drupal.org packager) excludes it from
the release tarball.

## Contents

| Path | What it is |
|---|---|
| `project-page.md` | The project-page copy: short summary (≤200 chars), full description body, categories, maintenance/dev status, resources/links, logo spec, and the embedded screenshots + alt text. |
| `generate-logo.mjs` | Deterministic generator for the project logo, derived from the Cinatra design system: the Cinatra mark in ink on white. |
| `images/logo.png` | The Project Browser project logo: 512×512 PNG, square corners, under 10 KB. |
| `images/logo_svg.txt` | Vector master of the logo for crisp rendering (`logo_svg.txt` is the name Project Browser reads). |
| `images/screenshot-*.png` | Project-page screenshots — real captures against a live Drupal + Cinatra stack (`screenshot-connect.png`, `screenshot-in-action.png`), embedded in `project-page.md` with captions. |

## At project-creation time

1. Create the project at `https://www.drupal.org/project/cinatra` (machine name
   `cinatra`, matching `cinatra.info.yml` / `composer.json`).
2. Paste the fields from `project-page.md` into the project node.
3. Promote the logo to the repo root on the default branch (Project Browser
   requires it there):

   ```sh
   cp .drupalorg/images/logo.png      ./logo.png
   cp .drupalorg/images/logo_svg.txt  ./logo_svg.txt
   git add logo.png logo_svg.txt && git commit -m "chore: add Project Browser logo"
   ```

   > Note: the repo-root `logo.png` / `logo_svg.txt` should NOT be
   > `export-ignore`d — Project Browser reads them on the default branch, and
   > shipping them is harmless. Only this staging directory is export-ignored.

4. Capture the screenshots per the plan and attach them to the project page's
   Images field. Do **not** put the logo in the Images field (deprecated).

## Brand provenance

Logo geometry and colour come from the Cinatra design system:
- `assets/logo/next/mark.compact.svg`: the decided Cinatra mark, the same path
  the module widget draws.
- Ink only: the mark in the ink of the master (`#000`) on white (`#ffffff`). No
  brand colour, no gold.

Voice rules (the Cinatra brand trademark guidance): this is an open source project — write plain
"Cinatra" with no trademark glyphs; write "open source" unhyphenated.

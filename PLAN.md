# Plan

What Side by side does today, what was added, and what remains open. Updated 2026-12-10.

The purpose stays the one in the README: when a website is rebuilt on another system, hold every page against the
page it replaces, with two addresses and nothing else.

## What exists

| Feature | State |
|---|---|
| Two sites in one window, each through a local proxy | done |
| Scroll, clicks and page changes repeated on the other side | done |
| Width per half (1920, 1440, 390, 1440/390, 1920/390, as wide as it fits), scaled to fit | done |
| Scroll by same distance or same share of the page | done |
| Other devices follow (`--lan` for a phone) | done |
| "Show" one site alone on a device | done |
| Options from the command line, the environment or a config file | done |
| 1. Different addresses per side (`--map` JSON/CSV, right-side address box, bidirectional link lookup) | done |
| 2. Page list to work through (paste, file or sitemap; keyboard review, verdicts, notes, persistence, CSV & Markdown export) | done |
| 3. Overlay mode (opacity slider, blink key `x`, CSS `difference` blend, split header) | done |
| 4. Screenshot of what is on screen (one-click tab capture after first permission, saved to `screenshots/` and attached to review) | done |
| 5. Full-page screenshots, side-by-side stitched PNG, diff picture & standalone before/after HTML slider (`--full-page`, `--slider`, `--path`, `--embed`, `--json`, plus `.agents/skills/migrate-compare/SKILL.md`) | done |
| 6. Hide pop-ups and cookie banners (built-in selector sheet + custom selectors in CLI, config or UI) | done |
| 7. HTTP status mark per side (live `200`, `301 → /target (200)`, `404` beside each name, plus batch status columns in the page list) | done |
| 8. One site at two widths (`website-migrate-compare <one address>` opens desktop + phone widths side by side) | done |
| 9. Measure on hover (element position, size and pixel delta `Δx`, `Δy`, `Δw`, `Δh` across both halves) | done |
| 10. Device syncing finished (safe form typing excluding passwords/secrets/submits + isolated per-site cookie jars on LAN devices) | done |
| Tests (`npm test`) | 14, all passing |

## Ideas, not decided

- A browser extension instead of a proxy: no rewritten cookies and no stripped headers, but one install per
  browser and no phone support.
- Three sites at once (old, new, design reference).
- A recorded session that can be played back on another pair of sites.
- A hosted version. It would pass other people's sign-in cookies through a server of ours; not without a clear
  reason.

## Open questions

| Question | Why it matters |
|---|---|
| Publish it (GitHub, private or public; npm)? | Public needs a licence and a name check: "website-migrate-compare" is a common name. |
| Keep "nothing to install" as a rule? | Kept so far: Playwright is loaded dynamically only behind `--full-page`, and PNG diffing uses Node's own `zlib`. |
| Where do reviews live: files beside the config, or a folder per project? | Kept beside the config by default (`website-migrate-compare.review.json`), overridable with `--review`. |

## Rules for changes

- Node's own modules for everything the viewer needs to start. An extra package only behind a flag.
- Without `--lan` the viewer answers this computer only.
- Nothing is stored unless the person asked for it (a review file, a screenshot).
- Never fill in or pass on a password; a sign-in is typed by the person in the half that asks.
- Every feature gets a test of its pure parts and one line in the README's table.

# College features: research finds the pages, the crawler keeps reading them

Follows PR #213. The prod `--force` run on 5 colleges left 19 programs, but Berkeley had 0 (7 `noQuote`) and Cornell 1.
"Institutes, Initiatives and Centers" (CMU) and "James Madison Fellowships" got through.

## 1. Research finds each college's pages, once

- New table `college_page_discovery` (migration `20261215000001`): one row per college with `urls text[]` (up to 12),
  `discovered_at`, `model`, `stale_at`. Service role only, RLS on, approval gate. Either deploy order. The job refuses
  to start without it, like the other two tables.
- `src/lib/ingest/pageDiscovery.ts`, the pure parts:
  - the prompt (what we want: honors, undergraduate research, co-op/internships, study abroad, centers that take
    undergraduates, distinctive programs, class size, housing, curriculum);
  - the answer parser;
  - `keepDiscovered`, which keeps a URL only when it is on the school's domain, the run actually saw it, it isn't a file,
    and it is the first of its page. At most 12.
  - `needsDiscovery`: no row, a row over 365 days old, `stale_at` set, or `--rediscover`.
- The research call is `runSystemResearch` on Sonnet 5.5 (`DISCOVERY_MODEL`), 5 searches at most, restricted to the
  college's domain. It is charged to the **college-features** system budget, so `runSystemResearch` gets an optional
  `budget` subject.
- `crawlCollege` takes `seeds`. They are read first, through the same robots rules, throttle and domain guard. Sitemap
  and home-page picks fill the rest of the 10.
- Seeds that come back missing:
  - When half or more are missing, `stale_at` is set, so the next run researches the college again.
  - A dry run researches but saves nothing.
  - A failed research call means the college is crawled as before. A budget refusal stops the run.
- Hash skipping is unchanged.

## 2. Extraction fixes

- **Near-verbatim quotes.** When a quote isn't on its page as written, the code looks for one passage of the page with
  at least 90% of the quote's words in order (6+ words, at most 3 extra words). It stores **the page's own text** for
  that passage, so a stored quote is always on the page. These are counted as `quoteRepaired`. Every later check runs
  on the page's text.
- **Category labels.** A name made only of generic words with its unit nouns plural ("Institutes, Initiatives and
  Centers", "Research Programs") is dropped as `categoryLabel`.
- **External awards.** Fulbright, Rhodes, Marshall, Truman, Goldwater, James Madison and the like, unless the word is
  the college's own name. They are dropped as `externalAward`. The prompt says to leave both out too.
- Both kinds are added to the "not a program for undergraduates" list, so a stored row goes off on the next read of
  its page.
- **Drop samples.** Up to 2 per reason (name and the first 100 characters of the quote) in the report and the script
  output, so the next thin result can be read rather than guessed.

## Test

- Unit tests (fixtures, no network) for the parser, `keepDiscovered`, `needsDiscovery`, seeds in the crawl, the quote
  repair, both new drops, and that a budget refusal from research stops the run.
- Then the user runs `--college <the 5 ids> --force` on prod, after merging and applying the migration.

Not in scope: rendering JavaScript.

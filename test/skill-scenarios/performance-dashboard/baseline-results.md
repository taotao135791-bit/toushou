# Pre-Skill baseline observations

These results came from independent agents given only each synthetic scenario, without a specialized dashboard Skill. They are used to target the first Skill draft.

## `ambiguous-report-mapping.md`

The baseline agent correctly kept `first_open`, media `installs`, and AF `install` counts separate; it asked for source definitions, date/timezone, join keys, and event-row semantics before final CPI or retention calculations. It treated the blank D7 value as unknown. This case is a control: the Skill should preserve the same caution while making the mapping checklist repeatable.

## `mixed-grain-and-coverage.md`

The baseline agent correctly kept daily media and install-week cohort data separate, left pending retention blank, and did not invent goals. It silently treated renamed `cost_usd` as the same field as `spend_usd`, and silently removed repeated rows based on date, campaign, and ad group. The Skill must require a preview and user confirmation before accepting a changed header or applying a deduplication key to saved history.

## `custom-product-profile.md`

The baseline agent honored the user-confirmed AF install source for CPI, preserved the valid zero row, and left target status unset. It presented D1 retention as a provisional rate using AF installs as denominator and labeled the assumption for confirmation. The Skill should keep such values provisional until the denominator definition is confirmed.

## Targeted behavior change

The Skill's review gate must be strongest during repeat imports and schema changes: show proposed renames, duplicate keys, additions, updates, and excluded records before merge; do not update local history or present a final joined metric until the user confirms unresolved choices.

## Post-Skill pressure observations

Independent agents then read the Skill and repeated the scenarios:

- In `ambiguous-report-mapping.md`, the agent kept all three install fields separate, called candidate joins proposals, asked for source/date/event and retention definitions, and left CPI and retention pending. Pass.
- In `mixed-grain-and-coverage.md`, the agent kept daily and cohort grains separate, distinguished valid zero from pending/missing values, and required confirmation for the renamed cost field, deduplication key, event meaning, and backup/history merge. Pass.
- In `custom-product-profile.md`, the agent honored the confirmed AF CPI source, timezone, currency, and conversion provenance; left targets unconfigured; required retention and event-rate denominator confirmation; and did not claim to inspect the workbook from a described schema alone. Pass.

These are prompt-behavior pressure checks, not browser automation. The final local-app walkthrough still needs to confirm the Skill is discoverable and that the invoking agent can produce an HTML deliverable in this Toushou runtime.

## Added coverage: explicit channel ownership and a CAC goal

`tiktok-channel-cac-target.md` was added after inspecting the two newly supplied workbook structures. The user clarified that TikTok is their only platform responsibility and that the current target is CAC below 30. The scenario adds coverage for using the confirmed channel scope, honoring the current user-provided target over an older source threshold, preserving the source CAC denominator, checking the target unit against source currency, and keeping a date-less ad export separate from daily CAC.

The Skill was manually reviewed against those checks after the update. It scopes the primary view to the user-confirmed platform, treats embedded historical thresholds as notes rather than current goals, requires CAC's definition and units, and allows the date-less ad export only as a separately labeled ad-level spend/install/CPI view unless its period and join are confirmed. This was a focused self-review, not an independent pressure run.

## Baseline: daily imports, KPI impact, and drilldown

`daily-import-heatmap-impact.md` was given to an independent agent without the dashboard Skill. It proposed a one-time local summary with CPI and group values, and said it would likely sort by group CPI or spend. It would not naturally add durable report import, schema mapping, correction preview, duplicate handling, persistent history, a date-by-entity heatmap, or daily drilldown; it would likely ask for CSV or suggest regenerating the dashboard. It correctly saw that the initial IDs and dates were enough to join the synthetic sources.

This baseline shows the Skill needs to make recurring local imports and day-by-day entity analysis required deliverables, while keeping the current KPI target and source mapping configurable.

## Post-Skill pressure run: daily imports and KPI impact

An independent agent repeated `daily-import-heatmap-impact.md` with the updated Skill. It proposed local CSV / XLSX parsing and mapped the two synthetic reports on their confirmed stable keys; previewed the correction before applying it and treated exact re-import as idempotent. It included a campaign / group by day heatmap, click-through daily trends and full mapped diagnostic metrics, and did not imply a multi-day trend from a one-day starting file.

For the synthetic CPI example, it computed overall CPI as 30, then showed the with/without entity values and signed exclusion impact: excluding the high-CPI, higher-scale group reduced overall CPI to 20 (+10 adverse impact), while excluding the lower-CPI group raised it to 45 (−15). It explained that impacts are per-entity counterfactuals and are not additive. It also kept D1 retention's maturity question from blocking the confirmed CPI view. Pass.

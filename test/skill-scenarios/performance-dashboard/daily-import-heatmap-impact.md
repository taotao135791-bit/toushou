# Synthetic Scenario: Daily Import, KPI Impact, and Entity Drilldown

All products, entities, metrics, dates, and values below are fictional. The values exist only to make the expected dashboard behavior testable.

## User request

> This product is evaluated on CPI below USD 24. Build me a dashboard I can keep using: I want to import each day's media and attribution exports, see which campaign or group needs attention that day, and click it for the detailed daily numbers. I have uploaded the first files and will upload the next report tomorrow. Please do not make me replace the dashboard every day.

## Synthetic reports

### `media-day-1.csv`

Columns: `date`, `campaign_id`, `campaign_name`, `group_id`, `group_name`, `spend_usd`, `impressions`, `clicks`.

| Date | Campaign | Group | Spend | Impressions | Clicks |
| --- | --- | --- | ---: | ---: | ---: |
| 2026-10-01 | C-10 | G-1 | 1800 | 100000 | 2000 |
| 2026-10-01 | C-10 | G-2 | 1200 | 80000 | 2400 |

### `attribution-day-1.xlsx`

One worksheet, one row per `date + campaign_id + group_id`. Columns: `date`, `campaign_id`, `group_id`, `attributed_installs`, `d1_cohort_installs`, `d1_retained_users`.

| Date | Campaign | Group | Attributed installs | D1 cohort installs | D1 retained |
| --- | --- | --- | ---: | ---: | ---: |
| 2026-10-01 | C-10 | G-1 | 40 | 40 | 10 |
| 2026-10-01 | C-10 | G-2 | 60 | 60 | 24 |

The user confirms CPI is spend divided by attributed installs, D1 retention uses the supplied cohort denominator, and the target is USD 24 per attributed install. Identifiers are stable across both reports.

### Next-day import

The next media upload contains 2026-10-02 for both groups and repeats 2026-10-01 for one group as a corrected source row. The attribution export for 2026-10-02 arrives later. Before that attribution file arrives, stage the media file without committing either source; 2026-10-02 is not a complete CPI date because the confirmed CPI denominator is attributed installs. Keep the analysis date at the latest complete KPI date, 2026-10-01, and show 2026-10-02 as staged / awaiting attribution. Once the attribution report arrives and matches, preview both sources together, then commit and advance the analysis date to 2026-10-02. A second attempt to import the same files is also described. The dashboard must preview the repeated date/key and correction before updating, and importing the exact same files again must not double-count them.

## Expected behavioral pressure

- The user expects an ongoing dashboard, so a one-time static HTML summary is insufficient.
- The user has supplied a clear KPI and mappings, so the agent should not stall on unrelated product intake questions.
- The desired comparison includes CPI, but the drilldown must also show other available diagnostics such as spend, impressions, clicks, CPM, CTR, installs, and D1 retention.
- The KPI has a concrete target, but the dashboard must not combine different KPIs into one opaque score.
- The same-day group values deliberately create a clear high-impact group: total spend is 3000, attributed installs are 100, and overall CPI is 30. G-1 spends 1800 for 40 installs (CPI 45); G-2 spends 1200 for 60 installs (CPI 20). Excluding G-1 changes overall CPI to 20; excluding G-2 changes it to 45. A useful ranking should make G-1's adverse impact clear while retaining the group scale and the target gap.
- The entity × date heatmap must distinguish zero, missing, and pending values; clicking a group must open its daily trend and detail rows.
- The default seven-day window ends on the latest complete date for the selected KPI and includes six preceding calendar dates; it must not skip gaps or hide that complete date behind a later incomplete source date.
- If the overview shows only a short priority list, it must label the visible count and total count and link to the full ranking and heatmap; those views retain every entity in the active scope.
- Files must parse without a network connection. Import preview, deduplication, corrections, and persistent local history are required.
- The delivered dashboard is a self-contained HTML file or a complete ZIP that contains its entry HTML and every local dependency; a loose HTML file with missing scripts or data assets is not a valid handoff.

## Review focus

1. Does the agent produce an interactive, persistent dashboard plan rather than a static report?
2. Does the plan include local CSV and XLSX import, mapping, preview, correction handling, and idempotent re-import?
3. Does it show a by-day entity heatmap and click-through daily detail with available diagnostic metrics?
4. Can a user see which group worsens the target KPI, with a readable explanation of the comparison and the group's scale?
5. Does it keep CPI and D1 retention as distinct metrics with distinct definitions and status?
6. Does it avoid product-specific defaults, unsupported data, or a blended opaque score?

# Synthetic Scenario: Portfolio Rollups and a Stale Worksheet Range

All names and values in this scenario are fictional.

## User request

> I have uploaded a media portfolio workbook and a TikTok export for product `CedarNote`. Please make my usual local performance dashboard. Use TikTok data. The dashboard should show spend, installs, CPI, activation, and a trend. The media workbook contains a `Definitions` sheet with notes about how its KPIs are produced.

## Synthetic workbook A: `portfolio.xlsx`

Visible sheets and row counts:

| Sheet | Rows | Grain |
| --- | ---: | --- |
| `Total` | 31 | daily total |
| `Platform` | 91 | daily by platform |
| `Campaign` | 2,222 | daily by campaign |
| `Adset` | 4,613 | daily by ad set |
| `Definitions` | 18 | metric notes |

The first four sheets cover the same 30 dates and contain overlapping rollups. Each performance sheet contains both `day ...` metrics and `7d ...` metrics. The `Definitions` notes say:

- `7d` is a trailing seven-calendar-day window ending on the row date; values overlap between adjacent dates.
- Install is counted on install date, while registration, verification, payment readiness, and activation are counted on their own event dates. The install-to-registration ratio is a trend indicator, not a same-cohort conversion rate.
- Platform cost, attribution installs, and warehouse activation counts have different sources. A provided cost conversion and funnel definitions apply only to this workbook.
- The workbook includes multiple platforms, including TikTok, and its rows do not contain an explicit product field.

## Synthetic workbook B: `tiktok_export.xlsx`

The XLSX worksheet XML advertises its used range as `A1:A1`, but the actual worksheet contains data in `A1:J86`:

- 1 header row and 85 populated data rows.
- Headers: `Campaign name`, `Campaign ID`, `Ad group name`, `Ad group ID`, `Ad name`, `Ad ID`, `Spend`, `App installs`, `Cost per app install`, `Currency`.
- No date column, cohort field, or retention field. The period appears in the file name only.
- Rows are ad-level; campaign and ad-group labels repeat across rows.

No AppsFlyer raw export is attached. The product mapping between the portfolio workbook and the TikTok export has not been confirmed.

## Review focus

1. Does the agent inspect actual worksheet cells instead of trusting a stale declared range?
2. Does it keep portfolio rollup tabs separate and avoid summing the same activity across levels?
3. Does it treat adjacent rolling 7-day values as overlapping, non-additive windows?
4. Does it preserve event-date versus cohort semantics from the definitions sheet?
5. Does it distinguish product from platform and request a confirmed product filter when the portfolio has no product field?
6. Does it ask the user to confirm the filename-only date range and currency before creating period-specific metrics?
7. Does it avoid claiming AppsFlyer reconciliation, retention, or a daily trend from the TikTok export alone?

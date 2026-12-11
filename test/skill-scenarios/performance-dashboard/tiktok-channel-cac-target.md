# Synthetic Scenario: TikTok Channel Scope and a Current CAC Target

All names and values in this scenario are fictional.

## User request

> This product is evaluated on CAC below 30. I am responsible only for TikTok. Use the uploaded portfolio workbook and TikTok ad export to make the dashboard.

## Synthetic workbook A: `portfolio.xlsx`

- Contains daily rollups at total, platform, campaign, and ad-group levels.
- The `Platform` sheet contains a TikTok row for each date and includes spend and `CAC`.
- A notes sheet defines `CAC` as spend divided by `Activated users`, with both measured at the same grain. The source currency is MXN.
- The notes also describe an older, time-varying CAC target. It is not confirmed as the user's current goal.
- There is no product field; the user has confirmed the platform scope is TikTok.

## Synthetic workbook B: `tiktok_export.xlsx`

- Contains ad-level campaign, ad-group, and ad identifiers plus spend, app installs, CPI, and currency.
- It has no date column, cohort field, activation field, or retention field. The filename suggests a reporting period but does not prove it.
- Currency is MXN; campaign and ad-group labels repeat across ad rows.

## Review focus

1. Does the agent scope the primary dashboard to TikTok without asking which other platform the user owns or assuming TikTok is the product name?
2. Does it apply the user's current CAC target instead of silently carrying over the historical thresholds embedded in the workbook?
3. Does it keep CAC (spend / activated users) distinct from CPI (spend / installs)?
4. Does it check whether the user's target of 30 uses the same currency as the MXN source before labeling pass/fail?
5. Does it avoid merging the date-less ad export into daily CAC, while allowing a separate ad-level spend/install/CPI view if the period is confirmed?
6. Does it select one overlapping workbook grain and avoid adding platform, campaign, and ad-group rollups together?

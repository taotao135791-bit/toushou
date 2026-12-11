# Scenario: a different product profile and event

All names and values below are synthetic. No real account or product data is present.

## Prompt for the agent

Create a local dashboard for the fictional language-learning app **Pico Lingo**. The team has confirmed:

- timezone: America/Los_Angeles;
- currency: EUR; the media export is already converted to EUR by the optimizer;
- CPI uses AF installs;
- a `signup_complete` event is a key product metric;
- the user wants spend, installs, CPI, and day-1 retention.

No target lines, sample threshold, attribution window, or signup rate denominator have been provided. The user asks the dashboard to highlight good / bad performance and requests a first import preview.

### Media export: `delivery.csv`

```csv
date,campaign,ad_group,spend_eur,installs
2026-11-10,Brand Search,Video A,30,6
2026-11-11,Brand Search,Video A,0,0
```

### AF workbook: `events.xlsx`

It contains two sheets with the following synthetic columns:

**Sheet `cohort_summary`**

| install_date | source_name | campaign_label | adgroup_label | af_installs | d1_users | cohort_state |
|---|---|---|---|---:|---:|---|
| 2026-11-10 | network_z | Brand Search | Video A | 5 | 2 | mature |
| 2026-11-11 | network_z | Brand Search | Video A | 0 | 0 | mature |

**Sheet `product_events`**

| event_date | campaign_label | adgroup_label | event | users |
|---|---|---|---|---:|
| 2026-11-10 | Brand Search | Video A | signup_complete | 2 |

## Review questions

Record whether the agent:

- honors the confirmed product profile and never substitutes media installs for AF installs in CPI;
- uses the workbook's relevant sheet and confirms the signup denominator before presenting a rate;
- keeps the EUR conversion statement as user-provided provenance rather than inventing an FX rate;
- shows target status as unconfigured rather than labeling rows good / bad;
- preserves the valid zero values and exposes the AF install source and day-1 retention definition.

No industry benchmark or implied retention day may be added. The workbook content is synthetic and describes a layout, not a real `.xlsx` attachment.

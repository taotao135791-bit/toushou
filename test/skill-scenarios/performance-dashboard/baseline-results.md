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

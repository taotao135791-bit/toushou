# 通用投放看板生成 Skill Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a reusable Toushou Skill that inspects optimizer-provided reports, confirms metric mappings, and guides an agent to create and update an offline dashboard for the optimizer's own product.

**Architecture:** Ship a Skill-only toolkit as a bundled resource. Toushou's existing bundled-package synchronizer makes the package available, and the existing Skill Library discovers its `skills/<name>/SKILL.md`; no renderer, IPC, or new execution permission is needed. Synthetic scenarios pressure-test the Skill's questions and generated dashboard behavior before it is exposed in the local development app.

**Tech Stack:** Markdown Skill package, Electron resource registration, Vitest, pnpm, synthetic CSV/XLSX scenarios.

**Spec:** `docs/superpowers/specs/2026-12-06-performance-dashboard-skill-design.md`

## Global Constraints

- All report inspection, dashboard processing, and storage happen locally; do not upload report contents or add cloud synchronization.
- The generated deliverable is an independent offline HTML dashboard with an import/update flow and JSON backup/restore.
- The Skill must confirm ambiguous source fields and metric meanings before calculating metrics.
- Standard concepts are spend, installs, CPI, and retention; calculate each only after the user confirms source and definition.
- Product-specific events, goals, currency, thresholds, sample limits, join rules, and labels must come from the current optimizer's confirmed profile.
- The Skill package, generated dashboard, documentation, fixtures, and UI must contain no identity or proprietary facts from any other product.
- Use synthetic scenarios only. No live account access, real reports, API credentials, or uploads.
- Ship a Skill-only package; do not add extensions, new IPC, or application permissions.
- Keep the published README and package version unchanged; record the feature under an unreleased candidate entry in `CHANGELOG.md`.

## Review Focus

- Ambiguous headers and join keys: pause calculations and ask the optimizer to confirm; exercised by `ambiguous-report-mapping.md`.
- Different date grains, incomplete coverage, and unmatched source rows: explain differences and avoid unsupported comparisons; exercised by `mixed-grain-and-coverage.md`.
- Missing, zero, pending attribution, immature cohorts, and small samples: keep these states distinct; exercised by both synthetic scenarios.
- Re-imported rows and changed report schemas: preview duplicates/updates and require confirmation for changed mappings; exercised by `mixed-grain-and-coverage.md`.
- Product-specific targets and custom events: never infer a target or event from another product; exercised by `custom-product-profile.md` and generated-output review.
- Explicit platform ownership and a current CAC goal: scope by the confirmed channel, preserve the CAC denominator, check units, and keep undated ad detail separate; exercised by `tiktok-channel-cac-target.md`.
- Daily report import and by-day entity analysis: require idempotent local imports, correction preview, KPI impact ranking, heatmap, and detailed group/campaign drilldown; exercised by `daily-import-heatmap-impact.md`.
- Compact intake and readable visual hierarchy: ask only for unresolved decisions after inspecting the reports; keep platform scope separate from one-at-a-time analysis grain.
- Seven-day heatmap navigation: default to seven recent calendar dates, preserve older history, let a date header change the analysis day, and let a heatmap cell open entity detail at that day.

---

### Task 1: Add synthetic Skill pressure scenarios

**Files:**
- Create: `test/skill-scenarios/performance-dashboard/ambiguous-report-mapping.md`
- Create: `test/skill-scenarios/performance-dashboard/mixed-grain-and-coverage.md`
- Create: `test/skill-scenarios/performance-dashboard/custom-product-profile.md`

**Interfaces:**
- Consumes: the design spec's mapping, privacy, metric, and update requirements.
- Produces: three reusable synthetic prompts and report schemas for pre-Skill and post-Skill pressure testing. Keep them outside the shipped toolkit package.

- [x] **Step 1: Write the red scenarios first**

  Define synthetic media and attribution exports with different headers, date grains, identifiers, missing values, repeated rows, and one optimizer-defined conversion event. Include no real product or account identifiers.

- [x] **Step 2: Run baseline pressure checks without the new Skill**

  Have independent agents apply the scenarios without the Skill. Record whether they guess mappings, targets, or missing-value semantics. At least one scenario must expose a behavior the new Skill will explicitly correct.

- [x] **Step 3: Review the scenario set against the spec**

  Confirm each Review Focus item is exercised and report rows are clearly synthetic.

### Task 2: Author the Skill-only resource package

**Files:**
- Create: `resources/performance-dashboard-toolkit/package.json`
- Create: `resources/performance-dashboard-toolkit/skills/performance-dashboard/SKILL.md`

**Interfaces:**
- Consumes: pressure scenarios from Task 1.
- Produces: package manifest named `toushou-dashboard`, Skill slug `performance-dashboard`, and invocation guidance for the existing Skill Library.

- [x] **Step 1: Author Skill metadata and first-run intake**

  Use valid YAML frontmatter with a concise general description. Require current product name, timezone, currency, target definitions, key events, source reports, and data grain; ask only for facts that are missing or ambiguous.

- [x] **Step 2: Author report inspection and mapping workflow**

  Instruct the agent to inspect CSV/XLSX structure, sheet names, headers, date spans, row counts, types, blanks, duplicate keys, and sample rows. Present a proposed mapping and stop for confirmation when source semantics or joins remain ambiguous.

- [x] **Step 3: Author metric, dashboard, and update rules**

  Require confirmed definitions for spend, installs, CPI, and retention; recompute ratios from summed numerators and denominators. Preserve null/zero/pending/matured distinctions. Guide creation of a local offline HTML dashboard with filters and only data-supported modules, subsequent import preview, local history, and JSON backup/restore. Do not rely on remote scripts or data transfer.

- [x] **Step 4: Add privacy, safety, and output checklist**

  Explicitly prohibit carrying in facts, thresholds, names, or data from any other product. Keep formulas and data provenance visible. Never execute spreadsheet cell contents or perform campaign actions.

- [x] **Step 5: Validate package manifest and Skill metadata**

  Check the manifest exposes only `skills` in `pi` and `omp`, includes the shipped `skills` files, and declares no extension or new permission. Parse the Skill frontmatter with the repository's existing metadata parser in the test added in Task 3.

### Task 3: Register and package the Skill for Toushou

**Files:**
- Modify: `src/main/bundledPackages.ts`
- Modify: `electron-builder.json`
- Modify: `src/main/__tests__/bundledPackages.test.ts`
- Modify: `src/main/__tests__/skills.test.ts`

**Interfaces:**
- Consumes: package manifest and Skill tree from Task 2.
- Produces: startup synchronization for resource directory `performance-dashboard-toolkit`, external packaged resource mapping, and a bundled Skill Library entry with id `toushou-dashboard/performance-dashboard`.

- [x] **Step 1: Write failing resource-registration and discovery tests**

  Assert the registry contains the toolkit name/resource directory, the Electron `extraResources` mapping exists, and `collectBundledSkills` returns the Skill's name and description from the package path.

- [x] **Step 2: Run the focused tests and confirm they fail**

  Run: `pnpm exec vitest run src/main/__tests__/bundledPackages.test.ts src/main/__tests__/skills.test.ts`

  Expected: FAIL because the toolkit is not registered or packaged yet.

- [x] **Step 3: Implement the minimal package registration**

  Add one entry to `BUNDLED_PACKAGES` and one matching `electron-builder.json` `extraResources` item. Do not change the generic Skill loader or add renderer/IPC code.

- [x] **Step 4: Run the focused tests and confirm they pass**

  Run: `pnpm exec vitest run src/main/__tests__/bundledPackages.test.ts src/main/__tests__/skills.test.ts`

### Task 4: Update release notes and pressure-test the completed Skill

**Files:**
- Modify: `CHANGELOG.md`
- Review: `resources/performance-dashboard-toolkit/skills/performance-dashboard/SKILL.md`
- Review: `test/skill-scenarios/performance-dashboard/`

**Interfaces:**
- Consumes: discoverable packaged Skill from Task 3 and synthetic scenarios from Task 1.
- Produces: an unreleased changelog entry and independently reviewed scenario results with any Skill corrections applied.

- [x] **Step 1: Add the unreleased user-visible change**

  Describe the new general-purpose report-to-dashboard Skill without mentioning any private reference product or implying that the dashboard is hosted by Toushou.

- [x] **Step 2: Run each scenario with the Skill enabled**

  Use independent agents to execute the scenarios and inspect their generated dashboard instructions/output. Verify confirmation gates, local-only processing, correct formulas, updates, and absence of invented product defaults.

- [x] **Step 3: Fix every failed scenario and rerun it**

  Update only the Skill instructions or scenario fixture that owns the failure, then repeat the failing scenario until it passes.

- [x] **Step 4: Run the complete repository baseline**

  Run: `pnpm typecheck`

  Run: `pnpm test`

  Run: `pnpm build`

  Expected: all commands exit successfully; include scenario outcomes separately because those are behavioral pressure checks rather than Vitest tests.

### Task 5: Verify in the local development app

**Files:**
- Review: Skill Library UI and invocation in the local app launched from this worktree.

**Interfaces:**
- Consumes: the complete package, registration, tests, and release note from Tasks 1–4.
- Produces: a user-reviewable local dev session where the user can find and invoke the Skill without changing `/Applications/投手.app`.

- [x] **Step 1: Start the worktree's development app**

  Run: `pnpm dev`

- [x] **Step 2: Check Skill Library discovery and display**

  Confirm the Skill appears under the general-purpose dashboard name and that its description does not reveal other products' identity or facts.

- [ ] **Step 3: Invoke the Skill with a synthetic scenario**

  Confirm the agent inspects supplied data, asks for unresolved metric mappings, and can produce or update the independent local HTML dashboard after confirmation.

  Pending user review: the isolated preview profile has no model provider configured, so the Skill can be inspected in the Library but not invoked in this session.

### Task 6: Refine the Skill's first-run questions and dashboard interaction contract

**Files:**
- Modify: `resources/performance-dashboard-toolkit/skills/performance-dashboard/SKILL.md`
- Modify: `docs/superpowers/specs/2026-12-06-performance-dashboard-daily-import-design.md`
- Modify: `CHANGELOG.md`

**Behavior:**
- After inspecting supplied files, present a short numbered list (up to four core setup items) containing only unresolved product name, KPI/goal, platform scope, and analysis level choices. Ask source mapping and metric-definition questions only when the inspected data leaves them unresolved.
- Keep platform selection separate from entity-grain selection; display one available grain at a time and avoid combining overlapping rollups.
- Show the latest seven dated days by default, retain full history with week navigation, use date selection to update daily overview/ranking, and use a heatmap-cell click to open that entity's detail focused on the clicked day.
- Use a scan-first layout: concise controls, KPI and trend summary, a clear view switcher, readable heatmap, and daily entity detail with available diagnostics.

## Spec Coverage

- Product intake, source inspection, mapping, formulas, null semantics, and privacy: Task 2 and scenario checks in Tasks 1/4.
- Generic, product-configurable modules and standalone dashboard update/backup behavior: Task 2 and Skill invocation in Task 5.
- Toushou Skill Library discovery and bundled delivery: Task 3 and Task 5.
- Synthetic, heterogeneous validation and no inherited product facts: Tasks 1 and 4.
- Unreleased change documentation and repository validation: Task 4.
- Local app verification without replacing the installed application: Task 5.

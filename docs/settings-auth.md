# Settings / Authentication / Models — Runtime Compatibility

OMP GUI does not own Oh My Pi configuration — it **exposes** it. This file
records which interface owns what, verified against
Oh My Pi **19.3.0** and legacy Pi **0.80.3**. The pure
RPC wire protocol lives in `docs/protocol-facts.md`.

First-run setup installs the pinned Oh My Pi binary. Users with another version
can switch to it from **Settings → About**. The runtime is stored in the app's
data directory and uses the same OMP profile that Settings and conversations
already use. Settings refreshes provider and model data after the switch.

## Sources of truth

| Domain | Current Oh My Pi (19.3.0) | Legacy Pi (≤ 0.84) |
|---|---|---|
| Credentials | runtime-owned store; managed via RPC `login` / `omp auth-broker` | `~/.pi/agent/auth.json` |
| Provider list | `omp auth-broker list --json` registry (pure CLI, no runtime spawn; `authenticated` layered on from RPC `get_login_providers`, falling back to the credential-filtered `omp models --json` when the probe is unusable) | static GUI list + auth.json keys |
| Model catalog | `omp models --json` / RPC `get_available_models` (credential-filtered) | registry file + `get_available_models` |
| Default model | `omp config modelRoles.default` (empty/absent = automatic) | `settings.json` `defaultModel` |
| Enabled models | `omp config enabledModels` (separate allow-list, not modified by OMP GUI) | — |
| Default thinking | `omp config defaultThinkingLevel` (enum: auto/minimal/low/medium/high/xhigh/max) | `settings.json` `defaultThinkingLevel` |
| Machine skills | `omp config skills.enableAgentsUser` (boolean; unknown ≠ enabled) | `settings.json` `skills` override list |
| Custom providers | `~/.omp/agent/models.yml` (GUI-managed: baseUrl + key + models; every write is verified against `omp models --json` and rolled back when omp does not recognize the provider) | — |
| GUI settings | electron-store (theme, language, notifications, …) — GUI-owned | same |

The GUI never writes `auth.json`/`settings.json` for the current runtime,
and never reads `agent.db`/`models.db`/`config.yml` directly — storage
location is not a public API. The one deliberate exception is
`models.yml`, which IS omp's public interface for custom providers
(docs/models.md): the GUI writes it atomically and verifies every change
against the real runtime.

## Authentication flow (current)

**API-key saves go through `models.yml` override entries** (`providers.<id>.apiKey`),
not the RPC login flow. omp's auth resolution ranks this above env vars and the
vault, and an override-only `{apiKey}` entry suffices for built-in providers
(verified live, omp 17.2.7). Every save is verified twice: presence via
`omp models --json` (the provider's models appear only when omp accepted the
entry AND resolved a credential) and, when the endpoint is known, a live
401/403 probe against the provider's model-list endpoint — both roll the file
back on failure. Removal clears the override entry and best-effort the vault
(`omp auth-broker logout`).

The interactive RPC `login` flow remains for `AUTH_START_LOGIN` only:

```
login
  → extension_ui_request open_url   (the provider's "API keys" dashboard URL)
  → extension_ui_request input      ("Paste your X API key", 10 min timeout)
  → extension_ui_request notify     ("Validating API key…")
  → response {success} | {success:false, error}   (provider-validated)
```

`open_url` is NOT a login step — it merely points at where to obtain a key.
The GUI does not auto-open a browser; it renders the paste-key input as the
primary action and offers the dashboard URL as an optional "Get API key" link.
Key entry is exactly the same direct paste-key form Oh My Pi itself uses.

- A successful login **persists** (verified: restart without env vars keeps
  the provider authenticated) and takes effect for new sessions.
- Logout rides the official `omp auth-broker logout <provider>` CLI.
- Every GUI write/login/logout is **read-after-write verified**: after the
  operation the runtime is re-queried, and a state it does not confirm is
  shown as failure, never as "saved".
- Zero-auth bootstrap: RPC mode refuses to start with no credentials at
  all. The GUI then spawns its probe with a placeholder env key for one
  provider with a static model catalog (deepseek, verified) — and masks
  exactly that provider's reported `authenticated` back to false, because
  the placeholder is not real auth.

## Models

- The picker lists what the runtime can actually run
  (credential-filtered catalog), never a static copy.
- **Scope is strict and separate:**
  - Composer picker WITH a session → switches exactly that session
    (`set_model`, session scope).
  - Composer picker WITHOUT one → a one-shot override consumed by the next
    session's spawn args (`--model` / `--thinking`).
  - Settings default model → `modelRoles.default` via `omp config`, applies
    to new sessions only. `enabledModels` is a separate allow-list and is
    NEVER written by the GUI's default-model path.
  Changing one never moves the other — verified by real-binary regression
  tests (a session hot-switch never moves `enabledModels`; a fresh session
  starts on the runtime default).
- `model_changed` / `thinking_level_changed` events keep pickers in sync
  with the runtime-resolved state.

### Selecting a catalog or custom model

In **Settings → Models**, choose the provider to see its catalog and runtime
models. Selecting a model shows its known input types and context window.
Choose **Custom model IDs…** in this menu to open that provider’s editor
when a model is missing. If the native protocol only supports catalog and
discovered models (for example, OpenRouter), **Add provider…** opens a
separate compatible endpoint configuration. TouShou assigns the provider ID
for a new manual endpoint.
On a supported native endpoint such as Gemini, the editor fills in the
address and API dialect. Manually defining models requires a provider API
key or an existing models.yml key.

In **Custom providers**, **Add a catalog model** fills in the model’s known
capabilities. Catalog information uses the provider ID, full wire model ID,
API dialect and endpoint. A gateway with a different URL can therefore
declare its own capabilities even when it reuses an official model name.

A new manually entered model can use the default window or choose
**200k, 256k, 300k, 500k or 1M** in Advanced settings. Previously configured models retain
their saved context, including a blank runtime default or a size outside
these presets. If the gateway supports
images, select **Text and images** under **Input types**. Turn on **Supports thinking** for a manually declared model when its endpoint supports reasoning. Click **Save configuration**. Leaving the key field empty retains the
saved key. Reopen the conversation or start a new session to load the
updated model declaration. With **Auto-discover models** enabled,
OMP supplies the discovered model list.

### Provider routes

Model limits and thinking behavior are scoped to a provider, full model ID,
protocol and endpoint. The bundled catalog retains upstream capability flags.
The public API docs establish the distinctions below. Credential and request
tests use an isolated OMP 19.3.0 profile with synthetic keys and a local server.

| Service | Official route or product distinction | Reference |
| --- | --- | --- |
| StepFun | Domestic pay-as-you-go uses `api.stepfun.com/v1`. Domestic Step Plan uses `api.stepfun.com/step_plan/v1` and needs an active subscription. International uses `api.stepfun.ai/v1`. | [Regional endpoints](https://platform.stepfun.ai/cookbook/step-5-tool-calling) · [Step Plan](https://platform.stepfun.com/docs/zh/step-plan/integrations/reasoning-api) |
| Kimi | China Open Platform uses `api.moonshot.cn/v1`. International Open Platform uses `api.moonshot.ai/v1`. Kimi Code in China and internationally uses the separate `api.kimi.com/coding/v1` and `api.kimi.ai/coding/v1` routes with its own model roster. | [China models](https://platform.kimi.com/docs/models) · [International models](https://platform.kimi.ai/docs/models) · [Kimi Code](https://www.kimi.com/help/kimi-code/faq) |
| MiniMax | The current public docs give `api.minimax.cn` for domestic API and `api.minimax.io` internationally. M Plan has its own subscription credential. | [China](https://platform.minimax.cn/docs/guides/text-generation) · [International](https://platform.minimax.io/docs/guides/text-generation) · [M Plan](https://platform.minimax.cn/subscribe/coding-plan) |
| Zhipu / Z.ai | Standard APIs use `/api/paas/v4`, and Coding Plan uses `/api/coding/paas/v4`. Use the issuer and key for the specific product and region. | [China quick start](https://docs.bigmodel.cn/cn/guide/start/quick-start) · [International quick start](https://docs.z.ai/guides/overview/quick-start) |
| Alibaba Model Studio | Model Studio specifies separate regional pay-as-you-go endpoints and dedicated Coding Plan and Token Plan endpoints. Model-specific effort and budget parameters vary. | [China endpoints](https://help.aliyun.com/zh/model-studio/base-url) · [International endpoints](https://www.alibabacloud.com/help/en/model-studio/base-url) |
| DeepSeek / Baidu Qianfan | Direct DeepSeek and Qianfan use their own model IDs and limits. Qianfan `deepseek-v3.2` is the non-thinking SKU. | [DeepSeek thinking](https://api-docs.deepseek.com/guides/thinking_mode/) · [Qianfan model notes](https://cloud.baidu.com/doc/qianfan/s/Imj11954v) |

TouShou has dedicated key entry for StepFun China, Step Plan China and the
Kimi China Open Platform. Existing OMP sign-in providers use the routes
reported by the pinned runtime. Use the configuration supplied for the
specific service when manually adding another endpoint.

## Thinking levels

**Session thinking** uses the concrete efforts `off`, `minimal`, `low`, `medium`,
`high`, `xhigh`, and `max`. Current Oh My Pi also accepts `auto` through
`set_thinking_level` and `--thinking`. The button inside the effort menu selects
this native mode, which resolves effort per turn. A saved session records its
automatic selection in the active branch's `thinking_level_change` entries.

**Default thinking** (`omp config defaultThinkingLevel`) uses the config
enum: `auto`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` (verified
against 17.2.12). `auto` is legal; `off` is NOT. The GUI keeps these as
separate TypeScript types (`SessionThinkingSelection` and `DefaultThinkingLevel`)
so a session enum value can never be written to global config.

Per-model subsets are available from the live session model and from
`omp models --json`. The composer prefers the live model's capabilities in
an active session and uses the catalog for the selected next-session model.
An explicit set of selectable efforts from OMP controls the picker. When a
model requires thinking, the available choices follow its supported efforts.
The Settings
default picker always offers `auto`.

When a discovered model lacks its effort metadata, the app can recover it
from a catalog entry for the same provider and model ID. It adds a scoped
native `modelOverrides` entry and reloads the runtime catalog before showing
the repaired levels. Explicit model declarations and custom endpoints keep
their configured behavior. Open a new session or reopen a saved one to pick
up config changes from an already running session.

The runtime can clamp a fixed selection to a model's supported effort. The
picker displays the confirmed effort for fixed selections and `Auto` when OMP
reports `configured: "auto"`. A turn's historical metadata retains the
concrete effort as recorded by the runtime.

## Context usage and compaction

In **Settings → Conversation**, set the automatic compaction threshold to
a whole percentage from 50 to 95. The default is 80. Current Oh My Pi
checks the active model’s context window at safe turn boundaries. Changing
the setting takes effect in an open conversation at its next check.
The threshold applies to sessions launched by the desktop app.

The token count under the composer is cumulative. Click it to see how many
tokens currently occupy the window and its capacity. The same panel
supports manual compaction, also available as `/compact`. A small
positive fill displays as `<1%`. A runtime that has not reported usage
displays a pending or unavailable state. Legacy Pi uses its own automatic
compaction policy.

Automatic and manual compaction each show one status message in the conversation.
The message updates in place when compaction finishes, is skipped, fails, or is cancelled.

## Machine skills

`skills.enableAgentsUser` reports a boolean. The GUI reads it as a separate
three-state (`enabled` | `disabled` | `unknown`) — a missing/non-boolean
read-back is `unknown`, which is NEVER rendered as an explicit ON toggle.
Capability (whether this OMP version exposes the key at all) is likewise
reported separately in the capabilities overview; an unsupported version
shows "Not supported by this Oh My Pi version" and disables the toggle.

## Secrets

- API keys travel renderer → main → runtime only; the GUI never persists
  them, logs them, or echoes them back to the renderer.
- Settings only knows `connected | not connected`; no key material, not
  even masked (the runtime's own validation errors already mask keys).
- Login URLs are opened only from the runtime's login flow and only for
  `https:` (plus loopback `http://127.0.0.1|localhost` launch URLs).

## Known limitations (documented, not worked around)

- **Project trust** has no current-runtime equivalent; the row is shown on
  the legacy profile only.
- **Model catalog browsing without any credentials** is limited to
  providers with a static catalog — the runtime builds its catalog from
  authenticated providers.
- **Live permission-mode switching** (ask ↔ full) applies to new sessions
  on the current profile; there is no runtime RPC for it mid-session.

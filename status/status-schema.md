# `status/status.json` — field reference

Human-readable companion to `status.schema-template.json` and
`specs/001-self-install/data-model.md`. If you're an agent reading this without wanting to
parse JSON Schema, this is the quick version.

**On session 1**: `status/status.json` doesn't exist yet. Copy
`status.schema-template.json` to `status.json` and start filling it in — the template file
itself never gets edited, only copied.

**On every subsequent session**: read `status.json` first, before asking the client
anything. Its contents ARE the answer to "where did we leave off."

| Field | Meaning | When you write it |
|---|---|---|
| `client_id` | slugified business name | as soon as `business_name` is known |
| `business_name` | the client's business, human-readable | first thing captured (knowledge base §1) |
| `agent_name` | the name the client chose for their agent | during agent identity setup |
| `harness_status` | forward-only: `draft → configured → connected → validated → installed/running` | on each real lifecycle transition — never skip a step, never move backward |
| `ops_stage` | forward-only: `booked → day1_encode → day2_wire_and_run → validated → seven_day_checkin → formalised` | tracks alongside `harness_status`, one notch coarser |
| `machine_profile` | what the Press Start wizard learned about this computer (OS, Node, git, AI tools found, which one the client chose) | written by `start.mjs` only; `null` means the wizard never ran here — ask conversationally instead, never assume. If it's filled, **don't re-ask any of it** |
| `checklist.*` | one boolean per install unit | flip `true` the moment that unit is genuinely done — never optimistically, never in a batch at session end |
| `packages.<slug>` | one entry per installed capability — Library packages **and** bespoke hires or taught skills (`kind: agent\|skill`, semver from `0.1.0`; `contracts/agent-anatomy.md`): `kind`, `role` (agents: a `library/ROLES.md` slug or `custom`), `purpose` (agents: the client-approved sentence, verbatim), `version`, `installed_at`, `smoke_test_passed` | Library package: on a genuine smoke-test pass. Bespoke hire: at hire, with `smoke_test_passed: false`, flipped `true` only on a genuine pass — the no-optimism rule governs the flip, and the early entry is what makes a half-done hire resumable |
| `stage_history` | append-only list of `{stage, at}` | on every stage change — never edit or delete an existing entry |
| `memory` | the team notebook's wiring (schema 1.5.0): `enabled` (default `true`), `backend` (`folder` — a plain local folder — or `git` — a private repo the CLIENT owns), `remote` (git backend only), `path` (default `memory`) | config only, read by `status/memory.mjs`; the notebook's CONTENT lives in the `memory/` folder, never here. Contract: `docs/memory.md`. Independent of the radio by design |
| `scopes` | the standing permissions the client has given, once (schema 1.8.0). `crm_write` (default `true`): the record-keeping tier (notes, call and meeting logs, tasks, contact fixes, a dated next step on a deal) is written straight away, read back, logged in `status/crm-log.md` and reported in one line; a new deal, a stage, an amount or a close date is read back and waits for a yes (since template 1.6.0, `node status/crm.mjs`, which writes `crm_write_set_by` and `crm_write_set_on` when the client moves it). `false` stages every CRM write. It never covers a delete, a merge, an owner change or a lifecycle-stage move, which are read back and wait for a yes, and it never covers sending. `send_risk` (schema 1.9.0; `off`, `low`, `medium` or `high`, a fresh install writes `low`): the one risk level the client set, with `send_risk_set_by` and `send_risk_set_on`; a message scored at or under it sends on its own, one above it waits (`agent/risk-matrix.md`). `send_risk_resume` remembers the level while sending is paused. `send_caps` holds the per-day caps per channel group, set with the level. `waiting_session` (optional) is the fixed id of the command-line "waiting for you" session, where the assistant can keep one | the client, by telling their assistant; `node status/send.mjs set-level` writes it and the edit is the record. Hired agents carry their own `crm_write` and `send_risk` lines on the job sheet. Everything that enforces either reads it here and does not restate it |
| `home` | whether this folder lives in a private repository its owner controls (schema 1.7.0): `enabled` (default `false`), `branch` (default `main`) | only `node status/home.mjs prepare --yes`, on the owner's say-so. While it is on: the radio key lives in `status/radio.key`, which is never saved to the home, and `sharing.install_token` stays `null`; this file itself is saved there; and `status/done.mjs` saves the folder after every finished piece of work. The script's header is the contract |
| `sharing.status_signal_enabled` | default `true` — the radio's master switch (constitution Article V, channel 1) | only the client changes this, and only if they ask to |
| `sharing.radio_choice` | `null` until the check-in choice has been presented once; then `"accepted"` or `"declined"` | set once by the wizard (or by you, on the conversational path) — its presence is why the choice is never re-asked |
| `sharing.bridge_url` / `sharing.harness_id` / `sharing.install_token` | the radio's address and key, from the client's pairing code exchange | during the wizard's check-in step (or its conversational equivalent). All three plus the master switch must be set before anything dials out — anything less is a silent local no-op. The token is typed by the client, never echoed, never logged |
| `status/radio.key` (a file, not a field) | the radio key, one line, when it does not live in `sharing.install_token` (since 1.3.0). The radio uses the first well-shaped key it finds in: `ORION_INSTALL_TOKEN` in the machine's environment, this file, then `sharing.install_token` | written by `status/home.mjs` when the folder gets a home, and by the wizard when a folder that has one is paired. Never by hand, never printed, never saved anywhere but this machine |
| ~~`sharing.status_signal_endpoint`~~ | removed in schema 1.2.0 (002a reconciliation) — the 001-era unauthenticated webhook is gone; the authenticated radio (`bridge_url` + key) is the only outbound path | delete it if an old status.json still carries it |
| `sharing.intelligence_library_opt_in` | default `false` | only on the client's explicit, separate say-so — see `docs/intelligence-library-opt-in.md` |
| `sharing.radio_seen_through` | `null` until the radio has read a message out; then the time of the newest Daily Practice message already read to the client (schema 1.4.0). Messages up to it are not repeated at the next check | written by `radio.mjs check` after it reads a message out. Never by hand. Deleting it only means the most recent message may be read once more |
| `notes` | free text scratch space | anything you want your future (possibly resumed, possibly different-AI-tool) self to know |

## The one rule that matters most

**Write after every completed unit, not at the end of a session.** You do not control
when a session ends — the client might close their laptop mid-sentence. If a completed
step isn't written back yet when that happens, it's lost, and the client will be asked
the same question twice next time. That's the exact failure this file exists to prevent.

# Current step — edge license rollout

Status: **near-term model is implemented on both sides**  
Panel: done (see [PANEL_EDGE_LICENSE_INTEGRATION.md](PANEL_EDGE_LICENSE_INTEGRATION.md))  
Edge payload: `0.1.1` claimed complete for this phase  
This doc: **what is still required right now** — not future bundles

---

## 1. Goal of this step

Get every production edge onto the new license behaviour and prove it works with the panel:

1. Classic `license.lic` deployed with expiry = paid period end
2. Angelos rematerializes `node` / `sparta` / `athens`
3. Site files via `/API/license/sites`
4. Freeze after 14-day grace; hard-stop on manipulated / clock rollback
5. Panel sees edge truth via `report_license`

**Not in this step:** entitlement bundles, Free-tier Athens features, single-key cutover on the license server (that is the *next* step after fleet upgrade).

---

## 2. Already done (do not re-implement)

### Edge (payload ≥ 0.1.1)

| Item | Behaviour |
|---|---|
| Verify `license.lic` | RSA-SHA256, machine_id; dual-run key mode |
| Component files | Derive `node.lic` / `sparta.lic` / `athens.lic` |
| Start/stop | Sparta only if L4/unified/trial; Athens only if L7/unified/trial |
| Timeline | `active` → `past_due` (0–14d after file expiry) → `expired` (freeze) |
| Freeze | Traffic continues; config POSTs return **423** |
| Hard-stop | `manipulated` / `clock_rollback` → stop Sparta + Athens |
| Site files | `POST/DELETE /API/license/sites`; enforce once any site file exists |
| APIs | `/API/license/deploy`, `/status`, `/sites` |
| Reports | `report_license`: `active` / `past_due` / `expired` / `manipulated` / `clock_rollback` |

### Panel

| Item | Behaviour |
|---|---|
| Approve / renew / L4 upgrade | Mint classic file (expiry = period end, **no +14 in file**) → prefer `POST /API/license/deploy` |
| Place / renew site | `POST /API/license/sites` then always `l7_update_site` (full config) |
| Cancel / expire / delete site | `DELETE /API/license/sites/{id}` (then L7 delete when removing site) |
| Errors | Surface edge **423** / **402** / **403** |
| Alarms | Security events for `past_due` / `expired` / `manipulated` / `clock_rollback` |

---

## 3. What is actually needed now

### 3.1 Fleet upgrade (required)

| # | Owner | Task |
|---|---|---|
| E1 | Edge / ops | Install Angelos / Sparta / Athens payload **≥ 0.1.1** on every edge that will take orders |
| E2 | Edge / ops | Confirm env default: `DORIAN_LICENSE_KEY_MODE=dual` (embedded key first, PEM fallback) |
| E3 | Edge / ops | Confirm paths exist after deploy: `/usr/local/share/dorian/license/license.lic` and `/usr/local/share/dorian/licenses/` |

Do **not** switch the license server to platform-only signing until **all** edges are on this payload.

### 3.2 Live acceptance (required)

Run on at least one real edge (own-edge + platform if you use both):

| # | Test | Pass criteria |
|---|---|---|
| T1 | Approve order → edge created | Panel calls deploy; `GET/POST /API/license/status` shows `license_state=active`, correct `allows_l4` / `allows_l7` |
| T2 | L4-only vs L7-only | L4-only: Sparta up, Athens not; L7-only: Athens up, Sparta not; Unified: both |
| T3 | Place site | `sites/<id>.lic` present; `l7_update_site` succeeds |
| T4 | Delete / cancel site license | Site file gone; site not reconfigurable without a new file (402/removed) |
| T5 | Past due | After file expiry, edge reports `past_due`; config still accepted for ≤14 days |
| T6 | Freeze | After expiry + 14 days, config pushes get **423**; last traffic config kept |
| T7 | Renew | New `license.lic` + deploy → `active`, config unlocked |
| T8 | Report path | Panel security / Licensing shows edge `report_license` states (not only DB status) |

Optional but useful:

| # | Test | Pass criteria |
|---|---|---|
| T9 | Manipulated license | Report `manipulated`; Sparta/Athens stopped |
| T10 | Clock rollback | Report `clock_rollback`; components stopped |

### 3.3 Edge polish only if gaps appear in T1–T10

Only fix these if acceptance fails — they are already specified for `0.1.1`:

| # | Component | Check |
|---|---|---|
| P1 | Angelos | `/API/license/deploy` rematerializes immediately (no wait for next poll) |
| P2 | Angelos | Site delete removes Redis/Athens site config for that `site_id` |
| P3 | Sparta | Not running (or base-only) when L4 not entitled / frozen |
| P4 | Athens | Not running when L7 not entitled; frozen edge rejects new site/WAF pushes with **423** |
| P5 | Angelos | Metrics envelope includes `license_state`, `config_locked`, `days_left`, `days_overdue` |

### 3.4 Explicitly out of scope for this step

- Entitlement bundles / Ed25519 root (`LICENSE_LOGIC_FUTURE.md`)
- Athens Free-tier feature bits per site
- Edge calling panel order/license APIs
- License server: stop shipping `server_public_key.pem` / sign only with platform key  
  → **next step**, after E1–E3 and T1–T8 pass on the whole fleet

---

## 4. Next step (after this one)

When every edge is on ≥ `0.1.1` and acceptance is green:

1. Edge: set `DORIAN_LICENSE_KEY_MODE=embedded`
2. License server: sign only with the single Dorian platform private key; stop shipping per-machine PEMs
3. Document cutover in license-server `WORKFLOW.md`

**Order matters:** Angelos first, then license server.

---

## 5. One-sentence summary

**Current step = upgrade all edges to payload ≥ 0.1.1 and pass the live acceptance tests; do not start the platform-key cutover or bundle work until that is green.**

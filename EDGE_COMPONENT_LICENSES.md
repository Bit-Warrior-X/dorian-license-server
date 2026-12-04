# Edge component licenses — Angelos, Sparta, Athens

Status: design for edge teams (Nov 2026)  
Panel commercial model: [LICENSE_LOGIC.md](LICENSE_LOGIC.md)  
Earlier task list: [EDGE_LICENSE_WORK.md](EDGE_LICENSE_WORK.md)  
Long-term bundles: [LICENSE_LOGIC_FUTURE.md](LICENSE_LOGIC_FUTURE.md)

---

## 1. Premise

One edge host runs **Angelos** (agent) and may run **Sparta** (L4) and/or **Athens** (L7).

In the panel, that same edge is billed as:

| Object | License row (panel DB) | Typical count |
|---|---|---|
| The edge itself | `scope=server`, kind `L4` / `L7` / `Unified` | **1** |
| Each site placed on it | `scope=site`, kind `SITE_OWN` (or `SITE_PLATFORM` on platform edges) | **N** |

**Assumption (this doc):** the edge must not rely on a single opaque `license.lic` for everything.  
One edge keeps **several license files** on disk — one for the node/agent, one per data-plane component that is entitled, and one per site Athens is allowed to serve.

The panel remains the source of commercial truth (orders, renewals, cancel). The files on the edge are what the host uses when the panel is offline.

---

## 2. License files on one edge

Suggested layout (paths can move; names are the contract):

```
/etc/dorian/licenses/
  node.lic                 # Angelos: machine binding + which components may run
  sparta.lic               # present only if L4 or Unified (or trial)
  athens.lic               # present only if L7 or Unified (or trial)
  sites/
    <site_id>.lic          # one file per entitled site on this edge
```

| File | Issued when | Bound to | Read by | Meaning |
|---|---|---|---|---|
| `node.lic` | Edge created / renewed / upgraded | `machine_id` (hw fingerprint) | **Angelos only** | This host may run Dorian; expiry; `allow_sparta` / `allow_athens` |
| `sparta.lic` | Edge has L4 entitlement | same `machine_id` | Angelos → projects to Sparta | Sparta may run (full L4 mode) |
| `athens.lic` | Edge has L7 entitlement | same `machine_id` | Angelos → projects to Athens | Athens may run (serve sites) |
| `sites/<id>.lic` | Site licensed and placed on this edge | `site_id` + this `machine_id` (or platform node id) | Angelos → Athens dict | This site may be configured / served on this edge |

Rules:

1. **Missing file = not entitled.** No `sparta.lic` → Sparta must not run (or only a locked base mode if product chooses freeze).
2. **Expired file = same as missing** after grace (see §6), unless product chooses “keep last config, no changes”.
3. **`Unified` in the panel** → deploy **both** `sparta.lic` and `athens.lic` (plus `node.lic`).
4. **`L4` only** → `node.lic` + `sparta.lic`. No `athens.lic`, no site files.
5. **`L7` only** → `node.lic` + `athens.lic` + site files. No `sparta.lic` unless L4 add-on later.
6. **Site files never start Sparta/Athens by themselves.** Components need their component license; sites only authorize *which* domains Athens loads.

Platform edges (Dorian-operated): same layout; `sites/*.lic` are issued per customer site placed there; customers never see these files.

---

## 3. What each component does

### 3.1 Angelos (required owner of license policy)

Angelos is the **only** process that verifies signatures, binds files to `machine_id`, and decides start/stop.

| Duty | Detail |
|---|---|
| **Install / replace files** | On deploy, renew, upgrade, L4 add-on, site add/remove — write the files under `/etc/dorian/licenses/` atomically (temp + rename). |
| **Verify** | Signature + `machine_id` + `nbf`/`exp` (or duration). Reject manipulated / wrong-machine files; report `manipulated` / `clone`. |
| **Gate components** | Start Sparta only if `node.lic` allows it **and** `sparta.lic` is valid. Start Athens only if `node.lic` allows it **and** `athens.lic` is valid. |
| **Project site entitlements** | From `sites/*.lic`, push/update Athens site config (or shared dict). Remove config for sites whose file is gone or revoked. |
| **Report to panel** | Heartbeat / `report_license`: per-file status (`active`, `past_due`, `expired`, `missing`, `manipulated`, `clock_rollback`) and which components are running. |
| **Do not call the commercial API** | Angelos does not read the panel `licenses` table. It only consumes files the deploy path delivers (or a later bundle pull). |

Angelos must **not** leave Sparta or Athens running forever after files expire if product chooses hard-stop; if product chooses freeze, Angelos keeps processes up but refuses config pushes that add/change rules or sites.

### 3.2 Sparta (L4 data plane)

Sparta stays a **dumb enforcer**. It does not parse RSA/Ed25519 license files itself unless you explicitly decide otherwise; prefer Angelos to enable/disable it.

| Duty | Detail |
|---|---|
| **Run only when Angelos says L4 is entitled** | Angelos starts/stops Sparta (or switches base vs full) from `sparta.lic` / `node.lic`. |
| **Apply only maps Angelos installs** | Protected IPs, flood rules, geo, allowlists. |
| **On L4 not entitled** | Unloaded, or **base mode** only (default thresholds, no custom customer rules) — product choice, same for every edge. |
| **Never invent entitlement** | If Angelos is down or files missing, do not “guess” L4 from old BPF maps after a policy wipe. |

Sparta does **not** need one license file per protected IP for v1 of this model; IP coverage still comes from config Angelos pushes. (Future SKUs for prefixes can add more files later.)

### 3.3 Athens (L7 data plane)

Athens serves HTTP(S) sites. Entitlement is **edge-level** (may Athens run?) plus **per-site** (which sites?).

| Duty | Detail |
|---|---|
| **Run only when Angelos says L7 is entitled** | Requires valid `athens.lic` (+ `node.lic`). |
| **Load only entitled sites** | A site is served only if `sites/<site_id>.lic` is present and valid (or Angelos has projected that entitlement into the shared dict / config). |
| **Multi-origin** | Origins are config, not separate license files. One site license covers the site and its origin list. |
| **On edge L7 expired / cancelled** | Keep serving already-loaded sites **or** go read-only — product choice. Do **not** accept new site pushes or WAF/rule changes if frozen. |
| **On one site license expired / cancelled** | Angelos removes that site from Athens config (or marks Free/locked). Other sites on the same edge keep their own files. |
| **Platform edge** | Same: many `sites/*.lic` from many customers; Athens must not require a customer-visible edge assignment. |

Athens should treat “no site file / no dict entry” as **do not serve that site** on customer edges. On platform edges, missing entitlement may fail-open to Free features only if product requires availability (`ent_missing` log) — see future bundle spec; for private edges, prefer fail-closed for unknown sites.

---

## 4. Mapping: panel license → files

| Panel license | Files written on that edge |
|---|---|
| Edge `L4` | `node.lic` (allow_sparta), `sparta.lic` |
| Edge `L7` | `node.lic` (allow_athens), `athens.lic`, `sites/*.lic` for each site on this edge |
| Edge `Unified` | `node.lic` (both), `sparta.lic`, `athens.lic`, `sites/*.lic` |
| Edge `L7` + L4 add-on → `Unified` | Add/replace `sparta.lic`; refresh `node.lic` |
| Site `SITE_OWN` on edge E | `sites/<site_id>.lic` on E (and ensure E has `athens.lic`) |
| Site `SITE_PLATFORM` on platform edge P | `sites/<site_id>.lic` on P only |
| Renew edge | Refresh `node.lic` + component file(s) expiry |
| Renew site | Refresh that site’s file only |
| Cancel / expire edge | Invalidate or delete component files per §6 |
| Cancel / expire site | Delete or invalidate that site file only |

Today’s deploy path still generates one classic `license.lic` (`l4` / `l7` / `unified`). Until the license server can emit the split files, Angelos may **derive** the multi-file layout locally:

- `license_type=l4` → synthesize `node` + `sparta`
- `l7` → `node` + `athens`
- `unified` / `trial` → all three component files  

Site files still need a new deploy step (panel pushes site entitlement after order approve / renew). Until then, Athens continues to trust site config from Angelos only (panel-enforced), which is the current gap called out in EDGE_LICENSE_WORK.md.

---

## 5. Trust and binding

Near term (compatible with today’s `mklicense`):

- Files signed with the per-machine key (or, after Angelos embeds the platform public key, with the single Dorian signing key).
- Every component file carries the same `machine_id`.
- Site files also carry `site_id` and the edge `machine_id` (or platform node id).

Later (entitlement bundles): the panel may deliver **one signed bundle** per node; Angelos verifies once and **writes the same multi-file layout** (or an equivalent in-memory projection). Components still see the same split responsibilities — they do not each parse the whole bundle.

---

## 6. Lifecycle on the edge

Align with panel timers ([LICENSE_LOGIC.md](LICENSE_LOGIC.md) §5.1), but decide one product policy:

| Panel status | Recommended edge behaviour |
|---|---|
| `active` | Full: components run; site files applied |
| `past_due` (0–14 days after period end) | Keep running; Angelos reports `past_due`; optional customer-visible warning |
| `expired` / `cancelled` (edge) | **Freeze (default recommendation):** keep last traffic config; Angelos refuses new L4/L7/site pushes; report `expired`. **Hard-stop (stricter):** Angelos stops Sparta/Athens. |
| Site `expired` / `cancelled` | Remove or lock **that** site only; other site files unchanged |
| Renewed | New files with new `exp`; clear freeze; restart components if they were stopped |

Clock rollback: if local time moves backwards vs last seen license issue time, Angelos reports `clock_rollback` and keeps the last good policy (does not extend expiry).

---

## 7. Responsibility matrix (summary)

| Concern | Angelos | Sparta | Athens |
|---|---|---|---|
| Verify license signatures | **Yes** | No | No |
| Bind to machine_id | **Yes** | No | No |
| Decide if Sparta may run | **Yes** | Obey | — |
| Decide if Athens may run | **Yes** | — | Obey |
| Per-site allow list | Project from `sites/*.lic` | — | Enforce / load only those |
| Custom L4 rules when entitled | Push maps | Enforce | — |
| WAF / cache / TLS for a site | Push config | — | Enforce |
| Report license health to panel | **Yes** | Metrics only | Metrics only |
| Know about orders / invoices | No | No | No |

---

## 8. Implementation order

```
1. Product: freeze vs hard-stop on edge expiry/cancel
2. Angelos: treat today’s license.lic as input; materialize node/sparta/athens files (or equivalent flags); gate start/stop; report status
3. Angelos: refuse config pushes when frozen
4. Sparta: respect enabled / base / stopped from Angelos
5. Athens: respect enabled / frozen from Angelos
6. License server + panel: emit real split files (or bundle → files), including sites/<id>.lic on approve/renew/cancel
7. Athens: load sites only when site file / projected entitlement exists
8. Single platform signing key in Angelos (see EDGE_LICENSE_WORK.md A4)
```

---

## 9. Non-goals (for this document)

- Payment, catalog prices, or order UI (panel only).
- Sparta reading site licenses.
- Athens calling the license server.
- One shared license file that all three binaries parse independently (avoid three different verifiers; Angelos owns trust).
- Stopping platform edges when one customer’s site expires (only that customer’s `sites/<id>.lic` is removed).

---

## 10. One-sentence contract

**One edge = several license files; Angelos verifies and projects them; Sparta runs only with a valid L4 file; Athens runs only with a valid L7 file and serves only sites that have their own file.**

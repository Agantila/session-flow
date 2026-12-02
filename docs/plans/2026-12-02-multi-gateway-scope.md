# Multi-Gateway — Filter, aktives-Gateway-Scope & Dedupe

- **Status**: In Review (PR-Branch)
- **Erstellt**: 2026-12-02
- **Abgeschlossen**: —
- **Betrifft**: plugin.js (Session-Daten-Schicht, `view.gatewayScope`/`view.gatewayFilter`/`view.showGateway`, Gruppen-Anzeige, Bridge-Doors)
- **Version**: 1.31.0

## Anforderung

Aus der Nutzer-Konversation (wörtlich):

> „session-flow plugin can't filter by gateway — does it always show sessions
> from all gateways registered?"

> „Patch session-flow with a gateway filter and badge."

> „Default the pane to the active gateway; keep 'all' behind the Gateway
> filter."

> „the sessions are now correct but the groups appear empty — are the groups
> stored at the desktop level?" — Addendum: „they do appear correct when
> switched to evaldo"

## Kontext

Hermes Desktop verwaltet mehrere registrierte Connections (lokal + Remote/
SSH/Cloud); **jede Session hängt an genau einem (Gateway, Profil)**. Die
Pane las bis v1.30.0 ausschließlich über den Legacy-Primary-Door — Sessions
anderer Gateways erschienen dort gemischt, ohne Filter und ohne Badge.
Zusätzlich riss ein Dedupe-Fehler (Casing-Mismatch `connectionId` vs.
`connection_id` beim Pin-Spiegel) gepinnte Zeilen auf: jede Pin erschien
doppelt. Rahmen: Katalog-R2-Zwei-Build-Layout (v1.29.0+) — Bridge-Code muss
`#full` bleiben, der Catalog-Build Regel-8-sauber.

## Scope

- Pro Connection eine Seite via REST-Bridge (`connectionId`), Merge +
  Dedupe je `(Gateway, Session)`; tote Gateways reißen die Liste der
  anderen nicht mit.
- Filter-Menü **Filters ▸ Gateway**: `active` (Default — folgt
  `host.state.connectionId` live) / `all` / `custom` (Einzelauswahlen);
  Zeilen-Badge ab >1 Connection (`view.showGateway`).
- Öffnen & Mutationen gateway-korrekt: `host.openSession` mit `route`
  (`host.profileRoutes()`), REST-PATCH/DELETE/`mutation-snapshot` mit
  `connectionId`; Pin-Spiegel pro Connection.
- Scope-abhängige Leerzustände (`emptyOtherGateways`) und Ausblenden leerer
  manueller Gruppen (mit Drag-Ausnahme: beim Ziehen bleiben sie Drop-Ziel).
- `limit`-Klemmung auf 100 (FastAPI `le=100`) — größere Werte ließen jede
  Gateway-Seite mit 422 scheitern (stiller RPC-Fallback).

## Nicht-Scope (bewusst ausgeklammert)

- **Zweitprofile je Gateway** — es wird je Connection nur das Default-Profil
  geladen; andersnamige Profile bleiben unsichtbar (Follow-up).
- **Rename/Branch/Terminal/„In Projekt verschieben" auf Fremd-Zeilen** —
  brauchen die Live-Runtime des Owners; bleiben auf dem aktiven Gateway und
  melden das per Toast (Follow-up).
- **Server-seitiger Scope** — die Filterung ist clientseitig über die
  geladenen Seiten (wie die übrigen Pane-Filter).

## Umsetzung

- Daten: `loadConnections()` (Registry via Preload-IPC [`#full`] bzw. SDK
  `host.connections()`), `fetchGatewayPage`/`mergeGatewayRows`/
  `fetchGatewaySessions` (`#full`), `normalizeRow(row, connection)` stempelt
  `connectionId`/`connectionLabel`.
- Scope: `resolveGatewayScope()` + `effectiveGatewayFilter()` (shared,
  Catalog-fähig); Bestands-`gatewayFilter`-Arrays ohne Scope gelten als
  `custom`; `rowKey()` liest beide Casings.
- Pane: Memo-Deps um `activeConnection` erweitert; `keepSectionInScope()`
  blendet scope-leere Gruppen aus; `filterActive` zählt nur Custom-
  Eingrenzungen als „Filter".
- Mutationen: `connectionId` durch `fetchMutationSnapshot`/
  `deleteSessionRowViaRest`/`setSessionArchivedRow`/`markAllSessionsRead`;
  Öffnen über `openRowWithRoute`.
- Tests: Sektion 36 im Render-Smoke (Scope-Modi, rowKey-Casing, Render-
  Filter, Leerzustand); `$connections`/`resolveGatewayScope`/
  `effectiveGatewayFilter`/`rowKey` in `EXPORT_NAMES`.

## Verifikation

- `npm run check` grün (Syntax, i18n-Parität EN+DE, Hook-Audit, Surface-
  Tripwire im Catalog).
- `npm test` grün — Full- und Catalog-Build (Render-Smoke inkl. Sektion 36).
- `node scripts/surface-test.mjs` grün; `build-catalog --check` grün.
- Live im laufenden Hermes-Desktop (macOS): temporäre `console.error`-Probes
  (danach entfernt) belegten den Scope-Wechsel (`[probe] SCOPE mode=active
  active=local effective=["local"] mix={"local":57}` ⇄ `active=100-83-
  175-13-9119 … mix={"100-83-175-13-9119":45}`) und die Dedupe-Fixes
  (`missed=0 dups=[]`); der `_meta`-Stempel im LevelDB bestätigt den
  geladenen Build.

## Follow-ups

- Zweitprofile je Gateway einbeziehen (Liste je `(connection, profile)`).
- Rename/Branch/Terminal für Fremd-Zeilen über die Owner-Route führen.
- Optional: Alternative Gruppierung „ein Abschnitt je Gateway" (wie die
  App-Sidebar) — als Idee in `docs/ROADMAP.md`.

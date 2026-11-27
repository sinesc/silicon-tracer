# Plan: Persist monitored probes and pinned components in the circuit file

## Files to touch

`src/ui/circuit.js` (state fields + serialize/unserialize), `src/griditem/griditem.js` (persistent gid),
`src/ui/action.js` (gid reset on paste), `src/ui/simulations.js` (`rootCircuit` getter, drop overlay
calls), `src/overlay/monitoroverlay.js`, `src/overlay/pinsoverlay.js`, `src/ui.css` (dimmed pin rows),
`src/ui/circuits.js` (strip view state in library export), `util/stamp-gids.js` (new),
`test/lib/runner.js` + `test/test.js`.

## Target behavior

- **Monitored probes** belong to a simulation and are stored on the simulation's **root circuit**.
  Different simulations (different root circuits) therefore have different monitor lists. The Monitor
  overlay is empty/hidden while no simulation is attached.
- **Pinned components** have two levels:
  - Pins created while **no simulation is attached** are *global* and are stored on the circuit that
    contains the item.
  - Pins created **inside a simulation** belong to that simulation and are stored on its root circuit
    (same approach as probes).
  - Display: while **not simulating**, show the de-duplicated union of all global pins and all pins of
    all live simulations, ignoring instance ids (an item pinned in several simulations shows once,
    without an `@instance` suffix). Pins that exist **only** in simulations (no global pin) are rendered
    in a dimmed text color and cannot be unpinned from this view; pins with a global entry keep the
    normal pin color. While **simulating**, show only the current simulation's pins (global pins are
    hidden because they have no instance id), all unpinnable.
- Monitor/pin state must survive simulation stop/start and must round-trip through save/load.

## Why monitors are lost today

Monitor state lives in `MonitorOverlay.#monitorsBySimUid`, and `Action.stopSimulation()` calls
`Simulations.delete()`, which calls `monitorOverlay.clearSaved(uid)` - the saved list is destroyed with
the `Simulation` object, so starting the simulation again yields an empty monitor. The fix is structural:
move the state onto `Circuit`, which outlives the `Simulation` object, and delete the overlay-side
context map entirely.

## Data model (source of truth on `Circuit`)

New fields in `Circuit` (`src/ui/circuit.js`, declared next to `label`/`description` and initialized to
`[]` in the constructor or as class fields):

```js
pins = [];        // global pins: gids of items in THIS circuit, pinned while no simulation is attached
simPins = [];     // pins created while this circuit is a simulation root: { circuitUid, gid, instanceId }
simMonitors = []; // monitored probes while this circuit is a simulation root: { circuitUid, gid, instanceId }
```

Monitor entries reference the `Probe` item by gid (probe names stay display-only, so renaming a probe
keeps its monitor entry). Instance ids are compile-time artifacts and are persisted only as a
*re-attachment hint* (see validation below).

Serialization: `Circuit.serialize()` adds the three keys **only when non-empty** (keeps files clean,
mirrors how `_group` is omitted when there is no enclosing group). `Circuit.unserialize()` restores them:

```js
circuit.pins = Array.isArray(rawCircuit.pins) ? rawCircuit.pins : [];
circuit.simPins = Array.isArray(rawCircuit.simPins) ? rawCircuit.simPins : [];
circuit.simMonitors = Array.isArray(rawCircuit.simMonitors) ? rawCircuit.simMonitors : [];
```

Keys are plain names (no `#`/`_` prefix, those are ignored on load). Old files simply lack the keys, so
no `Circuits.COMPAT_VERSION` bump is needed.

## Persistent item ids (prerequisite for pins)

`GridItem.#gid` is currently ephemeral (`crypto.randomUUID()` per construction, never serialized), so
gid-based pin entries cannot survive a reload. Make it persistent:

- `GridItem.serialize()` emits the gid after the class marker:
  ```js
  serialize() {
      return { '#c': this.constructor.name, gid: this.#gid };
  }
  ```
- `GridItem.unserialize()` adopts the file gid explicitly, before the generic property loop, and the
  generic loop must skip the `gid` key (`gid` stays a getter-only property, otherwise
  `instance[k] = v` throws in strict mode):
  ```js
  if (typeof item.gid === 'string') GridItem.#adoptGID(instance, item.gid);
  ...
  for (const [ k, v ] of Object.entries(item)) {
      if (k.slice(0, 1) !== '#' && k.slice(0, 1) !== '_' && k !== 'gid') instance[k] = v;
  }
  ```
  ```js
  // Adopts a persisted gid; readable debug gids ('g<N>') also advance the counter so newly created
  // items cannot collide with loaded ones.
  static #adoptGID(item, gid) {
      assert.string(gid);
      item.#gid = gid;
      const m = /^g(\d+)$/.exec(gid);
      if (m) GridItem.#DEBUG_GID = Math.max(GridItem.#DEBUG_GID, Number(m[1]) + 1);
  }

  // Assigns a fresh gid to an item. Used on paste so copies never share a gid with their source.
  static resetGID(item) {
      assert.class(GridItem, item);
      item.#gid = GridItem.#generateGID(item.#app.config.debugCompileComments);
  }
  ```
- `Action.pasteSelection()` calls `GridItem.resetGID(item)` for every unserialized item (duplicate gids
  inside a circuit would corrupt `Circuit.itemByGID` and compiled net/port suffixes `@gid@instanceId`).
- No change needed for undo: `Grid.#captureUndoState()` serializes items, so undo/redo restores gids and
  pins now survive undo/redo (today they break).
- `Wire.compact()` merges wires and changes gids; pins on merged wires are dropped by the resolve filter.
- Gids only need to be unique per circuit; duplicate gids across different circuits are harmless.

## `Simulations` changes

- Add a root-circuit accessor to `Simulations.Simulation`:
  ```js
  get rootCircuit() { return this.#circuit; }
  ```
- Remove the two `monitorOverlay` calls in `Simulations.select()` (`switchContext`) and
  `Simulations.delete()` (`clearSaved`); state now travels with circuits. `MonitorOverlay` loses
  `#monitorsBySimUid`, `switchContext()` and `clearSaved()`.

## `MonitorOverlay` (`src/overlay/monitoroverlay.js`)

Becomes a stateless view over `app.simulations.current.rootCircuit.simMonitors`.

- `toggleProbe(probe)`: requires an attached simulation (the `m` hotkey already guards on
  `app.simulations.current`) and a named probe (keep `#MSG_UNNAMED_PROBE` notice). Entry key is
  `circuitUid + ':' + gid + ':' + instanceId` with `instanceId = probe.instanceId ?? 0`; toggle in
  `sim.rootCircuit.simMonitors`, then `this.app.haveChanges = true`.
- `addProbesByName(baseName)`: iterate `sim.instances`, find the `Probe` with that name in each instance
  circuit and add the matching entries (dedup by key).
- `#resolve(entry)` returns `{ probe, displayName, instanceId }` or `null` (it does not write back to
  the entry, `refresh()` does that):
  ```js
  const sim = this.app.simulations.current;
  if (!sim) return null;
  const circuit = this.app.circuits.byUID(entry.circuitUid);
  const probe = circuit?.itemByGID(entry.gid);
  if (!probe || !probe.name) return null;
  let instanceId = entry.instanceId;
  if (sim.instances[instanceId]?.circuit !== circuit) {
      instanceId = sim.instances.findIndex((i) => i && i.circuit === circuit); // stale hint: first matching instance
      if (instanceId < 0) return null;
  }
  return { probe, instanceId, displayName: instanceId !== 0 ? `${probe.name}@${instanceId}` : probe.name };
  ```
- `refresh()` (still called from `Grid.#pending.monitorRefresh` after a recompile) drops entries whose
  circuit/probe is gone and writes the re-validated `instanceId` back into the surviving entries.
- `#buildHtml()`: returns `''` when there is no current simulation or no entries; rows are
  `escapeHTML(displayName) + ': ' + Probe.getDisplayValue(sim.engine, displayName, probe.displayFormat)`.
  Cache/compare HTML as before.

## `PinsOverlay` (`src/overlay/pinsoverlay.js`)

State lives in `circuit.pins` (global) and `sim.rootCircuit.simPins`; the overlay keeps no own list.

- `togglePin(item)`:
  ```js
  if (!item.grid) return;
  const circuit = item.grid.circuit;
  const sim = this.app.simulations.current;
  if (sim && sim.instances[sim.instanceId]?.circuit === circuit) {
      const list = sim.rootCircuit.simPins;
      const i = list.findIndex((p) => p.circuitUid === circuit.uid && p.gid === item.gid && p.instanceId === sim.instanceId);
      if (i >= 0) list.splice(i, 1); else list.push({ circuitUid: circuit.uid, gid: item.gid, instanceId: sim.instanceId });
  } else {
      const i = circuit.pins.indexOf(item.gid);
      if (i >= 0) circuit.pins.splice(i, 1); else circuit.pins.push(item.gid);
      if (sim) this.app.showNotice('Pinned globally, hidden while a simulation is running.');
  }
  this.app.haveChanges = true;
  ```
- `#entries()` builds the display list; each row carries `dim` (true = simulation-only pin, no global
  entry) so the renderer can dim it:
  ```js
  const sim = this.app.simulations.current;
  if (sim) return sim.rootCircuit.simPins.map((p) => ({ ...p, dim: false }));
  const seen = new Map(), out = [];
  const add = (circuitUid, gid, dim) => {
      const key = circuitUid + ':' + gid;
      const row = seen.get(key);
      if (row) { row.dim &&= dim; return; }
      const entry = { circuitUid, gid, instanceId: null, dim };
      seen.set(key, entry);
      out.push(entry);
  };
  for (const circuit of Object.values(this.app.circuits.all)) circuit.pins.forEach((gid) => add(circuit.uid, gid, false));
  for (const other of this.app.simulations.all) other.rootCircuit.simPins.forEach((p) => add(p.circuitUid, p.gid, true));
  return out;
  ```
  (`Circuits.all` is a uid-keyed object map, hence `Object.values()`; `Simulations.all` already returns a
  materialized array.)
- `#resolve(entry)` unchanged (circuit by uid, item by gid); `#buildHtml()` filters out unresolvable
  entries and returns `''` for an empty list, and adds the `pin-sim-only` class to rows with `dim` set.
  Escape item labels/names with `escapeHTML()`.
- `#contextLabel()` shows `"<circuit label>@<instanceId>"` only when a simulation is attached and
  `instanceId` is non-zero/null; otherwise just the circuit label.
- `#openPin(entry)`: while simulating, reattach the matching instance (existing fallback: first instance
  whose circuit uid matches); otherwise `app.circuits.select(entry.circuitUid)`.
- Unpin (`❌` click): while simulating, remove the matching `simPins` entry of the current simulation.
  While not simulating, remove the gid **only** from the containing circuit's `pins` (global state);
  simulation pins are never removed from this view, so a simulation-only row shows no `❌` at all
  (`.pin-sim-only:hover .pin-unpin { display: none; }`) and the click handler ignores it. Removing the
  global pin of an item that is also pinned in simulations dims the row instead of removing it
  (`dim` becomes true because only simulation entries remain).
  Then `app.haveChanges = true`.
- CSS (`src/ui.css`, pinned items block): simulation-only rows are dimmed relative to the existing pin
  color, e.g.
  ```css
  .pin-item.pin-sim-only { color: color-mix(in srgb, var(--text-color) 30%, transparent); }
  .pin-item.pin-sim-only:hover { color: color-mix(in srgb, var(--text-color) 45%, transparent); }
  .pin-item.pin-sim-only:hover .pin-unpin { display: none; }
  ```
- `refresh()` (post-recompile): for every live simulation's root circuit, re-validate each `simPins`
  entry's `instanceId` (exact instance/circuit match, else first instance with that circuit, else drop)
  and drop entries whose circuit/item no longer exists.

## Dirty tracking, undo, libraries

- Every pin/monitor toggle and unpin sets `app.haveChanges = true` so the state gets saved. These are
  view/debug state: they are **not** pushed onto the per-circuit undo stack and do not trigger a
  simulation recompile.
- Circuit deletion undo (`Action.deleteCircuit` snapshot + `Circuits.restoreDeletedCircuit`) round-trips
  the new keys through `Circuit.serialize`/`unserialize` automatically.
- `Circuits.serializeLibrary()` deletes the `pins`, `simPins` and `simMonitors` keys from each exported
  circuit (library exports should not carry view state).

## Tests

- `test/lib/runner.js`: add a VM helper `_pinMonitorRoundTrip()` that builds a circuit with a gate and a
  named probe, fills `pins`, `simPins`, `simMonitors`, serializes it, reloads it via
  `Circuits.unserialize` and returns the restored arrays plus the raw serialized object.
- `test/test.js`:
  - "pin/monitor state round trip": entries survive serialization, and the keys are absent when the lists
    are empty.
  - "persistent item gid": gid survives serialize/unserialize; loading an item with gid `g7` in readable
    gid mode makes the next generated gid `g8` (collision guard).
  - `node test/test.js` must stay green (existing serialization-based tests only gain an extra key per
    item; no test asserts exact item key sets - verify).
- Manual browser checklist:
  - Pin an item while not simulating, then pin the same item inside a simulation -> the row keeps the
    normal color; unpinning it while not simulating dims it (simulation pin remains).
  - Monitor probes, stop the simulation, start it again -> the same probes are still monitored.
  - Monitor probes in two simulations rooted at different circuits -> switching simulations shows the
    respective list.
  - Pin while not simulating, save + reload -> pin still listed.
  - Pin the same item in several simulations -> while not simulating it appears exactly once without an
    instance suffix; while simulating only that simulation's pins are shown.
  - Undo a move of a pinned item -> the pin remains.

## Stamping gids into the shipped .stc files

Items in files that predate the `gid` key get a fresh random gid on every load, so pins/monitors created
on them do not survive a reload until the file is saved once. After the format change, re-save the
bundled files so they carry stable gids:

- `res/examples/basics.stc`, `res/examples/misc.stc`, `res/examples/8bit.stc`,
  `res/libs/74SeriesLogic.stc`.
- Add `util/stamp-gids.js` (dev script, same JSON-P decode/encode style as `util/merge.js`): decode a
  file, round-trip each circuit through the VM harness (`test/lib/runner.js` `context`, i.e.
  `Circuit.unserialize` + `Circuit.serialize`) and write the result back with the `loadFiles.push(...)`
  wrapper. Note that the round trip also re-sorts items by position and recomputes `_group` annotations,
  so the stamped files show more than the added `gid` keys in the diff.
- Opening a packaged library file as a project file and saving it in the browser is the manual
  equivalent (`Circuits.openFile` loads with `packaged = false`, and `Circuits.#encodeJSON` keeps the
  `loadFiles.push(...)` wrapper so the result is still loadable as a packaged library). This is what
  makes pins/monitors pointing at 74-series library items persist.

## Accepted behaviors

- **Instance ids are compile-time DFS ids** and shift when CustomComponents are added/removed/reordered.
  They are persisted as a re-attachment hint with fallback to the first instance whose circuit matches;
  instability is accepted and any fix is a separate issue.
- **Pinning an item whose circuit is not part of the running simulation** stores a global pin that is
  hidden until the simulation stops (a notice explains it). This is reachable through the UI, e.g. via
  `PinsOverlay.#openPin`, which calls `circuits.select()` without touching the attached simulation.
- **Every item gains a `gid` key**, so the first save of an existing file rewrites every item line.
- **Monitors while not simulating** stay unsupported (overlay empty); the `m`/`M` hotkeys keep requiring
  an attached simulation.

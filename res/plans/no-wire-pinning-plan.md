# No Wire Pinning / No Wire GID Persistence — Implementation Plan

## Goal

Wires cannot be pinned to the Pinned overlay, and `gid` keys are no longer written for wire items in `.stc`
files. Rationale: pinning a wire is useless (a wire has no identity worth navigating to) and the persisted
gids cost ~17-22% of every shipped circuit file:

| file | items | wires | wire gid bytes | share of file |
|---|---|---|---|---|
| `res/examples/8bit.stc` | 387 | 309 | 13596 | 21.7% |
| `res/examples/basics.stc` | 509 | 363 | 15972 | 19.1% |
| `res/examples/misc.stc` | 303 | 195 | 8580 | 16.8% |
| `res/libs/74SeriesLogic.stc` | 6341 | 4676 | 205744 | 20.6% |

## Scope / decisions

- **`gid` stays a runtime property of every `GridItem`, including `Wire`.** Wire gids are required within a
  session by `NetList` (`NetWire.gid`, `simIds`), `Circuit.itemByGID()`, `Grid.#applyNetColors()`, conflict
  driver marks and `Circuit.attachSimulation()`. Only *serialization* of the wire gid is removed; wires keep
  their freshly generated session gid.
- **`GridItem.unserialize()` keeps adopting a `gid` key for wires** (no special case). Old files that already
  contain wire gids therefore keep working; the keys disappear on the next save. The shipped files are
  re-stamped in step 6 to reclaim the space immediately.
- **Stale wire pins in existing user files are pruned** by `PinsOverlay` (step 4) instead of being listed as
  dead rows.
- One flag drives both behaviours: a `PINNABLE` static on the item class. Gid persistence exists solely to
  reference items (pins, monitored probes) across save/load, so a non-pinnable item never needs a persisted
  gid.

## Implementation steps

### 1. `src/griditem/griditem.js` — `PINNABLE` flag, hotkey gate, HOTKEYS split, gid priming

```js
    static HOTKEYS_SELECT = '<i>Click</i> Select, <i>SHIFT/CTRL+Click</i> Add/remove from selection';
    static HOTKEYS = GridItem.HOTKEYS_SELECT + ', <i>P</i> Pin';
    static PINNABLE = true;   // false: no 'p' hotkey and no persisted gid (Wire)
```

Expose it as an instance getter so call sites read naturally:

```js
    // True if this item can be pinned to the Pinned overlay. Non-pinnable items also do not persist their gid.
    get pinnable() {
        return this.constructor.PINNABLE;
    }
```

Gate the pin hotkey (base `onHotkey()` returns false for non-pinnable items, i.e. `p` is not consumed):

```js
    onHotkey(key, action, what) {
        if (key === 'p' && action === 'down' && what?.type === 'hover' && this.pinnable) {
            this.grid.pinsOverlay.togglePin(this);
            return true;
        }
        return false;
    }
```

Skip the gid in `serialize()`:

```js
    // Serializes the object for writing to disk.
    serialize() {
        const data = { '#c': this.constructor.name };
        if (this.pinnable) {
            data.gid = this.#gid; // only needed to keep pin/monitor references alive across save/load
        }
        return data;
    }
```

Add a public static that raises the readable-gid counter, and reuse it in `#adoptGID()`:

```js
    // Raises the readable-gid counter so generated ids cannot collide with a gid loaded from a file.
    static primeGID(next) {
        assert.integer(next);
        GridItem.#DEBUG_GID = Math.max(GridItem.#DEBUG_GID, next);
    }
```

```js
    static #adoptGID(item, gid) {
        assert.string(gid);
        item.#gid = gid;
        const match = /^g(\d+)$/.exec(gid);
        if (match) {
            this.primeGID(Number(match[1]) + 1);
        }
    }
```

### 2. `src/griditem/wire.js` — opt out

```js
    static PINNABLE = false;  // wires are not pinnable, so their gid is session-only and not serialized
```

And drop the pin hint from the wire hover message (`link()`), which interpolates `GridItem.HOTKEYS`:

```js
            return `${kind}${value}. <i>Drag</i> Branch off new wire. <i>SHIFT+Drag</i> Move wire. <i>DEL</i> Delete, <i>0</i> - <i>9</i> Set net color, ${GridItem.HOTKEYS_SELECT}.`;
```

All other items keep `GridItem.HOTKEYS` / `Component.HOTKEYS` unchanged.

### 3. `src/overlay/pinsoverlay.js` — defensive gate in `togglePin()`

```js
    togglePin(item) {
        assert.class(GridItem, item);
        if (!item.grid || !item.pinnable) return;
```

### 4. `src/overlay/pinsoverlay.js` — prune stale wire pins

Wire gids are no longer persisted, so a wire pin restored from an old file dangles on the next save/load
cycle. Drop such entries wherever pins are resolved, so they never appear as rows:

```js
    // Resolves an entry to { circuit, item } or null if the circuit or item is gone or not pinnable (stale wire pin).
    #resolve(entry) {
        const circuit = this.app.circuits.byUID(entry.circuitUid);
        if (!circuit) return null;
        const item = circuit.itemByGID(entry.gid);
        return item?.pinnable ? { circuit, item } : null;
    }
```

`refresh()` (simulation pins) and the global-pin prune in `#buildHtml()`:

```js
        for (const sim of this.app.simulations.all) {
            sim.rootCircuit.simPins = sim.rootCircuit.simPins.filter((entry) => {
                const circuit = this.app.circuits.byUID(entry.circuitUid);
                const item = circuit?.itemByGID(entry.gid);
                if (!item?.pinnable) return false;
                ...
```

```js
            if (circuit.pins.length > 0) {
                circuit.pins = circuit.pins.filter((gid) => typeof gid === 'string' && circuit.itemByGID(gid)?.pinnable);
            }
```

`#resolve()` returning null already covers `#openPin()`, `#unpin()` and `#setHovered()`.
Pruning does not set `haveChanges` (existing behaviour for dead pins); the stale gid simply vanishes on the
next save.

### 5. `src/ui/circuits.js` — prime the readable-gid counter before loading

With `config.debugCompileComments` on, gids are readable counter values (`g0`, `g1`, ...). `#adoptGID()`
advances the counter when it adopts a file gid, but items *without* a persisted gid (wires) now generate ids
during load, and a later item could adopt that same id from the file - which would put two items under one key
in `Circuit.#gidLookup` and silently break net colors / conflict marks / sim mapping in debug mode. Prime the
counter past every readable gid in the file first, at the top of `Circuits.unserialize()` (before the
`for (const serialized of content.circuits)` loop, which may recursively unserialize dependencies):

```js
        // Wires have no persisted gid and generate one while loading; prime the readable-gid counter past every
        // gid in the file so a generated id can never collide with a gid adopted by a later item.
        const primeGids = (rawCircuits) => {
            for (const raw of rawCircuits) {
                for (const item of raw.data ?? []) {
                    const match = /^g(\d+)$/.exec(item.gid ?? '');
                    if (match) GridItem.primeGID(Number(match[1]) + 1);
                }
            }
        };
        primeGids(content.circuits);
```

Call the same priming for the single-circuit path in `Circuits.restoreDeletedCircuit()`
(`primeGids([ snapshot ])` after `JSON.parse`; hoist the helper to a private method `#primeGids()` if both
call sites want it).

### 6. Re-stamp the shipped circuit files

`util/stamp-gids.js` round-trips files through `Circuit.serialize()`, so once step 1 lands it also *removes*
wire gids. Update its header comment and `USAGE` text to say it adds gids to pinnable items and drops the
gid of wires, then run:

```sh
node util/stamp-gids.js res/examples/basics.stc res/examples/misc.stc res/examples/8bit.stc res/libs/74SeriesLogic.stc
```

The script warns if any item lacks a gid; that check must be relaxed to pinnable items only, e.g.

```js
    const missing = stamped.circuits.some((c) => c.data.some((i) => i['#c'] !== 'Wire' && typeof i.gid !== 'string'));
```

(`GridItem.CLASSES` is available in the test VM context; comparing `'#c'` avoids a realm-dependent
`instanceof`.) Expect ~20% smaller files. Optionally re-stamp `res/dev/*.stc` as well.

### 7. Tests (`test/test.js` + helpers in `test/lib/runner.js`)

Add VM helpers returning plain data:

- `_wireGidPersistence()`: with one `Application`, build a `Wire` and a `Gate`; return
  `{ wireHasGid: 'gid' in wire.serialize(), gateHasGid: 'gid' in gate.serialize(), wirePinnable: wire.pinnable, gatePinnable: gate.pinnable }`.
  Then `GridItem.unserialize()` the same raw wire item twice and return both gids (must be two different
  generated strings, and both non-empty).
- `_gidPriming()`: `app.config.debugCompileComments = true`; unserialize a content object whose circuit data
  holds a wire item **without** `gid` plus a gate item with `gid: 'g0'`; return the list of item gids. Assert
  no duplicates and that the wire's gid is not `'g0'`.
- `_pinPruning()`: build a circuit with a `Wire` and a `Gate`, set `circuit.pins = [ wire.gid, gate.gid ]`,
  `new PinsOverlay(app).dirty()`, return `circuit.pins.length` (expect `1`) and `circuit.pins[0] === gate.gid`.
  Requires `simulations = { current: null, all: [] }` in the `Application` stub in `test/lib/runner.js`
  (`#entries()` reads `app.simulations.all`).

Assertions in `test/test.js`:

- `"wires are not pinnable and do not persist gids"` using `_wireGidPersistence()`.
- `"readable gid counter is primed past file gids"` using `_gidPriming()`.
- `"stale wire pins are pruned"` using `_pinPruning()`.

Existing gid tests (`"persistent item gid"`, the pin/monitor serialization test) use `Gate`/`Probe` and stay
valid unchanged.

## Gotchas

- Do **not** remove the `gid` property, `Circuit.#gidLookup` registration, or `GridItem.resetGID()` for wires;
  only the `gid` key in `Wire.serialize()` output goes away.
- `GridItem.unserialize()` still honors a `gid` key on wire items (old files); the adopted gid is dropped again
  on the next save.
- `PINNABLE` is a static: read it as `this.constructor.PINNABLE` / `item.pinnable`, never via an instance
  field, so subclasses inherit correctly.
- `GridItem.HOTKEYS` must keep the `P Pin` hint (only `Wire` switches to `HOTKEYS_SELECT`); `Component.HOTKEYS`
  builds on `GridItem.HOTKEYS` and propagates to gates, memories, ports, probes, buttons, switches, groups,
  text labels.
- The static initializer `static HOTKEYS = GridItem.HOTKEYS_SELECT + ', <i>P</i> Pin';` is valid (the class
  binding is available inside the class body), but `HOTKEYS_SELECT` must be declared *before* `HOTKEYS`.
- `PinsOverlay.#entries()` de-duplicates by `circuitUid + ':' + gid`; pruning non-pinnable entries keeps that
  logic untouched.

## Testing

- `node test/test.js` must pass (fix pre-existing failures in a separate commit if any).
- Manual:
  - Hover a wire, press `p` -> nothing is pinned, no notice, hover hint shows no `P Pin`.
  - Hover a gate / port / probe / custom component, press `p` -> pinned as before; hint still shows `P Pin`.
  - Open an old file that contains a wire pin (or hand-add a wire gid to `pins` in a file) -> the Pinned list
    shows no wire row; after an edit + save the stale gid is gone from the file.
  - Save a circuit, inspect the JSON: wire items have no `gid` key, all other items still do; reload -> pins
    and monitors still resolve, net colors (stored as `color` on the wire itself) survive.
  - With `debugCompileComments` enabled: load a stamped file, set net colors on wires (`0`-`9`) and check that
    colors and conflict marks apply to the correct wires.
  - `node util/dump.js` / `node util/nets.js` on `res/examples/basics.stc` still work after re-stamping.

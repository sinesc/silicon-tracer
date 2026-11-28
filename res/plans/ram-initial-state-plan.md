# RAM initial state plan

Replace the ROM-style data upload on RAM components with a two-choice initial-state setting (`Zero` / `Random data`). RAM contents are no longer stored in the circuit file; they are generated when a simulation starts. ROM keeps its upload and persisted contents unchanged.

## Requirements
- RAM edit dialog: no file upload; instead a select field `Initial contents` with the options `Zero` and `Random data`.
- RAM components serialize only the initial-state choice, never their contents.
- When a simulation is compiled/reset, RAM regions are filled according to the configured initial state (`zero` = all entries 0, `random` = random values masked to the data width).
- ROM is unaffected: `Initial data` upload stays, contents stay persisted in the .stc file.
- RAM contents remain editable at runtime (SHIFT+E hex editor while a simulation is running).

## Design

The RAM component stores a mode string `'zero' | 'random'` instead of a `Uint8Array` of contents. The mode is passed to the simulation engine at declare time; the engine fills the memory region directly in `backend.mem` (no packed `Uint8Array` allocation, so a 24-bit-address RAM costs nothing extra).

`#structuralKey()` is derived from `serialize()`, which already includes the `memories` records, so adding `initialState` to the record automatically forces a full re-initialization when the mode changes - the same behavior ROM already has when its data changes.

## 1. `src/griditem/memory.js`

Split the shared dialog list so the ROM data upload and the RAM initial-state select are separate fields:

```js
static #BASE_EDIT_DIALOG = [
    { name: 'addressWidth', label: 'Address width (bits)', type: 'int', postCheck: (v, f) => isFinite(v) && v >= 1 && v <= 24 },
    { name: 'dataWidth', label: 'Data width (bits)', type: 'select', options: { 1: "1", 2: "2", 4: "4", 8: "8", 16: "16", 32: "32" }, apply: (v) => parseInt(v) },
];
static #ROM_EDIT_DIALOG = [
    ...Memory.#BASE_EDIT_DIALOG,
    { name: 'data', label: 'Initial data', type: 'textfile', extension: '.rom', apply: (txt) => Memory.decodeData(txt), restore: (a) => a.toHex(), filestatus: (d) => d === null ? '0 bytes' : `${Number.formatSI(d.length)} bytes` },
    ...Component.EDIT_DIALOG,
];
static #RAM_EDIT_DIALOG = [
    ...Memory.#BASE_EDIT_DIALOG,
    { name: 'initialState', label: 'Initial contents', type: 'select', options: { zero: 'Zero', random: 'Random data' } },
    { name: 'combinedPorts', label: 'Combined data ports', type: 'bool' },
    ...Component.EDIT_DIALOG,
];
```

Add the field `#initialState;` next to `#data;`. `#data` stays ROM-only.

Constructor: the 7th argument keeps its position but means "initial state" for RAM. Old files carry a hex string (or `""`) at that position; `'random'`/`'zero'` are not valid hex, so the two forms are unambiguous. Legacy RAM contents are dropped (mode `zero`).

```js
constructor(app, x, y, rotation, memType, addressWidth, dataWidth, data = null, combinedPorts = true) {
    // ...existing asserts unchanged...
    // RAM persists only the initial-state mode; anything else (incl. data payloads of old save files) means 'zero'.
    let initialState, memData;
    if (memType === 'ram') {
        initialState = data === 'random' ? 'random' : 'zero';
        memData = new Uint8Array();
    } else {
        data = String.isString(data) ? Uint8Array.fromHex(data) : (data === null ? new Uint8Array() : data);
        assert.class(Uint8Array, data);
        memData = data;
        initialState = 'zero';
    }
    // ...#generatePorts/#generateIoTypes/#generateShadowPorts and super() unchanged...
    this.#data = memData;          // private fields must be assigned after super()
    this.#initialState = initialState;
    // ...remaining field assignments and #relabelDataPorts unchanged...
}
```

Accessors and serialization:

```js
get data() { return this.#data; }              // ROM contents only; empty for RAM
get initialState() { return this.#initialState; }   // 'zero' | 'random', RAM only
```

Delete the unused `set data(value)` accessor.

```js
serialize() {
    return {
        ...super.serialize(),
        '#a': [ this.x, this.y, this.rotation, this.#memType, this.#addressWidth, this.#dataWidth,
            this.#memType === 'ram' ? this.#initialState : this.#data.toHex(), this.#combinedPorts ],
    };
}
```

`link()` hover message - RAM contents only exist inside a simulation:

```js
const contentsHint = this.#memType === 'ram' ? '<i>SHIFT+E</i> Edit contents (while simulating)' : '<i>SHIFT+E</i> Edit contents';
this.setHoverMessage(this.inner, `<b>${this.typeLabel}</b>. <i>E</i> Edit, ${contentsHint}, ${Component.HOTKEYS}.`, { type: 'hover' });
```

`onHotkey` SHIFT+E branch: RAM has no offline contents, so the editor needs a live simulation. A freshly placed component has no `simId` yet even when a simulation exists, so "live" requires both.

```js
if (key === 'E' && action === 'down' && what.type === 'hover') {
    const sim = this.app.simulations.current?.engine;
    const simId = this.simIds[0];
    const live = sim && simId !== undefined; // a freshly placed component is not part of the running simulation yet
    if (this.#memType === 'ram' && !live) {
        // RAM has no persisted contents to edit outside a simulation
        this.app.setStatus('RAM contents are only editable while a simulation is running.');
        return true;
    }
    const data = live ? sim.getMemoryData(simId) : this.#data;
    const success = await hexeditor('Edit memory', this.#dataWidth, data);
    if (success) {
        if (live) sim.setMemoryData(simId, data);
        if (this.#memType === 'rom') this.#data = data;   // RAM writes only to the simulation
        this.grid.trackAction('Edit memory contents');
    }
    return true;
}
```

`declare()` passes the mode through:

```js
declare(sim, config, suffix) {
    return sim.declareMemory(this.#memType, this.#addressWidth, this.#dataWidth, this.#data, suffix, true, this.#initialState);
}
```

`onEdit()`: RAM no longer receives `config.data`; it receives `config.initialState`.

```js
if (config._changed) {
    // ...existing port regeneration unchanged...
    if (this.#memType === 'ram') {
        this.#initialState = config.initialState ?? 'zero';
    } else {
        this.#data = config.data ?? new Uint8Array();
    }
    // ...setPortsFromNames / #relabelDataPorts / addressWidth / link unchanged...
}
```

and in the placement-defaults block add `this.app.config.placementDefaults[defaultsKey].initialState = config.initialState ?? 'zero';` guarded by `if (this.#memType === 'ram')` (only the RAM dialog has the field).

`editDialogConfig()` (toolbar pin dialog) keeps excluding the ROM `data` upload but includes the RAM initial state, so a pinned RAM button carries the choice; the dialog data must therefore provide the field:

```js
const fields = (memType === 'ram' ? Memory.#RAM_EDIT_DIALOG : Memory.#ROM_EDIT_DIALOG).filter((f) => f.name !== 'data'); // skip ROM data upload
return {
    title: `Configure ${memType?.toUpperCase() ?? 'memory'}`,
    fields,
    data: {
        addressWidth: defaults.addressWidth ?? 4,
        dataWidth: String(defaults.dataWidth ?? 8),
        combinedPorts: defaults.combinedPorts ?? true,
        initialState: defaults.initialState ?? 'zero',
        rotation: defaults.rotation ?? 0,
    },
};
```

`fromDescriptor()` RAM branch: replace the `[]` data argument with the initial state.

```js
return (grid, x, y) => grid.addItem(new Memory(
    app, x, y,
    overrideDefaults.rotation ?? d.ram.rotation, 'ram',
    overrideDefaults.addressWidth ?? d.ram.addressWidth,
    overrideDefaults.dataWidth ?? d.ram.dataWidth,
    overrideDefaults.initialState ?? d.ram.initialState ?? 'zero',
    overrideDefaults.combinedPorts ?? d.ram.combinedPorts
), false);
```

## 2. `src/sim/simulation.js`

`declareMemory()` gains a trailing `initialState` argument (kept last so existing callers stay valid):

```js
declareMemory(memType, addressWidth, dataWidth, initialData, suffix, writeBeforeRead = true, initialState = 'zero') {
    // ...existing asserts, plus:
    assert.enum([ 'zero', 'random' ], initialState);
    // ...existing port declarations unchanged...
    const memory = {
        id, memType, addressWidth, dataWidth, initialData, suffix, writeBeforeRead, initialState,
        addressPortNames, dataOutPortNames, oePortName, dataInPortNames, wePortName,
        baseOffset: null,
    };
```

ROM callers pass nothing (default `'zero'`, unused because ROM always has `initialData`).

`#initMemoryData()` dispatches on the mode, and a new helper fills a region with random values directly in `backend.mem`:

```js
// Writes initial data into all declared memory regions. RAM regions configured as 'random' are filled with
// random values; they are re-randomized on every init, so a restart starts a fresh random scenario.
#initMemoryData() {
    for (const [ id, memory ] of pairs(this.#memories)) {
        if (memory.memType === 'ram' && memory.initialState === 'random') {
            this.#randomMemory(id);
        } else {
            this.#memoryOp(id, memory.initialData);   // RAM 'zero' passes an empty array -> all entries 0
        }
    }
}

// Fills a declared memory region with random values, each masked to the memory's data width.
#randomMemory(id) {
    const memory = this.#memories[id] ?? error('Unknown memory id');
    const bpe = this.#backend.constructor.BITS_PER_ELEMENT;
    const { dataWidth, addressWidth, baseOffset } = memory;
    const valuesPerElement = bpe / dataWidth;
    const totalEntries = 1 << addressWidth;
    const dataMask = dataWidth === 32 ? 0xFFFFFFFF : (1 << dataWidth) - 1;
    const elementsNeeded = Math.ceil(totalEntries / valuesPerElement);
    const mem = this.#backend.mem;
    for (let i = 0; i < elementsNeeded; i++) {
        let elem = 0;
        const baseAddr = i * valuesPerElement;
        for (let j = 0; j < valuesPerElement && (baseAddr + j) < totalEntries; j++) {
            elem |= ((Math.random() * (dataMask + 1)) & dataMask) << (j * dataWidth);
        }
        mem[baseOffset + i] = elem >>> 0;   // >>> 0 keeps the packed element unsigned for dataWidth 32
    }
}
```

`Math.random() * (dataMask + 1)` is always `< dataMask + 1`, so masking never truncates a full-width value, and per-value masking keeps neighbouring values inside the same 32-bit element intact for narrow data widths.

No changes needed in `#memoryOp`, `#assignMemoryLocations`, the backends, or the generated tick code: memory data lives in `backend.mem` and the read/write paths already mask by `dataWidth`. `serialize()`/`unserialize()` carry `initialState` automatically (they copy all memory fields except `baseOffset`).

## 3. `src/ui/application.js`

- `config.placementDefaults.ram`: add `initialState: 'zero'` (line ~65).
- RAM toolbar button (line ~509): pass the initial state instead of `null`, everything else unchanged:

```js
ioMenu.createPinnableComponentButton((grid, x, y) => grid.addItem(new Memory(this, x, y, defaults.ram.rotation, 'ram', defaults.ram.addressWidth, defaults.ram.dataWidth, defaults.ram.initialState ?? 'zero', defaults.ram.combinedPorts), false), { '#c': 'Memory', '#t': 'ram' });
```

## 4. Tests (`test/test.js`, `test/lib/runner.js`)

Extend the `declareMemory` helper in `test/lib/runner.js` with the new trailing argument:

```js
function declareMemory(sim, memType, addressWidth, dataWidth, initialData, suffix, writeBeforeRead = true, initialState = 'zero') {
    return sim.declareMemory(memType, addressWidth, dataWidth, Uint8Array.fromHex(initialData), suffix, writeBeforeRead, initialState);
}
```

Add unit tests (reuse the existing RAM/ROM test scaffolding, e.g. the "ROM reset restores initial data" and "getMemoryData / setMemoryData with packing" tests):

1. **RAM random init** - declare a `ram` 3x8 with `initialState: 'random'`, `compile()`, then `sim.getMemoryData(0)`: assert at least one byte is non-zero and that every byte is within the data-width mask (for 4-bit data: all nibbles `<= 0xF`, i.e. `getMemoryData` output must have zero bits above the data width).
2. **RAM random init survives writes and re-randomizes on reset** - `setMemoryData(0, makeU8('00'.repeat(n)))`, `reset()`, assert the region is non-zero again.
3. **RAM zero init stays zero** - declare `ram` with `initialState: 'zero'`, write data, `reset()`, assert all zeros (mirrors the existing ROM reset test).
4. **Serialization** - class-level round-trips need a VM-side helper because `Memory` lives in the VM realm (same idiom as `_groupAnnotationRoundTrip()` in `test/lib/runner.js`). Add e.g. `_memorySerialization()` returning plain data:

```js
function _memorySerialization() {
    const app = new Application();
    const ramRandom = new Memory(app, 0, 0, 0, 'ram', 4, 8, 'random');
    const ramLegacy = new Memory(app, 0, 0, 0, 'ram', 4, 8, 'AABB'); // old save format: hex payload
    const rom = new Memory(app, 0, 0, 0, 'rom', 1, 8, '4299');
    return {
        ramRandom: ramRandom.serialize()['#a'][6],
        ramRandomState: ramRandom.initialState,
        ramLegacyState: ramLegacy.initialState,
        ramLegacySerialized: ramLegacy.serialize()['#a'][6],
        romData: rom.serialize()['#a'][6],
    };
}
```

and assert in `test/test.js`: `ramRandom === 'random'`, `ramLegacyState === 'zero'`, `ramLegacySerialized === 'zero'` (no hex payload survives), `romData === '4299'`. Define the helper inside the existing `vm.runInContext(...)` block in `test/lib/runner.js` so it is reachable as `c._memorySerialization()` (same as `_groupAnnotationRoundTrip`).

Run `node test/test.js` (the harness stubs `Application`; see the test-harness notes) and verify `node util/simrun.js res/examples/8bit.stc 8bit --script=...` still behaves for the two RAM instances (they are `zero`-initialized, so behavior is unchanged).

## Behavior notes and compatibility
- Existing .stc files with RAM contents lose those contents: the payload at `'#a'[6]` is interpreted as a mode string only when it is exactly `'random'`, otherwise the RAM becomes `zero`-initialized. `res/examples/8bit.stc` is the only shipped circuit with RAMs and both have an empty payload, so nothing is lost there. Old files still load without errors.
- Restart (`Simulation.reset()`) re-randomizes `random` RAM, so each start of a scenario gets fresh contents. State snapshots (`createStateSnapshot`/`restoreStateSnapshot`) are unaffected because they restore `backend.mem` verbatim.
- SHIFT+E on a RAM that is not part of a running simulation no longer opens an editor (there is nothing stored to edit); it shows a status message instead. ROM offline editing is unchanged.
- Changing the RAM initial state while a simulation runs changes `#structuralKey()`, so the simulation is fully re-initialized - identical to what editing ROM data does today.

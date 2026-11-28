"use strict";

// ROM or RAM memory component.
class Memory extends SimulationComponent {

    static VALID_DATA_WIDTHS = [ 1, 2, 4, 8, 16, 32 ];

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

    #memType;
    #addressWidth;
    #dataWidth;
    #data;          // ROM contents, empty for RAM
    #initialState;  // 'zero' | 'random', RAM only
    #combinedPorts;

    constructor(app, x, y, rotation, memType, addressWidth, dataWidth, data = null, combinedPorts = true) {
        assert.enum([ 'rom', 'ram' ], memType);
        assert.integer(addressWidth, false, 1, 24);
        assert.integer(dataWidth, false, 1, 32);
        assert((dataWidth & (dataWidth - 1)) === 0, `dataWidth must be a power of 2, got ${dataWidth}`);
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

        const { left, right, top, bottom } = Memory.#generatePorts(memType, addressWidth, dataWidth, combinedPorts);
        const ioTypes = Memory.#generateIoTypes(memType, addressWidth, dataWidth);
        const shadowPorts = Memory.#generateShadowPorts(memType, dataWidth, combinedPorts);
        super(app, x, y, rotation, { left, right, top, bottom }, memType, 1, ioTypes);
        this.setPortsFromNames({ left, right, top, bottom }, 1, ioTypes, shadowPorts);

        this.#memType = memType;
        this.#addressWidth = addressWidth;
        this.#dataWidth = dataWidth;
        this.#data = memData;
        this.#initialState = initialState;
        this.#combinedPorts = combinedPorts;
        this.#relabelDataPorts();
    }

    // Returns the component type label used mostly in hover texts when referring to what the component is.
    get typeLabel() {
        return this.#memType === 'rom' ? 'ROM' : 'RAM';
    }

    // Override top-markings with memory configuration details.
    get topMarkings() {
        return `${this.#memType.toUpperCase()} ${this.#addressWidth}x${this.#dataWidth}`;
    }

    get memType() { return this.#memType; }
    get addressWidth() { return this.#addressWidth; }
    get dataWidth() { return this.#dataWidth; }
    get data() { return this.#data; }
    get initialState() { return this.#initialState; }
    get combinedPorts() { return this.#combinedPorts; }

    // Serializes the object for writing to disk.
    serialize() {
        return {
            ...super.serialize(),
            '#a': [ this.x, this.y, this.rotation, this.#memType, this.#addressWidth, this.#dataWidth,
                this.#memType === 'ram' ? this.#initialState : this.#data.toHex(), this.#combinedPorts ],
        };
    }

    // Link component to a grid, enabling it to be rendered.
    link(grid) {
        super.link(grid);
        this.element.classList.add('memory');
        const contentsHint = this.#memType === 'ram' ? '<i>SHIFT+E</i> Edit contents (while simulating)' : '<i>SHIFT+E</i> Edit contents';
        this.setHoverMessage(this.inner, `<b>${this.typeLabel}</b>. <i>E</i> Edit, ${contentsHint}, ${Component.HOTKEYS}.`, { type: 'hover' });
    }

    // Handle hotkeys - add shift+e for hex edit
    async onHotkey(key, action, what) {
        if (super.onHotkey(key, action, what)) return true;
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
                if (live) {
                    sim.setMemoryData(simId, data);
                }
                if (this.#memType === 'rom') {
                    this.#data = data;
                }
                this.grid.trackAction('Edit memory contents');
            }
            return true;
        }
    }

    // Declare component simulation item.
    declare(sim, config, suffix) {
        return sim.declareMemory(this.#memType, this.#addressWidth, this.#dataWidth, this.#data, suffix, true, this.#initialState);
    }

    // Handle edit hotkey.
    async onEdit() {
        const editDialog = this.#memType === 'ram' ? Memory.#RAM_EDIT_DIALOG : Memory.#ROM_EDIT_DIALOG;
        const config = await dialog(`Configure ${this.typeLabel}`, editDialog, { data: this.#data, initialState: this.#initialState, addressWidth: this.#addressWidth, dataWidth: this.#dataWidth, combinedPorts: this.#combinedPorts, rotation: this.rotation });
        if (config) {
            if (config._changed) {
                const grid = this.grid;
                this.unlink();
                const { left, right, top, bottom } = Memory.#generatePorts(this.#memType, config.addressWidth, config.dataWidth, config.combinedPorts);
                const ioTypes = Memory.#generateIoTypes(this.#memType, config.addressWidth, config.dataWidth);
                const shadowPorts = Memory.#generateShadowPorts(this.#memType, config.dataWidth, config.combinedPorts);
                this.#dataWidth = config.dataWidth;
                this.#combinedPorts = config.combinedPorts;
                if (this.#memType === 'ram') {
                    this.#initialState = config.initialState ?? 'zero';
                } else {
                    this.#data = config.data ?? new Uint8Array();
                }
                this.setPortsFromNames({ left, right, top, bottom }, 1, ioTypes, shadowPorts);
                this.#relabelDataPorts();
                this.#addressWidth = config.addressWidth;
                this.link(grid);
            }
            this.rotation = config.rotation;
            this.redraw();
            this.grid.trackAction('Edit memory');
            const defaultsKey = this.#memType;
            this.app.config.placementDefaults[defaultsKey].addressWidth = config.addressWidth;
            this.app.config.placementDefaults[defaultsKey].dataWidth = config.dataWidth;
            this.app.config.placementDefaults[defaultsKey].combinedPorts = config.combinedPorts;
            this.app.config.placementDefaults[defaultsKey].rotation = config.rotation;
            if (this.#memType === 'ram') {
                this.app.config.placementDefaults.ram.initialState = config.initialState ?? 'zero';
            }
        }
    }

    // Generates port layout for the memory component.
    static #generatePorts(memType, addressWidth, dataWidth, combinedPorts) {
        const left = [];
        for (let i = 0; i < addressWidth; i++) {
            left.push('a' + i);
        }
        for (let i = 0; i < dataWidth - addressWidth - (memType === 'ram' ? 2 : 1); i++) {
            left.push(null);
        }
        if (memType === 'ram') {
            left.push('we');
        }
        left.push('oe');

        const right = [];
        for (let i = 0; i < dataWidth; i++) {
            right.push('do' + i);
        }

        const bottom = [];
        if (memType === 'ram' && !combinedPorts) {
            for (let i = 0; i < dataWidth; i++) {
                bottom.push('di' + i);
            }
        }

        return { left, right, top: [], bottom };
    }

    // Returns shadow ports structure for RAM with combined ports enabled: di ports co-located with do ports on the right side.
    static #generateShadowPorts(memType, dataWidth, combinedPorts) {
        if (memType !== 'ram' || !combinedPorts) return null;
        return { right: Array.from({ length: dataWidth }, (_, i) => 'di' + i) };
    }

    // Relabels do ports from 'do0' to 'd0' for display when ports are combined.
    #relabelDataPorts() {
        if (!this.#combinedPorts) return;
        for (let i = 0; i < this.#dataWidth; i++) {
            const port = this.portByName('do' + i);
            if (port) port.label = 'd' + i;
        }
    }

    // Generates IO type map for port declaration.
    static #generateIoTypes(memType, addressWidth, dataWidth) {
        const ioTypes = {};
        for (let i = 0; i < addressWidth; i++) {
            ioTypes['a' + i] = 'in';
        }
        ioTypes['oe'] = 'in';
        for (let i = 0; i < dataWidth; i++) {
            ioTypes['do' + i] = 'out';
        }
        if (memType === 'ram') {
            for (let i = 0; i < dataWidth; i++) {
                ioTypes['di' + i] = 'in';
            }
            ioTypes['we'] = 'in';
        }
        return ioTypes;
    }

    // Decodes a ROM data string (comma-separated decimals or non-comma-separated hex values).
    static decodeData(str) {
        assert.string(str, true);
        if (str === null) return null;
        if (str.includes(',')) {
            return decToU8(str);
        }
        const stripped = str.replace(/\s/g, '');
        if (/^[0-9]+$/.test(stripped) && stripped.length % 2 === 1) {
            return decToU8(str);
        }
        return hexToU8(str);
    }

    // Returns { title, fields, data } for the edit dialog given a descriptor and defaults.
    static editDialogConfig(descriptor, defaults = {}) {
        const memType = descriptor['#t'];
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
    }

    // Returns the app-level placement defaults relevant to this component descriptor.
    static getPlacementDefaults(app, descriptor) {
        const memType = descriptor['#t'];
        return app.config.placementDefaults[memType] ?? {};
    }

    static descriptorInfo(desc) {
        if (desc['#t'] === 'rom') {
            return { label: 'ROM', hoverMessage: '<b>Read-only memory</b>.' };
        } else if (desc['#t'] === 'ram') {
            return { label: 'RAM', hoverMessage: '<b>Read/write memory</b>.' };
        }
        return super.descriptorInfo(desc);
    }

    static fromDescriptor(app, desc, overrideDefaults = {}) {
        const d = app.config.placementDefaults;
        const memType = desc['#t'];
        if (memType === 'rom') {
            return (grid, x, y) => grid.addItem(new Memory(
                app,
                x,
                y,
                overrideDefaults.rotation ?? d.rom.rotation, 'rom',
                overrideDefaults.addressWidth ?? d.rom.addressWidth,
                overrideDefaults.dataWidth ?? d.rom.dataWidth
            ), false);
        } else if (memType === 'ram') {
            return (grid, x, y) => grid.addItem(new Memory(
                app,
                x,
                y,
                overrideDefaults.rotation ?? d.ram.rotation, 'ram',
                overrideDefaults.addressWidth ?? d.ram.addressWidth,
                overrideDefaults.dataWidth ?? d.ram.dataWidth,
                overrideDefaults.initialState ?? d.ram.initialState ?? 'zero',
                overrideDefaults.combinedPorts ?? d.ram.combinedPorts
            ), false);
        }
        return null;
    }
}

GridItem.CLASSES['Memory'] = Memory;

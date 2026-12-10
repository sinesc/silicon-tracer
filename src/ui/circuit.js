"use strict";

// Single circuit, supports linking to grid and attaching to simulation.
class Circuit {

    static CREATE_DIALOG = [
        { name: 'label', label: 'Circuit label', type: 'string' },
        { name: 'description', label: 'Optional description', type: 'string' },
        { name: 'visibleInLib', label: 'Visible when loaded as library', type: 'bool' },
        { name: 'exportName', label: 'Optional export name', type: 'string' },
        { separator: 'before', text: 'Default settings. These can be overriden per placed component.' },
        { name: 'spacing', label: 'Pin spacing', type: 'select', options: { 0: "None", 1: "One", 2: "Two" }, apply: (v, f) => Number.parseInt(v) },
        { name: 'parity', label: 'Side lengths', type: 'select', options: { auto: "Automatic", none: "Mixed", even: "Even", odd: "Odd" } },
        { name: 'gap', label: 'Pin gap (when lengths not mixed)', type: 'select', options: { start: "Top or left", middle: "Middle", end: "Bottom or right" } },
    ];

    static EDIT_DIALOG = [
        ...Circuit.CREATE_DIALOG,
        { separator: 'before', text: 'Optional comma-separated lists of custom port positions. Blank entries create gaps, e.g. <code>a,,b,c</code> creates a gap between a and b.' },
        { name: 'top', label: 'Top ports', type: 'string' },
        { name: 'left', label: 'Left ports', type: 'string' },
        { name: 'right', label: 'Right ports ', type: 'string' },
        { name: 'bottom', label: 'Bottom ports', type: 'string' },
    ];

    label;
    description = '';
    exportName = '';
    uid;
    gridConfig;
    portConfig;
    visibleInLib;
    pins = [];        // global pins: gids of items of THIS circuit pinned while no simulation is attached
    simPins = [];     // pins created while this circuit is a simulation root: { circuitUid, gid, instanceId }
    simMonitors = []; // monitored probes while this circuit is a simulation root: { circuitUid, gid, instanceId }
    undoStack = new UndoStack();

    #app;
    #data;
    #gidLookup;
    #lid;

    constructor(app, label, uid = null, data = [], gridConfig = {}, portConfig = {}, lid = null, visibleInLib = true) {
        assert.class(Application, app);
        assert.string(label),
        assert.string(uid, true);
        assert.string(lid, true);
        assert.array(data, false, (i) => assert.class(GridItem, i));
        assert.object(gridConfig);
        assert.object(portConfig);
        this.#app = app;
        this.label = label;
        this.uid = uid ?? 'u' + crypto.randomUUID().replaceAll('-', '');
        this.#lid = lid;
        this.visibleInLib = visibleInLib;
        this.#data = data;
        this.gridConfig = Object.assign({}, { zoom: 1.25, offsetX: 0, offsetY: 0 }, gridConfig);
        this.portConfig = Object.assign({}, { spacing: 0, gap: "middle", parity: "auto" }, portConfig);
        this.portConfig.placement = Object.assign({}, { top: '', right: '', bottom: '', left: '' }, portConfig.placement ?? {});
        this.#gidLookup = new Map(data.map((v) => [ v.gid, new WeakRef(v) ]));
    }

    // Creates a new circuit.
    static async create(app, label) {
        const config = await dialog("Create circuit", Circuit.CREATE_DIALOG, { label, spacing: '0', gap: 'middle', parity: 'automatic', visibleInLib: true, description: '', exportName: '' });
        if (config) {
            const circuit = new Circuit(app, config.label);
            circuit.portConfig.spacing = config.spacing;
            circuit.portConfig.gap = config.gap;
            circuit.portConfig.parity = config.parity;
            circuit.visibleInLib = config.visibleInLib;
            circuit.description = config.description;
            return circuit;
        }
        return null;
    }

    // Configure circuit.
    async edit() {
        const componentPreview = this.makeComponentPreview();
        // show configuration dialog and preview
        const config = await dialog("Configure circuit", Circuit.EDIT_DIALOG, {
            label: this.label,
            description: this.description,
            spacing: '' + this.portConfig.spacing,
            gap: this.portConfig.gap,
            parity: this.portConfig.parity,
            visibleInLib: this.visibleInLib,
            top: this.portConfig.placement.top,
            right: this.portConfig.placement.right,
            bottom: this.portConfig.placement.bottom,
            left: this.portConfig.placement.left,
            exportName: this.exportName,
        }, { onChange: componentPreview });
        if (config) {
            this.label = config.label;
            this.description = config.description;
            this.portConfig.spacing = Number.parseInt(config.spacing);
            this.portConfig.gap = config.gap;
            this.portConfig.parity = config.parity;
            this.visibleInLib = config.visibleInLib;
            this.portConfig.placement.top = config.top;
            this.portConfig.placement.right = config.right;
            this.portConfig.placement.bottom = config.bottom;
            this.portConfig.placement.left = config.left;
            this.exportName = config.exportName;
            this.#app.grid.circuitOverlay.setLabel(config.label);
            this.#app.grid.simulationOverlay.setLabel(config.label);
            this.#app.grid.trackAction('Edit circuit');
            return true;
        }
        return false;
    }

    // Creates a component preview handler that can be passed as onChange callback to a dialog.
    makeComponentPreview() {
        // add component preview to right side of the dialog
        let previewContainer = null;
        let grid = null;
        return (blackout, data) => {
            // build/update preview grid
            if (!previewContainer) {
                previewContainer = html(blackout, 'div', 'circuit-preview');
                const dialogWindow = blackout.querySelector('.dialog-container');
                const fixedOffsetX = Math.floor(0.5 * dialogWindow.offsetWidth + 0.5 * previewContainer.offsetWidth)
                const fixedOffsetY = Math.floor(-0.5 * dialogWindow.offsetHeight + 0.5 * previewContainer.offsetHeight)
                previewContainer.style.transform = `translate(calc(-50% + ${fixedOffsetX}px), calc(-50% + ${fixedOffsetY}px))`;
                grid = new Grid(this.#app, previewContainer, true);
                grid.setCircuit(new Circuit(this.#app, 'preview'));
            } else {
                const item = first(grid.circuit.items);
                grid.removeItem(item);
            }
            // data defaults (circuit vs component dialog have slightly different options)
            data.label ??= this.label;
            data.rotation ??= 0;
            // replace item on each dialog change, temporarily rename circuit to current value in dialog (bit of a hack but avoids special purpose changes to Circuit/CustomComponent)
            const backupLabel = this.label;
            const backupPlacement = this.portConfig.placement;
            this.label = data.label;
            if (data.top !== undefined) { // intentionally not defined in component edit
                this.portConfig.placement = { top: data.top, right: data.right, bottom: data.bottom, left: data.left };
            }
            grid.addItem(new CustomComponent(this.#app, 3 * Grid.SPACING, 2 * Grid.SPACING, data.rotation, this.uid, data.parity, data.gap, Number.parseInt(data.spacing)));
            grid.render();
            if (data.top !== undefined) {
                this.portConfig.placement = backupPlacement;
            }
            this.label = backupLabel;
        };
    }

    // Returns item by GID.
    itemByGID(gid) {
        assert.string(gid);
        const ref = this.#gidLookup.get(gid);
        return ref?.deref() ?? null;
    }

    // Adds an item to the circuit.
    addItem(item) {
        assert.class(GridItem, item);
        this.#data.push(item);
        this.#gidLookup.set(item.gid, new WeakRef(item));
        return item;
    }

    // Removes all items from the circuit.
    clearItems() {
        this.#data = [];
        this.#gidLookup = new Map();
    }

    // Removes an item from the circuit.
    removeItem(item) {
        assert.class(GridItem, item);
        this.#gidLookup.delete(item.gid);
        const index = this.#data.indexOf(item);
        if (index > -1) {
            this.#data.splice(index, 1);
        } else {
            throw new Error('Failed to find item');
        }
        return item;
    }

    // Returns whether at least one item in the circuit passes the filter function.
    hasItem(filter) {
        return this.#data.some(filter);
    }

    // Returns an iterable generator over the circuit items.
    get items() {
        return values(this.#data);
    }

    // Returns whether the circuit is empty.
    get empty() {
        return this.#data.length === 0;
    }

    // Return the library id of this circuit, if any, or null.
    get lid() {
        return this.#lid;
    }

    // Sets the library id of this circuit.
    set lid(value) {
        assert.string(value, true);
        this.#lid = value;
    }

    // Returns true if this circuit belongs to a packaged (read-only) library.
    get readonly() {
        return this.#app.circuits.isPackaged(this.#lid);
    }

    // Serializes the circuit for saving to file.
    serialize() {
        const groups = this.#data.filter((i) => i instanceof Group);
        // sort wires/components by location to minimize diff against previous save (if any)
        const data = this.#data.map((item) => {
            const serialized = item.serialize();
            const groupLabel = Circuit.#enclosingGroupLabel(groups, item);
            if (groupLabel !== null) {
                serialized['_group'] = groupLabel; // informational only, ignored on load (see GridItem.unserialize)
            }
            return serialized;
        }).sort((a, b) => {
            const x = a['#a'][0] - b['#a'][0];
            if (x !== 0) return x;
            const y = a['#a'][1] - b['#a'][1];
            if (y !== 0) return y;
            if (a['#c'] === 'Wire' && b['#c'] === 'Wire') {
                return compare(a['#a'][3], b['#a'][3]); // compare by direction
            } else {
                return a['#c'] === 'Wire' ? -1 : (b['#c'] === 'Wire' ? 1 : compare(a['#c'], b['#c']));
            }
        });
        const result = { label: this.label, description: this.description, uid: this.uid, data, gridConfig: this.gridConfig, portConfig: this.portConfig, lid: this.#lid, visibleInLib: this.visibleInLib, exportName: this.exportName };
        if (this.pins.length > 0) result.pins = [...this.pins];
        if (this.simPins.length > 0) result.simPins = this.simPins.map((p) => ({ ...p }));
        if (this.simMonitors.length > 0) result.simMonitors = this.simMonitors.map((m) => ({ ...m }));
        return result;
    }

    // Returns the label of the innermost group box whose rect strictly contains the center point of item, or null. Groups never annotate themselves.
    static #enclosingGroupLabel(groups, item) {
        assert.array(groups, false, (g) => assert.class(Group, g));
        assert.class(GridItem, item);
        const cx = item.x + item.width / 2;
        const cy = item.y + item.height / 2;
        let best = null;
        for (const group of groups) {
            if (group === item) {
                continue;
            }
            if (cx <= group.x || cx >= group.x + group.width) continue;
            if (cy <= group.y || cy >= group.y + group.height) continue;
            if (best === null || group.width * group.height < best.width * best.height) {
                best = group;
            }
        }
        return best?.label ?? null;
    }

    // Unserializes circuit from decoded JSON-object and adds it to Circuits. Dependencies of CustomComponents will also be added.
    static unserialize(app, rawCircuit, rawOthers = [], setLid = null, errors = []) {
        assert.class(Application, app);
        assert.object(rawCircuit);
        assert.array(rawOthers);
        assert.string(setLid, true);
        assert.array(errors);
        const items = rawCircuit.data.map((item) => GridItem.unserialize(app, item, rawOthers, setLid, errors));
        const circuit = new Circuit(app, rawCircuit.label, rawCircuit.uid, items, rawCircuit.gridConfig, rawCircuit.portConfig, rawCircuit.lid ?? setLid, rawCircuit.visibleInLib ?? true);
        circuit.description = rawCircuit.description ?? '';
        circuit.exportName = rawCircuit.exportName ?? '';
        circuit.pins = Array.isArray(rawCircuit.pins) ? [...rawCircuit.pins] : [];
        circuit.simPins = Array.isArray(rawCircuit.simPins) ? rawCircuit.simPins.map((p) => ({ ...p })) : [];
        circuit.simMonitors = Array.isArray(rawCircuit.simMonitors) ? rawCircuit.simMonitors.map((m) => ({ ...m })) : [];
        Wire.compact(circuit);
        app.circuits.add(circuit);
    }

    // Link circuit to the grid, creating DOM elements for the circuit's components. Ensures the item is detached.
    link(grid) {
        assert.class(Grid, grid);
        for (const item of this.#data) {
            item.detachSimulation();
            item.link(grid);
        }
    }

    // Unlink circuit from the grid, deleting DOM elements of the circuit's components.
    unlink() {
        for (const item of this.#data) {
            item.unlink();
        }
    }

    // Attach a simulation to the circuit. Also detaches previous simulation.
    attachSimulation(netList, subCircuitInstance) {
        assert.class(NetList, netList);
        assert.integer(subCircuitInstance);
        // link components to their simulation id (e.g. a clock id)
        const simIds = netList.instances[subCircuitInstance].simIds;
        for (const component of this.#data) {
            component.detachSimulation();
            if (component instanceof SimulationComponent) {
                const id = simIds[component.gid];
                component.simIds = Array.isArray(id) ? id : (id != null ? [id] : []);
                component.instanceId = subCircuitInstance;
            }
        }
        for (const net of netList.nets) {
            // link ports on components
            for (const { name, gid, instanceId, channel } of net.ports) {
                if (subCircuitInstance === instanceId) {
                    const component = this.itemByGID(gid);
                    if (component) {
                        const port = component.portByName(name);
                        if (port) {
                            port.netIds ??= [];
                            if (net.netId !== null) {
                                port.netIds[channel] = net.netId;
                            }
                        }
                    }
                }
            }
            // link wires
            for (const { gid, instanceId } of net.wires) {
                if (subCircuitInstance === instanceId) {
                    const wire = this.itemByGID(gid);
                    if (wire) {
                        wire.netIds ??= [];
                        if (net.netId !== null) {
                            wire.netIds.push(net.netId);
                        }
                    }
                }
            }
        }
        // set simulation instance on custom components to allow for "zooming"/navigating into the correct instance of the circuit they represent
        for (const [ gid, instanceId ] of Object.entries(netList.instances[subCircuitInstance].subInstances)) {
            const component = this.itemByGID(gid);
            if (component) {
                component.instanceId = instanceId;
            }
        }
    }

    // Clears all net conflict marks (component outlines and port marks) of this circuit.
    clearNetConflicts() {
        for (const component of this.#data) {
            if (component.containsConflict !== undefined) component.containsConflict = false; // Component subclasses only
            for (const port of (component.ports ?? [])) {
                port.conflictDriver = false;
            }
        }
    }

    // Clears all net-driver port marks (ports currently driving their net) of this circuit.
    clearNetDrivers() {
        for (const component of this.#data) {
            for (const port of (component.ports ?? [])) {
                port.netDriver = false;
            }
        }
    }

    // Applies net conflict marks (Simulation.resolveNetConflictDriversByNet(): net id => driving engine port names)
    // to this circuit instance: driving output ports of a conflicted net, the CustomComponent ports of ancestor
    // instances whose subtree contains a driver of a conflicted net (these lead into the conflict when followed),
    // and an outline mark on CustomComponents whose subtree contains a driver of a conflicted net.
    markNetConflicts(netList, subCircuitInstance, conflictDrivers) {
        assert.class(NetList, netList);
        assert.integer(subCircuitInstance);
        assert.class(Map, conflictDrivers);
        this.#markNetPortDrivers(netList, subCircuitInstance, conflictDrivers,
            (port) => { port.conflictDriver = true; },
            (component) => { component.containsConflict = true; });
    }

    // Applies net-driver marks (Simulation.resolveNetDriversByNet(): net id => engine port names currently actively
    // driving that net) to this circuit instance: output ports currently driving a net, plus the CustomComponent
    // ports of ancestor instances whose subtree contains such a driver. Conflicted nets are excluded by the engine
    // map (the conflict-driver marks take precedence).
    markDrivers(netList, subCircuitInstance, netDrivers) {
        assert.class(NetList, netList);
        assert.integer(subCircuitInstance);
        assert.class(Map, netDrivers);
        this.#markNetPortDrivers(netList, subCircuitInstance, netDrivers, (port) => { port.netDriver = true; }, null);
    }

    // Shared implementation for the conflict/driver port marks: driversByNet maps engine net id => Set of engine port
    // names (equal to NetList.NetPort.uniqueName: '<name>@<gid>@<instanceId>_<channel>'). Marks the grid ports of the
    // given circuit instance that are themselves drivers on their net, plus the descend path ports of the sub-circuits
    // leading to drivers in deeper instances. setPortMark(componentPort) is called for every marked port,
    // setComponentMark(component) (nullable) for the CustomComponent on the instance level whose sub-circuit contains a driver.
    #markNetPortDrivers(netList, subCircuitInstance, driversByNet, setPortMark, setComponentMark) {
        for (const net of netList.nets) {
            if (net.netId === null) continue;
            const drivers = driversByNet.get(net.netId);
            if (!drivers || drivers.size === 0) continue;
            // descend ports (CustomComponent ports) of this net, keyed by 'parentInstanceId:customComponentGid'
            const descend = new Map();
            for (const port of net.ports) {
                if (port.type === 'descend') descend.set(port.instanceId + ':' + port.gid, port);
            }
            const mark = (netPort) => {
                const component = this.itemByGID(netPort.gid);
                const port = component?.portByName(netPort.name);
                if (port) setPortMark(port);
            };
            for (const port of net.ports) {
                if (port.instanceId === subCircuitInstance && drivers.has(port.uniqueName)) mark(port); // actual driver on this net
            }
            for (const port of net.ports) {
                if (!drivers.has(port.uniqueName)) continue;
                // walk up the instance chain from every driver's instance and mark the sub-circuit we came from
                for (let child = port.instanceId; netList.instances[child].parentInstanceId !== null; ) {
                    const parent = netList.instances[child].parentInstanceId;
                    if (parent === subCircuitInstance && setComponentMark) {
                        const component = this.itemByGID(netList.instances[child].gid); // outlines the component whose sub-circuit contains a driver
                        if (component) setComponentMark(component);
                    }
                    const pathPort = descend.get(parent + ':' + netList.instances[child].gid);
                    if (pathPort && pathPort.instanceId === subCircuitInstance) mark(pathPort);
                    child = parent;
                }
            }
        }
    }

    // Detaches all items from the simulation by unsetting the item's netId.
    detachSimulation() {
        for (const item of this.#data) {
            item.detachSimulation();
        }
    }

    // Returns the circuit as lists of NetWires and Netports.
    netItems(instanceId) {
        assert.integer(instanceId);
        // get all individual wires
        const wires = this.#data
            .filter((i) => i instanceof Wire && !i.disregard())
            .map((w) => new NetList.NetWire([ new Point(w.x, w.y), new Point(w.x + w.width, w.y + w.height) ], w.gid, instanceId));
        // get all component ports
        const ports = [];
        for (const component of this.#data.filter((i) => ((i instanceof SimulationComponent) || (i instanceof VirtualComponent)) && !i.disregard(instanceId))) {
            const uid = component instanceof CustomComponent ? component.uid : null;
            const type = component instanceof CustomComponent ? 'descend' : (component instanceof Port ? 'ascend' : (component instanceof Tunnel ? 'tunnel' : null));
            const allowUnnamedPorts = component instanceof Port || component instanceof Tunnel; // the component-port on these has no name but the component itself does
            for (const port of component.ports.filter((p) => allowUnnamedPorts || p.name !== '')) {
                const { x, y } = port.coords(component.width, component.height, component.rotation);
                const compareName = component instanceof Port || component instanceof Tunnel ? component.name : port.name;
                const portType = type ?? (component instanceof Splitter ? (port.name === Splitter.SINGLE_PORT_NAME ? '1-to-n' : 'n-to-1') : (component instanceof BitExtractor ? (port.name === BitExtractor.OUTPUT_PORT_NAME ? 'bitextractor-q' : 'bitextractor-d') : null));
                const channels = component instanceof BitExtractor && port.name === BitExtractor.OUTPUT_PORT_NAME ? component.channels : null;
                ports.push(new NetList.NetPort(new Point(x + component.x, y + component.y), portType, port.name, compareName, component.gid, instanceId, uid, port.numChannels, port.ioType, 0, channels));
            }
        }
        return { wires, ports };
    }
}

"use strict";

// Main application class, handles UI interaction.
class Application {

    // Default toolbar pins pre-populated on a fresh start (Routing & labeling + Basic gates).
    static DEFAULT_TOOLBAR_PINS = [
        { descriptor: { '#c': 'Port' } },
        { descriptor: { '#c': 'Splitter' } },
        { descriptor: { '#c': 'Tunnel' } },
        { descriptor: { '#c': 'Probe' } },
        { descriptor: { '#c': 'TextLabel' } },
        { descriptor: { '#c': 'Group' } },
        { descriptor: { '#c': 'Gate', '#t': 'buffer' } },
        { descriptor: { '#c': 'Gate', '#t': 'not' } },
        { descriptor: { '#c': 'Gate', '#t': 'and' } },
        { descriptor: { '#c': 'Gate', '#t': 'nand' } },
        { descriptor: { '#c': 'Gate', '#t': 'or' } },
        { descriptor: { '#c': 'Gate', '#t': 'nor' } },
        { descriptor: { '#c': 'Gate', '#t': 'xor' } },
        { descriptor: { '#c': 'Gate', '#t': 'xnor' } },
    ];

    static TOOLTIP_HINT_MENU = '<i>Drag</i> Move onto grid or toolbar.';
    static TOOLTIP_HINT_PIN = '<i>Drag</i> Move onto grid, <i>E</i> Configure defaults for this pin.';

    config = {
        targetTPS: 10000,
        autoCompile: true,
        singleStep: false,
        checkNetConflicts: false,
        breakOnConflict: false,
        breakOnCondition: false,
        breakConditions: [],
        ignoreBreakpoints: false, // ignore breakpoints during "Step to clock flip"
        lockSimulation: false,
        simulationBackend: 'js',
        debugCompileComments: false,
        debugShowGid: false,
        debugShowCoords: false,
        debugShowWireBox: false,
        debugSingleStep: false,
        debugSerializeSimulation: false,
        animations: {
            "component-rotate": 150,
            "component-delete": 150,
            "wire-delete": 150,
        },
        placementDefaults: {
            port: { rotation: 1, },
            tunnel: { rotation: 1, },
            splitter: { rotation: 0, numSplits: 8 },
            bitextractor: { rotation: 0, channels: '0-7' },
            clock: { rotation: 0, frequency: 1, ticks: null },
            pull: { rotation: 1, },
            gate: { rotation: 0, numInputs: 2 },
            builtin: { rotation: 0, },
            textlabel: { rotation: 0, },
            group: { width: 240, height: 120, fontSize: 'small', color: '-', bgColor: '-' },
            constant: { rotation: 1, },
            switch: { rotation: 0, },
            button: { rotation: 0, },
            probe: { rotation: 1, },
            segmentdisplay: { rotation: 0, color: 4 },
            rom: { rotation: 0, addressWidth: 4, dataWidth: 8 },
            ram: { rotation: 0, addressWidth: 4, dataWidth: 8, combinedPorts: true, initialState: 'zero' },
        },
        overlays: {},
    };

    grid;
    toolbar;
    circuits;
    simulations;
    history;
    haveChanges = false;
    #hotkeyDefs = [];
    #undoButton = null;
    #redoButton = null;
    #noticeTimer = null;
    #debuggerMenu = null;

    #modifierKeys = {
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
    };

    #status = {
        element: null,
        message: null,
        timer: null,
        locked: false,
    }

    #renderLoop = {
        loadLimit: 0.95,
        refresh: null,
        nextTick: 0,
        ticksPerFrameComputed: 0,
        ticksFraction: 0,
        load: 0,
        countStart: null,
        ticksCounted: 0,
        framesCounted: 0,
        tps: 0,
        fps: 0,
    };

    constructor(gridParent, toolbarParent, config = {}) {
        assert.class(Node, gridParent);
        assert.class(Node, toolbarParent);
        Object.merge(this.config, config);
        document.addEventListener('keydown', this.#handleHotkey.bind(this));
        document.addEventListener('keyup', this.#handleHotkey.bind(this));
        this.#initHotkeys(); // must happen before grid creation or global hotkeys may be overriden by per-component hotkeys
        this.grid = new Grid(this, gridParent);
        this.toolbar = new ComponentToolbar(this, toolbarParent);
        this.circuits = new Circuits(this);
        this.simulations = new Simulations(this);
        this.#status.element = html(gridParent, 'div', 'app-status');
        this.#initToolbar();
        this.#initFocusMonitor();
        this.#initRenderLoop();
        this.circuits.reset();
        this.simulations.select(this.circuits.current, this.config.autoCompile);
        this.history = new NavigationHistory(this);
        this.history.init();
    }

    // Returns performance stats.
    get stats() {
        const rl = this.#renderLoop;
        return { load: rl.load, loadLimit: rl.loadLimit, tps: rl.tps, fps: rl.fps };
    }

    // Creates a new application and returns it.
    static create(gridParent, toolbarParent, config = {}) {
        return new Application(gridParent, toolbarParent, config);
    }

    // Sets a status message. Pass null to unset and revert back to default status.
    setStatus(message, lock = false, item = null) {
        assert.bool(lock);
        assert.class(GridItem, item, true);
        if (this.#status.locked && !lock) {
            return;
        }
        this.#status.locked = lock ?? false;
        if (this.#status.timer) {
            clearTimeout(this.#status.timer);
            this.#status.timer = null;
        }
        this.#status.message = message;
        const messageText = String.isString(message) ? message : (Function.isFunction(message) ? message() : null);
        this.#status.element.innerHTML = messageText !== null ? (this.config.debugShowGid && item ? item.gid + ': ' : '') + messageText : '';
        if (messageText) {
            this.#status.element.classList.remove('app-status-faded');
        } else if (!messageText) {
            // set default help text when no status message has been set for a while
            this.#status.timer = setTimeout(() => {
                if (!messageText) {
                    this.#status.element.classList.remove('app-status-faded');
                    this.#status.element.innerHTML = this.grid.defaultStatusMessage();
                }
            }, 500);
        }
    }

    // Immediately update status with previously set message(-function).
    updateStatus() {
        if (this.#status.timer) {
            clearTimeout(this.#status.timer);
            this.#status.timer = null;
        }
        const message = this.#status.message;
        const messageText = String.isString(message) ? message : (Function.isFunction(message) ? message() : null);
        this.#status.element.classList.remove('app-status-faded');
        this.#status.element.innerHTML = messageText ?? this.grid.defaultStatusMessage();
    }

    // Clears the current status message.
    clearStatus(unlock) {
        if (this.#status.locked && !unlock) {
            return;
        }
        this.#status.locked = false;
        if (this.#status.timer) {
            clearTimeout(this.#status.timer);
            this.#status.timer = null;
        }
        this.#status.element.classList.add('app-status-faded');
        this.#status.timer = setTimeout(() => this.setStatus(), Grid.STATUS_DELAY);
    }

    // Registers a hotkey (e.g. 'ctrl+v', 'ctrl+alt+x', ...) or an array of hotkeys with an optional condition check to trigger the given handler.
    // If hotkey is null the handler will be called whenever the condition is met.
    registerHotkey(hotkey, mode, condition, handler) {
        assert.function(condition, true);
        assert.enum([ 'up', 'down', 'press' ], mode);
        assert.function(handler);
        for (const key of (Array.isArray(hotkey) ? hotkey : [ hotkey ])) {
            assert.string(key, true);
            // parse hotkey string into key definition
            let keyDef = { catchAll: key === null, ctrlKey: false, altKey: false, shiftKey: false, key: null, condition: condition ?? (() => true), handler, mode };
            if (key !== null) {
                for (let part of key.split('+')) {
                    if (part === 'ctrl') {
                        keyDef.ctrlKey = true;
                    } else if (part === 'alt') {
                        keyDef.altKey = true;
                    } else if (part === 'shift') {
                        keyDef.shiftKey = true;
                    } else {
                        keyDef.key = part;
                    }
                }
            }
            this.#hotkeyDefs.push(keyDef);
        }
    }

    // Returns status of modifier-keys.
    get modifierKeys() {
        return this.#modifierKeys;
    }

    // Called when a key is pressed and then repeatedly while being held.
    async #handleHotkey(e) {
        this.#modifierKeys.ctrlKey = e.ctrlKey;
        this.#modifierKeys.altKey = e.altKey;
        this.#modifierKeys.shiftKey = e.shiftKey;
        for (let keyDef of this.#hotkeyDefs) {
            if ((keyDef.catchAll || (e.key === keyDef.key && e.ctrlKey === keyDef.ctrlKey && e.altKey === keyDef.altKey && e.shiftKey === keyDef.shiftKey)) && keyDef.condition(e)) {
                e.preventDefault();
                if ((e.type === 'keydown' && keyDef.mode !== 'up') || (e.type === 'keyup' && keyDef.mode !== 'down')) {
                    await keyDef.handler(e);
                }
                break;
            }
        }
    }

    // Called each animation-frame to render elements.
    #render() {
        const renderStart = performance.now();
        const rl = this.#renderLoop;
        this.grid.render();
        rl.framesCounted += 1;
        // handle both TPS smaller or larger than FPS
        rl.ticksPerFrameComputed = this.config.targetTPS / (1000 / rl.refresh.med);
        rl.nextTick += rl.ticksPerFrameComputed;
        if (rl.nextTick >= 1) {
            rl.nextTick -= Math.floor(rl.nextTick);
            if (!this.config.singleStep) {
                const ticks = Math.max(1, rl.ticksPerFrameComputed);
                rl.ticksFraction += Math.fract(ticks);                                // accumulate fractional ticks
                const ticksTotal = Math.trunc(ticks) + Math.trunc(rl.ticksFraction);  //   and apply once at least one full tick has accumulated
                const ticksActual = this.#tickSimulation(ticksTotal);
                rl.ticksCounted += ticksActual;
                rl.ticksFraction -= Math.trunc(rl.ticksFraction);       // subtract applied number of fractional ticks from remaining fractional ticks
            }
        }
        // refresh live (function-based) hover status messages while simulating, e.g. wire/port value display
        if (this.simulations.current && Function.isFunction(this.#status.message) && !this.#status.timer) {
            this.updateStatus();
        }
        // compute load (time spent computing/time available)
        const elapsedTime = performance.now() - renderStart;
        rl.load = elapsedTime / rl.refresh.med;
        // handle counted ticks/frames
        if (renderStart - rl.countStart >= 1000) {
            rl.countStart = renderStart;
            rl.tps = rl.ticksCounted;
            rl.fps = rl.framesCounted;
            rl.ticksCounted = 0;
            rl.framesCounted = 0;
        }
        requestAnimationFrame(() => this.#render());
    }

    // Ticks the simulation up to 'ticks' times but tries to stay within the amount of time available per frame.
    #tickSimulation(ticks) {
        const maxTiming = this.#renderLoop.refresh.med / 15;
        let tickLimit = 10;
        let ticksDone = 0;
        const sim = this.simulations.current;
        if (!sim || ticks <= 0) {
            return 0;
        }
        // run limited number of ticks to measure time it takes to run them, repeat until we have enough time for extrapolation
        // this is looping until elapsed is large enough for a reliable computation (because elapsed can be 0 on low tick counts).
        const start = performance.now();
        let elapsed;
        do  {
            let ticksNow = Math.min(tickLimit, ticks - ticksDone);
            const broke = sim.tick(ticksNow);
            ticksDone += ticksNow;
            elapsed = performance.now() - start;
            if (broke) { // 1 = conflict break, 2 = condition break
                this.#singleStep(0, broke);
                return ticksDone;
            }
        } while (ticksDone < ticks && elapsed < maxTiming && (tickLimit *= 10));
        // based on elapsed time and number of performed ticks we compute how many ticks we should be able to do in the timelimit.
        if (ticks > ticksDone) {
            const maxTicks = ticksDone * ((this.#renderLoop.refresh.med - elapsed) / elapsed) * this.#renderLoop.loadLimit;
            const stillDoable = 0 | Math.min(ticks - ticksDone, maxTicks);
            const broke = sim.tick(stillDoable);
            if (broke) { // 1 = conflict break, 2 = condition break
                this.#singleStep(0, broke);
            }
            return stillDoable + ticksDone;
        } else {
            return ticksDone;
        }
    }

    // Create main menu entries and toolbar.
    #initToolbar() {

        // Makes combined switch to/drag onto grid buttons for circuits/components
        const makeSwitchAndDragButtons = (menu, menuRoot, uid) => {
            const info = CustomComponent.descriptorInfo({ '#u': uid });
            const isSwitchable = uid === this.grid.circuit.uid; // TBD: may not even want to block this case since switching to the already on the grid circuit also switches the simulation, which might be what the user wants
            const isPlaceable = uid !== this.grid.circuit.uid && !this.circuits.subcircuitUIDs(uid).has(this.grid.circuit.uid); // prevent placing super- into sub-components -> infinite recursion
            // drag&place
            if (isPlaceable) {
                const componentButton = menu.createPinnableComponentButton((grid, x, y) => grid.addItem(new CustomComponent(this, x, y, 0, uid), false), { '#c': 'CustomComponent', '#u': uid }, '&#9094;');
                componentButton.node.classList.add('toolbar-circuit-place');
            }
            // select for grid
            const switchButton = menu.createActionButton(info.label, info.hoverMessage + (isSwitchable ? 'Currently on the grid.' : '<i>Click</i> Edit on the grid.'), () => {
                menuRoot.close();
                Action.selectCircuit(this, uid);
            });
            switchButton.node.classList.add(isPlaceable ? 'toolbar-circuit-select' : 'toolbar-circuit-select-fullrow');
            switchButton.node.classList.toggle('toolbar-menu-button-disabled', isSwitchable);
        };

        // Add file operations to toolbar
        this.toolbar.createMenuButton('File', 'File operations menu.', (fileMenu) => {
            fileMenu.clear();
            // Open circuit file.
            fileMenu.createActionButton('Open...', 'Close all circuits and load new circuits from a file.', async () => {
                fileMenu.close();
                await Action.openFile(this);
            });
            // Open and merge circuits from file to currently loaded circuits.
            const addButton = fileMenu.createActionButton('Merge...', 'Load additional circuits from a file, keeping open circuits.', async () => {
                fileMenu.close();
                await Action.mergeFile(this);
            });
            addButton.node.classList.toggle('toolbar-menu-button-disabled', this.circuits.allEmpty());
            fileMenu.createSeparator();
            // Open as library
            fileMenu.createActionButton('Include library...', 'Add circuits in file as library components. These are accessible via the <i>Component</i> menu and do not show in <i>Circuit</i>.', async () => {
                fileMenu.close();
                await Action.includeLibrary(this);
            });
            // Create a new empty library.
            fileMenu.createActionButton('Create library...', 'Create a new empty library accessible via the <i>Component</i> menu.', async () => {
                fileMenu.close();
                await Action.createLibrary(this);
            });
            // Extract a non-packaged library to a file.
            const hasCircuit = (lid) => Object.values(this.circuits.all).some((c) => c.lid === lid);
            const nonPackagedForExtract = [ ...this.circuits.libraries ].filter(([ lid ]) => !this.circuits.isPackaged(lid) && hasCircuit(lid));
            const extractButton = fileMenu.createActionButton('Extract library...', 'Save all circuits belonging to a library to a file.', async () => {
                fileMenu.close();
                await Action.extractLibrary(this);
            });
            extractButton.node.classList.toggle('toolbar-menu-button-disabled', nonPackagedForExtract.length === 0);
            // Remove a non-packaged library and its circuits from memory.
            const nonPackagedForRemove = [ ...this.circuits.libraries ].filter(([ lid ]) => !this.circuits.isPackaged(lid));
            const removeLibButton = fileMenu.createActionButton('Remove library...', 'Remove a library and its circuits from memory.', async () => {
                fileMenu.close();
                await Action.removeLibrary(this);
            });
            removeLibButton.node.classList.toggle('toolbar-menu-button-disabled', nonPackagedForRemove.length === 0);
            fileMenu.createSeparator();
            // Import circuits and add to currently loaded circuits.
            fileMenu.createActionButton('Import...', 'Import files produced by other applications.', async () => {
                fileMenu.close();
                await Action.importFile(this);
            });
            // Prune unused circuits.
            fileMenu.createActionButton('Prune unused...', 'Find and remove circuits that are not used by any other circuit.', async () => {
                fileMenu.close();
                await Action.pruneUnused(this);
            });
            fileMenu.createSeparator();
            // Save circuits to last opened file.
            const saveButton = fileMenu.createActionButton(this.circuits.fileName ? 'Save <i>' + this.circuits.fileName + '</i>' : 'Save', 'Save circuits to file. Hotkey: <i>CTRL+S</i>', async () => {
                fileMenu.close();
                await Action.saveFile(this);
            });
            saveButton.node.classList.toggle('toolbar-menu-button-disabled', !this.circuits.fileName);
            // Save circuits as new file.
            fileMenu.createActionButton('Save as...', 'Save circuits to a new file.', async () => {
                fileMenu.close();
                await Action.saveFileAs(this);
            });
            fileMenu.createSeparator();
            // Close circuits.
            fileMenu.createActionButton('Close', 'Close all open circuits. Hold <i>CTRL</i> to include packaged libraries.', async () => {
                fileMenu.close();
                await Action.closeFile(this, this.modifierKeys.ctrlKey);
            });
        });

        // Edit menu with undo/redo/cut/copy/paste
        this.toolbar.createMenuButton('Edit', 'Edit operations menu.', (editMenu) => {
            editMenu.clear();
            this.#undoButton = editMenu.createActionButton('Undo', 'Undo last change. Hotkey: <i>CTRL+Z</i>.', () => Action.undo(this));
            this.#redoButton = editMenu.createActionButton('Redo', 'Redo last undone change. Hotkey: <i>CTRL+Y</i>.', () => Action.redo(this));
            this.refreshUndoButtons();
            editMenu.createSeparator();
            editMenu.createActionButton('Find...', 'Search components in and across circuits. Hotkey: <i>CTRL+F</i>.', () => {
                editMenu.close();
                this.grid.openSearch();
            });
            editMenu.createSeparator();
            const cutButton = editMenu.createActionButton('Cut', 'Cut selected items. Hotkey: <i>CTRL+X</i>.', () => Action.cutSelection(this));
            const copyButton = editMenu.createActionButton('Copy', 'Copy selected items to clipboard. Hotkey: <i>CTRL+C</i>.', () => Action.copySelection(this));
            const pasteButton = editMenu.createActionButton('Paste', 'Paste items from clipboard. Hotkey: <i>CTRL+V</i>.', () => Action.pasteSelection(this));
            cutButton.node.classList.toggle('toolbar-menu-button-disabled', this.grid.selection.items.length === 0 || this.grid.readonly);
            copyButton.node.classList.toggle('toolbar-menu-button-disabled', this.grid.selection.items.length === 0);
            //pasteButton.node.classList.toggle('toolbar-menu-button-disabled', await navigator.clipboard.readText().length === 0); // cannot currently do this without annoying confirmation popup
        });

        // Circuit selection menu
        this.toolbar.createMenuButton('Circuit', 'Circuit management menu.', (circuitMenu) => {
            const circuitList = this.circuits.list();
            circuitMenu.clear();
            // Create new circuit.
            circuitMenu.createActionButton('New...', 'Create a new circuit.', async () => {
                circuitMenu.close();
                await Action.newCircuit(this);
            });
            // Remove current circuit.
            const dependentUids = this.circuits.circuitDependents(this.grid.circuit.uid);
            const dependentLabels = [ ...dependentUids ].map((uid) => this.circuits.byUID(uid)?.label).filter(Boolean);
            const dependentsStr = dependentLabels.join(', ');
            const truncatedDependents = dependentsStr.length > 50 ? dependentsStr.slice(0, 50) + '...' : dependentsStr;
            const removeDisabled = circuitList.length <= 1 || dependentUids.size > 0;
            const removeHoverMessage = circuitList.length <= 1
                ? 'Cannot remove last remaining circuit.'
                : dependentUids.size > 0
                    ? `Cannot remove, still used by: ${truncatedDependents}`
                    : 'Remove current circuit.';
            const button = circuitMenu.createActionButton(`Remove "${this.grid.circuit.label}"`, removeHoverMessage, async () => {
                circuitMenu.close();
                await Action.deleteCircuit(this);
            });
            button.node.classList.toggle('toolbar-menu-button-disabled', removeDisabled);
            // Move current circuit to/from a library.
            const currentLid = this.grid.circuit.lid;
            const haveCustomLibs = this.circuits.libraries.some(([ lid ]) => !this.circuits.isPackaged(lid))
            if (currentLid === null) {
                const moveToLibButton = circuitMenu.createActionButton('Move to library...', haveCustomLibs ? 'Move this circuit into a library.' : 'No non-packaged libraries loaded.', () => {
                    circuitMenu.close();
                    Action.moveCircuitToLibrary(this);
                });
                moveToLibButton.node.classList.toggle('toolbar-menu-button-disabled', !haveCustomLibs);
            } else if (!this.circuits.isPackaged(currentLid)) {
                circuitMenu.createActionButton('Move to circuits', 'Move this library circuit into regular circuits.', () => {
                    circuitMenu.close();
                    Action.moveCircuitToCircuits(this);
                });
            }
            circuitMenu.createSeparator();
            // Switch circuit. Generate menu items for each circuit.
            for (const [ uid ] of circuitList) {
                makeSwitchAndDragButtons(circuitMenu, circuitMenu, uid);
            }
        });

        // Component selection menu
        this.toolbar.createMenuButton('Component', 'Component palette.', (componentMenu) => {
            componentMenu.clear();
            const defaults = this.config.placementDefaults;

            // routing/utilities
            componentMenu.createMenuCategory('Routing &amp; labeling', 'Ports, tunnels, splitters, text.', (routingMenu) => {
                routingMenu.clear();
                routingMenu.createPinnableComponentButton((grid, x, y) => grid.addItem(new Power(this, x, y, defaults.power?.rotation ?? 0, 'ground'), false), { '#c': 'Power', '#t': 'ground' });
                routingMenu.createPinnableComponentButton((grid, x, y) => grid.addItem(new Power(this, x, y, defaults.power?.rotation ?? 0, 'nc'), false), { '#c': 'Power', '#t': 'nc' });
                routingMenu.createPinnableComponentButton((grid, x, y) => grid.addItem(new Port(this, x, y, defaults.port.rotation), false), { '#c': 'Port' });
                routingMenu.createPinnableComponentButton((grid, x, y) => grid.addItem(new Power(this, x, y, defaults.power?.rotation ?? 0, 'power'), false), { '#c': 'Power', '#t': 'power' });
                routingMenu.createPinnableComponentButton((grid, x, y) => grid.addItem(new Probe(this, x, y, defaults.probe.rotation), false), { '#c': 'Probe' });
                routingMenu.createPinnableComponentButton((grid, x, y) => grid.addItem(new Splitter(this, x, y, defaults.splitter.rotation, defaults.splitter.numSplits), false), { '#c': 'Splitter' });
                routingMenu.createPinnableComponentButton(BitExtractor.fromDescriptor(this, { '#c': 'BitExtractor' }, { }), { '#c': 'BitExtractor' });
                routingMenu.createPinnableComponentButton((grid, x, y) => grid.addItem(new TextLabel(this, x, y, defaults.textlabel.rotation), false), { '#c': 'TextLabel' });
                routingMenu.createPinnableComponentButton(Group.fromDescriptor(this, { '#c': 'Group' }, { }), { '#c': 'Group' });
                routingMenu.createPinnableComponentButton((grid, x, y) => grid.addItem(new Tunnel(this, x, y, defaults.tunnel.rotation), false), { '#c': 'Tunnel' });
            });

            // io/utilities
            componentMenu.createMenuCategory('IO/Control', 'Clocks, constants, ...', (ioMenu) => {
                ioMenu.clear();
                ioMenu.createPinnableComponentButton((grid, x, y) => grid.addItem(new SegmentDisplay(this, x, y, defaults.segmentdisplay.rotation, defaults.segmentdisplay.color), false), { '#c': 'SegmentDisplay' });
                ioMenu.createPinnableComponentButton(Clock.fromDescriptor(this, { '#c': 'Clock' }, { }), { '#c': 'Clock' });
                ioMenu.createPinnableComponentButton((grid, x, y) => grid.addItem(new Constant(this, x, y, defaults.constant.rotation), false), { '#c': 'Constant' });
                ioMenu.createPinnableComponentButton((grid, x, y) => grid.addItem(new Button(this, x, y, defaults.button.rotation, 'momentary'), false), { '#c': 'Button', '#t': 'momentary' });
                ioMenu.createPinnableComponentButton((grid, x, y) => grid.addItem(new Switch(this, x, y, defaults.switch.rotation, 'momentary'), false), { '#c': 'Switch', '#t': 'momentary' });
                ioMenu.createPinnableComponentButton((grid, x, y) => grid.addItem(new PullResistor(this, x, y, defaults.pull.rotation), false), { '#c': 'PullResistor' });
                ioMenu.createPinnableComponentButton((grid, x, y) => grid.addItem(new Button(this, x, y, defaults.button.rotation, 'toggle'), false), { '#c': 'Button', '#t': 'toggle' });
                ioMenu.createPinnableComponentButton((grid, x, y) => grid.addItem(new Switch(this, x, y, defaults.switch.rotation, 'toggle'), false), { '#c': 'Switch', '#t': 'toggle' });
                ioMenu.createPinnableComponentButton((grid, x, y) => grid.addItem(new Memory(this, x, y, defaults.rom.rotation, 'rom', defaults.rom.addressWidth, defaults.rom.dataWidth), false), { '#c': 'Memory', '#t': 'rom' });
                ioMenu.createPinnableComponentButton((grid, x, y) => grid.addItem(new Memory(this, x, y, defaults.ram.rotation, 'ram', defaults.ram.addressWidth, defaults.ram.dataWidth, defaults.ram.initialState, defaults.ram.combinedPorts), false), { '#c': 'Memory', '#t': 'ram' });
            });

            // add gates
            componentMenu.createMenuCategory('Gates', 'Basic gates.', (gatesMenu) => {
                gatesMenu.clear();
                for (const [ gateType, { joinOp } ] of Object.entries(Simulation.GATE_MAP)) {
                    gatesMenu.createPinnableComponentButton(
                        (grid, x, y) => {
                            const numInputs = defaults[gateType]?.numInputs ?? defaults.gate.numInputs;
                            return grid.addItem(new Gate(this, x, y, defaults[gateType]?.rotation ?? defaults.gate.rotation, gateType, joinOp !== null ? numInputs : 1), false);
                        },
                        { '#c': 'Gate', '#t': gateType }
                    );
                }
            });

            // add extra gate-like builtins
            componentMenu.createMenuCategory('Logic components', 'Latches, muxes, ...', (builtinMenu) => {
                builtinMenu.clear();
                // todo: only required so we can sort by actual label, should add support method for this of manually sort the source array
                const builtins = [];
                for (const [ builtinType, builtin ] of pairs(Builtin.META_INFO)) {
                    builtins.push([ builtinType, builtin.label ?? builtinType.toUpperFirst() ]);
                }
                builtins.sort((a, b) => a[1].localeCompare(b[1], 'en', { numeric: true }));
                for (const [ builtinType ] of values(builtins)) {
                    builtinMenu.createPinnableComponentButton(
                        (grid, x, y) => grid.addItem(new Builtin(this, x, y, defaults[builtinType]?.rotation ?? defaults.builtin.rotation, builtinType), false),
                        { '#c': 'Builtin', '#t': builtinType }
                    );
                }
            });

            // add libraries
            if (first(this.circuits.libraries)) {
                componentMenu.createSeparator();
            }
            for (const [ lid, label ] of this.circuits.libraries) {
                componentMenu.createMenuCategory(label, label + ' components.', (libraryMenu) => {
                    libraryMenu.clear();
                    const componentList = this.circuits.list(lid);
                    // Switch component. Generate menu items for each component.
                    for (const [ uid ] of componentList) {
                        makeSwitchAndDragButtons(libraryMenu, componentMenu, uid);
                    }
                });
            }
        });

        // Simulation menu
        this.toolbar.createMenuButton('Simulation', 'Simulation management menu.', (simulationMenu) => {
            simulationMenu.clear();
            // Continuous simulation toggle.
            simulationMenu.createToggleButton('Autostart', 'Automatically starts a new simulation when switching circuits.', this.config.autoCompile, (enabled) => {
                this.config.autoCompile = enabled;
                if (enabled) {
                    this.config.singleStep = false;
                    this.simulations.select(this.circuits.current, this.config.autoCompile);
                    this.history.record(); // starting a simulation via autostart changes the navigation state
                }
                simulationMenu.open(); // update menu
            });
            // Lock simulation.
            simulationMenu.createToggleButton('Lock simulation', 'Prevents accidental changes from resetting the simulation. Does not prevent the changes but they won\'t be included in the simulation.', this.config.lockSimulation, (enabled) => {
                this.config.lockSimulation = enabled;
                simulationMenu.open();
            });
            // Start simulation at current grid circuit.
            const startButton = simulationMenu.createActionButton(`Start at "${this.grid.circuit.label}"`, 'Start a simulation rooted at the current circuit.', () => {
                simulationMenu.close();
                Action.startSimulation(this);
            });
            const sim = this.simulations.current;
            startButton.node.classList.toggle('toolbar-menu-button-disabled', sim && this.grid.circuit.uid === sim.uid);
            // Stop current simulation.
            const stopButton = simulationMenu.createActionButton(sim ? `Stop "${sim.label}"` : 'Stop simulation', 'Stop the currently running simulation.', () => {
                simulationMenu.close();
                Action.stopSimulation(this);
            });
            stopButton.node.classList.toggle('toolbar-menu-button-disabled', !sim);
            // Restart current simulation from its initial state.
            const restartButton = simulationMenu.createActionButton(sim ? `Restart "${sim.label}"` : 'Restart simulation', 'Restart the currently running simulation from its initial state.', () => {
                simulationMenu.close();
                const sim = this.simulations.current;
                if (sim) sim.reset();
            });
            restartButton.node.classList.toggle('toolbar-menu-button-disabled', !sim);
            // Configure simulation speed.
            simulationMenu.createActionButton(`Set ticks/s limit (${Number.formatSI(this.config.targetTPS)})...`, 'Configure simulation speed.', async () => {
                simulationMenu.close();
                await Action.setSimulationSpeed(this);
            });
            // Switch simulation. Generate menu items for each running simulation.
            if (this.simulations.list().length > 0) {
                simulationMenu.createSeparator();
            }
            for (const [ uid, label ] of this.simulations.list()) {
                const isCurrent = uid === this.simulations.current?.uid;
                const button = simulationMenu.createActionButton(label, isCurrent ? 'This is the current simulation' : 'Switch to/resume simulation "' + label + '".', () => {
                    simulationMenu.close();
                    Action.selectSimulation(this, uid);
                });
                button.node.classList.toggle('toolbar-menu-button-disabled', isCurrent);
            }
        });

        // Debugger menu
        this.#debuggerMenu = this.toolbar.createMenuButton('Debugger', 'Debugging tools.', (debuggerMenu) => {
            debuggerMenu.clear();
            // Recompile simulation to flag conflicting networks (and show them in UI).
            debuggerMenu.createToggleButton('Show net conflicts', 'Networks with conflicting gate outputs will be highlighted. Increases simulation complexity.', this.config.checkNetConflicts, (enabled) => {
                this.config.checkNetConflicts = enabled;
                if (!enabled) this.config.breakOnConflict = false;
                this.simulations.markDirty(null);
                if (enabled) {
                    this.simulations.select(this.circuits.current, this.config.autoCompile);
                    this.history.record(); // select() may have started a simulation
                }
                this.simulations.current?.updateMarks();
                debuggerMenu.open();
            });
            // Pause simulation when a net conflict is detected.
            debuggerMenu.createToggleButton('Break on conflict', 'Pause simulation when a net conflict is detected. Enables "Show net conflicts".', this.config.breakOnConflict, (enabled) => {
                this.config.breakOnConflict = enabled;
                if (enabled) this.config.checkNetConflicts = true;
                this.simulations.markDirty(null);
                this.simulations.select(this.circuits.current, this.config.autoCompile);
                this.history.record(); // select() may have started a simulation
                debuggerMenu.open();
            });
            // Pause simulation when any break condition is met.
            debuggerMenu.createToggleButton('Break on condition', 'Pause simulation when a user-defined probe expression becomes true.', this.config.breakOnCondition, (enabled) => {
                this.config.breakOnCondition = enabled;
                this.simulations.markDirty(null);
                debuggerMenu.open();
            });
            debuggerMenu.createSeparator();
            // Toggle single-step mode. When enabled, T advances by one tick.
            const stepToggle = debuggerMenu.createToggleButton('Single step', 'Pause simulation and step one tick/clock flip at a time using hotkeys <i>T</i>/<i>U</i>.', this.config.singleStep, (enabled) => {
                if (enabled) {
                    this.#singleStep(0);
                } else {
                    this.config.singleStep = false;
                    this.simulations.current?.updateMarks();
                }
                debuggerMenu.open();
            });
            stepToggle.node.classList.toggle('toolbar-menu-button-disabled', !this.simulations.current && !this.config.singleStep);
            // Advance by one tick. Only usable while single-step mode is active.
            const stepButton = debuggerMenu.createActionButton('Step once', 'Advance simulation by one tick. Hotkey: <i>T</i>.', () => {
                this.#singleStep();
            });
            stepButton.node.classList.toggle('toolbar-menu-button-disabled', !this.config.singleStep);
            // Advance to the next clock output flip. Only meaningful when the simulation has clocks.
            const hasClock = (this.simulations.current?.engine.clocks.length ?? 0) > 0;
            const stepFlipButton = debuggerMenu.createActionButton('Step to clock flip', 'Advance simulation to the next output flip of any clock. Hotkey: <i>U</i>.', () => {
                this.#stepToClockFlip();
            });
            stepFlipButton.node.classList.toggle('toolbar-menu-button-disabled', !hasClock);
            debuggerMenu.createToggleButton('Ignore breakpoints', 'Ignore "Break on conflict" and "Break on condition" while stepping to the next clock flip.', this.config.ignoreBreakpoints, (enabled) => {
                this.config.ignoreBreakpoints = enabled;
                debuggerMenu.open();
            });
            // Break-on-condition expressions.
            debuggerMenu.createSeparator();
            debuggerMenu.createActionButton('Add condition...', 'Break simulation on a custom probe expression.', async () => {
                debuggerMenu.close();
                await Action.addBreakCondition(this);
            });
            // Condition list category; only shown while at least one condition is defined.
            if (this.config.breakConditions.length > 0) {
                const conditionsCategory = debuggerMenu.createMenuCategory('Conditions', 'Defined break conditions. <i>Click</i> an entry to edit it, <i>✕</i> to delete it.', (conditionsMenu) => {
                    conditionsMenu.clear();
                    for (let i = 0; i < this.config.breakConditions.length; i++) {
                        const expr = this.config.breakConditions[i];
                        const safeExpr = escapeHTML(expr); // button labels and hover messages are set via innerHTML
                        // The absolutely positioned side button must precede its row entry (its static position is below the preceding in-flow entry).
                        const deleteButton = conditionsMenu.createActionButton('✕', `Delete break condition: <b>${safeExpr}</b>`, () => {
                            this.config.breakConditions.splice(i, 1);
                            this.simulations.markDirty(null);
                            debuggerMenu.open(); // rebuild the open menu; drops the category when the list became empty
                        });
                        deleteButton.node.classList.add('toolbar-condition-delete');
                        const editButton = conditionsMenu.createActionButton(safeExpr, 'Click to edit. Clear expression and confirm to delete.', async () => {
                            debuggerMenu.close();
                            await Action.editBreakCondition(this, i, expr);
                        });
                        editButton.node.classList.add('toolbar-condition-edit');
                    }
                });
                conditionsCategory.subToolbar.node.classList.add('toolbar-condition-rows'); // CSS anchor + row layout for the condition entries
            }
            // Simulation snapshots.
            debuggerMenu.createSeparator();
            const snapshotButton = debuggerMenu.createActionButton('Create snapshot...', 'Capture the current simulation state as a restorable snapshot. Snapshots are kept until the circuit is closed.', async () => {
                debuggerMenu.close();
                await Action.createSnapshot(this);
            });
            snapshotButton.node.classList.toggle('toolbar-menu-button-disabled', !this.simulations.current);
            // Snapshot list category; only shown while at least one snapshot exists.
            const simulations = this.simulations.all;
            if (simulations.some((sim) => sim.snapshots.length > 0)) {
                const snapshotsCategory = debuggerMenu.createMenuCategory('Snapshots', 'Saved simulation states. <i>Click</i> an entry to restore it, <i>✕</i> to delete it.', (snapshotsMenu) => {
                    snapshotsMenu.clear();
                    for (const sim of simulations) {
                        for (const snapshot of sim.snapshots) {
                            const safeLabel = `${escapeHTML(sim.label)}: ${escapeHTML(snapshot.name)}`; // button labels and hover messages are set via innerHTML
                            // The absolutely positioned side button must precede its row entry (its static position is below the preceding in-flow entry).
                            const deleteButton = snapshotsMenu.createActionButton('✕', `Delete snapshot: <b>${safeLabel}</b>`, () => {
                                sim.deleteSnapshot(snapshot);
                                debuggerMenu.open(); // rebuild the open menu; drops the category when the list became empty
                            });
                            deleteButton.node.classList.add('toolbar-snapshot-delete');
                            const restoreButton = snapshotsMenu.createActionButton(safeLabel, `Restore simulation state: ${safeLabel}`, () => {
                                debuggerMenu.close();
                                this.#restoreSnapshot(sim, snapshot);
                            });
                            restoreButton.node.classList.add('toolbar-snapshot-entry');
                        }
                    }
                });
                snapshotsCategory.subToolbar.node.classList.add('toolbar-snapshot-rows'); // CSS anchor + row layout for the snapshot entries
            }
        });

        // Add dropzone for custom toolbar elements
        this.toolbar.createDropZone();
        this.toolbar.createTrashZone();
    }

    // Enables single-step mode (if not already) and advances the simulation by the given number of ticks.
    // `reason` is the break code (1 conflict / 2 condition) of a preceding step, the break code of this step is used when it is 0.
    // Break notices are also shown while already single stepping, since a break ends the step early.
    #singleStep(ticks = 1, reason = 0) {
        if (!this.simulations.current) {
            this.simulations.select(this.circuits.current, true);
        }
        const sim = this.simulations.current;
        if (!sim) return;
        const alreadySingleStep = this.config.singleStep;
        this.config.singleStep = true;
        const broke = sim.tick(ticks);
        const breakCode = broke !== 0 ? broke : reason;
        const notice = breakCode === 1 ? 'Breaking on conflict' : (breakCode === 2 ? 'Breaking on condition' : (alreadySingleStep ? null : 'Simulation single-step enabled'));
        if (notice !== null) {
            this.showNotice(notice);
            // update already open debugger menu
            if (this.#debuggerMenu.state()) {
                this.#debuggerMenu.open();
            }
        }
        sim.updateMarks();
    }

    // Enables single-step mode (if not already) and advances the simulation to the next output flip of any clock.
    #stepToClockFlip() {
        if (!this.simulations.current) {
            this.simulations.select(this.circuits.current, true);
        }
        const sim = this.simulations.current;
        if (!sim) return;
        const { ticks, flipped, broke } = sim.stepToClockFlip(1000000, this.config.ignoreBreakpoints);
        if (broke !== 0) {
            // Break mid-step: entering single-step mode and reporting the break reason is #singleStep's job.
            this.#singleStep(0, broke);
            return;
        }
        const alreadySingleStep = this.config.singleStep;
        this.config.singleStep = true;
        this.showNotice(flipped
            ? `Stepped ${Number.formatSI(ticks)} ticks to clock flip.`
            : `No clock flip within ${Number.formatSI(ticks)} ticks.${alreadySingleStep ? '' : ' Simulation single-step enabled.'}`);
        sim.updateMarks();
        // update already open debugger menu
        if (this.#debuggerMenu.state()) {
            this.#debuggerMenu.open();
        }
    }

    // Restores a simulation snapshot WITHOUT changing the displayed circuit/simulation selection:
    // applies any pending recompile of the owning simulation, then writes the captured state back into the engine.
    #restoreSnapshot(sim, snapshot) {
        assert.class(Simulations.Simulation, sim);
        assert.object(snapshot);
        if (!this.circuits.byUID(sim.uid)) return; // owning circuit is gone (snapshots die with the simulation anyway)
        // reattach=true keeps an attached simulation (incl. a sub-circuit instance) attached; a simulation that
        // is not currently shown stays detached, its restored state appears once the user selects it.
        sim.checkDirty(true);
        // no history.record() here: unlike the old select-then-restore flow the navigation state (circuit/simulation/instance) does not change
        if (!sim.engine.canRestoreStateSnapshot(snapshot.state)) {
            this.showNotice(`Cannot restore snapshot "${sim.label}: ${snapshot.name}": the simulation structure changed.`);
            return; // keep the snapshot, an Undo can make it restorable again
        }
        sim.restoreSnapshot(snapshot);
        this.showNotice(`Restored snapshot "${sim.label}: ${snapshot.name}".`);
    }

    // Updates the undo/redo button labels and enabled state.
    refreshUndoButtons() {
        if (!this.#undoButton || !this.#redoButton) return;
        const perStack = this.grid.circuit?.undoStack;
        const globalStack = this.circuits.globalUndoStack;
        const useGlobal = globalStack.undoTimestamp > (perStack?.undoTimestamp ?? -Infinity) && globalStack.canUndo;
        const undoLabel = useGlobal ? globalStack.undoLabel : (perStack?.undoLabel ?? null);
        const redoLabel = perStack?.redoLabel ?? null;
        this.#undoButton.node.textContent = undoLabel ? `Undo: ${undoLabel}` : 'Undo';
        this.#redoButton.node.textContent = redoLabel ? `Redo: ${redoLabel}` : 'Redo';
        this.#undoButton.node.classList.toggle('toolbar-menu-button-disabled', !undoLabel);
        this.#redoButton.node.classList.toggle('toolbar-menu-button-disabled', !redoLabel);
    }


    // Define hotkey actions.
    #initHotkeys() {
        this.registerHotkey('e', 'down', () => this.toolbar.hoveredPin !== null, async () => {
            await this.toolbar.editPin(this.toolbar.hoveredPin, this.toolbar.hoveredPinButton);
        });
        this.registerHotkey('ctrl+s', 'down', null, async () => {
            await Action.saveFile(this);
        });
        this.registerHotkey('t', 'down', null, () => {
            this.#singleStep();
        });
        // 'ctrl+t' is browser-reserved (new tab), so the step-to-flip hotkey uses an unreserved combination.
        this.registerHotkey('u', 'down', null, () => {
            this.#stepToClockFlip();
        });
        this.registerHotkey('ctrl+z', 'down', null, () => {
            Action.undo(this);
        });
        this.registerHotkey('ctrl+y', 'down', null, () => {
            Action.redo(this);
        });
    }

    // Initialize render loop and other periodic events.
    async #initRenderLoop() {
        // start simulation/render loop
        this.#renderLoop.refresh = await measureRefreshRate();
        requestAnimationFrame(() => this.#render());
    }

    // Display a brief overlay notice message.
    showNotice(message, duration = 2) {
        assert.string(message);
        assert.number(duration, false, 0);
        const el = document.getElementById('notice');
        el.textContent = message;
        el.classList.remove('hiding');
        el.classList.add('visible');
        clearTimeout(this.#noticeTimer);
        this.#noticeTimer = setTimeout(() => {
            el.classList.remove('visible');
            el.classList.add('hiding');
            // wait for fade-out transition before hiding
            setTimeout(() => { el.classList.remove('hiding'); el.style.display = ''; }, 550);
        }, duration * 1000);
    }

    // Show warning when not focussed to avoid confusion. In this state mouse wheel events still register but hotkeys don't.
    #initFocusMonitor() {
        let hadFocus = null;
        let focusTimer = null;
        setInterval(() => {
            let hasFocus = document.hasFocus();
            if (hasFocus !== hadFocus) {
                // remove display: none first
                document.body.classList.add('focus-changing');
                // then change focus class
                setTimeout(hasFocus ? () => document.body.classList.remove('no-focus') : () => document.body.classList.add('no-focus'), 1);
                hadFocus = hasFocus;
                // later add general display none again, but overriden by focus state
                clearTimeout(focusTimer);
                focusTimer = setTimeout(() => document.body.classList.remove('focus-changing'), 750);
            }
        }, 100);
    }
}
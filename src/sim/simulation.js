"use strict";

/*
 * Digital logic circuit simulator
 *
 * PORT: Ports are inputs or outputs of components (e.g. gates, constants, built-ins). They are the connection points between components and nets. All ports have unique names (a concatenation of a given name and the component suffix).
 * NET: Nets connect component ports. Ports can either output to a net or read input from it. The state of a net can be "0", "1" or "not set" (when there are no active output to the net).
 * GATE: Gates are circuit components with ports and define a logic function for each of their output ports, e.g. for an AND gate: `q = a & b`. Each simulation tick a gate first reads its inputs from the nets they are attached to, computes the
 * result and writes it to its output ports. Only then do the nets update from the output ports, so a gate's new output is only visible on its net on the next tick. This is done to simulate a one tick gate delay. Gate functions are defined in GATE_MAP. Gate output ports are binary with the only possible states being "0" and "1".
 * BUILTIN: Builtins are basic digital components that - like gates - have ports that connect to nets. Their functions are defined in BUILTIN_MAP. Builtin output ports support Tri-state logic, their outputs can be "0", "1" or "high impedance" ("not set").
 * Like gates they read their inputs from the nets before the nets update from the outputs, so they also have a one tick delay. Edge-triggered builtins detect edges by comparing the (fresh) input against a backup of the previous tick's input state.
 *
 * APPROACH: We store the states of all nets and ports in one single typed array where each bit of each element stores the state of a port or a net. We keep track of the bit/element locations in `#ports` and `#nets`. The `elementIndex2` property contains the `#mem` element
 * index of a net/port and `bitIndex` the bit-index within the element. For tri-state logic we use an additional `#mem` array element to store whether the port/net is high-impedance(0) or driven(1) and keep track of the location in `elementIndex3` (bit-index is the same).
 * For net conflict detection we use another `#mem` array element to store whether a conflict occurred and keep track of the location in `elementIndexC` (bit-index is the same).
 * In the BUILTIN_MAP the logic expression for this state is defined in the 'signals' field. When a port needs to detect edges we add another `#mem` element that contains the previous state so that edges can be detected and keep track of the in `elementIndexP` property.
 * To optimize simulation performance, all gates/builtins of the same type (e.g. 'and', 'or') are grouped/batched so that a single evaluation of a gate/builtin expression on a typed array element can compute up to N components at once (e.g. 32 for a Uint32Array).
 * However, since we need to copy the current net states to the component inputs each tick, we also group nets by their attached component inputs so that we can ideally also copy up to N nets to the attached inputs at once.  Of course this will not always
 * be possible (e.g. a net can be attached to multiple gate inputs) so we generate an optimized layout that tries align as many net bits with their connected input ports as possible.
 */

// Handles compiling and running the actual simulation.
class Simulation {

    // Supported gates.
    static GATE_MAP = {
        buffer  : { negate: false, joinOp: null },
        not     : { negate: true,  joinOp: null },
        and     : { negate: false, joinOp: '&' },
        nand    : { negate: true,  joinOp: '&' },
        or      : { negate: false, joinOp: '|' },
        nor     : { negate: true,  joinOp: '|' },
        xor     : { negate: false, joinOp: '^' },
        xnor    : { negate: true,  joinOp: '^' },
    };

    static GATE_INPUTS = Array.from(construct(null, 16, (i) => String.fromCharCode(97 + i)));
    static GATE_OUTPUT = 'q';

    // Basic builtin components.
    static BUILTIN_MAP = {
        dlatch      : { outputs: { q: '(load & data) | (~load & q)' }, inputs: [ 'load', 'data' ] },
        adlatch     : { outputs: { q: '~reset & (set | ((load & data) | (~load & q)))' }, inputs: [ 'load', 'data', 'reset', 'set' ]  },
        dflipflop   : { outputs: { q: '(+clock & data) | (~+clock & q)' }, inputs: [ 'clock', 'data' ] },
        adflipflop  : { outputs: { q: '~reset & (set | ((+clock & data) | (~+clock & q)))' }, inputs: [ 'clock', 'data', 'reset', 'set' ] },
        jkflipflop  : { outputs: { q: '(+clock & ((j & ~q) | (~k & q))) | (~+clock & q)' }, inputs: [ 'clock', 'k', 'j' ] },
        ajkflipflop : { outputs: { q: '~reset & (set | ((+clock & ((j & ~q) | (~k & q))) | (~+clock & q)))' }, inputs: [ 'clock', 'k', 'j', 'reset', 'set' ] },
        tflipflop   : { outputs: { q: '(+clock & ((t & ~q) | (~t & q))) | (~+clock & q)' }, inputs: [ 'clock', 't' ] },
        atflipflop  : { outputs: { q: '~reset & (set | ((+clock & ((t & ~q) | (~t & q))) | (~+clock & q)))' }, inputs: [ 'clock', 't', 'reset', 'set' ] },
        srlatch     : { outputs: { q: 's | (~r & q)', nq: '!q' }, inputs: [ 'r', 's' ] },
        srflipflop  : { outputs: { q: '(+clock & (s | (~r & q))) | (~+clock & q)' }, inputs: [ 'clock', 'r', 's' ] },
        asrflipflop : { outputs: { q: '~reset & (set | ((+clock & (s | (~r & q))) | (~+clock & q)))' }, inputs: [ 'clock', 'r', 's', 'reset', 'set' ] },
        switch      : { outputs: { output: 'input' }, signals: { output: 'close & ?input' }, inputs: [ 'close', 'input' ] },
        buffer3     : { outputs: { q: 'data' }, signals: { q: 'enable' }, inputs: [ 'enable', 'data' ] },
        not3        : { outputs: { q: '~data' }, signals: { q: 'enable' }, inputs: [ 'enable', 'data' ] },
        adder       : { outputs: { cOut: '((a ^ b) & cIn) | (a & b)', q: '(a ^ b) ^ cIn' }, inputs: [ 'a', 'b', 'cIn' ]  },
        mux         : { outputs: { q: '(~select & a) | (select & b)' }, inputs: [ 'select', 'a', 'b' ] },
        mux3        : { outputs: { q: '(~select & a) | (select & b)' }, signals: { q: 'enable' }, inputs: [ 'select', 'enable', 'a', 'b' ] },
        demux       : { outputs: { qa: '(~select & data)', qb: '(select & data)' }, inputs: [ 'select', 'data' ] },
        demux3      : { outputs: { qa: '(~select & data)', qb: '(select & data)' }, signals: { qa: 'enable & ~select', qb: 'enable & select' }, inputs: [ 'select', 'enable', 'data' ] },
    };

    // Userdefined custom builtins.
    #customBuiltinMap = {};

    // Whether to emit net conflict detection code during compilation.
    #checkNetConflicts = true;

    // Whether to break the tick loop early when a conflict is detected.
    #breakOnConflict = false;

    // User-defined probe expressions that break the tick loop when truthy.
    #breakConditions = [];

    // Gate operation templates, populated lazily during gate declaration.
    #functors = {};

    // Declared constants.
    #consts = [];

    // Declared memory components (ROM/RAM).
    #memories = [];

    // Declared nets.
    #nets = { all: [], byPort: {} };

    // Declared ports (in various groupings to simplify lookup).
    #ports = { all: [], batchTypes: {}, byBatchComponent: {}, byName: {} };

    // Declared probes (in various groupings to simplify lookup).
    #probes = { byInput: {}, byName: {} };

    // Declared clocks.
    #clocks = [];

    // Snapshot of clock output bits used to detect output flips (null = no tick stepped since the last snapshot).
    #clockFlipBits = null;

    // Computed simulation memory layout, operations, etc...
    #layout = { netToInputBitmap: null, netToInputSignalBitmap: null, outputToNetBitmap: null, operations: null, pullMasks: null };

    // Compiled tick function.
    #compiledTicks;

    // Single step debug functionality, if supported by the backend.
    #compiledStep = { generator: null, iterator: null };

    // Backend reference.
    #backend;

    // Construct a new instance. Enable debug to generate commented code.
    constructor(config) {
        assert.object(config, true);
        const cfg = Object.assign({}, { debug: false, backend: 'js', checkNetConflicts: true, breakOnConflict: false, breakConditions: [] }, config ?? {});
        assert.bool(cfg.debug);
        assert.enum([ 'js', 'wasm' ], cfg.backend);
        assert.bool(cfg.checkNetConflicts);
        assert.bool(cfg.breakOnConflict);
        assert.array(cfg.breakConditions, false, (i) => assert.string(i));
        this.#checkNetConflicts = cfg.checkNetConflicts;
        this.#breakOnConflict = cfg.breakOnConflict;
        this.#breakConditions = cfg.breakConditions;
        this.#backend = cfg.backend === 'wasm' ? new BackendWasm(cfg.debug) : new BackendJavascript(cfg.debug);
    }

    // Declares a net (which inputs/outputs are connected) and returns the net id. Attached IO-names must include their suffixes.
    declareNet(attachedIONames) {
        assert.array(attachedIONames, false, (i) => assert.string(i));
        const ports = attachedIONames.filter((p) => this.#ports.byName[p] !== undefined);
        const probes = attachedIONames.filter((p) => this.#probes.byInput[p] !== undefined);
        assert(ports.length > 0 || probes.length > 0);
        if (ports.length === 0) return null;
        const net = { id: this.#nets.all.length, elementIndex2: null, elementIndex3: null, elementIndexC: null, bitIndex: null, copiesTo: null, ports };
        this.#nets.all.push(net);
        for (const port of ports) {
            assert(this.#nets.byPort[port] === undefined, () => `Port ${port} already contained in net ${JSON.stringify({ id: this.#nets.byPort[port].id, ports: this.#nets.byPort[port].ports })}`);
            this.#nets.byPort[port] = net;
        }
        for (const probe of probes) {
            const channel = parseInt(probe.slice(probe.lastIndexOf('_') + 1), 10);
            this.#probes.byInput[probe].netIds[channel] = net.id;
        }
        return net.id;
    }

    // Declares a gate with the given inputs/output. For convenience, suffix is appended to all IO-names and must be unique.
    declareGate(type, numInputs, suffix) {
        assert.string(type);
        assert.string(suffix);
        assert.integer(numInputs, false, 1, 16);
        const rules = Simulation.GATE_MAP[type];
        const batchType = `${type}[${numInputs}]`;
        for (const input of Simulation.GATE_INPUTS.slice(0, numInputs)) {
            this.#declarePort(input, suffix, 'i', false, false, batchType);
        }
        this.#declarePort(Simulation.GATE_OUTPUT, suffix, 'o', false, false, batchType);
        if (!this.#functors[batchType]) {
            const inner = Simulation.GATE_INPUTS.slice(0, numInputs).join(' ' + rules.joinOp + ' ');
            const outputs = {
                q: rules.negate ? '(~(' + inner + '))' : inner,
            };
            this.#functors[batchType] = { outputs, signals: null };
        }
    }

    // Creates a new builtin type.
    defineBuiltin(type, inputs, outputs, signals) {
        assert.string(type);
        assert.array(inputs, false, (i) => assert.string(i));
        assert.object(outputs);
        assert.object(signals);
        assert(!this.hasBuiltin(type), 'Builtin already defined');
        this.#customBuiltinMap[type] = { inputs, outputs, signals };
    }

    // Returns whether the given builtin (provided or userdefined) exists.
    hasBuiltin(type) {
        assert.string(type);
        return !!Simulation.BUILTIN_MAP[type] || !!this.#customBuiltinMap[type];
    }

    // Declares a basic builtin gate-like function. Suffix is appended to the builtin's pre-defined IO-names.
    declareBuiltin(type, suffix) {
        assert.string(type);
        assert.string(suffix);
        const rules = Simulation.BUILTIN_MAP[type] ?? this.#customBuiltinMap[type] ?? error('Undefined builtin');
        for (const input of rules.inputs) {
            const detectEdges = values(rules.outputs).map((eq) => eq.includes(`+${input}`) || eq.includes(`-${input}`)).some((t) => t);
            const readSignal = values(rules.signals ?? {}).some((eq) => eq.includes(`?${input}`));
            this.#declarePort(input, suffix, 'i', readSignal, detectEdges, type);
        }
        for (const output of keys(rules.outputs)) {
            const isTristate = !!rules.signals?.[output];
            this.#declarePort(output, suffix, 'o', isTristate, false, type);
        }
        if (!this.#functors[type]) {
            const outputs = { };
            const signals = { };
            for (const [ name, eq ] of pairs(rules.outputs)) {
                outputs[name] = eq;
                signals[name] = rules.signals?.[name] ?? '';
            }
            this.#functors[type] = { outputs, signals };
        }
    }

    // Declares a clock with the given frequency (in Hz) at the given simulation ticks per second. A frequency of 0 means
    // that `tps` is used as the number of simulation ticks between two output flips. Suffix is appended to the clock's `enable` input and `c` output.
    declareClock(frequency, tps, suffix) {
        assert.number(frequency);
        assert.integer(tps);
        assert.string(suffix);
        const clock = { id: this.#clocks.length, frequency, tps, enablePortName: 'enable' + suffix, outputPortName: 'c' + suffix, counterIndex: null, limitIndex: null };
        this.#clocks.push(clock);
        this.#declarePort('enable', suffix, 'i', false, false, 'clock');
        this.#declarePort('c', suffix, 'o', false, false, 'clock');
        return clock.id;
    }

    // Sets/changes the frequency of a defined clock. If frequency is 0 then tps will instead
    // be interpreted as the number of ticks it takes for the clock to flip output state.
    setClockFrequency(id, frequency = null, tps = null) {
        assert.integer(id);
        assert.number(frequency, true, 0);
        assert.integer(tps, true, 1);
        const clock = this.#clocks[id];
        if (frequency !== null) clock.frequency = frequency;
        if (tps !== null) clock.tps = tps;
        if (clock.limitIndex !== null) {
            const ticks = this.#clockFlipTicks(clock);
            this.#backend.setClockParam(clock.limitIndex, ticks);
            // restart the counter so the new interval applies immediately
            this.#backend.setClockParam(clock.counterIndex, ticks - 1);
        }
    }

    // Number of ticks between two output flips of a clock. A frequency of 0 means the clock's tps value is used as the tick interval.
    #clockFlipTicks(clock) {
        return clock.frequency === 0 ? clock.tps : Math.floor(clock.tps / clock.frequency / 2);
    }

    // Updates all frequency based clocks in the circuit for the given TPS. Clocks with a frequency of 0 are tick based and are not affected.
    updateClocks(tps) {
        assert.integer(tps);
        for (let index = 0; index < this.#clocks.length; ++index) {
            if (this.#clocks[index].frequency !== 0) {
                this.setClockFrequency(index, null, tps);
            }
        }
    }

    // Declares a constant and returns the constant id. Constants can be updated using setConst without recompiling the simulation.
    declareConst(initialValue, suffix, name = null) {
        assert.integer(initialValue, true);
        assert.string(suffix);
        assert.string(name, true);
        if (name !== null) {
            assert(this.#consts.find((c) => c.name === name) === undefined, `Constant name "${name}" already defined`);
        }
        const constant = { id: this.#consts.length, initialValue, output: 'q' + suffix, name }
        this.#consts.push(constant);
        this.#declarePort('q', suffix, 'o', true, false, 'const');
        return constant.id;
    }

    // Gets the id of a named constant.
    getConstId(name) {
        assert.string(name);
        return (this.#consts.find((c) => c.name === name) ?? error(`Constant name "${name}" is not defined`)).id;
    }

    // Declares a push/pull resistor. Suffix is appended to the resistory's `q` output.
    declarePullResistor(type, suffix) {
        assert.enum([ 'up', 'down' ], type);
        assert.string(suffix);
        const portId = this.#declarePort('q', suffix, 'o', false, false, 'pull');
        const port = this.#ports.all[portId];
        port.isPull = true; // TODO: instead use ioType u/d to represent pull up/down
        port.pullType = type;
    }

    // Declares a probe that can be attached to a net like a port (named 'input'). Name must be unique. This does not add
    // simulation complexity as it is essentially just another name for a net. Net-ids are set by declareNet()
    declareProbe(name, suffix) {
        assert.string(name);
        assert.string(suffix);
        let probe = this.#probes.byName[name];
        if (!probe) {
            probe = { name, suffix, netIds: [] };
            this.#probes.byName[name] = probe;
        }
        this.#probes.byInput['input' + suffix] = probe;
    }

    // Gets the integer value of a probe by its name. For multi-bit probes, netIds[0] is LSB.
    // Returns null if all bits are undriven, -1 if any bit has a conflict, otherwise an integer.
    getProbeValue(name) {
        assert.string(name);
        const probe = this.#probes.byName[name] ?? error(`Probe name "${name}" is not defined`);
        if (probe.netIds.length === 0) return null;
        let value = 0;
        let anyDriven = false;
        for (let i = 0; i < probe.netIds.length; i++) {
            const bit = this.getNetValue(probe.netIds[i]);
            if (bit === -1) return -1;
            if (bit !== null) {
                anyDriven = true;
                value |= (bit << i);
            }
        }
        return anyDriven ? value : null;
    }

    // Returns the net IDs for a declared probe by name, or null if not found.
    getProbeNetIds(name) {
        assert.string(name);
        return this.#probes.byName[name]?.netIds ?? null;
    }

    // Declares a RAM/ROM component. dataWidth must be a power of 2 and <= BITS_PER_ELEMENT.
    // initialState selects how a RAM region is filled at simulation start ('random' re-randomizes on every init).
    declareMemory(memType, addressWidth, dataWidth, initialData, suffix, writeBeforeRead = true, initialState = 'zero') {
        assert.enum([ 'rom', 'ram' ], memType);
        assert.integer(addressWidth, false, 1, 24);
        assert.integer(dataWidth, false, 1, this.#backend.constructor.BITS_PER_ELEMENT);
        assert((dataWidth & (dataWidth - 1)) === 0, `dataWidth must be a power of 2, got ${dataWidth}`);
        assert.class(Uint8Array, initialData);
        assert.string(suffix);
        assert.bool(writeBeforeRead);
        assert.enum([ 'zero', 'random' ], initialState);
        // unique batchType per memory instance to avoid batching
        const batchType = 'memory' + suffix;
        // address input ports
        const addressPortNames = [];
        for (let i = 0; i < addressWidth; i++) {
            this.#declarePort('a' + i, suffix, 'i', false, false, batchType);
            addressPortNames.push('a' + i + suffix);
        }
        // data output ports, output enable
        const dataOutPortNames = [];
        for (let i = 0; i < dataWidth; i++) {
            this.#declarePort('do' + i, suffix, 'o', true, false, batchType);
            dataOutPortNames.push('do' + i + suffix);
        }
        this.#declarePort('oe', suffix, 'i', false, false, batchType);
        const oePortName = 'oe' + suffix;
        // data input ports (RAM only)
        let dataInPortNames = null;
        let wePortName = null;
        if (memType === 'ram') {
            dataInPortNames = [];
            for (let i = 0; i < dataWidth; i++) {
                this.#declarePort('di' + i, suffix, 'i', false, false, batchType);
                dataInPortNames.push('di' + i + suffix);
            }
            this.#declarePort('we', suffix, 'i', false, false, batchType);
            wePortName = 'we' + suffix;
        }
        // register memory
        const id = this.#memories.length;
        const memory = {
            id, memType, addressWidth, dataWidth, initialData, suffix, writeBeforeRead, initialState,
            addressPortNames, dataOutPortNames, oePortName, dataInPortNames, wePortName,
            baseOffset: null, // assigned during memory layout
        };
        this.#memories.push(memory);
        return id;
    }

    // Returns a Uint8Array snapshot of all entries in a declared memory.
    getMemoryData(id) {
        assert.integer(id);
        return this.#memoryOp(id);
    }

    // Writes a Uint8Array into a declared memory.
    setMemoryData(id, data) {
        assert.integer(id);
        assert.class(Uint8Array, data);
        this.#memoryOp(id, data);
    }

    // Serialize simulation parameters.
    serialize() {
        return {
            functors: this.#functors,
            consts: this.#consts,
            nets: this.#nets.all.map((n) => ({ id: n.id, ports: n.ports })),
            ports: this.#ports.all.map((p) => ({ id: p.id, name: p.name, ioType: p.ioType, isTriState: p.isTriState, detectEdges: p.detectEdges, batchType: p.batchType, batchName: p.batchName, batchComponent: p.batchComponent })),
            clocks: this.#clocks.map((c) => ({ id: c.id, frequency: c.frequency, tps: c.tps, enablePortName: c.enablePortName, outputPortName: c.outputPortName })),
            memories: this.#memories.map((m) => Object.filter(m, (k, v) => k !== 'baseOffset')),
            probes: values(this.#probes.byName).map((p) => ({ name: p.name, suffix: p.suffix, netIds: p.netIds })).toArray(),
        }
    }

    // Unserialize simulation from parameters.
    unserialize(serialized) {
        this.#functors = serialized.functors;
        this.#consts = serialized.consts;
        this.#nets.all = serialized.nets.map((n) => ({ ...n, elementIndex2: null, elementIndex3: null, elementIndexC: null, bitIndex: null, copiesTo: null }));
        this.#nets.byPort = {};
        for (const net of this.#nets.all) {
            for (const port of net.ports) {
                this.#nets.byPort[port] = net;
            }
        }
        this.#ports.all = serialized.ports.map((p) => ({ ...p, bitIndex: null, elementIndex2: null, elementIndex3: null, elementIndexP: null }));
        this.#ports.batchTypes = {};
        this.#ports.byBatchComponent = {};
        this.#ports.byName = {};
        for (const port of this.#ports.all) {
            this.#ports.batchTypes[port.batchType] ??= {};
            this.#ports.batchTypes[port.batchType][port.batchComponent] = true; // TODO: refactor to set
            this.#ports.byBatchComponent[port.batchComponent] ??= {};
            this.#ports.byBatchComponent[port.batchComponent][port.batchName] = port;
            this.#ports.byName[port.name] = port;
        }
        this.#clocks = serialized.clocks.map((c) => ({ ...c, counterIndex: null, limitIndex: null }));
        this.#memories = (serialized.memories ?? []).map((m) => ({ ...m, baseOffset: null }));
        if (serialized.probes?.byName) {
            this.probes = serialized.probes; // TODO: legacy compat, remove
        } else {
            for (const probe of (serialized.probes ?? []).map((p) => ({ ...p, netIds: [] }))) {
                this.#probes.byName[probe.name] = probe;
                this.#probes.byInput['input' + probe.suffix] = probe;
            }
        }
    }

    // Compiles the circuit and initializes memory, making it ready for simulate().
    // Returns true if previous simulation state was retained, false if memory was reset.
    compile(previous = null) {
        assert.class(Simulation, previous, true);
        const requiredMemory = this.#generateMemoryLayout();
        this.#generateOperations();
        if (!this.#compileTicks(requiredMemory, previous)) {
            for (const [ index, constant ] of pairs(this.#consts)) {
                this.setConstValue(index, constant.initialValue);
            }
            for (const clock of this.#clocks) {
                const ticks = this.#clockFlipTicks(clock);
                this.#backend.setClockParam(clock.limitIndex, ticks);
                // the counter triggers a flip on unsigned underflow, so it starts one tick below the limit to flip every `ticks` ticks
                this.#backend.setClockParam(clock.counterIndex, ticks - 1);
            }
            this.#initMemoryData();
            return false;
        }
        return true;
    }

    // Returns the generated simulation tick function source code as a string. JS backend only.
    getCode() {
        return this.#backend.buildCode();
    }

    // Runs the simulation for the given number of ticks.
    // Returns 1 if a break-on-conflict fired mid-run, 2 if a break-on-condition fired, 0 otherwise.
    // Truthy ignoreBreaks skips all break checks (breakpoints are silently ignored for these ticks).
    simulate(ticks = 1, ignoreBreaks = false) {
        return this.#compiledTicks(ticks, ignoreBreaks ? 1 : 0);
    }

    // Steps the simulation to the next output flip of any clock, at most maxTicks ticks.
    // Returns { ticks, flipped, broke }: ticks = number of ticks stepped (a lower bound when a break fired),
    // flipped = a clock output toggled, broke = 1 (conflict) / 2 (condition) / 0 (no break).
    // Truthy ignoreBreaks ignores all breakpoints while stepping (broke is then always 0).
    stepToClockFlip(maxTicks = 1000000, ignoreBreaks = false) {
        assert.integer(maxTicks);
        if (this.#clocks.length === 0) return { ticks: 0, flipped: false, broke: 0 };
        this.#clockOutputChanged(); // establish the baseline clock output state before stepping
        const mem = this.#backend.mem;
        let stepped = 0;
        while (stepped < maxTicks) {
            // Jump to the earliest clock counter underflow, which is the tick where the next flip can happen.
            // All clocks are considered, so no candidate flip tick is ever skipped. The cap keeps a very fast
            // disabled clock from forcing 1-tick stepping while a slow clock is waiting for its flip.
            let jump = Math.min(maxTicks - stepped, 100000);
            for (const clock of this.#clocks) jump = Math.min(jump, mem[clock.counterIndex] + 1);
            jump = Math.max(1, jump);
            const broke = this.simulate(jump, ignoreBreaks);
            if (broke !== 0) return { ticks: stepped, flipped: false, broke };
            stepped += jump;
            if (this.#clockOutputChanged()) return { ticks: stepped, flipped: true, broke: 0 };
        }
        return { ticks: stepped, flipped: false, broke: 0 };
    }

    // Updates the clock output bit snapshot and returns whether any clock output changed since the last call.
    #clockOutputChanged() {
        const bits = this.#clocks.map((clock) => {
            const port = this.#ports.byName[clock.outputPortName];
            return this.#backend.getBit(port.elementIndex2, port.bitIndex);
        });
        const changed = this.#clockFlipBits !== null && bits.some((bit, index) => bit !== this.#clockFlipBits[index]);
        this.#clockFlipBits = bits;
        return changed;
    }

    // Steps through the compiled simulation line by line, optionally invoking the JS debugger each step.
    simulateStep(triggerDebugger) {
        if (!this.#compiledStep.iterator) {
            this.#compileStep();
        }
        const result = this.#compiledStep.iterator.next(triggerDebugger);
        if (result.done) {
            this.#compileStep();
            this.#compiledStep.iterator.next(); // skip first
        }
    }

    // Resets the simulation to its initial state, as after compile(); constant values set via setConstValue are kept.
    reset() {
        const clearBit = (elementIndex, bitIndex) => {
            if (elementIndex !== null) {
                this.#backend.clearBit(elementIndex, bitIndex);
            }
        };
        // reset net memory elements
        for (const net of this.#nets.all) {
            clearBit(net.elementIndex2, net.bitIndex);
            clearBit(net.elementIndex3, net.bitIndex);
            clearBit(net.elementIndexC, net.bitIndex);
        }
        // reset port memory elements
        for (const port of this.#ports.all) {
            if (port.batchType === 'const') continue;
            clearBit(port.elementIndex2, port.bitIndex);
            clearBit(port.elementIndex3, port.bitIndex);
            clearBit(port.elementIndexP, port.bitIndex);
        }
        // reset clock counters to their initial state (mirrors compile())
        for (const clock of this.#clocks) {
            const ticks = this.#clockFlipTicks(clock);
            this.#backend.setClockParam(clock.limitIndex, ticks);
            // the counter triggers a flip on unsigned underflow, so it starts one tick below the limit to flip every `ticks` ticks
            this.#backend.setClockParam(clock.counterIndex, ticks - 1);
        }
        // reset memory data to initial values
        this.#initMemoryData();
        this.#clockFlipBits = null;
        // discard any partially executed single step so stepping restarts from the tick's beginning
        this.#compiledStep = { generator: null, iterator: null };
    }

    // Captures the complete current simulation state (all net/port/const/clock/memory bits in mem) for later restore.
    createStateSnapshot() {
        return { key: this.#structuralKey(), mem: this.#backend.mem.slice() };
    }

    // Returns whether a snapshot created by createStateSnapshot() can be restored into this simulation.
    canRestoreStateSnapshot(snapshot) {
        assert.object(snapshot);
        return snapshot.key === this.#structuralKey();
    }

    // Restores a snapshot created by createStateSnapshot(). Layout must match (see canRestoreStateSnapshot).
    restoreStateSnapshot(snapshot) {
        assert.object(snapshot);
        assert(snapshot.key === this.#structuralKey(), 'Snapshot does not match the current simulation layout');
        assert(snapshot.mem.length === this.#backend.mem.length, 'Snapshot memory size mismatch');
        this.#backend.mem.set(snapshot.mem);
        this.#clockFlipBits = null;
        // discard any partially executed single step so stepping restarts from the tick's beginning (mirrors reset())
        this.#compiledStep = { generator: null, iterator: null };
    }

    // Sets the value of a defined constant by its id.
    setConstValue(id, value) {
        assert.integer(id);
        assert.integer(value, true);
        const constant = this.#consts[id] ?? error('Unknown constant');
        const port = this.#ports.byName[constant.output];
        if (port.elementIndex2 !== null) {
            if (value) {
                this.#backend.setBit(port.elementIndex2, port.bitIndex);
            } else {
                this.#backend.clearBit(port.elementIndex2, port.bitIndex);
            }
        }
        if (port.elementIndex3 !== null) {
            if (value !== null) {
                this.#backend.setBit(port.elementIndex3, port.bitIndex);
            } else {
                this.#backend.clearBit(port.elementIndex3, port.bitIndex);
            }
        }
    }

    // Gets the value of a defined constant by its id.
    getConstValue(id) {
        assert.integer(id);
        const constant = this.#consts[id] ?? error('Unknown constant');
        const port = this.#ports.byName[constant.output];
        if (port.elementIndex2 !== null) {
            return this.#backend.getBit(port.elementIndex2, port.bitIndex);
        }
        return null;
    }

    // Gets the value of a net in the simulation by its id. null indicates there is no signal, -1 a signal conflict, 0/1 normal state.
    getNetValue(id) {
        assert.integer(id);
        const net = this.#nets.all[id] ?? error('Unknown net');
        if (net.elementIndex2 !== null) {
            const isDriven = this.#backend.getBit(net.elementIndex3, net.bitIndex);
            if (isDriven) {
                const hasConflict = this.#backend.getBit(net.elementIndexC, net.bitIndex);
                if (hasConflict) {
                    return -1;
                }
                return this.#backend.getBit(net.elementIndex2, net.bitIndex);
            }
        }
        return null;
    }

    // Returns whether the net with the given id is currently in conflict state.
    getNetConflict(id) {
        assert.integer(id);
        const net = this.#nets.all[id] ?? error('Unknown net');
        if (net.elementIndexC === null) return false; // net conflicts not compiled/enabled
        return (this.#backend.mem[net.elementIndexC] & (1 << net.bitIndex)) !== 0;
    }

    // Returns a Map of conflicted engine net id => Set of engine port names of output ports driving that net.
    // Nets with conflicts but no non-pull drivers appear with an empty Set.
    resolveNetConflictDriversByNet() {
        const result = new Map();
        const mem = this.#backend.mem;
        for (const net of this.#nets.all) {
            if (net.elementIndexC === null) continue; // net conflicts not compiled/enabled
            if ((mem[net.elementIndexC] & (1 << net.bitIndex)) === 0) continue; // no conflict on this net
            const drivers = new Set();
            for (const portName of net.ports) {
                const port = this.#ports.byName[portName];
                if (!port || port.ioType !== 'o' || port.elementIndex2 === null) continue;
                if (port.isPull) continue; // pull resistors never cause conflicts (they only drive undriven nets)
                const driven = port.elementIndex3 === null || (mem[port.elementIndex3] & (1 << port.bitIndex)) !== 0;
                if (driven) drivers.add(portName);
            }
            result.set(net.id, drivers);
        }
        return result;
    }

    // Returns a Set of port names of output ports that drive a net currently in conflict state.
    resolveNetConflictDrivers() {
        const drivers = new Set();
        for (const names of this.resolveNetConflictDriversByNet().values()) {
            for (const name of names) drivers.add(name);
        }
        return drivers;
    }

    // Returns a Map of engine net id => Set of engine port names of output ports currently actively driving that net
    // (driven bit set, i.e. not high-impedance). Nets currently in conflict state are excluded (those use the
    // conflict-driver marks instead, which take precedence), as are pull ports (they only drive undriven nets)
    // and non-driving high-impedance outputs.
    resolveNetDriversByNet() {
        const result = new Map();
        const mem = this.#backend.mem;
        for (const net of this.#nets.all) {
            if (net.elementIndexC !== null && (mem[net.elementIndexC] & (1 << net.bitIndex)) !== 0) continue; // conflicted net
            const drivers = new Set();
            for (const portName of net.ports) {
                const port = this.#ports.byName[portName];
                if (!port || port.ioType !== 'o' || port.elementIndex2 === null) continue;
                if (port.isPull) continue;
                const driven = port.elementIndex3 === null || (mem[port.elementIndex3] & (1 << port.bitIndex)) !== 0;
                if (driven) drivers.add(portName);
            }
            if (drivers.size > 0) result.set(net.id, drivers);
        }
        return result;
    }

    // Returns a Set of port names of output ports that currently actively drive a non-conflicted net.
    resolveNetDrivers() {
        const drivers = new Set();
        for (const names of this.resolveNetDriversByNet().values()) {
            for (const name of names) drivers.add(name);
        }
        return drivers;
    }

    // Returns a list of defined nets.
    get nets() {
        return this.#nets.all;
    }

    // Returns a list of defined ports.
    get ports() {
        return this.#ports.all;
    }

    // Returns map of defined probes
    get probes() {
        return this.#probes.byName;
    }

    // Returns a list of defined constants.
    get consts() {
        return this.#consts;
    }

    // Returns map of defined probes
    get probes() {
        return this.#probes.byName;
    }

    // Returns a list of defined clocks.
    get clocks() {
        return this.#clocks;
    }

    // Returns a list of defined memories.
    get memories() {
        return this.#memories;
    }

    // Returns simulation layout.
    get layout() {
        return this.#layout;
    }

    // Returns simulation memory.
    get mem() {
        return this.#backend.mem;
    }

    // Used by declareGate/declareNet/declareConst/... to declare the ports of those components). Return the port id.
    #declarePort(batchName, batchComponent, ioType, isTriState, detectEdges, batchType) {
        const name = batchName + batchComponent;
        const port = { id: this.#ports.all.length, name, bitIndex: null, elementIndex2: null, elementIndex3: null, elementIndexP: null, ioType, isTriState, detectEdges, batchType, batchName, batchComponent };
        assert(this.#ports.byName[name] === undefined, `Port ${name} already defined`);
        this.#ports.all.push(port);
        // deduplicated list of component types
        this.#ports.batchTypes[batchType] ??= {};
        this.#ports.batchTypes[batchType][batchComponent] = true; // TODO: refactor to set
        // by batch component
        this.#ports.byBatchComponent[batchComponent] ??= {};
        this.#ports.byBatchComponent[batchComponent][batchName] = port;
        // by name
        this.#ports.byName[name] = port;
        return port.id;
    }

    // Assigns ports to elements/bits. All ports of the same component get assigned to the same bit index of separate elements.
    #assignPortLocations() {
        let globalElementIndex = 0;
        // go through batch types (e.g. "and[2]")
        for (const batchComponents of values(this.#ports.batchTypes)) {
            let elementIndex = {};
            let bitIndex = 0;
            // go through all ports attached to that type, e.g. port "a", "b" and "q" of all "and[2]" gates.
            for (const component of keys(batchComponents)) {
                // set all ports of the same component to the same bitIndex
                const ports = this.#ports.byBatchComponent[component];
                for (const port of values(ports)) {
                    elementIndex['2:' + port.batchName] ??= globalElementIndex++;
                    port.elementIndex2 = elementIndex['2:' + port.batchName];
                    if (port.isTriState) {
                        elementIndex['3:' + port.batchName] ??= globalElementIndex++;
                        port.elementIndex3 = elementIndex['3:' + port.batchName];
                    }
                    if (port.detectEdges) {
                        elementIndex['p:' + port.batchName] ??= globalElementIndex++;
                        port.elementIndexP = elementIndex['p:' + port.batchName];
                    }
                    port.bitIndex = bitIndex;
                }
                ++bitIndex;
                // reset bit/element index once max. bits per element is reached
                if (bitIndex === this.#backend.constructor.BITS_PER_ELEMENT) {
                    bitIndex = 0;
                    elementIndex = {};
                }
            }
        }
        return globalElementIndex;
    }

    // Assigns clocks to elements.
    #assignClockLocations(globalElementIndex) {
        for (const clock of this.#clocks) {
            clock.counterIndex = globalElementIndex++;
            clock.limitIndex = globalElementIndex++;
        }
        return globalElementIndex;
    }

    // Assigns memory data regions to elements. Each memory gets a contiguous block in mem.
    #assignMemoryLocations(globalElementIndex) {
        for (const memory of this.#memories) {
            const bpe = this.#backend.constructor.BITS_PER_ELEMENT;
            const valuesPerElement = bpe / memory.dataWidth;
            const totalEntries = 1 << memory.addressWidth;
            const elementsNeeded = Math.ceil(totalEntries / valuesPerElement);
            memory.baseOffset = globalElementIndex;
            globalElementIndex += elementsNeeded;
        }
        return globalElementIndex;
    }

    // Writes initial data into all declared memory regions. RAM regions configured as 'random' are filled with
    // random values; they are re-randomized on every init, so a restart starts a fresh random scenario.
    #initMemoryData() {
        for (const [ id, memory ] of pairs(this.#memories)) {
            if (memory.memType === 'ram' && memory.initialState === 'random') {
                this.#randomMemory(id);
            } else {
                this.#memoryOp(id, memory.initialData); // RAM configured as 'zero' passes an empty array -> all entries 0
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
        const elementsNeeded = Math.ceil(totalEntries / valuesPerElement);
        const dataMask = dataWidth === 32 ? 0xFFFFFFFF : (1 << dataWidth) - 1;
        const mem = this.#backend.mem;
        for (let i = 0; i < elementsNeeded; i++) {
            let elem = 0;
            const baseAddr = i * valuesPerElement;
            for (let j = 0; j < valuesPerElement && (baseAddr + j) < totalEntries; j++) {
                // Math.random() * (dataMask + 1) is always < dataMask + 1, so the mask never truncates a full-width value
                elem |= ((Math.random() * (dataMask + 1)) & dataMask) << (j * dataWidth);
            }
            mem[baseOffset + i] = elem >>> 0; // >>> 0 keeps the packed element unsigned for dataWidth 32
        }
    }

    // Get/set memory data. data=null reads and returns a packed Uint8Array (totalEntries*dataWidth bits, LSB-first).
    // data=Uint8Array writes from that same packed format.
    #memoryOp(id, data = null) {
        const memory = this.#memories[id] ?? error('Unknown memory id');
        const bpe = this.#backend.constructor.BITS_PER_ELEMENT;
        const { dataWidth, addressWidth, baseOffset } = memory;
        const valuesPerElement = bpe / dataWidth;
        const totalEntries = 1 << addressWidth;
        const elementsNeeded = Math.ceil(totalEntries / valuesPerElement);
        const dataMask = dataWidth === 32 ? 0xFFFFFFFF : (1 << dataWidth) - 1;
        const mem = this.#backend.mem;
        if (data === null) {
            // Return packed byte array: each address occupies dataWidth bits at bit-offset addr*dataWidth
            const out = new Uint8Array(Math.ceil(totalEntries * dataWidth / 8));
            for (let i = 0; i < elementsNeeded; i++) {
                const elem = mem[baseOffset + i];
                const baseAddr = i * valuesPerElement;
                for (let j = 0; j < valuesPerElement && (baseAddr + j) < totalEntries; j++) {
                    const addr = baseAddr + j;
                    const value = (elem >>> (j * dataWidth)) & dataMask;
                    if (dataWidth <= 8) {
                        const bitOffset = addr * dataWidth;
                        out[bitOffset >>> 3] |= (value << (bitOffset & 7));
                    } else {
                        const bytesPerAddr = dataWidth >>> 3;
                        const byteIdx = addr * bytesPerAddr;
                        for (let k = 0; k < bytesPerAddr; k++) out[byteIdx + k] = (value >>> (k * 8)) & 0xFF;
                    }
                }
            }
            return out;
        } else {
            // Write from packed byte array: extract dataWidth bits at bit-offset addr*dataWidth
            const srcLen = data.length;
            for (let i = 0; i < elementsNeeded; i++) {
                let elem = 0;
                const baseAddr = i * valuesPerElement;
                for (let j = 0; j < valuesPerElement && (baseAddr + j) < totalEntries; j++) {
                    const addr = baseAddr + j;
                    let value = 0;
                    if (dataWidth <= 8) {
                        const bitOffset = addr * dataWidth;
                        const byteIdx = bitOffset >>> 3;
                        if (byteIdx < srcLen) value = (data[byteIdx] >>> (bitOffset & 7)) & dataMask;
                    } else {
                        const bytesPerAddr = dataWidth >>> 3;
                        const byteIdx = addr * bytesPerAddr;
                        for (let k = 0; k < bytesPerAddr; k++) {
                            if (byteIdx + k < srcLen) value |= data[byteIdx + k] << (k * 8);
                        }
                        value &= dataMask;
                    }
                    elem |= (value << (j * dataWidth));
                }
                mem[baseOffset + i] = elem >>> 0;
            }
        }
    }

    // Assigns nets to elements/bits.
    #assignNetLocations(globalElementIndex) {
        const ports = this.#ports.all.toSorted((a, b) => compare(a.elementIndex2, b.elementIndex2) || compare(a.bitIndex, b.bitIndex));
        let elementIndex = { n2: -1, n3: -1, nc: -1 };
        let assigned;
        for (const ioType of ['i', 'o']) {
            do {
                assigned = false;
                let lastAssignedBitIndex = this.#backend.constructor.BITS_PER_ELEMENT;
                for (const port of values(ports)) {
                    assert.integer(port.bitIndex);
                    if (port.ioType !== ioType) continue;
                    // get net this port is attached to
                    const candidateNet = this.#nets.byPort[port.name];
                    if (!candidateNet) continue;
                    if (candidateNet.bitIndex !== null) continue;
                    // create new mem array element each time bit index resets
                    if (port.bitIndex <= lastAssignedBitIndex) {
                        elementIndex.n2 = globalElementIndex++;
                        elementIndex.n3 = globalElementIndex++;
                        elementIndex.nc = globalElementIndex++;
                        lastAssignedBitIndex = this.#backend.constructor.BITS_PER_ELEMENT;
                    }
                    // ensure each bit index within the current mem array element is only assigned once
                    if (port.bitIndex !== lastAssignedBitIndex) {
                        candidateNet.bitIndex = port.bitIndex;
                        candidateNet.elementIndex2 = elementIndex.n2;
                        candidateNet.elementIndex3 = elementIndex.n3;
                        candidateNet.elementIndexC = elementIndex.nc;
                        if (port.ioType === 'i') {
                            candidateNet.copiesTo = port.name;
                        }
                        lastAssignedBitIndex = port.bitIndex;
                        assigned = true;
                    }
                }
            } while (assigned);
        }
        const checkMissing = this.#nets.all.filter((n) => n.bitIndex === null);
        assert(checkMissing.length === 0, () => 'Missing assignments: ' + JSON.stringify(checkMissing));
        return globalElementIndex;
    }

    // Optimizes bitmaps to join possible bit operations.
    #optimizeBitmaps(bitmaps) {

        bitmaps.sort((a, b) => compare(a.destElementIndex2, b.destElementIndex2) || compare(a.srcElementIndex2, b.srcElementIndex2) || compare(a.srcBit, b.srcBit) || compare(a.destBit, b.destBit));
        const result = [];
        let i = 0;

        while (i < bitmaps.length) {
            const current = bitmaps[i];
            const { srcElementIndex2, destElementIndex2 } = current;

            // Collect all entries with the same srcElementIndex2
            const groupStart = i;
            while (i < bitmaps.length && bitmaps[i].srcElementIndex2 === srcElementIndex2 && bitmaps[i].destElementIndex2 === destElementIndex2) {
                i++;
            }
            let group = bitmaps.slice(groupStart, i);

            // First pass: identify duplicate patterns (same srcBit)
            const [duplicates, remaining1] = this.#groupDuplicates(group);
            result.push(...duplicates);

            // Second pass: for remaining entries, identify offset patterns
            const [offsets, remaining2] = this.#groupOffsets(remaining1);
            result.push(...offsets);

            // Add any unoptimized entries to result
            for (const bitmap of remaining2) {
                bitmap.mode = 'single';
            }
            result.push(...remaining2);
        }

        return result;
    }

    // Optimize bitmaps: Group bits that get duplicated into multiple destination bits.
    #groupDuplicates(group) {
        const duplicates = [];
        const skippedIndices = new Set();

        for (let i = 0; i < group.length; i++) {
            if (skippedIndices.has(i)) continue;

            const entry = group[i];
            const srcBit = entry.srcBit;

            // Find all entries with the same srcBit
            const destBits = [];
            const matchedIndices = [];
            for (let j = i; j < group.length; j++) {
                if (!skippedIndices.has(j) && group[j].srcBit === srcBit) {
                    destBits.push(group[j].destBit);
                    matchedIndices.push(j);
                }
            }

            if (destBits.length > 1) {
                duplicates.push({
                    mode: 'duplicate',
                    srcBit: srcBit,
                    destBit: destBits.sort((a, b) => a - b),
                    srcElementIndex2: entry.srcElementIndex2,
                    srcElementIndex3: entry.srcElementIndex3,
                    destElementIndex2: entry.destElementIndex2,
                    destElementIndex3: entry.destElementIndex3,
                    destElementIndexC: entry.destElementIndexC
                });
                matchedIndices.forEach(idx => skippedIndices.add(idx));
            }
        }

        // Return remaining entries (those not skipped)
        const remaining = group.filter((_, i) => !skippedIndices.has(i));
        return [duplicates, remaining];
    }

    // Optimize bitmaps: Group bits that get shifted by the same offset into the destination.
    #groupOffsets(group) {
        const offsets = [];
        const skippedIndices = new Set();

        for (let i = 0; i < group.length; i++) {
            if (skippedIndices.has(i)) continue;

            const entry = group[i];
            const offset = entry.destBit - entry.srcBit;

            // Find all entries with the same offset
            const srcBits = [entry.srcBit];
            const matchedIndices = [i];

            for (let j = i + 1; j < group.length; j++) {
                if (!skippedIndices.has(j)) {
                    const other = group[j];
                    if (other.destBit - other.srcBit === offset) {
                        srcBits.push(other.srcBit);
                        matchedIndices.push(j);
                    }
                }
            }

            if (srcBits.length > 1) {
                srcBits.sort((a, b) => a - b);
                offsets.push({
                    mode: 'offset',
                    srcBit: srcBits,
                    destBit: offset,
                    srcElementIndex2: entry.srcElementIndex2,
                    srcElementIndex3: entry.srcElementIndex3,
                    destElementIndex2: entry.destElementIndex2,
                    destElementIndex3: entry.destElementIndex3,
                    destElementIndexC: entry.destElementIndexC
                });
                matchedIndices.forEach(idx => skippedIndices.add(idx));
            }
        }

        // Return remaining entries (those not skipped)
        const remaining = group.filter((_, i) => !skippedIndices.has(i));
        return [offsets, remaining];
    }

    // Generate masks for pull resistors.
    #generatePullResistorMasks() {
        const masks = {};
        for (const port of this.#ports.all) {
            if (!port.isPull) continue;
            const net = this.#nets.byPort[port.name];
            if (!net || net.elementIndex2 === null) continue;

            masks[net.elementIndex2] ??= { up: 0n, down: 0n, index3: net.elementIndex3 };
            const bit = 1n << BigInt(net.bitIndex);
            if (port.pullType === 'up') {
                masks[net.elementIndex2].up |= bit;
            } else {
                masks[net.elementIndex2].down |= bit;
            }
        }
        return masks;
    }

    // Generate bit mappings to set inputs from nets.
    #generateNetToInputBitmap() {
        // create direct copy bit maps
        const nets = this.#nets.all.toSorted((a, b) => (a.elementIndex2 - b.elementIndex2) || (a.bitIndex - b.bitIndex));
        const bitmaps = [];
        let bitmap;
        let prevBitIndex = this.#backend.constructor.BITS_PER_ELEMENT;
        for (const net of nets) {
            if (!net.copiesTo) continue;
            const destPort = this.#ports.byName[net.copiesTo];
            if (net.bitIndex < prevBitIndex || bitmap.destElementIndex2 !== destPort.elementIndex2) {
                if (bitmap) {
                    bitmaps.push(bitmap);
                }
                bitmap = { mode: 'direct', startBit: net.bitIndex, endBit: net.bitIndex, srcElementIndex2: net.elementIndex2, destElementIndex2: destPort.elementIndex2 };
            }
            bitmap.endBit = net.bitIndex;
            prevBitIndex = net.bitIndex;
        }
        if (bitmap) {
            bitmaps.push(bitmap);
        }
        // create bit maps for remaining ports that can't be directly copied
        const ports = this.#ports.all.filter((p) => p.ioType === 'i');
        const rawBitmaps = [];
        for (const port of ports) {
            const net = this.#nets.byPort[port.name];
            if (!net) continue;
            if (port.name === net.copiesTo) continue;
            bitmap = { mode: null, srcBit: net.bitIndex, destBit: port.bitIndex, srcElementIndex2: net.elementIndex2, destElementIndex2: port.elementIndex2 };
            rawBitmaps.push(bitmap);
        }
        // optimize and re-order for code generation
        bitmaps.push(...this.#optimizeBitmaps(rawBitmaps));
        const modeOrder = ['direct', 'duplicate', 'offset'];
        bitmaps.sort((a, b) => compare(a.destElementIndex2, b.destElementIndex2) || compare(a.destElementIndex3, b.destElementIndex3) || comparePriority(a.mode, b.mode, modeOrder) || compare(a.srcElementIndex2, b.srcElementIndex2) || compare(a.srcBit, b.srcBit) || compare(a.destBit, b.destBit));
        return bitmaps;
    }

    // Generate bit mappings to copy net driven-state into input ports that need it (used by the ? operator).
    #generateNetToInputSignalBitmap() {
        const ports = this.#ports.all.filter((p) => p.ioType === 'i' && p.elementIndex3 !== null);
        const rawBitmaps = [];
        for (const port of ports) {
            const net = this.#nets.byPort[port.name];
            if (!net) continue;
            rawBitmaps.push({ mode: null, srcBit: net.bitIndex, destBit: port.bitIndex, srcElementIndex2: net.elementIndex3, destElementIndex2: port.elementIndex3 });
        }
        return this.#optimizeBitmaps(rawBitmaps);
    }

    // Generate bit mappings to set nets from outputs.
    #generateOutputToNetBitmap() {
        // none of the output bits will align with net bits (since we priorized aligning input bits
        // with net bits due to there generally being more inputs than outputs), so skip direct copy step here
        // create bit maps for remaining ports that can't be directly copied
        const ports = this.#ports.all.filter((p) => p.ioType === 'o' && !p.isPull);
        const rawBitmaps = [];
        let bitmap;
        for (const port of ports) {
            const net = this.#nets.byPort[port.name];
            if (!net) continue;
            bitmap = { mode: null, srcBit: port.bitIndex, destBit: net.bitIndex, srcElementIndex2: port.elementIndex2, srcElementIndex3: port.elementIndex3, destElementIndex2: net.elementIndex2, destElementIndex3: net.elementIndex3, destElementIndexC: net.elementIndexC };
            rawBitmaps.push(bitmap);
        }
        // optimize and re-order for code generation
        const bitmaps = this.#optimizeBitmaps(rawBitmaps);
        const modeOrder = ['duplicate', 'offset', 'single'];
        bitmaps.sort((a, b) => compare(a.destElementIndex2, b.destElementIndex2) || comparePriority(a.mode, b.mode, modeOrder) || compare(a.srcElementIndex2, b.srcElementIndex2) || compare(a.srcBit, b.srcBit) || compare(a.destBit, b.destBit));
        return bitmaps;
    }

    // Generate list of memory operations to perform to simulate the circuit.
    #generateOperations() {
        const operations = {};
        for (const [batchType, batchComponents] of pairs(this.#ports.batchTypes)) {
            if (!this.#functors[batchType]) continue; // skip e.g. consts batch type entirely
            for (const component of keys(batchComponents)) {
                const ports = this.#ports.byBatchComponent[component];

                // generate code to compute output values from inputs
                for (const port of values(ports).filter((p) => p.ioType === 'o')) {
                    if (!this.#functors[port.batchType]) continue; // skip e.g. consts ports
                    const functor = this.#functors[port.batchType];

                    // value
                    const operationId2 = `${port.batchType}:${port.batchName}:${port.elementIndex2}`;
                    if (!operations[operationId2]) {
                        const dest = { type: 'assign', index: port.elementIndex2 };
                        operations[operationId2] = this.#backend.compileLogic(dest, functor.outputs[port.batchName], ports, `compute ${port.batchName} for ${port.batchType}`);
                    }

                    // signal
                    if (port.isTriState) {
                        const operationId3 = `${port.batchType}:${port.batchName}:${port.elementIndex3}`;
                        if (!operations[operationId3]) {
                            const expressionStr = functor.signals?.[port.batchName];
                            if (expressionStr) {
                                const dest = { type: 'assign', index: port.elementIndex3 };
                                operations[operationId3] = this.#backend.compileLogic(dest, expressionStr, ports, `compute signal ${port.batchName} for ${port.batchType}`);
                            } else {
                                // always driven if signal expression is empty string but isTriState is true
                                const dest = { type: 'assign', index: port.elementIndex3, constant: true };
                                operations[operationId3] = this.#backend.compileLogic(dest, '~0', ports, `compute signal ${port.batchName} for ${port.batchType}`);
                            }
                        }
                    }
                }
                // generate code to copy previous port states where required (when edge detection is needed)
                for (const port of values(ports).filter((p) => p.ioType === 'i' && p.elementIndexP !== null)) {
                    const operationId = `${port.batchType}:${port.batchName}:${port.elementIndexP}`;
                    if (!operations[operationId]) {
                        const dest = { type: 'backup', index: port.elementIndexP, srcIndex: port.elementIndex2 };
                        operations[operationId] = this.#backend.compileLogic(dest, '', ports, 'backup previous state for edge detection');
                        operations[operationId].isBackup = true; // emitted before inputs are updated from nets (see #compileTick)
                    }
                }
            }
        }
        this.#layout.operations = operations;
    }

    // Computes memory layout for all ports and nets and operations to perform per tick.
    #generateMemoryLayout() {
        let globalElementIndex = this.#assignPortLocations();
        globalElementIndex = this.#assignClockLocations(globalElementIndex);
        globalElementIndex = this.#assignNetLocations(globalElementIndex);
        globalElementIndex = this.#assignMemoryLocations(globalElementIndex);
        // DEBUGGING: remove this
        let known = new Set();
        for (const p of this.#ports.all) {
            const name = `${p.elementIndex2}-${p.bitIndex}`;
            assert(!known.has(name), `Duplicate port ${name} in memory layout`);
            known.add(name);
        }
        for (const p of this.#nets.all) {
            const name = `${p.elementIndex2}-${p.bitIndex}`;
            assert(!known.has(name), `Duplicate net ${name} in memory layout`);
            known.add(name);
        }
        // ----
        this.#layout.netToInputBitmap = this.#generateNetToInputBitmap();
        this.#layout.netToInputSignalBitmap = this.#generateNetToInputSignalBitmap();
        this.#layout.outputToNetBitmap = this.#generateOutputToNetBitmap();
        this.#layout.pullMasks = this.#generatePullResistorMasks();
        return globalElementIndex;
    }

    // Group bitmaps by destination element index
    #groupBitmapsByDest(bitmaps, key = 'destElementIndex2') {
        const grouped = {};
        for (const bitmap of bitmaps) {
            const groupKey = bitmap[key];
            grouped[groupKey] ??= [];
            grouped[groupKey].push(bitmap);
        }
        return grouped;
    }

    // Compiles code for a single simulation tick.
    #compileTick() {

        // step 1: backup previous input states for edge detection. Must run before inputs are updated from nets in step 2,
        // otherwise edge detection (+/- operators) would compare the new input state against itself and never fire.
        for (const operation of values(this.#layout.operations)) {
            if (operation.isBackup) this.#backend.emitLogic(operation);
        }

        // step 2: set inputs from nets
        const inputGrouped = this.#groupBitmapsByDest(this.#layout.netToInputBitmap);
        for (const [destElementIndex, group] of pairs(inputGrouped)) {
            this.#backend.emitNetToInput(destElementIndex, group, 'net to input');
        }
        const inputSignalGrouped = this.#groupBitmapsByDest(this.#layout.netToInputSignalBitmap);
        for (const [destElementIndex, group] of pairs(inputSignalGrouped)) {
            this.#backend.emitNetToInput(destElementIndex, group, 'net to input signal');
        }

        // step 3: generate code to compute output values from inputs and update clocks
        for (const operation of values(this.#layout.operations)) {
            if (!operation.isBackup) this.#backend.emitLogic(operation);
        }
        for (const clock of this.#clocks) {
            const enablePort = this.#ports.byName[clock.enablePortName];
            const outputPort = this.#ports.byName[clock.outputPortName];
            this.#backend.emitClock(clock, enablePort, outputPort);
        }

        // step 3.5: memory access (ROM/RAM)
        for (const memory of this.#memories) {
            const addrPorts = memory.addressPortNames.map((n) => this.#ports.byName[n]);
            const dataOutPorts = memory.dataOutPortNames.map((n) => this.#ports.byName[n]);
            const oePort = this.#ports.byName[memory.oePortName];
            if (memory.memType === 'ram') {
                const dataInPorts = memory.dataInPortNames.map((n) => this.#ports.byName[n]);
                const wePort = this.#ports.byName[memory.wePortName];
                if (memory.writeBeforeRead) {
                    this.#backend.emitMemoryWrite(memory, addrPorts, dataInPorts, wePort);
                    this.#backend.emitMemoryRead(memory, addrPorts, dataOutPorts);
                } else {
                    this.#backend.emitMemoryRead(memory, addrPorts, dataOutPorts);
                    this.#backend.emitMemoryWrite(memory, addrPorts, dataInPorts, wePort);
                }
            } else {
                this.#backend.emitMemoryRead(memory, addrPorts, dataOutPorts);
            }
            this.#backend.emitMemoryOutputEnable(memory, dataOutPorts, oePort);
        }

        // step 4: set nets values and signal state from outputs
        const outputBitmaps = this.#layout.outputToNetBitmap;
        const valueGrouped = this.#groupBitmapsByDest(outputBitmaps, 'destElementIndex2');
        for (const [destElementIndex, group] of pairs(valueGrouped)) {
            this.#backend.emitOutputToNet(destElementIndex, group, 'value', 'output to net value');
        }
        const signalGrouped = this.#groupBitmapsByDest(outputBitmaps, 'destElementIndex3');
        for (const [destElementIndex, group] of pairs(signalGrouped)) {
            if (destElementIndex === 'null') continue;
            this.#backend.emitOutputToNet(destElementIndex, group, 'signal', 'output to net signal');
        }

        // step 5: detect net conflicts (more than one active driver on the same net)
        if (this.#checkNetConflicts) {
            const conflictGrouped = this.#groupBitmapsByDest(outputBitmaps, 'destElementIndexC');
            for (const [destElementIndex, group] of pairs(conflictGrouped)) {
                if (destElementIndex === 'null') continue;
                this.#backend.emitConflict(destElementIndex, group, 'net conflict detection');
            }
            if (this.#breakOnConflict) {
                this.#backend.emitBreakOnConflict();
            }
        }

        // step 6: break on user-defined probe conditions
        if (this.#breakConditions.length > 0) {
            const probeMap = {};
            for (const probe of Object.values(this.#probes.byName)) {
                if (probe.netIds.length === 0) {
                    probeMap[probe.name] = null;
                } else if (probe.netIds.length === 1) {
                    const net = this.#nets.all[probe.netIds[0]];
                    probeMap[probe.name] = net ? { elementIndex2: net.elementIndex2, elementIndex3: net.elementIndex3, elementIndexC: net.elementIndexC, bitIndex: net.bitIndex } : null;
                } else {
                    probeMap[probe.name] = probe.netIds.map((netId) => {
                        const net = this.#nets.all[netId];
                        return net ? { elementIndex2: net.elementIndex2, elementIndex3: net.elementIndex3, elementIndexC: net.elementIndexC, bitIndex: net.bitIndex } : null;
                    });
                }
            }
            for (const expr of this.#breakConditions) {
                this.#backend.emitBreakOnCondition(expr, probeMap);
            }
        }

        // step 7: apply pull resistors if their nets aren't driven yet
        this.#backend.emitPullResistors(this.#layout.pullMasks);
    }

    // Returns simulation fingerprint for memory-layout compatibility checks. Ignores probes and const initial values (user set port state).
    #structuralKey() {
        const { probes, consts, ...rest } = this.serialize();
        return JSON.stringify({ ...rest, consts: consts.map(({ initialValue, ...c }) => c) });
    }

    // Compiles and sets the internal simulation tick function.
    #compileTicks(requiredMemory, previous) {
        this.#compileTick();
        const usingExisting = previous?.mem && this.#structuralKey() === previous.#structuralKey();
        if (usingExisting) {
            this.#backend.setMem(previous.mem);
        } else {
            this.#backend.allocMem(requiredMemory);
        }
        this.#compiledTicks = this.#backend.compile();
        return usingExisting;
    }

    // Compiles and sets the internal simulation tick function.
    #compileStep() {
        this.#compileTick();
        const iterator = this.#backend.compileStep();
        this.#compiledStep = { generator: null, iterator };
    }
}
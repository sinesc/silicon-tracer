"use strict";

// Net identification
class NetList {
    nets;
    unconnected;
    instances;
    statsLongestSignalPath;
    statsCompiledNets = null;

    // Identifies nets in the given circuit and returns a netlist, recursively if a uid=>circuit map of circuits is provided
    static identify(circuit, circuits = null) {
        assert.class(Circuit, circuit);
        assert.object(circuits, true);
        const recurse = circuits !== null;

        // identify hierarchy of customcomponents/circuits
        const instances = NetList.#buildInstanceTree(circuit, circuits);

        // assemble the nets, identify unconnected items
        const nets = [];
        const unconnectedWires = [];
        const unconnectedPorts = [];
        for (const instance of instances) {
            let port;
            while (port = instance.netItems.ports.pop()) {
                const net = NetList.#assembleNet(port, instance.netItems.wires, instance.netItems.ports, instances, recurse);
                nets.push(net);
                if (net.wires.length === 0 && net.ports.length === 1) {
                    unconnectedPorts.push(net.ports[0]);
                }
            }
            unconnectedWires.push(...instance.netItems.wires);
        }

        // split networks containing multiple channels into individual networks
        const expandedNets = NetList.#splitNetChannels(nets);

        // construct and return
        const netList = new NetList();
        netList.nets = expandedNets;  // FIXME: nets needs to be ordered to get reproducable/compatible compile results when the circuit item order changes without the actual logic changing
        netList.unconnected = { wires: unconnectedWires, ports: unconnectedPorts };
        netList.instances = instances;
        netList.statsLongestSignalPath = recurse ? NetList.#getLongestSignalPath(expandedNets): 0; // only useful on full identify
        return netList;
    }

    // Returns a port suffix for the given gid and instance.
    static suffix(gid, instanceId) {
        return '@' + gid + '@' + instanceId;
    }

    // Compiles a simulation and returns it. If a previous simulation is given the new simulation will
    // attempt to reuse the memory of the old one without resetting it.
    compileSimulation(previous, config) {
        assert.class(Simulation, previous, true);
        assert.object(config, false, (o) => {
            assert.bool(o.checkNetConflicts);
            assert.bool(o.breakOnConflict);
            assert.array(o.breakConditions);
            assert.integer(o.targetTPS);
            assert.bool(o.debug);
        });
        const sim = new Simulation(config);

        // Determine component duplication counts
        const componentCounts = {};
        for (const net of this.nets) {
            for (const port of net.ports) {
                const key = `${port.instanceId}:${port.gid}`;
                componentCounts[key] = Math.max(componentCounts[key] ?? 0, port.channel + 1);
            }
        }

        // declare items
        for (const [instanceId, { circuit, simIds }] of this.instances.entries()) {
            for (const component of circuit.items.filter((i) => i instanceof SimulationComponent && !i.disregard(instanceId))) {
                const suffix = NetList.suffix(component.gid, instanceId);
                const key = `${instanceId}:${component.gid}`;
                const count = componentCounts[key] ?? 1;
                const ids = [];
                for (let ch = 0; ch < count; ch++) {
                    ids.push(component.declare(sim, config, suffix + '_' + ch, instanceId));
                }
                simIds[component.gid] = ids.length === 1 ? ids[0] : ids;
            }
        }
        // declare nets
        const getComponent = (p) => this.instances[p.instanceId].circuit.itemByGID(p.gid);
        const wasDeclared = (p) => {
            const ids = this.instances[p.instanceId].simIds[p.gid];
            return Array.isArray(ids) ? ids[p.channel] !== null : ids !== null;
        };
        for (const net of this.nets) {
            // create new net from connected gate i/o-ports
            const debugPortComponents = net.ports.filter((p) => { const c = getComponent(p); c instanceof Port && !c.disregard(p.instanceId); }).map((p) => p.uniqueName);
            const attachedPorts = net.ports.filter((p) => { const c = getComponent(p); return c instanceof SimulationComponent && !c.disregard(p.instanceId) && wasDeclared(p); }).map((p) => p.uniqueName);
            if (attachedPorts.length > 0) {
                net.netId = sim.declareNet(attachedPorts, debugPortComponents);
            }
        }
        // compile
        if (config.debugSerializeSimulation) {
            console.log(JSON.stringify(sim.serialize()));
        }
        const retained = sim.compile(previous);
        this.statsCompiledNets = sim.nets.length;
        return [ sim, retained ];
    }

    // Returns a string representation of this netlist. Used to compare netlists and check if nets changed.
    toString() {
        return JSON.stringify(this.nets);
    }

    // Returns the netId of the given wire.
    findWire(wire) {
        assert.class(Wire, wire);
        for (const [ index, net ] of this.nets.entries()) {
            for (const netWire of net.wires) {
                if (netWire.gid === wire.gid) {
                    return index;
                }
            }
        }
    }

    // Returns the netId of the given port or null.
    findPort(port) {
        assert.class(Port, port);
        for (const [ index, net ] of this.nets.entries()) {
            for (const netPort of net.ports) {
                if (netPort.gid === port.gid) {
                    return index;
                }
            }
        }
        return null;
    }

    // Creates a tree of nested component instances within the given circuit.
    static #buildInstanceTree(circuit, circuits, gid, instances = [], parentInstanceId = null) {
        const instanceId = instances.length;
        const subInstances = { }; // maps CustomComponent gids in each instance to their sub-instance
        const netItems = circuit.netItems(instanceId); // note: Circuit.netItems() returns { wires: [ NetWire ], ports: [ NetPort ] }
        instances.push({ circuit, netItems, gid, subInstances, parentInstanceId, simIds: {} });
        if (circuits) {
            for (const component of circuit.items.filter((i) => i instanceof CustomComponent)) {
                const subCircuit = circuits[component.uid];
                assert.class(Circuit, subCircuit);
                subInstances[component.gid] = instances.length; // the id of the upcoming recursion, clunky
                NetList.#buildInstanceTree(subCircuit, circuits, component.gid, instances, instanceId);
            }
        }
        return instances;
    }

    // Finds wires and ports attached to given port. Removes found ports/wires from remainingPorts/Wires
    static #assembleNet(port, remainingWires, remainingPorts, instances, recurse) {
        const wires = [];
        const ports = [ port ];
        const portsTodo = [ port ];
        while (portsTodo.length > 0) {
            const portCurrent = portsTodo.shift();
            // find single wire attached to port
            const wire = NetList.#findWireOnPort(portCurrent, remainingWires);
            if (wire !== null) {
                // find more wires connected to the initially found wire (result includes initial wire)
                const newWires = NetList.#findConnectedWires(wire, remainingWires);
                wires.push(...newWires);
                // find all ports on the wires and return along with initial port
                const newPorts = NetList.#findPortsOnWires(newWires, remainingPorts);
                ports.push(...newPorts);
                portsTodo.push(...newPorts);
            }
            // follow tunnel
            if (portCurrent.type === 'tunnel' && portCurrent.compareName !== '') {
                for (let p = remainingPorts.length - 1; p >= 0; --p) {
                    const other = remainingPorts[p];
                    if (other.type === 'tunnel' && other.compareName === portCurrent.compareName && other.instanceId === portCurrent.instanceId) {
                        remainingPorts.swapRemove(p);
                        ports.push(other);
                        portsTodo.push(other);
                    }
                }
            }
            // find colocated ports (same grid coordinate, connected without a wire)
            for (let p = remainingPorts.length - 1; p >= 0; --p) {
                const other = remainingPorts[p];
                if (other.instanceId === portCurrent.instanceId && other.point.x === portCurrent.point.x && other.point.y === portCurrent.point.y) {
                    remainingPorts.swapRemove(p);
                    ports.push(other);
                    portsTodo.push(other);
                }
            }
        }
        // traverse subcomponents
        if (recurse) {
            for (const netPort of ports) {
                if (netPort.type === 'descend' || netPort.type === 'ascend') {
                    const subNet = NetList.#recurseNet(netPort, instances);
                    ports.push(...subNet.ports);
                    wires.push(...subNet.wires);
                }
            }
        }
        return { wires, ports, numChannels: 1, netId: null }; // TODO: add netList.Net class for this
    }

    // Follow wires attached to port in and out of subcomponents to trace out the entire net.
    static #recurseNet(port, instances) {
        let matchingPort;
        let instance;
        if (port.type === 'descend') {
            // this is a port on the outside of a component, descend into the component
            const instanceId = instances[port.instanceId].subInstances[port.gid];
            instance = instances[instanceId];
            matchingPort = instance.netItems.ports.swapRemoveWith((p) => p.type === 'ascend' && p.compareName === port.compareName);
        } else if (port.type === 'ascend') {
            // this is a port inside a component, ascend to parent component
            const gid = instances[port.instanceId].gid;
            const instanceId = instances[port.instanceId].parentInstanceId;
            if (instanceId === null) {
                // we reached the root, ports here lead nowhere
                return { wires: [], ports: [] };
            }
            instance = instances[instanceId];
            matchingPort = instance.netItems.ports.swapRemoveWith((p) => p.type === 'descend' && p.gid === gid && p.compareName === port.compareName);
        }
        if (matchingPort === undefined) {
            // port already visited
            return { wires: [], ports: [] };
        }
        return NetList.#assembleNet(matchingPort, instance.netItems.wires, instance.netItems.ports, instances, true);
    }

    // Identify splitters and initialize net widths from component ports
    static #identifySplitters(nets) {
        const splitters = {};
        for (let i = 0; i < nets.length; i++) {
            for (const port of nets[i].ports) {
                if (port.type === '1-to-n') {
                    const id = NetList.suffix(port.gid, port.instanceId);
                    if (!splitters[id]) {
                        splitters[id] = { bus: null, channels: {}, maxChannels: -1 };
                    }
                    splitters[id].bus = i;
                } else if (port.type === 'n-to-1') {
                    const id = NetList.suffix(port.gid, port.instanceId);
                    if (!splitters[id]) {
                        splitters[id] = { bus: null, channels: {}, maxChannels: -1 };
                    }
                    const ch = parseInt(port.name.substring(1));
                    if (!isNaN(ch)) {
                        splitters[id].channels[ch] = i;
                        if (ch > splitters[id].maxChannels) {
                            splitters[id].maxChannels = ch;
                        }
                    }
                } else {
                    // Component port
                    const w = port.numChannels ?? 1;
                    if (w > nets[i].numChannels) {
                        nets[i].numChannels = w;
                    }
                }
            }
        }
        return splitters;
    }

    // Propagate widths through splitters
    static #propagateChannelWidth(nets, splitters) {
        const MAX_ITERATIONS = 100;
        let changed = true;
        let iterations = 0;
        while (changed && iterations++ < MAX_ITERATIONS) {
            changed = false;
            for (const s of Object.values(splitters)) {
                if (s.bus === null) {
                    continue;
                }
                let currentWidth = 0;
                for (let ch = 0; ch <= s.maxChannels; ch++) {
                    const nNet = s.channels[ch];
                    const w = nNet !== undefined ? nets[nNet].numChannels : 1;
                    currentWidth += w;
                }
                if (currentWidth > nets[s.bus].numChannels) {
                    nets[s.bus].numChannels = currentWidth;
                    changed = true;
                }
            }
        }
    }

    // Process splitters for unions
    static #identifySplitterUnions(nets, splitters, key) {
        const unions = new UnionFind();
        for (const s of Object.values(splitters)) {
            if (s.bus !== null) {
                let offset = 0;
                for (let ch = 0; ch <= s.maxChannels; ch++) {
                    const nNet = s.channels[ch];
                    const width = nNet !== undefined ? nets[nNet].numChannels : 1;
                    if (nNet !== undefined) {
                        for (let k = 0; k < width; k++) {
                            unions.union(key(nNet, k), key(s.bus, offset + k));
                        }
                    }
                    offset += width;
                }
            }
        }
        return unions;
    }

    // Identify bit extractors and collect their channel routing config from the q ports
    static #identifyBitExtractors(nets) {
        const extractors = {};
        for (let i = 0; i < nets.length; i++) {
            for (const port of nets[i].ports) {
                if (port.type === 'bitextractor-d' || port.type === 'bitextractor-q') {
                    const id = NetList.suffix(port.gid, port.instanceId);
                    if (!extractors[id]) {
                        extractors[id] = { d: null, q: null, channels: null };
                    }
                    if (port.type === 'bitextractor-d') {
                        extractors[id].d = i;
                    } else {
                        extractors[id].q = i;
                        extractors[id].channels = port.channels;
                    }
                }
            }
        }
        return extractors;
    }

    // Sets net widths for bit extractors: d side at least as wide as the highest routed channel, q side as wide as the channel list
    static #propagateBitExtractorWidth(nets, extractors) {
        for (const e of Object.values(extractors)) {
            if (e.channels === null) {
                continue;
            }
            if (e.d !== null) {
                let needed = 0;
                for (const ch of e.channels) {
                    needed = Math.max(needed, ch + 1);
                }
                if (needed > nets[e.d].numChannels) {
                    nets[e.d].numChannels = needed;
                }
            }
            if (e.q !== null && e.channels.length > nets[e.q].numChannels) {
                nets[e.q].numChannels = e.channels.length;
            }
        }
    }

    // Unions q channels with their source channels on the d side into the given union-find
    static #unionBitExtractors(extractors, unions, key) {
        for (const e of Object.values(extractors)) {
            if (e.d === null || e.q === null || e.channels === null) {
                continue;
            }
            for (let j = 0; j < e.channels.length; j++) {
                unions.union(key(e.q, j), key(e.d, e.channels[j]));
            }
        }
    }

    // Splits channels of a net into individual nets.
    static #splitNetChannels(nets) {
        const splitters = NetList.#identifySplitters(nets);
        const extractors = NetList.#identifyBitExtractors(nets);
        NetList.#propagateChannelWidth(nets, splitters);
        NetList.#propagateBitExtractorWidth(nets, extractors);
        const key = (netIdx, ch) => `${netIdx}:${ch}`;
        const unions = NetList.#identifySplitterUnions(nets, splitters, key);
        NetList.#unionBitExtractors(extractors, unions, key);
        // build new nets
        const newNetsMap = new Map();
        for (let i = 0; i < nets.length; i++) {
            if (nets[i].numChannels === 0) {
                continue;
            }
            for (let ch = 0; ch < nets[i].numChannels; ch++) {
                const root = unions.find(key(i, ch));
                if (!newNetsMap.has(root)) {
                    newNetsMap.set(root, { wires: [], ports: [], numChannels: 1, netId: null });
                }
                const newNet = newNetsMap.get(root);
                newNet.wires.push(...nets[i].wires);
                for (const port of nets[i].ports) {
                    const newPort = new NetList.NetPort(port.point, port.type, port.name, port.compareName, port.gid, port.instanceId, port.uid, port.numChannels, port.ioType, ch);
                    newNet.ports.push(newPort);
                }
            }
        }
        return newNetsMap.values().toArray();
    }

    // Find wires connected to the given wire and returns them and the initial wire. Removes found wires from remainingWires.
    static #findConnectedWires(wire, remainingWires) {
        const netWires = [];
        let prevFoundWires = [ wire ];
        let foundWires;
        // each do-while iteration, check only the wires found in the previous iteration for more intersections (essentially flattened recursion)
        do {
            foundWires = [];
            for (let p = 0; p < prevFoundWires.length; ++p) {
                for (let w = remainingWires.length - 1; w >= 0; --w) {
                    if (NetList.#endsIntersect(prevFoundWires[p].points, remainingWires[w].points)) {
                        foundWires.push(remainingWires[w]);
                        remainingWires.swapRemove(w);
                         // TODO should be more efficient to now retry this index again after swap because the swapped in wire might also be connected
                    }
                }
            }
            netWires.push(...prevFoundWires);
            prevFoundWires = foundWires;
        } while (foundWires.length > 0);
        return netWires;
    }

    // Finds a wire attached to a port. Removes found wire from remainingWires. (Further wires can be found using findConnectedWires on the wire).
    static #findWireOnPort(port, remainingWires) {
        for (let w = 0; w < remainingWires.length; ++w) {
            if (port.point.onLine(remainingWires[w].points)) {
                return remainingWires.swapRemove(w);
            }
        }
        return null;
    }

    // Find ports connected to the given list of wires. Removes found ports from remainingPorts.
    static #findPortsOnWires(wires, remainingPorts) {
        const netPorts = [];
        for (let w = 0; w < wires.length; ++w) {
            for (let p = remainingPorts.length - 1; p >= 0; --p) {
                if (remainingPorts[p].point.onLine(wires[w].points)) {
                    netPorts.push(remainingPorts[p]);
                    remainingPorts.swapRemove(p);
                    // TODO should be more efficient to now retry this index again after swap because the swapped in port might also be connected
                }
            }
        }
        return netPorts;
    }

    // Returns whether line-endpoints of one line intersect any point on the other line.
    static #endsIntersect(a, b) {
        return a[0].onLine(b) || a[1].onLine(b) || b[0].onLine(a) || b[1].onLine(a);
    }

    // Identifies the longest signal path for informational purposes.
    static #getLongestSignalPath(nets) {
        // identify outputs
        const componentOutputs = new Map();
        for (const net of nets) {
            for (const port of net.ports) {
                if (port.type === null && port.ioType === 'out') {
                    const key = NetList.suffix(port.gid, port.instanceId);
                    if (!componentOutputs.has(key)) {
                        componentOutputs.set(key, []);
                    }
                    componentOutputs.get(key).push(net);
                }
            }
        }
        // find longest path from given net
        const memo = new Map();
        const visiting = new Set();
        const getPath = (net) => {
            if (memo.has(net)) {
                return memo.get(net);
            }
            if (visiting.has(net)) {
                return [];
            }
            visiting.add(net);
            let maxSubPath = [];
            for (const port of net.ports) {
                if (port.type === null && port.ioType === 'in') {
                    const key = NetList.suffix(port.gid, port.instanceId);
                    const outputNets = componentOutputs.get(key);
                    if (outputNets) {
                        for (const outputNet of outputNets) {
                            const subPath = getPath(outputNet);
                            if (subPath.length > maxSubPath.length) {
                                maxSubPath = subPath;
                            }
                        }
                    }
                }
            }
            visiting.delete(net);
            const path = [net, ...maxSubPath];
            memo.set(net, path);
            return path;
        };
        // identify net with longest path
        let longest = [];
        for (const net of nets) {
            const path = getPath(net);
            if (path.length > longest.length) {
                longest = path;
            }
        }
        return longest;
    }
}

// A port connected to a net.
NetList.NetPort = class {
    point;
    name;
    compareName;
    gid;
    instanceId;
    type;
    uid;
    numChannels;
    ioType;
    channel;
    channels;
    constructor(point, type, name, compareName, gid, instanceId, uid, numChannels, ioType, channel = 0, channels = null) {
        assert.class(Point, point);
        assert.enum([ 'ascend', 'descend', 'n-to-1', '1-to-n', 'tunnel', 'bitextractor-d', 'bitextractor-q' ], type, true);
        assert.string(name);
        assert.string(compareName); // TODO: add a random port id (like a gid)
        assert.string(gid);
        assert.integer(instanceId);
        assert.string(uid, true);
        assert.integer(numChannels, true);
        assert.enum(['in', 'out'], ioType, true);
        assert.integer(channel);
        assert.array(channels, true); // bitextractor-q ports only: d-channel index per q channel
        this.point = point;
        this.name = name;
        this.compareName = compareName;
        this.gid = gid;
        this.instanceId = instanceId;
        this.type = type;
        this.uid = uid;
        this.numChannels = numChannels;
        this.ioType = ioType;
        this.channel = channel;
        this.channels = channels;
    }
    get uniqueName() {
        return this.name + NetList.suffix(this.gid, this.instanceId) + '_' + this.channel;
    }
}

// A wire in a net.
NetList.NetWire = class {
    points;
    gid;
    instanceId;
    constructor(points, gid, instanceId) {
        assert.array(points, false, (i) => assert.class(Point, i));
        assert.string(gid);
        assert.integer(instanceId);
        this.points = points;
        this.gid = gid;
        this.instanceId = instanceId;
    }
}

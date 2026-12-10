const args = process.argv.slice(2);
const debug = args.includes('--debug');

const { assert, test, time, readJSON, summary, context: c, createSimulationWithBackend, compileCircuit, loadCircuitWires, declareMemory, makeU8 } = require('./lib/runner');

if (debug) {
    require('./lib/runner').setDebugMode(true);
}

function initSim(file, backend) {
    const sim = createSimulationWithBackend(backend);
    sim.unserialize(readJSON(file));
    sim.compile();
    return sim;
}

console.log('Misc tests:');

test("fract", () => {
    const positive = c.Math.fract(2.3);
    assert(positive > 0.29 && positive < 0.31)
    const negative = c.Math.fract(-2.3);
    assert(negative < -0.29 && negative > -0.31)
});

test("escapeHTML", () => {
    assert(c.escapeHTML('a<b && c>d "x" & y') === 'a&lt;b &amp;&amp; c&gt;d &quot;x&quot; &amp; y', 'escapes markup and ampersands');
    assert(c.escapeHTML('<img src=x onerror=alert(1)>').includes('&lt;img') === true, 'no raw markup survives');
    assert(c.escapeHTML('plain 123') === 'plain 123', 'plain text unchanged');
});

test("group annotation on save", () => {
    const { data, itemsWithGroupProp, wireWidth, itemCount } = c._groupAnnotationRoundTrip();
    const find = (cls, x, y) => data.find((d) => d['#c'] === cls && d['#a'][0] === x && d['#a'][1] === y);

    assert(find('Group', 100, 100)['_group'] === undefined, 'outer group is not annotated');
    assert(find('Group', 120, 120)['_group'] === 'Outer', 'inner group is annotated with enclosing label');
    assert(find('Gate', 130, 130)['_group'] === 'Inner', 'gate in nested group uses innermost label');
    assert(find('Wire', 130, 230)['_group'] === 'Outer', 'wire inside outer group is annotated');
    assert(find('TextLabel', 120, 440)['_group'] === undefined, 'item outside all groups has no _group key');
    assert(itemCount === 5, `all items round-tripped, got ${itemCount}`);
    assert(itemsWithGroupProp === 0, 'loaded items carry no _group property');
    assert(wireWidth === 60, `wire round-trips unchanged, got ${wireWidth}`);
});

test("pin/monitor state round trip", () => {
    const r = c._pinMonitorRoundTrip();
    assert(r.serialized.pins.length === 1 && r.serialized.pins[0] === r.gateGid, 'global pin stored as item gid');
    assert(r.serialized.simPins.length === 1 && r.serialized.simPins[0].gid === r.probeGid && r.serialized.simPins[0].instanceId === 3, 'simulation pin stored with circuit uid, gid and instance id');
    assert(r.serialized.simMonitors.length === 1 && r.serialized.simMonitors[0].gid === r.probeGid && r.serialized.simMonitors[0].instanceId === 0, 'monitored probe stored as item gid');
    assert(r.pins.length === 1 && r.pins[0] === r.restoredGateGid, `global pin restored, got ${JSON.stringify(r.pins)}`);
    assert(r.simPins.length === 1 && r.simPins[0].gid === r.restoredProbeGid && r.simPins[0].instanceId === 3, `simulation pin restored, got ${JSON.stringify(r.simPins)}`);
    assert(r.simMonitors.length === 1 && r.simMonitors[0].gid === r.restoredProbeGid, `monitor entry restored, got ${JSON.stringify(r.simMonitors)}`);
    assert(r.restoredGateGid === r.gateGid && r.restoredProbeGid === r.probeGid, 'item gids survive save/load');
    assert(r.emptyHasStateKeys.length === 0, `empty state keys are omitted, found ${r.emptyHasStateKeys.join(', ')}`);
});

test("persistent item gid", () => {
    const adoption = c._gidAdoption();
    assert(adoption.adopted === 'g12345', `file gid adopted, got ${adoption.adopted}`);
    assert(adoption.fresh === 'g12346', `readable gid counter advanced past the loaded gid, got ${adoption.fresh}`);
    const reset = c._gidReset();
    assert(reset.beforeReset === reset.a && reset.a === 'g0d0a', 'both unserialized items adopt the file gid');
    assert(reset.afterReset !== reset.beforeReset, 'resetGID assigns a fresh gid (paste must not duplicate gids)');
});

test("parts overlay counting", () => {
    const parts = new Map(c._countPartsFixture());
    assert(parts.get('AND (3)') === 3, `2x own gate + 1x from non-exported sub-circuit, got ${parts.get('AND (3)')}`);
    assert(parts.get('NOR (2)') === 1, `1x 2-input NOR, got ${parts.get('NOR (2)')}`);
    assert(parts.get('D flip-flop') === 1, `builtin counted by label, got ${parts.get('D flip-flop')}`);
    assert(parts.get('7-Segment Display') === 1, `segment display counted, got ${parts.get('7-Segment Display')}`);
    assert(parts.get('Pull-up resistor') === 1, `pull resistor counted, got ${parts.get('Pull-up resistor')}`);
    assert(parts.get('ROM 8x8') === 1, `memory counted, got ${parts.get('ROM 8x8')}`);
    assert(parts.get('74x74') === 1, `exported custom component counts as its export name, got ${parts.get('74x74')}`);
    assert(parts.get('SR latch') === 1, `self-referencing sub-circuit counts its own parts once, got ${parts.get('SR latch')}`);
    assert(!parts.has('Inner') && !parts.has('Cyclic') && !parts.has('Chip'), 'non-exported custom components are recursed into, not listed');
    assert([ 'Wire', 'TextLabel', 'Group', 'Splitter', 'Tunnel', 'Probe', 'Power', 'Port', 'Clock', 'Button', 'Switch', 'Constant' ]
        .every((name) => !parts.has(name)), 'non-part items are excluded');
    assert(parts.size === 8, `exactly the expected part groups, got ${[ ...parts.keys() ].join(', ')}`);
});

test("bit extractor netlist routing", () => {
    const nets = c._bitExtractorNets();
    const withPort = (name, channel) => nets.find((net) => net.ports.some(([ n, ch ]) => n === name && ch === channel));
    assert(nets.length === 4, `bus split into one net per channel, q channels merged into bus channels, got ${nets.length}`);
    const q0 = withPort('q', 0);
    const q1 = withPort('q', 1);
    assert(q0 !== undefined && q1 !== undefined, 'both q channels present');
    assert(q0 !== q1, 'q channels end up in different nets');
    const has = (net, name, channel) => net.ports.some(([ n, ch ]) => n === name && ch === channel);
    assert(has(q0, 'd', 0) && has(q0, 'm', 0) && has(q0, 'n0', 0), 'q0 carries d channel 0');
    assert(has(q1, 'd', 2) && has(q1, 'm', 2) && has(q1, 'n2', 0), 'q1 carries d channel 2');
    assert(!nets.some((net) => has(net, 'd', 1) && has(net, 'q', 0)), 'unrouted d channels do not reach q');
});

console.log('\nSimulation tests:');

test("reset functionality", () => {
    const sim = initSim('data/minimal.json', 'js');
    // Set a constant value
    sim.setConstValue(2, 1);
    // Run a few ticks
    sim.simulate(10);
    // Check that nets have been set
    const net0Value = sim.getNetValue(0);
    assert(net0Value !== null, `Net 0 should be driven, got ${net0Value}`);
    // Reset simulation
    sim.reset();
    // Verify nets are cleared
    const net0ValueAfterReset = sim.getNetValue(0);
    assert(net0ValueAfterReset === null, `Net 0 should be cleared after reset, got ${net0ValueAfterReset}`);
    const net1ValueAfterReset = sim.getNetValue(1);
    assert(net1ValueAfterReset === null, `Net 1 should be cleared after reset, got ${net1ValueAfterReset}`);
    const net2ValueAfterReset = sim.getNetValue(2);
    assert(net2ValueAfterReset === null, `Net 2 should be cleared after reset, got ${net2ValueAfterReset}`);
});

test("reset preserves constants", () => {
    const sim = initSim('data/minimal.json', 'js');
    // Set constant values
    sim.setConstValue(0, 1);
    sim.setConstValue(1, 1);
    sim.setConstValue(2, 1);
    // Run some ticks
    sim.simulate(10);
    // Verify constants are set before reset
    assert(sim.getConstValue(0) === 1, `Constant 0 should be 1 before reset`);
    assert(sim.getConstValue(1) === 1, `Constant 1 should be 1 before reset`);
    assert(sim.getConstValue(2) === 1, `Constant 2 should be 1 before reset`);
    // Reset simulation
    sim.reset();
    // Verify constants are preserved after reset
    assert(sim.getConstValue(0) === 1, `Constant 0 should still be 1 after reset`);
    assert(sim.getConstValue(1) === 1, `Constant 1 should still be 1 after reset`);
    assert(sim.getConstValue(2) === 1, `Constant 2 should still be 1 after reset`);
});

test("net conflicts", () => {
    const sim = compileCircuit('data/tests.stc', 'ConflictBuffer');
    const cInput   = sim.getConstId('cInput');
    const cEnable1 = sim.getConstId('cEnable1');
    const cEnable2 = sim.getConstId('cEnable2');

    // No conflict: only cEnable1 active — pOutput should equal cInput, pIntermediate should be undriven
    sim.setConstValue(cInput, 1);
    sim.setConstValue(cEnable1, 1);
    sim.setConstValue(cEnable2, 0);
    sim.simulate(5);
    assert(sim.getProbeValue('pOutput') === 1, `pOutput should equal cInput (1) with only cEnable1 active, got ${sim.getProbeValue('pOutput')}`);
    assert(sim.getProbeValue('pIntermediate') === null, `pIntermediate should be undriven when cEnable2 is low, got ${sim.getProbeValue('pIntermediate')}`);

    // No conflict: only cEnable2 active — pOutput should equal cInput, pIntermediate should equal cInput
    sim.setConstValue(cEnable1, 0);
    sim.setConstValue(cEnable2, 1);
    sim.simulate(5);
    assert(sim.getProbeValue('pOutput') === 1, `pOutput should equal cInput (1) with only cEnable2 active, got ${sim.getProbeValue('pOutput')}`);
    assert(sim.getProbeValue('pIntermediate') === 1, `pIntermediate should equal cInput (1) when cEnable2 is high, got ${sim.getProbeValue('pIntermediate')}`);

    // Conflict: both enables active — pOutput should be -1 (conflict), pIntermediate should still equal cInput
    // NOTE: net conflict detection is not yet fully implemented; the pOutput assertion is expected to fail for now.
    sim.setConstValue(cEnable1, 1);
    sim.setConstValue(cEnable2, 1);
    sim.simulate(5);
    assert(sim.getProbeValue('pIntermediate') === 1, `pIntermediate should equal cInput (1) with both enables active, got ${sim.getProbeValue('pIntermediate')}`);
    assert(sim.getProbeValue('pOutput') === -1, `pOutput should be -1 (conflict) when both enables are active, got ${sim.getProbeValue('pOutput')}`);
});

test("conflict driver port resolution", () => {
    const sim = compileCircuit('data/tests.stc', 'ConflictBuffer');
    const cInput   = sim.getConstId('cInput');
    const cEnable1 = sim.getConstId('cEnable1');
    const cEnable2 = sim.getConstId('cEnable2');
    const netOutput = sim.getProbeNetIds('pOutput')[0];
    // Output ports of the pOutput net, filtered by driven state (elementIndex3 signal bit; null = always driven)
    const drivenOutputsOfOutputNet = () => {
        const mem = sim.mem;
        return new Set(sim.nets[netOutput].ports.filter((name) => {
            const port = sim.ports.find((p) => p.name === name);
            return port.ioType === 'o' && port.elementIndex2 !== null &&
                (port.elementIndex3 === null || (mem[port.elementIndex3] & (1 << port.bitIndex)) !== 0);
        }));
    };
    const drivers = () => sim.resolveNetConflictDrivers();

    // No conflict (second buffer disabled/undriven): no conflict flags, no drivers
    sim.setConstValue(cEnable1, 1);
    sim.setConstValue(cEnable2, 0);
    sim.simulate(5);
    assert(sim.getNetConflict(netOutput) === false, `no conflict expected with only cEnable1 active`);
    assert(drivers().size === 0, `driver set should be empty without conflicts, got ${[...drivers()]}`);

    // Conflict: both buffer3 outputs enabled and driving → exactly the driven net outputs are drivers (disabled buffer on undriven net not included)
    sim.setConstValue(cEnable1, 1);
    sim.setConstValue(cEnable2, 1);
    sim.simulate(5);
    assert(sim.getNetConflict(netOutput) === true, `conflict expected with both enables active`);
    const expected = drivenOutputsOfOutputNet();
    assert(expected.size === 2, `pOutput net should have exactly 2 driven outputs, got ${[...expected]}`);
    assert(drivers().size === expected.size && [...expected].every((name) => drivers().has(name)), `driver set should be ${[...expected]}, got ${[...drivers()]}`);

    // Conflict resolved → marks disappear again
    sim.setConstValue(cEnable1, 0);
    sim.setConstValue(cEnable2, 0);
    sim.simulate(5);
    assert(sim.getNetConflict(netOutput) === false, `no conflict expected with both enables inactive`);
    assert(drivers().size === 0, `driver set should be empty after conflict resolved, got ${[...drivers()]}`);

    // Single-driver nets never produce drivers (no false positives)
    const simGate = compileCircuit('data/tests.stc', 'ConflictGate');
    simGate.setConstValue(simGate.getConstId('cA'), 1);
    simGate.setConstValue(simGate.getConstId('cB'), 1);
    simGate.simulate(5);
    assert(simGate.getProbeValue('pQ') === 1, `pQ should be 1, got ${simGate.getProbeValue('pQ')}`);
    assert(simGate.resolveNetConflictDrivers().size === 0, `driver set should be empty for single-driver nets, got ${[...simGate.resolveNetConflictDrivers()]}`);
});

test("conflict drivers grouped by net in nested circuits", () => {
    const sim = compileCircuit('data/conflict-nesting.stc', 'Outer');
    sim.simulate(5);
    const byNet = sim.resolveNetConflictDriversByNet();
    assert(byNet.size === 1, `expected exactly 1 conflicted net, got ${byNet.size}`);
    const [ netId, drivers ] = [ ...byNet.entries() ][0];
    assert(sim.getNetConflict(netId) === true, `net ${netId} should be in conflict state`);
    assert(drivers.size === 2, `expected 2 conflict drivers, got ${[...drivers]}`);
    // all drivers live in instance 1 (the InnerConflict sub-circuit); the root instance contributes none
    assert([...drivers].every((n) => /@1_0$/.test(n)), `expected drivers only in instance 1, got ${[...drivers]}`);
    // resolveNetConflictDrivers() must keep returning the union of all driver names
    const union = sim.resolveNetConflictDrivers();
    assert(union.size === 2 && [...drivers].every((n) => union.has(n)), `resolveNetConflictDrivers() should return the union, got ${[...union]}`);
});

test("pull resistors are not conflict drivers", () => {
    const sim = createSimulationWithBackend('js');
    sim.declareConst(1, '@cst0@0_0');                      // always drives the net
    sim.declareGate('and', 2, '@gt0@0_0');                 // inputs undriven → output 1 drives the net → conflict with constant
    sim.declarePullResistor('down', '@pul0@0_0');          // only drives undriven nets → must never be a driver
    sim.declareProbe('pConflict', '@prb0@0_0');            // must be declared before declareNet() to register its net id
    sim.declareNet(['q@cst0@0_0', 'q@gt0@0_0', 'q@pul0@0_0', 'input@prb0@0_0']);
    sim.compile(); // checkNetConflicts defaults to true
    sim.simulate(5);

    assert(sim.getProbeValue('pConflict') === -1, `net should be in conflict state, got ${sim.getProbeValue('pConflict')}`);
    const drivers = [...sim.resolveNetConflictDrivers()].sort();
    assert(drivers.length === 2 && drivers[0] === 'q@cst0@0_0' && drivers[1] === 'q@gt0@0_0', `drivers should be exactly the constant and gate outputs (no pull resistor), got ${drivers}`);
});

test("pull resistors drive undriven nets", () => {
    const sim = compileCircuit('data/tests.stc', 'Pullresistors');
    // Circuit: three toggle switches (d2, d1, d0) each with a pull-down resistor and probe (p2, p1, p0).
    // Switch consts: d2=c2 (close), d1=c1 (close), d0=c0 (close).
    // When a switch is open (hi-Z output), the pull-down should drive the net to 0.
    // When a switch is closed, input is tied to 1, so the probe should read 1.
    const c0 = 3;
    const c1 = 2;
    const c2 = 1;

    // All switches open: pull-downs should drive all probes to 0
    sim.simulate(5);
    assert(sim.getProbeValue('p2') === 0, `p2 should be 0 (pull-down, switch open), got ${sim.getProbeValue('p2')}`);
    assert(sim.getProbeValue('p1') === 0, `p1 should be 0 (pull-down, switch open), got ${sim.getProbeValue('p1')}`);
    assert(sim.getProbeValue('p0') === 0, `p0 should be 0 (pull-down, switch open), got ${sim.getProbeValue('p0')}`);

    // Close d2: p2 should go high (switch input tied to 1)
    sim.setConstValue(c2, 1);
    sim.simulate(5);
    assert(sim.getProbeValue('p2') === 1, `p2 should be 1 (switch d2 closed), got ${sim.getProbeValue('p2')}`);
    assert(sim.getProbeValue('p1') === 0, `p1 should stay 0 (switch d1 still open), got ${sim.getProbeValue('p1')}`);
    assert(sim.getProbeValue('p0') === 0, `p0 should stay 0 (switch d0 still open), got ${sim.getProbeValue('p0')}`);

    // Open d2, close d1: p1 should go high
    sim.setConstValue(c1, 1);
    sim.setConstValue(c2, 0);
    sim.simulate(5);
    assert(sim.getProbeValue('p2') === 0, `p2 should be 0 (switch d2 reopened), got ${sim.getProbeValue('p2')}`);
    assert(sim.getProbeValue('p1') === 1, `p1 should be 1 (switch d1 closed), got ${sim.getProbeValue('p1')}`);
    assert(sim.getProbeValue('p0') === 0, `p0 should stay 0 (switch d0 still open), got ${sim.getProbeValue('p0')}`);

    // Open d1, close d0: p0 should go high
    sim.setConstValue(c1, 0);
    sim.setConstValue(c0, 1);
    sim.simulate(5);
    assert(sim.getProbeValue('p2') === 0, `p2 should be 0 (switch d2 open), got ${sim.getProbeValue('p2')}`);
    assert(sim.getProbeValue('p1') === 0, `p1 should be 0 (switch d1 reopened), got ${sim.getProbeValue('p1')}`);
    assert(sim.getProbeValue('p0') === 1, `p0 should be 1 (switch d0 closed), got ${sim.getProbeValue('p0')}`);
});

test("switches pass or block signal", () => {
    const sim = compileCircuit('data/tests.stc', 'Switches');
    sim.simulate(5);

    // Open switches: output is hi-Z regardless of input constant value
    assert(sim.getProbeValue('p1') === null, `p1 should be hi-Z (switch open), got ${sim.getProbeValue('p1')}`);
    assert(sim.getProbeValue('p2') === null, `p2 should be hi-Z (switch open), got ${sim.getProbeValue('p2')}`);
    assert(sim.getProbeValue('p3') === null, `p3 should be hi-Z (switch open), got ${sim.getProbeValue('p3')}`);

    // Closed switch, constant=0: output is 0
    assert(sim.getProbeValue('p4') === 0, `p4 should be 0 (switch closed, input=0), got ${sim.getProbeValue('p4')}`);

    // Closed switch, constant=1: output is 1
    assert(sim.getProbeValue('p5') === 1, `p5 should be 1 (switch closed, input=1), got ${sim.getProbeValue('p5')}`);

    // Closed switch with zero-width constant: output should be hi-Z (currently fails — reads 0)
    assert(sim.getProbeValue('p6') === null, `p6 should be hi-Z (zero-width constant through closed switch), got ${sim.getProbeValue('p6')}`);
});

test("no false positive conflict on AND gate output", () => {
    const sim = compileCircuit('data/tests.stc', 'ConflictGate');
    const cA = sim.getConstId('cA');
    const cB = sim.getConstId('cB');

    sim.setConstValue(cA, 1);
    sim.setConstValue(cB, 1);
    sim.simulate(5);

    // Input probes should reflect the constants with no conflict
    assert(sim.getProbeValue('pA') === 1, `pA should be 1, got ${sim.getProbeValue('pA')}`);
    assert(sim.getProbeValue('pB') === 1, `pB should be 1, got ${sim.getProbeValue('pB')}`);

    // pQ is driven by a single AND gate output — no conflict should be reported.
    // Currently a false positive: the implementation incorrectly reports -1 here.
    assert(sim.getProbeValue('pQ') === 1, `pQ should be 1 (1 & 1), got ${sim.getProbeValue('pQ')}`);
});

test("delayed conflict (clock-driven)", () => {
    const sim = compileCircuit('data/tests.stc', 'DelayedConflict');
    // targetTPS=10000 in runner, clock=1Hz → one full clock period = 10000 ticks.
    // The 4-bit counter advances on each rising edge. Conflict occurs when q0 and q3
    // are both high, i.e. at counter values 9 (1001) and 11 (1011).
    const ticksPerCycle = 10000;

    // Initial state: no conflict
    sim.simulate(5);
    assert(sim.getProbeValue('pConflict') !== -1, `no initial conflict`);

    // Cycles 1–8: counter values 1–8, q3 and q0 never simultaneously high → no conflict
    for (let cycle = 1; cycle <= 8; cycle++) {
        sim.simulate(ticksPerCycle);
        assert(sim.getProbeValue('pConflict') !== -1, `no conflict at cycle ${cycle}`);
    }

    // Cycle 9: counter reaches 9 (binary 1001, q0=1 q3=1) → conflict
    sim.simulate(ticksPerCycle);
    assert(sim.getProbeValue('pConflict') === -1, `conflict at cycle 9 (count 9, q0 and q3 both high), got ${sim.getProbeValue('pConflict')}`);

    // Cycle 10: counter advances to 10 (binary 1010, q0=0) → conflict clears
    sim.simulate(ticksPerCycle);
    assert(sim.getProbeValue('pConflict') !== -1, `conflict clears at cycle 10 (count 10, q0 low), got ${sim.getProbeValue('pConflict')}`);

    // Cycle 11: counter reaches 11 (binary 1011, q0=1 q3=1) → conflict resumes
    sim.simulate(ticksPerCycle);
    assert(sim.getProbeValue('pConflict') === -1, `conflict at cycle 11 (count 11, q0 and q3 both high), got ${sim.getProbeValue('pConflict')}`);
});

test("break on conflict (clock-driven)", () => {
    const sim = compileCircuit('data/tests.stc', 'DelayedConflict', 'js', { breakOnConflict: true });
    // Same circuit as above but with breakOnConflict enabled.
    // simulate() should return 0 while no conflict is active, 1 when the tick loop breaks.
    const ticksPerCycle = 10000;

    // Initial state: no break
    assert(sim.simulate(5) === 0, `no break before clock starts`);

    // Cycles 1–8: no conflict → simulate returns 0 each time
    for (let cycle = 1; cycle <= 8; cycle++) {
        assert(sim.simulate(ticksPerCycle) === 0, `no break at cycle ${cycle}`);
    }

    // Cycle 9: conflict → simulate breaks early (returns 1)
    assert(sim.simulate(ticksPerCycle) === 1, `break triggered at cycle 9 (count 9)`);

    // After the break, the simulation is stuck at the conflicting state (count 9).
    // Tick one step at a time until the conflict clears (counter advances to count 10).
    // One clock period (10000 ticks; the clock flips every 5000 ticks) is needed to advance past count 9.
    let cleared = false;
    for (let t = 0; t < ticksPerCycle * 2; t++) {
        if (sim.simulate(1) === 0) { cleared = true; break; }
    }
    assert(cleared, `conflict should clear once counter advances past count 9`);

    // Count 10 (binary 1010, q0=0) produces no conflict. The rising edge that advances to count 11
    // arrives one full cycle after the edge that produced count 10, so half a cycle is safe.
    assert(sim.simulate(ticksPerCycle / 2) === 0, `no break at count 10`);

    // The next conflict (count 11, binary 1011, q0=1 q3=1) is reached within the remainder of the cycle
    let breakAgain = false;
    for (let t = 0; t < ticksPerCycle * 2; t++) {
        if (sim.simulate(1) === 1) { breakAgain = true; break; }
    }
    assert(breakAgain, `conflict should recur at count 11 (q0 and q3 both high again)`);
});

test("clock flip interval", () => {
    const sim = compileCircuit('data/tests.stc', 'DelayedConflict', 'js', { targetTPS: 1000 });
    // 1 Hz clock at 1000 ticks/s → the clock output flips every 500 ticks (half a clock period).
    const clock = sim.clocks[0];
    const outPort = sim.ports.find((p) => p.name === clock.outputPortName);
    const enablePort = sim.ports.find((p) => p.name === clock.enablePortName);
    const mem = sim.mem;
    mem[enablePort.elementIndex2] |= (1 << enablePort.bitIndex); // the fixture gates its clock, drive enable high directly
    assert(mem[clock.limitIndex] === 500, `flip interval limit should be 500, got ${mem[clock.limitIndex]}`);
    const bit = () => (mem[outPort.elementIndex2] & (1 << outPort.bitIndex)) !== 0 ? 1 : 0;
    const flips = [];
    let prev = bit();
    for (let tick = 1; tick <= 3000 && flips.length < 4; tick++) {
        sim.simulate(1);
        const value = bit();
        if (value !== prev) flips.push(tick);
        prev = value;
    }
    assert(flips.length === 4, `expected 4 clock flips, got ${flips.length}`);
    assert(flips[0] === 500, `first flip should happen at tick 500, got ${flips[0]}`);
    for (let i = 1; i < flips.length; i++) {
        assert(flips[i] - flips[i - 1] === 500, `flip interval should be 500 ticks, got ${flips[i] - flips[i - 1]} (flip ${i})`);
    }
});

test("step to clock flip", () => {
    const sim = compileCircuit('data/tests.stc', 'DelayedConflict', 'js', { targetTPS: 1000 });
    // 1 Hz clock at 1000 ticks/s → the output flips every 500 ticks. The fixture drives the clock's
    // enable input from a constant named 'enable', so gating that constant gates the clock.
    assert(sim.clocks.length === 1, `DelayedConflict should have exactly one clock, got ${sim.clocks.length}`);
    const enable = sim.getConstId('enable');
    let result = sim.stepToClockFlip();
    assert(result.ticks === 500 && result.flipped === true && result.broke === 0, `first step should flip after 500 ticks, got ${JSON.stringify(result)}`);
    result = sim.stepToClockFlip();
    assert(result.ticks === 500 && result.flipped === true && result.broke === 0, `second step should flip after 500 ticks, got ${JSON.stringify(result)}`);
    sim.setConstValue(enable, 0);
    result = sim.stepToClockFlip(1000);
    assert(result.ticks === 1000 && result.flipped === false && result.broke === 0, `gated clock should exhaust the tick budget, got ${JSON.stringify(result)}`);
    sim.setConstValue(enable, 1);
    result = sim.stepToClockFlip();
    assert(result.ticks === 500 && result.flipped === true && result.broke === 0, `re-enabled clock should flip after 500 ticks, got ${JSON.stringify(result)}`);
});

test("step to clock flip breaks on conflict", () => {
    const sim = compileCircuit('data/tests.stc', 'DelayedConflict', 'js', { targetTPS: 1000, breakOnConflict: true });
    // Clock-driven counter: the counter advances on every rising clock edge (every 1000 ticks) and the
    // clock output flips every 500 ticks. The conflict at count 9 must terminate a step with a break
    // instead of the step running to its tick budget.
    let result = null;
    for (let step = 0; step < 40; step++) {
        result = sim.stepToClockFlip();
        if (result.broke !== 0) break;
    }
    assert(result !== null && result.broke === 1 && result.flipped === false, `expected a conflict break, got ${JSON.stringify(result)}`);
});

test("step to clock flip breaks on condition", () => {
    const sim = compileCircuit('data/tests.stc', 'DelayedConflict', 'js', { targetTPS: 1000, breakConditions: [ 'pConflict' ] });
    // The probe becomes truthy at counter value 8. The step must stop with break code 2, which the UI
    // reports as "Breaking on condition" (also while already single stepping, see Application.#singleStep).
    let result = null;
    for (let step = 0; step < 40; step++) {
        result = sim.stepToClockFlip();
        if (result.broke !== 0) break;
    }
    assert(result !== null && result.broke === 2 && result.flipped === false, `expected a condition break, got ${JSON.stringify(result)}`);
});

test("step to clock flip ignores breakpoints", () => {
    // With ignoreBreaks, the same circuits that break above must step past their breakpoints and keep flipping.
    const sim = compileCircuit('data/tests.stc', 'DelayedConflict', 'js', { targetTPS: 1000, breakOnConflict: true });
    let result = null;
    for (let step = 0; step < 40; step++) {
        result = sim.stepToClockFlip(1000000, true);
        assert(result.broke === 0, `no break expected while ignoring breakpoints, got ${JSON.stringify(result)}`);
        if (!result.flipped) break;
    }
    assert(result !== null && result.flipped === true, `steps should keep flipping past the conflict, got ${JSON.stringify(result)}`);

    const sim2 = compileCircuit('data/tests.stc', 'DelayedConflict', 'js', { targetTPS: 1000, breakConditions: [ 'pConflict' ] });
    for (let step = 0; step < 10; step++) {
        const r = sim2.stepToClockFlip(1000000, true);
        assert(r.broke === 0 && r.flipped === true, `condition should be ignored, got ${JSON.stringify(r)}`);
    }
});

test("step to clock flip in clock-less simulation", () => {
    const sim = compileCircuit('data/tests.stc', 'ProbesInSubcircuit');
    assert(sim.clocks.length === 0, `fixture should have no clocks, got ${sim.clocks.length}`);
    const result = sim.stepToClockFlip(100);
    assert(result.ticks === 0 && result.flipped === false && result.broke === 0, `clock-less simulation should step nothing, got ${JSON.stringify(result)}`);
});
test("bus probes in subcircuit read correct values", () => {
    const sim = compileCircuit('data/tests.stc', 'ProbesInSubcircuit');
    sim.simulate(100);
    assert(sim.getProbeValue('p2@1') === 0, `p2@1 should be 0, got ${sim.getProbeValue('p2@1')}`);
    assert(sim.getProbeValue('p4@1') === 3, `p4@1 should be 3, got ${sim.getProbeValue('p4@1')}`);
    assert(sim.getProbeValue('p8@1') === 6, `p8@1 should be 6, got ${sim.getProbeValue('p8@1')}`);
    assert(sim.getProbeValue('p16@1') === 3340, `p16@1 should be 3340, got ${sim.getProbeValue('p16@1')}`);
});

test("break condition with subcircuit probes", () => {
    // Multi-bit probes in a subcircuit instance are referenced by their '@<instanceId>' grid label.
    const sim = compileCircuit('data/tests.stc', 'ProbesInSubcircuit', 'js', { targetTPS: 1000, breakConditions: [ 'p4@1 === 3 && p8@1 === 6' ] });
    assert(sim.simulate(100) === 2, `expected a condition break (2), got ${sim.simulate(100)}`);
    const control = compileCircuit('data/tests.stc', 'ProbesInSubcircuit', 'js', { targetTPS: 1000, breakConditions: [ 'p4@1 === 4' ] });
    assert(control.simulate(100) === 0, `non-matching condition should not break, got ${control.simulate(100)}`);
});

test("d flip-flop rising-edge timing (input backup ordering)", () => {
    // Clock flips every 2 ticks (tick-based clock), data = 1. The FF must toggle q exactly once
    // per rising edge of its clock input, with one tick of gate delay (net -> input -> output -> net).
    const sim = createSimulationWithBackend('js');
    sim.declareClock(0, 2, '@c0');
    sim.declareConst(1, '@d0');
    sim.declareBuiltin('dflipflop', '@ff0');
    sim.declareGate('buffer', 1, '@b1');
    sim.declareGate('buffer', 1, '@b0');
    sim.declareProbe('pq', '@pr0_0');
    sim.declareNet([ 'q@d0', 'data@ff0' ]);
    sim.declareNet([ 'c@c0', 'clock@ff0', 'a@b1' ]);
    sim.declareNet([ 'q@ff0', 'a@b0', 'input@pr0_0' ]);
    sim.compile();

    // the enable input port is not driven by a net in this synthetic circuit -> set it directly
    const clockPort = sim.ports.find((p) => p.name === 'c@c0');
    const ffClockPort = sim.ports.find((p) => p.name === 'clock@ff0');
    sim.mem[sim.ports.find((p) => p.name === 'enable@c0').elementIndex2] |= (1 << sim.ports.find((p) => p.name === 'enable@c0').bitIndex);
    const getBit = (p) => (sim.mem[p.elementIndex2] & (1 << p.bitIndex)) ? 1 : 0;

    let prevFFClock = 0, risingEdgeTick = -1;
    let q = null, firstRiseSeenTick = -1;
    for (let tick = 1; tick <= 20 && firstRiseSeenTick < 0; tick++) {
        sim.simulate(1);
        const ffClock = getBit(ffClockPort);
        if (ffClock === 1 && prevFFClock === 0 && risingEdgeTick < 0) risingEdgeTick = tick;
        prevFFClock = ffClock;
        q = sim.getProbeValue('pq');
        if (q === 1) firstRiseSeenTick = tick;
    }
    assert(risingEdgeTick > 0, 'FF clock input never saw a rising edge');
    assert(firstRiseSeenTick > 0, 'q never became 1 (edge detection broken?)');
    assert(firstRiseSeenTick === risingEdgeTick, `q should rise on the tick of the rising edge, got edge at ${risingEdgeTick}, q at ${firstRiseSeenTick}`);

    // q must stay stable (no glitches) while the clock keeps toggling with data unchanged
    sim.simulate(40);
    assert(sim.getProbeValue('pq') === 1, `q should stay 1, got ${sim.getProbeValue('pq')}`);
});

console.log('\nSimulation snapshot tests:');

test("simulation state snapshot capture and restore", () => {
    // D-FF with tick-based clock (flips every 2 ticks) and data = 1: capture after q went 1,
    // drop q again by driving data to 0, then restore and verify the state is back.
    const sim = createSimulationWithBackend('js');
    sim.declareClock(0, 2, '@c0');
    sim.declareConst(1, '@d0', 'data');
    sim.declareBuiltin('dflipflop', '@ff0');
    sim.declareProbe('pq', '@pr0_0');
    sim.declareNet([ 'q@d0', 'data@ff0' ]);
    sim.declareNet([ 'c@c0', 'clock@ff0' ]);
    sim.declareNet([ 'q@ff0', 'input@pr0_0' ]);
    sim.compile();
    // the clock enable input is not driven by a net in this synthetic circuit -> set it directly
    const en = sim.ports.find((p) => p.name === 'enable@c0');
    sim.mem[en.elementIndex2] |= (1 << en.bitIndex);

    let ticks = 0;
    while (sim.getProbeValue('pq') !== 1 && ticks < 50) { sim.simulate(1); ++ticks; }
    assert(sim.getProbeValue('pq') === 1, 'q should become 1 while data is 1');

    const snap = sim.createStateSnapshot();

    // change state: drive data to 0 and let q fall on the next rising clock edge
    sim.setConstValue(sim.getConstId('data'), 0);
    ticks = 0;
    while (sim.getProbeValue('pq') !== 0 && ticks < 50) { sim.simulate(1); ++ticks; }
    assert(sim.getProbeValue('pq') === 0, 'q should fall after data was driven to 0');

    assert(sim.canRestoreStateSnapshot(snap), 'snapshot should be compatible with its own simulation');
    sim.restoreStateSnapshot(snap);
    assert(sim.getProbeValue('pq') === 1, 'probe should be back at the snapshot state');
    assert(sim.getConstValue(sim.getConstId('data')) === 1, 'constant values live in mem and are part of the snapshot');
    sim.simulate(10);
    assert(sim.getProbeValue('pq') === 1, `q should stay 1 when continuing from the restored state (data restored to 1), got ${sim.getProbeValue('pq')}`);
});

test("simulation state snapshot restores RAM data", () => {
    // tiny RAM circuit: snapshot after a write, overwrite the entry, restore, verify old data is back.
    const sim = createSimulationWithBackend('js');
    const suffix = '@ram0@0_0';
    sim.declareConst(0, '@a0@0_0', 'a0');
    sim.declareConst(0, '@we@0_0', 'we');
    sim.declareConst(1, '@oe@0_0', 'oe');
    sim.declareConst(0, '@di0@0_0', 'di0');
    declareMemory(sim, 'ram', 1, 1, '00', suffix);
    sim.declareProbe('pd', '@pr0');
    sim.declareNet([ 'q@a0@0_0', 'a0' + suffix ]);
    sim.declareNet([ 'q@we@0_0', 'we' + suffix ]);
    sim.declareNet([ 'q@oe@0_0', 'oe' + suffix ]);
    sim.declareNet([ 'q@di0@0_0', 'di0' + suffix ]);
    sim.declareNet([ 'do0' + suffix, 'input@pr0' ]);
    sim.compile();
    const entry1 = () => (sim.getMemoryData(0)[0] >>> 1) & 1; // dataWidth 1: entry 1 is bit 1 of the packed byte

    // write 1 to entry 1
    sim.setConstValue(sim.getConstId('a0'), 1);
    sim.setConstValue(sim.getConstId('di0'), 1);
    sim.setConstValue(sim.getConstId('we'), 1);
    sim.simulate(1);
    sim.setConstValue(sim.getConstId('we'), 0);
    sim.simulate(1);
    assert(entry1() === 1, 'RAM entry 1 should hold the written 1');

    const snap = sim.createStateSnapshot();

    sim.setConstValue(sim.getConstId('di0'), 0);
    sim.setConstValue(sim.getConstId('we'), 1);
    sim.simulate(1);
    sim.setConstValue(sim.getConstId('we'), 0);
    sim.simulate(1);
    assert(entry1() === 0, 'RAM entry 1 should have been overwritten with 0');

    sim.restoreStateSnapshot(snap);
    assert(entry1() === 1, 'restored snapshot should bring back the RAM contents');
});

test("snapshot compatibility check", () => {
    const simA = createSimulationWithBackend('js');
    simA.declareConst(1, '@d0');
    simA.declareGate('buffer', 1, '@b0');
    simA.declareProbe('pq', '@pr0_0');
    simA.declareNet([ 'q@d0', 'a@b0' ]);
    simA.declareNet([ 'q@b0', 'input@pr0_0' ]);
    simA.compile();
    const snap = simA.createStateSnapshot();
    assert(simA.canRestoreStateSnapshot(snap), 'a simulation must accept its own snapshot');

    const simB = createSimulationWithBackend('js');
    simB.declareConst(1, '@d0');
    simB.declareGate('buffer', 1, '@b0');
    simB.declareGate('not', 1, '@n0');
    simB.declareProbe('pq', '@pr0_0');
    simB.declareNet([ 'q@d0', 'a@b0' ]);
    simB.declareNet([ 'q@b0', 'a@n0' ]);
    simB.declareNet([ 'q@n0', 'input@pr0_0' ]);
    simB.compile();
    assert(!simB.canRestoreStateSnapshot(snap), 'a snapshot from a different circuit structure must not be compatible');
    let threw = false;
    try { simB.restoreStateSnapshot(snap); } catch (e) { threw = true; }
    assert(threw, 'restoring an incompatible snapshot must throw');
});

console.log('\nMemory (ROM/RAM) tests:');

test("ROM read with 2-bit address and 8-bit data", () => {
    const sim = createSimulationWithBackend('js');
    const suffix = '@rom0@0_0';

    // Declare a ROM: 2-bit address (4 entries), 8-bit data, values [0xAA, 0x55, 0xFF, 0x01]
    declareMemory(sim, 'rom', 2, 8, 'AA55FF01', suffix);

    // Declare constants for address bits and output enable
    sim.declareConst(0, '@ca0@0_0');
    sim.declareConst(0, '@ca1@0_0');
    sim.declareConst(1, '@coe@0_0');

    // Declare nets: connect constants to ROM address inputs and OE
    sim.declareNet(['q@ca0@0_0', 'a0' + suffix]);
    sim.declareNet(['q@ca1@0_0', 'a1' + suffix]);
    sim.declareNet(['q@coe@0_0', 'oe' + suffix]);

    // Declare probes for data output bits
    for (let i = 0; i < 8; i++) {
        sim.declareProbe('do' + i, '@pdo' + i + '@0_0');
        sim.declareNet(['do' + i + suffix, 'input@pdo' + i + '@0_0']);
    }

    sim.compile();

    // Helper: read 8-bit value from probes
    const readData = () => {
        let v = 0;
        for (let i = 0; i < 8; i++) {
            const bit = sim.getProbeValue('do' + i);
            if (bit === 1) v |= (1 << i);
        }
        return v;
    };

    // Address 0 → 0xAA
    sim.setConstValue(0, 0);
    sim.setConstValue(1, 0);
    sim.simulate(5);
    assert(readData() === 0xAA, `addr 0: expected 0xAA, got 0x${readData().toString(16)}`);

    // Address 1 → 0x55
    sim.setConstValue(0, 1);
    sim.setConstValue(1, 0);
    sim.simulate(5);
    assert(readData() === 0x55, `addr 1: expected 0x55, got 0x${readData().toString(16)}`);

    // Address 2 → 0xFF
    sim.setConstValue(0, 0);
    sim.setConstValue(1, 1);
    sim.simulate(5);
    assert(readData() === 0xFF, `addr 2: expected 0xFF, got 0x${readData().toString(16)}`);

    // Address 3 → 0x01
    sim.setConstValue(0, 1);
    sim.setConstValue(1, 1);
    sim.simulate(5);
    assert(readData() === 0x01, `addr 3: expected 0x01, got 0x${readData().toString(16)}`);
});

test("RAM write and read back with 2-bit address and 4-bit data", () => {
    const sim = createSimulationWithBackend('js');
    const suffix = '@ram0@0_0';

    // Declare a RAM: 2-bit address (4 entries), 4-bit data, initially all zeros
    declareMemory(sim, 'ram', 2, 4, '', suffix);

    // Constants for address (2 bits), data-in (4 bits), write-enable
    sim.declareConst(0, '@ca0@0_0');
    sim.declareConst(0, '@ca1@0_0');
    sim.declareConst(0, '@cdi0@0_0');
    sim.declareConst(0, '@cdi1@0_0');
    sim.declareConst(0, '@cdi2@0_0');
    sim.declareConst(0, '@cdi3@0_0');
    sim.declareConst(0, '@cwe@0_0');
    sim.declareConst(1, '@coe@0_0');

    // Connect constants to RAM ports
    sim.declareNet(['q@ca0@0_0', 'a0' + suffix]);
    sim.declareNet(['q@ca1@0_0', 'a1' + suffix]);
    sim.declareNet(['q@cdi0@0_0', 'di0' + suffix]);
    sim.declareNet(['q@cdi1@0_0', 'di1' + suffix]);
    sim.declareNet(['q@cdi2@0_0', 'di2' + suffix]);
    sim.declareNet(['q@cdi3@0_0', 'di3' + suffix]);
    sim.declareNet(['q@cwe@0_0', 'we' + suffix]);
    sim.declareNet(['q@coe@0_0', 'oe' + suffix]);

    // Probes for data output
    for (let i = 0; i < 4; i++) {
        sim.declareProbe('do' + i, '@pdo' + i + '@0_0');
        sim.declareNet(['do' + i + suffix, 'input@pdo' + i + '@0_0']);
    }

    sim.compile();

    const readData = () => {
        let v = 0;
        for (let i = 0; i < 4; i++) {
            const bit = sim.getProbeValue('do' + i);
            if (bit === 1) v |= (1 << i);
        }
        return v;
    };

    const setAddr = (addr) => {
        sim.setConstValue(0, addr & 1);
        sim.setConstValue(1, (addr >>> 1) & 1);
    };

    const setDataIn = (val) => {
        sim.setConstValue(2, val & 1);
        sim.setConstValue(3, (val >>> 1) & 1);
        sim.setConstValue(4, (val >>> 2) & 1);
        sim.setConstValue(5, (val >>> 3) & 1);
    };

    const setWriteEnable = (we) => {
        sim.setConstValue(6, we);
    };

    // Initial: read addr 0 should be 0
    setAddr(0);
    setWriteEnable(0);
    setDataIn(0);
    sim.simulate(5);
    assert(readData() === 0, `initial addr 0: expected 0, got ${readData()}`);

    // Write 0xA (1010) to address 0
    setAddr(0);
    setDataIn(0xA);
    setWriteEnable(1);
    sim.simulate(5);

    // Read back address 0 (disable write first)
    setWriteEnable(0);
    sim.simulate(5);
    assert(readData() === 0xA, `addr 0 after write: expected 0xA, got 0x${readData().toString(16)}`);

    // Write 0x5 to address 2
    setAddr(2);
    setDataIn(0x5);
    setWriteEnable(1);
    sim.simulate(5);

    // Read back address 2
    setWriteEnable(0);
    sim.simulate(5);
    assert(readData() === 0x5, `addr 2 after write: expected 0x5, got 0x${readData().toString(16)}`);

    // Verify address 0 still has 0xA
    setAddr(0);
    sim.simulate(5);
    assert(readData() === 0xA, `addr 0 still: expected 0xA, got 0x${readData().toString(16)}`);
});

test("ROM reset restores initial data", () => {
    const sim = createSimulationWithBackend('js');
    const suffix = '@rom0@0_0';
    declareMemory(sim, 'rom', 1, 8, '4299', suffix);
    sim.declareConst(0, '@ca0@0_0');
    sim.declareConst(1, '@coe@0_0');
    sim.declareNet(['q@ca0@0_0', 'a0' + suffix]);
    sim.declareNet(['q@coe@0_0', 'oe' + suffix]);
    for (let i = 0; i < 8; i++) {
        sim.declareProbe('do' + i, '@pdo' + i + '@0_0');
        sim.declareNet(['do' + i + suffix, 'input@pdo' + i + '@0_0']);
    }
    sim.compile();

    const readData = () => {
        let v = 0;
        for (let i = 0; i < 8; i++) {
            const bit = sim.getProbeValue('do' + i);
            if (bit === 1) v |= (1 << i);
        }
        return v;
    };

    // Verify initial read at address 0
    sim.setConstValue(0, 0);
    sim.simulate(5);
    assert(readData() === 0x42, `addr 0: expected 0x42, got 0x${readData().toString(16)}`);

    // Tamper with memory via setMemoryData (8-bit data: each byte = one address)
    sim.setMemoryData(0, makeU8('FF00'));
    sim.simulate(5);
    assert(readData() === 0xFF, `after tamper: expected 0xFF, got 0x${readData().toString(16)}`);

    // Reset should restore initial data
    sim.reset();
    sim.simulate(5);
    assert(readData() === 0x42, `after reset: expected 0x42, got 0x${readData().toString(16)}`);
});

test("RAM with 1-bit data width (32 values packed per element)", () => {
    const sim = createSimulationWithBackend('js');
    const suffix = '@ram0@0_0';
    declareMemory(sim, 'ram', 3, 1, '', suffix);
    sim.declareConst(0, '@ca0@0_0');
    sim.declareConst(0, '@ca1@0_0');
    sim.declareConst(0, '@ca2@0_0');
    sim.declareConst(0, '@cdi0@0_0');
    sim.declareConst(0, '@cwe@0_0');
    sim.declareConst(1, '@coe@0_0');

    sim.declareNet(['q@ca0@0_0', 'a0' + suffix]);
    sim.declareNet(['q@ca1@0_0', 'a1' + suffix]);
    sim.declareNet(['q@ca2@0_0', 'a2' + suffix]);
    sim.declareNet(['q@cdi0@0_0', 'di0' + suffix]);
    sim.declareNet(['q@cwe@0_0', 'we' + suffix]);
    sim.declareNet(['q@coe@0_0', 'oe' + suffix]);
    sim.declareProbe('do0', '@pdo0@0_0');
    sim.declareNet(['do0' + suffix, 'input@pdo0@0_0']);

    sim.compile();

    // Write 1 to address 5 (binary 101)
    sim.setConstValue(0, 1); // a0
    sim.setConstValue(1, 0); // a1
    sim.setConstValue(2, 1); // a2
    sim.setConstValue(3, 1); // di0
    sim.setConstValue(4, 1); // we
    sim.simulate(5);

    // Read back address 5
    sim.setConstValue(4, 0); // we off
    sim.simulate(5);
    assert(sim.getProbeValue('do0') === 1, `addr 5: expected 1, got ${sim.getProbeValue('do0')}`);

    // Read address 0 (should still be 0)
    sim.setConstValue(0, 0);
    sim.setConstValue(2, 0);
    sim.simulate(5);
    assert(sim.getProbeValue('do0') === 0, `addr 0: expected 0, got ${sim.getProbeValue('do0')}`);
});

test("getMemoryData / setMemoryData with packing", () => {
    const sim = createSimulationWithBackend('js');
    const suffix = '@rom0@0_0';
    // 4-bit data, packed: each byte holds 2 nibbles (low nibble = lower addr).
    // To load [0xA,0xB,0xC,0xD,0xE,0xF,0x1,0x2] at addresses 0-7:
    //   byte0=0xBA (addr0=A,addr1=B), byte1=0xDC, byte2=0xFE, byte3=0x21
    declareMemory(sim, 'rom', 3, 4, 'BADCFE21', suffix);
    // Minimal wiring to compile (need at least one net)
    sim.declareConst(0, '@ca0@0_0');
    sim.declareConst(1, '@coe@0_0');
    sim.declareNet(['q@ca0@0_0', 'a0' + suffix]);
    sim.declareNet(['q@coe@0_0', 'oe' + suffix]);
    for (let i = 1; i < 3; i++) {
        sim.declareConst(0, '@ca' + i + '@0_0');
        sim.declareNet(['q@ca' + i + '@0_0', 'a' + i + suffix]);
    }
    for (let i = 0; i < 4; i++) {
        sim.declareProbe('do' + i, '@pdo' + i + '@0_0');
        sim.declareNet(['do' + i + suffix, 'input@pdo' + i + '@0_0']);
    }
    sim.compile();

    // Helpers to read/write a 4-bit value at a given address within a packed Uint8Array
    const getVal = (data, addr) => (data[addr >> 1] >>> ((addr & 1) * 4)) & 0xF;
    const setVal = (data, addr, val) => {
        const shift = (addr & 1) * 4;
        data[addr >> 1] = (data[addr >> 1] & ~(0xF << shift)) | ((val & 0xF) << shift);
    };

    // Verify all addresses via getMemoryData
    const expected = [0xA, 0xB, 0xC, 0xD, 0xE, 0xF, 0x1, 0x2];
    const allData = sim.getMemoryData(0);
    for (let addr = 0; addr < 8; addr++) {
        const val = getVal(allData, addr);
        assert(val === expected[addr], `getMemoryData addr ${addr}: expected 0x${expected[addr].toString(16)}, got 0x${val.toString(16)}`);
    }

    // Modify addr 3 to 0x7 and verify neighbors unaffected
    const data = sim.getMemoryData(0);
    setVal(data, 3, 0x7);
    sim.setMemoryData(0, data);
    const data2 = sim.getMemoryData(0);
    assert(getVal(data2, 3) === 0x7, `setMemoryData addr 3: expected 0x7, got 0x${getVal(data2, 3).toString(16)}`);
    assert(getVal(data2, 2) === 0xC, `addr 2 unaffected: expected 0xC, got 0x${getVal(data2, 2).toString(16)}`);
    assert(getVal(data2, 4) === 0xE, `addr 4 unaffected: expected 0xE, got 0x${getVal(data2, 4).toString(16)}`);
});

// Wires a declared memory's address/oe ports to constants and its data outputs to probes so it can compile.
function wireMemoryPorts(sim, suffix, addressWidth, dataWidth) {
    for (let i = 0; i < addressWidth; i++) {
        sim.declareConst(0, '@ca' + i + '@0_0');
        sim.declareNet(['q@ca' + i + '@0_0', 'a' + i + suffix]);
    }
    sim.declareConst(1, '@coe@0_0');
    sim.declareNet(['q@coe@0_0', 'oe' + suffix]);
    for (let i = 0; i < dataWidth; i++) {
        sim.declareProbe('do' + i, '@pdo' + i + '@0_0');
        sim.declareNet(['do' + i + suffix, 'input@pdo' + i + '@0_0']);
    }
}

test("RAM random initial state fills its region", () => {
    const sim = createSimulationWithBackend('js');
    const suffix = '@ram0@0_0';
    declareMemory(sim, 'ram', 3, 8, '', suffix, true, 'random');
    wireMemoryPorts(sim, suffix, 3, 8);
    sim.compile();

    const data = sim.getMemoryData(0);
    assert(data.length === 8, `expected 8 bytes, got ${data.length}`);
    assert(data.some((b) => b !== 0), 'random RAM region should not be all zero');
    assert(new Set(data).size > 1, 'random RAM region should contain differing values');
});

test("RAM random initial state packs values within a narrow data width", () => {
    const sim = createSimulationWithBackend('js');
    const suffix = '@ram0@0_0';
    declareMemory(sim, 'ram', 3, 4, '', suffix, true, 'random'); // 8 entries of 4 bits -> 4 packed bytes
    wireMemoryPorts(sim, suffix, 3, 4);
    sim.compile();

    const data = sim.getMemoryData(0);
    assert(data.length === 4, `expected 4 bytes, got ${data.length}`);
    const values = [];
    for (let addr = 0; addr < 8; addr++) values.push((data[addr >> 1] >>> ((addr & 1) * 4)) & 0xF);
    assert(values.some((v) => v !== 0), 'random RAM region should not be all zero');
    assert(new Set(values).size > 1, 'random RAM region should contain differing values');
});

test("RAM random initial state re-randomizes on reset", () => {
    const sim = createSimulationWithBackend('js');
    const suffix = '@ram0@0_0';
    declareMemory(sim, 'ram', 3, 8, '', suffix, true, 'random');
    wireMemoryPorts(sim, suffix, 3, 8);
    sim.compile();

    sim.setMemoryData(0, makeU8(new Array(8).fill(0)));
    assert(sim.getMemoryData(0).every((b) => b === 0), 'expected region to be zeroed');

    sim.reset();
    assert(sim.getMemoryData(0).some((b) => b !== 0), 'reset should fill the region with random data again');
});

test("RAM zero initial state is restored on reset", () => {
    const sim = createSimulationWithBackend('js');
    const suffix = '@ram0@0_0';
    declareMemory(sim, 'ram', 3, 8, '', suffix, true, 'zero');
    wireMemoryPorts(sim, suffix, 3, 8);
    sim.compile();

    sim.setMemoryData(0, makeU8('1122334455667788'));
    assert(sim.getMemoryData(0).some((b) => b !== 0), 'expected region to hold the written data');

    sim.reset();
    assert(sim.getMemoryData(0).every((b) => b === 0), 'reset should restore all-zero contents');
});

test("RAM serializes its initial state, ROM serializes its data", () => {
    const r = c._memorySerialization();
    assert(r.ramRandom === 'random', `RAM should serialize the mode string, got ${r.ramRandom}`);
    assert(r.ramRandomState === 'random', `RAM initialState getter: expected random, got ${r.ramRandomState}`);
    assert(r.ramLegacyState === 'zero', `legacy RAM payload should be dropped to zero, got ${r.ramLegacyState}`);
    assert(r.ramLegacySerialized === 'zero', `legacy RAM should serialize as zero, got ${r.ramLegacySerialized}`);
    assert(r.romData === '4299', `ROM should still serialize its data, got ${r.romData}`);
});

test("ROM output enable controls tri-state output", () => {
    const sim = createSimulationWithBackend('js');
    const suffix = '@rom0@0_0';
    declareMemory(sim, 'rom', 1, 4, '0A05', suffix);

    sim.declareConst(0, '@ca0@0_0');
    sim.declareConst(1, '@coe@0_0');
    sim.declareNet(['q@ca0@0_0', 'a0' + suffix]);
    sim.declareNet(['q@coe@0_0', 'oe' + suffix]);

    for (let i = 0; i < 4; i++) {
        sim.declareProbe('do' + i, '@pdo' + i + '@0_0');
        sim.declareNet(['do' + i + suffix, 'input@pdo' + i + '@0_0']);
    }

    sim.compile();

    const readData = () => {
        let v = 0;
        for (let i = 0; i < 4; i++) {
            const bit = sim.getProbeValue('do' + i);
            if (bit === 1) v |= (1 << i);
        }
        return v;
    };

    // OE=1: outputs should be driven with address 0 data (0xA)
    sim.setConstValue(0, 0);
    sim.setConstValue(1, 1); // OE on
    sim.simulate(5);
    assert(readData() === 0xA, `OE=1 addr 0: expected 0xA, got 0x${readData().toString(16)}`);

    // OE=0: outputs should be undriven (null)
    sim.setConstValue(1, 0); // OE off
    sim.simulate(5);
    for (let i = 0; i < 4; i++) {
        const v = sim.getProbeValue('do' + i);
        assert(v === null, `OE=0 do${i}: expected null (undriven), got ${v}`);
    }

    // OE=1 again: outputs should be driven again
    sim.setConstValue(1, 1); // OE on
    sim.simulate(5);
    assert(readData() === 0xA, `OE=1 again addr 0: expected 0xA, got 0x${readData().toString(16)}`);
});

console.log('\nWire compaction tests:');

test("T-junction produces 3 wires (WireJunction3)", () => {
    const { wireCount, wireNetIds } = loadCircuitWires('data/tests.stc', 'WireJunction3');
    assert(wireCount === 3, `expected 3 wires after compaction, got ${wireCount}`);
    // All three wires must share the same net (they form a connected junction).
    const ids = new Set(wireNetIds);
    assert(ids.size === 1, `expected all wires on 1 net, got ${ids.size} distinct net(s)`);
});

test("X-junction produces 4 wires (WireJunction4)", () => {
    const { wireCount, wireNetIds } = loadCircuitWires('data/tests.stc', 'WireJunction4');
    assert(wireCount === 4, `expected 4 wires after compaction, got ${wireCount}`);
    // All four wires must share the same net.
    const ids = new Set(wireNetIds);
    assert(ids.size === 1, `expected all wires on 1 net, got ${ids.size} distinct net(s)`);
});

test("crossing wires produce 2 unconnected wires (WireCrossing)", () => {
    const { wireCount, wireNetIds } = loadCircuitWires('data/tests.stc', 'WireCrossing');
    assert(wireCount === 2, `expected 2 wires after compaction, got ${wireCount}`);
    // The two wires must be on different nets (they cross but do not connect).
    const ids = new Set(wireNetIds);
    assert(ids.size === 2, `expected 2 distinct nets, got ${ids.size}`);
});

test("two touching horizontal wires merge into 1 (WireStraightH)", () => {
    const { wireCount, wireNetIds } = loadCircuitWires('data/tests.stc', 'WireStraightH');
    assert(wireCount === 1, `expected 1 wire after compaction, got ${wireCount}`);
    const ids = new Set(wireNetIds);
    assert(ids.size === 1, `expected 1 net, got ${ids.size}`);
});

test("two touching vertical wires merge into 1 (WireStraightV)", () => {
    const { wireCount, wireNetIds } = loadCircuitWires('data/tests.stc', 'WireStraightV');
    assert(wireCount === 1, `expected 1 wire after compaction, got ${wireCount}`);
    const ids = new Set(wireNetIds);
    assert(ids.size === 1, `expected 1 net, got ${ids.size}`);
});

console.log('\nSimulation timings:');

const simJsCounter = time("Many counters simulation (Javascript)",
    () => initSim('data/counters.json', 'js'),
    (sim) => sim.simulate(500_000)
);

/*time("Many counters simulation (Wasm)",
    () => initSim('data/counters.json', 'wasm'),
    (sim) => sim.simulate(500_000),
    simJsCounter
);*/

const simJsMinimal = time("Minimal static simulation (Javascript)",
    () => initSim('data/minimal.json', 'js'),
    (sim) => sim.simulate(50_000_000)
);

/*time("Minimal static simulation (Wasm)",
    () => initSim('data/minimal.json', 'wasm'),
    (sim) => sim.simulate(50_000_000),
    simJsMinimal
);*/

console.log('\nSummary:');
summary();
// Ad-hoc smoke test: monitor and pin state is owned by circuits, survives simulation stop/start and
// follows the global/simulation display rules.
// Run with: node test/smoke_monitor_pin_state.js
const { context } = require('./lib/runner');
const vm = require('vm');
const fs = require('fs');
const path = require('path');

// The runner skips src/ui/simulations.js (it needs a real Application); load it manually with the
// same class->var rewrite so Simulations.Simulation is available in the VM realm.
function loadScript(filePath) {
    const fullpath = path.resolve(__dirname, '../' + filePath);
    const code = fs.readFileSync(fullpath, 'utf-8').replace(
        /class\s*([A-Z][A-Za-z]+)(\s+extends\s+[A-Za-z.]+)?\s*\{/g, 'var $1 = class $1$2 {');
    vm.runInContext(code, context);
}
loadScript('src/ui/simulations.js');
context.console = console;

const raw = fs.readFileSync(path.resolve(__dirname, '../res/examples/8bit.stc'), 'utf-8');

vm.runInContext(`
    const app = new Application();
    app.haveChanges = false;
    app.showNotice = () => {};
    app.grid = {
        circuit: null, readonly: false,
        monitorOverlay: new MonitorOverlay(app),
        pinsOverlay: new PinsOverlay(app),
        circuitOverlay: { setInstanceId() {}, setLabel() {} },
        simulationOverlay: { setLabel() {} },
        markSimulationRecompiled() {},
        setCircuit(c) { app.grid.circuit = c; },
        trackAction() {},
    };
    app.history = { record() {} };
    app.config.lockSimulation = false;
    app.config.singleStep = false;
    app.config.simulationBackend = 'js';
    app.simulations = new Simulations(app);

    const content = JSON.parse(${JSON.stringify(raw)}.replace(/^loadFiles\\.push\\(\\s*(.+)\\)\\s*$/s, '$1'));
    app.circuits.unserialize(content, null, false, []);
    const root = app.circuits.byLabel('#Tester');
    const sub = app.circuits.byLabel('8-Bit RAM 256b');
    app.grid.setCircuit(root);
    const linkAll = (circuit) => circuit.items.toArray().forEach((i) => { i.grid = app.grid; }); // headless: pretend items are linked
    linkAll(root);
    linkAll(sub);

    const capture = (overlay) => ({ set innerHTML(v) { overlay.__html = v; } });
    const renderMonitor = () => app.grid.monitorOverlay.render(capture(app.grid.monitorOverlay));
    const renderPins = () => app.grid.pinsOverlay.render(capture(app.grid.pinsOverlay));

    // start the simulation rooted at '#Tester' and navigate into the RAM sub-circuit instance
    const sim = app.simulations.select(root, true, true);
    const subInstance = sim.instances.findIndex((i) => i && i.circuit === sub);
    assert(subInstance > 0, 'expected a nested instance');
    sim.reattach(subInstance);

    // add named probes to the root and to the sub-circuit, then recompile
    const rootProbe = new Probe(app, 2000, 2000, 0, 'rootwatch');
    const subProbe = new Probe(app, 2000, 2000, 0, 'subwatch');
    root.addItem(rootProbe);
    sub.addItem(subProbe);
    linkAll(root);
    linkAll(sub);
    app.simulations.markDirty(null);
    sim.checkDirty(true);
    assert(sim.instances[subInstance].circuit === sub, 'instance ids unchanged by the added probes');

    app.grid.monitorOverlay.toggleProbe(rootProbe);
    app.grid.monitorOverlay.toggleProbe(subProbe);
    assert(sim.rootCircuit.simMonitors.length === 2, 'both probes monitored on the simulation root circuit');
    renderMonitor();
    assert(app.grid.monitorOverlay.__html.includes('rootwatch'), 'monitor list shows the root probe');
    assert(app.grid.monitorOverlay.__html.includes('subwatch@' + subInstance), 'monitor list shows the sub-circuit instance suffix');

    // pin an item of the attached sub-circuit instance
    const subItem = [ ...sub.items ].find((i) => i instanceof Component);
    app.grid.pinsOverlay.togglePin(subItem);
    assert(sim.rootCircuit.simPins.length === 1 && sim.rootCircuit.simPins[0].instanceId === subInstance
        && sim.rootCircuit.simPins[0].circuitUid === sub.uid, 'simulation pin stored on the root circuit with the attached instance id');
    renderPins();
    assert(app.grid.pinsOverlay.__html.includes('sub@' + subInstance) || app.grid.pinsOverlay.__html.includes('@' + subInstance),
        'pin row shows the instance context', app.grid.pinsOverlay.__html.slice(0, 160));

    // stopping the simulation must not drop the state, restarting must restore it
    app.simulations.delete(root);
    assert(root.simMonitors.length === 2, 'monitors survive simulation deletion');
    assert(root.simPins.length === 1, 'simulation pins survive simulation deletion');
    renderMonitor();
    assert(app.grid.monitorOverlay.__html === '', 'monitor overlay is empty while not simulating');
    renderPins();
    assert(app.grid.pinsOverlay.__html === '', 'pins of a deleted simulation are not shown');

    const restarted = app.simulations.select(root, true, true);
    assert(restarted.rootCircuit.simMonitors.length === 2, 'monitors restored after restart');
    assert(restarted.rootCircuit.simPins.length === 1, 'simulation pins restored after restart');
    renderMonitor();
    assert(app.grid.monitorOverlay.__html.includes('rootwatch'), 'monitor overlay shows probes after restart');
    renderPins();
    assert(!app.grid.pinsOverlay.__html.includes('pin-sim-only'), 'pins of the attached simulation are not dimmed');

    // detach (the simulation stays live) -> its pins show dimmed and without an unpin affordance
    app.simulations.select(null);
    renderPins();
    assert(app.grid.pinsOverlay.__html.includes('pin-sim-only'), 'simulation-only pin is dimmed while detached');
    assert(!app.grid.pinsOverlay.__html.includes('pin-unpin'), 'simulation-only pin offers no unpin');

    // add a global pin of the same item -> the row becomes undimmed; toggling the global pin away dims
    // it again while the simulation pin remains
    app.grid.setCircuit(sub);
    app.grid.pinsOverlay.togglePin(subItem);
    assert(sub.pins.length === 1 && sub.pins[0] === subItem.gid, 'global pin stored on the containing circuit');
    renderPins();
    assert(!app.grid.pinsOverlay.__html.includes('pin-sim-only'), 'global pin row is undimmed');
    assert(app.grid.pinsOverlay.__html.split('pin-item').length === 2, 'global and simulation pin de-duplicate to one row');
    app.grid.pinsOverlay.togglePin(subItem);
    assert(sub.pins.length === 0, 'global pin toggled away');
    renderPins();
    assert(app.grid.pinsOverlay.__html.includes('pin-sim-only'), 'simulation pin keeps the row, dimmed');
    assert(app.simulations.current === null && app.simulations.all.length === 1, 'simulation still live while detached');

    // monitor/pin state is per simulation: a simulation rooted at the sub-circuit has its own lists
    const subSim = app.simulations.select(sub, true, true);
    assert(subSim.rootCircuit.simMonitors.length === 0, 'a differently rooted simulation has its own monitor list');
    assert(subSim.rootCircuit.simPins.length === 0, 'a differently rooted simulation has its own pin list');
    renderMonitor();
    assert(app.grid.monitorOverlay.__html === '', 'the sub-rooted simulation has no monitored probes of its own');
    app.grid.monitorOverlay.toggleProbe(subProbe);
    renderMonitor();
    assert(app.grid.monitorOverlay.__html.includes('subwatch') && !app.grid.monitorOverlay.__html.includes('rootwatch'),
        'monitoring in the sub-rooted simulation only affects its own list');
    assert(root.simMonitors.length === 2, "the root simulation keeps its own monitor list");

    console.log('smoke_monitor_pin_state: ok');
`, context);

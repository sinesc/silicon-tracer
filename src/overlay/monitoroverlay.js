"use strict";

// Overlay section displaying live probe values from the active simulation. Monitored probes are owned by the
// root circuit of the current simulation (Simulation.rootCircuit.simMonitors), so each simulation has its own
// list and it survives simulation stop/start and save/load. Entries are { circuitUid, gid, instanceId }.
class MonitorOverlay extends Overlay {
    static #MSG_UNNAMED_PROBE = 'Cannot monitor unnamed probe, please set a name';
    static #MSG_NO_SIMULATION = 'Monitoring probes requires a running simulation';
    #lastHtml = undefined;
    #cachedHtml = null;

    // Adds/removes the given probe from the current simulation's monitor list.
    toggleProbe(probe) {
        assert.class(Probe, probe);
        const sim = this.app.simulations.current;
        if (!sim) {
            this.app.showNotice(MonitorOverlay.#MSG_NO_SIMULATION);
            return;
        }
        if (!probe.name) {
            this.app.showNotice(MonitorOverlay.#MSG_UNNAMED_PROBE);
            return;
        }
        const circuit = this.#circuitOf(probe);
        if (!circuit) return;
        // the hovered probe belongs to the attached instance; probes of other circuits fall back to their first instance
        const instanceId = sim.instances[sim.instanceId]?.circuit === circuit
            ? sim.instanceId
            : sim.instances.findIndex((i) => i && i.circuit === circuit);
        if (instanceId < 0) return;
        const list = sim.rootCircuit.simMonitors;
        const idx = list.findIndex((m) => m.circuitUid === circuit.uid && m.gid === probe.gid && m.instanceId === instanceId);
        if (idx >= 0) {
            list.splice(idx, 1);
        } else {
            list.push({ circuitUid: circuit.uid, gid: probe.gid, instanceId });
        }
        this.app.haveChanges = true;
    }

    // Returns the circuit that contains the given item, or null. Items have no back-reference to their
    // circuit, so the grid circuit is only correct when the item is actually displayed on the grid.
    #circuitOf(item) {
        assert.class(GridItem, item);
        const gridCircuit = item.grid?.circuit;
        if (gridCircuit && gridCircuit.itemByGID(item.gid) === item) return gridCircuit;
        for (const circuit of Object.values(this.app.circuits.all)) {
            if (circuit.itemByGID(item.gid) === item) return circuit;
        }
        return null;
    }

    // Adds all instances of the named probe in the current simulation to the list.
    addProbesByName(probeName) {
        assert.string(probeName);
        const sim = this.app.simulations.current;
        if (!sim) {
            this.app.showNotice(MonitorOverlay.#MSG_NO_SIMULATION);
            return;
        }
        if (!probeName) {
            this.app.showNotice(MonitorOverlay.#MSG_UNNAMED_PROBE);
            return;
        }
        const list = sim.rootCircuit.simMonitors;
        const known = new Set(list.map((m) => m.circuitUid + ':' + m.gid + ':' + m.instanceId));
        for (const [ instanceId, { circuit } ] of sim.instances.entries()) {
            const probe = circuit.items.find((i) => i instanceof Probe && i.name === probeName);
            if (probe && !known.has(circuit.uid + ':' + probe.gid + ':' + instanceId)) {
                list.push({ circuitUid: circuit.uid, gid: probe.gid, instanceId });
            }
        }
        this.app.haveChanges = true;
    }

    // Re-validates instance ids and drops entries whose probe is gone for the CURRENT simulation. Other
    // simulations keep their entries until they become current again.
    refresh() {
        const sim = this.app.simulations.current;
        if (!sim) return;
        const root = sim.rootCircuit;
        root.simMonitors = root.simMonitors.filter((entry) => {
            const resolved = this.#resolve(entry, sim);
            if (resolved === null) return false;
            entry.instanceId = resolved.instanceId;
            return true;
        });
    }

    // Resolves a monitor entry of the given simulation to { probe, instanceId, displayName } or null.
    // Does not modify the entry.
    #resolve(entry, sim) {
        if (!sim) return null;
        const circuit = this.app.circuits.byUID(entry.circuitUid);
        const probe = circuit?.itemByGID(entry.gid);
        if (!probe || !(probe instanceof Probe) || !probe.name) return null;
        let instanceId = entry.instanceId;
        if (sim.instances[instanceId]?.circuit !== circuit) {
            instanceId = sim.instances.findIndex((i) => i && i.circuit === circuit); // stale instance hint: fall back to first matching instance
            if (instanceId < 0) return null;
        }
        return { probe, instanceId, displayName: instanceId !== 0 ? `${probe.name}@${instanceId}` : probe.name };
    }

    #buildHtml() {
        const sim = this.app.simulations.current;
        if (!sim) return '';
        // drop entries whose probe is gone and refresh stale instance hints while building the rows
        const rows = [];
        const kept = [];
        for (const entry of sim.rootCircuit.simMonitors) {
            const resolved = this.#resolve(entry, sim);
            if (resolved === null) continue;
            entry.instanceId = resolved.instanceId;
            kept.push(entry);
            rows.push(`<div class="info-details">${escapeHTML(resolved.displayName)}: ${Probe.getDisplayValue(sim.engine, resolved.displayName, resolved.probe.displayFormat)}</div>`);
        }
        sim.rootCircuit.simMonitors = kept;
        if (rows.length === 0) return '';
        return '<div class="info-section">Monitor</div>' + rows.join('');
    }

    dirty() {
        this.#cachedHtml = this.#buildHtml();
        return this.#cachedHtml !== this.#lastHtml;
    }

    render(node) {
        const html = this.#cachedHtml ?? this.#buildHtml();
        this.#cachedHtml = null;
        this.#lastHtml = html;
        node.innerHTML = html;
    }
}

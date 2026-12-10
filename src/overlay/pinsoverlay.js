"use strict";

// Overlay section listing pinned grid items. Pins are either global (owned by the circuit containing the item,
// created while no simulation is attached) or simulation-scoped (owned by the simulation's root circuit,
// created while the item's circuit is the attached simulation instance). Both are persisted in the circuit file.
// While a simulation is attached only that simulation's pins are shown, otherwise the de-duplicated union of all
// global pins and all pins of all live simulations is shown (simulation-only pins are dimmed and not unpinnable).
// Clicking an entry opens the containing circuit on the grid (as the matching simulation instance if part of the
// current simulation), hovering highlights the item if it's currently displayed.
class PinsOverlay extends Overlay {
    #lastHtml = undefined;
    #cachedHtml = null;
    #rendered = []; // entries the currently displayed html was built from, indexed by the DOM data-idx values

    // Adds or removes the given grid item from the pin list. Items are pinned per simulation instance: a
    // Circuit (and its items) backs all instances of a sub-circuit, so the same item can be pinned once per
    // instance.
    togglePin(item) {
        assert.class(GridItem, item);
        if (!item.grid) return;
        const circuit = item.grid.circuit;
        const sim = this.app.simulations.current;
        if (sim && sim.instances[sim.instanceId]?.circuit === circuit) {
            const list = sim.rootCircuit.simPins;
            const idx = list.findIndex((p) => p.circuitUid === circuit.uid && p.gid === item.gid && p.instanceId === sim.instanceId);
            if (idx >= 0) {
                list.splice(idx, 1);
            } else {
                list.push({ circuitUid: circuit.uid, gid: item.gid, instanceId: sim.instanceId });
            }
        } else {
            const idx = circuit.pins.indexOf(item.gid);
            if (idx >= 0) {
                circuit.pins.splice(idx, 1);
            } else {
                circuit.pins.push(item.gid);
                if (sim) this.app.showNotice('Pinned globally, hidden while a simulation is running.');
            }
        }
        this.app.haveChanges = true;
    }

    // Re-validates instance ids of all live simulations' pins and drops entries whose item is gone.
    // Called by Grid.markSimulationRecompiled().
    refresh() {
        for (const sim of this.app.simulations.all) {
            sim.rootCircuit.simPins = sim.rootCircuit.simPins.filter((entry) => {
                const circuit = this.app.circuits.byUID(entry.circuitUid);
                if (!circuit || !circuit.itemByGID(entry.gid)) return false;
                if (sim.instances[entry.instanceId]?.circuit !== circuit) {
                    entry.instanceId = sim.instances.findIndex((i) => i && i.circuit === circuit); // stale instance hint: fall back to first matching instance
                    if (entry.instanceId < 0) return false;
                }
                return true;
            });
        }
    }

    // Returns the entries to display: the current simulation's pins, or the de-duplicated union of global pins
    // and all simulation pins (ignoring instance ids) while no simulation is attached. Each entry has
    // { circuitUid, gid, instanceId, dim } where dim marks a simulation-only pin.
    #entries() {
        const sim = this.app.simulations.current;
        if (sim) return sim.rootCircuit.simPins.map((p) => ({ ...p, dim: false }));
        const seen = new Map();
        const out = [];
        const add = (circuitUid, gid, dim) => {
            const key = circuitUid + ':' + gid;
            const entry = seen.get(key);
            if (entry) {
                entry.dim &&= dim; // a global pin keeps the row undimmed
                return;
            }
            const created = { circuitUid, gid, instanceId: null, dim };
            seen.set(key, created);
            out.push(created);
        };
        for (const circuit of Object.values(this.app.circuits.all)) {
            for (const gid of circuit.pins) add(circuit.uid, gid, false);
        }
        for (const other of this.app.simulations.all) {
            for (const p of other.rootCircuit.simPins) add(p.circuitUid, p.gid, true);
        }
        return out;
    }

    // Resolves an entry to { circuit, item } or null if the circuit or item is gone.
    #resolve(entry) {
        const circuit = this.app.circuits.byUID(entry.circuitUid);
        if (!circuit) return null;
        const item = circuit.itemByGID(entry.gid);
        return item ? { circuit, item } : null;
    }

    // Opens the circuit containing the pinned item on the grid, reattaching the simulation to the matching
    // instance if possible.
    #openPin(entry) {
        assert.object(entry);
        if (!this.#resolve(entry)) return;
        const sim = this.app.simulations.current;
        if (sim) {
            let instanceId = entry.instanceId;
            if (instanceId === null || !sim.instances[instanceId] || sim.instances[instanceId].circuit.uid !== entry.circuitUid) {
                instanceId = sim.instances.findIndex((i) => i && i.circuit.uid === entry.circuitUid);
            }
            if (instanceId >= 0) {
                sim.reattach(instanceId);
                return;
            }
        }
        this.app.circuits.select(entry.circuitUid);
    }

    // Removes the pin of the given entry. Simulation pins are only removable while their simulation is
    // attached; while not simulating only the global pin is removed (a simulation-only entry cannot be removed).
    #unpin(entry) {
        assert.object(entry);
        const sim = this.app.simulations.current;
        if (sim) {
            const list = sim.rootCircuit.simPins;
            const idx = list.findIndex((p) => p.circuitUid === entry.circuitUid && p.gid === entry.gid && p.instanceId === entry.instanceId);
            if (idx >= 0) list.splice(idx, 1);
        } else if (!entry.dim) {
            const circuit = this.app.circuits.byUID(entry.circuitUid);
            const idx = circuit ? circuit.pins.indexOf(entry.gid) : -1;
            if (idx >= 0) circuit.pins.splice(idx, 1);
        } else {
            return; // simulation-only pin, not removable in this view
        }
        this.app.haveChanges = true;
    }

    // Highlights/unhighlights the item of the entry at the given index if it is currently on the grid.
    #setHovered(index, status) {
        const entry = this.#rendered[index];
        if (!entry) return;
        const resolved = this.#resolve(entry);
        if (!resolved || !resolved.item.grid) return;
        if (resolved.item instanceof Component || resolved.item instanceof Wire) {
            resolved.item.highlighted = status;
        }
    }

    // Returns the display label for an item, e.g. "Memory ROM" or "Wire".
    #itemLabel(item) {
        const type = item.typeLabel ?? item.constructor.name;
        const name = item.name ? ` <b>${escapeHTML(item.name)}</b>` : '';
        return `${escapeHTML(type)}${name}`;
    }

    // Returns the display label of the entry's containing circuit/instance, e.g. "ALU@7". Instance suffixes
    // are only meaningful for pins of the attached simulation.
    #contextLabel(entry, circuit) {
        const sim = this.app.simulations.current;
        if (sim && entry.instanceId !== null && entry.instanceId !== 0 && sim.instances[entry.instanceId]?.circuit.uid === entry.circuitUid) {
            return `${escapeHTML(circuit.label)}@${entry.instanceId}`;
        }
        return escapeHTML(circuit.label);
    }

    #buildHtml() {
        // drop global pins whose item no longer exists (simulation pins are pruned by refresh())
        for (const circuit of Object.values(this.app.circuits.all)) {
            if (circuit.pins.length > 0) {
                circuit.pins = circuit.pins.filter((gid) => typeof gid === 'string' && circuit.itemByGID(gid));
            }
        }
        // drop pins whose circuit or item no longer exists
        const entries = this.#entries().filter((entry) => this.#resolve(entry) !== null);
        this.#rendered = entries;
        if (entries.length === 0) return '';
        return '<div class="info-section">Pinned</div>' +
            entries.map((entry, i) => {
                const resolved = this.#resolve(entry);
                const cls = entry.dim ? 'pin-item pin-sim-only' : 'pin-item';
                const unpin = entry.dim ? '' : `<span class="pin-unpin" title="Unpin" data-idx="${i}">&#x2715;</span>`;
                return `<div class="${cls}" data-idx="${i}">${this.#itemLabel(resolved.item)} <span class="pin-context">${this.#contextLabel(entry, resolved.circuit)}</span>${unpin}</div>`;
            }).join('');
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
        node.onclick = (e) => {
            const unpin = e.target.closest('.pin-unpin');
            if (unpin) {
                const idx = Number(unpin.dataset.idx);
                this.#setHovered(idx, false); // clear hover highlight, mouseout won't fire on the removed row
                const entry = this.#rendered[idx];
                if (entry) this.#unpin(entry);
                return;
            }
            const row = e.target.closest('.pin-item');
            if (row && this.#rendered[Number(row.dataset.idx)]) {
                this.#openPin(this.#rendered[Number(row.dataset.idx)]);
            }
        };
        node.onmouseover = (e) => {
            const row = e.target.closest('.pin-item');
            if (row) this.#setHovered(Number(row.dataset.idx), true);
        };
        node.onmouseout = (e) => {
            const row = e.target.closest('.pin-item');
            if (row) this.#setHovered(Number(row.dataset.idx), false);
        };
    }
}

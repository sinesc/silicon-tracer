"use strict";

// Bit extractor. Virtual routing helper that routes selected channels of a bus from d to q.
class BitExtractor extends VirtualComponent {

    static TYPE_LABEL = 'BitExtractor';
    static TYPE_LABEL_LONG = 'Bit extractor';
    static TYPE_DESCRIPTION = 'Routes selected bus channels';

    static INPUT_PORT_NAME = 'd';
    static OUTPUT_PORT_NAME = 'q';

    static MAX_CHANNELS = 256;

    static EDIT_DIALOG = [
        { name: 'channels', label: 'Routed channels', type: 'string', postCheck: (v) => BitExtractor.#parseChannels(v) !== null },
        ...Component.EDIT_DIALOG,
    ];

    #channels;

    constructor(app, x, y, rotation, channels) {
        assert.array(channels, false, (ch) => assert.integer(ch));
        super(app, x, y, rotation, { left: [ BitExtractor.INPUT_PORT_NAME ], right: [ BitExtractor.OUTPUT_PORT_NAME ] }, 'bitextractor');
        this.#channels = channels;
    }

    // Returns the routed d-channel indices, one per q channel (q channel i carries d channel channels[i]).
    get channels() {
        return this.#channels;
    }

    // Serializes the object for writing to disk.
    serialize() {
        return {
            ...super.serialize(),
            '#a': [ this.x, this.y, this.rotation, this.#channels ],
        };
    }

    // Link component to a grid, enabling it to be rendered.
    link(grid) {
        super.link(grid);
        this.element.classList.add('bitextractor');
        this.setHoverMessage(this.inner, `<b>${this.typeLabel}</b>. <i>E</i> Edit, ${Component.HOTKEYS}.`, { type: 'hover' });
    }

    // Returns { title, fields, data } for the edit dialog given a descriptor and defaults.
    static editDialogConfig(_descriptor, defaults = {}) {
        return {
            title: 'Configure bit extractor',
            fields: BitExtractor.EDIT_DIALOG,
            data: {
                channels: defaults.channels ?? '0-7',
                rotation: defaults.rotation ?? 0,
            },
        };
    }

    // Returns the app-level placement defaults relevant to this component descriptor.
    static getPlacementDefaults(app, _descriptor) {
        return app.config.placementDefaults.bitextractor;
    }

    // Handle edit hotkey.
    async onEdit() {
        const { title, fields, data } = BitExtractor.editDialogConfig({}, { channels: BitExtractor.#formatChannels(this.#channels), rotation: this.rotation });
        const config = await dialog(title, fields, data);
        if (config) {
            this.#channels = BitExtractor.#parseChannels(config.channels);
            this.rotation = config.rotation; // needs to be on grid for rotation to properly update x/y/width/height
            this.redraw();
            this.grid.trackAction('Edit bit extractor');
            this.app.config.placementDefaults.bitextractor.channels = config.channels;
            this.app.config.placementDefaults.bitextractor.rotation = config.rotation;
        }
    }

    // Parses a comma-separated channel spec with optional ranges ('0,15,4-7,3') into an array of d-channel
    // indices, one entry per q channel. Returns null if the spec is invalid.
    static #parseChannels(spec) {
        if (typeof spec !== 'string') {
            return null;
        }
        const channels = [];
        for (const token of spec.split(',')) {
            const m = token.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
            if (m === null) {
                return null;
            }
            const from = parseInt(m[1]);
            const to = m[2] !== undefined ? parseInt(m[2]) : from;
            if (from > 1023 || to > 1023 || Math.abs(to - from) + 1 > BitExtractor.MAX_CHANNELS) {
                return null;
            }
            const step = to >= from ? 1 : -1;
            for (let ch = from; ch !== to + step; ch += step) {
                channels.push(ch);
            }
        }
        return channels.length > 0 && channels.length <= BitExtractor.MAX_CHANNELS ? channels : null;
    }

    // Serializes a channel list back into a compact spec string, merging consecutive runs into ranges ('0,3-7,15').
    static #formatChannels(channels) {
        let spec = '';
        for (let i = 0; i < channels.length; ) {
            let j = i;
            while (j + 1 < channels.length && channels[j + 1] === channels[j] + 1) {
                ++j;
            }
            spec += (spec !== '' ? ',' : '') + (i === j ? `${channels[i]}` : `${channels[i]}-${channels[j]}`);
            i = j + 1;
        }
        return spec;
    }

    static fromDescriptor(app, _desc, overrideDefaults = {}) {
        const d = app.config.placementDefaults.bitextractor;
        return (grid, x, y) => grid.addItem(new BitExtractor(
            app,
            x,
            y,
            overrideDefaults.rotation ?? d.rotation,
            BitExtractor.#parseChannels(overrideDefaults.channels ?? d.channels)
        ), false);
    }
}

GridItem.CLASSES['BitExtractor'] = BitExtractor;
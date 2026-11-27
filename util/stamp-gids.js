"use strict";

// Development script that stamps persistent item gids into .stc files.
//
// Item gids are persisted in save files (see GridItem.serialize/unserialize) so that pins and monitored
// probes can reference items across save/load. Files written before that change have no gid keys and their
// items get a fresh random gid on every load, so pins/monitors on them do not survive a reload. This script
// round-trips each circuit through the load/save code, which adds the gid keys.
//
// Note: the round trip also re-sorts items by position and recomputes the informational '_group' keys, so
// the files change more than just by the added gids.

const fs = require('fs');
const path = require('path');
const { context } = require('../test/lib/runner.js');

const USAGE = `Usage: node util/stamp-gids.js <file.stc> [file.stc ...]
  Rewrites each file in place with persistent item gids added to every circuit item.`;

const args = process.argv.slice(2);
if (args.includes('--help') || args.length === 0) {
    console.log(USAGE);
    process.exit(args.includes('--help') ? 0 : 1);
}

for (const arg of args) {
    const filePath = path.resolve(process.cwd(), arg);
    const text = fs.readFileSync(filePath, 'utf-8');
    const stamped = context._stampGids(text);
    const json = JSON.stringify(stamped, null, '\t');
    fs.writeFileSync(filePath, `loadFiles.push(\n${json}\n)\n`);
    const items = stamped.circuits.reduce((n, c) => n + c.data.length, 0);
    const missing = stamped.circuits.some((c) => c.data.some((i) => typeof i.gid !== 'string'));
    console.log(`${arg}: ${stamped.circuits.length} circuits, ${items} items${missing ? ' - WARNING: items without gid!' : ''}`);
}

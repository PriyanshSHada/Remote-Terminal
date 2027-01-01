'use strict';
// Apply the maintained desktop screen-control sources to an extracted agent.
const fs = require('node:fs');
const path = require('node:path');
const source = __dirname;
const target = path.resolve(process.argv[2] || path.join(source, 'agent-unpacked'));
const signalr = path.join(target, 'dist', 'signalr');
if (!fs.existsSync(path.join(signalr, 'agent-connection.js'))) throw new Error(`Not an extracted desktop agent: ${target}`);
for (const file of ['agent-connection.js', 'screen-share.js', 'screen-input-linux.py', 'screen-input-windows.ps1', 'screen-wayland.py']) {
  fs.copyFileSync(path.join(source, file), path.join(signalr, file));
}
console.log(`Screen-control sources installed in ${signalr}`);

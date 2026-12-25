"use strict";
// Extract the installed Electron archive into a new working directory.
const fs = require("node:fs");
const path = require("node:path");
const source = process.argv[2];
const destination = process.argv[3];
if (!source || !destination || fs.existsSync(destination)) {
  throw new Error("Usage: node extract-agent.js <app.asar> <new-directory>");
}
const fd = fs.openSync(source, "r");
const prefix = Buffer.alloc(16);
fs.readSync(fd, prefix, 0, prefix.length, 0);
const headerSize = prefix.readUInt32LE(4);
const jsonSize = prefix.readUInt32LE(12);
if (prefix.readUInt32LE(0) !== 4 || jsonSize > headerSize || headerSize > 16 * 1024 * 1024) throw new Error("Invalid ASAR header");
const header = Buffer.alloc(jsonSize);
fs.readSync(fd, header, 0, jsonSize, 16);
const tree = JSON.parse(header.toString("utf8"));
const dataStart = 8 + headerSize;
fs.mkdirSync(destination);
function extract(entries, parent) {
  for (const [name, entry] of Object.entries(entries)) {
    if (name === "." || name === ".." || name.includes("/") || name.includes("\\")) throw new Error("Unsafe archive path");
    const target = path.join(parent, name);
    if (entry.files) { fs.mkdirSync(target); extract(entry.files, target); continue; }
    if (entry.link || entry.unpacked || !Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error(`Unsupported entry: ${target}`);
    const offset = Number(entry.offset);
    if (!Number.isSafeInteger(offset) || offset < 0 || entry.size > 100 * 1024 * 1024) throw new Error(`Invalid entry: ${target}`);
    const data = Buffer.alloc(entry.size);
    if (fs.readSync(fd, data, 0, data.length, dataStart + offset) !== data.length) throw new Error(`Truncated entry: ${target}`);
    fs.writeFileSync(target, data, { mode: entry.executable ? 0o755 : 0o644, flag: "wx" });
  }
}
extract(tree.files, destination);
fs.closeSync(fd);
console.log(`Extracted agent to ${destination}`);

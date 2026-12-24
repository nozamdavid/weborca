#!/usr/bin/env node
/**
 * @file pack_profiles.mjs
 * Packs OrcaSlicer vendor profiles and runtime resources into JSON bundles.
 *
 * Usage:
 *   node wasm/web/tools/pack_profiles.mjs <repoRoot> <outDir> [Vendor ...]
 *
 * Without vendor names it packs all of them and removes what an earlier pack left in <outDir>/profiles.
 */

import fs from 'node:fs';
import path from 'node:path';

function usage() {
  console.error('Usage: node pack_profiles.mjs <repoRoot> <outDir> [Vendor ...]');
  process.exit(1);
}

const args = process.argv.slice(2);
if (args.length < 2) {
  usage();
}

const repoRoot = path.resolve(args[0]);
const outDir = path.resolve(args[1]);
const specifiedVendors = args.slice(2);

const profilesDir = path.join(repoRoot, 'resources', 'profiles');
const resourcesDir = path.join(repoRoot, 'resources');
const profilesOutDir = path.join(outDir, 'profiles');

if (!fs.existsSync(profilesDir)) {
  console.error(`Error: profiles directory not found at ${profilesDir}`);
  process.exit(1);
}

const isVendorName = name => /^(?!\.\.?$)[^/\\]+$/.test(name);
if (!specifiedVendors.every(isVendorName)) {
  console.error(`Error: a vendor is the name of a folder in ${profilesDir}, without a path`);
  process.exit(1);
}

// The pack overwrites and removes files, so neither the output nor a link in it may lead to files of someone else.
function resolveLinks(target) {
  return fs.existsSync(target) ? fs.realpathSync(target) : path.join(resolveLinks(path.dirname(target)), path.basename(target));
}
const [from, to] = [profilesDir, profilesOutDir].map(dir => resolveLinks(dir) + path.sep);
if (from.startsWith(to) || to.startsWith(from)) {
  console.error(`Error: ${profilesOutDir} overlaps the source profiles in ${profilesDir}; choose another output directory`);
  process.exit(1);
}

const isLink = target => fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink();
if (isLink(outDir) || isLink(profilesOutDir)
  || (fs.existsSync(profilesOutDir) && fs.readdirSync(profilesOutDir, { recursive: true, withFileTypes: true }).some(entry => entry.isSymbolicLink()))) {
  console.error(`Error: ${profilesOutDir} is a link or contains one; choose another output directory`);
  process.exit(1);
}

fs.mkdirSync(profilesOutDir, { recursive: true });

function walkFiles(dir) {
  let results = [];
  if (!fs.existsSync(dir)) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (ent.isFile()) {
      results.push(full);
    }
  }
  return results;
}

// Tests and dev servers read these files while another process packs them again, so swap in finished files.
const written = new Set();
function replaceFile(target, write) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  write(`${target}.${process.pid}.tmp`);
  fs.renameSync(`${target}.${process.pid}.tmp`, target);
  written.add(target);
}
function writeText(target, text) {
  replaceFile(target, temporary => fs.writeFileSync(temporary, text, 'utf8'));
}
function copyFile(source, target) {
  replaceFile(target, temporary => fs.copyFileSync(source, temporary));
}

// Determine vendor list
let vendorList = [];
if (specifiedVendors.length > 0) {
  vendorList = specifiedVendors;
} else {
  const entries = fs.readdirSync(profilesDir, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.isDirectory()) {
      const vendorName = ent.name;
      const rootJson = path.join(profilesDir, `${vendorName}.json`);
      if (fs.existsSync(rootJson)) {
        vendorList.push(vendorName);
      }
    }
  }
  vendorList.sort();
}

const indexFile = path.join(profilesOutDir, 'index.json');
const earlierEntries = fs.existsSync(indexFile) ? JSON.parse(fs.readFileSync(indexFile, 'utf8')) : [];
// A pack of some vendors keeps the entries of the others.
const indexEntries = specifiedVendors.length > 0 ? earlierEntries.filter(({ name }) => !vendorList.includes(name)) : [];

// Pack each vendor
for (const vendor of vendorList) {
  const bundle = {
    vendor,
    files: {}
  };

  const rootJsonPath = path.join(profilesDir, `${vendor}.json`);
  if (fs.existsSync(rootJsonPath)) {
    bundle.files[`${vendor}.json`] = fs.readFileSync(rootJsonPath, 'utf8');
  } else {
    console.warn(`Warning: missing root profile ${vendor}.json`);
  }

  const vendorSubdir = path.join(profilesDir, vendor);
  const subFiles = walkFiles(vendorSubdir);
  for (const file of subFiles) {
    const relPath = path.relative(profilesDir, file).replace(/\\/g, '/');
    if (file.endsWith('.json')) bundle.files[relPath] = fs.readFileSync(file, 'utf8');
    else if (/\.(stl|svg|png|jpg|jpeg)$/i.test(file) && !file.endsWith('_cover.png')) {
      const assetPath = path.join(profilesOutDir, 'assets', relPath);
      copyFile(file, assetPath);
    }
  }

  // Printer pictures shown when adding a printer: profiles/covers/<vendor>/<model>_cover.png
  const coversOut = path.join(profilesOutDir, 'covers', vendor);
  for (const file of subFiles) {
    if (!file.endsWith('_cover.png')) continue;
    copyFile(file, path.join(coversOut, path.basename(file)));
  }

  const bundleJson = JSON.stringify(bundle);
  const outFile = path.join(profilesOutDir, `${vendor}.json`);
  writeText(outFile, bundleJson);

  const byteLength = Buffer.byteLength(bundleJson, 'utf8');
  indexEntries.push({
    name: vendor,
    bytes: byteLength
  });
}

// Write profiles/index.json
indexEntries.sort((a, b) => a.name.localeCompare(b.name));
const indexJson = JSON.stringify(indexEntries, null, 2);
writeText(indexFile, indexJson);

// Pack resources (resources/info/**)
const infoDir = path.join(resourcesDir, 'info');
const infoFiles = walkFiles(infoDir);
const resourcesBundle = {
  vendor: 'resources',
  files: {}
};

for (const file of infoFiles) {
  const relPath = path.relative(resourcesDir, file).replace(/\\/g, '/');
  resourcesBundle.files[relPath] = fs.readFileSync(file, 'utf8');
}

const resourcesJson = JSON.stringify(resourcesBundle);
writeText(path.join(outDir, 'resources.json'), resourcesJson);
// Also write into profiles/ directory for flexible hosting
writeText(path.join(profilesOutDir, 'resources.json'), resourcesJson);

// A vendor or picture that is gone from the source must not stay in a reused folder. The index of the earlier pack
// tells which files it wrote. Anything else there belongs to someone else.
if (specifiedVendors.length === 0) {
  for (const vendor of earlierEntries.map(({ name }) => name).filter(isVendorName)) {
    const pictures = ['covers', 'assets'].flatMap(folder => walkFiles(path.join(profilesOutDir, folder, vendor)));
    for (const file of [path.join(profilesOutDir, `${vendor}.json`), ...pictures]) {
      if (!written.has(file) && !file.endsWith('.tmp')) fs.rmSync(file, { force: true });
    }
  }
}

console.log(`Successfully packed ${vendorList.length} vendor(s) and resources bundle to ${outDir}`);

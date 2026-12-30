// Regenerate after updating native/Cargo.lock. No downloads after cargo fetch.
import {execFileSync} from 'node:child_process';
import {readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';

const cwd = import.meta.dirname;
const {packages} = JSON.parse(execFileSync('cargo', [
  'metadata','--locked','--offline','--format-version','1','--filter-platform','aarch64-linux-android',
  // What only the app of one game has is listed too.
  '--features','network'
], {cwd,encoding:'utf8',maxBuffer:32*1024*1024}));
const dirOf = pkg => dirname(pkg.manifest_path);
const read = (...path) => readFileSync(join(...path),'utf8').replace(/\r\n?/g,'\n').replace(/[ \t]+$/gm,'').trim();
const apache = read(dirOf(packages.find(p=>p.name==='wgpu-core')), 'LICENSE.APACHE');
const pocket = read(dirOf(packages.find(p=>p.name==='pocket-guest-jsc')), '../../LICENSE');
const ids = new Map();
const index = [];
const key = p => p.name+' '+p.version;
for (const pkg of packages.sort((a,b) => key(a)<key(b) ? -1 : key(a)>key(b) ? 1 : 0)) {
  const dir = dirOf(pkg);
  const documents = new Set();
  function add(text) {
    if (!ids.has(text)) ids.set(text, '[' + (ids.size + 1) + ']');
    documents.add(ids.get(text));
  }
  if (pkg.license.includes('Apache-2.0')) add(apache);
  // Some published crates contain a textual pointer to a workspace license
  // instead of a file. Use the Apache grant for those dual-licensed crates.
  for (const file of readdirSync(dir,{withFileTypes:true}).filter(f=>f.isFile()).map(f=>f.name).sort()) {
    if (!/^(license|copying|authors|copyright|notices?)(?:$|[-.](?!mjs$))/i.test(file)) continue;
    if (/^license-gpl/i.test(file) && pkg.license.startsWith('Apache-2.0 OR ')) continue;
    const text = read(dir,file);
    if (text.startsWith('../LICENSE') && pkg.license.includes('Apache-2.0')) continue;
    if (/^license[.-]apache/i.test(file) && pkg.license.includes('Apache-2.0')
        && !/Copyright[^\n]*[0-9]{4}/i.test(text)) continue;
    add(text);
  }
  if (pkg.name.startsWith('threert-')) add(read(cwd,'../../LICENSE'));
  if (pkg.name.startsWith('pocket-')) add(pocket);
  if (pkg.license === 'MPL-2.0') add(read(cwd,'../tools/jsc/notices/MPL-2.0.txt'));
  if (pkg.license === 'CC0-1.0') documents.add('CC0-1.0.txt');
  // Two crates of one repository; only the other carries the license.
  if (pkg.name === 'alloc-stdlib') add(read(dirOf(packages.find(p=>p.name==='alloc-no-stdlib')),'LICENSE'));
  if (pkg.name === 'web-audio-api') add(read(dir,'resources/LICENSE-Composite.txt'));
  // The lists of font families (both files are copied beside this one by android/build.ts).
  if (pkg.name === 'threert-canvas2d-core') documents.add('CHROMIUM.txt');
  // The bindings, the library they download and what is linked into it.
  if (pkg.name === 'skia-safe' || pkg.name === 'skia-bindings') documents.add('SKIA.txt');
  if (key(pkg) === 'taffy 0.11.0') documents.add('taffy-0.11.0.txt');
  if (key(pkg) === 'wuff 0.2.10') documents.add('wuff-0.2.10-MIT.txt');
  if (pkg.name === 'meshopt') {
    if (pkg.version !== '0.7.0') throw Error('Review licenses after upgrading meshopt');
    documents.add('meshopt-0.7.0-MIT.txt');
    const header = read(dir,'vendor/src/meshoptimizer.h');
    if (!header.includes('MESHOPTIMIZER_VERSION 1030')) throw Error('Review bundled meshoptimizer version');
    const notice = header.slice(header.lastIndexOf('/**')).replace(/^\/\*\*\n|\n \*\/$/g,'').replace(/^ \* ?/gm,'');
    if (!notice.includes('Copyright (c) 2016-2026 Arseny Kapoulkine')) throw Error('Missing meshoptimizer license');
    add(notice);
  }
  if (!documents.size) throw Error('Missing license for ' + key(pkg));
  const source = pkg.source?.startsWith('registry+') ?
    'https://crates.io/crates/'+pkg.name+'/'+pkg.version : pkg.repository || 'ThreeRT';
  index.push(key(pkg)+'    '+pkg.license+'    '+[...documents].join(', ')+'\n    '+source);
}
const out = [
  'ThreeRT Android native dependency notices',
  'The index includes Rust build dependencies for aarch64-linux-android. It lists',
  'upstream license declarations and references to the accompanying texts.',
  'For Apache-2.0 OR GPL-2.0-only, this build uses the Apache-2.0 option.',
  'See NOTICE.txt for changes, additional sources and embedded native code.',
  '', index.join('\n'), '',
  ...[...ids].map(([text,id]) => id+'\n'+text+'\n')
].join('\n');
const file = join(cwd,'licenses/Rust.txt');
if (process.argv.includes('--check')) {
  if (readFileSync(file,'utf8') !== out) throw Error('Regenerate with node android/native/notices.mjs');
} else writeFileSync(file,out);
console.log('Native notices cover '+packages.length+' packages and '+ids.size+' shared texts.');

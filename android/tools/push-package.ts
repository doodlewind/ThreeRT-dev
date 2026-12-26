// Put a built package (`threert package`) on a device's development build, without publishing it:
//   node android/tools/push-package.ts <package folder> [--repo threert/EdinburghRT] [--app dev.threert.play] [-s serial]
//   adb shell am start -n dev.threert.play/.MainActivity --es game <slug> --ez offline true
// A repository the app has never seen is added to its library, with the fields of the package. Stop the app first.
// Only files the device does not have yet are sent; the app checks nothing it did not download itself, so this does.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    repo: { type: 'string', default: 'threert/EdinburghRT' },
    app: { type: 'string', default: 'dev.threert.play' },
    serial: { type: 'string', short: 's' },
  },
});
const APP = values.app;
const dir = positionals[0] && resolve(positionals[0]);
if (!dir) throw new Error('Pass the folder that has files.json');
const adb = (...args: string[]) =>
  execFileSync('adb', [...(values.serial ? ['-s', values.serial] : []), ...args], { encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'] });
const app = (command: string) => adb('shell', `run-as ${APP} sh -c '${command}'`);
const plan = JSON.parse(readFileSync(join(dir, 'files.json'), 'utf8')) as
  { files: Record<string, { bytes: number; sha256: string }>; [field: string]: unknown };
/** Projects.stored(): the library's own list, a string in the app's preferences. */
function list(remote: string) {
  const file = 'shared_prefs/projects.xml', found = app(`cat ${file} 2>/dev/null || true`);
  const xml = found.includes('<map') ? found.replace(/<map\s*\/>/, '<map>\n</map>') : "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n</map>\n";
  const entry = /<string name="manifests">([^<]*)<\/string>/, text = entry.exec(xml)?.[1] ?? '{}';
  const known = JSON.parse(text.replace(/&(quot|apos|lt|gt|amp);/g, (_, k: string) => ({ quot: '"', apos: "'", lt: '<', gt: '>', amp: '&' })[k]!));
  if (known[values.repo]) return;
  const fields = ['name', 'description', 'version', 'build', 'renderer', 'resolution', 'input', 'controls', 'guide', 'companion'];
  // The address is never used: the files are here already.
  known[values.repo] = { package: 'https://package.invalid/', ...Object.fromEntries(fields.filter((k) => plan[k] !== undefined).map((k) => [k, plan[k]])) };
  const line = `<string name="manifests">${JSON.stringify(known).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)}</string>`;
  const local = join(stage, 'projects.xml');
  writeFileSync(local, entry.test(xml) ? xml.replace(entry, () => line) : xml.replace('</map>', () => `    ${line}\n</map>`));
  adb('push', local, `${remote}/projects.xml`);
  app(`mkdir -p shared_prefs && cp ${remote}/projects.xml ${file}`);
  console.log(`${values.repo}: added to the library`);
}
app('mkdir -p files/packages/blobs');
const have = new Set(app('ls files/packages/blobs').split(/\s+/));
const stage = mkdtempSync(join(tmpdir(), 'push-package-'));
const remote = '/data/local/tmp/push-package';
try {
  let sent = 0;
  adb('shell', `rm -rf ${remote}; mkdir -p ${remote}`);
  for (const [path, { bytes, sha256 }] of Object.entries(plan.files)) {
    if (have.has(sha256)) continue;
    have.add(sha256);
    const file = join(dir, path);
    if (statSync(file).size !== bytes || createHash('sha256').update(readFileSync(file)).digest('hex') !== sha256)
      throw new Error(`${path} does not match files.json`);
    symlinkSync(file, join(stage, sha256));
    adb('push', join(stage, sha256), `${remote}/${sha256}`);
    app(`cp ${remote}/${sha256} files/packages/blobs/${sha256}.part && mv files/packages/blobs/${sha256}.part files/packages/blobs/${sha256}`);
    adb('shell', `rm ${remote}/${sha256}`);
    sent += bytes;
  }
  const name = values.repo.replaceAll('/', '_') + '.files.json';
  adb('push', join(dir, 'files.json'), `${remote}/${name}`);
  app(`cp ${remote}/${name} files/packages/${name}`);
  list(remote);
  console.log(`${values.repo}: ${Object.keys(plan.files).length} files, sent ${(sent / 1048576).toFixed(1)} MiB`);
} finally {
  rmSync(stage, { recursive: true, force: true });
  adb('shell', `rm -rf ${remote}`);
}

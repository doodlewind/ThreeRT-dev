// The USB guest goes through the existing A/B loader. Only the distinct,
// driver-free EDINRT001 application is packaged for installation.
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { assets, json, sha256 } from './assets.ts'
import { devkit, pocket, out, root, title, standaloneTitle } from './paths.ts'

const mode = Bun.argv[2] ?? 'usb'
if (!['usb', 'compiler', 'vpk', 'film'].includes(mode) || Bun.argv.length > 3)
  throw Error('Usage: bun vita/build.ts [usb|compiler|vpk|film]')
const usbMode = mode !== 'vpk'
const compiler = mode === 'compiler'
const aot = Bun.spawn(['bun', join(import.meta.dir, 'aot/build.ts')], {
  cwd: root,
  stdout: 'inherit',
  stderr: 'inherit',
})
if ((await aot.exited) !== 0) throw Error('Could not build the tsn gameplay archive')
const id = usbMode ? title : standaloneTitle
const buildId = randomBytes(16).toString('hex')
const { POCKET_PROFILES } = await import(join(pocket, 'hosts/index.ts'))
const { buildVitaProgram } = await import(join(pocket, 'tools/vita.ts'))
const sdk = process.env.VITASDK || join(homedir(), 'vitasdk')
const exe = process.platform === 'win32' ? '.exe' : ''
const python = process.env.PYTHON || (exe ? 'python' : 'python3')
const scratch = join(out, 'build')
mkdirSync(scratch, { recursive: true })
const usb = usbMode ? await (await import(join(devkit, 'vita/tools/vita-usb.ts'))).prepareVitaUsb() : undefined
const files = usbMode ? [] : assets()
const build = mkdtempSync(join(scratch, mode + '-'))

async function standalone(eboot: string) {
  const { packageVitaVpk } = await import(join(pocket, 'tools/vita-package.ts'))
  const stage = join(build, 'app')
  const sfo = join(build, 'param.sfo')
  const output = join(out, 'EdinburghRT.vpk')
  const contents = join(stage, 'assets')
  mkdirSync(contents, { recursive: true })
  for (const name of files) copyFileSync(join(out, name), join(contents, name))
  cpSync(join(import.meta.dir, 'sce_sys'), join(stage, 'sce_sys'), { recursive: true })
  const notices = join(stage, 'notices')
  cpSync(join(root, 'notices'), notices, { recursive: true })
  copyFileSync(join(import.meta.dir, 'NOTICE.txt'), join(notices, 'Vita.txt'))
  copyFileSync(join(pocket, 'LICENSE'), join(notices, 'PocketJS.txt'))
  for (const name of ['LICENSE-MIT', 'LICENSE-APACHE', 'THIRD_PARTY_NOTICES.md']) {
    copyFileSync(join(out, 'aot', name), join(notices, 'tsn-' + name))
  }
  for (const [library, license] of [
    ['libregexp', 'LICENSE'],
    ['llhttp', 'LICENSE-MIT'],
  ] as const) {
    copyFileSync(join(out, 'aot/tsn/rt/third_party', library, license), join(notices, 'tsn-' + library + '.txt'))
  }
  const child = Bun.spawn(
    [
      join(sdk, 'bin/vita-mksfoex' + exe),
      '-d',
      'ATTRIBUTE2=12',
      '-s',
      'APP_VER=02.10',
      '-s',
      'VERSION=02.10',
      '-s',
      'TITLE_ID=' + standaloneTitle,
      'EdinburghRT',
      sfo,
    ],
    { stderr: 'inherit', stdout: 'inherit' },
  )
  if ((await child.exited) !== 0) throw Error('Could not generate Vita metadata')
  await packageVitaVpk({ tool: join(sdk, 'bin/vita-pack-vpk' + exe), sfo, eboot, output, applicationAssets: stage })
  const verify = Bun.spawn([python, join(import.meta.dir, 'verify.py'), output, eboot], {
    stderr: 'inherit',
    stdout: 'inherit',
  })
  if ((await verify.exited) !== 0) throw Error('VPK validation failed')
  writeFileSync(output + '.sha256', sha256(readFileSync(output)) + '  EdinburghRT.vpk\n')
  console.log(output)
}

try {
  const program = await buildVitaProgram({
    program: {
      directory: import.meta.dir,
      package: 'edinburgh-vita',
      unsafe: usbMode,
      env: usbMode
        ? {
            POCKET_DEVKIT_ROOT: devkit,
            POCKETJS_VITA_TITLE_ID: id,
            POCKETJS_NATIVE_BUILD: buildId,
            POCKETJS_VITA_USB_STUB_DIR: usb.stubDir,
          }
        : {},
    },
    profile: POCKET_PROFILES.vita,
    projectRoot: pocket,
    titleId: id,
    cargoArgs: [
      '--release',
      '--locked',
      ...(usbMode ? ['--features', compiler ? 'compiler' : mode === 'film' ? 'film' : 'usb'] : []),
    ],
    outputDirectory: build,
    packageDirectory: build,
  })
  if (usbMode) {
    const name = compiler ? 'compiler' : 'edinburgh'
    const self = name + '.self'
    copyFileSync(program.self, join(out, self))
    const bytes = readFileSync(program.self)
    writeFileSync(
      join(out, name + '.runtime.json'),
      json({
        version: 1,
        titleId: title,
        output: name,
        nativeBuild: buildId,
        self,
        selfSha256: sha256(bytes),
        selfBytes: bytes.length,
        profileHash: program.profileHash,
        usbDriver: usb.fingerprint,
      }),
    )
    console.log(name, buildId, bytes.length, 'bytes')
  } else await standalone(program.self)
} finally {
  // Discard the toolchain's generic runtime bubble, which lacks the scene.
  rmSync(build, { recursive: true, force: true })
}

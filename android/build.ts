// Builds a single arm64 APK using the Android SDK and the workspace's Rust toolchain.
// Run from any directory with Node 24; neither Android Studio nor a global Gradle is needed.
import { build, type BuildOptions } from 'esbuild';
import { catalogEntry } from '../tools/renderer-entry.ts';
import { threeGlobals } from '../cli/src/bundle.ts';
import { APP_ICON, entryDigest, nativeHostDigest } from '../cli/src/manifest.ts';
import { rendererPreference } from '../runtime/js/core/requirements.ts';
import { nativeThree } from './tools/three-plugin.ts';
import { workerRuntime } from '../tools/worker-runtime.ts';
import { readSources } from './catalog/sources.ts';
import { entriesLock, readPlan } from './tools/plan-cache.ts';
import { manifestToCatalogGame, type ThreeRTManifest } from './catalog/manifest.ts';
import { validateInput } from './catalog/capabilities.ts';
import { checkTouchEvidence } from './catalog/touch-evidence.ts';
import { mkdirSync, cpSync, readFileSync, writeFileSync, copyFileSync, existsSync, rmSync, readdirSync, createReadStream, statSync } from 'node:fs';
import { referenceNoise } from './tools/materialx.ts';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import { homedir } from 'node:os';

const root = import.meta.dirname;
// --build-dir: where intermediate files go (the iOS build reuses the JS bundles).
const buildDir = process.argv.indexOf('--build-dir');
const out = resolve(buildDir>1?process.argv[buildDir+1]:resolve(root, '../out/android'));
const cache = process.env.THREERT_ANDROID_HOME ?? join(homedir(), '.cache/threert-android');
const sdk = process.env.ANDROID_HOME;
const ndk = process.env.ANDROID_NDK_HOME ?? join(cache,'ndk');
const tool = process.env.ANDROID_BUILD_TOOLS ?? (sdk ? join(sdk,'build-tools/35.0.0') : join(cache,'build-tools/android-15'));
const jar = process.env.ANDROID_JAR ?? join(sdk ? join(sdk,'platforms') : join(cache,'platform'), 'android-35/android.jar');
const jdk = process.env.JAVA_HOME ?? join(cache,'jdk/Contents/Home');
const pre = join(ndk,'toolchains/llvm/prebuilt',process.platform==='darwin'?'darwin-x86_64':'linux-x86_64');
const jsc = process.env.THREERT_JSC_LIB_DIR ?? join(cache,'modern/oven-groups');
const bin = join(jdk,'bin');
const flags = new Set(process.argv.slice(2));
const preview = flags.has('--preview');
const option = (name:string)=>{const i=process.argv.indexOf(name);return i>1?process.argv[i+1]:undefined;};
// --distribution --version X.Y.Z [--build N]: the published app (threert.dev/download) — id dev.threert.android,
// the release profile, signed with the release keystore the published 0.4–0.5 APKs were signed with, so it
// updates them in place. The keystore and its properties file (storePassword, keyAlias, keyPassword) default to
// ~/.config/threert-platform/android-release.{jks,properties}; THREERT_ANDROID_KEYSTORE and
// THREERT_ANDROID_KEYSTORE_PROPERTIES override them. The version is the release's; nothing here chooses one.
const distribution = flags.has('--distribution');
const version = option('--version');
if (distribution && (!version || !/^\d+\.\d+\.\d+$/.test(version))) throw Error('--distribution needs --version X.Y.Z');
// Version codes as the 0.4–0.5 releases had them: 0.5.3 was 5003.
const versionCode = version ? Number(option('--build') ?? (([a,b,c])=>a*100000+b*1000+c)(version.split('.').map(Number))) : undefined;
if (distribution && !(versionCode! > 5003)) throw Error(`version code ${versionCode} must be above the published 0.5.3's 5003`);
const apkName = distribution ? `ThreeRT-${version}-android-arm64.apk` : preview ? 'ThreeRT-Preview.apk' : 'ThreeRT.apk';
const profile = flags.has('--release')||distribution?'release':'device';
// --app <dir>: one packaged game instead of the library (cli/README.md). The
// folder is what `threert bundle` stages: game.js, app.json and the game's files.
// A game with a page comes as `threert package` makes it, with app.json beside
// files.json, and runs as a project's package does in the library.
const appDir = option('--app');
const app = appDir ? JSON.parse(readFileSync(join(appDir,'app.json'),'utf8')) : null;
const packaged = !!app && existsSync(join(appDir!,'files.json'));
const traced = !app || packaged && JSON.parse(readFileSync(join(appDir!,'files.json'),'utf8')).renderer === 'hybrid';
if (app && !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(app.id)) throw Error('app.json: id must be a reverse-DNS name');
if (app && preview) throw Error('--app and --preview are separate builds');
if (distribution && (app || preview)) throw Error('--distribution builds the library app');
const roster = app ? undefined : readSources();
const requirements = roster?.catalog.games.flatMap(game => game.rendererRequirements ? [game.rendererRequirements] : []) ?? [];
const env = {...process.env, JAVA_HOME:jdk, PATH:bin+':'+process.env.PATH,
  CC_aarch64_linux_android:join(pre,'bin/aarch64-linux-android29-clang'),
  CXX_aarch64_linux_android:join(pre,'bin/aarch64-linux-android29-clang++'),
  AR_aarch64_linux_android:join(pre,'bin/llvm-ar'),
  THREERT_JSC_LIB_DIR:jsc, CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER:join(pre,'bin/aarch64-linux-android29-clang'),
  CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS:'--cfg pocket_guest_jsc_linux'};
const exec = (s:string, ...args:string[])=>execFileSync(s,args,{cwd:out,env,stdio:'inherit'});
const fresh=(dir:string)=>{const path=join(out,dir);rmSync(path,{recursive:true,force:true});mkdirSync(path,{recursive:true});return path;};
const assets=fresh('assets');
const noiseLibrary=JSON.stringify(referenceNoise());
// Names the page runtime in a compatibility report (docs/DIAGNOSTICS.md). A source archive has no git: then it is empty.
const commit=(()=>{
  const git=(...args:string[])=>execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
  try{return git('rev-parse','--short=10','HEAD')+(git('status','--porcelain','--untracked-files=no')?'+':'');}catch{return '';}
})();
const js=async (file:string,entry:string|null,{define={},...extra}:BuildOptions={})=>{
  await build({...(entry ? {entryPoints:[join(root,entry)]} : {}),outfile:join(assets,file+'.js'),bundle:true,
    legalComments:'external', minify:!flags.has('--debug-js'), target:'es2019',
    format:'iife', platform:'browser', define:{__THREERT_NOISE_LIBRARY__:noiseLibrary,__THREERT_COMMIT__:JSON.stringify(commit),__ANDROID_HOST__:'true',__DEVELOPMENT__:String(profile==='device'),'process.env.NODE_ENV':'"production"',...define},...extra});
};
// A packaged game needs only the runtime and three.js; the library, the hosted
// player and the benchmark reference stay out of its APK.
await Promise.all([
  js('runtime','runtime/boot.ts',{define:await workerRuntime()}),
  js('three','runtime/three.ts',{plugins:[nativeThree()]}),
  ...(app&&!packaged&&!app.controls&&!app.trial?[]:[js('pad','catalog/pad.ts')]),
  // What plays a project's package, with ThreeRT's ray traced lighting for "renderer": "hybrid" (docs/PROJECTS.md).
  ...(app&&!packaged?[]:[js('hud','runtime/hud.ts')]),
  ...(traced?[js('three-hybrid','runtime/three-hybrid.ts',{plugins:[nativeThree()],target:'es2020'})]:[]),
  ...(app?packaged?[js('player','catalog/player.ts')]:[]:[
    js('ui','ui/index.ts',{target:'es2019'}),
    requirements.length ? js('player',null,{plugins:[threeGlobals({allowHostSources:true})],stdin:{
      resolveDir:root,contents:catalogEntry(join(root,'catalog/player.ts'),requirements),
    }}) : js('player','catalog/player.ts'),
    ...(profile==='device'?[js('phases','bench/phases.ts'),js('reference','bench/reference.ts'),js('three-reference','runtime/three.ts'),
      js('portable','bench/portable.ts',{define:{__ANDROID_HOST__:'false',__DEVELOPMENT__:'true'}})]:[]),
    js('showcase','runtime/showcase.ts'),
  ]),
]);
const rustNotices=join(root,'native/licenses');
if(existsSync(rustNotices))cpSync(rustNotices,join(assets,'licenses/native'),{recursive:true});
for(const file of ['SKIA.txt','CHROMIUM.txt'])copyFileSync(join(root,'../runtime/crates/canvas2d-core/licenses',file),join(assets,'licenses/native',file));
const notices=join(root,'tools/jsc/notices');
if(existsSync(notices))cpSync(notices,join(assets,'licenses/jsc'),{recursive:true});
for(const source of ['locked_arrays.c','run_loop.c'])copyFileSync(join(root,'tools/jsc',source),join(assets,'licenses/jsc',source));
if(app){
  // The game's folder is served at https://app.threert.local/ (Bundled.java).
  cpSync(appDir!,join(assets,'app'),{recursive:true});
  if(!existsSync(join(assets,'app/game.js')))throw Error(`${appDir} has no game.js. Run threert bundle first.`);
  if (app.renderer !== undefined) rendererPreference(app.renderer);
  if (app.rendererRequirements !== undefined || ((app.renderer !== undefined || app.entryDigest !== undefined) &&
      app.entryDigest !== entryDigest(app,readFileSync(join(assets,'app/game.js')))))
    throw Error('app.json renderer requirements and game.js do not match. Run threert bundle again.');
  const validInput=validateInput(app.input,'app.json input');
  if(validInput.length)throw Error(validInput.join('\n'));
  const appGame:Record<string,any>=manifestToCatalogGame(app as ThreeRTManifest,'app','app');
  delete appGame.entry;
  if(packaged)appGame.packaged=true;
  // The splash image is staged beside app.json (threert bundle).
  if(appGame.splash?.image){
    if(!existsSync(join(appDir!,appGame.splash.image)))throw Error(`${appDir} has no ${appGame.splash.image}. Run threert bundle first.`);
    appGame.splash={...appGame.splash,image:'app/'+appGame.splash.image};
  }
  writeFileSync(join(assets,'catalog.json'),JSON.stringify({provider:app.name,app:true,
    sources:[{id:'app',name:app.name,kind:'app',default:true}],
    games:[appGame]}));
}else{
const {catalog,hosted}=roster!;
const {games,sources}=catalog;
// Each title says how it can be played and what that needs (android/INPUT.md), so
// a device can tell before opening it. Only a local project is unknown until it runs.
const local=new Set(sources.filter(s=>s.kind==='local').map(s=>s.id));
const inputProblems=games.flatMap(game=>local.has(game.source)&&!game.input?[]:validateInput(game.input,game.slug));
if(inputProblems.length)throw Error('Catalog input declarations:\n'+inputProblems.join('\n'));
// A touch declaration is a claim about the page's code, and every client acts on it (a phone shows nothing of its
// own): refuse one the code does not back (catalog/touch-evidence.ts; results are cached per plan).
await checkTouchEvidence(hosted);
// A title's own splash image (threert.json splash.image) ships as assets/splash/<slug>.png.
for(const game of games as Record<string,any>[]){
  if(!game.splash?.file)continue;
  mkdirSync(join(assets,'splash'),{recursive:true});
  copyFileSync(game.splash.file,join(assets,'splash',game.slug+'.png'));
  const {file:_,...splash}=game.splash;
  game.splash={...splash,image:`splash/${game.slug}.png`};
}
const lock=entriesLock(hosted);
mkdirSync(join(assets,'plans'));
for(const game of hosted) {
  if(game.roomRequired)continue;
  const plan=readPlan(game,lock);
  if(profile==='release')for(const module of Object.values(plan.modules))delete module.referenceOffset;
  writeFileSync(join(assets,'plans',game.entrySha256+'.json'),JSON.stringify(plan));
}
writeFileSync(join(assets,'catalog.json'),JSON.stringify(catalog));
}
if (flags.has('--js-only')) process.exit(0);
if (traced) exec(process.execPath,join(root,'../tools/check-package-compat.ts'),join(assets,'three-hybrid.js'));
if (!flags.has('--reuse-native')) {
  // From inside the repository: a game's build folder is outside it, where rustup would not find rust-toolchain.toml.
  // A game's own app reaches the network by itself. The library answers its pages' requests in its shell.
  execFileSync('cargo',['build','--locked','--profile',profile,'--manifest-path',join(root,'native/Cargo.toml'),'--target','aarch64-linux-android',
    ...(app?['--features','network']:[])],
    {cwd:join(root,'native'),env,stdio:'inherit'});
}
const libs=fresh('lib/arm64-v8a');
copyFileSync(join(jsc,'libjsc.so'),join(libs,'libjsc.so'));
copyFileSync(join(pre,'sysroot/usr/lib/aarch64-linux-android/libc++_shared.so'),join(libs,'libc++_shared.so'));
copyFileSync(process.env.THREERT_ANDROID_NATIVE_LIBRARY ?? join(root,'native/target/aarch64-linux-android',profile,'libthreert_android.so'),join(libs,'libthreert_android.so'));
const classes=fresh('classes');
const files = (p:string,ext:string)=>readdirSync(p,{recursive:true,encoding:'utf8'}).filter(s=>s.endsWith(ext)).map(s=>join(p,s));
exec(join(bin,'javac'),'-source','17','-target','17','-encoding','UTF-8','-Xlint:unchecked','-classpath',jar,'-d',classes,...files(join(root,'app/src'),'.java'),
    ...files(join(root,profile==='device'?'bench/dev':'app/release'),'.java'));
exec(join(tool,'d8'),'--release','--min-api','29','--lib',jar,'--output',out,...files(classes,'.class'));
if(app)writeFileSync(join(assets,'renderer.sha256'),await nativeHostDigest('android-arm64-'+profile,[
  join(out,'classes.dex'),...files(libs,'.so').sort(),
]));
// Keep the Java and JNI class names while giving the preview, or a packaged game,
// its own Android id and data directory.
let manifest=join(root,'app/AndroidManifest.xml'),res=join(root,'app/res');
const identity:string[]=[];
if (preview) {
  const xml=readFileSync(manifest,'utf8').replace('android:label="ThreeRT"', 'android:label="ThreeRT Preview"');
  manifest=join(out,'AndroidManifest.xml');
  writeFileSync(manifest,xml);
  identity.push('--rename-manifest-package',process.env.THREERT_PREVIEW_ID ?? 'dev.threert.preview');
}
if (distribution) identity.push('--rename-manifest-package','dev.threert.android','--version-code',String(versionCode),'--version-name',version!,'--replace-version');
if(app){
  // Same classes, the game's name, id, version and icon. A development build
  // may load the game from the CLI's dev server on this device's loopback.
  res=fresh('res');
  cpSync(join(root,'app/res'),res,{recursive:true});
  if(existsSync(join(appDir!,APP_ICON))){
    mkdirSync(join(res,'drawable-nodpi'),{recursive:true});
    copyFileSync(join(appDir!,APP_ICON),join(res,'drawable-nodpi/app_icon.png'));
    for(const f of ['icon.xml','icon_background.xml','icon_foreground.xml','icon_monochrome.xml'])rmSync(join(res,'drawable',f),{force:true});
    writeFileSync(join(res,'drawable/icon.xml'),'<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n'+
      '  <background android:drawable="@drawable/app_icon"/>\n  <foreground android:drawable="@android:color/transparent"/>\n</adaptive-icon>\n');
  }
  // The window at launch is the splash's colour, without Android's icon splash
  // in front of it: the game's own splash, or the ThreeRT mark, follows at once.
  const splash=typeof app.splash==='object'?app.splash:undefined;
  const launch=splash?splash.background??'#000000':'#0A0D12';
  const styles=join(res,'values/styles.xml');
  writeFileSync(styles,readFileSync(styles,'utf8').replace('<item name="android:windowBackground">#0A0D12</item>',
    `<item name="android:windowBackground">${launch}</item>\n  <item name="android:windowSplashScreenBackground">${launch}</item>\n`+
    '  <item name="android:windowSplashScreenAnimatedIcon">@android:color/transparent</item>'));
  const escape=(v:string)=>v.replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;');
  let text=readFileSync(manifest,'utf8').replace('android:label="ThreeRT"',`android:label="${escape(app.name)}"`)
    .replace('\n        <category android:name="android.intent.category.LEANBACK_LAUNCHER"/>','');
  if(profile==='device'){
    mkdirSync(join(res,'xml'),{recursive:true});
    writeFileSync(join(res,'xml/dev_network.xml'),'<network-security-config>\n  <domain-config cleartextTrafficPermitted="true">\n'+
      '    <domain includeSubdomains="false">127.0.0.1</domain>\n    <domain includeSubdomains="false">localhost</domain>\n  </domain-config>\n</network-security-config>\n');
    text=text.replace('android:usesCleartextTraffic="false"','android:usesCleartextTraffic="false" android:networkSecurityConfig="@xml/dev_network"');
  }
  manifest=join(out,'AndroidManifest.xml');
  writeFileSync(manifest,text);
  identity.push('--rename-manifest-package',app.id,'--version-code',String(app.build),'--version-name',app.version,'--replace-version');
}
exec(join(tool,'aapt2'),'compile','--dir',res,'-o','res.zip');
exec(join(tool,'aapt2'),'link',...(profile==='device'?['--debug-mode']:[]),
  // The page maps large files where they lie in the APK (native/src/memory.rs).
  ...(packaged?['--no-compress']:[]),'-o','base.apk','-I',jar,'--manifest',manifest,'-A',assets,'--min-sdk-version','29','--target-sdk-version','35',...identity,'res.zip');
exec('zip','-q','-9','base.apk','classes.dex',...readdirSync(libs).filter(x=>x.endsWith('.so')).map(x=>'lib/arm64-v8a/'+x));
exec(join(tool,'zipalign'),'-f','-P','16','4','base.apk','aligned.apk');
const output=resolve(option('--out')??join(out,apkName));
mkdirSync(dirname(output),{recursive:true});
// With a v4 signature beside it, adb installs an APK while it is still being
// copied: a large game waits for its files on the first launch, and dies when
// the cable is pulled. An app's APK is always installed whole.
const scheme=app?['--v4-signing-enabled','false']:[];
if (app) rmSync(output+'.idsig',{force:true});
if (distribution) {
  const keystore=process.env.THREERT_ANDROID_KEYSTORE ?? join(homedir(),'.config/threert-platform/android-release.jks');
  const properties=process.env.THREERT_ANDROID_KEYSTORE_PROPERTIES ?? join(homedir(),'.config/threert-platform/android-release.properties');
  if (!existsSync(keystore) || !existsSync(properties)) throw Error(`The release keystore is missing: ${keystore}. Restore it from its backup; a new key cannot update installed copies.`);
  const props=Object.fromEntries(readFileSync(properties,'utf8').split('\n').map(l=>l.trim()).filter(l=>l&&!l.startsWith('#')&&l.includes('='))
    .map(l=>[l.slice(0,l.indexOf('=')).trim(),l.slice(l.indexOf('=')+1).trim()]));
  // Passwords reach apksigner through its environment, never its command line.
  execFileSync(join(tool,'apksigner'),['sign',...scheme,'--ks',keystore,'--ks-key-alias',props.keyAlias??'threert','--ks-pass','env:THREERT_KS_PASS',
    '--key-pass','env:THREERT_KEY_PASS','--out',output,'aligned.apk'],
    {cwd:out,stdio:'inherit',env:{...env,THREERT_KS_PASS:props.storePassword,THREERT_KEY_PASS:props.keyPassword??props.storePassword}});
} else {
  const key=process.env.THREERT_ANDROID_KEY ?? join(cache,'dev-key.pk8');
  const cert=process.env.THREERT_ANDROID_CERT ?? join(cache,'dev-cert.pem');
  if (!existsSync(key) || !existsSync(cert)) throw Error('Configure signing files. See android/README.md.');
  exec(join(tool,'apksigner'),'sign',...scheme,'--key',key,'--cert',cert,'--out',output,'aligned.apk');
}
exec(join(tool,'apksigner'),'verify',...(app?[]:['--verbose']),output);
const digest=createHash('sha256');
for await(const part of createReadStream(output))digest.update(part);
console.log(`${output} · ${(statSync(output).size/1048576).toFixed(1)} MiB · ${digest.digest('hex')}`);

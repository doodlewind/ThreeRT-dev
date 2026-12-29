// Bundles the app with the game's own modules: [CONSOLE=vita] bun build.mjs GAME OUT
import path from 'node:path'
const [game,out]=process.argv.slice(2)
const r=await Bun.build({entrypoints:[import.meta.dirname+'/app.ts'],outdir:out,format:'esm',target:'node',external:['node:wasi'],
  plugins:[{name:'game',setup(b){b.onResolve({filter:/^@console\//},a=>({path:path.resolve(import.meta.dirname,'..',process.env.CONSOLE??'ps3',a.path.slice(9))}))
    b.onResolve({filter:/^@baked\//},a=>({path:path.resolve(out,a.path.slice(7))}))
    b.onResolve({filter:/^@game\//},a=>({path:path.resolve(game,'src',a.path.slice(6))}))}}]})
if(!r.success){console.error(...r.logs);process.exit(1)}

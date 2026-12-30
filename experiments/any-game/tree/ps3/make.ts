// bun make.ts IN OUT: a script for tsn, without comments, without methods nobody names, and without words that bring Node's own modules
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { respelt, unused } from '../../../../console/world/unused.ts'
const ts = createRequire(import.meta.url)('typescript')
// Names of the page that tsn takes for a wish to have Node's own.
const WORDS = new Set('AbortSignal AbortController ProgressEvent CustomEvent Event EventTarget Blob Response DecompressionStream Request Headers DOMParser ReadableStream TextDecoder atob URL URLSearchParams Image XMLHttpRequest fetch createImageBitmap OffscreenCanvas navigator location caches console Worker setTimeout clearTimeout self structuredClone'.split(' '))
function other(code: string) {
  const s = ts.createSourceFile('app.js', code, 99, true, ts.ScriptKind.JS), at: [number, number, string][] = []
  const visit = (n: any) => {
    if (ts.isIdentifier(n) && WORDS.has(n.text)) {
      const p = n.parent
      if (ts.isShorthandPropertyAssignment(p)) at.push([n.getStart(), n.end, `${n.text}: ${n.text}_`])
      else if (!(ts.isPropertyAccessExpression(p) && p.name === n) && !(ts.isPropertyAssignment(p) && p.name === n) && !(ts.isMethodDeclaration(p) && p.name === n) && !(ts.isPropertyDeclaration(p) && p.name === n) && !(ts.isBindingElement(p) && p.propertyName === n)) at.push([n.getStart(), n.end, n.text + '_'])
    }
    ts.forEachChild(n, visit)
  }
  visit(s); for (const [a, b, t] of at.sort((x, y) => x[0] - y[0]).reverse()) code = code.slice(0, a) + t + code.slice(b)
  return code
}
const [from, to] = process.argv.slice(2); const c = readFileSync(from!, 'utf8').replace(/\bMath\.sign\b/g, 'signOf') + '\nfunction signOf(x) { return x > 0 ? 1 : x < 0 ? -1 : x }\n'
const { transform } = createRequire(import.meta.url)('esbuild')
const r = other(respelt(unused((await transform(c, { minifyWhitespace: true, legalComments: 'none', charset: 'utf8', loader: 'js' })).code))).replace(/\b(fetch|stream|URL)\b/g, '$1_'); writeFileSync(to!, r); console.log(c.length >> 10, 'KiB ->', r.length >> 10)

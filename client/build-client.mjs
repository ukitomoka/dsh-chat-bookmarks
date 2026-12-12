// Wrap the self-contained browser source in DSH's CommonJS client-module
// envelope. No bundler is needed: React is supplied by the module loader and
// this plugin has no other runtime imports.
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(here, '..')
const sourcePath = resolve(here, 'source.js')
const outputPath = resolve(packageRoot, 'client.js')
const pluginId = 'dsh-chat-bookmarks'

const source = await readFile(sourcePath, 'utf8')
const wrapped = `window.__ModuleLoader__.load({
  id: ${JSON.stringify(pluginId)},
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
${source}
    return module.exports;
  }
});
`

await writeFile(outputPath, wrapped, 'utf8')
console.log(`Wrote ${outputPath} (${Buffer.byteLength(wrapped, 'utf8')} bytes)`)

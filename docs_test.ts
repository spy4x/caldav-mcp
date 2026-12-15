// ── The documented `--allow-env` lists match the env names the code reads ──
// A compiled or `deno run` install with `--allow-env=<list>` crashes at startup on a name missing
// from the list, so every copy of the list must hold exactly the names the code reads.

import { OAUTH_ENV_VARS } from './env.ts'
import { assert, assertEquals } from '@std/assert'

const ROOT = new URL('./', import.meta.url)

/** The shipped source: the root and the folders `deno.jsonc` publishes, tests left out. */
const SOURCE_DIRS = ['', 'caldav/', 'tools/']

/** Every copy of the list; each file must hold at least one. */
const LIST_FILES = ['README.md', 'docs/clients.md', 'docs/self-hosting.md', 'Dockerfile']

/**
 * A literal env name, in any quote style, passed to any of the env readers the code uses, as first
 * or second argument.
 */
const ENV_READ =
  /\b(?:env\.get|readEnvVar|readOptionalEnvVar|optional)\(\s*(?:\w+\s*,\s*)?['"`]([A-Z][A-Z0-9_]*)['"`]/g

const ALLOW_ENV = /--allow-env=([A-Z0-9_,]+)/g

/** The env names the shipped code reads, sorted. */
async function namesReadByCode(): Promise<string[]> {
  const names = new Set<string>(OAUTH_ENV_VARS)
  for (const dir of SOURCE_DIRS) {
    for await (const entry of Deno.readDir(new URL(dir, ROOT))) {
      if (!entry.isFile || !entry.name.endsWith('.ts') || entry.name.endsWith('_test.ts')) continue
      const text = await Deno.readTextFile(new URL(dir + entry.name, ROOT))
      for (const [, name] of text.matchAll(ENV_READ)) names.add(name!)
    }
  }
  return [...names].sort()
}

/** Every `--allow-env=` list in `file`, each split into its names. */
async function allowEnvLists(file: string): Promise<string[][]> {
  const text = await Deno.readTextFile(new URL(file, ROOT))
  return [...text.matchAll(ALLOW_ENV)].map(([, list]) => list!.split(','))
}

Deno.test('the env names the code reads include the ones known today', async () => {
  // Guards the regex: a reader renamed out of its reach would shrink the list without this.
  const names = await namesReadByCode()
  for (const name of ['CALDAV_URL', 'CALDAV_PASSWORD', 'OAUTH_KV_PATH', 'PUBLIC_URL']) {
    assert(names.includes(name), `${name} not found in the source`)
  }
})

for (const file of LIST_FILES) {
  Deno.test(`every --allow-env list in ${file} names exactly the env names the code reads`, async () => {
    const lists = await allowEnvLists(file)
    assert(lists.length > 0, `${file} has no --allow-env list`)
    const expected = await namesReadByCode()
    for (const list of lists) assertEquals([...list].sort(), expected)
  })
}

Deno.test('every --allow-env list is written in the same order as the one in docs/clients.md', async () => {
  const [reference] = await allowEnvLists('docs/clients.md')
  for (const file of LIST_FILES) {
    for (const list of await allowEnvLists(file)) assertEquals(list, reference, file)
  }
})

/** Each fenced `yaml` block of a Markdown file. */
function yamlBlocks(markdown: string): string[] {
  return [...markdown.matchAll(/^```yaml\r?\n([\s\S]*?)^```/gm)].map(([, body]) => body!)
}

/**
 * The networks a Compose file's services join (`- name` under an indented `networks:`), and those
 * its top-level `networks:` block declares (keys indented under it).
 */
function composeNetworks(yaml: string): { used: Set<string>; declared: Set<string> } {
  const used = new Set<string>()
  const declared = new Set<string>()
  let section: 'used' | 'declared' | undefined
  let indent = 0
  for (const line of yaml.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue
    const depth = line.length - line.trimStart().length
    if (section && depth <= indent) section = undefined
    const text = line.trim()
    if (text === 'networks:') {
      section = depth === 0 ? 'declared' : 'used'
      indent = depth
    } else if (section === 'used') {
      const name = /^-\s*([\w.-]+)/.exec(text)?.[1] ?? /^([\w.-]+):/.exec(text)?.[1]
      if (name) used.add(name)
    } else if (section === 'declared' && depth === indent + 2) {
      const name = /^([\w.-]+):/.exec(text)?.[1]
      if (name) declared.add(name)
    }
  }
  return { used, declared }
}

Deno.test('compose.yml declares every network its services join', async () => {
  // Guards the parser against the file the docs copy: compose.yml joins `proxy` and declares it.
  const { used, declared } = composeNetworks(await Deno.readTextFile(new URL('compose.yml', ROOT)))
  assert(used.has('proxy'), 'compose.yml: the caldav-mcp service no longer joins `proxy`')
  for (const name of used) assert(declared.has(name), `compose.yml: network ${name} undeclared`)
})

Deno.test('the Compose snippet in docs/self-hosting.md declares every network it joins', async () => {
  const blocks = yamlBlocks(await Deno.readTextFile(new URL('docs/self-hosting.md', ROOT)))
  assert(blocks.length > 0, 'docs/self-hosting.md has no yaml block: update this test')
  for (const block of blocks) {
    const { used, declared } = composeNetworks(block)
    for (const name of used) {
      assert(
        declared.has(name),
        `docs/self-hosting.md: a service joins network ${name}, but the snippet has no top-level ` +
          `\`networks:\` block declaring it. Add one, as compose.yml does, or \`docker compose ` +
          `up\` fails.`,
      )
    }
  }
})

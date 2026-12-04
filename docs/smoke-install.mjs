/** Offline install/replace/update regressions through the real host routes. */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { readProvenance, PROVENANCE_FILE } from '../lib/provenance.js'
import { installSkill } from '../lib/skills-dir.js'

const home = await mkdtemp(join(tmpdir(), 'dsh-install-smoke-'))
const root = join(home, 'skills')
const foreign = join(home, 'foreign')
const helper = join(foreign, 'tidy-helper')
const broken = join(foreign, 'broken-helper')
const document = (body) => `---\nname: tidy-helper\ndescription: Tidy the working directory listing.\n---\n\n${body}\n`
const original = document('Original text.')
const newer = document('New text.')
const installedFile = join(root, 'tidy-helper', 'SKILL.md')
const flatFile = join(root, 'tidy-helper.md')
const tmpReceipt = join(root, `${PROVENANCE_FILE}.${process.pid}.tmp`)

let handler
apply({
  logger: { info() {}, warn() {} },
  inject(_, connect) {
    connect({
      webServer: { register(route) { handler = route.handler } },
      effect() {},
    })
  },
}, { dshHome: home, agentHome: home, extraSkillPaths: [foreign] })

const server = createServer(handler)
try {
  await mkdir(helper, { recursive: true })
  await mkdir(broken)
  await writeFile(join(helper, 'SKILL.md'), original)
  await writeFile(join(helper, 'old.txt'), 'old asset')
  await writeFile(join(broken, 'SKILL.md'), '# No frontmatter\n')

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  async function request(path, data) {
    const response = await fetch(`${origin}/dsh-skill-center/api${path}`, data === undefined ? {} : {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    })
    return { status: response.status, body: await response.json() }
  }

  const agents = await request('/agents')
  const group = agents.body.groups.find((item) => item.path === foreign)
  assert.ok(group, 'fixture source discovered')
  const source = group.skills.find((item) => item.name === 'tidy-helper')
  const badSource = group.skills.find((item) => item.name === 'broken-helper')
  assert.ok(source && badSource)
  const args = { group: group.id, path: source.path }
  const first = await request('/import-local', args)
  assert.equal(first.status, 200, JSON.stringify(first.body))
  const before = await readProvenance(root)
  assert.equal(await readFile(installedFile, 'utf8'), original)
  assert.equal(await readFile(join(root, 'tidy-helper', 'old.txt'), 'utf8'), 'old asset')
  assert.ok(before.skills['tidy-helper'].treeHash)

  const refused = await request('/import-local', { group: group.id, path: badSource.path, name: 'tidy-helper', conflict: 'replace' })
  assert.equal(refused.status, 400)
  assert.equal(await readFile(installedFile, 'utf8'), original)
  assert.deepEqual(await readProvenance(root), before)
  await assert.rejects(readdir(join(root, '.backup')), { code: 'ENOENT' })

  // Interrupted staging, after the document was written but before the full
  // bundle could be assembled, must not disturb the existing skill.
  await assert.rejects(installSkill(home, {
    name: 'tidy-helper', replace: true,
    files: [{ path: 'SKILL.md', content: newer }, { path: 'asset', content: 'file' }, { path: 'asset/child', content: 'collision' }],
  }), { code: 'EEXIST' })
  assert.equal(await readFile(installedFile, 'utf8'), original)

  // Block the registry's temp file with a directory. The commit publishes
  // a complete new tree, then receipt write fails and the old tree returns.
  await writeFile(flatFile, 'original flat copy')
  await mkdir(tmpReceipt)
  await writeFile(join(helper, 'SKILL.md'), newer)
  await rm(join(helper, 'old.txt'))
  await writeFile(join(helper, 'new.txt'), 'new asset')
  const failed = await request('/import-local', { ...args, conflict: 'replace' })
  assert.equal(failed.status, 500)
  assert.equal(await readFile(installedFile, 'utf8'), original)
  assert.equal(await readFile(flatFile, 'utf8'), 'original flat copy')
  assert.equal(await readFile(join(root, 'tidy-helper', 'old.txt'), 'utf8'), 'old asset')
  await assert.rejects(readFile(join(root, 'tidy-helper', 'new.txt')), { code: 'ENOENT' })
  assert.deepEqual(await readProvenance(root), before)
  assert.deepEqual(await readdir(join(root, '.backup')), [])
  await rm(tmpReceipt, { recursive: true })

  const updated = await request('/update', { name: 'tidy-helper' })
  const update = updated.body.results?.['tidy-helper']
  assert.equal(update?.ok, true, JSON.stringify(updated.body))
  const backup = join(root, '.backup', update.backup)
  assert.equal(await readFile(join(backup, 'tidy-helper', 'old.txt'), 'utf8'), 'old asset')
  assert.equal(await readFile(join(backup, 'tidy-helper.md'), 'utf8'), 'original flat copy')
  assert.deepEqual(JSON.parse(await readFile(join(backup, '.skill-center-trash.json'), 'utf8')).record, before.skills['tidy-helper'])
  assert.equal(await readFile(installedFile, 'utf8'), newer)
  assert.equal(await readFile(join(root, 'tidy-helper', 'new.txt'), 'utf8'), 'new asset')
  await assert.rejects(readFile(join(root, 'tidy-helper', 'old.txt')), { code: 'ENOENT' })
  assert.notEqual((await readProvenance(root)).skills['tidy-helper'].treeHash, before.skills['tidy-helper'].treeHash)

  const next = await request('/import-local', { ...args, conflict: 'replace' })
  assert.equal(next.status, 200, JSON.stringify(next.body))
  assert.notEqual(next.body.backup, update.backup, 'backup bucket never collides')
  const raced = await Promise.all([
    request('/import-local', { ...args, name: 'concurrent-copy' }),
    request('/import-local', { ...args, name: 'concurrent-copy' }),
  ])
  assert.deepEqual(raced.map((item) => item.status).sort(), [200, 409])
  assert.ok(raced.find((item) => item.status === 409).body.conflict.exists)
  assert.deepEqual(await readdir(join(root, '.staging')), [])
  const names = (await request('/installed')).body.skills.map(({ name }) => name).sort()
  assert.deepEqual(names, ['concurrent-copy', 'tidy-helper'])
  console.log('install smoke passed: staged writes, replacement rollback, receipt rollback, local update, and concurrent conflict')
} finally {
  if (server.listening) await new Promise((resolve) => server.close(resolve))
  await rm(home, { recursive: true, force: true })
}

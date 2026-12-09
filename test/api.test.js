import should from 'should'
import { once } from 'node:events'
import express from 'express'
import Database from 'better-sqlite3'
import { createWikiKit } from '../lib/kit/index.js'
import { createWikiRouter, createStaticTokenAuth, openRecordStore } from '../lib/api/index.js'
import { startDynoxide, uniqueTable } from './dynoxide.js'

const servers = []
let dynoxide

before(async () => {
  dynoxide = await startDynoxide()
})

after(() => {
  dynoxide.stop()
})

async function createTestApi ({ records = true } = {}) {
  const db = new Database(':memory:')
  const store = records
    ? openRecordStore({ endpoint: dynoxide.endpoint, table: uniqueTable() })
    : undefined
  const kit = createWikiKit({ db, records: store })
  await kit.migrate()
  const auth = createStaticTokenAuth({
    tokens: {
      'human-token': { actor: { type: 'human', id: 'user_123', onBehalfOf: null } },
      'agent-token': { actor: { type: 'agent', id: 'agent_9', onBehalfOf: 'user_123' } },
      'read-token': { actor: { type: 'human', id: 'reader', onBehalfOf: null }, allow: ['wiki:read'] },
      'set-token': { actor: { type: 'agent', id: 'meter_1', onBehalfOf: null }, allow: ['wiki:set'] },
      'acme-token': { actor: { type: 'human', id: 'guest', onBehalfOf: null }, wikis: ['acme'] }
    }
  })
  const app = express()
  app.use(createWikiRouter({ kit, auth }))
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  servers.push(server)
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  async function rpc (method, params, token = 'human-token') {
    const response = await fetch(`${baseUrl}/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {})
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    })
    response.status.should.equal(200)
    return response.json()
  }

  return { rpc, baseUrl, kit, db }
}

afterEach(() => {
  while (servers.length > 0) servers.pop().close()
})

describe('wiki-api', () => {
  describe('authentication', () => {
    it('rejects requests without a token', async () => {
      const { rpc } = await createTestApi()
      const body = await rpc('wiki.read', { path: 'acme:' }, null)
      body.error.data.code.should.equal('UNAUTHENTICATED')
    })

    it('rejects invalid tokens', async () => {
      const { rpc } = await createTestApi()
      const body = await rpc('wiki.read', { path: 'acme:' }, 'wrong')
      body.error.data.code.should.equal('UNAUTHENTICATED')
    })
  })

  describe('authorization', () => {
    it('lets a read-only token read but not write', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:', content: 'root' })
      const read = await rpc('wiki.read', { path: 'acme:' }, 'read-token')
      read.result.content.should.equal('root')
      const write = await rpc('wiki.write', { path: 'acme:x', content: 'x' }, 'read-token')
      write.error.data.code.should.equal('UNAUTHORIZED')
    })

    it('authorizes wiki:create for new root wikis', async () => {
      const { rpc } = await createTestApi()
      const denied = await rpc('wiki.write', { path: 'acme:', content: 'root' }, 'read-token')
      denied.error.data.code.should.equal('UNAUTHORIZED')
    })

    it('scopes a wiki-scoped token to its wikis', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:about', content: 'about' })
      await rpc('wiki.write', { path: 'other:about', content: 'about' })
      const read = await rpc('wiki.read', { path: 'acme:about' }, 'acme-token')
      read.result.content.should.equal('about')
      const write = await rpc('wiki.write', { path: 'acme:x', content: 'x' }, 'acme-token')
      write.result.node.fullPath.should.equal('acme:x')
      const denied = await rpc('wiki.read', { path: 'other:about' }, 'acme-token')
      denied.error.data.code.should.equal('UNAUTHORIZED')
    })
  })

  describe('wiki.write / wiki.read', () => {
    it('creates a wiki from a one-segment set and resolves full paths', async () => {
      const { rpc } = await createTestApi()
      const created = await rpc('wiki.write', { path: 'acme:', content: 'This is the acme wiki' })
      created.result.created.should.be.true()
      created.result.node.fullPath.should.equal('acme:')
      created.result.node.id.should.equal(created.result.node.wikiId)

      await rpc('wiki.write', { path: 'acme:about.foo', content: 'This is all about foo' })
      const got = await rpc('wiki.read', { path: 'acme:about.foo' })
      got.result.content.should.equal('This is all about foo')
      got.result.fullPath.should.equal('acme:about.foo')
      got.result.path.should.equal('about.foo')
    })

    it('creates the wiki automatically from a nested write', async () => {
      const { rpc } = await createTestApi()
      const body = await rpc('wiki.write', { path: 'ghost:about.team', content: 'The team' })
      body.result.created.should.be.true()
      body.result.node.fullPath.should.equal('ghost:about.team')
      const root = await rpc('wiki.read', { path: 'ghost:' })
      root.result.content.should.equal('')
      const tree = await rpc('wiki.tree', { path: 'ghost:' })
      tree.result.children[0].children[0].fullPath.should.equal('ghost:about.team')
    })

    it('requires wiki:create to bootstrap a wiki from a nested write', async () => {
      const { rpc } = await createTestApi()
      const denied = await rpc('wiki.write', { path: 'ghost:about', content: 'x' }, 'read-token')
      denied.error.data.code.should.equal('UNAUTHORIZED')
    })

    it('maps validation errors', async () => {
      const { rpc } = await createTestApi()
      const body = await rpc('wiki.write', { path: 'Bad.Path', content: 'x' })
      body.error.data.code.should.equal('VALIDATION_ERROR')
    })

    it('maps revision conflicts', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:', content: 'root' })
      await rpc('wiki.write', { path: 'acme:doc', content: 'v1' })
      const doc = await rpc('wiki.read', { path: 'acme:doc' })
      await rpc('wiki.write', { path: 'acme:doc', content: 'v2' })
      const conflict = await rpc('wiki.write', {
        path: 'acme:doc', content: 'v3', ifRevision: doc.result.revisionId
      })
      conflict.error.data.code.should.equal('REVISION_CONFLICT')
    })

    it('propagates the actor from the token to commits', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:', content: 'root' }, 'agent-token')
      const node = await rpc('wiki.read', { path: 'acme:' })
      const commit = await rpc('wiki.getChange', { wiki: 'acme', changeId: node.result.changeId })
      commit.result.actor.should.deepEqual({ type: 'agent', id: 'agent_9', onBehalfOf: 'user_123' })
    })

    it('reads a revision with its previous one by id', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:', content: 'root' })
      const first = await rpc('wiki.write', { path: 'acme:doc', content: 'v1' })
      const second = await rpc('wiki.write', { path: 'acme:doc', content: 'v2', message: 'again' })
      const revision = await rpc('wiki.getRevision', { wiki: 'acme', revisionId: second.result.node.revisionId })
      revision.result.fullPath.should.equal('acme:doc')
      revision.result.kind.should.equal('updated')
      revision.result.content.should.equal('v2')
      revision.result.previous.revisionId.should.equal(first.result.node.revisionId)
      const missing = await rpc('wiki.getRevision', { wiki: 'acme', revisionId: 'nope' })
      missing.error.data.code.should.equal('NOT_FOUND')
    })
  })

  describe('wiki.edit', () => {
    it('replaces one exact string, and refuses one that is missing or ambiguous', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:', content: 'root' })
      const first = await rpc('wiki.write', { path: 'acme:plan', content: 'Q3 targets. Q3 hires. Ship it.' })

      const ambiguous = await rpc('wiki.edit', { path: 'acme:plan', oldString: 'Q3', newString: 'Q4' })
      ambiguous.error.data.code.should.equal('EDIT_MISMATCH')
      ambiguous.error.data.details.occurrences.should.equal(2)
      const missing = await rpc('wiki.edit', { path: 'acme:plan', oldString: 'Q1', newString: 'Q4' })
      missing.error.data.code.should.equal('EDIT_MISMATCH')

      const one = await rpc('wiki.edit', { path: 'acme:plan', oldString: 'Ship it.', newString: 'Shipped.', message: 'done' })
      one.result.replaced.should.equal(1)
      // A write answers with the page, not its text: its length says the edit landed.
      should(one.result.node.content).be.undefined()
      one.result.node.size.should.equal('Q3 targets. Q3 hires. Shipped.'.length)
      ;(await rpc('wiki.read', { path: 'acme:plan' })).result.content.should.equal('Q3 targets. Q3 hires. Shipped.')
      const all = await rpc('wiki.edit', { path: 'acme:plan', oldString: 'Q3', newString: 'Q4', replaceAll: true })
      all.result.replaced.should.equal(2)
      ;(await rpc('wiki.read', { path: 'acme:plan' })).result.content.should.equal('Q4 targets. Q4 hires. Shipped.')

      // guarded like a write: a stale revision is refused
      const stale = await rpc('wiki.edit', { path: 'acme:plan', oldString: 'Shipped.', newString: 'Done.', ifRevision: first.result.node.revisionId })
      stale.error.data.code.should.equal('REVISION_CONFLICT')
      const history = await rpc('wiki.history', { path: 'acme:plan' })
      history.result.length.should.equal(3)
      history.result[1].change.message.should.equal('done')
    })

    it('needs the write grant', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:plan', content: 'text' })
      const denied = await rpc('wiki.edit', { path: 'acme:plan', oldString: 'text', newString: 'more' }, 'read-token')
      denied.error.data.code.should.equal('UNAUTHORIZED')
    })
  })

  describe('pages and records keep their own verbs', () => {
    it('points a call meant for the other family to the method that takes it', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:tasks', content: 'Tasks.', metadata: { key: 'id' } })
      const pageWrite = await rpc('wiki.set', { path: 'acme:tasks', content: 'x', value: {} })
      pageWrite.error.message.should.match(/pages are written with wiki\.write/)
      const pageRead = await rpc('wiki.get', { path: 'acme:tasks' })
      pageRead.error.message.should.match(/pages are read with wiki\.read/)
      const recordRead = await rpc('wiki.read', { path: 'acme:tasks', key: 't1' })
      recordRead.error.message.should.match(/records are read with wiki\.get/)
      const oneOfMany = await rpc('wiki.records', { path: 'acme:tasks', key: 't1' })
      oneOfMany.error.message.should.match(/wiki\.get/)
    })

    it('reads one record with wiki.get, and a row\'s history with wiki.history and its key', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:tasks', content: 'Tasks.', metadata: { key: 'id' } })
      await rpc('wiki.set', { path: 'acme:tasks', value: { id: 't1', status: 'open' } })
      await rpc('wiki.set', { path: 'acme:tasks', value: { id: 't1', status: 'done' } })
      const row = await rpc('wiki.get', { path: 'acme:tasks', key: 't1' })
      row.result.record.status.should.equal('done')
      const history = await rpc('wiki.history', { path: 'acme:tasks', key: 't1' })
      history.result.versions.map((version) => version.status).should.deepEqual(['done', 'open'])
      const pageCursor = await rpc('wiki.history', { path: 'acme:tasks', cursor: 'x' })
      pageCursor.error.data.code.should.equal('VALIDATION_ERROR')
    })
  })

  describe('wiki.tree / wiki.search / wiki.history', () => {
    async function seed (rpc) {
      await rpc('wiki.write', { path: 'acme:', content: 'This is the acme wiki' })
      await rpc('wiki.write', { path: 'acme:about', content: 'This is an about section' })
      await rpc('wiki.write', { path: 'acme:about.foo', content: 'This is all about foo' })
      await rpc('wiki.write', { path: 'acme:about.bar', content: 'This is all about bar' })
    }

    it('returns a tree with full paths', async () => {
      const { rpc } = await createTestApi()
      await seed(rpc)
      const tree = await rpc('wiki.tree', { path: 'acme:' })
      tree.result.fullPath.should.equal('acme:')
      tree.result.children[0].fullPath.should.equal('acme:about')
      tree.result.children[0].children.map((child) => child.fullPath)
        .should.deepEqual(['acme:about.bar', 'acme:about.foo'])
    })

    it('searches with full paths and excerpts', async () => {
      const { rpc } = await createTestApi()
      await seed(rpc)
      const found = await rpc('wiki.search', { path: 'acme:', query: 'foo' })
      found.result.length.should.equal(1)
      found.result[0].fullPath.should.equal('acme:about.foo')
      found.result[0].excerpt.should.containEql('[foo]')
    })

    it('returns history', async () => {
      const { rpc } = await createTestApi()
      await seed(rpc)
      await rpc('wiki.write', { path: 'acme:about.foo', content: 'v2', message: 'edit' })
      const history = await rpc('wiki.history', { path: 'acme:about.foo' })
      history.result.length.should.equal(2)
      history.result[0].change.message.should.equal('edit')
    })

    it('returns the change log with full paths, scoped to a subtree', async () => {
      const { rpc } = await createTestApi()
      await seed(rpc)
      await rpc('wiki.write', { path: 'acme:about.foo', content: 'v2', message: 'edit' })
      const log = await rpc('wiki.changes', { path: 'acme:' })
      log.result.length.should.equal(5)
      log.result[0].message.should.equal('edit')
      log.result[0].pages.map((change) => [change.kind, change.fullPath])
        .should.deepEqual([['updated', 'acme:about.foo']])
      log.result[4].pages[0].fullPath.should.equal('acme:')
      const scoped = await rpc('wiki.changes', { path: 'acme:about.bar' })
      scoped.result.length.should.equal(1)
      scoped.result[0].pages[0].kind.should.equal('created')
    })

    it('lists writes to a table among the changes when asked, and reads a batch back', async () => {
      const { rpc } = await createTestApi()
      await seed(rpc)
      await rpc('wiki.write', { path: 'acme:tasks', content: 'tasks', metadata: { key: 'id' } })
      await rpc('wiki.set', { path: 'acme:tasks', value: { id: 't1', status: 'open' } })
      await rpc('wiki.set', { path: 'acme:tasks', value: { id: 't1', status: 'done' } })
      const plain = await rpc('wiki.changes', { path: 'acme:' })
      plain.result.every((entry) => entry.pages).should.be.true()
      const log = await rpc('wiki.changes', { path: 'acme:', records: true })
      const [batch] = log.result
      batch.records.should.containEql({ fullPath: 'acme:tasks', key: 't1', writes: 2, count: 1, created: 1, updated: 1 })
      const read = await rpc('wiki.getRecordChanges', { wiki: 'acme', batch: batch.batch })
      read.result.records.fullPath.should.equal('acme:tasks')
      read.result.writes.map((write) => [write.key, write.version, write.change])
        .should.deepEqual([['t1', 2, 'updated'], ['t1', 1, 'created']])
    })
  })

  describe('wiki.move / wiki.remove', () => {
    it('moves nodes and rejects cross-wiki moves', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:', content: 'root' })
      await rpc('wiki.write', { path: 'other:', content: 'other root' })
      await rpc('wiki.write', { path: 'acme:a.b', content: 'b' })
      const moved = await rpc('wiki.move', { from: 'acme:a.b', to: 'acme:b' })
      moved.result.fullPath.should.equal('acme:b')
      const cross = await rpc('wiki.move', { from: 'acme:b', to: 'other:b' })
      cross.error.data.code.should.equal('CROSS_WIKI_MOVE')
    })

    it('removes nodes and maps non-empty errors', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:', content: 'root' })
      await rpc('wiki.write', { path: 'acme:a.b', content: 'b' })
      const nonEmpty = await rpc('wiki.remove', { path: 'acme:a' })
      nonEmpty.error.data.code.should.equal('NON_EMPTY_NODE')
      const removed = await rpc('wiki.remove', { path: 'acme:a', recursive: true })
      removed.result.deletedPaths.should.deepEqual(['acme:a', 'acme:a.b'])
    })
  })

  describe('wiki.addNote / wiki.notes / wiki.resolveNote', () => {
    it('adds, lists, and resolves notes with the session actor', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:doc', content: 'v1' })

      const added = await rpc('wiki.addNote', { path: 'acme:doc', body: 'Needs a diagram.' }, 'agent-token')
      added.result.author.should.deepEqual({ type: 'agent', id: 'agent_9', onBehalfOf: 'user_123' })
      added.result.fullPath.should.equal('acme:doc')

      const listed = await rpc('wiki.notes', { path: 'acme:doc' }, 'read-token')
      listed.result.length.should.equal(1)

      const resolved = await rpc('wiki.resolveNote', { path: 'acme:doc', noteId: added.result.id })
      resolved.result.resolvedBy.should.deepEqual({ type: 'human', id: 'user_123' })

      const open = await rpc('wiki.notes', { path: 'acme:doc' })
      open.result.length.should.equal(0)
      const all = await rpc('wiki.notes', { path: 'acme:doc', includeResolved: true })
      all.result.length.should.equal(1)
    })

    it('lists a subtree queue with per-note full paths', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:docs.a', content: 'a' })
      await rpc('wiki.write', { path: 'acme:docs.b', content: 'b' })
      await rpc('wiki.addNote', { path: 'acme:docs.a', body: 'note a' })
      await rpc('wiki.addNote', { path: 'acme:docs.b', body: 'note b' })

      const queue = await rpc('wiki.notes', { path: 'acme:', subtree: true })
      queue.result.map((note) => note.fullPath).should.deepEqual(['acme:docs.a', 'acme:docs.b'])
    })

    it('requires write access to add or resolve', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:doc', content: 'v1' })
      const denied = await rpc('wiki.addNote', { path: 'acme:doc', body: 'x' }, 'read-token')
      denied.error.data.code.should.equal('UNAUTHORIZED')
    })
  })

  describe('wiki.set / wiki.get / wiki.del / wiki.records / wiki.updateMeta', () => {
    it('puts records and reads them back with full paths', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:usage', content: 'API usage.' })

      const put = await rpc('wiki.set', {
        path: 'acme:usage', value: { requests: 1042 }
      }, 'agent-token')
      put.result.fullPath.should.equal('acme:usage')
      put.result.record.requests.should.equal(1042)
      put.result.record._actor.should.deepEqual({ type: 'agent', id: 'agent_9', onBehalfOf: 'user_123' })

      const read = await rpc('wiki.records', { path: 'acme:usage', latest: true }, 'read-token')
      read.result.fullPath.should.equal('acme:usage')
      read.result.records.length.should.equal(1)
      read.result.records[0].requests.should.equal(1042)
    })

    it('scopes a set-only token to setting records', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:usage', content: 'API usage.' })

      const put = await rpc('wiki.set', { path: 'acme:usage', value: { n: 1 } }, 'set-token')
      put.result.record.n.should.equal(1)
      const write = await rpc('wiki.write', { path: 'acme:usage', content: 'x' }, 'set-token')
      write.error.data.code.should.equal('UNAUTHORIZED')
      const read = await rpc('wiki.records', { path: 'acme:usage' }, 'set-token')
      read.error.data.code.should.equal('UNAUTHORIZED')
      const del = await rpc('wiki.del', { path: 'acme:usage', key: 'x' }, 'set-token')
      del.error.data.code.should.equal('UNAUTHORIZED')
    })

    it('keeps writing pages and setting records distinct actions', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:usage', content: 'API usage.' })
      const denied = await rpc('wiki.set', { path: 'acme:usage', value: { n: 1 } }, 'read-token')
      denied.error.data.code.should.equal('UNAUTHORIZED')
    })

    it('deletes records with the write grant and returns them', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:tasks', content: 'Tasks.' })
      await rpc('wiki.updateMeta', { path: 'acme:tasks', metadata: { key: 'id' } })
      await rpc('wiki.set', { path: 'acme:tasks', value: { id: 't-1', status: 'todo' } }, 'agent-token')
      const del = await rpc('wiki.del', { path: 'acme:tasks', key: 't-1' })
      del.result.record.status.should.equal('todo')
      const missing = await rpc('wiki.del', { path: 'acme:tasks', key: 't-1' })
      missing.error.data.code.should.equal('NOT_FOUND')
    })

    it('maps validation, conflict, and not-found errors', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:usage', content: 'API usage.' })
      const missing = await rpc('wiki.set', { path: 'acme:nope', value: { n: 1 } })
      missing.error.data.code.should.equal('NOT_FOUND')
      const invalid = await rpc('wiki.records', { path: 'acme:usage', latest: true, limit: 5 })
      invalid.error.data.code.should.equal('VALIDATION_ERROR')
      await rpc('wiki.write', { path: 'acme:tasks', content: 'Tasks.' })
      await rpc('wiki.updateMeta', { path: 'acme:tasks', metadata: { key: 'id' } })
      await rpc('wiki.set', { path: 'acme:tasks', value: { id: 't-1' } })
      const conflict = await rpc('wiki.set', { path: 'acme:tasks', value: { id: 't-1' }, ifVersion: 9 })
      conflict.error.data.code.should.equal('REVISION_CONFLICT')
    })

    it('adds a row only where its key is free, with ifAbsent', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:tasks', content: 'Tasks.', metadata: { key: 'id' } })
      const added = await rpc('wiki.set', { path: 'acme:tasks', value: { id: 't-1', by: 'a' }, ifAbsent: true })
      added.result.record._v.should.equal(1)
      const taken = await rpc('wiki.set', { path: 'acme:tasks', value: { id: 't-1', by: 'b' }, ifAbsent: true })
      taken.error.data.code.should.equal('REVISION_CONFLICT')
      taken.error.message.should.match(/a record with this key is already there/)
      const read = await rpc('wiki.get', { path: 'acme:tasks', key: 't-1' })
      read.result.record.by.should.equal('a')
    })

    it('reads a table record’s versions, one version with the one before, and the table at a moment', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:tasks', content: 'Tasks.', metadata: { key: 'id' } })
      await rpc('wiki.set', { path: 'acme:tasks', value: { id: 't-1', status: 'todo' } }, 'agent-token')
      const between = new Date().toISOString()
      await new Promise((resolve) => setTimeout(resolve, 5))
      await rpc('wiki.set', { path: 'acme:tasks', value: { id: 't-1', status: 'done' } }, 'agent-token')

      const versions = await rpc('wiki.history', { path: 'acme:tasks', key: 't-1' }, 'read-token')
      versions.result.fullPath.should.equal('acme:tasks')
      versions.result.key.should.equal('t-1')
      versions.result.versions.map((version) => [version._v, version._change, version.status])
        .should.deepEqual([[2, 'updated', 'done'], [1, 'created', 'todo']])

      const version = await rpc('wiki.getVersion', { path: 'acme:tasks', key: 't-1', version: 2 }, 'read-token')
      version.result.version.status.should.equal('done')
      version.result.previous.status.should.equal('todo')

      const then = await rpc('wiki.records', { path: 'acme:tasks', at: between }, 'read-token')
      then.result.records.map((record) => record.status).should.deepEqual(['todo'])
      then.result.unknown.should.deepEqual([])

      const missing = await rpc('wiki.history', { path: 'acme:tasks', key: 'nope' })
      missing.error.data.code.should.equal('NOT_FOUND')
      const unversioned = await rpc('wiki.getVersion', { path: 'acme:tasks', key: 't-1' })
      unversioned.error.data.details.param.should.equal('version')
    })

    it('says what links to a page or a record, and finds records by search', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:people', content: 'People.', metadata: { key: 'id' } })
      await rpc('wiki.write', { path: 'acme:deals', content: 'Deals.', metadata: { key: 'id' } })
      await rpc('wiki.write', { path: 'acme:about', content: 'Ask [[people/jo|Jo]] about [[deals]].' })
      await rpc('wiki.set', { path: 'acme:people', value: { id: 'jo', name: 'Jo Smith', content: 'Champion at Globex.' } })
      await rpc('wiki.set', { path: 'acme:deals', value: { id: 'd-1', person: '[[people/jo]]' } })

      const links = await rpc('wiki.links', { path: 'acme:people', key: 'jo' }, 'read-token')
      links.result.key.should.equal('jo')
      links.result.links.map((link) => [link.fullPath, link.key]).should.deepEqual([
        ['acme:about', null],
        ['acme:deals', 'd-1']
      ])
      links.result.links[1].record.person.should.equal('[[people/jo]]')
      const toPage = await rpc('wiki.links', { path: 'acme:deals' }, 'read-token')
      toPage.result.links.map((link) => link.fullPath).should.deepEqual(['acme:about'])

      const hits = await rpc('wiki.search', { path: 'acme:', query: 'Globex' }, 'read-token')
      hits.result.map((hit) => [hit.kind, hit.fullPath, hit.key, hit.title])
        .should.deepEqual([['record', 'acme:people', 'jo', 'Jo Smith']])
    })

    it('shows a backlink from another wiki only to whoever may read that wiki', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:people', content: 'People.' })
      await rpc('wiki.write', { path: 'labs:', content: 'Labs.' })
      await rpc('wiki.write', { path: 'labs:notes', content: 'Ask [[acme:people|the people]].' })
      await rpc('wiki.write', { path: 'acme:about', content: 'See [[people]].' })

      const all = await rpc('wiki.links', { path: 'acme:people' }, 'read-token')
      all.result.links.map((link) => [link.wiki, link.fullPath]).should.deepEqual([
        ['acme', 'acme:about'],
        ['labs', 'labs:notes']
      ])
      const acmeOnly = await rpc('wiki.links', { path: 'acme:people' }, 'acme-token')
      acmeOnly.result.links.map((link) => link.fullPath).should.deepEqual(['acme:about'])
    })

    it('answers a write with the links that resolve to nothing, telling nothing of wikis the writer cannot read', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:crm.people', content: 'People.', metadata: { key: 'id' } })
      await rpc('wiki.write', { path: 'labs:', content: 'Labs.' })
      await rpc('wiki.write', { path: 'labs:plan', content: 'Plan.' })

      const content = '[[crm.people]] [[people]] [[crm.people/ghost]] [[labs:plan]] [[labs:nope]] [[nowhere:x]] `[[not.a.link]]`'
      const written = await rpc('wiki.write', { path: 'acme:crm.notes', content })
      written.result.problems.map(({ link, reason, message }) => [link, reason, message]).should.deepEqual([
        ['people', 'no-page', 'no page people in this wiki; did you mean [[crm.people]]?'],
        ['crm.people/ghost', 'no-record', 'no record ghost in crm.people'],
        ['labs:nope', 'no-page', 'no page nope in the labs wiki'],
        ['nowhere:x', 'no-wiki', 'no wiki named nowhere']
      ])
      written.result.problems[0].suggestion.should.equal('crm.people')

      // A writer who cannot read labs learns nothing of what it holds.
      const guest = await rpc('wiki.edit', { path: 'acme:crm.notes', oldString: '[[people]]', newString: '[[crm.people]]' }, 'acme-token')
      guest.result.problems.map(({ link, reason }) => [link, reason]).should.deepEqual([
        ['crm.people/ghost', 'no-record'],
        ['labs:plan', 'no-wiki'],
        ['labs:nope', 'no-wiki'],
        ['nowhere:x', 'no-wiki']
      ])

      const set = await rpc('wiki.set', { path: 'acme:crm.people', value: { id: 'jo', see: '[[crm.gone]]' } })
      set.result.problems.map((problem) => problem.link).should.deepEqual(['crm.gone'])
    })

    it('answers a move and a removal with the links they left pointing at nothing', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:crm', content: 'CRM.' })
      await rpc('wiki.write', { path: 'acme:about', content: 'See [[crm]].' })
      await rpc('wiki.write', { path: 'labs:', content: 'Labs.' })
      await rpc('wiki.write', { path: 'labs:notes', content: 'See [[acme:crm]].' })

      const moved = await rpc('wiki.move', { from: 'acme:crm', to: 'acme:sales' })
      moved.result.fullPath.should.equal('acme:sales')
      moved.result.brokenLinks.total.should.equal(2)
      moved.result.brokenLinks.links.map((link) => [link.fullPath, link.target.fullPath]).should.deepEqual([
        ['acme:about', 'acme:crm'],
        ['labs:notes', 'acme:crm']
      ])
      // A mover who cannot read labs is told only of what they can see.
      await rpc('wiki.move', { from: 'acme:sales', to: 'acme:crm' })
      const removed = await rpc('wiki.remove', { path: 'acme:crm' }, 'acme-token')
      removed.result.brokenLinks.links.map((link) => link.fullPath).should.deepEqual(['acme:about'])
      removed.result.brokenLinks.total.should.equal(1)
    })

    it('checks a wiki for the links it holds that resolve to nothing', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:about', content: 'See [[gone]] and [[about]].' })
      await rpc('wiki.write', { path: 'acme:about.team', content: 'Also [[gone]].' })
      await rpc('wiki.write', { path: 'labs:', content: 'Labs.' })
      await rpc('wiki.write', { path: 'labs:plan', content: 'Plan.' })
      await rpc('wiki.write', { path: 'acme:links', content: '[[labs:plan]] and [[labs:nope]]' })
      const checked = await rpc('wiki.check', { path: 'acme:' }, 'read-token')
      checked.result.problems.map(({ link, sources }) => [link, sources.map((source) => source.fullPath)]).should.deepEqual([
        ['gone', ['acme:about', 'acme:about.team']],
        ['labs:nope', ['acme:links']]
      ])
      // Checked by someone who cannot read labs, every link into it is a link to no wiki.
      const guest = await rpc('wiki.check', { path: 'acme:links' }, 'acme-token')
      guest.result.problems.map(({ link, reason }) => [link, reason]).should.deepEqual([['labs:plan', 'no-wiki'], ['labs:nope', 'no-wiki']])
    })

    it('enforces a declared schema on put', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:survey', content: 'Survey.' })
      await rpc('wiki.updateMeta', {
        path: 'acme:survey',
        metadata: { schema: { type: 'object', required: ['vote'] } }
      })
      const bad = await rpc('wiki.set', { path: 'acme:survey', value: { nope: 1 } }, 'agent-token')
      bad.error.data.code.should.equal('VALIDATION_ERROR')
      const good = await rpc('wiki.set', { path: 'acme:survey', value: { vote: 'yes' } }, 'agent-token')
      good.result.record.vote.should.equal('yes')
    })

    it('merges metadata as an authored write', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:doc', content: 'body', metadata: { type: 'markdown' } })
      const denied = await rpc('wiki.updateMeta', { path: 'acme:doc', metadata: { key: 'id' } }, 'read-token')
      denied.error.data.code.should.equal('UNAUTHORIZED')
      const merged = await rpc('wiki.updateMeta', { path: 'acme:doc', metadata: { key: 'id' } })
      merged.result.changed.should.be.true()
      merged.result.node.metadata.should.deepEqual({ type: 'markdown', key: 'id' })
      merged.result.node.fullPath.should.equal('acme:doc')
    })

    it('refuses record operations when the host has no record store', async () => {
      const { rpc } = await createTestApi({ records: false })
      await rpc('wiki.write', { path: 'acme:usage', content: 'API usage.' })
      const put = await rpc('wiki.set', { path: 'acme:usage', value: { n: 1 } })
      put.error.data.code.should.equal('RECORDS_UNAVAILABLE')
    })
  })

  describe('wiki.list', () => {
    it('lists wikis for any authenticated reader', async () => {
      const { rpc } = await createTestApi()
      const empty = await rpc('wiki.list', {}, 'read-token')
      empty.result.should.deepEqual([])
      await rpc('wiki.write', { path: 'acme:', content: 'a' })
      await rpc('wiki.write', { path: 'other:', content: 'o' })
      const listed = await rpc('wiki.list', {}, 'read-token')
      listed.result.map((wiki) => wiki.fullPath).should.deepEqual(['acme:', 'other:'])
    })

    it('shows a wiki-scoped token only its wikis', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:', content: 'a' })
      await rpc('wiki.write', { path: 'other:', content: 'o' })
      const listed = await rpc('wiki.list', {}, 'acme-token')
      listed.result.map((wiki) => wiki.fullPath).should.deepEqual(['acme:'])
    })
  })

  describe('wiki.snapshot', () => {
    it('returns historical snapshots', async () => {
      const { rpc } = await createTestApi()
      await rpc('wiki.write', { path: 'acme:', content: 'root' })
      const doc = await rpc('wiki.write', { path: 'acme:doc', content: 'v1' })
      await rpc('wiki.write', { path: 'acme:later', content: 'later' })
      const snapshot = await rpc('wiki.snapshot', {
        wiki: 'acme', changeId: doc.result.node.changeId
      })
      snapshot.result.nodes.map((node) => node.fullPath).should.deepEqual(['acme:', 'acme:doc'])
    })
  })

  describe('protocol', () => {
    it('rejects unknown methods', async () => {
      const { rpc } = await createTestApi()
      const body = await rpc('wiki.nope', {})
      body.error.code.should.equal(-32601)
    })

    it('rejects malformed requests', async () => {
      const { baseUrl } = await createTestApi()
      const response = await fetch(`${baseUrl}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer human-token' },
        body: JSON.stringify({ method: 'wiki.read' })
      })
      const body = await response.json()
      body.error.code.should.equal(-32600)
    })

    it('answers malformed JSON with a parse error', async () => {
      const { baseUrl } = await createTestApi()
      const response = await fetch(`${baseUrl}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer human-token' },
        body: '{ not json'
      })
      const body = await response.json()
      body.error.code.should.equal(-32700)
    })

    it('answers CORS preflight', async () => {
      const { baseUrl } = await createTestApi()
      const response = await fetch(`${baseUrl}/rpc`, { method: 'OPTIONS' })
      response.status.should.equal(204)
      response.headers.get('access-control-allow-origin').should.equal('*')
    })

    it('serves /health', async () => {
      const { baseUrl } = await createTestApi()
      const response = await fetch(`${baseUrl}/health`)
      const body = await response.json()
      body.ok.should.be.true()
    })
  })

  describe('method declarations', () => {
    it('declare every method in the table, and nothing else', async () => {
      const { kit } = await createTestApi()
      const { createWikiMethods, METHOD_DECLARATIONS } = await import('../lib/api/index.js')
      const methods = createWikiMethods({ kit })
      Object.keys(methods).sort().should.deepEqual(Object.keys(METHOD_DECLARATIONS).sort())
      for (const declaration of Object.values(METHOD_DECLARATIONS)) {
        declaration.should.have.properties(['params', 'returns', 'action'])
        ;['read', 'write', 'set', 'delete'].should.containEql(declaration.action)
      }
      METHOD_DECLARATIONS['wiki.getChange'].params.changeId.should.equal('number?')
      // and say, in words, what each does and what each param means
      for (const [name, declaration] of Object.entries(METHOD_DECLARATIONS)) {
        declaration.describe.should.match(/\S+ .*\.$/, name)
        Object.keys(declaration.about).sort().should.deepEqual(Object.keys(declaration.params).sort(), name)
      }
      METHOD_DECLARATIONS['wiki.set'].params.value.should.equal('object')
    })

    it('refuse a call whose params miss or mistype what is declared, naming the param', async () => {
      const { kit } = await createTestApi()
      const { createWikiMethods } = await import('../lib/api/index.js')
      const { ValidationError } = await import('../lib/kit/index.js')
      const methods = createWikiMethods({ kit })
      const principal = { actor: { type: 'human', id: 'host_user', onBehalfOf: null } }
      await methods['wiki.write'](principal, { path: 'declared:', content: 'x' })

      await methods['wiki.read'](principal, {}).should.be.rejectedWith(ValidationError, { message: 'path is required', details: { param: 'path' } })
      await methods['wiki.read'](principal, { path: 'declared:', changeId: '1' }).should.be.rejectedWith(ValidationError, { message: 'changeId must be a number', details: { param: 'changeId' } })
      await methods['wiki.set'](principal, { path: 'declared:', value: [1] }).should.be.rejectedWith(ValidationError, { message: 'value must be an object', details: { param: 'value' } })
      await methods['wiki.records'](principal, { path: 'declared:', reverse: 'yes' }).should.be.rejectedWith(ValidationError, { message: 'reverse must be a boolean', details: { param: 'reverse' } })
      await methods['wiki.read'](principal, ['declared']).should.be.rejectedWith(ValidationError, { message: 'params must be an object' })
      // optional params may be null or absent
      const page = await methods['wiki.read'](principal, { path: 'declared:', changeId: null })
      page.content.should.equal('x')
    })

    it('validateParams stands alone for hosts that check before dispatch', async () => {
      const { validateParams } = await import('../lib/api/index.js')
      const { ValidationError } = await import('../lib/kit/index.js')
      ;(() => validateParams('wiki.getRevision', { wiki: 'w' })).should.throw(ValidationError, { details: { param: 'revisionId' } })
      ;(() => validateParams('wiki.getRevision', { wiki: 'w', revisionId: 'r' })).should.not.throw()
      ;(() => validateParams('wiki.nope', {})).should.throw(/no such method/)
    })
  })

  describe('method table (host embedding)', () => {
    it('exposes transport-neutral methods for a host RPC server', async () => {
      const { kit } = await createTestApi()
      const { createWikiMethods } = await import('../lib/api/index.js')
      const methods = createWikiMethods({ kit }) // no auth: host guards calls itself
      const principal = { actor: { type: 'human', id: 'host_user', onBehalfOf: null } }
      const created = await methods['wiki.write'](principal, { path: 'hosted:', content: 'via host' })
      created.created.should.be.true()
      const node = await methods['wiki.read'](principal, { path: 'hosted:' })
      node.content.should.equal('via host')
      const commit = await methods['wiki.getChange'](principal, { wiki: 'hosted', changeId: node.changeId })
      commit.actor.id.should.equal('host_user')
    })
  })
})

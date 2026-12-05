import 'should'
import { createTestKit, seedAcme, human } from './helpers.js'
import { openRecordStore } from '../../lib/api/index.js'
import { startDynoxide, uniqueTable } from '../dynoxide.js'

// A wiki's position is what a site holds to ask "has this wiki moved?":
// it must change with everything a site would hear of, and with nothing else.
describe('a wiki\'s position', () => {
  let dynoxide

  before(async () => {
    dynoxide = await startDynoxide()
  })

  after(() => {
    dynoxide.stop()
  })

  async function positioned () {
    const records = openRecordStore({ endpoint: dynoxide.endpoint, table: uniqueTable() })
    const { kit } = await createTestKit({ records })
    const { wikiId } = await seedAcme(kit)
    const seen = new Set()
    // The position now, which must be one never seen before.
    const moved = async (what) => {
      const position = await kit.getPosition({ wikiId })
      seen.has(position).should.equal(false, `${what} moves the wiki`)
      seen.add(position)
      return position
    }
    return { kit, wikiId, moved }
  }

  it('stays where it is while nothing changes, reads included', async () => {
    const { kit, wikiId, moved } = await positioned()
    const at = await moved('the start')
    await kit.getTree({ wikiId, path: '' })
    await kit.getNode({ wikiId, path: 'about' })
    ;(await kit.getPosition({ wikiId })).should.equal(at)
    // a write that changes nothing makes no change
    const page = await kit.getNode({ wikiId, path: 'about' })
    await kit.setNode({ wikiId, path: 'about', content: page.content, actor: human })
    ;(await kit.getPosition({ wikiId })).should.equal(at)
  })

  it('moves with every page change, record write and note', async () => {
    const { kit, wikiId, moved } = await positioned()
    await moved('the start')

    await kit.setNode({ wikiId, path: 'tasks', content: 'Tasks', metadata: { key: 'id' }, actor: human })
    await moved('a page written')
    await kit.putRecord({ wikiId, path: 'tasks', value: { id: 'a', done: false }, actor: human })
    await moved('a row set')
    await kit.putRecord({ wikiId, path: 'tasks', value: { id: 'a', done: true }, actor: human })
    await moved('a row replaced')
    await kit.deleteRecord({ wikiId, path: 'tasks', key: 'a', actor: human })
    await moved('a row deleted')

    // a log's entries are in no journal of changes
    await kit.setNode({ wikiId, path: 'visits', content: 'Visits', actor: human })
    await moved('a log made')
    await kit.putRecord({ wikiId, path: 'visits', value: { n: 1 }, actor: human })
    await moved('a log entry')

    // nor is a person's own row
    await kit.setNode({ wikiId, path: 'progress', content: 'Progress', metadata: { key: 'id', personal: true }, actor: human })
    await moved('a personal table made')
    await kit.putRecord({ wikiId, path: 'progress', value: { id: 'l1' }, actor: human, owner: human.id })
    await moved('a person\'s own row set')
    await kit.deleteRecord({ wikiId, path: 'progress', key: 'l1', actor: human, owner: human.id })
    await moved('a person\'s own row deleted')

    const note = await kit.addNote({ wikiId, path: 'about', body: 'check this', actor: human })
    await moved('a note added')
    await kit.resolveNote({ wikiId, path: 'about', noteId: note.id, actor: human })
    await moved('a note resolved')

    await kit.moveNode({ wikiId, fromPath: 'tasks', toPath: 'todo', actor: human })
    await moved('a page moved')
    await kit.deleteNode({ wikiId, path: 'visits', actor: human })
    await moved('a page removed')
  })

  it('is each wiki\'s own', async () => {
    const { kit, wikiId } = await positioned()
    const other = await kit.createWiki({ slug: 'other', content: 'Other', actor: human })
    const at = await kit.getPosition({ wikiId })
    await kit.addNote({ wikiId: other.id, path: '', body: 'elsewhere', actor: human })
    ;(await kit.getPosition({ wikiId })).should.equal(at)
  })
})

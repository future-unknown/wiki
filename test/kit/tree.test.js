import 'should'
import { createTestKit, seedAcme, human } from './helpers.js'
import { summaryOf, SUMMARY_MAX } from '../../lib/kit/index.js'

describe('a page in a line (summaryOf)', () => {
  it('is the description its metadata declares, before anything its text says', () => {
    summaryOf({ description: 'How we deploy.' }, '# Deploy\n\nFirst prose.').should.equal('How we deploy.')
  })

  it('is the first paragraph of prose, past headings, lists, tables and code', () => {
    const text = '# Deploy\n\n- one\n- two\n\n```\ncode here\n\nmore code\n```\n\n| a | b |\n|---|---|\n\nShip with the\n[release tool](http://x) and **wait**.\n\nLater.'
    summaryOf({}, text).should.equal('Ship with the release tool and wait.')
  })

  it('falls back to the first line that is not a heading', () => {
    summaryOf({}, '# Steps\n\n- run the checks\n- deploy').should.equal('run the checks')
    summaryOf(null, '| name | role |\n|---|---|\n| a | b |').should.equal('name | role |')
  })

  it('is null for a page that says nothing', () => {
    ;(summaryOf({}, '') === null).should.be.true()
    ;(summaryOf({}, '# Only a heading') === null).should.be.true()
    ;(summaryOf({ description: '  ' }, undefined) === null).should.be.true()
  })

  it('is never longer than its limit', () => {
    const long = summaryOf({}, 'word '.repeat(200))
    long.length.should.be.belowOrEqual(SUMMARY_MAX)
    long.endsWith('…').should.be.true()
    summaryOf({ description: 'x'.repeat(900) }, '').length.should.equal(SUMMARY_MAX)
  })
})

describe('a tree carries no page text', () => {
  it('says each page in a line and how long its text is', async () => {
    const { kit } = await createTestKit()
    const { wikiId } = await seedAcme(kit)
    const tree = await kit.getTree({ wikiId, path: '' })
    const about = tree.children.find((child) => child.slug === 'about')
    const foo = about.children.find((child) => child.slug === 'foo')
    foo.summary.should.equal('This is all about foo')
    foo.size.should.equal('This is all about foo'.length)
    for (const node of [tree, about, foo]) node.should.not.have.property('content')
  })

  it('says a declared description, and follows the page as it changes', async () => {
    const { kit } = await createTestKit()
    const { wikiId } = await seedAcme(kit)
    await kit.setNode({ wikiId, path: 'about.foo', content: 'x'.repeat(50000), metadata: { description: 'Everything about foo.' }, actor: human })
    const foo = await kit.getTree({ wikiId, path: 'about.foo', depth: 0 })
    foo.summary.should.equal('Everything about foo.')
    foo.size.should.equal(50000)
    JSON.stringify(foo).length.should.be.below(2000)
  })

  it('a tree of the past is as terse', async () => {
    const { kit } = await createTestKit()
    const { wikiId } = await seedAcme(kit)
    const before = (await kit.getNode({ wikiId, path: 'about.foo' })).changeId
    await kit.setNode({ wikiId, path: 'about.foo', content: 'Rewritten since.', actor: human })
    const then = await kit.getTree({ wikiId, path: 'about.foo', changeId: before })
    then.summary.should.equal('This is all about foo')
    then.size.should.equal('This is all about foo'.length)
    then.should.not.have.property('content')
  })
})

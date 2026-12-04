import 'should'
import { createTestKit, seedAcme, human } from './helpers.js'
import { summaryOf, SUMMARY_MAX } from '../../lib/kit/index.js'
import { preview } from '../../lib/cli/render.js'

describe('a page in a line (summaryOf)', () => {
  it('is the description its metadata declares, on one line', () => {
    summaryOf({ description: ' How we\n deploy. ' }).should.equal('How we deploy.')
  })

  it('is null for a page that declares none: nothing is made up from its text', () => {
    ;(summaryOf({}) === null).should.be.true()
    ;(summaryOf(null) === null).should.be.true()
    ;(summaryOf({ description: '  ' }) === null).should.be.true()
    ;(summaryOf({ description: 7 }) === null).should.be.true()
  })

  it('is never longer than its limit', () => {
    const long = summaryOf({ description: 'word '.repeat(200) })
    long.length.should.be.belowOrEqual(SUMMARY_MAX)
    long.endsWith('…').should.be.true()
  })
})

describe('a tree carries no page text', () => {
  it('says each page in a line and how long its text is', async () => {
    const { kit } = await createTestKit()
    const { wikiId } = await seedAcme(kit)
    const tree = await kit.getTree({ wikiId, path: '' })
    const about = tree.children.find((child) => child.slug === 'about')
    const foo = about.children.find((child) => child.slug === 'foo')
    ;(foo.summary === null).should.be.true()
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
    await kit.setNode({ wikiId, path: 'about.foo', metadata: { description: 'About foo.' }, actor: human })
    const before = (await kit.getNode({ wikiId, path: 'about.foo' })).changeId
    await kit.setNode({ wikiId, path: 'about.foo', content: 'Rewritten since.', metadata: { description: 'Changed.' }, actor: human })
    const then = await kit.getTree({ wikiId, path: 'about.foo', changeId: before })
    then.summary.should.equal('About foo.')
    then.size.should.equal('This is all about foo'.length)
    then.should.not.have.property('content')
  })
})

describe('a tree\'s preview in the CLI', () => {
  it('is a page\'s title, or the description it declares, and nothing for a page with neither', () => {
    preview({ title: 'Foo', summary: 'About foo.' }).should.equal('Foo')
    preview({ title: null, summary: 'About foo.' }).should.equal('About foo.')
    preview({ title: null, summary: null }).should.equal('')
  })
})

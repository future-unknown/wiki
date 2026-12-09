/**
 * wiki API layer.
 *
 * Two doors, one set of rules:
 *
 *   createWikiMethods({ kit, auth })  transport-neutral JSON-RPC method
 *                                     table — mount these on any host's
 *                                     RPC server (each method takes
 *                                     (principal, params))
 *
 *   createWikiRouter({ kit, auth })   an express.Router exposing the
 *                                     table at POST /rpc for standalone
 *                                     or embedded Express apps
 *
 * This layer owns authentication hooks, authorization checks, transport
 * validation, and error mapping. It contains no SQL and no domain rules:
 * full public paths resolve to (wikiId, relative path) and go to the kit.
 */

import express from 'express'
import {
  WikiError,
  ValidationError,
  NotFoundError,
  CrossWikiMoveError,
  parseFullPath,
  joinFullPath,
  assertValidSlug
} from '../kit/index.js'
import { UnauthenticatedError, UnauthorizedError } from './auth.js'
import { parseLinks, recordLinks } from '../kit/links.js'
import { summaryOf } from '../kit/summary.js'

export { createStaticTokenAuth, UnauthenticatedError, UnauthorizedError } from './auth.js'
export { METHOD_DECLARATIONS, validateParams } from './declarations.js'
import { METHOD_DECLARATIONS, validateParams } from './declarations.js'
export { openDatabase } from './db.js'
export { openRecordStore } from './records.js'

const RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  DOMAIN_ERROR: -32000
}

const fullPathOf = joinFullPath

// A root node's slug is its wiki's address, which is the caller's to
// name (see `names`); every other node's slug is its own.
function decorateNode (rootSlug, node) {
  const addressed = node.path === '' ? { slug: rootSlug } : {}
  return { ...node, ...addressed, fullPath: fullPathOf(rootSlug, node.path) }
}

// A page as a write answers with it: where it is, its revision and its
// metadata, and of its text only what a tree says (its summary and its
// length). Whoever wrote the page has its text, and wiki.read gives it to
// anyone else; an answer the size of the page helps neither.
function decorateWritten (rootSlug, { content, ...node }) {
  return decorateNode(rootSlug, { ...node, summary: summaryOf(node.metadata), size: typeof content === 'string' ? content.length : 0 })
}

// Callers address a wiki by the slug it is stored under.
const STORED_NAMES = Object.freeze({
  stored: (slug) => slug,
  addressed: (slug) => slug
})

function decorateTree (rootSlug, tree) {
  return {
    ...decorateNode(rootSlug, tree),
    children: tree.children.map((child) => decorateTree(rootSlug, child))
  }
}

/**
 * Build the transport-neutral method table. Every method has the shape
 * `(principal, params) => result` and throws domain errors; hosts map
 * those to their wire format (createWikiRouter does this for JSON-RPC).
 *
 * `auth.authorize(principal, operation)` is consulted per call when
 * provided; hosts that guard calls themselves may omit it.
 *
 * `names` separates the slug a caller addresses a wiki by from the slug
 * the kit stores it under, for a host whose addresses carry a name that
 * can change (an owner's, say) while storage should not have to:
 * `stored(addressed)` is the stored slug, or null for no wiki this
 * caller can address; `addressed(stored)` is the caller's slug for a
 * stored wiki, or null to leave it out of listings. Every path in and
 * out uses the addressed slug. Without it the two are the same.
 *
 * @param {{ kit: object, auth?: { authorize?: Function }, names?: { stored: Function, addressed: Function } }} options
 */
export function createWikiMethods ({ kit, auth, names = STORED_NAMES }) {
  if (!kit) throw new Error('kit is required')
  const authorize = auth?.authorize
    ? auth.authorize.bind(auth)
    : async () => {}

  /**
   * Resolve a full public path to { wiki, relPath, rootSlug }.
   * Throws NotFoundError when the wiki root does not exist.
   */
  async function resolveWiki (fullPath) {
    const { slug, path } = parseFullPath(fullPath)
    const wiki = await storedWiki(slug)
    if (!wiki) throw new NotFoundError('wiki not found', { wiki: slug })
    return { wiki, relPath: path, rootSlug: slug }
  }

  /**
   * Resolve a wiki by its name alone (a `wiki` param) to
   * { wiki, rootSlug }. Throws NotFoundError when it does not exist.
   */
  async function resolveNamed (slug) {
    assertValidSlug(slug)
    const wiki = await storedWiki(slug)
    if (!wiki) throw new NotFoundError('wiki not found', { wiki: slug })
    return { wiki, rootSlug: slug }
  }

  // The address a stored wiki goes by for this caller, or null when they
  // cannot name it or may not read it: a link into it reads as a link to
  // no wiki, and a source in it is not shown.
  function readableAddresses (principal) {
    const known = new Map()
    return async (stored) => {
      if (!known.has(stored)) {
        let slug = names.addressed(stored)
        if (slug) {
          try {
            await authorize(principal, { action: 'wiki:read', wiki: slug, path: fullPathOf(slug, '') })
          } catch (error) {
            if (!(error instanceof UnauthorizedError)) throw error
            slug = null
          }
        }
        known.set(stored, slug)
      }
      return known.get(stored)
    }
  }

  // The kit's link problems as a caller reads them: each link as written,
  // why it resolves to nothing in a sentence, and the page it most likely
  // meant. A link into a wiki the caller cannot read is a link to no
  // wiki, whatever that wiki holds. `wiki` is the target wiki's address,
  // null for the source's own.
  async function linkProblems (principal, { problems, unchecked }, ownSlug) {
    const addressOf = readableAddresses(principal)
    const out = []
    for (const problem of problems) {
      const written = (problem.wiki ? problem.wiki + ':' : '') + problem.path + (problem.key ? '/' + problem.key : '')
      const address = problem.wiki ? await addressOf(problem.wiki) : ownSlug
      const reason = address ? problem.reason : 'no-wiki'
      const prefix = problem.wiki ? problem.wiki + ':' : ''
      const message = reason === 'no-wiki'
        ? `no wiki named ${problem.wiki}`
        : reason === 'no-record'
          ? `no record ${problem.key} in ${prefix}${problem.path}`
          : `no page ${problem.path || '(root)'} in ${problem.wiki ? 'the ' + problem.wiki + ' wiki' : 'this wiki'}` +
            (problem.suggestion ? `; did you mean [[${prefix}${problem.suggestion}]]?` : '')
      out.push({
        link: written,
        wiki: reason === 'no-wiki' ? null : address,
        path: problem.path,
        key: problem.key,
        reason,
        message,
        suggestion: reason === 'no-page' && problem.suggestion ? prefix + problem.suggestion : null,
        ...(problem.sources ? { sources: problem.sources.map((source) => ({ ...source, fullPath: fullPathOf(ownSlug, source.path) })) } : {})
      })
    }
    if (unchecked) {
      out.push({ link: null, wiki: null, path: null, key: null, reason: 'unchecked', message: `${unchecked} record ${unchecked === 1 ? 'link was' : 'links were'} not checked`, suggestion: null })
    }
    return out
  }

  // What a page's or record's links resolve to, checked once it is
  // written. A link into a wiki the caller cannot read is never looked
  // up: every such link reads as a link to no wiki, so which of them
  // would resolve says nothing about what that wiki holds.
  async function writtenProblems (principal, wiki, relPath, slug, links) {
    const addressOf = readableAddresses(principal)
    const checked = []
    const unreadable = []
    for (const [order, link] of links.entries()) {
      const placed = { ...link, order }
      if (link.wiki && !(await addressOf(link.wiki))) unreadable.push(placed)
      else checked.push(placed)
    }
    const result = await kit.checkLinks({ wikiId: wiki.id, path: relPath, links: checked })
    const seen = new Set()
    const hidden = unreadable.filter((link) => {
      const id = `${link.wiki}:${link.path}/${link.key ?? ''}`
      return !seen.has(id) && seen.add(id)
    }).map((link) => ({ ...link, reason: 'no-wiki', suggestion: null }))
    const problems = [...result.problems, ...hidden].sort((a, b) => a.order - b.order).map(({ order, ...problem }) => problem)
    return linkProblems(principal, { problems, unchecked: result.unchecked }, slug)
  }

  function pageProblems (principal, wiki, relPath, slug, content) {
    return writtenProblems(principal, wiki, relPath, slug, parseLinks(content ?? ''))
  }

  // The links a move or removal left pointing at nothing, from the wikis
  // the caller may read, by their full paths, and how many there are.
  async function leftBroken (principal, wiki, relPath, rootSlug) {
    const addressOf = readableAddresses(principal)
    const unreadable = await unreadableWikis(addressOf, wiki)
    const { links, total } = await kit.linksLeftBroken({ wikiId: wiki.id, path: relPath, unreadable })
    const shown = []
    for (const link of links) {
      const slug = link.wiki === wiki.slug ? rootSlug : await addressOf(link.wiki)
      shown.push({ fullPath: fullPathOf(slug, link.path), key: link.key, target: { fullPath: fullPathOf(rootSlug, link.target.path), key: link.target.key } })
    }
    return { links: shown, total }
  }

  // The store's other wikis this caller cannot read, by stored name.
  async function unreadableWikis (addressOf, wiki) {
    const unreadable = []
    for (const other of await kit.listWikis()) {
      if (other.slug !== wiki.slug && !(await addressOf(other.slug))) unreadable.push(other.slug)
    }
    return unreadable
  }

  // Whose rows a call addresses on a personal table (see ./auth.js).
  // A call names no person and gets its principal's own; `person` names
  // one, and `mine` asks for the principal's own where it would
  // otherwise get everyone's. Reading a list as a principal who may see
  // everyone answers with everyone's; a principal who may only name
  // others (`others`) gets its own until it names one. On a shared table none of it
  // applies: `person` and `mine` are refused, so a call never believes
  // it narrowed a read that it did not.
  function personOf (principal) {
    return principal.person ?? principal.actor?.onBehalfOf ?? principal.actor?.id ?? null
  }

  async function rowsFor (principal, wiki, relPath, params, { list = false } = {}) {
    const named = params.person !== undefined && params.person !== null
    const { personal } = await kit.getDeclarations({ wikiId: wiki.id, path: relPath })
    if (!personal) {
      if (named || params.mine === true) {
        throw new ValidationError('person and mine apply to a personal table, and this page is not one', { path: relPath })
      }
      return { personal: false, scope: {} }
    }
    const self = personOf(principal)
    const all = principal.everyone === true
    if (named) {
      if (params.person !== self && !all && principal.others !== true) {
        throw new UnauthorizedError('another person\'s rows are read, written and deleted by the wiki\'s admins', { person: params.person })
      }
      return { personal: true, scope: { owner: params.person }, rows: { of: 'person', person: params.person } }
    }
    if (list && all && params.mine !== true) return { personal: true, scope: { everyone: true }, rows: { of: 'everyone' } }
    return { personal: true, scope: { owner: self }, rows: { of: 'person', person: self } }
  }

  // What a tree or a search shows of personal tables: the principal's
  // own rows, or everyone's for a principal who may see them.
  function viewOf (principal) {
    return principal.everyone === true ? { everyone: true } : { owner: personOf(principal) ?? undefined }
  }

  async function storedWiki (slug) {
    const stored = names.stored(slug)
    return stored ? kit.resolveWikiBySlug({ slug: stored }) : null
  }

  const table = {
    async 'wiki.list' (principal) {
      await authorize(principal, { action: 'wiki:read', wiki: null, path: null })
      const wikis = await kit.listWikis()
      // A listing shows what the principal may read: each wiki is
      // authorized individually, and refused ones are simply absent.
      const visible = []
      for (const wiki of wikis) {
        const slug = names.addressed(wiki.slug)
        if (!slug) continue
        try {
          await authorize(principal, { action: 'wiki:read', wiki: slug, path: fullPathOf(slug, '') })
          visible.push(decorateNode(slug, wiki))
        } catch (error) {
          if (!(error instanceof UnauthorizedError)) throw error
        }
      }
      return visible
    },

    async 'wiki.read' (principal, params) {
      const fullPath = params.path
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      await authorize(principal, { action: 'wiki:read', wiki: rootSlug, path: fullPath })
      const node = await kit.getNode({
        wikiId: wiki.id, path: relPath, changeId: params.changeId, at: params.at
      })
      return decorateNode(rootSlug, node)
    },

    async 'wiki.write' (principal, params) {
      const fullPath = params.path
      const { slug, path: relPath } = parseFullPath(fullPath)
      const wiki = await storedWiki(slug)

      if (!wiki) {
        // The wiki does not exist yet: any write bootstraps it. The
        // root (and intermediates) are created in the same commit.
        const stored = names.stored(slug)
        if (!stored) throw new NotFoundError('wiki not found', { wiki: slug })
        await authorize(principal, { action: 'wiki:create', wiki: slug, path: fullPath })
        const node = await kit.createWiki({
          slug: stored,
          path: relPath,
          title: params.title,
          content: params.content,
          metadata: params.metadata,
          actor: principal.actor,
          message: params.message
        })
        const problems = await pageProblems(principal, await storedWiki(slug), relPath, slug, params.content)
        return { node: decorateWritten(slug, node), changed: true, created: true, problems }
      }

      await authorize(principal, { action: 'wiki:write', wiki: slug, path: fullPath })
      const result = await kit.setNode({
        wikiId: wiki.id,
        path: relPath,
        title: params.title,
        content: params.content,
        metadata: params.metadata,
        ifRevision: params.ifRevision,
        actor: principal.actor,
        message: params.message
      })
      const problems = await pageProblems(principal, wiki, relPath, slug, result.node.content)
      return { node: decorateWritten(slug, result.node), changed: result.changed, created: result.created, problems }
    },

    async 'wiki.edit' (principal, params) {
      const fullPath = params.path
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      await authorize(principal, { action: 'wiki:write', wiki: rootSlug, path: fullPath })
      const result = await kit.editNode({
        wikiId: wiki.id,
        path: relPath,
        oldString: params.oldString,
        newString: params.newString,
        replaceAll: params.replaceAll,
        ifRevision: params.ifRevision,
        actor: principal.actor,
        message: params.message
      })
      const problems = await pageProblems(principal, wiki, relPath, rootSlug, result.node.content)
      return { node: decorateWritten(rootSlug, result.node), changed: result.changed, created: false, replaced: result.replaced, problems }
    },

    async 'wiki.tree' (principal, params) {
      const fullPath = params.path
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      await authorize(principal, { action: 'wiki:read', wiki: rootSlug, path: fullPath })
      const tree = await kit.getTree({
        wikiId: wiki.id, path: relPath, depth: params.depth, changeId: params.changeId, at: params.at, ...viewOf(principal)
      })
      return decorateTree(rootSlug, tree)
    },

    async 'wiki.search' (principal, params) {
      const fullPath = params.path
      const query = params.query
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      await authorize(principal, { action: 'wiki:read', wiki: rootSlug, path: fullPath })
      const results = await kit.search({
        wikiId: wiki.id, path: relPath, query, limit: params.limit, ...viewOf(principal)
      })
      return results.map((result) => ({ ...result, fullPath: fullPathOf(rootSlug, result.path) }))
    },

    async 'wiki.history' (principal, params) {
      const fullPath = params.path
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      await authorize(principal, { action: 'wiki:read', wiki: rootSlug, path: fullPath })
      // With a key, the history of one row: its versions, paged.
      if (params.key !== undefined && params.key !== null) {
        const { scope, rows } = await rowsFor(principal, wiki, relPath, params)
        const result = await kit.getRecordHistory({
          wikiId: wiki.id, path: relPath, key: params.key, limit: params.limit, cursor: params.cursor, ...scope
        })
        return { fullPath, key: params.key, ...(rows ? { rows } : {}), ...result }
      }
      if (params.person !== undefined && params.person !== null) {
        throw new ValidationError('person names whose row a key reads; a page\'s history takes none', { param: 'person' })
      }
      if (params.cursor !== undefined && params.cursor !== null) {
        throw new ValidationError('cursor pages a row\'s versions; a page\'s history takes limit alone', { param: 'cursor' })
      }
      const history = await kit.getNodeHistory({
        wikiId: wiki.id, path: relPath, limit: params.limit
      })
      return history.map((entry) => ({ ...entry, fullPath }))
    },

    async 'wiki.changes' (principal, params) {
      const fullPath = params.path
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      await authorize(principal, { action: 'wiki:read', wiki: rootSlug, path: fullPath })
      const entries = await kit.getChanges({
        wikiId: wiki.id, path: relPath, limit: params.limit, before: params.before, records: params.records === true
      })
      // Each page a change touched carries its own full path, and a
      // batch of record writes its table's.
      return entries.map((entry) => (entry.records
        ? { ...entry, records: { ...entry.records, fullPath: fullPathOf(rootSlug, entry.records.path) } }
        : { ...entry, pages: entry.pages.map((page) => ({ ...page, fullPath: fullPathOf(rootSlug, page.path) })) }))
    },

    async 'wiki.move' (principal, params) {
      const from = params.from
      const to = params.to
      const parsedFrom = parseFullPath(from)
      const parsedTo = parseFullPath(to)
      if (parsedFrom.slug !== parsedTo.slug) {
        throw new CrossWikiMoveError('cannot move between wikis', { from, to })
      }
      const { wiki, rootSlug } = await resolveWiki(from)
      await authorize(principal, { action: 'wiki:write', wiki: rootSlug, path: from })
      const node = await kit.moveNode({
        wikiId: wiki.id,
        fromPath: parsedFrom.path,
        toPath: parsedTo.path,
        ifRevision: params.ifRevision,
        actor: principal.actor,
        message: params.message
      })
      return { ...decorateWritten(rootSlug, node), brokenLinks: await leftBroken(principal, wiki, parsedFrom.path, rootSlug) }
    },

    async 'wiki.remove' (principal, params) {
      const fullPath = params.path
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      await authorize(principal, { action: 'wiki:delete', wiki: rootSlug, path: fullPath })
      const result = await kit.deleteNode({
        wikiId: wiki.id,
        path: relPath,
        recursive: params.recursive,
        ifRevision: params.ifRevision,
        ifChange: params.ifChange,
        actor: principal.actor,
        message: params.message
      })
      return {
        changeId: result.changeId,
        deletedPaths: result.deletedPaths.map((deleted) => fullPathOf(rootSlug, deleted)),
        brokenLinks: await leftBroken(principal, wiki, relPath, rootSlug)
      }
    },

    async 'wiki.check' (principal, params) {
      const fullPath = params.path
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      await authorize(principal, { action: 'wiki:read', wiki: rootSlug, path: fullPath })
      const unreadable = await unreadableWikis(readableAddresses(principal), wiki)
      const result = await kit.brokenLinks({ wikiId: wiki.id, path: relPath, unreadable })
      return { fullPath, problems: await linkProblems(principal, result, rootSlug) }
    },

    async 'wiki.notes' (principal, params) {
      const fullPath = params.path
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      await authorize(principal, { action: 'wiki:read', wiki: rootSlug, path: fullPath })
      const notes = await kit.listNotes({
        wikiId: wiki.id,
        path: relPath,
        includeResolved: params.includeResolved,
        subtree: params.subtree
      })
      // Each note names its own page: in subtree mode pages differ per note.
      return notes.map((note) => ({ ...note, fullPath: fullPathOf(rootSlug, note.path) }))
    },

    async 'wiki.addNote' (principal, params) {
      const fullPath = params.path
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      await authorize(principal, { action: 'wiki:write', wiki: rootSlug, path: fullPath })
      const note = await kit.addNote({
        wikiId: wiki.id, path: relPath, body: params.body, actor: principal.actor
      })
      return { ...note, fullPath }
    },

    async 'wiki.resolveNote' (principal, params) {
      const fullPath = params.path
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      await authorize(principal, { action: 'wiki:write', wiki: rootSlug, path: fullPath })
      const note = await kit.resolveNote({
        wikiId: wiki.id, path: relPath, noteId: params.noteId, actor: principal.actor
      })
      return { ...note, fullPath }
    },

    async 'wiki.set' (principal, params) {
      const fullPath = params.path
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      // Writing records is its own action, distinct from authoring:
      // emitter principals can be scoped to report data and nothing else.
      await authorize(principal, { action: 'wiki:set', wiki: rootSlug, path: fullPath })
      // A write to a personal table is the writer's own row, or the row
      // of the person an admin names.
      const { personal, scope, rows } = await rowsFor(principal, wiki, relPath, { person: params.person })
      const record = await kit.putRecord({
        wikiId: wiki.id,
        path: relPath,
        value: params.value,
        ts: params.ts,
        ifVersion: params.ifVersion,
        ifAbsent: params.ifAbsent,
        actor: principal.actor,
        ...scope
      })
      // A personal row's links are not indexed, so none are checked.
      const problems = personal ? [] : await writtenProblems(principal, wiki, relPath, rootSlug, recordLinks(record))
      return { fullPath, ...(rows ? { rows } : {}), record, problems }
    },

    async 'wiki.del' (principal, params) {
      const fullPath = params.path
      const key = params.key
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      // Deleting a record is curation, not emission: it needs the
      // write grant, so a set-scoped emitter cannot destroy data.
      await authorize(principal, { action: 'wiki:write', wiki: rootSlug, path: fullPath })
      const { scope, rows } = await rowsFor(principal, wiki, relPath, params)
      const result = await kit.deleteRecord({
        wikiId: wiki.id, path: relPath, key, actor: principal.actor, ...scope
      })
      return { fullPath, ...(rows ? { rows } : {}), record: result.record }
    },

    async 'wiki.get' (principal, params) {
      const fullPath = params.path
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      await authorize(principal, { action: 'wiki:read', wiki: rootSlug, path: fullPath })
      const { scope, rows } = await rowsFor(principal, wiki, relPath, params)
      const result = await kit.getRecords({ wikiId: wiki.id, path: relPath, key: params.key, ...scope })
      return { fullPath, ...(rows ? { rows } : {}), ...result }
    },

    async 'wiki.records' (principal, params) {
      const fullPath = params.path
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      await authorize(principal, { action: 'wiki:read', wiki: rootSlug, path: fullPath })
      // A moment and the latest read one person's rows: an admin who
      // names nobody reads their own then.
      const list = !params.latest && (params.at === undefined || params.at === null) &&
        params.since === undefined && params.until === undefined
      const { scope, rows } = await rowsFor(principal, wiki, relPath, params, { list })
      const result = await kit.getRecords({
        wikiId: wiki.id,
        path: relPath,
        latest: params.latest,
        since: params.since,
        until: params.until,
        limit: params.limit,
        cursor: params.cursor,
        reverse: params.reverse,
        at: params.at,
        ...scope
      })
      return { fullPath, ...(rows ? { rows } : {}), ...result }
    },

    async 'wiki.clear' (principal, params) {
      const fullPath = params.path
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      await authorize(principal, { action: 'wiki:write', wiki: rootSlug, path: fullPath })
      const { personal, scope } = await rowsFor(principal, wiki, relPath, params)
      if (!personal) throw new ValidationError('only a personal table is cleared of one person\'s rows', { path: relPath })
      const result = await kit.clearOwnerRecords({ wikiId: wiki.id, path: relPath, owner: scope.owner, actor: principal.actor })
      return { fullPath, rows: { of: 'person', person: result.owner }, cleared: { rows: result.rows, versions: result.versions } }
    },

    async 'wiki.recordOwners' (principal, params) {
      const fullPath = params.path
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      await authorize(principal, { action: 'wiki:read', wiki: rootSlug, path: fullPath })
      if (principal.everyone !== true && principal.others !== true) {
        throw new UnauthorizedError('the people a personal table holds rows for are listed for the wiki\'s admins', {})
      }
      const result = await kit.getRecordOwners({ wikiId: wiki.id, path: relPath, limit: params.limit, after: params.after })
      return { fullPath, ...result }
    },

    async 'wiki.getVersion' (principal, params) {
      const fullPath = params.path
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      await authorize(principal, { action: 'wiki:read', wiki: rootSlug, path: fullPath })
      const { scope, rows } = await rowsFor(principal, wiki, relPath, params)
      const result = await kit.getRecordVersion({
        wikiId: wiki.id, path: relPath, key: params.key, version: params.version, ...scope
      })
      return { fullPath, key: params.key, ...(rows ? { rows } : {}), ...result }
    },

    async 'wiki.links' (principal, params) {
      const fullPath = params.path
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      await authorize(principal, { action: 'wiki:read', wiki: rootSlug, path: fullPath })
      const { links } = await kit.getLinks({
        wikiId: wiki.id, path: relPath, key: params.key, limit: params.limit
      })
      // A source in another wiki is shown only to whoever may read that
      // wiki, under the name the caller knows it by: one they cannot name
      // or read is simply absent, as in a listing.
      const readable = new Map()
      async function addressOf (stored) {
        if (!readable.has(stored)) {
          let slug = names.addressed(stored)
          if (slug && slug !== rootSlug) {
            try {
              await authorize(principal, { action: 'wiki:read', wiki: slug, path: fullPathOf(slug, '') })
            } catch (error) {
              if (!(error instanceof UnauthorizedError)) throw error
              slug = null
            }
          }
          readable.set(stored, slug)
        }
        return readable.get(stored)
      }
      const shown = []
      for (const link of links) {
        const slug = await addressOf(link.wiki)
        if (slug) shown.push({ ...link, wiki: slug, fullPath: fullPathOf(slug, link.path) })
      }
      return { fullPath, key: params.key ?? null, links: shown }
    },

    async 'wiki.updateMeta' (principal, params) {
      const fullPath = params.path
      const { wiki, relPath, rootSlug } = await resolveWiki(fullPath)
      await authorize(principal, { action: 'wiki:write', wiki: rootSlug, path: fullPath })
      const result = await kit.mergeMetadata({
        wikiId: wiki.id,
        path: relPath,
        metadata: params.metadata,
        replace: params.replace,
        ifRevision: params.ifRevision,
        actor: principal.actor,
        message: params.message
      })
      return { node: decorateWritten(rootSlug, result.node), changed: result.changed }
    },

    async 'wiki.getChange' (principal, params) {
      const wikiSlug = params.wiki
      const { wiki, rootSlug } = await resolveNamed(wikiSlug)
      await authorize(principal, { action: 'wiki:read', wiki: rootSlug, path: fullPathOf(rootSlug, '') })
      return kit.getChange({ wikiId: wiki.id, changeId: params.changeId })
    },

    async 'wiki.getRecordChanges' (principal, params) {
      const { wiki, rootSlug } = await resolveNamed(params.wiki)
      // Record writes are a table's content, so they are read at the table.
      const result = await kit.getRecordChanges({
        wikiId: wiki.id, batch: params.batch, limit: params.limit, before: params.before
      })
      const fullPath = fullPathOf(rootSlug, result.records.path)
      await authorize(principal, { action: 'wiki:read', wiki: rootSlug, path: fullPath })
      return { ...result, records: { ...result.records, fullPath } }
    },

    async 'wiki.getRevision' (principal, params) {
      const wikiSlug = params.wiki
      const revisionId = params.revisionId
      const { wiki, rootSlug } = await resolveNamed(wikiSlug)
      // A revision is page content, so it is read at the page: the
      // node's current path is what the guard sees, as for wiki.read.
      const revision = await kit.getRevision({ wikiId: wiki.id, revisionId })
      const fullPath = fullPathOf(rootSlug, revision.path)
      await authorize(principal, { action: 'wiki:read', wiki: rootSlug, path: fullPath })
      return decorateNode(rootSlug, revision)
    },

    async 'wiki.snapshot' (principal, params) {
      const wikiSlug = params.wiki
      const { wiki, rootSlug } = await resolveNamed(wikiSlug)
      await authorize(principal, { action: 'wiki:read', wiki: rootSlug, path: fullPathOf(rootSlug, '') })
      const snapshot = await kit.getSnapshot({
        wikiId: wiki.id, changeId: params.changeId, at: params.at
      })
      return {
        changeId: snapshot.changeId,
        nodes: snapshot.nodes.map((node) => decorateNode(rootSlug, node))
      }
    }
  }

  // Every call is checked against its declaration first, so a handler
  // reads params already known to be shaped as declared.
  const methods = {}
  for (const [name, handler] of Object.entries(table)) {
    if (!METHOD_DECLARATIONS[name]) throw new Error(`${name} has no declaration`)
    methods[name] = async (principal, params = {}) => {
      validateParams(name, params)
      return handler(principal, params)
    }
  }
  for (const name of Object.keys(METHOD_DECLARATIONS)) {
    if (!methods[name]) throw new Error(`${name} is declared but not implemented`)
  }
  return methods
}

function rpcError (id, code, message, data) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } }
}

function mapError (id, error) {
  if (error instanceof WikiError) {
    return rpcError(id, RPC.DOMAIN_ERROR, error.message, {
      code: error.code,
      details: error.details
    })
  }
  return rpcError(id, RPC.INTERNAL_ERROR, 'internal error')
}

/**
 * Express adapter: mounts the method table at POST /rpc (plus /health
 * and permissive CORS for browser clients). Attach it to any Express
 * app:
 *
 *   const app = express()
 *   app.use(createWikiRouter({ kit, auth }))
 *
 * @param {object} options
 * @param {object} options.kit wiki-kit instance
 * @param {{ authenticate: Function, authorize: Function }} options.auth
 * @param {string} [options.bodyLimit] express.json limit (default '4mb')
 * @param {(error: Error) => void} [options.onError] hook for unexpected errors
 */
export function createWikiRouter ({ kit, auth, bodyLimit = '4mb', onError } = {}) {
  if (!auth || typeof auth.authenticate !== 'function' || typeof auth.authorize !== 'function') {
    throw new Error('auth with authenticate and authorize is required')
  }
  const methods = createWikiMethods({ kit, auth })
  const router = express.Router()

  router.use((request, response, next) => {
    response.set('access-control-allow-origin', '*')
    response.set('access-control-allow-methods', 'POST, OPTIONS')
    response.set('access-control-allow-headers', 'content-type, authorization')
    if (request.method === 'OPTIONS') return response.status(204).end()
    next()
  })

  router.get('/health', (request, response) => response.json({ ok: true }))

  router.post('/rpc', express.json({ limit: bodyLimit }), async (request, response) => {
    const body = request.body
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return response.json(rpcError(body?.id, RPC.INVALID_REQUEST, 'invalid JSON-RPC 2.0 request'))
    }
    const { id, method } = body
    const params = body.params ?? {}
    if (typeof params !== 'object' || Array.isArray(params)) {
      return response.json(rpcError(id, RPC.INVALID_PARAMS, 'params must be an object'))
    }
    const handler = methods[method]
    if (!handler) {
      return response.json(rpcError(id, RPC.METHOD_NOT_FOUND, `method not found: ${method}`))
    }
    try {
      const principal = await auth.authenticate(request)
      if (!principal || !principal.actor) throw new UnauthenticatedError()
      const result = await handler(principal, params)
      return response.json({ jsonrpc: '2.0', id: id ?? null, result })
    } catch (error) {
      if (!(error instanceof WikiError) && onError) onError(error)
      return response.json(mapError(id, error))
    }
  })

  // Body-parse failures (malformed JSON, oversized payloads) from
  // express.json surface here.
  router.use('/rpc', (error, request, response, next) => {
    if (error.type === 'entity.parse.failed' || error.type === 'entity.too.large') {
      return response.status(200).json(rpcError(null, RPC.PARSE_ERROR, 'parse error'))
    }
    if (onError) onError(error)
    return response.status(200).json(rpcError(null, RPC.INTERNAL_ERROR, 'internal error'))
  })

  return router
}

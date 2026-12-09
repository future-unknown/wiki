/**
 * The wiki method table, declared: every method's params, what it
 * returns, the action it exercises, and — in words — what it does and
 * what each param means. One source feeds two readers —
 * the method table validates each call against it before the handler
 * runs, and a host's discovery document publishes it — so what a
 * client is told and what the server checks cannot drift apart.
 *
 * Param types are `string`, `number`, `boolean`, or `object`, with a
 * trailing `?` when optional. A required param must be present and not
 * null; an optional one, when given, must be of its type. Finer rules
 * (a positive commit id, an ISO timestamp, a JSON-serializable record)
 * stay with the kit, which knows them. `misuse` names params that mark
 * a call meant for another method — a required one left out, or one
 * this method does not take — with the words that point there. Path
 * params take full paths — the wiki's name, a colon, then the page
 * (`acme:about.foo`, `acme:` for the root) — and `wiki` takes a name alone.
 */

import { ValidationError } from '../kit/index.js'

const TYPE_PATTERN = /^(string|number|boolean|object)(\?)?$/

export const METHOD_DECLARATIONS = Object.freeze({
  // Wikis
  'wiki.list': {
    describe: 'Every wiki the caller may read, as root pages.',
    params: {},
    about: {},
    returns: 'page[]',
    action: 'read'
  },

  // Pages: authored writing, read and written whole, edited in place
  'wiki.read': {
    describe: 'Read one page: its title, content, metadata, and revision, as it is now or as it was at a change or time.',
    params: { path: 'string', changeId: 'number?', at: 'string?' },
    about: { path: 'the full path of the page: the wiki name, a colon, the page (acme:about.foo)', changeId: 'read the page as of this change', at: 'read the page as of this ISO-8601 time' },
    returns: 'page',
    action: 'read',
    misuse: { key: 'records are read with wiki.get' }
  },
  'wiki.write': {
    describe: 'Write a page whole: create it, or replace its content, title, or metadata, guarded by the revision the caller last read. The answer\'s problems name the page\'s links that resolve to nothing. The answer names the page (its path, revision, metadata, summary and size) without its text.',
    params: { path: 'string', content: 'string?', title: 'string?', metadata: 'object?', ifRevision: 'string?', message: 'string?' },
    about: { path: 'the full path of the page', content: 'the whole Markdown body', title: 'the page title', metadata: 'the page metadata, replaced whole', ifRevision: 'refuse unless the page is still at this revision', message: 'a note on the change' },
    returns: 'change',
    action: 'write'
  },
  'wiki.edit': {
    describe: 'Change part of a page: replace one exact string in its content. Refused unless the string occurs exactly once, or replaceAll is given. The answer\'s problems name the page\'s links that resolve to nothing. The answer names the page (its path, revision, metadata, summary and size) without its text.',
    params: { path: 'string', oldString: 'string', newString: 'string', replaceAll: 'boolean?', ifRevision: 'string?', message: 'string?' },
    about: { path: 'the full path of the page', oldString: 'the exact text to replace, with enough around it to occur once', newString: 'the text to put in its place', replaceAll: 'replace every occurrence', ifRevision: 'refuse unless the page is still at this revision', message: 'a note on the change' },
    returns: 'change',
    action: 'write'
  },
  'wiki.move': {
    describe: 'Move or rename a page and everything under it. The answer\'s brokenLinks name the links that pointed at the old paths.',
    params: { from: 'string', to: 'string', ifRevision: 'string?', message: 'string?' },
    about: { from: 'the full path of the page now', to: 'the full path it should have', ifRevision: 'refuse unless the page is still at this revision', message: 'a note on the change' },
    returns: 'page',
    action: 'write'
  },
  'wiki.remove': {
    describe: 'Delete a page, or a page and its subtree. The answer\'s brokenLinks name the links that pointed at what was deleted.',
    params: { path: 'string', recursive: 'boolean?', ifRevision: 'string?', ifChange: 'number?', message: 'string?' },
    about: { path: 'the full path of the page', recursive: 'delete the pages beneath it too', ifRevision: 'refuse unless the page is still at this revision', ifChange: 'refuse unless the wiki is still at this change', message: 'a note on the change' },
    returns: 'removal',
    action: 'delete'
  },
  'wiki.tree': {
    describe: 'The page hierarchy under a path. Each page carries the line its metadata says about it (summary: its description, null when it declares none), how long its text is (size, in characters) and how many records it holds; its text is wiki.read\'s to give. A page gets a summary by a description in its metadata, at most 200 characters.',
    params: { path: 'string', depth: 'number?', changeId: 'number?', at: 'string?' },
    about: { path: 'the full path to start from; the wiki name and a colon alone (acme:) is the whole wiki', depth: 'how many levels down to include', changeId: 'the tree as of this change', at: 'the tree as of this ISO-8601 time' },
    returns: 'tree',
    action: 'read'
  },
  'wiki.search': {
    describe: 'Full-text search under a path: pages, and the records of tables. A record hit names its page and key.',
    params: { path: 'string', query: 'string', limit: 'number?' },
    about: { path: 'the full path to search under', query: 'the words to find', limit: 'at most this many hits' },
    returns: 'hit[]',
    action: 'read'
  },
  'wiki.links': {
    describe: 'What links to a page, or to one of its records: the pages whose content and the records that carry a wikilink to it. A linking record comes with its value.',
    params: { path: 'string', key: 'string?', limit: 'number?' },
    about: { path: 'the full path of the page', key: 'a record of the page, by key; without it, the page itself', limit: 'at most this many links' },
    returns: 'links',
    action: 'read'
  },
  'wiki.check': {
    describe: 'The links a wiki holds, in its pages and records, that resolve to nothing: each with why, the page it most likely meant, and what carries it. Writes report their own links\' problems; this finds the ones already there.',
    params: { path: 'string' },
    about: { path: 'the wiki (acme:), or a page to check it and the pages beneath it' },
    returns: 'problems',
    action: 'read'
  },
  'wiki.updateMeta': {
    describe: 'Merge declarations into a page\'s metadata: the record key (which makes the page a table), the record schema, retention (retain.days on a log, retain.versions on a table), and personal (true, or { rows } to cap each person\'s rows) which makes a table hold one set of rows per person. A null value removes one. A table that holds rows cannot change between shared and personal. The answer names the page (its path, revision, metadata, summary and size) without its text.',
    params: { path: 'string', metadata: 'object', replace: 'boolean?', ifRevision: 'string?', message: 'string?' },
    about: { path: 'the full path of the page', metadata: 'the declarations to merge', replace: 'replace the metadata whole instead of merging', ifRevision: 'refuse unless the page is still at this revision', message: 'a note on the change' },
    returns: 'change',
    action: 'write'
  },

  // Records: data on a page — rows of a table by key, entries of a log
  'wiki.records': {
    describe: 'Read a page\'s records, paged by cursor, or the records the page held at a moment. Tables read in key order, logs in time order; since and until bound a log by time and a table refuses them (for a table\'s rows written since a moment, read it and compare each row\'s _ts; wiki.changes with records lists the writes). One record by key is wiki.get. A personal table (metadata.personal) holds one set of rows per person: it answers with your own rows, or, for the wiki\'s admins, with every person\'s, each stamped _owner; `rows` in the answer says which.',
    params: { path: 'string', latest: 'boolean?', since: 'string?', until: 'string?', limit: 'number?', cursor: 'string?', reverse: 'boolean?', at: 'string?', person: 'string?', mine: 'boolean?' },
    about: { person: 'on a personal table, read this person\'s rows alone, by id; another person\'s takes admin on the wiki', mine: 'on a personal table, read your own rows where you would be given everyone\'s', path: 'the full path of the page', latest: 'only the newest record', since: 'on a log, records at or after this ISO-8601 time', until: 'on a log, records before this ISO-8601 time', limit: 'at most this many records', cursor: 'continue a previous read from where it stopped', reverse: 'newest first, or highest key first', at: 'the records as they stood at this ISO-8601 time: a table whole, with `unknown` naming keys whose state then was not kept; a log in pages, the records written by then' },
    returns: 'records',
    action: 'read',
    misuse: { key: 'one record by key is wiki.get' }
  },
  'wiki.get': {
    describe: 'Read one record by key: a table\'s row, or a log entry by its _id. Pages are read with wiki.read. On a personal table the row read is your own.',
    params: { path: 'string', key: 'string', person: 'string?' },
    about: { path: 'the full path of the page that holds the record', key: 'the record\'s key on a table, or its _id on a log', person: 'on a personal table, the person whose row it is, by id; your own when left out. Another person\'s takes admin on the wiki' },
    returns: 'record',
    action: 'read',
    misuse: { key: 'wiki.get reads one record by its key; pages are read with wiki.read' }
  },
  'wiki.set': {
    describe: 'Write one record: on a table (a page with a key) it adds or replaces the row with that key, or with ifAbsent only adds it, refused when the key is taken; on a log it adds an entry. On a personal table the row written is your own unless person names another\'s, which takes admin on the wiki; each person may hold a capped number of rows. Records are stamped with the actor, time, and version; a table keeps every version of each row. Pages are written with wiki.write. The answer\'s problems name the record\'s links that resolve to nothing.',
    params: { path: 'string', value: 'object', ts: 'string?', ifVersion: 'number?', ifAbsent: 'boolean?', person: 'string?' },
    about: { path: 'the full path of the page', value: 'the record, a JSON object; on a table it must carry the key field, and it must match the page\'s schema if one is declared', ts: 'when it happened, on a log, ISO-8601; defaults to now', ifVersion: 'on a table, refuse unless the row is still at this version', ifAbsent: 'on a table, add the row only if no row has its key: refused when one does, so a new row never replaces another writer\'s', person: 'on a personal table, the person whose row this is, by id; your own when left out. Another person\'s takes admin on the wiki' },
    returns: 'record',
    action: 'set',
    misuse: { content: 'pages are written with wiki.write', title: 'pages are written with wiki.write', metadata: 'page metadata is changed with wiki.updateMeta' }
  },
  'wiki.del': {
    describe: 'Delete one record from a page. On a personal table the row deleted is your own.',
    params: { path: 'string', key: 'string', person: 'string?' },
    about: { path: 'the full path of the page', key: 'the record\'s key on a table, or its _id on a log', person: 'on a personal table, the person whose row it is, by id; your own when left out. Another person\'s takes admin on the wiki' },
    returns: 'record',
    action: 'set'
  },

  'wiki.recordOwners': {
    describe: 'The people a personal table holds rows for, by id, each with how many rows and the latest stamp among them, and how many people in all. For the wiki\'s admins.',
    params: { path: 'string', limit: 'number?', after: 'string?' },
    about: { path: 'the full path of the personal table', limit: 'at most this many people', after: 'continue after this person\'s id' },
    returns: 'recordOwners',
    action: 'read'
  },

  'wiki.clear': {
    describe: 'Remove every row one person holds on a personal table, and every version kept of them, so nothing of theirs is left in it. Not undone. Your own rows unless person is named.',
    params: { path: 'string', person: 'string?' },
    about: { path: 'the full path of the personal table', person: 'the person whose rows go, by id; your own when left out. Another person\'s takes admin on the wiki' },
    returns: 'cleared',
    action: 'write'
  },

  // History: of a page, or of one row
  'wiki.history': {
    describe: 'How a page or a row got to be as it is, newest first: a page\'s revisions, or — with key — a table row\'s versions, each as the row that version left (no fields on a deletion) with its stamps and _change (created, updated, deleted).',
    params: { path: 'string', key: 'string?', limit: 'number?', cursor: 'string?', person: 'string?' },
    about: { path: 'the full path of the page', key: 'a row of the table, by key; without it, the page itself', limit: 'at most this many revisions or versions', cursor: 'with key, continue a previous read from where it stopped', person: 'on a personal table, the person whose row it is, by id; your own when left out. Another person\'s takes admin on the wiki' },
    returns: 'revision[] | versions',
    action: 'read'
  },
  'wiki.getRevision': {
    describe: 'One revision of a page by id, and the revision before it, for a diff.',
    params: { wiki: 'string', revisionId: 'string' },
    about: { wiki: 'the wiki name', revisionId: 'the revision to read' },
    returns: 'revision',
    action: 'read'
  },
  'wiki.getVersion': {
    describe: 'One version of a table row and the version before it, for a diff.',
    params: { path: 'string', key: 'string', version: 'number', person: 'string?' },
    about: { path: 'the full path of the table', key: 'the row\'s key', version: 'the version to read', person: 'on a personal table, the person whose row it is, by id; your own when left out. Another person\'s takes admin on the wiki' },
    returns: 'version',
    action: 'read'
  },

  // Notes: feedback on a page
  'wiki.notes': {
    describe: 'The open notes on a page, or on a subtree.',
    params: { path: 'string', includeResolved: 'boolean?', subtree: 'boolean?' },
    about: { path: 'the full path of the page', includeResolved: 'include notes already resolved', subtree: 'include notes on pages beneath it' },
    returns: 'note[]',
    action: 'read'
  },
  'wiki.addNote': {
    describe: 'Leave a note on a page: feedback for whoever tends it.',
    params: { path: 'string', body: 'string' },
    about: { path: 'the full path of the page', body: 'the note' },
    returns: 'note',
    action: 'write'
  },
  'wiki.resolveNote': {
    describe: 'Resolve a note on a page.',
    params: { path: 'string', noteId: 'string' },
    about: { path: 'the full path of the page', noteId: 'the note to resolve' },
    returns: 'note',
    action: 'write'
  },

  // Changes: what happened across a wiki
  'wiki.changes': {
    describe: 'What changed in a wiki, under a path, newest first: each change with who made it, its note, and the pages it touched. With records, the writes to table records too, as batches among the changes: one writer\'s run of writes to one table, with how many records it wrote.',
    params: { path: 'string', limit: 'number?', before: 'number?', records: 'boolean?' },
    about: { path: 'the full path to read changes under; the wiki name and a colon alone (acme:) is the whole wiki', limit: 'at most this many changes', before: 'only changes before this change id', records: 'also list the batches of writes to table records (entries with `batch` and `records` in place of `id` and `pages`)' },
    returns: 'change[]',
    action: 'read'
  },
  'wiki.getRecordChanges': {
    describe: 'One batch of writes to a table\'s records, as wiki.changes lists it with records, and its writes newest first: each record\'s key, what the write did (created, updated, deleted) and the version it made.',
    params: { wiki: 'string', batch: 'number', limit: 'number?', before: 'number?' },
    about: { wiki: 'the wiki name', batch: 'the batch to read, as wiki.changes names it', limit: 'at most this many writes', before: 'only writes before this write id (a read\'s `next`)' },
    returns: 'recordChanges',
    action: 'read'
  },
  'wiki.getChange': {
    describe: 'One change to a wiki, with the revisions it made; the latest when no id is given.',
    params: { wiki: 'string', changeId: 'number?' },
    about: { wiki: 'the wiki name', changeId: 'the change to read' },
    returns: 'change',
    action: 'read'
  },
  'wiki.snapshot': {
    describe: 'Every page of a wiki as it was at a change or time.',
    params: { wiki: 'string', changeId: 'number?', at: 'string?' },
    about: { wiki: 'the wiki name', changeId: 'the wiki as of this change', at: 'the wiki as of this ISO-8601 time' },
    returns: 'snapshot',
    action: 'read'
  }
})

for (const [name, declaration] of Object.entries(METHOD_DECLARATIONS)) {
  if (typeof declaration.describe !== 'string' || !declaration.describe) throw new Error(`${name}: no description`)
  for (const [param, spec] of Object.entries(declaration.params)) {
    if (!TYPE_PATTERN.test(spec)) throw new Error(`${name}: bad type for ${param}: ${spec}`)
    if (typeof declaration.about[param] !== 'string') throw new Error(`${name}: ${param} is not described`)
  }
  for (const param of Object.keys(declaration.about)) {
    if (!(param in declaration.params)) throw new Error(`${name}: ${param} is described but not declared`)
  }
  for (const [param, words] of Object.entries(declaration.misuse ?? {})) {
    if (typeof words !== 'string' || !words) throw new Error(`${name}: misuse of ${param} has no words`)
  }
}

/**
 * Check a call's params against the method's declaration. Throws
 * ValidationError naming the first offending param in `details.param`.
 */
export function validateParams (name, params) {
  const declaration = METHOD_DECLARATIONS[name]
  if (!declaration) throw new Error(`no such method: ${name}`)
  if (params === undefined) return
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw new ValidationError('params must be an object', {})
  }
  for (const [param, words] of Object.entries(declaration.misuse ?? {})) {
    const given = params[param] !== undefined && params[param] !== null
    const declared = param in declaration.params
    if (declared ? !given : given) {
      throw new ValidationError(`${name} ${declared ? 'needs' : 'does not take'} ${param}: ${words}`, { param })
    }
  }
  for (const [param, spec] of Object.entries(declaration.params)) {
    const [, type, optional] = TYPE_PATTERN.exec(spec)
    const value = params[param]
    if (value === undefined || value === null) {
      if (!optional) throw new ValidationError(`${param} is required`, { param })
      continue
    }
    if (!isOfType(value, type)) {
      throw new ValidationError(`${param} must be ${article(type)} ${type}`, { param })
    }
  }
}

function isOfType (value, type) {
  if (type === 'object') return typeof value === 'object' && !Array.isArray(value)
  return typeof value === type
}

function article (type) {
  return type === 'object' ? 'an' : 'a'
}

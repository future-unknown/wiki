/**
 * wiki-kit — the wiki domain core.
 *
 * Owns SQL, schema, transactions, hierarchy, revisions, commits,
 * optimistic concurrency, historical reconstruction, and the FTS
 * search projection. Does not own HTTP, auth, or the database
 * connection lifecycle.
 */

import { randomUUID } from 'node:crypto'
import { migrate as applyMigrations } from './schema.js'
import {
  ValidationError,
  NotFoundError,
  AlreadyExistsError,
  RevisionConflictError,
  EditMismatchError,
  NonEmptyNodeError,
  InvalidMoveError,
  LeafPageError,
  RecordLimitError,
  RecordsUnavailableError
} from './errors.js'
import {
  assertValidSlug,
  parseRelativePath,
  joinPath,
  parentPath,
  lastSlug,
  isSameOrDescendant
} from './paths.js'
import { parseLinks, linkPatterns, recordLinks, recordTitle, recordText } from './links.js'
import { summaryOf } from './summary.js'

// Activity windows for getWikiActivity: a day, a week, and the week's
// day-by-day shape.
const ACTIVITY_DAY_MS = 24 * 60 * 60 * 1000
const ACTIVITY_WEEK_DAYS = 7
const ACTIVITY_WEEK_MS = ACTIVITY_WEEK_DAYS * ACTIVITY_DAY_MS
// The longest span of days getWikiActivity counts by day.
const ACTIVITY_SPAN_MAX_DAYS = 90

// A page of records: how many a read returns unless asked, and at most.
const RECORDS_LIMIT = 1000
// An edit that would change nothing, told so its sender knows what to do next.
const SAME_TEXT = 'newString is the same as the text it replaces, so nothing would change; send newString as the text should read after the edit, or move on if the page already reads that way'
const RECORDS_MAX = 10000

// A personal table (`metadata.personal`): the rows one person may hold
// unless the table declares its own cap (`personal.rows`), and the
// versions each row keeps unless it declares `retain.versions`.
const PERSONAL_ROWS = 1000
const PERSONAL_VERSIONS = 10
// The people a personal table holds rows for: how many a read returns
// unless asked, and at most.
const RECORD_OWNERS_LIMIT = 200
const RECORD_OWNERS_MAX = 1000

// A keyed record's versions: how many a history read returns unless
// asked, and at most.
const RECORD_HISTORY_LIMIT = 50
const RECORD_HISTORY_MAX = 500

// A writer's writes to one table further apart than this are separate
// batches in the journal of record changes.
const RECORD_BATCH_GAP_MS = 60 * 60 * 1000
// The record batches one read of changes carries at most, newest first.
const RECORD_BATCHES_MAX = 1000
// A batch's writes: how many a read returns unless asked, and at most.
const RECORD_CHANGES_LIMIT = 200
const RECORD_CHANGES_MAX = 1000

// What links to a page or record: how many links a read returns unless
// asked, and at most.
const LINKS_LIMIT = 100

// How much a search term counts by where it lands, as bm25 column
// weights. A page is found by what it is called before what it says: a
// term in its title counts ten times one in its text, and one in its path
// four times. A record's title (its heading field) counts eight times its
// body. The columns are the indexes' own, in order: nodes_fts(path, title,
// content) and records_fts(title, body).
const PAGE_RANK_WEIGHTS = Object.freeze({ path: 4, title: 10, content: 1 })
const RECORD_RANK_WEIGHTS = Object.freeze({ title: 8, body: 1 })
const LINKS_MAX = 1000
// Record lookups a link check makes before it stops checking keys: a
// write checks its own links, a wiki's check every link it holds.
const LINK_CHECK_RECORDS = 20
const WIKI_CHECK_RECORDS = 200
// The links a move or removal reports it left pointing at nothing.
const LEFT_BROKEN_LIMIT = 100

export * from './errors.js'
export * from './paths.js'
export { parseLinks, recordLinks, recordTitle } from './links.js'
export { summaryOf, SUMMARY_MAX } from './summary.js'

function now () {
  return new Date().toISOString()
}

/** @param {any} row */
function rowToNode (row) {
  if (!row) return null
  return {
    id: row.id,
    wikiId: row.wiki_id,
    parentId: row.parent_id,
    slug: row.slug,
    path: row.path,
    title: row.title,
    content: row.content,
    metadata: JSON.parse(row.metadata),
    deleted: row.deleted === 1,
    revisionId: row.revision_id,
    changeId: row.commit_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function rowToNote (row) {
  if (!row) return null
  return {
    id: row.id,
    nodeId: row.node_id,
    author: {
      type: row.author_type,
      id: row.author_id,
      onBehalfOf: row.author_on_behalf_of,
      ...(row.author_org ? { org: row.author_org } : {})
    },
    body: row.body,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_at
      ? { type: row.resolved_by_type, id: row.resolved_by_id }
      : null
  }
}

// What a revision did to its node, read against the previous revision:
// the first is a creation (a deleted node written again is one too), a
// tombstone a deletion, a new slug or parent a move, anything else an
// update.
function changeKind (row) {
  if (row.deleted === 1) return 'deleted'
  if (row.prev_slug === null || row.prev_deleted === 1) return 'created'
  if (row.prev_slug !== row.slug || row.prev_parent !== row.parent_id) return 'moved'
  return 'updated'
}

// A revision row with its commit: the shape node history and a single
// revision read share. The row's own columns come first; the commit's
// actor and message ride along so a revision says who made it.
const REVISION_SELECT = `
  SELECT r.id AS revision_id, r.node_id, r.commit_id, r.parent_id, r.slug, r.title, r.content,
         r.metadata, r.deleted, r.created_at,
         c.actor_type, c.actor_id, c.on_behalf_of, c.actor_org, c.via, c.message
  FROM node_revisions r
  JOIN commits c ON c.id = r.commit_id
`

// A commit's actor as stored: who, for whom, and (when the host said)
// which org they acted from and through which surface.
function commitActor (row) {
  return {
    type: row.actor_type,
    id: row.actor_id,
    onBehalfOf: row.on_behalf_of ?? null,
    ...(row.actor_org ? { org: row.actor_org } : {}),
    ...(row.via ? { via: row.via } : {})
  }
}

// The stamp a record or a record summary keeps of its writer: who, for
// whom, and from which org when the host said.
function actorStamp (actor) {
  return {
    type: actor.type,
    id: actor.id,
    onBehalfOf: actor.onBehalfOf ?? null,
    ...(actor.org ? { org: actor.org } : {})
  }
}

function rowToRevision (row) {
  return {
    nodeId: row.node_id,
    revisionId: row.revision_id,
    changeId: row.commit_id,
    parentId: row.parent_id,
    slug: row.slug,
    title: row.title,
    content: row.content,
    metadata: JSON.parse(row.metadata),
    deleted: row.deleted === 1,
    createdAt: row.created_at,
    change: {
      id: row.commit_id,
      message: row.message,
      actor: commitActor(row)
    }
  }
}

function rowToChange (row) {
  if (!row) return null
  return {
    id: row.id,
    wikiId: row.wiki_id,
    actor: commitActor(row),
    message: row.message,
    createdAt: row.created_at
  }
}

function assertActor (actor) {
  if (!actor || typeof actor !== 'object' ||
      typeof actor.type !== 'string' || actor.type === '' ||
      typeof actor.id !== 'string' || actor.id === '') {
    throw new ValidationError('actor with type and id is required', { actor })
  }
}

function assertContent (content) {
  if (content !== undefined && typeof content !== 'string') {
    throw new ValidationError('content must be a string', {})
  }
}

function assertTitle (title) {
  if (title !== undefined && title !== null && typeof title !== 'string') {
    throw new ValidationError('title must be a string or null', {})
  }
}

function assertMetadata (metadata) {
  if (metadata === undefined) return
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new ValidationError('metadata must be a plain object', {})
  }
}

/**
 * Validate an optional ISO-8601 timestamp option and normalize it, so
 * stored and compared timestamps share one canonical form.
 *
 * @param {unknown} value
 * @param {string} name
 */
// What a write that only adds a row is told when its key holds one.
const KEY_TAKEN = 'a record with this key is already there; read it, and to change it write it again without ifAbsent'

// What a keyed page answers when asked for a range of time.
const SINCE_ON_A_TABLE = 'since and until bound a log by time; a table is read in key order and takes neither. For the rows written since a moment, read the table and compare each row\'s _ts'

function normalizeIsoOption (value, name) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new ValidationError(`${name} must be an ISO-8601 timestamp`, { [name]: value })
  }
  return new Date(value).toISOString()
}

const MAX_RECORD_LENGTH = 16384

/**
 * A record is a JSON object of caller fields. Underscore-prefixed
 * names are reserved for the stamps the store applies (`_id`, `_actor`,
 * `_ts`, `_written`, `_v`, `_change`, `_expires`), and `pk`/`sk` for addressing.
 *
 * @param {unknown} value
 */
function assertRecordValue (value) {
  if (value === null || value === undefined ||
      typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError('a record must be a JSON object', {})
  }
  for (const field of Object.keys(value)) {
    if (field.startsWith('_') || field === 'pk' || field === 'sk') {
      throw new ValidationError(`record field name is reserved: ${field}`, { field })
    }
  }
  let serialized
  try {
    serialized = JSON.stringify(value)
  } catch {
    throw new ValidationError('a record must be JSON-serializable', {})
  }
  if (serialized.length > MAX_RECORD_LENGTH) {
    throw new ValidationError(`a record must serialize to ${MAX_RECORD_LENGTH} characters or fewer`, {})
  }
}

/**
 * The page's record declarations, from its raw metadata JSON:
 * `key` (field name giving records identity — a keyed page upserts,
 * an unkeyed page appends), `schema` (JSON Schema every record must
 * match), `retain.days` (a log's records expire after this many days),
 * `retain.versions` (a table keeps at most this many versions of each
 * record).
 * Non-conforming declarations read as absent.
 *
 * @param {string} metadataJson
 */
function declarationsOf (metadataJson) {
  let meta
  try {
    meta = JSON.parse(metadataJson)
  } catch {
    meta = {}
  }
  const key = typeof meta?.key === 'string' && meta.key !== '' ? meta.key : null
  const schema = meta?.schema !== null && typeof meta?.schema === 'object' && !Array.isArray(meta?.schema)
    ? meta.schema
    : null
  const retain = meta?.retain !== null && typeof meta?.retain === 'object' && !Array.isArray(meta?.retain)
    ? meta.retain
    : {}
  const retainDays = typeof retain.days === 'number' && Number.isFinite(retain.days) && retain.days > 0
    ? retain.days
    : null
  // A personal table: a table (it needs a key) holding one set of rows
  // per person. `personal: true`, or `{ rows }` to cap each person's rows.
  const declared = meta?.personal === true ||
    (meta?.personal !== null && typeof meta?.personal === 'object' && !Array.isArray(meta?.personal))
  const personal = declared && key !== null
  const personalRows = personal && Number.isInteger(meta.personal?.rows) && meta.personal.rows > 0
    ? meta.personal.rows
    : PERSONAL_ROWS
  const retainVersions = Number.isInteger(retain.versions) && retain.versions > 0
    ? retain.versions
    : (personal ? PERSONAL_VERSIONS : null)
  return { key, schema, retainDays, retainVersions, personal, personalRows }
}

/**
 * Whether metadata asks for a personal table, well formed or not: what a
 * write checks before it takes the declaration.
 *
 * @param {string} metadataJson
 */
function asksPersonal (metadataJson) {
  try {
    const value = JSON.parse(metadataJson)?.personal
    return value !== undefined && value !== null && value !== false
  } catch {
    return false
  }
}

// A personal table's rows sit beside the page's own range, one range per
// person: `<nodeId>~<owner>#<key>`, their versions at
// `h#<nodeId>~<owner>#<key>#<version>`. A read of the page's own range
// (`<nodeId>#…`) reaches none of them, so code that knows nothing of
// owners sees no one's rows rather than everyone's.
const OWNER_MARK = '~'
const OWNER_PATTERN = /^[A-Za-z0-9_.:@-]{1,128}$/

function assertOwner (owner) {
  if (typeof owner !== 'string' || !OWNER_PATTERN.test(owner)) {
    throw new ValidationError('owner must be an id of letters, digits, and _ . : @ -', { owner })
  }
}

function scopeOf (nodeId, owner) {
  return owner === null ? nodeId : `${nodeId}${OWNER_MARK}${owner}`
}

// The page a stored record's scope belongs to, and whose it is.
function scopeParts (scope) {
  const at = scope.indexOf(OWNER_MARK)
  return at === -1 ? { nodeId: scope, owner: null } : { nodeId: scope.slice(0, at), owner: scope.slice(at + 1) }
}

/**
 * Public record shape: the stored item minus its addressing, plus
 * `_id` — the record's address within its page (the key value on a
 * keyed page; `ts#uuid` on an unkeyed one).
 *
 * @param {object|null} item
 */
function toRecord (item) {
  if (!item) return null
  const { pk, sk, ...fields } = item
  const { owner } = scopeParts(sk.slice(0, sk.indexOf('#')))
  return { ...fields, _id: sk.slice(sk.indexOf('#') + 1), ...(owner === null ? {} : { _owner: owner }) }
}

// A keyed record keeps its versions beside the page's records: one
// immutable item per version at `h#<nodeId>#<key>#<version>`. No page
// range reaches the namespace (node ids are UUIDs, and a page reads
// `<nodeId>#…`), so every record read stays as it was. The key is
// URI-encoded so it never carries the separator — key `a` and key `a#5`
// must not share a range — and the version is zero-padded to sort.
const VERSION_PREFIX = 'h#'
const VERSION_DIGITS = 10
// How long a process's claim on a backfill holds without renewal: a
// process that dies mid-backfill leaves it to another after this.
const BACKFILL_CLAIM_MS = 10 * 60 * 1000

// The writes one store transaction holds.
const TRANSACTION_WRITES = 100
// Versions retired per write when a table caps them (`retain.versions`),
// leaving the transaction room for the write itself.
const VERSION_TRIM_BATCH = 25
// The bound of a scan over every page's records and none of the kept
// versions: node ids start with a hex digit, all below the prefix.
const RECORDS_END = VERSION_PREFIX

function versionsOf (nodeId, key) {
  return `${VERSION_PREFIX}${nodeId}#${encodeURIComponent(key)}#`
}

function versionSk (nodeId, key, version) {
  return versionsOf(nodeId, key) + String(version).padStart(VERSION_DIGITS, '0')
}

/**
 * Public version shape: the record as that version left it — its
 * fields (none when it was a deletion), its stamps, `_change`
 * (`created`, `updated`, or `deleted`), and `_id`, the record's key.
 *
 * @param {object|null} item
 */
function toVersion (item) {
  if (!item) return null
  const { pk, sk, ...fields } = item
  const [, scope, key] = sk.split('#')
  const { owner } = scopeParts(scope)
  return { ...fields, _id: decodeURIComponent(key), ...(owner === null ? {} : { _owner: owner }) }
}

function encodeCursor (next) {
  return next === undefined ? undefined : Buffer.from(JSON.stringify(next)).toString('base64url')
}

function decodeCursor (cursor) {
  if (cursor === undefined || cursor === null) return undefined
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (decoded === null || typeof decoded !== 'object') throw new Error('shape')
    return decoded
  } catch {
    throw new ValidationError('cursor is not a valid continuation token', {})
  }
}

// A read's range with the cursor that continues it. A cursor continues
// only the read that returned it: one from another page, another span of
// time or another person's rows names a place outside this range, which
// the store refuses in its own words.
function continued (range, cursor) {
  const key = decodeCursor(cursor)
  if (key === undefined) return range
  const within = key.pk === range.pk && typeof key.sk === 'string' &&
    Buffer.compare(Buffer.from(key.sk), Buffer.from(range.from)) >= 0 &&
    Buffer.compare(Buffer.from(key.sk), Buffer.from(range.to)) <= 0
  if (!within) {
    throw new ValidationError('cursor does not continue this read; send it with the same path and options as the read that returned it, or leave it out to start again', {})
  }
  return { ...range, cursor: key }
}

// How much of a record's text a search excerpt shows around its first
// match, in characters before and after.
const EXCERPT_BEFORE = 60
const EXCERPT_AFTER = 100

/**
 * A search excerpt cut from text: a window around the first occurrence
 * of a query term, terms marked `[like this]` as page excerpts are,
 * elided with `…` where the window cuts. Without an occurrence (the
 * index matched a form the text spells differently), the text's start.
 *
 * @param {string} text
 * @param {string} query
 */
function excerptOf (text, query) {
  const flat = text.replace(/\s+/g, ' ').trim()
  const terms = query.split(/\s+/).map((term) => term.replace(/^"+|"+$/g, '')).filter(Boolean)
  const pattern = terms.length
    ? new RegExp(terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi')
    : null
  const first = pattern ? flat.search(pattern) : -1
  const start = first === -1 ? 0 : Math.max(0, first - EXCERPT_BEFORE)
  const end = Math.min(flat.length, (first === -1 ? 0 : first) + EXCERPT_AFTER)
  let window = flat.slice(start, end)
  if (pattern) window = window.replace(pattern, (match) => `[${match}]`)
  return `${start > 0 ? '…' : ''}${window}${end < flat.length ? '…' : ''}`
}

/**
 * Escape a user query for FTS5 MATCH: every whitespace-separated term
 * becomes a quoted string, so FTS syntax cannot be injected.
 *
 * @param {string} query
 */
function ftsQuery (query) {
  return query
    .split(/\s+/)
    .filter((term) => term !== '')
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(' ')
}

/**
 * @param {object} options
 * @param {import('better-sqlite3').Database} options.db
 * @param {object} [options.records] injected record store (see the
 *   api layer's openRecordStore); without it the record methods refuse
 */
export function createWikiKit ({ db, records }) {
  if (!db) throw new ValidationError('db is required', {})

  function requireRecords () {
    if (!records) throw new RecordsUnavailableError()
  }

  // The newest version a keyed record has kept, or null: where its
  // numbering continues when a deleted record is written again.
  async function latestVersion (wikiId, nodeId, key) {
    const prefix = versionsOf(nodeId, key)
    const { items } = await records.query({
      pk: wikiId, from: prefix, to: `${prefix}￿`, limit: 1, descending: true
    })
    return items[0] ?? null
  }

  // Delete every item whose sort key starts with `prefix`, a
  // transaction's worth at a time; how many went.
  async function sweep (wikiId, prefix) {
    let gone = 0
    for (;;) {
      const { items } = await records.query({ pk: wikiId, from: prefix, to: `${prefix}\uffff`, limit: TRANSACTION_WRITES })
      if (items.length === 0) return gone
      await records.transact(items.map((item) => ({ delete: { pk: wikiId, sk: item.sk } })))
      gone += items.length
    }
  }

  // The version a keyed record is at: its own stamp, or — when it is
  // gone, or was written before versions — the newest it has kept.
  async function versionNow (wikiId, nodeId, key, current) {
    if (Number.isInteger(current?._v)) return current._v
    return (await latestVersion(wikiId, nodeId, key))?._v ?? 0
  }

  // The condition that a keyed record is still what was read of it:
  // absent, at its version, or (written before versions) without one.
  function unchangedSince (current) {
    if (!current) return { condition: 'attribute_not_exists(pk)' }
    if (Number.isInteger(current._v)) {
      return { condition: '#v = :v', names: { '#v': '_v' }, values: { ':v': current._v } }
    }
    return { condition: 'attribute_exists(pk) AND attribute_not_exists(#v)', names: { '#v': '_v' } }
  }

  // The versions a write at `version` retires under `retain.versions`:
  // every kept version below the newest `keep`, oldest first, as
  // deletes to ride the write's transaction. A query, not arithmetic,
  // so lowering the cap trims what the old cap kept; a few per write
  // (VERSION_TRIM_BATCH), so a long backlog clears over the next writes.
  async function trimmed (wikiId, nodeId, key, version, keep) {
    if (keep === null || version <= keep) return []
    const { items } = await records.query({
      pk: wikiId,
      from: versionsOf(nodeId, key),
      to: versionSk(nodeId, key, version - keep),
      limit: VERSION_TRIM_BATCH
    })
    return items.map((item) => ({ delete: { pk: wikiId, sk: item.sk } }))
  }

  // A version is written once: a second writer racing for the same
  // number loses the whole transaction.
  function newVersion (item) {
    return { put: { item, condition: 'attribute_not_exists(pk)' } }
  }

  // A keyed page as it stood at `atIso`, from its kept versions: one
  // pass over the page's version namespace, which holds each key's
  // versions together and in order. A key's state then is its newest
  // version written by then, unless that was its deletion. A key with
  // none by then was absent — or unknown, when its oldest kept version
  // is not its first (history kept from an upgrade, or trimmed).
  async function keyedRecordsAt (wikiId, nodeId, atIso) {
    const prefix = `${VERSION_PREFIX}${nodeId}#`
    const held = []
    const unknown = []
    let oldest = null
    let then = null
    const settle = () => {
      if (!oldest) return
      if (then) {
        if (then._change !== 'deleted') {
          const { _change, ...record } = toVersion(then)
          held.push(record)
        }
      } else if (oldest._v > 1) {
        unknown.push(toVersion(oldest)._id)
      }
    }
    let cursor
    do {
      const { items, next } = await records.query({
        pk: wikiId, from: prefix, to: `${prefix}\uffff`, limit: 1000, cursor
      })
      for (const item of items) {
        const key = item.sk.slice(0, item.sk.lastIndexOf('#'))
        if (!oldest || key !== oldest.sk.slice(0, oldest.sk.lastIndexOf('#'))) {
          settle()
          oldest = item
          then = null
        }
        if (item._ts <= atIso) then = item
      }
      cursor = next
    } while (cursor)
    settle()
    // Keys in the order a page reads them, not their encoded order.
    held.sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0))
    unknown.sort()
    return { records: held, unknown }
  }

  // A log as it stood at `atIso`: the records observed by then (the
  // range the sort key bounds), less any written after it — a
  // backfilled observation was not on the page before it arrived. The
  // cursor follows what was read, so a page may come back short.
  async function loggedRecordsAt (wikiId, nodeId, atIso, { limit, cursor, reverse }) {
    if (reverse !== undefined && typeof reverse !== 'boolean') {
      throw new ValidationError('reverse must be a boolean', { reverse })
    }
    const max = limit === undefined ? RECORDS_LIMIT : limit
    if (!Number.isInteger(max) || max <= 0 || max > RECORDS_MAX) {
      throw new ValidationError(`limit must be an integer between 1 and ${RECORDS_MAX}`, { limit })
    }
    const { items } = await records.query({
      ...continued({ pk: wikiId, from: `${nodeId}#`, to: `${nodeId}#${atIso}#\uffff` }, cursor),
      limit: max + 1,
      descending: reverse === true
    })
    const page = items.slice(0, max)
    const last = page[page.length - 1]
    return {
      records: page.filter((item) => (item._written ?? item._ts) <= atIso).map(toRecord),
      cursor: items.length > max ? encodeCursor({ pk: last.pk, sk: last.sk }) : undefined
    }
  }

  /* ------------------------------------------------------------------ *
   * low-level statements (prepared lazily after migrate)
   * ------------------------------------------------------------------ */

  const sql = {
    insertCommit: () => db.prepare(`
      INSERT INTO commits (wiki_id, actor_type, actor_id, on_behalf_of, actor_org, via, message, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    insertRevision: () => db.prepare(`
      INSERT INTO node_revisions
        (id, wiki_id, node_id, commit_id, parent_id, slug, title, content, metadata, deleted, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    insertNode: () => db.prepare(`
      INSERT INTO nodes
        (id, wiki_id, parent_id, slug, path, title, content, metadata, deleted,
         revision_id, commit_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
    `)
  }

  function insertCommit ({ wikiId, actor, message, timestamp }) {
    const info = sql.insertCommit().run(
      wikiId, actor.type, actor.id, actor.onBehalfOf ?? null, actor.org ?? null, actor.via ?? null, message ?? null, timestamp
    )
    return Number(info.lastInsertRowid)
  }

  function insertRevision ({ wikiId, nodeId, changeId, parentId, slug, title, content, metadata, deleted, timestamp }) {
    const id = randomUUID()
    sql.insertRevision().run(
      id, wikiId, nodeId, changeId, parentId, slug, title, content, metadata, deleted ? 1 : 0, timestamp
    )
    return id
  }

  function getActiveRoot (wikiId) {
    return db.prepare(
      'SELECT * FROM nodes WHERE id = ? AND parent_id IS NULL AND deleted = 0'
    ).get(wikiId)
  }

  function getActiveNodeByPath (wikiId, path) {
    return db.prepare(
      'SELECT * FROM nodes WHERE wiki_id = ? AND path = ? AND deleted = 0'
    ).get(wikiId, path)
  }

  // LIKE treats `_` and `%` as wildcards, and slugs may hold `_`.
  function likePrefix (path) {
    return path.replace(/[\\%_]/g, (char) => '\\' + char) + '.%'
  }

  // The wiki a link points into: the source's own for a relative link,
  // else the store's wiki by the name it gives; null when there is none.
  function linkTargetRoot (sourceWikiId, link) {
    if (!link.wiki) return getActiveRoot(sourceWikiId) ?? null
    return db.prepare(
      'SELECT * FROM nodes WHERE slug = ? AND parent_id IS NULL AND deleted = 0'
    ).get(link.wiki) ?? null
  }

  // The page a link to nothing most likely meant: a page by that name
  // beside or beneath its source (written as if links were relative to
  // the page), else the one page in the wiki whose path ends with it.
  function likelyTarget (targetWikiId, path, sourcePath, sameWiki) {
    if (!path) return null
    if (sameWiki && sourcePath) {
      const dot = sourcePath.lastIndexOf('.')
      const sibling = dot === -1 ? null : sourcePath.slice(0, dot) + '.' + path
      for (const candidate of [sibling, sourcePath + '.' + path]) {
        if (candidate && getActiveNodeByPath(targetWikiId, candidate)) return candidate
      }
    }
    const ending = db.prepare(
      "SELECT path FROM nodes WHERE wiki_id = ? AND deleted = 0 AND path LIKE ? ESCAPE '\\' LIMIT 2"
    ).all(targetWikiId, '%.' + path.replace(/[\\%_]/g, (char) => '\\' + char)).map((row) => row.path)
    return ending.length === 1 ? ending[0] : null
  }

  // Which links resolve to nothing, each once: `targets` are links
  // (`{ wiki, path, key }`) with the source path a suggestion is made
  // from. A record link's key is looked up until `maxRecords` lookups
  // are spent; the rest are counted as unchecked. A link into a wiki
  // named in `unreadable` is never looked up and reads as a link to no
  // wiki, so what resolves there says nothing about what it holds.
  async function unresolved (wikiId, targets, maxRecords, unreadable = []) {
    const hidden = new Set(unreadable)
    const problems = []
    const seen = new Set()
    let lookups = 0
    let unchecked = 0
    for (const { link, sourcePath } of targets) {
      const id = `${link.wiki ?? ''}:${link.path}/${link.key ?? ''}`
      if (seen.has(id)) continue
      seen.add(id)
      const root = link.wiki && hidden.has(link.wiki) ? null : linkTargetRoot(wikiId, link)
      if (!root) {
        problems.push({ ...link, reason: 'no-wiki', suggestion: null })
        continue
      }
      const node = getActiveNodeByPath(root.wiki_id, link.path)
      if (!node) {
        problems.push({ ...link, reason: 'no-page', suggestion: likelyTarget(root.wiki_id, link.path, sourcePath, root.wiki_id === wikiId) })
        continue
      }
      // A personal table's row is whoever reads the link's own: there is
      // no one row to look for.
      if (link.key === null || !records || declarationsOf(node.metadata).personal) continue
      if (lookups >= maxRecords) {
        unchecked++
        continue
      }
      lookups++
      if (!await records.get(root.wiki_id, `${node.id}#${link.key}`)) {
        problems.push({ ...link, reason: 'no-record', suggestion: null })
      }
    }
    return { problems, unchecked }
  }

  function getActiveChildren (wikiId, parentId) {
    return db.prepare(
      'SELECT * FROM nodes WHERE wiki_id = ? AND parent_id = ? AND deleted = 0'
    ).all(wikiId, parentId)
  }

  function getActiveSubtree (wikiId, path) {
    if (path === '') {
      return db.prepare(
        'SELECT * FROM nodes WHERE wiki_id = ? AND deleted = 0'
      ).all(wikiId)
    }
    return db.prepare(
      "SELECT * FROM nodes WHERE wiki_id = ? AND deleted = 0 AND (path = ? OR path LIKE ? || '.%')"
    ).all(wikiId, path, path)
  }

  // A subtree's pages as a tree shows them: everything but the text,
  // of which it reads only how long it is.
  const TREE_COLUMNS = `id, wiki_id, parent_id, slug, path, title, metadata, deleted, revision_id, commit_id,
    created_at, updated_at, length(content) AS size`

  function getTreeRows (wikiId, path) {
    if (path === '') {
      return db.prepare(`SELECT ${TREE_COLUMNS} FROM nodes WHERE wiki_id = ? AND deleted = 0`).all(wikiId)
    }
    return db.prepare(
      `SELECT ${TREE_COLUMNS} FROM nodes WHERE wiki_id = ? AND deleted = 0 AND (path = ? OR path LIKE ? || '.%')`
    ).all(wikiId, path, path)
  }

  // A page as a tree's entry: its text gives way to the line its
  // metadata says about it (`summary`) and its length in characters (`size`).
  function treeEntry ({ content, ...node }) {
    return { ...node, summary: summaryOf(node.metadata), size: typeof content === 'string' ? content.length : 0 }
  }

  function requireWiki (wikiId) {
    const root = getActiveRoot(wikiId)
    if (!root) throw new NotFoundError('wiki not found', { wikiId })
    return root
  }

  function requireActiveNode (wikiId, path) {
    const row = getActiveNodeByPath(wikiId, path)
    if (!row) throw new NotFoundError('node not found', { wikiId, path })
    return row
  }

  function checkExpectedRevision (row, ifRevision) {
    if (ifRevision === undefined || ifRevision === null) return
    if (typeof ifRevision !== 'string' || ifRevision === '') {
      throw new ValidationError('ifRevision must be a non-empty string', {})
    }
    if (row.revision_id !== ifRevision) {
      throw new RevisionConflictError('node has changed since it was read', {
        path: row.path,
        ifRevision,
        actualRevisionId: row.revision_id
      })
    }
  }

  /* ------------------------------------------------------------------ *
   * FTS projection
   * ------------------------------------------------------------------ */

  // A page's search row and its outgoing links move together: both
  // are derived from its current content, and both leave with it.
  function ftsDelete (nodeId) {
    db.prepare(
      'DELETE FROM nodes_fts WHERE rowid = (SELECT rowid FROM nodes WHERE id = ?)'
    ).run(nodeId)
    db.prepare("DELETE FROM links WHERE source_node_id = ? AND source_key = ''").run(nodeId)
  }

  function ftsUpsert (nodeId) {
    ftsDelete(nodeId)
    db.prepare(`
      INSERT INTO nodes_fts (rowid, path, title, content)
      SELECT rowid, path, COALESCE(title, ''), content FROM nodes WHERE id = ? AND deleted = 0
    `).run(nodeId)
    const node = db.prepare('SELECT wiki_id, content FROM nodes WHERE id = ? AND deleted = 0').get(nodeId)
    if (node) insertLinks({ wikiId: node.wiki_id, nodeId, key: '', links: parseLinks(node.content) })
  }

  /* ------------------------------------------------------------------ *
   * Link index and record search
   * ------------------------------------------------------------------ */

  function insertLinks ({ wikiId, nodeId, key, links, expires = null }) {
    const insert = db.prepare(`
      INSERT OR IGNORE INTO links (wiki_id, source_node_id, source_key, target_wiki, target_path, target_key, expires)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    for (const link of links) insert.run(wikiId, nodeId, key, link.wiki ?? '', link.path, link.key ?? '', expires)
  }

  // A record's place in the derived indexes: its links, and — on a
  // table — its search row. Rewritten whole on every write.
  function indexRecord (entry) {
    db.transaction(() => indexRecordTx(entry))()
  }

  // A personal row (`owner`) is searched by its owner and carries no
  // links: a backlink would tell the page it points at whose row it is.
  function indexRecordTx ({ wikiId, nodeId, key, value, table, expires = null, owner = null }) {
    unindexRecordTx(nodeId, key, owner)
    if (owner === null) insertLinks({ wikiId, nodeId, key, links: recordLinks(value), expires })
    if (!table) return
    const title = recordTitle(value, key)
    const { lastInsertRowid } = db.prepare(
      'INSERT INTO record_search (wiki_id, node_id, owner, record_key, title) VALUES (?, ?, ?, ?, ?)'
    ).run(wikiId, nodeId, owner ?? '', key, title)
    db.prepare('INSERT INTO records_fts (rowid, title, body) VALUES (?, ?, ?)')
      .run(lastInsertRowid, title, recordText(value))
  }

  function unindexRecordTx (nodeId, key, owner = null) {
    if (owner === null) db.prepare('DELETE FROM links WHERE source_node_id = ? AND source_key = ?').run(nodeId, key)
    const row = db.prepare(
      'SELECT rowid FROM record_search WHERE node_id = ? AND owner = ? AND record_key = ?'
    ).get(nodeId, owner ?? '', key)
    if (row) {
      db.prepare('DELETE FROM records_fts WHERE rowid = ?').run(row.rowid)
      db.prepare('DELETE FROM record_search WHERE rowid = ?').run(row.rowid)
    }
  }

  function unindexRecord (nodeId, key, owner = null) {
    db.transaction(() => unindexRecordTx(nodeId, key, owner))()
  }

  /* ------------------------------------------------------------------ *
   * commit resolution + historical reconstruction
   * ------------------------------------------------------------------ */

  function latestChangeId (wikiId) {
    const row = db.prepare('SELECT MAX(id) AS id FROM commits WHERE wiki_id = ?').get(wikiId)
    return row?.id ?? null
  }

  /**
   * Resolve { changeId, at } to a concrete commit ID for a wiki.
   * With neither given, resolves to the latest commit.
   */
  function resolveCommitRef (wikiId, { changeId, at } = {}) {
    if (changeId !== undefined && changeId !== null && at !== undefined && at !== null) {
      throw new ValidationError('changeId and at are mutually exclusive', {})
    }
    if (changeId !== undefined && changeId !== null) {
      if (!Number.isInteger(changeId) || changeId <= 0) {
        throw new ValidationError('changeId must be a positive integer', { changeId })
      }
      const row = db.prepare('SELECT id FROM commits WHERE wiki_id = ? AND id = ?').get(wikiId, changeId)
      if (!row) throw new NotFoundError('change not found', { wikiId, changeId })
      return row.id
    }
    if (at !== undefined && at !== null) {
      if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) {
        throw new ValidationError('at must be an ISO-8601 timestamp', { at })
      }
      const iso = new Date(at).toISOString()
      const row = db.prepare(
        'SELECT MAX(id) AS id FROM commits WHERE wiki_id = ? AND created_at <= ?'
      ).get(wikiId, iso)
      if (!row?.id) throw new NotFoundError('no commit at or before timestamp', { wikiId, at })
      return row.id
    }
    const latest = latestChangeId(wikiId)
    if (!latest) throw new NotFoundError('wiki has no commits', { wikiId })
    return latest
  }

  /**
   * Reconstruct the complete active wiki state at a commit.
   * Historical hierarchy comes from parent_id + slug; paths are derived.
   *
   * @returns {Map<string, object>} node id -> node (with derived path)
   */
  function buildSnapshotNodes (wikiId, changeId) {
    const rows = db.prepare(`
      SELECT * FROM (
        SELECT r.*, n.created_at AS node_created_at,
               ROW_NUMBER() OVER (PARTITION BY r.node_id ORDER BY r.commit_id DESC) AS rn
        FROM node_revisions r
        JOIN nodes n ON n.id = r.node_id
        WHERE r.wiki_id = ? AND r.commit_id <= ?
      ) WHERE rn = 1 AND deleted = 0
    `).all(wikiId, changeId)

    const byId = new Map()
    for (const row of rows) byId.set(row.node_id, row)

    /** @type {Map<string, object>} */
    const nodes = new Map()
    const paths = new Map()

    function derivePath (row) {
      if (paths.has(row.node_id)) return paths.get(row.node_id)
      if (row.parent_id === null) {
        paths.set(row.node_id, '')
        return ''
      }
      const parent = byId.get(row.parent_id)
      if (!parent) {
        paths.set(row.node_id, null)
        return null
      }
      const parentDerived = derivePath(parent)
      const path = parentDerived === null
        ? null
        : (parentDerived === '' ? row.slug : `${parentDerived}.${row.slug}`)
      paths.set(row.node_id, path)
      return path
    }

    for (const row of rows) {
      const path = derivePath(row)
      if (path === null) continue // orphaned by a deleted ancestor; defensive
      nodes.set(row.node_id, {
        id: row.node_id,
        wikiId: row.wiki_id,
        parentId: row.parent_id,
        slug: row.slug,
        path,
        title: row.title,
        content: row.content,
        metadata: JSON.parse(row.metadata),
        deleted: false,
        revisionId: row.id,
        changeId: row.commit_id,
        createdAt: row.node_created_at,
        updatedAt: row.created_at
      })
    }
    return nodes
  }

  /* ------------------------------------------------------------------ *
   * tree building
   * ------------------------------------------------------------------ */

  // Siblings with a numeric metadata.order come first (ascending); the
  // rest follow alphabetically by slug. Ordering is content, so it rides
  // the existing metadata field — no schema change, and history records
  // reorderings like any other revision.
  function childSortKey (node) {
    const order = node.metadata?.order
    return typeof order === 'number' && Number.isFinite(order) ? order : Infinity
  }

  function buildTree (nodes, rootPath, depth) {
    const byPath = new Map()
    for (const node of nodes) byPath.set(node.path, node)
    const root = byPath.get(rootPath)
    if (!root) throw new NotFoundError('node not found', { path: rootPath })

    const childrenByParent = new Map()
    for (const node of nodes) {
      if (node.parentId === null) continue
      if (!childrenByParent.has(node.parentId)) childrenByParent.set(node.parentId, [])
      childrenByParent.get(node.parentId).push(node)
    }
    for (const children of childrenByParent.values()) {
      children.sort((a, b) =>
        (childSortKey(a) - childSortKey(b)) ||
        (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0)
      )
    }

    function attach (node, remaining) {
      const entry = { ...node, children: [] }
      if (remaining !== 0) {
        const children = childrenByParent.get(node.id) || []
        for (const child of children) {
          entry.children.push(attach(child, remaining === undefined ? undefined : remaining - 1))
        }
      }
      return entry
    }

    return attach(root, depth)
  }

  // The record summary projection: count and latest stamp per page.
  // `bump` moves it by a delta on a write; `sync` sets it from a full
  // read, which heals drift from retention expiry in the store. The
  // statements compile on first use: the table exists after migrate,
  // and the kit is constructed before that.
  // A bump is a write: it moves written_at and names the writer. A sync
  // is maintenance: it corrects count and latest stamp, and only fills
  // in a write time and writer the row never had (a store that predates
  // the projection), taking the latest record's own stamp for both.
  const SUMMARY_BUMP_SQL = `
    INSERT INTO node_records (node_id, wiki_id, count, latest_ts, last_actor, written_at, updated_at)
    VALUES (?, ?, MAX(0, ?), ?, ?, ?, ?)
    ON CONFLICT(node_id) DO UPDATE SET
      count = MAX(0, node_records.count + ?),
      latest_ts = CASE
        WHEN excluded.latest_ts IS NOT NULL AND
             (node_records.latest_ts IS NULL OR excluded.latest_ts > node_records.latest_ts)
        THEN excluded.latest_ts ELSE node_records.latest_ts END,
      last_actor = COALESCE(excluded.last_actor, node_records.last_actor),
      written_at = excluded.written_at,
      updated_at = excluded.updated_at
  `
  const SUMMARY_SYNC_SQL = `
    INSERT INTO node_records (node_id, wiki_id, count, latest_ts, last_actor, written_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(node_id) DO UPDATE SET
      count = excluded.count, latest_ts = excluded.latest_ts,
      last_actor = COALESCE(node_records.last_actor, excluded.last_actor),
      written_at = COALESCE(node_records.written_at, excluded.written_at),
      updated_at = excluded.updated_at
  `

  function actorJson (actor) {
    return actor ? JSON.stringify(actorStamp(actor)) : null
  }

  function parseActor (json) {
    if (!json) return null
    try {
      return JSON.parse(json)
    } catch {
      return null
    }
  }

  // The tally of record writes by day and person (record_writes): one
  // per write, whatever it did to the count.
  const WRITE_TALLY_SQL = `
    INSERT INTO record_writes (wiki_id, day, actor, actor_org, writes, last_at)
    VALUES (?, ?, ?, ?, 1, ?)
    ON CONFLICT(wiki_id, day, actor) DO UPDATE SET
      writes = record_writes.writes + 1,
      actor_org = COALESCE(excluded.actor_org, record_writes.actor_org),
      last_at = excluded.last_at
  `

  // One more thing changed the wiki without a commit (wiki_positions).
  const MOVE_SQL = `
    INSERT INTO wiki_positions (wiki_id, moves) VALUES (?, 1)
    ON CONFLICT(wiki_id) DO UPDATE SET moves = wiki_positions.moves + 1
  `
  function moved (wikiId) {
    db.prepare(MOVE_SQL).run(wikiId)
  }

  // A wiki's position: its latest commit and its count of everything
  // else that changed it, as one opaque string. Equal means unchanged.
  function positionOf (wikiId) {
    const moves = db.prepare('SELECT moves FROM wiki_positions WHERE wiki_id = ?').get(wikiId)?.moves ?? 0
    return `${latestChangeId(wikiId) ?? 0}.${moves}`
  }

  // `write: false` is maintenance that moves the summary (records carried
  // over from an older store): it is nobody's write today, and is not tallied.
  function bumpRecordSummary ({ wikiId, nodeId, delta, ts, actor, write = true }) {
    const at = now()
    // The delta rides twice: clamped for a first row, raw for the update.
    db.prepare(SUMMARY_BUMP_SQL).run(nodeId, wikiId, delta, ts ?? null, actorJson(actor), at, at, delta)
    // Every record write passes here, whoever's row it is and whatever it did.
    moved(wikiId)
    if (write) {
      db.prepare(WRITE_TALLY_SQL).run(wikiId, at.slice(0, 10), actor?.onBehalfOf ?? actor?.id ?? '', actor?.org ?? null, at)
    }
  }

  // The journal of writes to table records (record_changes): one row a
  // write, placed after the wiki's latest commit — or, for a write read
  // back from kept versions, after `afterCommit`. A write joins its
  // writer's latest batch on the table when no commit came between and
  // no more than RECORD_BATCH_GAP_MS passed; otherwise it starts one. A
  // version already journaled is left as it is.
  const journalRecordChange = db.transaction(({ wikiId, nodeId, key, version, change, stamp, at, afterCommit }) => {
    const after = afterCommit ?? latestChangeId(wikiId)
    if (after === null) return
    const writer = stamp?.id ? JSON.stringify(actorStamp(stamp)) : ''
    const last = db.prepare(`
      SELECT batch, after_commit, at FROM record_changes
      WHERE node_id = ? AND stamp = ? AND at <= ? ORDER BY at DESC LIMIT 1
    `).get(nodeId, writer, at)
    const joins = Boolean(last) && last.after_commit === after &&
      Date.parse(at) - Date.parse(last.at) <= RECORD_BATCH_GAP_MS
    const made = db.prepare(`
      INSERT OR IGNORE INTO record_changes (wiki_id, node_id, key, version, change, after_commit, batch, actor, stamp, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(wikiId, nodeId, key, version, change, after, joins ? last.batch : null,
      stamp?.onBehalfOf ?? stamp?.id ?? '', writer, at)
    if (made.changes === 1 && !joins) {
      db.prepare('UPDATE record_changes SET batch = id WHERE id = ?').run(made.lastInsertRowid)
    }
  })

  // A batch of record writes as a change entry: who, when, to which
  // table, and how much. `key` and `version` name the record when the
  // batch touched one, the version when it wrote once.
  const BATCH_SELECT = `
    SELECT j.batch, j.after_commit, j.node_id, n.path, n.title, MIN(j.stamp) AS stamp,
           COUNT(*) AS writes, COUNT(DISTINCT j.key) AS count,
           SUM(j.change = 'created') AS created, SUM(j.change = 'updated') AS updated,
           SUM(j.change = 'deleted') AS deleted,
           MIN(j.at) AS since, MAX(j.at) AS at, MIN(j.key) AS key, MAX(j.version) AS version
    FROM record_changes j
    JOIN nodes n ON n.id = j.node_id AND n.deleted = 0
  `

  function batchEntry (row) {
    return {
      batch: row.batch,
      after: row.after_commit,
      createdAt: row.at,
      since: row.since,
      actor: parseActor(row.stamp || null),
      records: {
        nodeId: row.node_id,
        path: row.path,
        title: row.title,
        writes: row.writes,
        count: row.count,
        created: row.created,
        updated: row.updated,
        deleted: row.deleted,
        ...(row.count === 1 ? { key: row.key } : {}),
        ...(row.writes === 1 ? { version: row.version } : {})
      }
    }
  }

  function syncRecordSummary ({ wikiId, nodeId, items }) {
    // Nothing to summarize makes no row: a page nobody has written to
    // has no record activity, and a read of it must not invent any.
    if (items.length === 0) {
      db.prepare('UPDATE node_records SET count = 0, latest_ts = NULL, updated_at = ? WHERE node_id = ?').run(now(), nodeId)
      return
    }
    let latest = null
    let actor = null
    for (const item of items) {
      if (typeof item._ts === 'string' && (latest === null || item._ts > latest)) {
        latest = item._ts
        actor = item._actor ?? null
      }
    }
    db.prepare(SUMMARY_SYNC_SQL).run(nodeId, wikiId, items.length, latest, actorJson(actor), latest, now())
  }

  function recordSummaries (wikiId) {
    const summaries = new Map()
    for (const row of db.prepare('SELECT node_id, count, latest_ts FROM node_records WHERE wiki_id = ?').all(wikiId)) {
      if (row.count > 0) summaries.set(row.node_id, { count: row.count, latestTs: row.latest_ts })
    }
    return summaries
  }

  // What one person's rows on a personal table amount to
  // (node_owner_records): moved by a delta on their writes, and set from
  // a read that saw all of their rows.
  const OWNER_BUMP_SQL = `
    INSERT INTO node_owner_records (node_id, wiki_id, owner, count, latest_ts, updated_at)
    VALUES (?, ?, ?, MAX(0, ?), ?, ?)
    ON CONFLICT(node_id, owner) DO UPDATE SET
      count = MAX(0, node_owner_records.count + ?),
      latest_ts = CASE
        WHEN excluded.latest_ts IS NOT NULL AND
             (node_owner_records.latest_ts IS NULL OR excluded.latest_ts > node_owner_records.latest_ts)
        THEN excluded.latest_ts ELSE node_owner_records.latest_ts END,
      updated_at = excluded.updated_at
  `

  function bumpOwnerSummary ({ wikiId, nodeId, owner, delta, ts }) {
    db.prepare(OWNER_BUMP_SQL).run(nodeId, wikiId, owner, delta, ts ?? null, now(), delta)
  }

  function syncOwnerSummary ({ wikiId, nodeId, owner, items }) {
    let latest = null
    for (const item of items) {
      if (typeof item._ts === 'string' && (latest === null || item._ts > latest)) latest = item._ts
    }
    db.prepare(`
      INSERT INTO node_owner_records (node_id, wiki_id, owner, count, latest_ts, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(node_id, owner) DO UPDATE SET
        count = excluded.count, latest_ts = excluded.latest_ts, updated_at = excluded.updated_at
    `).run(nodeId, wikiId, owner, items.length, latest, now())
  }

  function ownerSummary (nodeId, owner) {
    return db.prepare('SELECT count, latest_ts FROM node_owner_records WHERE node_id = ? AND owner = ?').get(nodeId, owner) ?? null
  }

  // Whose rows a record call addresses on `node`: null on a shared
  // table, where an owner means nothing and is ignored; the owner on a
  // personal one, which answers no call that names none.
  function ownerFor (node, owner, path) {
    if (!declarationsOf(node.metadata).personal) return null
    if (owner === undefined || owner === null) {
      throw new ValidationError(`${pageName(path)} is a personal table: it holds one set of rows per person, and this call names no person`, { path })
    }
    assertOwner(owner)
    return owner
  }

  // Refuses metadata that asks for a personal table without a key (only
  // a table can be personal), and a table that holds rows changing
  // between shared and personal: its rows are stored by which it is.
  function assertPersonalDeclaration (nextMetadata, existing) {
    const next = declarationsOf(nextMetadata)
    if (asksPersonal(nextMetadata) && !next.personal) {
      throw new ValidationError('only a table can be personal: declare its key with it', {})
    }
    if (!existing) return
    if (next.personal === declarationsOf(existing.metadata).personal) return
    const summary = db.prepare('SELECT count FROM node_records WHERE node_id = ?').get(existing.id)
    if ((summary?.count ?? 0) > 0) {
      throw new ValidationError(
        `${pageName(existing.path)} already holds rows, and a table cannot change between shared and personal once it does; declare a new table and move the rows`,
        { path: existing.path }
      )
    }
  }

  // A page that holds records — a table (its metadata names a key) or a
  // log (records were appended to it) — is a leaf: no page sits under
  // it, and a page with pages under it does not come to hold records.
  // What a table's rows are and what its pages are is never in doubt.
  function holdsRecords (row) {
    if (declarationsOf(row.metadata).key) return true
    const summary = db.prepare('SELECT count FROM node_records WHERE node_id = ?').get(row.id)
    return (summary?.count ?? 0) > 0
  }

  function pageName (path) {
    return path === '' ? 'the wiki\'s root page' : path
  }

  // Refuses a page made or moved to `path` when `parent`, the page it
  // would sit under, holds records.
  function assertTakesPages (parent, path) {
    if (!holdsRecords(parent)) return
    throw new LeafPageError(
      `${pageName(parent.path)} holds records, and a page that holds records takes no pages under it; put this page beside it instead`,
      { path, holder: parent.path }
    )
  }

  // Refuses records on the page `row` (`what` says how they would
  // arrive) when it has pages under it.
  function assertTakesRecords (wikiId, row, what) {
    const children = getActiveChildren(wikiId, row.id)
    if (children.length === 0) return
    throw new LeafPageError(
      `${pageName(row.path)} has pages under it, and a page with pages under it ${what}; use a page of its own for the records`,
      { path: row.path, childCount: children.length }
    )
  }

  /* ------------------------------------------------------------------ *
   * public domain API
   * ------------------------------------------------------------------ */

  /**
   * Create the node at `segments`, creating any missing intermediate
   * parents as empty nodes, all within the given commit. The wiki root
   * must already exist. Returns the created leaf row.
   */
  function createNodeWithParents ({ wikiId, segments, title, content, metadata, changeId, timestamp }) {
    const path = joinPath(segments)
    let parent = getActiveRoot(wikiId)
    // The nearest page that already exists is the one the new pages sit
    // under; the parents made here are empty and hold nothing.
    let made = false
    for (let index = 0; index < segments.length - 1; index += 1) {
      const ancestorPath = joinPath(segments.slice(0, index + 1))
      let row = getActiveNodeByPath(wikiId, ancestorPath)
      if (!row) {
        if (!made) assertTakesPages(parent, path)
        made = true
        const id = randomUUID()
        const revisionId = insertRevision({
          wikiId,
          nodeId: id,
          changeId,
          parentId: parent.id,
          slug: segments[index],
          title: null,
          content: '',
          metadata: '{}',
          deleted: false,
          timestamp
        })
        sql.insertNode().run(
          id, wikiId, parent.id, segments[index], ancestorPath,
          null, '', '{}', revisionId, changeId, timestamp, timestamp
        )
        ftsUpsert(id)
        row = getActiveNodeByPath(wikiId, ancestorPath)
      }
      parent = row
    }

    if (!made) assertTakesPages(parent, path)
    const id = randomUUID()
    const slug = segments[segments.length - 1]
    const nodeTitle = title === undefined ? null : title
    const nodeContent = content === undefined ? '' : content
    const nodeMetadata = metadata === undefined ? '{}' : JSON.stringify(metadata)
    const revisionId = insertRevision({
      wikiId,
      nodeId: id,
      changeId,
      parentId: parent.id,
      slug,
      title: nodeTitle,
      content: nodeContent,
      metadata: nodeMetadata,
      deleted: false,
      timestamp
    })
    sql.insertNode().run(
      id, wikiId, parent.id, slug, path,
      nodeTitle, nodeContent, nodeMetadata, revisionId, changeId, timestamp, timestamp
    )
    ftsUpsert(id)
    return getActiveNodeByPath(wikiId, path)
  }

  const setNodeTx = db.transaction((args) => {
    const { wikiId, path, title, content, metadata, ifRevision, actor, message } = args
    const segments = parseRelativePath(path)
    requireWiki(wikiId)

    const existing = getActiveNodeByPath(wikiId, path)
    const timestamp = now()

    if (existing) {
      checkExpectedRevision(existing, ifRevision)
      const nextTitle = title === undefined ? existing.title : title
      const nextContent = content === undefined ? existing.content : content
      const nextMetadata = metadata === undefined ? existing.metadata : JSON.stringify(metadata)

      if (nextTitle === existing.title &&
          nextContent === existing.content &&
          nextMetadata === existing.metadata) {
        return { node: rowToNode(existing), changed: false, created: false }
      }
      // Naming a key makes the page a table.
      if (declarationsOf(nextMetadata).key && !declarationsOf(existing.metadata).key) {
        assertTakesRecords(wikiId, existing, 'cannot become a table')
      }
      if (metadata !== undefined) assertPersonalDeclaration(nextMetadata, existing)

      const changeId = insertCommit({ wikiId, actor, message, timestamp })
      const revisionId = insertRevision({
        wikiId,
        nodeId: existing.id,
        changeId,
        parentId: existing.parent_id,
        slug: existing.slug,
        title: nextTitle,
        content: nextContent,
        metadata: nextMetadata,
        deleted: false,
        timestamp
      })
      db.prepare(`
        UPDATE nodes SET title = ?, content = ?, metadata = ?, revision_id = ?, commit_id = ?, updated_at = ?
        WHERE id = ?
      `).run(nextTitle, nextContent, nextMetadata, revisionId, changeId, timestamp, existing.id)
      ftsUpsert(existing.id)
      return { node: rowToNode(getActiveNodeByPath(wikiId, path)), changed: true, created: false }
    }

    // New node. The wiki root itself always exists here (requireWiki),
    // so path is non-empty.
    if (ifRevision !== undefined && ifRevision !== null) {
      throw new RevisionConflictError('node does not exist', { wikiId, path, ifRevision })
    }
    if (metadata !== undefined) assertPersonalDeclaration(JSON.stringify(metadata), null)

    const changeId = insertCommit({ wikiId, actor, message, timestamp })
    const row = createNodeWithParents({
      wikiId, segments, title, content, metadata, changeId, timestamp
    })
    return { node: rowToNode(row), changed: true, created: true }
  })

  // An edit replaces one exact string in a page's content, read and
  // written in one transaction, so the page cannot change between the
  // match and the write. The string must occur exactly once — unless
  // every occurrence is asked for — so an edit never lands somewhere
  // its author did not mean.
  const editNodeTx = db.transaction((args) => {
    const { wikiId, path, oldString, newString, replaceAll, ifRevision, actor, message } = args
    parseRelativePath(path)
    requireWiki(wikiId)
    const existing = requireActiveNode(wikiId, path)
    checkExpectedRevision(existing, ifRevision)
    const content = existing.content ?? ''
    const occurrences = content.split(oldString).length - 1
    if (occurrences === 0) {
      throw new EditMismatchError('oldString does not occur in the page', { path, occurrences })
    }
    if (occurrences > 1 && !replaceAll) {
      throw new EditMismatchError(`oldString occurs ${occurrences} times; give more of the surrounding text, or replaceAll`, { path, occurrences })
    }
    const next = replaceAll ? content.split(oldString).join(newString) : content.replace(oldString, () => newString)
    const result = setNodeTx({ wikiId, path, content: next, ifRevision: existing.revision_id, actor, message })
    return { ...result, replaced: replaceAll ? occurrences : 1 }
  })

  const renameWikiTx = db.transaction(({ wikiId, slug }) => {
    const root = requireWiki(wikiId)
    if (root.slug === slug) return rowToNode(root)
    const taken = db.prepare(
      'SELECT id FROM nodes WHERE slug = ? AND parent_id IS NULL AND deleted = 0'
    ).get(slug)
    if (taken) throw new AlreadyExistsError('wiki already exists', { slug })
    db.prepare('UPDATE nodes SET slug = ? WHERE id = ?').run(slug, root.id)
    return rowToNode(requireWiki(wikiId))
  })

  const createWikiTx = db.transaction((args) => {
    const { slug, path, title, content, metadata, actor, message } = args
    const existing = db.prepare(
      'SELECT id FROM nodes WHERE slug = ? AND parent_id IS NULL AND deleted = 0'
    ).get(slug)
    if (existing) throw new AlreadyExistsError('wiki already exists', { slug })

    const segments = parseRelativePath(path ?? '')
    const nested = segments.length > 0

    const timestamp = now()
    const id = randomUUID()
    const changeId = insertCommit({ wikiId: id, actor, message, timestamp })
    // With a nested target the supplied fields belong to that node and
    // the root is created empty, exactly like an implicit intermediate.
    const rootTitle = nested || title === undefined ? null : title
    const rootContent = nested || content === undefined ? '' : content
    const rootMetadata = nested || metadata === undefined ? '{}' : JSON.stringify(metadata)
    const revisionId = insertRevision({
      wikiId: id,
      nodeId: id,
      changeId,
      parentId: null,
      slug,
      title: rootTitle,
      content: rootContent,
      metadata: rootMetadata,
      deleted: false,
      timestamp
    })
    sql.insertNode().run(
      id, id, null, slug, '',
      rootTitle, rootContent, rootMetadata, revisionId, changeId, timestamp, timestamp
    )
    ftsUpsert(id)
    if (!nested) return rowToNode(getActiveRoot(id))
    const row = createNodeWithParents({
      wikiId: id, segments, title, content, metadata, changeId, timestamp
    })
    return rowToNode(row)
  })

  const moveNodeTx = db.transaction((args) => {
    const { wikiId, fromPath, toPath, ifRevision, actor, message } = args
    requireWiki(wikiId)

    const node = requireActiveNode(wikiId, fromPath)
    checkExpectedRevision(node, ifRevision)

    if (getActiveNodeByPath(wikiId, toPath)) {
      throw new AlreadyExistsError('destination already exists', { wikiId, path: toPath })
    }
    const destParentPath = parentPath(toPath)
    const destParent = getActiveNodeByPath(wikiId, destParentPath)
    if (!destParent) {
      throw new NotFoundError('destination parent not found', { wikiId, path: destParentPath })
    }
    assertTakesPages(destParent, toPath)

    const timestamp = now()
    const newSlug = lastSlug(toPath)
    const changeId = insertCommit({ wikiId, actor, message, timestamp })
    const revisionId = insertRevision({
      wikiId,
      nodeId: node.id,
      changeId,
      parentId: destParent.id,
      slug: newSlug,
      title: node.title,
      content: node.content,
      metadata: node.metadata,
      deleted: false,
      timestamp
    })
    db.prepare(`
      UPDATE nodes SET parent_id = ?, slug = ?, path = ?, revision_id = ?, commit_id = ?, updated_at = ?
      WHERE id = ?
    `).run(destParent.id, newSlug, toPath, revisionId, changeId, timestamp, node.id)
    ftsUpsert(node.id)

    // Descendants keep their identity and revisions; only their derived
    // materialized paths change.
    const descendants = db.prepare(
      "SELECT id, path FROM nodes WHERE wiki_id = ? AND deleted = 0 AND path LIKE ? || '.%'"
    ).all(wikiId, fromPath)
    const updatePath = db.prepare('UPDATE nodes SET path = ? WHERE id = ?')
    for (const descendant of descendants) {
      const newPath = toPath + descendant.path.slice(fromPath.length)
      updatePath.run(newPath, descendant.id)
      ftsUpsert(descendant.id)
    }

    return rowToNode(getActiveNodeByPath(wikiId, toPath))
  })

  const deleteNodeTx = db.transaction((args) => {
    const { wikiId, path, recursive, ifRevision, ifChange, actor, message } = args
    requireWiki(wikiId)
    const node = requireActiveNode(wikiId, path)
    checkExpectedRevision(node, ifRevision)

    if (ifChange !== undefined && ifChange !== null) {
      const latest = latestChangeId(wikiId)
      if (latest !== ifChange) {
        throw new RevisionConflictError('wiki has changed since it was read', {
          ifChange,
          actualChangeId: latest
        })
      }
    }

    const children = getActiveChildren(wikiId, node.id)
    if (children.length > 0 && !recursive) {
      throw new NonEmptyNodeError('node has children; pass recursive to delete the subtree', {
        wikiId,
        path,
        childCount: children.length
      })
    }

    const rows = recursive ? getActiveSubtree(wikiId, path) : [node]
    const timestamp = now()
    const changeId = insertCommit({ wikiId, actor, message, timestamp })
    const tombstone = db.prepare(
      'UPDATE nodes SET deleted = 1, revision_id = ?, commit_id = ?, updated_at = ? WHERE id = ?'
    )
    const deletedPaths = []
    for (const row of rows) {
      const revisionId = insertRevision({
        wikiId,
        nodeId: row.id,
        changeId,
        parentId: row.parent_id,
        slug: row.slug,
        title: row.title,
        content: row.content,
        metadata: row.metadata,
        deleted: true,
        timestamp
      })
      tombstone.run(revisionId, changeId, timestamp, row.id)
      ftsDelete(row.id)
      deletedPaths.push(row.path)
    }
    deletedPaths.sort()
    return { changeId, deletedPaths }
  })

  // Metadata merge is an authored change like any other: it reads the
  // current metadata and writes the merged result through the normal
  // set path (commit + revision), all inside one transaction so a
  // concurrent metadata change cannot be clobbered.
  const mergeMetadataTx = db.transaction((args) => {
    const { wikiId, path, patch, replace, ifRevision, actor, message } = args
    requireWiki(wikiId)
    const existing = requireActiveNode(wikiId, path)
    checkExpectedRevision(existing, ifRevision)
    let next
    if (replace) {
      next = patch
    } else {
      next = { ...JSON.parse(existing.metadata) }
      for (const [field, value] of Object.entries(patch)) {
        if (value === null) delete next[field]
        else next[field] = value
      }
    }
    return setNodeTx({ wikiId, path, metadata: next, actor, message })
  })

  /**
   * One-time drain of the pre-record data channel into the record
   * store: each observation becomes an unkeyed record on its page
   * (non-object payloads wrap as `{ value }`). Idempotent — the sort
   * key reuses the observation id, and drained rows are removed.
   */
  /**
   * One-time build of the record summary for an existing store: when
   * the projection is empty, every wiki's partition is read once and
   * each page's count and latest stamp written. Later writes and full
   * reads keep it moving; this only gives an upgrade its starting
   * point. Idempotent — a populated projection is left alone.
   */
  async function backfillRecordSummary () {
    const populated = db.prepare('SELECT 1 FROM node_records LIMIT 1').get()
    if (populated) return backfillRecordWriters()
    const wikis = db.prepare('SELECT id FROM nodes WHERE parent_id IS NULL AND deleted = 0').all()
    for (const { id: wikiId } of wikis) {
      const byNode = new Map()
      let cursor
      do {
        const { items, next } = await records.query({ pk: wikiId, from: '', to: RECORDS_END, limit: 1000, cursor })
        for (const item of items) {
          const { nodeId } = scopeParts(item.sk.slice(0, item.sk.indexOf('#')))
          const entry = byNode.get(nodeId) ?? []
          entry.push(item)
          byNode.set(nodeId, entry)
        }
        cursor = next
      } while (cursor)
      for (const [nodeId, items] of byNode) syncRecordSummary({ wikiId, nodeId, items })
    }
  }

  /**
   * Rows from before the projection knew write times and writers get
   * both from the store: the latest record's stamp and actor. Runs
   * only while such rows exist, so it is a one-time cost per upgrade.
   */
  async function backfillRecordWriters () {
    // Rows a read of an empty page once created carry a read time as
    // their write time and no writer: they say nothing, so they stop
    // saying it.
    db.prepare('UPDATE node_records SET written_at = NULL WHERE last_actor IS NULL AND latest_ts IS NULL').run()
    const pending = db.prepare(
      'SELECT DISTINCT wiki_id FROM node_records WHERE (written_at IS NULL OR last_actor IS NULL) AND count > 0'
    ).all()
    for (const { wiki_id: wikiId } of pending) {
      const byNode = new Map()
      let cursor
      do {
        const { items, next } = await records.query({ pk: wikiId, from: '', to: RECORDS_END, limit: 1000, cursor })
        for (const item of items) {
          const { nodeId } = scopeParts(item.sk.slice(0, item.sk.indexOf('#')))
          const entry = byNode.get(nodeId) ?? []
          entry.push(item)
          byNode.set(nodeId, entry)
        }
        cursor = next
      } while (cursor)
      for (const [nodeId, items] of byNode) syncRecordSummary({ wikiId, nodeId, items })
    }
  }

  /**
   * One-time start of history for keyed records that predate it: each
   * record's current value is kept as its version, so a history begins
   * where versions began. Earlier values were overwritten and are gone.
   * Idempotent — a version already kept (by a write since) is left as
   * it is, and a page is marked once its records are done.
   */
  async function backfillRecordVersions (renew) {
    const pending = db.prepare(`
      SELECT r.node_id, r.wiki_id, n.metadata FROM node_records r
      JOIN nodes n ON n.id = r.node_id
      WHERE r.versions_kept = 0
    `).all()
    const done = db.prepare('UPDATE node_records SET versions_kept = 1 WHERE node_id = ?')
    for (const { node_id: nodeId, wiki_id: wikiId, metadata } of pending) {
      renew()
      if (declarationsOf(metadata).key) {
        let cursor
        do {
          const { items, next } = await records.query({
            pk: wikiId, from: `${nodeId}#`, to: `${nodeId}#\uffff`, limit: 1000, cursor
          })
          const kept = items.map(({ sk, _expires, ...fields }) => {
            const key = sk.slice(sk.indexOf('#') + 1)
            const version = Number.isInteger(fields._v) ? fields._v : 1
            return newVersion({
              ...fields,
              sk: versionSk(nodeId, key, version),
              _v: version,
              _change: version === 1 ? 'created' : 'updated'
            })
          })
          // A transaction's worth at a time; a batch holding a version
          // already kept (by a write since) falls back to one at a time,
          // leaving that one as it is.
          for (let at = 0; at < kept.length; at += TRANSACTION_WRITES) {
            const batch = kept.slice(at, at + TRANSACTION_WRITES)
            try {
              await records.transact(batch)
            } catch (error) {
              if (!error.conditionFailed) throw error
              for (const write of batch) {
                try {
                  await records.put(write.put)
                } catch (single) {
                  if (!single.conditionFailed) throw single
                }
              }
            }
          }
          cursor = next
        } while (cursor)
      }
      done.run(nodeId)
    }
  }

  /**
   * One-time start of the journal of record changes: every version a
   * table has kept is a write it took, journaled in the order they were
   * made and placed after the commit that was the wiki's latest then.
   * Writes whose versions were trimmed or never kept are not known.
   * Idempotent, and safe beside live writes: a version is journaled once.
   */
  async function backfillRecordChanges (renew) {
    const tables = db.prepare(`
      SELECT r.node_id, r.wiki_id, n.metadata FROM node_records r
      JOIN nodes n ON n.id = r.node_id
      WHERE n.deleted = 0
    `).all()
    const commitBy = db.prepare('SELECT MAX(id) AS id FROM commits WHERE wiki_id = ? AND created_at <= ?')
    const firstCommit = db.prepare('SELECT MIN(id) AS id FROM commits WHERE wiki_id = ?')
    for (const { node_id: nodeId, wiki_id: wikiId, metadata } of tables) {
      renew()
      if (!declarationsOf(metadata).key) continue
      const prefix = `${VERSION_PREFIX}${nodeId}#`
      const writes = []
      let cursor
      do {
        const { items, next } = await records.query({
          pk: wikiId, from: prefix, to: `${prefix}\uffff`, limit: 1000, cursor
        })
        for (const item of items) {
          if (typeof item._ts !== 'string' || !Number.isInteger(item._v)) continue
          writes.push({
            key: toVersion(item)._id,
            version: item._v,
            change: item._change ?? (item._v === 1 ? 'created' : 'updated'),
            stamp: item._actor ?? null,
            at: item._ts
          })
        }
        cursor = next
      } while (cursor)
      writes.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
      for (const write of writes) {
        const afterCommit = commitBy.get(wikiId, write.at).id ?? firstCommit.get(wikiId).id
        if (afterCommit === null) break
        journalRecordChange({ wikiId, nodeId, ...write, afterCommit })
      }
    }
  }

  /**
   * The one-time work migrations leave on existing data
   * (pending_backfills), in order, each done once and by one process:
   * `page-links` indexes the links in every page's content;
   * `record-versions` keeps each table record's current value as its
   * first version; `record-index` indexes every record's links and every
   * table record's search row; `record-wiki-links` adds the links to
   * other wikis that records carried before links could name one, and
   * `record-links-added` those whose label bar was escaped for a table;
   * `record-code-links` drops the links records were indexed with that
   * were only examples inside code; `record-changes` journals the writes
   * tables kept versions of. All but the first need the record store
   * — without one they stay pending.
   *
   * Safe beside live writes, so a host can serve while it runs: a kept
   * version never overwrites one a write made, and a record a write has
   * indexed since is not indexed again from what was read before it.
   */
  async function backfill () {
    const claim = db.prepare(`
      UPDATE pending_backfills SET claimed_at = ?
      WHERE id = ? AND (claimed_at IS NULL OR claimed_at < ?)
    `)
    const renewOf = (id) => () => db.prepare('UPDATE pending_backfills SET claimed_at = ? WHERE id = ?').run(Date.now(), id)
    const done = db.prepare('DELETE FROM pending_backfills WHERE id = ?')
    for (const [id, needsRecords, work] of [
      ['page-links', false, backfillPageLinks],
      ['record-versions', true, backfillRecordVersions],
      ['record-index', true, backfillRecordIndex],
      ['record-wiki-links', true, backfillRecordWikiLinks],
      ['record-links-added', true, backfillRecordWikiLinks],
      ['record-code-links', true, backfillRecordCodeLinks],
      ['record-changes', true, backfillRecordChanges]
    ]) {
      if (needsRecords && !records) continue
      const now = Date.now()
      if (claim.run(now, id, now - BACKFILL_CLAIM_MS).changes !== 1) continue
      await work(renewOf(id))
      done.run(id)
    }
  }

  async function backfillPageLinks () {
    db.transaction(() => {
      for (const node of db.prepare('SELECT id, wiki_id, content FROM nodes WHERE deleted = 0').all()) {
        db.prepare("DELETE FROM links WHERE source_node_id = ? AND source_key = ''").run(node.id)
        insertLinks({ wikiId: node.wiki_id, nodeId: node.id, key: '', links: parseLinks(node.content) })
      }
    })()
  }

  async function backfillRecordIndex (renew) {
    const pages = db.prepare(`
      SELECT r.node_id, r.wiki_id, n.metadata FROM node_records r
      JOIN nodes n ON n.id = r.node_id
      WHERE r.count > 0 AND n.deleted = 0
    `).all()
    const indexed = db.prepare('SELECT 1 FROM record_search WHERE node_id = ? AND record_key = ?')
    for (const { node_id: nodeId, wiki_id: wikiId, metadata } of pages) {
      const table = declarationsOf(metadata).key !== null
      let cursor
      do {
        renew()
        const { items, next } = await records.query({
          pk: wikiId, from: `${nodeId}#`, to: `${nodeId}#\uffff`, limit: 1000, cursor
        })
        db.transaction(() => {
          for (const item of items) {
            const { _id: key, ...value } = toRecord(item)
            // A table record indexed already was indexed by a write at
            // least as new as what this page read.
            if (table && indexed.get(nodeId, key)) continue
            indexRecordTx({ wikiId, nodeId, key, value, table, expires: item._expires ?? null })
          }
        })()
        cursor = next
      } while (cursor)
    }
  }

  // The links records already carried that the grammar could not read
  // when they were written: links to other wikis, and links whose label
  // bar is escaped for a table. Only adds: a link indexed already stays,
  // and a write since has indexed its record whole.
  async function backfillRecordWikiLinks (renew) {
    const pages = db.prepare(`
      SELECT r.node_id, r.wiki_id FROM node_records r
      JOIN nodes n ON n.id = r.node_id
      WHERE r.count > 0 AND n.deleted = 0
    `).all()
    for (const { node_id: nodeId, wiki_id: wikiId } of pages) {
      let cursor
      do {
        renew()
        const { items, next } = await records.query({
          pk: wikiId, from: `${nodeId}#`, to: `${nodeId}#\uffff`, limit: 1000, cursor
        })
        db.transaction(() => {
          for (const item of items) {
            const { _id: key, ...value } = toRecord(item)
            const links = recordLinks(value)
            if (links.length) insertLinks({ wikiId, nodeId, key, links, expires: item._expires ?? null })
          }
        })()
        cursor = next
      } while (cursor)
    }
  }

  // The links records were indexed with that were only examples inside
  // code, dropped now that code holds no links. Only removes those: every
  // other link a record carries stands as it was indexed.
  async function backfillRecordCodeLinks (renew) {
    const pages = db.prepare(`
      SELECT r.node_id, r.wiki_id FROM node_records r
      JOIN nodes n ON n.id = r.node_id
      WHERE r.count > 0 AND n.deleted = 0
    `).all()
    const drop = db.prepare(`
      DELETE FROM links WHERE source_node_id = ? AND source_key = ?
        AND target_wiki = ? AND target_path = ? AND target_key = ?
    `)
    const id = (link) => `${link.wiki ?? ''}:${link.path}/${link.key ?? ''}`
    for (const { node_id: nodeId, wiki_id: wikiId } of pages) {
      let cursor
      do {
        renew()
        const { items, next } = await records.query({
          pk: wikiId, from: `${nodeId}#`, to: `${nodeId}#\uffff`, limit: 1000, cursor
        })
        db.transaction(() => {
          for (const item of items) {
            const { _id: key, ...value } = toRecord(item)
            const real = new Set(recordLinks(value).map(id))
            for (const link of recordLinks(value, linkPatterns)) {
              if (!real.has(id(link))) drop.run(nodeId, key, link.wiki ?? '', link.path, link.key ?? '')
            }
          }
        })()
        cursor = next
      } while (cursor)
    }
  }

  async function drainLegacyObservations () {
    const table = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'node_data'"
    ).get()
    if (!table) return
    const rows = db.prepare('SELECT * FROM node_data ORDER BY rowid').all()
    const remove = db.prepare('DELETE FROM node_data WHERE id = ?')
    for (const row of rows) {
      let payload
      try {
        payload = JSON.parse(row.payload)
      } catch {
        payload = row.payload
      }
      const value = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
        ? payload
        : { value: payload }
      const item = {
        pk: row.wiki_id,
        sk: `${row.node_id}#${row.ts}#${row.id}`,
        ...value,
        _actor: { type: row.actor_type, id: row.actor_id, onBehalfOf: row.actor_on_behalf_of },
        _ts: row.ts,
        _written: row.created_at,
        _v: 1
      }
      try {
        await records.put({ item, condition: 'attribute_not_exists(pk)' })
        bumpRecordSummary({ wikiId: row.wiki_id, nodeId: row.node_id, delta: 1, ts: row.ts, actor: item._actor, write: false })
      } catch (error) {
        if (!error.conditionFailed) throw error
      }
      remove.run(row.id)
    }
  }

  return {
    /**
     * Apply the schema and settle the record store. With `backfill`
     * (the default) it also does the one-time work new indexes owe
     * existing data; a host that would rather serve first passes
     * `{ backfill: false }` and calls `backfill()` once it is up.
     */
    async migrate ({ backfill: andBackfill = true } = {}) {
      applyMigrations(db)
      if (records) {
        await records.migrate()
        await drainLegacyObservations()
        await backfillRecordSummary()
      }
      if (andBackfill) await backfill()
    },

    /**
     * The one-time work migrations leave on existing data: page links,
     * table records' first versions, and the record index. Each runs
     * once, in one process, and is safe beside live writes.
     */
    backfill,

    /**
     * All active wikis (their root nodes), ordered by slug.
     */
    async listWikis () {
      const rows = db.prepare(
        'SELECT * FROM nodes WHERE parent_id IS NULL AND deleted = 0 ORDER BY slug'
      ).all()
      return rows.map(rowToNode)
    },

    /**
     * Look up a wiki by its public root slug. Returns the root node
     * or null when no active wiki has that slug.
     */
    async resolveWikiBySlug ({ slug }) {
      assertValidSlug(slug)
      const row = db.prepare(
        'SELECT * FROM nodes WHERE slug = ? AND parent_id IS NULL AND deleted = 0'
      ).get(slug)
      return rowToNode(row)
    },

    /**
     * Create a wiki. With a non-empty relative `path` the supplied
     * title/content/metadata land on that node (root and intermediates
     * are created empty), all in one commit; the written node is
     * returned. With no path the root itself is the target.
     */
    async createWiki ({ slug, path, title, content, metadata, actor, message }) {
      assertValidSlug(slug)
      parseRelativePath(path ?? '')
      assertTitle(title)
      assertContent(content)
      assertMetadata(metadata)
      assertActor(actor)
      return createWikiTx.immediate({ slug, path, title, content, metadata, actor, message })
    },

    /**
     * Store a wiki under another slug. A slug is how a wiki is found,
     * not what it says, so this is no commit and leaves every revision
     * as written: history reads the same before and after. For hosts
     * moving their storage names; the slug must be free.
     */
    async renameWiki ({ wikiId, slug }) {
      assertValidSlug(slug)
      return renameWikiTx.immediate({ wikiId, slug })
    },

    async getNode ({ wikiId, path, changeId, at }) {
      const relPath = path ?? ''
      parseRelativePath(relPath)
      requireWiki(wikiId)
      // A read carries its provenance: the commit that produced this
      // revision, actor included. updatedAt already comes from that
      // commit; the actor is the other half of "updated when, by whom".
      const withChange = (node) => ({
        ...node,
        change: rowToChange(db.prepare('SELECT * FROM commits WHERE id = ?').get(node.changeId))
      })
      if (changeId !== undefined || at !== undefined) {
        const resolved = resolveCommitRef(wikiId, { changeId, at })
        const nodes = buildSnapshotNodes(wikiId, resolved)
        for (const node of nodes.values()) {
          if (node.path === relPath) return withChange(node)
        }
        throw new NotFoundError('node not found at that change', { wikiId, path: relPath, changeId: resolved })
      }
      return withChange(rowToNode(requireActiveNode(wikiId, relPath)))
    },

    async setNode ({ wikiId, path, title, content, metadata, ifRevision, actor, message }) {
      const relPath = path ?? ''
      parseRelativePath(relPath)
      assertTitle(title)
      assertContent(content)
      assertMetadata(metadata)
      assertActor(actor)
      return setNodeTx.immediate({
        wikiId, path: relPath, title, content, metadata, ifRevision, actor, message
      })
    },

    async editNode ({ wikiId, path, oldString, newString, replaceAll, ifRevision, actor, message }) {
      const relPath = path ?? ''
      parseRelativePath(relPath)
      if (typeof oldString !== 'string' || oldString === '') {
        throw new ValidationError('oldString must be a non-empty string', {})
      }
      if (typeof newString !== 'string') {
        throw new ValidationError('newString must be a string', {})
      }
      if (oldString === newString) {
        throw new ValidationError(SAME_TEXT, {})
      }
      assertActor(actor)
      return editNodeTx.immediate({
        wikiId, path: relPath, oldString, newString, replaceAll: !!replaceAll, ifRevision, actor, message
      })
    },

    /**
     * When the wiki last changed and by whom: its latest authored
     * commit and its latest record write, each as `{ at, actor }` or
     * null, plus `at` (the later of the two) and `othersAt` — the same
     * ignoring changes by `except`, an actor id whose own work, direct
     * or on their behalf, is not news to them. Reading surfaces turn
     * `othersAt` against a per-reader mark into "changed since you
     * last looked".
     *
     * `span` is how much changed lately, commits and record writes
     * together, over the last `days` UTC days ending today (default a
     * week, at most ACTIVITY_SPAN_MAX_DAYS): `{ days, commits, writes }`
     * with a count per day, oldest first, their `total`, and `people`,
     * how many people they came from.
     */
    async getWikiActivity ({ wikiId, except, days: spanDays = ACTIVITY_WEEK_DAYS }) {
      requireWiki(wikiId)
      if (!Number.isInteger(spanDays) || spanDays < 1 || spanDays > ACTIVITY_SPAN_MAX_DAYS) {
        throw new ValidationError(`days must be an integer from 1 to ${ACTIVITY_SPAN_MAX_DAYS}`, { days: spanDays })
      }
      const own = (actor) => except != null && (actor?.id === except || actor?.onBehalfOf === except)
      const commitToActivity = (row) => (row
        ? { at: row.created_at, actor: commitActor(row) }
        : null)
      const latestCommit = commitToActivity(db.prepare(
        'SELECT actor_type, actor_id, on_behalf_of, actor_org, via, created_at FROM commits WHERE wiki_id = ? ORDER BY id DESC LIMIT 1'
      ).get(wikiId))
      const latestOtherCommit = except == null
        ? latestCommit
        : commitToActivity(db.prepare(`
            SELECT actor_type, actor_id, on_behalf_of, actor_org, via, created_at FROM commits
            WHERE wiki_id = ? AND actor_id != ? AND (on_behalf_of IS NULL OR on_behalf_of != ?)
            ORDER BY id DESC LIMIT 1
          `).get(wikiId, except, except))
      const recordRows = db.prepare(`
        SELECT written_at, last_actor FROM node_records
        WHERE wiki_id = ? AND written_at IS NOT NULL ORDER BY written_at DESC
      `).all(wikiId).map((row) => ({ at: row.written_at, actor: parseActor(row.last_actor) }))
      const latestRecord = recordRows[0] ?? null
      // An unknown writer is no evidence that someone else wrote.
      const latestOtherRecord = recordRows.find((entry) => entry.actor && !own(entry.actor)) ?? null
      const later = (a, b) => (a && b ? (a > b ? a : b) : a ?? b ?? null)
      // How much, not only when: commits in the last day and week, the
      // week by day (oldest first, seven UTC days ending today), and how
      // many people they came from — an agent acting for someone is that
      // someone. Record writes keep no history, so they are not counted.
      const now = Date.now()
      const dayAgo = new Date(now - ACTIVITY_DAY_MS).toISOString()
      const weekAgo = new Date(now - ACTIVITY_WEEK_MS).toISOString()
      const counts = db.prepare(`
        SELECT COUNT(*) AS week,
               SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS day,
               COUNT(DISTINCT COALESCE(on_behalf_of, actor_id)) AS people
        FROM commits WHERE wiki_id = ? AND created_at >= ?
      `).get(dayAgo, wikiId, weekAgo)
      const byDay = new Map(db.prepare(`
        SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n
        FROM commits WHERE wiki_id = ? AND created_at >= ? GROUP BY day
      `).all(wikiId, weekAgo).map((row) => [row.day, row.n]))
      const days = Array.from({ length: ACTIVITY_WEEK_DAYS }, (_, index) => {
        const day = new Date(now - (ACTIVITY_WEEK_DAYS - 1 - index) * ACTIVITY_DAY_MS).toISOString().slice(0, 10)
        return byDay.get(day) ?? 0
      })
      // The span: whole UTC days, so a day's bar is the same day for
      // commits and for record writes (tallied by UTC day).
      const spanStart = new Date(now - (spanDays - 1) * ACTIVITY_DAY_MS).toISOString().slice(0, 10)
      const spanCommits = new Map(db.prepare(`
        SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n
        FROM commits WHERE wiki_id = ? AND created_at >= ? GROUP BY day
      `).all(wikiId, spanStart).map((row) => [row.day, row.n]))
      const spanWrites = new Map(db.prepare(`
        SELECT day, SUM(writes) AS n FROM record_writes WHERE wiki_id = ? AND day >= ? GROUP BY day
      `).all(wikiId, spanStart).map((row) => [row.day, row.n]))
      const spanPeople = db.prepare(`
        SELECT COUNT(*) AS n FROM (
          SELECT COALESCE(on_behalf_of, actor_id) AS who FROM commits WHERE wiki_id = ? AND created_at >= ?
          UNION
          SELECT actor AS who FROM record_writes WHERE wiki_id = ? AND day >= ? AND actor != ''
        )
      `).get(wikiId, spanStart, wikiId, spanStart).n
      const spanDayNames = Array.from({ length: spanDays }, (_, index) =>
        new Date(now - (spanDays - 1 - index) * ACTIVITY_DAY_MS).toISOString().slice(0, 10))
      const span = {
        days: spanDays,
        commits: spanDayNames.map((day) => spanCommits.get(day) ?? 0),
        writes: spanDayNames.map((day) => spanWrites.get(day) ?? 0),
        people: spanPeople
      }
      span.total = span.commits.reduce((sum, n) => sum + n, 0) + span.writes.reduce((sum, n) => sum + n, 0)
      return {
        span,
        authored: latestCommit,
        recorded: latestRecord,
        at: later(latestCommit?.at, latestRecord?.at),
        othersAt: later(latestOtherCommit?.at, latestOtherRecord?.at),
        commits: { day: counts.day ?? 0, week: counts.week ?? 0, days },
        people: { week: counts.people ?? 0 }
      }
    },

    /**
     * How many changes a wiki has taken since a moment, by others: its
     * commits, and the batches of writes its tables' records took. `since`
     * is an ISO time (or absent: all of them); `except` sets one actor's
     * own work aside, agents acting for them included. The number behind
     * "changes since you last looked", counted in the store rather than
     * paged out of the log, so a busy agent day costs one query.
     */
    async countChanges ({ wikiId, since, except }) {
      requireWiki(wikiId)
      if (since !== undefined && since !== null && (typeof since !== 'string' || Number.isNaN(Date.parse(since)))) {
        throw new ValidationError('since must be an ISO timestamp', { since })
      }
      const row = db.prepare(`
        SELECT COUNT(*) AS n FROM commits
        WHERE wiki_id = ?
          AND (? IS NULL OR created_at > ?)
          AND (? IS NULL OR (actor_id != ? AND (on_behalf_of IS NULL OR on_behalf_of != ?)))
      `).get(wikiId, since ?? null, since ?? null, except ?? null, except ?? null, except ?? null)
      // A batch of record writes is one change, however many it made.
      const batches = db.prepare(`
        SELECT COUNT(DISTINCT j.batch) AS n FROM record_changes j
        JOIN nodes n ON n.id = j.node_id AND n.deleted = 0
        WHERE j.wiki_id = ?
          AND (? IS NULL OR j.at > ?)
          AND (? IS NULL OR (j.actor != ? AND COALESCE(json_extract(NULLIF(j.stamp, ''), '$.id'), '') != ?))
      `).get(wikiId, since ?? null, since ?? null, except ?? null, except ?? null, except ?? null)
      return row.n + batches.n
    },

    async getTree ({ wikiId, path, depth, changeId, at, owner, everyone }) {
      const relPath = path ?? ''
      parseRelativePath(relPath)
      if (depth !== undefined && (!Number.isInteger(depth) || depth < 0)) {
        throw new ValidationError('depth must be a non-negative integer', { depth })
      }
      requireWiki(wikiId)
      if (changeId !== undefined || at !== undefined) {
        const resolved = resolveCommitRef(wikiId, { changeId, at })
        const nodes = [...buildSnapshotNodes(wikiId, resolved).values()].map((node) => treeEntry(node))
        return buildTree(nodes, relPath, depth)
      }
      // A tree carries no page's text: each entry carries the line its
      // metadata says about the page (`summary`, null when it declares no
      // description) and how long its text is (`size`).
      // A current tree says what each page's records amount to —
      // `records: { count, latestTs }`, or null — so reading surfaces
      // can mark the pages that carry data. History carries none: the
      // summary is a projection of now.
      // A personal table's summary is what the reader's own rows amount
      // to (`owner`), or every person's when `everyone` is asked for.
      const summaries = recordSummaries(wikiId)
      const nodes = getTreeRows(wikiId, relPath).map((row) => {
        const { content, ...page } = rowToNode(row)
        const node = { ...page, summary: summaryOf(page.metadata), size: row.size ?? 0 }
        if (!declarationsOf(row.metadata).personal || everyone === true) {
          return { ...node, records: summaries.get(node.id) ?? null }
        }
        const own = typeof owner === 'string' ? ownerSummary(node.id, owner) : null
        return { ...node, records: own && own.count > 0 ? { count: own.count, latestTs: own.latest_ts } : null }
      })
      // buildTree needs ancestors' ids only for parent lookup of the
      // subtree root's children, which are all included. The subtree
      // root itself is present; that is enough.
      return buildTree(nodes, relPath, depth)
    },

    async search ({ wikiId, path, query, limit, owner, everyone }) {
      const relPath = path ?? ''
      parseRelativePath(relPath)
      if (typeof query !== 'string' || query.trim() === '') {
        throw new ValidationError('query must be a non-empty string', {})
      }
      const max = limit === undefined ? 20 : limit
      if (!Number.isInteger(max) || max <= 0 || max > 200) {
        throw new ValidationError('limit must be an integer between 1 and 200', { limit })
      }
      requireWiki(wikiId)
      const match = ftsQuery(query)
      if (match === '') return []
      const pages = db.prepare(`
        SELECT n.id, n.path, n.slug, n.title, n.revision_id, n.commit_id, n.updated_at,
               snippet(nodes_fts, 2, '[', ']', '…', 16) AS excerpt,
               bm25(nodes_fts, ?, ?, ?) AS rank
        FROM nodes_fts
        JOIN nodes n ON n.rowid = nodes_fts.rowid
        WHERE nodes_fts MATCH ?
          AND n.wiki_id = ? AND n.deleted = 0
          AND (? = '' OR n.path = ? OR n.path LIKE ? || '.%')
        ORDER BY rank
        LIMIT ?
      `).all(PAGE_RANK_WEIGHTS.path, PAGE_RANK_WEIGHTS.title, PAGE_RANK_WEIGHTS.content, match, wikiId, relPath, relPath, relPath, max).map((row) => ({
        kind: 'page',
        id: row.id,
        path: row.path,
        slug: row.slug,
        title: row.title,
        excerpt: row.excerpt,
        revisionId: row.revision_id,
        changeId: row.commit_id,
        updatedAt: row.updated_at,
        rank: row.rank
      }))
      // Table records answer too, under their heading; a hit names its
      // page and key. Both indexes rank by bm25, weighted by where the
      // term lands (PAGE_RANK_WEIGHTS, RECORD_RANK_WEIGHTS), so the lists
      // interleave.
      const found = db.prepare(`
        SELECT n.id, n.path, s.record_key, s.owner, s.title, bm25(records_fts, ?, ?) AS rank
        FROM records_fts
        JOIN record_search s ON s.rowid = records_fts.rowid
        JOIN nodes n ON n.id = s.node_id
        WHERE records_fts MATCH ?
          AND s.wiki_id = ? AND n.deleted = 0
          AND (? = '' OR n.path = ? OR n.path LIKE ? || '.%')
          AND (s.owner = '' OR ? = 1 OR s.owner = ?)
        ORDER BY rank
        LIMIT ?
      `).all(
        RECORD_RANK_WEIGHTS.title, RECORD_RANK_WEIGHTS.body, match, wikiId, relPath, relPath, relPath,
        everyone === true ? 1 : 0, owner ?? '', max
      ).map((row) => ({
        kind: 'record',
        id: row.id,
        path: row.path,
        key: row.record_key,
        ...(row.owner === '' ? {} : { owner: row.owner }),
        title: row.title,
        rank: row.rank
      }))
      const hits = [...pages, ...found].sort((a, b) => a.rank - b.rank).slice(0, max)
      // The record index holds no text, so a record hit's excerpt is cut
      // from the record as it is now.
      const shown = await Promise.all(hits.map(async ({ rank, ...hit }) => {
        if (hit.kind !== 'record') return hit
        const item = records ? await records.get(wikiId, `${scopeOf(hit.id, hit.owner ?? null)}#${hit.key}`) : null
        if (!item) return null
        const { _id, _owner, ...value } = toRecord(item)
        return { ...hit, excerpt: excerptOf(recordText(value), query) }
      }))
      return shown.filter(Boolean)
    },

    /**
     * What links to a page, or to one of its records (`key`): every
     * page whose content and every record that carries a wikilink to
     * it — from its own wiki, relative or by the wiki's name, and from
     * any other wiki of the store by name — its own wiki's first, then
     * by wiki, page path and key. A linking record comes with its current
     * value, so a reader can show it without a second read. Returns
     * `{ links: [{ wiki, path, key, title, record? }] }` — `wiki` the
     * source's wiki slug, `key` null for a page's own content. The store
     * knows no readers: a host shows another wiki's sources only to
     * those who may read that wiki.
     */
    async getLinks ({ wikiId, path, key, limit }) {
      const relPath = path ?? ''
      parseRelativePath(relPath)
      if (key !== undefined && key !== null && (typeof key !== 'string' || key === '')) {
        throw new ValidationError('key must be a non-empty string', {})
      }
      const max = limit === undefined ? LINKS_LIMIT : limit
      if (!Number.isInteger(max) || max <= 0 || max > LINKS_MAX) {
        throw new ValidationError(`limit must be an integer between 1 and ${LINKS_MAX}`, { limit })
      }
      const root = requireWiki(wikiId)
      requireActiveNode(wikiId, relPath)
      const now = Math.floor(Date.now() / 1000)
      const rows = db.prepare(`
        SELECT l.source_node_id, l.source_key, n.wiki_id, w.slug AS wiki, n.path, n.title, n.metadata
        FROM (
          SELECT * FROM links WHERE target_wiki = '' AND wiki_id = ? AND target_path = ? AND target_key = ?
          UNION
          SELECT * FROM links WHERE target_wiki = ? AND target_path = ? AND target_key = ?
        ) l
        JOIN nodes n ON n.id = l.source_node_id AND n.deleted = 0
        JOIN nodes w ON w.wiki_id = n.wiki_id AND w.parent_id IS NULL AND w.deleted = 0
        WHERE l.expires IS NULL OR l.expires > ?
        GROUP BY l.source_node_id, l.source_key
        ORDER BY n.wiki_id != ?, w.slug, n.path, l.source_key
        LIMIT ?
      `).all(wikiId, relPath, key ?? '', root.slug, relPath, key ?? '', now, wikiId, max)
      const links = await Promise.all(rows.map(async (row) => {
        if (row.source_key === '') return { wiki: row.wiki, path: row.path, key: null, title: row.title }
        const item = records ? await records.get(row.wiki_id, `${row.source_node_id}#${row.source_key}`) : null
        if (!item) return null
        const record = toRecord(item)
        return {
          wiki: row.wiki,
          path: row.path,
          key: row.source_key,
          title: declarationsOf(row.metadata).key ? recordTitle(record, row.source_key) : row.title,
          record
        }
      }))
      return { links: links.filter(Boolean) }
    },

    /**
     * Which of a page's or record's links resolve to nothing — the
     * links of what was just written, checked after the write: a wiki the
     * store does not hold (`no-wiki`), a page its wiki does not hold
     * (`no-page`, with the page it most likely meant as `suggestion`), or
     * a record its page does not hold (`no-record`). Record keys past the
     * first few lookups go unchecked and are counted. The store knows no
     * readers: a host reports another wiki's pages only to whoever may
     * read it. Returns `{ problems: [{ wiki, path, key, reason,
     * suggestion }], unchecked }`.
     */
    async checkLinks ({ wikiId, path, links }) {
      requireWiki(wikiId)
      const sourcePath = path ?? ''
      return unresolved(wikiId, (links ?? []).map((link) => ({ link, sourcePath })), LINK_CHECK_RECORDS)
    },

    /**
     * Every link a wiki holds — in its pages' content and its records,
     * under `path` when given — that resolves to nothing, each with the
     * pages and records that carry it (`sources`, `{ path, key }`).
     * Links into the wikis named in `unreadable` read as links to no
     * wiki. Returns `{ problems, unchecked }`, as checkLinks does.
     */
    async brokenLinks ({ wikiId, path, unreadable }) {
      const relPath = path ?? ''
      parseRelativePath(relPath)
      requireWiki(wikiId)
      if (relPath) requireActiveNode(wikiId, relPath)
      const rows = db.prepare(`
        SELECT l.target_wiki, l.target_path, l.target_key, n.path, l.source_key
        FROM links l
        JOIN nodes n ON n.id = l.source_node_id AND n.deleted = 0
        WHERE l.wiki_id = ? AND (? = '' OR n.path = ? OR n.path LIKE ? ESCAPE '\\')
          AND (l.expires IS NULL OR l.expires > ?)
        ORDER BY n.path, l.source_key
      `).all(wikiId, relPath, relPath, likePrefix(relPath), Math.floor(Date.now() / 1000))
      const sources = new Map()
      const targets = []
      for (const row of rows) {
        const link = { wiki: row.target_wiki || null, path: row.target_path, key: row.target_key || null }
        const id = `${link.wiki ?? ''}:${link.path}/${link.key ?? ''}`
        if (!sources.has(id)) {
          sources.set(id, [])
          targets.push({ link, sourcePath: row.path })
        }
        sources.get(id).push({ path: row.path, key: row.source_key || null })
      }
      const { problems, unchecked } = await unresolved(wikiId, targets, WIKI_CHECK_RECORDS, unreadable)
      return {
        problems: problems.map((problem) => ({ ...problem, sources: sources.get(`${problem.wiki ?? ''}:${problem.path}/${problem.key ?? ''}`) })),
        unchecked
      }
    },

    /**
     * The links that now point at nothing because a page and its subtree
     * left `path` — moved or removed: links to it or beneath it, from its
     * own wiki or by the wiki's name from another, whose target no page
     * holds. Up to a hundred, each `{ wiki, path, key, target: { path,
     * key } }` with its source's wiki slug, and how many there are in all.
     * Sources in the wikis named in `unreadable` are neither listed nor
     * counted.
     */
    async linksLeftBroken ({ wikiId, path, unreadable = [] }) {
      const relPath = path ?? ''
      parseRelativePath(relPath)
      const root = requireWiki(wikiId)
      const rows = db.prepare(`
        SELECT l.target_path, l.target_key, w.slug AS wiki, n.path, l.source_key
        FROM (
          SELECT * FROM links WHERE target_wiki = '' AND wiki_id = ?
          UNION ALL
          SELECT * FROM links WHERE target_wiki = ?
        ) l
        JOIN nodes n ON n.id = l.source_node_id AND n.deleted = 0
        JOIN nodes w ON w.wiki_id = n.wiki_id AND w.parent_id IS NULL AND w.deleted = 0
        WHERE (l.target_path = ? OR l.target_path LIKE ? ESCAPE '\\')
          AND (l.expires IS NULL OR l.expires > ?)
        ORDER BY n.wiki_id != ?, w.slug, n.path, l.source_key
      `).all(wikiId, root.slug, relPath, likePrefix(relPath), Math.floor(Date.now() / 1000), wikiId)
      const hidden = new Set(unreadable)
      const broken = rows.filter((row) => !hidden.has(row.wiki) && !getActiveNodeByPath(wikiId, row.target_path))
      return {
        links: broken.slice(0, LEFT_BROKEN_LIMIT).map((row) => ({
          wiki: row.wiki,
          path: row.path,
          key: row.source_key || null,
          target: { path: row.target_path, key: row.target_key || null }
        })),
        total: broken.length
      }
    },

    async getNodeHistory ({ wikiId, path, limit }) {
      const relPath = path ?? ''
      parseRelativePath(relPath)
      const max = limit === undefined ? 50 : limit
      if (!Number.isInteger(max) || max <= 0 || max > 500) {
        throw new ValidationError('limit must be an integer between 1 and 500', { limit })
      }
      requireWiki(wikiId)
      // Prefer the active node at this path; fall back to the most
      // recently deleted identity so tombstoned history stays reachable.
      let node = getActiveNodeByPath(wikiId, relPath)
      if (!node) {
        node = db.prepare(
          'SELECT * FROM nodes WHERE wiki_id = ? AND path = ? AND deleted = 1 ORDER BY commit_id DESC LIMIT 1'
        ).get(wikiId, relPath)
      }
      if (!node) throw new NotFoundError('node not found', { wikiId, path: relPath })
      const rows = db.prepare(`
        ${REVISION_SELECT}
        WHERE r.node_id = ?
        ORDER BY r.commit_id DESC
        LIMIT ?
      `).all(node.id, max)
      return rows.map(rowToRevision)
    },

    /**
     * One revision and the one before it on the same node: the pair a
     * diff reads. The revision carries its node's *current* path, like
     * a log change does, so a reader can authorize and link it. `kind`
     * says what the revision did (created, updated, moved, deleted);
     * `previous` is null for a node's first revision.
     */
    async getRevision ({ wikiId, revisionId }) {
      if (typeof revisionId !== 'string' || revisionId === '') {
        throw new ValidationError('revisionId must be a non-empty string', { revisionId })
      }
      requireWikiEverExisted(wikiId)
      const row = db.prepare(`
        ${REVISION_SELECT}
        WHERE r.wiki_id = ? AND r.id = ?
      `).get(wikiId, revisionId)
      if (!row) throw new NotFoundError('revision not found', { wikiId, revisionId })
      const before = db.prepare(`
        ${REVISION_SELECT}
        WHERE r.node_id = ? AND r.commit_id < ?
        ORDER BY r.commit_id DESC
        LIMIT 1
      `).get(row.node_id, row.commit_id)
      const revision = rowToRevision(row)
      revision.path = db.prepare('SELECT path FROM nodes WHERE id = ?').get(row.node_id).path
      revision.kind = changeKind({
        deleted: row.deleted,
        slug: row.slug,
        parent_id: row.parent_id,
        prev_slug: before ? before.slug : null,
        prev_parent: before ? before.parent_id : null,
        prev_deleted: before ? before.deleted : null
      })
      revision.previous = before ? rowToRevision(before) : null
      return revision
    },

    /**
     * The wiki's change log: commits newest first, each with the pages it
     * touched. A revision is read against the node's previous one, so
     * each change says what it was — created, updated, moved, deleted —
     * and names the node's *current* path (moves and deletes keep their
     * row), like notes do. `path` scopes the log to a subtree: commits
     * are listed when they touched it, with only the touched pages
     * inside it. `before` continues a listing from a commit id.
     */
    /**
     * What changed in a wiki under `path`, newest first: its commits,
     * each with the pages it touched, at most `limit` of them and only
     * those before the change id `before`.
     *
     * With `records`, the writes to table records come with them, as
     * batches — one writer's run of writes to one table — each placed
     * among the commits where it happened: `{ batch, after, createdAt,
     * since, actor, records }`, `after` the commit it follows, `records`
     * the table and how much was written (`writes` to `count` records;
     * `created`, `updated` and `deleted` writes; `key` when one record,
     * `version` when one write). A read carries the batches that fall
     * among its commits, and a last, short read those older than them,
     * so paging by `before` passes every batch once.
     */
    async getChanges ({ wikiId, path, limit, before, records: withRecords }) {
      const relPath = path ?? ''
      parseRelativePath(relPath)
      const max = limit === undefined ? 50 : limit
      if (!Number.isInteger(max) || max <= 0 || max > 500) {
        throw new ValidationError('limit must be an integer between 1 and 500', { limit })
      }
      if (before !== undefined && (!Number.isInteger(before) || before <= 0)) {
        throw new ValidationError('before must be a positive change id', { before })
      }
      requireWikiEverExisted(wikiId)
      const rows = db.prepare(`
        WITH scoped AS (
          SELECT r.id AS revision_id, r.node_id, r.commit_id, r.slug, r.title, r.deleted, r.parent_id,
                 n.path,
                 LAG(r.slug) OVER w AS prev_slug,
                 LAG(r.parent_id) OVER w AS prev_parent,
                 LAG(r.deleted) OVER w AS prev_deleted
          FROM node_revisions r
          JOIN nodes n ON n.id = r.node_id
          WHERE r.wiki_id = ?
          WINDOW w AS (PARTITION BY r.node_id ORDER BY r.commit_id)
        ),
        touched AS (
          SELECT DISTINCT c.id
          FROM commits c
          JOIN scoped s ON s.commit_id = c.id
          WHERE c.wiki_id = ?
            AND (? = '' OR s.path = ? OR s.path LIKE ? || '.%')
            AND (? IS NULL OR c.id < ?)
          ORDER BY c.id DESC
          LIMIT ?
        )
        SELECT c.id, c.actor_type, c.actor_id, c.on_behalf_of, c.actor_org, c.via, c.message, c.created_at,
               s.revision_id, s.node_id, s.path, s.slug, s.title, s.deleted,
               s.prev_slug, s.prev_parent, s.prev_deleted, s.parent_id
        FROM touched t
        JOIN commits c ON c.id = t.id
        JOIN scoped s ON s.commit_id = c.id
        WHERE (? = '' OR s.path = ? OR s.path LIKE ? || '.%')
        ORDER BY c.id DESC, s.path
      `).all(
        wikiId, wikiId, relPath, relPath, relPath, before ?? null, before ?? null, max,
        relPath, relPath, relPath
      )
      const entries = []
      let current = null
      for (const row of rows) {
        if (!current || current.id !== row.id) {
          current = {
            id: row.id,
            createdAt: row.created_at,
            message: row.message,
            actor: commitActor(row),
            pages: []
          }
          entries.push(current)
        }
        current.pages.push({
          revisionId: row.revision_id,
          nodeId: row.node_id,
          path: row.path,
          slug: row.slug,
          title: row.title,
          kind: changeKind(row)
        })
      }
      if (!withRecords) return entries
      // The batches from the oldest commit read on, up to the cursor; a
      // read that came back short has reached the start, and takes the rest.
      const from = entries.length === max ? entries[entries.length - 1].id : null
      const batches = db.prepare(`
        ${BATCH_SELECT}
        WHERE j.wiki_id = ?
          AND (? IS NULL OR j.after_commit >= ?)
          AND (? IS NULL OR j.after_commit < ?)
          AND (? = '' OR n.path = ? OR n.path LIKE ? || '.%')
        GROUP BY j.batch
        ORDER BY j.after_commit DESC, at DESC
        LIMIT ?
      `).all(wikiId, from, from, before ?? null, before ?? null, relPath, relPath, relPath, RECORD_BATCHES_MAX)
        .map(batchEntry)
      const merged = []
      let next = 0
      for (const entry of entries) {
        while (next < batches.length && batches[next].after >= entry.id) merged.push(batches[next++])
        merged.push(entry)
      }
      merged.push(...batches.slice(next))
      return merged
    },

    /**
     * One batch of writes to a table's records, as getChanges lists it,
     * with its writes newest first: each `{ id, key, version, change,
     * at }`, `change` being created, updated or deleted, `version` the
     * version of the record the write made. At most `limit`, and only
     * those before the write id `before`; `next` is the id to continue
     * from when there are more.
     */
    async getRecordChanges ({ wikiId, batch, limit, before }) {
      if (!Number.isInteger(batch) || batch <= 0) {
        throw new ValidationError('batch must be a positive integer', { batch })
      }
      const max = limit === undefined ? RECORD_CHANGES_LIMIT : limit
      if (!Number.isInteger(max) || max <= 0 || max > RECORD_CHANGES_MAX) {
        throw new ValidationError(`limit must be an integer between 1 and ${RECORD_CHANGES_MAX}`, { limit })
      }
      if (before !== undefined && (!Number.isInteger(before) || before <= 0)) {
        throw new ValidationError('before must be a positive write id', { before })
      }
      requireWikiEverExisted(wikiId)
      const row = db.prepare(`${BATCH_SELECT} WHERE j.wiki_id = ? AND j.batch = ? GROUP BY j.batch`).get(wikiId, batch)
      if (!row) throw new NotFoundError('record changes not found', { wikiId, batch })
      const rows = db.prepare(`
        SELECT id, key, version, change, at FROM record_changes
        WHERE wiki_id = ? AND batch = ? AND (? IS NULL OR id < ?)
        ORDER BY id DESC LIMIT ?
      `).all(wikiId, batch, before ?? null, before ?? null, max + 1)
      const writes = rows.slice(0, max)
      return {
        ...batchEntry(row),
        writes,
        ...(rows.length > max ? { next: writes[writes.length - 1].id } : {})
      }
    },

    async moveNode ({ wikiId, fromPath, toPath, ifRevision, actor, message }) {
      const from = fromPath ?? ''
      const to = toPath ?? ''
      parseRelativePath(from)
      parseRelativePath(to)
      assertActor(actor)
      if (from === '') throw new InvalidMoveError('cannot move the wiki root', {})
      if (to === '') throw new InvalidMoveError('cannot move onto the wiki root', {})
      if (isSameOrDescendant(to, from)) {
        throw new InvalidMoveError('cannot move a node beneath itself', { fromPath: from, toPath: to })
      }
      return moveNodeTx.immediate({ wikiId, fromPath: from, toPath: to, ifRevision, actor, message })
    },

    async deleteNode ({ wikiId, path, recursive, ifRevision, ifChange, actor, message }) {
      const relPath = path ?? ''
      parseRelativePath(relPath)
      assertActor(actor)
      if (relPath === '') {
        throw new ValidationError('deleting a wiki root is not supported', {})
      }
      if (ifChange !== undefined && ifChange !== null &&
          (!Number.isInteger(ifChange) || ifChange <= 0)) {
        throw new ValidationError('ifChange must be a positive integer', { ifChange })
      }
      return deleteNodeTx.immediate({
        wikiId, path: relPath, recursive: !!recursive, ifRevision, ifChange, actor, message
      })
    },

    /**
     * Attach a note to the page at `path`. Notes are append-only
     * annotations outside the commit model: they create no revision and
     * never conflict with content edits.
     */
    async addNote ({ wikiId, path, body, actor }) {
      const relPath = path ?? ''
      parseRelativePath(relPath)
      assertActor(actor)
      if (typeof body !== 'string' || body.trim() === '') {
        throw new ValidationError('note body must be a non-empty string', {})
      }
      if (body.length > 10000) {
        throw new ValidationError('note body must be 10000 characters or fewer', {})
      }
      requireWiki(wikiId)
      const node = requireActiveNode(wikiId, relPath)
      const id = randomUUID()
      const timestamp = now()
      db.prepare(`
        INSERT INTO node_notes
          (id, wiki_id, node_id, author_type, author_id, author_on_behalf_of, author_org, body, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, wikiId, node.id, actor.type, actor.id, actor.onBehalfOf ?? null, actor.org ?? null, body, timestamp)
      moved(wikiId)
      return rowToNote(db.prepare('SELECT * FROM node_notes WHERE id = ?').get(id))
    },

    /**
     * Notes for the page at `path`, oldest first (they read as a thread).
     * Resolved notes are excluded unless asked for. With `subtree`, notes
     * for the page and every active descendant — the triage queue —
     * ordered by page path then age. Notes resolve their page's *current*
     * path at read time, so the queue stays true across moves; notes on
     * tombstoned pages drop out with their pages.
     */
    async listNotes ({ wikiId, path, includeResolved, subtree }) {
      const relPath = path ?? ''
      parseRelativePath(relPath)
      requireWiki(wikiId)
      const node = requireActiveNode(wikiId, relPath)

      if (!subtree) {
        const rows = includeResolved
          ? db.prepare('SELECT * FROM node_notes WHERE node_id = ? ORDER BY created_at, rowid').all(node.id)
          : db.prepare(
            'SELECT * FROM node_notes WHERE node_id = ? AND resolved_at IS NULL ORDER BY created_at, rowid'
          ).all(node.id)
        return rows.map((row) => ({ ...rowToNote(row), path: node.path }))
      }

      const rows = db.prepare(`
        SELECT nn.*, n.path AS node_path
        FROM node_notes nn
        JOIN nodes n ON n.id = nn.node_id
        WHERE nn.wiki_id = ? AND n.deleted = 0
          AND (? = '' OR n.path = ? OR n.path LIKE ? || '.%')
          ${includeResolved ? '' : 'AND nn.resolved_at IS NULL'}
        ORDER BY n.path, nn.created_at, nn.rowid
      `).all(wikiId, relPath, relPath, relPath)
      return rows.map((row) => ({ ...rowToNote(row), path: row.node_path }))
    },

    /**
     * Mark a note resolved. Idempotent: resolving a resolved note returns
     * it unchanged, so retries are safe.
     */
    async resolveNote ({ wikiId, path, noteId, actor }) {
      const relPath = path ?? ''
      parseRelativePath(relPath)
      assertActor(actor)
      if (typeof noteId !== 'string' || noteId === '') {
        throw new ValidationError('noteId must be a non-empty string', {})
      }
      requireWiki(wikiId)
      const node = requireActiveNode(wikiId, relPath)
      const note = db.prepare('SELECT * FROM node_notes WHERE id = ? AND node_id = ?').get(noteId, node.id)
      if (!note) throw new NotFoundError('note not found', { wikiId, path: relPath, noteId })
      if (note.resolved_at) return rowToNote(note)
      db.prepare(
        'UPDATE node_notes SET resolved_at = ?, resolved_by_type = ?, resolved_by_id = ? WHERE id = ?'
      ).run(now(), actor.type, actor.id, noteId)
      moved(wikiId)
      return rowToNote(db.prepare('SELECT * FROM node_notes WHERE id = ?').get(noteId))
    },

    /**
     * Write one record to the page at `path`. On a keyed page
     * (`metadata.key` names a field) the record upserts by its key
     * value; `ifVersion` makes the write conditional on the record's
     * current `_v` — the compare-and-swap primitive — and `ifAbsent`
     * on there being no record under the key: the write that adds a
     * row and never replaces one, refused (RevisionConflictError) when
     * the key is taken, however close the other write. On an unkeyed page
     * the record appends, stamped `_written` with when the wiki got it;
     * `ts` (ISO-8601) backfills `_ts`, when it happened, and the
     * page's `metadata.retain` (`{ days }`) sets its expiry. A declared
     * `metadata.schema` (JSON Schema) is enforced before the write.
     * No commit, no revision: a keyed record keeps each version it
     * makes on its own (see getRecordHistory), and a logged record is
     * its own history.
     *
     * On a personal table (`metadata.personal`) the record is `owner`'s:
     * it lands among that person's rows and touches no one else's. A
     * first write under a key counts against the rows one person may
     * hold (`personal.rows`); past it the write is refused
     * (RecordLimitError). Personal writes are not journaled as changes
     * and not tallied as the wiki's activity. On a shared table `owner`
     * is ignored.
     */
    async putRecord ({ wikiId, path, value, ts, ifVersion, ifAbsent, actor, owner }) {
      requireRecords()
      const relPath = path ?? ''
      parseRelativePath(relPath)
      assertActor(actor)
      assertRecordValue(value)
      requireWiki(wikiId)
      const node = requireActiveNode(wikiId, relPath)
      const { key, schema, retainDays, retainVersions, personalRows } = declarationsOf(node.metadata)
      const who = ownerFor(node, owner, relPath)
      const scope = scopeOf(node.id, who)
      // A first record makes the page a log.
      if (!holdsRecords(node)) assertTakesRecords(wikiId, node, 'holds no records')

      if (schema) {
        let validate
        try {
          validate = records.compileSchema(schema)
        } catch (error) {
          if (!error.invalidSchema) throw error
          throw new ValidationError(`the page's schema does not compile: ${error.message}`, { path: relPath })
        }
        const problem = validate(value)
        if (problem !== null) {
          throw new ValidationError(`record does not match the page's schema: ${problem}`, { path: relPath })
        }
      }

      const timestamp = now()
      const stamp = actorStamp(actor)

      if (key) {
        if (ts !== undefined) {
          throw new ValidationError('ts applies only to logs', { path: relPath })
        }
        const raw = value[key]
        const usable = (typeof raw === 'string' && raw !== '') ||
          (typeof raw === 'number' && Number.isFinite(raw))
        if (!usable) {
          throw new ValidationError(`record is missing its key field: ${key}`, { path: relPath, key })
        }
        const id = String(raw)
        const sk = `${scope}#${id}`
        // Every keyed write keeps the version it makes: the record and
        // an immutable copy at its version number, written together.
        const written = (version) => ({ pk: wikiId, sk, ...value, _actor: stamp, _ts: timestamp, _v: version })
        const kept = (version, change) => newVersion({
          ...written(version), sk: versionSk(scope, id, version), _change: change
        })
        // What a write leaves in the projections. A personal row moves
        // its owner's summary and the table's count, names no writer on
        // the table, and stays out of the journal and the tally.
        const settled = ({ delta, version, change }) => {
          if (who === null) {
            bumpRecordSummary({ wikiId, nodeId: node.id, delta, ts: timestamp, actor: stamp })
            journalRecordChange({ wikiId, nodeId: node.id, key: id, version, change, stamp, at: timestamp })
          } else {
            bumpRecordSummary({ wikiId, nodeId: node.id, delta, ts: timestamp, actor: null, write: false })
            bumpOwnerSummary({ wikiId, nodeId: node.id, owner: who, delta, ts: timestamp })
          }
          indexRecord({ wikiId, nodeId: node.id, key: id, value, table: true, owner: who })
        }

        if (ifAbsent !== undefined && typeof ifAbsent !== 'boolean') {
          throw new ValidationError('ifAbsent must be a boolean', { ifAbsent })
        }
        if (ifAbsent === true && ifVersion !== undefined) {
          throw new ValidationError('ifAbsent adds a row and ifVersion replaces one: send one of them', { path: relPath })
        }
        const taken = () => new RevisionConflictError(KEY_TAKEN, { path: relPath, key: id })

        if (ifVersion !== undefined) {
          if (!Number.isInteger(ifVersion) || ifVersion <= 0) {
            throw new ValidationError('ifVersion must be a positive integer', { ifVersion })
          }
          const item = written(ifVersion + 1)
          try {
            await records.transact([
              { put: { item, ...unchangedSince({ _v: ifVersion }) } },
              kept(ifVersion + 1, 'updated'),
              ...await trimmed(wikiId, scope, id, ifVersion + 1, retainVersions)
            ])
          } catch (error) {
            if (!error.conditionFailed) throw error
            throw new RevisionConflictError('record has changed since it was read', {
              path: relPath, key: id, ifVersion
            })
          }
          settled({ delta: 0, version: ifVersion + 1, change: 'updated' })
          return toRecord(item)
        }

        // Unconditional upsert still moves _v atomically: read the
        // current version, write version+1 guarded on what was read,
        // and retry the rare race. A record written again after its
        // deletion continues from its last kept version.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const current = await records.get(wikiId, sk)
          if (ifAbsent === true && current) throw taken()
          if (who !== null && !current && (ownerSummary(node.id, who)?.count ?? 0) >= personalRows) {
            throw new RecordLimitError(
              `${pageName(relPath)} holds ${personalRows} rows for one person at most; delete one to add another`,
              { path: relPath, key: id, limit: personalRows }
            )
          }
          const version = await versionNow(wikiId, scope, id, current)
          const item = written(version + 1)
          try {
            await records.transact([
              { put: { item, ...unchangedSince(current) } },
              kept(version + 1, current ? 'updated' : 'created'),
              ...await trimmed(wikiId, scope, id, version + 1, retainVersions)
            ])
            settled({ delta: current ? 0 : 1, version: version + 1, change: current ? 'updated' : 'created' })
            return toRecord(item)
          } catch (error) {
            if (!error.conditionFailed) throw error
            // Another write took the key between the read and this one.
            if (ifAbsent === true) throw taken()
          }
        }
        throw new RevisionConflictError('record is under write contention; retry', { path: relPath, key: id })
      }

      // A log: pure append.
      if (ifVersion !== undefined) {
        throw new ValidationError('ifVersion applies only to tables', { path: relPath })
      }
      if (ifAbsent !== undefined) {
        throw new ValidationError('ifAbsent applies only to tables', { path: relPath })
      }
      const tsIso = normalizeIsoOption(ts, 'ts') ?? timestamp
      const sk = `${node.id}#${tsIso}#${randomUUID()}`
      const item = {
        pk: wikiId,
        sk,
        ...value,
        _actor: stamp,
        _ts: tsIso,
        _written: timestamp,
        _v: 1,
        ...(retainDays !== null
          ? { _expires: Math.floor(Date.parse(tsIso) / 1000) + Math.round(retainDays * 86400) }
          : {})
      }
      await records.put({ item, condition: 'attribute_not_exists(pk)' })
      bumpRecordSummary({ wikiId, nodeId: node.id, delta: 1, ts: tsIso, actor: stamp })
      const record = toRecord(item)
      indexRecord({ wikiId, nodeId: node.id, key: record._id, value, table: false, expires: item._expires ?? null })
      return record
    },

    /**
     * Records of the page at `path`. With `key`, exactly that record
     * (combines with nothing else). Otherwise a page of records in
     * sort order — time on unkeyed pages, key on keyed ones — or in
     * reverse with `reverse` (newest first on a log), bounded on a log
     * by `since`/`until` (ISO-8601; a keyed page refuses them, being
     * in key order), capped by `limit`, and continued
     * with `cursor` when a previous page reported one. `latest`
     * returns only the newest record. Returns `{ record }` for a key
     * read, `{ records, cursor? }` otherwise.
     *
     * With `at` (ISO-8601), the records the page held at that moment
     * instead. A keyed page answers whole, from its kept versions, and
     * names in `unknown` the keys whose state then was not kept (their
     * history starts later). A log answers in pages like any read —
     * `limit`, `cursor`, `reverse` — with the records written by then;
     * a deleted or expired log record is gone from every moment, and
     * one from before write stamps counts as written when observed.
     *
     * A personal table answers with `owner`'s rows and nobody else's,
     * each stamped `_owner`. With `everyone` in place of an owner it
     * answers with every person's rows, in order of person then key,
     * paged by `limit`, `cursor` and `reverse` alone: one row by key, a
     * moment (`at`) and `latest` read one person's rows. Who may ask for
     * everyone is the host's to decide. A shared table ignores both.
     */
    async getRecords ({ wikiId, path, key, latest, since, until, limit, cursor, reverse, at, owner, everyone }) {
      requireRecords()
      const relPath = path ?? ''
      parseRelativePath(relPath)
      requireWiki(wikiId)
      const node = requireActiveNode(wikiId, relPath)
      const personal = declarationsOf(node.metadata).personal
      const all = personal && everyone === true
      if (all) {
        if (owner !== undefined && owner !== null) {
          throw new ValidationError('everyone reads every person\'s rows: it takes no owner', { path: relPath })
        }
        if ((key !== undefined && key !== null) || latest || (at !== undefined && at !== null) ||
            since !== undefined || until !== undefined) {
          throw new ValidationError('everyone\'s rows are read in pages: one row by key, a moment (at) and latest read one person\'s rows, so name the person', { path: relPath })
        }
      }
      const who = all ? null : ownerFor(node, owner, relPath)
      const scope = scopeOf(node.id, who)

      if (at !== undefined && at !== null) {
        const atIso = normalizeIsoOption(at, 'at')
        if (key !== undefined || latest || since !== undefined || until !== undefined) {
          throw new ValidationError('at cannot be combined with key, latest, since, or until', {})
        }
        if (declarationsOf(node.metadata).key) {
          if (limit !== undefined || cursor !== undefined || reverse === true) {
            throw new ValidationError('at reads a keyed page whole: no limit, cursor, or reverse', {})
          }
          return { at: atIso, ...await keyedRecordsAt(wikiId, scope, atIso) }
        }
        return { at: atIso, ...await loggedRecordsAt(wikiId, node.id, atIso, { limit, cursor, reverse }) }
      }

      if (key !== undefined && key !== null) {
        if (typeof key !== 'string' || key === '') {
          throw new ValidationError('key must be a non-empty string', {})
        }
        if (latest || reverse || since !== undefined || until !== undefined ||
            limit !== undefined || cursor !== undefined) {
          throw new ValidationError('key combines with no other read option', {})
        }
        const item = await records.get(wikiId, `${scope}#${key}`)
        if (!item) throw new NotFoundError('record not found', { path: relPath, key })
        return { record: toRecord(item) }
      }

      if (latest) {
        if (reverse || since !== undefined || until !== undefined || limit !== undefined || cursor !== undefined) {
          throw new ValidationError('latest cannot be combined with reverse, since, until, limit, or cursor', {})
        }
        const { items } = await records.query({
          pk: wikiId,
          from: `${scope}#`,
          to: `${scope}#\uffff`,
          limit: 1,
          descending: true
        })
        return { records: items.map(toRecord) }
      }

      if (reverse !== undefined && typeof reverse !== 'boolean') {
        throw new ValidationError('reverse must be a boolean', { reverse })
      }
      // A table is in key order, so a time has no place in its range:
      // taken as one it would bound the keys, and quietly answer with
      // whichever rows sort after it.
      if ((since != null || until != null) && declarationsOf(node.metadata).key) {
        throw new ValidationError(SINCE_ON_A_TABLE, { path: relPath })
      }
      const sinceIso = normalizeIsoOption(since, 'since')
      const untilIso = normalizeIsoOption(until, 'until')
      const max = limit === undefined ? RECORDS_LIMIT : limit
      if (!Number.isInteger(max) || max <= 0 || max > RECORDS_MAX) {
        throw new ValidationError(`limit must be an integer between 1 and ${RECORDS_MAX}`, { limit })
      }
      // One item past the limit says whether a page follows. The
      // store's own continuation key is no evidence: DynamoDB returns
      // one whenever the limit is met, the last item included.
      // Everyone's rows on a personal table are the range of every
      // person's scope; any other read is the range of one scope.
      const { items } = await records.query({
        ...continued({
          pk: wikiId,
          from: all ? `${node.id}${OWNER_MARK}` : `${scope}#${sinceIso ?? ''}`,
          to: all
            ? `${node.id}${OWNER_MARK}\uffff`
            : (untilIso === undefined ? `${scope}#\uffff` : `${scope}#${untilIso}#\uffff`)
        }, cursor),
        limit: max + 1,
        descending: reverse === true
      })
      const page = items.slice(0, max)
      const last = page[page.length - 1]
      const more = items.length > max
      // A read that saw the whole set is the truth about it: it heals
      // the summary after retention expired records the kit never saw.
      // One person's rows heal that person's summary; everyone's, the
      // table's count alone.
      const whole = !more && sinceIso === undefined && untilIso === undefined && cursor === undefined
      if (whole && who !== null) syncOwnerSummary({ wikiId, nodeId: node.id, owner: who, items: page })
      else if (whole && all) db.prepare('UPDATE node_records SET count = ?, updated_at = ? WHERE node_id = ?').run(page.length, now(), node.id)
      else if (whole) syncRecordSummary({ wikiId, nodeId: node.id, items: page })
      return {
        records: page.map(toRecord),
        cursor: more ? encodeCursor({ pk: last.pk, sk: last.sk }) : undefined
      }
    },

    /**
     * Delete one record by its address within the page: the key value
     * on a keyed page, the `_id` stamp on an unkeyed one. Returns the
     * deleted record. A keyed record's history outlives it: the
     * deletion is kept as its last version, and a record written again
     * under the same key continues from there. On a personal table the
     * record deleted is `owner`'s.
     */
    async deleteRecord ({ wikiId, path, key, actor, owner }) {
      requireRecords()
      const relPath = path ?? ''
      parseRelativePath(relPath)
      assertActor(actor)
      if (typeof key !== 'string' || key === '') {
        throw new ValidationError('key must be a non-empty string', {})
      }
      requireWiki(wikiId)
      const node = requireActiveNode(wikiId, relPath)
      const who = ownerFor(node, owner, relPath)
      const scope = scopeOf(node.id, who)
      const sk = `${scope}#${key}`
      const stamp = actorStamp(actor)

      const { key: tableKey, retainVersions } = declarationsOf(node.metadata)
      if (!tableKey) {
        const old = await records.delete(wikiId, sk)
        if (!old) throw new NotFoundError('record not found', { path: relPath, key })
        bumpRecordSummary({ wikiId, nodeId: node.id, delta: -1, actor: stamp })
        unindexRecord(node.id, key)
        return { record: toRecord(old) }
      }

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const current = await records.get(wikiId, sk)
        if (!current) throw new NotFoundError('record not found', { path: relPath, key })
        const version = await versionNow(wikiId, scope, key, current) + 1
        const timestamp = now()
        try {
          await records.transact([
            { delete: { pk: wikiId, sk, ...unchangedSince(current) } },
            newVersion({
              pk: wikiId,
              sk: versionSk(scope, key, version),
              _actor: stamp,
              _ts: timestamp,
              _v: version,
              _change: 'deleted'
            }),
            ...await trimmed(wikiId, scope, key, version, retainVersions)
          ])
          if (who === null) {
            bumpRecordSummary({ wikiId, nodeId: node.id, delta: -1, actor: stamp })
            journalRecordChange({ wikiId, nodeId: node.id, key, version, change: 'deleted', stamp, at: timestamp })
          } else {
            bumpRecordSummary({ wikiId, nodeId: node.id, delta: -1, actor: null, write: false })
            bumpOwnerSummary({ wikiId, nodeId: node.id, owner: who, delta: -1 })
          }
          unindexRecord(node.id, key, who)
          return { record: toRecord(current) }
        } catch (error) {
          if (!error.conditionFailed) throw error
        }
      }
      throw new RevisionConflictError('record is under write contention; retry', { path: relPath, key })
    },

    /**
     * A keyed record's versions, newest first: each as the record that
     * version left (no fields on a deletion), with its stamps and
     * `_change`. The history outlives the record — a deleted record
     * still has one. Capped by `limit`, continued with `cursor`.
     * Returns `{ versions, cursor? }`. On a personal table the record
     * is `owner`'s.
     */
    async getRecordHistory ({ wikiId, path, key, limit, cursor, owner }) {
      requireRecords()
      const relPath = path ?? ''
      parseRelativePath(relPath)
      if (typeof key !== 'string' || key === '') {
        throw new ValidationError('key must be a non-empty string', {})
      }
      const max = limit === undefined ? RECORD_HISTORY_LIMIT : limit
      if (!Number.isInteger(max) || max <= 0 || max > RECORD_HISTORY_MAX) {
        throw new ValidationError(`limit must be an integer between 1 and ${RECORD_HISTORY_MAX}`, { limit })
      }
      requireWiki(wikiId)
      const node = requireActiveNode(wikiId, relPath)
      const scope = scopeOf(node.id, ownerFor(node, owner, relPath))
      const prefix = versionsOf(scope, key)
      const { items } = await records.query({
        ...continued({ pk: wikiId, from: prefix, to: `${prefix}\uffff` }, cursor),
        limit: max + 1,
        descending: true
      })
      if (items.length === 0 && cursor === undefined) {
        throw new NotFoundError('record has no history', { path: relPath, key })
      }
      const page = items.slice(0, max)
      const last = page[page.length - 1]
      return {
        versions: page.map(toVersion),
        cursor: items.length > max ? encodeCursor({ pk: last.pk, sk: last.sk }) : undefined
      }
    },

    /**
     * One version of a keyed record and the one before it: the pair a
     * diff reads. `previous` is null for the record's first kept
     * version. Returns `{ version, previous }`. On a personal table
     * the record is `owner`'s.
     */
    async getRecordVersion ({ wikiId, path, key, version, owner }) {
      requireRecords()
      const relPath = path ?? ''
      parseRelativePath(relPath)
      if (typeof key !== 'string' || key === '') {
        throw new ValidationError('key must be a non-empty string', {})
      }
      if (!Number.isInteger(version) || version <= 0) {
        throw new ValidationError('version must be a positive integer', { version })
      }
      requireWiki(wikiId)
      const node = requireActiveNode(wikiId, relPath)
      const scope = scopeOf(node.id, ownerFor(node, owner, relPath))
      const item = await records.get(wikiId, versionSk(scope, key, version))
      if (!item) throw new NotFoundError('record version not found', { path: relPath, key, version })
      // The one before is the newest below it, not version − 1: a
      // history may start part way (versions kept from an upgrade on).
      const { items } = await records.query({
        pk: wikiId,
        from: versionsOf(scope, key),
        to: versionSk(scope, key, version - 1),
        limit: 1,
        descending: true
      })
      return { version: toVersion(item), previous: toVersion(items[0] ?? null) }
    },

    /**
     * Where a wiki stands: an opaque string that changes whenever the
     * wiki does (a page changed, a record of any kind written or removed,
     * a note added or resolved) and stays the same while it does not. Two
     * equal positions mean nothing changed between them; an unequal pair
     * says only that something did, never what.
     */
    async getPosition ({ wikiId }) {
      requireWiki(wikiId)
      return positionOf(wikiId)
    },

    /**
     * What the page at `path` declares of its records, as the kit reads
     * it: `key` (null when it is no table) and `personal`.
     */
    async getDeclarations ({ wikiId, path }) {
      const relPath = path ?? ''
      parseRelativePath(relPath)
      requireWiki(wikiId)
      const { key, personal } = declarationsOf(requireActiveNode(wikiId, relPath).metadata)
      return { key, personal }
    },

    /**
     * The people a personal table holds rows for, by id, each with how
     * many rows and the latest stamp among them; `total` counts them
     * all. Capped by `limit`, continued past `after` (an owner id).
     * Returns `{ owners: [{ owner, count, latestTs }], total }`. A
     * shared table has none. Who may ask is the host's to decide.
     */
    async getRecordOwners ({ wikiId, path, limit, after }) {
      const relPath = path ?? ''
      parseRelativePath(relPath)
      const max = limit === undefined ? RECORD_OWNERS_LIMIT : limit
      if (!Number.isInteger(max) || max <= 0 || max > RECORD_OWNERS_MAX) {
        throw new ValidationError(`limit must be an integer between 1 and ${RECORD_OWNERS_MAX}`, { limit })
      }
      if (after !== undefined && after !== null) assertOwner(after)
      requireWiki(wikiId)
      const node = requireActiveNode(wikiId, relPath)
      if (!declarationsOf(node.metadata).personal) return { owners: [], total: 0 }
      const owners = db.prepare(`
        SELECT owner, count, latest_ts FROM node_owner_records
        WHERE node_id = ? AND count > 0 AND owner > ? ORDER BY owner LIMIT ?
      `).all(node.id, after ?? '', max)
      const { total } = db.prepare('SELECT COUNT(*) AS total FROM node_owner_records WHERE node_id = ? AND count > 0').get(node.id)
      return { owners: owners.map((row) => ({ owner: row.owner, count: row.count, latestTs: row.latest_ts })), total }
    },

    /**
     * Remove every row `owner` holds on the personal table at `path`,
     * and every version kept of them: nothing of that person's is left
     * in the table, where deleting a row leaves its history. Their
     * place in search and the counts goes with them. Not undone.
     * Returns `{ owner, rows, versions }` — how many of each went.
     * Whose rows a caller may clear is the host's to decide.
     */
    async clearOwnerRecords ({ wikiId, path, owner, actor }) {
      requireRecords()
      const relPath = path ?? ''
      parseRelativePath(relPath)
      assertActor(actor)
      assertOwner(owner)
      requireWiki(wikiId)
      const node = requireActiveNode(wikiId, relPath)
      if (!declarationsOf(node.metadata).personal) {
        throw new ValidationError('only a personal table is cleared of one person\'s rows', { path: relPath })
      }
      const scope = scopeOf(node.id, owner)
      const rows = await sweep(wikiId, `${scope}#`)
      const versions = await sweep(wikiId, `${VERSION_PREFIX}${scope}#`)
      db.transaction(() => {
        const indexed = db.prepare('SELECT rowid FROM record_search WHERE node_id = ? AND owner = ?').all(node.id, owner)
        for (const row of indexed) db.prepare('DELETE FROM records_fts WHERE rowid = ?').run(row.rowid)
        db.prepare('DELETE FROM record_search WHERE node_id = ? AND owner = ?').run(node.id, owner)
        db.prepare('DELETE FROM node_owner_records WHERE node_id = ? AND owner = ?').run(node.id, owner)
        if (rows > 0) bumpRecordSummary({ wikiId, nodeId: node.id, delta: -rows, actor: null, write: false })
      })()
      return { owner, rows, versions }
    },

    /**
     * Merge fields into the metadata of the page at `path` — an
     * authored change (commit + revision) that touches only the named
     * fields. A `null` value removes its field; `replace` swaps the
     * whole object instead of merging.
     */
    async mergeMetadata ({ wikiId, path, metadata, replace, ifRevision, actor, message }) {
      const relPath = path ?? ''
      parseRelativePath(relPath)
      assertActor(actor)
      if (metadata === undefined) {
        throw new ValidationError('metadata is required', {})
      }
      assertMetadata(metadata)
      return mergeMetadataTx.immediate({
        wikiId, path: relPath, patch: metadata, replace: !!replace, ifRevision, actor, message
      })
    },

    async getChange ({ wikiId, changeId }) {
      if (!Number.isInteger(changeId) || changeId <= 0) {
        throw new ValidationError('changeId must be a positive integer', { changeId })
      }
      const row = db.prepare('SELECT * FROM commits WHERE wiki_id = ? AND id = ?').get(wikiId, changeId)
      if (!row) throw new NotFoundError('commit not found', { wikiId, changeId })
      const change = rowToChange(row)
      change.revisions = db.prepare(`
        SELECT id AS revision_id, node_id, slug, deleted FROM node_revisions
        WHERE commit_id = ? ORDER BY rowid
      `).all(changeId).map((revision) => ({
        revisionId: revision.revision_id,
        nodeId: revision.node_id,
        slug: revision.slug,
        deleted: revision.deleted === 1
      }))
      return change
    },

    async getSnapshot ({ wikiId, changeId, at }) {
      requireWikiEverExisted(wikiId)
      const resolved = resolveCommitRef(wikiId, { changeId, at })
      const nodes = [...buildSnapshotNodes(wikiId, resolved).values()]
      nodes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      return { changeId: resolved, nodes }
    }
  }

  function requireWikiEverExisted (wikiId) {
    const row = db.prepare('SELECT id FROM nodes WHERE id = ? AND parent_id IS NULL').get(wikiId)
    if (!row) throw new NotFoundError('wiki not found', { wikiId })
  }
}

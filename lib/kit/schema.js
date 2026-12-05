/**
 * Explicit SQL migrations. wiki-kit owns the schema; the caller owns
 * the connection.
 */

export const migrations = [
  {
    id: '001-core',
    sql: `
      CREATE TABLE commits (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        wiki_id       TEXT NOT NULL,

        actor_type    TEXT NOT NULL,
        actor_id      TEXT NOT NULL,
        on_behalf_of  TEXT,

        message       TEXT,
        created_at    TEXT NOT NULL
      );

      CREATE INDEX commits_by_wiki ON commits(wiki_id, id);
      CREATE INDEX commits_by_wiki_time ON commits(wiki_id, created_at);

      CREATE TABLE nodes (
        id            TEXT PRIMARY KEY,
        wiki_id       TEXT NOT NULL,
        parent_id     TEXT,

        slug          TEXT NOT NULL,
        path          TEXT NOT NULL,

        title         TEXT,
        content       TEXT NOT NULL DEFAULT '',
        metadata      TEXT NOT NULL DEFAULT '{}',

        deleted       INTEGER NOT NULL DEFAULT 0,

        revision_id   TEXT NOT NULL,
        commit_id     INTEGER NOT NULL,

        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );

      -- Active root slugs are globally unique; the root is the wiki.
      CREATE UNIQUE INDEX nodes_active_root_slug
        ON nodes(slug) WHERE parent_id IS NULL AND deleted = 0;

      -- Only one active root per wiki.
      CREATE UNIQUE INDEX nodes_active_root
        ON nodes(wiki_id) WHERE parent_id IS NULL AND deleted = 0;

      -- Active paths are unique within a wiki; tombstones free the path.
      CREATE UNIQUE INDEX nodes_active_wiki_path
        ON nodes(wiki_id, path) WHERE deleted = 0;

      -- Active sibling slugs are unique.
      CREATE UNIQUE INDEX nodes_active_sibling_slug
        ON nodes(wiki_id, parent_id, slug) WHERE deleted = 0 AND parent_id IS NOT NULL;

      CREATE INDEX nodes_by_parent ON nodes(wiki_id, parent_id);
      CREATE INDEX nodes_by_wiki_path ON nodes(wiki_id, path);

      CREATE TABLE node_revisions (
        id          TEXT PRIMARY KEY,

        wiki_id     TEXT NOT NULL,
        node_id     TEXT NOT NULL,
        commit_id   INTEGER NOT NULL,

        parent_id   TEXT,
        slug        TEXT NOT NULL,

        title       TEXT,
        content     TEXT NOT NULL,
        metadata    TEXT NOT NULL,

        deleted     INTEGER NOT NULL DEFAULT 0,

        created_at  TEXT NOT NULL,

        UNIQUE(node_id, commit_id)
      );

      CREATE INDEX node_revisions_by_wiki_commit ON node_revisions(wiki_id, commit_id);
      CREATE INDEX node_revisions_by_node ON node_revisions(node_id, commit_id);

      -- Derived full-text projection over current active state.
      -- rowid mirrors nodes.rowid.
      CREATE VIRTUAL TABLE nodes_fts USING fts5(path, title, content);
    `
  },
  {
    id: '002-notes',
    sql: `
      -- Notes are annotations on the record, not the record: attached to
      -- node identity (they survive moves), append-only, and deliberately
      -- outside the commit/revision model so feedback never contends with
      -- the content it is about.
      CREATE TABLE node_notes (
        id                    TEXT PRIMARY KEY,
        wiki_id               TEXT NOT NULL,
        node_id               TEXT NOT NULL,

        author_type           TEXT NOT NULL,
        author_id             TEXT NOT NULL,
        author_on_behalf_of   TEXT,

        body                  TEXT NOT NULL,
        created_at            TEXT NOT NULL,

        resolved_at           TEXT,
        resolved_by_type      TEXT,
        resolved_by_id        TEXT
      );

      CREATE INDEX node_notes_by_node ON node_notes(node_id, created_at);
    `
  },
  {
    id: '003-data',
    sql: `
      -- The data channel: observations attached to a page's identity.
      -- Observed facts, not authored content — append-only, timestamped,
      -- outside the commit/revision model, and trimmed by the page's
      -- retention policy rather than kept forever.
      CREATE TABLE node_data (
        id                  TEXT PRIMARY KEY,
        wiki_id             TEXT NOT NULL,
        node_id             TEXT NOT NULL,

        ts                  TEXT NOT NULL,
        actor_type          TEXT NOT NULL,
        actor_id            TEXT NOT NULL,
        actor_on_behalf_of  TEXT,

        payload             TEXT NOT NULL,
        created_at          TEXT NOT NULL
      );

      CREATE INDEX node_data_by_node_ts ON node_data(node_id, ts);
    `
  },
  {
    id: '004-record-summary',
    sql: `
      -- What each page's record set amounts to: how many records, and
      -- the latest stamp among them. A projection over the record
      -- store, kept by the kit on every put and delete and re-synced
      -- from any full read, so the tree can say which pages carry
      -- records without asking the store. Retention expiry happens in
      -- the store alone, so a page under retention can overcount until
      -- its next full read.
      CREATE TABLE node_records (
        node_id     TEXT PRIMARY KEY,
        wiki_id     TEXT NOT NULL,
        count       INTEGER NOT NULL DEFAULT 0,
        latest_ts   TEXT,
        updated_at  TEXT NOT NULL
      );

      CREATE INDEX node_records_by_wiki ON node_records(wiki_id);
    `
  },
  {
    id: '005-record-summary-actor',
    sql: `
      -- Who last wrote to the page's record set (a JSON actor stamp),
      -- so a wiki's recent activity can say whose it was.
      ALTER TABLE node_records ADD COLUMN last_actor TEXT;
    `
  },
  {
    id: '006-record-summary-written',
    sql: `
      -- When the page's record set was last written to. updated_at moves
      -- on every maintenance of the projection (a full read re-syncs
      -- it); activity must not.
      ALTER TABLE node_records ADD COLUMN written_at TEXT;
    `
  },
  {
    id: '007-commit-via',
    sql: `
      -- The surface a commit came through (the host's word: a browser,
      -- a CLI, an assistant), beside who made it. Null when the host
      -- did not say.
      ALTER TABLE commits ADD COLUMN via TEXT;
    `
  },
  {
    id: '008-actor-org',
    sql: `
      -- The organization an author acted from, when the host says (a wiki
      -- read from more than one org has authors from more than one).
      -- Null reads as the wiki's own org.
      ALTER TABLE commits ADD COLUMN actor_org TEXT;
      ALTER TABLE node_notes ADD COLUMN author_org TEXT;
    `
  },
  {
    id: '009-record-versions',
    sql: `
      -- Whether a page's keyed records have their versions kept. Pages
      -- that carried records before versions existed start unkept: the
      -- kit's migrate keeps each record's current value as its first
      -- version, then marks the page. Pages written to from now on keep
      -- every version as they go.
      ALTER TABLE node_records ADD COLUMN versions_kept INTEGER NOT NULL DEFAULT 1;
      UPDATE node_records SET versions_kept = 0;
    `
  },
  {
    id: '010-links-and-record-search',
    sql: `
      -- The link index: every wikilink in a page's content or anywhere in
      -- a record, as written — a wiki-relative target path, and a key
      -- when the target is a record. '' stands for "the page itself" on
      -- either side. A logged record's links lapse with it (expires,
      -- epoch seconds). Derived: rebuilt from content and records.
      CREATE TABLE links (
        wiki_id         TEXT NOT NULL,
        source_node_id  TEXT NOT NULL,
        source_key      TEXT NOT NULL DEFAULT '',
        target_path     TEXT NOT NULL,
        target_key      TEXT NOT NULL DEFAULT '',
        expires         INTEGER,
        PRIMARY KEY (source_node_id, source_key, target_path, target_key)
      );

      CREATE INDEX links_by_target ON links(wiki_id, target_path, target_key);

      -- Search over table records' current versions: one row per record
      -- with its heading, and records_fts at the same rowid indexing its
      -- heading and text. The index is contentless — the text lives in
      -- the record store, not again here — so a hit's excerpt is cut
      -- from the record itself.
      CREATE TABLE record_search (
        rowid       INTEGER PRIMARY KEY,
        wiki_id     TEXT NOT NULL,
        node_id     TEXT NOT NULL,
        record_key  TEXT NOT NULL,
        title       TEXT NOT NULL,
        UNIQUE(node_id, record_key)
      );

      CREATE VIRTUAL TABLE records_fts USING fts5(title, body, content='', contentless_delete=1);

      -- Work the kit's backfill owes existing data, done once each. A
      -- process claims a row while it works (claimed_at, epoch ms; a
      -- claim lapses if the process dies) and removes it when done.
      CREATE TABLE pending_backfills (id TEXT PRIMARY KEY, claimed_at INTEGER);
      INSERT INTO pending_backfills (id) VALUES ('page-links'), ('record-versions'), ('record-index');
    `
  },
  {
    id: '011-cross-wiki-links',
    sql: `
      -- A link may name another wiki of the store ([[capital:round]]):
      -- target_wiki holds that name as written, '' for a link relative
      -- to its source's own wiki. Relative links stay '' rather than
      -- taking their wiki's name, so a renamed wiki keeps its own
      -- backlinks. The key widens to tell [[x]] from [[other:x]].
      CREATE TABLE links_next (
        wiki_id         TEXT NOT NULL,
        source_node_id  TEXT NOT NULL,
        source_key      TEXT NOT NULL DEFAULT '',
        target_wiki     TEXT NOT NULL DEFAULT '',
        target_path     TEXT NOT NULL,
        target_key      TEXT NOT NULL DEFAULT '',
        expires         INTEGER,
        PRIMARY KEY (source_node_id, source_key, target_wiki, target_path, target_key)
      );
      INSERT INTO links_next (wiki_id, source_node_id, source_key, target_path, target_key, expires)
        SELECT wiki_id, source_node_id, source_key, target_path, target_key, expires FROM links;
      DROP TABLE links;
      ALTER TABLE links_next RENAME TO links;

      CREATE INDEX links_by_target ON links(wiki_id, target_path, target_key) WHERE target_wiki = '';
      CREATE INDEX links_by_named_target ON links(target_wiki, target_path, target_key) WHERE target_wiki != '';

      -- Content written before the grammar named wikis may already name
      -- them; index those links now.
      INSERT OR IGNORE INTO pending_backfills (id) VALUES ('page-links'), ('record-wiki-links');
    `
  },
  {
    id: '012-links-skip-code',
    sql: `
      -- Code holds no links: an example of the syntax inside an inline
      -- span or a fenced block is text, as reading surfaces show it.
      -- Pages are indexed again; records drop the links that were only
      -- examples.
      INSERT OR IGNORE INTO pending_backfills (id) VALUES ('page-links'), ('record-code-links');
    `
  },
  {
    id: '013-links-escaped-bars',
    sql: `
      -- Inside a table a label's bar is escaped, [[x\\|Label]]. The
      -- grammar read the backslash into a record link's key and skipped
      -- a page link written that way. Keys lose the stray backslash, and
      -- pages and records are read again for the links that were missed.
      UPDATE OR IGNORE links SET target_key = substr(target_key, 1, length(target_key) - 1)
        WHERE target_key LIKE '%\\';
      DELETE FROM links WHERE target_key LIKE '%\\';
      INSERT OR IGNORE INTO pending_backfills (id) VALUES ('page-links'), ('record-links-added');
    `
  },
  {
    id: '014-record-writes',
    sql: `
      -- How many times a wiki's records were written to, by day and by
      -- whom, so a wiki's activity can count record writes beside its
      -- commits. Records keep versions, not a log, and the summary
      -- (node_records) keeps only the latest write; this is the tally.
      -- actor is the person: whoever wrote, or whoever an agent wrote
      -- for ('' when the host did not say). A day is a UTC day.
      CREATE TABLE record_writes (
        wiki_id    TEXT NOT NULL,
        day        TEXT NOT NULL,
        actor      TEXT NOT NULL DEFAULT '',
        actor_org  TEXT,
        writes     INTEGER NOT NULL DEFAULT 0,
        last_at    TEXT NOT NULL,
        PRIMARY KEY (wiki_id, day, actor)
      );

      -- What is known of the writes before the tally: each page's latest.
      INSERT INTO record_writes (wiki_id, day, actor, actor_org, writes, last_at)
      SELECT wiki_id, substr(written_at, 1, 10),
             COALESCE(json_extract(last_actor, '$.onBehalfOf'), json_extract(last_actor, '$.id'), ''),
             MAX(json_extract(last_actor, '$.org')), COUNT(*), MAX(written_at)
        FROM node_records WHERE written_at IS NOT NULL
       GROUP BY 1, 2, 3;
    `
  },
  {
    id: '015-record-changes',
    sql: `
      -- The journal of writes to table records: who wrote which record,
      -- when, and the version the write made, so what changed in a wiki
      -- can say what happened to its records beside its pages. A log's
      -- appends are not kept here. after_commit is the wiki's latest
      -- commit when the write landed: where the write sits in the order
      -- of changes. A batch is one writer's run of writes to one table
      -- with no commit between them and no long pause; it is named by
      -- the id of its first write. actor is the person, as in
      -- record_writes; stamp is the writer as the record kept it.
      CREATE TABLE record_changes (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        wiki_id      TEXT NOT NULL,
        node_id      TEXT NOT NULL,
        key          TEXT NOT NULL,
        version      INTEGER NOT NULL,
        change       TEXT NOT NULL,
        after_commit INTEGER NOT NULL,
        batch        INTEGER,
        actor        TEXT NOT NULL DEFAULT '',
        stamp        TEXT NOT NULL DEFAULT '',
        at           TEXT NOT NULL,
        UNIQUE (node_id, key, version)
      );
      CREATE INDEX record_changes_order ON record_changes (wiki_id, after_commit);
      CREATE INDEX record_changes_batch ON record_changes (batch);
      CREATE INDEX record_changes_writer ON record_changes (node_id, stamp, at);

      -- The writes from before the journal, read back from the versions
      -- tables kept.
      INSERT OR IGNORE INTO pending_backfills (id) VALUES ('record-changes');
    `
  },
  {
    id: '016-personal-tables',
    sql: `
      -- A personal table holds one set of rows per person. Its records'
      -- search rows say whose they are (owner; '' on a shared table), so
      -- two people may each hold a row under one key. The rowids stay,
      -- since records_fts indexes by them.
      CREATE TABLE record_search_owned (
        rowid       INTEGER PRIMARY KEY,
        wiki_id     TEXT NOT NULL,
        node_id     TEXT NOT NULL,
        owner       TEXT NOT NULL DEFAULT '',
        record_key  TEXT NOT NULL,
        title       TEXT NOT NULL,
        UNIQUE(node_id, owner, record_key)
      );
      INSERT INTO record_search_owned (rowid, wiki_id, node_id, record_key, title)
        SELECT rowid, wiki_id, node_id, record_key, title FROM record_search;
      DROP TABLE record_search;
      ALTER TABLE record_search_owned RENAME TO record_search;

      -- What each person's rows on a personal table amount to: how many,
      -- and the latest stamp. It bounds how much one person may write,
      -- counts the people a table holds rows for, and is what a reader
      -- who sees only their own rows is told the table holds.
      CREATE TABLE node_owner_records (
        node_id     TEXT NOT NULL,
        wiki_id     TEXT NOT NULL,
        owner       TEXT NOT NULL,
        count       INTEGER NOT NULL DEFAULT 0,
        latest_ts   TEXT,
        updated_at  TEXT NOT NULL,
        PRIMARY KEY (node_id, owner)
      );
    `
  },
  {
    id: '017-wiki-positions',
    sql: `
      -- Where a wiki stands outside its commits. A page change makes a
      -- commit; a record write of any kind (a table's, a log's, a
      -- person's own row, a clearing) and a note do not. moves counts
      -- every one of those, so the wiki's latest commit and this count
      -- together are its position: equal positions mean nothing changed
      -- between them. Whoever keeps a copy of a wiki current (a site's
      -- page) holds the position it last heard and asks whether the wiki
      -- has moved, where it would otherwise read everything again.
      CREATE TABLE wiki_positions (
        wiki_id  TEXT PRIMARY KEY,
        moves    INTEGER NOT NULL DEFAULT 0
      );
    `
  }
]

/**
 * Apply pending migrations. Idempotent, and safe when several
 * connections — other processes included — migrate one file at once:
 * the pending set is read and applied under the write lock, taken up
 * front (BEGIN IMMEDIATE), so whoever waits for it finds the work done.
 * All pending migrations commit together or not at all.
 *
 * @param {import('better-sqlite3').Database} db
 */
export function migrate (db) {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id          TEXT PRIMARY KEY,
        applied_at  TEXT NOT NULL
      );
    `)
    const applied = new Set(
      db.prepare('SELECT id FROM schema_migrations').all().map((row) => row.id)
    )
    const insert = db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
    for (const migration of migrations) {
      if (applied.has(migration.id)) continue
      db.exec(migration.sql)
      insert.run(migration.id, new Date().toISOString())
    }
  }).immediate()
}

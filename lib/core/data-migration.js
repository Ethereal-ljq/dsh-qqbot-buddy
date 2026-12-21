// v27 只改归属键。外部内容 FTS 的 rowid、正文和标题完全不变，复制时不重放触发器。
export function migrateDataScope(db) {
  const tables = ['members', 'kb_docs', 'member_avatars', 'kb_chunks'];
  const schema = db.prepare(`SELECT type,name,sql FROM sqlite_schema WHERE
    (tbl_name IN ('members','kb_docs','member_avatars','kb_chunks') OR name='clear_qq_images')
    AND sql IS NOT NULL`).all();
  const sequences = db.prepare("SELECT name,seq FROM sqlite_sequence WHERE name IN ('members','kb_docs','kb_chunks')").all();
  for (const { name, type } of schema) {
    if (type === 'trigger') db.exec('DROP TRIGGER "' + name.replaceAll('"','""') + '"');
  }
  for (const table of tables.toReversed()) db.exec(`ALTER TABLE ${table} RENAME TO ${table}_v26`);
  for (const table of tables) {
    const { sql } = schema.find(row => row.type === 'table' && row.name === table);
    const scoped = ['members','kb_docs'].includes(table);
    const create = scoped ? sql.replace(/UNIQUE\s*\(bot_id,\s*(source|openid)\)/i,
      "owner_peer TEXT NOT NULL DEFAULT '', UNIQUE(bot_id, owner_peer, $1)") : sql;
    if (scoped && create === sql) throw new Error('无法识别原归属键 ' + table);
    db.exec(create);
    db.exec(`INSERT INTO ${table} SELECT *${scoped ? ",''" : ''} FROM ${table}_v26`);
  }
  for (const table of tables.toReversed()) db.exec(`DROP TABLE ${table}_v26`);
  for (const { name, seq } of sequences) {
    db.prepare('UPDATE sqlite_sequence SET seq=max(seq,?) WHERE name=?').run(seq, name);
  }
  for (const { type, sql } of schema) if (type !== 'table') db.exec(sql);
  db.exec(`
    ALTER TABLE bot_policy_state ADD COLUMN data_mode TEXT NOT NULL DEFAULT 'shared' CHECK(data_mode IN ('shared','strict'));
    ALTER TABLE bot_policy_state ADD COLUMN require_peer_cwd INTEGER NOT NULL DEFAULT 0 CHECK(require_peer_cwd IN (0,1));
    CREATE TRIGGER data_mode_guard BEFORE UPDATE ON bot_policy_state
      WHEN (OLD.data_mode='strict' AND NEW.data_mode!='strict') OR (NEW.data_mode='strict' AND NEW.mode='legacy')
      BEGIN SELECT RAISE(ABORT,'严格隔离不能自动回切'); END;
    CREATE TRIGGER data_mode_revision AFTER UPDATE OF data_mode,require_peer_cwd ON bot_policy_state
      BEGIN UPDATE bot_policy_state SET revision=revision+1 WHERE bot_id=NEW.bot_id; END;
    CREATE UNIQUE INDEX kb_docs_identity ON kb_docs(bot_id,id);
    CREATE UNIQUE INDEX memories_identity ON memories(bot_id,id);
    CREATE TABLE knowledge_shares (
      bot_id TEXT NOT NULL, doc_id INTEGER NOT NULL, peer TEXT NOT NULL,
      PRIMARY KEY(doc_id,peer), FOREIGN KEY(bot_id,doc_id) REFERENCES kb_docs(bot_id,id) ON DELETE CASCADE
    );
    CREATE TABLE memory_shares (
      bot_id TEXT NOT NULL, memory_id INTEGER NOT NULL, peer TEXT NOT NULL,
      PRIMARY KEY(memory_id,peer), FOREIGN KEY(bot_id,memory_id) REFERENCES memories(bot_id,id) ON DELETE CASCADE
    );
  `);
  if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('资料归属迁移关联异常');
}

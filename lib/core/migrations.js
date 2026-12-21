import { migrateDataScope } from "./data-migration.js";
import { runAccessCutover } from "./conversations/store.js";
/**
 * core/migrations —— schema 版本化迁移（只增不改）。
 *
 * v1: 基础表（bots/profiles/bindings/sessions/settings）+ 记忆 + 知识库(FTS5 trigram)
 *     + 群友/人设/表情包 + 审计/控制台会话。
 *
 * FTS5 说明：中文用 trigram 分词器（子串匹配、无需分词器），英文同样可用。
 * 硬限制：trigram 索引的最小匹配长度是 3 个字符，1-2 字的中文查询无法命中，
 * 检索层（core/kb/store.js）必须对 < 3 字符的查询回退 LIKE 并标注 searchMode。
 */
export const MIGRATIONS = [
  {
    version: 1,
    sql: `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 机器人（QQ 应用 + 每个 bot 独立工作目录）
CREATE TABLE IF NOT EXISTS bots (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  app_id     TEXT NOT NULL DEFAULT '',
  app_secret TEXT NOT NULL DEFAULT '',
  enabled    INTEGER NOT NULL DEFAULT 1,
  cwd        TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 配置档：只影响 prompt/模型/回复策略/工具策略；记忆与知识库按 bot 共享
CREATE TABLE IF NOT EXISTS profiles (
  id         TEXT PRIMARY KEY,
  bot_id     TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  data       TEXT NOT NULL DEFAULT '{}',
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 作用域绑定：scope 形如 qq:group:* / qq:group:123 / qq:c2c:* / *；数值大者优先，精确匹配优先于通配
CREATE TABLE IF NOT EXISTS bindings (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id     TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  scope      TEXT NOT NULL,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  priority   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE(bot_id, scope)
);

-- peer -> dsh session 映射（含会话级 cwd，重启不丢）
CREATE TABLE IF NOT EXISTS sessions (
  bot_id     TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  peer       TEXT NOT NULL,
  session_id TEXT NOT NULL,
  cwd        TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, peer)
);

-- 全局设置（按 bot：bot_id = '' 表示全局）
CREATE TABLE IF NOT EXISTS settings (
  bot_id TEXT NOT NULL DEFAULT '',
  key    TEXT NOT NULL,
  value  TEXT NOT NULL,
  PRIMARY KEY (bot_id, key)
);

-- 长期记忆（按 bot 共享；peer 记录来源会话，便于回溯）
CREATE TABLE IF NOT EXISTS memories (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id     TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  peer       TEXT,
  kind       TEXT NOT NULL DEFAULT 'fact',
  text       TEXT NOT NULL,
  tags       TEXT,
  source     TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_bot ON memories(bot_id, updated_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  text, content='memories', content_rowid='id', tokenize='trigram'
);

-- 知识库文档 / 分块
CREATE TABLE IF NOT EXISTS kb_docs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id     TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  source     TEXT NOT NULL,
  title      TEXT,
  hash       TEXT NOT NULL,
  meta       TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(bot_id, source)
);
CREATE INDEX IF NOT EXISTS idx_kb_docs_bot ON kb_docs(bot_id);

CREATE TABLE IF NOT EXISTS kb_chunks (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id INTEGER NOT NULL REFERENCES kb_docs(id) ON DELETE CASCADE,
  ord    INTEGER NOT NULL,
  text   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kb_chunks_doc ON kb_chunks(doc_id);

CREATE VIRTUAL TABLE IF NOT EXISTS kb_chunks_fts USING fts5(
  text, content='kb_chunks', content_rowid='id', tokenize='trigram'
);

-- 群友库（按 bot 共享）
CREATE TABLE IF NOT EXISTS members (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id       TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  openid       TEXT NOT NULL,
  nickname     TEXT,
  note         TEXT,
  profile_json TEXT,
  updated_at   INTEGER NOT NULL,
  UNIQUE(bot_id, openid)
);

-- 人格卡
CREATE TABLE IF NOT EXISTS personas (
  id         TEXT PRIMARY KEY,
  bot_id     TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  content    TEXT NOT NULL DEFAULT '',
  active     INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 表情包库
CREATE TABLE IF NOT EXISTS stickers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id     TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  file       TEXT NOT NULL,
  emotion    TEXT,
  hash       TEXT,
  created_at INTEGER NOT NULL
);

-- 审计日志
CREATE TABLE IF NOT EXISTS audit (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  at     INTEGER NOT NULL,
  bot_id TEXT,
  kind   TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit(at DESC);

-- 控制台登录会话（token 只存 scrypt 哈希）
CREATE TABLE IF NOT EXISTS console_tokens (
  id         TEXT PRIMARY KEY,
  label      TEXT,
  hash       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used  INTEGER
);
CREATE TABLE IF NOT EXISTS console_sessions (
  sid        TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL,
  user_agent TEXT,
  ip         TEXT
);

-- FTS 同步触发器
CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF text ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO memories_fts(rowid, text) VALUES (new.id, new.text);
END;

CREATE TRIGGER IF NOT EXISTS kb_chunks_ai AFTER INSERT ON kb_chunks BEGIN
  INSERT INTO kb_chunks_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS kb_chunks_ad AFTER DELETE ON kb_chunks BEGIN
  INSERT INTO kb_chunks_fts(kb_chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER IF NOT EXISTS kb_chunks_au AFTER UPDATE OF text ON kb_chunks BEGIN
  INSERT INTO kb_chunks_fts(kb_chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO kb_chunks_fts(rowid, text) VALUES (new.id, new.text);
END;
`,
  },
  {
    version: 2,
    sql: `
-- 后台任务状态（每 N 轮提炼 / 知识抽取的轮次计数，重启不丢）
CREATE TABLE IF NOT EXISTS job_state (
  bot_id     TEXT NOT NULL DEFAULT '',
  peer       TEXT NOT NULL DEFAULT '',
  job        TEXT NOT NULL,
  value      TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, peer, job)
);
CREATE INDEX IF NOT EXISTS idx_job_state_job ON job_state(job, updated_at DESC);
`,
  },
  {
    version: 3,
    sql: `
-- 会话轮换（/new）：epoch 自增后 sessionId 随之变化，旧会话留在磁盘可 /resume
ALTER TABLE sessions ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 4,
    sql: `
-- M4 增强：kb_chunks 增加 title 列并重建多列 FTS5（title, text），让知识库标题/小标题可检索。
-- 顺序很重要：先加列并回填 -> 删旧触发器 -> 删旧 FTS 表 -> 建新表/触发器 -> rebuild 存量。
ALTER TABLE kb_chunks ADD COLUMN title TEXT NOT NULL DEFAULT '';

UPDATE kb_chunks
   SET title = COALESCE((SELECT d.title FROM kb_docs d WHERE d.id = kb_chunks.doc_id), '')
 WHERE title = '';

-- 旧触发器引用旧 FTS 表结构，必须先删（否则重建后 delete 命令列不匹配会报错）
DROP TRIGGER IF EXISTS kb_chunks_ai;
DROP TRIGGER IF EXISTS kb_chunks_ad;
DROP TRIGGER IF EXISTS kb_chunks_au;
DROP TABLE IF EXISTS kb_chunks_fts;

CREATE VIRTUAL TABLE kb_chunks_fts USING fts5(
  title, text, content='kb_chunks', content_rowid='id', tokenize='trigram'
);

CREATE TRIGGER kb_chunks_ai AFTER INSERT ON kb_chunks BEGIN
  INSERT INTO kb_chunks_fts(rowid, title, text) VALUES (new.id, new.title, new.text);
END;
CREATE TRIGGER kb_chunks_ad AFTER DELETE ON kb_chunks BEGIN
  INSERT INTO kb_chunks_fts(kb_chunks_fts, rowid, title, text) VALUES ('delete', old.id, old.title, old.text);
END;
CREATE TRIGGER kb_chunks_au AFTER UPDATE OF title, text ON kb_chunks BEGIN
  INSERT INTO kb_chunks_fts(kb_chunks_fts, rowid, title, text) VALUES ('delete', old.id, old.title, old.text);
  INSERT INTO kb_chunks_fts(rowid, title, text) VALUES (new.id, new.title, new.text);
END;

-- 用 content 表全量重建索引，保证升级前的存量 chunks 立刻可检索（升级不丢数据）
INSERT INTO kb_chunks_fts(kb_chunks_fts) VALUES('rebuild');
`,
  },
  {
    version: 5,
    sql: `
-- 消息流水（L0）：每条收到的 QQ 消息落库，供记忆提炼取数 + 模型按需检索历史。
-- 设计要点：
--   * (bot_id, message_id) 唯一：QQ 可能重推，重复写要幂等；
--   * peer 是 'group:<openid>' / 'c2c:<openid>'，与 memories.peer 同构，便于按会话检索；
--   * 只存消息本身（不含附件二进制），附件路径由 media 目录单独管理；
--   * 保留期由 settings.messages.retainDays 控制（默认 14 天），定期清理。
CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id      TEXT NOT NULL,
  peer        TEXT NOT NULL,
  scope       TEXT NOT NULL DEFAULT '',
  sender_id   TEXT NOT NULL DEFAULT '',
  sender_name TEXT NOT NULL DEFAULT '',
  role        TEXT NOT NULL DEFAULT 'user',
  content     TEXT NOT NULL DEFAULT '',
  msg_type    INTEGER NOT NULL DEFAULT 0,
  message_id  TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL
);
-- 幂等去重：只对「有 messageId」的行生效。
-- 用部分索引而不是表级 UNIQUE：部分事件没有 message_id，空串会互相撞唯一约束。
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_dedup
  ON messages(bot_id, message_id) WHERE message_id != '';
CREATE INDEX IF NOT EXISTS idx_messages_peer_time ON messages(bot_id, peer, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_time ON messages(created_at);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(bot_id, sender_id, created_at DESC);

-- 全文检索：与 kb_chunks 一致用 trigram（中文 3 字起可命中）
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  content, content='messages', content_rowid='id', tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF content ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
  INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
END;
`,
  },
  {
    version: 6,
    sql: `
-- TTS 供应商（模型中心 · 语音 tab）：全局配置面板，profile 只存 provider id 的选择。
-- secret 只写不读：GET 接口一律返回 hasSecret；更新时 secret 空串 = 保留原值。
CREATE TABLE IF NOT EXISTS tts_providers (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 1,
  config      TEXT NOT NULL DEFAULT '{}',
  secret      TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tts_providers_created ON tts_providers(created_at ASC);
`,
  },
  {
    version: 7,
    sql: `
-- MiMo TTS 拆分：默认音色 / 音色克隆 / 文字设计 各自独立 kind。
-- 旧数据把能力塞在 config.model 里（mimo-v2.5-tts-voiceclone / -voicedesign），这里迁移到新 kind。
-- 1) 克隆：mimo + voiceclone → mimo-clone {baseUrl, samplePath, style}
UPDATE tts_providers SET
  kind = 'mimo-clone',
  config = json_object(
    'baseUrl', coalesce(json_extract(config, '$.baseUrl'), 'https://api.xiaomimimo.com/v1'),
    'samplePath', coalesce(json_extract(config, '$.samplePath'), ''),
    'style', coalesce(json_extract(config, '$.style'), '')
  )
WHERE kind = 'mimo' AND json_extract(config, '$.model') LIKE '%voiceclone';
-- 2) 文字设计：mimo + voicedesign → mimo-design {baseUrl, description}（description 取旧 style）
UPDATE tts_providers SET
  kind = 'mimo-design',
  config = json_object(
    'baseUrl', coalesce(json_extract(config, '$.baseUrl'), 'https://api.xiaomimimo.com/v1'),
    'description', coalesce(json_extract(config, '$.style'), '')
  )
WHERE kind = 'mimo' AND json_extract(config, '$.model') LIKE '%voicedesign';
-- 3) 其余 mimo 归一到默认音色配置（丢弃旧 model 字段）
UPDATE tts_providers SET
  config = json_object(
    'baseUrl', coalesce(json_extract(config, '$.baseUrl'), 'https://api.xiaomimimo.com/v1'),
    'voice', coalesce(json_extract(config, '$.voice'), 'mimo_default'),
    'style', coalesce(json_extract(config, '$.style'), '')
  )
WHERE kind = 'mimo';
`,
  },
  {
    version: 8,
    sql: `
-- 管理员门控从 bot 层迁到 profile 层（admin.* 改为 scope=profile，跟着配置档走）。
-- 旧 bot 层的 admin 复制进该 bot 的每个配置档（保持迁移前"所有配置档都生效"的行为），
-- 配置档自己已有的 admin 优先（json_patch 后者覆盖前者）。完成后从 bot 层移除。
UPDATE profiles
SET data = json_patch(
  coalesce(nullif(data, ''), '{}'),
  json_object('admin', json_patch(
    (SELECT json_extract(s.value, '$.admin') FROM settings s WHERE s.bot_id = profiles.bot_id AND s.key = 'bot'),
    coalesce(json_extract(data, '$.admin'), json('{}'))
  ))
)
WHERE json_type((
  SELECT json_extract(s.value, '$.admin') FROM settings s WHERE s.bot_id = profiles.bot_id AND s.key = 'bot'
)) IS NOT NULL;

UPDATE settings
SET value = json_remove(value, '$.admin')
WHERE key = 'bot' AND json_extract(value, '$.admin') IS NOT NULL;

DELETE FROM settings WHERE key = 'bot' AND value = '{}';
`,
  },
  {
    version: 9,
    sql: `
-- 全量群消息流水（L0-flow）：群里「每条」消息，含没 @ bot 的旁观发言。
-- 与 messages 分开：
--   messages      只记「触发回复的那条 + 助手回复」，供记忆提炼/历史检索；
--   flow_messages 记全量，供群分析/日报/关系提取（bot 级，按 peer + 时间查询）。
CREATE TABLE IF NOT EXISTS flow_messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id      TEXT NOT NULL,
  peer        TEXT NOT NULL,
  message_id  TEXT NOT NULL DEFAULT '',
  sender_id   TEXT NOT NULL DEFAULT '',
  sender_name TEXT NOT NULL DEFAULT '',
  msg_type    INTEGER NOT NULL DEFAULT 0,
  content     TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL
);
-- 幂等去重：只对「有 messageId」的行生效（空串不互相撞唯一约束）。
CREATE UNIQUE INDEX IF NOT EXISTS uq_flow_message
  ON flow_messages(bot_id, peer, message_id) WHERE message_id != '';
CREATE INDEX IF NOT EXISTS idx_flow_peer_time ON flow_messages(bot_id, peer, created_at);
CREATE INDEX IF NOT EXISTS idx_flow_time ON flow_messages(created_at);
`,
  },
  {
    version: 10,
    sql: `
-- 群日报（每个 bot + peer + 本地日期唯一）：
-- payload_json 是稳定契约（见 lib/reports/daily.js 的 buildReport），
-- 可重跑/可重渲染；text 是纯文本版，image_path 预留给后续卡片模板。
CREATE TABLE IF NOT EXISTS daily_reports (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id        TEXT NOT NULL,
  peer          TEXT NOT NULL,
  day           TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending',
  payload_json  TEXT NOT NULL DEFAULT '{}',
  text          TEXT NOT NULL DEFAULT '',
  message_count INTEGER NOT NULL DEFAULT 0,
  speaker_count INTEGER NOT NULL DEFAULT 0,
  error         TEXT NOT NULL DEFAULT '',
  delivered     INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (bot_id, peer, day)
);
CREATE INDEX IF NOT EXISTS idx_daily_reports_time ON daily_reports(bot_id, peer, day DESC);
`,
  },
  {
    // v12：知识库治理（2026-11-16）——分类 / 置信度 / 召回统计 / 保护位 / 归档。
    // 空值语义：kind/authority 为 NULL 表示历史数据（v1 迁移或旧版本写入），
    // 清理策略默认不碰这些未分类文档（避免误删）。
    version: 12,
    sql: `
ALTER TABLE kb_docs ADD COLUMN kind TEXT;
ALTER TABLE kb_docs ADD COLUMN confidence INTEGER;
ALTER TABLE kb_docs ADD COLUMN authority TEXT;
ALTER TABLE kb_docs ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE kb_docs ADD COLUMN recall_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE kb_docs ADD COLUMN last_recalled_at INTEGER;
ALTER TABLE kb_docs ADD COLUMN stale_at INTEGER;
ALTER TABLE kb_docs ADD COLUMN stale_reason TEXT;
CREATE INDEX IF NOT EXISTS idx_kb_docs_hygiene ON kb_docs(bot_id, pinned, stale_at, kind);
`,
  },
  {
    version: 11,
    sql: `
-- 日报卡片图路径（HTML 模板渲染出的 jpg）；空串表示只有文本。
ALTER TABLE daily_reports ADD COLUMN image_path TEXT NOT NULL DEFAULT '';
`,
  },
  {
    version: 13,
    sql: `
-- 将管理员名单按 bot 合并。门控开关优先采用默认档的显式值，其次采用已有 bot 值；
-- 其余档的显式值冲突时保留开启，所有档都未设置时使用默认值 true。
WITH profile_admin AS (
  SELECT bot_id, CASE WHEN is_default = 1 THEN 0 ELSE 2 END AS priority,
         created_at, id, json_extract(data, '$.admin') AS admin
  FROM profiles
  WHERE CASE WHEN json_valid(data) THEN json_type(data, '$.admin') = 'object' ELSE 0 END
),
configs AS (
  SELECT bot_id, priority, created_at, id, admin FROM profile_admin
  UNION ALL
  SELECT bot_id, 1, 0, '', json_extract(value, '$.admin')
  FROM settings
  WHERE key = 'bot' AND bot_id IN (SELECT bot_id FROM profile_admin)
    AND CASE WHEN json_valid(value) THEN json_type(value, '$.admin') = 'object' ELSE 0 END
),
openids AS (
  SELECT c.bot_id, trim(e.value) AS openid, min(c.priority) AS priority
  FROM configs c, json_each(c.admin, '$.openids') e
  WHERE json_type(c.admin, '$.openids') = 'array' AND e.type = 'text' AND trim(e.value) <> ''
  GROUP BY c.bot_id, trim(e.value)
)
INSERT INTO settings(bot_id, key, value)
SELECT p.bot_id, 'bot', json_object('admin', json_object(
  'enabled', json(coalesce((
    SELECT json_type(c.admin, '$.enabled')
    FROM configs c
    WHERE c.bot_id = p.bot_id AND json_type(c.admin, '$.enabled') IN ('true', 'false')
    ORDER BY c.priority, CASE WHEN c.priority = 2 THEN json_extract(c.admin, '$.enabled') END DESC,
             c.created_at, c.id
    LIMIT 1
  ), 'true')),
  'openids', json((SELECT json_group_array(o.openid ORDER BY o.priority, o.openid)
                   FROM openids o WHERE o.bot_id = p.bot_id))
))
FROM (SELECT DISTINCT bot_id FROM profile_admin) p
WHERE true
ON CONFLICT(bot_id, key) DO UPDATE SET value =
  json_set(CASE WHEN json_valid(settings.value) THEN
    CASE WHEN json_type(settings.value) = 'object' THEN settings.value ELSE '{}' END
    ELSE '{}' END, '$.admin', json_extract(excluded.value, '$.admin'));

UPDATE profiles
SET data = json_remove(data, '$.admin')
WHERE CASE WHEN json_valid(data) THEN json_type(data, '$.admin') IS NOT NULL ELSE 0 END;

-- 默认配置模板只播种 Profile 字段，避免新建机器人时重新写入旧管理员配置。
UPDATE settings
SET value = json_remove(value, '$.admin')
WHERE bot_id = '' AND key = 'defaults'
  AND CASE WHEN json_valid(value) THEN json_type(value, '$.admin') IS NOT NULL ELSE 0 END;
`,
  },
  {
    // v14：清理 tools.capabilities 中与业务开关重复的 4 个旧键（voice/stickers/memory/messages），
    // 并以「行为等价」方式保留迁移前生效的工具禁用（绝不改写任何 *.enabled 业务开关）。
    // 同时覆盖 profiles 与 settings(defaults) 默认配置模板，防止新建机器人重新带回旧键。
    version: 14,
    run(db) {
      const profiles = db.prepare('SELECT id, data FROM profiles').all();
      const updateProfile = db.prepare('UPDATE profiles SET data = ? WHERE id = ?');
      for (const row of profiles) {
        let doc;
        try { doc = JSON.parse(row.data || '{}'); } catch { continue; }
        const result = migrateLegacyToolCapabilitiesDoc(doc);
        if (result.changed) updateProfile.run(JSON.stringify(result.doc), row.id);
      }
      const defaultsRow = db.prepare("SELECT value FROM settings WHERE bot_id = '' AND key = 'defaults'").get();
      if (defaultsRow && typeof defaultsRow.value === 'string') {
        let doc;
        try { doc = JSON.parse(defaultsRow.value || '{}'); } catch { doc = null; }
        if (doc) {
          const result = migrateLegacyToolCapabilitiesDoc(doc);
          if (result.changed) {
            db.prepare("UPDATE settings SET value = ? WHERE bot_id = '' AND key = 'defaults'")
              .run(JSON.stringify(result.doc));
          }
        }
      }
    },
  },
  {
    // v15：分层记忆架构（L1 近期情景 memory_episodes + L2 memories 结构化元数据列）。
    // 全部采用 CREATE TABLE IF NOT EXISTS 与列存在性检查 + 安全默认值，存量记忆零破坏、重复执行幂等。
    version: 15,
    run(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS memory_episodes (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          bot_id      TEXT    NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          peer        TEXT    NOT NULL,
          summary     TEXT    NOT NULL,
          topics      TEXT,
          msg_from_id INTEGER,
          msg_to_id   INTEGER,
          created_at  INTEGER NOT NULL,
          expires_at  INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_memory_episodes_peer
          ON memory_episodes(bot_id, peer, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_memory_episodes_expires
          ON memory_episodes(expires_at);
      `);
      const existingCols = new Set(
        db.prepare('PRAGMA table_info(memories)').all().map((col) => String(col.name || '')),
      );
      const additions = [
        ['subject_id', 'TEXT'],
        ['scope', "TEXT NOT NULL DEFAULT 'peer'"],
        ['importance', 'INTEGER NOT NULL DEFAULT 3'],
        ['expires_at', 'INTEGER'],
        ['last_recalled_at', 'INTEGER'],
        ['recall_count', 'INTEGER NOT NULL DEFAULT 0'],
        ['archived_at', 'INTEGER'],
      ];
      for (const [col, def] of additions) {
        if (!existingCols.has(col)) {
          db.exec(`ALTER TABLE memories ADD COLUMN ${col} ${def};`);
        }
      }
      // 存量 peer IS NULL（含 v1-memory 与全局记忆）回填为 scope='bot'，其余显式保留 'peer'
      db.exec(`
        UPDATE memories SET scope = 'bot' WHERE peer IS NULL;
        CREATE INDEX IF NOT EXISTS idx_memories_scope
          ON memories(bot_id, peer, archived_at, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_memories_subject
          ON memories(bot_id, subject_id, archived_at);
        CREATE INDEX IF NOT EXISTS idx_memories_expires
          ON memories(expires_at);
      `);
    },
  },
  {
    // v16：SQLite 内置向量存储表（增强档可选启用，按 (memory_id, model) 复合主键隔离不同向量空间，
    // ON DELETE CASCADE 跟随 memories 硬删除）。
    version: 16,
    sql: `
CREATE TABLE IF NOT EXISTS memory_embeddings (
  memory_id  INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  bot_id     TEXT    NOT NULL,
  model      TEXT    NOT NULL,
  dims       INTEGER NOT NULL,
  text_hash  TEXT    NOT NULL DEFAULT '',
  vector     BLOB    NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (memory_id, model)
);
CREATE INDEX IF NOT EXISTS idx_memory_embeddings_bot
  ON memory_embeddings(bot_id, model);
`,
  },
  {
    // v17：兼容中间版单列主键 memory_embeddings（检测若 pk 列数仅 1 列，则原样迁移重建为复合主键 (memory_id, model)）。
    version: 17,
    run(db) {
      const cols = db.prepare('PRAGMA table_info(memory_embeddings)').all();
      const pkCols = cols.filter((col) => Number(col.pk) > 0);
      if (pkCols.length >= 2) return;
      db.exec(`
        CREATE TABLE memory_embeddings_v17 (
          memory_id  INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
          bot_id     TEXT    NOT NULL,
          model      TEXT    NOT NULL,
          dims       INTEGER NOT NULL,
          text_hash  TEXT    NOT NULL DEFAULT '',
          vector     BLOB    NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (memory_id, model)
        );
        INSERT OR REPLACE INTO memory_embeddings_v17(memory_id, bot_id, model, dims, text_hash, vector, updated_at)
        SELECT memory_id, bot_id, model, dims, text_hash, vector, updated_at FROM memory_embeddings;
        DROP TABLE memory_embeddings;
        ALTER TABLE memory_embeddings_v17 RENAME TO memory_embeddings;
        CREATE INDEX IF NOT EXISTS idx_memory_embeddings_bot
          ON memory_embeddings(bot_id, model);
      `);
    },
  },
  {
    // v18：后台任务持久化运行流水（记忆提炼 / 向量回填 / 睡眠整理等），便于在控制台回溯「为什么未写入」。
    version: 18,
    sql: `
CREATE TABLE IF NOT EXISTS job_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  job         TEXT    NOT NULL,
  bot_id      TEXT    NOT NULL DEFAULT '',
  peer        TEXT    NOT NULL DEFAULT '',
  trigger     TEXT    NOT NULL DEFAULT 'auto',
  outcome     TEXT    NOT NULL DEFAULT '',
  reason      TEXT    NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  summary     TEXT    NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_job_runs_at ON job_runs(at DESC);
CREATE INDEX IF NOT EXISTS idx_job_runs_job_bot_at ON job_runs(job, bot_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_job_runs_peer_at ON job_runs(bot_id, peer, at DESC);
`,
  },
  {
    version: 19,
    sql: `
CREATE TABLE IF NOT EXISTS qq_inbox_seen (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  digest TEXT NOT NULL,
  accepted_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, digest)
);
CREATE INDEX IF NOT EXISTS idx_qq_inbox_seen_time ON qq_inbox_seen(bot_id, accepted_at);
`,
  },
  {
    version: 20,
    sql: `
DROP INDEX IF EXISTS idx_messages_dedup;
CREATE UNIQUE INDEX idx_messages_dedup
  ON messages(bot_id, peer, message_id) WHERE message_id != '';
`,
  },
  {
    version: 21,
    sql: `
ALTER TABLE qq_inbox_seen ADD COLUMN pending_seq INTEGER;
ALTER TABLE qq_inbox_seen ADD COLUMN pending_hash TEXT;
`,
  },
  {
    version: 22,
    sql: `
CREATE TABLE member_avatars (
  member_id INTEGER PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  app_id TEXT NOT NULL, token TEXT NOT NULL, expires INTEGER NOT NULL,
  media_type TEXT NOT NULL, data BLOB NOT NULL CHECK(length(data) BETWEEN 1 AND 262144)
);
CREATE INDEX idx_member_avatars_expiry ON member_avatars(bot_id, expires DESC);
CREATE TABLE bot_references (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  slot TEXT NOT NULL CHECK(slot IN ('portrait','fullBody')),
  token TEXT NOT NULL, media_type TEXT NOT NULL,
  data BLOB NOT NULL CHECK(length(data) BETWEEN 1 AND 10485760),
  PRIMARY KEY (bot_id,slot)
);
CREATE TRIGGER clear_qq_images AFTER UPDATE OF app_id ON bots WHEN NEW.app_id <> OLD.app_id
BEGIN
  DELETE FROM member_avatars WHERE bot_id=OLD.id;
  DELETE FROM bot_references WHERE bot_id=OLD.id;
END;
`,
  },
  {
    version: 23,
    sql: `
CREATE TABLE profile_references (
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  slot TEXT NOT NULL CHECK(slot IN ('portrait','fullBody')),
  token TEXT NOT NULL, media_type TEXT NOT NULL,
  data BLOB NOT NULL CHECK(length(data) BETWEEN 1 AND 10485760),
  PRIMARY KEY (profile_id, slot)
);
CREATE INDEX idx_profile_references_bot ON profile_references(bot_id);
DROP TRIGGER IF EXISTS clear_qq_images;
CREATE TRIGGER clear_qq_images AFTER UPDATE OF app_id ON bots WHEN NEW.app_id <> OLD.app_id
BEGIN
  DELETE FROM member_avatars WHERE bot_id=OLD.id;
  DELETE FROM bot_references WHERE bot_id=OLD.id;
  DELETE FROM profile_references WHERE bot_id=OLD.id;
END;
`,
  },
  {
    version: 24,
    // 仅建立比对所需的状态。生成、替换、丢弃均以一个 Bot 的未生效批次为单位。
    sql: `
CREATE TABLE bot_policy_state (
  bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
  generation TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  revision INTEGER NOT NULL DEFAULT 1,
  identity_review INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'legacy' CHECK(mode='legacy')
);
INSERT INTO bot_policy_state(bot_id) SELECT id FROM bots;
CREATE TABLE policy_migrations (
  bot_id TEXT PRIMARY KEY REFERENCES bot_policy_state(bot_id) ON DELETE CASCADE,
  batch TEXT NOT NULL UNIQUE,
  previous_batch TEXT,
  source TEXT NOT NULL,
  rule_version INTEGER NOT NULL,
  default_policy TEXT NOT NULL,
  admin_json TEXT NOT NULL,
  report_json TEXT NOT NULL,
  checksum TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE permission_policies (
  bot_id TEXT NOT NULL REFERENCES policy_migrations(bot_id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  source_profile TEXT NOT NULL,
  rules TEXT NOT NULL,
  PRIMARY KEY(bot_id,id),
  UNIQUE(bot_id,source_profile)
);
CREATE TABLE policy_bindings (
  bot_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  priority INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(bot_id,scope),
  FOREIGN KEY(bot_id,policy_id) REFERENCES permission_policies(bot_id,id) ON DELETE CASCADE
);
CREATE TABLE policy_conversations (
  bot_id TEXT NOT NULL REFERENCES policy_migrations(bot_id) ON DELETE CASCADE,
  peer TEXT NOT NULL,
  PRIMARY KEY(bot_id,peer)
);
CREATE TRIGGER policy_new_bot AFTER INSERT ON bots BEGIN
  INSERT INTO bot_policy_state(bot_id) VALUES(NEW.id);
END;
CREATE TRIGGER policy_update_bot AFTER UPDATE OF app_id,app_secret,enabled,cwd ON bots BEGIN
  UPDATE bot_policy_state SET revision=revision+1 WHERE bot_id=NEW.id;
END;
CREATE TRIGGER policy_new_app AFTER UPDATE OF app_id ON bots WHEN OLD.app_id<>NEW.app_id BEGIN
  DELETE FROM policy_migrations WHERE bot_id=NEW.id;
  UPDATE bot_policy_state SET generation=lower(hex(randomblob(16))),
    identity_review=CASE WHEN OLD.app_id<>'' THEN 1 ELSE identity_review END WHERE bot_id=NEW.id;
END;
`,
    run(db) {
      // 覆盖旧客户端、批量应用、导入和同毫秒内改回原值的操作。
      for (const table of ['profiles', 'bindings', 'settings']) {
        for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
          const rows = event === 'INSERT' ? ['NEW'] : event === 'DELETE' ? ['OLD'] : ['OLD', 'NEW'];
          const where = rows.map(row => table === 'settings'
            ? `(${row}.bot_id='' AND ${row}.key IN ('global','defaults')) OR (bot_id=${row}.bot_id AND ${row}.key='bot')`
            : `bot_id=${row}.bot_id`).join(' OR ');
          db.exec(`CREATE TRIGGER policy_${table}_${event} AFTER ${event} ON ${table} BEGIN
            UPDATE bot_policy_state SET revision=revision+1 WHERE ${where};
          END`);
        }
      }
    },
  },
  {
    version: 25,
    // 丢弃未生效的候选只使比对请求失效，不能撤销正在进行的聊天或确认。
    sql: 'ALTER TABLE bot_policy_state ADD COLUMN comparison_revision INTEGER NOT NULL DEFAULT 0;',
  },
  {
    version: 26,
    // v24 的 mode 有仅限 legacy 的 CHECK。保留原列与外键，整份生效规则按 Bot 原子替换。
    sql: `
ALTER TABLE bot_policy_state RENAME COLUMN mode TO legacy_mode;
ALTER TABLE bot_policy_state ADD COLUMN mode TEXT NOT NULL DEFAULT 'legacy' CHECK(mode IN ('legacy','active','suspended'));
ALTER TABLE bot_policy_state ADD COLUMN policy_json TEXT;
ALTER TABLE bot_policy_state ADD COLUMN policy_checksum TEXT;
ALTER TABLE bot_policy_state ADD COLUMN switched_revision INTEGER;
ALTER TABLE bot_policy_state ADD COLUMN last_change TEXT;
CREATE TABLE policy_workers (
  id TEXT PRIMARY KEY,
  build TEXT NOT NULL,
  host TEXT NOT NULL,
  pid INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  receipt TEXT NOT NULL
);
CREATE TRIGGER policy_revision AFTER UPDATE OF mode,policy_json,policy_checksum ON bot_policy_state BEGIN
  UPDATE bot_policy_state SET revision=revision+1 WHERE bot_id=NEW.bot_id;
END;
CREATE TRIGGER policy_app_suspend AFTER UPDATE OF app_id ON bots WHEN OLD.app_id<>NEW.app_id BEGIN
  UPDATE bot_policy_state SET mode='suspended' WHERE bot_id=NEW.id AND mode='active';
END;
`,
  },
  { version: 27, run: migrateDataScope },
  {
    version: 28,
    // 一张图一行。同一请求跨日、重启或撤销额度后也不能重新计费。
    sql: `
CREATE TABLE image_quota (
  bot_id TEXT NOT NULL, generation TEXT NOT NULL, operation TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 4),
  day TEXT NOT NULL, peer_ref TEXT NOT NULL, member_ref TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('reserved','submitted','charged','released','unknown')),
  submitted_at INTEGER, updated_at INTEGER NOT NULL,
  PRIMARY KEY(bot_id,generation,operation,ordinal)
);
CREATE INDEX image_quota_usage ON image_quota(bot_id,generation,day,peer_ref,member_ref,status);
CREATE INDEX image_quota_review ON image_quota(bot_id,generation,status,updated_at);
CREATE INDEX audit_kind_time ON audit(kind,at DESC);
`,
  },
  {
    version: 29,
    // v29 一刀切统一：按 Bot 独立会话台账 + 群友群聊归属索引 + 自动割接旧全局白名单
    sql: `
CREATE TABLE IF NOT EXISTS bot_conversations (
  bot_id       TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  peer         TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK(kind IN ('group','c2c')),
  name         TEXT NOT NULL DEFAULT '',
  enabled      INTEGER NOT NULL DEFAULT 1,
  overrides    TEXT NOT NULL DEFAULT '{}',
  admins_json  TEXT NOT NULL DEFAULT '[]',
  blocked_json TEXT NOT NULL DEFAULT '[]',
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY(bot_id, peer)
);
CREATE INDEX IF NOT EXISTS idx_bot_conversations_bot ON bot_conversations(bot_id, kind, updated_at DESC);

CREATE TABLE IF NOT EXISTS member_groups (
  bot_id       TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  peer         TEXT NOT NULL,
  openid       TEXT NOT NULL,
  last_seen_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(bot_id, peer, openid)
);
CREATE INDEX IF NOT EXISTS idx_member_groups_bot_peer ON member_groups(bot_id, peer, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_member_groups_bot_openid ON member_groups(bot_id, openid);

CREATE TRIGGER IF NOT EXISTS conv_revision_ins AFTER INSERT ON bot_conversations BEGIN
  UPDATE bot_policy_state SET revision = revision + 1 WHERE bot_id = NEW.bot_id;
END;
CREATE TRIGGER IF NOT EXISTS conv_revision_upd AFTER UPDATE ON bot_conversations BEGIN
  UPDATE bot_policy_state SET revision = revision + 1 WHERE bot_id = NEW.bot_id;
END;
CREATE TRIGGER IF NOT EXISTS conv_revision_del AFTER DELETE ON bot_conversations BEGIN
  UPDATE bot_policy_state SET revision = revision + 1 WHERE bot_id = OLD.bot_id;
END;
`,
    run(db, ctx) {
      // 1) 从历史群流水与消息表回填每个群友在哪些群出现过（方式 1：共享档案 + 按群归属筛选）
      db.exec(`
        INSERT INTO member_groups(bot_id, peer, openid, last_seen_at)
        SELECT bot_id, peer, sender_id, MAX(created_at)
        FROM (
          SELECT bot_id, peer, sender_id, created_at FROM flow_messages WHERE peer LIKE 'group:%' AND sender_id != ''
          UNION ALL
          SELECT bot_id, peer, sender_id, created_at FROM messages WHERE peer LIKE 'group:%' AND role = 'user' AND sender_id != ''
        )
        WHERE bot_id IN (SELECT id FROM bots)
        GROUP BY bot_id, peer, sender_id
        ON CONFLICT(bot_id, peer, openid) DO UPDATE SET last_seen_at = MAX(member_groups.last_seen_at, excluded.last_seen_at);
      `);
      // 2) 自动割接旧全局白名单到各自 Bot 的独立准入并建立 bot_conversations 台账；
      //    无启动配置传入且库内无全局/旧分 Bot 白名单时延后写入，避免提前写空导致启动 JSON 白名单丢失。
      const startupAccess = ctx && typeof ctx === 'object' ? (ctx.startupAccess ?? null) : null;
      runAccessCutover(db, startupAccess, { deferWithoutDbSource: !startupAccess });
    },
  },
  {
    version: 30,
    // v30：群内独立名片（member_groups.group_nickname）+ 平台群/用户同步元数据（bot_conversations.meta_json）
    sql: `
ALTER TABLE member_groups ADD COLUMN group_nickname TEXT NOT NULL DEFAULT '';
ALTER TABLE bot_conversations ADD COLUMN meta_json TEXT NOT NULL DEFAULT '{}';
`,
  },
  {
    version: 31,
    // v31：群内身份角色（member_groups.group_role：owner 群主 / admin 群管 / member 普通群员），按群独立存储
    sql: `
ALTER TABLE member_groups ADD COLUMN group_role TEXT NOT NULL DEFAULT '';
`,
    run(db) {
      // 从已同步的 bot_conversations.meta_json.ownerOpenid 回填已知群主身份
      try {
        const convs = db.prepare("SELECT bot_id, peer, meta_json FROM bot_conversations WHERE kind = 'group' AND meta_json != '{}'").all();
        const upd = db.prepare("UPDATE member_groups SET group_role = 'owner' WHERE bot_id = ? AND peer = ? AND openid = ? AND group_role = ''");
        for (const row of convs) {
          let meta = null;
          try { meta = JSON.parse(row.meta_json || '{}'); } catch { meta = null; }
          const owner = typeof meta?.ownerOpenid === 'string' ? meta.ownerOpenid.trim() : '';
          if (owner) upd.run(row.bot_id, row.peer, owner);
        }
      } catch { /* 回填失败不阻断迁移 */ }
    },
  },
];

/**
 * 废弃的业务能力键映射（v14 迁移用；独立静态常量，避免迁移依赖未来可能变动的 catalog）。
 * legacyDefaultCap 记录升级前 DEFAULT_CAPABILITIES 的默认值（voice 旧默认 false，其余默认 true），
 * aliases 列出可能出现在旧 allow/deny 中的兼容别名，确保按旧版真实权限等价迁移。
 */
const LEGACY_FEATURE_CAPABILITIES = {
  voice: {
    section: 'voice',
    defaultEnabled: false,
    legacyDefaultCap: false,
    tools: ['qqbot_speak'],
    aliases: { qqbot_speak: ['qqbot_send_voice'] },
  },
  stickers: {
    section: 'stickers',
    defaultEnabled: true,
    legacyDefaultCap: true,
    tools: ['qqbot_send_sticker', 'qqbot_sticker_save'],
    aliases: { qqbot_send_sticker: ['qqbot_send_emote'], qqbot_sticker_save: ['qqbot_save_emote'] },
  },
  memory: {
    section: 'memory',
    defaultEnabled: true,
    legacyDefaultCap: true,
    tools: ['memory_save', 'memory_update', 'memory_search', 'memory_read', 'memory_list'],
    aliases: {},
  },
  messages: {
    section: 'messages',
    defaultEnabled: true,
    legacyDefaultCap: true,
    tools: ['chat_history_search', 'chat_history_recent'],
    aliases: {},
  },
};

/**
 * 行为等价迁移单份配置档/默认模板 JSON：
 *  1. 绝不改写任何 `*.enabled` 业务开关（避免旧 capabilities.voice=true 意外开启付费 TTS，
 *     或旧 capabilities.messages=false 静默关闭消息落库/日报）；
 *  2. 按旧能力默认值（voice 旧默认 false，其余旧默认 true）+ 旧 allow/deny 核算每个业务工具的旧版真实权限：
 *     若旧版拒绝（显式 capabilities.<key>=false，或 voice 缺省旧默认 false）而新版会因 `*.enabled=true` 放行，
 *     则将对应工具写入 `tools.deny`，保留原有禁用效果同时保持 `*.enabled` 原值；
 *  3. 删除 `tools.capabilities` 中的 voice/stickers/memory/messages 四个废弃键。
 *
 * @param {object} input 原始配置对象
 * @returns {{changed: boolean, doc: object}}
 */
export function migrateLegacyToolCapabilitiesDoc(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { changed: false, doc: input };
  const tools = input.tools && typeof input.tools === 'object' && !Array.isArray(input.tools) ? input.tools : null;
  const caps = tools && tools.capabilities && typeof tools.capabilities === 'object' && !Array.isArray(tools.capabilities)
    ? tools.capabilities
    : null;

  const mode = tools && tools.mode === 'deny' ? 'deny' : 'allow';
  const allow = Array.isArray(tools && tools.allow)
    ? tools.allow.filter((item) => typeof item === 'string' && item.trim() !== '')
    : [];
  const deny = Array.isArray(tools && tools.deny)
    ? tools.deny.filter((item) => typeof item === 'string' && item.trim() !== '')
    : [];
  const hasExplicitAllow = mode === 'allow' && allow.length > 0;

  const keysToDelete = [];
  const toolsToDeny = [];

  for (const [key, meta] of Object.entries(LEGACY_FEATURE_CAPABILITIES)) {
    const hasLegacyKey = Boolean(caps && Object.prototype.hasOwnProperty.call(caps, key));
    if (hasLegacyKey) keysToDelete.push(key);
    const oldCapValue = hasLegacyKey && typeof caps[key] === 'boolean'
      ? caps[key]
      : meta.legacyDefaultCap;
    const section = input[meta.section];
    const featureEnabled = section && typeof section === 'object' && typeof section.enabled === 'boolean'
      ? section.enabled
      : meta.defaultEnabled;

    if (oldCapValue === false && featureEnabled === true) {
      for (const toolName of meta.tools) {
        const names = [toolName, ...(meta.aliases[toolName] || [])];
        if (hasExplicitAllow && names.some((n) => allow.includes(n))) continue;
        if (!names.some((n) => deny.includes(n)) && !toolsToDeny.includes(toolName)) {
          toolsToDeny.push(toolName);
        }
      }
    }
  }

  if (keysToDelete.length === 0 && toolsToDeny.length === 0) {
    return { changed: false, doc: input };
  }

  const doc = JSON.parse(JSON.stringify(input));
  if (!doc.tools || typeof doc.tools !== 'object' || Array.isArray(doc.tools)) doc.tools = {};
  if (keysToDelete.length > 0 && doc.tools.capabilities && typeof doc.tools.capabilities === 'object') {
    for (const key of keysToDelete) delete doc.tools.capabilities[key];
  }
  if (toolsToDeny.length > 0) {
    doc.tools.deny = [...deny, ...toolsToDeny];
  }
  return { changed: true, doc };
}

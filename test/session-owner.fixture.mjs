// 仅在隔离探针的子进程运行。通过真实 JSONL 后端持有写句柄，不改写会话。
import { Context } from '@deepseek-ai/cordis';
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl';
import { join } from 'node:path';
import { once } from 'node:events';

const storage = new JsonlSessionPersistence(new Context(), { root: join(process.env.DSH_HOME, 'sessions') });
const handle = await storage.open(process.argv[2], 'write');
try {
  const release = once(process, 'disconnect');
  process.send('locked');
  await release;
} finally {
  await handle.close();
}

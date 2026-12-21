// Node 24 从 web 工作区载入路由。c2a686a 导航快照独立保留，便于无 Git 的打包目录验证。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NAV_GROUPS, normalizePath, routeOf } from '../web/src/router.ts';

const legacy = {
  filter: ['overview', 'bots', 'logs'],
  bot: ['profiles', 'models', 'tools', 'reports', 'knowledge', 'memory', 'members', 'personas', 'stickers'],
  global: ['system'],
};
const app = readFileSync(new URL('../web/src/App.tsx', import.meta.url), 'utf8');
const nav = NAV_GROUPS.flatMap(group => group.items.map(item => item.path));
const expected = Object.values(legacy).flat().map(name => '/' + (name === 'reports' ? 'tasks' : name));
assert.deepEqual(nav.toSorted(), [...expected, '/conversations', '/permissions'].toSorted());
for (const name of ['/conversations', '/permissions']) assert.equal(routeOf(name)?.scope, 'bot');
for (const [scope, names] of Object.entries(legacy)) {
  for (const name of names) {
    const path = normalizePath('#/' + name + '/?test=1');
    const def = routeOf(path);
    assert.equal(def?.scope, scope, path);
    assert.equal(def.path, name === 'reports' ? '/tasks' : path);
    assert.ok(nav.includes(def.path));
    const component = name[0].toUpperCase() + name.slice(1) + 'Page';
    assert.ok(app.includes("case '" + path + "': return <" + component + " />"), component);
  }
}
assert.equal(routeOf('/tasks')?.scope, 'bot');
assert.ok(app.includes("case '/tasks': return <TasksPage />"));
console.log('RC routes OK: 13 legacy paths, 15 navigation items, /reports grouped under /tasks');

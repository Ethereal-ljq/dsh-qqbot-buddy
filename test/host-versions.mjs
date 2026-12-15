import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const rcHosts = ['0.3.0-rc.1', '0.3.0-rc.2'];
export const hosts03 = ['0.3.0-alpha.1', ...rcHosts];

// 先核对同一棵依赖树，防止把混装的 alpha / RC 误算为一次有效回归。
export function checkHost(modules, allowed = hosts03, { cli = false } = {}) {
  const packages = ['dsh-agent', 'dsh-session', 'dsh-tools', 'dsh-llm'];
  if (cli) packages.push('dsh', 'dsh-agent-loop', 'dsh-web-app');
  let expected;
  for (const pkg of packages) {
    const path = join(modules, '@deepseek-ai', pkg, 'package.json');
    const { version } = JSON.parse(readFileSync(path, 'utf8'));
    if (expected ? version !== expected : !allowed.includes(version)) {
      throw new Error(`${path} 版本为 ${version}，预期 ${expected ?? allowed.join(' 或 ')}`);
    }
    expected = version;
  }
  return expected;
}

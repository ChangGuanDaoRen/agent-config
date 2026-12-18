// 统一外部能力目录：字段模型、依赖/冲突检查、更新预览、回滚、本地覆盖、CLI。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  catalogAll, buildCatalog, inspectByKey, diffByKey, rollbackByKey, dependencyOrder,
  installByKey, updateByKey, listAssets, doctor, loadManifests, readLock, getLockEntry, ConfigError,
} from '../src/index.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO, 'src', 'cli', 'main.mjs');
const tempDirs = [];
after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`, 'utf8');
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
}

function makeGitRepo(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) write(path.join(dir, rel), text);
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return git(dir, ['rev-parse', 'HEAD']);
}

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-config-catalog-'));
  tempDirs.push(base);
  const home = path.join(base, 'agent-config');
  const myAgent = path.join(base, 'my-agent');
  const piDir = path.join(base, 'pi-agent');
  const skillsRepo = path.join(base, 'agent-skills');
  fs.mkdirSync(home, { recursive: true });
  write(path.join(skillsRepo, 'skills', 'browser', 'SKILL.md'), '---\nname: browser\ndescription: 浏览器技能\n---\n\n第一版\n');
  write(path.join(skillsRepo, 'skills', 'browser', 'references', 'ops.md'), '操作参考\n');
  write(path.join(skillsRepo, 'skills', 'agent-toolkit', 'SKILL.md'), '---\nname: agent-toolkit\ndescription: 执行引擎技能\n---\n\n执行正文\n');
  // 本地覆盖目录
  write(path.join(base, 'override-browser', 'SKILL.md'), '---\nname: browser\ndescription: 浏览器技能（本地覆盖）\n---\n\n覆盖版正文\n');
  write(path.join(base, 'agent-toolkit', 'src', 'mcp.mjs'), 'export {};\n');
  const gitAsset = path.join(base, 'git-skills');
  const commit1 = makeGitRepo(gitAsset, { 'SKILL.md': '---\nname: git-demo\ndescription: git 技能\n---\n\n第一版\n' });
  write(path.join(myAgent, 'data', 'mcp.json'), {});
  write(path.join(piDir, 'mcp.json'), { mcpServers: {} });
  write(path.join(home, 'manifest', 'mcps.json'), {
    schemaVersion: 1,
    assets: {
      'agent-toolkit': { type: 'mcp', description: '执行引擎 MCP', source: { type: 'local', path: '../agent-toolkit' }, entry: 'src/mcp.mjs', runtime: 'node' },
    },
  });
  write(path.join(home, 'manifest', 'skills.json'), {
    schemaVersion: 1,
    assets: {
      browser: {
        type: 'skill', name: '浏览器', description: '浏览器技能',
        source: { type: 'local', path: '../agent-skills', subpath: 'skills/browser' },
        loadPolicy: 'on-demand', scope: 'host',
        requiredCapabilities: ['browser.cdp'],
        compatibility: { hosts: ['my-agent', 'pi'] },
      },
      'agent-toolkit': { type: 'skill', description: '执行引擎技能', source: { type: 'local', path: '../agent-skills', subpath: 'skills/agent-toolkit' }, trustLevel: 'trusted' },
      'git-demo': { type: 'skill', description: 'Git 技能', source: { type: 'git', url: '../git-skills', ref: 'main' } },
    },
  });
  write(path.join(home, 'manifest', 'rules.json'), {
    schemaVersion: 1,
    assets: {
      'global-00-first': { type: 'rule', description: '全局一', source: { type: 'local', path: '../agent-skills', subpath: 'skills/browser/SKILL.md' }, ruleScope: 'global', rulePath: 'global/00-first.md' },
    },
  });
  write(path.join(home, 'manifest', 'agents.json'), {
    schemaVersion: 1,
    agents: {
      'host-my-agent': { type: 'agent', host: 'my-agent', description: 'my-agent', source: { type: 'local', path: '../my-agent' } },
    },
  });
  write(path.join(home, 'profiles', 'my-agent.json'), {
    schemaVersion: 1, host: 'my-agent',
    targets: { mcpConfig: '${MY_AGENT_HOME}/data/mcp.json' },
    enable: { mcps: ['agent-toolkit'], skills: ['browser'], rules: ['global-00-first'] },
  });
  write(path.join(home, 'profiles', 'pi.json'), {
    schemaVersion: 1, host: 'pi',
    targets: { mcpConfig: '${PI_AGENT_DIR}/mcp.json' },
    enable: { mcps: [], skills: ['browser'], rules: [] },
  });
  const env = { ...process.env, MY_AGENT_HOME: myAgent, PI_AGENT_DIR: piDir, AGENT_CONFIG_HOME: home };
  return { base, home, myAgent, piDir, skillsRepo, gitAsset, commit1, env };
}

test('统一目录：字段齐全、默认值推导、来源追踪与挂载关系', () => {
  const f = fixture();
  process.env.MY_AGENT_HOME = f.myAgent;
  process.env.PI_AGENT_DIR = f.piDir;
  try {
    const catalog = catalogAll(f.home);
    const byKey = new Map(catalog.entries.map((entry) => [entry.key, entry]));
    const browser = byKey.get('skill:browser');
    for (const field of ['id', 'name', 'type', 'source', 'sourceRef', 'version', 'commit', 'contentHash', 'adapter', 'entry', 'dependencies', 'compatibility', 'scope', 'loadPolicy', 'trustLevel', 'requiredCapabilities', 'status', 'provenance']) {
      assert.ok(field in browser, `缺少字段 ${field}`);
    }
    assert.equal(browser.name, '浏览器');
    assert.equal(browser.adapter, 'filesystem');
    assert.equal(browser.loadPolicy, 'on-demand');
    assert.equal(browser.executionModel, 'prompt-inject');
    assert.equal(browser.scope, 'host');
    assert.equal(browser.trustLevel, 'unverified', '未安装时默认 unverified');
    assert.equal(browser.status, 'available');
    assert.deepEqual(browser.requiredCapabilities, ['browser.cdp']);
    assert.deepEqual(browser.enabledHosts.sort(), ['my-agent', 'pi']);
    assert.equal(browser.sourceRef, 'local:../agent-skills#skills/browser');
    assert.equal(browser.provenance.manifest, 'manifest/skills.json');
    assert.equal(browser.provenance.override, false);
    assert.equal(browser.provenance.lockEntry, null);

    const mcp = byKey.get('mcp:agent-toolkit');
    assert.equal(mcp.adapter, 'mcp-stdio');
    assert.equal(mcp.loadPolicy, 'metadata-only');
    assert.equal(mcp.executionModel, 'mcp-tool');
    assert.equal(mcp.scope, 'host');
    const rule = byKey.get('rule:global-00-first');
    assert.equal(rule.loadPolicy, 'always');
    assert.equal(rule.scope, 'global');
    assert.equal(rule.executionModel, 'prompt-inject');
    const agent = byKey.get('agent:host-my-agent');
    assert.equal(agent.adapter, 'host');
    assert.equal(agent.executionModel, 'external-agent');
    assert.equal(agent.status, 'declared');
    const git = byKey.get('skill:git-demo');
    assert.equal(git.trustLevel, 'external');
    assert.equal(git.sourceRef, 'git:../git-skills@main');
    assert.equal(byKey.get('skill:agent-toolkit').trustLevel, 'trusted', '显式 trustLevel 优先于推导值');

    // 安装后 trustLevel 变 verified、status 变 installed
    installByKey(f.home, 'skill:browser');
    const after = catalogAll(f.home).entries.find((entry) => entry.key === 'skill:browser');
    assert.equal(after.status, 'installed');
    assert.equal(after.trustLevel, 'verified');
    assert.ok(after.provenance.lockEntry.contentHash);
    // list 也带新字段
    const listed = listAssets(f.home).assets.find((item) => item.key === 'skill:browser');
    assert.equal(listed.adapter, 'filesystem');
    assert.equal(listed.status, 'installed');
    assert.equal(listed.provenance.manifestKey, 'skill:browser');
  } finally {
    delete process.env.MY_AGENT_HOME;
    delete process.env.PI_AGENT_DIR;
  }
});

test('依赖与冲突：缺失依赖/依赖环/重复来源/兼容性不匹配都能报出，拓扑序可计算', () => {
  const f = fixture();
  const manifestPath = path.join(f.home, 'manifest', 'skills.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.assets['dep-a'] = { type: 'skill', description: 'A', source: { type: 'local', path: '../agent-skills', subpath: 'skills/browser' }, dependencies: ['skill:dep-b', 'skill:ghost'] };
  manifest.assets['dep-b'] = { type: 'skill', description: 'B', source: { type: 'local', path: '../agent-skills', subpath: 'skills/agent-toolkit' }, dependencies: ['skill:dep-a'] };
  manifest.assets.browser.compatibility = { hosts: ['pi'] }; // 但 my-agent 也启用了它 → 兼容性警告
  write(manifestPath, manifest);
  const catalog = buildCatalog(f.home);
  const codes = catalog.issues.map((issue) => issue.code);
  assert.ok(codes.includes('CATALOG_DEP_MISSING'), JSON.stringify(codes));
  assert.ok(codes.includes('CATALOG_DEP_CYCLE'), JSON.stringify(codes));
  assert.ok(codes.includes('CATALOG_DUPLICATE_SOURCE'), 'browser 与 dep-a 同来源 → 重复来源警告');
  assert.ok(codes.includes('CATALOG_COMPAT_HOST_MISMATCH'), 'my-agent 启用但 compatibility.hosts 未声明');
  const order = dependencyOrder(catalog.entries, ['skill:dep-a']);
  assert.ok(order.indexOf('skill:dep-b') < order.indexOf('skill:dep-a'), `被依赖的在前：${order.join(',')}`);
});

test('Manifest 新字段校验：非法枚举/依赖格式直接拒绝', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-config-cat-bad-'));
  tempDirs.push(dir);
  write(path.join(dir, 'manifest', 'skills.json'), {
    schemaVersion: 1,
    assets: {
      bad: { type: 'skill', description: 'x', source: { type: 'local', path: '../x', subpath: 'a' }, loadPolicy: 'whenever' },
    },
  });
  const loaded = loadManifests(dir);
  assert.ok(loaded.errors.some((item) => item.code === 'MANIFEST_BAD_FIELD' && /loadPolicy/.test(item.message)));
  write(path.join(dir, 'manifest', 'skills.json'), {
    schemaVersion: 1,
    assets: {
      bad2: { type: 'skill', description: 'x', source: { type: 'local', path: '../x', subpath: 'a' }, dependencies: ['not-a-key'] },
    },
  });
  const loaded2 = loadManifests(dir);
  assert.ok(loaded2.errors.some((item) => item.code === 'MANIFEST_BAD_FIELD' && /dependencies/.test(item.message)));
});

test('更新预览（本地）：文件级 diff；update 留快照；无快照 rollback 明确失败', () => {
  const f = fixture();
  process.env.MY_AGENT_HOME = f.myAgent;
  process.env.PI_AGENT_DIR = f.piDir;
  try {
    installByKey(f.home, 'skill:browser');
    const clean = diffByKey(f.home, 'skill:browser');
    assert.equal(clean.ok, true);
    assert.equal(clean.changed, false);
    write(path.join(f.skillsRepo, 'skills', 'browser', 'SKILL.md'), '---\nname: browser\ndescription: 浏览器技能\n---\n\n第二版\n');
    write(path.join(f.skillsRepo, 'skills', 'browser', 'references', 'new.md'), '新资料\n');
    const changed = diffByKey(f.home, 'skill:browser');
    assert.equal(changed.ok, true);
    assert.equal(changed.changed, true);
    assert.deepEqual(changed.files.changed, ['SKILL.md']);
    assert.deepEqual(changed.files.added, ['references/new.md']);
    assert.equal(changed.files.removed.length, 0);
    const updated = updateByKey(f.home, 'skill:browser');
    assert.equal(updated.status, 'updated');
    assert.equal(diffByKey(f.home, 'skill:browser').changed, false);
    const rolled = rollbackByKey(f.home, 'skill:browser');
    assert.equal(rolled.ok, true);
    assert.equal(rolled.entry.contentHash, updated.previous.contentHash, '回滚恢复旧锁定条目');
    // 本地来源内容已变，回滚后状态应是 drift（明确暴露，不假装一致）
    const after = inspectByKey(f.home, 'skill:browser');
    assert.equal(after.entry.status, 'drift');
    // 再回滚已无快照
    const again = rollbackByKey(f.home, 'skill:browser');
    assert.equal(again.ok, false);
    assert.equal(again.code, 'NO_SNAPSHOT');
  } finally {
    delete process.env.MY_AGENT_HOME;
    delete process.env.PI_AGENT_DIR;
  }
});

test('更新预览与回滚（Git）：commit 比较、更新后回滚恢复旧目录与锁定', () => {
  const f = fixture();
  process.env.MY_AGENT_HOME = f.myAgent;
  process.env.PI_AGENT_DIR = f.piDir;
  try {
    const installed = installByKey(f.home, 'skill:git-demo');
    assert.equal(installed.entry.commit, f.commit1);
    assert.equal(diffByKey(f.home, 'skill:git-demo').changed, false);
    write(path.join(f.gitAsset, 'SKILL.md'), '---\nname: git-demo\ndescription: git 技能\n---\n\n第二版\n');
    git(f.gitAsset, ['add', '-A']);
    git(f.gitAsset, ['commit', '-q', '-m', 'second']);
    const commit2 = git(f.gitAsset, ['rev-parse', 'HEAD']);
    const preview = diffByKey(f.home, 'skill:git-demo');
    assert.equal(preview.ok, true);
    assert.equal(preview.changed, true);
    assert.equal(preview.commit.from, f.commit1);
    assert.equal(preview.commit.to, commit2);
    const updated = updateByKey(f.home, 'skill:git-demo');
    assert.equal(updated.entry.commit, commit2);
    const rolled = rollbackByKey(f.home, 'skill:git-demo');
    assert.equal(rolled.ok, true, JSON.stringify(rolled));
    assert.equal(rolled.entry.commit, f.commit1);
    assert.equal(getLockEntry(f.home, 'skill:git-demo').commit, f.commit1);
    const installedDir = path.join(f.home, 'state', 'installed', 'skill', 'git-demo');
    assert.match(fs.readFileSync(path.join(installedDir, 'SKILL.md'), 'utf8'), /第一版/, '回滚恢复旧安装目录');
    assert.equal(inspectByKey(f.home, 'skill:git-demo').entry.status, 'installed');
  } finally {
    delete process.env.MY_AGENT_HOME;
    delete process.env.PI_AGENT_DIR;
  }
});

test('本地覆盖（localOverride）：安装/体检/来源追踪以覆盖为准', () => {
  const f = fixture();
  process.env.MY_AGENT_HOME = f.myAgent;
  process.env.PI_AGENT_DIR = f.piDir;
  try {
    const manifestPath = path.join(f.home, 'manifest', 'skills.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.assets.browser.localOverride = { path: '../override-browser', note: '本机调试覆盖' };
    write(manifestPath, manifest);
    const catalog = catalogAll(f.home);
    const entry = catalog.entries.find((item) => item.key === 'skill:browser');
    assert.equal(entry.provenance.override, true);
    assert.equal(entry.sourceRef, 'local:../override-browser');
    assert.equal(entry.provenance.declaredSource.path, '../agent-skills');
    const installed = installByKey(f.home, 'skill:browser');
    assert.equal(installed.status, 'installed');
    assert.equal(installed.entry.override, true);
    assert.match(installed.entry.installedPath, /override-browser/);
    const inspected = inspectByKey(f.home, 'skill:browser');
    assert.ok(inspected.checks.some((check) => check.code === 'LOCAL_OVERRIDE' && check.ok));
    const doc = doctor({ home: f.home });
    assert.equal(doc.errors.some((item) => item.code === 'LOCK_SOURCE_MISMATCH'), false, '锁定来源与生效来源一致，不算来源不匹配');
  } finally {
    delete process.env.MY_AGENT_HOME;
    delete process.env.PI_AGENT_DIR;
  }
});

test('CLI：catalog / inspect / diff / rollback / health 可用', () => {
  const f = fixture();
  const run = (args) => spawnSync(process.execPath, [CLI, '--home', f.home, ...args], {
    encoding: 'utf8',
    env: f.env,
    windowsHide: true,
  });
  try {
    const catalog = run(['--json', 'catalog']);
    assert.equal(catalog.status, 0, catalog.stderr);
    const data = JSON.parse(catalog.stdout);
    assert.ok(data.entries.some((entry) => entry.key === 'skill:browser' && entry.adapter === 'filesystem'));
    const inspect = run(['--json', 'inspect', 'skill:browser']);
    assert.equal(inspect.status, 0, inspect.stderr);
    assert.equal(JSON.parse(inspect.stdout).entry.key, 'skill:browser');
    const install = run(['--json', 'install', 'skill:browser']);
    assert.equal(install.status, 0, install.stderr);
    const diff = run(['--json', 'diff', 'skill:browser']);
    assert.equal(diff.status, 0, diff.stderr);
    assert.equal(JSON.parse(diff.stdout).changed, false);
    const rollback = run(['--json', 'rollback', 'skill:browser']);
    assert.equal(rollback.status, 1);
    assert.equal(JSON.parse(rollback.stdout).code, 'NO_SNAPSHOT');
    const health = run(['--json', 'health']);
    assert.equal(health.status, 0, health.stderr);
    assert.equal(JSON.parse(health.stdout).ok, true);
  } finally {
    delete process.env.MY_AGENT_HOME;
    delete process.env.PI_AGENT_DIR;
  }
});

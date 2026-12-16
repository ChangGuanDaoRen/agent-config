import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  createContext, listAssets, statusAll, installByKey, updateByKey, uninstallByKey, syncProfiles,
  loadManifests, loadProfile, enableAsset, disableAsset, doctor, readLock, getLockEntry,
  verifyLockedAsset, setLockEntry, assetKey, ConfigError,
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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-config-test-'));
  tempDirs.push(base);
  const home = path.join(base, 'agent-config');
  const myAgent = path.join(base, 'my-agent');
  const piDir = path.join(base, 'pi-agent');
  const skillsRepo = path.join(base, 'agent-skills');
  const rulesRepo = path.join(base, 'agent-rules');
  fs.mkdirSync(home, { recursive: true });
  // 本地技能与规则资产
  write(path.join(skillsRepo, 'skills', 'browser', 'SKILL.md'), '---\nname: browser\ndescription: 浏览器技能\n---\n\n浏览器正文\n');
  write(path.join(skillsRepo, 'skills', 'browser', 'references', 'ops.md'), '操作参考\n');
  write(path.join(skillsRepo, 'skills', 'agent-toolkit', 'SKILL.md'), '---\nname: agent-toolkit\ndescription: 执行引擎技能\n---\n\n执行正文\n');
  write(path.join(rulesRepo, 'global', '00-first.md'), '# 全局一\n- 第一条\n');
  write(path.join(rulesRepo, 'global', '10-second.md'), '# 全局二\n- 第二条\n');
  write(path.join(rulesRepo, 'hosts', 'my-agent', '00-host.md'), '# Host\n- my-agent 规则\n');
  write(path.join(rulesRepo, 'hosts', 'pi', '00-host.md'), '# Pi Host\n- pi 规则\n');
  write(path.join(rulesRepo, 'hosts', 'toolkit', '00-host.md'), '# Toolkit\n- toolkit 规则\n');
  // 本地 MCP 来源
  write(path.join(base, 'agent-browser', 'mcp_server.py'), 'print("mcp")\n');
  write(path.join(base, 'agent-browser', 'package.json'), { name: 'agent-browser', version: '0.2.0' });
  write(path.join(base, 'agent-toolkit', 'src', 'mcp.mjs'), 'export {};\n');
  write(path.join(base, 'agent-toolkit', 'package.json'), { name: 'agent-toolkit', version: '0.3.0' });
  // Git 来源资产
  const gitAsset = path.join(base, 'git-skills');
  const commit1 = makeGitRepo(gitAsset, { 'SKILL.md': '---\nname: git-demo\ndescription: git 技能一\n---\n\n第一版\n' });
  // 被管理的 Host 现有配置
  write(path.join(myAgent, 'data', 'mcp.json'), { memory: { transport: 'stdio', command: 'node', args: ['memory.mjs'] } });
  write(path.join(myAgent, 'data', 'skills.json'), { aliases: { old: 'browser' }, skills: [{ id: 'legacy-one', name: '旧' }] });
  write(path.join(myAgent, 'data', 'rules.json'), { disabled: ['legacy/old.md'] });
  write(path.join(piDir, 'mcp.json'), { mcpServers: { context7: { url: 'https://mcp.context7.com/mcp', exposure: 'deferred' } } });
  write(path.join(piDir, 'skills', 'frontend', 'SKILL.md'), '---\nname: frontend\ndescription: 用户自带\n---\n\n自带正文\n');
  write(path.join(home, 'manifest', 'mcps.json'), {
    schemaVersion: 1,
    assets: {
      'agent-browser': { type: 'mcp', description: '浏览器 MCP', source: { type: 'local', path: '../agent-browser' }, entry: 'mcp_server.py', runtime: 'python', pi: { exposure: 'direct', timeout: 300 } },
      'agent-toolkit': { type: 'mcp', description: '执行引擎 MCP', source: { type: 'local', path: '../agent-toolkit' }, entry: 'src/mcp.mjs', runtime: 'node', workspaceArg: true },
    },
  });
  write(path.join(home, 'manifest', 'skills.json'), {
    schemaVersion: 1,
    assets: {
      browser: { type: 'skill', description: '浏览器技能', source: { type: 'local', path: '../agent-skills', subpath: 'skills/browser' } },
      'agent-toolkit': { type: 'skill', description: '执行引擎技能', source: { type: 'local', path: '../agent-skills', subpath: 'skills/agent-toolkit' } },
      'git-demo': { type: 'skill', description: 'Git 技能', source: { type: 'git', url: '../git-skills', ref: 'main' } },
    },
  });
  write(path.join(home, 'manifest', 'rules.json'), {
    schemaVersion: 1,
    assets: {
      'global-00-first': { type: 'rule', description: '全局一', source: { type: 'local', path: '../agent-rules', subpath: 'global/00-first.md' }, ruleScope: 'global', rulePath: 'global/00-first.md' },
      'global-10-second': { type: 'rule', description: '全局二', source: { type: 'local', path: '../agent-rules', subpath: 'global/10-second.md' }, ruleScope: 'global', rulePath: 'global/10-second.md' },
      'hosts-my-agent-00-host': { type: 'rule', description: 'my-agent 规则', source: { type: 'local', path: '../agent-rules', subpath: 'hosts/my-agent/00-host.md' }, ruleScope: 'host', host: 'my-agent', rulePath: 'hosts/my-agent/00-host.md' },
      'hosts-pi-00-host': { type: 'rule', description: 'pi 规则', source: { type: 'local', path: '../agent-rules', subpath: 'hosts/pi/00-host.md' }, ruleScope: 'host', host: 'pi', rulePath: 'hosts/pi/00-host.md' },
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
    targets: { mcpConfig: '${MY_AGENT_HOME}/data/mcp.json', skillsConfig: '${MY_AGENT_HOME}/data/skills.json', rulesConfig: '${MY_AGENT_HOME}/data/rules.json' },
    enable: { mcps: ['agent-toolkit'], skills: ['browser'], rules: ['global-00-first', 'hosts-my-agent-00-host'] },
  });
  write(path.join(home, 'profiles', 'pi.json'), {
    schemaVersion: 1, host: 'pi',
    targets: { mcpConfig: '${PI_AGENT_DIR}/mcp.json', skillsDir: '${PI_AGENT_DIR}/skills', rulesDir: '${PI_AGENT_DIR}/rules' },
    enable: { mcps: ['agent-browser'], skills: ['browser'], rules: ['global-00-first', 'hosts-pi-00-host'] },
  });
  write(path.join(home, 'profiles', 'toolkit.json'), {
    schemaVersion: 1, host: 'toolkit', targets: {}, enable: { mcps: [], skills: [], rules: [] }, notes: 'Toolkit 不使用资产 Profile',
  });
  const env = { ...process.env, MY_AGENT_HOME: myAgent, PI_AGENT_DIR: piDir };
  return { base, home, myAgent, piDir, skillsRepo, rulesRepo, gitAsset, commit1, env };
}

test('真实仓库 Manifest/Profile 合法且边界清晰', () => {
  const loaded = loadManifests(REPO);
  assert.deepEqual(loaded.errors, []);
  assert.equal(Object.keys(loaded.manifests.mcp.assets).length, 7);
  assert.equal(Object.keys(loaded.manifests.skill.assets).length, 2);
  assert.ok(Object.keys(loaded.manifests.rule.assets).length >= 10);
  const my = loadProfile(REPO, 'my-agent');
  assert.ok(my.enable.mcps.includes('github-mcp'));
  assert.ok(my.enable.rules.every((id) => !id.startsWith('hosts-pi-')));
  const pi = loadProfile(REPO, 'pi');
  assert.ok(pi.enable.rules.some((id) => id.startsWith('hosts-pi-')));
  assert.equal(pi.enable.rules.some((id) => id.startsWith('hosts-my-agent-')), false);
  const tk = loadProfile(REPO, 'toolkit');
  assert.deepEqual(tk.enable, { mcps: [], skills: [], rules: [] });
  assert.match(tk.notes, /不需要|不使用/);
});

test('Manifest 校验：明文凭据/坏字段直接拒绝', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-config-secret-'));
  tempDirs.push(dir);
  write(path.join(dir, 'manifest', 'mcps.json'), {
    schemaVersion: 1,
    assets: {
      bad: { type: 'mcp', description: '坏', source: { type: 'local', path: '../x' }, entry: 'x.mjs', token: 'plain-secret-value' },
    },
  });
  const loaded = loadManifests(dir);
  assert.ok(loaded.errors.some((item) => item.code === 'MANIFEST_SECRET_INLINE'));
  assert.equal(loaded.manifests.mcp.assets.bad, undefined);
});

test('install / update / lockfile：本地与 Git 来源都锁定 commit/哈希，sync 不用最新未锁定内容', () => {
  const f = fixture();
  const home = f.home;
  process.env.MY_AGENT_HOME = f.myAgent;
  process.env.PI_AGENT_DIR = f.piDir;
  try {
    const r1 = installByKey(home, 'skill:browser');
    assert.equal(r1.status, 'installed');
    for (const asset of ['mcp:agent-toolkit', 'skill:agent-toolkit', 'rule:global-00-first', 'rule:hosts-my-agent-00-host']) installByKey(home, asset);
    assert.equal(r1.entry.commit, null);
    assert.equal(r1.entry.installedPath, '../agent-skills/skills/browser');
    const again = installByKey(home, 'skill:browser');
    assert.equal(again.status, 'already-installed');
    assert.equal(again.drift, false);

    // 改本地源内容：install 不偷偷更新，sync 必须报 LOCK_DRIFT
    write(path.join(f.skillsRepo, 'skills', 'browser', 'SKILL.md'), '---\nname: browser\ndescription: 浏览器技能\n---\n\n改动后正文\n');
    const drift = installByKey(home, 'skill:browser');
    assert.equal(drift.status, 'already-installed');
    assert.equal(drift.drift, true);
    assert.throws(() => syncProfiles(home, { host: 'my-agent' }), /LOCK_DRIFT/);
    const updated = updateByKey(home, 'skill:browser');
    assert.equal(updated.status, 'updated');
    assert.notEqual(updated.entry.contentHash, r1.entry.contentHash);

    // Git 来源：记录真实 commit；再提交后 install 仍锁定旧 commit，update 才更新
    const gitInstalled = installByKey(home, 'skill:git-demo');
    assert.equal(gitInstalled.entry.commit, f.commit1);
    assert.match(gitInstalled.entry.installedPath, /^state\/installed\/skill\/git-demo/);
    assert.equal(fs.existsSync(path.join(home, 'state', 'installed', 'skill', 'git-demo', '.git')), false, '安装副本不留下 .git');
    write(path.join(f.gitAsset, 'SKILL.md'), '---\nname: git-demo\ndescription: git 技能二\n---\n\n第二版\n');
    git(f.gitAsset, ['add', '-A']);
    git(f.gitAsset, ['commit', '-q', '-m', 'second']);
    const commit2 = git(f.gitAsset, ['rev-parse', 'HEAD']);
    assert.notEqual(commit2, f.commit1);
    assert.equal(installByKey(home, 'skill:git-demo').status, 'already-installed');
    assert.equal(getLockEntry(home, 'skill:git-demo').commit, f.commit1, 'install 不自动追最新');
    const gitUpdated = updateByKey(home, 'skill:git-demo');
    assert.equal(gitUpdated.status, 'updated');
    assert.equal(gitUpdated.entry.commit, commit2);
    assert.ok(gitUpdated.backup, '旧安装目录被移到备份区');
    assert.equal(fs.existsSync(gitUpdated.backup), true);
    assert.match(fs.readFileSync(path.join(fs.realpathSync(path.join(home, 'state', 'installed', 'skill', 'git-demo')), 'SKILL.md'), 'utf8'), /第二版/);
    assert.equal(uninstallByKey(home, 'skill:git-demo').status, 'uninstalled');
    assert.equal(getLockEntry(home, 'skill:git-demo'), null);
  } finally {
    delete process.env.MY_AGENT_HOME;
    delete process.env.PI_AGENT_DIR;
  }
});

test('my-agent Adapter sync：按真实格式写 mcp/skills/rules，保留非受管条目并备份', () => {
  const f = fixture();
  process.env.MY_AGENT_HOME = f.myAgent;
  delete process.env.PI_AGENT_DIR;
  try {
    for (const asset of ['mcp:agent-browser', 'mcp:agent-toolkit', 'skill:browser', 'skill:agent-toolkit', 'rule:global-00-first', 'rule:global-10-second', 'rule:hosts-my-agent-00-host']) installByKey(f.home, asset);
    enableAsset(f.home, 'my-agent', 'mcp', 'agent-browser');
    // rules：禁用 global-10-second；agent-browser 暂未在 first sync 里？已启用同步写入
    const dry = syncProfiles(f.home, { host: 'my-agent', dryRun: true });
    assert.equal(dry.results[0].dryRun, true);
    assert.equal(dry.results[0].changed, true);
    assert.equal(fs.existsSync(path.join(f.myAgent, 'data', 'mcp.json.bak-1')), false);

    const result = syncProfiles(f.home, { host: 'my-agent' });
    const hostResult = result.results[0];
    assert.equal(hostResult.changed, true);
    assert.ok(hostResult.files.some((item) => item.changed && item.backup));

    const mcp = JSON.parse(fs.readFileSync(path.join(f.myAgent, 'data', 'mcp.json'), 'utf8'));
    assert.ok(mcp.memory, '非受管 memory 条目必须保留');
    assert.equal(mcp['agent-toolkit'].command, process.execPath);
    assert.equal(mcp['agent-toolkit'].workspaceArg, true);
    assert.equal(mcp['agent-toolkit'].args.at(-1).replace(/\\/g, '/').endsWith('/agent-toolkit/src/mcp.mjs'), true);
    assert.ok(mcp['agent-browser']);
    assert.equal(mcp['agent-browser'].args.at(-1).replace(/\\/g, '/').endsWith('/agent-browser/mcp_server.py'), true);
    assert.equal(mcp['agent-browser'].runtime, undefined, 'Host 配置不写 manifest 专用字段');

    const skills = JSON.parse(fs.readFileSync(path.join(f.myAgent, 'data', 'skills.json'), 'utf8'));
    assert.deepEqual(skills.aliases, { old: 'browser' });
    assert.deepEqual(skills.skills, [{ id: 'legacy-one', name: '旧' }]);
    assert.deepEqual(skills.disabled, ['agent-toolkit', 'git-demo']);

    const rules = JSON.parse(fs.readFileSync(path.join(f.myAgent, 'data', 'rules.json'), 'utf8'));
    assert.deepEqual(rules.disabled, ['global/10-second.md', 'legacy/old.md']);

    // 备份可恢复
    const mcpFile = path.join(f.myAgent, 'data', 'mcp.json');
    const backup = hostResult.files.find((item) => item.path === mcpFile).backup;
    assert.ok(backup && fs.existsSync(backup));
    const backupJson = JSON.parse(fs.readFileSync(backup, 'utf8'));
    assert.deepEqual(backupJson, { memory: { transport: 'stdio', command: 'node', args: ['memory.mjs'] } });

    // 再次 sync 无变化，不重复备份
    const second = syncProfiles(f.home, { host: 'my-agent' });
    assert.equal(second.results[0].changed, false);
  } finally {
    delete process.env.MY_AGENT_HOME;
    delete process.env.PI_AGENT_DIR;
  }
});

test('Pi Adapter sync：保留用户 MCP/技能，复制启用技能与 global+hosts/pi 规则，禁用归档不删除', () => {
  const f = fixture();
  process.env.MY_AGENT_HOME = f.myAgent;
  process.env.PI_AGENT_DIR = f.piDir;
  try {
    for (const asset of ['mcp:agent-browser', 'skill:browser', 'skill:agent-toolkit', 'rule:global-00-first', 'rule:hosts-pi-00-host', 'rule:global-10-second']) installByKey(f.home, asset);
    const result = syncProfiles(f.home, { host: 'pi' });
    assert.equal(result.results[0].changed, true);

    const mcp = JSON.parse(fs.readFileSync(path.join(f.piDir, 'mcp.json'), 'utf8'));
    assert.equal(mcp.mcpServers.context7.url, 'https://mcp.context7.com/mcp');
    assert.equal(mcp.mcpServers['agent-browser'].exposure, 'direct');
    assert.equal(mcp.mcpServers['agent-browser'].timeout, 300);
    const browserSkill = path.join(f.piDir, 'skills', 'browser', 'SKILL.md');
    assert.match(fs.readFileSync(browserSkill, 'utf8'), /浏览器正文/);
    assert.equal(fs.existsSync(path.join(f.piDir, 'skills', 'agent-toolkit', 'SKILL.md')), false, '未启用技能不同步');
    assert.equal(fs.existsSync(path.join(f.piDir, 'skills', 'frontend', 'SKILL.md')), true, '用户自带技能保留');
    assert.match(fs.readFileSync(path.join(f.piDir, 'rules', 'global', '00-first.md'), 'utf8'), /第一条/);
    assert.match(fs.readFileSync(path.join(f.piDir, 'rules', 'hosts', 'pi', '00-host.md'), 'utf8'), /pi 规则/);
    assert.equal(fs.existsSync(path.join(f.piDir, 'rules', 'global', '10-second.md')), false);
    const again = syncProfiles(f.home, { host: 'pi' });
    assert.equal(again.results[0].changed, false, '重复 sync 应无变化');

    disableAsset(f.home, 'pi', 'skill', 'browser');
    disableAsset(f.home, 'pi', 'rule', 'global-00-first');
    const result2 = syncProfiles(f.home, { host: 'pi' });
    assert.equal(result2.results[0].changed, true);
    assert.equal(fs.existsSync(path.join(f.piDir, 'skills', 'browser')), false);
    assert.equal(fs.existsSync(path.join(f.piDir, 'skills', 'frontend', 'SKILL.md')), true);
    const archivedSkills = fs.readdirSync(path.join(f.piDir, 'skills', '.agent-config-archive'), { recursive: true });
    assert.ok(archivedSkills.some((item) => String(item).includes('browser')));
    assert.equal(fs.existsSync(path.join(f.piDir, 'rules', 'global', '00-first.md')), false);
    const archivedRules = fs.readdirSync(path.join(f.piDir, 'rules', '.agent-config-archive'), { recursive: true });
    assert.ok(archivedRules.some((item) => String(item).includes('00-first.md')));

    const toolkit = syncProfiles(f.home, { host: 'toolkit' });
    assert.equal(toolkit.results[0].skipped, true);
    assert.match(toolkit.results[0].reason, /不需要|不使用/);
  } finally {
    delete process.env.MY_AGENT_HOME;
    delete process.env.PI_AGENT_DIR;
  }
});

test('doctor 与 enable/disable：检查未知引用、缺失文件与漂移；CLI 可用', () => {
  const f = fixture();
  const run = (args) => spawnSync(process.execPath, [CLI, '--home', f.home, ...args], {
    encoding: 'utf8',
    env: { ...f.env, AGENT_CONFIG_HOME: f.home },
    windowsHide: true,
  });
  try {
    const list = run(['--json', 'list']);
    assert.equal(list.status, 0, list.stderr);
    const listJson = JSON.parse(list.stdout);
    assert.equal(listJson.assets.length, 10);
    assert.ok(listJson.assets.some((item) => item.key === 'mcp:agent-browser' && item.enabledHosts.includes('pi')));

    const install = run(['--json', 'install', 'skill:browser']);
    assert.equal(install.status, 0, install.stderr);
    assert.equal(JSON.parse(install.stdout).status, 'installed');

    const enabled = run(['--json', 'enable', 'my-agent', 'skill:browser']);
    assert.equal(enabled.status, 0, enabled.stderr);
    const profile = loadProfile(f.home, 'my-agent');
    assert.ok(profile.enable.skills.includes('browser'));
    assert.equal(profile.enable.skills.filter((item) => item === 'browser').length, 1);

    // 未知资产引用由 doctor 报错
    const badProfile = loadProfile(f.home, 'my-agent');
    badProfile.enable.skills.push('ghost-skill');
    fs.writeFileSync(path.join(f.home, 'profiles', 'my-agent.json'), JSON.stringify(badProfile, null, 2));
    const doc = doctor({ home: f.home });
    assert.equal(doc.ok, false);
    assert.ok(doc.errors.some((item) => item.code === 'PROFILE_UNKNOWN_ASSET'));
    const cliDoc = run(['doctor']);
    assert.equal(cliDoc.status, 1);

    // 修复并测试 status / dry-run / 实际 sync
    const fixed = loadProfile(f.home, 'my-agent');
    fixed.enable.skills = ['browser'];
    fs.writeFileSync(path.join(f.home, 'profiles', 'my-agent.json'), JSON.stringify(fixed, null, 2));
    for (const asset of ['mcp:agent-toolkit', 'rule:global-00-first', 'rule:hosts-my-agent-00-host']) installByKey(f.home, asset);
    const status = run(['--json', 'status', '--host', 'my-agent']);
    assert.equal(status.status, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).profiles[0].profile.host, 'my-agent');
    const sync = run(['sync', '--host', 'my-agent']);
    assert.equal(sync.status, 0, sync.stderr);
    assert.match(sync.stdout, /my-agent/);
  } finally {
    delete process.env.MY_AGENT_HOME;
    delete process.env.PI_AGENT_DIR;
  }
});

test('doctor 检测缺失安装文件与锁定哈希漂移', () => {
  const f = fixture();
  try {
    installByKey(f.home, 'skill:browser');
    assert.equal(doctor({ home: f.home }).errors.some((item) => item.code === 'ASSET_FILES_MISSING'), false);
    // 修改本地源造成哈希漂移：doctor 警告而不是假装一致
    write(path.join(f.skillsRepo, 'skills', 'browser', 'SKILL.md'), '---\nname: browser\ndescription: x\n---\n\n变了\n');
    const doc = doctor({ home: f.home });
    assert.ok(doc.warnings.some((item) => item.code === 'LOCK_DRIFT'));
    // 制造已安装目录不存在
    const lock = readLock(f.home);
    const key = assetKey({ type: 'skill', id: 'agent-toolkit' });
    lock.assets[key] = { assetId: 'agent-toolkit', type: 'skill', source: lock.assets['skill:browser'].source, installedPath: 'missing/path', commit: null, contentHash: 'x' };
    fs.writeFileSync(path.join(f.home, 'agent-lock.json'), JSON.stringify(lock, null, 2));
    const doc2 = doctor({ home: f.home });
    assert.ok(doc2.errors.some((item) => item.code === 'ASSET_FILES_MISSING'));
  } finally {
    delete process.env.MY_AGENT_HOME;
    delete process.env.PI_AGENT_DIR;
  }
});

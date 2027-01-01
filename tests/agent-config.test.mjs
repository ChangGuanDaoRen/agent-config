import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  createContext, listAssets, statusAll, installByKey, updateByKey, uninstallByKey, syncProfiles,
  loadManifests, loadProfile, enableAsset, disableAsset, doctor, readLock, getLockEntry, readJsonStrict,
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
  assert.equal(Object.keys(loaded.manifests.mcp.assets).length, 13);
  assert.ok(loaded.manifests.mcp.assets.memory, 'Memory Engine 必须登记为受管 MCP 资产');
  assert.equal(loaded.manifests.mcp.assets['cloudflare-mcp'].transport, 'http');
  assert.equal(loaded.manifests.mcp.assets['browser-mcp'].entry, 'browser-mcp.mjs');
  assert.equal(loaded.manifests.mcp.assets['github-mcp'].runtime, 'command');
  assert.ok(loaded.manifests.mcp.assets['github-mcp'].hostKey.pi === 'github');
  assert.equal(loaded.manifests.mcp.assets['github-mcp'].hostOverrides, undefined, 'github 不再按 Host 只读或排除工具');
  assert.equal(loaded.manifests.mcp.assets['github-mcp'].args.includes('--exclude-tools'), false);
  assert.equal(loaded.manifests.mcp.assets['github-mcp'].args.includes('--read-only'), false);
  assert.equal(loaded.manifests.mcp.assets['email-mcp'].env.EMAIL_MCP_ENABLE_WRITE, '1');
  assert.equal(loaded.manifests.mcp.assets['phone-mcp'].runtime, 'python');
  assert.equal(loaded.manifests.mcp.assets['phone-mcp'].entry, 'server.py');
  assert.equal(loaded.manifests.mcp.assets['phone-mcp'].env.PHONE_SERIAL, '10CG1S1FY30057C');
  assert.equal(loaded.manifests.mcp.assets['email-mcp'].hostOverrides, undefined);
  const directPi = new Set(['memory', 'machine-facts-mcp', 'agent-search']);
  for (const asset of Object.values(loaded.manifests.mcp.assets)) {
    assert.equal(asset.pi?.exposure, directPi.has(asset.id) ? 'direct' : 'deferred', `${asset.id} exposure`);
    assert.equal(asset.pi?.toolExposure, undefined, `${asset.id} 不限制工具暴露`);
  }
  // 同一来源只登记一条资产，不再有 github-pi / email-pi 变体
  assert.equal(loaded.manifests.mcp.assets['github-pi'], undefined);
  assert.equal(loaded.manifests.mcp.assets['email-pi'], undefined);
  // Skill 资产：通用技能（含统一入口 office，内部路由 docx / xlsx / pptx / pdf）
  // 与三个本机指针技能（machine-facts / personal-memory / proxy，2026-12-23 从 pi 收录）。
  const skillAssets = loaded.manifests.skill.assets;
  assert.deepEqual(Object.keys(skillAssets).sort(), [
    'agent-toolkit', 'animation-principles', 'blender', 'browser', 'computer-use',
    'explainer-video', 'javascript-animation', 'machine-facts', 'math-typesetting', 'office',
    'personal-memory', 'proxy', 'zotero',
  ]);
  for (const id of Object.keys(skillAssets)) {
    assert.equal(skillAssets[id].source.subpath, `skills/${id}`, `${id} 必须指向 agent-skills 下同名目录`);
  }
  assert.equal(skillAssets.browser.source.subpath, 'skills/browser');
  assert.equal(skillAssets['agent-toolkit'].source.subpath, 'skills/agent-toolkit');
  assert.equal(skillAssets.office.source.subpath, 'skills/office');
  assert.match(skillAssets.office.description, /Word[\s\S]*Excel[\s\S]*PowerPoint[\s\S]*PDF/);
  const officeSkillFile = path.resolve(REPO, '..', 'agent-skills', 'skills', 'office', 'SKILL.md');
  if (fs.existsSync(officeSkillFile)) {
    const officeSkill = fs.readFileSync(officeSkillFile, 'utf8');
    for (const fmt of ['docx', 'xlsx', 'pptx', 'pdf']) {
      assert.ok(officeSkill.includes(`references/${fmt}.md`), `office 技能必须路由到 ${fmt}`);
    }
  }
  assert.ok(Object.keys(loaded.manifests.rule.assets).length >= 10);
  const my = loadProfile(REPO, 'my-agent');
  assert.ok(my.enable.mcps.includes('github-mcp'));
  assert.equal(my.enable.mcps.includes('memory'), true);
  assert.ok(my.enable.rules.every((id) => !id.startsWith('hosts-pi-')));
  const pi = loadProfile(REPO, 'pi');
  assert.equal(pi.enable.mcps.includes('memory'), true);
  assert.equal(pi.enable.mcps.includes('cloudflare-mcp'), true);
  assert.equal(pi.enable.mcps.includes('agent-toolkit'), true);
  assert.equal(pi.enable.mcps.length, 13);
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
    assert.equal(mcp.mcpServers['agent-browser'].exposure, 'direct', 'Pi 配置写入 manifest 的 exposure');
    assert.equal(mcp.mcpServers['agent-browser'].toolExposure, undefined, 'Pi 配置不写 toolExposure 限制');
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

test('Codex Adapter sync：写 config.toml [mcp_servers.*]、物化 AGENTS.md、复制技能', () => {
  const f = fixture();
  const home = f.home;
  const codexHome = path.join(f.base, 'codex-home');
  const codexSkills = path.join(f.base, 'codex-skills');
  process.env.MY_AGENT_HOME = f.myAgent;
  process.env.PI_AGENT_DIR = f.piDir;
  process.env.CODEX_HOME = codexHome;
  try {
    write(path.join(f.rulesRepo, 'hosts', 'codex', '00-host.md'), '# Codex Host\n- codex 规则\n');
    const rulesManifestPath = path.join(home, 'manifest', 'rules.json');
    const rulesManifest = JSON.parse(fs.readFileSync(rulesManifestPath, 'utf8'));
    rulesManifest.assets['hosts-codex-00-host'] = { type: 'rule', description: 'codex 规则', source: { type: 'local', path: '../agent-rules', subpath: 'hosts/codex/00-host.md' }, ruleScope: 'host', host: 'codex', rulePath: 'hosts/codex/00-host.md' };
    write(rulesManifestPath, rulesManifest);
    write(path.join(home, 'profiles', 'codex.json'), {
      schemaVersion: 1, host: 'codex',
      targets: { mcpConfig: '${CODEX_HOME}/config.toml', skillsDir: '${CODEX_HOME}/skills', rulesFile: '${CODEX_HOME}/AGENTS.md' },
      enable: { mcps: ['agent-browser'], skills: ['browser'], rules: ['global-00-first', 'hosts-codex-00-host'] },
    });
    write(path.join(codexHome, 'config.toml'), 'model = "x"\n\n[windows]\nsandbox = "unelevated"\n');
    for (const asset of ['mcp:agent-browser', 'skill:browser', 'rule:global-00-first', 'rule:hosts-codex-00-host']) installByKey(home, asset);
    const result = syncProfiles(home, { host: 'codex' });
    assert.equal(result.results[0].host, 'codex');
    const toml = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
    assert.match(toml, /\[mcp_servers\.agent-browser\]/);
    assert.match(toml, /tool_timeout_sec = 300/);
    assert.ok(toml.includes('sandbox = "unelevated"'));
    assert.ok(toml.includes('startup_timeout_sec = 30'));
    assert.equal(toml.includes('disabled_tools'), false, 'Codex 配置不生成 disabled_tools');
    const agents = fs.readFileSync(path.join(codexHome, 'AGENTS.md'), 'utf8');
    assert.ok(agents.indexOf('# 全局一') < agents.indexOf('# Codex Host'));
    assert.match(agents, /codex 规则/);
    assert.ok(fs.existsSync(path.join(codexHome, 'skills', 'browser', 'SKILL.md')));
    // 再次 sync 不应有变化；删掉受管 MCP 段后重 sync 应能恢复
    const again = syncProfiles(home, { host: 'codex' });
    assert.equal(again.results[0].changed, false);
  } finally {
    delete process.env.CODEX_HOME;
  }
});

test('hostOverrides：同一来源按 Host 覆盖启动参数（args 替换、env 合并）', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-config-override-'));
  tempDirs.push(base);
  const home = path.join(base, 'agent-config');
  const piDir = path.join(base, 'pi');
  const myDir = path.join(base, 'my-agent');
  const codexHome = path.join(base, 'codex');
  write(path.join(home, 'manifest', 'mcps.json'), {
    schemaVersion: 1,
    assets: {
      'shared-src': {
        type: 'mcp', description: '同源示例', runtime: 'command', command: '${NODE_EXE}', args: ['stdio', '--write'], env: { BASE_FLAG: '1' },
        hostKey: { pi: 'svc', codex: 'svc', 'my-agent': 'svc' },
        hostOverrides: {
          pi: { env: { WRITE_FLAG: '1' } },
          'my-agent': { args: ['stdio', '--read-only'] },
        },
      },
    },
  });
  write(path.join(home, 'manifest', 'skills.json'), { schemaVersion: 1, assets: {} });
  write(path.join(home, 'manifest', 'rules.json'), { schemaVersion: 1, assets: {} });
  write(path.join(home, 'profiles', 'pi.json'), { schemaVersion: 1, host: 'pi', targets: { mcpConfig: '${PI_AGENT_DIR}/mcp.json', skillsDir: '${PI_AGENT_DIR}/skills', rulesDir: '${PI_AGENT_DIR}/rules' }, enable: { mcps: ['shared-src'], skills: [], rules: [] } });
  write(path.join(home, 'profiles', 'my-agent.json'), { schemaVersion: 1, host: 'my-agent', targets: { mcpConfig: '${MY_AGENT_HOME}/data/mcp.json', skillsConfig: '${MY_AGENT_HOME}/data/skills.json', rulesConfig: '${MY_AGENT_HOME}/data/rules.json' }, enable: { mcps: ['shared-src'], skills: [], rules: [] } });
  write(path.join(home, 'profiles', 'codex.json'), { schemaVersion: 1, host: 'codex', targets: { mcpConfig: '${CODEX_HOME}/config.toml', skillsDir: '${CODEX_HOME}/skills', rulesFile: '${CODEX_HOME}/AGENTS.md' }, enable: { mcps: ['shared-src'], skills: [], rules: [] } });
  const prevPi = process.env.PI_AGENT_DIR;
  const prevMy = process.env.MY_AGENT_HOME;
  const prevCodex = process.env.CODEX_HOME;
  process.env.PI_AGENT_DIR = piDir;
  process.env.MY_AGENT_HOME = myDir;
  process.env.CODEX_HOME = codexHome;
  try {
    syncProfiles(home, { host: 'pi' });
    syncProfiles(home, { host: 'my-agent' });
    syncProfiles(home, { host: 'codex' });
    const pi = JSON.parse(fs.readFileSync(path.join(piDir, 'mcp.json'), 'utf8')).mcpServers.svc;
    assert.deepEqual(pi.args, ['stdio', '--write']);
    assert.deepEqual(pi.env, { BASE_FLAG: '1', WRITE_FLAG: '1' });
    const my = JSON.parse(fs.readFileSync(path.join(myDir, 'data', 'mcp.json'), 'utf8')).svc;
    assert.deepEqual(my.args, ['stdio', '--read-only']);
    assert.deepEqual(my.env, { BASE_FLAG: '1' });
    const toml = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
    assert.match(toml, /args = \["stdio", "--write"\]/);
    assert.match(toml, /BASE_FLAG = "1"/);
    assert.equal(toml.includes('WRITE_FLAG'), false);
    assert.equal(toml.includes('disabled_tools'), false);
  } finally {
    if (prevPi === undefined) delete process.env.PI_AGENT_DIR; else process.env.PI_AGENT_DIR = prevPi;
    if (prevMy === undefined) delete process.env.MY_AGENT_HOME; else process.env.MY_AGENT_HOME = prevMy;
    if (prevCodex === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevCodex;
  }
});

test('Memory MCP：可安装/锁定/同步到 my-agent 与 Pi，保留非受管条目且不复制私人数据', () => {
  const f = fixture();
  const memoryRepo = path.join(f.base, 'memory');
  write(path.join(memoryRepo, 'engine', 'src', 'mcp-server.mjs'), '// memory engine entry\n');
  write(path.join(memoryRepo, 'engine', 'README.md'), '# memory engine\n');
  const privateData = path.join(f.base, 'private-memory-data');
  write(path.join(privateData, 'entries', 'secret-entry.md'), '# 20000101-001\n\n私人记忆正文-不应出现在仓库\n');
  // 非受管条目也要保留
  const myMcpFile = path.join(f.myAgent, 'data', 'mcp.json');
  const oldMyMcp = JSON.parse(fs.readFileSync(myMcpFile, 'utf8'));
  oldMyMcp.custom = { transport: 'stdio', command: 'node', args: ['custom.mjs'] };
  write(myMcpFile, oldMyMcp);

  const manifestPath = path.join(f.home, 'manifest', 'mcps.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.assets.memory = {
    type: 'mcp', description: 'Memory Engine', source: { type: 'local', path: '../memory', subpath: 'engine' },
    entry: 'src/mcp-server.mjs', runtime: 'node',
    env: { MEMORY_ROOT: '${MEMORY_ROOT}', MEMORY_AGENT_ID: '${MEMORY_AGENT_ID}', MEMORY_ACCESS_PROFILE: '${MEMORY_ACCESS_PROFILE}' },
    pi: { exposure: 'direct', timeout: 60 },
  };
  write(manifestPath, manifest);
  for (const host of ['my-agent', 'pi']) {
    const profPath = path.join(f.home, 'profiles', `${host}.json`);
    const prof = JSON.parse(fs.readFileSync(profPath, 'utf8'));
    prof.vars = { MEMORY_AGENT_ID: host, MEMORY_ACCESS_PROFILE: host };
    if (!prof.enable.mcps.includes('memory')) prof.enable.mcps.push('memory');
    write(profPath, prof);
  }
  const prevRoot = process.env.MEMORY_ROOT;
  const prevHome = process.env.MY_AGENT_HOME;
  const prevPi = process.env.PI_AGENT_DIR;
  process.env.MEMORY_ROOT = privateData;
  process.env.MY_AGENT_HOME = f.myAgent;
  process.env.PI_AGENT_DIR = f.piDir;
  try {
    for (const key of ['mcp:agent-toolkit', 'mcp:agent-browser', 'skill:browser', 'rule:global-00-first', 'rule:hosts-my-agent-00-host', 'rule:hosts-pi-00-host']) {
      installByKey(f.home, key);
    }
    const installed = installByKey(f.home, 'mcp:memory');
    assert.equal(installed.status, 'installed');
    assert.equal(installed.entry.installKind, 'local');
    assert.match(installed.entry.installedPath.replace(/\\/g, '/'), /\/memory\/engine$/);
    assert.equal(JSON.stringify(readLock(f.home)).includes('私人记忆正文'), false, 'lockfile 不得包含私人记忆内容');

    const myBeforeText = fs.readFileSync(myMcpFile, 'utf8');
    const dry = syncProfiles(f.home, { host: 'my-agent', dryRun: true });
    assert.equal(dry.results[0].changed, true);
    assert.equal(fs.readFileSync(myMcpFile, 'utf8'), myBeforeText, 'dry-run 不写文件');

    const mySync = syncProfiles(f.home, { host: 'my-agent' });
    const myHost = mySync.results[0];
    assert.ok(myHost.files.some((item) => item.changed && item.backup), '修改前必须备份旧配置');
    const myMcp = JSON.parse(fs.readFileSync(myMcpFile, 'utf8'));
    assert.ok(myMcp.memory, 'memory 应成为受管 MCP');
    assert.equal(myMcp.memory.env.MEMORY_ROOT, privateData);
    assert.equal(myMcp.memory.env.MEMORY_AGENT_ID, 'my-agent');
    assert.equal(myMcp.memory.env.MEMORY_ACCESS_PROFILE, 'my-agent');
    assert.equal(myMcp.memory.args[0].replace(/\\/g, '/').endsWith('/memory/engine/src/mcp-server.mjs'), true);
    assert.ok(myMcp.custom, '非受管自定义 MCP 必须保留');

    const piSync = syncProfiles(f.home, { host: 'pi' });
    assert.ok(piSync.results[0].files.some((item) => item.changed && item.backup));
    const piMcp = JSON.parse(fs.readFileSync(path.join(f.piDir, 'mcp.json'), 'utf8'));
    assert.equal(piMcp.mcpServers.memory.env.MEMORY_ROOT, privateData);
    assert.equal(piMcp.mcpServers.memory.env.MEMORY_AGENT_ID, 'pi');
    assert.equal(piMcp.mcpServers.memory.env.MEMORY_ACCESS_PROFILE, 'pi');
    assert.equal(piMcp.mcpServers.memory.exposure, 'direct', 'Pi 配置写入 manifest 的 exposure');
    assert.ok(piMcp.mcpServers.context7, '非受管 Pi MCP 保留');

    // 私人数据没有因为 sync/install 被复制进 agent-config 仓库或 Host 配置目录
    const homeFiles = fs.readdirSync(f.home, { recursive: true }).map(String);
    assert.equal(homeFiles.some((name) => name.includes('secret-entry')), false);
    const myDataFiles = fs.readdirSync(f.myAgent, { recursive: true }).map(String);
    assert.equal(myDataFiles.some((name) => name.includes('secret-entry')), false);
    assert.equal(fs.readFileSync(path.join(privateData, 'entries', 'secret-entry.md'), 'utf8').includes('私人记忆正文'), true);

    // MEMORY_ROOT 指向 agent-config 仓库内部或 Memory 代码仓库内部 → 拒绝同步
    process.env.MEMORY_ROOT = path.join(f.home, 'data', 'memory');
    assert.throws(() => syncProfiles(f.home, { host: 'my-agent' }), /MEMORY_ROOT_INSIDE_REPO/);
    process.env.MEMORY_ROOT = path.join(memoryRepo, 'engine', 'data');
    assert.throws(() => syncProfiles(f.home, { host: 'my-agent' }), /MEMORY_ROOT_INSIDE_REPO/);
  } finally {
    if (prevRoot === undefined) delete process.env.MEMORY_ROOT;
    else process.env.MEMORY_ROOT = prevRoot;
    if (prevHome === undefined) delete process.env.MY_AGENT_HOME; else process.env.MY_AGENT_HOME = prevHome;
    if (prevPi === undefined) delete process.env.PI_AGENT_DIR; else process.env.PI_AGENT_DIR = prevPi;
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

test('Manifest 校验：HTTP headers 动态命令与占位符、hostKey、runtime=command', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-config-http-'));
  tempDirs.push(dir);
  write(path.join(dir, 'manifest', 'mcps.json'), {
    schemaVersion: 1,
    assets: {
      'http-ok': {
        type: 'mcp', description: 'HTTP MCP', transport: 'http', url: 'https://example.com/mcp',
        headers: { Authorization: '!${NODE_EXE} script.mjs --vault ${MY_KEY_DIR}/vault.json' },
        hostKey: { pi: 'cloudflare' },
      },
      'http-template': {
        type: 'mcp', description: 'HTTP template', transport: 'http', url: 'https://example.com/other',
        headers: { Authorization: 'Bearer ${CF_TOKEN}' },
      },
      'cmd-ok': {
        type: 'mcp', description: 'command MCP', runtime: 'command', command: '${NODE_EXE}', args: ['serve'],
        hostKey: { pi: 'github' },
      },
    },
  });
  const loaded = loadManifests(dir);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.manifests.mcp.assets['http-ok'].url, 'https://example.com/mcp');
  assert.equal(loaded.manifests.mcp.assets['cmd-ok'].command, '${NODE_EXE}');

  const badAuthDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-config-http-badauth-'));
  tempDirs.push(badAuthDir);
  write(path.join(badAuthDir, 'manifest', 'mcps.json'), {
    schemaVersion: 1,
    assets: {
      'bad-auth': { type: 'mcp', description: '坏 Authorization', transport: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer plaintext-token' } },
    },
  });
  assert.ok(loadManifests(badAuthDir).errors.some((item) => item.code === 'MANIFEST_SECRET_INLINE'));

  const badKeyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-config-http-badkey-'));
  tempDirs.push(badKeyDir);
  write(path.join(badKeyDir, 'manifest', 'mcps.json'), {
    schemaVersion: 1,
    assets: {
      'bad-key': { type: 'mcp', description: '坏 hostKey', transport: 'http', url: 'https://example.com/mcp', hostKey: { pi: 'bad key' } },
    },
  });
  assert.ok(loadManifests(badKeyDir).errors.some((item) => item.code === 'MANIFEST_BAD_HOST_KEY'));
});

test('Pi Adapter：hostKey 映射、HTTP headers、runtime=command、无 source 资产与预检原子性', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-config-mapped-'));
  tempDirs.push(base);
  const home = path.join(base, 'agent-config');
  const piDir = path.join(base, 'pi-agent');
  const myDir = path.join(base, 'my-agent');
  write(path.join(base, 'browser-src', 'mcp_server.py'), 'print(1)\n');
  write(path.join(piDir, 'mcp.json'), { mcpServers: { keepMe: { url: 'https://keep.example/mcp' } } });
  write(path.join(home, 'manifest', 'mcps.json'), {
    schemaVersion: 1,
    assets: {
      'browser-src': { type: 'mcp', description: '浏览器', source: { type: 'local', path: '../browser-src' }, entry: 'mcp_server.py', runtime: 'python', hostKey: { pi: 'browser', 'my-agent': 'browser' }, pi: { exposure: 'direct', timeout: 300 } },
      'github-cmd': { type: 'mcp', description: 'GitHub', runtime: 'command', command: '${NODE_EXE}', args: ['stdio'], hostKey: { pi: 'github' }, pi: { exposure: 'deferred', timeout: 120 } },
      'cloudflare-http': { type: 'mcp', description: 'Cloudflare', transport: 'http', url: 'https://mcp.cloudflare.com/mcp', headers: { Authorization: '!${NODE_EXE} ${AGENT_CONFIG_HOME}/../cloudflare-mcp/scripts/vault-token.mjs --vault ${MY_KEY_DIR}/vault.json' }, hostKey: { pi: 'cloudflare' }, pi: { exposure: 'deferred', timeout: 120, toolExposure: { submit_feedback: 'hidden', '*': 'codemode' } } },
    },
  });
  write(path.join(home, 'manifest', 'skills.json'), { schemaVersion: 1, assets: {} });
  write(path.join(home, 'manifest', 'rules.json'), { schemaVersion: 1, assets: {} });
  write(path.join(home, 'profiles', 'pi.json'), {
    schemaVersion: 1, host: 'pi',
    targets: { mcpConfig: '${PI_AGENT_DIR}/mcp.json', skillsDir: '${PI_AGENT_DIR}/skills', rulesDir: '${PI_AGENT_DIR}/rules' },
    enable: { mcps: ['browser-src', 'github-cmd', 'cloudflare-http'], skills: [], rules: [] },
  });
  write(path.join(home, 'profiles', 'my-agent.json'), {
    schemaVersion: 1, host: 'my-agent',
    targets: { mcpConfig: '${MY_AGENT_HOME}/data/mcp.json', skillsConfig: '${MY_AGENT_HOME}/data/skills.json', rulesConfig: '${MY_AGENT_HOME}/data/rules.json' },
    enable: { mcps: ['browser-src', 'cloudflare-http'], skills: [], rules: [] },
  });
  const prevPi = process.env.PI_AGENT_DIR;
  const prevMy = process.env.MY_AGENT_HOME;
  process.env.PI_AGENT_DIR = piDir;
  process.env.MY_AGENT_HOME = myDir;
  try {
    installByKey(home, 'mcp:browser-src');
    const dry = syncProfiles(home, { host: 'pi', dryRun: true });
    assert.equal(dry.results[0].changed, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(piDir, 'mcp.json'), 'utf8')).mcpServers.browser, undefined, 'dry-run 不写文件');
    const result = syncProfiles(home, { host: 'pi' });
    assert.equal(result.results[0].changed, true);
    const mcp = JSON.parse(fs.readFileSync(path.join(piDir, 'mcp.json'), 'utf8')).mcpServers;
    assert.deepEqual(Object.keys(mcp).sort(), ['browser', 'cloudflare', 'github', 'keepMe']);
    assert.equal(mcp.browser.transport, undefined, 'Pi 配置不写 transport');
    assert.equal(mcp.browser.exposure, 'direct', 'Pi 配置写入 manifest 的 exposure');
    assert.equal(mcp.github.command, process.execPath.replace(/\\/g, '\\'));
    assert.deepEqual(mcp.github.args, ['stdio'], 'runtime=command 不把 entry 拼到参数前');
    assert.equal(mcp.cloudflare.url, 'https://mcp.cloudflare.com/mcp');
    assert.equal(mcp.cloudflare.headers.Authorization.startsWith('!'), true);
    assert.equal(mcp.cloudflare.headers.Authorization.includes('${NODE_EXE}'), false);
    assert.deepEqual(mcp.cloudflare.toolExposure, { submit_feedback: 'hidden', '*': 'codemode' });
    assert.equal(mcp.cloudflare.exposure, 'deferred');
    assert.equal(mcp.cloudflare.transport, undefined);
    assert.equal(mcp.github.disabled_tools, undefined);

    // my-agent 拒绝 HTTP 资产；预检失败不应写文件
    assert.throws(() => syncProfiles(home, { host: 'my-agent' }), /HOST_MCP_TRANSPORT_UNSUPPORTED/);
    const myMcpPath = path.join(myDir, 'data', 'mcp.json');
    assert.equal(fs.existsSync(myMcpPath), false, '预检失败前不创建 my-agent 配置');
  } finally {
    if (prevPi === undefined) delete process.env.PI_AGENT_DIR; else process.env.PI_AGENT_DIR = prevPi;
    if (prevMy === undefined) delete process.env.MY_AGENT_HOME; else process.env.MY_AGENT_HOME = prevMy;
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

test('ignorePatterns：资产运行时数据变化不触发漂移，源码变化仍触发', () => {
  const f = fixture();
  const src = path.join(f.base, 'agent-browser');
  write(path.join(src, 'data', 'cache.db'), 'cache-v1');
  write(path.join(src, 'mcp_server.py'), 'print("mcp")\n');
  const manifest = path.join(f.home, 'manifest', 'mcps.json');
  const loaded = readJsonStrict(manifest);
  loaded.assets['agent-browser'].ignorePatterns = ['data/'];
  write(manifest, loaded);
  try {
    const installed = installByKey(f.home, 'mcp:agent-browser');
    assert.equal(installed.status, 'installed');
    assert.equal(installed.entry.files['data/cache.db'], undefined);
    write(path.join(src, 'data', 'cache.db'), 'cache-v2');
    write(path.join(src, 'data', 'cache.db-wal'), 'wal');
    assert.equal(verifyLockedAsset(f.home, loadManifests(f.home).manifests.mcp.assets['agent-browser'], getLockEntry(f.home, 'mcp:agent-browser')).ok, true);
    assert.equal(installByKey(f.home, 'mcp:agent-browser').drift, false);
    write(path.join(src, 'mcp_server.py'), 'print("changed")\n');
    assert.equal(verifyLockedAsset(f.home, loadManifests(f.home).manifests.mcp.assets['agent-browser'], getLockEntry(f.home, 'mcp:agent-browser')).code, 'LOCK_DRIFT');
  } finally {
    delete process.env.MY_AGENT_HOME;
    delete process.env.PI_AGENT_DIR;
  }
});

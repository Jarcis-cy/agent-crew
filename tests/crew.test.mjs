// agent-crew 的离线回归测试：只用 Node 自带的 node:test，只在临时目录里操作。
// 运行：node --test tests/crew.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CREW = path.join(REPO, 'scripts', 'crew.mjs');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-test-'));
const ROSTER_START = '<!-- crew:roster:start -->';
const ROSTER_END = '<!-- crew:roster:end -->';
const MANUAL_START = '<!-- crew:manual:start -->';
const MANUAL_END = '<!-- crew:manual:end -->';
const MANUAL_PLACEHOLDER =
  '（在这里用大白话写这个项目绝对不能踩的坑，一条一行。脚本刷新速览时原样保留这一块，其它部分会重写。）';
const DEFAULT_MANUAL = `## 核心红线（人工维护）\n\n${MANUAL_PLACEHOLDER}\n`;

test.after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 工具

function newDir(prefix) {
  return fs.mkdtempSync(path.join(TMP_ROOT, `${prefix}-`));
}

function run(args) {
  const result = spawnSync(process.execPath, [CREW, ...args], { encoding: 'utf8' });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function ok(result) {
  assert.equal(result.code, 0, `期望成功，实际退出码 ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  return result;
}

function fails(result, pattern) {
  assert.notEqual(result.code, 0, `期望失败，实际成功了\nstdout:\n${result.stdout}`);
  if (pattern) assert.match(result.stderr, pattern);
  return result;
}

function init(dir, name = '测试项目', extra = []) {
  return ok(run(['init', '--project', dir, '--name', name, ...extra]));
}

function addRole(dir, slug, title, scope) {
  return ok(run(['role', 'add', '--project', dir, slug, '--title', title, '--scope', scope]));
}

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function write(file, text) {
  fs.writeFileSync(file, text);
}

const team = (dir, ...parts) => path.join(dir, '.team', ...parts);

function tree(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    out.push(path.relative(base, full) + (entry.isDirectory() ? '/' : ''));
    if (entry.isDirectory()) out.push(...tree(full, base));
  }
  return out.sort();
}

function charCount(text) {
  return [...text].length;
}

// 把角色的 STATE.md 换成「第一个二级标题下有若干在办事项」的样子
function withState(dir, slug, items, extraSections = true) {
  const tail = extraSections ? '\n## 卡点\n\n- 这条是卡点，不该进速览\n' : '';
  write(
    team(dir, 'roles', slug, 'STATE.md'),
    `# ${slug}：当前状态\n\n## 在办事项\n\n${items.map((item) => `- ${item}`).join('\n')}\n${tail}`,
  );
}


function withManual(dir, ...lines) {
  const file = team(dir, 'BRIEF.md');
  write(file, read(file).replace(`${MANUAL_PLACEHOLDER}\n`, lines.map((line) => `${line}\n`).join('')));
  return read(file);
}

function longItem(index) {
  return `第 ${index} 件很长的在办事项：${'这一条写得很完整，交代了背景、现在到哪一步、下一步等谁，以及为什么这么安排。'.repeat(4)}`;
}

// 建符号链接；系统不让建（例如 Windows 没开开发者模式）就让测试跳过
function symlink(target, link, t) {
  try {
    fs.symlinkSync(target, link);
  } catch (error) {
    t.skip(`这台机器不能建符号链接（${error.code}），跳过`);
    return false;
  }
  return true;
}


for (const [label, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
  test(`名册标记：连续新增和归档保留一对标记及区外字节（${label}）`, () => {
    const dir = newDir(`roster-${label}`);
    init(dir);
    const file = team(dir, 'TEAM.md');
    const original = read(file).replaceAll('\n', eol).replace(/(?:\r?\n)$/, '');
    const startLine = `  ${ROSTER_START} \t${eol}`;
    const endLine = `\t${ROSTER_END}  `;
    const customized = `手写前文${eol}${original}`
      .replace(`${ROSTER_START}${eol}`, startLine)
      .replace(ROSTER_END, endLine) + `${eol}手写尾文（无末尾换行）`;
    write(file, customized);
    const prefix = customized.slice(0, customized.indexOf(startLine) + startLine.length);
    const suffix = customized.slice(customized.indexOf(endLine));

    function verify(expected) {
      const actual = read(file);
      assert.equal(actual.split(ROSTER_START).length - 1, 1);
      assert.equal(actual.split(ROSTER_END).length - 1, 1);
      assert.ok(actual.startsWith(prefix));
      assert.ok(actual.endsWith(suffix));
      const body = actual.slice(prefix.length, actual.length - suffix.length);
      assert.ok(body.endsWith(eol));
      assert.equal(body.replaceAll(eol, '').includes('\n'), false);
      assert.equal(body.replaceAll(eol, '').includes('\r'), false);
      for (const [slug, title, scope] of [['alpha', '甲', '甲职责'], ['beta', '乙', '乙职责']]) {
        assert.equal(body.includes(`| \`${slug}\` | ${title} | ${scope} |`), expected.includes(slug));
      }
    }

    verify([]);
    addRole(dir, 'alpha', '甲', '甲职责');
    verify(['alpha']);
    addRole(dir, 'beta', '乙', '乙职责');
    verify(['alpha', 'beta']);
    ok(run(['role', 'archive', '--project', dir, 'alpha']));
    verify(['beta']);
  });
}
// ---------------------------------------------------------------- init

test('init：重复执行不覆写、不改 project_id；换项目名或领域报冲突且不重置', () => {
  const dir = newDir('init');
  const first = init(dir, '结算系统重构', ['--domain', 'software']);
  assert.match(first.stdout, /已在 .* 建队/);
  const manifest = JSON.parse(read(team(dir, 'manifest.json')));
  assert.equal(manifest.schema_version, 1);
  assert.equal(manifest.project_name, '结算系统重构');
  assert.equal(manifest.domain, 'software');
  assert.match(manifest.project_id, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.ok(manifest.created_at.endsWith('Z') && !Number.isNaN(Date.parse(manifest.created_at)));

  // 只建三个文件，不预建角色、inbox、FACTS
  assert.deepEqual(fs.readdirSync(team(dir)).sort(), ['BRIEF.md', 'TEAM.md', 'manifest.json']);
  const teamText = read(team(dir, 'TEAM.md'));
  assert.ok(teamText.includes(`${ROSTER_START}\n（暂无角色`));
  assert.ok(read(team(dir, 'BRIEF.md')).includes(`${MANUAL_START}\n${DEFAULT_MANUAL}${MANUAL_END}`));
  assert.ok(charCount(read(team(dir, 'BRIEF.md'))) <= 2000);
  assert.doesNotMatch(read(team(dir, 'BRIEF.md')), /目标：/, 'TEAM.md 里的占位文案不会被当成项目目标');

  // 人工在标记之外写的注记
  write(team(dir, 'TEAM.md'), teamText.replace('## 写入边界补充', '## 写入边界补充\n\n（手写注记：谁也别动 accounts/ 目录。）'));
  const briefBefore = read(team(dir, 'BRIEF.md'));
  const second = init(dir, '结算系统重构', ['--domain', 'software']);
  assert.match(second.stdout, /已经建过队.*没有改动任何文件/);
  assert.deepEqual(JSON.parse(read(team(dir, 'manifest.json'))), manifest);
  assert.ok(read(team(dir, 'TEAM.md')).includes('（手写注记：谁也别动 accounts/ 目录。）'));
  assert.equal(read(team(dir, 'BRIEF.md')), briefBefore);

  // 换名字、换领域都是冲突，原样不动
  fails(run(['init', '--project', dir, '--name', '另一个项目']), /「结算系统重构」.*和这次传入的「另一个项目」.*不一致/);
  fails(run(['init', '--project', dir, '--name', '结算系统重构', '--domain', 'research']), /不一致/);
  assert.deepEqual(JSON.parse(read(team(dir, 'manifest.json'))), manifest);

  // 领域默认 custom；非法领域被拒绝
  const plain = newDir('plain');
  init(plain, '随手记');
  assert.equal(JSON.parse(read(team(plain, 'manifest.json'))).domain, 'custom');
  fails(run(['init', '--project', newDir('bad'), '--name', 'x', '--domain', 'Software']), /--domain「Software」不能用/);

  // 项目目录不存在时不替用户新建
  const missing = path.join(dir, '不存在');
  fails(run(['init', '--project', missing, '--name', 'x']), /项目目录不存在/);
  assert.ok(!fs.existsSync(missing));
});

test('init --link-agents-md：只在末尾追加两行一次；默认不碰根 AGENTS.md；AGENTS.md 是符号链接时拒绝且不建队', (t) => {
  const dir = newDir('link');
  const agents = path.join(dir, 'AGENTS.md');
  const original = '# 我的施工指南\n\n不要动 legacy/ 目录。'; // 故意不带结尾换行
  write(agents, original);
  init(dir);
  assert.equal(read(agents), original, '不带开关时不碰根 AGENTS.md');

  const linked = init(dir, '测试项目', ['--link-agents-md']);
  assert.match(linked.stdout, /追加两行速览引导/);
  const after = read(agents);
  assert.ok(after.startsWith(original), '原有内容逐字保留');
  assert.ok(after.includes('不要动 legacy/ 目录。\n\n## 项目团队速览\n'), '追加前补了空行');
  assert.ok(after.endsWith('## 项目团队速览\n开始本项目工作前，请先阅读 `.team/BRIEF.md` 了解当前重点与避坑事项。\n'));

  const again = init(dir, '测试项目', ['--link-agents-md']);
  assert.match(again.stdout, /未重复追加/);
  assert.equal(read(agents), after);
  assert.equal(after.split('## 项目团队速览').length - 1, 1);

  // 根目录原本没有 AGENTS.md：新建，里面只有这两行
  const fresh = newDir('fresh');
  init(fresh, '测试项目', ['--link-agents-md']);
  assert.equal(
    read(path.join(fresh, 'AGENTS.md')),
    '## 项目团队速览\n开始本项目工作前，请先阅读 `.team/BRIEF.md` 了解当前重点与避坑事项。\n',
  );

  // 根 AGENTS.md 是符号链接：拒绝，而且连 .team 都不建
  const outside = newDir('outside');
  const real = path.join(outside, 'AGENTS.md');
  write(real, '外面的原文件\n');
  const linkedDir = newDir('linked');
  if (!symlink(real, path.join(linkedDir, 'AGENTS.md'), t)) return;
  fails(run(['init', '--project', linkedDir, '--name', 'x', '--link-agents-md']), /项目根 AGENTS\.md.*符号链接/);
  assert.equal(read(real), '外面的原文件\n');
  assert.ok(!fs.existsSync(team(linkedDir)));
});

test('init --with-memloom：只在显式开关时幂等维护 .team/.gitignore 的 /.mind.db*；老项目可以补开，原有内容、行尾和 project_id 不动；链接或目录先拒绝；不带开关连看都不看', (t) => {
  // 不带开关：还是只有三个文件；.gitignore 不出现，已有的 .mind.db 也不碰
  const plain = newDir('plain-db');
  init(plain, '随手记');
  assert.deepEqual(fs.readdirSync(team(plain)).sort(), ['BRIEF.md', 'TEAM.md', 'manifest.json']);
  write(team(plain, '.mind.db'), '假装是个数据库');
  init(plain, '随手记');
  assert.equal(read(team(plain, '.mind.db')), '假装是个数据库');
  assert.ok(!fs.existsSync(team(plain, '.gitignore')));

  // 建队时带开关：多出第四个文件，里面有一行 /.mind.db*
  const dir = newDir('with-db');
  const first = init(dir, '科技短视频系列', ['--domain', 'short-video', '--with-memloom']);
  assert.match(first.stdout, /- \.team\/\.gitignore（\/\.mind\.db\*：memloom 的本地记忆库不进 Git）/);
  assert.match(first.stderr, /不安装、不调用 memloom，也不读写 \.mind\.db/);
  assert.deepEqual(fs.readdirSync(team(dir)).sort(), ['.gitignore', 'BRIEF.md', 'TEAM.md', 'manifest.json']);
  const fresh = read(team(dir, '.gitignore'));
  assert.ok(fresh.endsWith('\n/.mind.db*\n'), '规则独占一行，前面是说明');
  const manifestBefore = read(team(dir, 'manifest.json'));

  // 重复带开关：幂等，一个字节不改，输出如实说「没改动」
  const again = init(dir, '科技短视频系列', ['--domain', 'short-video', '--with-memloom']);
  assert.match(again.stdout, /这次没有改动任何文件。\n- \.team\/\.gitignore 里已经有 \/\.mind\.db\* 这一行，未改动/);
  assert.equal(read(team(dir, '.gitignore')), fresh);
  assert.equal(read(team(dir, 'manifest.json')), manifestBefore);

  // 不带开关建的旧项目之后补开：只在末尾追加，原有内容和 CRLF 行尾不动，project_id 不变
  const old = newDir('old-db');
  init(old, '结算系统重构', ['--domain', 'software']);
  write(team(old, '.gitignore'), '# 我自己的规则\r\nnode_modules/\r\n');
  const projectId = JSON.parse(read(team(old, 'manifest.json'))).project_id;
  const late = init(old, '结算系统重构', ['--domain', 'software', '--with-memloom']);
  assert.match(late.stdout, /已经建过队（project_id：[0-9a-f-]+）。\n- \.team\/\.gitignore：原有内容未动，只在末尾补上 \/\.mind\.db\* 这一行/);
  const appended = read(team(old, '.gitignore'));
  assert.ok(appended.startsWith('# 我自己的规则\r\nnode_modules/\r\n'), '原有内容逐字节保留');
  assert.ok(appended.endsWith('\r\n/.mind.db*\r\n'), '追加的部分跟随 CRLF');
  assert.equal(appended.split('\r\n').length - 1, appended.split('\n').length - 1, '没有混进 LF 行尾');
  assert.equal(JSON.parse(read(team(old, 'manifest.json'))).project_id, projectId);

  // 旧项目根本没有 .gitignore：新建一个；原文件末尾没有换行：先补一个换行再追加
  const none = newDir('no-gitignore');
  init(none, '没有忽略文件');
  assert.match(init(none, '没有忽略文件', ['--with-memloom']).stdout, /- \.team\/\.gitignore：新建，写入 \/\.mind\.db\* 这一行/);
  assert.equal(read(team(none, '.gitignore')), fresh);
  const noEol = newDir('no-eol');
  init(noEol, '没有结尾换行');
  write(team(noEol, '.gitignore'), '*.log');
  init(noEol, '没有结尾换行', ['--with-memloom']);
  assert.equal(read(team(noEol, '.gitignore')), `*.log\n${fresh}`);

  // 已经有这一行（前后有别的内容、行尾带空格也算）：什么都不动
  const has = newDir('has-rule');
  init(has, '已有规则');
  const mine = 'dist/\n/.mind.db*   \n.env\n';
  write(team(has, '.gitignore'), mine);
  assert.match(init(has, '已有规则', ['--with-memloom']).stdout, /这次没有改动任何文件。/);
  assert.equal(read(team(has, '.gitignore')), mine);

  // 名字或领域对不上的旧项目：先报冲突，.gitignore 一个字节不动
  fails(run(['init', '--project', old, '--name', '别的项目', '--with-memloom']), /不一致/);
  assert.equal(read(team(old, '.gitignore')), appended);

  // .team/.gitignore 是符号链接：拒绝，链接目标不被写入；不带开关的 init 不看这个文件，照常幂等
  const outside = newDir('outside-gitignore');
  const real = path.join(outside, '.gitignore');
  write(real, '外面的原文件\n');
  const linked = newDir('linked-gitignore');
  init(linked, '链接');
  if (symlink(real, team(linked, '.gitignore'), t)) {
    const result = fails(run(['init', '--project', linked, '--name', '链接', '--with-memloom']), /\.team\/\.gitignore.*符号链接/);
    assert.equal(result.stdout, '', '拒绝时不输出成功信息');
    assert.equal(read(real), '外面的原文件\n');
    assert.match(init(linked, '链接').stdout, /这次没有改动任何文件/);
    assert.equal(read(real), '外面的原文件\n');
    fs.unlinkSync(team(linked, '.gitignore'));
  }

  // .team/.gitignore 是目录：同样拒绝，不把它当文件覆盖
  const asDir = newDir('dir-gitignore');
  init(asDir, '目录');
  fs.mkdirSync(team(asDir, '.gitignore'));
  fails(run(['init', '--project', asDir, '--name', '目录', '--with-memloom']), /\.team\/\.gitignore.*不是普通文件.*未改动任何文件/);
  assert.ok(fs.statSync(team(asDir, '.gitignore')).isDirectory());

  // 开关后面跟了值：用法错误，不建队；和 --link-agents-md 一起用没问题
  const valued = newDir('valued');
  assert.equal(run(['init', '--project', valued, '--name', 'x', '--with-memloom=false']).code, 2);
  assert.ok(!fs.existsSync(team(valued)));
  const both = newDir('both');
  init(both, '两个开关', ['--link-agents-md', '--with-memloom']);
  assert.ok(fs.existsSync(path.join(both, 'AGENTS.md')));
  assert.ok(fs.existsSync(team(both, '.gitignore')));
});

test('项目级手艺 .team/CRAFT.md：有才读，标「★」的条目排在 FACTS 红线之后、各角色手艺之前并共用 15 条；没有这个文件时速览与自检一字不差；check 只在存在时查条数和形态', (t) => {
  const dir = newDir('craft');
  init(dir, '内容策划', ['--domain', 'research']);
  addRole(dir, 'researcher', '资料检索', '负责找资料');
  addRole(dir, 'writer', '主笔', '负责写稿');
  write(team(dir, 'FACTS.md'), '# 项目公共事实\n\n- FACT-1【红线】2026-11-21 所有数字必须带口径（analyst 维护）\n');
  write(team(dir, 'roles', 'writer', 'CRAFT.md'), '# 手艺\n\n- ★ 角色的标星手艺。\n');
  const before = ok(run(['brief', '--project', dir])).stdout;
  const plainCheck = run(['check', '--project', dir]);
  assert.equal(plainCheck.code, 0);
  assert.doesNotMatch(plainCheck.stdout, /项目级/, '没有 .team/CRAFT.md 时不提它');
  assert.doesNotMatch(plainCheck.stdout + plainCheck.stderr, /memloom/i, '自检不报 memloom 就绪之类的话');

  // 手写普通条、标星条、续行和注释块并存：只有标星的那一行进速览
  write(
    team(dir, 'CRAFT.md'),
    ['# 项目手艺', '', '<!-- memloom:start -->', '- ★ 项目的标星手艺。', '  这是续行，不进速览。', '<!-- memloom:end -->', '- 手写的普通条目，不进速览。', ''].join('\n'),
  );
  const preview = ok(run(['brief', '--project', dir])).stdout;
  assert.match(preview, /## 避坑红线（自动汇总）\n\n- 【FACT-1】2026-11-21 所有数字必须带口径（analyst 维护）\n- 【项目手艺】项目的标星手艺。\n- 【主笔的手艺】角色的标星手艺。\n/);
  assert.doesNotMatch(preview, /普通条目|续行|memloom/);
  assert.equal(preview.replace('\n- 【项目手艺】项目的标星手艺。', ''), before, '除了多出来的那一条红线，速览其余部分一字不差');
  ok(run(['brief', '--project', dir, '--write']));
  assert.equal(read(team(dir, 'BRIEF.md')), preview);
  assert.ok(charCount(preview) <= 2000);
  const craftCheck = run(['check', '--project', dir]);
  assert.equal(craftCheck.code, 0);
  assert.match(craftCheck.stdout, /- CRAFT\.md（项目级）：2 条手艺（硬上限 40）/);

  // 15 条是三处共用的：13 条事实红线 + 3 条项目手艺 + 2 条角色手艺，只放得下前 15 条
  const many = newDir('craft-many');
  init(many, '很多红线');
  addRole(many, 'writer', '主笔', '负责写稿');
  write(team(many, 'FACTS.md'), `${Array.from({ length: 13 }, (_, i) => `- FACT-${i + 1}【红线】2026-11-21 第 ${i + 1} 条红线。`).join('\n')}\n`);
  write(team(many, 'CRAFT.md'), '- ★ 项目手艺一\n- ★ 项目手艺二\n- ★ 项目手艺三\n');
  write(team(many, 'roles', 'writer', 'CRAFT.md'), '- ★ 角色手艺一\n- ★ 角色手艺二\n');
  const text = ok(run(['brief', '--project', many])).stdout;
  const red = text.slice(text.indexOf('## 避坑红线（自动汇总）'));
  assert.match(red, /- 【FACT-13】2026-11-21 第 13 条红线。\n- 【项目手艺】项目手艺一\n- 【项目手艺】项目手艺二\n/);
  assert.doesNotMatch(red, /项目手艺三|角色手艺/);

  // 超过 40 条硬上限：check 报问题
  write(team(dir, 'CRAFT.md'), `# 太多\n\n${Array.from({ length: 41 }, (_, i) => `- 第 ${i + 1} 条`).join('\n')}\n`);
  const over = run(['check', '--project', dir]);
  assert.equal(over.code, 1);
  assert.match(over.stdout, /\.team\/CRAFT\.md 有 41 条手艺，超过硬上限 40 条；请淘汰过时项或把同类手艺合并。/);

  // 符号链接：brief 两种模式都在读之前拒绝、BRIEF 不更新，也不顺着链接读到外面的内容；check 报问题
  const outside = newDir('craft-outside');
  write(path.join(outside, 'CRAFT.md'), '- ★ 项目外的秘密手艺\n');
  fs.rmSync(team(dir, 'CRAFT.md'));
  if (symlink(path.join(outside, 'CRAFT.md'), team(dir, 'CRAFT.md'), t)) {
    const briefBefore = read(team(dir, 'BRIEF.md'));
    for (const args of [['brief', '--project', dir], ['brief', '--project', dir, '--write']]) {
      const result = fails(run(args), /\.team\/CRAFT\.md.*符号链接/);
      assert.doesNotMatch(result.stdout + result.stderr, /项目外的秘密/);
    }
    assert.equal(read(team(dir, 'BRIEF.md')), briefBefore, 'BRIEF.md 没有被更新');
    const linked = run(['check', '--project', dir]);
    assert.equal(linked.code, 1);
    assert.match(linked.stdout, /\.team\/CRAFT\.md 是符号链接。/);
    assert.doesNotMatch(linked.stdout + linked.stderr, /项目外的秘密/);
    fs.unlinkSync(team(dir, 'CRAFT.md'));
  }

  // 目录：brief 拒绝，check 报问题
  fs.mkdirSync(team(dir, 'CRAFT.md'));
  fails(run(['brief', '--project', dir]), /\.team\/CRAFT\.md 不是普通文件/);
  assert.match(fails(run(['check', '--project', dir])).stdout, /\.team\/CRAFT\.md 不是普通文件（是目录或其它特殊文件）。/);
});

// ---------------------------------------------------------------- role

test('role add / role list / check：软件研发和短视频两个项目各建各的班底，互不影响', () => {
  const soft = newDir('soft');
  init(soft, '订单中台', ['--domain', 'software']);
  addRole(soft, 'backend', '后端', '负责订单接口和数据库');
  addRole(soft, 'qa', '测试', '负责回归和验收');
  const video = newDir('video');
  init(video, '科技短视频系列', ['--domain', 'short-video']);
  addRole(video, 'scriptwriter', '编剧', '负责选题和脚本');
  addRole(video, 'director', '导演', '负责分镜和画面把控');

  assert.match(
    ok(run(['role', 'list', '--project', soft])).stdout,
    /「订单中台」共有 2 个角色：\n- backend  后端：负责订单接口和数据库\n- qa  测试：负责回归和验收\n/,
  );
  assert.match(ok(run(['role', 'list', '--project', video])).stdout, /- scriptwriter  编剧：负责选题和脚本\n- director  导演：负责分镜和画面把控/);
  assert.ok(!read(team(video, 'TEAM.md')).includes('backend'), '短视频项目的名册里没有软件项目的角色');

  // 角色文件只建 ROLE.md 和 STATE.md，ROLE.md 里带着职责
  assert.deepEqual(fs.readdirSync(team(soft, 'roles', 'backend')).sort(), ['ROLE.md', 'STATE.md']);
  assert.ok(read(team(soft, 'roles', 'backend', 'ROLE.md')).includes('- 职责范围：负责订单接口和数据库'));
  assert.ok(read(team(soft, 'roles', 'backend', 'STATE.md')).includes('## 在办事项'));

  // 相同角色重复申请：不覆盖旧状态，名册不重复，标记外的手写内容保留
  const teamFile = team(soft, 'TEAM.md');
  write(teamFile, read(teamFile).replace('## 写入边界补充', '## 写入边界补充\n\n（手写：backend 不许改 frontend/）'));
  const customState = '# 后端：当前状态\n\n## 在办事项\n\n- 我手写的状态\n';
  write(team(soft, 'roles', 'backend', 'STATE.md'), customState);
  const repeated = addRole(soft, 'backend', '后端', '负责订单接口和数据库');
  assert.match(repeated.stdout, /STATE\.md（已存在，保留原来的状态）/);
  assert.match(repeated.stdout, /名册里本来就有它，没有重复登记/);
  assert.equal(read(team(soft, 'roles', 'backend', 'STATE.md')), customState);
  assert.equal(read(teamFile).split('| `backend` |').length - 1, 1);
  assert.ok(read(teamFile).includes('（手写：backend 不许改 frontend/）'));

  // 换了职责再申请：以已有文件为准
  const other = addRole(soft, 'backend', '后端工程师', '负责一切');
  assert.match(other.stdout, /和这次传入的不同；以已有文件为准，未改动/);
  assert.equal(read(teamFile), read(teamFile)); // 名册不变
  assert.ok(!read(teamFile).includes('后端工程师'));

  // 目录在、名册行没了：只补登记，不动旧文件
  let text = read(teamFile);
  text = text.replace(/\| `qa` \|[^\n]*\n/, '');
  write(teamFile, text);
  const relisted = addRole(soft, 'qa', '测试', '负责回归和验收');
  assert.match(relisted.stdout, /目录原先就在，这次补上了登记/);
  assert.equal(read(teamFile).split('| `qa` |').length - 1, 1);
  assert.ok(fs.existsSync(team(soft, 'roles', 'qa', 'STATE.md')));

  // 角色目录里缺了 STATE.md：只补缺的，不碰 ROLE.md
  const roleBefore = read(team(soft, 'roles', 'qa', 'ROLE.md'));
  fs.unlinkSync(team(soft, 'roles', 'qa', 'STATE.md'));
  const repaired = addRole(soft, 'qa', '测试', '负责回归和验收');
  assert.match(repaired.stdout, /ROLE\.md（已存在，未改动）/);
  assert.equal(read(team(soft, 'roles', 'qa', 'ROLE.md')), roleBefore);
  assert.ok(fs.existsSync(team(soft, 'roles', 'qa', 'STATE.md')));

  // 没建队的目录不能加角色
  fails(run(['role', 'add', '--project', newDir('none'), 'backend', '--title', '后端', '--scope', '接口']), /还没有建队/);

  for (const dir of [soft, video]) {
    const checked = ok(run(['check', '--project', dir]));
    assert.match(checked.stdout, /结论：全部通过。/);
    assert.doesNotMatch(checked.stdout, /inbox/i, 'check 不伪报还没做的 inbox 检查');
  }
});

test('role add：目录穿越、绝对路径分段、保留名、大写和带换行的输入一律拒绝，且不留任何文件', () => {
  const dir = newDir('slug');
  init(dir);
  const badSlugs = [
    '..', '.', '../escape', 'a/b', '/tmp/crew-escape', 'a\\b', 'Backend', '-backend', 'backend-', 'backend--x',
    '.team', 'roles', 'inbox', 'archive', 'nul', 'a b', 'a'.repeat(33), '导演', 'a\nb', 'a\tb', 'a\u007fb',
  ];
  for (const slug of badSlugs) {
    const result = run(['role', 'add', '--project', dir, slug, '--title', '测试', '--scope', '测试']);
    assert.notEqual(result.code, 0, `角色名 ${JSON.stringify(slug)} 应被拒绝`);
    assert.match(result.stderr, /错误：/, `角色名 ${JSON.stringify(slug)} 应给出中文报错`);
  }
  assert.ok(!fs.existsSync(team(dir, 'roles')), '失败后不留角色目录');
  assert.ok(!fs.existsSync(team(dir, 'escape')) && !fs.existsSync(path.join(dir, 'escape')));
  assert.deepEqual(fs.readdirSync(team(dir)).sort(), ['BRIEF.md', 'TEAM.md', 'manifest.json']);
  assert.ok(!fs.existsSync('/tmp/crew-escape'));

  // 标题、职责里的换行会打散 Markdown，直接拒绝
  fails(run(['role', 'add', '--project', dir, 'writer', '--title', '主笔\n## 伪造标题', '--scope', '写稿']), /--title 不能包含换行/);
  fails(run(['role', 'add', '--project', dir, 'writer', '--title', '主笔', '--scope', '写稿\n- 伪造名册']), /--scope 不能包含换行/);
  fails(run(['role', 'add', '--project', dir, 'writer', '--title', '主笔', '--scope', '写稿\u0007']), /--scope 不能包含控制字符/);
  fails(run(['role', 'add', '--project', dir, 'writer', '--title', '   ', '--scope', '写稿']), /--title 不能为空/);
  assert.ok(!fs.existsSync(team(dir, 'roles')));

  // 职责里的竖线和反斜杠：表格不被打散，读回来和输入一致
  addRole(dir, 'writer', '主笔', 'a|b \\ c');
  assert.ok(read(team(dir, 'TEAM.md')).includes('| `writer` | 主笔 | a\\|b \\\\ c |'));
  assert.match(ok(run(['role', 'list', '--project', dir])).stdout, /- writer  主笔：a\|b \\ c\n/);

  // 用法错误返回 2
  assert.equal(run(['role', 'add', '--project', dir]).code, 2);
  assert.equal(run(['role', 'add', '--project', dir, 'writer', '--title', '主笔']).code, 2);
  assert.equal(run(['role', 'archive', '--project', dir]).code, 2, 'role archive 少了角色名是用法错误（命令本身已支持）');
  assert.equal(run(['nope']).code, 2);
  assert.equal(run([]).code, 2);
  assert.equal(run(['help']).code, 0);
});

test('受控写入路径上的符号链接一律拒绝，链接目标不被写入', (t) => {
  const outside = newDir('outside');
  // .team 本身是符号链接
  const dirA = newDir('a');
  if (!symlink(outside, team(dirA), t)) return;
  fails(run(['init', '--project', dirA, '--name', 'x']), /\.team 目录.*符号链接/);
  fails(run(['check', '--project', dirA]));
  assert.deepEqual(fs.readdirSync(outside), []);

  // roles 目录是符号链接：链接目标里放了诱饵 STATE/CRAFT，brief 两种模式都必须在读之前先拒绝，
  // 不能顺着链接读到项目外，也不能更新已有的 BRIEF
  const dir = newDir('b');
  init(dir);
  ok(run(['brief', '--project', dir]));
  ok(run(['brief', '--project', dir, '--write']));
  const briefBeforeRolesLink = read(team(dir, 'BRIEF.md'));
  const decoy = newDir('decoy');
  fs.mkdirSync(path.join(decoy, 'backend'));
  write(path.join(decoy, 'backend', 'STATE.md'), '# 项目外\n\n## 在办事项\n\n- 项目外的秘密事项\n');
  write(path.join(decoy, 'backend', 'CRAFT.md'), '- ★ 项目外的秘密手艺\n');
  if (!symlink(decoy, team(dir, 'roles'), t)) return;
  fails(run(['role', 'add', '--project', dir, 'backend', '--title', '后端', '--scope', '接口']), /\.team\/roles 目录.*符号链接/);
  for (const args of [['brief', '--project', dir], ['brief', '--project', dir, '--write'], ['role', 'list', '--project', dir]]) {
    const result = fails(run(args), /\.team\/roles 目录.*符号链接/);
    assert.doesNotMatch(result.stdout, /项目外的秘密/, '没有顺着链接读项目外的 STATE/CRAFT');
  }
  assert.equal(read(team(dir, 'BRIEF.md')), briefBeforeRolesLink, 'BRIEF.md 没有被更新');
  assert.match(fails(run(['check', '--project', dir])).stdout, /\.team\/roles 是符号链接。/);
  assert.deepEqual(tree(decoy), ['backend/', 'backend/CRAFT.md', 'backend/STATE.md'], '链接目标里没被写入任何东西');
  fs.unlinkSync(team(dir, 'roles'));

  // roles 是普通文件：同样是错误的文件形态，brief 拒绝，而不是当成「没有角色」
  write(team(dir, 'roles'), '不是目录');
  fails(run(['brief', '--project', dir, '--write']), /\.team\/roles 已存在但不是目录/);
  assert.equal(read(team(dir, 'BRIEF.md')), briefBeforeRolesLink);
  fs.unlinkSync(team(dir, 'roles'));

  // 角色目录是符号链接
  fs.mkdirSync(team(dir, 'roles'));
  if (!symlink(outside, team(dir, 'roles', 'backend'), t)) return;
  fails(run(['role', 'add', '--project', dir, 'backend', '--title', '后端', '--scope', '接口']), /角色目录 .*backend.*符号链接/);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.match(run(['check', '--project', dir]).stdout, /roles\/backend 是符号链接/);
  assert.match(fails(run(['check', '--project', dir])).stdout, /roles\/backend 是符号链接。/);
  fs.unlinkSync(team(dir, 'roles', 'backend'));

  // 已存在的目标文件是符号链接（STATE.md）
  addRole(dir, 'backend', '后端', '负责接口');
  const realState = path.join(outside, 'STATE.md');
  write(realState, '外面的原文件\n');
  fs.unlinkSync(team(dir, 'roles', 'backend', 'STATE.md'));
  fs.symlinkSync(realState, team(dir, 'roles', 'backend', 'STATE.md'));
  fails(run(['role', 'add', '--project', dir, 'backend', '--title', '后端', '--scope', '负责接口']), /roles\/backend\/STATE\.md.*符号链接/);
  assert.equal(read(realState), '外面的原文件\n');
  assert.match(run(['check', '--project', dir]).stdout, /roles\/backend\/STATE\.md 是符号链接/);
  fs.unlinkSync(team(dir, 'roles', 'backend', 'STATE.md'));
  write(team(dir, 'roles', 'backend', 'STATE.md'), '# 后端：当前状态\n');

  // TEAM.md 是符号链接：role add 拒绝
  const realTeam = path.join(outside, 'TEAM.md');
  fs.renameSync(team(dir, 'TEAM.md'), realTeam);
  fs.symlinkSync(realTeam, team(dir, 'TEAM.md'));
  const teamBefore = read(realTeam);
  fails(run(['role', 'add', '--project', dir, 'qa', '--title', '测试', '--scope', '验收']), /\.team\/TEAM\.md.*符号链接/);
  assert.equal(read(realTeam), teamBefore);
  assert.ok(!fs.existsSync(team(dir, 'roles', 'qa')), '失败后不留误建数据');
  fs.unlinkSync(team(dir, 'TEAM.md'));
  fs.renameSync(realTeam, team(dir, 'TEAM.md'));

  // BRIEF.md 是符号链接：brief --write 拒绝，只打印不受影响
  addRole(dir, 'qa', '测试', '验收');
  const realBrief = path.join(outside, 'BRIEF.md');
  fs.renameSync(team(dir, 'BRIEF.md'), realBrief);
  fs.symlinkSync(realBrief, team(dir, 'BRIEF.md'));
  const briefBefore = read(realBrief);
  assert.equal(run(['brief', '--project', dir, '--write']).code, 1);
  assert.match(run(['brief', '--project', dir, '--write']).stderr, /\.team\/BRIEF\.md.*符号链接/);
  assert.equal(read(realBrief), briefBefore);
  assert.equal(run(['brief', '--project', dir]).code, 1, '读人工区时同样不跟随符号链接');
  fs.unlinkSync(team(dir, 'BRIEF.md'));
  fs.renameSync(realBrief, team(dir, 'BRIEF.md'));

  assert.equal(run(['check', '--project', dir]).code, 0);
});

test('普通失败不留误建数据：TEAM.md 缺名册标记时 role add 失败，补回标记后可以继续', () => {
  const dir = newDir('broken');
  init(dir);
  write(team(dir, 'TEAM.md'), '# 被人改坏的名册\n\n没有标记\n');
  const before = tree(dir);
  fails(run(['role', 'add', '--project', dir, 'backend', '--title', '后端', '--scope', '接口']), /找不到成对的名册标记/);
  assert.deepEqual(tree(dir), before);
  assert.equal(run(['check', '--project', dir]).code, 1);
  assert.match(run(['check', '--project', dir]).stdout, /找不到成对的名册标记/);

  write(team(dir, 'TEAM.md'), `# 名册\n\n只留标记也能用\n\n${ROSTER_START}\n${ROSTER_END}\n`);
  addRole(dir, 'backend', '后端', '接口');
  const text = read(team(dir, 'TEAM.md'));
  assert.ok(text.includes('只留标记也能用'));
  assert.ok(text.includes(`${ROSTER_START}\n| 角色名（目录名） | 岗位名称 | 职责范围 |\n| --- | --- | --- |\n| \`backend\` | 后端 | 接口 |\n${ROSTER_END}`));
  assert.match(ok(run(['role', 'list', '--project', dir])).stdout, /- backend  后端：接口/);
  assert.equal(run(['check', '--project', dir]).code, 0);
});

// ---------------------------------------------------------------- brief

test('brief：默认只打印不写；--write 保留人工红线区；事项和红线按约定挑出', () => {
  const dir = newDir('brief');
  init(dir, '内容策划', ['--domain', 'research']);
  addRole(dir, 'researcher', '资料检索', '负责找资料');
  addRole(dir, 'analyst', '交叉验证', '负责核对结论');
  addRole(dir, 'writer', '主笔', '负责写稿');
  withState(dir, 'researcher', ['查 3 份行业报告的原始数据', '核对口径', '整理来源清单']);
  withState(dir, 'analyst', ['交叉验证第一轮结论', '标出相互矛盾的数字']);
  withState(dir, 'writer', ['写初稿第一节', '等资料检索的结果再写第二节']);
  const manualBefore = withManual(dir, '- 不能引用没有来源的数据。', '- 数字一律写清口径。');
  write(
    team(dir, 'FACTS.md'),
    [
      '# 项目公共事实',
      '',
      '- FACT-1 2026-11-20 报告库在 reports/ 目录下（researcher 维护）',
      '- FACT-2【红线】2026-11-21 所有数字必须带口径，口径表在 refs/caliber.md（analyst 维护）',
      '- FACT-3【红线】2026-11-22 引用一律写到段落号（writer 维护）',
      '',
    ].join('\n'),
  );
  write(team(dir, 'roles', 'researcher', 'CRAFT.md'), '# 手艺\n\n- 普通手艺，不进速览\n- ★ 查报告先看发布日期，超过两年的只当背景。\n');

  write(team(dir, 'TEAM.md'), read(team(dir, 'TEAM.md')).replace(/项目目标：[^\n]*/, '项目目标：三个月内做出 12 集科技短视频。'));
  const briefFile = team(dir, 'BRIEF.md');
  const preview = ok(run(['brief', '--project', dir]));
  assert.equal(read(briefFile), manualBefore, '默认只打印，不写文件');
  assert.match(preview.stderr, /没有写文件/);
  assert.match(preview.stdout, /- 项目：内容策划（领域：research）\n- 目标：三个月内做出 12 集科技短视频。\n- 角色：`researcher` 资料检索、`analyst` 交叉验证、`writer` 主笔\n/);
  assert.match(preview.stdout, /### 资料检索（`researcher`）\n\n- 查 3 份行业报告的原始数据\n- 核对口径\n- 整理来源清单\n/);
  assert.match(preview.stdout, /### 交叉验证（`analyst`）\n\n- 交叉验证第一轮结论\n- 标出相互矛盾的数字\n/);
  assert.doesNotMatch(preview.stdout, /这条是卡点/, '只取第一个二级标题，卡点不进速览');
  assert.match(preview.stdout, /## 避坑红线（自动汇总）\n\n- 【FACT-2】2026-11-21 所有数字必须带口径[^\n]*\n- 【FACT-3】2026-11-22 引用一律写到段落号[^\n]*\n- 【资料检索的手艺】查报告先看发布日期[^\n]*\n/);
  assert.doesNotMatch(preview.stdout, /FACT-1/, '没标【红线】的事实不进速览');
  assert.doesNotMatch(preview.stdout, /普通手艺/, '没标星的手艺不进速览');

  // 写入后人工红线区原样保留
  const written = ok(run(['brief', '--project', dir, '--write']));
  assert.match(written.stdout, /已刷新 \.team\/BRIEF\.md（\d+ 字，上限 2,000）。/);
  const after = read(briefFile);
  assert.ok(after.includes(`${MANUAL_START}\n## 核心红线（人工维护）\n\n- 不能引用没有来源的数据。\n- 数字一律写清口径。\n${MANUAL_END}`));
  assert.equal(after, preview.stdout);
  assert.ok(charCount(after) <= 2000);
  assert.equal(run(['check', '--project', dir]).code, 0);
});

test('brief 超预算：整条省略低优先级条目，每个角色保留同样多的前几条，人工红线不丢', () => {
  const dir = newDir('big');
  init(dir, '大项目');
  const items = {};
  for (const [slug, title] of [['backend', '后端'], ['frontend', '前端'], ['qa', '测试']]) {
    addRole(dir, slug, title, `负责${title}的活`);
    items[slug] = Array.from({ length: 5 }, (_, index) => longItem(index + 1));
    withState(dir, slug, items[slug]);
  }
  withManual(dir, '- 人工红线一：不能跳过测试。', '- 人工红线二：发布前必须备份。');
  write(team(dir, 'FACTS.md'), Array.from({ length: 15 }, (_, i) => `- FACT-${i + 1}【红线】2026-11-20 第 ${i + 1} 条很长的红线，${'说明文字。'.repeat(20)}`).join('\n') + '\n');

  ok(run(['brief', '--project', dir, '--write']));
  const text = read(team(dir, 'BRIEF.md'));
  const size = charCount(text);
  assert.ok(size <= 2000, `速览 ${size} 字，应不超过 2000`);
  assert.ok(text.includes('- 人工红线一：不能跳过测试。\n- 人工红线二：发布前必须备份。\n'), '人工红线整块保留');

  // 每个角色保留的是同样多的前 k 条（k 在 1 到 4 之间，因为 5 条放不下）
  const counts = {};
  for (const slug of Object.keys(items)) {
    let kept = 0;
    for (const item of items[slug]) {
      const whole = text.includes(`- ${item}\n`);
      assert.ok(whole || !text.includes(item.slice(0, 60)), '条目要么完整出现，要么完全不出现，不截半句');
      if (whole) kept += 1;
    }
    counts[slug] = kept;
  }
  assert.ok(counts.backend >= 1 && counts.backend <= 4, `后端保留了 ${counts.backend} 条`);
  assert.deepEqual([counts.frontend, counts.qa], [counts.backend, counts.backend]);
  for (const slug of Object.keys(items)) {
    for (let index = 0; index < counts[slug]; index += 1) assert.ok(text.includes(`- ${items[slug][index]}\n`), `${slug} 保留的是最前面的第 ${index + 1} 条`);
  }
  // 红线放不下就整条不要，留下的每条都完整
  const redSection = text.split('## 避坑红线（自动汇总）')[1] ?? '';
  const redLines = redSection.split('\n').filter((line) => line.startsWith('- 【FACT-'));
  assert.ok(redLines.length < 15, `红线只留下了 ${redLines.length} 条`);
  for (const line of redLines) assert.ok(line.endsWith('。'), '红线整条进出');
  // 有红线却没放下时必须如实说明，不能写「暂无」
  assert.doesNotMatch(text, /避坑红线（自动汇总）\n\n（暂无/, '有红线却没放下时不能写「暂无」');
  const notice = /还有 (\d+) 条红线因为 2,000 字上限没放进来/.exec(text);
  if (notice) assert.equal(Number(notice[1]), 15 - redLines.length, '提示里的条数要和实际省略的一致');
  assert.equal(run(['check', '--project', dir]).code, 0);
});


test('brief 超预算时如实注明还有几条没放进来，不写「暂无」', () => {
  const dir = newDir('notice');
  init(dir, '提示项目');
  addRole(dir, 'a', '甲', '负责甲的活');
  addRole(dir, 'b', '乙', '负责乙的活');
  withState(dir, 'a', ['第一件事', '第二件事', '第三件事', '第四件事', '第五件事', '第六件事']);
  // 每条红线约 620 字：去掉抬头和在办事项后，只放得下 1 条
  write(team(dir, 'FACTS.md'), [1, 2, 3].map((i) => `- FACT-${i}【红线】2026-11-20 第 ${i} 条红线，${'说明。'.repeat(280)}`).join('\n') + '\n');
  ok(run(['brief', '--project', dir, '--write']));
  const text = read(team(dir, 'BRIEF.md'));
  assert.ok(charCount(text) <= 2000);
  const kept = text.split('\n').filter((line) => line.startsWith('- 【FACT-')).length;
  assert.equal(kept, 1, '预期只放得下 1 条红线');
  assert.match(text, /还有 2 条红线因为 2,000 字上限没放进来，完整内容见 FACTS.md 和各角色的 CRAFT.md。）\n$/);
  assert.match(text, /（篇幅有限，每个角色最多放了最前面的 5 条，其余看各自的 STATE.md。）\n/);
  assert.doesNotMatch(text, /（暂无/, '被省略的内容不能说成「暂无」');
  assert.equal(run(['check', '--project', dir]).code, 0);
});

test('brief：长首条放不下时按名册顺序逐角色试完整首条，能放下的照样展示，遗漏说明不被红线挤掉', () => {
  const dir = newDir('mixed');
  init(dir, '混合项目');
  addRole(dir, 'heavy', '重型', '负责重活');
  addRole(dir, 'light', '轻型', '负责轻活');
  addRole(dir, 'later', '后置', '负责后面的活');
  const huge = `把重型那块的老代码整体重写一遍：${'先摸清调用方，再按新接口分批替换，最后补回归。'.repeat(78)}`;
  assert.ok(charCount(huge) > 1700, `长首条 ${charCount(huge)} 字`);
  withState(dir, 'heavy', [huge]);
  withState(dir, 'light', ['把接口文档补齐']);
  withState(dir, 'later', ['补一版回归用例']);
  withManual(dir, '- 人工红线：不能跳过测试。');
  write(team(dir, 'FACTS.md'), [1, 2, 3].map((i) => `- FACT-${i}【红线】2026-11-20 第 ${i} 条红线，${'说明。'.repeat(220)}`).join('\n') + '\n');

  const preview = ok(run(['brief', '--project', dir]));
  assert.ok(charCount(preview.stdout) <= 2000, `速览 ${charCount(preview.stdout)} 字，应不超过 2000`);
  assert.match(preview.stdout, /### 轻型（`light`）\n\n- 把接口文档补齐\n/, '短首条要照常展示');
  assert.match(preview.stdout, /### 后置（`later`）\n\n- 补一版回归用例\n/, '排在后面的短首条也要展示');
  assert.doesNotMatch(preview.stdout, /### 重型/, '超长首条整条不进速览');
  assert.ok(!preview.stdout.includes(huge.slice(0, 40)), '超长首条不截半句');
  assert.match(preview.stdout, /没放进来的在办事项和各角色的后续条目，完整内容看各自的 STATE.md。/);
  assert.doesNotMatch(preview.stdout, /（暂无/, '有遗漏时不能说成「暂无」');
  assert.ok(preview.stdout.includes('- 人工红线：不能跳过测试。\n'), '人工红线区原样保留');

  ok(run(['brief', '--project', dir, '--write']));
  assert.equal(read(team(dir, 'BRIEF.md')), preview.stdout, '预览和 --write 的内容一致');
});

test('brief：所有角色的首条都放不下、红线又很多时，先留遗漏说明的预算，不写「暂无」', () => {
  const dir = newDir('allbig');
  init(dir, '全超长项目');
  for (const [slug, title] of [['a', '甲'], ['b', '乙'], ['c', '丙']]) {
    addRole(dir, slug, title, `负责${title}的活`);
    withState(dir, slug, [`第 ${title} 条超长事项：${'这段写得很长，交代背景、下一步和等谁。'.repeat(90)}`]);
  }
  // 先量出固定部分，再把红线配成「正好占满剩余空间、只留一条比遗漏提示更小的缝」：旧代码会把提示挤掉
  const fixed = charCount(ok(run(['brief', '--project', dir])).stdout.split('\n## 在办事项')[0]);
  const size = Math.floor((2000 - fixed - 50) / 3);
  const factLine = (index) => {
    const head = `- FACT-${index}【红线】2026-11-20 第 ${index} 条红线，`;
    return head + '说明。'.repeat(Math.round((size - head.length) / 3));
  };
  write(team(dir, 'FACTS.md'), Array.from({ length: 12 }, (_, index) => factLine(index + 1)).join('\n') + '\n');

  const preview = ok(run(['brief', '--project', dir]));
  assert.ok(charCount(preview.stdout) <= 2000, `速览 ${charCount(preview.stdout)} 字，应不超过 2000`);
  assert.match(preview.stdout, /## 在办事项\n\n（各角色的在办事项因为 2,000 字上限一条都没放进来，完整内容看各自的 STATE.md。）\n/, '一条都没放下时也要有明确提示');
  assert.doesNotMatch(preview.stdout, /（暂无/, '有在办事项却一条没放下时不能说「暂无」');
  assert.match(preview.stdout, /## 避坑红线（自动汇总）\n\n- 【FACT-1】/, '红线照旧往剩下的空间里放');

  ok(run(['brief', '--project', dir, '--write']));
  assert.equal(read(team(dir, 'BRIEF.md')), preview.stdout, '预览和 --write 的内容一致');
});

test('brief：固定部分没超限但连一句在办事项遗漏提示也放不下时，预览和写入都明确拒绝，旧文件一字不动', () => {
  const dir = newDir('nomargin');
  init(dir, '挤满的项目');
  addRole(dir, 'a', '甲', '负责甲的活');
  withState(dir, 'a', ['补一版回归用例']);
  // 先用一段短人工区量出「抬头 + 人工区」这一点固定部分的字数，再把人工区撑到离上限只剩 10 字
  const briefFile = team(dir, 'BRIEF.md');
  write(briefFile, read(briefFile).replace(`${MANUAL_PLACEHOLDER}\n`, '- 短。\n'));
  const measured = charCount(ok(run(['brief', '--project', dir])).stdout.split('\n## 在办事项')[0]);
  const target = 1990;
  write(briefFile, read(briefFile).replace('- 短。\n', `- ${'坑'.repeat(target - measured + 2)}\n`));
  const before = read(briefFile);

  const preview = fails(run(['brief', '--project', dir]), /连一条最简的在办事项遗漏提示也放不下/);
  assert.match(preview.stderr, /现在 1,990 字/);
  assert.match(preview.stderr, /BRIEF\.md 没有改动/);
  assert.doesNotMatch(preview.stderr, /已超过 2,000 字上限/);
  fails(run(['brief', '--project', dir, '--write']), /连一条最简的在办事项遗漏提示也放不下/);
  assert.equal(read(briefFile), before, 'BRIEF.md 一字不动');
});
test('brief：人工红线区单独超限时报错并保留原文；缺人工区标记时拒绝刷新', () => {
  const dir = newDir('manual');
  init(dir);
  const briefFile = team(dir, 'BRIEF.md');
  const bloated = withManual(dir, `- ${'很长的人工红线。'.repeat(260)}`);
  assert.ok(charCount(bloated) > 2000);
  const result = fails(run(['brief', '--project', dir, '--write']), /已超过 2,000 字上限，其中人工红线区 [\d,]+ 字/);
  assert.match(result.stderr, /BRIEF\.md 没有改动/);
  assert.equal(read(briefFile), bloated, '原文保留');
  assert.equal(run(['brief', '--project', dir]).code, 1, '预览模式同样报错而不是截断人工区');

  write(briefFile, '# 没有标记的速览\n');
  fails(run(['brief', '--project', dir, '--write']), /找不到成对的人工区标记/);
  assert.equal(read(briefFile), '# 没有标记的速览\n');
  assert.equal(run(['check', '--project', dir]).code, 1);

  // BRIEF.md 被删了：--write 可以重建，人工区回到默认占位
  fs.unlinkSync(briefFile);
  ok(run(['brief', '--project', dir, '--write']));
  assert.ok(read(briefFile).includes(`${MANUAL_START}\n${DEFAULT_MANUAL}${MANUAL_END}`));
  assert.equal(run(['check', '--project', dir]).code, 0);
});

// ---------------------------------------------------------------- check

test('check：超限、名册与目录不一致、FACTS 编号和日期问题都能逐条报出，修好后通过', () => {
  const dir = newDir('check');
  init(dir, '订单中台', ['--domain', 'software']);
  addRole(dir, 'backend', '后端', '负责订单接口');
  addRole(dir, 'qa', '测试', '负责回归');
  const briefFile = team(dir, 'BRIEF.md');
  const stateFile = team(dir, 'roles', 'backend', 'STATE.md');
  const craftFile = team(dir, 'roles', 'backend', 'CRAFT.md');
  const factsFile = team(dir, 'FACTS.md');

  // BRIEF 超限
  write(briefFile, `${read(briefFile)}\n- ${'坑。'.repeat(1100)}`);
  let result = run(['check', '--project', dir]);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /自检：/);
  assert.match(result.stdout, /BRIEF\.md 共 [\d,]+ 字，超过 2,000 字上限/);
  assert.match(result.stdout, /结论：未通过，发现 \d+ 处问题：\n1\. /);
  ok(run(['brief', '--project', dir, '--write']));

  // STATE 超限
  withState(dir, 'backend', ['很长的在办事项。'.repeat(800)]);
  result = run(['check', '--project', dir]);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /roles\/backend\/STATE\.md 共 [\d,]+ 字，超过 6,000 字上限/);
  withState(dir, 'backend', ['正常的事项']);

  // CRAFT 超过 40 条
  write(craftFile, '# 手艺\n\n普通段落不算\n\n' + Array.from({ length: 41 }, (_, i) => `- 第 ${i + 1} 条手艺`).join('\n') + '\n');
  result = run(['check', '--project', dir]);
  assert.match(result.stdout, /roles\/backend\/CRAFT\.md 有 41 条手艺，超过硬上限 40 条/);
  write(craftFile, '# 手艺\n\n' + Array.from({ length: 31 }, (_, i) => `- 第 ${i + 1} 条手艺`).join('\n') + '\n');
  assert.match(run(['check', '--project', dir]).stdout, /CRAFT\.md：31 条手艺（已过软上限 30，建议合并）/);
  fs.unlinkSync(craftFile);

  // 名册与目录不一致：多出来的目录、缺目录的角色、重复登记
  fs.mkdirSync(team(dir, 'roles', 'ghost'));
  result = run(['check', '--project', dir]);
  assert.match(result.stdout, /roles\/ 目录里有没登记进名册的角色：ghost/);
  assert.match(result.stdout, /roles\/ghost\/ 缺少 ROLE\.md。/);
  fs.rmSync(team(dir, 'roles', 'ghost'), { recursive: true });
  fs.rmSync(team(dir, 'roles', 'qa'), { recursive: true });
  assert.match(run(['check', '--project', dir]).stdout, /名册里有但 roles\/ 下没有目录的角色：qa。/);
  addRole(dir, 'qa', '测试', '负责回归');
  write(team(dir, 'TEAM.md'), read(team(dir, 'TEAM.md')).replace('| `qa` | 测试 | 负责回归 |', '| `qa` | 测试 | 负责回归 |\n| `qa` | 测试 | 负责回归 |'));
  assert.match(run(['check', '--project', dir]).stdout, /TEAM\.md 名册里重复登记了：qa。/);
  write(team(dir, 'TEAM.md'), read(team(dir, 'TEAM.md')).replace('| `qa` | 测试 | 负责回归 |\n| `qa` | 测试 | 负责回归 |', '| `qa` | 测试 | 负责回归 |'));

  // FACTS：编号重复（含前导零）、日期不真实、缺日期
  write(factsFile, '- FACT-1 2026-11-20 第一条\n- FACT-2 2026-13-45 日期不真实\n- FACT-1 2026-11-21 编号重复\n- FACT-3 没有日期\n');
  result = run(['check', '--project', dir]);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /FACTS\.md：4 条事实\n/);
  assert.match(result.stdout, /第 3 行：FACT-1 和第 1 行编号重复/);
  assert.match(result.stdout, /第 2 行：日期 2026-13-45 不是真实日期/);
  assert.match(result.stdout, /第 4 行：FACT-3 没有写「YYYY-MM-DD」格式的日期/);
  write(factsFile, '- FACT-1 2026-11-20 正常\n- FACT-03 2026-11-21 正常\n- FACT-3 2026-11-22 正常\n');
  assert.match(run(['check', '--project', dir]).stdout, /FACT-3 和第 2 行编号重复/);
  write(factsFile, '- FACT-1 2026-11-20 正常\n- FACT-2 2024-02-29 闰日也认\n');
  assert.match(run(['check', '--project', dir]).stdout, /FACTS\.md：2 条事实，编号与日期正常/);

  // manifest 坏了也能报出来，而不是崩掉
  write(team(dir, 'manifest.json'), '{ 不是 JSON');
  assert.match(run(['check', '--project', dir]).stdout, /manifest\.json 不是合法的 JSON/);
  write(team(dir, 'manifest.json'), JSON.stringify({ schema_version: 1, project_name: '缺 id' }));
  assert.match(run(['check', '--project', dir]).stdout, /缺少 project_id/);

  // 修好 manifest 后全部通过
  fs.rmSync(team(dir), { recursive: true });
  init(dir, '订单中台', ['--domain', 'software']);
  addRole(dir, 'backend', '后端', '负责订单接口');
  addRole(dir, 'qa', '测试', '负责回归');
  const final = ok(run(['check', '--project', dir]));
  assert.match(final.stdout, /- 名册与 roles\/ 目录一致\n- FACTS\.md：没有（按需创建，可以没有）\n结论：全部通过。/);
});

// ---------------------------------------------------------------- 行尾与文件形态

// 取名册标记之外的两段原文：开始标记之前（含标记行）和结束标记之后（含标记行）
function outsideRosterMarkers(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.trim() === ROSTER_START);
  const end = lines.findIndex((line) => line.trim() === ROSTER_END);
  return [lines.slice(0, start + 1).join('\n') + '\n', lines.slice(end).join('\n')];
}

test('CRLF 行尾：role add 只改名册标记之间，brief --write 把人工区正文原样嵌回；LF 照旧', () => {
  const dir = newDir('crlf');
  init(dir, '换行项目');
  // 模拟 Windows 编辑器把 TEAM.md 整体存成 CRLF
  const teamFile = team(dir, 'TEAM.md');
  write(teamFile, read(teamFile).replace(/\n/g, '\r\n'));
  const [head, tail] = outsideRosterMarkers(read(teamFile));
  addRole(dir, 'backend', '后端', '负责接口');
  const after = read(teamFile);
  assert.ok(after.startsWith(head), '开始标记及之前的内容逐字节不变');
  assert.ok(after.endsWith(tail), '结束标记及之后的内容逐字节不变');
  assert.ok(after.includes(`${ROSTER_START}\r\n| 角色名（目录名） | 岗位名称 | 职责范围 |\r\n| --- | --- | --- |\r\n| \`backend\` | 后端 | 负责接口 |\r\n${ROSTER_END}\r\n`), '新生成的名册行跟随 CRLF');
  assert.doesNotMatch(after, /(?<!\r)\n/, '整个 TEAM.md 仍是 CRLF，没有混进裸 LF');
  assert.match(ok(run(['role', 'list', '--project', dir])).stdout, /- backend  后端：负责接口/);

  // BRIEF.md 整体是 CRLF，人工区是用户手写的 CRLF 内容
  const briefFile = team(dir, 'BRIEF.md');
  write(
    briefFile,
    ['# 速览', '', MANUAL_START, '## 核心红线（人工维护）', '', '- 我的红线一', '- 我的红线二', MANUAL_END, '', '## 在办事项', '', '（会被重写的旧内容）', ''].join('\r\n'),
  );
  ok(run(['brief', '--project', dir, '--write']));
  const first = read(briefFile);
  assert.ok(first.includes(`${MANUAL_START}\n## 核心红线（人工维护）\r\n\r\n- 我的红线一\r\n- 我的红线二\r\n${MANUAL_END}`), '人工区正文按原字节嵌回');
  assert.doesNotMatch(first, /会被重写的旧内容/);
  ok(run(['brief', '--project', dir, '--write']));
  assert.equal(read(briefFile), first, '再刷新一次结果不变');
  assert.equal(run(['check', '--project', dir]).code, 0);

  // LF 文件照旧
  const lf = newDir('lf');
  init(lf, 'LF 项目');
  addRole(lf, 'qa', '测试', '验收');
  assert.doesNotMatch(read(team(lf, 'TEAM.md')), /\r/);
  assert.equal(run(['check', '--project', lf]).code, 0);
});

test('坏的文件形态：提前拒绝、不先建队、不把目录当成已建好；check 一次列出多个问题', () => {
  // 根 AGENTS.md 是目录：init --link-agents-md 提前拒绝，.team 不出现；不带开关可以正常建队
  const agentsDir = newDir('agents-dir');
  fs.mkdirSync(path.join(agentsDir, 'AGENTS.md'));
  fails(run(['init', '--project', agentsDir, '--name', 'x', '--link-agents-md']), /AGENTS\.md 不是普通文件.*未改动任何文件/);
  assert.ok(!fs.existsSync(team(agentsDir)), '.team 不出现');
  ok(run(['init', '--project', agentsDir, '--name', 'x']));

  // .team 是普通文件：每条命令都在访问子文件之前用中文拒绝，原文件不动
  const teamFile = newDir('team-file');
  write(team(teamFile), '不是目录');
  for (const args of [
    ['init', '--project', teamFile, '--name', 'x'],
    ['init', '--project', teamFile, '--name', 'x', '--with-memloom'],
    ['role', 'add', '--project', teamFile, 'backend', '--title', '后端', '--scope', '接口'],
    ['brief', '--project', teamFile],
    ['check', '--project', teamFile],
  ]) {
    const result = fails(run(args), /\.team[^\n]*不是目录/);
    assert.equal(result.stdout, '', '拒绝时不输出成功信息');
  }
  assert.equal(read(team(teamFile)), '不是目录');

  // ROLE.md / STATE.md 是目录：role add 不把它当成已建好，也不先建出别的文件
  const roleDir = newDir('role-dir');
  init(roleDir);
  fs.mkdirSync(team(roleDir, 'roles', 'backend', 'STATE.md'), { recursive: true });
  fails(run(['role', 'add', '--project', roleDir, 'backend', '--title', '后端', '--scope', '接口']), /STATE\.md[^\n]*不是普通文件[^\n]*未改动任何文件/);
  assert.ok(!fs.existsSync(team(roleDir, 'roles', 'backend', 'ROLE.md')));
  assert.ok(!read(team(roleDir, 'TEAM.md')).includes('`backend`'), '名册没有登记');

  // check：TEAM / BRIEF / ROLE / STATE 不是普通文件，一次列出多个问题并返回 1，其余检查照常
  const shapes = newDir('shapes');
  init(shapes);
  addRole(shapes, 'backend', '后端', '接口');
  addRole(shapes, 'qa', '测试', '验收');
  for (const target of ['TEAM.md', 'BRIEF.md', 'roles/backend/ROLE.md', 'roles/qa/STATE.md']) {
    fs.rmSync(team(shapes, target));
    fs.mkdirSync(team(shapes, target));
  }
  const result = run(['check', '--project', shapes]);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /manifest\.json：正常/);
  for (const pattern of [
    /\.team\/TEAM\.md 不是普通文件/,
    /\.team\/BRIEF\.md 不是普通文件/,
    /roles\/backend\/ROLE\.md 不是普通文件/,
    /roles\/qa\/STATE\.md 不是普通文件/,
  ]) {
    assert.match(result.stdout, pattern);
  }
  assert.match(result.stdout, /结论：未通过，发现 4 处问题：/);
});

// ---------------------------------------------------------------- 锁：持锁进程还在不在（Linux 的 /proc）

// 起过的子进程都记着：测试没走到收尾就断了，也不留下后台进程
const spawned = new Set();
test.after(() => {
  for (const child of spawned) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 起一个子进程：输出都收下来，到 limitMs 还没结束就被杀掉；起不来、被杀、正常退出都会让 done 有结果
function start(args, limitMs) {
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: limitMs });
  spawned.add(child);
  const record = { child, stdout: '', stderr: '', error: null, done: null };
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    record.stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    record.stderr += chunk;
  });
  record.done = new Promise((resolve) => {
    const settle = (code, signal) => resolve({ stdout: record.stdout, stderr: record.stderr, error: record.error, code, signal });
    child.on('error', (error) => {
      record.error = error;
      settle(null, null);
    });
    child.on('close', settle);
  });
  return record;
}

const startCrew = (args, limitMs) => start([CREW, ...args], limitMs);

// 最多等 ms；到点还没结束就杀掉并让测试失败，不让测试挂住
async function finish(record, ms, what) {
  let giveUpTimer;
  const killer = setTimeout(() => record.child.kill('SIGKILL'), ms);
  const giveUp = new Promise((resolve) => {
    giveUpTimer = setTimeout(() => resolve(null), ms + 1000);
  });
  const outcome = await Promise.race([record.done, giveUp]);
  clearTimeout(killer);
  clearTimeout(giveUpTimer); // 计时器都清掉，别让它们在测试结束后还拖着事件循环
  assert.ok(outcome, `${what}：${ms} 毫秒内没有结束，已经杀掉\nstderr:\n${record.stderr}`);
  assert.equal(record.error, null, `${what}：子进程出错\n${record.error && record.error.stack}`);
  return outcome;
}

// /proc/<pid>/stat 最后一个「)」之后的状态字母；没有 /proc 或进程已经没了返回 null
function procState(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return text.slice(text.lastIndexOf(')') + 1).trim()[0] ?? null;
  } catch {
    return null;
  }
}

test('认 /proc/<pid>/stat：状态取最后一个「)」之后的字母，进程名里有空格、括号也不认错；看不懂的内容一律返回 null（照旧当它还活着）', () => {
  const samples = [
    ['2129198 (MainThread) Z 2129191 2129190 2129184 0 -1 4227084 0 1', 'Z'],
    ['1 (systemd) S 0 1 1 0 -1 4194560 1', 'S'],
    ['2 (kthreadd) S 0 0 0 0 -1 0 0', 'S'],
    ['77 (kworker/0:0H) I 2 0 0 0 -1 0 0', 'I'],
    ['123 (a ) b) R 1 123 123 0 -1 0 0', 'R'], // 进程名里带括号和空格
    ['45 (老内核) X 1 45 45 0 -1 0 0', 'X'],
    ['45 (老内核) x 1 45 45 0 -1 0 0', 'x'],
    // 看不懂的：空的、没有 pid、没有括号、括号后面没有字母、不是字符串
    ['', null],
    ['not a stat line', null],
    ['(a) Z 1', null],
    ['12 (only', null],
    ['12 (a)', null],
    ['12 (a) ', null],
    [null, null],
    [42, null],
  ];
  // crew.mjs 顶层会直接按命令行跑 main()，不能原样 import 进测试进程：这里另起一个子进程加载它，只调用导出来的解析函数
  const script = [
    `const crew = await import(${JSON.stringify(pathToFileURL(CREW).href)});`,
    `const samples = ${JSON.stringify(samples.map(([text]) => text))};`,
    'process.stdout.write(JSON.stringify(samples.map((text) => crew.procStateOf(text))));',
    'process.exitCode = 0; // main() 没读到命令会打印用法并把退出码记成 2；这里只借它的解析函数，改回 0',
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20000 });
  assert.equal(result.error, undefined, `加载 crew.mjs 的子进程没有正常结束\n${result.stderr}`);
  assert.equal(result.status, 0, `子进程退出码不对\n${result.stderr}`);
  assert.deepEqual(JSON.parse(result.stdout), samples.map(([, expected]) => expected));
});

// 造一个真僵尸的替身：它 spawn 一个立刻退出的子进程，然后同步阻塞、不回事件循环（libuv 就收不了尸），
// 把僵尸的 pid 写进 readyFile；之后最多等到 stopFile 出现或 7 秒到，再回事件循环收尸、自己退出。
// 它只动自己拉起的那个子进程，不碰任何别人的进程；全程不往 stdout 写东西
const ZOMBIE_PARENT = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const [readyFile, stopFile] = process.argv.slice(1);
const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
child.on('error', () => process.exit(3));
const state = () => { try { const text = fs.readFileSync('/proc/' + child.pid + '/stat', 'utf8'); return text.slice(text.lastIndexOf(')') + 1).trim()[0]; } catch { return null; } };
const until = Date.now() + 3000;
while (Date.now() < until && state() !== 'Z') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
if (state() !== 'Z') process.exit(4);
fs.writeFileSync(readyFile, String(child.pid));
const cap = Date.now() + 7000;
while (Date.now() < cap && !fs.existsSync(stopFile)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
`;

test('锁（Linux）：进程已经退出、只是没人收尸（僵尸）留下的锁 → 立即判「已经不在了」，不再白等 5 秒；还活着的进程留下的锁照旧排队等', { skip: process.platform !== 'linux' && '只在 Linux 上有 /proc/<pid>/stat' }, async (t) => {
  if (procState(process.pid) === null) {
    t.skip('这台机器读不到 /proc/<pid>/stat，跳过');
    return;
  }
  const dir = newDir('zombie');
  init(dir);
  const lockFile = team(dir, '.crew.lock');
  const out = path.join(TMP_ROOT, 'zombie.tar.gz');
  const ready = path.join(TMP_ROOT, 'zombie.ready');
  const stop = path.join(TMP_ROOT, 'zombie.stop');
  const parent = start(['-e', ZOMBIE_PARENT, ready, stop], 15000);
  const deadline = Date.now() + 6000;
  while (!fs.existsSync(ready) && Date.now() < deadline && parent.child.exitCode === null && parent.child.signalCode === null) await sleep(20);
  assert.ok(fs.existsSync(ready), `替身没有造出僵尸就结束了（退出码 ${parent.child.exitCode}）\n${parent.stderr}`);
  const zombie = Number(read(ready));
  const owner = (pid) => `${JSON.stringify({ pid, started: '2026-11-28T10:00:00.000Z', command: 'inbox file' })}\n`;

  // 1) 活着的进程（替身自己）留下的锁：照旧当它还在，命令排队等；锁一放就接着做完
  assert.ok(['R', 'S'].includes(procState(parent.child.pid)), '前提：替身自己活着');
  write(lockFile, owner(parent.child.pid));
  const waiting = startCrew(['export', '--project', dir, '--out', out], 15000);
  await sleep(600);
  assert.equal(waiting.child.exitCode, null, '锁的主人还活着：命令还在排队，没有被当成「已经不在了」');
  assert.equal(waiting.child.signalCode, null, '命令没有被超时杀掉');
  assert.ok(!fs.existsSync(out), '还在排队，没有出包');
  fs.unlinkSync(lockFile);
  const released = await finish(waiting, 10000, '排队的 export');
  assert.equal(released.code, 0, `锁放掉以后照常导出\n${released.stdout}\n${released.stderr}`);
  assert.ok(!fs.existsSync(lockFile), '自己抢到的锁用完即删');

  // 2) 僵尸留下的锁：不白等，立即按「进程已经不在了」拒绝；锁和项目文件都不动
  assert.equal(procState(zombie), 'Z', '前提：这个 pid 现在是个真僵尸');
  const stale = owner(zombie);
  write(lockFile, stale);
  const before = tree(team(dir));
  const rejectedOut = path.join(TMP_ROOT, 'zombie-stale.tar.gz');
  const rejected = await finish(startCrew(['export', '--project', dir, '--out', rejectedOut], 15000), 10000, '碰到僵尸锁的 export');
  fails(rejected, new RegExp(`锁文件 .*\\.crew\\.lock 是上一次 crew 命令留下的（进程 ${zombie}，2026-11-28T10:00:00\\.000Z 开始，inbox file），那个进程已经不在了.*脚本不会自动清掉它，也没有改动任何文件`));
  assert.doesNotMatch(rejected.stderr, /等了 5 秒/, '没有白等 5 秒再按「正在改」报错');
  assert.equal(rejected.stdout, '', '被拒绝时不打印成功输出');
  assert.equal(read(lockFile), stale, '别人留下的锁原样不动');
  assert.deepEqual(tree(team(dir)), before, '项目文件一个没动');
  assert.ok(!fs.existsSync(rejectedOut), '没有出包');
  assert.equal(procState(zombie), 'Z', '命令跑完时僵尸还占着 pid：判定靠的是状态字母 Z，不是「进程没了」');

  // 收尾：让替身回事件循环收尸退出；它不退出就杀掉，不留后台进程
  write(stop, '');
  const ended = await finish(parent, 5000, '造僵尸的替身');
  assert.equal(ended.code, 0, `替身应当正常退出\n${ended.stderr}`);
  assert.equal(procState(zombie), null, '替身退出时把这个僵尸收掉了');

  // 按提示手工移除后照常
  fs.unlinkSync(lockFile);
  const again = run(['export', '--project', dir, '--out', path.join(TMP_ROOT, 'zombie-again.tar.gz')]); // 换一个包名：同名包已存在时 export 本来就拒绝覆盖
  assert.equal(again.code, 0, again.stderr);
});

// ---------------------------------------------------------------- SKILL.md

test('SKILL.md 里的命令示例原样跑通（只替换路径占位），导出、导入、手艺包的示例也在其中', () => {
  const skill = read(path.join(REPO, 'SKILL.md'));
  assert.match(skill, /^---\nname: agent-crew\ndescription: [^\n]+\n---\n/, '开头是必要的 YAML 头');
  for (const command of ['init --project', 'export --project', 'import --project', 'craft-pack export', 'craft-pack import']) {
    assert.ok(skill.includes('--with-memloom'), 'SKILL.md 讲了可选的 --with-memloom 开关');
    assert.ok(skill.includes(`crew.mjs ${command}`), `SKILL.md 展示了已支持的命令：${command}`);
  }

  const commands = [];
  let inFence = false;
  for (const line of skill.split('\n')) {
    if (line.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence && line.startsWith('node ')) commands.push(line);
  }
  assert.equal(commands.length, 21, 'SKILL.md 里应有 21 条可运行示例');

  const dir = newDir('skill');
  const fresh = newDir('skill-fresh'); // 示例里的 <新项目目录>：一个空着的已有目录
  const projectPack = path.join(TMP_ROOT, 'skill-team.tar.gz');
  const craftPack = path.join(TMP_ROOT, 'skill-director.tar.gz');
  const tokenize = (line) => [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]);
  const exec = (command) => {
    const tokens = tokenize(command).map((arg) =>
      arg.replaceAll('<仓库路径>', REPO).replaceAll('<项目目录>', dir).replaceAll('<新项目目录>', fresh).replaceAll('<项目包>', projectPack).replaceAll('<手艺包>', craftPack),
    );
    assert.equal(tokens[0], 'node');
    assert.equal(tokens[1], CREW, '示例里的脚本路径就是仓库里的 scripts/crew.mjs');
    return ok(run(tokens.slice(2)));
  };
  commands.slice(0, 9).forEach(exec);
  assert.ok(read(team(dir, '.gitignore')).endsWith('\n/.mind.db*\n'), '第 9 条：--with-memloom 在 .team/.gitignore 里写了 /.mind.db*');
  assert.ok(!fs.existsSync(team(dir, '.mind.db')), '开关不创建、也不需要 .mind.db');
  // 项目级手艺：按 SKILL 的写法手工建 .team/CRAFT.md，一条标星、一条普通
  write(team(dir, 'CRAFT.md'), '# 项目手艺\n\n- ★ 片头固定 3 秒，谁也不能改。\n- 手写的普通条目，不进速览。\n');
  assert.ok(fs.existsSync(team(dir, 'roles', 'director', 'STATE.md')));
  assert.ok(fs.existsSync(team(dir, 'roles', 'editor', 'ROLE.md')));
  assert.ok(read(team(dir, 'BRIEF.md')).includes('`director` 导演、`editor` 剪辑'));
  assert.ok(read(path.join(dir, 'AGENTS.md')).endsWith('## 项目团队速览\n开始本项目工作前，请先阅读 `.team/BRIEF.md` 了解当前重点与避坑事项。\n'));

  // 第 10–16 条：提单 → 推进 → 结案 → 归档单子 → 归档角色 → 刷新速览 → 自检
  commands.slice(9, 16).forEach(exec);
  assert.ok(!fs.existsSync(team(dir, 'roles', 'editor')), '归档的角色不在 roles/ 下了');
  const months = fs.readdirSync(team(dir, 'archive', 'roles')).filter((name) => /^\d{4}-\d{2}$/.test(name));
  assert.equal(months.length, 1);
  const archivedRole = team(dir, 'archive', 'roles', months[0], 'editor');
  assert.ok(fs.existsSync(path.join(archivedRole, 'ROLE.md')), '角色文件随目录搬走');
  const issue = read(path.join(archivedRole, 'inbox', 'archive', months[0], '001-ep3-rough-cut', 'ISSUE.md'));
  assert.match(issue, /- 状态：已解决/, '示例里的交接单结了案');
  assert.ok(issue.includes('已解决：粗剪 v1 已出，放在 refs/cut-ep3-v1.md'));
  assert.ok(!read(team(dir, 'TEAM.md')).includes('`editor`'), '名册里没有它了');
  assert.doesNotMatch(read(team(dir, 'BRIEF.md')), /editor/, '刷新后的速览里没有它了');
  assert.ok(read(team(dir, 'BRIEF.md')).includes('`director` 导演'));
  assert.match(ok(run(['role', 'list', '--project', dir])).stdout, /共有 1 个角色：\n- director/);
  assert.equal(run(['check', '--project', dir]).code, 0);
  assert.match(read(team(dir, 'BRIEF.md')), /- 【项目手艺】片头固定 3 秒，谁也不能改。/, '项目级标星手艺进了速览');
  assert.doesNotMatch(read(team(dir, 'BRIEF.md')), /普通条目/, '没标星的项目手艺不进速览');
  assert.match(ok(run(['check', '--project', dir])).stdout, /- CRAFT\.md（项目级）：2 条手艺/);

  // 最后 5 条：导出项目包 → 导入空目录 → 自检；然后导演在原项目里又写了手艺（示例说明里的假设）→ 导出手艺包 → 追加到新项目里导演的 CRAFT.md
  commands.slice(16, 19).forEach(exec);
  const craft = team(dir, 'roles', 'director', 'CRAFT.md');
  write(craft, '# 导演手艺\n\n- 先定节奏再补画面。\n  来源：第 2 集返工，2026-11-20。\n- ★ 字号不小于 1080p 画布下的 48px。\n');
  commands.slice(19).forEach(exec);
  const projectId = JSON.parse(read(team(dir, 'manifest.json'))).project_id;
  assert.equal(JSON.parse(read(team(fresh, 'manifest.json'))).project_id, projectId, '导入干净目录后 project_id 不变');
  assert.equal(fs.readdirSync(team(fresh, 'roles')).join(), 'director', '归档掉的 editor 只在 archive/ 里，不回到 roles/');
  assert.equal(read(team(fresh, '.gitignore')), read(team(dir, '.gitignore')), '.team/.gitignore 是普通文字，随项目包原样带走');
  assert.equal(read(team(fresh, 'CRAFT.md')), read(team(dir, 'CRAFT.md')), '项目级手艺也随包带走');
  assert.ok(fs.existsSync(team(fresh, 'archive', 'roles', months[0], 'editor', 'ROLE.md')), '归档角色随包还原');
  assert.equal(run(['check', '--project', fresh]).code, 0);
  const importedCraft = read(team(fresh, 'roles', 'director', 'CRAFT.md'));
  assert.match(importedCraft, /^- 先定节奏再补画面。\n  来源：第 2 集返工，2026-11-20。$/m, '多行手艺原样带过去');
  assert.match(importedCraft, /^- ★ 字号/m);
  assert.match(importedCraft, /craft-pack import 追加/);
});

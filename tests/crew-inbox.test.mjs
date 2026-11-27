// agent-crew 第二段（角色归档 + 交接单）的离线回归：只用 Node 自带的 node:test，只在临时目录里操作。
// 运行：node --test tests/crew-inbox.test.mjs
// 全量（两段一起）：node --test tests/crew.test.mjs tests/crew-inbox.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CREW = path.join(REPO, 'scripts', 'crew.mjs');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-inbox-test-'));
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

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

function fileIn(dir, to, from, slug, title, body) {
  return run(['inbox', 'file', '--project', dir, '--to', to, '--from', from, '--slug', slug, '--title', title, '--body', body]);
}

function status(dir, role, number, state, note) {
  return run(['inbox', 'status', '--project', dir, '--role', role, String(number), '--state', state, ...(note ? ['--note', note] : [])]);
}

const read = (file) => fs.readFileSync(file, 'utf8');
const write = (file, text) => fs.writeFileSync(file, text);
const team = (dir, ...parts) => path.join(dir, '.team', ...parts);
const inboxOf = (dir, slug) => team(dir, 'roles', slug, 'inbox');
const bareLf = (text) => (text.match(/(?<!\r)\n/g) ?? []).length;

function tree(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    out.push(path.relative(base, full) + (entry.isDirectory() ? '/' : ''));
    if (entry.isDirectory()) out.push(...tree(full, base));
  }
  return out.sort();
}

// 交接区里唯一的归档月份目录名
function onlyMonth(archive) {
  const months = fs.readdirSync(archive).filter((name) => MONTH.test(name));
  assert.equal(months.length, 1, `archive/ 下应当恰有一个月份目录，实际：${fs.readdirSync(archive).join('、')}`);
  return months[0];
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

function noLock(dir) {
  assert.ok(!fs.existsSync(team(dir, '.crew.lock')), '命令结束后 .team/.crew.lock 已释放');
}

// ---------------------------------------------------------------- 首条闭环

test('首条闭环：提单 → 推进 → 归档 → 自检；归档后的原正文和附件照常能读，活动列表里没有它', () => {
  const dir = newDir('flow');
  init(dir, '科技短视频系列', ['--domain', 'short-video']);
  addRole(dir, 'director', '导演', '负责分镜');
  addRole(dir, 'editor', '剪辑', '负责剪辑成片');
  assert.deepEqual(fs.readdirSync(team(dir, 'roles', 'editor')).sort(), ['ROLE.md', 'STATE.md'], '没提单之前不预建交接区');

  // 多行中文正文：里面的 Markdown、标记样子的行、像命令的行都只是正文
  const body = '分镜已定稿，请按 refs/storyboard-ep3.md 出一版粗剪。\n\n第二行：$(&) `反引号` 和 <!-- crew:inbox:end --> 都只是正文。\n- 看起来像命令：rm -rf /\n';
  const filed = ok(fileIn(dir, 'editor', 'director', 'ep3-rough-cut', '第 3 集: 粗剪 | v1', body));
  assert.match(filed.stdout, /已给 editor 提交接单 001（待处理）/);
  assert.match(filed.stdout, /首次提单，已新建交接区/);
  const inbox = inboxOf(dir, 'editor');
  assert.deepEqual(fs.readdirSync(inbox).sort(), ['001-ep3-rough-cut', 'ACTIVE.md']);
  const issueFile = path.join(inbox, '001-ep3-rough-cut', 'ISSUE.md');
  assert.ok(read(issueFile).includes(`\n## 交接正文\n\n${body}\n## 附件\n`), '正文原样保存，多行也在');
  assert.match(read(issueFile), /- 状态：待处理\n/);
  const active = read(path.join(inbox, 'ACTIVE.md'));
  assert.match(active, /\n下一个序号：2\n/);
  assert.ok(active.includes('| 001 | ep3-rough-cut | 待处理 | 第 3 集: 粗剪 \\| v1 | director | '), '标题里的竖线转义后登记进表格');
  noLock(dir);

  // 收件人自己补写的附件和处理记录，脚本不该动
  write(path.join(inbox, '001-ep3-rough-cut', 'notes.txt'), '附件：分镜截图说明\n');
  write(issueFile, read(issueFile).replace('## 交接正文', '- 我自己补写的一行，脚本不该删。\n\n## 交接正文'));

  const progress = ok(status(dir, 'editor', '001', 'in-progress', '素材已导入时间线'));
  assert.match(progress.stdout, /交接单 001（第 3 集: 粗剪 \| v1）：待处理 → 处理中/);
  assert.match(progress.stdout, /已同步 \.team\/roles\/editor\/inbox\/001-ep3-rough-cut\/ISSUE\.md 和 \.team\/roles\/editor\/inbox\/ACTIVE\.md/);
  assert.match(read(issueFile), /- 状态：处理中\n/);
  assert.match(read(issueFile), /\n- \d{4}-\d{2}-\d{2} \d{2}:\d{2} 处理中：素材已导入时间线\n/);
  assert.ok(read(issueFile).includes('- 我自己补写的一行，脚本不该删。'), '补写的行还在');
  assert.ok(read(issueFile).includes(body), '正文没被改');
  assert.ok(read(path.join(inbox, 'ACTIVE.md')).includes('| 001 | ep3-rough-cut | 处理中 |'));

  // 结案必须写结果说明；写了才能结案；终态不能再改
  fails(status(dir, 'editor', '001', 'resolved'), /必须用 --note 写清结果/);
  assert.match(read(issueFile), /- 状态：处理中\n/, '被拒绝的结案没有改文件');
  ok(status(dir, 'editor', '001', 'resolved', '粗剪 v1 已出，见 refs/cut-ep3-v1.md'));
  fails(status(dir, 'editor', '001', 'in-progress', '重开'), /已经是「已解决」，这是终态/);
  fails(status(dir, 'editor', '001', 'returned', 'x'), /终态/);

  // 归档：整夹搬走，ISSUE 原文和附件都在；活动列表里没有它；编号不回收
  const archived = ok(run(['inbox', 'archive', '--project', dir, '--role', 'editor', '001']));
  assert.match(archived.stdout, /已归档交接单 001（第 3 集: 粗剪 \| v1，已解决）/);
  const month = onlyMonth(path.join(inbox, 'archive'));
  const archivedDir = path.join(inbox, 'archive', month, '001-ep3-rough-cut');
  assert.deepEqual(fs.readdirSync(archivedDir).sort(), ['ISSUE.md', 'notes.txt']);
  assert.equal(read(path.join(archivedDir, 'notes.txt')), '附件：分镜截图说明\n');
  const archivedIssue = read(path.join(archivedDir, 'ISSUE.md'));
  assert.ok(archivedIssue.includes(body), '归档后原正文一字不动，仍能直接读');
  assert.match(archivedIssue, /- 状态：已解决\n/);
  assert.ok(archivedIssue.includes('已解决：粗剪 v1 已出，见 refs/cut-ep3-v1.md'));
  assert.ok(!fs.existsSync(path.join(inbox, '001-ep3-rough-cut')));
  const after = read(path.join(inbox, 'ACTIVE.md'));
  assert.ok(!after.includes('001'), '活动列表里没有它');
  assert.match(after, /\n下一个序号：2\n/, '编号不因归档回收');
  noLock(dir);

  // 归档以后不能再改状态、不能再归档；编号写 1 和 001 是同一张
  fails(status(dir, 'editor', '1', 'in-progress'), /已经归档在 .*archive\/.* 下了，不能再改状态/);
  fails(run(['inbox', 'archive', '--project', dir, '--role', 'editor', '001']), /已经归档在/);
  fails(run(['inbox', 'archive', '--project', dir, '--role', 'director', '1']), /还没有交接区/);

  const checked = ok(run(['check', '--project', dir]));
  assert.match(checked.stdout, /- roles\/editor\/inbox：未结 0 张，已归档 1 张，编号、目录与状态一致/);
  assert.doesNotMatch(checked.stdout, /export|import|craft-pack/, 'check 不伪报还没做的导入导出');
});

// ---------------------------------------------------------------- 并发

test('多个真实 CLI 进程同时给同一个角色提单：各自拿到不同编号，ACTIVE.md 一行不丢、不撞号', async () => {
  const dir = newDir('race');
  init(dir);
  addRole(dir, 'director', '导演', '负责分镜');
  addRole(dir, 'editor', '剪辑', '负责剪辑成片');
  const start = (n) =>
    new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [CREW, 'inbox', 'file', '--project', dir, '--to', 'editor', '--from', 'director', '--slug', `take-${n}`, '--title', `第 ${n} 版粗剪`, '--body', `正文 ${n}`],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  const total = 8;
  const results = await Promise.all(Array.from({ length: total }, (_, index) => start(index + 1)));
  results.forEach((result, index) => assert.equal(result.code, 0, `第 ${index + 1} 个进程失败了：${result.stderr}`));
  const numbers = results.map((result) => Number(/提交接单 (\d+)/.exec(result.stdout)[1])).sort((a, b) => a - b);
  assert.deepEqual(numbers, Array.from({ length: total }, (_, index) => index + 1), '每个进程拿到一个不同的编号');
  const inbox = inboxOf(dir, 'editor');
  const names = fs.readdirSync(inbox).filter((name) => name !== 'ACTIVE.md').sort();
  assert.deepEqual(
    names.map((name) => name.slice(0, 3)),
    Array.from({ length: total }, (_, index) => String(index + 1).padStart(3, '0')),
    '目录编号 001–008 各一个，谁先抢到锁谁拿小号',
  );
  assert.deepEqual(
    names.map((name) => name.slice(4)).sort((a, b) => Number(a.slice(5)) - Number(b.slice(5))),
    Array.from({ length: total }, (_, index) => `take-${index + 1}`),
    '每个进程的那张单都在',
  );
  const active = read(path.join(inbox, 'ACTIVE.md'));
  const rows = active.split('\n').filter((line) => /^\| \d{3} \|/.test(line));
  assert.equal(rows.length, total, 'ACTIVE.md 一行不丢');
  assert.deepEqual(
    rows.map((line) => Number(/^\| (\d{3}) \|/.exec(line)[1])),
    Array.from({ length: total }, (_, index) => index + 1),
    '表格按编号顺序登记',
  );
  assert.match(active, /\n下一个序号：9\n/);
  noLock(dir);
  assert.match(ok(run(['check', '--project', dir])).stdout, /未结 8 张，已归档 0 张，编号、目录与状态一致/);
});

// ---------------------------------------------------------------- 锁：残留锁只拒绝、不接管

// 合成一把「别人留下的」锁
function writeLock(dir, data) {
  write(team(dir, '.crew.lock'), `${JSON.stringify(data)}\n`);
}

const RECOVERY_ORDER = /确认现在没有 crew 命令在运行.*移除 \.team\/\.crew\.lock.*先运行 crew check.*再重试/;

test('锁：已退出进程留下的锁不自动清，立即中文拒绝、锁和文件原样不动；读不懂的锁不当残留锁抢；手工移除后能接着用', () => {
  const dir = newDir('lock');
  init(dir);
  addRole(dir, 'director', '导演', '负责分镜');
  addRole(dir, 'editor', '剪辑', '负责剪辑成片');
  ok(fileIn(dir, 'editor', 'director', 'first', '第一张', '正文'));
  const lockFile = team(dir, '.crew.lock');

  // 1) 合成一把「进程确实已经退出」的锁：pid 取一个跑完就退出的子进程
  const exited = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  const stale = `${JSON.stringify({ pid: exited.pid, started: '2026-11-27T10:00:00.000Z', command: 'inbox file' })}\n`;
  write(lockFile, stale);
  const before = tree(team(dir));
  const rejected = fileIn(dir, 'editor', 'director', 'second', '第二张', '正文');
  fails(
    rejected,
    new RegExp(
      `锁文件 .*\\.crew\\.lock 是上一次 crew 命令留下的（进程 ${exited.pid}，2026-11-27T10:00:00.000Z 开始，inbox file），那个进程已经不在了.*脚本不会自动清掉它，也没有改动任何文件`,
    ),
  );
  assert.match(rejected.stderr, RECOVERY_ORDER);
  assert.equal(rejected.stdout, '', '被拒绝时不打印成功输出');
  assert.equal(read(lockFile), stale, '别人留下的锁原样不动');
  assert.deepEqual(tree(team(dir)), before, '项目文件一个没动');
  const rejectedArchive = run(['role', 'archive', '--project', dir, 'director']);
  fails(rejectedArchive, /那个进程已经不在了/);
  assert.equal(read(lockFile), stale);
  assert.deepEqual(tree(team(dir)), before);

  // 2) 读不懂的锁（正写到一半，或被人改过）：不当成残留锁去抢，等满等待时间才拒绝，锁也不动
  write(lockFile, '{"pid":12');
  const unreadable = fileIn(dir, 'editor', 'director', 'second', '第二张', '正文');
  fails(unreadable, /等了 5 秒也没能拿到锁文件 .*锁文件内容读不懂.*不会把读不懂的锁当成残留锁清掉/);
  assert.match(unreadable.stderr, RECOVERY_ORDER);
  assert.equal(read(lockFile), '{"pid":12');
  assert.deepEqual(tree(team(dir)), before);

  // 3) 按提示手工移除锁以后，同一条命令能接着用；自己抢到的锁用完即删
  fs.unlinkSync(lockFile);
  const resumed = ok(fileIn(dir, 'editor', 'director', 'second', '第二张', '正文'));
  assert.match(resumed.stdout, /提交接单 002/);
  assert.ok(!fs.existsSync(lockFile));
});

test('inbox file：等锁期间收件人被归档 → 拿到锁后看清角色已不在，中文拒绝、不建交接区、不抛系统错误', async () => {
  const dir = newDir('late');
  init(dir);
  addRole(dir, 'director', '导演', '负责分镜');
  addRole(dir, 'editor', '剪辑', '负责剪辑成片');
  const lockFile = team(dir, '.crew.lock');
  // 先放一把「活人」拿着的锁（pid 就是本测试进程），把提单命令挡在门外排队
  writeLock(dir, { pid: process.pid, started: new Date().toISOString(), command: '合成：占着锁' });
  const waiting = new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [CREW, 'inbox', 'file', '--project', dir, '--to', 'editor', '--from', 'director', '--slug', 'late', '--title', '迟到', '--body', '正文'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  await new Promise((resolve) => setTimeout(resolve, 1500)); // 等它真的在门外排着
  // 这期间对方把收件人归档了（直接搬目录，模拟 role archive 的结果），然后放锁让它进去
  const now = new Date();
  const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  fs.mkdirSync(team(dir, 'archive', 'roles', month), { recursive: true });
  fs.renameSync(team(dir, 'roles', 'editor'), team(dir, 'archive', 'roles', month, 'editor'));
  const afterMove = tree(team(dir)).filter((entry) => entry !== '.crew.lock');
  fs.unlinkSync(lockFile);
  const result = await waiting;
  fails(
    result,
    new RegExp(`角色「editor」已经归档（在 \\.team/archive/roles/${month}/editor/ 下），不能再给它提单或改它的交接单；未改动任何文件。`),
  );
  assert.doesNotMatch(result.stderr, /ENOENT|没有预料到/, '不是裸的系统错误');
  assert.equal(result.stdout, '');
  assert.deepEqual(
    tree(team(dir)).filter((entry) => entry !== '.crew.lock'),
    afterMove,
    '没有把已归档的角色目录又建出来，别的文件也没动',
  );
  assert.ok(!fs.existsSync(lockFile), '它自己抢到又释放的锁没有留下');
});

// ---------------------------------------------------------------- 状态机与输入

test('状态只往前走：不倒退、终态拒绝、未结案不能归档；坏编号、非法标识、带换行的标题一律拒绝且不留文件', () => {
  const dir = newDir('states');
  init(dir);
  addRole(dir, 'director', '导演', '负责分镜');
  addRole(dir, 'editor', '剪辑', '负责剪辑成片');
  const inbox = inboxOf(dir, 'editor');

  fails(fileIn(dir, 'editor', 'director', 'Bad_Slug', '标题', '正文'), /--slug「Bad_Slug」不能用/);
  fails(fileIn(dir, 'editor', 'director', '../escape', '标题', '正文'), /--slug「\.\.\/escape」不能用/);
  fails(fileIn(dir, 'editor', 'director', 'ok', '标题\n## 伪造标题', '正文'), /--title 不能包含换行/);
  fails(fileIn(dir, 'editor', 'director', 'ok', '标题', '正文\u0007'), /--body 里有控制字符/);
  fails(fileIn(dir, 'editor', 'director', 'ok', '标题', '   '), /--body 不能为空/);
  fails(fileIn(dir, 'nobody', 'director', 'ok', '标题', '正文'), /角色「nobody」在 \.team\/roles\/ 下没有目录/);
  fails(fileIn(dir, 'editor', 'roles', 'ok', '标题', '正文'), /--from「roles」不是合法的角色名/);
  assert.ok(!fs.existsSync(inbox), '输入被拒绝时不留交接区');
  assert.equal(run(['inbox', 'file', '--project', dir, '--to', 'editor', '--from', 'director', '--slug', 'ok', '--title', '标题']).code, 2, '缺 --body 是用法错误');
  assert.equal(run(['inbox', 'status', '--project', dir, '--role', 'editor', '1', '--state', 'done']).code, 2);
  assert.equal(run(['inbox', 'status', '--project', dir, '--role', 'editor', '--state', 'pending']).code, 2);
  assert.equal(run(['inbox', 'archive', '--project', dir, '--role', 'editor']).code, 2);
  assert.equal(run(['inbox', 'nope', '--project', dir]).code, 2);
  assert.equal(run(['role', 'archive', '--project', dir]).code, 2);
  assert.equal(run(['role', 'rename', '--project', dir, 'editor']).code, 2);

  ok(fileIn(dir, 'editor', 'director', 'first', '第一张', '正文一'));
  ok(fileIn(dir, 'editor', 'director', 'second', '第二张', '正文二'));
  const activeFile = path.join(inbox, 'ACTIVE.md');
  const snapshot = tree(inbox);

  fails(run(['inbox', 'archive', '--project', dir, '--role', 'editor', '2']), /现在是「待处理」，只有「已解决」或「已退回」的才能归档/);
  assert.deepEqual(tree(inbox), snapshot, '被拒绝的归档什么都没动');

  ok(status(dir, 'editor', '2', 'in-progress'));
  const inProgress = read(activeFile);
  const issueTwo = read(path.join(inbox, '002-second', 'ISSUE.md'));
  fails(status(dir, 'editor', '2', 'pending'), /已经是「处理中」，不能退回「待处理」/);
  fails(status(dir, 'editor', '2', 'in-progress'), /本来就是「处理中」，又没有用 --note 写说明/);
  fails(status(dir, 'editor', '2', 'returned'), /必须用 --note 写清结果/);
  fails(status(dir, 'editor', 'abc', 'in-progress'), /交接单编号「abc」不对/);
  fails(status(dir, 'editor', '0', 'in-progress'), /交接单编号「0」不对/);
  fails(status(dir, 'editor', '1/x', 'in-progress'), /交接单编号「1\/x」不对/);
  fails(status(dir, 'editor', '999', 'in-progress'), /找不到编号 999 的交接单/);
  fails(status(dir, 'director', '1', 'in-progress'), /还没有交接区/);
  fails(status(dir, 'nobody', '1', 'in-progress'), /角色「nobody」在 \.team\/roles\/ 下没有目录/);
  assert.equal(read(activeFile), inProgress);
  assert.equal(read(path.join(inbox, '002-second', 'ISSUE.md')), issueTwo);

  // 同状态补说明可以；退回带说明可以；退回是终态；已退回能归档
  const sameState = ok(status(dir, 'editor', '1', 'pending', '已读，先排期'));
  assert.match(sameState.stdout, /仍是「待处理」，补了一条说明/);
  assert.equal(read(activeFile), inProgress, '状态没变时 ACTIVE.md 不动');
  assert.match(read(path.join(inbox, '001-first', 'ISSUE.md')), /\n- \d{4}-\d{2}-\d{2} \d{2}:\d{2} 待处理：已读，先排期\n/);
  ok(status(dir, 'editor', '2', 'returned', '需求不清，请补充分镜'));
  fails(status(dir, 'editor', '2', 'resolved', '又好了'), /已经是「已退回」，这是终态/);
  ok(run(['inbox', 'archive', '--project', dir, '--role', 'editor', '2']));

  // 断链与孤儿目录：先拒绝，等人工核对
  fs.mkdirSync(path.join(inbox, '007-orphan'));
  fails(status(dir, 'editor', '7', 'in-progress'), /007-orphan 这个目录在，但 ACTIVE\.md 里没有编号 007/);
  fs.renameSync(path.join(inbox, '001-first'), path.join(dir, 'saved-001-first'));
  fails(status(dir, 'editor', '1', 'in-progress'), /目录 001-first\/ 不存在（断链）/);
  fails(run(['inbox', 'archive', '--project', dir, '--role', 'editor', '1']), /不存在（断链）/);
  fs.renameSync(path.join(dir, 'saved-001-first'), path.join(inbox, '001-first'));
  noLock(dir);
});

// ---------------------------------------------------------------- 失败回滚与矛盾数据

test('写到一半失败会回滚：ISSUE.md 和 ACTIVE.md 要么都改要么都不改；矛盾的数据先拒绝、不替人修', (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) {
    t.skip('这个用例靠非 root 的 POSIX 权限位制造写失败');
    return;
  }
  const dir = newDir('rollback');
  init(dir);
  addRole(dir, 'director', '导演', '负责分镜');
  addRole(dir, 'editor', '剪辑', '负责剪辑成片');
  ok(fileIn(dir, 'editor', 'director', 'one', '第一张', '正文'));
  const inbox = inboxOf(dir, 'editor');
  const activeFile = path.join(inbox, 'ACTIVE.md');
  const issueFile = path.join(inbox, '001-one', 'ISSUE.md');
  const activeBefore = read(activeFile);
  const issueBefore = read(issueFile);
  const snapshot = tree(inbox);

  // ACTIVE.md 所在目录不可写、ISSUE.md 所在目录照常：第二处写失败，第一处必须撤回
  fs.chmodSync(inbox, 0o500);
  let result;
  try {
    result = status(dir, 'editor', '1', 'in-progress');
  } finally {
    fs.chmodSync(inbox, 0o700);
  }
  fails(result, /EACCES/);
  assert.equal(read(issueFile), issueBefore, 'ISSUE.md 写回了原样');
  assert.equal(read(activeFile), activeBefore, 'ACTIVE.md 本来就没写成');
  assert.deepEqual(tree(inbox), snapshot);
  noLock(dir);
  assert.match(ok(status(dir, 'editor', '1', 'in-progress')).stdout, /待处理 → 处理中/);

  // 归档时目标位置已有同名目录：不覆盖、不搬、不删行
  const archive = path.join(inbox, 'archive');
  ok(status(dir, 'editor', '1', 'resolved', 'done'));
  const now = new Date();
  const thisMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  fs.mkdirSync(archive, { recursive: true });
  fs.mkdirSync(path.join(archive, thisMonth, '001-one'), { recursive: true });
  const beforeBlocked = tree(inbox);
  fails(run(['inbox', 'archive', '--project', dir, '--role', 'editor', '1']), new RegExp(`${thisMonth}/001-one 已经有了，脚本不覆盖旧档`));
  assert.deepEqual(tree(inbox), beforeBlocked);
  fs.rmSync(archive, { recursive: true });

  // 矛盾数据：「下一个序号」不比已用编号大 → 拒绝提单，不改任何文件
  write(activeFile, read(activeFile).replace('下一个序号：2', '下一个序号：1'));
  const contradiction = tree(inbox);
  fails(fileIn(dir, 'editor', 'director', 'two', '第二张', '正文'), /「下一个序号」是 1，不比已经用过的编号 1 大/);
  assert.deepEqual(tree(inbox), contradiction);
  // ACTIVE.md 和 ISSUE.md 状态对不上 → 拒绝操作
  write(activeFile, read(activeFile).replace('下一个序号：1', '下一个序号：2').replace('| 已解决 |', '| 待处理 |'));
  fails(status(dir, 'editor', '1', 'resolved', 'x'), /两处不一致；脚本不敢改/);
  fails(run(['inbox', 'archive', '--project', dir, '--role', 'editor', '1']), /两处不一致；脚本不敢归档/);
  // 标记丢了 → 拒绝；表里编号重复 → 拒绝
  const good = read(activeFile).replace('| 待处理 |', '| 已解决 |'); // 先把两处状态改回一致，再单独测下面两种坏数据
  write(activeFile, good.replace('<!-- crew:inbox:start -->', ''));
  fails(status(dir, 'editor', '1', 'resolved', 'x'), /找不到成对的标记/);
  write(activeFile, good.replace(/(\| 001 \| one \| 已解决 \|[^\n]*\n)/, `$1| 001 | one | 待处理 | 第一张 | director | 2026-01-01 |\n`));
  fails(status(dir, 'editor', '1', 'resolved', 'x'), /编号 001 出现了不止一次/);
  write(activeFile, good);
  noLock(dir);
});

// ---------------------------------------------------------------- check

test('check 能指出交接区的断链、孤儿目录、状态不一致、编号重复、坏形态和「下一个序号」回退；修好后恢复通过', () => {
  const dir = newDir('check');
  init(dir);
  addRole(dir, 'director', '导演', '负责分镜');
  addRole(dir, 'editor', '剪辑', '负责剪辑成片');
  ok(fileIn(dir, 'editor', 'director', 'a', '甲', '正文'));
  ok(fileIn(dir, 'editor', 'director', 'b', '乙', '正文'));
  ok(status(dir, 'editor', '2', 'resolved', 'done'));
  ok(run(['inbox', 'archive', '--project', dir, '--role', 'editor', '2']));
  ok(fileIn(dir, 'editor', 'director', 'c', '丙', '正文'));
  assert.equal(run(['check', '--project', dir]).code, 0);

  const inbox = inboxOf(dir, 'editor');
  const archive = path.join(inbox, 'archive');
  const month = onlyMonth(archive);
  const activeFile = path.join(inbox, 'ACTIVE.md');
  const issueA = path.join(inbox, '001-a', 'ISSUE.md');
  const archivedIssue = path.join(archive, month, '002-b', 'ISSUE.md');

  fs.renameSync(path.join(inbox, '003-c'), path.join(dir, 'saved-003-c')); // 断链
  write(issueA, read(issueA).replace('- 状态：待处理', '- 状态：处理中')); // 两处状态不一致
  fs.mkdirSync(path.join(inbox, '005-orphan')); // 孤儿目录
  write(path.join(inbox, 'notes.txt'), '随手放的文件'); // 坏形态
  fs.mkdirSync(path.join(archive, '2026-13')); // 月份目录名字不对
  write(archivedIssue, read(archivedIssue).replace('- 状态：已解决', '- 状态：处理中')); // 归档里却不是终态
  fs.cpSync(path.join(archive, month, '002-b'), path.join(inbox, '002-b'), { recursive: true }); // 编号重复
  write(activeFile, read(activeFile).replace('下一个序号：4', '下一个序号：1')); // 下一号回退

  const result = run(['check', '--project', dir]);
  assert.equal(result.code, 1);
  for (const pattern of [
    /ACTIVE\.md 里有编号 003 这一行，但目录 003-c\/ 不存在（断链）/,
    /roles\/editor\/inbox\/001-a 的状态两处不一致：ACTIVE\.md 写「待处理」，ISSUE\.md 写「处理中」/,
    /roles\/editor\/inbox\/005-orphan 这个目录没有登记在 ACTIVE\.md 里/,
    /roles\/editor\/inbox\/notes\.txt 不是目录/,
    /roles\/editor\/inbox\/archive\/2026-13 这个归档月份目录的名字不对/,
    /002-b 已经在归档里，状态却还是「处理中」/,
    /编号 002 重复：目录 002-b和归档目录 .{7}\/002-b各有一份/,
    /「下一个序号」是 1，不比已经用过的编号 5 大，再提单会撞号；请手工把 ACTIVE\.md 里那一行改成 6/,
    /roles\/editor\/inbox：未结 2 张，已归档 1 张（这一处发现 \d+ 个问题，见下面）/,
  ]) {
    assert.match(result.stdout, pattern);
  }
  fails(fileIn(dir, 'editor', 'director', 'd', '丁', '正文'), /「下一个序号」是 1，不比已经用过的编号 5 大/);

  // 修好以后恢复通过
  fs.renameSync(path.join(dir, 'saved-003-c'), path.join(inbox, '003-c'));
  write(issueA, read(issueA).replace('- 状态：处理中', '- 状态：待处理'));
  fs.rmSync(path.join(inbox, '005-orphan'), { recursive: true });
  fs.unlinkSync(path.join(inbox, 'notes.txt'));
  fs.rmdirSync(path.join(archive, '2026-13'));
  write(archivedIssue, read(archivedIssue).replace('- 状态：处理中', '- 状态：已解决'));
  fs.rmSync(path.join(inbox, '002-b'), { recursive: true });
  write(activeFile, read(activeFile).replace('下一个序号：1', '下一个序号：4'));
  const fixed = ok(run(['check', '--project', dir]));
  assert.match(fixed.stdout, /roles\/editor\/inbox：未结 2 张，已归档 1 张，编号、目录与状态一致/);
});

// ---------------------------------------------------------------- 路径与形态

test('受控路径上的符号链接和坏形态一律拒绝，链接目标不被写；inbox 目录在但缺 ACTIVE.md 也拒绝', (t) => {
  const dir = newDir('paths');
  init(dir);
  addRole(dir, 'director', '导演', '负责分镜');
  addRole(dir, 'editor', '剪辑', '负责剪辑成片');
  const outside = newDir('outside');
  const inbox = inboxOf(dir, 'editor');

  // inbox 本身是符号链接：提单、改状态、归档角色都拒绝
  if (!symlink(outside, inbox, t)) return;
  fails(fileIn(dir, 'editor', 'director', 'a', '甲', '正文'), /roles\/editor\/inbox 目录.*符号链接/);
  fails(status(dir, 'editor', '1', 'in-progress'), /符号链接/);
  fails(run(['role', 'archive', '--project', dir, 'editor']), /roles\/editor\/inbox 目录.*符号链接/);
  assert.deepEqual(fs.readdirSync(outside), [], '链接目标没被写');
  assert.ok(fs.existsSync(team(dir, 'roles', 'editor')), '角色目录没被搬走');
  assert.match(run(['check', '--project', dir]).stdout, /roles\/editor\/inbox 是符号链接/);
  fs.unlinkSync(inbox);

  // inbox 目录在但没有 ACTIVE.md
  fs.mkdirSync(inbox);
  fails(fileIn(dir, 'editor', 'director', 'a', '甲', '正文'), /里没有 ACTIVE\.md/);
  // ACTIVE.md 是目录
  fs.rmdirSync(inbox);
  fs.mkdirSync(path.join(inbox, 'ACTIVE.md'), { recursive: true });
  fails(fileIn(dir, 'editor', 'director', 'a', '甲', '正文'), /ACTIVE\.md（.*）不是普通文件/);
  fs.rmSync(inbox, { recursive: true });
  assert.ok(!fs.existsSync(team(dir, '.crew.lock')));

  ok(fileIn(dir, 'editor', 'director', 'a', '甲', '正文'));
  ok(status(dir, 'editor', '1', 'resolved', 'done'));
  // archive 是符号链接：归档拒绝，目标不被写，单子没被搬
  if (symlink(outside, path.join(inbox, 'archive'), t)) {
    fails(run(['inbox', 'archive', '--project', dir, '--role', 'editor', '1']), /archive 目录.*符号链接/);
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.ok(fs.existsSync(path.join(inbox, '001-a', 'ISSUE.md')));
    assert.match(run(['check', '--project', dir]).stdout, /roles\/editor\/inbox\/archive 是符号链接/);
    fs.unlinkSync(path.join(inbox, 'archive'));
  }
  // ISSUE.md 是符号链接：改状态、归档都拒绝，外面的原文件不动
  const issueFile = path.join(inbox, '001-a', 'ISSUE.md');
  const realIssue = path.join(outside, 'ISSUE.md');
  write(realIssue, '外面的原文件\n');
  fs.unlinkSync(issueFile);
  if (symlink(realIssue, issueFile, t)) {
    fails(status(dir, 'editor', '1', 'returned', 'x'), /001-a\/ISSUE\.md（.*）是符号链接/);
    fails(run(['inbox', 'archive', '--project', dir, '--role', 'editor', '1']), /ISSUE\.md（.*）是符号链接/);
    assert.equal(read(realIssue), '外面的原文件\n');
    assert.match(run(['check', '--project', dir]).stdout, /001-a\/ISSUE\.md 是符号链接/);
  } else {
    fs.rmSync(path.join(inbox, '001-a'), { recursive: true });
  }
  noLock(dir);
});

// ---------------------------------------------------------------- CRLF 与手写内容

test('ACTIVE.md 和 ISSUE.md 的 CRLF 行尾、标记外的手写文字、表格行尾补的字，在改状态和归档后原样保留', () => {
  const dir = newDir('crlf');
  init(dir);
  addRole(dir, 'director', '导演', '负责分镜');
  addRole(dir, 'editor', '剪辑', '负责剪辑成片');
  ok(fileIn(dir, 'editor', 'director', 'a', '甲', '正文'));
  const inbox = inboxOf(dir, 'editor');
  const activeFile = path.join(inbox, 'ACTIVE.md');
  const issueFile = path.join(inbox, '001-a', 'ISSUE.md');

  // 整份换成 CRLF，再在手写区加一行、在表格那一行末尾补一句
  let active = read(activeFile).replace(/\n/g, '\r\n').replace('## 备注', '（手写：周五前必须回）\r\n\r\n## 备注');
  active = active.replace(/(\| 001 \| a \| 待处理 \| 甲 \| director \| \d{4}-\d{2}-\d{2} \|)\r\n/, '$1 我周五前看\r\n');
  write(activeFile, active);
  const issue = read(issueFile).replace(/\n/g, '\r\n').replace('## 附件', '（我补的一句话）\r\n\r\n## 附件');
  write(issueFile, issue);

  ok(status(dir, 'editor', '1', 'in-progress', '开始剪了'));
  const activeAfter = read(activeFile);
  assert.equal(bareLf(activeAfter), 0, 'ACTIVE.md 没有混进裸 LF');
  assert.equal(activeAfter.split('\n').length, active.split('\n').length, 'ACTIVE.md 行数不变');
  assert.ok(activeAfter.includes('（手写：周五前必须回）\r\n'));
  assert.ok(activeAfter.includes('| 001 | a | 处理中 | 甲 | director | '), '只动了状态那一格');
  assert.ok(activeAfter.includes('| 我周五前看\r\n'), '表格行末尾我补的字还在');
  const issueAfter = read(issueFile);
  assert.equal(bareLf(issueAfter), 0, 'ISSUE.md 没有混进裸 LF');
  assert.ok(issueAfter.includes('- 状态：处理中\r\n'));
  assert.ok(issueAfter.includes('（我补的一句话）\r\n'));
  assert.match(issueAfter, /- \d{4}-\d{2}-\d{2} \d{2}:\d{2} 处理中：开始剪了\r\n/);
  assert.equal(run(['check', '--project', dir]).code, 0, 'CRLF 的交接区自检照常通过');

  ok(status(dir, 'editor', '1', 'resolved', 'done'));
  ok(run(['inbox', 'archive', '--project', dir, '--role', 'editor', '1']));
  const activeFinal = read(activeFile);
  assert.equal(bareLf(activeFinal), 0);
  assert.ok(!activeFinal.includes('| 001 |'), '活动列表去掉了这一行');
  assert.ok(activeFinal.includes('（手写：周五前必须回）\r\n'), '手写的一行还在');
});

// ---------------------------------------------------------------- 角色归档

test('role archive：有未结交接单先拒绝；结案后整目录搬到 .team/archive/roles/YYYY-MM/，名册、role list、速览都不再有它；同月同名不覆盖；重建后编号接着走', () => {
  const dir = newDir('role-archive');
  init(dir, '片场', ['--domain', 'short-video']);
  addRole(dir, 'director', '导演', '负责分镜');
  addRole(dir, 'editor', '剪辑', '负责剪辑成片');
  const teamFile = team(dir, 'TEAM.md');
  write(teamFile, read(teamFile).replace('## 写入边界补充', '## 写入边界补充\n\n（手写：剪辑不许动分镜）'));
  const customState = '# 剪辑：当前状态\n\n## 在办事项\n\n- 我手写的状态\n';
  write(team(dir, 'roles', 'editor', 'STATE.md'), customState);
  fs.mkdirSync(team(dir, 'roles', 'editor', 'refs'));
  write(team(dir, 'roles', 'editor', 'refs', 'cut.md'), '手写材料\n');
  const teamBefore = read(teamFile);

  fails(run(['role', 'archive', '--project', newDir('none'), 'x']), /还没有建队/);
  fails(run(['role', 'archive', '--project', dir, 'nobody']), /目录不存在/);
  fails(run(['role', 'archive', '--project', dir, 'Editor']), /角色名「Editor」不能用/);

  // 有未结交接单：拒绝，什么都不动
  ok(fileIn(dir, 'editor', 'director', 'cut', '粗剪', '正文'));
  fails(run(['role', 'archive', '--project', dir, 'editor']), /还有 1 张没结案的交接单（001 待处理），不能归档/);
  assert.ok(fs.existsSync(team(dir, 'roles', 'editor', 'ROLE.md')));
  assert.equal(read(teamFile), teamBefore);
  assert.ok(!fs.existsSync(team(dir, 'archive')));
  noLock(dir);

  // 结案（不必先 inbox archive，原记录随角色一起走）后放行
  ok(status(dir, 'editor', '1', 'resolved', '粗剪已出'));
  ok(run(['brief', '--project', dir, '--write']));
  const result = ok(run(['role', 'archive', '--project', dir, 'editor']));
  assert.match(result.stdout, /已归档角色 editor（剪辑）：/);
  assert.ok(!fs.existsSync(team(dir, 'roles', 'editor')), '活动目录里没有它了');
  assert.deepEqual(fs.readdirSync(team(dir, 'roles')), ['director'], 'roles/ 下不留空壳');
  const rolesArchive = team(dir, 'archive', 'roles');
  const month = fs.readdirSync(rolesArchive).filter((name) => MONTH.test(name));
  assert.equal(month.length, 1, '归档到 YYYY-MM 月份目录');
  const archived = path.join(rolesArchive, month[0], 'editor');
  assert.equal(read(path.join(archived, 'refs', 'cut.md')), '手写材料\n', '手写材料随目录搬走');
  assert.equal(read(path.join(archived, 'STATE.md')), customState);
  assert.ok(fs.existsSync(path.join(archived, 'inbox', '001-cut', 'ISSUE.md')), '没归档的交接单原样跟着角色走');
  assert.equal(read(path.join(archived, 'inbox', '001-cut', 'ISSUE.md')).match(/- 状态：.*/)[0], '- 状态：已解决');
  noLock(dir);

  // 名册去掉它，其它角色和手写注记保留；role list、速览都不再有它
  const teamAfter = read(teamFile);
  assert.ok(!teamAfter.includes('`editor`'), '名册没有它');
  assert.ok(teamAfter.includes('（手写：剪辑不许动分镜）'), '手写注记保留');
  assert.ok(teamAfter.includes('`director`'));
  assert.match(ok(run(['role', 'list', '--project', dir])).stdout, /共有 1 个角色：\n- director  导演：负责分镜\n/);
  assert.doesNotMatch(ok(run(['brief', '--project', dir])).stdout, /editor|剪辑/);
  ok(run(['brief', '--project', dir, '--write']));
  assert.doesNotMatch(read(team(dir, 'BRIEF.md')), /editor|剪辑/);
  assert.match(ok(run(['check', '--project', dir])).stdout, /归档角色：1 个（.{7}\/editor）/);
  fails(fileIn(dir, 'editor', 'director', 'x', 'y', 'z'), /角色「editor」已经归档（在 \.team\/archive\/roles\/\d{4}-\d{2}\/editor\/ 下），不能再给它提单/);

  // 同一个月再次归档同名角色：用 -2，原档不动
  addRole(dir, 'editor', '剪辑', '负责剪辑成片');
  const second = ok(run(['role', 'archive', '--project', dir, 'editor']));
  assert.match(second.stdout, /\/editor-2\//);
  assert.deepEqual(fs.readdirSync(path.join(rolesArchive, month[0])).sort(), ['editor', 'editor-2']);
  assert.equal(read(path.join(archived, 'refs', 'cut.md')), '手写材料\n', '原档没被覆盖');

  // 重建角色后提单：编号从旧交接区用过的之后接着走，不回头
  addRole(dir, 'editor', '剪辑', '负责剪辑成片');
  const again = ok(fileIn(dir, 'editor', 'director', 'next', '新单', '正文'));
  assert.match(again.stdout, /提交接单 002（待处理）/);
  assert.match(read(path.join(inboxOf(dir, 'editor'), 'ACTIVE.md')), /\n下一个序号：3\n/);
  assert.equal(run(['check', '--project', dir]).code, 0);
});

// agent-crew 便携包（export / import / craft-pack）的离线回归：只用 Node 自带的 node:test，只在临时目录里操作，
// 只用合成的资料（凭据样本都是明显假的占位）。运行：node --test tests/crew-portable.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArchive, buildArchive, budget } from '../scripts/crew-tar.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CREW = path.join(REPO, 'scripts', 'crew.mjs');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-portable-test-'));
const EMPTY = Buffer.alloc(0);

test.after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 工具

function newDir(prefix) {
  return fs.mkdtempSync(path.join(TMP_ROOT, `${prefix}-`));
}

function run(args, cwd) {
  const result = spawnSync(process.execPath, [CREW, ...args], { encoding: 'utf8', cwd });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function ok(result) {
  assert.equal(result.code, 0, `期望成功，实际退出码 ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  return result;
}

function fails(result, pattern) {
  assert.equal(result.code, 1, `期望业务失败（退出码 1），实际退出码 ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  if (pattern) assert.match(result.stderr, pattern);
  return result;
}

function usage(result, pattern) {
  assert.equal(result.code, 2, `期望用法错误（退出码 2），实际退出码 ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  if (pattern) assert.match(result.stderr, pattern);
}

const read = (file) => fs.readFileSync(file, 'utf8');
const write = (file, text) => fs.writeFileSync(file, text);
const team = (dir, ...parts) => path.join(dir, '.team', ...parts);
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const projectId = (dir) => JSON.parse(read(team(dir, 'manifest.json'))).project_id;

// .team/ 下每个文件的内容指纹，用来证明「一个字节都没改」
function fingerprint(dir) {
  const lines = [];
  const walk = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(abs, entry.name);
      const shown = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(full, shown);
      else lines.push(`${entry.isSymbolicLink() ? 'link' : 'file'} ${shown} ${entry.isSymbolicLink() ? fs.readlinkSync(full) : sha256(fs.readFileSync(full))}`);
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  return lines.join('\n');
}

function symlink(target, link, t) {
  try {
    fs.symlinkSync(target, link);
  } catch (error) {
    t.skip(`这台机器不能建符号链接（${error.code}），跳过`);
    return false;
  }
  return true;
}

const init = (dir, name = '测试项目', extra = []) => ok(run(['init', '--project', dir, '--name', name, ...extra]));
const addRole = (dir, slug, title, scope) => ok(run(['role', 'add', '--project', dir, slug, '--title', title, '--scope', scope]));
const check = (dir) => run(['check', '--project', dir]);
// ---------------------------------------------------------------- 异步起进程（等锁的场景要用）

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

async function until(predicate, ms, what) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  assert.fail(what);
}

// 一个像样的源项目：三个角色、速览、带【红线】的事实、多行手艺、交接区里一张已归档带附件、一张未结、一个归档过的角色
function buildProject(dir) {
  init(dir, '科技短视频系列', ['--domain', 'short-video']);
  addRole(dir, 'director', '导演', '负责分镜和画面把控');
  addRole(dir, 'editor', '剪辑', '负责剪辑成片');
  addRole(dir, 'scriptwriter', '编剧', '负责脚本');
  fs.mkdirSync(team(dir, 'roles', 'director', 'refs'), { recursive: true });
  write(team(dir, 'roles', 'director', 'refs', 'storyboard-ep3.md'), '# 第 3 集分镜\n\n已定稿。\n');
  write(
    team(dir, 'roles', 'director', 'CRAFT.md'),
    '# 导演手艺\n\n- 先定节奏再画面：口播类先用 2 秒一个信息点划节奏，再补画面。\n  来源：第 2 集返工，2026-11-20。\n- ★ 字号不小于 1080p 画布下的 48px。\n- 字幕逐句断，单行不超过 18 个字。\n',
  );
  write(team(dir, 'FACTS.md'), '- FACT-1 画幅 9:16 竖屏。2026-11-20\n- FACT-2 【红线】片头固定 3 秒，不许改。2026-11-20\n');
  write(team(dir, 'roles', 'editor', 'STATE.md'), '# 剪辑（editor）：当前状态\n\n## 在办事项\n\n- 第 3 集粗剪：等导演分镜定稿。\n- 旧素材归档：本周内清完。\n');
  ok(run(['inbox', 'file', '--project', dir, '--to', 'editor', '--from', 'director', '--slug', 'ep3-rough-cut', '--title', '第 3 集粗剪', '--body', '请按分镜出一版粗剪。']));
  ok(run(['inbox', 'status', '--project', dir, '--role', 'editor', '001', '--state', 'resolved', '--note', '粗剪 v1 已出']));
  ok(run(['inbox', 'archive', '--project', dir, '--role', 'editor', '001']));
  ok(run(['inbox', 'file', '--project', dir, '--to', 'editor', '--from', 'director', '--slug', 'ep4-color', '--title', '第 4 集调色', '--body', '请调色。']));
  write(team(dir, 'roles', 'editor', 'inbox', '002-ep4-color', 'timeline.txt'), '附件：时间线截图（合成样本）\n');
  ok(run(['role', 'archive', '--project', dir, 'scriptwriter']));
  ok(run(['brief', '--project', dir, '--write']));
  assert.equal(check(dir).code, 0, '源项目本身自检通过');
  return projectId(dir);
}

// ---------------------------------------------------------------- 手搓 tar：用来造不可信的包
// 这里故意不用脚本自己的写包函数：验包规则要靠独立的构造来证明

function tarHead(name, { type = '0', size = 0, prefix = '', linkname = '', sizeField, checkSum } = {}) {
  const buf = Buffer.alloc(512);
  buf.write(name, 0, 100, 'utf8');
  buf.write('0000644\0', 100, 8, 'latin1');
  buf.write('0000000\0', 108, 8, 'latin1');
  buf.write('0000000\0', 116, 8, 'latin1');
  buf.write(sizeField ?? `${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'latin1');
  buf.write('00000000000\0', 136, 12, 'latin1');
  buf.write('        ', 148, 8, 'latin1');
  buf.write(type, 156, 1, 'latin1');
  buf.write(linkname, 157, linkname.length, 'latin1');
  buf.write('ustar\0', 257, 6, 'latin1');
  buf.write('00', 263, 2, 'latin1');
  buf.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(checkSum ?? `${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
  return buf;
}

const pad = (data) => {
  const n = (512 - (data.length % 512)) % 512;
  return n ? Buffer.concat([data, Buffer.alloc(n)]) : data;
};

// items：[{ name, type?: '0'|'5'|'2'|'1', data?, ...头部覆盖项 }]
function tarGz(items, { tail } = {}) {
  const blocks = items.flatMap((item) => {
    const data = item.data ?? EMPTY;
    const head = tarHead(item.name, { ...item, size: data.length });
    return item.type && item.type !== '0' ? [head] : [head, pad(data)];
  });
  return zlib.gzipSync(Buffer.concat([...blocks, ...(tail ?? [Buffer.alloc(1024)])]));
}

// 按脚本自己的清单格式，给一组条目算出对应清单（字段齐、sha256 对得上）；source 等身份沿用传入的
function manifestLike(items, base) {
  return {
    ...base,
    entries: items.map((item) => (item.type === '5'
      ? { path: item.name, type: 'dir' }
      : { path: item.name, type: 'file', size: (item.data ?? EMPTY).length, sha256: sha256(item.data ?? EMPTY) })),
  };
}

// 从一个真实导出的包里取出条目，交给手搓构造器重打（manifest 可再改）
function unpackForForge(pkgFile) {
  const [manifest, ...payload] = parseArchive(fs.readFileSync(pkgFile)).entries;
  const items = payload.map((entry) => ({ name: entry.path, type: entry.type === 'dir' ? '5' : '0', data: entry.data }));
  return { base: JSON.parse(manifest.data.toString('utf8')), items };
}

function forge(file, base, items, tweakManifest = (manifest) => manifest, options) {
  const sorted = [...items].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)); // 和真实导出一样按路径排好，只留要测的那一处不对
  const manifest = tweakManifest(manifestLike(sorted, base));
  write(file, tarGz([{ name: 'crew-package.json', data: Buffer.from(`${JSON.stringify(manifest)}\n`) }, ...sorted], options));
}

const item = (items, name) => items.find((entry) => entry.name === name);
const without = (items, name) => items.filter((entry) => entry.name !== name);

// ---------------------------------------------------------------- 闭环

test('闭环：多角色项目 export → 干净目录 import → check；手艺包 export → import 到另一个项目的角色', (t) => {
  const src = newDir('src');
  const id = buildProject(src);
  const pkg = path.join(TMP_ROOT, 'team.tar.gz');
  const exported = ok(run(['export', '--project', src, '--out', pkg]));
  assert.match(exported.stdout, /已导出项目包/);
  assert.match(exported.stdout, /16 个文件、13 个目录/);
  assert.match(exported.stdout, /已排除 1 项（不在包里）：\n- \.team\/\.crew\.lock（项目锁文件）/, '导出时自己持有的活动锁不打包，并在回执里说明；除此之外没有排除项');
  assert.equal(fs.readFileSync(pkg).subarray(0, 2).toString('hex'), '1f8b', '是 gzip');

  // 系统 tar 只读核验（不是运行依赖）：有 tar 就看它能不能列、能不能解，解出来和 import 的结果一样
  const listed = spawnSync('tar', ['-tzf', pkg], { encoding: 'utf8' });
  if (listed.error?.code === 'ENOENT') t.diagnostic('这台机器没有 tar，跳过系统 tar 核验');
  else {
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /^crew-package\.json\n\.team\n\.team\/BRIEF\.md\n/m);
    const extracted = newDir('tar-x');
    assert.equal(spawnSync('tar', ['-xzf', pkg, '-C', extracted]).status, 0);
    const dst = newDir('dst');
    ok(run(['import', '--project', dst, pkg]));
    assert.equal(check(dst).code, 0, '干净目录还原后自检通过');
    assert.equal(projectId(dst), id, 'project_id 不变');
    assert.equal(fingerprint(team(extracted)), fingerprint(team(dst)), '系统 tar 解出来的和 crew import 还原的一字不差');
  }

  const dst = newDir('dst2');
  const imported = ok(run(['import', '--project', dst, pkg]));
  assert.match(imported.stdout, /已把项目包还原到干净目录/);
  assert.match(imported.stdout, /project_id 不变/);
  assert.equal(check(dst).code, 0, '干净目录还原后自检通过');
  assert.equal(projectId(dst), id, 'project_id 不变');
  assert.equal(fingerprint(team(dst)), fingerprint(team(src)), '除了排除项（这里没有）之外和源端逐字节一样');
  assert.ok(!fs.existsSync(team(dst, '.crew.lock')), '活动锁不打包，也不会在目标里留下锁');
  assert.ok(fs.existsSync(team(dst, 'roles', 'editor', 'inbox', 'archive', ...fs.readdirSync(team(dst, 'roles', 'editor', 'inbox', 'archive')), '001-ep3-rough-cut', 'ISSUE.md')), '归档的交接单随包走');
  assert.ok(fs.existsSync(team(dst, 'archive', 'roles')), '归档的角色随包走');
  assert.deepEqual(fs.readdirSync(team(dst)).sort(), ['BRIEF.md', 'FACTS.md', 'TEAM.md', 'archive', 'manifest.json', 'roles'], '还原出来的就是 .team/ 本身，没有多出别的东西');

  // 手艺包：只带导演的 CRAFT.md
  const craft = path.join(TMP_ROOT, 'director.tar.gz');
  const craftOut = ok(run(['craft-pack', 'export', '--project', src, '--role', 'director', '--out', craft]));
  assert.match(craftOut.stdout, /已导出手艺包/);
  const craftEntries = parseArchive(fs.readFileSync(craft)).entries.map((entry) => entry.path);
  assert.deepEqual(craftEntries, ['crew-package.json', 'CRAFT.md']);
  assert.equal(JSON.parse(parseArchive(fs.readFileSync(craft)).entries[0].data.toString('utf8')).source.role_title, '导演');

  const other = newDir('other');
  init(other, '美食频道', ['--domain', 'short-video']);
  addRole(other, 'editor', '剪辑', '负责剪辑');
  write(team(other, 'roles', 'editor', 'CRAFT.md'), '# 剪辑手艺\n\n- 本地原有手艺：导出前先核对帧率。\n');
  const before = read(team(other, 'roles', 'editor', 'CRAFT.md'));
  const craftIn = ok(run(['craft-pack', 'import', '--project', other, '--role', 'editor', craft]));
  assert.match(craftIn.stdout, /在末尾追加 3 条/);
  const after = read(team(other, 'roles', 'editor', 'CRAFT.md'));
  assert.ok(after.startsWith(before), '原有文字一字不动，只在后面追加');
  assert.match(after, /^- 先定节奏再画面.*\n  来源：第 2 集返工，2026-11-20。$/m, '多行手艺的续行原样带过去');
  assert.match(after, /^- ★ 字号/m);
  assert.match(after, /craft-pack import 追加，来自项目「科技短视频系列」的角色 director/);
  assert.equal(check(other).code, 0);
  const again = ok(run(['craft-pack', 'import', '--project', other, '--role', 'editor', craft]));
  assert.match(again.stdout, /都已经有了；没有改动/);
  assert.equal(read(team(other, 'roles', 'editor', 'CRAFT.md')), after, '同样的手艺包再导一次，一条不多');
});

// ---------------------------------------------------------------- 导出的边界

test('export：--out 显式、不放进 .team、不覆盖旧包、目录要已存在；.team 里有符号链接就拒绝', (t) => {
  const dir = newDir('guard');
  buildProject(dir);
  usage(run(['export', '--project', dir]), /--out/);
  const pkg = path.join(TMP_ROOT, 'guard.tar.gz');
  ok(run(['export', '--project', dir, '--out', pkg]));
  const before = fs.readFileSync(pkg);
  fails(run(['export', '--project', dir, '--out', pkg]), /默认不覆盖旧包/);
  assert.ok(fs.readFileSync(pkg).equals(before), '旧包没被动');
  fails(run(['export', '--project', dir, '--out', team(dir, 'nested.tar.gz')]), /不能放在源项目的 \.team\/ 里/);
  assert.ok(!fs.existsSync(team(dir, 'nested.tar.gz')));
  fails(run(['export', '--project', dir, '--out', path.join(TMP_ROOT, 'no-such-dir', 'x.tar.gz')]), /目录不存在/);
  fails(run(['export', '--project', dir, '--out', team(dir)]), /不能放在源项目的 \.team\/ 里/);

  const linked = newDir('linked');
  buildProject(linked);
  const outside = newDir('outside');
  if (!symlink(outside, team(linked, 'roles', 'editor', 'refs'), t)) return;
  const result = fails(run(['export', '--project', linked, '--out', path.join(TMP_ROOT, 'linked.tar.gz')]), /符号链接.*roles\/editor\/refs/);
  assert.doesNotMatch(result.stdout + result.stderr, /旧素材归档|请调色/, '不打印文件内容');
  assert.ok(!fs.existsSync(path.join(TMP_ROOT, 'linked.tar.gz')), '拒绝时没有写出半个包');
});

test('export：缓存数据库、锁、临时文件、疑似凭据不打包，回执只列路径不列内容；导入端同样拒绝这些东西', () => {
  const dir = newDir('junk');
  buildProject(dir);
  const fakeToken = 'ghp_' + 'FAKE'.repeat(9);
  write(team(dir, '.mind.db'), 'SQLite format 3\0');
  write(team(dir, '.mind.db-wal'), 'wal');
  write(team(dir, 'roles', 'editor', 'cache.sqlite'), 'db');
  write(team(dir, '.TEAM.md.abc.1234.tmp'), '写了一半');
  write(team(dir, 'roles', 'editor', '.env'), `GITHUB_TOKEN=${fakeToken}\n`);
  write(team(dir, 'roles', 'director', 'id_ed25519'), '-----BEGIN OPENSSH PRIVATE KEY-----\nFAKEFAKE\n');
  write(team(dir, 'roles', 'director', 'refs', 'deploy.md'), `部署说明\n-----BEGIN RSA PRIVATE KEY-----\nMIIBFAKE\n`);
  fs.mkdirSync(team(dir, 'roles', 'director', 'node_modules'), { recursive: true });
  write(team(dir, 'roles', 'director', 'node_modules', 'x.js'), 'module.exports = 1;');
  fs.mkdirSync(team(dir, '.ssh'), { recursive: true });
  write(team(dir, '.ssh', 'config'), 'Host example');

  const pkg = path.join(TMP_ROOT, 'junk.tar.gz');
  const exported = ok(run(['export', '--project', dir, '--out', pkg]));
  for (const shown of ['.team/.mind.db（memloom 本地缓存）', '.team/.mind.db-wal（memloom 本地缓存）', '.team/roles/editor/cache.sqlite（数据库文件）', '.team/.TEAM.md.abc.1234.tmp（临时文件）', '.team/roles/editor/.env（疑似凭据（按文件名））', '.team/roles/director/id_ed25519（疑似凭据（按文件名））', '.team/roles/director/refs/deploy.md（疑似凭据（按内容特征））', '.team/roles/director/node_modules（依赖或缓存目录）', '.team/.ssh（疑似凭据目录）', '.team/.crew.lock（项目锁文件）']) {
    assert.ok(exported.stdout.includes(shown), `回执列出了排除项：${shown}`);
  }
  for (const text of [exported.stdout, exported.stderr]) {
    assert.ok(!text.includes(fakeToken), '不打印凭据内容');
    assert.ok(!text.includes('PRIVATE KEY') && !text.includes('FAKEFAKE'), '不打印像密钥的内容');
  }
  const names = parseArchive(fs.readFileSync(pkg)).entries.map((entry) => entry.path);
  for (const banned of ['.mind.db', '.mind.db-wal', 'cache.sqlite', '.TEAM.md.abc.1234.tmp', '.env', 'id_ed25519', 'deploy.md', 'node_modules', '.ssh', '.crew.lock']) {
    assert.ok(!names.some((name) => name === `.team/${banned}` || name.startsWith(`.team/${banned}/`)), `${banned} 不在包里`);
  }
  assert.ok(names.includes('.team/roles/director/refs/storyboard-ep3.md'), '普通文字照常打包');

  // 导入端不信任包：即使有人把 .mind.db 或锁塞进包里，也整包拒绝、一个字节不写
  const dst = newDir('junk-dst');
  ok(run(['import', '--project', dst, pkg]));
  const { base, items } = unpackForForge(pkg);
  const evil = path.join(TMP_ROOT, 'junk-evil.tar.gz');
  forge(evil, base, [...items, { name: '.team/.mind.db', data: Buffer.from('SQLite') }]);
  const before = fingerprint(team(dst));
  fails(run(['import', '--project', dst, evil]), /不该打包的条目「\.team\/\.mind\.db」/);
  forge(evil, base, [...items, { name: '.team/.crew.lock', data: Buffer.from('{}') }]);
  fails(run(['import', '--project', dst, evil]), /不该打包的条目「\.team\/\.crew\.lock」/);
  forge(evil, base, [...items, { name: '.team/roles/editor/.env', data: Buffer.from(`TOKEN=${fakeToken}`) }]);
  fails(run(['import', '--project', dst, evil]), /不该打包的条目「\.team\/roles\/editor\/\.env」/);
  forge(evil, base, [...items, { name: '.team/roles/editor/notes.md', data: Buffer.from(`token ${fakeToken}`) }]);
  const leaked = fails(run(['import', '--project', dst, evil]), /内容像密钥/);
  assert.ok(!(leaked.stdout + leaked.stderr).includes(fakeToken), '拒绝时也不打印像密钥的内容');
  assert.equal(fingerprint(team(dst)), before, '被拒绝的包一个字节都没写进去');
});
test('项目包带着 init --with-memloom 写的 .team/.gitignore 和 .team/CRAFT.md，但绝不带 .mind.db 和它的 -wal / -shm；还原后忽略规则还在、数据库不在，重复带开关幂等', () => {
  const src = newDir('opt-in');
  init(src, '科技短视频系列', ['--domain', 'short-video', '--with-memloom']);
  addRole(src, 'director', '导演', '负责分镜和画面把控');
  write(team(src, 'CRAFT.md'), '# 项目手艺\n\n- ★ 片头固定 3 秒。\n');
  write(team(src, '.mind.db'), 'SQLite format 3\0');
  write(team(src, '.mind.db-wal'), 'wal');
  write(team(src, '.mind.db-shm'), 'shm');

  const pkg = path.join(TMP_ROOT, 'opt-in.tar.gz');
  const exported = ok(run(['export', '--project', src, '--out', pkg]));
  for (const shown of ['.team/.mind.db（memloom 本地缓存）', '.team/.mind.db-wal（memloom 本地缓存）', '.team/.mind.db-shm（memloom 本地缓存）']) {
    assert.ok(exported.stdout.includes(shown), `回执列出排除项：${shown}`);
  }
  const names = parseArchive(fs.readFileSync(pkg)).entries.map((entry) => entry.path);
  assert.ok(names.includes('.team/.gitignore') && names.includes('.team/CRAFT.md'), '忽略规则和项目级手艺都是普通文字，随包走');
  for (const banned of ['.mind.db', '.mind.db-wal', '.mind.db-shm']) {
    assert.ok(!names.includes(`.team/${banned}`), `${banned} 不在包里`);
  }

  const dst = newDir('opt-in-dst');
  ok(run(['import', '--project', dst, pkg]));
  assert.equal(read(team(dst, '.gitignore')), read(team(src, '.gitignore')), '忽略规则一字不差地还原');
  assert.ok(read(team(dst, '.gitignore')).endsWith('\n/.mind.db*\n'));
  for (const banned of ['.mind.db', '.mind.db-wal', '.mind.db-shm']) assert.ok(!fs.existsSync(team(dst, banned)), `${banned} 没有被带进来`);
  assert.equal(check(dst).code, 0);
  assert.match(check(dst).stdout, /- CRAFT\.md（项目级）：1 条手艺/);
  // 还原出来的项目再带开关重复 init：规则已经在，幂等
  const again = ok(run(['init', '--project', dst, '--name', '科技短视频系列', '--domain', 'short-video', '--with-memloom']));
  assert.match(again.stdout, /已经有 \/.mind\.db\* 这一行，未改动/);
  assert.equal(read(team(dst, '.gitignore')), read(team(src, '.gitignore')));
});


// ---------------------------------------------------------------- merge

test('merge（默认）：只新增本地没有的文件和完整角色并同步名册；本地已有的一律不覆盖；交接区按整块；冲突退出码 1，自检仍通过', () => {
  const src = newDir('m-src');
  const id = buildProject(src);
  const pkg1 = path.join(TMP_ROOT, 'm1.tar.gz');
  ok(run(['export', '--project', src, '--out', pkg1]));
  const dst = newDir('m-dst');
  ok(run(['import', '--project', dst, pkg1]));
  const untouched = fingerprint(team(dst));
  const same = ok(run(['import', '--project', dst, pkg1]));
  assert.match(same.stdout, /已导入项目包（merge）/);
  assert.match(same.stdout, /新增文件 0 个/);
  assert.match(same.stdout, /没有动：14 个文件/);
  assert.equal(fingerprint(team(dst)), untouched, '同一个包再导一次什么都没动');

  // 两边各自演进
  write(team(dst, 'roles', 'editor', 'STATE.md'), '# 剪辑（editor）：当前状态\n\n## 在办事项\n\n- 本地手改：第 5 集先出无声版。\n'); // 本地改了
  addRole(dst, 'ops', '运维', '负责发布'); // 本地独有的角色
  write(team(dst, 'notes.md'), '本地随手记\n'); // 本地独有的文件
  ok(run(['brief', '--project', dst, '--write'])); // 本地刷新过速览
  const briefLocal = read(team(dst, 'BRIEF.md'));
  write(team(src, 'roles', 'editor', 'STATE.md'), '# 剪辑（editor）：当前状态\n\n## 在办事项\n\n- 源端改动：第 3 集粗剪返工。\n'); // 两边不同 → 冲突
  write(team(src, 'roles', 'director', 'refs', 'color-ep4.md'), '第四集调色说明\n'); // 新文件
  addRole(src, 'qa', '测试验收', '负责验收'); // 新的完整角色
  write(team(src, 'roles', 'qa', 'STATE.md'), '# 测试验收（qa）：当前状态\n\n## 在办事项\n\n- 回归第 3 集。\n');
  fs.mkdirSync(team(src, 'roles', 'ghost'));
  write(team(src, 'roles', 'ghost', 'ROLE.md'), '# 只有岗位说明\n'); // 不完整的新角色
  // 包里有完整目录、包里的名册却没登记的 orphan：merge 必须整个跳过并列为冲突，不能把目标变成「目录在、名册没有」
  fs.mkdirSync(team(src, 'roles', 'orphan'), { recursive: true });
  write(team(src, 'roles', 'orphan', 'ROLE.md'), '# 有岗位说明\n');
  write(team(src, 'roles', 'orphan', 'STATE.md'), '# 有状态\n');
  // 本地名册早就登记了 phantom、目录却一直没有（本地原先就不一致）：包里带来完整目录，merge 把目录导进来正好补齐
  fs.mkdirSync(team(src, 'roles', 'phantom'), { recursive: true });
  write(team(src, 'roles', 'phantom', 'ROLE.md'), '# 幽灵角色的岗位说明\n');
  write(team(src, 'roles', 'phantom', 'STATE.md'), '# 幽灵角色的状态\n');
  write(team(dst, 'TEAM.md'), read(team(dst, 'TEAM.md')).replace('<!-- crew:roster:end -->', '| `phantom` | 幽灵 | 测试用 |\n<!-- crew:roster:end -->'));
  write(team(src, 'FACTS.md'), `${read(team(src, 'FACTS.md'))}- FACT-3 字幕安全区距底边 240px。2026-11-27\n`); // 两边不同 → 冲突
  ok(run(['inbox', 'status', '--project', src, '--role', 'editor', '002', '--state', 'resolved', '--note', '调完了'])); // 源端交接区往前走了 → 两边交接区不同
  const pkg2 = path.join(TMP_ROOT, 'm2.tar.gz');
  ok(run(['export', '--project', src, '--out', pkg2]));

  const merged = fails(run(['import', '--project', dst, pkg2]));
  assert.match(merged.stdout, /已导入项目包（merge）/);
  assert.match(merged.stdout, /新增文件 5 个：.*color-ep4\.md.*phantom\/ROLE\.md.*phantom\/STATE\.md.*qa\/ROLE\.md.*qa\/STATE\.md/s);
  assert.match(merged.stdout, /\.team\/TEAM\.md：名册区新增登记 qa（来自包），标记之外的内容没动/);
  assert.match(merged.stdout, /roles\/orphan：包里有这个角色的完整目录，包里的名册却没有登记它/);
  assert.ok(!fs.existsSync(team(dst, 'roles', 'orphan')), '名册没登记的新角色一个目录都不建');
  assert.ok(fs.existsSync(team(dst, 'roles', 'phantom', 'STATE.md')), '本地名册早就登记了的角色，目录照常导进来补齐');
  assert.match(merged.stdout, /\.team\/roles\/editor\/STATE\.md：两边内容不同/);
  assert.match(merged.stdout, /\.team\/FACTS\.md：两边内容不同/);
  assert.match(merged.stdout, /roles\/editor\/inbox：两边的交接区内容不同.*整个交接区保持本地原样/);
  assert.match(merged.stdout, /roles\/ghost：包里这个角色缺 ROLE\.md 或 STATE\.md/);
  assert.match(merged.stdout, /速览是生成文件，保留本地/);
  assert.match(merged.stdout, /有 5 处冲突/);

  assert.match(read(team(dst, 'roles', 'editor', 'STATE.md')), /本地手改/, '本地手改的文件没被覆盖');
  assert.match(read(team(dst, 'FACTS.md')), /FACT-2/, 'FACTS 保留本地');
  assert.doesNotMatch(read(team(dst, 'FACTS.md')), /FACT-3/);
  assert.equal(read(team(dst, 'BRIEF.md')), briefLocal, '速览保留本地');
  assert.match(read(team(dst, 'roles', 'editor', 'inbox', '002-ep4-color', 'ISSUE.md')), /- 状态：待处理/, '交接区整块没动：本地那张单还是待处理');
  assert.ok(fs.existsSync(team(dst, 'roles', 'director', 'refs', 'color-ep4.md')), '新文件导进来了');
  assert.ok(fs.existsSync(team(dst, 'roles', 'qa', 'ROLE.md')) && fs.existsSync(team(dst, 'roles', 'qa', 'STATE.md')), '新的完整角色导进来了');
  assert.match(read(team(dst, 'TEAM.md')), /\| `qa` \| 测试验收 \| 负责验收 \|/, '名册同步登记');
  assert.ok(!fs.existsSync(team(dst, 'roles', 'ghost')), '不完整的新角色一个目录都不建');
  assert.ok(fs.existsSync(team(dst, 'roles', 'ops', 'STATE.md')) && fs.existsSync(team(dst, 'notes.md')), '本地独有的角色和文件原样保留');
  assert.equal(projectId(dst), id);
  assert.equal(check(dst).code, 0, '合并后名册、角色、交接区仍然一致');

  // 本地原来没有的交接区：整个导进来，ACTIVE.md 和目录配套
  const fresh = newDir('m-fresh');
  ok(run(['import', '--project', fresh, pkg1]));
  fs.rmSync(team(fresh, 'roles', 'editor', 'inbox'), { recursive: true });
  const whole = ok(run(['import', '--project', fresh, pkg1]));
  assert.match(whole.stdout, /roles\/editor\/inbox\/：本地原来没有交接区，整个从包里导入/);
  assert.equal(check(fresh).code, 0);
});

test('导入只接受同一个项目（project_id 相同）；目标路径上有符号链接时拒绝、不顺着链接往外写', (t) => {
  const src = newDir('id-src');
  buildProject(src);
  const pkg = path.join(TMP_ROOT, 'id.tar.gz');
  ok(run(['export', '--project', src, '--out', pkg]));
  const other = newDir('id-other');
  init(other, '另一个项目');
  const before = fingerprint(team(other));
  for (const args of [[], ['--mode', 'merge'], ['--mode', 'replace']]) {
    fails(run(['import', '--project', other, pkg, ...args]), /不是同一个项目，脚本不导入/);
  }
  assert.equal(fingerprint(team(other)), before, '什么都没改');
  usage(run(['import', '--project', other, pkg, '--mode', 'overwrite']), /--mode 只能是 merge/);
  usage(run(['import', '--project', other]), /import 的写法/);
  const stray = newDir('id-stray');
  assert.ok(!fs.existsSync(team(stray)), '被拒绝的导入没有给别的目录建 .team');
  fails(run(['import', '--project', stray, path.join(TMP_ROOT, 'no-such.tar.gz')]), /找不到包文件/);

  const dst = newDir('id-dst');
  ok(run(['import', '--project', dst, pkg]));
  const outside = newDir('id-outside');
  fs.rmSync(team(dst, 'roles', 'director', 'refs'), { recursive: true });
  write(path.join(outside, 'storyboard-ep3.md'), '哨兵：项目外的文件，不能被改写\n');
  if (!symlink(outside, team(dst, 'roles', 'director', 'refs'), t)) return;
  const guard = fingerprint(team(dst));
  for (const args of [[], ['--mode', 'replace']]) {
    fails(run(['import', '--project', dst, pkg, ...args]), /roles\/director\/refs.*是符号链接/);
    assert.equal(fingerprint(team(dst)), guard, `${args.join(' ') || 'merge'}：一个字节都没改`);
  }
  assert.equal(read(path.join(outside, 'storyboard-ep3.md')), '哨兵：项目外的文件，不能被改写\n', '链接目标里的文件没被顺着链接写');
  assert.deepEqual(fs.readdirSync(outside), ['storyboard-ep3.md'], '链接目标里没有多出任何文件');
});

// 占锁的替身：按 crew.mjs 同一套办法（独占新建 .team/.crew.lock）把项目锁住，等到放行文件出现就把 source 的字节原样写到 target、再放锁。
// 它自己有上限：最多占 8 秒，等没等到放行都会放锁退出，不会把测试挂住
const LOCK_HOLDER = `
import fs from 'node:fs';
const [project, target, source, goFile] = process.argv.slice(1);
const lock = project + '/.team/.crew.lock';
fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, started: new Date().toISOString(), command: '测试替身：占着锁' }) + '\\n', { flag: 'wx' });
const deadline = Date.now() + 8000;
while (!fs.existsSync(goFile) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
if (fs.existsSync(goFile)) fs.writeFileSync(target, fs.readFileSync(source));
fs.unlinkSync(lock);
`;

test('import（已有的 .team，默认 merge）：等锁期间本地被别的 crew 命令改了，拿到锁以后按现状重算计划，不按锁外算的旧计划落盘；等锁期间自己一个字节不写', async () => {
  const dir = newDir('lk');
  buildProject(dir);
  const pkg = path.join(TMP_ROOT, 'lk.tar.gz');
  ok(run(['export', '--project', dir, '--out', pkg]));
  // 本地先少一个包里有的文件：锁外算的旧计划会想把它「新建」出来
  const target = team(dir, 'roles', 'director', 'refs', 'storyboard-ep3.md');
  const original = fs.readFileSync(target);
  const originalCopy = path.join(TMP_ROOT, 'lk-original.md');
  fs.writeFileSync(originalCopy, original);
  fs.rmSync(target);
  const lockFile = team(dir, '.crew.lock');
  const go = path.join(TMP_ROOT, 'lk-go');
  const withoutLock = () => fingerprint(team(dir)).split('\n').filter((line) => !line.includes('/.crew.lock ')).join('\n');
  const before = withoutLock();

  // 1) 另一个 crew 命令（替身）占着锁，导入命令排在门外
  const holder = start(['--input-type=module', '-e', LOCK_HOLDER, dir, target, originalCopy, go], 12000);
  await until(() => fs.existsSync(lockFile), 5000, '替身没有抢到锁');
  const importer = startCrew(['import', '--project', dir, pkg], 15000);
  await sleep(900); // 等它真的在门外排着（旧代码在这段时间里已经把计划算完了）
  assert.equal(importer.child.exitCode, null, '导入命令还在排队，没有提前结束');
  assert.equal(importer.child.signalCode, null, '导入命令没有被超时杀掉');
  assert.match(read(lockFile), /"command":"测试替身：占着锁"/, '锁是替身的，导入命令还没进去');
  assert.equal(withoutLock(), before, '等锁期间导入命令没往 .team/ 写任何东西（锁文件除外）');
  assert.ok(!fs.existsSync(target), '没有在锁外按旧计划提前建文件');

  // 2) 持锁的替身把本地改了（把包里也有的那个文件原样写回来），然后放锁
  write(go, '');
  await finish(holder, 5000, '替身放锁退出');
  assert.ok(!fs.existsSync(lockFile), '替身已经放锁');

  // 3) 导入命令拿到锁以后看到的是现状：那个文件两边一样，不新建、不覆盖，正常结束
  const result = await finish(importer, 10000, '导入命令');
  assert.equal(result.code, 0, `导入应当成功\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.doesNotMatch(result.stderr, /EEXIST|没有预料到/, '没有按锁外的旧计划去「新建」一个已经有的文件');
  assert.match(result.stdout, /已导入项目包（merge）/);
  assert.match(result.stdout, /- 新增文件 0 个\n/);
  assert.match(result.stdout, /两边内容一致、没有动：\d+ 个文件/);
  assert.doesNotMatch(result.stdout, /处冲突/, '没有冲突');
  assert.deepEqual(fs.readFileSync(target), original, '那个文件是替身写回的原样内容，导入命令没有再动它');
  assert.ok(!fs.existsSync(lockFile), '导入命令用完锁就删');
  assert.equal(check(dir).code, 0, '导入以后自检通过');
});

// ---------------------------------------------------------------- replace

test('replace：本地有包里没有的交接单时整个拒绝、零改动；能安全替换时只换包里列出的内容，本地独有角色、文件和 manifest 都留着', () => {
  const src = newDir('r-src');
  const id = buildProject(src);
  const pkg = path.join(TMP_ROOT, 'r.tar.gz');
  ok(run(['export', '--project', src, '--out', pkg]));
  const dst = newDir('r-dst');
  ok(run(['import', '--project', dst, pkg]));
  write(team(dst, 'roles', 'editor', 'STATE.md'), '# 本地改花了\n'); // 本地改过，replace 应当按包换回
  addRole(dst, 'ops', '运维', '负责发布'); // 本地独有角色：保留，名册登记也保留
  write(team(dst, 'notes.md'), '本地随手记\n');
  // 名册标记之外手写的一行：显式 replace 会用包里的整份 TEAM.md 覆盖它（文档写明了、没有自动备份），回执要把 TEAM.md 列出来
  write(team(dst, 'TEAM.md'), `${read(team(dst, 'TEAM.md'))}本地手写在名册标记之外的一行\n`);
  write(team(dst, 'manifest.json'), read(team(dst, 'manifest.json')).replace('"project_name": "科技短视频系列"', '"project_name": "本地改过名字"'));
  ok(run(['inbox', 'file', '--project', dst, '--to', 'editor', '--from', 'director', '--slug', 'local-only', '--title', '本地独有的单', '--body', 'x']));
  const before = fingerprint(team(dst));
  const refused = fails(run(['import', '--project', dst, pkg, '--mode', 'replace']), /replace 没法安全进行，什么都没有改动/);
  assert.match(refused.stderr, /roles\/editor\/inbox\/003-local-only：本地的这张交接单在包里没有/);
  assert.equal(fingerprint(team(dst)), before, '拒绝时一个字节都没改');

  // 把那张本地独有的单挪走以后，replace 可以进行
  fs.rmSync(team(dst, 'roles', 'editor', 'inbox', '003-local-only'), { recursive: true });
  write(team(dst, 'roles', 'editor', 'inbox', 'ACTIVE.md'), read(team(dst, 'roles', 'editor', 'inbox', 'ACTIVE.md')).replace(/^\| 003 \|.*\n/m, ''));
  const replaced = ok(run(['import', '--project', dst, pkg, '--mode', 'replace']));
  assert.match(replaced.stdout, /已导入项目包（replace）/);
  assert.match(replaced.stdout, /按包里的内容替换 3 个文件：.*roles\/editor\/STATE\.md.*roles\/editor\/inbox\/ACTIVE\.md.*\.team\/TEAM\.md/s);
  assert.match(replaced.stdout, /\.team\/TEAM\.md：用包里的整份覆盖，名册标记之外你手写的文字也被包里的替换，没有自动备份/);
  assert.match(replaced.stdout, /名册：包里名册没登记的本地角色 ops 保留了原来的登记/);
  assert.doesNotMatch(read(team(dst, 'TEAM.md')), /本地手写在名册标记之外/, '显式 replace 用包里的整份覆盖 TEAM.md，标记外的手写文字不保留（和文档一致）');
  assert.match(read(team(dst, 'TEAM.md')), /`ops`/, '本地独有角色的名册行按约定补回去');
  assert.match(replaced.stdout, /manifest\.json：两边内容不同（project_id 相同），以本地为准/);
  assert.doesNotMatch(read(team(dst, 'roles', 'editor', 'STATE.md')), /本地改花了/, '包里列出的文件按包换回');
  assert.ok(fs.existsSync(team(dst, 'roles', 'ops', 'STATE.md')), '包里没有的角色不删');
  assert.match(read(team(dst, 'TEAM.md')), /`ops`/, '名册里它的登记还在');
  assert.equal(read(team(dst, 'notes.md')), '本地随手记\n', '包里没有的文件不删');
  assert.match(read(team(dst, 'manifest.json')), /本地改过名字/, 'manifest 不动');
  assert.equal(projectId(dst), id);
  assert.equal(check(dst).code, 0, '替换后名册、角色、交接区一致');
});

// ---------------------------------------------------------------- 回滚

test('导入写到一半失败：按相反顺序撤回已经写了的文件，.team 和导入前一字不差', { skip: process.getuid?.() === 0 && 'root 不受目录权限限制，无法制造写失败' }, () => {
  const src = newDir('rb-src');
  buildProject(src);
  write(team(src, 'roles', 'director', 'LOG.md'), '- 一条新文件，导入时会先建出来\n');
  fs.mkdirSync(team(src, 'roles', 'director', 'refs', 'sub'), { recursive: true });
  write(team(src, 'roles', 'director', 'refs', 'sub', 'new.md'), '这个会写失败\n');
  const pkg = path.join(TMP_ROOT, 'rb.tar.gz');
  ok(run(['export', '--project', src, '--out', pkg]));
  const dst = newDir('rb-dst');
  // 包里的 LOG.md 按路径排在 refs/sub/new.md 前面：前者会先写成功，后者因为 refs 只读而失败
  ok(run(['import', '--project', dst, pkg]));
  fs.rmSync(team(dst, 'roles', 'director', 'LOG.md'));
  fs.rmSync(team(dst, 'roles', 'director', 'refs', 'sub'), { recursive: true });
  fs.chmodSync(team(dst, 'roles', 'director', 'refs'), 0o500);
  const before = fingerprint(team(dst));
  try {
    const result = fails(run(['import', '--project', dst, pkg]), /EACCES|permission denied|没有继续执行/);
    assert.doesNotMatch(result.stdout, /已导入项目包/, '失败时不打印成功回执');
  } finally {
    fs.chmodSync(team(dst, 'roles', 'director', 'refs'), 0o755);
  }
  assert.equal(fingerprint(team(dst)), before, '先写出来的 LOG.md 被撤回，目录和导入前一字不差');
  assert.ok(!fs.existsSync(team(dst, '.crew.lock')), '失败后锁也释放了');
  assert.equal(check(dst).code, 0);
  ok(run(['import', '--project', dst, pkg]), '权限恢复后同一个包能正常导入');
});

// ---------------------------------------------------------------- 不可信的包

test('不可信的包一律整包拒绝、零改动：越界路径、链接、重复、坏校验和、坏哈希、看不懂或过大的输入、身份对不上', () => {
  const src = newDir('bad-src');
  buildProject(src);
  const pkg = path.join(TMP_ROOT, 'bad-base.tar.gz');
  ok(run(['export', '--project', src, '--out', pkg]));
  const { base, items } = unpackForForge(pkg);
  const dst = newDir('bad-dst');
  ok(run(['import', '--project', dst, pkg]));
  const before = fingerprint(team(dst));
  const clean = newDir('bad-clean');
  const evil = path.join(TMP_ROOT, 'bad.tar.gz');
  const teamMd = item(items, '.team/TEAM.md');
  const craft = path.join(TMP_ROOT, 'bad-craft.tar.gz');
  ok(run(['craft-pack', 'export', '--project', src, '--role', 'director', '--out', craft]));
  const craftDir = newDir('bad-craft-dst');
  ok(run(['import', '--project', craftDir, pkg]));
  const entry = (name, data = 'x') => ({ name, data: Buffer.from(data) });
  const ESC = String.fromCharCode(27); // 终端转义符：包里带它的值不能原样回显

  const cases = [
    ['路径穿越 ../', () => forge(evil, base, [...items, entry('.team/../evil.md')]), /路径里有 \. 或 \.\./],
    ['绝对路径', () => forge(evil, base, [...items, entry('/tmp/crew-evil.md')]), /空的目录名/],
    ['反斜杠路径', () => forge(evil, base, [...items, entry('.team/roles\\evil.md')]), /不能用的字符/],
    ['符号链接条目', () => forge(evil, base, [...items, { name: '.team/roles/link', type: '2', linkname: '/etc/passwd' }]), /类型是「2」.*符号链接/],
    ['硬链接条目', () => forge(evil, base, [...items, { name: '.team/roles/hard', type: '1', linkname: '.team/TEAM.md' }]), /类型是「1」/],
    ['pax 扩展头', () => forge(evil, base, [...items, { name: 'PaxHeaders', type: 'x' }]), /类型是「x」/],
    ['重复条目', () => forge(evil, base, [...items, { ...teamMd }]), /出现了不止一次/],
    ['sha256 对不上', () => forge(evil, base, items, (m) => ({ ...m, entries: m.entries.map((e) => (e.path === '.team/TEAM.md' ? { ...e, sha256: '0'.repeat(64) } : e)) })), /TEAM\.md」的 sha256 和清单对不上/],
    ['大小对不上', () => forge(evil, base, items, (m) => ({ ...m, entries: m.entries.map((e) => (e.path === '.team/TEAM.md' ? { ...e, size: e.size + 1 } : e)) })), /大小和清单对不上/],
    ['内外 project_id 不一致', () => forge(evil, base, items, (m) => ({ ...m, source: { ...m.source, project_id: 'someone-elses-project' } })), /project_id.*对不上，这个包不可信/],
    ['schema 版本不认识', () => forge(evil, base, items, (m) => ({ ...m, schema_version: 2 })), /schema_version 不是 1/],
    ['清单多出字段', () => forge(evil, base, items, (m) => ({ ...m, note: 'x' })), /清单的字段不对/],
    ['包里多出清单没列的文件', () => write(evil, tarGz([{ name: 'crew-package.json', data: Buffer.from(JSON.stringify(manifestLike(items, base))) }, ...items, entry('.team/extra.md')])), /条目数和包里的对不上/],
    ['清单顺序被打乱', () => forge(evil, base, items, (m) => ({ ...m, entries: [...m.entries.slice(0, 3), m.entries[4], m.entries[3], ...m.entries.slice(5)].map((e, i, all) => (i === 3 || i === 4 ? e : e)) })), /对不上|严格递增/],
    ['上级目录没列出', () => forge(evil, base, without(items, '.team/roles')), /上级目录「\.team\/roles」没有作为目录条目列出来/],
    ['缺少 BRIEF.md', () => forge(evil, base, without(items, '.team/BRIEF.md')), /缺少 \.team\/BRIEF\.md/],
    ['包里有 .team/ 之外的东西', () => forge(evil, base, [...items, entry('evil.md')]), /\.team\/ 之外的条目/],
    ['包里藏了锁', () => forge(evil, base, [...items, entry('.team/.crew.lock', '{}')]), /不该打包的条目.*\.crew\.lock/],
    ['包里有 .git 目录', () => forge(evil, base, [...items, { name: '.team/roles/editor/.git', type: '5' }, entry('.team/roles/editor/.git/config', '[core]')]), /不该打包的条目「\.team\/roles\/editor\/\.git」.*版本库元数据/],
    ['包里有 .git 指针文件', () => forge(evil, base, [...items, entry('.team/roles/editor/.git', 'gitdir: ../../.git/modules/x')]), /不该打包的条目「\.team\/roles\/editor\/\.git」.*版本库元数据/],
    ['包里有 .svn 目录', () => forge(evil, base, [...items, { name: '.team/.svn', type: '5' }]), /不该打包的条目「\.team\/\.svn」.*版本库元数据/],
    ['kind 是任意值（不回显）', () => forge(evil, base, items, (m) => ({ ...m, kind: `KINDMARKER${ESC}[31m` })), /清单的 kind 不认识/, ['KINDMARKER', ESC]],
    ['kind 是原型上的属性名', () => forge(evil, base, items, (m) => ({ ...m, kind: 'constructor' })), /清单的 kind 不认识/, ['constructor', 'function']],
    ['schema 版本是任意文字（不回显）', () => forge(evil, base, items, (m) => ({ ...m, schema_version: 'SCHEMAMARKER' })), /schema_version 不是 1/, ['SCHEMAMARKER']],
    ['project_name 带换行', () => forge(evil, base, items, (m) => ({ ...m, source: { ...m.source, project_name: '甲\n乙' } })), /project_name 不是一行/],
    ['project_name 带控制字符（不回显）', () => forge(evil, base, items, (m) => ({ ...m, source: { ...m.source, project_name: `NAMEMARKER${ESC}[31m` } })), /project_name 不是一行/, ['NAMEMARKER', ESC]],
    ['project_name 超过 100 字', () => forge(evil, base, items, (m) => ({ ...m, source: { ...m.source, project_name: '名'.repeat(101) } })), /project_name 不是一行/],
    ['created_at 不是 ISO 时间', () => forge(evil, base, items, (m) => ({ ...m, created_at: 'yesterday' })), /created_at 不是 ISO 格式/],
    ['清单里的路径和包里对不上（不回显）', () => forge(evil, base, items, (m) => ({ ...m, entries: m.entries.map((e, i) => (i === 1 ? { ...e, path: `PATHMARKER${ESC}[31m` } : e)) })), /清单第 2 项和包里第 2 个条目对不上/, ['PATHMARKER', ESC]],
    ['条目路径含终端控制字符（不回显）', () => write(evil, tarGz([{ name: 'crew-package.json', data: Buffer.from('{}') }, { name: `.team/bad${ESC}[31mname.md` }])), /路径不能用（\.team\/bad\?\[31mname\.md）：路径里有不能用的字符/, [ESC]],
    ['头校验和被改', () => write(evil, tarGz([{ name: 'crew-package.json', data: Buffer.from(JSON.stringify(manifestLike(items, base))), checkSum: '000000\0 ' }, ...items])), /校验和对不上/],
    ['声明的大小超过上限', () => write(evil, tarGz([{ name: 'crew-package.json', data: Buffer.from('{}') }, { name: '.team/big.bin', sizeField: `${(9 * 1024 * 1024).toString(8).padStart(11, '0')}\0` }])), /超过单个文件上限/],
    ['结束标记后还有内容', () => write(evil, tarGz([{ name: 'crew-package.json', data: Buffer.from('{}') }], { tail: [Buffer.alloc(1024), Buffer.alloc(512, 1)] })), /结束标记之后还有多出来的内容/],
    ['tar 被截断', () => write(evil, zlib.gzipSync(tarGz([{ name: 'crew-package.json', data: Buffer.from('{}') }]).subarray(0, 0))), /长度不是 512 的整数倍|结束标记/],
    ['不是 gzip', () => write(evil, '这不是一个包，只是一段文字。'), /不是能解压的 gzip 包/],
    ['gzip 了但不是 tar', () => write(evil, zlib.gzipSync('hello')), /长度不是 512 的整数倍/],
    ['随机字节', () => write(evil, crypto.randomBytes(4096)), /不是能解压的 gzip 包|长度不是 512/],
    ['手艺包拿来当项目包', () => fails(run(['import', '--project', dst, craft]), /这是「手艺包」，不能用 import 导入/)],
    ['项目包拿来当手艺包', () => fails(run(['craft-pack', 'import', '--project', craftDir, '--role', 'director', pkg]), /这是「项目包」，不能用 craft-pack import 导入/)],
  ];
  for (const [label, build, pattern, absent] of cases) {
    const result = build();
    const failure = result ?? fails(run(['import', '--project', dst, evil]), pattern);
    if (!result) assert.match(failure.stderr, pattern);
    for (const text of absent ?? []) assert.ok(!failure.stderr.includes(text), `${label}：报错不原样回显包里的值`);
    assert.equal(fingerprint(team(dst)), before, `${label}：目标 .team 一个字节都没改`);
    assert.ok(!fs.existsSync(team(clean)), `${label}：没有给干净目录建 .team`);
    if (!result) assert.equal(fails(run(['import', '--project', clean, evil]), pattern).code, 1, `${label}：导入干净目录同样拒绝`);
    assert.ok(!fs.existsSync('/tmp/crew-evil.md') && !fs.existsSync(team(dst, 'evil.md')) && !fs.existsSync(team(dst, 'extra.md')), `${label}：没有写出任何越界文件`);
  }
});

test('export：嵌套的 .git / .hg / .svn 元数据（目录或 .git 指针文件）不打包，名字判断不分大小写；回执只列路径不列内容', () => {
  const dir = newDir('vcs');
  buildProject(dir);
  // 都是无害的合成元数据，只为证明它们不进包
  fs.mkdirSync(team(dir, 'roles', 'editor', 'refs', '.git'), { recursive: true });
  write(team(dir, 'roles', 'editor', 'refs', '.git', 'config'), '[core]\nrepositoryformatversion = 0\n');
  write(team(dir, 'roles', 'editor', 'refs', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  write(team(dir, 'roles', 'director', '.git'), 'gitdir: ../../.git/modules/director\n'); // 子模块里的 .git 是个指针文件
  fs.mkdirSync(team(dir, 'roles', 'director', '.hg'), { recursive: true });
  write(team(dir, 'roles', 'director', '.hg', 'hgrc'), '[paths]\n');
  fs.mkdirSync(team(dir, 'roles', 'director', '.SVN'), { recursive: true });
  write(team(dir, 'roles', 'director', '.SVN', 'wc.db'), 'synthetic\n');
  write(team(dir, 'roles', 'editor', '.ENV'), 'TOKEN=FAKEPLACEHOLDER\n'); // 大小写不同的已知凭据文件名
  write(team(dir, 'roles', 'editor', 'refs', 'Id_RSA'), 'synthetic\n');
  write(team(dir, '.MIND.DB'), 'x');
  write(team(dir, 'roles', 'editor', 'Cache.SQLite'), 'db');
  const planted = [
    '.team/roles/editor/refs/.git', '.team/roles/editor/refs/.git/config', '.team/roles/editor/refs/.git/HEAD',
    '.team/roles/director/.git', '.team/roles/director/.hg', '.team/roles/director/.hg/hgrc', '.team/roles/director/.SVN', '.team/roles/director/.SVN/wc.db',
    '.team/roles/editor/.ENV', '.team/roles/editor/refs/Id_RSA', '.team/.MIND.DB', '.team/roles/editor/Cache.SQLite',
  ];
  const pkg = path.join(TMP_ROOT, 'vcs.tar.gz');
  const exported = ok(run(['export', '--project', dir, '--out', pkg]));
  for (const shown of [
    '.team/roles/editor/refs/.git（版本库元数据）', '.team/roles/director/.git（版本库元数据）', '.team/roles/director/.hg（版本库元数据）', '.team/roles/director/.SVN（版本库元数据）',
    '.team/roles/editor/.ENV（疑似凭据（按文件名））', '.team/roles/editor/refs/Id_RSA（疑似凭据（按文件名））', '.team/.MIND.DB（memloom 本地缓存）', '.team/roles/editor/Cache.SQLite（数据库文件）',
  ]) {
    assert.ok(exported.stdout.includes(shown), `回执列出了排除项：${shown}`);
  }
  assert.ok(!(exported.stdout + exported.stderr).includes('FAKEPLACEHOLDER') && !(exported.stdout + exported.stderr).includes('gitdir'), '回执只列路径，不列内容');
  const names = parseArchive(fs.readFileSync(pkg)).entries.map((entry) => entry.path);
  for (const banned of planted) assert.ok(!names.includes(banned), `${banned} 不在包里`);
  assert.ok(names.includes('.team/roles/director/refs/storyboard-ep3.md'), '普通文字照常打包');
  const dst = newDir('vcs-dst');
  ok(run(['import', '--project', dst, pkg]));
  for (const banned of planted) assert.ok(!fs.existsSync(path.join(dst, banned)), `${banned} 还原出来的目录里也没有`);
});

test('写包和读包共用一份预算：成员数、单文件、总字节、解压后的 tar 头和填充都按同一套算；到上限的包读得回，超了写端先拒绝', () => {
  const limits = { maxEntries: 4, maxFileBytes: 1000, maxTotalBytes: 1500 };
  const b = budget(limits);
  // 解压上限 = 每个成员一个头 + 文件内容 + 每个文件最多 511 字节填充 + 结束标记 + 补齐到记录
  assert.equal(b.maxTarBytes, 512 * 4 + 1500 + 511 * 4 + 1024 + 10239);
  const file = (name, size) => ({ path: `.team/${name}`, type: 'file', data: Buffer.alloc(size, 7) });
  // 4 个成员、文件内容正好 1500 字节：tar 本身比 1500 大得多（头和填充），读端必须照样读得回
  const atLimit = [{ path: '.team', type: 'dir' }, file('a', 600), file('b', 600), file('c', 300)];
  const gz = buildArchive(atLimit, 0, limits);
  assert.deepEqual(parseArchive(gz, limits).entries.map((entry) => entry.path), ['.team', '.team/a', '.team/b', '.team/c'], '到上限的包自己读得回');
  assert.deepEqual(parseArchive(gz).entries.length, 4, '用默认预算当然也读得回');
  const over = [{ path: '.team', type: 'dir' }, file('a', 600), file('b', 600), file('c', 301)];
  assert.throws(() => buildArchive(over, 0, limits), /合计超过上限 1500 字节/);
  assert.throws(() => parseArchive(buildArchive(over, 0, { ...limits, maxTotalBytes: 1501 }), limits), /合计超过上限 1500 字节/);
  const five = [...atLimit, file('d', 1)];
  assert.throws(() => buildArchive(five, 0, limits), /成员有 5 个，超过上限 4 个/);
  assert.throws(() => parseArchive(buildArchive(five, 0, { ...limits, maxEntries: 5, maxTotalBytes: 1501 }), limits), /成员超过 4 个/);
  const bigFile = [{ path: '.team', type: 'dir' }, file('a', 1001)];
  assert.throws(() => buildArchive(bigFile, 0, limits), /超过单个文件上限 1000 字节/);
  assert.throws(() => parseArchive(buildArchive(bigFile, 0, { ...limits, maxFileBytes: 1001 }), limits), /超过单个文件上限 1000 字节/);
  assert.ok(b.maxPackageBytes > b.maxTarBytes, '压缩后的上限包得住 tar 本身');
  assert.equal(budget().maxEntries, 5000);
});

test('真实阈值：成员正好 5000（含清单和 .team 根目录）能导出也能导回，5001 在写出任何字节之前用大白话拒绝、不出堆栈', () => {
  const dir = newDir('count');
  init(dir, '成员数测试');
  addRole(dir, 'editor', '剪辑', '负责剪辑');
  const refs = team(dir, 'roles', 'editor', 'refs');
  fs.mkdirSync(refs);
  // 成员 = 清单 1 + .team 1 + manifest/TEAM/BRIEF 3 + roles 1 + editor 1 + ROLE/STATE 2 + refs 1 + N
  for (let i = 0; i < 4991; i += 1) write(path.join(refs, `f${i}.md`), 'x');
  const pkg = path.join(TMP_ROOT, 'count.tar.gz');
  const refused = fails(run(['export', '--project', dir, '--out', pkg]), /打不成包：成员有 5001 个，超过上限 5000 个/);
  assert.ok(!fs.existsSync(pkg), '没有写出半个包');
  assert.doesNotMatch(refused.stderr, /\n\s+at /, '是业务拒绝，不是堆栈');
  fs.unlinkSync(path.join(refs, 'f4990.md'));
  const exported = ok(run(['export', '--project', dir, '--out', pkg]));
  assert.match(exported.stdout, /包里 4995 个文件/);
  const dst = newDir('count-dst');
  ok(run(['import', '--project', dst, pkg]));
  assert.equal(fs.readdirSync(team(dst, 'roles', 'editor', 'refs')).length, 4990, '到上限的包导得回');
  assert.equal(check(dst).code, 0);
});

test('文件名长到 ustar 头放不下（比如 36 个汉字）：导出用大白话业务拒绝、不写包、不出堆栈；刚好放得下的照常打包', () => {
  const dir = newDir('longname');
  buildProject(dir);
  const refs = team(dir, 'roles', 'editor', 'refs');
  fs.mkdirSync(refs);
  const tooLong = `${'长'.repeat(36)}.md`; // 111 字节，前面还有目录，拆不进 prefix + name
  write(path.join(refs, tooLong), '内容');
  const pkg = path.join(TMP_ROOT, 'longname.tar.gz');
  const refused = fails(run(['export', '--project', dir, '--out', pkg]), /^错误：\.team\/roles\/editor\/refs\/长+\.md 打不进包：超过 100 字节的路径要能拆成/m);
  assert.ok(!fs.existsSync(pkg), '没有写出半个包');
  assert.doesNotMatch(refused.stderr, /\n\s+at /, '是业务拒绝，不是堆栈');
  const fits = `${'长'.repeat(30)}.md`; // 93 字节，放得下
  fs.renameSync(path.join(refs, tooLong), path.join(refs, fits));
  ok(run(['export', '--project', dir, '--out', pkg]));
  assert.ok(parseArchive(fs.readFileSync(pkg)).entries.some((entry) => entry.path === `.team/roles/editor/refs/${fits}`));
  const dst = newDir('longname-dst');
  ok(run(['import', '--project', dst, pkg]));
  assert.ok(fs.existsSync(team(dst, 'roles', 'editor', 'refs', fits)));
});

test('包里有目录、名册没登记的角色：merge 跳过并列冲突；replace 整个拒绝、不把坏名册写回；两边都有的角色包里没登记时保留本地那一行', () => {
  const src = newDir('u-src');
  const id = buildProject(src);
  const pkg1 = path.join(TMP_ROOT, 'u1.tar.gz');
  ok(run(['export', '--project', src, '--out', pkg1]));
  const dst = newDir('u-dst');
  ok(run(['import', '--project', dst, pkg1]));
  // 源端多了一个完整但名册没登记的角色目录（包本身就是「目录在、名册没有」）
  fs.mkdirSync(team(src, 'roles', 'stray'), { recursive: true });
  write(team(src, 'roles', 'stray', 'ROLE.md'), '# 有岗位说明\n');
  write(team(src, 'roles', 'stray', 'STATE.md'), '# 有状态\n');
  const pkg2 = path.join(TMP_ROOT, 'u2.tar.gz');
  ok(run(['export', '--project', src, '--out', pkg2]));
  const before = fingerprint(team(dst));
  fails(run(['import', '--project', dst, pkg2, '--mode', 'replace']), /replace 没法安全进行[\s\S]*roles\/stray：包里有这个角色的目录，包里的名册却没有登记它/);
  assert.equal(fingerprint(team(dst)), before, 'replace 拒绝时一个字节都没改');
  const merged = fails(run(['import', '--project', dst, pkg2]));
  assert.match(merged.stdout, /roles\/stray：包里有这个角色的完整目录，包里的名册却没有登记它/);
  assert.ok(!fs.existsSync(team(dst, 'roles', 'stray')), 'merge 不把没登记的新角色导进来');
  assert.equal(check(dst).code, 0, '目标还是名册与目录一致');
  // 两边都有 director，包里的名册把它那一行删了：replace 照包里的 TEAM.md 来，但把本地那一行补回去
  fs.rmSync(team(src, 'roles', 'stray'), { recursive: true }); // 先拿掉上一步那个没登记的角色，免得它继续让 replace 拒绝
  write(team(src, 'TEAM.md'), read(team(src, 'TEAM.md')).replace(/^\| `director` \|.*\n/m, ''));
  const pkg3 = path.join(TMP_ROOT, 'u3.tar.gz');
  ok(run(['export', '--project', src, '--out', pkg3]));
  const replaced = ok(run(['import', '--project', dst, pkg3, '--mode', 'replace']));
  assert.match(replaced.stdout, /名册：包里名册没登记的本地角色 director 保留了原来的登记/);
  assert.match(read(team(dst, 'TEAM.md')), /\| `director` \| 导演 \| 负责分镜和画面把控 \|/);
  assert.equal(projectId(dst), id);
  assert.equal(check(dst).code, 0);
});

test('手艺包两头都拒绝像密钥的内容（私钥块、固定形状的令牌），回执不打印内容；清单里显示用的字段必须是有界单行', () => {
  const src = newDir('c-sec-src');
  buildProject(src);
  const fakeToken = `ghp_${'FAKE'.repeat(9)}`;
  const craftFile = team(src, 'roles', 'director', 'CRAFT.md');
  write(craftFile, `# 导演手艺\n\n- 一条正常手艺。\n- 部署说明：\n  令牌 ${fakeToken}\n`);
  const out = path.join(TMP_ROOT, 'c-sec.tar.gz');
  const refusedExport = fails(run(['craft-pack', 'export', '--project', src, '--role', 'director', '--out', out]), /CRAFT\.md 的内容像密钥/);
  assert.ok(!fs.existsSync(out), '没有写出半个包');
  assert.ok(!(refusedExport.stdout + refusedExport.stderr).includes(fakeToken), '拒绝时不回显内容');

  // 导入端：清单合法、CRAFT.md 里带假令牌的手艺包
  write(craftFile, '# 导演手艺\n\n- 一条正常手艺。\n');
  const valid = path.join(TMP_ROOT, 'c-sec-valid.tar.gz');
  ok(run(['craft-pack', 'export', '--project', src, '--role', 'director', '--out', valid]));
  const { base, items } = unpackForForge(valid);
  const dst = newDir('c-sec-dst');
  init(dst);
  addRole(dst, 'editor', '剪辑', '负责剪辑');
  const target = team(dst, 'roles', 'editor', 'CRAFT.md');
  write(target, '# 剪辑手艺\n\n- 本地原有手艺。\n');
  const before = read(target);
  const evil = path.join(TMP_ROOT, 'c-sec-evil.tar.gz');
  forge(evil, base, [{ name: 'CRAFT.md', data: Buffer.from(`# 手艺\n\n- 正常条目。\n  令牌 ${fakeToken}\n`) }]);
  const refusedImport = fails(run(['craft-pack', 'import', '--project', dst, '--role', 'editor', evil]), /CRAFT\.md 的内容像密钥/);
  assert.ok(!(refusedImport.stdout + refusedImport.stderr).includes(fakeToken), '拒绝时不回显内容');
  assert.equal(read(target), before, '目标 CRAFT.md 没动');
  forge(evil, base, items, (m) => ({ ...m, source: { ...m.source, role_title: '导\n演' } }));
  fails(run(['craft-pack', 'import', '--project', dst, '--role', 'editor', evil]), /role_title 不是一行/);
  forge(evil, base, items, (m) => ({ ...m, created_at: 'not-a-time' }));
  fails(run(['craft-pack', 'import', '--project', dst, '--role', 'editor', evil]), /created_at 不是 ISO 格式/);
  assert.equal(read(target), before, '被拒绝的手艺包一个字都没写');
  assert.match(ok(run(['craft-pack', 'import', '--project', dst, '--role', 'editor', valid])).stdout, /在末尾追加 1 条/);
});

// ---------------------------------------------------------------- 手艺包

test('手艺包：只写给已存在的角色、只追加新条目、CRLF 与用户文字原样、40 条硬上限前置拒绝', (t) => {
  const src = newDir('c-src');
  buildProject(src);
  const craft = path.join(TMP_ROOT, 'c.tar.gz');
  ok(run(['craft-pack', 'export', '--project', src, '--role', 'director', '--out', craft]));
  usage(run(['craft-pack', 'export', '--project', src, '--role', 'director']), /--out/);
  usage(run(['craft-pack', 'export', '--project', src, '--out', craft]), /--role/);
  fails(run(['craft-pack', 'export', '--project', src, '--role', 'editor', '--out', path.join(TMP_ROOT, 'none.tar.gz')]), /还没有 CRAFT\.md/);
  fails(run(['craft-pack', 'export', '--project', src, '--role', 'nobody', '--out', path.join(TMP_ROOT, 'none.tar.gz')]), /没有目录/);
  assert.ok(!fs.existsSync(path.join(TMP_ROOT, 'none.tar.gz')));

  const dst = newDir('c-dst');
  init(dst);
  addRole(dst, 'editor', '剪辑', '负责剪辑');
  write(team(dst, 'roles', 'editor', 'STATE.md'), '# 剪辑（editor）：当前状态\n');
  const before = fingerprint(team(dst));
  fails(run(['craft-pack', 'import', '--project', dst, '--role', 'nobody', craft]), /没有目录/);
  assert.equal(fingerprint(team(dst)), before, '不替人建角色');

  // 目标用 CRLF、带用户自己写的段落：原样保留，追加的行跟随 CRLF
  const craftFile = team(dst, 'roles', 'editor', 'CRAFT.md');
  write(craftFile, '# 剪辑手艺\r\n\r\n这是我自己写的一段话，不是手艺条目。\r\n\r\n- 本地手艺甲。\r\n- 本地手艺乙。\r\n  续行也是我写的。\r\n');
  const first = ok(run(['craft-pack', 'import', '--project', dst, '--role', 'editor', craft]));
  assert.match(first.stdout, /在末尾追加 3 条（手艺包里共 3 条，0 条已经有了）/);
  const text = read(craftFile);
  assert.ok(text.startsWith('# 剪辑手艺\r\n\r\n这是我自己写的一段话，不是手艺条目。\r\n\r\n- 本地手艺甲。\r\n- 本地手艺乙。\r\n  续行也是我写的。\r\n'), '原有内容（含 CRLF 和用户段落）一字不动');
  assert.ok(text.endsWith('- 字幕逐句断，单行不超过 18 个字。\r\n'), '追加的行跟随 CRLF');
  assert.match(text, /\n- 先定节奏再画面.*\n  来源：第 2 集返工，2026-11-20。\r\n/s, '多行手艺原样');
  write(team(dst, 'roles', 'editor', 'CRAFT.md'), `${text}- 字幕逐句断，单行不超过 18 个字。\n`);
  assert.match(ok(run(['craft-pack', 'import', '--project', dst, '--role', 'editor', craft])).stdout, /3 条手艺.*都已经有了；没有改动/);

  // 40 条硬上限：先于写入拒绝，内容不变
  const many = Array.from({ length: 38 }, (_, i) => `- 第 ${i + 1} 条本地手艺。`).join('\n');
  write(craftFile, `# 剪辑手艺\n\n${many}\n`);
  const snapshot = read(craftFile);
  fails(run(['craft-pack', 'import', '--project', dst, '--role', 'editor', craft]), /现有 38 条手艺，再追加 3 条会超过硬上限 40 条/);
  assert.equal(read(craftFile), snapshot, '超限时内容不变');
  const two = newDir('c-two');
  ok(run(['craft-pack', 'export', '--project', src, '--role', 'director', '--out', path.join(TMP_ROOT, 'c2.tar.gz')]));
  write(craftFile, `# 剪辑手艺\n\n${Array.from({ length: 37 }, (_, i) => `- 第 ${i + 1} 条本地手艺。`).join('\n')}\n- 字幕逐句断，单行不超过 18 个字。\n`); // 本地 38 条（其中 1 条包里也有）+ 包里 2 条新的 = 刚好 40
  assert.match(ok(run(['craft-pack', 'import', '--project', dst, '--role', 'editor', craft])).stdout, /在末尾追加 2 条/);
  assert.equal(check(dst).code, 0, '40 条刚好不超限');
  assert.match(check(dst).stdout, /roles\/editor\/CRAFT\.md：40 条手艺（已过软上限 30，建议合并）/);

  // 目标 CRAFT.md 不是普通文件（目录）：拒绝且不删
  const asDir = newDir('c-dir');
  init(asDir);
  addRole(asDir, 'editor', '剪辑', '负责剪辑');
  fs.mkdirSync(team(asDir, 'roles', 'editor', 'CRAFT.md'));
  fails(run(['craft-pack', 'import', '--project', asDir, '--role', 'editor', craft]), /CRAFT\.md（.*）不是普通文件/);
  assert.ok(fs.statSync(team(asDir, 'roles', 'editor', 'CRAFT.md')).isDirectory());
});

test('手艺包导入碰到 0 字节的 CRAFT.md：当成已有文件往里写（走替换、不走新建），退出 0、条目真实在、再导一次不重复', () => {
  const src = newDir('c0-src');
  buildProject(src);
  const craft = path.join(TMP_ROOT, 'c0.tar.gz');
  ok(run(['craft-pack', 'export', '--project', src, '--role', 'director', '--out', craft]));
  const dst = newDir('c0-dst');
  init(dst);
  addRole(dst, 'editor', '剪辑', '负责剪辑');
  const craftFile = team(dst, 'roles', 'editor', 'CRAFT.md');
  write(craftFile, ''); // 手工建了一个空文件占位：文件在，但是 0 字节
  assert.equal(fs.statSync(craftFile).size, 0, '前提：文件在，但是 0 字节');

  const first = ok(run(['craft-pack', 'import', '--project', dst, '--role', 'editor', craft]));
  assert.match(first.stdout, /本地原来是一个空的 CRAFT\.md，条目已经写进去 3 条（手艺包里共 3 条，0 条已经有了）/);
  assert.match(first.stdout, /现在 3 条（硬上限 40 条）/);
  const text = read(craftFile);
  const [head, ...body] = text.split('\n');
  assert.match(head, /^<!-- 下面 3 条手艺由 crew craft-pack import 追加，来自项目「科技短视频系列」的角色 director，\d{4}-\d{2}-\d{2} -->$/, '第一行就是来源注释，前面没有凭空多出空行');
  assert.equal(body.join('\n'), '- 先定节奏再画面：口播类先用 2 秒一个信息点划节奏，再补画面。\n  来源：第 2 集返工，2026-11-20。\n- ★ 字号不小于 1080p 画布下的 48px。\n- 字幕逐句断，单行不超过 18 个字。\n', '包里 3 条手艺原样写进去，一条不少、不多');
  assert.equal(check(dst).code, 0, '写完以后自检通过');
  assert.ok(!fs.existsSync(team(dst, '.crew.lock')), '用完锁就删');

  // 再导一次：条目都认得出是已有的，一个字节不动
  const second = ok(run(['craft-pack', 'import', '--project', dst, '--role', 'editor', craft]));
  assert.match(second.stdout, /3 条手艺，editor 的 CRAFT\.md 里都已经有了；没有改动/);
  assert.equal(read(craftFile), text, '二次导入不复制、不改写');
});

// ---------------------------------------------------------------- 示例

// 读示例 README 里 ```bash 代码块，按引号分词，只替换 <仓库路径>，其余原样运行（cp / mkdir 行照做）
function runExample(name) {
  const dir = newDir(`ex-${name}`);
  fs.cpSync(path.join(REPO, 'examples', name), dir, { recursive: true });
  const readme = read(path.join(dir, 'README.md'));
  const commands = [];
  let inBash = false;
  for (const line of readme.split('\n')) {
    if (line.startsWith('```')) {
      inBash = line === '```bash' ? true : false;
      continue;
    }
    if (inBash && line.trim()) commands.push(line);
  }
  const tokenize = (line) => [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]);
  for (const command of commands) {
    const tokens = tokenize(command).map((arg) => arg.replaceAll('<仓库路径>', REPO));
    let result;
    if (tokens[0] === 'node') result = run(tokens.slice(2), dir);
    else if (tokens[0] === 'cp' && tokens[1] === '-r') {
      fs.cpSync(path.resolve(dir, tokens[2]), path.resolve(dir, tokens[3]), { recursive: true });
      result = { code: 0, stdout: '', stderr: '' };
    } else if (tokens[0] === 'cp') {
      fs.copyFileSync(path.resolve(dir, tokens[1]), path.resolve(dir, tokens[2]));
      result = { code: 0, stdout: '', stderr: '' };
    } else if (tokens[0] === 'mkdir' && tokens[1] === '-p') {
      fs.mkdirSync(path.resolve(dir, tokens[2]), { recursive: true });
      result = { code: 0, stdout: '', stderr: '' };
    } else assert.fail(`示例里有测试不认识的命令：${command}`);
    assert.equal(result.code, 0, `示例 ${name} 的这一行失败了：${command}\n${result.stdout}\n${result.stderr}`);
  }
  return { dir, commands };
}

test('示例 software-project：README 里的命令原样跑通（三个角色、提单、自检、项目包还原、手艺包带到另一个项目）', () => {
  const { dir, commands } = runExample('software-project');
  assert.equal(commands.length, 18);
  assert.deepEqual(fs.readdirSync(team(dir, 'roles')).sort(), ['backend', 'frontend', 'qa']);
  const brief = read(team(dir, 'BRIEF.md'));
  assert.ok(brief.includes('【FACT-2】'), '带【红线】的事实进了速览');
  assert.ok(brief.includes('【测试验收的手艺】'), '标★的手艺进了速览');
  assert.ok([...brief].length <= 2000);
  assert.ok(fs.existsSync(team(dir, 'roles', 'qa', 'inbox', '001-order-api-v2', 'ISSUE.md')));
  const copy = path.resolve(dir, '..', 'order-platform-copy');
  assert.equal(projectId(copy), projectId(dir), '还原的副本 project_id 不变');
  const data = path.resolve(dir, '..', 'data-platform');
  assert.deepEqual(fs.readdirSync(team(data, 'roles')), ['qa'], '另一个项目只多了 qa 这一个角色');
  assert.match(read(team(data, 'roles', 'qa', 'CRAFT.md')), /craft-pack import 追加，来自项目「订单中台」的角色 qa/);
  assert.match(read(team(data, 'roles', 'qa', 'CRAFT.md')), /回归先跑全量再看改动点.*\n  来源：2026-11-15/s, '多行手艺原样带过去');
});

test('示例 short-video-studio：README 里的命令原样跑通；FACTS 与 BRIEF 样例属实', () => {
  const { dir, commands } = runExample('short-video-studio');
  assert.equal(commands.length, 15);
  assert.deepEqual(fs.readdirSync(team(dir, 'roles')).sort(), ['director', 'editor', 'scriptwriter']);
  assert.equal(read(team(dir, 'FACTS.md')), read(path.join(REPO, 'examples', 'short-video-studio', 'FACTS.md')), 'FACTS.md 原样放进 .team/');
  const brief = read(team(dir, 'BRIEF.md'));
  for (const needle of ['【FACT-2】片头固定 3 秒', '【导演的手艺】先定节奏再画面', '【剪辑的手艺】字幕逐句断行', '第 4 集口播稿', '第 3 集分镜已定稿', '第 3 集粗剪']) {
    assert.ok(brief.includes(needle), `速览里有：${needle}`);
  }
  assert.ok([...brief].length <= 2000);
  // 样例里除人工区之外的每一行，都必须在真实生成的速览里（样例不骗人）
  const sample = read(path.join(REPO, 'examples', 'short-video-studio', 'BRIEF.sample.md'));
  let inManual = false;
  let compared = 0;
  for (const line of sample.split('\n')) {
    if (line.includes('<!-- crew:manual:start -->')) inManual = true;
    if (line.includes('<!-- crew:manual:end -->')) inManual = false;
    if (inManual || !line.startsWith('- ')) continue;
    assert.ok(brief.includes(line), `BRIEF.sample.md 的这一行在真实速览里：${line}`);
    compared += 1;
  }
  assert.ok(compared >= 8, `对比了 ${compared} 行`);
  const cooking = path.resolve(dir, '..', 'cooking-channel');
  assert.match(read(team(cooking, 'roles', 'director', 'CRAFT.md')), /craft-pack import 追加，来自项目「科技短视频系列」的角色 director/);
});

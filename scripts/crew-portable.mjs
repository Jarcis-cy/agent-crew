// agent-crew 的便携包：export / import（项目包）与 craft-pack export / import（手艺包）。
// 归档格式本身（tar + gzip 的最小子集）在 crew-tar.mjs；这个文件负责四件事：
//   1. 从 .team/ 收集要打包的内容，排除缓存、锁、临时文件和疑似凭据（只列路径，不打印内容）；
//   2. 验包：清单、每个文件的 sha256、project_id、不该出现的条目——任何一处不对就整包拒绝，一个字节都不写；
//   3. 导入：默认 merge 只新增本地没有的东西、绝不覆盖本地文件，交接区按整块处理；replace 要显式选，不安全就整个拒绝；
//   4. 手艺包：只往一个已存在角色的 CRAFT.md 末尾追加新条目，重复的不追加，超过 40 条先拒绝。
// 写入都走 crew.mjs 里现成的项目锁和失败回滚；文件内容只当数据，不执行。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  CrewError, fail, usage, out, parseArgs, assertNoPositional, resolveProject, lstat, guardNoSymlink, guardPlainFile,
  guardRolesDir, teamPaths, requireInitialized, manifestProblems, readRoster, parseRoster, renderRoster, replaceRegion,
  ROSTER_START, ROSTER_END, withProjectLock, runTx, writeNew, countCraft, roleArg, requireRoleDir, localDate, fmt, SLUG_RE,
  CRAFT_HARD_LIMIT,
} from './crew.mjs';
import { ArchiveError, buildArchive, parseArchive, checkPath, budget, MAX_FILE_BYTES, MAX_TOTAL_BYTES, MAX_MANIFEST_BYTES } from './crew-tar.mjs';

const PACKAGE_FILE = 'crew-package.json';
const KIND_PROJECT = 'crew-project';
const KIND_CRAFT = 'crew-craft-pack';
const KIND_LABELS = { [KIND_PROJECT]: '项目包', [KIND_CRAFT]: '手艺包' };
const PORTABLE_SCHEMA = 1;
const TEAM_PREFIX = '.team/';
const LIST_LIMIT = 20; // 回执里最多逐个列多少个路径，多了只报数量

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const baseName = (value) => value.slice(value.lastIndexOf('/') + 1);
const ROLE_DIR_RE = /^roles\/([^/]+)$/;
const ROLE_PATH_RE = /^roles\/([^/]+)\/(.+)$/;
const ITEM_DIR_RE = /^\d{3,}-.+$/;

// ---------------------------------------------------------------- 不打包的东西
// 规则保守、每条都能解释：只看名字，外加少数一眼能认出的密钥特征；不猜任意自定义的密钥。
// 普通手写文字里的密钥脚本认不出来，所以导出回执会把排除的路径列出来，分享前请自己再看一眼。
const JUNK_DIR_NAMES = new Set(['node_modules', '__pycache__', '.cache', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.venv', 'venv']);
const SECRET_DIR_NAMES = new Set(['.ssh', '.aws', '.gnupg', '.kube']);
const JUNK_FILE_NAMES = new Set(['.crew.lock', '.DS_Store', 'Thumbs.db']);
const SECRET_FILE_NAMES = new Set([
  '.env', '.npmrc', '.pypirc', '.netrc', '_netrc', '.htpasswd', '.git-credentials',
  'credentials', '.credentials', 'token', '.tokens', 'secrets',
]);
const FILE_PATTERNS = [
  [/^\.env\./i, '疑似凭据（按文件名）'],
  [/^\.mind\.db/i, 'memloom 本地缓存'],
  [/\.(?:db|sqlite|sqlite3)(?:-wal|-shm|-journal)?$/i, '数据库文件'],
  [/\.(?:pem|key|p12|pfx|jks|keystore|kdbx)$/i, '疑似凭据（按文件名）'],
  [/^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/, '疑似凭据（按文件名）'],
  [/^secrets?\.(?:json|ya?ml|txt|toml)$/i, '疑似凭据（按文件名）'],
  [/^.*service[-_]account.*\.json$/i, '疑似凭据（按文件名）'],
  [/\.(?:tmp|swp|swo|bak|orig|rej|pyc|pyo)$/i, '临时文件'],
  [/~$/, '临时文件'],
  [/^\.~lock\./, '临时文件'],
];
// 内容特征：PEM 私钥块，以及几种固定形状的访问令牌。只认这些一眼能认出来的，不做通用猜测
const SECRET_CONTENT = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bsk-[A-Za-z0-9_-]{32,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
];
// 版本库元数据：.git / .hg / .svn 目录（历史和配置，可能夹着不该带走的凭据），以及子模块里那个 .git 指针文件
const VCS_NAMES = new Set(['.git', '.hg', '.svn']);
// 会直接显示在回执里的清单字段：必须是不含控制字符、有长度上限的一行文字
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const boundedLine = (value, max) => typeof value === 'string' && value.trim() !== '' && [...value].length <= max && !CONTROL_RE.test(value);
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

// 收集（导出）和接收（导入）共用这一条规则。名字判断不分大小写：.ENV、Id_RSA 和 .env、id_rsa 是同一种东西
function exclusionReason(name, isDir) {
  const key = name.toLowerCase();
  if (VCS_NAMES.has(key)) return '版本库元数据';
  if (isDir) {
    if (SECRET_DIR_NAMES.has(key)) return '疑似凭据目录';
    return JUNK_DIR_NAMES.has(key) ? '依赖或缓存目录' : null;
  }
  if (SECRET_FILE_NAMES.has(key)) return '疑似凭据（按文件名）';
  if (JUNK_FILE_NAMES.has(key)) return key === '.crew.lock' ? '项目锁文件' : '系统或临时文件';
  for (const [pattern, why] of FILE_PATTERNS) if (pattern.test(key)) return why;
  return null;
}

const looksSecret = (data) => SECRET_CONTENT.some((pattern) => pattern.test(data.toString('latin1')));

// ---------------------------------------------------------------- 收集与打包

// 本地文件名打不进 tar 头（太长、含反斜杠或控制字符等）时，在收集阶段就用大白话拒绝，而不是等写包时抛堆栈
function assertPortablePath(childRel) {
  const reason = checkPath(childRel);
  if (reason) {
    fail(`${childRel} 打不进包：${reason}。请把文件名或目录名改短一些（一段名字不超过 100 个字节，一个汉字算 3 个字节；整条路径不超过 255 个字节）。未写出任何包。`);
  }
}
function collectTeam(team) {
  const dirs = [];
  const files = [];
  const excluded = [];
  const odd = [];
  const visit = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const childRel = `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        odd.push(childRel);
        continue;
      }
      if (entry.isDirectory()) {
        const why = exclusionReason(entry.name, true);
        if (why) {
          excluded.push({ path: childRel, reason: why });
          continue;
        }
        assertPortablePath(childRel);
        dirs.push({ path: childRel, type: 'dir' });
        visit(path.join(abs, entry.name), childRel);
        continue;
      }
      if (!entry.isFile()) {
        odd.push(childRel);
        continue;
      }
      const why = exclusionReason(entry.name, false);
      if (why) {
        excluded.push({ path: childRel, reason: why });
        continue;
      }
      assertPortablePath(childRel);
      const absChild = path.join(abs, entry.name);
      const size = lstat(absChild).size;
      if (size > MAX_FILE_BYTES) {
        fail(`.team/${childRel} 有 ${fmt(size)} 字节，超过单个文件上限 ${fmt(MAX_FILE_BYTES)}；请把它移出 .team/ 或删掉再导出。未写出任何包。`);
      }
      const data = fs.readFileSync(absChild);
      if (looksSecret(data)) {
        excluded.push({ path: childRel, reason: '疑似凭据（按内容特征）' });
        continue;
      }
      files.push({ path: childRel, type: 'file', data });
    }
  };
  visit(team, '.team');
  if (odd.length) {
    fail(
      `.team/ 里有符号链接或特殊文件（${odd.slice(0, 5).join('、')}${odd.length > 5 ? ' 等' : ''}）。` +
        '脚本不顺着链接读写，也不会把它们打进包；请先换成真实的文件或目录再导出。未写出任何包。',
    );
  }
  const total = files.reduce((sum, item) => sum + item.data.length, 0);
  if (total > MAX_TOTAL_BYTES) fail(`.team/ 里的文件合计 ${fmt(total)} 字节，超过上限 ${fmt(MAX_TOTAL_BYTES)}，打不成一个包。`);
  return { entries: [{ path: '.team', type: 'dir' }, ...dirs, ...files].sort(byPath), fileCount: files.length, dirCount: dirs.length, total, excluded };
}

// 包 = 清单 crew-package.json + 载荷；清单记着种类、版本、来源身份和每个文件的 sha256
function buildPackage(kind, source, entries) {
  const manifest = {
    kind,
    schema_version: PORTABLE_SCHEMA,
    created_at: new Date().toISOString(),
    source,
    entries: entries.map((entry) => (entry.type === 'dir'
      ? { path: entry.path, type: 'dir' }
      : { path: entry.path, type: 'file', size: entry.data.length, sha256: sha256(entry.data) })),
  };
  // 清单自身的大小也在写包之前守住（读端同样有这道上限），免得写出一个自己读不回的包
  const text = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  if (text.length > MAX_MANIFEST_BYTES) throw new ArchiveError(`清单有 ${text.length} 字节，超过上限 ${MAX_MANIFEST_BYTES} 字节`);
  return buildArchive([{ path: PACKAGE_FILE, type: 'file', data: text }, ...entries]);
}

// --out 显式给出；不放进源项目的 .team/（防包套包、污染下次导出）；已存在的文件不覆盖；所在目录要已存在
function resolveOut(rawOut, project, command) {
  if (typeof rawOut !== 'string' || !rawOut.trim()) usage(`${command} 需要用 --out 指定包文件的位置，例如 --out team-backup.tar.gz`);
  const file = path.resolve(rawOut.trim());
  const rel = path.relative(teamPaths(project).team, file);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    fail(`--out 不能放在源项目的 .team/ 里（${file}），免得包套包、污染下一次导出；请写到 .team/ 以外的位置。`);
  }
  if (lstat(file)) fail(`${file} 已经有了，脚本默认不覆盖旧包；要重新导出请换个文件名，或先确认旧包不要了再自己删掉。`);
  let parent;
  try {
    parent = fs.statSync(path.dirname(file));
  } catch {
    fail(`--out 的目录不存在：${path.dirname(file)}（脚本不会替你新建目录）。`);
  }
  if (!parent.isDirectory()) fail(`--out 的位置不对：${path.dirname(file)} 不是目录。`);
  return file;
}

function writePackage(file, gz) {
  try {
    fs.writeFileSync(file, gz, { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') fail(`${file} 在导出的过程中被别人建出来了，脚本没有覆盖它。`);
    throw error;
  }
}

// ---------------------------------------------------------------- 验包
// 全部检查都在写第一个字节之前：tar 结构（crew-tar.mjs）→ 清单字段 → 清单与条目逐项对上、sha256 →
// 项目包只装 .team/、没有不该打包的条目、内容不像密钥、三份骨架文件齐、内外 project_id 一致

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function validatePackage(tarEntries, expectedKind) {
  const bad = (message) => {
    throw new ArchiveError(message);
  };
  const [first, ...payload] = tarEntries;
  if (!first || first.path !== PACKAGE_FILE || first.type !== 'file') bad(`包里第一个条目不是清单 ${PACKAGE_FILE}`);
  if (first.data.length > MAX_MANIFEST_BYTES) bad(`清单有 ${first.data.length} 字节，超过上限 ${MAX_MANIFEST_BYTES} 字节`);
  let pkg;
  try {
    pkg = JSON.parse(first.data.toString('utf8'));
  } catch {
    bad('清单不是合法的 JSON');
  }
  if (!isPlainObject(pkg)) bad('清单不是一个 JSON 对象');
  if (Object.keys(pkg).sort().join(',') !== 'created_at,entries,kind,schema_version,source') bad('清单的字段不对，不是 crew export 导出的包，或者被改过');
  if (pkg.kind !== expectedKind) {
    // 不把包里给的 kind 原样吐出来：只说认识的那两种（用 Object.hasOwn，免得 constructor 这类属性名混进来）
    bad(typeof pkg.kind === 'string' && Object.hasOwn(KIND_LABELS, pkg.kind) ? `这是「${KIND_LABELS[pkg.kind]}」，不能用 ${expectedKind === KIND_PROJECT ? 'import' : 'craft-pack import'} 导入` : '清单的 kind 不认识（只能是 crew-project 或 crew-craft-pack）');
  }
  if (pkg.schema_version !== PORTABLE_SCHEMA) bad(`清单的 schema_version 不是 ${PORTABLE_SCHEMA}，脚本只认自己写出的这一版`);
  if (typeof pkg.created_at !== 'string' || !ISO_TIME_RE.test(pkg.created_at) || Number.isNaN(Date.parse(pkg.created_at))) bad('清单里的 created_at 不是 ISO 格式的时间');

  const source = pkg.source;
  if (!isPlainObject(source)) bad('清单里没有来源信息');
  const sourceKeys = Object.keys(source).sort().join(',');
  const craftKeys = 'domain,project_id,project_name,role';
  if (sourceKeys !== 'domain,project_id,project_name' && !(expectedKind === KIND_CRAFT && (sourceKeys === craftKeys || sourceKeys === `${craftKeys},role_title`))) {
    bad('清单里的来源信息字段不对');
  }
  if (typeof source.project_id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(source.project_id)) bad('清单里的 project_id 不合法');
  if (!boundedLine(source.project_name, 100)) bad('清单里的 project_name 不是一行不超过 100 个字的文字');
  if (typeof source.domain !== 'string' || !SLUG_RE.test(source.domain)) bad('清单里的 domain 不合法');
  if (expectedKind === KIND_CRAFT && (typeof source.role !== 'string' || !SLUG_RE.test(source.role))) bad('手艺包清单里没有合法的来源角色名');
  if (source.role_title !== undefined && !boundedLine(source.role_title, 60)) bad('清单里的 role_title 不是一行不超过 60 个字的文字');

  if (!Array.isArray(pkg.entries) || pkg.entries.length !== payload.length) bad('清单里的条目数和包里的对不上');
  const files = new Map();
  const dirs = new Set();
  let previous = null;
  for (let i = 0; i < payload.length; i += 1) {
    const item = pkg.entries[i];
    const entry = payload[i];
    if (!isPlainObject(item)) bad(`清单第 ${i + 1} 项不是对象`);
    if (item.path !== entry.path) bad(`清单第 ${i + 1} 项和包里第 ${i + 1} 个条目对不上（顺序或内容被改过）`);
    if (previous !== null && !(previous < item.path)) bad('清单条目没有按路径严格递增排列，不是 crew export 导出的包');
    previous = item.path;
    if (item.type !== entry.type) bad(`「${entry.path}」的类型清单和包里对不上`);
    if (entry.type === 'dir') {
      if (Object.keys(item).sort().join(',') !== 'path,type') bad(`清单里目录条目「${entry.path}」多带了字段`);
      dirs.add(entry.path);
      continue;
    }
    if (Object.keys(item).sort().join(',') !== 'path,sha256,size,type') bad(`清单里文件条目「${entry.path}」的字段不对`);
    if (!Number.isSafeInteger(item.size) || item.size !== entry.size) bad(`包里第 ${i + 1} 个条目「${entry.path}」的大小和清单对不上`);
    if (typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(item.sha256)) bad(`清单里「${entry.path}」的 sha256 不是 64 位十六进制`);
    if (sha256(entry.data) !== item.sha256) bad(`「${entry.path}」的 sha256 和清单对不上：包在传递中损坏了，或者被改过`);
    files.set(entry.path, entry);
  }

  if (expectedKind === KIND_PROJECT) {
    for (const entry of payload) {
      if (entry.path !== '.team' && !entry.path.startsWith(TEAM_PREFIX)) bad(`包里有 .team/ 之外的条目「${entry.path}」，项目包只装 .team/`);
      const why = exclusionReason(baseName(entry.path), entry.type === 'dir');
      if (why) bad(`包里有不该打包的条目「${entry.path}」（${why}）：不是 crew export 导出的包，或者被改过`);
      if (entry.type === 'file' && looksSecret(entry.data)) bad(`包里「${entry.path}」的内容像密钥，脚本不导入它`);
    }
    if (!dirs.has('.team')) bad('包里没有 .team 目录条目');
    for (const needed of ['.team/manifest.json', '.team/TEAM.md', '.team/BRIEF.md']) {
      if (!files.has(needed)) bad(`包里缺少 ${needed}，不是一个完整的项目包`);
    }
    let inner;
    try {
      inner = JSON.parse(files.get('.team/manifest.json').data.toString('utf8'));
    } catch {
      bad('包里 .team/manifest.json 不是合法的 JSON');
    }
    const problems = manifestProblems(inner);
    if (problems.length) bad(`包里 .team/manifest.json 不完整（${problems.join('；')}）`);
    if (inner.project_id !== source.project_id) bad('外层清单记的 project_id 和包里 .team/manifest.json 的对不上，这个包不可信');
  } else {
    if (payload.length !== 1 || payload[0].path !== 'CRAFT.md' || payload[0].type !== 'file') bad('手艺包里应当只有一个 CRAFT.md');
    // 导出手艺包时拒绝过的凭据特征，导入时同样拒绝（导出和导入用同一个 looksSecret）
    if (looksSecret(payload[0].data)) bad('手艺包里 CRAFT.md 的内容像密钥（私钥块或固定形状的令牌），脚本不导入');
  }
  return { kind: expectedKind, source, createdAt: pkg.created_at, entries: payload, files, dirs };
}

function readPackage(rawFile, expectedKind) {
  if (typeof rawFile !== 'string' || !rawFile.trim()) usage(expectedKind === KIND_PROJECT ? 'import 需要指定包文件：import --project <目录> <file.tar.gz>' : 'craft-pack import 需要指定包文件：craft-pack import --project <目录> --role <角色名> <file.tar.gz>');
  const file = path.resolve(rawFile.trim());
  let stats;
  try {
    stats = fs.statSync(file);
  } catch {
    fail(`找不到包文件：${file}`);
  }
  if (!stats.isFile()) fail(`包文件不是普通文件：${file}`);
  const maxPackage = budget().maxPackageBytes;
  if (stats.size > maxPackage) fail(`包文件有 ${fmt(stats.size)} 字节，超过上限 ${fmt(maxPackage)}，脚本不读它。`);
  let pkg;
  try {
    pkg = validatePackage(parseArchive(fs.readFileSync(file)).entries, expectedKind);
  } catch (error) {
    if (error instanceof ArchiveError) fail(`包不能用（${error.message}）：${file}`);
    throw error;
  }
  return { file, ...pkg };
}

// ---------------------------------------------------------------- 导入计划
// 先把要做的每一步算清楚（新建什么、替换什么、哪些两边一致、哪些冲突），再统一落盘；算计划时不写任何文件。

function emptyPlan() {
  return { mkdirs: [], creates: [], replaces: [], team: null, same: 0, conflicts: [], notes: [], inboxNew: [], rosterAdded: [], rosterKept: [] };
}

// 本地目录的现状，只用 lstat，不顺着链接走
function listLocalTree(root) {
  const map = new Map();
  const visit = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const type = entry.isSymbolicLink() ? 'link' : entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : 'other';
      map.set(childRel, { type });
      if (type === 'dir') visit(path.join(abs, entry.name), childRel);
    }
  };
  if (lstat(root)) visit(root, '');
  return map;
}

function localRoleSlugs(team) {
  const roles = path.join(team, 'roles');
  if (!guardRolesDir(roles)) return new Set();
  return new Set([...listLocalTree(roles)].filter(([rel, info]) => !rel.includes('/') && info.type === 'dir').map(([rel]) => rel));
}

const readLocalFile = (team, rel) => {
  const target = path.join(team, rel);
  const stats = lstat(target);
  return stats && stats.isFile() ? fs.readFileSync(target) : null;
};

// 目标路径上（不含自身）每一级：存在就必须是真实目录。是符号链接就整个拒绝，绝不顺着链接往项目外写；
// 是别的形态就只把这一个条目记成冲突
function checkComponents(team, rel, plan) {
  const parts = rel.split('/');
  let current = team;
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = path.join(current, parts[i]);
    const stats = lstat(current);
    if (!stats) return true; // 这一级还不存在，更深的也不会有
    const shown = parts.slice(0, i + 1).join('/');
    if (stats.isSymbolicLink()) fail(`.team/${shown} 是符号链接，脚本不会顺着链接往项目外写；未改动任何文件。请先把它换成真实的目录。`);
    if (!stats.isDirectory()) {
      plan.conflicts.push({ rel, reason: `本地 .team/${shown} 不是目录，放不进这个条目` });
      return false;
    }
  }
  return true;
}

function mergeEntry(entry, rel, team, plan) {
  if (!checkComponents(team, rel, plan)) return;
  const target = path.join(team, rel);
  const stats = guardNoSymlink(target, `导入目标 .team/${rel}`);
  if (entry.type === 'dir') {
    if (!stats) plan.mkdirs.push(rel);
    else if (!stats.isDirectory()) plan.conflicts.push({ rel, reason: '本地同一路径上是文件，不是目录' });
    return;
  }
  if (!stats) {
    plan.creates.push({ rel, data: entry.data });
    return;
  }
  if (stats.isDirectory()) {
    plan.conflicts.push({ rel, reason: '本地同一路径上是目录' });
    return;
  }
  if (fs.readFileSync(target).equals(entry.data)) plan.same += 1;
  else plan.conflicts.push({ rel, reason: '两边内容不同' });
}

// 本地某个子目录和包里同名子目录是否逐个文件、逐字节一样（有链接或别的形态一律算不一样）
function sameSubtree(team, pkg, rel) {
  const prefix = `${TEAM_PREFIX}${rel}`;
  const mine = listLocalTree(path.join(team, rel));
  const theirs = pkg.entries.filter((entry) => entry.path.startsWith(`${prefix}/`)); // 不含目录自身，和本地的清点口径一致
  if (mine.size !== theirs.length) return false;
  for (const entry of theirs) {
    const sub = entry.path.slice(prefix.length + 1);
    const info = mine.get(sub);
    if (!info || info.type !== entry.type) return false;
    if (entry.type === 'file' && !fs.readFileSync(path.join(team, rel, sub)).equals(entry.data)) return false;
  }
  return true;
}

// 交接区只按整块处理：本地没有就整个导入；两边都有就要求完全一样，否则整块不动。
// 只搬其中几个文件会把 ACTIVE.md 和交接单目录弄成两截，那是半个交接区
function decideInbox(team, pkg, slug, plan, inbox) {
  const stats = lstat(path.join(team, 'roles', slug, 'inbox'));
  const shown = `roles/${slug}/inbox`;
  if (!stats) {
    inbox.set(slug, 'new');
    plan.inboxNew.push(shown);
    return;
  }
  if (stats.isSymbolicLink()) fail(`.team/${shown} 是符号链接，脚本不会顺着链接读写；未改动任何文件。请先把它换成真实的目录。`);
  if (!stats.isDirectory()) {
    inbox.set(slug, 'conflict');
    plan.conflicts.push({ rel: shown, reason: '本地同一路径上是文件，不是目录，整个交接区没有导入' });
  } else if (sameSubtree(team, pkg, shown)) {
    inbox.set(slug, 'same');
  } else {
    inbox.set(slug, 'conflict');
    plan.conflicts.push({ rel: shown, reason: '两边的交接区内容不同，不敢只合并其中几个文件（会把 ACTIVE.md 和交接单目录弄成两截），整个交接区保持本地原样' });
  }
}

function planClean(pkg) {
  const plan = emptyPlan();
  for (const entry of pkg.entries) {
    if (entry.path === '.team') continue;
    const rel = entry.path.slice(TEAM_PREFIX.length);
    if (entry.type === 'dir') plan.mkdirs.push(rel);
    else plan.creates.push({ rel, data: entry.data });
  }
  return plan;
}

// 一个角色要算「完整」，包里（或本地磁盘上）得同时有 ROLE.md 和 STATE.md；缺一个的新角色两种模式都不导
const completeInPackage = (pkg, slug) => pkg.files.has(`${TEAM_PREFIX}roles/${slug}/ROLE.md`) && pkg.files.has(`${TEAM_PREFIX}roles/${slug}/STATE.md`);
function completeOnDisk(team, slug) {
  return ['ROLE.md', 'STATE.md'].every((name) => {
    const stats = lstat(path.join(team, 'roles', slug, name));
    return stats !== null && stats.isFile();
  });
}
const INCOMPLETE_ROLE = '包里这个角色缺 ROLE.md 或 STATE.md，不是完整角色，整个没有导入';
const UNLISTED_ROLE = '包里有这个角色的完整目录，包里的名册却没有登记它；导进去会让名册和目录对不上，整个没有导入（在源项目里用 crew role add 登记后再导出）';

// merge：只新增本地没有的文件和完整角色；本地已有的一律不覆盖，合不来的记成冲突
function planMerge(project, pkg) {
  const { team } = teamPaths(project);
  const plan = emptyPlan();
  const localRoles = localRoleSlugs(team);
  const newRoles = new Map(); // 角色名 → import（完整而且登记得进名册，整个导入）| skip（不导，记成冲突）
  // 新角色导进来后必须能登记进名册：包里的名册和本地的名册先读好。
  // 本地 TEAM.md 没有成对的名册标记时登记不了，只能当作「没人能登记」
  const theirRoster = parseRoster(pkg.files.get(`${TEAM_PREFIX}TEAM.md`).data.toString('utf8')) ?? [];
  const theirSlugs = new Set(theirRoster.map((row) => row.slug));
  let localRoster = null;
  try {
    localRoster = readRoster(project);
  } catch (error) {
    if (!(error instanceof CrewError)) throw error;
  }
  const localSlugs = new Set((localRoster?.rows ?? []).map((row) => row.slug));
  const inbox = new Map();

  for (const entry of pkg.entries) {
    if (entry.path === '.team') continue;
    const rel = entry.path.slice(TEAM_PREFIX.length);
    if (rel === 'manifest.json') {
      const mine = readLocalFile(team, rel);
      if (!mine || !mine.equals(entry.data)) plan.notes.push('.team/manifest.json：两边内容不同（project_id 相同），以本地为准，没有动');
      continue;
    }
    if (rel === 'TEAM.md') continue; // 等角色都看完了再按新增的角色同步名册
    if (rel === 'BRIEF.md') {
      const mine = readLocalFile(team, rel);
      if (mine?.equals(entry.data)) plan.same += 1;
      else plan.notes.push('.team/BRIEF.md：速览是生成文件，保留本地；导入后运行 crew brief --write 刷新');
      continue;
    }
    // 角色目录条目本身（roles/<角色名>）和角色下面的条目都按同一个角色判断
    const pathMatch = ROLE_PATH_RE.exec(rel);
    const slug = pathMatch ? pathMatch[1] : ROLE_DIR_RE.exec(rel)?.[1] ?? null;
    const match = pathMatch ?? (slug ? [rel, slug, ''] : null);
    if (match && !localRoles.has(match[1])) {
      const slug = match[1];
      if (!newRoles.has(slug)) {
        const complete = completeInPackage(pkg, slug);
        // 目录在、名册没有 = 导进去就和名册对不上：包里没登记、本地也没登记的新角色整个不导
        const canList = localSlugs.has(slug) || (theirSlugs.has(slug) && localRoster !== null);
        newRoles.set(slug, complete && canList ? 'import' : 'skip');
        if (!complete) plan.conflicts.push({ rel: `roles/${slug}`, reason: INCOMPLETE_ROLE });
        else if (!theirSlugs.has(slug) && !localSlugs.has(slug)) plan.conflicts.push({ rel: `roles/${slug}`, reason: UNLISTED_ROLE });
        else if (!canList) plan.conflicts.push({ rel: `roles/${slug}`, reason: '本地 TEAM.md 没有成对的名册标记，脚本没法把这个新角色登记进名册，整个没有导入' });
      }
      if (newRoles.get(slug) === 'import') mergeEntry(entry, rel, team, plan);
      continue;
    }
    if (match && (match[2] === 'inbox' || match[2].startsWith('inbox/'))) {
      const slug = match[1];
      if (!inbox.has(slug)) decideInbox(team, pkg, slug, plan, inbox);
      if (inbox.get(slug) === 'new') mergeEntry(entry, rel, team, plan);
      else if (inbox.get(slug) === 'same' && entry.type === 'file') plan.same += 1;
      continue;
    }
    mergeEntry(entry, rel, team, plan);
  }

  // 新导入的角色同步名册：包里登记了它、本地名册还没有这一行的，补一行（名册标记之外的内容不动）
  const add = [];
  for (const [slug, state] of newRoles) {
    if (state !== 'import' || localSlugs.has(slug)) continue;
    add.push(theirRoster.find((row) => row.slug === slug));
  }
  if (add.length) {
    plan.team = replaceRegion(localRoster.text, ROSTER_START, ROSTER_END, renderRoster([...localRoster.rows, ...add]));
    plan.rosterAdded = add.map((row) => row.slug);
  }
  return plan;
}

// replace 会用包里的 ACTIVE.md 盖掉本地的；本地有、包里没有的交接单目录就会变成没登记的孤儿，所以先找出来拒绝
function localItemsMissingFromPackage(team, pkg, slug, refusals) {
  const shown = `roles/${slug}/inbox`;
  const inboxAbs = path.join(team, 'roles', slug, 'inbox');
  const stats = lstat(inboxAbs);
  if (!stats) return;
  if (stats.isSymbolicLink()) fail(`.team/${shown} 是符号链接，脚本不会顺着链接读写；未改动任何文件。请先把它换成真实的目录。`);
  if (!stats.isDirectory()) {
    refusals.push({ rel: shown, reason: '本地是文件，不是目录' });
    return;
  }
  const theirs = new Set([...pkg.dirs].filter((entryPath) => entryPath.startsWith(`${TEAM_PREFIX}${shown}/`)).map((entryPath) => entryPath.slice(TEAM_PREFIX.length + shown.length + 1)));
  const locals = fs.readdirSync(inboxAbs, { withFileTypes: true });
  if (!locals.length) return;
  if (!pkg.dirs.has(`${TEAM_PREFIX}${shown}`)) refusals.push({ rel: shown, reason: '本地有交接区，包里没有' });
  if (!pkg.files.has(`${TEAM_PREFIX}${shown}/ACTIVE.md`)) refusals.push({ rel: `${shown}/ACTIVE.md`, reason: '包里的交接区没有 ACTIVE.md，替换后本地的交接单目录会变成没登记的孤儿' });
  for (const entry of locals) {
    if (ITEM_DIR_RE.test(entry.name) && !theirs.has(entry.name)) refusals.push({ rel: `${shown}/${entry.name}`, reason: '本地的这张交接单在包里没有，替换 ACTIVE.md 后它就成了没登记的孤儿' });
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name !== 'archive') continue;
    for (const month of fs.readdirSync(path.join(inboxAbs, 'archive'), { withFileTypes: true })) {
      if (!month.isDirectory() || month.isSymbolicLink()) continue;
      for (const item of fs.readdirSync(path.join(inboxAbs, 'archive', month.name))) {
        if (ITEM_DIR_RE.test(item) && !theirs.has(`archive/${month.name}/${item}`)) refusals.push({ rel: `${shown}/archive/${month.name}/${item}`, reason: '本地这张已归档的交接单在包里没有，替换后会和包里的 ACTIVE.md、归档对不上' });
      }
    }
  }
}

// replace：包里列出的文件逐个盖掉本地同名文件（两边一样的动都不动）；包里没有的本地文件一个不删；
// 名册用包里的，再把本地独有角色的登记补回去；任何一处会让名册或交接区对不上的，整个拒绝
function planReplace(project, pkg) {
  const { team } = teamPaths(project);
  const plan = emptyPlan();
  const refusals = [];
  const localRoles = localRoleSlugs(team);
  const theirRoles = new Set([...pkg.dirs].map((entryPath) => ROLE_DIR_RE.exec(entryPath.slice(TEAM_PREFIX.length))?.[1]).filter(Boolean));
  const checkedInbox = new Set();
  const newRoles = new Map(); // 角色名 → import | skip，和 merge 同一条规则
  const { rows: localRows } = readRoster(project);

  const replaceEntry = (entry, rel) => {
    const parts = rel.split('/');
    let current = team;
    for (let i = 0; i < parts.length - 1; i += 1) {
      current = path.join(current, parts[i]);
      const stats = lstat(current);
      if (!stats) break;
      if (stats.isSymbolicLink()) fail(`.team/${parts.slice(0, i + 1).join('/')} 是符号链接，脚本不会顺着链接往项目外写；未改动任何文件。请先把它换成真实的目录。`);
      if (!stats.isDirectory()) {
        refusals.push({ rel, reason: `本地 .team/${parts.slice(0, i + 1).join('/')} 不是目录` });
        return;
      }
    }
    const target = path.join(team, rel);
    const stats = guardNoSymlink(target, `替换目标 .team/${rel}`);
    if (entry.type === 'dir') {
      if (!stats) plan.mkdirs.push(rel);
      else if (!stats.isDirectory()) refusals.push({ rel, reason: '本地同一路径上是文件，不是目录' });
      return;
    }
    if (!stats) {
      plan.creates.push({ rel, data: entry.data });
      return;
    }
    if (stats.isDirectory()) {
      refusals.push({ rel, reason: '本地同一路径上是目录' });
      return;
    }
    if (fs.readFileSync(target).equals(entry.data)) plan.same += 1;
    else plan.replaces.push({ rel, data: entry.data });
  };

  for (const entry of pkg.entries) {
    if (entry.path === '.team') continue;
    const rel = entry.path.slice(TEAM_PREFIX.length);
    if (rel === 'manifest.json') {
      const mine = readLocalFile(team, rel);
      if (!mine || !mine.equals(entry.data)) plan.notes.push('.team/manifest.json：两边内容不同（project_id 相同），以本地为准，没有动');
      continue;
    }
    if (rel === 'TEAM.md') continue;
    // 角色目录条目本身和角色下面的条目按同一个角色判断：本地没有的角色，只有完整的才导
    const pathMatch = ROLE_PATH_RE.exec(rel);
    const slug = pathMatch ? pathMatch[1] : ROLE_DIR_RE.exec(rel)?.[1] ?? null;
    if (slug && !localRoles.has(slug)) {
      if (!newRoles.has(slug)) {
        const complete = completeInPackage(pkg, slug);
        newRoles.set(slug, complete ? 'import' : 'skip');
        if (!complete) plan.conflicts.push({ rel: `roles/${slug}`, reason: INCOMPLETE_ROLE });
      }
      if (newRoles.get(slug) === 'skip') continue;
    }
    if (pathMatch && (pathMatch[2] === 'inbox' || pathMatch[2].startsWith('inbox/')) && !checkedInbox.has(slug)) {
      checkedInbox.add(slug);
      localItemsMissingFromPackage(team, pkg, slug, refusals);
    }
    replaceEntry(entry, rel);
  }

  const theirTeam = pkg.files.get(`${TEAM_PREFIX}TEAM.md`).data.toString('utf8');
  const theirRows = parseRoster(theirTeam);
  if (!theirRows) refusals.push({ rel: 'TEAM.md', reason: '包里的 TEAM.md 没有成对的名册标记，替换后脚本没法再维护名册' });
  else {
    // 包里的名册指向的角色，包里和本地都得有一个完整的，否则替换后名册就指向了空气
    for (const row of theirRows) {
      if (completeInPackage(pkg, row.slug) || completeOnDisk(team, row.slug)) continue;
      refusals.push({ rel: `roles/${row.slug}`, reason: '包里的名册登记了这个角色，包里却没有完整的角色目录（缺 ROLE.md 或 STATE.md），替换后名册会指向一个不存在的角色' });
    }
    // 替换后会存在的每个角色目录（本地原有的、包里带进来且完整的），包里的名册没有登记的：
    // 本地名册有这一行就保留这一行（目录在、登记在，对得上）；是包带进来却哪里都没登记的，替换后就是「目录在、名册没有」，整个拒绝；
    // 本地原来就有目录却没登记的，是导入前就有的问题，照旧只提一句
    const listed = new Set(theirRows.map((row) => row.slug));
    const keep = [];
    for (const slug of new Set([...localRoles, ...theirRoles])) {
      if (listed.has(slug)) continue;
      const row = localRows.find((item) => item.slug === slug);
      if (row) keep.push(row);
      else if (!localRoles.has(slug) && newRoles.get(slug) !== 'skip') refusals.push({ rel: `roles/${slug}`, reason: '包里有这个角色的目录，包里的名册却没有登记它；替换后目录在、名册没有，对不上' });
      else plan.notes.push(`roles/${slug}：本地有目录但名册里没登记（导入前就是这样），包里也没有登记，保持原样`);
    }
    plan.team = keep.length ? replaceRegion(theirTeam, ROSTER_START, ROSTER_END, renderRoster([...theirRows, ...keep])) : theirTeam;
    plan.rosterKept = keep.map((row) => row.slug);
  }
  // 要写回的 TEAM.md 和本地一字不差就不算改动；有差别就是「按包整份覆盖」，回执里单列出来
  const localTeam = readLocalFile(team, 'TEAM.md');
  if (plan.team !== null && localTeam !== null && Buffer.from(plan.team, 'utf8').equals(localTeam)) {
    plan.team = null;
    plan.same += 1;
  }

  if (refusals.length) {
    fail(
      'replace 没法安全进行，什么都没有改动。下面这些本地内容不在包里，硬替换会让名册或交接区对不上：\n' +
        refusals.map((item) => `- .team/${item.rel}：${item.reason}`).join('\n') +
        '\n要恢复成包里的样子，请先把包导入一个还没有 .team/ 的干净目录（crew import --project <空目录> <包>），核对后改用那个目录；或者改用默认的 merge。',
    );
  }
  return plan;
}

function applyPlan(team, teamMd, plan, tx) {
  for (const rel of plan.mkdirs) {
    const target = path.join(team, rel);
    if (lstat(target)) continue;
    fs.mkdirSync(target);
    tx.created.push(target);
  }
  for (const item of plan.creates) {
    const target = path.join(team, item.rel);
    writeNew(target, item.data);
    tx.created.push(target);
  }
  for (const item of plan.replaces) tx.replace(path.join(team, item.rel), item.data);
  if (plan.team !== null) tx.replace(teamMd, plan.team);
}

const listPaths = (items) => {
  const shown = items.slice(0, LIST_LIMIT).map((item) => `.team/${typeof item === 'string' ? item : item.rel}`);
  return shown.length < items.length ? `${shown.join('、')} 等 ${items.length} 个` : shown.join('、');
};

function importReceipt(project, pkg, mode, plan, clean) {
  const lines = [clean ? `已把项目包还原到干净目录：${project}` : `已导入项目包（${mode}）：${project}`];
  lines.push(`- 来源：项目「${pkg.source.project_name}」（领域 ${pkg.source.domain}），project_id ${pkg.source.project_id}；包里 ${pkg.files.size} 个文件、${pkg.dirs.size} 个目录，导出于 ${pkg.createdAt}`);
  if (clean) {
    lines.push(`- 已还原 .team/：${plan.creates.length} 个文件、${plan.mkdirs.length} 个目录，project_id 不变`);
  } else {
    lines.push(`- 新增文件 ${plan.creates.length} 个${plan.creates.length ? `：${listPaths(plan.creates)}` : ''}`);
    if (plan.mkdirs.length) lines.push(`- 新增目录 ${plan.mkdirs.length} 个`);
    // merge 改写 TEAM.md 只是在名册区补登记；replace 是用包里的整份覆盖，要单独说清楚
    const teamOverwritten = plan.team !== null && mode === 'replace';
    const replaced = teamOverwritten ? [...plan.replaces, 'TEAM.md'] : plan.replaces;
    if (replaced.length) lines.push(`- 按包里的内容替换 ${replaced.length} 个文件：${listPaths(replaced)}`);
    if (teamOverwritten) lines.push('- .team/TEAM.md：用包里的整份覆盖，名册标记之外你手写的文字也被包里的替换，没有自动备份');
    lines.push(`- 两边内容一致、没有动：${plan.same} 个文件`);
    if (plan.rosterAdded.length) lines.push(`- .team/TEAM.md：名册区新增登记 ${plan.rosterAdded.join('、')}（来自包），标记之外的内容没动`);
    if (plan.rosterKept.length) lines.push(`- 名册：包里名册没登记的本地角色 ${plan.rosterKept.join('、')} 保留了原来的登记`);
    for (const shown of plan.inboxNew) lines.push(`- .team/${shown}/：本地原来没有交接区，整个从包里导入`);
    for (const text of plan.notes) lines.push(`- ${text}`);
  }
  lines.push(`- 接着运行：crew check --project ${project}${clean ? '' : '；速览要跟上再运行 crew brief --write'}`);
  if (plan.conflicts.length) {
    lines.push(`有 ${plan.conflicts.length} 处冲突，保留本地原样、没有覆盖，需要你手工处理：`);
    for (const item of plan.conflicts) lines.push(`- .team/${item.rel}：${item.reason}`);
    lines.push('能合并的都导入了；上面这些没合上，所以这次退出码是 1。');
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------- 手艺条目
// 一条手艺 = 一个顶格列表项（- / * / + 开头）加上它后面缩进的续行；顶格的其它文字和标题不算条目，也不动
function splitCraftEntries(text) {
  const entries = [];
  let current = null;
  const finish = () => {
    if (!current) return;
    while (current.length > 1 && !current[current.length - 1].trim()) current.pop();
    const key = current.map((line) => line.replace(/\s+$/, '').replace(/^[-*+]\s+/, '- ')).join('\n');
    entries.push({ lines: current, key });
    current = null;
  };
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^[-*+]\s+\S/.test(line)) {
      finish();
      current = [line];
      continue;
    }
    if (!current) continue;
    if (/^\s/.test(line) || !line.trim()) current.push(line);
    else finish();
  }
  finish();
  return entries;
}

function rosterTitle(project, slug) {
  try {
    return readRoster(project).rows.find((row) => row.slug === slug)?.title;
  } catch (error) {
    if (!(error instanceof CrewError)) throw error;
    return undefined;
  }
}

// ---------------------------------------------------------------- 子命令

function cmdExport(argv) {
  const { opts, positional } = parseArgs(argv, ['project', 'out']);
  assertNoPositional(positional, 'export');
  const project = resolveProject(opts.project);
  const manifest = requireInitialized(project);
  const file = resolveOut(opts.out, project, 'export');
  let snapshot;
  withProjectLock(project, 'export', () => {
    snapshot = collectTeam(teamPaths(project).team); // 持锁读取，和 inbox / role archive 的多文件改动不交错
  });
  let gz;
  try {
    gz = buildPackage(KIND_PROJECT, { project_id: manifest.project_id, project_name: manifest.project_name, domain: manifest.domain }, snapshot.entries);
  } catch (error) {
    // 成员数、单文件、总字节、清单或压缩后大小超限，或者有路径打不进 tar 头：在写出任何字节之前用大白话拒绝
    if (error instanceof ArchiveError) fail(`打不成包：${error.message}。请精简 .team/ 里的文件后再导出；未写出任何包。`);
    throw error;
  }
  writePackage(file, gz);
  const lines = [
    `已导出项目包：${file}`,
    `- 来源：${project}（项目「${manifest.project_name}」，领域 ${manifest.domain}，project_id ${manifest.project_id}）`,
    `- 包里 ${snapshot.fileCount} 个文件、${snapshot.dirCount} 个目录，解压后共 ${fmt(snapshot.total)} 字节；gzip 压缩的 tar，清单 ${PACKAGE_FILE} 记着每个文件的 sha256`,
  ];
  if (snapshot.excluded.length) {
    lines.push(`已排除 ${snapshot.excluded.length} 项（不在包里）：`);
    for (const item of snapshot.excluded) lines.push(`- ${item.path}（${item.reason}）`);
  }
  lines.push(`分享前请自己再看一眼包里的文字（普通手写进去的密钥脚本认不出来）：tar -tzf "${file}" 可以列出条目。`, `导入：crew import --project <目录> "${file}"`);
  out(lines.join('\n'));
}

function cmdImport(argv) {
  const { opts, positional } = parseArgs(argv, ['project', 'mode']);
  if (positional.length !== 1) usage('import 的写法：import --project <目录> <file.tar.gz> [--mode merge|replace]');
  const project = resolveProject(opts.project);
  const mode = opts.mode === undefined ? 'merge' : String(opts.mode);
  if (mode !== 'merge' && mode !== 'replace') usage(`--mode 只能是 merge（默认）或 replace，收到的是「${mode}」。`);
  const pkg = readPackage(positional[0], KIND_PROJECT);
  const { team, teamMd } = teamPaths(project);
  const teamStats = guardNoSymlink(team, '.team 目录');
  if (teamStats && !teamStats.isDirectory()) fail(`.team 已存在但不是目录（${team}），脚本不会往里写；未改动任何文件。`);
  const clean = !teamStats || fs.readdirSync(team).length === 0;
  if (!clean) {
    const local = requireInitialized(project);
    if (local.project_id !== pkg.source.project_id) {
      fail(
        `本地项目的 project_id 是 ${local.project_id}，包里的是 ${pkg.source.project_id}（项目「${pkg.source.project_name}」），不是同一个项目，脚本不导入；未改动任何文件。` +
          '要把这个包还原成另一个项目，请导入一个还没有 .team/ 的干净目录。',
      );
    }
  }
  if (clean) {
    // 干净目录：照旧。计划只看包、不看本地现状，不会过时；锁文件住在 .team/ 里，所以这个空目录只能先建出来（记进回滚列表）
    const plan = planClean(pkg);
    runTx((tx) => {
      if (!teamStats) {
        fs.mkdirSync(team);
        tx.created.push(team);
      }
      withProjectLock(project, `import ${mode}`, () => {
        applyPlan(team, teamMd, plan, tx);
        return importReceipt(project, pkg, mode, plan, true);
      });
    });
    return;
  }
  // 已有的 .team/：计划、落盘、失败回滚都在同一把项目锁里做完（和 inbox、role archive、手艺包一个结构）。
  // 计划必须等拿到锁以后再算：锁外算好的计划等轮到自己时可能已经过时——别的 inbox / role archive / import 刚改过 .team/——
  // 按旧计划落盘会把对方刚写的文件当成「本地没有」去新建（撞上系统错误），或者用旧名册盖掉刚登记的角色。
  // 锁外只留不看本地现状的检查（验包、project_id 对得上、.team 的形态），它们一个字节都不写。
  let plan;
  withProjectLock(project, `import ${mode}`, () => runTx((tx) => {
    plan = mode === 'merge' ? planMerge(project, pkg) : planReplace(project, pkg);
    applyPlan(team, teamMd, plan, tx);
    return importReceipt(project, pkg, mode, plan, false);
  }));
  if (plan.conflicts.length) process.exitCode = 1;
}

function cmdCraftExport(argv) {
  const { opts, positional } = parseArgs(argv, ['project', 'role', 'out']);
  assertNoPositional(positional, 'craft-pack export');
  const project = resolveProject(opts.project);
  const manifest = requireInitialized(project);
  const role = roleArg(opts.role, '--role');
  requireRoleDir(project, role);
  const file = resolveOut(opts.out, project, 'craft-pack export');
  let gz;
  withProjectLock(project, 'craft-pack export', () => {
    const craftFile = path.join(teamPaths(project).roles, role, 'CRAFT.md');
    if (!guardPlainFile(craftFile, `roles/${role}/CRAFT.md`)) fail(`角色 ${role} 还没有 CRAFT.md（.team/roles/${role}/CRAFT.md），没有手艺可打包；未写出任何包。`);
    const data = fs.readFileSync(craftFile);
    if (data.length > MAX_FILE_BYTES) fail(`roles/${role}/CRAFT.md 有 ${fmt(data.length)} 字节，超过单个文件上限 ${fmt(MAX_FILE_BYTES)}；未写出任何包。`);
    if (looksSecret(data)) fail(`roles/${role}/CRAFT.md 的内容像密钥，脚本不把它打进手艺包；请先自己核对。未写出任何包。`);
    if (!countCraft(data.toString('utf8'))) fail(`roles/${role}/CRAFT.md 里一条手艺都没有（每条手艺是一个顶格列表项，以「- 」开头）；未写出任何包。`);
    const source = { project_id: manifest.project_id, project_name: manifest.project_name, domain: manifest.domain, role };
    const title = rosterTitle(project, role);
    if (title) source.role_title = title;
    try {
      gz = buildPackage(KIND_CRAFT, source, [{ path: 'CRAFT.md', type: 'file', data }]);
    } catch (error) {
      if (error instanceof ArchiveError) fail(`打不成手艺包：${error.message}；未写出任何包。`);
      throw error;
    }
  });
  writePackage(file, gz);
  out([
    `已导出手艺包：${file}`,
    `- 来源：项目「${manifest.project_name}」（领域 ${manifest.domain}，project_id ${manifest.project_id}）的角色 ${role}；只带 roles/${role}/CRAFT.md，${fmt(gz.length)} 字节`,
    `导入到另一个项目的已有角色：crew craft-pack import --project <目录> --role <角色名> "${file}"`,
  ].join('\n'));
}

function cmdCraftImport(argv) {
  const { opts, positional } = parseArgs(argv, ['project', 'role']);
  if (positional.length !== 1) usage('craft-pack import 的写法：craft-pack import --project <目录> --role <角色名> <file.tar.gz>');
  const project = resolveProject(opts.project);
  const role = roleArg(opts.role, '--role');
  requireInitialized(project);
  requireRoleDir(project, role); // 只写已经存在的角色，不替人建角色
  const pkg = readPackage(positional[0], KIND_CRAFT);
  const craftFile = path.join(teamPaths(project).roles, role, 'CRAFT.md');
  guardPlainFile(craftFile, `roles/${role}/CRAFT.md`); // 锁外先看一眼形态，问题早报
  withProjectLock(project, 'craft-pack import', () => runTx((tx) => {
    // 拿到锁以后才统计文件在不在、里面有什么，并且按「文件在不在」分支，不看内容空不空：
    // 已经有一个 0 字节的 CRAFT.md 时也走替换（失败时还原成原来的空文件），不能走去新建——独占新建碰上已有文件会直接报系统错误。
    // 形态也在锁里再看一遍，看的是真正要动手的那一份
    const hadFile = guardPlainFile(craftFile, `roles/${role}/CRAFT.md`) !== null;
    const existing = hadFile ? fs.readFileSync(craftFile, 'utf8') : '';
    const incoming = splitCraftEntries(pkg.files.get('CRAFT.md').data.toString('utf8'));
    if (!incoming.length) fail('手艺包里的 CRAFT.md 一条手艺都没有（每条手艺是一个顶格列表项），没有东西可追加；未改动任何文件。');
    const present = new Set(splitCraftEntries(existing).map((entry) => entry.key));
    const fresh = incoming.filter((entry) => !present.has(entry.key));
    if (!fresh.length) return `手艺包里的 ${incoming.length} 条手艺，${role} 的 CRAFT.md 里都已经有了；没有改动。`;
    const count = existing ? countCraft(existing) : 0;
    if (count + fresh.length > CRAFT_HARD_LIMIT) {
      fail(`roles/${role}/CRAFT.md 现有 ${count} 条手艺，再追加 ${fresh.length} 条会超过硬上限 ${CRAFT_HARD_LIMIT} 条；脚本不替你删或合并，也没有改动任何文件。请先淘汰过时项或把同类手艺合并成一条再来。`);
    }
    const eol = existing.includes('\r\n') ? '\r\n' : '\n'; // 跟随目标文件自己的行尾
    const comment = `<!-- 下面 ${fresh.length} 条手艺由 crew craft-pack import 追加，来自项目「${pkg.source.project_name}」的角色 ${pkg.source.role}，${localDate()} -->`;
    let text = existing;
    if (text && !text.endsWith('\n')) text += eol;
    if (text) text += eol;
    text += `${comment}${eol}${fresh.map((entry) => entry.lines.join(eol)).join(eol)}${eol}`;
    if (hadFile) tx.replace(craftFile, text);
    else {
      writeNew(craftFile, text);
      tx.created.push(craftFile);
    }
    return [
      `已把手艺包追加到 roles/${role}/CRAFT.md：${existing ? '原有内容原样保留，在末尾追加' : hadFile ? '本地原来是一个空的 CRAFT.md，条目已经写进去' : '本地原来没有 CRAFT.md，已新建'} ${fresh.length} 条（手艺包里共 ${incoming.length} 条，${incoming.length - fresh.length} 条已经有了）`,
      `- 来源：项目「${pkg.source.project_name}」的角色 ${pkg.source.role}，project_id ${pkg.source.project_id}`,
      `- 现在 ${count + fresh.length} 条（硬上限 ${CRAFT_HARD_LIMIT} 条）`,
    ].join('\n');
  }));
}

export function run(command, rest) {
  if (command === 'export') return cmdExport(rest);
  if (command === 'import') return cmdImport(rest);
  const [sub, ...subRest] = rest;
  if (sub === 'export') return cmdCraftExport(subRest);
  if (sub === 'import') return cmdCraftImport(subRest);
  return usage(`craft-pack 后面只支持 export 或 import，收到的是「${sub ?? '（空）'}」。`);
}

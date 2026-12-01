#!/usr/bin/env node
// agent-crew 的本地管理脚本：零第三方依赖，只用 Node 24 自带模块。
// 子命令：init、role add/list/archive、brief、inbox file/status/archive、check，
// 以及 export、import、craft-pack export/import（便携包，实现在 crew-portable.mjs 和 crew-tar.mjs）。
// 和 memloom 的联动这里只做兼容口：init --with-memloom 维护 .team/.gitignore 的一行规则，brief / check 认得可选的 .team/CRAFT.md；
// 脚本不读写 .mind.db，不安装、不调用 memloom，也不假装检查它装没装。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// ---------------------------------------------------------------- 常量

const SCHEMA_VERSION = 1;
const BRIEF_LIMIT = 2000; // 速览卡上限（字符数）
const STATE_LIMIT = 6000; // 角色状态文件上限（字符数）
const CRAFT_HARD_LIMIT = 40; // 手艺条数硬上限
const CRAFT_SOFT_LIMIT = 30; // 软上限，只提示不报错
const RED_LINE_LIMIT = 15; // 速览里最多放多少条自动挑出的红线
const STATE_PICK = 5; // 每个角色最多从 STATE.md 顶部取几条进速览

// memloom 的本地记忆库放在 .team/ 根下（.mind.db 和它的 -wal / -shm 文件）；--with-memloom 只在 .team/.gitignore 里维护这一行根相对规则
const GITIGNORE_RULE = '/.mind.db*';
const GITIGNORE_COMMENT =
  '# memloom 的本地记忆库（.mind.db 和它的 -wal / -shm 文件）留在本机，不进 Git。下面这一行由 `crew init --with-memloom` 维护，别的内容随手写。';

const NAME_MAX = 100;
const TITLE_MAX = 60;
const SCOPE_MAX = 500;
const SLUG_MAX = 32;

const ROSTER_START = '<!-- crew:roster:start -->';
const ROSTER_END = '<!-- crew:roster:end -->';
const MANUAL_START = '<!-- crew:manual:start -->';
const MANUAL_END = '<!-- crew:manual:end -->';

const AGENTS_HEADING = '## 项目团队速览';
const AGENTS_LINE = '开始本项目工作前，请先阅读 `.team/BRIEF.md` 了解当前重点与避坑事项。';

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// 本协议自己要用的目录名，加上 Windows 的保留设备名，都不能当角色名
const RESERVED_SLUGS = new Set([
  'roles', 'inbox', 'archive', 'team', 'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

const FACT_LINE_RE = /^(?:[-*+]\s+|#{1,6}\s+)?FACT-(\d+)\b/;
const DATE_RE = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/g;
const LIST_LINE_RE = /^(?:[-*+]|\d+[.)])\s+(.*)$/;
const RED_LINE_MARK = '【红线】';
// 标星手艺：顶格列表项，列表符号后面紧跟「★」；可选的 .team/CRAFT.md 和各角色的 CRAFT.md 同一条规则
const STAR_CRAFT_RE = /^[-*+]\s+★\s*(.*)$/;
const PROJECT_CRAFT_LABEL = '【项目手艺】';

const USAGE = `用法：node scripts/crew.mjs <子命令> [参数]

  init --project <目录> --name <项目名> [--domain <领域>] [--link-agents-md] [--with-memloom]
      在已有的项目目录里建队，只生成 .team/manifest.json、TEAM.md、BRIEF.md。
      重复执行不覆写已有内容、不改 project_id；传入的项目名或领域和已建的不一致会报冲突，什么都不改。
      --link-agents-md：在项目根 AGENTS.md 末尾追加两行速览引导，只追加一次，不动原有内容。
      --with-memloom：只在 .team/.gitignore 里幂等维护一行 /.mind.db*（已有就不动，没有才在末尾追加），建队时或之后补开都行。
      脚本不安装、不调用 memloom，也不读写 .mind.db；不带这个开关时连 .gitignore 和 .mind.db 都不碰。

  role add --project <目录> <角色名> --title <岗位名称> --scope <职责范围>
      新增角色：只建 .team/roles/<角色名>/ROLE.md、STATE.md，并登记进 TEAM.md 名册。
      角色已存在时不覆盖旧文件，也不重复登记。

  role list --project <目录>
      列出 TEAM.md 名册里的角色。

  role archive --project <目录> <角色名>
      归档不再需要的角色：整个角色目录移到 .team/archive/roles/YYYY-MM/<角色名>/（原样保留），并从 TEAM.md 名册去掉。
      还有「待处理/处理中」交接单的角色会拒绝归档；同一个月重复归档同名角色会加 -2、-3 序号，绝不覆盖旧档。

  brief --project <目录> [--write]
      汇总项目速览。默认只打印不写文件；加 --write 才刷新 .team/BRIEF.md，并原样保留人工维护的核心红线区。
      红线依次来自 FACTS.md 里带「【红线】」的事实、可选的 .team/CRAFT.md、各角色 CRAFT.md 里标「★」的手艺，共用 15 条。

  inbox file --project <目录> --to <收件角色> --from <提单角色> --slug <标识> --title <标题> --body <交接正文>
      给项目里的另一个角色提交接单：在收件角色的 .team/roles/<角色名>/inbox/ 下取号建单，首次提单才建交接区。
      编号只增不减，归档后也不复用。标题写成一行的中文短句；正文可以多行，原样保存，不会被执行或当成命令。

  inbox status --project <目录> --role <收件角色> <编号> --state <pending|in-progress|resolved|returned> [--note <说明>]
      推进交接单：待处理 → 处理中 → 已解决/已退回，只能往前走；改成已解决或已退回时必须用 --note 写清结果。

  inbox archive --project <目录> --role <收件角色> <编号>
      把已解决/已退回的交接单整夹移进 inbox/archive/YYYY-MM/（ISSUE.md 和附件原样保留），并从 ACTIVE.md 去掉这一行。

  check --project <目录>
      离线自检：manifest、名册与 roles/ 目录是否一致、BRIEF/STATE 体积、CRAFT 条数（含可选的 .team/CRAFT.md）、FACTS 编号与日期，
      以及已经启用的交接区（断链、状态不一致、编号重复）。全部通过返回 0，有问题返回 1 并逐条列出。

  export --project <目录> --out <包.tar.gz>
      把整个 .team/ 打成一个 gzip 压缩的 tar 包（带清单和每个文件的 sha256），排除缓存、锁、临时文件和疑似凭据。
      --out 必须显式给出、放在 .team/ 之外；已有同名文件时拒绝，不覆盖。

  import --project <目录> <包.tar.gz> [--mode merge|replace]
      把项目包导入一个已有的项目目录。目录里没有 .team/ 就原样还原（project_id 不变）；已有 .team/ 只接受同一个 project_id。
      默认 merge：只新增本地没有的文件和完整角色，本地已有的文件一律不覆盖，合不来的按整块跳过并列出来。
      replace：用包里列出的内容替换本地同名文件，不删包里没有的本地文件；会让名册或交接区对不上时整个拒绝。

  craft-pack export --project <目录> --role <角色名> --out <包.tar.gz>
      只把某个角色的 CRAFT.md 打成手艺包，带到下一个同类项目复用。

  craft-pack import --project <目录> --role <角色名> <包.tar.gz>
      把手艺包里的条目追加到这个角色（必须已存在）的 CRAFT.md 末尾：原有内容原样保留，已有的条目不重复追加，超过 40 条拒绝。`;
// ---------------------------------------------------------------- 基础工具

class CrewError extends Error {}
class UsageError extends Error {}

function fail(message) {
  throw new CrewError(message);
}

function usage(message) {
  throw new UsageError(message);
}

function out(text) {
  process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
}

function note(text) {
  process.stderr.write(text.endsWith('\n') ? text : `${text}\n`);
}


// 千位加逗号，只为了报错和提示好读
function fmt(number) {
  return String(number).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
// 字数按 Unicode 码点计，标点、空格、换行都算
function countChars(text) {
  return [...text].length;
}

function toLines(text) {
  return text.split('\n').map((line) => line.replace(/\r$/, ''));
}

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

// 不跟随符号链接的 stat；不存在返回 null
function lstat(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function guardNoSymlink(target, what) {
  const stats = lstat(target);
  if (stats && stats.isSymbolicLink()) {
    fail(`${what}（${target}）是符号链接。为了不把文件写出项目目录，脚本拒绝在符号链接上读写，请先把它换成真实的文件或目录。`);
  }
  return stats;
}

// roles 目录：不存在可以（刚建队还没有角色）；存在就必须是真实目录，符号链接和别的形态一律拒绝，
// 免得顺着链接读到项目外的 STATE/CRAFT
function guardRolesDir(roles) {
  const stats = guardNoSymlink(roles, '.team/roles 目录');
  if (stats && !stats.isDirectory()) fail(`.team/roles 已存在但不是目录（${roles}），脚本不会把它当成角色目录来读写；未改动任何文件。`);
  return stats;
}

// 角色文件：不存在就是还没建；存在就必须是普通文件，目录等别的形态不当成「已建好」，也不覆盖
function guardRoleFile(file, what) {
  const stats = guardNoSymlink(file, what);
  if (stats && !stats.isFile()) fail(`${what}（${file}）不是普通文件，脚本不会把它当成已建好的角色文件，也不会覆盖它；未改动任何文件。`);
  return stats;
}

function assertNoPositional(positional, command) {
  if (positional.length) {
    usage(`${command} 不接受多余的位置参数：${positional.join(' ')}`);
  }
}

function parseArgs(argv, allowedKeys) {
  const opts = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      let key = arg.slice(2);
      let value;
      const eq = key.indexOf('=');
      if (eq >= 0) {
        value = key.slice(eq + 1);
        key = key.slice(0, eq);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        value = argv[i + 1];
        i += 1;
      } else {
        value = true;
      }
      if (!allowedKeys.includes(key)) usage(`不认识的参数 --${key}`);
      opts[key] = value;
      continue;
    }
    positional.push(arg);
  }
  return { opts, positional };
}

function resolveProject(dir) {
  if (typeof dir !== 'string') usage('缺少 --project <目录>');
  const abs = path.resolve(dir);
  let stats;
  try {
    stats = fs.statSync(abs);
  } catch {
    fail(`项目目录不存在：${abs}（脚本只在已有目录里建队，不会替你新建项目）`);
  }
  if (!stats.isDirectory()) fail(`--project 指向的不是目录：${abs}`);
  return abs;
}

// 单行文本：换行和控制字符会打散 Markdown 标题、表格和列表，所以直接拒绝
function singleLine(value, label, { required = true, max = 200 } = {}) {
  if (value === undefined || value === true) {
    if (required) usage(`缺少 ${label} <值>`);
    return undefined;
  }
  if (/[\r\n]/.test(value)) fail(`${label} 不能包含换行，请写成一行（换行会把 Markdown 的标题和表格打散）。`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) fail(`${label} 不能包含控制字符。`);
  const trimmed = value.trim();
  if (!trimmed) fail(`${label} 不能为空。`);
  const length = countChars(trimmed);
  if (length > max) fail(`${label} 太长了（${length} 个字符，上限 ${max}），请精简成一句话。`);
  return trimmed;
}

function validToken(value, label) {
  const token = singleLine(value, label, { max: SLUG_MAX });
  if (!SLUG_RE.test(token)) {
    fail(`${label}「${token}」不能用。只能用小写英文字母、数字和短横线，字母或数字开头结尾，例如 software、short-video、research、custom。`);
  }
  return token;
}

function validateSlug(slug) {
  if (!slug) usage('role add 需要一个角色名，例如：role add --project . backend --title 后端 --scope "负责接口"');
  if (slug.length > SLUG_MAX || !SLUG_RE.test(slug)) {
    fail(`角色名「${slug}」不能用。角色名会变成目录名，只能用小写英文字母、数字和短横线，字母或数字开头结尾，最长 ${SLUG_MAX} 个字符，例如 backend、scriptwriter、qa。`);
  }
  if (RESERVED_SLUGS.has(slug)) fail(`「${slug}」是保留名字，不能当角色名，请换一个。`);
}

function findDuplicates(values) {
  const seen = new Set();
  const dup = new Set();
  for (const value of values) {
    if (seen.has(value)) dup.add(value);
    seen.add(value);
  }
  return [...dup];
}

// ---------------------------------------------------------------- 文件写入

// 新建文件：已存在就直接报错，绝不覆盖
function writeNew(file, content) {
  fs.writeFileSync(file, content, { flag: 'wx' });
}

// 替换文件：先写到同目录的临时文件再改名，避免写一半留下残缺文件
function writeAtomic(target, content) {
  const dir = path.dirname(target);
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid.toString(36)}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx' });
    const current = lstat(target);
    if (current) fs.chmodSync(tmp, current.mode & 0o777);
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // 临时文件本来就没建出来
    }
    throw error;
  }
}

function rollback(created) {
  for (const target of [...created].reverse()) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch {
      // 回滚尽力而为，原始错误更重要
    }
  }
}

// ---------------------------------------------------------------- 路径与清单

function teamPaths(project) {
  const team = path.join(project, '.team');
  return {
    team,
    manifest: path.join(team, 'manifest.json'),
    teamMd: path.join(team, 'TEAM.md'),
    brief: path.join(team, 'BRIEF.md'),
    facts: path.join(team, 'FACTS.md'),
    roles: path.join(team, 'roles'),
    craft: path.join(team, 'CRAFT.md'),
    gitignore: path.join(team, '.gitignore'),
  };
}

function readManifestFile(manifestPath) {
  guardNoSymlink(manifestPath, '.team/manifest.json');
  const stats = lstat(manifestPath);
  if (!stats) return null;
  if (!stats.isFile()) fail('.team/manifest.json 不是普通文件，脚本无法读取。');
  let data;
  try {
    data = JSON.parse(readText(manifestPath));
  } catch (error) {
    fail(`.team/manifest.json 不是合法的 JSON：${error.message}`);
  }
  return data;
}

function manifestProblems(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return ['内容不是一个 JSON 对象'];
  const problems = [];
  if (data.schema_version !== SCHEMA_VERSION) problems.push(`schema_version 应为 ${SCHEMA_VERSION}`);
  if (typeof data.project_id !== 'string' || !data.project_id) problems.push('缺少 project_id');
  if (typeof data.project_name !== 'string' || !data.project_name) problems.push('缺少 project_name');
  if (typeof data.domain !== 'string' || !SLUG_RE.test(data.domain)) problems.push('domain 应是小写短横线形式的词');
  if (typeof data.created_at !== 'string' || Number.isNaN(Date.parse(data.created_at))) problems.push('created_at 应是 ISO 时间');
  return problems;
}

function requireInitialized(project) {
  const { manifest, team } = teamPaths(project);
  const teamStats = guardNoSymlink(team, '.team 目录');
  if (teamStats && !teamStats.isDirectory()) fail(`.team 已存在但不是目录（${team}），脚本不会读它下面的文件。`);
  const data = readManifestFile(manifest);
  if (data === null) fail(`${team} 里没有 manifest.json，这个目录还没有建队（先运行 crew init）。`);
  const problems = manifestProblems(data);
  if (problems.length) fail(`.team/manifest.json 内容不完整（${problems.join('；')}），请先手工修好。`);
  return data;
}

// ---------------------------------------------------------------- 名册

// 把表格行按「没被反斜杠转义的竖线」切开，再把 \| 和 \\ 还原
function splitTableRow(line) {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1);
  const cells = [];
  let current = '';
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\\' && i + 1 < text.length) {
      current += text[i + 1];
      i += 1;
    } else if (char === '|') {
      cells.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  cells.push(current);
  return cells;
}

function mdCell(text) {
  return text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

function findRegion(text, startMarker, endMarker) {
  const lines = text.split('\n'); // 原样切行，行尾的 \r 留着，给需要逐字节保留的地方用
  const start = lines.findIndex((line) => line.trim() === startMarker);
  const end = lines.findIndex((line) => line.trim() === endMarker);
  if (start < 0 || end < 0 || end <= start) return null;
  return { lines, start, end };
}

function parseRoster(text) {
  const region = findRegion(text, ROSTER_START, ROSTER_END);
  if (!region) return null;
  const rows = [];
  for (let i = region.start + 1; i < region.end; i += 1) {
    const line = region.lines[i].trim();
    if (!line.startsWith('|')) continue;
    const cells = splitTableRow(line).map((cell) => cell.trim());
    if (cells.length < 3) continue;
    const slug = cells[0].replace(/^`|`$/g, '');
    if (!SLUG_RE.test(slug)) continue; // 表头和分隔线在这里被跳过
    rows.push({ slug, title: cells[1], scope: cells[2] });
  }
  return rows;
}

function renderRoster(rows) {
  if (!rows.length) {
    return `${ROSTER_START}\n（暂无角色，用 \`crew role add\` 添加后会自动列在这里。）\n${ROSTER_END}`;
  }
  const body = rows.map((row) => `| \`${row.slug}\` | ${mdCell(row.title)} | ${mdCell(row.scope)} |`).join('\n');
  return `${ROSTER_START}\n| 角色名（目录名） | 岗位名称 | 职责范围 |\n| --- | --- | --- |\n${body}\n${ROSTER_END}`;
}

// 只换掉一对标记之间的内容：两行标记和标记之外的内容按原字节保留（含 CRLF 行尾），
// 新生成的区域跟随开始标记那一行的行尾
function replaceRegion(text, startMarker, endMarker, regionText) {
  const region = findRegion(text, startMarker, endMarker);
  if (!region) return null;
  const crlf = region.lines[region.start].endsWith('\r');
  const rendered = findRegion(regionText, startMarker, endMarker);
  if (!rendered) return null;
  const replacement = rendered.lines.slice(rendered.start + 1, rendered.end)
    .map((line) => (crlf ? `${line}\r` : line));
  return [...region.lines.slice(0, region.start + 1), ...replacement, ...region.lines.slice(region.end)].join('\n');
}

function readRoster(project) {
  const { teamMd } = teamPaths(project);
  const stats = guardNoSymlink(teamMd, '.team/TEAM.md');
  if (!stats) fail('找不到 .team/TEAM.md，请先运行 crew init。');
  const text = readText(teamMd);
  const rows = parseRoster(text);
  if (!rows) {
    fail(`.team/TEAM.md 里找不到成对的名册标记（${ROSTER_START} 和 ${ROSTER_END}）。脚本不知道该把名册写在哪，未改动任何文件；请把这两行标记补回 TEAM.md 再试。`);
  }
  return { text, rows };
}

// TEAM.md 标题下的「项目目标：…」一行；还是占位文案（整句括号）或者没写，就当没有目标
function parseGoal(teamText) {
  for (const line of toLines(teamText)) {
    const match = /^项目目标：\s*(.*)$/.exec(line);
    if (!match) continue;
    const goal = match[1].trim();
    return goal && !/^（[^（）]*）$/.test(goal) ? goal : '';
  }
  return '';
}

// ---------------------------------------------------------------- 内嵌模板

function renderTeam(projectName) {
  return [
    `# ${projectName}：团队名册`,
    '',
    '项目目标：（用一句话写这个项目要做成什么；写在这一行，`crew brief` 会把它放进速览的抬头。）',
    '',
    '> 这份名册跟着项目走。脚本只维护下面「当前名册」里一对注释标记之间的表格；标记之外的内容随手写，脚本刷新名册时原样保留。',
    '',
    '## 分工规则',
    '',
    '- 总台负责理解目标、拆活派活和汇总结果；每个角色只在自己的职责和写入范围内动手。',
    '- 同一组文件同一时刻只允许一个角色写。需要别的角色配合时，请对方给出接口约定或建议，不要并行改花同一份文件。',
    '- 角色开工前先读自己的 `roles/<角色名>/ROLE.md` 和 `STATE.md`，再看 `BRIEF.md`。',
    '',
    '## 当前名册',
    '',
    renderRoster([]),
    '',
    '## 写入边界补充',
    '',
    '（跨角色的写入边界、共享约定写在这里。）',
    '',
  ].join('\n');
}

function renderRole({ title, slug, scope, projectName, domain }) {
  return [
    `# ${title}（${slug}）：岗位说明`,
    '',
    `- 职责范围：${scope}`,
    `- 所属项目：${projectName}（领域：${domain}）`,
    '',
    '## 写入边界',
    '',
    '（这个角色可以改哪些文件、不能碰哪些文件，写在这里。没写清楚之前只读本项目的文件，不要动别人的地盘。）',
    '',
    '## 写作纪律',
    '',
    '- 说大白话，写完整句子，不压成电报黑话。',
    '- 给出「已完成」之类的结论时，附上能核对的证据（命令与输出、文件路径）。',
    '- `STATE.md` 只留还在推进的事，做完的移到 `LOG.md`（没有就新建）后再从这里删掉。',
    '',
  ].join('\n');
}

function renderState({ title, slug }) {
  return [
    `# ${title}（${slug}）：当前状态`,
    '',
    '> 只写还在推进、卡住或等待拍板的事。本文件上限 6,000 字。',
    '> `crew brief` 会取下面第一个二级标题里最前面的 5 条放进项目速览，所以最重要的事写在最上面。',
    '',
    '## 在办事项',
    '',
    '（一行一条，前面加「- 」，最重要的事放最上面。写清「做什么、现在到哪一步、下一步等谁」。）',
    '',
    '## 等待拍板',
    '',
    '（没有就留空。）',
    '',
    '## 卡点',
    '',
    '（没有就留空。）',
    '',
  ].join('\n');
}

const DEFAULT_MANUAL = '## 核心红线（人工维护）\n\n（在这里用大白话写这个项目绝对不能踩的坑，一条一行。脚本刷新速览时原样保留这一块，其它部分会重写。）\n';

const BRIEF_TODO_PLACEHOLDER =
  '\n## 在办事项\n\n（暂无。各角色在 `roles/<角色名>/STATE.md` 第一个二级标题里写的事项，会自动摘最前面的几条到这里。）\n';
const BRIEF_RED_PLACEHOLDER =
  '\n## 避坑红线（自动汇总）\n\n（暂无。`FACTS.md` 里带「【红线】」标记的事实、各角色 `CRAFT.md` 里以「★」开头的手艺，会自动挑到这里，最多 15 条。）\n';

// ---------------------------------------------------------------- init

function cmdInit(argv) {
  const { opts, positional } = parseArgs(argv, ['project', 'name', 'domain', 'link-agents-md', 'with-memloom']);
  assertNoPositional(positional, 'init');
  const project = resolveProject(opts.project);
  const name = singleLine(opts.name, '--name', { max: NAME_MAX });
  const domain = opts.domain === undefined ? 'custom' : validToken(opts.domain, '--domain');
  const link = opts['link-agents-md'] === true;
  if (opts['with-memloom'] !== undefined && opts['with-memloom'] !== true) usage('--with-memloom 是开关，后面不跟值（不想启用就不写它）。');
  const withMemloom = opts['with-memloom'] === true;

  const { team, manifest, teamMd, brief, gitignore } = teamPaths(project);
  if (link) {
    const agentsStats = guardNoSymlink(path.join(project, 'AGENTS.md'), '项目根 AGENTS.md');
    if (agentsStats && !agentsStats.isFile()) {
      fail('项目根 AGENTS.md 不是普通文件（是目录或其它特殊文件），没法在末尾追加两行速览引导；未改动任何文件。');
    }
  }
  const teamStats = guardNoSymlink(team, '.team 目录');
  if (teamStats && !teamStats.isDirectory()) fail(`.team 已存在但不是目录（${team}），脚本不会在里面建队；未改动任何文件。`);
  // 带了 --with-memloom 才去看 .team/.gitignore；链接和错误形态在任何写入之前先拒绝（放在「.team 必须是目录」之后，免得抛出裸系统错误）
  if (withMemloom) guardPlainFile(gitignore, '.team/.gitignore');
  const existing = readManifestFile(manifest);
  if (existing !== null) {
    const problems = manifestProblems(existing);
    if (problems.length) {
      fail(`.team/manifest.json 内容不完整（${problems.join('；')}），脚本不敢在它上面继续，未改动任何文件。`);
    }
    const existingDomain = existing.domain ?? 'custom';
    if (existing.project_name !== name || existingDomain !== domain) {
      fail(
        `这个目录已经建过队：项目名「${existing.project_name}」、领域「${existingDomain}」，和这次传入的「${name}」/「${domain}」不一致。` +
          '脚本不会重置已有项目，也没有改动任何文件。确实要改名或改领域，请手动编辑 .team/manifest.json（project_id 不要动）。',
      );
    }
    // 先拒绝后写：名字、领域都对得上才动 .gitignore；写成功之后才打印
    const action = withMemloom ? ensureGitignore(gitignore) : null;
    out(
      action && action !== 'present'
        ? `「${name}」已经建过队（project_id：${existing.project_id}）。`
        : `「${name}」已经建过队（project_id：${existing.project_id}），这次没有改动任何文件。`,
    );
    if (action === 'present') out(`- .team/.gitignore 里已经有 ${GITIGNORE_RULE} 这一行，未改动`);
    else if (action === 'created') out(`- .team/.gitignore：新建，写入 ${GITIGNORE_RULE} 这一行`);
    else if (action === 'appended') out(`- .team/.gitignore：原有内容未动，只在末尾补上 ${GITIGNORE_RULE} 这一行`);
  } else {
    if (teamStats) {
      const entries = fs.readdirSync(team);
      if (entries.length) {
        fail(`.team/ 已存在但没有 manifest.json（里面有：${entries.join('、')}），脚本无法判断它是不是已建队的项目，未改动任何文件。`);
      }
    }
    const manifestData = {
      schema_version: SCHEMA_VERSION,
      project_id: crypto.randomUUID(),
      project_name: name,
      domain,
      created_at: new Date().toISOString(),
    };
    const created = [];
    try {
      if (!teamStats) {
        fs.mkdirSync(team);
        created.push(team);
      }
      writeNew(manifest, `${JSON.stringify(manifestData, null, 2)}\n`);
      created.push(manifest);
      writeNew(teamMd, renderTeam(name));
      created.push(teamMd);
      writeNew(
        brief,
        renderBrief({ name, domain, roster: [], manual: DEFAULT_MANUAL, groups: [], redLines: [] }),
      );
      created.push(brief);
      if (withMemloom) {
        writeNew(gitignore, `${GITIGNORE_COMMENT}\n${GITIGNORE_RULE}\n`);
        created.push(gitignore);
      }
    } catch (error) {
      rollback(created);
      throw error;
    }
    out(`已在 ${project} 建队：`);
    out(`- .team/manifest.json（project_id：${manifestData.project_id}）`);
    out('- .team/TEAM.md');
    out('- .team/BRIEF.md');
    if (withMemloom) out(`- .team/.gitignore（${GITIGNORE_RULE}：memloom 的本地记忆库不进 Git）`);
  }
  if (withMemloom) {
    note('说明：--with-memloom 只维护 .team/.gitignore 里的这一行规则；脚本不安装、不调用 memloom，也不读写 .mind.db。');
  }
  if (link) linkAgentsMd(project);
}

// 有没有那一行规则：只认整行正好是 /.mind.db*（行尾空白不算）。别的写法（比如不带斜杠的 .mind.db*）是你自己的规则，脚本不替你判断
function hasGitignoreRule(text) {
  return toLines(text).some((line) => line.trimEnd() === GITIGNORE_RULE);
}

// 幂等维护 .team/.gitignore：已有那一行就什么都不动；没有就补上一段说明和这一行（行尾跟随原文件），原有内容一个字节不动
function ensureGitignore(gitignore) {
  if (!lstat(gitignore)) {
    writeNew(gitignore, `${GITIGNORE_COMMENT}\n${GITIGNORE_RULE}\n`);
    return 'created';
  }
  const text = readText(gitignore);
  if (hasGitignoreRule(text)) return 'present';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const prefix = text && !text.endsWith('\n') ? eol : '';
  fs.appendFileSync(gitignore, `${prefix}${`${GITIGNORE_COMMENT}\n${GITIGNORE_RULE}\n`.replaceAll('\n', eol)}`);
  return 'appended';
}

function linkAgentsMd(project) {
  const file = path.join(project, 'AGENTS.md');
  const stats = guardNoSymlink(file, '项目根 AGENTS.md');
  let content = '';
  if (stats) {
    if (!stats.isFile()) fail('项目根 AGENTS.md 不是普通文件，无法追加。');
    content = readText(file);
    if (content.includes(AGENTS_HEADING) || content.includes(AGENTS_LINE)) {
      out('项目根 AGENTS.md 已有速览引导，未重复追加。');
      return;
    }
  }
  let prefix = '';
  if (content) {
    if (!content.endsWith('\n')) prefix += '\n';
    if (!content.endsWith('\n\n')) prefix += '\n';
  }
  fs.appendFileSync(file, `${prefix}${AGENTS_HEADING}\n${AGENTS_LINE}\n`);
  out(stats ? '已在项目根 AGENTS.md 末尾追加两行速览引导（原有内容未动）。' : '已新建项目根 AGENTS.md，写入两行速览引导。');
}

// ---------------------------------------------------------------- role

function cmdRoleAdd(argv) {
  const { opts, positional } = parseArgs(argv, ['project', 'title', 'scope']);
  if (positional.length !== 1) usage('role add 的写法：role add --project <目录> <角色名> --title <岗位名称> --scope <职责范围>');
  const slug = positional[0];
  validateSlug(slug);
  const project = resolveProject(opts.project);
  const title = singleLine(opts.title, '--title', { max: TITLE_MAX });
  const scope = singleLine(opts.scope, '--scope', { max: SCOPE_MAX });
  const manifest = requireInitialized(project);
  const domain = manifest.domain ?? 'custom';

  const { roles, teamMd } = teamPaths(project);
  const rolesStats = guardRolesDir(roles);
  const roleDir = path.join(roles, slug);
  const dirStats = guardNoSymlink(roleDir, `角色目录 .team/roles/${slug}`);
  if (dirStats && !dirStats.isDirectory()) fail(`.team/roles/${slug} 已存在但不是目录。`);
  const roleMd = path.join(roleDir, 'ROLE.md');
  const stateMd = path.join(roleDir, 'STATE.md');
  const hasRole = guardRoleFile(roleMd, `roles/${slug}/ROLE.md`);
  const hasState = guardRoleFile(stateMd, `roles/${slug}/STATE.md`);

  // 先把名册的情况看清楚，任何一步不对都在建文件之前停下
  const { text: teamText, rows } = readRoster(project);
  const existingRow = rows.find((row) => row.slug === slug) ?? null;

  const created = [];
  try {
    if (!rolesStats) {
      fs.mkdirSync(roles);
      created.push(roles);
    }
    if (!dirStats) {
      fs.mkdirSync(roleDir);
      created.push(roleDir);
    }
    if (!hasRole) {
      writeNew(roleMd, renderRole({ title, slug, scope, projectName: manifest.project_name, domain }));
      created.push(roleMd);
    }
    if (!hasState) {
      writeNew(stateMd, renderState({ title, slug }));
      created.push(stateMd);
    }
    let nextRows;
    if (!existingRow) {
      nextRows = [...rows, { slug, title, scope }];
    } else if (dirStats && hasRole) {
      nextRows = null; // 角色本来就在，名册那一行也不动
    } else {
      nextRows = rows.map((row) => (row.slug === slug ? { slug, title, scope } : row));
    }
    if (nextRows) writeAtomic(teamMd, replaceRegion(teamText, ROSTER_START, ROSTER_END, renderRoster(nextRows)));
  } catch (error) {
    rollback(created);
    throw error;
  }

  const lines = [];
  if (!existingRow) lines.push(`已新增角色 ${slug}（${title}）：`);
  else lines.push(`角色 ${slug}（${title}）：`);
  lines.push(`- .team/roles/${slug}/ROLE.md${hasRole ? '（已存在，未改动）' : ''}`);
  lines.push(`- .team/roles/${slug}/STATE.md${hasState ? '（已存在，保留原来的状态）' : ''}`);
  if (!existingRow) lines.push(`- 已登记到 .team/TEAM.md 名册${dirStats ? '（目录原先就在，这次补上了登记）' : ''}`);
  else if (dirStats && hasRole) {
    lines.push('- 名册里本来就有它，没有重复登记');
    if (existingRow.title !== title || existingRow.scope !== scope) {
      lines.push(`- 名册登记的是「${existingRow.title}：${existingRow.scope}」，和这次传入的不同；以已有文件为准，未改动`);
    }
  } else lines.push('- 名册里原来那一行已按这次传入的岗位名称和职责更新');
  out(lines.join('\n'));
}

function cmdRoleList(argv) {
  const { opts, positional } = parseArgs(argv, ['project']);
  assertNoPositional(positional, 'role list');
  const project = resolveProject(opts.project);
  const manifest = requireInitialized(project);
  const { roles } = teamPaths(project);
  const rolesStats = guardRolesDir(roles); // 名册为空也先守住 roles，不从链接外读任何东西
  const { rows } = readRoster(project);
  if (!rows.length) {
    out(`「${manifest.project_name}」还没有角色，用 crew role add 添加。`);
    return;
  }
  out(`「${manifest.project_name}」共有 ${rows.length} 个角色：`);
  for (const row of rows) out(`- ${row.slug}  ${row.title}：${row.scope}`);
  if (rolesStats) {
    const unlisted = fs.readdirSync(roles).filter((name) => !rows.some((row) => row.slug === name));
    if (unlisted.length) note(`注意：roles/ 目录里还有没登记进名册的 ${unlisted.join('、')}，运行 crew check 查看详情。`);
  }
}

// ---------------------------------------------------------------- brief

// 取 STATE.md 第一个二级标题下的第一个列表，按顺序最多取 max 条
function parseStateItems(text, max) {
  const lines = toLines(text);
  const start = lines.findIndex((line) => /^##\s/.test(line));
  if (start < 0) return [];
  const items = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^#{1,6}\s/.test(line)) break;
    const match = LIST_LINE_RE.exec(line);
    if (match) {
      const item = match[1].trim();
      if (item) items.push(item);
      if (items.length >= max) break;
    } else if (items.length && line.trim() && !/^\s/.test(line)) {
      break;
    }
  }
  return items;
}

function collectStateGroups(rolesDir, roster) {
  const groups = [];
  for (const row of roster) {
    const dir = path.join(rolesDir, row.slug);
    const dirStats = guardNoSymlink(dir, `角色目录 .team/roles/${row.slug}`);
    if (!dirStats || !dirStats.isDirectory()) {
      note(`注意：名册里的 ${row.slug} 没有 roles/${row.slug}/ 目录，速览里跳过了它。`);
      continue;
    }
    const statePath = path.join(dir, 'STATE.md');
    const stateStats = guardNoSymlink(statePath, `roles/${row.slug}/STATE.md`);
    if (!stateStats || !stateStats.isFile()) {
      note(`注意：roles/${row.slug}/STATE.md 不存在，速览里跳过了它。`);
      continue;
    }
    const text = readText(statePath);
    if (countChars(text) > STATE_LIMIT) note(`注意：roles/${row.slug}/STATE.md 超过 ${fmt(STATE_LIMIT)} 字，crew check 会报错。`);
    // 多取 1 条当哨兵：渲染时最多放 STATE_PICK 条，但要知道「其实还有没放下的」
    const items = parseStateItems(text, STATE_PICK + 1);
    if (items.length) groups.push({ slug: row.slug, title: row.title, items });
  }
  return groups;
}
// 标星手艺：一条一行，只取列表项本身，缩进的续行不取
function starCraftLines(text) {
  const lines = [];
  for (const raw of toLines(text)) {
    const match = STAR_CRAFT_RE.exec(raw);
    if (match && match[1].trim()) lines.push(match[1].trim());
  }
  return lines;
}

// 红线来源：FACTS.md 里带「【红线】」的事实在前，可选的 .team/CRAFT.md（项目级手艺）居中，各角色 CRAFT.md 里标「★」的手艺在后；
// 三处共用 RED_LINE_LIMIT 条
function collectRedLines(factsPath, projectCraftPath, rolesDir, roster) {
  const lines = [];
  const factsStats = guardNoSymlink(factsPath, '.team/FACTS.md');
  if (factsStats) {
    if (!factsStats.isFile()) fail('.team/FACTS.md 不是普通文件。');
    for (const raw of toLines(readText(factsPath))) {
      const match = FACT_LINE_RE.exec(raw);
      if (!match || !raw.includes(RED_LINE_MARK)) continue;
      const rest = raw.replace(FACT_LINE_RE, '').replace(RED_LINE_MARK, '').trim();
      lines.push(`【FACT-${Number(match[1])}】${rest}`);
    }
  }
  // 项目级手艺：只有标星的条目进速览；文件是链接或别的形态时在读之前就拒绝
  const projectCraftStats = guardNoSymlink(projectCraftPath, '.team/CRAFT.md');
  if (projectCraftStats) {
    if (!projectCraftStats.isFile()) fail('.team/CRAFT.md 不是普通文件。');
    for (const line of starCraftLines(readText(projectCraftPath))) lines.push(`${PROJECT_CRAFT_LABEL}${line}`);
  }
  for (const row of roster) {
    const craftPath = path.join(rolesDir, row.slug, 'CRAFT.md');
    const dirStats = guardNoSymlink(path.join(rolesDir, row.slug), `角色目录 .team/roles/${row.slug}`);
    if (!dirStats || !dirStats.isDirectory()) continue;
    const craftStats = guardNoSymlink(craftPath, `roles/${row.slug}/CRAFT.md`);
    if (!craftStats || !craftStats.isFile()) continue;
    for (const line of starCraftLines(readText(craftPath))) lines.push(`【${row.title}的手艺】${line}`);
  }
  return lines.slice(0, RED_LINE_LIMIT);
}

function readManualRegion(briefPath) {
  const stats = guardNoSymlink(briefPath, '.team/BRIEF.md');
  if (!stats) return DEFAULT_MANUAL;
  const region = findRegion(readText(briefPath), MANUAL_START, MANUAL_END);
  if (!region) {
    fail(
      `.team/BRIEF.md 里找不到成对的人工区标记（${MANUAL_START} 和 ${MANUAL_END}）。脚本分不清哪些是你手写的核心红线，未改动文件；请把这两行标记补回 BRIEF.md 再刷新。`,
    );
  }
  // 人工区正文按原字节取出（含 CRLF 行尾），刷新时原样嵌回
  const inner = region.lines.slice(region.start + 1, region.end);
  return inner.length ? `${inner.join('\n')}\n` : '';
}

// 在办事项正文：每个角色一节，条目整条进、不压缩不改写
function renderTodoBody(picks) {
  return picks
    .map(({ group, items }) => `### ${group.title}（\`${group.slug}\`）\n\n${items.map((item) => `- ${item}`).join('\n')}\n`)
    .join('\n');
}

function renderRed(lines) {
  return `\n## 避坑红线（自动汇总）\n\n${lines.map((line) => `- ${line}`).join('\n')}\n`;
}

// 固定部分（抬头、名册、人工红线区）必留。在办事项先试「每个角色同样多的前 k 条」，k 从 5 往回减；
// 连每角色 1 条都放不下时，按名册顺序逐角色试它的完整首条，放不下的角色跳过，不为绕开超长首条去挑它后面的条目。
// 只要有事没放进来，就一定在正文里留一句遗漏说明并指向各角色 STATE.md：这句说明先占预算，红线不能把它挤掉。
// 一条都放不下也照样留提示；连提示都放不下就拒绝刷新，绝不静默丢掉在办事项。都是整条进出，不压缩不截断。
function renderBrief({ name, domain, goal = '', roster, manual, groups, redLines }) {
  const roleLine = roster.length ? roster.map((row) => `\`${row.slug}\` ${row.title}`).join('、') : '暂无';
  const header =
    `# ${name}：项目速览\n\n` +
    `> 这一页由 \`crew brief --write\` 汇总生成，上限 ${fmt(BRIEF_LIMIT)} 字，日常开会话前先读它。「核心红线」那一块留给人工维护，脚本刷新时原样保留；其余部分每次重写。\n\n` +
    `## 项目与名册\n\n- 项目：${name}（领域：${domain}）\n${goal ? `- 目标：${goal}\n` : ''}- 角色：${roleLine}\n`;
  const manualBlock = `\n${MANUAL_START}\n${manual}${MANUAL_END}\n`;
  let text = header + manualBlock;
  const fixedSize = countChars(text);
  if (fixedSize > BRIEF_LIMIT) {
    fail(
      `速览的固定部分（抬头、名册、人工核心红线区）合计 ${fmt(fixedSize)} 字，已超过 ${fmt(BRIEF_LIMIT)} 字上限，其中人工红线区 ${fmt(countChars(manual))} 字。` +
        '请先精简人工红线区或名册里的职责描述；BRIEF.md 没有改动。',
    );
  }
  const fits = (candidate) => countChars(text + candidate) <= BRIEF_LIMIT;

  const total = groups.reduce((sum, group) => sum + group.items.length, 0);
  const todoSection = (body) => `\n## 在办事项\n\n${body}`;
  const uniformNotice = (count) => `\n（篇幅有限，每个角色最多放了最前面的 ${count} 条，其余看各自的 STATE.md。）\n`;
  const mixedNotice =
    '\n（篇幅有限，下面只放了放得下的最早几条；没放进来的在办事项和各角色的后续条目，完整内容看各自的 STATE.md。）\n';
  const noneNotice = `（各角色的在办事项因为 ${fmt(BRIEF_LIMIT)} 字上限一条都没放进来，完整内容看各自的 STATE.md。）\n`;

  // 1) 每个角色同样多的前 k 条：k 从 5 往回减，放得下就整条进，放不下就一起少取一条（条数少的角色不拖累别人）
  let shown = 0;
  for (let count = STATE_PICK; total && count >= 1; count -= 1) {
    const picks = groups.map((group) => ({ group, items: group.items.slice(0, count) }));
    const picked = picks.reduce((sum, row) => sum + row.items.length, 0);
    const candidate = todoSection(renderTodoBody(picks) + (picked < total ? uniformNotice(count) : ''));
    if (fits(candidate)) {
      text += candidate;
      shown = picked;
      break;
    }
  }
  // 2) 连每角色 1 条都放不下：按名册顺序逐角色试完整首条，放得下的角色照样展示
  if (total && !shown) {
    const picks = [];
    for (const group of groups) {
      const attempt = [...picks, { group, items: group.items.slice(0, 1) }];
      if (fits(todoSection(renderTodoBody(attempt) + mixedNotice))) picks.push(attempt[attempt.length - 1]);
    }
    if (picks.length) {
      text += todoSection(renderTodoBody(picks) + mixedNotice);
      shown = picks.length;
    }
  }
  // 3) 一条都放不下也必须留下明确提示；连这句提示都放不下就拒绝，不让人误以为项目里没有在办事项
  if (total && !shown) {
    const candidate = todoSection(noneNotice);
    if (!fits(candidate)) {
      fail(
        `速览的固定部分（抬头、名册、人工核心红线区）虽然没超过 ${fmt(BRIEF_LIMIT)} 字上限（现在 ${fmt(fixedSize)} 字），` +
          '但剩下的地方连一条最简的在办事项遗漏提示也放不下，写出去会让人以为项目里没有在办事项。' +
          '请先精简人工核心红线区或名册里的职责描述；BRIEF.md 没有改动。',
      );
    }
    text += candidate;
  }

  // 4) 红线：逐条尝试，在办事项和它的遗漏说明已经先占好位置
  const kept = [];
  for (const line of redLines) {
    if (fits(renderRed([...kept, line]))) kept.push(line);
  }
  let rest = kept.length ? renderRed(kept) : '';
  const dropped = redLines.length - kept.length;

  // 5) 说明与占位（放得下才加）。有红线却没放下时绝不能写「暂无」
  if (dropped) {
    const notice = kept.length
      ? `\n（还有 ${dropped} 条红线因为 ${fmt(BRIEF_LIMIT)} 字上限没放进来，完整内容见 FACTS.md 和各角色的 CRAFT.md。）\n`
      : `\n## 避坑红线（自动汇总）\n\n（还有 ${dropped} 条红线因为 ${fmt(BRIEF_LIMIT)} 字上限没放进来，完整内容见 FACTS.md 和各角色的 CRAFT.md。）\n`;
    if (fits(rest + notice)) rest += notice;
  } else if (!redLines.length && fits(rest + BRIEF_RED_PLACEHOLDER)) {
    rest += BRIEF_RED_PLACEHOLDER;
  }
  if (!total && fits(BRIEF_TODO_PLACEHOLDER + rest)) text += BRIEF_TODO_PLACEHOLDER;
  return text + rest;
}

function cmdBrief(argv) {
  const { opts, positional } = parseArgs(argv, ['project', 'write']);
  assertNoPositional(positional, 'brief');
  const project = resolveProject(opts.project);
  const manifest = requireInitialized(project);
  const write = opts.write === true;
  const { brief, facts, craft, roles } = teamPaths(project);
  guardRolesDir(roles); // 读任何角色的 STATE/CRAFT 之前先守住 roles
  const { text: teamText, rows } = readRoster(project);
  const manual = readManualRegion(brief);
  const groups = collectStateGroups(roles, rows);
  const redLines = collectRedLines(facts, craft, roles, rows);
  const text = renderBrief({
    name: manifest.project_name,
    domain: manifest.domain ?? 'custom',
    goal: parseGoal(teamText),
    roster: rows,
    manual,
    groups,
    redLines,
  });
  const size = countChars(text);
  if (write) {
    guardNoSymlink(brief, '.team/BRIEF.md');
    writeAtomic(brief, text);
    out(`已刷新 .team/BRIEF.md（${fmt(size)} 字，上限 ${fmt(BRIEF_LIMIT)}）。`);
  } else {
    out(text);
    note(`（以上是预览，共 ${fmt(size)} 字，上限 ${fmt(BRIEF_LIMIT)}；没有写文件。要刷新 .team/BRIEF.md 请加 --write。）`);
  }
}

// ---------------------------------------------------------------- check

function isValidDate(year, month, day) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (m < 1 || m > 12 || d < 1) return false;
  const daysInMonth = [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= daysInMonth[m - 1];
}

// 只看结构：编号有没有重复、每条有没有合法的 YYYY-MM-DD 日期；不做任何语言识别
function checkFacts(text) {
  const problems = [];
  const seen = new Map();
  let count = 0;
  toLines(text).forEach((line, index) => {
    const match = FACT_LINE_RE.exec(line);
    if (!match) return;
    count += 1;
    const number = Number(match[1]);
    if (seen.has(number)) {
      problems.push(`FACTS.md 第 ${index + 1} 行：FACT-${number} 和第 ${seen.get(number)} 行编号重复。`);
    } else {
      seen.set(number, index + 1);
    }
    const dates = [...line.matchAll(DATE_RE)];
    if (!dates.length) problems.push(`FACTS.md 第 ${index + 1} 行：FACT-${number} 没有写「YYYY-MM-DD」格式的日期。`);
    for (const date of dates) {
      if (!isValidDate(date[1], date[2], date[3])) problems.push(`FACTS.md 第 ${index + 1} 行：日期 ${date[0]} 不是真实日期。`);
    }
  });
  return { count, problems };
}

function countCraft(text) {
  return toLines(text).filter((line) => /^[-*+]\s+\S/.test(line)).length;
}

function cmdCheck(argv) {
  const { opts, positional } = parseArgs(argv, ['project']);
  assertNoPositional(positional, 'check');
  const project = resolveProject(opts.project);
  const { team, manifest, teamMd, brief, facts, craft, roles } = teamPaths(project);
  const problems = [];
  const passed = [];

  const teamStats = guardNoSymlink(team, '.team 目录');
  if (!teamStats) fail(`找不到 ${team}，这个目录还没有建队（先运行 crew init）。`);
  if (!teamStats.isDirectory()) fail(`.team 已存在但不是目录（${team}），没法自检。`);

  const manifestStats = lstat(manifest);
  let manifestData = null;
  if (!manifestStats) problems.push('缺少 .team/manifest.json。');
  else if (manifestStats.isSymbolicLink()) problems.push('.team/manifest.json 是符号链接，脚本不会读它。');
  else if (!manifestStats.isFile()) problems.push('.team/manifest.json 不是普通文件。');
  else {
    try {
      manifestData = JSON.parse(readText(manifest));
    } catch (error) {
      problems.push(`.team/manifest.json 不是合法的 JSON：${error.message}`);
    }
    if (manifestData) {
      const bad = manifestProblems(manifestData);
      if (bad.length) problems.push(...bad.map((item) => `.team/manifest.json ${item}。`));
      else passed.push(`- manifest.json：正常（项目「${manifestData.project_name}」，project_id ${manifestData.project_id}）`);
    }
  }

  let rows = null;
  const teamMdStats = lstat(teamMd);
  if (!teamMdStats) problems.push('缺少 .team/TEAM.md。');
  else if (teamMdStats.isSymbolicLink()) problems.push('.team/TEAM.md 是符号链接。');
  else if (!teamMdStats.isFile()) problems.push('.team/TEAM.md 不是普通文件（是目录或其它特殊文件）。');
  else {
    rows = parseRoster(readText(teamMd));
    if (!rows) problems.push(`.team/TEAM.md 里找不到成对的名册标记（${ROSTER_START} 和 ${ROSTER_END}）。`);
    else {
      const dup = findDuplicates(rows.map((row) => row.slug));
      if (dup.length) problems.push(`TEAM.md 名册里重复登记了：${dup.join('、')}。`);
      passed.push(`- TEAM.md 名册：${rows.length} 个角色${rows.length ? `（${rows.map((row) => row.slug).join('、')}）` : ''}`);
    }
  }

  const briefStats = lstat(brief);
  if (!briefStats) problems.push('缺少 .team/BRIEF.md（运行 crew brief --write 生成）。');
  else if (briefStats.isSymbolicLink()) problems.push('.team/BRIEF.md 是符号链接。');
  else if (!briefStats.isFile()) problems.push('.team/BRIEF.md 不是普通文件（是目录或其它特殊文件）。');
  else {
    const text = readText(brief);
    const size = countChars(text);
    if (size > BRIEF_LIMIT) {
      problems.push(`BRIEF.md 共 ${fmt(size)} 字，超过 ${fmt(BRIEF_LIMIT)} 字上限；运行 crew brief --write 重新生成，或手工精简。`);
    } else {
      passed.push(`- BRIEF.md：${fmt(size)} 字（上限 ${fmt(BRIEF_LIMIT)}）`);
    }
    const region = findRegion(text, MANUAL_START, MANUAL_END);
    if (!region) problems.push('BRIEF.md 里找不到成对的人工区标记（crew brief --write 会因此拒绝刷新）。');
  }

  const dirSlugs = [];
  const rolesStats = lstat(roles);
  if (rolesStats && rolesStats.isSymbolicLink()) problems.push('.team/roles 是符号链接。');
  else if (rolesStats && !rolesStats.isDirectory()) problems.push('.team/roles 不是目录。');
  else if (rolesStats) {
    for (const entry of fs.readdirSync(roles, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        problems.push(`.team/roles/${entry.name} 是符号链接。`);
        continue;
      }
      if (!entry.isDirectory()) {
        problems.push(`.team/roles/${entry.name} 不是角色目录（roles/ 下只放角色目录）。`);
        continue;
      }
      dirSlugs.push(entry.name);
      for (const fileName of ['ROLE.md', 'STATE.md']) {
        const stats = lstat(path.join(roles, entry.name, fileName));
        if (!stats) problems.push(`roles/${entry.name}/ 缺少 ${fileName}。`);
        else if (stats.isSymbolicLink()) problems.push(`roles/${entry.name}/${fileName} 是符号链接。`);
        else if (!stats.isFile()) problems.push(`roles/${entry.name}/${fileName} 不是普通文件（是目录或其它特殊文件）。`);
      }
      const stateStats = lstat(path.join(roles, entry.name, 'STATE.md'));
      if (stateStats && stateStats.isFile()) {
        const size = countChars(readText(path.join(roles, entry.name, 'STATE.md')));
        if (size > STATE_LIMIT) {
          problems.push(`roles/${entry.name}/STATE.md 共 ${fmt(size)} 字，超过 ${fmt(STATE_LIMIT)} 字上限；把已结案的事移到 LOG.md 后从这里删掉。`);
        } else {
          passed.push(`- roles/${entry.name}/STATE.md：${fmt(size)} 字（上限 ${fmt(STATE_LIMIT)}）`);
        }
      }
      const craftStats = lstat(path.join(roles, entry.name, 'CRAFT.md'));
      if (craftStats && !craftStats.isFile()) problems.push(`roles/${entry.name}/CRAFT.md 不是普通文件。`);
      else if (craftStats) {
        const count = countCraft(readText(path.join(roles, entry.name, 'CRAFT.md')));
        if (count > CRAFT_HARD_LIMIT) {
          problems.push(`roles/${entry.name}/CRAFT.md 有 ${count} 条手艺，超过硬上限 ${CRAFT_HARD_LIMIT} 条；请淘汰过时项或把同类手艺合并。`);
        } else {
          passed.push(`- roles/${entry.name}/CRAFT.md：${count} 条手艺（${count > CRAFT_SOFT_LIMIT ? `已过软上限 ${CRAFT_SOFT_LIMIT}，建议合并` : `硬上限 ${CRAFT_HARD_LIMIT}`}）`);
        }
      }
    }
  }

  if (rows) {
    const rosterSlugs = rows.map((row) => row.slug);
    const onlyDirs = dirSlugs.filter((slug) => !rosterSlugs.includes(slug));
    const onlyRoster = rosterSlugs.filter((slug) => !dirSlugs.includes(slug));
    if (onlyDirs.length) problems.push(`roles/ 目录里有没登记进名册的角色：${onlyDirs.join('、')}（运行 crew role add 重新登记，或删掉目录）。`);
    if (onlyRoster.length) problems.push(`名册里有但 roles/ 下没有目录的角色：${onlyRoster.join('、')}。`);
    if (!onlyDirs.length && !onlyRoster.length) passed.push('- 名册与 roles/ 目录一致');
  }

  // 交接区只在角色目录下真的出现了 inbox/ 才检查；没有交接区的项目不多提一句
  for (const slug of dirSlugs) checkInbox(path.join(roles, slug, 'inbox'), `roles/${slug}/inbox`, problems, passed);
  checkRoleArchive(team, problems, passed);

  const factsStats = lstat(facts);
  if (factsStats && factsStats.isSymbolicLink()) problems.push('.team/FACTS.md 是符号链接。');
  else if (factsStats && !factsStats.isFile()) problems.push('.team/FACTS.md 不是普通文件。');
  else if (factsStats) {
    const result = checkFacts(readText(facts));
    passed.push(`- FACTS.md：${result.count} 条事实${result.problems.length ? '' : '，编号与日期正常'}`);
    problems.push(...result.problems);
  } else {
    passed.push('- FACTS.md：没有（按需创建，可以没有）');
  }
  // 项目级手艺 .team/CRAFT.md：有才查（读路径安全、文件形态、40 条硬上限），没有就不提；不查数据库，也不查 memloom 装没装
  const projectCraftStats = lstat(craft);
  if (projectCraftStats && projectCraftStats.isSymbolicLink()) problems.push('.team/CRAFT.md 是符号链接。');
  else if (projectCraftStats && !projectCraftStats.isFile()) problems.push('.team/CRAFT.md 不是普通文件（是目录或其它特殊文件）。');
  else if (projectCraftStats) {
    const count = countCraft(readText(craft));
    if (count > CRAFT_HARD_LIMIT) {
      problems.push(`.team/CRAFT.md 有 ${count} 条手艺，超过硬上限 ${CRAFT_HARD_LIMIT} 条；请淘汰过时项或把同类手艺合并。`);
    } else {
      passed.push(`- CRAFT.md（项目级）：${count} 条手艺（${count > CRAFT_SOFT_LIMIT ? `已过软上限 ${CRAFT_SOFT_LIMIT}，建议合并` : `硬上限 ${CRAFT_HARD_LIMIT}`}）`);
    }
  }

  out(`自检：${project}`);
  for (const line of passed) out(line);
  if (problems.length) {
    out(`结论：未通过，发现 ${problems.length} 处问题：`);
    problems.forEach((problem, index) => out(`${index + 1}. ${problem}`));
    process.exitCode = 1;
  } else {
    out('结论：全部通过。');
  }
}

// ---------------------------------------------------------------- 交接单（inbox）与角色归档
// 设计 §3.2 E：交接区放在收件角色的 .team/roles/<角色名>/inbox/ 下，首次提单才创建。
// 这几条命令一次要改两处以上的文件，所以统一走「项目锁 + 失败回滚」；其它单文件命令不受影响。

const INBOX_START = '<!-- crew:inbox:start -->';
const INBOX_END = '<!-- crew:inbox:end -->';
const ISSUE_HEAD_START = '<!-- crew:issue:head:start -->';
const ISSUE_HEAD_END = '<!-- crew:issue:head:end -->';
const RECORDS_HEADING = '## 处理记录';

const STATE_LABELS = { pending: '待处理', 'in-progress': '处理中', resolved: '已解决', returned: '已退回' };
const STATE_KEYS = new Map(Object.entries(STATE_LABELS).map(([key, label]) => [label, key]));
const TERMINAL_KEYS = new Set(['resolved', 'returned']);

const ISSUE_TITLE_MAX = 80;
const NOTE_MAX = 500;
const LOCK_FILE = '.crew.lock';
const LOCK_WAIT_MS = 5000;
const LOCK_POLL_MS = 40;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const ITEM_DIR_RE = /^(\d{3,})-(.+)$/;
const HEAD_LINE_RE = /^(下一个序号[：:]\s*)(\d+)\s*$/;
const ROW_NUMBER_RE = /^\s*\d+\s*$/;
const ISSUE_FIELD_RE = /^-\s*([^\s：:]+)[：:]\s*(.*?)\s*$/;

const pad2 = (value) => String(value).padStart(2, '0');
const itemNumber = (number) => String(number).padStart(3, '0');
const stripCr = (line) => (line.endsWith('\r') ? line.slice(0, -1) : line);
const eolOf = (line) => (line.endsWith('\r') ? '\r' : '');

function localDate(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function localStamp(date = new Date()) {
  return `${localDate(date)} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

// 受控目录：不存在可以（还没建）；存在就必须是真实目录，符号链接和别的形态一律拒绝
function guardDir(target, what) {
  const stats = guardNoSymlink(target, what);
  if (stats && !stats.isDirectory()) fail(`${what}（${target}）不是目录，脚本不会把它当成目录来读写；未改动任何文件。`);
  return stats;
}

// 受控文件：不存在就是还没有；存在就必须是普通文件
function guardPlainFile(target, what) {
  const stats = guardNoSymlink(target, what);
  if (stats && !stats.isFile()) fail(`${what}（${target}）不是普通文件，脚本不会读它，也不会覆盖它；未改动任何文件。`);
  return stats;
}

// 按没被反斜杠转义的竖线切表格行，格子保留原文（不裁空白、不还原转义）：改某一格时其余字节原样放回
function rawCells(line) {
  const cells = [];
  let current = '';
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '\\' && i + 1 < line.length) {
      current += char + line[i + 1];
      i += 1;
    } else if (char === '|') {
      cells.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  cells.push(current);
  return cells;
}

const cellText = (raw) => raw.trim().replace(/\\(.)/g, '$1');

// ---------------------------------------------------------------- 项目锁
// 同一项目里会改交接数据的命令（inbox file/status/archive、role archive）串行执行，取号只在持锁期间发生。
// 锁就是 .team/.crew.lock 一个文件：用「独占新建」抢到才算持锁，里面记着持有进程的 pid 和开始时间。
// 抢不到就隔一小会儿再试；等太久就报错退出，绝不绕过锁硬写。
// 脚本只删自己抢到的锁（pid 和开始时间都对得上才删），从不自动清掉别人留下的锁：锁里记的进程已经不在了，
// 也只是立即拒绝并告诉人怎么处理（Linux 上进程退出后没人收尸，会以僵尸状态一直占着 pid，这也算「已经不在了」，见 lockOwner）。
// 自动接管看起来省事，但两个等待者同时判定「残留」时会误删对方刚抢到的新锁，
// 互斥就不可靠了。只对同一台机器上的命令有效。

// 因为锁而拒绝时给人看的处理顺序
const LOCK_RECOVERY = '① 确认现在没有 crew 命令在运行；② 移除 .team/.crew.lock；③ 先运行 crew check 核对交接单和名册；④ 再重试这条命令。';

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Linux 的 /proc/<pid>/stat 开头是「pid (进程名) 状态 父进程 …」。进程名被一对括号包着，里面还可能有空格和括号
// （Node 的线程就叫 (MainThread)），所以状态取最后一个「)」之后的第一个字母。内容不是这个样子就返回 null。
function procStateOf(statText) {
  if (typeof statText !== 'string' || !/^\d+\s/.test(statText)) return null;
  const close = statText.lastIndexOf(')');
  const match = close < 0 ? null : /^\s*(\S)/.exec(statText.slice(close + 1));
  return match ? match[1] : null;
}

// 持锁进程在 Linux 上是不是其实已经结束：kill(pid, 0) 成功只说明这个 pid 还有人占着；进程退出后没人收尸时
// （没有 init / tini 的容器里很常见），它会一直以僵尸状态占着 pid。ended＝僵尸（Z）、已死（X、x），或者读 stat 时进程已经没了；
// alive＝还在跑；unknown＝不在 Linux、这台机器没有可用的 /proc、读不了或看不懂——都按老办法当它还活着，绝不因为看不懂就让人清锁。
function linuxOwnerState(pid) {
  if (process.platform !== 'linux') return 'unknown';
  try {
    readText('/proc/self/stat'); // 连自己这一份都读不了，说明根本没有可用的 /proc，那就什么都别判断
  } catch {
    return 'unknown';
  }
  let text;
  try {
    text = readText(`/proc/${pid}/stat`);
  } catch (error) {
    // 上一步 kill 还成功、这一步已经没了：进程就是在这两步之间退出并被收走了。别的读取错误不下结论
    return error.code === 'ENOENT' ? 'ended' : 'unknown';
  }
  const state = procStateOf(text);
  if (state === 'Z' || state === 'X' || state === 'x') return 'ended';
  return state ? 'alive' : 'unknown';
}

// 看锁是谁持有的：alive＝那个进程还在；ended＝记着的进程已经不在了（包括 Linux 上只剩一个僵尸的情况）；
// unknown＝内容读不懂或 pid 不合法（可能正写到一半，也可能被人改过），不能当成已经结束
function lockOwner(file) {
  let data = null;
  try {
    data = JSON.parse(readText(file));
  } catch {
    // 读不到或读不懂
  }
  if (!data || !Number.isInteger(data.pid) || data.pid <= 0) {
    return { state: 'unknown', pid: null, started: null, text: '锁文件内容读不懂，不知道是哪个进程留下的' };
  }
  const pid = data.pid;
  const started = typeof data.started === 'string' ? data.started : null;
  const text = `进程 ${pid}${started ? `，${started} 开始` : ''}，${typeof data.command === 'string' ? data.command : 'crew 命令'}`;
  let alive = true;
  try {
    process.kill(pid, 0); // 0 号信号只做存在性探测，不会真的发信号
  } catch (error) {
    alive = error.code !== 'ESRCH';
  }
  // kill 成功也可能只是个没人收尸的僵尸：进程其实已经结束了，只是还占着 pid
  if (alive && linuxOwnerState(pid) === 'ended') alive = false;
  return { state: alive ? 'alive' : 'ended', pid, started, text };
}

// 只释放自己持有的锁：锁里记的 pid 和开始时间都和这次写进去的一致才删
function releaseLock(file, mine) {
  let data = null;
  try {
    data = JSON.parse(readText(file));
  } catch {
    // 已经被删了或读不懂
  }
  if (!data || data.pid !== mine.pid || data.started !== mine.started) return false;
  try {
    fs.unlinkSync(file);
  } catch (error) {
    note(`警告：锁文件 ${file} 没能删掉（${error.message}）；这个项目里之后的交接命令会按提示处理。`);
  }
  return true;
}

// run() 返回要打印的提示文字；等锁释放、确认锁还是自己的以后才打印，
// 这样不会出现「输出说成功、退出码却是失败」
function withProjectLock(project, label, run) {
  const file = path.join(project, '.team', LOCK_FILE);
  const mine = { pid: process.pid, started: new Date().toISOString(), command: label };
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    let acquired = false;
    try {
      fs.writeFileSync(file, `${JSON.stringify(mine)}\n`, { flag: 'wx' });
      acquired = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (acquired) break;
    const stats = lstat(file);
    if (!stats) continue; // 刚好被释放了，再抢一次
    if (!stats.isFile()) {
      fail(`锁文件 ${file} 不是普通文件（是目录或符号链接），脚本不会动它，也不会改动项目里的任何文件。请按顺序处理：${LOCK_RECOVERY}`);
    }
    const owner = lockOwner(file);
    if (owner.state === 'ended') {
      fail(
        `锁文件 ${file} 是上一次 crew 命令留下的（${owner.text}），那个进程已经不在了，上一次很可能没有做完。` +
          `脚本不会自动清掉它，也没有改动任何文件。请按顺序处理：${LOCK_RECOVERY}`,
      );
    }
    if (Date.now() >= deadline) {
      fail(
        owner.state === 'alive'
          ? `另一个 crew 命令正在改这个项目的交接数据（${owner.text}），等了 ${LOCK_WAIT_MS / 1000} 秒还没结束。` +
              `脚本不会绕过它硬写，也没有改动任何文件；等它结束再重试。它要是其实已经退出而锁还在，就按顺序处理：${LOCK_RECOVERY}`
          : `等了 ${LOCK_WAIT_MS / 1000} 秒也没能拿到锁文件 ${file}：${owner.text}。` +
              `脚本不会把读不懂的锁当成残留锁清掉，也没有改动任何文件。请按顺序处理：${LOCK_RECOVERY}`,
      );
    }
    sleep(LOCK_POLL_MS);
  }
  let text;
  let error = null;
  try {
    text = run();
  } catch (caught) {
    error = caught;
  }
  if (!releaseLock(file, mine)) {
    const message = `锁文件 ${file} 在执行过程中被别的人或进程动过了，这次写入可能和别的命令撞在一起。请按顺序处理：${LOCK_RECOVERY}`;
    if (error) note(`警告：${message}`);
    else fail(message);
  }
  if (error) throw error;
  if (text !== undefined) out(text);
  return text;
}

// ---------------------------------------------------------------- 失败回滚
// 一次命令里建了什么、换了什么、搬了什么都记下来；中途失败就按相反顺序撤回，不留半成品
function runTx(run) {
  const created = [];
  const replaced = [];
  const moved = [];
  const tx = {
    created,
    // 替换已有文件之前先存一份原字节，回滚时原样写回
    replace(file, content) {
      const before = fs.readFileSync(file);
      try {
        writeAtomic(file, content);
      } catch (error) {
        // 没写成而且文件还是原样，就不用回滚它
        if (!fs.readFileSync(file).equals(before)) replaced.push({ file, before });
        throw error;
      }
      replaced.push({ file, before });
    },
    move(from, to) {
      fs.renameSync(from, to);
      moved.push({ from, to });
    },
  };
  try {
    return run(tx);
  } catch (error) {
    const errors = [];
    for (const item of [...moved].reverse()) {
      try {
        fs.renameSync(item.to, item.from);
      } catch (undoError) {
        errors.push(`${item.to} 没能改回 ${item.from}：${undoError.message}`);
      }
    }
    for (const item of [...replaced].reverse()) {
      try {
        writeAtomic(item.file, item.before);
      } catch (undoError) {
        errors.push(`${item.file} 没能写回原样：${undoError.message}`);
      }
    }
    for (const target of [...created].reverse()) {
      try {
        fs.rmSync(target, { recursive: true, force: true });
      } catch (undoError) {
        errors.push(`${target} 没能删掉：${undoError.message}`);
      }
    }
    if (errors.length) note(`回滚没能全部完成，请运行 crew check 核对：\n${errors.map((item) => `- ${item}`).join('\n')}`);
    throw error;
  }
}

// ---------------------------------------------------------------- ACTIVE.md
// 标记之间：一行「下一个序号：N」加一张表格（编号｜标识｜状态｜标题｜来自｜提单日期）。
// 脚本只做整行级别的增删改：改某一格时其它字节原样放回，CRLF 和你在行尾补的字都留着。

function parseActive(text, label) {
  const region = findRegion(text, INBOX_START, INBOX_END);
  if (!region) {
    fail(
      `${label}/ACTIVE.md 里找不到成对的标记（${INBOX_START} 和 ${INBOX_END}），脚本分不清哪一部分归它维护；未改动任何文件。` +
        '请把这两行标记补回 ACTIVE.md 再试。',
    );
  }
  const headLines = [];
  let next = NaN;
  const rows = [];
  let tableEnd = -1; // 最后一行以竖线开头的行号，新的一行插在它后面
  for (let i = region.start + 1; i < region.end; i += 1) {
    const raw = region.lines[i];
    const line = stripCr(raw);
    const head = HEAD_LINE_RE.exec(line);
    if (head) {
      headLines.push(i);
      next = Number(head[2]);
    }
    if (!line.startsWith('|')) continue;
    tableEnd = i;
    const cells = rawCells(line);
    if (!ROW_NUMBER_RE.test(cells[1] ?? '')) continue; // 表头和分隔线在这里跳过
    if (cells.length < 8) {
      fail(`${label}/ACTIVE.md 第 ${i + 1} 行是一张交接单，但表格列不够（要有 编号｜标识｜状态｜标题｜来自｜提单日期 六列）；未改动任何文件，请手工修好。`);
    }
    rows.push({
      index: i,
      cells,
      eol: eolOf(raw),
      number: Number(cells[1].trim()),
      slug: cellText(cells[2]),
      state: cells[3].trim(),
      title: cellText(cells[4]),
      from: cellText(cells[5]),
      date: cells[6].trim(),
    });
  }
  if (headLines.length !== 1) {
    fail(`${label}/ACTIVE.md 的标记之间${headLines.length ? `有 ${headLines.length} 行` : '找不到'}「下一个序号：N」，脚本不敢据此取号；未改动任何文件，请手工修好。`);
  }
  if (!Number.isSafeInteger(next) || next < 1) fail(`${label}/ACTIVE.md 的「下一个序号」是 ${next}，应当是从 1 开始的整数；未改动任何文件，请手工修好。`);
  if (tableEnd < 0) fail(`${label}/ACTIVE.md 的标记之间找不到表格（应有「编号｜标识｜状态…」表头和分隔线）；未改动任何文件，请手工修好。`);
  const dup = findDuplicates(rows.map((row) => row.number));
  if (dup.length) fail(`${label}/ACTIVE.md 里编号 ${dup.map(itemNumber).join('、')} 出现了不止一次，脚本分不清该操作哪一行；未改动任何文件，请手工核对。`);
  return { lines: region.lines, headIndex: headLines[0], next, rows, tableEnd };
}

function readActive(inbox, label) {
  const file = path.join(inbox, 'ACTIVE.md');
  if (!guardPlainFile(file, `${label}/ACTIVE.md`)) {
    fail(`${label}/ 里没有 ACTIVE.md，脚本不知道下一个编号是多少，不敢在这里提单或改状态；未改动任何文件。请运行 crew check 查看详情。`);
  }
  return { file, ...parseActive(readText(file), label) };
}

function renderRow(row) {
  return `| ${itemNumber(row.number)} | ${row.slug} | ${row.state} | ${mdCell(row.title)} | ${row.from} | ${row.date} |`;
}

function renderActive({ title, slug, next, rows }) {
  return [
    `# ${title}（${slug}）的交接单`,
    '',
    '> 这一页由 `crew inbox` 维护：下面一对 `<!-- crew:inbox:... -->` 标记之间是「下一个序号」和还没结案的交接单表格，编号只增不减、归档后也不复用；标记之外的内容随手写。',
    '> 状态只往前走：待处理 → 处理中 → 已解决 / 已退回。结案的单子用 `crew inbox archive` 整夹移进 `archive/YYYY-MM/`，平时只看这一页。',
    '',
    INBOX_START,
    `下一个序号：${next}`,
    '',
    '| 编号 | 标识 | 状态 | 标题 | 来自 | 提单日期 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows.map(renderRow),
    INBOX_END,
    '',
    '## 备注',
    '',
    '（随手写。）',
    '',
  ].join('\n');
}

// 下面几个「with…」都返回改好的解析对象（lines 已更新），几步可以串着做，最后用 activeText 拼回文件内容
function withNextNumber(active, next) {
  const lines = [...active.lines];
  const raw = lines[active.headIndex];
  lines[active.headIndex] = `${stripCr(raw).replace(HEAD_LINE_RE, `$1${next}`)}${eolOf(raw)}`;
  return { ...active, lines };
}

function withInsertedRow(active, rowLine) {
  const lines = [...active.lines];
  lines.splice(active.tableEnd + 1, 0, `${rowLine}${eolOf(active.lines[active.tableEnd])}`);
  return { ...active, lines };
}

const activeText = (active) => active.lines.join('\n');

function withRowState(active, row, state) {
  const cells = [...row.cells];
  cells[3] = ` ${state} `;
  const lines = [...active.lines];
  lines[row.index] = `${cells.join('|')}${row.eol}`;
  return lines.join('\n');
}

function withoutRow(active, row) {
  return [...active.lines.slice(0, row.index), ...active.lines.slice(row.index + 1)].join('\n');
}

// ---------------------------------------------------------------- ISSUE.md
// 头部一对标记里是六行「- 字段：值」，下面依次是「## 处理记录」「## 交接正文」「## 附件」。
// 改状态只动头部「状态」那一行，并在「## 处理记录」末尾追加一行；正文、附件和你补写的行原样不动。

function parseIssue(text, label) {
  const region = findRegion(text, ISSUE_HEAD_START, ISSUE_HEAD_END);
  if (!region) fail(`${label} 里找不到成对的头部标记（${ISSUE_HEAD_START} 和 ${ISSUE_HEAD_END}），脚本分不清状态写在哪；未改动任何文件。`);
  const fields = new Map();
  const repeated = [];
  let stateIndex = -1;
  for (let i = region.start + 1; i < region.end; i += 1) {
    const match = ISSUE_FIELD_RE.exec(stripCr(region.lines[i]));
    if (!match) continue;
    if (fields.has(match[1])) repeated.push(match[1]);
    fields.set(match[1], match[2]);
    if (match[1] === '状态') stateIndex = i;
  }
  if (repeated.length) fail(`${label} 的头部里「${repeated[0]}」写了不止一次，脚本分不清以哪个为准；未改动任何文件，请手工修好。`);
  const missing = ['编号', '标识', '状态', '来自', '提给', '提单日期'].filter((name) => !fields.has(name));
  if (missing.length) fail(`${label} 的头部缺少「${missing.join('」「')}」；未改动任何文件，请手工修好。`);
  return { lines: region.lines, stateIndex, number: Number(fields.get('编号')), slug: fields.get('标识'), state: fields.get('状态') };
}

function renderIssue({ number, slug, title, from, to, date, body }) {
  return [
    `# ${itemNumber(number)}：${title}`,
    '',
    ISSUE_HEAD_START,
    `- 编号：${itemNumber(number)}`,
    `- 标识：${slug}`,
    `- 状态：${STATE_LABELS.pending}`,
    `- 来自：${from}`,
    `- 提给：${to}`,
    `- 提单日期：${date}`,
    ISSUE_HEAD_END,
    '',
    RECORDS_HEADING,
    '',
    '（`crew inbox status` 每次推进状态都在这里追加一行；自己补写的行脚本不会删。）',
    '',
    '## 交接正文',
    '',
    body.replace(/\n$/, ''), // 正文原样，只去掉末尾那一个换行，免得和下面的空行叠成两个空行
    '',
    '## 附件',
    '',
    '（有附件就放进本目录，在这里写一句是什么、给谁用。）',
    '',
  ].join('\n');
}

function withIssueState(issue, state) {
  const lines = [...issue.lines];
  const raw = lines[issue.stateIndex];
  lines[issue.stateIndex] = `${stripCr(raw).replace(/^(-\s*状态[：:]\s*).*$/, `$1${state}`)}${eolOf(raw)}`;
  return lines.join('\n');
}

// 记录插在「## 处理记录」这一节最后一个非空行之后；没有这一节就在文件末尾补一个
function withRecord(text, record) {
  const lines = text.split('\n');
  const heading = lines.findIndex((line) => stripCr(line).trim() === RECORDS_HEADING);
  if (heading < 0) return `${text.endsWith('\n') ? text : `${text}\n`}\n${RECORDS_HEADING}\n\n${record}\n`;
  let end = heading + 1;
  while (end < lines.length && !/^#{1,6}\s/.test(stripCr(lines[end]))) end += 1;
  let last = end - 1;
  while (last > heading && stripCr(lines[last]).trim() === '') last -= 1;
  const copy = [...lines];
  copy.splice(last + 1, 0, `${record}${eolOf(lines[heading])}`);
  return copy.join('\n');
}

// ---------------------------------------------------------------- 路径与编号

function inboxPaths(project, slug) {
  const inbox = path.join(project, '.team', 'roles', slug, 'inbox');
  return { inbox, archive: path.join(inbox, 'archive') };
}

// 这个角色名是不是已经归档过了；是就返回归档位置（按 .team/… 的写法），只用来把提示说清楚。这里只读目录名，读不了就当没归档
function archivedRolePath(project, slug) {
  try {
    const top = path.join(project, '.team', 'archive');
    const root = path.join(top, 'roles');
    for (const dir of [top, root]) {
      const stats = lstat(dir);
      if (!stats || stats.isSymbolicLink() || !stats.isDirectory()) return null;
    }
    for (const month of fs.readdirSync(root)) {
      if (!MONTH_RE.test(month)) continue;
      const monthDir = path.join(root, month);
      const stats = lstat(monthDir);
      if (!stats || stats.isSymbolicLink() || !stats.isDirectory()) continue;
      const name = fs.readdirSync(monthDir).find((entry) => entry === slug || entry.startsWith(`${slug}-`));
      if (name) return `.team/archive/roles/${month}/${name}`;
    }
  } catch {
    // 只是为了提示更清楚，查不到就算了
  }
  return null;
}

function requireRoleDir(project, slug) {
  const { roles } = teamPaths(project);
  guardRolesDir(roles);
  if (guardDir(path.join(roles, slug), `角色目录 .team/roles/${slug}`)) return;
  const archivedAt = archivedRolePath(project, slug);
  fail(
    archivedAt
      ? `角色「${slug}」已经归档（在 ${archivedAt}/ 下），不能再给它提单或改它的交接单；未改动任何文件。`
      : `角色「${slug}」在 .team/roles/ 下没有目录（还没用 crew role add 创建），未改动任何文件。`,
  );
}

function roleArg(value, label) {
  const token = singleLine(value, label, { max: SLUG_MAX });
  if (!SLUG_RE.test(token) || RESERVED_SLUGS.has(token)) {
    fail(`${label}「${token}」不是合法的角色名。角色名只能用小写英文字母、数字和短横线，例如 backend、editor；inbox、archive 这样的保留词不能用。`);
  }
  return token;
}

function numberArg(value) {
  if (!/^\d{1,6}$/.test(value) || Number(value) < 1) fail(`交接单编号「${value}」不对，应当是 ACTIVE.md 里的数字编号，例如 001（写 1 也行）。`);
  return Number(value);
}

function cleanBody(value) {
  if (value === undefined || value === true) usage('inbox file 需要用 --body 写交接正文');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) fail('--body 里有控制字符，请去掉再提单。');
  const body = value.replace(/\r\n?/g, '\n'); // 行尾统一成 LF，内容一字不改
  if (!body.trim()) fail('--body 不能为空。');
  return body;
}

// 名册里的岗位名称，只用来给新建的交接区起标题；名册读不了就用角色名
function roleTitle(project, slug) {
  const { teamMd } = teamPaths(project);
  const stats = lstat(teamMd);
  if (!stats || !stats.isFile() || stats.isSymbolicLink()) return slug;
  const rows = parseRoster(readText(teamMd)) ?? [];
  return rows.find((row) => row.slug === slug)?.title ?? slug;
}

// 某个目录下所有「数字-…」开头的条目用掉的编号（宽松匹配，宁多勿漏，免得撞号）
function collectNumbers(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries.map((entry) => /^(\d+)-/.exec(entry.name)).filter(Boolean).map((match) => Number(match[1]));
}

// 归档月份目录逐层守住符号链接和非目录
function archiveMonths(archive, label) {
  if (!guardDir(archive, `${label}/archive 目录`)) return [];
  return fs.readdirSync(archive).map((name) => ({ name, dir: path.join(archive, name) })).filter((month) => guardDir(month.dir, `${label}/archive/${month.name}`));
}

// 这个交接区里已经用掉的编号：表格、活动目录、各月归档目录
function usedNumbers(inbox, archive, active, label) {
  const numbers = [...active.rows.map((row) => row.number), ...collectNumbers(inbox)];
  for (const month of archiveMonths(archive, label)) numbers.push(...collectNumbers(month.dir));
  return numbers;
}

// 一个交接区里用过的最大编号：给「角色归档后重建，编号也不回头」用。
// 旧 ACTIVE.md 的「下一个序号」比实际用到的编号大时（上次取号后崩在半路），按「下一个序号 - 1」算，宁可跳过也不撞
function inboxFloor(inbox) {
  let floor = 0;
  const activeStats = lstat(path.join(inbox, 'ACTIVE.md'));
  if (activeStats && activeStats.isFile()) {
    try {
      floor = Math.max(floor, parseActive(readText(path.join(inbox, 'ACTIVE.md')), 'ACTIVE.md').next - 1);
    } catch (error) {
      if (!(error instanceof CrewError)) throw error;
    }
  }
  for (const number of collectNumbers(inbox)) floor = Math.max(floor, number);
  const archive = path.join(inbox, 'archive');
  const archiveStats = lstat(archive);
  if (archiveStats && archiveStats.isDirectory()) {
    for (const name of fs.readdirSync(archive)) {
      const stats = lstat(path.join(archive, name));
      if (stats && stats.isDirectory()) for (const number of collectNumbers(path.join(archive, name))) floor = Math.max(floor, number);
    }
  }
  return floor;
}

// 角色名以前归档过（同月重复归档会带 -2、-3 序号）的话，旧交接区用过的编号不能再用
function archivedInboxFloor(project, slug) {
  const top = path.join(project, '.team', 'archive');
  if (!guardDir(top, '.team/archive 目录')) return 0;
  const root = path.join(top, 'roles');
  if (!guardDir(root, '.team/archive/roles 目录')) return 0;
  let floor = 0;
  for (const name of fs.readdirSync(root)) {
    const monthDir = path.join(root, name);
    if (!guardDir(monthDir, `.team/archive/roles/${name}`)) continue;
    for (const archived of fs.readdirSync(monthDir)) {
      if (archived !== slug && !archived.startsWith(`${slug}-`)) continue;
      if (guardDir(path.join(monthDir, archived, 'inbox'), `.team/archive/roles/${name}/${archived}/inbox`)) {
        floor = Math.max(floor, inboxFloor(path.join(monthDir, archived, 'inbox')));
      }
    }
  }
  return floor;
}

// 按编号找交接单：表格那一行、对应目录、ISSUE.md 三样都得在，缺一个就是断链，先拒绝
function locateEntry(inbox, archive, active, number, label, verb) {
  const matches = active.rows.filter((row) => row.number === number);
  if (!matches.length) {
    for (const entry of fs.readdirSync(inbox, { withFileTypes: true })) {
      const match = ITEM_DIR_RE.exec(entry.name);
      if (match && Number(match[1]) === number) {
        fail(`${label}/${entry.name} 这个目录在，但 ACTIVE.md 里没有编号 ${itemNumber(number)} 这一行（上次提单可能没写完）；脚本不敢${verb}它，请先运行 crew check 核对。`);
      }
    }
    for (const month of archiveMonths(archive, label)) {
      for (const entry of fs.readdirSync(month.dir, { withFileTypes: true })) {
        const match = ITEM_DIR_RE.exec(entry.name);
        if (match && Number(match[1]) === number) fail(`编号 ${itemNumber(number)}（${match[2]}）已经归档在 ${label}/archive/${month.name}/ 下了，不能再${verb}。`);
      }
    }
    fail(`${label}/ACTIVE.md 里找不到编号 ${itemNumber(number)} 的交接单。`);
  }
  if (matches.length > 1) fail(`${label}/ACTIVE.md 里编号 ${itemNumber(number)} 出现了不止一次，脚本分不清该${verb}哪一行；未改动任何文件，请手工核对。`);
  const row = matches[0];
  const dirName = `${itemNumber(number)}-${row.slug}`;
  const itemDir = path.join(inbox, dirName);
  if (!guardDir(itemDir, `${label}/${dirName} 目录`)) {
    fail(`${label}/ACTIVE.md 里有编号 ${itemNumber(number)} 这一行，但目录 ${dirName}/ 不存在（断链）；脚本不敢${verb}它，请先运行 crew check 核对。`);
  }
  const issueFile = path.join(itemDir, 'ISSUE.md');
  if (!guardPlainFile(issueFile, `${label}/${dirName}/ISSUE.md`)) fail(`${label}/${dirName}/ 里没有 ISSUE.md，脚本不知道它是什么状态；请先运行 crew check 核对。`);
  return { row, dirName, itemDir, issueFile };
}

function readIssue(issueFile, row, label) {
  const issue = parseIssue(readText(issueFile), label);
  if (issue.number !== row.number || issue.slug !== row.slug) {
    fail(`${label} 的头部写的是编号 ${itemNumber(issue.number)}、标识 ${issue.slug}，ACTIVE.md 那一行却是编号 ${itemNumber(row.number)}、标识 ${row.slug}；两处对不上，未改动任何文件，请手工核对。`);
  }
  return issue;
}

// 还没结案的交接单：ACTIVE.md 的状态或 ISSUE.md 的状态只要有一个不是终态就算
function openItems(project, slug) {
  const inbox = path.join(project, '.team', 'roles', slug, 'inbox');
  if (!guardDir(inbox, `roles/${slug}/inbox 目录`)) return [];
  const label = `roles/${slug}/inbox`;
  const active = readActive(inbox, label);
  const open = [];
  for (const row of active.rows) {
    const states = [row.state];
    const issueFile = path.join(inbox, `${itemNumber(row.number)}-${row.slug}`, 'ISSUE.md');
    const stats = lstat(issueFile);
    if (stats && stats.isFile()) states.push(parseIssue(readText(issueFile), `${label}/${itemNumber(row.number)}-${row.slug}/ISSUE.md`).state);
    if (states.some((state) => !TERMINAL_KEYS.has(STATE_KEYS.get(state) ?? ''))) open.push({ number: row.number, state: row.state });
  }
  return open;
}

// ---------------------------------------------------------------- inbox file

function cmdInboxFile(argv) {
  const { opts, positional } = parseArgs(argv, ['project', 'to', 'from', 'slug', 'title', 'body']);
  assertNoPositional(positional, 'inbox file');
  const project = resolveProject(opts.project);
  const to = roleArg(opts.to, '--to');
  const from = roleArg(opts.from, '--from');
  const slug = validToken(opts.slug, '--slug');
  const title = singleLine(opts.title, '--title', { max: ISSUE_TITLE_MAX });
  const body = cleanBody(opts.body);
  requireInitialized(project);

  withProjectLock(project, 'inbox file', () => runTx((tx) => {
    // 收件人、提单人还在不在，要等拿到锁以后再看：锁外预检会用到过时的结果（对方可能刚把这个角色归档了）
    requireRoleDir(project, to);
    requireRoleDir(project, from);
    const label = `roles/${to}/inbox`;
    const { inbox, archive } = inboxPaths(project, to);
    const inboxStats = guardDir(inbox, `${label} 目录`);
    const active = inboxStats ? readActive(inbox, label) : null;
    const used = active ? usedNumbers(inbox, archive, active, label) : [];
    // 角色归档过又重建的话，从旧交接区用过的最大编号往后接，绝不回头
    const next = active ? active.next : Math.max(1, archivedInboxFloor(project, to) + 1);
    const max = Math.max(0, ...used);
    if (next <= max) {
      fail(`${label} 的「下一个序号」是 ${next}，不比已经用过的编号 ${max} 大，再提单会撞号。脚本不会自己改号，请先按 crew check 的提示手工核对 ACTIVE.md 和目录。`);
    }
    const dirName = `${itemNumber(next)}-${slug}`;
    if (lstat(path.join(inbox, dirName))) fail(`${label}/${dirName} 已经存在，和这次要用的编号撞上了；未改动任何文件，请先运行 crew check 核对。`);
    const date = localDate();
    if (!inboxStats) {
      fs.mkdirSync(inbox);
      tx.created.push(inbox);
    }
    fs.mkdirSync(path.join(inbox, dirName));
    tx.created.push(path.join(inbox, dirName));
    // 先把交接单写完整，再登记到 ACTIVE.md：活动列表里出现的都是已经落盘的单子
    writeNew(path.join(inbox, dirName, 'ISSUE.md'), renderIssue({ number: next, slug, title, from, to, date, body }));
    const row = { number: next, slug, state: STATE_LABELS.pending, title, from, date };
    if (active) tx.replace(active.file, activeText(withInsertedRow(withNextNumber(active, next + 1), renderRow(row))));
    else writeNew(path.join(inbox, 'ACTIVE.md'), renderActive({ title: roleTitle(project, to), slug: to, next: next + 1, rows: [row] }));

    return [
      `已给 ${to} 提交接单 ${itemNumber(next)}（待处理）：`,
      `- .team/${label}/${dirName}/ISSUE.md`,
      `- 标题：${title}；来自：${from}`,
      `${inboxStats ? '- 已登记到' : '- 首次提单，已新建交接区和'} .team/${label}/ACTIVE.md（下一个序号：${next + 1}）`,
    ].join('\n');
  }));
}

// ---------------------------------------------------------------- inbox status

function cmdInboxStatus(argv) {
  const { opts, positional } = parseArgs(argv, ['project', 'role', 'state', 'note']);
  if (positional.length !== 1) usage('inbox status 的写法：inbox status --project <目录> --role <收件角色> <编号> --state <pending|in-progress|resolved|returned> [--note <说明>]');
  const project = resolveProject(opts.project);
  const role = roleArg(opts.role, '--role');
  const number = numberArg(positional[0]);
  const state = opts.state === undefined || opts.state === true ? '' : String(opts.state);
  if (!(state in STATE_LABELS)) {
    usage(`inbox status 需要用 --state 指定新状态，只能是 pending（待处理）、in-progress（处理中）、resolved（已解决）、returned（已退回），收到的是「${state}」。`);
  }
  const note = opts.note === undefined || opts.note === true ? '' : singleLine(opts.note, '--note', { max: NOTE_MAX });
  requireInitialized(project);
  requireRoleDir(project, role);

  withProjectLock(project, 'inbox status', () => runTx((tx) => {
    const label = `roles/${role}/inbox`;
    const { inbox, archive } = inboxPaths(project, role);
    if (!guardDir(inbox, `${label} 目录`)) fail(`角色 ${role} 还没有交接区，没有任何交接单。`);
    const active = readActive(inbox, label);
    const { row, dirName, issueFile } = locateEntry(inbox, archive, active, number, label, '改状态');
    const issue = readIssue(issueFile, row, `${label}/${dirName}/ISSUE.md`);
    if (issue.state !== row.state) {
      fail(`${label}：ACTIVE.md 记的状态是「${row.state}」，${dirName}/ISSUE.md 里是「${issue.state}」，两处不一致；脚本不敢改，未改动任何文件，请手工核对统一后再试。`);
    }
    const current = STATE_KEYS.get(issue.state);
    if (!current) fail(`${dirName}/ISSUE.md 里的状态「${issue.state}」不认识，只能是待处理、处理中、已解决、已退回；未改动任何文件，请手工修好。`);
    const target = STATE_LABELS[state];
    if (TERMINAL_KEYS.has(current)) fail(`交接单 ${itemNumber(number)} 已经是「${issue.state}」，这是终态，不能再改成「${target}」。确实要重做，请重新提一张单。`);
    if (current === 'in-progress' && state === 'pending') fail(`交接单 ${itemNumber(number)} 已经是「处理中」，不能退回「待处理」；状态只往前走，有新情况用 --note 补充说明。`);
    if (current === state && !note) fail(`交接单 ${itemNumber(number)} 本来就是「${target}」，又没有用 --note 写说明，什么都不会改。`);
    if (TERMINAL_KEYS.has(state) && !note) fail(`把交接单 ${itemNumber(number)} 改成「${target}」必须用 --note 写清结果（做了什么、证据在哪里），脚本不会替你编一句。`);

    const record = `- ${localStamp()} ${target}${note ? `：${note}` : ''}`;
    tx.replace(issueFile, withRecord(withIssueState(issue, target), record));
    if (current !== state) tx.replace(active.file, withRowState(active, row, target));
    return [
      current === state
        ? `交接单 ${itemNumber(number)}（${row.title}）：仍是「${target}」，补了一条说明`
        : `交接单 ${itemNumber(number)}（${row.title}）：${issue.state} → ${target}`,
      `- 处理记录：${record.slice(2)}`,
      `- 已同步 .team/${label}/${dirName}/ISSUE.md${current === state ? '（状态没变，ACTIVE.md 不动）' : ` 和 .team/${label}/ACTIVE.md`}`,
    ].join('\n');
  }));
}

// ---------------------------------------------------------------- inbox archive

function cmdInboxArchive(argv) {
  const { opts, positional } = parseArgs(argv, ['project', 'role']);
  if (positional.length !== 1) usage('inbox archive 的写法：inbox archive --project <目录> --role <收件角色> <编号>');
  const project = resolveProject(opts.project);
  const role = roleArg(opts.role, '--role');
  const number = numberArg(positional[0]);
  requireInitialized(project);
  requireRoleDir(project, role);

  withProjectLock(project, 'inbox archive', () => runTx((tx) => {
    const label = `roles/${role}/inbox`;
    const { inbox, archive } = inboxPaths(project, role);
    if (!guardDir(inbox, `${label} 目录`)) fail(`角色 ${role} 还没有交接区，没有任何交接单。`);
    const active = readActive(inbox, label);
    const { row, dirName, itemDir, issueFile } = locateEntry(inbox, archive, active, number, label, '归档');
    const issue = readIssue(issueFile, row, `${label}/${dirName}/ISSUE.md`);
    if (issue.state !== row.state) {
      fail(`${label}：ACTIVE.md 记的状态是「${row.state}」，${dirName}/ISSUE.md 里是「${issue.state}」，两处不一致；脚本不敢归档，未改动任何文件，请手工核对统一后再试。`);
    }
    if (!TERMINAL_KEYS.has(STATE_KEYS.get(issue.state) ?? '')) {
      fail(`交接单 ${itemNumber(number)} 现在是「${issue.state}」，只有「已解决」或「已退回」的才能归档；请先用 crew inbox status 推进到终态并写清结果。`);
    }
    const month = localDate().slice(0, 7);
    if (!guardDir(archive, `${label}/archive 目录`)) {
      fs.mkdirSync(archive);
      tx.created.push(archive);
    }
    const monthDir = path.join(archive, month);
    if (!guardDir(monthDir, `${label}/archive/${month} 目录`)) {
      fs.mkdirSync(monthDir);
      tx.created.push(monthDir);
    }
    const target = path.join(monthDir, dirName);
    if (lstat(target)) fail(`${label}/archive/${month}/${dirName} 已经有了，脚本不覆盖旧档；未改动任何文件，请先核对。`);
    tx.move(itemDir, target);
    tx.replace(active.file, withoutRow(active, row));
    return [
      `已归档交接单 ${itemNumber(number)}（${row.title}，${issue.state}）：`,
      `- 整夹移到 .team/${label}/archive/${month}/${dirName}/（ISSUE.md、处理记录和附件原样保留）`,
      `- 已从 .team/${label}/ACTIVE.md 去掉这一行（下一个序号不变：${active.next}，编号不回收）`,
    ].join('\n');
  }));
}

// ---------------------------------------------------------------- role archive

function cmdRoleArchive(argv) {
  const { opts, positional } = parseArgs(argv, ['project']);
  if (positional.length !== 1) usage('role archive 的写法：role archive --project <目录> <角色名>');
  const slug = positional[0];
  validateSlug(slug);
  const project = resolveProject(opts.project);
  requireInitialized(project);
  const { roles, teamMd } = teamPaths(project);
  guardRolesDir(roles);

  withProjectLock(project, 'role archive', () => runTx((tx) => {
    const roleDir = path.join(roles, slug);
    if (!guardDir(roleDir, `角色目录 .team/roles/${slug}`)) fail(`.team/roles/${slug} 目录不存在，没有可归档的东西；未改动任何文件。`);
    // 先把名册和交接区的情况看清楚，任何一步不对都在搬目录之前停下
    const { text: teamText, rows } = readRoster(project);
    const open = openItems(project, slug);
    if (open.length) {
      fail(
        `角色 ${slug} 还有 ${open.length} 张没结案的交接单（${open.map((item) => `${itemNumber(item.number)} ${item.state}`).join('、')}），不能归档。` +
          '先用 crew inbox status 把它们推进到「已解决」或「已退回」并写清结果（不必急着 inbox archive，原记录会随角色一起搬走），再来归档角色。',
      );
    }
    const top = path.join(project, '.team', 'archive');
    const root = path.join(top, 'roles');
    if (!guardDir(top, '.team/archive 目录')) {
      fs.mkdirSync(top);
      tx.created.push(top);
    }
    if (!guardDir(root, '.team/archive/roles 目录')) {
      fs.mkdirSync(root);
      tx.created.push(root);
    }
    const month = localDate().slice(0, 7);
    const monthDir = path.join(root, month);
    if (!guardDir(monthDir, `.team/archive/roles/${month} 目录`)) {
      fs.mkdirSync(monthDir);
      tx.created.push(monthDir);
    }
    // 同一个月重复归档同名角色：用 -2、-3 序号，绝不覆盖旧档
    let name = slug;
    for (let n = 2; lstat(path.join(monthDir, name)); n += 1) name = `${slug}-${n}`;
    const target = path.join(monthDir, name);
    tx.move(roleDir, target);
    if (rows.some((row) => row.slug === slug)) {
      tx.replace(teamMd, replaceRegion(teamText, ROSTER_START, ROSTER_END, renderRoster(rows.filter((row) => row.slug !== slug))));
    }
    const title = rows.find((row) => row.slug === slug)?.title;
    return [
      `已归档角色 ${slug}${title ? `（${title}）` : ''}：`,
      `- 整个目录移到 .team/archive/roles/${month}/${name}/（ROLE.md、STATE.md、refs/、交接区等全部原样保留）`,
      rows.some((row) => row.slug === slug) ? '- 已从 .team/TEAM.md 名册去掉它' : '- 名册里本来就没有它，TEAM.md 没动',
      '- 速览要跟上就运行：crew brief --project <目录> --write',
    ].join('\n');
  }));
}

// ---------------------------------------------------------------- check：交接区与角色归档

// 交接区自检：只在角色目录下真的出现了 inbox/ 才检查，没有就不提（按需启用，不建也不报）
function checkInbox(inbox, label, problems, passed) {
  const stats = lstat(inbox);
  if (!stats) return false;
  if (stats.isSymbolicLink()) {
    problems.push(`${label} 是符号链接。`);
    return true;
  }
  if (!stats.isDirectory()) {
    problems.push(`${label} 不是目录。`);
    return true;
  }
  const before = problems.length;
  let active;
  try {
    active = readActive(inbox, label);
  } catch (error) {
    if (!(error instanceof CrewError)) throw error;
    problems.push(error.message.replace(/；未改动任何文件。/g, '。'));
    return true;
  }
  const where = new Map(); // 编号 → 出现在哪，用来查重
  const seen = (number, place) => {
    if (where.has(number)) problems.push(`${label} 里编号 ${itemNumber(number)} 重复：${where.get(number)}和${place}各有一份。`);
    else where.set(number, place);
  };
  const checkIssue = (issueFile, what, expected) => {
    const issueStats = lstat(issueFile);
    if (!issueStats) {
      problems.push(`${what} 缺少 ISSUE.md。`);
      return;
    }
    if (issueStats.isSymbolicLink()) {
      problems.push(`${what}/ISSUE.md 是符号链接。`);
      return;
    }
    if (!issueStats.isFile()) {
      problems.push(`${what}/ISSUE.md 不是普通文件。`);
      return;
    }
    const text = readText(issueFile);
    if (text.split(ISSUE_HEAD_START).length > 2) problems.push(`${what}/ISSUE.md 里出现了不止一处头部标记 ${ISSUE_HEAD_START}。`);
    let issue;
    try {
      issue = parseIssue(text, `${what}/ISSUE.md`);
    } catch (error) {
      if (!(error instanceof CrewError)) throw error;
      problems.push(error.message.replace(/；未改动任何文件。/g, '。'));
      return;
    }
    if (issue.number !== expected.number || issue.slug !== expected.slug) {
      problems.push(`${what}/ISSUE.md 头部写的是编号 ${itemNumber(issue.number)}、标识 ${issue.slug}，和目录名对不上。`);
    }
    const key = STATE_KEYS.get(issue.state);
    if (!key) problems.push(`${what}/ISSUE.md 里的状态「${issue.state}」不认识，只能是待处理、处理中、已解决、已退回。`);
    if (expected.state && issue.state !== expected.state) {
      problems.push(`${what} 的状态两处不一致：ACTIVE.md 写「${expected.state}」，ISSUE.md 写「${issue.state}」。`);
    }
    if (expected.archived && key && !TERMINAL_KEYS.has(key)) problems.push(`${what} 已经在归档里，状态却还是「${issue.state}」。`);
  };

  for (const row of active.rows) {
    if (!STATE_KEYS.has(row.state)) problems.push(`${label}/ACTIVE.md 里编号 ${itemNumber(row.number)} 的状态「${row.state}」不认识，只能是待处理、处理中、已解决、已退回。`);
    seen(row.number, 'ACTIVE.md 表格');
    const dirName = `${itemNumber(row.number)}-${row.slug}`;
    if (!lstat(path.join(inbox, dirName))) problems.push(`${label}：ACTIVE.md 里有编号 ${itemNumber(row.number)} 这一行，但目录 ${dirName}/ 不存在（断链）。`);
    else checkIssue(path.join(inbox, dirName, 'ISSUE.md'), `${label}/${dirName}`, { number: row.number, slug: row.slug, state: row.state });
  }
  for (const entry of fs.readdirSync(inbox, { withFileTypes: true })) {
    if (entry.name === 'ACTIVE.md' || entry.name === 'archive') continue;
    const what = `${label}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      problems.push(`${what} 是符号链接。`);
      continue;
    }
    if (!entry.isDirectory()) {
      problems.push(`${what} 不是目录（inbox/ 下只放 ACTIVE.md、archive/ 和「编号-标识」的交接单目录）。`);
      continue;
    }
    const match = ITEM_DIR_RE.exec(entry.name);
    if (!match) {
      problems.push(`${what} 的名字不是「编号-标识」的形态，例如 001-ep3-rough-cut。`);
      continue;
    }
    const number = Number(match[1]);
    const row = active.rows.find((item) => item.number === number);
    if (!row) {
      seen(number, `目录 ${entry.name}`);
      problems.push(`${what} 这个目录没有登记在 ACTIVE.md 里（上次提单可能没写完，或者是手工放进来的）。`);
      checkIssue(path.join(inbox, entry.name, 'ISSUE.md'), what, { number, slug: match[2] });
    } else if (row.slug !== match[2]) {
      problems.push(`${what}：ACTIVE.md 里编号 ${itemNumber(number)} 的标识是「${row.slug}」，目录名却是「${entry.name}」。`);
    }
  }

  let archived = 0;
  const archive = path.join(inbox, 'archive');
  const archiveStats = lstat(archive);
  if (archiveStats && archiveStats.isSymbolicLink()) problems.push(`${label}/archive 是符号链接。`);
  else if (archiveStats && !archiveStats.isDirectory()) problems.push(`${label}/archive 不是目录。`);
  else if (archiveStats) {
    for (const month of fs.readdirSync(archive, { withFileTypes: true })) {
      const what = `${label}/archive/${month.name}`;
      if (month.isSymbolicLink()) {
        problems.push(`${what} 是符号链接。`);
        continue;
      }
      if (!month.isDirectory()) {
        problems.push(`${what} 不是目录（archive/ 下只放 YYYY-MM 月份目录）。`);
        continue;
      }
      if (!MONTH_RE.test(month.name)) problems.push(`${what} 这个归档月份目录的名字不对，应是 YYYY-MM，例如 2026-11。`);
      for (const item of fs.readdirSync(path.join(archive, month.name), { withFileTypes: true })) {
        const itemWhat = `${what}/${item.name}`;
        if (item.isSymbolicLink()) {
          problems.push(`${itemWhat} 是符号链接。`);
          continue;
        }
        if (!item.isDirectory()) {
          problems.push(`${itemWhat} 不是目录（月份目录下只放「编号-标识」的交接单目录）。`);
          continue;
        }
        const match = ITEM_DIR_RE.exec(item.name);
        if (!match) {
          problems.push(`${itemWhat} 的名字不是「编号-标识」的形态。`);
          continue;
        }
        archived += 1;
        seen(Number(match[1]), `归档目录 ${month.name}/${item.name}`);
        checkIssue(path.join(archive, month.name, item.name, 'ISSUE.md'), itemWhat, { number: Number(match[1]), slug: match[2], archived: true });
      }
    }
  }

  const max = Math.max(0, ...where.keys());
  if (active.next <= max) problems.push(`${label} 的「下一个序号」是 ${active.next}，不比已经用过的编号 ${max} 大，再提单会撞号；请手工把 ACTIVE.md 里那一行改成 ${max + 1}。`);
  passed.push(
    problems.length === before
      ? `- ${label}：未结 ${active.rows.length} 张，已归档 ${archived} 张，编号、目录与状态一致`
      : `- ${label}：未结 ${active.rows.length} 张，已归档 ${archived} 张（这一处发现 ${problems.length - before} 个问题，见下面）`,
  );
  return true;
}

// 归档角色的目录只看形态：.team/archive/roles/YYYY-MM/<角色名>[-N]/
function checkRoleArchive(team, problems, passed) {
  const top = path.join(team, 'archive');
  const topStats = lstat(top);
  if (!topStats) return;
  if (topStats.isSymbolicLink()) {
    problems.push('.team/archive 是符号链接。');
    return;
  }
  if (!topStats.isDirectory()) {
    problems.push('.team/archive 不是目录。');
    return;
  }
  const root = path.join(top, 'roles');
  const stats = lstat(root);
  if (!stats) return;
  if (stats.isSymbolicLink()) {
    problems.push('.team/archive/roles 是符号链接。');
    return;
  }
  if (!stats.isDirectory()) {
    problems.push('.team/archive/roles 不是目录。');
    return;
  }
  const names = [];
  for (const month of fs.readdirSync(root, { withFileTypes: true })) {
    const what = `.team/archive/roles/${month.name}`;
    if (month.isSymbolicLink()) {
      problems.push(`${what} 是符号链接。`);
      continue;
    }
    if (!month.isDirectory()) {
      problems.push(`${what} 不是目录（archive/roles/ 下只放 YYYY-MM 月份目录）。`);
      continue;
    }
    if (!MONTH_RE.test(month.name)) problems.push(`${what} 这个归档月份目录的名字不对，应是 YYYY-MM，例如 2026-11。`);
    for (const role of fs.readdirSync(path.join(root, month.name), { withFileTypes: true })) {
      if (role.isSymbolicLink()) {
        problems.push(`${what}/${role.name} 是符号链接。`);
        continue;
      }
      if (!role.isDirectory()) {
        problems.push(`${what}/${role.name} 不是目录（月份目录下只放归档的角色目录）。`);
        continue;
      }
      names.push(`${month.name}/${role.name}`);
    }
  }
  if (names.length) passed.push(`- 归档角色：${names.length} 个（${names.join('、')}）`);
}

// ---------------------------------------------------------------- 入口

// 入口是 async 的只因为便携模块按需动态加载：它要用本文件里的锁、回滚等现成工具，
// 而本文件顶层就调用 main()，静态互相 import 会在求值顺序上打结
async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command) {
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  try {
    if (command === 'help' || command === '--help' || command === '-h') {
      out(USAGE);
      return;
    }
    if (command === 'init') return cmdInit(rest);
    if (command === 'role') {
      const [sub, ...subRest] = rest;
      if (sub === 'add') return cmdRoleAdd(subRest);
      if (sub === 'list') return cmdRoleList(subRest);
      if (sub === 'archive') return cmdRoleArchive(subRest);
      return usage(`role 后面只支持 add、list 或 archive，收到的是「${sub ?? '（空）'}」。`);
    }
    if (command === 'inbox') {
      const [sub, ...subRest] = rest;
      if (sub === 'file') return cmdInboxFile(subRest);
      if (sub === 'status') return cmdInboxStatus(subRest);
      if (sub === 'archive') return cmdInboxArchive(subRest);
      return usage(`inbox 后面只支持 file、status 或 archive，收到的是「${sub ?? '（空）'}」。`);
    }
    if (command === 'brief') return cmdBrief(rest);
    if (command === 'check') return cmdCheck(rest);
    if (command === 'export' || command === 'import' || command === 'craft-pack') {
      const portable = await import('./crew-portable.mjs');
      return portable.run(command, rest);
    }
    return usage(`不认识的子命令「${command}」。现在支持 init、role add/list/archive、brief、inbox file/status/archive、check、export、import、craft-pack export/import。`);
  } catch (error) {
    if (error instanceof CrewError) {
      note(`错误：${error.message}`);
      process.exitCode = 1;
      return;
    }
    if (error instanceof UsageError) {
      note(`用法错误：${error.message}\n\n${USAGE}`);
      process.exitCode = 2;
      return;
    }
    note(`错误：脚本遇到没预料到的情况，没有继续执行。\n${error && error.stack ? error.stack : error}`);
    process.exitCode = 1;
  }
}

main();

// 给便携包模块（crew-portable.mjs）用的现成工具：错误类型、参数解析、受控路径检查、名册读写、项目锁与失败回滚
export {
  CrewError, UsageError, fail, usage, out, note, fmt, parseArgs, assertNoPositional, resolveProject, lstat, guardNoSymlink,
  guardDir, guardPlainFile, guardRolesDir, teamPaths, requireInitialized, manifestProblems, readRoster, parseRoster, renderRoster,
  replaceRegion, ROSTER_START, ROSTER_END, withProjectLock, runTx, writeNew, writeAtomic, countCraft, roleArg, requireRoleDir,
  localDate, SLUG_RE, SCHEMA_VERSION, CRAFT_HARD_LIMIT, procStateOf,
};

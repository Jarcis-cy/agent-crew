#!/usr/bin/env node
// agent-crew 的本地管理脚本：零第三方依赖，只用 Node 24 自带模块。
// 本段支持的子命令：init、role add、role list、brief、check。
// 角色归档、交接单（inbox）、导入导出、手艺包仍是后续计划，这里不实现，也不假装检查。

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

const USAGE = `用法：node scripts/crew.mjs <子命令> [参数]

  init --project <目录> --name <项目名> [--domain <领域>] [--link-agents-md]
      在已有的项目目录里建队，只生成 .team/manifest.json、TEAM.md、BRIEF.md。
      重复执行不覆写已有内容、不改 project_id；传入的项目名或领域和已建的不一致会报冲突，什么都不改。
      --link-agents-md：在项目根 AGENTS.md 末尾追加两行速览引导，只追加一次，不动原有内容。

  role add --project <目录> <角色名> --title <岗位名称> --scope <职责范围>
      新增角色：只建 .team/roles/<角色名>/ROLE.md、STATE.md，并登记进 TEAM.md 名册。
      角色已存在时不覆盖旧文件，也不重复登记。

  role list --project <目录>
      列出 TEAM.md 名册里的角色。

  brief --project <目录> [--write]
      汇总项目速览。默认只打印不写文件；加 --write 才刷新 .team/BRIEF.md，并原样保留人工维护的核心红线区。

  check --project <目录>
      离线自检：manifest、名册与 roles/ 目录是否一致、BRIEF/STATE 体积、CRAFT 条数、FACTS 编号与日期。
      全部通过返回 0，有问题返回 1 并逐条列出。`;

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
  const body = regionText.endsWith('\n') ? regionText.slice(0, -1) : regionText;
  const replacement = body.split('\n').map((line) => (crlf ? `${line}\r` : line));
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
  const { opts, positional } = parseArgs(argv, ['project', 'name', 'domain', 'link-agents-md']);
  assertNoPositional(positional, 'init');
  const project = resolveProject(opts.project);
  const name = singleLine(opts.name, '--name', { max: NAME_MAX });
  const domain = opts.domain === undefined ? 'custom' : validToken(opts.domain, '--domain');
  const link = opts['link-agents-md'] === true;

  const { team, manifest, teamMd, brief } = teamPaths(project);
  if (link) {
    const agentsStats = guardNoSymlink(path.join(project, 'AGENTS.md'), '项目根 AGENTS.md');
    if (agentsStats && !agentsStats.isFile()) {
      fail('项目根 AGENTS.md 不是普通文件（是目录或其它特殊文件），没法在末尾追加两行速览引导；未改动任何文件。');
    }
  }
  const teamStats = guardNoSymlink(team, '.team 目录');
  if (teamStats && !teamStats.isDirectory()) fail(`.team 已存在但不是目录（${team}），脚本不会在里面建队；未改动任何文件。`);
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
    out(`「${name}」已经建过队（project_id：${existing.project_id}），这次没有改动任何文件。`);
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
    } catch (error) {
      rollback(created);
      throw error;
    }
    out(`已在 ${project} 建队：`);
    out(`- .team/manifest.json（project_id：${manifestData.project_id}）`);
    out('- .team/TEAM.md');
    out('- .team/BRIEF.md');
  }
  if (link) linkAgentsMd(project);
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

// 红线来源：FACTS.md 里带「【红线】」的事实在前，各角色 CRAFT.md 里标「★」的手艺在后
function collectRedLines(factsPath, rolesDir, roster) {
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
  for (const row of roster) {
    const craftPath = path.join(rolesDir, row.slug, 'CRAFT.md');
    const dirStats = guardNoSymlink(path.join(rolesDir, row.slug), `角色目录 .team/roles/${row.slug}`);
    if (!dirStats || !dirStats.isDirectory()) continue;
    const craftStats = guardNoSymlink(craftPath, `roles/${row.slug}/CRAFT.md`);
    if (!craftStats || !craftStats.isFile()) continue;
    for (const raw of toLines(readText(craftPath))) {
      const match = /^[-*+]\s+★\s*(.*)$/.exec(raw);
      if (match && match[1].trim()) lines.push(`【${row.title}的手艺】${match[1].trim()}`);
    }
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

function renderTodo(groups, count) {
  const parts = groups.map((group) => {
    const items = group.items.slice(0, count).map((item) => `- ${item}`).join('\n');
    return `### ${group.title}（\`${group.slug}\`）\n\n${items}\n`;
  });
  return `\n## 在办事项\n\n${parts.join('\n')}`;
}

function renderRed(lines) {
  return `\n## 避坑红线（自动汇总）\n\n${lines.map((line) => `- ${line}`).join('\n')}\n`;
}

// 固定部分（抬头、名册、人工红线区）必留。在办事项：k 从 5 往回减，每个角色取自己最前面的 min(k, 条数) 条，
// 直到放得下为止（条数少的角色不会拖累别人）；红线逐条尝试。都是整条进出，不压缩不截断。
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

  // 1) 在办事项：k 从 5 往回减，每个角色取自己最前面的 min(k, 条数) 条，放得下为止
  let count = 0;
  if (groups.length) {
    for (count = STATE_PICK; ; count -= 1) {
      const todo = count > 0 ? renderTodo(groups, count) : '';
      if (count === 0 || fits(todo)) {
        text += todo;
        break;
      }
    }
  }
  const shown = groups.reduce((sum, group) => sum + Math.min(count, group.items.length), 0);
  const total = groups.reduce((sum, group) => sum + group.items.length, 0);

  // 2) 红线：逐条尝试，内容优先于提示
  const kept = [];
  for (const line of redLines) {
    if (fits(renderRed([...kept, line]))) kept.push(line);
  }
  let rest = kept.length ? renderRed(kept) : '';
  const dropped = redLines.length - kept.length;

  // 3) 说明与占位（放得下才加）。有红线却没放下时绝不能写「暂无」
  if (dropped) {
    const notice = kept.length
      ? `\n（还有 ${dropped} 条红线因为 ${fmt(BRIEF_LIMIT)} 字上限没放进来，完整内容见 FACTS.md 和各角色的 CRAFT.md。）\n`
      : `\n## 避坑红线（自动汇总）\n\n（还有 ${dropped} 条红线因为 ${fmt(BRIEF_LIMIT)} 字上限没放进来，完整内容见 FACTS.md 和各角色的 CRAFT.md。）\n`;
    if (fits(rest + notice)) rest += notice;
  } else if (!redLines.length && fits(rest + BRIEF_RED_PLACEHOLDER)) {
    rest += BRIEF_RED_PLACEHOLDER;
  }
  if (shown < total) {
    const notice = count > 0
      ? `\n（篇幅有限，每个角色最多放了最前面的 ${count} 条，其余看各自的 STATE.md。）\n`
      : `\n## 在办事项\n\n（各角色的在办事项因为 ${fmt(BRIEF_LIMIT)} 字上限一条都没放进来，完整内容看各自的 STATE.md。）\n`;
    if (fits(notice + rest)) text += notice;
  } else if (!groups.length && fits(BRIEF_TODO_PLACEHOLDER + rest)) {
    text += BRIEF_TODO_PLACEHOLDER;
  }
  return text + rest;
}

function cmdBrief(argv) {
  const { opts, positional } = parseArgs(argv, ['project', 'write']);
  assertNoPositional(positional, 'brief');
  const project = resolveProject(opts.project);
  const manifest = requireInitialized(project);
  const write = opts.write === true;
  const { brief, facts, roles } = teamPaths(project);
  guardRolesDir(roles); // 读任何角色的 STATE/CRAFT 之前先守住 roles
  const { text: teamText, rows } = readRoster(project);
  const manual = readManualRegion(brief);
  const groups = collectStateGroups(roles, rows);
  const redLines = collectRedLines(facts, roles, rows);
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
  const { team, manifest, teamMd, brief, facts, roles } = teamPaths(project);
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

// ---------------------------------------------------------------- 入口

function main() {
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
      return usage(`role 后面只支持 add 或 list，收到的是「${sub ?? '（空）'}」。`);
    }
    if (command === 'brief') return cmdBrief(rest);
    if (command === 'check') return cmdCheck(rest);
    return usage(`不认识的子命令「${command}」。本段只支持 init、role add、role list、brief、check。`);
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

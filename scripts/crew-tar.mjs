// agent-crew 便携包的归档编解码：tar（POSIX ustar）+ gzip 的最小子集，只用 Node 内建模块。
// 这个文件不碰文件系统、不打印任何内容：写只写普通文件和目录；读只认同样的子集，
// 绝对路径、..、链接、重复条目、其它类型、坏校验和、超大或看不懂的输入一律抛 ArchiveError。
// 写包和读包共用同一份预算（budget）：写出来的包自己一定读得回，超了在写之前就拒绝。
// 写出来的包用系统 tar 能直接列出和解开（只是方便人查看，脚本运行不依赖 tar）。

import zlib from 'node:zlib';

const BLOCK = 512;
const RECORD = 10240; // 传统 tar 的记录大小，补齐只是让常见 tar 工具读着顺眼
const MiB = 1024 * 1024;
export const MAX_FILE_BYTES = 8 * MiB; // 单个文件条目的内容
export const MAX_TOTAL_BYTES = 64 * MiB; // 所有文件条目的内容合计
export const MAX_ENTRIES = 5000; // tar 成员总数：清单 crew-package.json 和 .team 根目录都算
export const MAX_MANIFEST_BYTES = 2 * MiB; // 清单 crew-package.json 自身
const MAX_PATH_BYTES = 255; // ustar 头 prefix 155 + name 100 能放下的最长路径
const EMPTY = Buffer.alloc(0);

export class ArchiveError extends Error {}

function bad(message) {
  throw new ArchiveError(message);
}

// 报错里提到包里的路径时用的样子：控制字符换成 ?、最多 60 个字，不把看不懂的字节原样吐到终端上
const shown = (value) => [...String(value).replace(/[\u0000-\u001f\u007f]/g, '?')].slice(0, 60).join('');

// 写包和读包共用的预算。解压后的上限按最坏情况算：每个成员一个 512 字节的头、每个文件内容补齐到 512、
// 结束标记两个块、再补齐到 10240 的记录。这样一个合法的包解压后一定放得下，超了就一定不合法。
// 不传 limits 就是默认值；测试可以传入按同一公式缩小的一套数字，在同进程里证明边界。
export function budget(limits = {}) {
  const maxEntries = limits.maxEntries ?? MAX_ENTRIES;
  const maxFileBytes = limits.maxFileBytes ?? MAX_FILE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const maxTarBytes = BLOCK * maxEntries + maxTotalBytes + (BLOCK - 1) * maxEntries + BLOCK * 2 + (RECORD - 1);
  return { maxEntries, maxFileBytes, maxTotalBytes, maxTarBytes, maxPackageBytes: maxTarBytes + MiB };
}

// 超过 100 字节的路径必须能在某个斜杠处拆成 prefix（≤155 字节）加 name（≤100 字节），否则 ustar 头放不下
function fitsUstar(value) {
  if (Buffer.byteLength(value) <= 100) return true;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] !== '/') continue;
    if (Buffer.byteLength(value.slice(0, i)) <= 155 && Buffer.byteLength(value.slice(i + 1)) <= 100) return true;
  }
  return false;
}

// 归档里的路径只用正斜杠、相对、每一段都是正常的目录名或文件名：
// 不能有绝对路径、..、空段、反斜杠、控制字符，也不用 Windows 不允许的字符和保留设备名，
// 这样同一个包在 Linux、macOS、Windows 上解出来都一样，也写不出 .team/ 之外
export function checkPath(value) {
  if (typeof value !== 'string' || !value) return '路径是空的';
  if (Buffer.byteLength(value) > MAX_PATH_BYTES) return `路径超过 ${MAX_PATH_BYTES} 字节`;
  if (/[\\\u0000-\u001f\u007f<>:"|?*]/.test(value)) return '路径里有不能用的字符（反斜杠、控制字符或 <>:"|?*）';
  if (!fitsUstar(value)) return '超过 100 字节的路径要能拆成不超过 155 字节的目录部分加不超过 100 字节的文件名（有一段目录名或文件名太长）';
  for (const part of value.split('/')) {
    if (!part) return '路径里有空的目录名（开头或结尾的斜杠、连续两个斜杠）';
    if (part === '.' || part === '..') return '路径里有 . 或 ..';
    if (/[. ]$/.test(part)) return '目录或文件名以点或空格结尾';
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) return '目录或文件名是系统保留的名字';
  }
  return null;
}

// ---------------------------------------------------------------- 写

function octal(value, length) {
  const text = value.toString(8);
  if (text.length > length - 1) bad('数值太大，写不进 tar 头');
  return `${text.padStart(length - 1, '0')}\0`;
}

// 超过 100 字节的路径拆成 prefix（≤155）和 name（≤100）两段，在最后一个拆得开的斜杠处切开；checkPath 已保证拆得开
function splitName(full) {
  if (Buffer.byteLength(full) <= 100) return { name: full, prefix: '' };
  let cut = -1;
  for (let i = 0; i < full.length; i += 1) {
    if (full[i] !== '/') continue;
    if (Buffer.byteLength(full.slice(0, i)) <= 155 && Buffer.byteLength(full.slice(i + 1)) <= 100) cut = i;
  }
  if (cut < 0) bad(`路径「${shown(full)}」拆不进 tar 头的 prefix 和 name 两段`);
  return { name: full.slice(cut + 1), prefix: full.slice(0, cut) };
}

function header(entry, mtime) {
  const { name, prefix } = splitName(entry.path);
  const dir = entry.type === 'dir';
  const buf = Buffer.alloc(BLOCK);
  buf.write(name, 0, 100, 'utf8');
  buf.write(octal(dir ? 0o755 : 0o644, 8), 100, 8, 'latin1');
  buf.write(octal(0, 8), 108, 8, 'latin1');
  buf.write(octal(0, 8), 116, 8, 'latin1');
  buf.write(octal(dir ? 0 : entry.data.length, 12), 124, 12, 'latin1');
  buf.write(octal(mtime, 12), 136, 12, 'latin1');
  buf.write('        ', 148, 8, 'latin1'); // 校验和先放 8 个空格再算
  buf.write(dir ? '5' : '0', 156, 1, 'latin1');
  // linkname（157–256）留空：这里不写链接
  buf.write('ustar\0', 257, 6, 'latin1');
  buf.write('00', 263, 2, 'latin1');
  buf.write('crew', 265, 32, 'latin1');
  buf.write('crew', 297, 32, 'latin1');
  buf.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
  return buf;
}

// entries：[{ path, type: 'file' | 'dir', data?: Buffer }]，按路径排好序、父目录在子项之前。
// 成员数、单个文件、文件内容合计、tar 总长、压缩后总长都在写出之前按 budget 检查，超了不产出半个包
export function buildArchive(entries, mtime = Math.floor(Date.now() / 1000), limits) {
  const { maxEntries, maxFileBytes, maxTotalBytes, maxTarBytes, maxPackageBytes } = budget(limits);
  if (entries.length > maxEntries) bad(`成员有 ${entries.length} 个，超过上限 ${maxEntries} 个（清单和 .team 根目录都算在内）`);
  const blocks = [];
  let total = 0;
  for (const entry of entries) {
    const reason = checkPath(entry.path);
    if (reason) bad(`条目「${shown(entry.path)}」的路径不能用：${reason}`);
    if (entry.type === 'file') {
      if (entry.data.length > maxFileBytes) bad(`条目「${shown(entry.path)}」有 ${entry.data.length} 字节，超过单个文件上限 ${maxFileBytes} 字节`);
      total += entry.data.length;
      if (total > maxTotalBytes) bad(`包里的文件内容合计超过上限 ${maxTotalBytes} 字节`);
    }
    blocks.push(header(entry, mtime));
    if (entry.type !== 'file') continue;
    blocks.push(entry.data);
    const pad = (BLOCK - (entry.data.length % BLOCK)) % BLOCK;
    if (pad) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(BLOCK * 2)); // 结束标记：两个全零块
  let tar = Buffer.concat(blocks);
  const tail = (RECORD - (tar.length % RECORD)) % RECORD;
  if (tail) tar = Buffer.concat([tar, Buffer.alloc(tail)]);
  if (tar.length > maxTarBytes) bad(`tar 有 ${tar.length} 字节，超过上限 ${maxTarBytes} 字节`);
  const gz = zlib.gzipSync(tar, { level: 9 });
  if (gz.length > maxPackageBytes) bad(`压缩后仍有 ${gz.length} 字节，超过上限 ${maxPackageBytes} 字节`);
  return gz;
}

// ---------------------------------------------------------------- 读

const isZero = (block) => block.every((byte) => byte === 0);

// 读一段以 NUL 结尾的字段；必须是合法 UTF-8（解出来再编回去要一字不差）
function field(block, start, length) {
  const raw = block.subarray(start, start + length);
  const nul = raw.indexOf(0);
  const used = nul < 0 ? raw : raw.subarray(0, nul);
  const text = used.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(used)) bad('tar 头里的文件名不是合法的 UTF-8');
  return text;
}

function numeric(block, start, length, what, index) {
  const text = field(block, start, length).trim();
  if (!/^[0-7]{1,11}$/.test(text)) bad(`第 ${index} 个条目的${what}不是八进制数字`);
  return parseInt(text, 8);
}

export function parseArchive(gz, limits) {
  const { maxEntries, maxFileBytes, maxTotalBytes, maxTarBytes } = budget(limits);
  let tar;
  try {
    tar = zlib.gunzipSync(gz, { maxOutputLength: maxTarBytes });
  } catch (error) {
    bad(
      error.code === 'ERR_BUFFER_TOO_LARGE'
        ? `解压后超过 ${maxTarBytes} 字节的上限，脚本不处理这么大的包`
        : `不是能解压的 gzip 包（${error.message}）`,
    );
  }
  if (!tar.length || tar.length % BLOCK !== 0) bad('解压出来的 tar 长度不是 512 的整数倍，不是规范的 tar');

  const entries = [];
  const seen = new Set();
  let ended = false;
  let total = 0;
  let off = 0;
  while (off < tar.length) {
    const head = tar.subarray(off, off + BLOCK);
    if (isZero(head)) {
      if (off + BLOCK * 2 > tar.length || !isZero(tar.subarray(off + BLOCK, off + BLOCK * 2))) bad('tar 的结束标记不完整');
      if (!isZero(tar.subarray(off + BLOCK * 2))) bad('tar 结束标记之后还有多出来的内容');
      ended = true;
      break;
    }
    const index = entries.length + 1;
    if (index > maxEntries) bad(`包里的成员超过 ${maxEntries} 个`);
    const storedText = field(head, 148, 8).trim();
    if (!/^[0-7]+$/.test(storedText)) bad(`第 ${index} 个条目的校验和不是八进制数字`);
    const stored = parseInt(storedText, 8);
    let unsigned = 0;
    let signed = 0;
    for (let i = 0; i < BLOCK; i += 1) {
      const byte = i >= 148 && i < 156 ? 0x20 : head[i]; // 算校验和时这一段按 8 个空格算
      unsigned += byte;
      signed += byte < 128 ? byte : byte - 256;
    }
    if (stored !== unsigned && stored !== signed) bad(`第 ${index} 个条目的 tar 头校验和对不上（包损坏或被改过）`);
    if (head.toString('latin1', 257, 263) !== 'ustar\0' || head[263] !== 0x30 || head[264] !== 0x30) {
      bad(`第 ${index} 个条目不是 POSIX ustar 格式，脚本只认自己写出的这一种`);
    }
    const typeByte = head[156];
    if (typeByte !== 0x30 && typeByte !== 0x35) {
      const type = typeByte >= 0x20 && typeByte < 0x7f ? String.fromCharCode(typeByte) : `0x${typeByte.toString(16)}`;
      bad(`第 ${index} 个条目的类型是「${type}」：符号链接、硬链接、pax/GNU 扩展头、设备等一律不认，只收普通文件和目录`);
    }
    if (!isZero(head.subarray(157, 257))) bad(`第 ${index} 个条目带 linkname，脚本不收链接`);
    const prefix = field(head, 345, 155);
    const entryPath = prefix ? `${prefix}/${field(head, 0, 100)}` : field(head, 0, 100);
    const reason = checkPath(entryPath);
    if (reason) bad(`第 ${index} 个条目的路径不能用（${shown(entryPath)}）：${reason}`);
    if (seen.has(entryPath)) bad(`条目「${entryPath}」在包里出现了不止一次`);
    seen.add(entryPath);
    const size = numeric(head, 124, 12, '大小', index);
    const type = typeByte === 0x35 ? 'dir' : 'file';
    if (size > maxFileBytes) bad(`条目「${entryPath}」超过单个文件上限 ${maxFileBytes} 字节`);
    if (type === 'dir' && size !== 0) bad(`目录条目「${entryPath}」的大小应为 0`);
    const start = off + BLOCK;
    const end = start + size;
    if (end > tar.length) bad(`条目「${entryPath}」的数据不完整，tar 像是被截断了`);
    total += size;
    if (total > maxTotalBytes) bad(`包里的文件内容合计超过上限 ${maxTotalBytes} 字节`);
    entries.push({ path: entryPath, type, size, data: type === 'file' ? tar.subarray(start, end) : EMPTY });
    off = start + Math.ceil(size / BLOCK) * BLOCK;
  }
  if (!ended) bad('tar 没有结束标记，文件像是被截断了');

  // 每一级父目录都必须作为目录条目明确列出来（自己写出的包就是这样），导入时不替包补目录
  const dirs = new Set(entries.filter((entry) => entry.type === 'dir').map((entry) => entry.path));
  for (const entry of entries) {
    const parts = entry.path.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join('/');
      if (!dirs.has(parent)) bad(`条目「${entry.path}」的上级目录「${parent}」没有作为目录条目列出来`);
    }
  }
  return { entries };
}

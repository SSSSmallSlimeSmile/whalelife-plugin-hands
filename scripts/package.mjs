/*
 * 打包 hands 的 .wlpkg.gz。
 *
 * 格式与宿主 tools/build-community-package.mjs 一致：
 *   gzip( headerJSON + "\n" + 按 header.files 顺序拼接的文件内容 )
 *   header = { format: 1, files: [{ path, size, sha256 }] }
 *
 * 源目录 = 插件目录。排除运行产物与开发物：
 *   data/ .tmp/ scripts/ .git/ *.bak-* tsc 的产物
 * bin/tsc.cmd 是开发用的小工具，打进去无害，保留。
 *
 * 用法：node scripts/package.mjs <输出目录>
 */
import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { createGzip } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(process.argv[2] ?? join(root, 'dist'));
const DROP_DIRS = new Set(['data', '.tmp', 'scripts', 'test', 'docs', '.git', 'node_modules', '.artifacts', 'dist']);

function keep(rel) {
  const parts = rel.split('/');
  if (parts.some(p => p.startsWith('.'))) return false;
  const file = parts.at(-1);
  if (file.includes('.bak-')) return false;
  return true;
}

function walk(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? prefix + '/' + entry.name : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) { if (DROP_DIRS.has(entry.name)) continue; out.push(...walk(full, rel)); }
    else if (entry.isFile()) { if (keep(rel)) out.push(rel); }
    else throw Error('发行目录里有链接或特殊文件：' + rel);
  }
  return out.sort();
}

function digest(buf) { return createHash('sha256').update(buf).digest('hex'); }

const yaml = readFileSync(join(root, 'plugin.yaml'), 'utf8');
const id = /^id:\s*(.+)$/m.exec(yaml)?.[1]?.trim();
const version = /^version:\s*(.+)$/m.exec(yaml)?.[1]?.trim();
if (!id || !version) throw Error('plugin.yaml 缺 id 或 version');

const files = walk(root).map(rel => {
  const buf = readFileSync(join(root, rel));
  return { path: rel, size: buf.length, sha256: digest(buf), buf };
});
const header = { format: 1, files: files.map(({ path, size, sha256 }) => ({ path, size, sha256 })) };
const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');

mkdirSync(outDir, { recursive: true });
const name = id + '-' + version + '.wlpkg.gz';
const dest = join(outDir, name);

await pipeline(
  Readable.from([headerBuf, Buffer.from('\n'), ...files.map(f => f.buf)]),
  createGzip({ level: 9 }),
  createWriteStream(dest),
);

const stat = statSync(dest);
console.log(JSON.stringify({ ok: true, file: dest, bytes: stat.size, files: files.length, version }, null, 2));

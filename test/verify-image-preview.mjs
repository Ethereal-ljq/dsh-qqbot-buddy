// node test/verify-image-preview.mjs [已安装的插件目录]。只使用仓库示意图和合成动图。
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';

const root = await realpath(resolve(process.argv[2] ?? join(import.meta.dirname, '..')));
const preview = join(root, 'lib/qq/image-preview.js');
const sharp = createRequire(preview)('sharp');
const { renderReferenceSheet } = await import(pathToFileURL(preview));
const { fileReference } = await import(pathToFileURL(join(root, 'lib/qq/image-references.js')));

const art = fileURLToPath(new URL('../web/src/assets/buddy-dusk.svg', import.meta.url));
const images = await Promise.all([[590, 244], [796, 244], [760, 90], [0, 1140]].map(([left, width], i) =>
  sharp(art, { density: 144 }).extract({ left: left * 2, top: 0, width: width * 2, height: 396 })
    .toFormat(['jpeg', 'png', 'webp', 'jpeg'][i]).toBuffer()));
const refs = images.map((data, i) => ({ ref: i }));
const reads = [];
const attachments = { readImage: async ref => { reads.push(ref); return { data: images[ref] }; } };
assert.equal(await renderReferenceSheet([{ avatar: {} }, refs[1]], attachments), null);
assert.equal(await renderReferenceSheet([refs[0]], attachments), null);
assert.equal(reads.length, 0);
for (const n of [2,3,4]) {
  reads.length = 0;
  const sheet = await renderReferenceSheet(refs.slice(0,n), attachments);
  assert.deepEqual(reads, refs.slice(0,n).map(item => item.ref));
  const meta = await sharp(sheet).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.width, 756);
  assert.equal(meta.height, n === 4 ? 620 : 316);
  assert.equal(meta.exif, undefined);
  if (process.env.BUDDY_SHOTS) await writeFile(join(process.env.BUDDY_SHOTS, 'sheet-' + n + '.jpg'), sheet);
}
const dir = await mkdtemp(join(tmpdir(), 'buddy-preview-'));
try {
  // 两帧先红后蓝，验证实际提取首帧，并且以文件内容识别格式。
  const path = join(dir, 'fixture.jpg');
  await writeFile(path, Buffer.from('R0lGODlhAQABAIAAAExpcf8AACH/C05FVFNDQVBFMi4wAwEAAAAh+QQFDAAAACwAAAAAAQABAAACAkwBACH5BAUMAAAALAAAAAABAAEAgExpcQAA/wICTAEAOw==', 'base64'));
  const saved = await fileReference({saveImage: async image => image}, await realpath(dir), {path: await realpath(path)});
  assert.equal(saved.gifFrame, true);
  assert.equal(saved.ref.mediaType, 'image/png');
  assert.deepEqual([...await sharp(saved.ref.data).removeAlpha().raw().toBuffer()], [255, 0, 0]);
} finally {
  await rm(dir, {recursive: true, force: true});
}
console.log('Reference preview OK: 2/3/4, JPEG/PNG/WebP, GIF first frame, no avatar reads, sharp', sharp.versions.sharp);

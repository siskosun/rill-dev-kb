import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ATTACHMENT_UPLOAD_EXTS, publicAssetHref, sanitizeUploadFileName } from '../scripts/public-assets.ts';

export function writeUploadedFileToRepo({ repoDir, rawFileName, data, maxBytes = 20 * 1024 * 1024 }) {
  if (!Buffer.isBuffer(data) || data.length === 0) {
    throw Object.assign(new Error('上传文件内容为空'), { statusCode: 400 });
  }
  if (data.length > maxBytes) {
    throw Object.assign(new Error(`文件超过大小上限（最大 ${Math.floor(maxBytes / 1024 / 1024)}MB）`), { statusCode: 413 });
  }

  const cleanName = sanitizeUploadFileName(rawFileName || '');
  if (!cleanName) {
    throw Object.assign(new Error('文件名无效（请提供普通文件名）'), { statusCode: 400 });
  }
  const ext = path.extname(cleanName).toLowerCase();
  if (!ATTACHMENT_UPLOAD_EXTS.includes(ext)) {
    throw Object.assign(new Error(`不支持的文件类型 ${ext || '(无扩展名)'}，仅支持：${ATTACHMENT_UPLOAD_EXTS.join(', ')}`), { statusCode: 400 });
  }

  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  const dir = path.join(repoDir, 'docs', 'public', 'attachments');
  fs.mkdirSync(dir, { recursive: true });

  let finalName = cleanName;
  let reused = false;
  const firstPath = path.join(dir, finalName);
  if (fs.existsSync(firstPath)) {
    const existingSha = crypto.createHash('sha256').update(fs.readFileSync(firstPath)).digest('hex');
    if (existingSha === sha256) {
      reused = true;
    } else {
      finalName = `${cleanName.slice(0, cleanName.length - ext.length).slice(0, 70)}-${sha256.slice(0, 8)}${ext}`;
      const candidate = path.join(dir, finalName);
      if (fs.existsSync(candidate)) {
        reused = true;
      }
    }
  }

  const finalAbs = path.join(dir, finalName);
  const relToRepo = `docs/public/attachments/${finalName}`;
  if (!reused) {
    const tmp = path.join(dir, `.upload-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, finalAbs);
  }

  const relUrl = publicAssetHref(`attachments/${finalName}`, '/');
  const titleName = finalName;
  return {
    ok: true,
    reused,
    fileName: finalName,
    repoRelPath: relToRepo,
    relUrl,
    size: data.length,
    sha256,
    markdownSnippet: `[下载 ${titleName}](${relUrl})`,
  };
}

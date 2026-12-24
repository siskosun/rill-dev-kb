import fs from 'node:fs';
import path from 'node:path';

export function listDemoSlugs(root = process.cwd()) {
  const demosDir = path.join(root, 'demos');
  return fs
    .readdirSync(demosDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(demosDir, entry.name, 'index.html')))
    .map((entry) => entry.name)
    .sort();
}

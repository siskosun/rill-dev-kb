import { publicAssetHref, resolvePublicAssetRel } from './public-assets.ts';

interface AttachmentPluginOptions {
  publicDir: string;
  base?: string;
}

/**
 * 自定义 Rspress rehype 插件（仅 HTML 构建阶段由 Rspress 调用）：
 * 把 Markdown 链接中指向 docs/public/ 下真实存在的静态文件链接重写为带正确 base 的下载链接，
 * 配合 rspress.config.ts 中 markdown.link.checkDeadLinks.excludes 免除这类静态附件链接的死链误报。
 */
export function attachmentRehypePlugin(options: AttachmentPluginOptions) {
  const publicDir = options.publicDir;
  const base = options.base || '/';

  return function transform(tree: any) {
    const walk = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'element' && node.tagName === 'a' && node.properties && typeof node.properties.href === 'string') {
        const rel = resolvePublicAssetRel(node.properties.href, publicDir, base);
        if (rel) {
          node.properties.href = publicAssetHref(rel, base);
          node.properties.download = rel.split('/').pop();
        }
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) walk(child);
      }
    };
    walk(tree);
  };
}

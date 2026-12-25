import { useState } from 'react';
import { Link } from '@rspress/core/theme';
import catalogJson from '../../portal/catalog.json';
import { formatRelativeUpdate, type PortalCatalog, type PortalItem } from '../../theme/portal-shared.ts';
import './PortalHome.css';

function getCatalog(): PortalCatalog {
  return catalogJson as unknown as PortalCatalog;
}

/**
 * 主页顶部 Hero：页面 H1 由 Rspress 用 frontmatter title 原生渲染（避免双 H1），
 * 这里提供元信息行、管理入口按钮和 PandaWiki 风格的「内容摘要」灰框。
 */
export function PortalHero() {
  const { site, groups } = getCatalog();
  const allItems = groups.flatMap((g) => g.items);
  const pageCount = allItems.filter((i) => i.type === 'page').length;
  const linkCount = allItems.filter((i) => i.type === 'link').length;
  const latestIso = allItems
    .map((i) => i.updatedAt)
    .filter(Boolean)
    .sort()
    .at(-1) || new Date().toISOString();

  return (
    <header className="rill-portal-hero">
      <div className="rill-portal-hero__bar">
        <p className="rill-portal-hero__meta">
          {site.subtitle} · {formatRelativeUpdate(latestIso)} · {pageCount} 篇目录文档 · {linkCount} 个外部链接
        </p>
        <Link href="/admin" className="rill-btn rill-btn--dark">
          管理 / 编辑页面
        </Link>
      </div>
      <section className="rill-summary-box" aria-label="内容摘要">
        <h2 className="rill-summary-box__label">内容摘要</h2>
        <p className="rill-summary-box__text">{site.summary}</p>
      </section>
    </header>
  );
}

function EntryCard({ item }: { item: PortalItem }) {
  const isLink = item.type === 'link';
  const href = item.type === 'link' ? item.url : item.route;
  const metaText =
    item.type === 'link'
      ? `${safeHostname(item.url)} · 外部链接`
      : formatRelativeUpdate(item.updatedAt);

  return (
    <li className="rill-entry-card">
      <Link href={href} className="rill-entry-card__link">
        <div className="rill-entry-card__head">
          <span className="rill-entry-card__emoji" aria-hidden="true">{item.emoji}</span>
          <span className="rill-entry-card__title">{item.title}</span>
          {isLink ? <span className="rill-badge rill-badge--link">外链</span> : null}
        </div>
        <p className="rill-entry-card__summary">{item.summary || '点击查看详细内容。'}</p>
        <div className="rill-entry-card__meta">
          <span className="rill-entry-card__meta-text">{metaText}</span>
          <span className="rill-entry-card__arrow" aria-hidden="true">{isLink ? '↗' : '→'}</span>
        </div>
      </Link>
    </li>
  );
}

function safeHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '外部链接';
  }
}

export function PortalGroupGrid({ groupId, limit }: { groupId: string; limit?: number }) {
  const [expanded, setExpanded] = useState(false);
  const group = getCatalog().groups.find((g) => g.id === groupId);
  if (!group || group.items.length === 0) return null;
  const hasLimit = typeof limit === 'number' && limit > 0 && group.items.length > limit;
  const visibleItems = hasLimit && !expanded ? group.items.slice(0, limit) : group.items;
  return (
    <div className="rill-group-block">
      <ul className="rill-card-grid" aria-label={`${group.title} 条目列表`}>
        {visibleItems.map((item) => (
          <EntryCard key={item.type === 'link' ? item.id : item.slug} item={item} />
        ))}
      </ul>
      {hasLimit ? (
        <div className="rill-group-more-wrap">
          <button
            type="button"
            className="rill-group-more"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded
              ? '收起列表 ↑'
              : `查看全部 ${group.items.length} 篇（展开剩余 ${group.items.length - (limit as number)} 篇）→`}
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function PortalApiSummary() {
  return (
    <div className="rill-api-banner">
      <div className="rill-api-banner__text">
        <strong>组件 API 类型文档（自动生成）</strong>
        <p>由仓库中 components/*.ts 的源码注释经 TypeDoc 构建生成，随代码自动更新，不在目录配置中手改。</p>
      </div>
      <Link href="/api/" className="rill-btn rill-btn--light">
        查看 API 参考 →
      </Link>
    </div>
  );
}

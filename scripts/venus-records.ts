import type { PortalCatalog, PortalPageItem } from '../theme/portal-shared.ts';
import { extractBodyForEditor } from '../theme/portal-shared.ts';

const mergedSummary = '已合并，请查看保留页。';
const guides = new Set(['venus-home', 'venus-maintenance', 'venus-market-home']);
const states: Record<string, Set<string>> = {
  经验: new Set(['现行', '待确认', '历史', '已合并']),
  项目: new Set(['进行中', '已完成', '已停止', '已合并']),
  市场分析: new Set(['现行', '待确认', '历史', '已合并']),
};

type Entry = { item: PortalPageItem; kind: string; topic: string; state: string; target?: string };

function norm(s: string): string {
  return s.normalize('NFKC').toLocaleLowerCase('zh').replace(/[\p{P}\p{Z}\s]/gu, '');
}

// 文件正文而非第二份台账；只识别首部固定记录字段，不误读代码示例。
function fields(raw: string, item: PortalPageItem, problems: string[]): Entry | null {
  const lines = extractBodyForEditor(raw).split(/\r?\n/).filter((l) => l.trim());
  const values = ['类型', '主题', '状态', '来源'].map((key, i) => {
    const m = new RegExp('^- ' + key + '[:：]\\s*(.+)$').exec(lines[i] || '');
    if (!m || !m[1].trim()) problems.push(item.slug + ' 缺少首部字段「' + key + '」');
    return m?.[1].trim() || '';
  });
  const [kind, topic, state, source] = values;
  if (!kind || !topic || !state || !source) return null;
  if (!Object.hasOwn(states, kind) || !states[kind].has(state)) {
    problems.push(item.slug + ' 的类型或状态不合法');
    return null;
  }
  const prefix = kind === '经验' ? 'venus-exp-' : kind === '项目' ? 'venus-project-' : 'venus-market-';
  if (!item.slug.startsWith(prefix)) {
    problems.push(item.slug + ' 的 slug 与类型不匹配');
  }
  if (!norm(topic)) problems.push(item.slug + ' 的主题不能为空');
  let target: string | undefined;
  if (state === '已合并') {
    const m = /^- 转至[:：]\s*\[[^\]]+\]\((\/venus\/(?:market\/)?[a-z0-9-]+)\)\s*$/.exec(lines[4] || '');
    if (!m) problems.push(item.slug + ' 已合并记录须有直达目标链接「转至」');
    else target = m[1];
    // 合并页只是旧地址/旧术语的短入口，不能在检索结果再次传播旧做法。
    const frontmatter = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
    const rawLines = (frontmatter ? raw.slice(frontmatter[0].length) : raw).trim().split(/\r?\n/).filter((l) => l.trim());
    const reason = /^合并日期：\d{4}-\d{2}-\d{2}。原因：[^<>\r\n]{1,120}$/.test(rawLines[5] || '');
    if (rawLines.length !== 6 || !reason) {
      problems.push(item.slug + ' 合并页只保留四行元信息、转至链接与一行合并日期/原因，不保留旧正文');
    }
    if (item.summary !== mergedSummary || !frontmatter?.[1].split(/\r?\n/).includes('description: ' + JSON.stringify(mergedSummary))) {
      problems.push(item.slug + ' 合并页摘要必须更新为「' + mergedSummary + '」，避免首页继续显示旧做法');
    }
  }
  return { item, kind, topic, state, target };
}

export function checkVenusRecords(catalog: PortalCatalog, read: (item: PortalPageItem) => string): string[] {
  const problems: string[] = [];
  const records: Entry[] = [];
  for (const group of catalog.groups) {
    for (const item of group.items) {
      if (item.type !== 'page') continue;
      const inVenus = group.id === 'venus' || group.id === 'venus-market';
      const expectedGroup = item.slug.startsWith('venus-market-') ? 'venus-market' : item.slug.startsWith('venus-') ? 'venus' : null;
      if (expectedGroup ? expectedGroup !== group.id : inVenus) {
        problems.push(item.slug + ' 不可跨 Venus 分组或复用 Venus 前缀');
        continue;
      }
      if (!inVenus || guides.has(item.slug)) continue;
      try {
        const entry = fields(read(item), item, problems);
        if (entry) records.push(entry);
      } catch {
        problems.push(item.slug + ' 的正文无法读取');
      }
    }
  }
  const seenTopics = new Map<string, Entry>();
  const seenTitles = new Map<string, Entry>();
  for (const entry of records) {
    if (entry.state === '已合并') {
      const target = records.find((r) => r.item.route === entry.target);
      if (!target || target === entry || target.kind !== entry.kind || target.state === '已合并') {
        problems.push(entry.item.slug + ' 合并目标必须为另一条同类非合并记录');
      }
      continue;
    }
    // 一主题一页（历史也保持同一身份）；不同条件放在同页，不生成平行现行结论。
    for (const [key, map, label] of [
      [entry.kind + ':' + norm(entry.topic), seenTopics, '主题'],
      [entry.kind + ':' + norm(entry.item.title), seenTitles, '标题'],
    ] as const) {
      const existing = map.get(key);
      if (existing) problems.push(entry.item.slug + ' 与 ' + existing.item.slug + ' 重复' + label + '，请原位更新或合并');
      else map.set(key, entry);
    }
  }
  return problems;
}

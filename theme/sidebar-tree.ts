import type { PortalCatalog, PortalGroup } from './portal-shared.ts';

export interface SidebarLinkEntry {
  text: string;
  link: string;
}

export interface SidebarGroupNode {
  text: string;
  collapsible: boolean;
  collapsed: boolean;
  link?: string;
  items: Array<SidebarLinkEntry | SidebarGroupNode>;
}

export const SIDEBAR_GROUP_COLLAPSE_ITEM_THRESHOLD = 10;

export function groupEntryRoute(group: PortalGroup): string | undefined {
  if (!group.dir) return undefined;
  const firstPage = group.items.find((i) => i.type === 'page');
  return firstPage && firstPage.type === 'page' ? firstPage.route : undefined;
}

export function findParentGroup(catalog: PortalCatalog, group: PortalGroup): PortalGroup | null {
  if (!group.dir) return null;
  let best: PortalGroup | null = null;
  for (const other of catalog.groups) {
    if (other.id === group.id || !other.dir) continue;
    if (group.dir.startsWith(`${other.dir}/`)) {
      if (!best || other.dir.length > (best.dir ? best.dir.length : 0)) best = other;
    }
  }
  return best;
}

export function buildSidebarGroupsFromCatalog(catalog: PortalCatalog): SidebarGroupNode[] {
  const parentIdOf = new Map<string, string | null>();
  for (const group of catalog.groups) {
    parentIdOf.set(group.id, findParentGroup(catalog, group)?.id ?? null);
  }

  const buildNode = (group: PortalGroup): SidebarGroupNode => {
    const children = catalog.groups.filter((other) => parentIdOf.get(other.id) === group.id);
    const items: Array<SidebarLinkEntry | SidebarGroupNode> = group.items.map((item) =>
      item.type === 'link'
        ? { text: `${item.emoji} ${item.title}`, link: item.url }
        : { text: `${item.emoji} ${item.title}`, link: item.route },
    );
    for (const child of children) items.push(buildNode(child));

    const link = groupEntryRoute(group);
    const collapsed = group.dir
      ? children.length > 0 || group.items.length > SIDEBAR_GROUP_COLLAPSE_ITEM_THRESHOLD
      : false;

    return {
      text: `${group.icon} ${group.title}`,
      collapsible: true,
      collapsed,
      ...(link ? { link } : {}),
      items,
    };
  };

  return catalog.groups
    .filter((group) => parentIdOf.get(group.id) === null)
    .map((group) => buildNode(group));
}

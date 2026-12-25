import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link } from '@rspress/core/theme';
import { normalizeImagePath } from '@rspress/core/runtime';
import catalogJson from '../../portal/catalog.json';
import {
  derivePortalFiles,
  extractBodyForEditor,
  extractFirstHttpUrl,
  formatRelativeUpdate,
  paginateItems,
  renderPageMarkdown,
  upsertLinkInCatalog,
  upsertPageInCatalog,
  validateHttpUrl,
  validateSlug,
  type PortalCatalog,
  type PortalItem,
} from '../../theme/portal-shared.ts';
import AgentTokenPanel from './AgentTokenPanel';
import './AdminApp.css';

interface FsWritable {
  write(data: string): Promise<void>;
  close(): Promise<void>;
}
interface FsFileHandleLike {
  getFile(): Promise<{ text(): Promise<string> }>;
  createWritable(): Promise<FsWritable>;
}
interface FsDirHandleLike {
  name: string;
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<FsDirHandleLike>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<FsFileHandleLike>;
}

type WriteMode = 'checking' | 'bridge' | 'fs' | 'export' | 'live';
type FilterKind = 'all' | 'page' | 'link';

const ADMIN_PAGE_SIZE = 50;

interface LiveSessionState {
  authenticated: boolean;
  isAdmin: boolean;
  marketCanEdit: boolean;
  userName: string;
  csrfToken: string;
  writeBlockedReason: string;
}

interface GitHealthSnapshot {
  gitSync?: {
    state?: string;
    running?: boolean;
    pending?: boolean;
    lastError?: string;
  };
  gitRepo?: {
    ahead: number;
    behind: number;
    clean: boolean;
    dirtyTracked?: string[];
    reconcileError?: string;
    backendRestartRecommended?: boolean;
  };
}

interface EditorSeed {
  kind: 'page' | 'link';
  isEdit: boolean;
  groupId: string;
  slug: string;
  id: string;
  title: string;
  emoji: string;
  summary: string;
  content: string;
  url: string;
  mdxWarn?: boolean;
}

interface SaveOutcome {
  files: Array<{ path: string; content: string }>;
  nextCatalog: PortalCatalog;
  item: PortalItem;
}

function initialCatalog(): PortalCatalog {
  return catalogJson as unknown as PortalCatalog;
}

async function writeFsFile(rootDir: FsDirHandleLike, relPath: string, content: string) {
  const parts = relPath.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) throw new Error(`非法相对路径: ${relPath}`);
  let dir = rootDir;
  for (let i = 0; i < parts.length - 1; i += 1) {
    dir = await dir.getDirectoryHandle(parts[i], { create: true });
  }
  const fileHandle = await dir.getFileHandle(parts[parts.length - 1], { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(content);
  await writable.close();
}

async function readFsFile(rootDir: FsDirHandleLike, relPath: string): Promise<string> {
  const parts = relPath.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) throw new Error(`非法相对路径: ${relPath}`);
  let dir = rootDir;
  for (let i = 0; i < parts.length - 1; i += 1) {
    dir = await dir.getDirectoryHandle(parts[i]);
  }
  const fileHandle = await dir.getFileHandle(parts[parts.length - 1]);
  const file = await fileHandle.getFile();
  return file.text();
}

function triggerDownload(relPath: string, content: string) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = relPath.split('/').pop() || 'file.txt';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export default function AdminApp() {
  const [catalog, setCatalog] = useState<PortalCatalog>(initialCatalog);
  const isDevRuntime = process.env.NODE_ENV === 'development';
  const basePrefix = useMemo(() => normalizeImagePath('/').replace(/\/+$/, ''), []);
  const [mode, setMode] = useState<WriteMode>(isDevRuntime ? 'checking' : 'export');
  const [liveSession, setLiveSession] = useState<LiveSessionState | null>(null);
  const [bridgeUrl, setBridgeUrl] = useState('http://127.0.0.1:4175');
  const [dirHandle, setDirHandle] = useState<FsDirHandleLike | null>(null);
  const [filterKind, setFilterKind] = useState<FilterKind>('all');
  const [groupFilter, setGroupFilter] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [pageIndex, setPageIndex] = useState(0);
  useEffect(() => {
    setPageIndex(0);
  }, [filterKind, groupFilter, query]);
  const [statusMsg, setStatusMsg] = useState(
    isDevRuntime
      ? '正在检测线上登录状态与本地编辑桥…'
      : '静态只读模式：可编辑并导出文件放入仓库；也可点上方「连接本地桥」（需本机已运行 npm run edit:bridge）或选择本地仓库文件夹直接写入。',
  );
  const [statusTone, setStatusTone] = useState<'info' | 'ok' | 'warn' | 'error'>('info');
  const [gitHealth, setGitHealth] = useState<GitHealthSnapshot | null>(null);
  const [viewRoute, setViewRoute] = useState<string | null>(null);
  const [exportFiles, setExportFiles] = useState<Array<{ path: string; content: string }>>([]);
  const [seed, setSeed] = useState<EditorSeed | null>(null);
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const triggerButtonRef = useRef<HTMLElement | null>(null);

  const bridgeBase = bridgeUrl.replace(/\/+$/, '');

  const applyLiveSessionData = useCallback((data: Record<string, any>) => {
    setMode('live');
    const nextLive: LiveSessionState = {
      authenticated: Boolean(data.authenticated),
      isAdmin: Boolean(data.isAdmin),
      marketCanEdit: Boolean(data.marketAccess?.canEdit),
      userName: data.user?.name || '',
      csrfToken: data.csrfToken || '',
      writeBlockedReason: data.writeBlockedReason || '',
    };
    setLiveSession(nextLive);
    setExportFiles([]);
    if (nextLive.isAdmin || nextLive.marketCanEdit) {
      setStatusTone('ok');
      setStatusMsg(
        nextLive.isAdmin
          ? `飞书管理员已登录（${nextLive.userName}）：正文/外链保存走快速构建，几秒即可发布上线；GitHub 在后台自动同步，无需等待（改代码/组件时才走完整构建）。`
          : `市场编辑已授权（${nextLive.userName}）：当前可编辑「市场分析」目录下的页面，保存同样走快速构建发布；其它分组为只读。`,
      );
      const adminApi = `${basePrefix}/api/admin/portal`;
      void fetch(adminApi, {
        credentials: 'same-origin',
        headers: { Accept: 'application/json', 'X-Wanba': 'admin' },
      })
        .then((r) => (r.ok && (r.headers.get('content-type') || '').includes('application/json') ? r.json() : null))
        .then((d) => {
          if (d?.catalog) setCatalog(d.catalog as PortalCatalog);
        })
        .catch(() => {});
    } else if (nextLive.authenticated) {
      setStatusTone('warn');
      setStatusMsg(`飞书已登录（${nextLive.userName}），当前为只读模式：${nextLive.writeBlockedReason || '仅管理员可编辑'}`);
    } else {
      setStatusTone('info');
      setStatusMsg('尚未登录飞书，请点击「使用飞书登录」完成认证后再编辑。');
    }
  }, [basePrefix]);

  const refreshLiveSession = useCallback(async (): Promise<boolean> => {
    try {
      const res = await fetch(`${basePrefix}/api/auth/session`, {
        credentials: 'same-origin',
      });
      const ct = res.headers.get('content-type') || '';
      if (!res.ok || !ct.includes('application/json')) return false;
      const data = await res.json();
      if (data?.mode !== 'live') return false;
      applyLiveSessionData(data);
      return true;
    } catch {
      return false;
    }
  }, [basePrefix, applyLiveSessionData]);

  useEffect(() => {
    if (mode !== 'live' || !liveSession?.isAdmin) {
      setGitHealth(null);
      return;
    }
    let cancelled = false;
    const load = async () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      try {
        const res = await fetch(`${basePrefix}/api/admin/status`, {
          credentials: 'same-origin',
          headers: { Accept: 'application/json' },
        });
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled && data?.ok) setGitHealth(data as GitHealthSnapshot);
      } catch {
        // 状态轮询失败保持上一次结果，不影响正常编辑
      }
    };
    void load();
    const timer = setInterval(() => void load(), 20_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [mode, liveSession?.isAdmin, basePrefix]);

  const probeBridge = useCallback(
    async (showMessage = false) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      try {
        const res = await fetch(`${bridgeBase}/api/health`, {
          signal: controller.signal,
          headers: { Accept: 'application/json' },
        });
        if (res.ok) {
          const data = await res.json();
          if (data?.service === 'rill-kb-edit-bridge') {
            setMode((prev) => (prev === 'live' ? prev : 'bridge'));
            const catRes = await fetch(`${bridgeBase}/api/portal`, { signal: controller.signal });
            if (catRes.ok) {
              const catData = await catRes.json();
              if (catData?.catalog) setCatalog(catData.catalog as PortalCatalog);
            }
            if (showMessage) {
              setStatusTone('ok');
              setStatusMsg(`已连接本地写入桥（${bridgeBase}）：点「保存」会直接写入本机知识库仓库源文件。`);
            }
            return;
          }
        }
      } catch {
        // 本地桥未启动时静默落入其他模式
      } finally {
        clearTimeout(timer);
      }
      setMode((prev) => {
        if (prev === 'bridge' || prev === 'checking') {
          if (prev === 'bridge') {
            setStatusTone('info');
            setStatusMsg('未检测到本地写入桥：可连接本地文件夹直接写文件，或导出文件放入仓库。');
          }
          return 'export';
        }
        return prev;
      });
      if (showMessage) {
        setStatusTone('warn');
        setStatusMsg(`未能连接到 ${bridgeBase}（请确认已运行 npm run edit:dev）。`);
      }
    },
    [bridgeBase],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const isLive = await refreshLiveSession();
      if (cancelled || isLive) return;
      if (process.env.NODE_ENV === 'development') {
        void probeBridge(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshLiveSession, probeBridge]);

  const handleLogout = async () => {
    try {
      await fetch(`${basePrefix}/auth/logout`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-Wanba': 'login',
          'X-Wanba-CSRF': liveSession?.csrfToken || '',
        },
        body: '{}',
      });
    } finally {
      window.location.href = `${basePrefix}/`;
    }
  };

  const canEditInLive = mode !== 'live' || Boolean(liveSession?.isAdmin || liveSession?.marketCanEdit);
  const isMarketOnlyEditor = mode === 'live' && Boolean(liveSession?.marketCanEdit) && !liveSession?.isAdmin;

  const chooseLocalFolder = async () => {
    const picker = (window as unknown as {
      showDirectoryPicker?: (opts: { mode: 'readwrite' }) => Promise<FsDirHandleLike>;
    }).showDirectoryPicker;
    if (!picker) {
      setStatusTone('warn');
      setStatusMsg('当前浏览器不支持 File System Access API（请用桌面 Chrome / Edge），可改用导出文件方式。');
      return;
    }
    try {
      const handle = await picker.call(window, { mode: 'readwrite' });
      setDirHandle(handle);
      setMode('fs');
      setStatusTone('ok');
      setStatusMsg(`已连接本地目录「${handle.name}」（请确认为 rill-dev-kb 根目录）。保存时会直接写入该目录下的 portal/catalog.json 与 docs/v1/。`);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setStatusTone('error');
      setStatusMsg(`选择文件夹失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const openCreatePage = () => {
    if (!canEditInLive) return;
    triggerButtonRef.current = document.activeElement as HTMLElement;
    const firstDirGroup = catalog.groups.find((g) => g.dir);
    setSeed({
      kind: 'page',
      isEdit: false,
      groupId: firstDirGroup?.id || 'guide',
      slug: '',
      id: '',
      title: '',
      emoji: '📄',
      summary: '',
      content: '## 概述\n\n在这里输入正文内容。\n\n## 参考链接\n\n- [链接名称](https://example.com)\n',
      url: '',
    });
  };

  const openCreateLink = () => {
    if (!canEditInLive || isMarketOnlyEditor) return;
    triggerButtonRef.current = document.activeElement as HTMLElement;
    const linkGroup = catalog.groups.find((g) => !g.dir) || catalog.groups[0];
    setSeed({
      kind: 'link',
      isEdit: false,
      groupId: linkGroup?.id || 'links',
      slug: '',
      id: '',
      title: '',
      emoji: '🔗',
      summary: '',
      content: '',
      url: 'https://',
    });
  };

  const openEditItem = async (groupId: string, item: PortalItem) => {
    if (!canEditInLive) {
      setStatusTone('warn');
      setStatusMsg(`当前为只读模式：${liveSession?.writeBlockedReason || '无编辑权限'}`);
      return;
    }
    triggerButtonRef.current = document.activeElement as HTMLElement;
    if (item.type === 'link') {
      setSeed({
        kind: 'link',
        isEdit: true,
        groupId,
        slug: '',
        id: item.id,
        title: item.title,
        emoji: item.emoji,
        summary: item.summary,
        content: '',
        url: item.url,
      });
      return;
    }

    setBusySlug(item.slug);
    try {
      let rawBody = '';
      let contentText = '';
      if (mode === 'live') {
        const res = await fetch(
          `${basePrefix}/api/admin/page?group=${encodeURIComponent(groupId)}&slug=${encodeURIComponent(item.slug)}`,
          {
            credentials: 'same-origin',
            headers: {
              Accept: 'application/json',
              'X-Wanba': 'admin',
              'X-Wanba-CSRF': liveSession?.csrfToken || '',
              'X-Rill-Editor': '1',
            },
          },
        );
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.ok) throw new Error(data?.error || `读取源文件失败（HTTP ${res.status}）`);
        contentText = data.page.content;
        rawBody = contentText;
      } else if (mode === 'bridge') {
        const res = await fetch(
          `${bridgeBase}/api/page?group=${encodeURIComponent(groupId)}&slug=${encodeURIComponent(item.slug)}`,
          { headers: { 'X-Rill-Editor': '1' } },
        );
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || '读取源文件失败');
        contentText = data.page.content;
        rawBody = contentText;
      } else if (mode === 'fs' && dirHandle) {
        rawBody = await readFsFile(dirHandle, `docs/v1/${item.file}`);
        contentText = extractBodyForEditor(rawBody);
      } else {
        const res = await fetch(normalizeImagePath(`${item.route}.md`));
        if (!res.ok) throw new Error(`拉取页面文本失败（HTTP ${res.status}）`);
        rawBody = await res.text();
        contentText = extractBodyForEditor(rawBody);
      }
      setSeed({
        kind: 'page',
        isEdit: true,
        groupId,
        slug: item.slug,
        id: '',
        title: item.title,
        emoji: item.emoji,
        summary: item.summary,
        content: contentText,
        url: '',
        mdxWarn: item.file.endsWith('.mdx') && mode === 'export',
      });
    } catch (error) {
      setStatusTone('error');
      setStatusMsg(`加载页面内容失败: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusySlug(null);
    }
  };

  const handleSaveSeed = async (values: {
    kind: 'page' | 'link';
    isEdit: boolean;
    groupId: string;
    slug: string;
    id: string;
    title: string;
    emoji: string;
    summary: string;
    content: string;
    url: string;
  }): Promise<void> => {
    let outcome: SaveOutcome;
    if (values.kind === 'page') {
      const { catalog: next, item } = upsertPageInCatalog(catalog, {
        groupId: values.groupId,
        slug: values.slug,
        title: values.title,
        emoji: values.emoji,
        summary: values.summary,
      });
      const filesMap = new Map<string, string>();
      filesMap.set('portal/catalog.json', `${JSON.stringify(next, null, 2)}\n`);
      filesMap.set(`docs/v1/${item.file}`, renderPageMarkdown(item, values.content));
      for (const f of derivePortalFiles(next)) filesMap.set(f.path, f.content);
      outcome = {
        nextCatalog: next,
        item,
        files: [...filesMap.entries()].map(([path, content]) => ({ path, content })),
      };
    } else {
      const { catalog: next, item } = upsertLinkInCatalog(catalog, {
        groupId: values.groupId,
        id: values.isEdit ? values.id || undefined : undefined,
        title: values.title,
        url: values.url,
        emoji: values.emoji,
        summary: values.summary,
      });
      const filesMap = new Map<string, string>();
      filesMap.set('portal/catalog.json', `${JSON.stringify(next, null, 2)}\n`);
      for (const f of derivePortalFiles(next)) filesMap.set(f.path, f.content);
      outcome = {
        nextCatalog: next,
        item,
        files: [...filesMap.entries()].map(([path, content]) => ({ path, content })),
      };
    }

    setExportFiles([]);
    setViewRoute(null);

    if (mode === 'live') {
      const res = await fetch(`${basePrefix}/api/admin/save`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-Wanba': 'admin',
          'X-Wanba-CSRF': liveSession?.csrfToken || '',
          'X-Rill-Editor': '1',
        },
        body: JSON.stringify({
          kind: values.kind,
          groupId: values.groupId,
          slug: values.slug,
          id: values.id || undefined,
          title: values.title,
          emoji: values.emoji,
          summary: values.summary,
          url: values.url,
          content: values.content,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        const prefix = data?.savedToGit && data?.published === false ? '（源文件已保存，线上仍保持旧版本）' : '';
        throw new Error(`${prefix}${data?.error || `保存失败（HTTP ${res.status}）`}`);
      }
      if (data?.catalog) setCatalog(data.catalog as PortalCatalog);
      else setCatalog(outcome.nextCatalog);
      const warnings: string[] = Array.isArray(data?.warnings) ? data.warnings : [];
      setStatusTone(warnings.length ? 'warn' : 'ok');
      setStatusMsg(`${data?.message || '已保存并发布。'}${warnings.length ? ` 注意：${warnings.join('；')}` : ''}`);
      if (values.kind === 'page' && outcome.item.type === 'page') {
        setViewRoute(outcome.item.route);
      }
      setSeed(null);
      return;
    }

    if (mode === 'bridge') {
      const res = await fetch(`${bridgeBase}/api/save`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Rill-Editor': '1',
        },
        body: JSON.stringify({
          kind: values.kind,
          groupId: values.groupId,
          slug: values.slug,
          id: values.id || undefined,
          title: values.title,
          emoji: values.emoji,
          summary: values.summary,
          url: values.url,
          content: values.content,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `写入失败（HTTP ${res.status}）`);
      setCatalog(data.catalog as PortalCatalog);
      setStatusTone('ok');
      const filesList = (data.writtenFiles as string[]) || [];
      setStatusMsg(
        `已保存并写入仓库源文件（共更新 ${filesList.length} 个文件）：${filesList.join('、')}。若本地 dev 正在运行会自动刷新；生产预览需重新 npm run build。`,
      );
      if (values.kind === 'page') setViewRoute(outcome.item.type === 'page' ? outcome.item.route : null);
      setSeed(null);
      return;
    }

    if (mode === 'fs' && dirHandle) {
      for (const f of outcome.files) {
        await writeFsFile(dirHandle, f.path, f.content);
      }
      setCatalog(outcome.nextCatalog);
      setStatusTone('ok');
      setStatusMsg(
        `已通过浏览器直接写入所选文件夹「${dirHandle.name}」的 ${outcome.files.length} 个源文件。若本地正运行 npm run dev 会自动刷新；线上/静态站需重新构建后生效。`,
      );
      if (outcome.item.type === 'page') setViewRoute(outcome.item.route);
      setSeed(null);
      return;
    }

    setCatalog(outcome.nextCatalog);
    setExportFiles(outcome.files);
    setStatusTone('warn');
    setStatusMsg(
      '当前为纯静态只读模式：已更新下方列表预览并生成变更文件，但尚未写入仓库。请点击下方「下载文件」保存后按标注路径放入仓库，再运行 npm run verify。',
    );
    setSeed(null);
  };

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const result: Array<{ groupId: string; groupTitle: string; item: PortalItem }> = [];
    for (const group of catalog.groups) {
      if (groupFilter !== 'all' && group.id !== groupFilter) continue;
      for (const item of group.items) {
        if (filterKind !== 'all' && item.type !== filterKind) continue;
        if (q) {
          const hay = `${item.title} ${item.summary} ${item.type === 'link' ? item.url : item.slug}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        result.push({ groupId: group.id, groupTitle: group.title, item });
      }
    }
    return result;
  }, [catalog, filterKind, groupFilter, query]);

  const pagination = useMemo(() => paginateItems(rows, pageIndex, ADMIN_PAGE_SIZE), [rows, pageIndex]);
  const pagedRows = pagination.pageItems;

  const counts = useMemo(() => {
    const all = catalog.groups.flatMap((g) => g.items);
    return {
      all: all.length,
      page: all.filter((i) => i.type === 'page').length,
      link: all.filter((i) => i.type === 'link').length,
    };
  }, [catalog]);

  const modeLabel: Record<WriteMode, string> = {
    checking: '检测中',
    live: liveSession?.isAdmin
      ? `飞书在线管理（${liveSession.userName}）`
      : liveSession?.marketCanEdit
        ? `市场在线编辑（${liveSession.userName}）`
        : liveSession?.authenticated
          ? '飞书员工只读模式'
          : '飞书登录（未登录）',
    bridge: '本地桥已连接（保存直写仓库）',
    fs: dirHandle ? `已授权文件夹：${dirHandle.name}` : '本地文件夹写入',
    export: '静态只读模式（导出文件）',
  };

  return (
    <div className="rill-admin" data-write-mode={mode}>
      <div className="rill-admin__shell">
        <aside className="rill-admin__rail" aria-label="管理导航">
          <div className="rill-admin__rail-brand">Rill 管理台</div>
          <div className="rill-admin__rail-group" role="group" aria-label="条目筛选">
            <button
              type="button"
              className={`rill-admin__rail-btn${filterKind === 'all' ? ' is-active' : ''}`}
              aria-pressed={filterKind === 'all'}
              onClick={() => setFilterKind('all')}
            >
              <span aria-hidden="true">📚</span> 全部目录 <span className="rill-admin__count">{counts.all}</span>
            </button>
            <button
              type="button"
              className={`rill-admin__rail-btn${filterKind === 'page' ? ' is-active' : ''}`}
              aria-pressed={filterKind === 'page'}
              onClick={() => setFilterKind('page')}
            >
              <span aria-hidden="true">📄</span> 文档页面 <span className="rill-admin__count">{counts.page}</span>
            </button>
            <button
              type="button"
              className={`rill-admin__rail-btn${filterKind === 'link' ? ' is-active' : ''}`}
              aria-pressed={filterKind === 'link'}
              onClick={() => setFilterKind('link')}
            >
              <span aria-hidden="true">🔗</span> 外部链接 <span className="rill-admin__count">{counts.link}</span>
            </button>
          </div>
          <div className="rill-admin__rail-divider" />
          <div className="rill-admin__rail-links">
            <Link href="/">← 返回知识库主页</Link>
            <Link href="/guide/skills">Agent 编辑说明</Link>
            <a href="https://agentskills.io/" target="_blank" rel="noreferrer">Skills 规范 ↗</a>
          </div>
          <div className="rill-admin__agent-tip">
            <strong>AI Agent 编辑</strong>
            <p>直接调用 <code>node scripts/portal.mjs</code> 或 <code>rill-kb-edit</code> Skill，写入同一批 Git 源文件。</p>
          </div>
        </aside>

        <section className="rill-admin__main" aria-label="目录与页面管理">
          <div className="rill-admin__breadcrumb">巴吉度知识库 <span aria-hidden="true">›</span> 内容管理</div>

          <div className="rill-admin__status-card">
            <div className="rill-admin__mode-line">
              <span className={`rill-status-dot rill-status-dot--${statusTone}`} aria-hidden="true" />
              <strong>{modeLabel[mode]}</strong>
            </div>
            {mode === 'live' ? (
              <div className="rill-admin__conn-row">
                {liveSession?.authenticated ? (
                  <>
                    <span>
                      飞书账号：<strong>{liveSession.userName}</strong>（{liveSession.isAdmin ? '管理员，可编辑' : liveSession.marketCanEdit ? '市场授权编辑（仅市场分析）' : '普通员工，只读'}）
                    </span>
                    <button type="button" className="rill-btn rill-btn--light rill-btn--sm" onClick={() => void handleLogout()}>
                      退出飞书登录
                    </button>
                  </>
                ) : (
                  <>
                    <span>需要飞书登录后才能查看和编辑。</span>
                    <a
                      className="rill-btn rill-btn--dark rill-btn--sm"
                      href={`${basePrefix}/auth/login?next=${encodeURIComponent(`${basePrefix || ''}/admin`)}`}
                    >
                      使用飞书登录
                    </a>
                  </>
                )}
              </div>
            ) : (
              <div className="rill-admin__conn-row">
                <label htmlFor="rill-bridge-url">本地写入桥地址</label>
                <input
                  id="rill-bridge-url"
                  name="bridgeUrl"
                  type="url"
                  value={bridgeUrl}
                  onChange={(e) => setBridgeUrl(e.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                />
                <button type="button" className="rill-btn rill-btn--light rill-btn--sm" onClick={() => void probeBridge(true)}>
                  连接本地桥
                </button>
                <button type="button" className="rill-btn rill-btn--light rill-btn--sm" onClick={() => void chooseLocalFolder()}>
                  选择本地仓库文件夹
                </button>
              </div>
            )}
          </div>

          {mode === 'live' && liveSession?.isAdmin && gitHealth?.gitRepo ? (
            (() => {
              const gr = gitHealth.gitRepo;
              const gs = gitHealth.gitSync || {};
              const ahead = gr.ahead || 0;
              const behind = gr.behind || 0;
              const isSyncing = gs.state === 'scheduled' || gs.state === 'running';
              const syncErr = gs.state === 'error' ? gs.lastError || '' : '';
              const repoErr = gr.reconcileError || '';
              let tone = '';
              let text = '';
              if (gr.dirtyTracked && gr.dirtyTracked.length > 0) {
                tone = 'warn';
                text = `Git 工作区有 ${gr.dirtyTracked.length} 个未提交改动（${gr.dirtyTracked.slice(0, 3).join('、')}），自动拉取已暂停以免覆盖。请联系运维处理后再继续编辑，切勿执行 git reset --hard。`;
              } else if (syncErr || repoErr || (ahead > 0 && !isSyncing)) {
                const detail = syncErr || repoErr || '本地存在暂未推送到 GitHub 的提交';
                tone = 'error';
                text = `Git 同步异常（本地领先 ${ahead}、落后 GitHub ${behind}）：${detail}。后台会继续周期重试收敛；若持续存在请联系运维按手册同步，切勿执行 git reset --hard。`;
              } else if (behind > 0) {
                tone = 'info';
                text = `GitHub 有 ${behind} 个新提交待同步到知识库，后台会自动拉取并发布（约 1 分钟内），无需重复保存。`;
              } else if (ahead > 0) {
                tone = 'info';
                text = `本地有 ${ahead} 个网页提交正在同步到 GitHub，网页内容已是最新，无需重复保存。`;
              } else if (gr.backendRestartRecommended) {
                tone = 'warn';
                text = 'GitHub 更新包含后端服务代码变更，静态页面已自动发布；请运维择时执行 systemctl restart rill-dev-kb 加载新后端。';
              }
              return tone ? (
                <div className={`rill-admin__git-alert rill-admin__git-alert--${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
                  {text}
                </div>
              ) : null;
            })()
          ) : null}

          {mode === 'live' && liveSession?.isAdmin ? (
            <AgentTokenPanel basePrefix={basePrefix} csrfToken={liveSession.csrfToken} />
          ) : null}

          <div
            role={statusTone === 'error' ? 'alert' : 'status'}
            aria-live="polite"
            className={`rill-admin__notice rill-admin__notice--${statusTone}`}
          >
            <span>{statusMsg}</span>
            {viewRoute ? (
              mode === 'live' ? (
                <span>
                  <a href={normalizeImagePath(viewRoute)} className="rill-admin__notice-link">查看新页面 →</a>
                  {' · '}
                  <a href={normalizeImagePath('/admin')} className="rill-admin__notice-link">刷新本页同步侧边栏</a>
                </span>
              ) : (
                <Link href={viewRoute} className="rill-admin__notice-link">查看页面 →</Link>
              )
            ) : null}
          </div>

          {exportFiles.length > 0 ? (
            <section className="rill-export-box" aria-label="待导出的源文件">
              <h2>待放入仓库的文件（点击下载）</h2>
              <p>下载后请替换到下方标注的相对路径（都在仓库根目录下），然后执行 <code>npm run verify</code> 验证并构建发布。</p>
              <ul>
                {exportFiles.map((f) => (
                  <li key={f.path}>
                    <code>{f.path}</code>
                    <button type="button" className="rill-btn rill-btn--light rill-btn--sm" onClick={() => triggerDownload(f.path, f.content)}>
                      下载文件
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <div className="rill-admin__toolbar">
            <h2 className="rill-admin__title">目录</h2>
            <search className="rill-admin__search" aria-label="筛选条目">
              <form action="/admin" method="get" onSubmit={(e) => e.preventDefault()}>
                <label htmlFor="rill-admin-q" className="rill-visually-hidden">搜索标题或简介</label>
                <input
                  id="rill-admin-q"
                  name="q"
                  type="search"
                  placeholder="搜索内容..."
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <label htmlFor="rill-admin-group" className="rill-visually-hidden">按分组筛选</label>
                <select
                  id="rill-admin-group"
                  name="group"
                  value={groupFilter}
                  onChange={(e) => setGroupFilter(e.target.value)}
                >
                  <option value="all">全部分组</option>
                  {catalog.groups.map((g) => (
                    <option key={g.id} value={g.id}>{g.title}</option>
                  ))}
                </select>
              </form>
            </search>
            <div className="rill-admin__actions">
              <button type="button" className="rill-btn rill-btn--light" onClick={openCreateLink} disabled={!canEditInLive || isMarketOnlyEditor}>
                + 外部链接
              </button>
              <button type="button" className="rill-btn rill-btn--dark" onClick={openCreatePage} disabled={!canEditInLive}>
                + 新建页面
              </button>
            </div>
          </div>

          <div className="rill-admin__table-wrap">
            <table className="rill-admin__table">
              <caption className="rill-visually-hidden">知识库目录、页面与外部链接列表</caption>
              <colgroup>
                <col style={{ width: '50%' }} />
                <col style={{ width: '10%' }} />
                <col style={{ width: '19%' }} />
                <col style={{ width: '21%' }} />
              </colgroup>
              <thead>
                <tr>
                  <th scope="col">名称与摘要</th>
                  <th scope="col">类型</th>
                  <th scope="col">更新时间</th>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {pagedRows.map(({ groupId, groupTitle, item }) => (
                  <tr key={item.type === 'link' ? `l-${item.id}` : `p-${item.slug}`}>
                    <td>
                      <div className="rill-admin__item-title">
                        <span aria-hidden="true">{item.emoji}</span>
                        <strong>{item.title}</strong>
                      </div>
                      <div className="rill-admin__item-sub">
                        {groupTitle} · {item.type === 'link' ? item.url : item.summary || item.route}
                      </div>
                    </td>
                    <td>
                      {item.type === 'link' ? (
                        <span className="rill-pill rill-pill--link">外链</span>
                      ) : (
                        <span className="rill-pill rill-pill--page">页面</span>
                      )}
                    </td>
                    <td className="rill-admin__nowrap rill-admin__time">{formatRelativeUpdate(item.updatedAt)}</td>
                    <td className="rill-admin__nowrap">
                      <button
                        type="button"
                        className="rill-btn rill-btn--light rill-btn--sm"
                        onClick={() => void openEditItem(groupId, item)}
                        disabled={!canEditInLive || (item.type === 'page' && busySlug === item.slug)}
                        aria-busy={item.type === 'page' && busySlug === item.slug}
                      >
                        {item.type === 'page' && busySlug === item.slug ? '加载中' : '编辑'}
                      </button>
                      {item.type === 'link' ? (
                        <a className="rill-admin__open-link" href={item.url} target="_blank" rel="noreferrer">打开↗</a>
                      ) : null}
                    </td>
                  </tr>
                ))}
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="rill-admin__empty">没有匹配的条目</td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
          {pagination.totalPages > 1 ? (
            <nav className="rill-admin__pagination" aria-label="目录分页">
              <button
                type="button"
                className="rill-btn rill-btn--light rill-btn--sm"
                disabled={pagination.pageIndex <= 0}
                onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
              >
                上一页
              </button>
              <span className="rill-admin__pagination-info">
                第 {pagination.pageIndex + 1} / {pagination.totalPages} 页 · 共 {pagination.totalItems} 条
              </span>
              <button
                type="button"
                className="rill-btn rill-btn--light rill-btn--sm"
                disabled={pagination.pageIndex >= pagination.totalPages - 1}
                onClick={() => setPageIndex((p) => Math.min(pagination.totalPages - 1, p + 1))}
              >
                下一页
              </button>
            </nav>
          ) : null}
        </section>
      </div>

      {seed ? (
        <EditorModal
          key={`${seed.kind}-${seed.isEdit ? seed.slug || seed.id : `new-${seed.groupId}`}`}
          seed={seed}
          catalog={catalog}
          liveMode={mode === 'live'}
          basePrefix={basePrefix}
          csrfToken={liveSession?.csrfToken || ''}
          onCancel={() => setSeed(null)}
          onSave={handleSaveSeed}
        />
      ) : null}
    </div>
  );
}

interface EditorModalProps {
  seed: EditorSeed;
  catalog: PortalCatalog;
  liveMode?: boolean;
  basePrefix?: string;
  csrfToken?: string;
  onCancel: () => void;
  onSave: (values: {
    kind: 'page' | 'link';
    isEdit: boolean;
    groupId: string;
    slug: string;
    id: string;
    title: string;
    emoji: string;
    summary: string;
    content: string;
    url: string;
  }) => Promise<void>;
}

function EditorModal({ seed, catalog, liveMode = false, basePrefix = '', csrfToken = '', onCancel, onSave }: EditorModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadHint, setUploadHint] = useState<string | null>(null);

  const [groupId, setGroupId] = useState(seed.groupId);
  const [title, setTitle] = useState(seed.title);
  const [emoji, setEmoji] = useState(seed.emoji);
  const [summary, setSummary] = useState(seed.summary);
  const [slug, setSlug] = useState(seed.slug);
  const [url, setUrl] = useState(seed.url);
  const [content, setContent] = useState(seed.content);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [urlTouchedInvalid, setUrlTouchedInvalid] = useState(false);

  const isMdxWarn = Boolean(seed.mdxWarn);
  const titleId = 'rill-editor-dialog-title';
  const headingText = `${seed.isEdit ? '编辑' : seed.kind === 'page' ? '新建' : '添加'}${seed.kind === 'page' ? '页面' : '外部链接'}`;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      if (dialog && dialog.open) dialog.close();
    };
  }, []);

  const requestClose = () => {
    if (saving) return;
    const dialog = dialogRef.current;
    if (dialog && dialog.open) dialog.close();
    else onCancel();
  };

  const insertMarkdownAtCursor = (snippet: string) => {
    const el = textareaRef.current;
    if (!el) {
      setContent((prev) => `${prev}\n${snippet}`);
      return;
    }
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const next = content.slice(0, start) + snippet + content.slice(end);
    setContent(next);
    requestAnimationFrame(() => {
      el.focus();
      const caret = start + snippet.length;
      el.setSelectionRange(caret, caret);
    });
  };

  const handleUploadFile = async (file: File) => {
    if (file.size > 20 * 1024 * 1024) {
      setErrorMsg(`附件「${file.name}」超过 20MB 上限`);
      return;
    }
    setUploading(true);
    setErrorMsg(null);
    setUploadHint(null);
    try {
      const res = await fetch(`${basePrefix}/api/admin/upload`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Wanba': 'admin',
          'X-Wanba-CSRF': csrfToken,
          'X-Rill-File-Name': encodeURIComponent(file.name),
        },
        body: file,
      });
      const d = await res.json().catch(() => null);
      if (!res.ok || !d?.ok) throw new Error(d?.error || `附件上传失败（HTTP ${res.status}）`);
      insertMarkdownAtCursor(`\n\n${d.attachment.markdownSnippet}\n\n`);
      setUploadHint(`附件「${d.attachment.fileName}」已写入仓库；点击「保存修改」后随本页一次构建发布上线。`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = formRef.current;
    if (form && !form.checkValidity()) {
      form.reportValidity();
      const firstInvalid = form.querySelector(':invalid') as HTMLElement | null;
      firstInvalid?.focus();
      return;
    }

    setErrorMsg(null);
    try {
      if (seed.kind === 'page') validateSlug(slug, '页面 slug');
      else validateHttpUrl(url);
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : String(error));
      const fieldName = seed.kind === 'page' ? 'slug' : 'url';
      const field = form?.elements.namedItem(fieldName) as HTMLElement | null;
      field?.setAttribute('aria-invalid', 'true');
      field?.focus();
      return;
    }

    setSaving(true);
    try {
      await onSave({
        kind: seed.kind,
        isEdit: seed.isEdit,
        groupId,
        slug,
        id: seed.id,
        title,
        emoji,
        summary,
        content,
        url,
      });
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : String(error));
      setSaving(false);
    }
  };

  const groupsForKind = seed.kind === 'page' ? catalog.groups.filter((g) => g.dir) : catalog.groups;

  return (
    <dialog
      ref={dialogRef}
      className="rill-dialog"
      aria-labelledby={titleId}
      onClose={onCancel}
      onCancel={(e) => {
        if (saving) e.preventDefault();
      }}
    >
      <div className="rill-dialog__head">
        <h2 id={titleId} className="rill-dialog__title">{headingText}</h2>
        <button type="button" className="rill-dialog__close" aria-label="关闭编辑窗口" onClick={requestClose} disabled={saving}>
          ✕
        </button>
      </div>

      <form id="rill-editor-form" ref={formRef} method="post" className="rill-form" onSubmit={(e) => void handleSubmit(e)}>
        {errorMsg ? (
          <div role="alert" className="rill-form__error">错误：{errorMsg}</div>
        ) : null}
        {isMdxWarn ? (
          <div className="rill-form__warn">
            提示：该页源码为 .mdx（可能含交互组件标签）。当前只读模式从构建后的文本回填，如含自定义组件建议改用本地桥或 File System Access 读取原始源码后再改。
          </div>
        ) : null}

        <fieldset className="rill-fieldset">
          <legend className="rill-visually-hidden">基本属性</legend>

          <div className="rill-field">
            <label htmlFor="rill-f-group">所属分组（必填）</label>
            <select
              id="rill-f-group"
              name="groupId"
              value={groupId}
              onChange={(e) => setGroupId(e.target.value)}
              required
            >
              {groupsForKind.map((g) => (
                <option key={g.id} value={g.id}>{g.icon} {g.title}</option>
              ))}
            </select>
          </div>

          <div className="rill-field">
            <label htmlFor="rill-f-title">标题（必填）</label>
            <input
              id="rill-f-title"
              name="title"
              type="text"
              required
              maxLength={80}
              autoFocus
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              autoComplete="off"
            />
          </div>

          <div className="rill-field">
            <label htmlFor="rill-f-emoji">图标（emoji，可选）</label>
            <div className="rill-emoji-row">
              <input
                id="rill-f-emoji"
                name="emoji"
                type="text"
                maxLength={4}
                value={emoji}
                onChange={(e) => setEmoji(e.target.value)}
              />
              <div className="rill-emoji-presets" role="group" aria-label="快捷图标">
                {['📄', '🚀', '🔗', '📘', '🧩', '🎮'].map((icon) => (
                  <button
                    key={icon}
                    type="button"
                    className="rill-emoji-preset"
                    aria-label={`设置图标 ${icon}`}
                    onClick={() => setEmoji(icon)}
                  >
                    {icon}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="rill-field">
            <label htmlFor="rill-f-summary">摘要（显示在主页卡片上，可选）</label>
            <input
              id="rill-f-summary"
              name="summary"
              type="text"
              maxLength={200}
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              autoComplete="off"
            />
          </div>

          {seed.kind === 'page' ? (
            <>
              <div className="rill-field">
                <label htmlFor="rill-f-slug">页面地址标识 slug（必填，小写字母/数字/连字符）</label>
                <input
                  id="rill-f-slug"
                  name="slug"
                  type="text"
                  required
                  pattern="[a-z0-9][a-z0-9\-]{0,63}"
                  title="例如 sdk-quickstart（小写字母、数字和连字符，以字母或数字开头）"
                  readOnly={seed.isEdit}
                  value={slug}
                  onChange={(e) => setSlug(e.target.value)}
                  spellCheck={false}
                  autoCapitalize="none"
                  autoComplete="off"
                />
                <p id="rill-f-slug-hint" className="rill-field__hint">
                  {seed.isEdit ? '已有页面 slug 锁定以保护既有链接。' : '生成地址形如 /guide/' + (slug || '<slug>')}
                </p>
              </div>

              <div className="rill-field">
                <div className="rill-field__label-row">
                  <label htmlFor="rill-f-content">正文内容（Markdown，支持直接写链接与外链清单）</label>
                  <div className="rill-md-tools">
                    <button
                      type="button"
                      className="rill-btn rill-btn--light rill-btn--xs"
                      onClick={() => insertMarkdownAtCursor('\n- [外部链接名称](https://example.com)\n')}
                    >
                      + 插入链接行
                    </button>
                    <button
                      type="button"
                      className="rill-btn rill-btn--light rill-btn--xs"
                      onClick={() => insertMarkdownAtCursor('\n## 小节标题\n\n正文段落\n')}
                    >
                      + 插入小节
                    </button>
                    {liveMode ? (
                      <>
                        <input
                          ref={fileInputRef}
                          type="file"
                          style={{ display: 'none' }}
                          aria-label="选择要上传的附件"
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            e.target.value = '';
                            if (f) void handleUploadFile(f);
                          }}
                        />
                        <button
                          type="button"
                          className="rill-btn rill-btn--light rill-btn--xs"
                          disabled={uploading}
                          onClick={() => fileInputRef.current?.click()}
                        >
                          {uploading ? '附件上传中…' : '+ 上传附件'}
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>
                <textarea
                  id="rill-f-content"
                  ref={textareaRef}
                  name="content"
                  rows={11}
                  required
                  aria-describedby="rill-f-content-hint"
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                />
                <p id="rill-f-content-hint" className="rill-field__hint">
                  支持标准 Markdown：## 标题、**加粗**、代码块，以及加入外部链接的写法 [链接文字](https://...)。点「+ 上传附件」可直接插入附件下载链接。
                </p>
                {uploadHint ? <p className="rill-field__hint" role="status">{uploadHint}</p> : null}
              </div>
            </>
          ) : (
            <div className="rill-field">
              <label htmlFor="rill-f-url">外部链接 URL（必填，http:// 或 https://）</label>
              <input
                id="rill-f-url"
                name="url"
                type="url"
                required
                pattern="https?://.+"
                aria-describedby="rill-f-url-hint"
                aria-invalid={urlTouchedInvalid ? 'true' : undefined}
                placeholder="https://..."
                value={url}
                onPaste={(e) => {
                  const text = e.clipboardData?.getData('text') || '';
                  if (!text) return;
                  const found = extractFirstHttpUrl(text);
                  if (!found) return;
                  e.preventDefault();
                  setUrl(found);
                  setUrlTouchedInvalid(false);
                  const md = text.trim().match(/\[([^\]]+)\]\(\s*https?:\/\/[^\s)]+\s*\)/);
                  if (md && !title.trim()) setTitle(md[1].trim());
                }}
                onBlur={() => {
                  try {
                    validateHttpUrl(url);
                    setUrlTouchedInvalid(false);
                  } catch {
                    setUrlTouchedInvalid(true);
                  }
                }}
                onChange={(e) => {
                  setUrl(e.target.value);
                  if (urlTouchedInvalid) {
                    try {
                      validateHttpUrl(e.target.value);
                      setUrlTouchedInvalid(false);
                    } catch {
                      // 保持已触发错误状态直至修复
                    }
                  }
                }}
                spellCheck={false}
                autoCapitalize="none"
                autoComplete="off"
              />
              <p id="rill-f-url-hint" className="rill-field__hint">支持直接粘贴整段文字或 Markdown 链接（会自动提取 URL）；仅接受 http:// 或 https:// 协议。</p>
            </div>
          )}
        </fieldset>
      </form>

      <div className="rill-dialog__foot">
          <span className="rill-field__hint">
            {liveMode
              ? '保存后自动构建并切换线上版本，GitHub 在后台自动同步（保存按钮在上线前锁定，请勿重复点击）。'
              : '保存后写入 Git 源文件（或按当前模式导出），不写入浏览器临时缓存。'}
          </span>
          <div className="rill-dialog__foot-btns">
            <button type="button" className="rill-btn rill-btn--light" onClick={requestClose} disabled={saving}>
              取消
            </button>
            <button
              type="submit"
              form="rill-editor-form"
              className="rill-btn rill-btn--dark"
              disabled={saving}
              aria-busy={saving}
            >
              {saving ? (liveMode ? '保存并构建发布中…' : '保存中…') : '保存修改'}
            </button>
          </div>
        </div>
    </dialog>
  );
}

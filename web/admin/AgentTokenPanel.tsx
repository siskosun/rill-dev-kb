import { useCallback, useState } from 'react';

interface AgentTokenMeta {
  id: string;
  prefix: string;
  label: string;
  ownerName: string;
  createdAt: number;
  expiresAt: number;
}

interface AgentTokenPanelProps {
  basePrefix: string;
  csrfToken: string;
}

export default function AgentTokenPanel({ basePrefix, csrfToken }: AgentTokenPanelProps) {
  const [open, setOpen] = useState(false);
  const [tokens, setTokens] = useState<AgentTokenMeta[]>([]);
  const [label, setLabel] = useState('我的 Agent');
  const [days, setDays] = useState('7');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [plainToken, setPlainToken] = useState<string | null>(null);
  const [feedback, setFeedback] = useState('');

  const headers = useCallback(
    (isJson = false): Record<string, string> => ({
      'X-Wanba': 'admin',
      'X-Wanba-CSRF': csrfToken,
      ...(isJson ? { 'Content-Type': 'application/json' } : {}),
    }),
    [csrfToken],
  );

  const loadTokens = useCallback(async () => {
    try {
      const r = await fetch(`${basePrefix}/api/admin/agent-tokens`, {
        credentials: 'same-origin',
        headers: headers(false),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok || !d?.ok) {
        setErrorMsg(d?.error || `加载令牌列表失败（HTTP ${r.status}）`);
        return;
      }
      setTokens(d.tokens as AgentTokenMeta[]);
      setErrorMsg(null);
    } catch (e) {
      setErrorMsg(`加载令牌列表失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [basePrefix, headers]);

  const handleToggle = () => {
    const next = !open;
    setOpen(next);
    setFeedback('');
    if (next) {
      void loadTokens();
    } else {
      setPlainToken(null);
      setErrorMsg(null);
    }
  };

  const handleCreate = async () => {
    setBusy(true);
    setErrorMsg(null);
    setFeedback('');
    try {
      const r = await fetch(`${basePrefix}/api/admin/agent-tokens`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: headers(true),
        body: JSON.stringify({ label, expiresInDays: Number(days) }),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok || !d?.ok) throw new Error(d?.error || `生成失败（HTTP ${r.status}）`);
      setPlainToken(String(d.token));
      await loadTokens();
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (id: string) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const r = await fetch(`${basePrefix}/api/admin/agent-tokens/revoke`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: headers(true),
        body: JSON.stringify({ id }),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok || !d?.ok) throw new Error(d?.error || `吊销失败（HTTP ${r.status}）`);
      setPlainToken(null);
      setFeedback('已吊销该令牌，对应 Agent 的后续请求会立即被拒绝。');
      await loadTokens();
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const copyText = async (text: string, okHint: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback(okHint);
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        setFeedback(okHint);
      } catch {
        setFeedback('自动复制失败，请手动选中令牌复制。');
      }
    }
  };

  const buildAgentPrompt = (tokenValue: string) => {
    const apiBase = `${window.location.origin}${basePrefix}`;
    return [
      '你是「巴吉度知识库」的编辑 Agent。请通过下面的 HTTP 接口直接修改知识库（无需 GitHub 权限、无需浏览器在线）：',
      '',
      `接口前缀：${apiBase}`,
      `鉴权请求头：Authorization: Bearer ${tokenValue}`,
      '',
      '标准作业顺序：先 validate 预检 -> 如有附件先 upload -> 再一次 save 发布（不要拿线上构建反复试错）。',
      '',
      '可用接口：',
      `1. 查看身份与有效期：GET ${apiBase}/api/agent/me`,
      `2. 读取某页原始 Markdown 正文：GET ${apiBase}/api/agent/page?group=<groupId>&slug=<slug>`,
      `3. 秒级预检（不写盘不发布，强烈建议每次保存前调用）：POST ${apiBase}/api/agent/validate`,
      '   Content-Type: application/json，Body 格式与 save 完全相同；返回 valid=true 才执行 save，valid=false 按 errors 里的人类可读原因修正（链接写错时 suggestedUrl 字段会给出建议 URL）。',
      `4. 上传附件（zip/pdf/md/txt/png/jpg/jpeg/webp，单文件最大 20MB）：POST ${apiBase}/api/agent/upload`,
      '   请求方式：Body 直接放文件原始二进制字节，Content-Type 设为 application/octet-stream，文件名放在查询参数 ?filename=<encodeURIComponent(文件名)>（也可用请求头 X-Rill-File-Name）。',
      '   示例：curl -X POST "<接口前缀>/api/agent/upload?filename=test.zip" -H "Authorization: Bearer <你的令牌>" -H "Content-Type: application/octet-stream" --data-binary "@test.zip"',
      '   成功后把返回 JSON 里的 attachment.markdownSnippet（如 [下载 xx.zip](/attachments/xx.zip)）直接放进页面 content 正文里；正文的附件链接请写标准 Markdown 链接即可，构建插件会自动处理下载属性与路径前缀，不要手写 /kb/ 前缀，不要写 <a href="../...">。',
      `5. 新建或更新页面正文：POST ${apiBase}/api/agent/save，Content-Type: application/json`,
      '   JSON Body：{"kind":"page","groupId":"guide","slug":"英文小写slug","title":"标题","emoji":"📄","summary":"摘要","content":"Markdown 正文"}',
      '   添加外部链接：同一接口，Body 改为 {"kind":"link","groupId":"links","title":"链接名称","url":"https://...","emoji":"🔗","summary":"摘要"}',
      '',
      '注意事项：',
      '- 保存接口会自动写入源文件并本地提交（以我的名义）、走快速构建并立即切换线上版本（正文/外链通常约 5～10 秒），GitHub 由后台防抖自动同步。',
      '- 返回里 gitPushed 为 false 且 gitPushScheduled 为 true 是正常异步模式：表示线上已发布、Git 正在后台自动同步，不要因此重复调用保存；若需确认推送完成可稍后调用 GET 网页状态或拉取远端。',
      '- 返回 JSON 中 ok=true 且 published=true 表示已上线；构建失败时 published=false 且线上仍为旧版本。',
      '- 如果返回 401，说明令牌已过期、被吊销或对应管理员已被移出名单，请让用户在管理后台重新生成。',
    ].join('\n');
  };

  return (
    <section className="rill-token-box" aria-label="Agent 编辑令牌">
      <div className="rill-token-box__head">
        <div className="rill-token-box__intro">
          <strong>🔑 Agent 编辑令牌（无需 GitHub）</strong>
          <p>给你的 Agent 发一个专属令牌：Agent 凭它独立调用接口改页面，不需要你有 GitHub 权限，也不需要一直开着浏览器。</p>
        </div>
        <button type="button" className="rill-btn rill-btn--light rill-btn--sm" onClick={handleToggle} aria-expanded={open}>
          {open ? '收起令牌管理' : '管理 Agent 令牌'}
        </button>
      </div>

      {open ? (
        <div className="rill-token-box__body">
          {errorMsg ? <div role="alert" className="rill-form__error">{errorMsg}</div> : null}
          {feedback ? <div className="rill-token-box__feedback" role="status">{feedback}</div> : null}

          <div className="rill-token-box__form-row">
            <label htmlFor="rill-token-label">备注</label>
            <input
              id="rill-token-label"
              type="text"
              maxLength={30}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="例如：我的选题 Agent"
            />
            <label htmlFor="rill-token-days">有效期</label>
            <select id="rill-token-days" value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="1">1 天</option>
              <option value="7">7 天</option>
              <option value="30">30 天</option>
            </select>
            <button type="button" className="rill-btn rill-btn--dark rill-btn--sm" onClick={() => void handleCreate()} disabled={busy}>
              {busy ? '处理中…' : '生成令牌'}
            </button>
          </div>

          {plainToken ? (
            <div className="rill-token-plain-box" role="region" aria-label="新生成的令牌明文">
              <p><strong>请立即复制保存：</strong>完整令牌只显示这一次，服务器只存哈希，关掉后就无法再查看明文。</p>
              <code className="rill-token-plain">{plainToken}</code>
              <div className="rill-token-box__btns">
                <button
                  type="button"
                  className="rill-btn rill-btn--dark rill-btn--sm"
                  onClick={() => void copyText(buildAgentPrompt(plainToken), '已复制「令牌 + 调用说明」，直接粘贴给你的 Agent 即可使用。')}
                >
                  一键复制：令牌 + 给 Agent 的说明
                </button>
                <button type="button" className="rill-btn rill-btn--light rill-btn--sm" onClick={() => void copyText(plainToken, '令牌已复制。')}>
                  仅复制令牌
                </button>
                <button type="button" className="rill-btn rill-btn--light rill-btn--sm" onClick={() => setPlainToken(null)}>
                  我已保存，隐藏明文
                </button>
              </div>
            </div>
          ) : null}

          {tokens.length > 0 ? (
            <ul className="rill-token-list" aria-label="当前有效的 Agent 令牌">
              {tokens.map((t) => (
                <li key={t.id} className="rill-token-list__item">
                  <span className="rill-token-list__info">
                    <strong>{t.label}</strong> · <code>{t.prefix}</code> · 归属：{t.ownerName} · 到期 {new Date(t.expiresAt).toLocaleString('zh-CN', { hour12: false })}
                  </span>
                  <button
                    type="button"
                    className="rill-btn rill-btn--light rill-btn--sm"
                    onClick={() => void handleRevoke(t.id)}
                    disabled={busy}
                    aria-label={`吊销令牌 ${t.prefix}`}
                  >
                    吊销
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="rill-field__hint">当前没有有效的 Agent 令牌。</p>
          )}

          <details className="rill-token-help">
            <summary>安全规则与接口说明</summary>
            <ul>
              <li>令牌绑定你的飞书管理员身份（open_id），服务器只保存 SHA-256 哈希，最长 30 天过期。</li>
              <li>如果令牌被吊销、过期，或你本人被移出知识库管理员名单（ADMIN_FEISHU_IDS），令牌会立即失效。</li>
              <li>令牌只能调用 /api/agent/me、/api/agent/page、/api/agent/save（以及读取文档），不能用来生成或吊销其他令牌。</li>
              <li>Agent 保存时后端仍以你的名义提交 Git，走与网页保存完全相同的构建、推送和发布流程，频率限制同样为 10 分钟内最多 20 次。</li>
            </ul>
          </details>
        </div>
      ) : null}
    </section>
  );
}

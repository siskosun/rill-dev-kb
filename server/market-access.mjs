/**
 * 市场分析板块的飞书组织架构准入校验。
 * 规则：飞书用户的任一所属部门（含其子部门继承）的祖先名称链中，存在连续相邻的两级部门名
 * 等于配置的部门路径段（默认 ['游戏研发部', '用户增长团队']）。
 * 默认拒绝（fail-closed）：字段缺失、权限不足、超出应用通讯录数据范围、网络异常一律判为不可访问。
 */
export function createMarketAccessService(options) {
  const { config } = options;
  const fetchImpl = options.fetchImpl || fetch;
  const now = options.now || (() => Date.now());
  const segments = Array.isArray(config.marketDepartmentSegments) && config.marketDepartmentSegments.length
    ? config.marketDepartmentSegments.map((s) => String(s).trim()).filter(Boolean)
    : ['游戏研发部', '用户增长团队'];
  const requiredLabel = segments.join('-');
  const cacheTtlMs = Number(config.marketAccessCacheMs) > 0 ? Number(config.marketAccessCacheMs) : 300_000;
  const errorCacheTtlMs = Number(config.marketAccessErrorCacheMs) > 0 ? Number(config.marketAccessErrorCacheMs) : 15_000;
  const deptTtlMs = 30 * 60_000;

  let tenantTokenCache = { token: '', expiresAt: 0 };
  let tenantTokenInflight = null;
  const deptCache = new Map();
  const userCache = new Map();
  const userInflight = new Map();

  async function getTenantAccessToken() {
    if (tenantTokenCache.token && tenantTokenCache.expiresAt - 60_000 > now()) return tenantTokenCache.token;
    if (tenantTokenInflight) return tenantTokenInflight;
    tenantTokenInflight = (async () => {
      try {
        const res = await fetchImpl(new URL('/open-apis/auth/v3/tenant_access_token/internal', config.feishuApiBase), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ app_id: config.feishuAppId, app_secret: config.feishuAppSecret }),
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) throw new Error(`tenant_access_token HTTP ${res.status}`);
        const body = await res.json().catch(() => null);
        if (!body || body.code !== 0 || typeof body.tenant_access_token !== 'string' || !body.tenant_access_token) {
          throw new Error(`tenant_access_token 返回 code=${body?.code}`);
        }
        const ttlSec = Number(body.expire) > 300 ? Number(body.expire) : 7200;
        tenantTokenCache = { token: body.tenant_access_token, expiresAt: now() + ttlSec * 1000 };
        return tenantTokenCache.token;
      } finally {
        tenantTokenInflight = null;
      }
    })();
    return tenantTokenInflight;
  }

  async function contactGetJson(pathname) {
    const token = await getTenantAccessToken();
    const res = await fetchImpl(new URL(pathname, config.feishuApiBase), {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || body.code !== 0) {
      throw new Error(`通讯录接口 HTTP ${res.status} code=${body?.code}`);
    }
    return body;
  }

  async function getDepartmentInfo(deptId) {
    const cached = deptCache.get(deptId);
    if (cached && cached.expiresAt > now()) return cached.value;
    const body = await contactGetJson(
      `/open-apis/contact/v3/departments/${encodeURIComponent(deptId)}?department_id_type=open_department_id`,
    );
    const dept = body?.data?.department;
    const parentRaw = dept && (dept.parent_department_id !== undefined ? dept.parent_department_id : dept.parent_id);
    if (!dept || typeof dept.name !== 'string' || !dept.name.trim() || parentRaw === undefined || parentRaw === null) {
      throw new Error('部门响应缺少 name 或 parent_department_id（需 contact:department.base:readonly 与 contact:department.organize:readonly）');
    }
    const value = { name: dept.name.trim(), parentId: String(parentRaw).trim() };
    deptCache.set(deptId, { value, expiresAt: now() + deptTtlMs });
    return value;
  }

  async function getUserDepartmentIds(openId) {
    const body = await contactGetJson(
      `/open-apis/contact/v3/users/${encodeURIComponent(openId)}?user_id_type=open_id&department_id_type=open_department_id`,
    );
    const user = body?.data?.user;
    if (!user || !Array.isArray(user.department_ids)) {
      throw new Error('用户响应缺少 department_ids（需 contact:user.department:readonly）');
    }
    return user.department_ids.map((d) => String(d).trim()).filter(Boolean);
  }

  async function evaluateOpenId(openId) {
    const deptIds = await getUserDepartmentIds(openId);
    if (deptIds.length === 0) {
      return {
        allowed: false,
        code: 'no_department',
        reason: `当前飞书账号未归属任何部门，本板块仅限「${requiredLabel}」成员访问`,
      };
    }
    const reversedTarget = segments.slice().reverse();
    for (const deptId of deptIds.slice(0, 10)) {
      const leafToRoot = [];
      const visited = new Set();
      let cur = deptId;
      let depth = 0;
      while (cur && cur !== '0' && depth < 12 && !visited.has(cur)) {
        visited.add(cur);
        depth += 1;
        const info = await getDepartmentInfo(cur);
        leafToRoot.push(info.name);
        // 每拿到一层父级就检查叶子向上的连续窗口是否已匹配目标（reverse 后连续即相等），
        // 命中即停止继续请求更高祖先，最小化所需飞书通讯录数据范围。
        if (leafToRoot.length >= reversedTarget.length) {
          const winStart = leafToRoot.length - reversedTarget.length;
          let matched = true;
          for (let j = 0; j < reversedTarget.length; j += 1) {
            if (leafToRoot[winStart + j] !== reversedTarget[j]) {
              matched = false;
              break;
            }
          }
          if (matched) {
            return {
              allowed: true,
              code: 'ok',
              reason: `飞书部门归属属于「${requiredLabel}」`,
            };
          }
        }
        cur = info.parentId;
      }
    }
    return {
      allowed: false,
      code: 'not_in_team',
      reason: `本板块仅对飞书组织架构「${requiredLabel}」成员开放`,
    };
  }

  async function check(openId) {
    if (config.authMode !== 'feishu') return { allowed: true, code: 'auth_mode_none', reason: '非飞书鉴权模式' };
    if (!openId || typeof openId !== 'string') return { allowed: false, code: 'unauthenticated', reason: '请先使用飞书登录' };

    const cached = userCache.get(openId);
    if (cached && cached.expiresAt > now()) return cached.value;
    if (userInflight.has(openId)) return userInflight.get(openId);

    const task = (async () => {
      try {
        const value = await evaluateOpenId(openId);
        userCache.set(openId, { value, expiresAt: now() + cacheTtlMs });
        return value;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(`[rill-kb] 市场板块部门归属核实失败，已按无权限拒绝: ${detail}`);
        const value = {
          allowed: false,
          code: 'org_lookup_unavailable',
          reason: `暂时无法核实飞书部门归属（飞书应用通讯录权限或数据范围未配置完成），按安全默认拒绝访问`,
        };
        userCache.set(openId, { value, expiresAt: now() + errorCacheTtlMs });
        return value;
      } finally {
        userInflight.delete(openId);
      }
    })();
    userInflight.set(openId, task);
    return task;
  }

  function clearCache() {
    deptCache.clear();
    userCache.clear();
    tenantTokenCache = { token: '', expiresAt: 0 };
  }

  return { check, clearCache, requiredTeamLabel: requiredLabel, requiredSegments: segments.slice() };
}

export function chainContainsSegments(chainRootToLeaf, segments) {
  for (let i = 0; i + segments.length <= chainRootToLeaf.length; i += 1) {
    if (segments.every((s, j) => chainRootToLeaf[i + j] === s)) return true;
  }
  return false;
}

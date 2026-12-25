/**
 * 市场分析板块的显式飞书 open_id 白名单准入校验（不使用部门查询）。
 * - 访问名单 = KB_MARKET_ACCESS_OPEN_IDS ∪ KB_MARKET_EDIT_OPEN_IDS（有编辑权必有访问权）。
 * - 编辑名单 = KB_MARKET_EDIT_OPEN_IDS（仅授予市场板块的编辑/导入权限；保存接口仍叠加原 isAdmin/PC/内网规则）。
 * open_id 白名单只存服务器环境文件 /etc/rill-dev-kb.env，不写入公开仓库。
 */
export function createMarketAccessService(options) {
  const { config } = options;
  const accessIds = Array.isArray(config.marketAccessOpenIds) ? config.marketAccessOpenIds : [];
  const editIds = Array.isArray(config.marketEditOpenIds) ? config.marketEditOpenIds : [];
  const editSet = new Set(editIds);
  const accessSet = new Set([...accessIds, ...editIds]);

  function canView(openId) {
    if (config.authMode !== 'feishu') return true;
    return Boolean(openId) && accessSet.has(openId);
  }

  function canEdit(openId) {
    if (config.authMode !== 'feishu') return true;
    return Boolean(openId) && editSet.has(openId);
  }

  async function check(openId) {
    if (config.authMode !== 'feishu') {
      return { allowed: true, canEdit: true, code: 'auth_mode_none', reason: '非飞书鉴权模式' };
    }
    if (!openId || typeof openId !== 'string') {
      return { allowed: false, canEdit: false, code: 'unauthenticated', reason: '请先使用飞书登录' };
    }
    const allowed = canView(openId);
    const editable = canEdit(openId);
    if (!allowed) {
      return {
        allowed: false,
        canEdit: false,
        code: 'not_allowed',
        reason: '本板块仅对指定授权飞书成员开放，当前账号不在访问名单中',
      };
    }
    return {
      allowed: true,
      canEdit: editable,
      code: editable ? 'ok_edit' : 'ok_view_only',
      reason: editable ? '已在市场分析授权名单中（含编辑权限）' : '已在市场分析授权名单中（仅访问权限）',
    };
  }

  function clearCache() {
    // 白名单基于内存 Set，启动时加载；保留同名方法以兼容运维与测试调用约定。
  }

  return { check, canView, canEdit, clearCache };
}

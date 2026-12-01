const $ = id => document.getElementById(id);
let eventCursor = 0;
let pollTimer = null;
let accounts = [];
let activeAccount = null;

function toast(msg, ms = 3000) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), ms);
}

// 允许直接粘贴整段 credentials JSON，避免手工截取长串时漏字符。
function extractToken(raw) {
  const s = raw.trim();
  if (!s) return '';
  if (s.startsWith('{')) {
    try {
      const o = JSON.parse(s);
      const t = o.refresh_token || o.refreshToken || (o.credentials && o.credentials.refresh_token);
      if (t) return String(t).trim();
    } catch (e) { /* 继续用正则兜底 */ }
    const m = s.match(/"refresh_token"\s*:\s*"([^"]+)"/);
    if (m) return m[1];
  }
  return s;
}

function credentialError(reason) {
  const r = String(reason || '');
  if (/invalid_grant|invalid refresh token|4126/i.test(r))
    return '保存失败：这个 refresh_token 已被 PikPak 判定为失效（invalid_grant）。它是一次性的，被用过/轮换过/被别的端登录挤掉都会作废。请退出登录后重新登录，用 copy(...) 取全新 token 立刻粘贴，或改用上方「账号登录」。';
  if (/AccessProhibited|not available in your region/i.test(r))
    return '登录失败：容器出口 IP 被 PikPak 地区限制（当前是机房 IP）。请确认 Docker 的 HTTP_PROXY / HTTPS_PROXY 指向你的代理后重试。';
  if (/captcha/i.test(r))
    return '登录失败：PikPak 要求人机验证，自动登录未通过。请改用下方手动填写 refresh_token。';
  if (/quota:/i.test(r))
    return '配置阶段配额检查异常。新版已改为不阻断登录，并在运行日志里打印服务端原始响应；请拉取最新镜像后重试，再看下方运行日志。';
  if (/key does not match|permission_denied/i.test(r))
    return '保存失败：client 不匹配。请拉取最新镜像 totootao/cloud-downloader:latest 后重试。';
  if (/fetch failed|ENOTFOUND|ETIMEDOUT|network|ECONN/i.test(r))
    return '保存失败：容器连不上 PikPak，检查 Docker 的代理环境变量与网络。';
  return '保存失败：' + (r || '凭证无效或网络不通');
}

async function api(path, options = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  if (res.status === 401) { location.href = '/login.html'; throw new Error('unauthorized'); }
  return res.json();
}

function fmtBytes(n) {
  if (!n || n < 0) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(i ? 1 : 0) + ' ' + u[i];
}

const STATE_LABELS = {
  completed: ['已完成', 'st-ok'], active: ['下载中', 'st-run'], downloading: ['下载中', 'st-run'],
  scanning: ['扫描中', 'st-run'], scan_incomplete: ['扫描不完整', 'st-warn'], partial: ['部分完成', 'st-warn'],
  failed: ['失败', 'st-err'], waiting: ['等待中', 'st-wait'], empty: ['空', 'st-wait'],
  cancelled: ['已取消', 'st-wait'], pending: ['等待中', 'st-wait'],
};

function accountLabel(a) {
  const name = a.name || a.email || a.id;
  return `${name}（${a.id.slice(0, 8)}…）`;
}

async function loadAccounts() {
  const data = await api('/api/accounts');
  accounts = data.accounts || [];
  activeAccount = data.active || (accounts[0] && accounts[0].id) || null;

  const chip = $('accountChip');
  if (accounts.length) { chip.textContent = `${accounts.length} 个账号`; chip.classList.add('chip-ok'); }
  else { chip.textContent = '未配置账号'; chip.classList.remove('chip-ok'); }

  // 提交账号下拉：默认选中当前账号；切换时记住选择。
  const submit = $('submitAccount');
  const keepSubmit = accounts.some(a => a.id === submit.value) ? submit.value : activeAccount;
  submit.innerHTML = accounts.map(a => `<option value="${escapeHtml(a.id)}">${escapeHtml(accountLabel(a))}${a.id === activeAccount ? ' · 默认' : ''}</option>`).join('');
  if (keepSubmit) submit.value = keepSubmit;

  // 任务筛选下拉：保留当前筛选。
  const filter = $('filterAccount');
  const keepFilter = filter.value;
  filter.innerHTML = '<option value="">全部账号</option>' + accounts.map(a => `<option value="${escapeHtml(a.id)}">${escapeHtml(accountLabel(a))}</option>`).join('');
  if (keepFilter && accounts.some(a => a.id === keepFilter)) filter.value = keepFilter;

  // 首页账号概览 + 设置页账号列表。
  const html = accounts.map(a => `
    <div class="account-item">
      <div class="account-info">
        <span class="account-name">${escapeHtml(a.name || a.email || '未命名账号')}</span>
        <span class="account-id">${escapeHtml(a.id.slice(0, 12))}…</span>
        ${a.id === activeAccount ? '<span class="badge">默认</span>' : ''}
      </div>
      <div class="account-actions">
        ${a.id === activeAccount ? '' : `<button onclick="setDefaultAccount('${escapeHtml(a.id)}')">设为默认</button>`}
        <button class="btn-danger" onclick="removeAccount('${escapeHtml(a.id)}')">移除</button>
      </div>
    </div>`).join('');
  const empty = '<div class="empty">还没有配置账号</div>';
  $('accountBar').classList.toggle('hidden', accounts.length === 0);
  $('accountCount').textContent = accounts.length + ' 个';
  $('accountList').innerHTML = html || empty;
  $('settingsAccounts').innerHTML = html || empty;
  return accounts;
}

async function loadStatus() {
  const data = await api('/api/status');
  await loadAccounts();
  $('setupBanner').classList.toggle('hidden', data.ready);
  $('submitBtn').disabled = !data.ready;
  $('submitHint').textContent = data.ready ? '' : '请先配置 PikPak 凭证';
}

async function loadJobs() {
  const filter = $('filterAccount') ? $('filterAccount').value : '';
  const data = await api('/api/jobs' + (filter ? '?account=' + encodeURIComponent(filter) : ''));
  const list = $('jobList');
  if (!data.jobs || !data.jobs.length) { list.innerHTML = '<div class="empty">暂无任务</div>'; return; }
  list.innerHTML = data.jobs.map(j => {
    const [label, cls] = STATE_LABELS[j.state] || [j.state, 'st-wait'];
    const pct = Math.max(0, Math.min(100, j.percent));
    const acc = accounts.find(a => a.id === j.accountId);
    const accText = acc ? accountLabel(acc) : (j.accountId || '').slice(0, 8);
    return `<div class="job">
      <div class="job-top">
        <div class="job-title" title="${escapeHtml(j.title || j.shareId)}">${escapeHtml(j.title || ('分享 ' + j.shareId.slice(0, 8)))}</div>
        <span class="status ${cls}">${label}</span>
      </div>
      <div class="job-meta">
        <span class="job-account">账号 ${escapeHtml(accText)}</span>
        <span>${j.completed}/${j.files} 个文件</span>
        <span>${fmtBytes(j.bytes)} / ${fmtBytes(j.size)}</span>
        <span class="job-id">${j.id}</span>
      </div>
      <div class="progress"><div class="progress-bar" style="width:${pct}%"></div></div>
      <div class="job-actions">
        ${j.state === 'failed' ? `<button onclick="jobAction('${j.id}','retry')">重试</button>` : ''}
        ${!['completed','cancelled','failed'].includes(j.state) ? `<button onclick="jobAction('${j.id}','cancel')">取消</button>` : ''}
        <button class="btn-danger" onclick="jobAction('${j.id}','delete')">删除</button>
      </div>
      ${j.reason ? `<div class="job-reason">${escapeHtml(j.reason)}</div>` : ''}
    </div>`;
  }).join('');
}

function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c])); }

// 多账号操作：设为默认、移除单个账号（其他账号不受影响）。
async function setDefaultAccount(id) {
  const data = await api(`/api/accounts/${encodeURIComponent(id)}/activate`, { method: 'POST' });
  if (data.ok) { toast('已切换默认账号'); loadStatus(); loadJobs(); }
  else toast('切换失败：' + (data.reason || '未知错误'));
}

async function removeAccount(id) {
  if (!confirm('确定移除这个账号？只会删除本容器的凭证与任务调度，不会删除云盘和已下载文件。')) return;
  const data = await api(`/api/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (data.ok) { toast('已移除账号'); loadStatus(); loadJobs(); }
  else toast('移除失败：' + (data.reason || '未知错误'));
}

async function jobAction(id, action) {
  if (action === 'retry') {
    await api(`/api/jobs/${encodeURIComponent(id)}?action=retry`, { method: 'POST' }); toast('已重试');
  } else if (action === 'cancel') {
    await api(`/api/jobs/${encodeURIComponent(id)}?action=cancel`, { method: 'POST' }); toast('已取消');
  } else if (action === 'delete') {
    if (!confirm('确定删除这个任务？将从列表移除（不会删除云盘和已下载的文件）。')) return;
    await api(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' }); toast('已删除任务');
  }
  loadJobs();
}

async function loadEvents() {
  const data = await api('/api/events?since=' + eventCursor);
  if (data.events && data.events.length) {
    eventCursor += data.events.length;
    const log = $('eventLog');
    const meaningful = data.events.filter(e => e.text);
    if (meaningful.length) {
      if (log.querySelector('.muted')) log.innerHTML = '';
      for (const e of meaningful) {
        const div = document.createElement('div');
        div.className = 'log-line';
        const time = new Date(e.at).toLocaleTimeString('zh-CN', { hour12: false });
        div.innerHTML = `<span class="log-time">${time}</span> <span class="log-text">${escapeHtml(e.text)}</span>`;
        log.appendChild(div);
      }
      log.scrollTop = log.scrollHeight;
    }
  }
  const active = (data.jobs || []).some(j => ['active','downloading','scanning','waiting','partial'].includes(j.state));
  if (active) loadJobs();
}

// 提交任务
$('submitBtn').addEventListener('click', async () => {
  const text = $('shareInput').value.trim();
  if (!text) { toast('请输入分享链接'); return; }
  const btn = $('submitBtn');
  btn.disabled = true; btn.textContent = '提交中…';
  try {
    const accountId = $('submitAccount') ? $('submitAccount').value : '';
    const data = await api('/api/jobs', { method: 'POST', body: JSON.stringify({ text, accountId }) });
    const issues = data.issues || [];
    const issueHint = {
      unsupported_link: '链接格式不支持，请使用 mypikpak.com/s/... 的分享链接',
      ambiguous_code: '提取码有歧义，请只保留一个提取码',
      input_too_large: '输入内容过长',
    };
    if (data.ok && data.ids.length) { $('shareInput').value = ''; toast(`已添加 ${data.ids.length} 个任务`); loadJobs(); }
    else if (data.ok) {
      // 解析失败时后端仍返回 ok:true 但 ids 为空，旧版只提示「已添加 0 个任务」，看不出原因。
      const hint = issues.map(i => issueHint[i]).filter(Boolean).join('；') || '未识别到有效的分享链接，请检查链接与提取码';
      toast('未添加任务：' + hint, 10000);
    }
    else {
      const reasons = { login_required: '请先配置 PikPak 凭证', empty_input: '未识别到有效的分享链接' };
      toast(reasons[data.reason] || ('提交失败：' + (data.reason || '未知错误')), 10000);
      if (issues.length) toast('分享文本解析有问题，请检查提取码', 10000);
    }
  } catch (e) { toast('提交失败：' + e.message); }
  finally { btn.disabled = false; btn.textContent = '开始下载'; loadStatus(); }
});

// 设置弹窗
$('settingsBtn').addEventListener('click', async () => {
  $('settingsModal').classList.remove('hidden');
    const data = await api('/api/credentials');
    $('credStatus').textContent = data.configured ? `✓ 已配置 ${data.accounts.length} 个 PikPak 账号` : '未配置';
    $('outputInput').value = data.outputRoot || '';
    await loadAccounts();
});
$('setupGo').addEventListener('click', () => $('settingsBtn').click());
$('closeSettings').addEventListener('click', () => $('settingsModal').classList.add('hidden'));
$('settingsModal').addEventListener('click', e => { if (e.target === $('settingsModal')) $('settingsModal').classList.add('hidden'); });

$('saveToken').addEventListener('click', async () => {
  const token = extractToken($('tokenInput').value);
  if (!token) { toast('请输入 refresh_token'); return; }
  const btn = $('saveToken'); btn.disabled = true; btn.textContent = '验证中…';
  try {
    const data = await api('/api/credentials', { method: 'POST', body: JSON.stringify({ refreshToken: token }) });
    if (data.ok) { toast('账号已添加'); $('tokenInput').value = ''; $('credStatus').textContent = '✓ 账号已添加'; loadStatus(); }
    else toast(credentialError(data.reason), 12000);
  } catch (e) { toast(credentialError(e.message), 12000); }
  finally { btn.disabled = false; btn.textContent = '保存凭证'; }
});

$('loginBtn').addEventListener('click', async () => {
  const username = $('loginUser').value.trim();
  const password = $('loginPass').value;
  if (!username || !password) { toast('请输入账号和密码'); return; }
  const btn = $('loginBtn'); btn.disabled = true; btn.textContent = '登录中…';
  try {
    const data = await api('/api/credentials/login', { method: 'POST', body: JSON.stringify({ username, password }) });
    if (data.ok) {
      toast('账号已添加，token 会自动续期');
      $('loginPass').value = '';
      $('credStatus').textContent = '✓ 账号已添加';
      loadStatus();
    } else toast(credentialError(data.reason), 12000);
  } catch (e) { toast(credentialError(e.message), 12000); }
  finally { btn.disabled = false; btn.textContent = '登录并自动配置'; }
});

$('saveOutput').addEventListener('click', async () => {
  const path = $('outputInput').value.trim();
  if (!path) { toast('请输入目录'); return; }
  const data = await api('/api/output', { method: 'POST', body: JSON.stringify({ path }) });
  toast(data.ok ? '下载目录已保存' : ('保存失败：' + data.reason));
});

$('clearCreds').addEventListener('click', async () => {
  if (!confirm('确定清除全部 PikPak 账号凭证？之后需要重新添加才能下载。')) return;
  const data = await api('/api/credentials/clear', { method: 'POST' });
  if (data.ok) { toast('已清除全部账号'); $('credStatus').textContent = '未配置'; loadStatus(); loadJobs(); }
});

$('filterAccount').addEventListener('change', () => loadJobs());
$('refreshBtn').addEventListener('click', () => { loadJobs(); loadEvents(); });
$('logoutBtn').addEventListener('click', async () => { await api('/api/logout', { method: 'POST' }); location.href = '/login.html'; });

// 初始化
loadStatus();
loadJobs();
loadEvents();
pollTimer = setInterval(() => { loadEvents(); loadStatus(); }, 2000);

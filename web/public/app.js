const $ = id => document.getElementById(id);
let eventCursor = 0;
let pollTimer = null;

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 3000);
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

async function loadStatus() {
  const data = await api('/api/status');
  const chip = $('accountChip');
  if (data.account) { chip.textContent = '账号 ' + data.account.slice(0, 10) + '…'; chip.classList.add('chip-ok'); }
  else { chip.textContent = '未配置账号'; chip.classList.remove('chip-ok'); }
  $('setupBanner').classList.toggle('hidden', data.ready);
  $('submitBtn').disabled = !data.ready;
  $('submitHint').textContent = data.ready ? '' : '请先配置 PikPak 凭证';
}

async function loadJobs() {
  const data = await api('/api/jobs');
  const list = $('jobList');
  if (!data.jobs || !data.jobs.length) { list.innerHTML = '<div class="empty">暂无任务</div>'; return; }
  list.innerHTML = data.jobs.map(j => {
    const [label, cls] = STATE_LABELS[j.state] || [j.state, 'st-wait'];
    const pct = Math.max(0, Math.min(100, j.percent));
    return `<div class="job">
      <div class="job-top">
        <div class="job-title" title="${escapeHtml(j.title || j.shareId)}">${escapeHtml(j.title || ('分享 ' + j.shareId.slice(0, 8)))}</div>
        <span class="status ${cls}">${label}</span>
      </div>
      <div class="job-meta">
        <span>${j.completed}/${j.files} 个文件</span>
        <span>${fmtBytes(j.bytes)} / ${fmtBytes(j.size)}</span>
        <span class="job-id">${j.id}</span>
      </div>
      <div class="progress"><div class="progress-bar" style="width:${pct}%"></div></div>
      <div class="job-actions">
        ${j.state === 'failed' ? `<button onclick="jobAction('${j.id}','retry')">重试</button>` : ''}
        ${['completed','cancelled','failed'].includes(j.state) ? `<button onclick="jobAction('${j.id}','cancel')">清除</button>` : `<button onclick="jobAction('${j.id}','cancel')">取消</button>`}
      </div>
      ${j.reason ? `<div class="job-reason">${escapeHtml(j.reason)}</div>` : ''}
    </div>`;
  }).join('');
}

function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c])); }

async function jobAction(id, action) {
  if (action === 'retry') { await api(`/api/jobs/${encodeURIComponent(id)}?action=retry`, { method: 'POST' }); toast('已重试'); }
  else { await api(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' }); toast('已提交取消'); }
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
    const data = await api('/api/jobs', { method: 'POST', body: JSON.stringify({ text }) });
    if (data.ok) { $('shareInput').value = ''; toast(`已添加 ${data.ids.length} 个任务`); loadJobs(); }
    else {
      const reasons = { login_required: '请先配置 PikPak 凭证', empty_input: '未识别到有效的分享链接' };
      toast(reasons[data.reason] || ('提交失败：' + (data.reason || '未知错误')));
      if (data.issues && data.issues.length) toast('分享文本解析有问题，请检查提取码');
    }
  } catch (e) { toast('提交失败：' + e.message); }
  finally { btn.disabled = false; btn.textContent = '开始下载'; loadStatus(); }
});

// 设置弹窗
$('settingsBtn').addEventListener('click', async () => {
  $('settingsModal').classList.remove('hidden');
  const data = await api('/api/credentials');
  $('credStatus').textContent = data.configured ? '✓ 已配置 PikPak 凭证' : '未配置';
  $('outputInput').value = data.outputRoot || '';
});
$('setupGo').addEventListener('click', () => $('settingsBtn').click());
$('closeSettings').addEventListener('click', () => $('settingsModal').classList.add('hidden'));
$('settingsModal').addEventListener('click', e => { if (e.target === $('settingsModal')) $('settingsModal').classList.add('hidden'); });

$('saveToken').addEventListener('click', async () => {
  const token = $('tokenInput').value.trim();
  if (!token) { toast('请输入 refresh_token'); return; }
  const btn = $('saveToken'); btn.disabled = true; btn.textContent = '验证中…';
  try {
    const data = await api('/api/credentials', { method: 'POST', body: JSON.stringify({ refreshToken: token }) });
    if (data.ok) { toast('凭证保存成功'); $('tokenInput').value = ''; $('credStatus').textContent = '✓ 已配置 PikPak 凭证'; loadStatus(); }
    else toast('保存失败：' + (data.reason || '凭证无效或网络不通'));
  } catch (e) { toast('保存失败：' + e.message); }
  finally { btn.disabled = false; btn.textContent = '保存凭证'; }
});

$('saveOutput').addEventListener('click', async () => {
  const path = $('outputInput').value.trim();
  if (!path) { toast('请输入目录'); return; }
  const data = await api('/api/output', { method: 'POST', body: JSON.stringify({ path }) });
  toast(data.ok ? '下载目录已保存' : ('保存失败：' + data.reason));
});

$('clearCreds').addEventListener('click', async () => {
  if (!confirm('确定清除 PikPak 凭证？之后需要重新填写才能下载。')) return;
  const data = await api('/api/credentials/clear', { method: 'POST' });
  if (data.ok) { toast('已清除'); $('credStatus').textContent = '未配置'; loadStatus(); }
});

$('refreshBtn').addEventListener('click', () => { loadJobs(); loadEvents(); });
$('logoutBtn').addEventListener('click', async () => { await api('/api/logout', { method: 'POST' }); location.href = '/login.html'; });

// 初始化
loadStatus();
loadJobs();
loadEvents();
pollTimer = setInterval(() => { loadEvents(); loadStatus(); }, 2000);

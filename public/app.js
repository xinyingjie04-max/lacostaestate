const socket = io();

let userId = localStorage.getItem('gacha_userId') || '';
let state = {
  pool: [],
  user: null,
  config: { drawCost: 1, maxHold: 2 }
};

const $ = (id) => document.getElementById(id);

// ==================== 5 颗子弹点击逻辑 ====================
document.getElementById('mercy-selector').addEventListener('click', (e) => {
  // 1. 处理“归零”点击
  if (e.target.closest('#mercy-zero-zone')) {
    document.getElementById('login-mercy').value = 0;
    document.getElementById('mercy-value-display').textContent = '0';
    
    const allBullets = document.querySelectorAll('.mercy-bullet');
    allBullets.forEach(img => {
      img.src = 'bullet-off.png';
      img.style.transform = 'scale(1)';
    });
    return;
  }

  // 2. 处理子弹点击
  const bullet = e.target.closest('.mercy-bullet');
  if (!bullet) return;

  const selectedValue = Number(bullet.dataset.val);
  document.getElementById('login-mercy').value = selectedValue;
  document.getElementById('mercy-value-display').textContent = selectedValue;

  const allBullets = document.querySelectorAll('.mercy-bullet');
  allBullets.forEach(img => {
    const val = Number(img.dataset.val);
    if (val <= selectedValue) {
      img.src = 'bullet-on.png';
      img.style.transform = 'scale(1.1)';
    } else {
      img.src = 'bullet-off.png';
      img.style.transform = 'scale(1)';
    }
  });
});
const LABEL = { A: '武器', B: '医疗', C: '线索', BLANK: '感谢参与' };
const cls = (type) => 'card ' + type.toLowerCase();

/* ---------- 渲染 ---------- */
function render() {
  if (!state.user) {
    $('login-panel').classList.remove('hidden');
    $('game-panel').classList.add('hidden');
    return;
  }
  $('login-panel').classList.add('hidden');
  $('game-panel').classList.remove('hidden');

  $('user-name').textContent = state.user.name;
  $('user-points').textContent = state.user.points;

  // 手牌
  const slots = [];
  const currentMaxHold = state.user.maxHold || state.config.maxHold;
  for (let i = 0; i < currentMaxHold; i++) {
    const card = state.user.holdings[i];
    if (card) {
      slots.push(`
        <div class="${cls(card.type)}" style="position: relative; background: none; border: none; padding: 0; height: 180px; display: flex; align-items: center; justify-content: center; overflow: hidden;">
          <img src="${card.imageName}" style="width: 100%; height: 100%; object-fit: contain;">
          <button class="use-btn" data-id="${card.id}" style="position: absolute; bottom: 5px; width: 90%;">使用 / 消耗</button>
        </div>`);
    } else {
      slots.push(`<div class="card empty"><span>空位</span></div>`);
    }
  }
  $('slots').innerHTML = slots.join('');

  // 抽卡按钮状态
  const full = state.user.holdings.length >= currentMaxHold;
  const btn = $('draw-btn');
  btn.disabled = full || state.user.points < state.config.drawCost;
  
  btn.textContent = full
    ? '持有已满，请先使用一张'
    : state.user.points < state.config.drawCost
      ? '点数不足'
      : `抽卡（消耗 ${state.config.drawCost} 点）`;
  // 管理员面板显隐控制
  const isAdmin = state.user.name === '庄园管家组';
  $('admin-panel').classList.toggle('hidden', !isAdmin);
// 隐藏普通玩家的抽卡区域
$('normal-game-area').classList.toggle('hidden', isAdmin);
}

/* ---------- 状态同步 ---------- */
function applyPayload(data) {
  if (data.pool) state.pool = data.pool;
  if (data.config) state.config = data.config;
  if (data.user !== undefined) state.user = data.user;
  
  // 新增：如果是管理员，自动加载玩家列表
  if (state.user && state.user.name === '庄园管家组') {
    loadAdminUsers();
  }
  
  render();
}
async function refresh() {
  if (!userId) { state.user = null; render(); return; }
  try {
    const res = await fetch(`/api/state?userId=${encodeURIComponent(userId)}`);
    const data = await res.json();
    state.pool = data.pool;
    state.config = data.config;
    state.user = data.user;
    if (!data.user) {
      userId = '';
      localStorage.removeItem('gacha_userId');
    }
  } catch {
    /* 网络异常时保持当前界面 */
  }
  render();
}

/* ---------- 登录 ---------- */
$('login-btn').addEventListener('click', async () => {
  const name = $('login-name').value.trim();
  const points = 0;
  const mercyInput = $('login-mercy');
  const mercy = mercyInput ? Number(mercyInput.value) : 0;

  if (!name) return alert('请输入玩家姓名');

  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, points, mercy })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error);

  userId = data.userId;
  localStorage.setItem('gacha_userId', userId);
  applyPayload(data);
});
$('logout-btn').addEventListener('click', () => {
  userId = '';
  state.user = null;
  localStorage.removeItem('gacha_userId');
  render();
});

/* ----- 抽卡 ----- */
$('draw-btn').addEventListener('click', async () => {
  $('draw-btn').disabled = true;
  try {
    const res = await fetch('/api/draw', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: userId })
    });
    const data = await res.json();
    if (!res.ok) { alert(data.error); render(); return; }

    // 获取元素
    const cardImg = document.getElementById('falling-card-img');
    
    // 设置真实图片
    cardImg.src = data.imageName;
    
    // 重置并播放掉落动画
    cardImg.style.transition = 'none';
    cardImg.style.top = '-400px';
    
    setTimeout(() => {
      cardImg.style.transition = 'top 0.6s cubic-bezier(0.25, 0.46, 0.45, 0.94)';
      cardImg.style.top = '30px'; // 掉落到半透明框的中间区域停住
    }, 50);

    // 👇 玩家点击卡牌取出 👇
    cardImg.onclick = () => {
      // 1. 向上飞出遮罩
      cardImg.style.transition = 'top 0.3s ease-in';
      cardImg.style.top = '-400px'; 
      
      // 2. 等待收回后，执行真实结算并刷新卡槽
      setTimeout(() => {
        applyPayload(data); 
      }, 300);
    };

  } catch (err) {
    alert('网络错误');
    render();
  }
});
/* ----- 使用卡牌（弹窗确认） ----- */
let pendingUseId = null;

// 监听卡槽里的“使用/消耗”按钮点击
$('slots').addEventListener('click', (e) => {
  const btn = e.target.closest('.use-btn');
  if (!btn) return;

  // 获取该卡牌的图片和ID
  const cardImg = btn.parentElement.querySelector('img');
  pendingUseId = Number(btn.dataset.id);

  // 👇 获取卡牌所属的 div，从而拿到它的类型（A, B, C）
  const cardDiv = btn.closest('.card');
  let cardType = '';
  if (cardDiv.classList.contains('a')) cardType = 'A';
  if (cardDiv.classList.contains('b')) cardType = 'B';
  if (cardDiv.classList.contains('c')) cardType = 'C';

  // 设置主卡牌图片
  $('modal-img').src = cardImg.src;

  // 👇 根据类型加载附加图片 👇
  const extraImg = $('modal-extra-img');
  if (cardType === 'A') {
    extraImg.src = 'weapon-desc.png'; // 武器附加图
    extraImg.style.display = 'block';
  } else if (cardType === 'C') {
    extraImg.src = 'clue-desc.png';   // 线索附加图
    extraImg.style.display = 'block';
  } else {
    // 医疗(B)或空白没有附加图，隐藏它
    extraImg.src = '';
    extraImg.style.display = 'none';
  }

  // 显示弹窗
  $('image-modal').style.display = 'flex';
});

// 点击“取消”按钮
$('modal-cancel-btn').addEventListener('click', () => {
  $('image-modal').style.display = 'none';
  pendingUseId = null;
});

// 点击“确认使用”按钮
$('modal-confirm-btn').addEventListener('click', async () => {
  if (!pendingUseId) return;
  
  $('modal-confirm-btn').disabled = true; // 防连点
  
  try {
    const res = await fetch('/api/use', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, holdingId: pendingUseId })
    });
    const data = await res.json();
    
    if (!res.ok) {
      alert(data.error);
    } else {
      $('image-modal').style.display = 'none'; // 隐藏弹窗
      applyPayload(data); // 刷新页面卡槽
    }
  } catch (err) {
    alert('网络错误');
  } finally {
    $('modal-confirm-btn').disabled = false;
    pendingUseId = null;
  }
});

/* ----- 启动 ----- */
refresh();
/* ---------- 启动 ---------- */
refresh();
/* ================= 管理员逻辑 ================= */

async function loadAdminUsers() {
  if (!state.user || state.user.name !== '庄园管家组') return;
  
  try {
    const res = await fetch(`/api/admin/users?adminName=${encodeURIComponent('庄园管家组')}`);
    const data = await res.json();
    if (!res.ok) return alert(data.error);

    // 1. 渲染玩家列表（带卡牌明细和右侧按钮）
    $('admin-users-list').innerHTML = data.users.map(u => {
      // 这里是你原本就有的卡牌名称代码，保留
      const cardNames = (u.cards || []).map(c => LABEL[c] || c).join('、') || '无';
      const cardDisplay = u.cards && u.cards.length > 0 ? `<span style="color:#ffd479; font-size:12px;">[持有: ${cardNames}]</span>` : '';

      return `
      <div class="admin-user-row">
        <div style="display: flex; flex-direction: column; align-items: flex-start; width: 120px;">
          <span class="u-name">${u.name}</span>
          ${cardDisplay}
        </div>
        <span class="u-points" style="width: 60px; text-align: center;">点数: <b>${u.points}</b></span>
        
        <!-- 👇 替换成了现在的这段代码 👇 -->
        ${u.name === '庄园管家组' ? '<span style="color:#777; font-size:12px; margin-left: auto;">(当前管理员)</span>' : `
          <div style="display: flex; gap: 5px; margin-left: auto;">
            <input type="number" id="points-input-${u.id}" placeholder="数值" style="width: 60px;">
            <button class="add-btn ghost" data-id="${u.id}" style="color: #52c41a; border-color: #52c41a; padding: 4px 8px;">增加</button>
            <button class="sub-btn ghost" data-id="${u.id}" style="color: #ffb347; border-color: #ffb347; padding: 4px 8px;">扣除</button>
            <button class="delete-btn ghost" data-id="${u.id}" style="color: #ff6b6b; border-color: #ff6b6b; padding: 4px 8px;">删除</button>
          </div>
        `}
      </div>
      `;
    }).join('');
    // 2. 渲染武器玩家名单
    const weaponOwners = data.users.filter(u => u.cards.includes('A')).map(u => u.name);
    if (weaponOwners.length > 0) {
      $('weapon-owners-list').innerHTML = weaponOwners.map(name => `<div>• ${name}</div>`).join('');
    } else {
      $('weapon-owners-list').innerHTML = '<div style="color: #7c8bb0;">当前场上无人持有武器</div>';
    }

    // 3. 渲染全局卡池状态
    if (data.pool) {
      let poolHtml = '';
      let totalRemaining = 0;
      data.pool.forEach(p => {
        if (p.remaining !== '∞') {
          totalRemaining += p.remaining;
        }
        const typeName = p.type === 'BLANK' ? '感谢参与' : (LABEL[p.type] || p.type);
        const returnTag = p.returns ? ' <span style="color:#ffd479; font-size:12px;">(使用后回归)</span>' : '';
        poolHtml += `<div>• ${typeName}${returnTag}：剩余 <b style="color:#5bc8ff; font-size:16px;">${p.remaining}</b> / ${p.total} 张</div>`;
      });
      poolHtml += `<div style="margin-top: 10px; border-top: 1px dashed rgba(255,255,255,0.2); padding-top: 5px;">卡池总计剩余：<b style="color:#ff6b6b; font-size:16px;">${totalRemaining}</b> 张</div>`;
      $('admin-pool-status').innerHTML = poolHtml;
    }
  } catch (e) {
    console.error('获取玩家列表失败', e);
  }
}
$('refresh-admin-btn').addEventListener('click', loadAdminUsers);

$('admin-users-list').addEventListener('click', async (e) => {
  // --- 1. 处理增加/扣除点数逻辑 ---
  const addBtn = e.target.closest('.add-btn');
  const subBtn = e.target.closest('.sub-btn');
  
  if (addBtn || subBtn) {
    const btn = addBtn || subBtn; // 看看点的是哪个按钮
    const isAdd = !!addBtn; // 如果是增加按钮，就是 true
    const targetUserId = btn.dataset.id;
    const input = document.getElementById(`points-input-${targetUserId}`);
    const inputValue = Number(input.value);

    if (!inputValue || isNaN(inputValue) || inputValue <= 0) {
      alert('请输入大于 0 的数值');
      return;
    }

    // 如果是扣除，就把数值变成负数
    const pointsToChange = isAdd ? inputValue : -inputValue;

    const res = await fetch('/api/admin/add-points', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        adminName: '庄园管家组',
        targetUserId,
        points: pointsToChange // 👈 传正数或负数给后端
      })
    });
    
    const data = await res.json();
    if (res.ok) {
      input.value = ''; // 清空输入框
      loadAdminUsers(); // 刷新列表
    } else {
      alert(data.error);
    }
    return; 
  }

  // --- 2. 处理删除玩家逻辑 ---
  // （保留你原来的 delete-btn 逻辑，不要删掉）
  // --- 2. 处理删除玩家逻辑 👇 新增这段 👇 ---
  const deleteBtn = e.target.closest('.delete-btn');
  if (deleteBtn) {
    const userIdToDelete = deleteBtn.dataset.id;
    // 弹出确认框，防止误触
    if (!confirm('⚠️ 确定要永久删除这个玩家吗？该玩家的卡牌和点数都会被清空！')) {
      return;
    }

    const res = await fetch('/api/admin/delete-user', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        adminName: '庄园管家组',
        targetUserId: userIdToDelete
      })
    });

    const data = await res.json();
    if (res.ok) {
      alert('玩家已成功删除');
      loadAdminUsers(); // 刷新列表
    } else {
      alert(data.error);
    }
  }
});
// 点击按钮，触发隐藏的文件选择框
$('upload-btn').addEventListener('click', () => {
  $('image-upload').click();
});

// 选择图片后，发送给后端
$('image-upload').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;

  // 提示玩家稍等
  $('upload-btn').textContent = '验证中...';
  $('upload-btn').disabled = true;

  try {
    const res = await fetch('/api/redeem-image', {
      method: 'POST',
      // 👇 重点1：必须告诉后端我们发的是 JSON
      headers: { 'Content-Type': 'application/json' }, 
      // 👇 重点2：只把文件名（纯文本）发给后端
      body: JSON.stringify({ 
        userId: userId,
        imageName: file.name  
      })
    });
    
    const data = await res.json();
    
    if (res.ok) {
      alert(`兑换成功！获得 ${data.added} 点数，当前总点数：${data.newPoints}`);
      refresh(); // 重新拉取状态刷新页面
    } else {
      alert(data.error);
    }
  } catch (err) {
    alert('网络错误');
  } finally {
    // 恢复按钮状态并清空选择
    $('upload-btn').textContent = '兑换点数';
    $('upload-btn').disabled = false;
    $('image-upload').value = '';
  }
});

// 点击黑底遮罩关闭弹窗
$('image-modal').addEventListener('click', () => {
  $('image-modal').style.display = 'none';
});
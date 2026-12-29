'use strict';

const $ = selector => document.querySelector(selector);
const params = new URLSearchParams(location.search);
const format = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const num = value => Number.isFinite(value) ? format.format(value) : '—';
const pct = value => Number.isFinite(value) ? value.toFixed(2) + '%' : '—';
const short = date => date.slice(5);
const escapeHtml = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
let board;
let selected = params.get('item');
let requestId = 0;
const initialTax = Number(params.get('tax') ?? 13);
if (initialTax >= 0 && initialTax <= 80) $('#tax').value = initialTax.toFixed(2).replace(/\.00$/, '');

let view = 'all';
let sorted = [];
let nextRefresh;
let clockOffset = 0;
const signed = value => Number.isFinite(value) ? (value > 0 ? '+' : '') + num(value) : '—';
const rules = {
  overall: '买入信号优先，其次是候选和观望。组内综合比较税后收益、波动和历史亏损。',
  margin: '按现价买，扣税后保守估计能赚多少。负数表示可能亏损。',
  limitProfit: '按买入上限买，每发预计净赚多少。数值越高越靠前。',
  stress: '历史模拟中，买贵卖低时每周收益率的中位数。越高越好。',
  loss: '亏损周数除以有效周数，占比越低越靠前。',
};

const terms = {
  limitProfit: ['按上限买净利', '按买入上限进货，按预测卖价卖出，扣税后每发能赚多少。', '例如上限 400、预测卖价 500，扣 13% 税后到手 435，每发净赚 35。'],
  margin: ['现价保守收益率', '按现价买，按偏低卖价扣税并预留波动损失后，预计能赚或亏多少。', '例如现价 500，保守到手 450，每发亏 50，收益率为 −10%。'],
  stress: ['买贵卖低收益率', '假设进货比平时贵、出货比平时便宜，取历史各周扣税后收益率的中位数。', '例如三周分别亏 4%、赚 2%、赚 8%，这一列就显示 2%。'],
  loss: ['亏损周', '前一个数是模拟亏损的周数，后一个数是有完整记录的周数。', '例如 1/6 表示过去 6 个有效周中亏了 1 周，占 16.7%。'],
  status: ['当前判断', '买价达标表示保守估计仍有至少 5% 收益。小额试买的要求较低，可能亏损。两档都需连续两次报价确认。', '“等降 74”表示现价比上限高 74。卖价达标表示报价达到预测卖价，实际盈亏还要看成本。'],
  limit: ['买入上限', '试买要求预计税后收益至少 2%，保守估计收益不低于 −5%。两个条件同时满足的最高整数买价就是上限。', '例如预计到手 510、保守到手 456，上限取 500 和 480 中较低的 480。实际亏损可能更大。'],
};

function help(key) {
  const box = $('#metric-help');
  const same = box.dataset.topic === key;
  box.hidden = !key || (!box.hidden && same);
  box.dataset.topic = key || '';
  for (const button of document.querySelectorAll('[data-help], #open-help')) {
    button.setAttribute('aria-expanded', !box.hidden && (button.dataset.help || 'all') === key);
  }
  if (box.hidden) return;
  const [title, explanation, example] = terms[key] || ['怎么看榜单？',
    '按上限买净利看每发能赚多少，现价保守收益率看现在买是否划算。买贵卖低收益率和亏损周用来比较历史风险。',
    ''];
  $('#metric-title').textContent = title;
  $('#metric-text').textContent = explanation;
  $('#metric-example').textContent = example;
  if (key === 'all') {
    const select = document.createElement('select');
    select.setAttribute('aria-label', '选择要解释的指标');
    select.add(new Option('选择指标看例子', ''));
    for (const [topic, [label]] of Object.entries(terms)) select.add(new Option(label, topic));
    select.onchange = () => { if (select.value) help(select.value); };
    $('#metric-example').append(select);
  }
}

$('#glossary').innerHTML = Object.values(terms).map(([name, meaning, example]) =>
  `<dt>${name}</dt><dd>${meaning} ${example}</dd>`).join('');
$('#open-help').addEventListener('click', () => help('all'));
$('#metric-help button').addEventListener('click', () => help(null));
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') help(null);
});

function valueFor(row, key) {
  if (key === 'loss') return row.weeks.length ? -row.losses / row.weeks.length : -Infinity;
  if (key === 'stress') return row.stress ?? -Infinity;
  return row.live[key] ?? -Infinity;
}

function sparkline(prices) {
  if (!prices?.length) return '—';
  const low = Math.min(...prices);
  const spread = Math.max(...prices) - low;
  const points = prices.map((price, index) => {
    const x = 2 + index * 82 / Math.max(prices.length - 1, 1);
    const y = spread ? 26 - 22 * (price - low) / spread : 15;
    return x + ',' + y;
  });
  return `<svg viewBox="0 0 86 30" width="86" height="30" role="img" aria-label="最近 ${prices.length} 次报价，${prices[0]} 至 ${prices.at(-1)}">
    <polyline points="${points.join(' ')}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>`;
}

function movement(now, prior) {
  if (!Number.isFinite(prior) || !Number.isFinite(now) || now === prior) return '';
  return `<small class="move">${now > prior ? '↑' : '↓'}${num(Math.abs(now - prior))}</small>`;
}

function judgement(row) {
  const live = row.live;
  if (live.active || !live.fresh || !row.projection || !live.qualified) return live.label;
  if (live.price > live.limit) return '等降 ' + num(live.price - live.limit);
  return live.label;
}

function tableRow(row) {
  const live = row.live;
  const prior = row.previous;
  const rank = row.rank;
  const delta = $('#sort').value === 'overall' && rank ? movement(prior?.rank, rank) : '';
  return `<tr data-id="${escapeHtml(row.id)}" class="${selected === row.id ? 'selected' : ''}">
    <td class="place"><b>${rank}</b>${delta}</td>
    <td class="ammo-name"><button type="button" aria-pressed="${selected === row.id}">${escapeHtml(row.name)}</button></td>
    <td class="trend">${sparkline(live.trend)}</td>
    <td data-label="现价">${num(live.price)}${movement(live.price, prior?.price)}</td>
    <td data-label="买入上限" class="limit">${num(live.limit)}${movement(live.limit, prior?.limit)}</td>
    <td data-label="预测卖价">${num(row.projection?.sell)}</td>
    <td data-label="按上限买净利" data-key="limitProfit">${signed(live.limitProfit)}</td>
    <td data-label="现价保守收益率" data-key="margin" class="${live.margin < 0 ? 'negative' : 'pass'}">${pct(live.margin)}</td>
    <td data-label="买贵卖低收益率" data-key="stress">${pct(row.stress)}</td>
    <td data-label="亏损周" data-key="loss">${row.weeks.length ? row.losses + '/' + row.weeks.length : '—'}</td>
    <td class="judgement"><span class="${live.label === '小额试买' ? 'trial' : live.active ? 'hit' : ''}">${escapeHtml(judgement(row))}</span> ›</td>
  </tr>`;
}

function renderList() {
  const key = $('#sort').value;
  sorted = key === 'overall' ? board.items : [...board.items].sort((a, b) =>
    valueFor(b, key) - valueFor(a, key) || a.rank - b.rank);
  const query = $('#find').value.toLowerCase().trim();
  const items = sorted.filter(row => {
    if (query) return (row.name + ' ' + row.id).toLowerCase().includes(query);
    if (view === 'rank') return row.live.qualified;
    if (view === 'signal') return row.live.buy;
    return true;
  });
  for (const tab of document.querySelectorAll('[data-view]')) {
    tab.setAttribute('aria-pressed', tab.dataset.view === (query ? 'all' : view));
  }
  for (const header of document.querySelectorAll('th button')) {
    const direction = key === 'loss' ? 'ascending' : 'descending';
    header.parentElement.setAttribute('aria-sort', header.dataset.sort === key ? direction : 'none');
  }
  $('#rule').textContent = rules[key];
  $('#ranks').dataset.order = key;
  $('#choices').innerHTML = items.map(tableRow).join('');
  $('#empty').hidden = items.length > 0;
  $('#empty').textContent = query ? '没有找到匹配的型号。' : view === 'signal'
    ? '当前没有确认的买入信号，可在候选中查看等待回落的型号。' : '本轮没有符合条件的型号。可切换到全部型号查看原因。';
  $('#board-note').textContent = '点击型号查看分时图与买卖价 · ' + (window.innerWidth > 1160 ? '走势取最近最多 30 次连续报价 · ' : '') +
    (board.previousAt ? '箭头与上一轮相比' : '等待下一轮比较') + ' · 单位为哈夫币 / 发';
  return items;
}

function calculator(row) {
  const input = $('#quote');
  const price = input.valueAsNumber;
  const output = $('#result');
  if (!input.validity.valid || !Number.isFinite(price)) {
    output.textContent = '请输入有效的正数买价';
    return;
  }
  const keep = 1 - board.tax / 100;
  const projection = row.projection;
  const net = projection.sell * keep - price;
  const status = price > (row.live?.limit ?? projection.limit) ? '超过上限，等待回落' :
    row.eligible ? '在参考上限内' : '在上限内，仍有风险项';
  output.innerHTML = `<b>${status}</b> · 保本卖价 <strong>${num(Math.ceil(price / keep))}</strong>
    · 预测净利 <strong>${num(net)}</strong> / 发（${pct(net / price * 100)}）
    · 保守净利 ${num((row.live?.conservativeNet ?? projection.cautious * keep) - price)} / 发`;
}

function projectionHtml(row) {
  const p = row.projection;
  if (!p) return '<p class="decision">历史数据不足，暂不提供参考价。</p>';
  return `
  <div class="calculator">
    <label>试算买价 <input type="number" id="quote" value="${num(row.live?.price ?? p.buy).replaceAll(',', '')}" min="0.01" step="0.01" required> / 发</label>
    <output id="result" for="quote"></output>
  </div>
  <p>${p.target?.map(short).join('、') || '周末'} 参考卖价 <strong>${num(p.sell)}</strong> / 发。</p>`;
}

$('#detail').addEventListener('forecastchange', event => {
  const box = $('#outlook');
  const left = box.querySelector('.forecast-scroll')?.scrollLeft || 0;
  box.innerHTML = forecastHtml(event.detail);
  const scroller = box.querySelector('.forecast-scroll');
  if (scroller) scroller.scrollLeft = left;
});

$('#detail').addEventListener('forecastfocus', event => {
  const grid = $('#outlook .day-grid');
  if (!grid) return;
  const previous = grid.querySelector('.active');
  const next = event.detail >= 0 ? grid.children[event.detail + 1] : null;
  if (previous === next) return;
  previous?.classList.remove('active');
  if (!next) return;
  next.classList.add('active');
  const view = grid.parentElement;
  const start = next.getBoundingClientRect().left - view.getBoundingClientRect().left;
  const heading = grid.firstElementChild.offsetWidth;
  if (start < heading) view.scrollLeft += start - heading - 4;
  else if (start + next.offsetWidth > view.clientWidth) view.scrollLeft += start + next.offsetWidth - view.clientWidth;
});

function forecastHtml(points) {
  if (!points) return '';
  if (!points.length) return '<p>完整小时数据不足或暂不可用，暂时只显示历史价格。</p>';
  const hour = value => String(value % 24).padStart(2, '0');
  const cards = points.map(d => `<div class="${d.holiday ? 'holiday' : d.work ? 'makeup' : d.weekend ? 'rest' : ''}">
    <span>${short(d.date)} 周${'一二三四五六日'[d.weekday]}</span>
    <small>${hour(d.hour)}–${hour(d.hour + 6)} 时${d.hour + 6 > 24 ? ' · 跨日' : d.holiday ? ' · 假期' : d.work ? ' · 调休' : ''}</small>
    <b>${num(d.high)}</b><b class="avg">${num(d.avg)}</b><b>${num(d.low)}</b>
  </div>`).join('');
  return `<section class="outlook">
    <div class="forecast-scroll" tabindex="0" aria-label="六小时预测明细，可横向滚动">
      <div class="day-grid"><div><span>北京时间</span><small>每 6 小时</small><b>最高价</b><b class="avg">均价</b><b>最低价</b></div>${cards}</div>
    </div>
  </section>`;
}

function liveHtml(row) {
  const live = row.live;
  if (!live?.fresh) return '<div class="ticker">等待有效报价 · 暂停买卖信号</div>';
  const sell = live.label === '卖价达标';
  return `<div class="ticker">
    <strong>现价 ${num(live.price)}</strong>
    <b>${escapeHtml(live.label)}</b>
    <span>${live.time.slice(5, 10)} ${live.time.slice(11, 16)} 报价 · 连续 ${live.samples} 个样本 · 分钟波动 ${pct(live.volatility)}</span>
    ${sell ? '<span>卖价达标指现价达到预测值，实际盈亏取决于持仓成本。</span>' : ''}
  </div>`;
}

function showItem(row) {
  const detail = $('#detail');
  detail.hidden = !row;
  if (!row) return;
  const quote = $('#quote');
  const entered = selected === row.id && quote && quote.value !== quote.defaultValue ? quote.value : null;
  const focused = quote && document.activeElement === quote;
  selected = row.id;
  const query = new URLSearchParams({ tax: board.tax, item: row.id });
  history.replaceState(null, '', '/strategy?' + query + location.hash);
  $('#spread-tab').href = '/?' + query;
  for (const tr of document.querySelectorAll('#choices tr')) {
    const chosen = tr.dataset.id === selected;
    tr.classList.toggle('selected', chosen);
    tr.querySelector('button').setAttribute('aria-pressed', chosen);
  }
  const p = row.projection;
  const live = row.live;
  const reasons = row.reasons.length ? row.reasons.join('，') : live.label;
  const why = live.qualified
    ? `${escapeHtml(live.label)} · 现在买入，预计税后收益 ${pct(live.expected)}，保守情形 ${pct(live.margin)}。`
    : escapeHtml(live.label) + (reasons === live.label ? '' : ' · ' + escapeHtml(reasons)) + '。';
  const warning = row.trialOnly && live.qualified ? `历史最差周亏损 ${pct(-row.worst)}，仅限小额试买。` : '';
  const cost = live.label !== '卖价达标' && live.price > live.limit
    ? `现价还需降 ${num(live.price - live.limit)} 才到买入上限。` : '';
  const calc = live.conservativeNet === undefined ? '' : `
    <div class="math">
      <div>买入上限<b>${num(live.limit)}</b><small>${row.trialOnly ? '仅限试买' : '稳健买价 ≤ ' + num(live.strict)}</small></div>
      <div>现价保守收益率<b>${pct(live.margin)}</b><small>保守净利 / 发 ${signed(live.conservativeNet - live.price)}</small></div>
      <div>按上限买净利<b>${signed(live.limitProfit)}</b><small>按预计卖价扣税后，每发</small></div>
      <div>保守到手价<b>${num(live.conservativeNet)}</b><small>已扣税并考虑价格波动</small></div>
    </div>`;
  const timeline = detail.querySelector('price-timeline') || document.createElement('price-timeline');
  detail.innerHTML = `
    <div class="detail-top">
      <h2>综合第 ${row.rank} 名　${escapeHtml(row.name)}</h2>
    </div>
    <p class="decision">${why} <strong>${warning}${cost}</strong></p>
    <div id="timeline-slot"></div>
    <div id="outlook"></div>
    ${calc}
    ${liveHtml(row)}
    ${projectionHtml(row)}`;
  timeline.setAttribute('forecast', '6h');
  timeline.setAttribute('item', row.id);
  $('#timeline-slot').replaceWith(timeline);
  if (p) {
    if (entered !== null) $('#quote').value = entered;
    $('#quote').addEventListener('input', () => calculator(row));
    calculator(row);
    if (focused) $('#quote').focus({ preventScroll: true });
  }
}

function render() {
  if (!board) return;
  const items = renderList();
  showItem(items.find(row => row.id === selected) || items[0]);
}

function clockText(time) {
  return new Date(time).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

function tick() {
  if (!board) return;
  const market = board.market;
  const remaining = market.nextAt - (Date.now() + clockOffset);
  const duration = market.nextAt - market.lastAttempt;
  $('#progress').value = duration > 0 ? 1 - Math.max(0, remaining) / duration : 0;
  $('#countdown').textContent = !market.enabled ? '' : remaining > 0
    ? '下次采集 ' + Math.ceil(remaining / 1000) + ' 秒' : '正在检查新一轮结果…';
}

function monitor() {
  const { market, items } = board;
  const fresh = items.filter(row => row.live.fresh);
  const ranked = items.filter(row => row.rank);
  const signals = items.filter(row => row.live.active);
  const compared = fresh.filter(row => row.previous?.price != null);
  const changed = compared.filter(row => row.previous.price !== row.live.price);
  const moved = ranked.filter(row => row.previous?.rank && row.rank !== row.previous.rank);
  const latest = fresh.map(row => row.live.time).sort().at(-1);
  const running = market.enabled && !market.failure && fresh.length > 0;
  $('#run-state').textContent = !market.enabled ? '采集已关闭' : market.running || !market.lastAttempt
    ? '采集中' : market.failure ? '采集失败，等待重试' : market.received ? '自动分析中'
      : running ? '报价未更新' : '等待有效报价';
  $('#run-state').classList.toggle('online', running);
  $('#last-poll').textContent = market.lastAttempt
    ? `第 ${market.attempts} 轮 · ${clockText(market.lastAttempt)} 检查 · ${board.asOf.slice(11, 19)} 计算`
    : '等待首轮采集';
  $('#rank-count').textContent = items.filter(row => row.live.qualified).length;
  $('#all-count').textContent = items.length;
  const daily = market.dailyMinutes % 60 ? market.dailyMinutes + ' 分钟' : market.dailyMinutes / 60 + ' 小时';
  $('#schedule').textContent = '最新完整日线 ' + (board.cutoff || '待同步') + '　·　每 ' + daily + ' 检查日线，每分钟检查现价';
  const progress = compared.length
    ? `较上轮 <b>${changed.length}</b> 款变价 · 综合榜 <b>${moved.length}</b> 款换位` : '等待连续两轮有效报价';
  const buys = signals.filter(row => row.live.buy).length;
  const trials = signals.filter(row => row.live.label === '小额试买').length;
  const phase = '买价达标 ' + (buys - trials) + ' 款 · 小额试买 ' + trials + ' 款 · 卖价达标 ' + (signals.length - buys) + ' 款';
  $('#signal-count').textContent = buys;
  $('#activity').innerHTML = `<span>有效报价 <b>${fresh.length} / ${items.length}</b></span>
    <span>最新报价 <b>${latest?.slice(11, 19) || '—'}</b></span><span>${progress}</span><strong>${phase}</strong>`;
  tick();
}

async function refresh() {
  const tax = $('#tax');
  if (!tax.value || !tax.reportValidity()) {
    clearTimeout(nextRefresh);
    requestId++;
    board = null;
    $('#plan').hidden = $('#detail').hidden = true;
    $('#run-state').textContent = '等待有效税率';
    $('#run-state').classList.remove('online');
    $('#last-poll').textContent = $('#countdown').textContent = $('#activity').textContent = '';
    $('#status').textContent = '请输入 0 到 80 之间的税率';
    return;
  }
  clearTimeout(nextRefresh);
  const id = ++requestId;
  try {
    const response = await fetch('/api/strategy?tax=' + tax.value, { cache: 'no-store', signal: AbortSignal.timeout(12000) });
    if (id !== requestId) return;
    if (response.status === 401) return location.reload();
    const data = await response.json();
    if (id !== requestId) return;
    if (!response.ok) throw new Error(data.error?.message || '行情暂不可用');
    if (!data.items.length) throw new Error('等待可用行情');
    clockOffset = data.market.serverTime - Date.now();
    board = data;
    $('#plan').hidden = false;
    $('#status').textContent = '';
    monitor();
    render();
    const untilPoll = board.market.nextAt - board.market.serverTime;
    const untilMinute = 60000 - board.market.serverTime % 60000;
    const delay = board.market.enabled ? Math.min(untilMinute, untilPoll) : untilMinute;
    nextRefresh = setTimeout(refresh, Math.max(2000, delay + 900));
  } catch (err) {
    if (id !== requestId) return;
    board = null;
    $('#plan').hidden = $('#detail').hidden = true;
    $('#activity').textContent = '';
    $('#run-state').textContent = '等待重连';
    $('#run-state').classList.remove('online');
    $('#last-poll').textContent = $('#countdown').textContent = '';
    $('#progress').value = 0;
    $('#status').textContent = err.message + '，10 秒后重试。';
    nextRefresh = setTimeout(refresh, 10000);
  }
}

$('#choices').addEventListener('click', event => {
  const tr = event.target.closest('tr');
  if (!tr) return;
  showItem(board.items.find(row => row.id === tr.dataset.id));
  $('#detail').scrollIntoView({ block: 'nearest' });
});
$('#tabs').addEventListener('click', event => {
  const tab = event.target.closest('[data-view]');
  if (!tab) return;
  view = tab.dataset.view;
  $('#find').value = '';
  render();
});
$('#ranks thead').addEventListener('click', event => {
  const hint = event.target.closest('[data-help]');
  if (hint) return help(hint.dataset.help);
  const header = event.target.closest('[data-sort]');
  if (!header) return;
  $('#sort').value = header.dataset.sort;
  render();
});
$('#find').addEventListener('input', render);
$('#sort').addEventListener('change', render);
$('#tax').addEventListener('change', refresh);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});
setInterval(tick, 1000);
refresh();

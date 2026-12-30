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

let view = params.get('side') === 'sell' ? 'sell' : 'buy';
let nextRefresh;
let clockOffset = 0;
const signed = value => Number.isFinite(value) ? (value > 0 ? '+' : '') + num(value) : '—';
const terms = {
  afternoon: ['周末下午预测卖价', '本周六、周日各取 13:00 和 19:00 两个预测均价，四个数等权平均。', '例如周六 500、520，周日 510、530，周末预测卖价就是 515。'],
  spread: ['价差榜净利率', '与价差榜默认近 30 天的净价差率一致，使用本页税率。', '（周末卖价中位数 × 税后比例 − 工作日买价中位数）÷ 工作日买价中位数。'],
  entryRate: ['参考买价收益率', '（周末下午预测卖价 ×（1 − 税率）÷ 参考买价 − 1）× 100%。参考买价取现价和买入上限中较低的一个。', '现价 420、上限 412、预测卖价 500、税率 13%，按 412 买入预计赚 5.58%。需等价格回落到 412。'],
  margin: ['现价保守收益率', [
    '现价保守收益率 =（保守到手价 ÷ 现价 − 1）× 100%。',
    '保守到手价 = 周末下午预测卖价 × 历史预测折扣系数 ×（1 − 税率）× e^(−分钟波动率)。',
    '历史预测折扣系数用来估计卖价可能比预测低多少。网站用该型号的历史日线逐次回测。实际和预测都按（最低价 + 3 × 最高价）÷ 4 算当天参考价。',
    '每次用实际参考价 ÷ 预测参考价，把比值从小到大排列，取约四分之一处的值。系数最高取 97%，没有记录时取 90%。',
    '取值位置 = 记录数 ÷ 4 向下取整再加 1。',
  ].join('\n'), '例如 8 次比值依次为 80%、85%、90%、94%、96%、98%、100%、105%，取第 3 个 90%。预测卖价 500 就按 450 估算。扣税 13%、分钟波动率 1% 后约到手 387.60，按现价 420 买入预计亏 7.71%。'],
  limit: ['买入上限', '预计税后收益至少 2%，保守估计不低于 −5% 的最高整数买价。', '价格达标后还要通过风险和连续报价检查。'],
  loss: ['亏损周', [
    '1/8 表示近 56 天有 8 周数据够用，按同一周买入、卖出模拟，扣税后有 1 周亏钱。每周只算一次，持平也计入总周数。',
    '买价取这周非节假日工作日 00:00–00:30 各天参考价的中位数。卖价取这周六、周日 15:00–17:00 两天参考价的平均值。',
    '每发净利 = 该周卖价 ×（1 − 税率）− 该周买价。净利小于 0 就记 1 个亏损周。',
    '至少有 3 个有效买入日，且周六、周日都有价格才算有效周。周末调休上班的周跳过。时段数据不足的日期用日线估算。',
  ].join('\n'), '例如工作日买价为 380、400、420，取中间的 400。周六卖 440，周日卖 460，平均 450。扣税 13% 到手 391.50，比买价少 8.50，这周算亏损。'],
  cost: ['参考成本', '取价差榜工作日买价中位数。实际盈亏取决于你的持仓成本。', '点击型号可填写自己的买价。'],
  sellNet: ['现卖到手价', '按现价卖出一发，扣除交易税后能拿到的金额。', '现卖到手价 = 现价 ×（1 − 税率）。'],
  sellRate: ['现卖净利率', '按当前价格卖出，扣税后相对参考成本的收益率。', '例如成本 400，现价 500，扣税 13% 后收益率为 8.75%。'],
  weekendRate: ['周末预测净利率', '按本周末下午预测卖价卖出，扣税后相对参考成本的收益率。', '和现卖净利率采用同一成本和税率，可直接比较。'],
  status: ['当前判断', '现价买入表示当前报价达标。限价买入只在价格回落到上限以内时考虑。限价卖出需等现价达到周末下午预测卖价。', '推荐数量随行情变化，实际收益可能低于估计。'],
};
const columns = {
  buy: ['limit', 'entryRate', 'margin', 'loss'],
  sell: ['cost', 'sellNet', 'sellRate', 'weekendRate'],
};
const labelFor = key => terms[key][0];
const side = () => view === 'sell' ? '卖出' : '买入';
const rankOf = row => view === 'sell' ? row.sellRank : row.rank;
const recommended = row => !!row.live[view];

function setupTable() {
  const header = key => `<th><button data-sort="${key}">${labelFor(key)}</button>${terms[key]
    ? ` <button type="button" class="metric-help" data-help="${key}" aria-controls="metric-help" aria-label="解释${labelFor(key)}" aria-expanded="false">?</button>` : ''}</th>`;
  const fields = ['afternoon', 'spread', ...columns[view]];
  $('#sort').replaceChildren(new Option('综合推荐 ↓', 'overall'), ...fields.map(key =>
    new Option(labelFor(key) + (key === 'loss' ? ' ↑' : ' ↓'), key)));
  $('#ranks thead').innerHTML = `<tr><th><button data-sort="overall">${side()}排名</button></th>
    <th>子弹型号</th><th>近期走势</th><th>现价</th>${fields.map(header).join('')}<th>当前判断</th></tr>`;
  $('#ranks').setAttribute('aria-label', side() + '信号榜');
  help(null);
}

function showMetricValues(row) {
  const box = $('#metric-help');
  const output = $('#metric-values');
  output.textContent = '';
  if (!row || box.hidden) return;
  const { forecast, weeks, projection } = row;
  if (box.dataset.topic === 'margin' && projection?.afternoon) {
    const source = forecast.checks
      ? `日线回测 ${forecast.checks} 次，取第 ${Math.floor(forecast.checks / 4) + 1} 个比值 ${pct(forecast.downside * 100)}，上限 97%`
      : '暂无回测记录，采用默认值';
    output.textContent = `${row.name} · ${source}，本次系数 ${pct(projection.cautious / projection.sell * 100)}。折后卖价 ${num(projection.cautious)}。`;
  }
  if (box.dataset.topic === 'loss' && weeks.length) {
    const week = weeks.findLast(w => w.rate < 0) || weeks.at(-1);
    const result = week.rate < 0 ? '亏损' : week.rate === 0 ? '持平' : '盈利';
    output.textContent = `${row.name} · ${row.losses}/${weeks.length}。以 ${week.monday} 开始的一周为例，买价 ${num(week.buy)}，卖价 ${num(week.sell)}，扣税 ${board.tax}% 后到手 ${num(week.sell * (1 - board.tax / 100))}，每发${result} ${num(Math.abs(week.profit))}。`;
  }
}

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
    '两个榜单独立排名。卖出时请在下方输入你的实际成本，核对扣税后还能赚多少。',
    ''];
  $('#metric-title').textContent = title;
  $('#metric-text').textContent = explanation;
  $('#metric-example').textContent = example;
  showMetricValues(board?.items.find(item => item.id === selected));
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

function valueFor(row, key) {
  if (key === 'overall') return -rankOf(row);
  if (key === 'loss') return row.weeks.length ? -row.losses / row.weeks.length : -Infinity;
  if (key === 'spread') return row.spread?.rate ?? -Infinity;
  if (key === 'cost') return row.spread?.buy ?? -Infinity;
  if (key === 'afternoon') return row.projection?.sell ?? -Infinity;
  return row.live[key] ?? -Infinity;
}

function judgement(row) {
  if (recommended(row)) return row.live.label;
  if (!row.live.fresh) return row.live.label;
  if (!row.projection) return '待补数据';
  return '不推荐';
}

function tableRow(row) {
  const live = row.live;
  const prior = row.previous;
  const rank = rankOf(row);
  const delta = $('#sort').value === 'overall' ? movement(view === 'sell' ? prior?.sellRank : prior?.rank, rank) : '';
  const hit = recommended(row);
  const cell = key => {
    const value = valueFor(row, key);
    const percentage = ['entryRate', 'margin', 'spread', 'weekendRate', 'sellRate'].includes(key);
    const text = key === 'loss' ? (row.weeks.length ? row.losses + '/' + row.weeks.length : '—')
      : percentage ? pct(value) : num(value);
    const cls = percentage && Number.isFinite(value) ? (value < 0 ? 'negative' : 'pass') : '';
    return `<td data-label="${labelFor(key)}" data-key="${key}" class="${cls}">${text}${key === 'limit' ? movement(live.limit, prior?.limit) : ''}</td>`;
  };
  return `<tr data-id="${escapeHtml(row.id)}" data-rec="${hit}" class="${selected === row.id ? 'selected' : ''}">
    <td class="place"><b>${rank}</b>${delta}</td>
    <td class="ammo-name"><button type="button" aria-pressed="${selected === row.id}">${escapeHtml(row.name)}</button></td>
    <td class="trend">${sparkline(live.trend)}</td>
    <td data-label="现价">${num(live.price)}${movement(live.price, prior?.price)}</td>
    ${['afternoon', 'spread', ...columns[view]].map(cell).join('')}
    <td class="judgement"><span class="${hit ? view === 'buy' ? live.limitOnly ? 'trial' : 'hit' : live.waitSell ? 'trial' : 'exit' : ''}">${escapeHtml(judgement(row))}</span> ›</td>
  </tr>`;
}

function renderList() {
  const key = $('#sort').value;
  const query = $('#find').value.toLowerCase().trim();
  const items = board.items.filter(row => (row.name + ' ' + row.id).toLowerCase().includes(query))
    .sort((a, b) => Number(recommended(b)) - Number(recommended(a))
      || valueFor(b, key) - valueFor(a, key) || rankOf(a) - rankOf(b));
  for (const tab of document.querySelectorAll('[data-view]')) {
    tab.setAttribute('aria-pressed', tab.dataset.view === view);
  }
  for (const header of document.querySelectorAll('th [data-sort]')) {
    const direction = key === 'loss' ? 'ascending' : 'descending';
    header.parentElement.setAttribute('aria-sort', header.dataset.sort === key ? direction : 'none');
  }
  $('#rule').textContent = (view === 'buy' ? '限价买入需等现价降至上限以内。' : '限价卖出需等现价达到周末下午预测卖价。') +
    (key === 'overall' ? '分界线上方为推荐。' : '分界线上下分别排序，名次保留综合排名。');
  const count = items.filter(recommended).length;
  const line = !count ? '以下均不推荐' : count === items.length ? '以上均为推荐' : '以上推荐 · 以下不推荐';
  const rows = items.map(tableRow);
  if (items.length) rows.splice(count, 0, `<tr class="boundary"><td colspan="11">${side()}分界线　${line}</td></tr>`);
  $('#choices').innerHTML = rows.join('');
  $('#jump-line').hidden = !items.length;
  $('#empty').hidden = items.length > 0;
  $('#empty').textContent = '没有找到匹配的型号。';
  $('#board-note').textContent = (view === 'buy' ? '模拟工作日买、周末卖。亏损周 = 税后亏损周数 / 有效模拟周数。' : '') +
    '点击型号查看预测和试算盈亏 · 单位为哈夫币 / 发';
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
  if (view === 'sell') {
    if (!Number.isFinite(row.live.sellNet)) {
      output.textContent = '等待有效报价 · 周末预测净利 ' + signed(net) + ' / 发';
      return;
    }
    const amount = row.live.sellNet - price;
    output.innerHTML = `保本卖价 <strong>${num(Math.ceil(price / keep))}</strong> · 现卖净利 <strong>${signed(amount)}</strong> / 发（${pct(amount / price * 100)}） · 周末预测净利 ${signed(net)} / 发（${pct(net / price * 100)}）`;
    return;
  }
  const status = price > (row.live?.limit ?? projection.limit) ? '超过上限，等待回落' :
    row.eligible ? '在参考上限内' : '在上限内，仍有风险项';
  output.innerHTML = `<b>${status}</b> · 保本卖价 <strong>${num(Math.ceil(price / keep))}</strong>
    · 预测净利 <strong>${num(net)}</strong> / 发（${pct(net / price * 100)}）
    · 保守净利 ${num((row.live?.conservativeNet ?? projection.cautious * keep) - price)} / 发`;
}

function projectionHtml(row) {
  const p = row.projection;
  if (!p) return '<p class="decision">本周末预测暂不完整，请等待数据同步。</p>';
  const cost = view === 'sell' ? row.spread?.buy : row.live.buy ? row.live.entry : row.live.price;
  const estimates = p.afternoon?.estimates.map(d =>
    `${short(d.date)} 周${d.date === p.target[0] ? '六' : '日'}　13 点 ${num(d.at13)} · 19 点 ${num(d.at19)}`).join('　｜　');
  return `
  <div class="calculator">
    <label>${view === 'sell' ? '实际成本' : '试算买价'} <input type="number" id="quote" value="${cost ? String(cost) : ''}" min="0.01" step="any" required> / 发</label>
    <output id="result" for="quote"></output>
  </div>
  <p>${estimates || ''}　周末下午预测卖价 <strong>${num(p.sell)}</strong> / 发。</p>`;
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
  const sell = view === 'sell';
  return `<div class="ticker">
    <strong>现价 ${num(live.price)}</strong>
    <b>${escapeHtml(judgement(row))}</b>
    <span>${live.time.slice(5, 10)} ${live.time.slice(11, 16)} 报价 · 连续 ${live.samples} 个样本 · 分钟波动 ${pct(live.volatility)}</span>
    ${sell ? '<span>按价差榜成本估算，实际盈亏取决于持仓成本。</span>' : ''}
  </div>`;
}

function showItem(row) {
  const detail = $('#detail');
  detail.hidden = !row;
  if (!row) showMetricValues(null);
  if (!row) return;
  const quote = $('#quote');
  const entered = selected === row.id && quote && quote.value !== quote.defaultValue ? quote.value : null;
  const focused = quote && document.activeElement === quote;
  selected = row.id;
  showMetricValues(row);
  const query = new URLSearchParams({ tax: board.tax, item: row.id, side: view });
  history.replaceState(null, '', '/strategy?' + query + location.hash);
  $('#spread-tab').href = '/?' + query;
  for (const tr of document.querySelectorAll('#choices tr[data-id]')) {
    const chosen = tr.dataset.id === selected;
    tr.classList.toggle('selected', chosen);
    tr.querySelector('button').setAttribute('aria-pressed', chosen);
  }
  const p = row.projection;
  const live = row.live;
  const sell = view === 'sell';
  const cost = !sell && Number.isFinite(live.limit) && live.price > live.limit ? `还需降 ${num(live.price - live.limit)} 才到上限。` : '';
  const why = !p ? '等待本周末四个预测点' : !live.fresh || live.samples < 3 || live.label === '跳价待确认'
    ? live.label : recommended(row) ? sell
      ? `${live.waitSell ? `等现价达到 ${num(Math.ceil(p.sell))} 再卖。` : ''}按参考成本 ${num(row.spread.buy)} 估算，现卖税后收益 ${pct(live.sellRate)}，周末预计 ${pct(live.weekendRate)}。`
      : `参考买价 ${num(live.entry)}，预计税后收益 ${pct(live.entryRate)}，保守情形 ${pct(live.downside)}。`
    : live.sell ? '当前更适合卖出' : live.buy ? '当前更适合买入' : sell ? live.sellReason : live.buyReason;
  const historyNote = !sell && row.weeks.length
    ? `<p class="history-note">近 56 天共模拟 ${row.weeks.length} 周，扣税后亏损 ${row.losses} 周。分时采样 ${row.measuredWeeks} 周，混合 ${row.mixedWeeks} 周，纯日线估算 ${row.weeks.length - row.measuredWeeks - row.mixedWeeks} 周。</p>`
    : '';
  const summary = sell ? [
    ['现卖到手价', num(live.sellNet)], ['参考成本', num(row.spread?.buy)],
    ['现卖净利率', pct(live.sellRate)], ['周末下午预测卖价', num(p?.sell)],
  ] : [
    ['买入上限', num(live.limit)], ['现买预期收益率', pct(live.expected)],
    ['现价保守收益率', pct(live.margin)], ['周末下午预测卖价', num(p?.sell)],
  ];
  const calc = `<div class="math">${summary.map(([label, value]) => `<div>${label}<b>${value}</b></div>`).join('')}</div>`;
  const timeline = detail.querySelector('price-timeline') || document.createElement('price-timeline');
  detail.innerHTML = `
    <div class="detail-top">
      <h2>${side()}第 ${rankOf(row)} 名　${escapeHtml(row.name)}</h2>
    </div>
    <p class="decision"><strong>${escapeHtml(judgement(row))}</strong> · ${escapeHtml(why || '')} ${cost}　价差榜净利率 ${pct(row.spread?.rate)}</p>
    <div id="timeline-slot"></div>
    <div id="outlook"></div>
    ${calc}
    ${liveHtml(row)}
    ${projectionHtml(row)}
    ${historyNote}`;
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
  const buys = items.filter(row => row.live.buy);
  const sells = items.filter(row => row.live.sell);
  const readySells = sells.filter(row => !row.live.waitSell).length;
  const immediate = buys.filter(row => !row.live.limitOnly).length;
  const compared = fresh.filter(row => row.previous?.price != null);
  const changed = compared.filter(row => row.previous.price !== row.live.price);
  const moved = items.filter(row => row.previous && rankOf(row.previous) !== rankOf(row));
  const latest = fresh.map(row => row.live.time).sort().at(-1);
  const running = market.enabled && !market.failure && fresh.length > 0;
  $('#run-state').textContent = !market.enabled ? '采集已关闭' : market.running || !market.lastAttempt
    ? '采集中' : market.failure ? '采集失败，等待重试' : market.received ? '自动分析中'
      : running ? '报价未更新' : '等待有效报价';
  $('#run-state').classList.toggle('online', running);
  $('#last-poll').textContent = market.lastAttempt
    ? `第 ${market.attempts} 轮 · ${clockText(market.lastAttempt)} 检查 · ${board.asOf.slice(11, 19)} 计算`
    : '等待首轮采集';
  $('#buy-count').textContent = buys.length + '/' + items.length;
  $('#sell-count').textContent = sells.length + '/' + items.length;
  const daily = market.dailyMinutes % 60 ? market.dailyMinutes + ' 分钟' : market.dailyMinutes / 60 + ' 小时';
  $('#schedule').textContent = '最新完整日线 ' + (board.cutoff || '待同步') + '　·　每 ' + daily + ' 检查日线，每分钟检查现价';
  const progress = compared.length
    ? `较上轮 <b>${changed.length}</b> 款变价 · 综合榜 <b>${moved.length}</b> 款换位` : '等待连续两轮有效报价';
  const done = items.filter(row => row.projection?.afternoon).length;
  const phase = !done ? '正在准备周末预测' : view === 'buy'
    ? `现价买入 ${immediate} 款 · 限价买入 ${buys.length - immediate} 款`
    : `现价卖出 ${readySells} 款 · 限价卖出 ${sells.length - readySells} 款`;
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

const rankBox = $('.board-scroll');
function updatePages() {
  const bottom = rankBox.scrollHeight - rankBox.clientHeight;
  $('[data-page="top"]').disabled = $('[data-page="up"]').disabled = rankBox.scrollTop <= 0;
  $('[data-page="down"]').disabled = rankBox.scrollTop >= bottom - 1;
}
rankBox.addEventListener('scroll', updatePages, { passive: true });
new ResizeObserver(updatePages).observe($('#ranks'));
$('.rank-controls').addEventListener('click', event => {
  const action = event.target.closest('[data-page]')?.dataset.page;
  if (!action) return;
  const step = Math.max(1, rankBox.clientHeight - $('#ranks thead').offsetHeight - 24);
  if (action === 'top') rankBox.scrollTop = 0;
  else rankBox.scrollTop += action === 'up' ? -step : step;
});

$('#choices').addEventListener('click', event => {
  const tr = event.target.closest('tr[data-id]');
  if (!tr) return;
  showItem(board.items.find(row => row.id === tr.dataset.id));
  $('#detail').scrollIntoView({ block: 'nearest' });
});
$('#tabs').addEventListener('click', event => {
  const tab = event.target.closest('[data-view]');
  if (!tab) return;
  if (view === tab.dataset.view) return;
  view = tab.dataset.view;
  selected = null;
  setupTable();
  $('.board-scroll').scrollTop = 0;
  if (board) monitor();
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
$('#jump-line').addEventListener('click', () => {
  const box = $('.board-scroll');
  const line = $('.boundary');
  if (line) box.scrollTop += line.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 2;
});
$('#find').addEventListener('input', render);
$('#sort').addEventListener('change', render);
$('#tax').addEventListener('change', refresh);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});
setupTable();
setInterval(tick, 1000);
refresh();

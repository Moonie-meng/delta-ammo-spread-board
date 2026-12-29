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
  status: ['当前判断', '“等降 74”表示现价比买入上限高 74。观望时，点型号可看原因。', '买价达标表示候选型号连续两次报价在上限内。卖价达标表示报价达到预测卖价，是否赚钱还要看你的成本。'],
  limit: ['买入上限', '为偏低卖价扣税、考虑近期波动后，预留 5% 收益得到的最高参考买价。', '例如保守到手 420，买入上限就是 400。'],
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
  const rank = row.place;
  const delta = $('#sort').value === 'margin' && rank ? movement(prior?.rank, rank) : '';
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
    <td class="judgement"><span class="${live.active ? 'hit' : ''}">${escapeHtml(judgement(row))}</span> ›</td>
  </tr>`;
}

function renderList() {
  const key = $('#sort').value;
  sorted = [...board.items].sort((a, b) => Number(Boolean(b.live.qualified)) - Number(Boolean(a.live.qualified))
    || valueFor(b, key) - valueFor(a, key));
  sorted.forEach((row, i) => { row.place = i + 1; });
  const query = $('#find').value.toLowerCase().trim();
  const items = sorted.filter(row => {
    if (query) return (row.name + ' ' + row.id).toLowerCase().includes(query);
    if (view === 'rank') return row.live.qualified;
    if (view === 'signal') return row.live.active;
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
    ? '当前没有达标信号。连续两次报价达标才触发。' : '本轮没有符合条件的型号。可切换到全部型号查看原因。';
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
    · 偏低卖价下净利 ${num(projection.cautious * keep - price)} / 发`;
}

function projectionHtml(row) {
  const p = row.projection;
  if (!p) return '<p class="decision">当前暂停报价，可查看已有周记录。</p>';
  return `
  <div class="calculator">
    <label>试算买价 <input type="number" id="quote" value="${num(row.live?.price ?? p.buy).replaceAll(',', '')}" min="0.01" step="0.01" required> / 发</label>
    <output id="result" for="quote"></output>
  </div>
  <p>${p.target?.map(short).join('、') || '周末'} 参考卖价 <strong>${num(p.sell)}</strong> / 发。</p>`;
}

function forecastHtml(row) {
  const expandedForecast = $('#forecast-extra')?.open && selected === row.id;
  const model = row.forecast;
  if (model?.points.length !== 7) {
    return '<p>最新完整日线或连续历史不足，暂缓生成七天曲线。</p>';
  }
  const points = model.points;
  const history = model.history;
  const all = history.concat(points);
  const min = Math.min(...all.map(d => d.low));
  const max = Math.max(...all.map(d => d.high));
  const offsets = all.map(d => (Date.parse(d.date) - Date.parse(all[0].date)) / 86400000);
  const step = 840 / offsets.at(-1);
  const x = i => 64 + step * offsets[i];
  const y = price => 184 - 154 * (price - min) / (max - min || 1);
  const grid = Array.from({ length: 5 }, (_, i) => {
    const price = min + (max - min) * i / 4;
    return `<line x1="52" x2="938" y1="${y(price)}" y2="${y(price)}" stroke="#dfdfd6"/>
      <text x="46" y="${y(price) + 4}" text-anchor="end">${num(Math.round(price))}</text>`;
  }).join('');
  const labels = all.map((d, i) => {
    const tag = d.work || d.holiday || d.weekend || !d.known ? d.label : d.before ? '节前' : d.after ? '节后' : '';
    const color = d.work ? '#e0e7fc' : d.holiday ? '#fce5cf' : '#e5f3ee';
    return `${tag ? '<rect x="' + (x(i) - step / 2) + '" width="' + step + '" y="8" height="184" fill="' + color + '"/>' : ''}
      <text text-anchor="middle" x="${x(i)}" y="208">${short(d.date)}</text>
      <text text-anchor="middle" x="${x(i)}" y="226">${tag || ''}</text>`;
  }).join('');
  const lines = ['high', 'low'].map((key, k) => {
    const color = k ? '#047762' : '#be4b0b';
    const xy = (d, i) => x(i) + ',' + y(d[key]);
    const segments = history.map((d, i) => {
      const join = i && offsets[i] === offsets[i - 1] + 1;
      return (join ? 'L' : 'M') + xy(d, i);
    });
    return `<g stroke="${color}" stroke-width="2.5" fill="none">
      <path d="${segments.join(' ')}"/>
      <polyline stroke-dasharray="6 4" points="${all.map(xy).slice(history.length).join(' ')}"/>
      ${points.map((d, i) => `<circle cx="${x(i + history.length)}" cy="${y(d[key])}" r="3.5" fill="white"/>`).join('')}
    </g>`;
  }).join('');
  const measured = model.checks >= 28;
  const verdict = !measured ? '样本不足 28 天' : model.validated
    ? '预测误差低于基准' : '沿用上周价格表现更好或持平';
  const season = model.season;
  const trend = model.trend;
  const meanShare = points.reduce((sum, d) => sum + d.share, 0) / points.length;
  const trendText = value => !Number.isFinite(value) ? '样本不足' : (value > 0 ? '+' : '') + pct(value);
  const cards = points.map(d => `<div class="${d.holiday ? 'holiday' : d.work ? 'makeup' : d.weekend ? 'rest' : ''}">
    <span>${short(d.date)} 周${'一二三四五六日'[d.weekday]}</span>
    <small>${d.label}${d.before ? ' · 节前' : d.after ? ' · 节后' : ''}${d.season?.age === 0 ? ' · ' + d.season.name + d.season.kind : ''}</small>
    <b>${num(d.low)}</b><b>${num(d.high)}</b>
  </div>`).join('');
  return `<section class="outlook">
    <h3>未来七天价格预测</h3>
    <p>橙线为最高价，绿线为最低价。实线是历史记录，虚线是预测。</p>
    <details id="forecast-extra" ${expandedForecast ? 'open' : ''}>
      <summary>趋势、赛季与历史预测误差</summary>
    <div class="trend-context">
      <div>中期趋势 · 20 / 60 日<b>${trendText(trend.medium)}</b><small>短期均价相对中期均价</small></div>
      <div>长期趋势 · 60 / 120 日<b>${trendText(trend.long)}</b><small>中期均价相对长期均价</small></div>
      <div>赛季进度<b>${season ? season.name + ' · ' + season.kind : '暂无记录'}</b><small>${season ? '距 ' + season.date + ' 已过 ' + season.age + ' 天' : '日期待补充'}</small></div>
      <div>下次更新估计<b>${season?.next || '—'}</b><small>按 45 天推算，实际日期待公告确认</small></div>
    </div>
    <p>${model.start} 至 ${model.end} · ${model.count} 条完整日线</p>
    <p>${verdict} · 验证 ${model.checks} 天 · 预测误差 ${pct(model.error)} · 同星期基准 ${pct(model.baselineError)}</p>
    <p>基础模型误差 ${pct(model.simpleError)} · 加入赛季和趋势后 ${pct(model.extendedError)} · 增强模型平均权重 ${pct(meanShare * 100)}</p>
    </details>
    <div class="forecast-scroll">
      <svg viewBox="0 0 946 238" role="img" aria-label="近七条日线和未来七天预测，橙色为日高价，绿色为日低价">
        ${labels}${grid}${lines}
        <text x="${(x(history.length - 1) + x(history.length)) / 2}" y="20" text-anchor="middle">待更新</text>
      </svg>
      <div class="day-grid"><div><span>北京时间</span><small>日历</small><b>预测最低</b><b>预测最高</b></div>${cards}</div>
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

function historyHtml(row) {
  if (!row.weeks.length) return '<p>还没有可以配对的完整买卖记录。</p>';
  const scale = Math.max(...row.weeks.map(w => Math.abs(w.rate)), 1);
  const rows = row.weeks.map(w => {
    const width = Math.abs(w.rate) / scale * 49;
    const left = w.rate < 0 ? 50 - width : 50;
    return `<tr>
      <td>${short(w.monday)}${w.measured ? ' 采样' : ''}</td><td>${num(w.buy)}</td><td>${num(w.sell)}</td>
      <td>${num(w.predicted)}</td>
      <td class="bar" aria-hidden="true"><i style="left:${left}%;width:${width}%" class="${w.rate < 0 ? 'loss' : ''}"></i></td>
      <td>${pct(w.rate)}</td>
    </tr>`;
  }).join('');
  return `
    <h3>如果成交价没那么理想</h3>
    <div class="scenarios">
      <div>基础情景<b>${pct(row.median)}</b></div>
      <div>买贵卖低<b>${pct(row.stress)}</b></div>
      <div>都按日内中点<b>${pct(row.midpoint)}</b></div>
    </div>
    <p>以上均为每周净收益率的中位数。按日内中点比较，${row.weeks.length} 周里有 ${row.higherWeeks} 周的周末价格高于工作日。${row.midpoint < 0 ? '如果只能按日内中点成交，扣税后典型一周会亏钱。' : ''}</p>
    <h3>逐周模拟 · ${row.weeks.length} 周中亏损 ${row.losses} 周</h3>
    <p>偏弱周收益 ${pct(row.q25)}（下四分位） · 最差周 ${pct(row.worst)}${row.losses ? ' · 亏损周平均每发亏 ' + num(row.averageLoss) : ''}</p>
    <table aria-label="每周模拟买卖与预测">
      <thead><tr><th>周一</th><th>买价</th><th>卖价</th><th>事前预测卖价</th><th class="bar-title">亏损　│　盈利</th><th>净收益率</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p>每次用该周一以前的数据预测，再与该周模拟卖价对照。至少需要 3 个历史有效周。${row.checks
      ? `共验证 ${row.checks} 次，绝对百分比误差中位数为 ${pct(row.error)}。`
      : '暂时没有可验证的预测。'}回测使用采样报价或日线模拟，实际成交可能有偏差。</p>`;
}

function showItem(row) {
  const detail = $('#detail');
  detail.hidden = !row;
  if (!row) return;
  const quote = $('#quote');
  const entered = selected === row.id && quote && quote.value !== quote.defaultValue ? quote.value : null;
  const focused = quote && document.activeElement === quote;
  const outlook = forecastHtml(row);
  const expanded = $('#history')?.open && selected === row.id;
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
  const why = row.live.qualified
    ? `${row.weeks.length} 周中有 ${row.higherWeeks} 周周末涨价，亏损 ${row.losses} 周。买贵卖低时，典型一周仍赚 ${pct(row.stress)}。`
    : '观望 · ' + escapeHtml(reasons) + '。';
  const cost = live.label !== '卖价达标' && live.price > live.limit
    ? `现价还需降 ${num(live.price - live.limit)} 才到买入上限。` : '';
  const calc = live.conservativeNet === undefined ? '' : `
    <div class="math">
      <div>买入上限<b>${num(live.limit)}</b><small>预留 5% 收益</small></div>
      <div>现价保守收益率<b>${pct(live.margin)}</b><small>每发预计净利 ${signed(live.conservativeNet - live.price)}</small></div>
      <div>按上限买净利<b>${signed(live.limitProfit)}</b><small>按预计卖价扣税后，每发</small></div>
      <div>保守到手价<b>${num(live.conservativeNet)}</b><small>已扣税并考虑价格波动</small></div>
    </div>`;
  const timeline = detail.querySelector('price-timeline') || document.createElement('price-timeline');
  detail.innerHTML = `
    <div class="detail-top">
      <h2>第 ${row.place} 名　${escapeHtml(row.name)}</h2>
      <a href="/?${query}#workspace">查看原始曲线 ↗</a>
    </div>
    <p class="decision">${why} <strong>${cost}</strong></p>
    <div id="timeline-slot"></div>
    ${outlook}
    ${calc}
    ${liveHtml(row)}
    ${projectionHtml(row)}
    <details id="history" ${expanded ? 'open' : ''}>
      <summary>查看逐周回测、压力测试与预测误差</summary>
      <p>分时采样 ${row.measuredWeeks} 周 · 日线模拟 ${row.weeks.length - row.measuredWeeks} 周</p>
      ${historyHtml(row)}
      <p class="flags">最近 14 天异常日期　${row.flags.length ? row.flags.map(short).join('、') : '未标记'} · 最新日线 ${row.latest || '暂无'}</p>
    </details>`;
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
  $('#signal-count').textContent = signals.length;
  $('#all-count').textContent = items.length;
  const daily = market.dailyMinutes % 60 ? market.dailyMinutes + ' 分钟' : market.dailyMinutes / 60 + ' 小时';
  $('#schedule').textContent = '最新完整日线 ' + (board.cutoff || '待同步') + '　·　每 ' + daily + ' 检查日线，每分钟检查现价';
  const progress = compared.length
    ? `较上轮 <b>${changed.length}</b> 款变价 · 默认榜 <b>${moved.length}</b> 款换位` : '等待连续两轮有效报价';
  const buys = signals.filter(row => row.live.label === '买价达标').length;
  const phase = '买价达标 ' + buys + ' 款 · 卖价达标 ' + (signals.length - buys) + ' 款';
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

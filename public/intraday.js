'use strict';

(() => {
  const series = [
    ['high', '最高价', '#ffb41b'],
    ['avg', '均价', '#25c6fa'],
    ['low', '最低价', '#21d585'],
  ];
  const options = [['24h', '24 小时'], ['7d', '7 天'], ['30d', '30 天']];
  const fmt = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
  const clock = ms => new Date(ms + 28800000).toISOString().slice(5, 16).replace('T', ' ');
  let range = '24h';

  class PriceTimeline extends HTMLElement {
    static observedAttributes = ['item'];

    connectedCallback() {
      if (this.canvas && this.data?.id === this.getAttribute('item') && this.data.range === range) {
        this.resize.observe(this.canvas);
        document.addEventListener('visibilitychange', this.onVisible);
        if (Date.now() >= this.next) this.load();
        else this.timer = setTimeout(this.onVisible, this.next - Date.now());
        return;
      }
      this.innerHTML = `
        <div class="pt-head"><strong>分时价格</strong>
          <div role="group" aria-label="分时时间范围">${options.map(([value, label]) =>
            `<button type="button" data-range="${value}">${label}</button>`).join('')}</div>
        </div>
        <div class="pt-meta" role="status"></div>
        <canvas tabindex="0" role="img" aria-label="北京时间分时高低价与均价，方向键查看各时点"></canvas>
        <div class="pt-key" aria-label="所选时间的报价">
          <time></time>
          ${series.map(([key, label]) => `<span class="pt-${key}">${label} <b>—</b></span>`).join('')}
        </div>`;
      this.onclick = event => {
        const button = event.target.closest('[data-range]');
        if (button && range !== button.dataset.range) {
          range = button.dataset.range;
          this.load(true);
        }
      };
      this.canvas = this.querySelector('canvas');
      this.canvas.onpointermove = this.canvas.onpointerdown = event => {
        if (!this.data) return;
        const bounds = this.canvas.getBoundingClientRect();
        const position = (event.clientX - bounds.left - this.left) / (bounds.width - this.left - 12);
        const rows = this.data.points;
        const time = rows[0].ts + position * (rows.at(-1).ts - rows[0].ts);
        this.index = rows.reduce((best, point, i) =>
          Math.abs(point.ts - time) < Math.abs(rows[best].ts - time) ? i : best, 0);
        this.draw();
      };
      this.canvas.onpointerleave = event => {
        if (event.pointerType === 'mouse') this.resetPoint();
      };
      this.canvas.onkeydown = event => {
        if (!this.data) return;
        if (event.key === 'Escape') return this.resetPoint();
        if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        event.preventDefault();
        const last = this.data.points.length - 1;
        this.index = Math.max(0, Math.min(last, (this.index ?? last) + (event.key === 'ArrowLeft' ? -1 : 1)));
        this.draw();
      };
      this.resize = new ResizeObserver(() => this.draw());
      this.resize.observe(this.canvas);
      this.onVisible = () => {
        if (!document.hidden && Date.now() >= this.next) this.load();
      };
      document.addEventListener('visibilitychange', this.onVisible);
      this.load(true);
    }

    disconnectedCallback() {
      clearTimeout(this.timer);
      this.request?.abort();
      this.resize?.disconnect();
      document.removeEventListener('visibilitychange', this.onVisible);
    }

    attributeChangedCallback(name, oldId, newId) {
      if (this.canvas && this.isConnected && oldId !== newId) this.load(true);
    }

    resetPoint() {
      this.index = null;
      this.draw();
    }

    async load(reset = false) {
      clearTimeout(this.timer);
      this.request?.abort();
      const controller = new AbortController();
      this.request = controller;
      const meta = this.querySelector('.pt-meta');
      if (reset) {
        this.index = null;
        this.data = null;
        this.canvas.width = this.canvas.width;
        this.querySelector('time').textContent = '';
        for (const b of this.querySelectorAll('.pt-key b')) b.textContent = '—';
        meta.textContent = '正在加载分时行情…';
        for (const button of this.querySelectorAll('[data-range]')) {
          button.setAttribute('aria-pressed', button.dataset.range === range);
        }
      }
      try {
        const query = new URLSearchParams({ item: this.getAttribute('item'), range });
        const response = await fetch('/api/intraday?' + query, {
          cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
        });
        if (response.status === 401) return location.reload();
        const data = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok) throw new Error(data.error?.message || '暂时无法获取分时行情');
        const selectedTime = this.index == null ? null : this.data?.points[this.index]?.ts;
        this.data = data;
        const found = data.points.findIndex(p => p.ts === selectedTime);
        this.index = found < 0 ? null : found;
        const last = data.points.at(-1);
        const lag = data.serverTime - last.ts;
        const unit = data.minutes === 60 ? '1 小时' : data.minutes + ' 分钟';
        const status = data.offline ? '同步失败，显示缓存' : lag > 2 * data.minutes * 60000 + 300000
          ? '报价延迟' : '每分钟检查更新';
        meta.textContent = '北京时间 · 每点 ' + unit + ' · 最新 ' + clock(last.ts) + ' · ' + status;
        this.draw();
      } catch (err) {
        if (controller.signal.aborted) return;
        meta.textContent = (this.data ? '更新失败，保留上次行情' : err.message) + ' · 稍后自动重试';
      }
      this.next = Date.now() + 60000;
      this.timer = setTimeout(this.onVisible, 60000);
    }

    draw() {
      if (!this.data || !this.isConnected) return;
      const canvas = this.canvas;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (!w || !h) return;
      const dpi = window.devicePixelRatio || 1;
      canvas.width = Math.round(w * dpi);
      canvas.height = Math.round(h * dpi);
      const ctx = canvas.getContext('2d');
      ctx.scale(dpi, dpi);
      const rows = this.data.points;
      const first = rows[0].ts;
      const last = rows.at(-1).ts;
      const min = Math.min(...rows.map(p => p.low));
      const max = Math.max(...rows.map(p => p.high));
      const unit = Math.max(1, (max - min) / 4);
      const base = 10 ** Math.floor(Math.log10(unit));
      const step = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find(v => v * base >= unit) * base;
      const floor = Math.max(0, Math.floor(min / step) * step - (min % step === 0 ? step : 0));
      const ceiling = Math.ceil(max / step) * step + (max % step === 0 ? step : 0);
      ctx.font = '12px "Microsoft YaHei", sans-serif';
      this.left = Math.ceil(ctx.measureText(fmt.format(ceiling)).width) + 14;
      const left = this.left;
      const right = w - 12;
      const bottom = h - 36;
      const x = ts => left + (ts - first) / (last - first || 1) * (right - left);
      const y = price => bottom - (bottom - 14) * (price - floor) / (ceiling - floor);
      ctx.fillStyle = '#a9b7c7';
      ctx.strokeStyle = '#303945';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 5]);
      ctx.textAlign = 'right';
      ctx.beginPath();
      for (let price = floor; price <= ceiling; price += step) {
        ctx.moveTo(left, y(price));
        ctx.lineTo(right, y(price));
        ctx.fillText(fmt.format(price), left - 8, y(price) + 4);
      }
      const divisions = Math.max(1, Math.min(7, Math.floor((right - left) / 103), rows.length - 1));
      for (let i = 0; i <= divisions; i++) {
        const ts = first + Math.round((last - first) * i / divisions / 60000) * 60000;
        const pos = x(ts);
        ctx.moveTo(pos, 14);
        ctx.lineTo(pos, bottom);
        ctx.textAlign = i === 0 ? 'left' : i === divisions ? 'right' : 'center';
        const label = clock(ts);
        ctx.fillText(label.slice(6), pos, bottom + 15);
        ctx.fillText(label.slice(0, 5), pos, bottom + 30);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      const active = rows[this.index ?? rows.length - 1];
      if (this.index != null) {
        ctx.strokeStyle = '#c4cfd9';
        ctx.beginPath();
        ctx.moveTo(x(active.ts), 14);
        ctx.lineTo(x(active.ts), bottom);
        ctx.stroke();
      }
      for (const [key, , color] of series) {
        ctx.beginPath();
        ctx.strokeStyle = color;
        ctx.lineJoin = 'round';
        ctx.lineWidth = 2;
        rows.forEach((p, i) => {
          if (!i || p.ts - rows[i - 1].ts > this.data.minutes * 60000) ctx.moveTo(x(p.ts), y(p[key]));
          else ctx.lineTo(x(p.ts), y(p[key]));
        });
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(x(active.ts), y(active[key]), 3, 0, Math.PI * 2);
        ctx.fillStyle = '#0b0f15';
        ctx.fill();
        ctx.stroke();
        this.querySelector('.pt-' + key + ' b').textContent = fmt.format(active[key]);
      }
      this.querySelector('time').textContent = clock(active.ts);
    }
  }
  customElements.define('price-timeline', PriceTimeline);
})();

import { $, api, avatar, badge, date, empty, esc, icon, problem } from './shell.js';

function chart(trend) {
  const max = Math.max(4, ...trend.flatMap(d => [d.users, d.messages]));
  const step = Math.ceil(max / 4);
  const dx = 552 / trend.length;
  const width = Math.min(16, dx * .33);
  const lines = Array.from({length:5}, (_, i) => {
    const y = 186 - 42 * i;
    return `<text x="35" y="${y+4}" text-anchor="end">${i * step}</text><path d="M45 ${y}H597"/>`;
  });
  const bars = trend.map(({day, users, messages}, i) => {
    const x = 45 + (i + .5) * dx;
    const bar = (n, offset, color) => {
      const h = n * 42 / step;
      return `<rect x="${x+offset}" y="${186-h}" width="${width}" height="${h}" rx="2" fill="${color}"/>`;
    };
    const label = trend.length === 7 || i % 5 === 2 ? `<text x="${x}" y="212" text-anchor="middle">${day.slice(5).replace('-', '/')}</text>` : '';
    return `<g><title>${day}　注册 ${users}　留言 ${messages}</title>${bar(users,-width-1,'#159483')}${bar(messages,1,'#8795e5')}${label}<rect fill="transparent" x="${x-dx/2}" y="0" width="${dx}" height="190"/></g>`;
  });
  return `<svg class="chart" viewBox="0 0 610 225" aria-label="新增用户和留言趋势" role="img">${lines.join('')}${bars.join('')}</svg>`;
}

export function mount() {
  $('tools').innerHTML = '<select id="range" aria-label="统计周期"><option value="7">最近 7 天</option><option value="30">最近 30 天</option></select>';
  let request = 0;
  async function refresh() {
    const run = ++request;
    const {totals, latest, entries, trend} = await api('admin/overview?days=' + $('range').value);
    if (run !== request) return;
    const today = trend.at(-1);
    const tiles = [
      ['注册用户', totals.users, `今日新增 ${today.users}`, 'Users', 'teal', '/admin/users'],
      ['聊天留言', totals.messages, `今日新增 ${today.messages}`, 'MessagesSquare', 'iris', '/admin/chat'],
      ['内容条目', entries.defaults + entries.resident + entries.workshop, `主线 ${entries.defaults} · 常驻 ${entries.resident} · 工坊 ${entries.workshop}`, 'BookOpen', 'blue', '/admin/content'],
      ['待审核', entries.pending, '审核队列', 'ClipboardCheck', 'amber', '/admin/content?module=review'],
    ];
    $('view').innerHTML = `<div class="metrics">${tiles.map(([label,num,detail,glyph,tone,href]) =>
      `<a href="${href}"><span class="metric-icon ${tone}">${icon(glyph)}</span><div>${label}<strong>${num.toLocaleString()}</strong><small>${detail}</small></div>${icon('ArrowUpRight')}</a>`).join('')}</div>
      <div class="overview">
        <section><div class="row"><h2>活跃趋势</h2><div class="spacer"></div><small>北京时间</small></div>
          <div class="legend"><span>新增用户</span><span>新增留言</span></div>${chart(trend)}
          <details><summary>每日明细</summary><table><thead><tr><th>日期</th><th>注册</th><th>留言</th></tr></thead><tbody>${trend.slice().reverse().map(d => `<tr><td>${d.day}</td><td>${d.users}</td><td>${d.messages}</td></tr>`).join('')}</tbody></table></details>
        </section>
        <section><div class="row"><h2>最近注册</h2><div class="spacer"></div><a class="link" href="/admin/users">全部用户 ${icon('ChevronRight')}</a></div>
          <div class="recent">${latest.map(u => `<a href="/admin/users?q=${encodeURIComponent(u.username)}">${avatar(u.username)}<b>${esc(u.username)}</b>${u.role === 'admin' ? badge('管理员', 'teal') : ''}<small>${date(u.created_at).slice(5)}</small></a>`).join('') || empty('暂无用户')}</div>
        </section>
      </div>`;
  }
  $('range').onchange = () => { problem(null); refresh().catch(problem); };
  return refresh;
}

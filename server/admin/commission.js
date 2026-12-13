import { $, api, busy, date, esc, icon, notify } from './shell.js';

const fields = {
  collectionPercent: '付费收录兑换权 (%)',
  firstRedemptionPercent: '首次兑换实物 (%)',
  repeatRedemptionPercent: '再次兑换实物 (%)',
};
const kinds = { collect:'收录兑换权', redeem:'首次兑换', repeat_redeem:'再次兑换' };
const number = value => value.toLocaleString('zh-CN');

export function mount() {
  const keys = Object.keys(fields);
  $('view').innerHTML = `<div class='commission'>
    <form id='commissionForm'>
      <h2>平台抽成</h2>
      <p>买家按标价支付，抽成从作者收益里扣。按整数狄隆向下取整；0% 不抽成。</p>
      <div class='fields'>${keys.map(key => `<label>${fields[key]}<input id='${key}' type='number' min='0' max='100' step='1' required disabled></label>`).join('')}</div>
      <div class='row'><button type='submit' id='saveCommission' class='primary' disabled>${icon('Save')}保存抽成比例</button></div>
      <p id='commissionError' role='alert'></p>
    </form>
    <section><h2>平台累计抽成</h2><p><strong id='commissionTotal'>…</strong> 狄隆</p>
      <h3>最近 20 笔抽成</h3><p id='commissionEmpty' hidden>暂无抽成记录。</p><ul class='commission-history' id='commissionHistory'></ul></section>
  </div>`;
  let generation = 0, saving = false;
  function show(data) {
    for (const key of keys) { $(key).value = data[key]; $(key).disabled = false; }
    $('saveCommission').disabled = false;
    $('commissionTotal').textContent = number(data.total);
    $('commissionEmpty').hidden = !!data.recent.length;
    $('commissionHistory').innerHTML = data.recent.map(row => `<li>
      <div><b>${esc(row.label)}</b> · ${kinds[row.kind]}<time datetime='${esc(row.createdAt)}'>${esc(date(row.createdAt))}</time></div>
      <strong>+${number(row.amount)} 狄隆</strong><small>买家实付 ${number(row.gross)} · 作者实收 ${number(row.gross - row.amount)} · ${row.percent}%</small>
    </li>`).join('');
  }
  async function refresh() {
    if (saving) return;
    const run = ++generation;
    const data = await api('admin/workshop/commission');
    if (run === generation) show(data);
  }
  $('commissionForm').onsubmit = event => {
    event.preventDefault();
    return busy($('saveCommission'), async () => {
      const settings = Object.fromEntries(keys.map(key => [key, $(key).valueAsNumber]));
      generation++;
      saving = true;
      for (const key of keys) $(key).disabled = true;
      try {
        show(await api('admin/workshop/commission', settings));
        notify('抽成比例已保存');
      } finally {
        saving = false;
        for (const key of keys) $(key).disabled = false;
      }
    }, $('commissionError'));
  };
  return refresh;
}

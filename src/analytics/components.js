export function node(tag, className, label) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (label != null) element.textContent = label;
  return element;
}

export function button(label, listener, className = '') {
  const element = node('button', className, label);
  element.type = 'button';
  element.addEventListener('click', listener);
  return element;
}

export function externalLink(label, url) {
  const element = node('a', '', label);
  element.href = url;
  element.rel = 'noreferrer';
  element.target = '_blank';
  return element;
}

const compactNumber = new Intl.NumberFormat('en', { notation:'compact', maximumFractionDigits:2 });
const exactNumber = new Intl.NumberFormat('en', { maximumFractionDigits:2 });
const dollars = new Intl.NumberFormat('en', { style:'currency', currency:'USD' });

function time(value) {
  const seconds = typeof value === 'bigint' ? value / 1000n : BigInt(Math.floor(value/1000));
  if (!seconds && value > 0) return '<1s';
  const h=seconds/3600n, m=seconds/60n%60n, s=seconds%60n;
  return [h ? h+'h' : '', m ? m+'m' : '', s || (!h && !m) ? s+'s' : ''].filter(Boolean).join(' ');
}

export function formatMetric(value, metric, compact = false) {
  if (value == null) return '—';
  if (metric === 'cost' || metric === 'costPerTurn') {
    if (value > 0 && value < 0.01) return '<$0.01';
    return dollars.format(value);
  }
  if (['human','execution','timePerTurn'].includes(metric)) return time(value);
  return (compact ? compactNumber : exactNumber).format(value);
}

export function setOptions(select, options, selected) {
  if (select.options.length !== options.length
      || options.some(([value, label],i)=>select.options[i].value!==value || select.options[i].text!==label)) {
    select.replaceChildren(...options.map(([value,label])=>{
      const option = node('option','',label);
      option.value = value;
      return option;
    }));
  }
  select.value = selected;
}

export function formatCost(result) {
  const amount = formatMetric(result.value, 'cost');
  if (result.state === 'unavailable') return '—';
  return result.state === 'partial' ? amount + ' · partial' : amount;
}

export function pricingNote(result) {
  if (result.state === 'unavailable') return 'No usage with enough pricing evidence.';
  const parts = [result.priced.toLocaleString() + ' priced measurements'];
  if (result.unpriced) parts.push(result.unpriced.toLocaleString() + ' unpriced');
  if (result.knownTokens) parts.push(formatMetric(result.pricedTokens,'tokens',true) + ' of '
    + formatMetric(result.knownTokens,'tokens',true) + ' measured tokens priced');
  if (result.approximate) parts.push('Some tariffs use base rates or inferred cache assumptions');
  return parts.join(' · ');
}

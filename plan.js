// The Plan and To buy screens. Loaded after app.js, and uses its helpers ($, load, save, call, status).
const SVG = 'http://www.w3.org/2000/svg';
const money = n => n.toLocaleString('en', { maximumFractionDigits: 2 });
const cents = n => Math.round(n * 100) / 100;
const thisMonth = () => today().slice(0, 7);
const addMonths = (ym, n) => today(new Date(+ym.slice(0, 4), ym.slice(5) - 1 + n, 1)).slice(0, 7);
const monthName = ym => new Date(+ym.slice(0, 4), ym.slice(5) - 1, 1).toLocaleDateString('en', { month: 'long', year: 'numeric' });
const dayName = date => new Date(date + 'T00:00').toLocaleDateString('en', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });

// Reads "45", "45,50" or "1 200.5". Gives NaN for anything else.
function amountOf(text) {
  const clean = String(text).replace(/\s/g, '').replace(',', '.');
  return /^\d{1,8}(\.\d{1,2})?$/.test(clean) ? +clean : NaN;
}

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

// ---- Data. The sheet is the truth; this device keeps a copy so the screens also open offline. ----

let month = '';
let rows = []; // functions that refresh one line of the plan while a slider moves
let active = null; // the category named in the middle of the chart
let shown = ''; // what the plan screen was last built from
const openCats = new Set();

const items = () => load('items', []);
const payments = () => load('payments', []);
const drafts = () => load('drafts', {})[month] ?? {};
const months = () => load('lists', {}).months ?? [];

function pickMonth() {
  const list = months();
  if (list.includes(month) || !list.length) return;
  month = list.includes(thisMonth()) ? thisMonth() : list[0] > thisMonth() ? list[0] : list.at(-1);
}

function keepState(state) {
  save('state:' + state.month, { spending: state.spending, income: state.income, food: state.food ?? {} });
  const waiting = load('outbox', {});
  save('items', [...state.items.filter(it => !waiting[it.id]), ...Object.values(waiting)]);
  save('payments', state.payments);
  save('waiting', state.waiting ?? []);
  showWaiting();
  showScreens();
}

async function refresh() {
  const config = load('config', null);
  if (!config) return;
  try {
    if (!months().length || !load('lists', {}).foodTypes) {
      const { ok, ...lists } = await call(config, { action: 'lists' });
      save('lists', lists);
      showLists();
    }
    pickMonth();
    if (month) keepState((await call(config, { action: 'state', month })).state);
  } catch (err) {
    if (!$('entry').offsetParent) status(err.fromServer ? err.message : 'No connection. Showing the last copy.', !!err.fromServer);
  }
}

// Sends edited items. The same item can be sent twice safely, because its ID decides the row.
async function sendItems(config) {
  pickMonth();
  for (const item of Object.values(load('outbox', {}))) {
    try {
      const { state, warning } = await call(config, { action: 'item', month, item });
      const waiting = load('outbox', {});
      if (JSON.stringify(waiting[item.id]) === JSON.stringify(item)) delete waiting[item.id]; // not edited meanwhile
      save('outbox', waiting);
      keepState(state);
      status(warning || 'Saved to the sheet', !!warning);
    } catch (err) {
      if (!err.fromServer) throw err;
      status(`${item.name} is not in the sheet yet: ${err.message}`, true);
    }
  }
}

function saveItem(item) {
  save('items', [...items().filter(it => it.id !== item.id), item]);
  save('outbox', { ...load('outbox', {}), [item.id]: item });
  showScreens();
  sync();
}

// ---- What an item means for a month ----

const paidFor = (item, ym) => payments().filter(p => p.item === item.id && (!ym || p.month === ym))
  .reduce((n, p) => cents(n + p.amount), 0);
const runsIn = (item, ym) => item.first <= ym && (!item.last || ym <= item.last);

function dueIn(item, ym) {
  const last = new Date(+ym.slice(0, 4), +ym.slice(5), 0).getDate();
  return `${ym}-${pad(Math.min(last, +item.due.slice(8)))}`;
}

// { due, late, missed } for the next time this item must be paid, or null when nothing is left to pay.
function next(item) {
  if (item.status !== 'open') return null;
  if (!item.repeat) return { due: item.due, late: !!item.due && item.due < today() };
  let ym = item.first > thisMonth() ? item.first : thisMonth();
  if (paidFor(item, ym)) ym = addMonths(ym, 1);
  const before = addMonths(thisMonth(), -1);
  const missed = months().includes(before) && runsIn(item, before) && !paidFor(item, before) ? before : '';
  if (!runsIn(item, ym)) return missed ? { due: dueIn(item, before), late: true, missed } : null;
  const due = dueIn(item, ym);
  return { due, late: due < today(), missed };
}

// Lines for one month: what each item should cost then, and what was paid.
function linesFor(ym) {
  return items().filter(it => it.status !== 'removed').flatMap(it => {
    const now = payments().filter(p => p.item === it.id && p.month === ym);
    const paid = paidFor(it, ym);
    if (it.repeat) {
      if (!runsIn(it, ym) && !now.length) return [];
      // A paid month keeps the price that was expected then, even if the item changed later.
      return [{ it, paid, expected: now.length ? now[0].expected : it.expected, late: !now.length && dueIn(it, ym) < today() }];
    }
    // An unpaid one-off moves along to the current month. One without a date belongs to no month.
    const home = it.status === 'open' && it.due ? (it.due.slice(0, 7) < thisMonth() ? thisMonth() : it.due.slice(0, 7)) : '';
    if (home !== ym && !now.length) return [];
    const before = payments().filter(p => p.item === it.id && p.month < ym).reduce((n, p) => n + p.amount, 0);
    return [{ it, paid, expected: home === ym || it.status === 'done' ? Math.max(0, cents(it.expected - before)) : paid,
      late: it.status === 'open' && !!it.due && it.due < today() }];
  });
}

// ---- Plan screen ----

const incomePlanned = plan => plan.income.reduce((n, l) => n + valueOf('income', l).amount, 0);

// The planned value of a line with any unsaved change applied.
function valueOf(side, line, income) {
  const d = drafts()[side + '|' + line.name];
  const pct = d ? d.pct ?? null : line.pct;
  return { pct, keep: !!d?.keep, changed: !!d, amount: pct != null ? cents(income * pct / 100) : d ? d.amount : line.planned };
}

function change(side, line, value) {
  const all = load('drafts', {});
  const mine = { ...all[month] };
  const key = side + '|' + line.name;
  if (value) mine[key] = { side, name: line.name, keep: !!mine[key]?.keep, ...value };
  else delete mine[key];
  save('drafts', { ...all, [month]: mine });
  updatePlan();
}

function updatePlan() {
  const plan = load('state:' + month, null);
  if (!plan) return;
  const income = incomePlanned(plan);
  const lines = plan.spending.map(l => ({ ...l, ...valueOf('spending', l, income) }));
  const total = cents(lines.reduce((n, l) => n + l.amount, 0));
  rows.forEach(update => update(income, total));

  const left = cents(income - total);
  $('sumIncome').textContent = money(income);
  $('sumPlanned').textContent = money(total);
  $('sumLeft').textContent = money(Math.abs(left));
  $('leftLabel').textContent = left < 0 ? '⚠ Over income' : 'Left to plan';
  $('leftLabel').parentNode.className = left < 0 ? 'bad' : '';
  const changes = Object.keys(drafts()).length;
  $('planSave').hidden = $('planUndo').hidden = !changes;
  $('planSave').textContent = `Save ${changes} ${changes === 1 ? 'change' : 'changes'}`;
  drawPie(lines, total);
}

// The seven biggest categories get a colour and keep it while sliders move and months change.
// The rest are grey slices of their own: more colours could not be told apart.
let colours = null;
function colourOf(name, lines) {
  colours ??= new Map([...lines].sort((a, b) => b.planned - a.planned).slice(0, 7).map((l, i) => [l.name, `var(--c${i + 1})`]));
  return colours.get(name) ?? 'var(--c0)';
}

function drawPie(lines, total) {
  const rank = l => { const i = [...colours?.keys() ?? []].indexOf(l.name); return i < 0 ? 99 : i; };
  let from = 0;
  $('slices').replaceChildren(...(total ? lines : []).filter(l => l.amount > 0).sort((a, b) => rank(a) - rank(b)).map(l => {
    const share = l.amount / total * 100;
    const slice = document.createElementNS(SVG, 'circle');
    const set = { cx: 50, cy: 50, r: 38, pathLength: 100, fill: 'none', stroke: colourOf(l.name, lines),
      'stroke-width': l.name === active ? 22 : 16, 'stroke-dasharray': `${Math.max(share - 0.6, 0.2)} 200`, 'stroke-dashoffset': -from };
    for (const [k, v] of Object.entries(set)) slice.setAttribute(k, v);
    const title = document.createElementNS(SVG, 'title');
    title.textContent = `${l.name}: ${money(l.amount)} MDL, ${share.toFixed(1)}%`;
    slice.append(title);
    slice.onclick = () => { active = active === l.name ? null : l.name; updatePlan(); };
    from += share;
    return slice;
  }));
  const one = lines.find(l => l.name === active);
  $('pieBig').textContent = one ? (total ? one.amount / total * 100 : 0).toFixed(1) + '%' : money(total);
  $('pieSmall').textContent = one ? one.name : 'planned';
}

function amountRow(side, line, lines) {
  const spending = side === 'spending';
  const box = el('input', { inputMode: 'decimal', ariaLabel: `${line.name}, planned` });
  const slider = el('input', { type: 'range', min: 0, ariaLabel: `${line.name}, slider` });
  const unit = el('button', { type: 'button' });
  const keep = el('input', { type: 'checkbox' });
  const keepRow = el('label', { className: 'check' }, keep, 'Use this for the next months too');
  const share = el('b');
  const note = el('p');
  let lastIncome = 0;
  const now = () => valueOf(side, line, lastIncome);
  const top = Math.max(1000, Math.ceil(line.planned * 2 / 1000) * 1000);
  const set = n => change(side, line, now().pct != null ? { pct: Math.min(100, n) } : { amount: n });

  slider.oninput = () => { active = line.name; set(+slider.value); };
  box.onfocus = () => { if (spending) { active = line.name; updatePlan(); } box.select(); };
  box.oninput = () => {
    const n = amountOf(box.value);
    if (n <= (now().pct != null ? 100 : 10000000)) set(n);
  };
  box.onblur = updatePlan;
  unit.onclick = () => {
    const { pct, amount } = now();
    active = line.name;
    change(side, line, pct != null ? { amount } : { pct: lastIncome ? Math.min(100, cents(amount / lastIncome * 100)) : 0 });
  };
  keep.onchange = () => change(side, line, { ...(now().pct != null ? { pct: now().pct } : { amount: now().amount }), keep: keep.checked });

  rows.push((income, total) => {
    lastIncome = income;
    const v = now();
    const value = v.pct ?? v.amount;
    if (document.activeElement !== box) box.value = value;
    slider.max = v.pct != null ? 100 : Math.max(top, v.amount);
    slider.step = v.pct != null ? 1 : slider.max > 5000 ? 50 : 10;
    if (document.activeElement !== slider || +slider.value !== value) slider.value = value;
    unit.textContent = v.pct != null ? '%' : 'MDL';
    unit.ariaLabel = `${line.name} is set in ${v.pct != null ? 'percent of income' : 'MDL'}. Tap to switch.`;
    keepRow.hidden = !v.changed;
    keep.checked = v.keep;
    share.textContent = (total ? (v.amount / total * 100).toFixed(1) + '%' : '0%') + ' of plan';
    const mine = linesFor(month).filter(x => x.it.category === line.name);
    const need = spending ? cents(mine.reduce((n, x) => n + x.expected, 0)) : 0;
    const parts = [v.pct != null ? `${money(v.amount)} MDL` : '', `${spending ? 'Spent' : 'Received'} ${money(line.actual)}`,
      spending && line.actual > v.amount ? `⚠ ${money(cents(line.actual - v.amount))} over plan` : '',
      need > v.amount ? `⚠ Items need ${money(cents(need - v.amount))} more than planned` : ''];
    note.textContent = parts.filter(Boolean).join(' · ');
    note.className = parts[2] || parts[3] ? 'bad' : '';
  });

  const head = el('div', { className: 'head' });
  if (spending) {
    const dot = el('i');
    dot.style.background = colourOf(line.name, lines);
    head.append(dot);
  }
  head.append(el('span', { textContent: line.name }), ...(spending ? [share] : []));
  const li = el('li', { className: 'line' }, head);
  li.append(el('div', { className: spending ? 'set' : 'set plain' }, ...(spending ? [slider, box, unit] : [box])), note, keepRow);
  if (spending) li.append(itemsIn(line.name));
  return li;
}

function itemsIn(category) {
  const mine = linesFor(month).filter(x => x.it.category === category);
  const box = el('details', { open: openCats.has(category) }, el('summary', {
    textContent: mine.length ? `${mine.length} planned ${mine.length === 1 ? 'item' : 'items'}: ${money(cents(mine.reduce((n, x) => n + x.expected, 0)))} MDL`
      : 'Add planned items' }));
  box.ontoggle = () => (box.open ? openCats.add(category) : openCats.delete(category));
  box.append(el('ul', {}, ...mine.map(itemRow)), el('button', { type: 'button', textContent: 'Add item', onclick: () => editItem({ category }) }));
  return box;
}

// Says whether the guess was right, once something was paid.
function verdict({ it, paid, expected, late }) {
  if (!paid) return `expected ${money(expected)}${late ? ' · ⚠ not paid' : ''}`;
  const off = cents(paid - expected);
  const settled = it.repeat || it.status === 'done';
  return `paid ${money(paid)} of ${money(expected)}` + (!settled ? ` · ${off < 0 ? money(-off) + ' to go' : 'not ticked off'}`
    : off ? ` · ${money(Math.abs(off))} ${off > 0 ? 'more' : 'less'} than expected` : ' · as expected');
}

function buttons(it, payable) {
  const box = el('div', { className: 'pair' });
  if (payable) box.append(el('button', { type: 'button', textContent: 'Pay', ariaLabel: `Pay ${it.name}`, onclick: () => payItem(it) }));
  box.append(el('button', { type: 'button', textContent: 'Edit', ariaLabel: `Edit ${it.name}`, onclick: () => editItem(it) }));
  return box;
}

const itemRow = x => el('li', { className: 'item' }, el('div', {}, el('b', { textContent: x.it.name }),
  el('p', { textContent: verdict(x), className: x.late ? 'bad' : '' })), buttons(x.it, x.it.status === 'open'));

function showPlan() {
  const list = months();
  $('monthPick').replaceChildren(...list.map(m => new Option(monthName(m), m, false, m === month)));
  $('monthBack').disabled = list.indexOf(month) <= 0;
  $('monthNext').disabled = list.indexOf(month) === list.length - 1;
  const plan = load('state:' + month, null);
  $('planBody').hidden = !plan;
  if (!plan) { shown = ''; return; }
  const key = JSON.stringify([month, today(), plan, items(), payments()]);
  if (key === shown) return updatePlan(); // rebuilding would drop the slider under a finger
  shown = key;
  showFood(plan);
  rows = [];
  $('incomeList').replaceChildren(...plan.income.map(l => amountRow('income', l)));
  $('planList').replaceChildren(...plan.spending.map(l => amountRow('spending', l, plan.spending)));
  updatePlan();
}

$('planSave').onclick = async () => {
  const saving = month, sent = drafts();
  $('planSave').disabled = true;
  status('Saving the plan…');
  try {
    const { state, kept } = await call(load('config', {}), { action: 'plan', month, changes: Object.values(sent) });
    const all = load('drafts', {});
    // Anything moved while this was on its way stays as an unsaved change.
    all[saving] = Object.fromEntries(Object.entries(all[saving] ?? {}).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(sent[k])));
    save('drafts', all);
    keepState(state);
    status(kept.length ? `Plan saved. Left alone because they have their own amount: ${kept.join(', ')}.` : 'Plan saved');
  } catch (err) {
    status(err.fromServer ? err.message : 'No connection. Your changes are kept here; save again when online.', true);
  } finally {
    $('planSave').disabled = false;
  }
};
$('planUndo').onclick = () => {
  save('drafts', { ...load('drafts', {}), [month]: {} });
  updatePlan();
};

function goMonth(ym) {
  month = ym;
  status('');
  showPlan();
  refresh();
}
$('monthPick').onchange = () => goMonth($('monthPick').value);
$('monthBack').onclick = () => goMonth(months()[months().indexOf(month) - 1]);
$('monthNext').onclick = () => goMonth(months()[months().indexOf(month) + 1]);

// ---- To buy screen ----

function showBuy() {
  const list = items().map(it => ({ it, n: next(it) })).filter(x => x.n)
    .sort((a, b) => (a.n.due || '9') < (b.n.due || '9') ? -1 : 1);
  const groups = [['Late', x => x.n.late], ['Coming up', x => x.n.due && !x.n.late], ['Someday', x => !x.n.due]];
  $('buyList').replaceChildren(...groups.flatMap(([title, test]) => {
    const mine = list.filter(test);
    return mine.length ? [el('h2', { textContent: title }), el('ul', {}, ...mine.map(({ it, n }) => {
      const paid = it.repeat ? 0 : paidFor(it);
      const facts = [n.due ? dayName(n.due) : '', it.repeat ? 'every month' : '', it.category, it.expected ? `${money(it.expected)} MDL` : '',
        paid ? `paid ${money(paid)}` : '', n.missed ? `⚠ not paid in ${monthName(n.missed)}` : ''];
      return el('li', { className: 'item' }, el('div', {}, el('b', { textContent: it.name }),
        el('p', { textContent: facts.filter(Boolean).join(' · '), className: n.late || n.missed ? 'bad' : '' })), buttons(it, true));
    }))] : [];
  }));
  if (!list.length) $('buyList').append(el('p', { textContent: 'Nothing to buy. Add something, with a date if you want a reminder.' }));
  const done = items().filter(it => it.status === 'done');
  $('bought').hidden = !done.length;
  $('boughtList').replaceChildren(...done.reverse().map(it =>
    itemRow({ it, paid: paidFor(it), expected: it.expected })));
}

// ---- Item window ----

let editing = null;
function editItem(it) {
  editing = it;
  $('itemTitle').textContent = it.id ? 'Edit item' : 'New item';
  $('itemCategory').replaceChildren(...load('lists', {}).categories.map(c => new Option(c)));
  $('itemName').value = it.name ?? '';
  $('itemCategory').value = it.category ?? load('lists', {}).categories[0];
  $('itemCost').value = it.expected || '';
  $('itemDue').value = it.due ?? '';
  $('itemRepeat').checked = !!it.repeat;
  $('itemLast').value = it.last ?? '';
  $('lastRow').hidden = !it.repeat;
  $('itemRemove').hidden = !it.id;
  $('itemReopen').hidden = it.status !== 'done';
  $('itemError').textContent = '';
  $('itemWindow').showModal();
}
$('itemRepeat').onchange = () => { $('lastRow').hidden = !$('itemRepeat').checked; };
$('itemClose').onclick = () => $('itemWindow').close();

function storeItem(status_) {
  const repeat = $('itemRepeat').checked, due = $('itemDue').value;
  const cost = $('itemCost').value.trim() ? amountOf($('itemCost').value) : 0;
  const last = repeat ? $('itemLast').value.trim() : '';
  const error = !$('itemName').value.trim() ? 'Give it a name'
    : !(cost <= 1000000) ? 'Enter a cost like 45 or 45,50'
      : repeat && !due ? 'A monthly item needs the date of its first payment'
        : last && !/^20\d\d-(0[1-9]|1[0-2])$/.test(last) ? 'Write the last month like 2027-08'
          : last && last < due.slice(0, 7) ? 'The last month is before the first payment' : '';
  $('itemError').textContent = error;
  if (error) return;
  saveItem({ id: editing.id ?? crypto.randomUUID(), name: $('itemName').value.trim(), category: $('itemCategory').value,
    expected: cost, due, repeat, first: repeat ? due.slice(0, 7) : '', last, status: status_ });
  $('itemWindow').close();
}
$('itemForm').onsubmit = e => { e.preventDefault(); storeItem(editing.status ?? 'open'); };
$('itemReopen').onclick = () => storeItem('open');
$('itemRemove').onclick = () => {
  saveItem({ ...editing, status: 'removed' });
  $('itemWindow').close();
};
$('buyAdd').onclick = () => editItem({});

// ---- Linking a purchase to an item, on the Add screen ----

function showLinks(selected = '') {
  showProducts();
  const category = kind() === 'spending' && new FormData($('entry')).get('category');
  const mine = category ? items().filter(it => it.category === category && it.status === 'open' && (!it.repeat || next(it))) : [];
  $('linkRow').hidden = !mine.length;
  $('link').replaceChildren(new Option('Not a planned item', ''),
    ...mine.map(it => new Option(it.name + (it.expected ? ` (${money(it.expected)} MDL)` : ''), it.id)));
  $('link').value = mine.some(it => it.id === selected) ? selected : '';
  showDone();
}

const linked = () => items().find(it => it.id === $('link').value);
function showDone() {
  const it = linked();
  $('doneRow').hidden = !it || it.repeat;
  // Ticked by itself once the whole expected amount is paid; the box can still be changed by hand.
  if (it) $('done').checked = paidFor(it) + (amountOf($('amount').value) || 0) >= it.expected;
}
$('link').onchange = () => {
  const it = linked();
  if (it && !$('description').value) $('description').value = it.name;
  if (it && !$('amount').value && it.expected) $('amount').value = Math.max(0, cents(it.expected - (it.repeat ? 0 : paidFor(it)))) || '';
  showDone();
};
$('amount').addEventListener('input', showDone);

function payItem(it) {
  showScreen('add');
  setKind('spending');
  $('amount').value = $('description').value = '';
  for (const r of document.getElementsByName('category')) r.checked = r.value === it.category;
  showLinks(it.id);
  $('link').onchange();
  $('amount').focus();
}

// ---- Products on a receipt ----

let products = []; // { name, price, type }, where type is a food type or, for the rest, a spending category

const isFood = category => (load('lists', {}).food ?? []).includes(category);
const chosen = () => (kind() === 'spending' ? new FormData($('entry')).get('category') : '');

function showProducts() {
  const lists = load('lists', {});
  $('products').hidden = !products.length || !isFood(chosen());
  $('productList').replaceChildren(...products.map(p => {
    const group = (label, names) => el('optgroup', { label }, ...names.map(n => new Option(n, n, false, n === p.type)));
    const price = el('input', { inputMode: 'decimal', value: p.price, ariaLabel: `Price of ${p.name}`, oninput: () => {
      p.price = amountOf(price.value);
      showSplit();
    } });
    const type = el('select', { ariaLabel: `Type of ${p.name}`, onchange: () => { p.type = type.value; showSplit(); } },
      group('Food', lists.foodTypes), group('Not food: save as', lists.categories.filter(c => !isFood(c))));
    return el('li', { className: 'product' }, el('span', { textContent: p.name }), price, type);
  }));
  showSplit();
}

// Divides the amount paid. Everything that is not food gets its own entry; food keeps the rest,
// so the entries always add up to exactly what was paid.
function parts() {
  const paid = amountOf($('amount').value) || 0;
  if ($('products').hidden) return { list: [{ category: chosen(), amount: paid }], error: '' };
  const { foodTypes } = load('lists', {});
  const food = products.filter(p => foodTypes.includes(p.type));
  const other = new Map();
  for (const p of products) {
    if (food.includes(p)) continue;
    const o = other.get(p.type) ?? { category: p.type, amount: 0, names: [] };
    other.set(p.type, { ...o, amount: cents(o.amount + p.price), names: [...o.names, p.name] });
  }
  const rest = cents(paid - [...other.values()].reduce((n, o) => n + o.amount, 0));
  const list = [...(rest !== 0 || food.length ? [{ category: chosen(), amount: rest, products: food }] : []), ...other.values()];
  const error = products.some(p => Number.isNaN(p.price)) ? 'Check the product prices'
    : list.some(x => !(x.amount > 0)) ? 'The split does not fit the amount paid. Check the prices.' : '';
  return { list, error };
}

function showSplit() {
  if ($('products').hidden) return;
  const { list, error } = parts();
  const paid = amountOf($('amount').value) || 0;
  const sum = cents(products.reduce((n, p) => n + p.price, 0));
  $('split').textContent = error || `Saves as: ${list.map(x => `${x.category} ${money(x.amount)}`).join(' + ')}.` +
    (sum !== paid ? ` ⚠ The products add up to ${money(sum)}, not ${money(paid)}. The difference stays in ${chosen()}.` : '');
  $('split').className = error || sum !== paid ? 'bad' : '';
}
$('amount').addEventListener('input', showSplit);

function showFood(plan) {
  const list = Object.entries(plan.food ?? {}).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  const known = cents(list.reduce((n, [, v]) => n + v, 0));
  const spent = cents(plan.spending.filter(l => isFood(l.name)).reduce((n, l) => n + l.actual, 0));
  $('foodNote').textContent = list.length ? `Based on ${money(known)} of ${money(spent)} MDL, the part with a receipt photo.`
    : 'Nothing yet. Add a receipt photo to a Food purchase to see this.';
  $('foodList').replaceChildren(...list.map(([name, n]) => {
    const bar = el('i');
    bar.style.width = `${n / list[0][1] * 100}%`;
    return el('li', { className: 'bar' }, el('span', { textContent: name }),
      el('b', { textContent: `${money(n)} · ${(n / known * 100).toFixed(0)}%` }), bar);
  }));
}

// ---- Apple Pay payments waiting to be finished ----

let finishing = null;

function showWaiting() {
  const sent = new Set(load('queue', []).map(en => en.waiting));
  const list = load('waiting', []).filter(w => !sent.has(w.id));
  $('waitingBox').hidden = !list.length;
  const total = cents(list.reduce((n, w) => n + (w.currency === 'MDL' ? w.amount : 0), 0));
  $('waitingTitle').textContent = `To finish: ${list.length}, ${money(total)} MDL`;
  $('waitingList').replaceChildren(...list.map(w => {
    const twin = list.some(o => o !== w && o.amount === w.amount && o.shop === w.shop && o.when.slice(0, 10) === w.when.slice(0, 10));
    const facts = [w.amount ? `${money(w.amount)} ${w.currency}` : '⚠ amount not readable', `${dayName(w.when.slice(0, 10))}, ${w.when.slice(11)}`,
      twin ? '⚠ listed twice, check it was not one payment' : ''];
    return el('li', { className: 'item' }, el('div', {}, el('b', { textContent: w.shop || 'Unknown shop' }),
      el('p', { textContent: facts.filter(Boolean).join(' · ') })), el('div', { className: 'pair' },
      el('button', { type: 'button', textContent: 'Finish', ariaLabel: `Finish ${w.shop}`, onclick: () => finish(w) }),
      el('button', { type: 'button', textContent: 'Delete', ariaLabel: `Delete ${w.shop}`, onclick: e => dropWaiting(w, e.target) })));
  }));
}

function finish(w) {
  if (photo) closePhoto();
  setKind('spending');
  const last = load('shops', {})[w.shop] ?? {};
  const account = load('cards', {})[w.card];
  $('amount').value = w.currency === 'MDL' && w.amount ? w.amount : '';
  $('description').value = last.description ?? w.shop;
  $('date').value = w.when.slice(0, 10);
  dateTouched = true;
  if (load('lists', {}).accounts.includes(account)) $('account').value = account;
  for (const r of document.getElementsByName('category')) r.checked = r.value === last.category;
  showLinks();
  finishing = w;
  $('finishing').hidden = false;
  $('finishingText').textContent = `Finishing ${w.shop || 'a payment'} · ${w.amount ? `${money(w.amount)} ${w.currency}` : 'amount unknown'} · card: ${w.card || 'unknown'}`;
  $('finishing').scrollIntoView({ block: 'start' });
  status(w.currency !== 'MDL' ? `Paid in ${w.currency}. Enter the amount in MDL.`
    : account ? '' : 'Check "Paid from". The app will remember it for this card.');
}

function stopFinishing() {
  finishing = null;
  $('finishing').hidden = true;
}
$('finishStop').onclick = () => {
  stopFinishing();
  $('amount').value = $('description').value = '';
  $('date').value = today();
  dateTouched = false;
  status('');
};

// What was chosen this time is suggested next time, for the same card and the same shop.
function learn(entry) {
  if (finishing.card) save('cards', { ...load('cards', {}), [finishing.card]: entry.account });
  if (finishing.shop) save('shops', { ...load('shops', {}), [finishing.shop]: { category: entry.category, description: entry.description } });
}

async function dropWaiting(w, button) {
  button.disabled = true;
  try {
    save('waiting', (await call(load('config', {}), { action: 'drop', id: w.id })).waiting);
    if (finishing?.id === w.id) $('finishStop').onclick();
    status(`Deleted ${w.shop}. The "Waiting" tab in the sheet still has it.`);
  } catch (err) {
    status(err.fromServer ? err.message : 'No connection. Delete it when you are online.', true);
  }
  showWaiting();
}

// ---- Switching screens ----

function showScreens() {
  if (!$('plan').hidden) showPlan();
  if (!$('buy').hidden) showBuy();
}

function showScreen(name) {
  for (const id of ['add', 'plan', 'buy']) {
    $(id).hidden = id !== name;
    $('go-' + id).ariaCurrent = id === name ? 'page' : null;
  }
  status('');
  scrollTo(0, 0);
  pickMonth();
  showScreens();
  if (name !== 'add') refresh();
}
for (const id of ['add', 'plan', 'buy']) $('go-' + id).onclick = () => showScreen(id);

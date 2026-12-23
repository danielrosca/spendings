const $ = id => document.getElementById(id);
const load = (key, fallback) => JSON.parse(localStorage.getItem(key)) ?? fallback;
const save = (key, value) => localStorage.setItem(key, JSON.stringify(value));

const pad = n => String(n).padStart(2, '0');
const today = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const clock = (d = new Date()) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
let dateTouched = false;
let syncing = false;
let again = false; // something was saved while a send was running
let photo = null; // decoded picture, kept only in memory
let suggestion = null;

function status(text, bad = false) {
  $('status').textContent = text;
  $('status').className = bad ? 'bad' : '';
}

async function call(config, body) {
  // A plain string body avoids a CORS preflight, which Apps Script cannot answer.
  const res = await fetch(config.url, {
    method: 'POST', body: JSON.stringify({ ...body, token: config.token }), signal: AbortSignal.timeout(body.action === 'receipt' ? 90000 : 40000),
  });
  const out = await res.json();
  if (!out.ok) throw Object.assign(new Error(out.error), { fromServer: true });
  return out;
}

const kind = () => new FormData($('entry')).get('kind');

function showKind() {
  const transfer = kind() === 'transfer';
  if (kind() !== 'spending' && photo) closePhoto();
  $('pick').hidden = kind() !== 'spending';
  $('catset').hidden = $('catset').disabled = transfer;
  showCats();
  $('toRow').hidden = !transfer;
  $('fromLabel').textContent = transfer ? 'From' : kind() === 'income' ? 'Received in' : 'Paid from';
}

function showCats() {
  const lists = load('lists', {});
  $('cats').replaceChildren(...((kind() === 'income' ? lists.income : lists.categories) ?? []).map(c => {
    const label = document.createElement('label');
    const input = Object.assign(document.createElement('input'),
      { type: 'radio', name: 'category', value: c, required: true, onchange: () => showLinks() });
    const span = document.createElement('span');
    span.textContent = c;
    label.append(input, span);
    return label;
  }));
  showLinks();
}

function setKind(value) {
  for (const r of document.getElementsByName('kind')) r.checked = r.value === value;
  showKind();
}

for (const r of document.getElementsByName('kind')) r.onchange = showKind;

const pen = $('canvas').getContext('2d');

function drawPhoto() {
  // DeepSeek shrinks pictures to about 1300x1300 pixels in total, so sending more is wasted.
  const scale = Math.min(1, Math.sqrt(1.69e6 / (photo.width * photo.height)));
  $('canvas').width = Math.round(photo.width * scale);
  $('canvas').height = Math.round(photo.height * scale);
  pen.fillStyle = '#fff';
  pen.fillRect(0, 0, $('canvas').width, $('canvas').height);
  pen.drawImage(photo, 0, 0, $('canvas').width, $('canvas').height);
}

function closePhoto() {
  photo = suggestion = null;
  products = [];
  showProducts();
  $('canvas').width = 0;
  $('photo').value = '';
  $('keep').checked = false;
  $('receipt').hidden = true;
  $('pick').hidden = kind() !== 'spending';
}

function keepPhoto() {
  const [, data] = $('canvas').toDataURL('image/jpeg', 0.85).split(',');
  const file = new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], `receipt-${$('date').value}.jpg`,
    { type: 'image/jpeg' });
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    navigator.share({ files: [file] }).catch(() => {}); // on iPhone: choose Save Image
    return;
  }
  const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(file), download: file.name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
}

function showScore() {
  const s = load('scores', []);
  const count = key => s.filter(x => x[key]).length;
  $('score').textContent = s.length ? `Receipts read: ${s.length}. Right first time: total ${count('total')}, ` +
    `date ${count('date')}, merchant ${count('merchant')}, category ${count('category')}.` : '';
}

$('photo').onchange = async () => {
  const [file] = $('photo').files;
  if (!file) return;
  try {
    photo = await createImageBitmap(file);
  } catch {
    status('This picture cannot be opened here. Try a JPEG or a screenshot.', true);
    $('photo').value = '';
    return;
  }
  drawPhoto();
  $('receipt').hidden = false;
  $('pick').hidden = true;
  status('');
};

let corner = null;
const at = e => {
  const box = $('canvas').getBoundingClientRect();
  return [(e.clientX - box.left) * $('canvas').width / box.width, (e.clientY - box.top) * $('canvas').height / box.height];
};
$('canvas').onpointerdown = e => { corner = at(e); $('canvas').setPointerCapture(e.pointerId); };
$('canvas').onpointerup = e => {
  if (!corner) return;
  const [x, y] = at(e);
  pen.fillStyle = '#000';
  pen.fillRect(corner[0], corner[1], x - corner[0], y - corner[1]);
  corner = null;
};
$('canvas').onpointercancel = () => { corner = null; };
$('undo').onclick = drawPhoto;
$('discard').onclick = closePhoto;

$('read').onclick = async () => {
  const mine = photo;
  $('read').disabled = true;
  status('Reading the receipt…');
  try {
    const image = $('canvas').toDataURL('image/jpeg', 0.85);
    const { receipt } = await call(load('config', {}), { action: 'receipt', image });
    if (photo !== mine) return; // removed while waiting
    suggestion = receipt;
    if (receipt.total && !finishing?.amount) $('amount').value = receipt.total;
    if (receipt.description) $('description').value = receipt.description;
    if (receipt.date) {
      $('date').value = receipt.date;
      dateTouched = true;
    }
    products = receipt.currency && !['MDL', 'LEI'].includes(receipt.currency) ? [] : receipt.products ?? [];
    for (const r of document.getElementsByName('category')) if (receipt.category) r.checked = r.value === receipt.category;
    showLinks();
    $('amount').scrollIntoView({ block: 'center' });
    const missing = ['total', 'date', 'category'].filter(k => !receipt[k]);
    const differs = finishing?.amount && receipt.total && receipt.total !== finishing.amount;
    const foreign = receipt.currency && !['MDL', 'LEI'].includes(receipt.currency);
    status(differs ? `The receipt says ${receipt.total}, but you paid ${finishing.amount}. Is it the right receipt?` : foreign ? `This receipt is in ${receipt.currency}. Enter the amount in MDL.`
      : missing.length ? `Could not read: ${missing.join(', ')}. Fill it in, then Save.`
        : 'Check the amount, category and date, then Save.', differs || foreign || missing.length > 0);
  } catch (err) {
    status(err.fromServer ? err.message : 'Could not reach the server. Type the entry instead.', true);
  } finally {
    $('read').disabled = false;
  }
};

function showLists() {
  const lists = load('lists', null);
  $('entry').hidden = $('nav').hidden = !lists;
  $('settings').open = !lists;
  if (!lists) return;
  $('incomeKind').hidden = !lists.income; // an older backend cannot store income
  $('account').replaceChildren(...lists.accounts.map(a => new Option(a)));
  $('to').replaceChildren(new Option('Choose an account', ''), ...lists.accounts.map(a => new Option(a)));
  const lastAccount = load('account', '');
  if (lists.accounts.includes(lastAccount)) $('account').value = lastAccount;
  showCats();
}

function showQueue() {
  showWaiting();
  $('queue').replaceChildren(...load('queue', []).map(en => {
    const li = document.createElement('li');
    li.textContent = `${en.error ? 'Not saved: ' + en.error : 'Waiting to send'} · ${en.amount} MDL · ` +
      `${en.kind === 'transfer' ? `${en.account} to ${en.to}` : en.category} · ${en.description || 'no description'} `;
    if (en.error) {
      // Only rejected entries can be edited: a waiting one may already be in the sheet.
      li.className = 'bad';
      const remove = () => {
        save('queue', load('queue', []).filter(q => q.id !== en.id));
        showQueue();
      };
      const fix = document.createElement('button');
      fix.textContent = 'Edit';
      fix.onclick = () => {
        setKind(en.kind || 'spending');
        $('to').value = en.to || '';
        $('amount').value = en.amount;
        $('description').value = en.description;
        $('account').value = en.account;
        $('date').value = en.when.slice(0, 10);
        dateTouched = true;
        for (const r of document.getElementsByName('category')) r.checked = r.value === en.category;
        showLinks(en.item);
        $('done').checked = !!en.itemDone;
        stopFinishing();
        if (en.waiting) finishing = { id: en.waiting, when: en.when };
        remove();
      };
      const drop = document.createElement('button');
      drop.textContent = 'Remove';
      drop.onclick = remove;
      li.append(document.createElement('br'), fix, drop);
    }
    return li;
  }));
}

async function sync() {
  const config = load('config', null);
  const waiting = () => load('queue', []).filter(en => !en.error).slice(0, 100);
  const edits = Object.keys(load('outbox', {})).length;
  if (syncing) again = true;
  if (syncing || !config || !(edits || waiting().length)) return;
  syncing = true;
  let sent = false;
  status('Sending…');
  try {
    if (edits) await sendItems(config); // first, so a payment always finds its item in the sheet
    const batch = waiting();
    if (!batch.length) return;
    const { results } = await call(config, { action: 'add', entries: batch });
    const byId = new Map(results.map(r => [r.id, r]));
    // Re-read the queue: entries may have been added while this was in flight.
    save('queue', load('queue', []).flatMap(en => {
      const r = byId.get(en.id);
      return !r ? [en] : r.ok ? [] : [{ ...en, error: r.error }];
    }));
    sent = true;
    const warning = results.find(r => r.warning)?.warning;
    const saved = results.filter(r => r.ok).length;
    status(warning || (saved ? `Saved ${saved} to the sheet` : ''), !!warning);
  } catch (err) {
    status(err.fromServer ? `${err.message}. Your entries are kept on this device.`
      : 'No connection. Kept on this device; it sends when you open the app online.', !!err.fromServer);
  } finally {
    syncing = false;
    showQueue();
  }
  if (sent || again) {
    again = false;
    await sync();
    refresh();
  }
}

$('entry').onsubmit = e => {
  e.preventDefault();
  const amount = amountOf($('amount').value);
  if (!(amount > 0 && amount <= 1000000)) {
    status('Enter an amount like 45 or 45,50', true);
    $('amount').focus();
    return;
  }
  const transfer = kind() === 'transfer';
  if (transfer && (!$('to').value || $('to').value === $('account').value)) {
    status('Choose a different account to transfer to', true);
    $('to').focus();
    return;
  }
  const { list, error } = parts();
  if (error) {
    status(error, true);
    return;
  }
  const date = $('date').value;
  const item = kind() === 'spending' ? linked() : null;
  const entry = {
    id: crypto.randomUUID(),
    amount,
    account: $('account').value,
    ...(transfer ? { kind: 'transfer', to: $('to').value }
      : { kind: kind(), category: new FormData($('entry')).get('category') }),
    ...(item && { item: item.id, expected: item.expected, itemDone: item.repeat || $('done').checked }),
    description: $('description').value.trim(),
    when: finishing?.when.startsWith(date) ? finishing.when : `${date}T${date === today() ? clock() : '00:00'}`,
    ...(finishing && kind() !== 'transfer' && { waiting: finishing.id }),
  };
  // A split receipt becomes one entry per category. They share a group, so one waiting payment covers them all.
  const entries = list.length < 2 && !list[0].products ? [entry] : list.map((x, i) => ({
    ...entry, id: i ? crypto.randomUUID() : entry.id, group: entry.id, amount: x.amount, category: x.category,
    description: (x.names ? `${x.names.join(', ')} (${entry.description})` : entry.description).slice(0, 200),
    ...(x.products?.length && { products: x.products }),
    ...(i && { item: undefined, expected: undefined, itemDone: undefined }),
  }));
  save('queue', [...load('queue', []), ...entries]);
  if (entry.waiting) learn(entry);
  stopFinishing();
  if (item) { // shown at once; the sheet confirms it after sending
    save('payments', [...payments(), { item: item.id, amount: entries[0].amount, expected: item.expected, month: date.slice(0, 7) }]);
    if (entry.itemDone && !item.repeat) save('items', items().map(it => (it.id === item.id ? { ...it, status: 'done' } : it)));
  }
  if (suggestion) {
    save('scores', [...load('scores', []), {
      total: suggestion.total === entry.amount,
      date: suggestion.date === date,
      merchant: !!suggestion.merchant && entry.description.toLowerCase().includes(suggestion.merchant.toLowerCase()),
      category: suggestion.category === entry.category,
    }]);
    showScore();
  }
  if (photo && $('keep').checked) keepPhoto();
  closePhoto();
  setKind('spending');
  $('to').value = '';
  save('account', entry.account);
  $('amount').value = $('description').value = '';
  for (const r of document.getElementsByName('category')) r.checked = false;
  $('date').value = today();
  dateTouched = false;
  showLinks();
  document.activeElement.blur();
  showQueue();
  sync();
};

$('connect').onsubmit = async e => {
  e.preventDefault();
  const config = { url: $('url').value.trim(), token: $('token').value.trim() };
  status('Connecting…');
  try {
    const { ok, ...lists } = await call(config, { action: 'lists' });
    if (config.url !== load('config', {}).url) { // another spreadsheet: forget the old one's plan
      for (const key of Object.keys(localStorage)) if (/^(state:|waiting$|items$|payments$|drafts$)/.test(key)) localStorage.removeItem(key);
    }
    save('config', config);
    save('lists', lists);
    $('token').value = '';
    showLists();
    status('Connected');
    await sync();
    refresh();
  } catch (err) {
    status(err.fromServer ? err.message : 'Could not reach that URL', true);
  }
};

function wake() {
  if (document.hidden) return;
  if (!dateTouched) $('date').value = today(); // the app may have been left open overnight
  sync();
}

$('date').onchange = () => { dateTouched = true; };
addEventListener('online', wake);
document.addEventListener('visibilitychange', () => {
  wake();
  if (!document.hidden) refresh(); // a payment may have arrived meanwhile
});
addEventListener('load', () => { // plan.js is ready by then
  $('url').value = load('config', {}).url ?? '';
  showLists();
  showQueue();
  showScore();
  wake();
  refresh();
});
navigator.storage?.persist?.();
navigator.serviceWorker?.register('sw.js');

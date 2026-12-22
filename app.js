const $ = id => document.getElementById(id);
const load = (key, fallback) => JSON.parse(localStorage.getItem(key)) ?? fallback;
const save = (key, value) => localStorage.setItem(key, JSON.stringify(value));

const pad = n => String(n).padStart(2, '0');
const today = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const clock = (d = new Date()) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
let dateTouched = false;
let syncing = false;

function status(text, bad = false) {
  $('status').textContent = text;
  $('status').className = bad ? 'bad' : '';
}

async function call(config, body) {
  // A plain string body avoids a CORS preflight, which Apps Script cannot answer.
  const res = await fetch(config.url, {
    method: 'POST', body: JSON.stringify({ ...body, token: config.token }), signal: AbortSignal.timeout(40000),
  });
  const out = await res.json();
  if (!out.ok) throw Object.assign(new Error(out.error), { fromServer: true });
  return out;
}

function showLists() {
  const lists = load('lists', null);
  $('entry').hidden = !lists;
  $('settings').open = !lists;
  if (!lists) return;
  $('account').replaceChildren(...lists.accounts.map(a => new Option(a)));
  const lastAccount = load('account', '');
  if (lists.accounts.includes(lastAccount)) $('account').value = lastAccount;
  $('cats').replaceChildren(...lists.categories.map(c => {
    const label = document.createElement('label');
    const input = Object.assign(document.createElement('input'),
      { type: 'radio', name: 'category', value: c, required: true });
    const span = document.createElement('span');
    span.textContent = c;
    label.append(input, span);
    return label;
  }));
}

function showQueue() {
  $('queue').replaceChildren(...load('queue', []).map(en => {
    const li = document.createElement('li');
    li.textContent = `${en.error ? 'Not saved: ' + en.error : 'Waiting to send'} · ${en.amount} MDL · ` +
      `${en.category} · ${en.description || 'no description'} `;
    if (en.error) {
      // Only rejected entries can be edited: a waiting one may already be in the sheet.
      li.className = 'bad';
      const fix = document.createElement('button');
      fix.textContent = 'Edit';
      fix.onclick = () => {
        $('amount').value = en.amount;
        $('description').value = en.description;
        $('account').value = en.account;
        $('date').value = en.when.slice(0, 10);
        dateTouched = true;
        for (const r of document.getElementsByName('category')) r.checked = r.value === en.category;
        save('queue', load('queue', []).filter(q => q.id !== en.id));
        showQueue();
      };
      li.append(document.createElement('br'), fix);
    }
    return li;
  }));
}

async function sync() {
  const config = load('config', null);
  const batch = load('queue', []).filter(en => !en.error).slice(0, 100);
  if (syncing || !config || !batch.length) return;
  syncing = true;
  let sent = false;
  status('Sending…');
  try {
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
  if (sent) sync();
}

$('entry').onsubmit = e => {
  e.preventDefault();
  const text = $('amount').value.replace(/\s/g, '').replace(',', '.');
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(text) || !(+text > 0 && +text <= 1000000)) {
    status('Enter an amount like 45 or 45,50', true);
    $('amount').focus();
    return;
  }
  const date = $('date').value;
  const entry = {
    id: crypto.randomUUID(),
    amount: +text,
    account: $('account').value,
    category: new FormData($('entry')).get('category'),
    description: $('description').value.trim(),
    when: `${date}T${date === today() ? clock() : '00:00'}`,
  };
  save('queue', [...load('queue', []), entry]);
  save('account', entry.account);
  $('amount').value = $('description').value = '';
  for (const r of document.getElementsByName('category')) r.checked = false;
  $('date').value = today();
  dateTouched = false;
  document.activeElement.blur();
  showQueue();
  sync();
};

$('connect').onsubmit = async e => {
  e.preventDefault();
  const config = { url: $('url').value.trim(), token: $('token').value.trim() };
  status('Connecting…');
  try {
    const { categories, accounts } = await call(config, { action: 'lists' });
    save('config', config);
    save('lists', { categories, accounts });
    $('token').value = '';
    showLists();
    status('Connected');
    sync();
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
document.addEventListener('visibilitychange', wake);
$('url').value = load('config', {}).url ?? '';
showLists();
showQueue();
wake();
navigator.storage?.persist?.();
navigator.serviceWorker?.register('sw.js');

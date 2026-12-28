const $ = id => document.getElementById(id), nodes = new Map();
let users = [], myName = '', lost = false;
const el = (tag, text, cls) => { const e = document.createElement(tag); if (text) e.textContent = text; if (cls) e.className = cls; return e; };
const note = t => $('note').textContent = t;
const span = s => s > 86400 ? Math.ceil(s / 86400) + ' days'
  : s > 3600 ? Math.ceil(s / 3600) + ' h'
  : s > 60 ? Math.ceil(s / 60) + ' min' : s + ' s';
const toBottom = () => $('log').scrollTop = $('log').scrollHeight;

async function api(url, data, extra = {}) {
  const opts = data === undefined ? {} : { method: 'POST', body: JSON.stringify(data), ...extra };
  opts.headers = { 'x-tether': '1', ...opts.headers };
  const res = await fetch(url, opts), out = await res.json().catch(() => ({}));
  if (res.status === 401) show(false);
  if (!res.ok) throw new Error(out.error || 'Server unavailable. Try again shortly.');
  return out;
}
const act = p => p.then(refresh).catch(e => note(e.message));
function show(signedIn) {
  $('auth').hidden = signedIn; $('chat').hidden = !signedIn;
  if (!signedIn) { nodes.clear(); $('log').replaceChildren(); $('to').replaceChildren(); }
}
function build(m) {
  const n = el('div', '', m.mine ? 'msg mine' : 'msg'), info = el('small');
  if (m.origin) n.append(el('small', 'Forwarded from ' + m.origin));
  if (m.locked) {
    const b = el('button', 'Open'); b.onclick = () => act(api('/api/open/' + m.id, {})); n.append(b);
  } else {
    if (m.mime) {
      const video = m.mime.startsWith('video/'), v = el(video ? 'video' : 'img');
      v.src = '/media/' + m.id; v.draggable = false; v.oncontextmenu = e => e.preventDefault();
      v[video ? 'onloadedmetadata' : 'onload'] = toBottom;
      if (video) { v.controls = true; v.playsInline = true; v.setAttribute('controlslist', 'nodownload'); v.disablePictureInPicture = true; }
      else v.alt = 'Photo';
      if (m.mine) n.append(v);
      else {
        // Deterrent only: tag received media with the viewer's name.
        if (video) v.setAttribute('controlslist', 'nodownload nofullscreen');
        const box = el('div', '', 'guard');
        box.append(v, el('div', (myName + '   ').repeat(60), 'mark'));
        n.append(box);
      }
    }
    if (m.text) n.append(el('div', m.text));
  }
  n.append(info);
  if (!m.mine && m.fwd && !m.locked) {
    const pick = el('select');
    pick.append(new Option('Forward to…', ''), ...users.filter(u => String(u.id) !== $('to').value).map(u => new Option(u.name, u.id)));
    pick.onfocus = () => { for (const u of users) if (String(u.id) !== $('to').value && ![...pick.options].some(o => o.value == u.id)) pick.append(new Option(u.name, u.id)); };
    pick.onchange = () => act(api('/api/forward/' + m.id, { to: pick.value }).then(() => { note('Forwarded.'); pick.value = ''; }));
    n.append(pick);
  }
  if (m.mine) { const b = el('button', 'Delete for everyone'); b.onclick = () => act(api('/api/delete/' + m.id, {})); n.append(b); }
  return { n, info, key: m.locked + ':' + m.expires };
}
async function refresh() {
  const list = await api('/api/users'), to = $('to'), chosen = to.value;
  users = list.users; myName = list.me.name;
  if (to.options.length !== users.length) { to.replaceChildren(...users.map(u => new Option(u.name, u.id))); if (chosen) to.value = chosen; }
  users.forEach((u, i) => { const label = u.name + (u.unread && String(u.id) !== to.value ? ` (${u.unread} new)` : ''); if (to.options[i].text !== label) to.options[i].text = label; });
  const other = to.value, data = await api('/api/messages?with=' + other);
  if (other !== to.value) return;
  show(true);
  const ids = new Set(data.messages.map(m => m.id));
  for (const [id, v] of nodes) if (!ids.has(id)) { v.n.remove(); nodes.delete(id); }
  for (const m of data.messages) {
    let v = nodes.get(m.id);
    if (!v || v.key !== m.locked + ':' + m.expires) {
      const fresh = build(m);
      if (v) v.n.replaceWith(fresh.n); else { $('log').append(fresh.n); toBottom(); }
      nodes.set(m.id, v = fresh);
    }
    v.info.textContent = (m.expires ? 'Disappears in ' + span(Math.max(0, Math.ceil((m.expires - data.now) / 1000))) : m.life ? 'Timer starts when opened' : 'Kept')
      + (m.fwd ? ', can be forwarded' : ', no forwarding');
  }
}
$('auth').onsubmit = e => {
  e.preventDefault();
  note('');
  act(api('/api/' + (e.submitter?.value || 'login'), { name: $('name').value, password: $('password').value }).then(() => $('password').value = ''));
};
$('out').onclick = () => api('/api/logout', {}).then(() => show(false)).catch(e => note(e.message));
$('to').onchange = () => { nodes.clear(); $('log').replaceChildren(); act(Promise.resolve()); };
$('compose').onsubmit = async e => {
  e.preventDefault();
  const f = $('file').files[0];
  const meta = { to: $('to').value, text: $('text').value.trim(), fwd: $('fwd').checked, life: Number($('life').value), start: $('start').value, hasFile: !!f };
  if (!meta.text && !f) return;
  if (f && f.size > 25 * 1024 * 1024) return note('Files must be under 25 MB');
  $('send').disabled = true; note(f ? 'Uploading…' : '');
  await act(api('/api/send', {}, { body: f || null, headers: { 'x-meta': encodeURIComponent(JSON.stringify(meta)), 'content-type': f ? f.type : 'text/plain' } })
    .then(() => { $('text').value = ''; $('file').value = ''; note(''); }));
  $('send').disabled = false;
};
// Skip polling in background tabs so messages aren't marked as read unseen.
(async function poll() {
  if (!$('chat').hidden && !document.hidden) {
    try {
      await refresh();
      if (lost) { lost = false; note(''); }
    } catch (e) { lost = true; note(e.message); }
  }
  setTimeout(poll, 1500);
})();
refresh().catch(() => show(false));
// Hide received messages when the window is not in use. This cannot stop screenshots.
const away = on => { document.body.classList.toggle('away', on); if (on) document.querySelectorAll('video').forEach(v => v.pause()); };
addEventListener('blur', () => away(true));
addEventListener('focus', () => away(false));
document.addEventListener('visibilitychange', () => away(document.hidden));
addEventListener('keyup', e => { if (e.key === 'PrintScreen') away(true); });
addEventListener('pointerdown', () => away(false));

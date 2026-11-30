/* BIM Twin — стартовый экран: выбор проекта и переход в рабочую область.
 * Работает поверх window.bimAPI (listProjects / createProject / switchProject / окно) и UI-кита (ui/kit.js):
 * значки, подсказки, тосты и диалог ввода — без window.prompt/alert, которых в Electron нет или которые выбиваются из дизайна. */
(function () {
  'use strict';
  var W = window, D = document, ROOT = D.documentElement;
  var $ = function (id) { return D.getElementById(id); };
  var api = W.bimAPI || null;
  // r155: тяжёлые UI-модули (kit/ProjectStorageUI) грузим после первого кадра — они не нужны для показа списка.
  function K() { return W.__lxKit || null; }
  var _lazyLoaded = false;
  function loadLazyUi() {
    if (_lazyLoaded) return; _lazyLoaded = true;
    var files = ['ui/kit.js?v=1330', 'project-storage-ui.js?v=1380'];
    files.forEach(function (src) { try { var s = D.createElement('script'); s.src = src; s.async = true; D.head.appendChild(s); } catch (e) {} });
  }
  var projects = [], selected = null, query = '', opening = false, loadSeq = 0, working = false;
  var STATUS = { 'проект': 'Проект', active: 'Активный', draft: 'Черновик', done: 'Завершён', archived: 'В архиве' };   // служебные значения статуса → подписи

  /* ---------- Мелкие помощники ---------- */
  function el(tag, cls, text) { var n = D.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  function glyph(cls, name, size) { var n = el('span', cls); n.setAttribute('data-ico', name); if (size) n.setAttribute('data-ico-size', String(size)); return n; }
  function hydrate(scope) { if (K() && K().hydrate) K().hydrate(scope || D); else if (W.__lxIcons) W.__lxIcons.hydrate(scope || D); }
  function plural(n, forms) { var a = Math.abs(n) % 100, b = a % 10; return forms[a > 10 && a < 20 ? 2 : b > 1 && b < 5 ? 1 : b === 1 ? 0 : 2]; }
  function say(text, tone) { if (K() && K().toast) K().toast(text, tone ? { tone: tone } : undefined); }
  function why(e) { return (e && e.message) || String(e || 'ошибка'); }
  function store(key, value) { try { W.localStorage.setItem(key, value); } catch (e) { /* хранилище недоступно — выбор просто не запомнится */ } }
  function load1(key) { try { return W.localStorage.getItem(key); } catch (e) { return null; } }

  /* ---------- Тема: общая с рабочей областью (bim.settings), чтобы окна не отличались цветом ---------- */
  function readSettings() { try { var o = JSON.parse(load1('bim.settings') || 'null'); return o && typeof o === 'object' ? o : null; } catch (e) { return null; } }
  function initialTheme() { var s = readSettings(), t = (s && s.theme) || load1('bim.start.theme'); return t === 'light' ? 'light' : 'dark'; }
  function paintTheme() {
    var light = ROOT.getAttribute('data-theme') === 'light', b = $('theme');
    b.innerHTML = W.__lxIcons ? W.__lxIcons.svg(light ? 'moon' : 'sun', 17) : '';
    b.setAttribute('data-tip', light ? 'Включить тёмную тему' : 'Включить светлую тему');
    [].forEach.call(D.querySelectorAll('[data-theme-set]'), function (x) { x.setAttribute('aria-pressed', String(x.getAttribute('data-theme-set') === (light ? 'light' : 'dark'))); });
  }
  function setTheme(t) {
    ROOT.setAttribute('data-theme', t); paintTheme();
    store('bim.start.theme', t);
    var s = readSettings() || {}; s.theme = t; store('bim.settings', JSON.stringify(s));
    if (api && api.setSettings) { try { var r = api.setSettings({ theme: t }); if (r && r.catch) r.catch(function () {}); } catch (e) { /* настройки сохранятся локально */ } }
  }

  /* ---------- Состояния списка ---------- */
  function hideState() { var s = $('state'); s.hidden = true; s.textContent = ''; s.className = 'st-state'; }
  function showState(kind, ico, title, text, action) {
    var s = $('state'); s.textContent = ''; s.className = 'st-state' + (kind ? ' ' + kind : ''); s.hidden = false;
    s.appendChild(glyph('st-state-ico', ico)); s.appendChild(el('h2', null, title));
    if (text) s.appendChild(el('p', null, text));
    if (action) { var b = el('button', 'btn ' + (action.primary ? 'primary' : ''), action.label); b.type = 'button'; b.addEventListener('click', action.run); s.appendChild(b); }
    hydrate(s);
  }
  function skeleton() {
    var host = $('projects'); host.textContent = ''; host.hidden = false; host.setAttribute('aria-busy', 'true');
    for (var i = 0; i < 3; i++) {
      var s = el('div', 'st-skel'); s.setAttribute('aria-hidden', 'true');
      for (var j = 0; j < 3; j++) s.appendChild(el('i', 'lx-skel'));
      host.appendChild(s);
    }
  }

  /* ---------- Карточки ---------- */
  function visible() {
    var q = query.trim().toLowerCase();
    var list = q ? projects.filter(function (p) { return ((p.name || '') + ' ' + (p.address || '')).toLowerCase().indexOf(q) > -1; }) : projects.slice();
    // проекты в архиве — в конце списка, порядок остальных не меняется
    return list.filter(function (p) { return p.status !== 'archived'; }).concat(list.filter(function (p) { return p.status === 'archived'; }));
  }
  function cards() { return [].slice.call($('projects').querySelectorAll('.st-card[role="radio"]')); }
  function card(p, i) {
    var b = el('button', 'st-card' + (p.status === 'archived' ? ' is-archived' : '')); b.type = 'button'; b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', 'false'); b.tabIndex = -1;
    b.dataset.id = p.id; b.style.setProperty('--i', String(Math.min(i, 12)));
    var text = el('span', 'st-card-text');
    text.appendChild(el('span', 'st-card-name', p.name || 'Без названия'));
    text.appendChild(el('span', 'st-card-addr', p.address || 'Адрес не указан'));
    var meta = el('span', 'st-card-meta');
    if (p.status) meta.appendChild(el('span', 'badge', STATUS[p.status] || p.status));
    if (typeof p.rooms === 'number') meta.appendChild(el('span', null, p.rooms + ' ' + plural(p.rooms, ['помещение', 'помещения', 'помещений'])));
    if (p.active) meta.appendChild(el('span', 'badge ok', 'Последний'));
    b.appendChild(glyph('st-card-ico', 'building-2')); b.appendChild(text); b.appendChild(meta); b.appendChild(glyph('st-card-check', 'check'));
    b.addEventListener('click', function () { choose(p.id); });
    b.addEventListener('dblclick', function () { choose(p.id); openSelected(); });
    b.addEventListener('contextmenu', function (e) { e.preventDefault(); choose(p.id); projectMenu(p, K() && K().pointAnchor ? K().pointAnchor(e.clientX, e.clientY) : b); });
    // карточка — кнопка выбора, поэтому кнопка «Действия» — соседний элемент в общей обёртке (кнопка в кнопке недопустима)
    var slot = el('div', 'st-slot'); slot.style.setProperty('--i', String(Math.min(i, 12)));
    var more = el('button', 'icon-btn st-more'); more.type = 'button'; more.tabIndex = -1;
    more.setAttribute('aria-label', 'Действия с проектом «' + (p.name || 'Без названия') + '»'); more.setAttribute('aria-haspopup', 'menu'); more.setAttribute('data-tip', 'Действия с проектом');
    more.appendChild(glyph(null, 'ellipsis', 16));
    more.addEventListener('click', function (e) { e.stopPropagation(); choose(p.id); projectMenu(p, more); });
    slot.appendChild(b); slot.appendChild(more);
    return slot;
  }

  /* ---------- Действия с проектом: меню карточки (кнопка «...», правый клик, Shift+F10) ---------- */
  function byId(id) { return projects.filter(function (x) { return x.id === id; })[0] || null; }
  function projectMenu(p, anchor) {
    if (!K() || !K().menu) return;
    var arch = p.status === 'archived', only = projects.length < 2;
    K().menu(anchor, [
      { label: 'Открыть', ico: 'arrow-right', onClick: function () { choose(p.id); openSelected(); } },
      { sep: true },
      { label: 'Переименовать…', sub: 'F2', ico: 'pencil', onClick: function () { renameProject(p); } },
      { label: 'Свойства…', sub: 'Название, адрес, статус', ico: 'square-pen', onClick: function () { editProject(p); } },
      { label: 'Папка проекта…', sub: 'Диск для облаков, LAS и кэша', ico: 'folder', disabled: !api || !api.projectStorage || !W.ProjectStorageUI, onClick: function () { moveProjectFolder(p); },
        tip: 'Выбрать диск и папку для этого проекта. Новые облака, LAS, индексы и черновики будут сохраняться туда; уже сохранённые файлы остаются на месте.' },
      { label: 'Дублировать', sub: 'Копия этажей и помещений', ico: 'copy', disabled: !api || !api.duplicateProject, onClick: function () { duplicateProject(p); },
        tip: 'Новый проект с той же структурой: этажи, помещения, элементы. Облака, документы и история не копируются.' },
      { label: arch ? 'Вернуть из архива' : 'В архив', ico: arch ? 'rotate-ccw' : 'inbox', onClick: function () { setStatus(p, arch ? 'active' : 'archived'); } },
      { sep: true },
      { label: 'Удалить…', sub: only ? 'Единственный проект удалить нельзя' : 'Del', ico: 'trash-2', danger: true, disabled: only || !api || !api.deleteProject, onClick: function () { deleteProject(p); } }
    ], { title: p.name || 'Без названия', minWidth: 248 });
  }
  async function guard(run, label) {
    if (working) return; working = true;
    try { await run(); } catch (e) { say(label + ': ' + why(e), 'err'); }
    finally { working = false; }
  }
  async function reloadKeep(id) { await load(); if (id && byId(id)) choose(id, true); }
  function checkName(v) { v = String(v).trim(); return !v ? 'Введите название проекта' : v.length > 200 ? 'Название длиннее 200 символов' : null; }
  async function renameProject(p) {
    if (!K() || !K().ask || !api || !api.editProject) return;
    var name = await K().ask({ title: 'Переименовать проект', input: true, value: p.name || '', okLabel: 'Сохранить', placeholder: 'Название проекта', validate: checkName });
    if (name == null || String(name).trim() === (p.name || '')) return;
    await guard(async function () {
      await api.editProject(p.id, { name: String(name).trim() });
      await reloadKeep(p.id); say('Проект переименован', 'ok');
    }, 'Не удалось переименовать');
  }
  async function editProject(p) {
    if (!K() || !K().form || !api || !api.editProject) return;
    var opts = Object.keys(STATUS).map(function (k) { return { value: k, label: STATUS[k] }; });
    if (p.status && !STATUS[p.status]) opts.unshift({ value: p.status, label: p.status });
    var v = await K().form({
      title: 'Свойства проекта', okLabel: 'Сохранить',
      fields: [
        { key: 'name', label: 'Название', type: 'text', value: p.name || '', maxLength: 200 },
        { key: 'address', label: 'Адрес', type: 'text', value: p.address || '', placeholder: 'Город, улица, дом', maxLength: 300 },
        { key: 'status', label: 'Статус', type: 'select', value: p.status || 'проект', options: opts }
      ],
      validate: function (x) { return checkName(x.name) || (String(x.address).length > 300 ? 'Адрес длиннее 300 символов' : ''); }
    });
    if (!v) return;
    await guard(async function () {
      await api.editProject(p.id, { name: v.name, address: v.address, status: v.status });
      await reloadKeep(p.id); say('Свойства проекта сохранены', 'ok');
    }, 'Не удалось сохранить свойства');
  }
  async function setStatus(p, status) {
    if (!api || !api.editProject) return;
    await guard(async function () {
      await api.editProject(p.id, { status: status });
      await reloadKeep(p.id); say(status === 'archived' ? 'Проект перенесён в архив' : 'Проект возвращён из архива', 'ok');
    }, 'Не удалось изменить статус');
  }
  async function duplicateProject(p) {
    if (!api || !api.duplicateProject) return;
    await guard(async function () {
      var r = await api.duplicateProject(p.id, {});
      if (!r || !r.id) throw new Error('проект не найден');
      await reloadKeep(r.id);
      say('Создана копия «' + r.name + '»: ' + r.rooms + ' ' + plural(r.rooms, ['помещение', 'помещения', 'помещений']), 'ok');
    }, 'Не удалось дублировать');
  }
  async function deleteProject(p) {
    if (!K() || !K().ask || !api || !api.deleteProject) return;
    if (projects.length < 2) { say('Единственный проект удалить нельзя — сначала создайте другой', 'warn'); return; }
    var ok = await K().ask({
      title: 'Удалить проект?', danger: true, okLabel: 'Удалить',
      message: '«' + (p.name || 'Без названия') + '» будет удалён вместе с этажами, помещениями, историей изменений и копиями файлов в хранилище приложения. Исходные файлы облаков на диске останутся. Отменить удаление нельзя.'
    });
    if (!ok) return;
    await guard(async function () {
      var r = await api.deleteProject(p.id);
      if (r && r.error === 'last_project') { say('Единственный проект удалить нельзя', 'warn'); return; }
      if (selected === p.id) selected = null;
      await load(); say('Проект «' + (p.name || 'Без названия') + '» удалён', 'ok');
    }, 'Не удалось удалить');
  }
  function tipTruncated() {   // длинное имя или адрес — полный текст в подсказке
    cards().forEach(function (c) {
      var n = c.querySelector('.st-card-name'), a = c.querySelector('.st-card-addr');
      var cut = n.scrollWidth > n.clientWidth + 1 || a.scrollWidth > a.clientWidth + 1;
      if (cut) c.setAttribute('data-tip', n.textContent + (a.textContent && a.textContent !== 'Адрес не указан' ? ' · ' + a.textContent : '')); else c.removeAttribute('data-tip');
    });
  }
  function choose(id, focus) {
    selected = id;
    var list = cards(), any = false;
    list.forEach(function (c) {
      var on = c.dataset.id === id; any = any || on;
      c.setAttribute('aria-checked', String(on)); c.tabIndex = on ? 0 : -1;
      if (on && focus) { c.focus(); if (c.scrollIntoView) c.scrollIntoView({ block: 'nearest' }); }
    });
    if (!any && list[0]) list[0].tabIndex = 0;
    var p = projects.filter(function (x) { return x.id === id; })[0], sel = $('selection');
    sel.textContent = ''; sel.title = p ? (p.name || 'Без названия') : '';
    if (p) { sel.appendChild(D.createTextNode('Выбран: ')); sel.appendChild(el('b', null, p.name || 'Без названия')); } else sel.textContent = 'Проект не выбран';
    if (!opening) $('openProject').disabled = !p;
  }
  function move(dir) {
    var list = cards(); if (!list.length) return;
    var i = list.map(function (c) { return c.dataset.id; }).indexOf(selected); if (i < 0) i = 0;
    var cur = list[i], target = null;
    if (dir === 'left') target = list[i - 1]; else if (dir === 'right') target = list[i + 1];
    else if (dir === 'home') target = list[0]; else if (dir === 'end') target = list[list.length - 1];
    else {   // вверх/вниз по сетке: ближайшая карточка в соседней строке
      var r0 = cur.getBoundingClientRect(), best = Infinity;
      list.forEach(function (c) {
        if (c === cur) return; var r = c.getBoundingClientRect(), dy = dir === 'down' ? r.top - r0.top : r0.top - r.top;
        if (dy < 10) return; var score = dy * 1000 + Math.abs(r.left - r0.left); if (score < best) { best = score; target = c; }
      });
    }
    if (target) choose(target.dataset.id, true);
  }

  function render() {
    var host = $('projects'); host.textContent = ''; host.setAttribute('aria-busy', 'false'); hideState();
    $('searchWrap').hidden = projects.length < 5;   // поиск нужен, когда проектов много
    if (!projects.length) {
      host.hidden = true; $('selection').textContent = 'Проект не выбран'; $('openProject').disabled = true; selected = null;
      showState('', 'folder-plus', 'Проектов пока нет', 'Создайте первый проект — в нём будут облака точек, этажи, помещения и документы.', { label: 'Создать проект', primary: true, run: createProject });
      return;
    }
    host.hidden = false;
    var list = visible();
    if (!list.length) { host.hidden = true; showState('', 'search', 'Ничего не найдено', 'Измените запрос или очистите поиск.', { label: 'Сбросить поиск', run: function () { $('search').value = ''; query = ''; render(); } }); return; }
    list.forEach(function (p, i) { host.appendChild(card(p, i)); });
    if (!query.trim()) {
      var nb = el('button', 'st-card st-new'); nb.type = 'button'; nb.style.setProperty('--i', String(Math.min(list.length, 12))); nb.setAttribute('aria-label', 'Новый проект');
      nb.appendChild(glyph('st-card-ico', 'plus')); nb.appendChild(el('b', null, 'Новый проект'));
      nb.addEventListener('click', createProject); host.appendChild(nb);
    }
    hydrate(host);
    var keep = list.some(function (p) { return p.id === selected; });
    var act = list.filter(function (p) { return p.active; })[0];
    choose(keep ? selected : (act || list[0]).id);
    tipTruncated();
  }

  async function load() {
    var seq = ++loadSeq; hideState(); skeleton(); $('searchWrap').hidden = true;
    try {
      if (!api || !api.listProjects) throw new Error('список проектов доступен только в приложении');
      var list = await api.listProjects();
      if (seq !== loadSeq) return;
      projects = Array.isArray(list) ? list : [];
      render();
    } catch (e) {
      if (seq !== loadSeq) return;
      $('projects').textContent = ''; $('projects').hidden = true; $('projects').setAttribute('aria-busy', 'false');
      showState('error', 'triangle-alert', 'Не удалось загрузить проекты', why(e), { label: 'Повторить', run: load });
    }
  }

  /* ---------- Действия ---------- */
  async function openSelected() {
    if (opening || !selected) return;
    opening = true;
    var btn = $('openProject'); btn.classList.add('busy'); btn.setAttribute('aria-busy', 'true');
    try {
      store('bim.onboarded', '1');
      await api.switchProject(selected);
      try { W.sessionStorage.setItem('bim.autoFloorOnOpen', $('autoFloors').checked ? '1' : '0'); } catch (e) { /* без автораскладки по этажам */ }
      D.body.classList.add('st-leaving');   // плавное затухание перед переходом в рабочую область
      setTimeout(function () { W.location.replace('index.html?fromStart=1&v=1300'); }, 210);
    } catch (e) {
      opening = false; btn.classList.remove('busy'); btn.removeAttribute('aria-busy');
      say('Не удалось открыть проект: ' + why(e), 'err');
    }
  }
  // ревизия 38: папка существующего проекта на другом диске
  async function moveProjectFolder(p) {
    var r = await W.ProjectStorageUI.chooseFor(p.id, p.name);
    if (!r || r.canceled) return;
    if (r.ok && r.path) say('Папка проекта «' + (p.name || '') + '»: ' + r.path + (r.cacheSpace ? ' · свободно ' + W.ProjectStorageUI.gb(r.cacheSpace.free) : ''), 'ok');
    else say('Не удалось выбрать папку: ' + ((r && r.message) || 'ошибка'), 'err');
  }
  async function createProject() {
    if (!K() || !K().ask || !api || !api.createProject) return;
    // ревизия 38: название + где хранить проект (диск/папка, свободное место)
    if (W.ProjectStorageUI && K().form && api.projectStorage) {
      var v = await W.ProjectStorageUI.newProjectForm({});
      if (!v) return;
      var nb = $('newProject'); nb.classList.add('busy');
      try {
        var np = await api.createProject({ name: v.name, address: '', folderParent: v.folderParent });
        await load();
        if (np && np.id) choose(np.id);
        say('Проект «' + v.name + '» создан' + (np && np.folder ? ' · папка: ' + np.folder : '') + (np && np.folderError ? ' · папку создать не удалось: ' + np.folderError : ''), np && np.folderError ? 'err' : 'ok');
      } catch (e) { say('Не удалось создать проект: ' + why(e), 'err'); }
      finally { nb.classList.remove('busy'); }
      return;
    }
    var name = await K().ask({
      title: 'Новый проект', message: 'Название появится в списке проектов и в заголовке рабочей области.', input: true,
      placeholder: 'Например: ЖК «Северный», корпус А', okLabel: 'Создать',
      validate: function (v) { return String(v).trim() ? null : 'Введите название проекта'; }
    });
    if (name == null) return;
    name = String(name).trim(); if (!name) return;
    var btn = $('newProject'); btn.classList.add('busy');
    try {
      var p = await api.createProject({ name: name, address: '' });
      await load();
      if (p && p.id) choose(p.id);
      say('Проект «' + name + '» создан', 'ok');
    } catch (e) { say('Не удалось создать проект: ' + why(e), 'err'); }
    finally { btn.classList.remove('busy'); }
  }

  /* ---------- Раздел «Настройки» ---------- */
  function show(view) {
    var s = view === 'settings';
    $('viewProjects').hidden = s; $('viewSettings').hidden = !s;
    if (s) { $('navSettings').setAttribute('aria-current', 'page'); $('navProjects').removeAttribute('aria-current'); }
    else { $('navProjects').setAttribute('aria-current', 'page'); $('navSettings').removeAttribute('aria-current'); tipTruncated(); }
  }
  async function loadAbout() {
    if (!api) return;
    try {
      var v = api.getVersion ? await api.getVersion() : null;
      if (v) { $('stVersion').textContent = 'v' + v; $('stVersion').hidden = false; $('aboutVersion').textContent = 'BIM Twin ' + v; }
    } catch (e) { /* версия не критична */ }
    try {
      var paths = api.getPaths ? await api.getPaths() : null;
      if (paths) {
        var mode = { sqlite: 'SQLite', json: 'JSON-файл' }[paths.mode] || paths.mode;
        if (mode) $('storeMode').textContent = 'Проекты хранятся локально на этом компьютере (' + mode + ').';
        if (paths.userData) {
          $('storePath').textContent = paths.userData; $('storePath').hidden = false;
          if (api.openPath) { $('openData').hidden = false; $('openData').onclick = function () { api.openPath(paths.userData); }; }
        }
      }
    } catch (e) { /* путь к данным не критичен */ }
  }

  /* ---------- Подключение ---------- */
  function init() {
    if (api && api.platform === 'darwin') ROOT.classList.add('st-mac');
    ROOT.setAttribute('data-theme', initialTheme()); paintTheme();
    // r155: список проектов и первый кадр не ждут UI-кит/выбор папки — они грузятся в фоне после отрисовки.
    // r164: kit/ProjectStorageUI грузим ТОЛЬКО по первому действию пользователя. Их исполнение занимает
    // секунды и не должно задерживать ни показ списка, ни авто-переход в рабочую область (CLI-облако).
    try {
      var kickLazy = function () { loadLazyUi(); };
      D.addEventListener('pointerdown', kickLazy, { once: true, passive: true });
      D.addEventListener('keydown', kickLazy, { once: true });
      D.addEventListener('contextmenu', kickLazy, { once: true });
    } catch (e) {}
    hydrate(D);
    $('theme').addEventListener('click', function () { setTheme(ROOT.getAttribute('data-theme') === 'light' ? 'dark' : 'light'); });
    [].forEach.call(D.querySelectorAll('[data-theme-set]'), function (b) { b.addEventListener('click', function () { setTheme(b.getAttribute('data-theme-set')); }); });
    $('min').addEventListener('click', function () { if (api && api.winMin) api.winMin(); });
    $('max').addEventListener('click', function () { if (api && api.winMax) api.winMax(); });
    $('close').addEventListener('click', function () { if (api && api.winClose) api.winClose(); });
    $('navProjects').addEventListener('click', function () { show('projects'); });
    $('navSettings').addEventListener('click', function () { show('settings'); });
    $('openProject').addEventListener('click', openSelected);
    $('newProject').addEventListener('click', createProject);
    $('search').addEventListener('input', function (e) { query = e.target.value; render(); });
    $('autoFloors').checked = load1('bim.start.autoFloors') !== '0';
    $('autoFloors').addEventListener('change', function (e) { store('bim.start.autoFloors', e.target.checked ? '1' : '0'); });
    $('projects').addEventListener('keydown', function (e) {
      var k = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down', Home: 'home', End: 'end' }[e.key];
      if (k && e.target && e.target.getAttribute && e.target.getAttribute('role') === 'radio') { e.preventDefault(); move(k); return; }
      // клавиши карточки: F2 — переименовать, Del — удалить, Shift+F10 / клавиша меню — действия
      var p = e.target && e.target.getAttribute && e.target.getAttribute('role') === 'radio' ? byId(e.target.dataset.id) : null;
      if (!p) return;
      if (e.key === 'F2') { e.preventDefault(); renameProject(p); }
      else if (e.key === 'Delete') { e.preventDefault(); deleteProject(p); }
      else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); projectMenu(p, e.target); }
    });
    D.addEventListener('keydown', function (e) {
      if (D.querySelector('.lx-ask') || D.querySelector('.lx-pop') || $('viewProjects').hidden) return;
      var typing = e.target && /^(input|textarea|select)$/i.test(e.target.tagName);
      if (e.key === 'Enter' && !typing && selected && !(e.target && e.target.closest && e.target.closest('button:not(.st-card)'))) { e.preventDefault(); openSelected(); }
      else if ((e.ctrlKey || e.metaKey) && (e.key === 'n' || e.key === 'N' || e.key === 'т' || e.key === 'Т')) { e.preventDefault(); createProject(); }
      else if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F') && !$('searchWrap').hidden) { e.preventDefault(); $('search').focus(); }
    });
    W.addEventListener('resize', tipTruncated);
    loadAbout();
    // r151: облако из командной строки — сразу входим в проект (автостарт), не дожидаясь клика.
    load().then(function () {
      if (!/[?&]auto=1/.test(W.location.search)) return;
      try {
        if (!selected && projects.length) { var a = projects.filter(function (x) { return x.active; })[0] || projects[0]; if (a) choose(a.id); }
        // r164: короткая пауза, чтобы стартовое окно успело отрисоваться/принять CDP-подключение (и человек
        // видел, что происходит), но переход остаётся быстрым; рабочая область всё равно ≤3 с.
        setTimeout(function () { if (selected) openSelected(); }, 650);
      } catch (e) { }
    });
  }
  /* r225: перетаскивание файла облака из Проводника прямо на стартовый экран —
   запоминаем путь в main и сразу входим в проект, где облако откроется автоматически. */
  var DROP_CLOUD_RE = /\.(las|laz|ply|pcd|e57|pts|xyz|xyzrgb|xbin)$/i;
  function dropPathOf(file) {
    try { return (api && api.getPathForFile) ? (api.getPathForFile(file) || '') : ((file && file.path) || ''); } catch (e) { return ''; }
  }
  // Проводник Windows кладёт в drag ещё и text/uri-list (file:///C:/...); берём как запасной путь,
  // если Electron не отдал путь файла (актуально для ярлыков/архивных оболочек и тестов drag&drop).
  function dropUriPath(dt) {
    try {
      var raw = (dt.getData('text/uri-list') || dt.getData('text/plain') || '').trim();
      if (!raw) return '';
      var lines = raw.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (/^file:\/\//i.test(line)) {
          var u = new URL(line);
          var p = decodeURIComponent(u.pathname || '');
          if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1);
          return p.replace(/\//g, '\\');
        }
        if (/^[a-zA-Z]:[\\/]/.test(line)) return line;
      }
    } catch (e) {}
    return '';
  }
  function dropHint(show) {
    var h = D.getElementById('dropHint');
    if (!h) {
      h = el('div', null); h.id = 'dropHint';
      h.style.cssText = 'position:fixed;inset:0;z-index:9999;display:none;align-items:center;justify-content:center;text-align:center;padding:32px;box-sizing:border-box;background:rgba(8,12,18,.72);border:3px dashed #5aa9ff;color:#eaf4ff;font:600 20px/1.45 "Segoe UI",system-ui,sans-serif;white-space:pre-line;pointer-events:none;';
      h.textContent = 'Отпустите файл — открою облако в приложении\nLAS · LAZ · PLY · E57 · PCD · PTX · XYZ';
      D.body.appendChild(h);
    }
    h.style.display = show ? 'flex' : 'none';
  }
  D.addEventListener('dragover', function (e) {
    if (!e.dataTransfer) return;
    var types = []; try { types = [].slice.call(e.dataTransfer.types || []); } catch (_) {}
    if (types.indexOf('Files') < 0) return;
    e.preventDefault(); try { e.dataTransfer.dropEffect = 'copy'; } catch (_) {}
    dropHint(true);
  });
  D.addEventListener('dragleave', function (e) { if (!e.relatedTarget) dropHint(false); });
  D.addEventListener('drop', async function (e) {
    dropHint(false);
    var files = e.dataTransfer && e.dataTransfer.files;
    if (!files || !files.length) return;
    var p = '';
    for (var i = 0; i < files.length && !p; i++) { var q = dropPathOf(files[i]); if (q && DROP_CLOUD_RE.test(q)) p = q; }
    if (!p) { var uq = dropUriPath(e.dataTransfer); if (uq && DROP_CLOUD_RE.test(uq)) p = uq; }
    if (!p) return;
    e.preventDefault();
    say('Открываю ' + p.split(/[\\/]/).pop() + '…', 'ok');
    try {
      var r = (api && api.setDropPendingOpen) ? await api.setDropPendingOpen(p) : null;
      if (!r || !r.ok) { say('Не удалось открыть файл: ' + ((r && r.error) || 'ошибка'), 'err'); return; }
      if (!projects.length) { try { await load(); } catch (_) {} }
      if (!selected && projects.length) {
        var a = projects.filter(function (x) { return x.active; })[0] || projects[0];
        if (a) choose(a.id);
      }
      if (selected) await openSelected();
      else W.location.replace('index.html?fromStart=1&v=1300');
    } catch (err) { say('Ошибка открытия файла: ' + why(err), 'err'); }
  });

  if (D.readyState === 'loading') D.addEventListener('DOMContentLoaded', init); else init();
})();


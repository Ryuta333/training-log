'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const STORE_KEY = 'journal';
  // F5 uses an isolated database and skips the offline cache during development.
  const DEV_MODE = new URLSearchParams(location.search).get('dev') === '1';
  let db,
    state = {
      records: [],
      baselines: [],
      catalog: [],
      catalogSource: 'auto',
      catalogLoadedAt: null,
      lastBackup: null,
    },
    editingId = null,
    busy = false,
    toastTimer,
    historyLimit = 20;
  const localDate = (d = new Date()) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const today = localDate();
  const fmt = (value) => Number(value).toLocaleString('ja-JP', { maximumFractionDigits: 2 });
  const dateLabel = (date) =>
    new Intl.DateTimeFormat('ja-JP', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      weekday: 'short',
    }).format(new Date(`${date}T12:00:00`));
  const node = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const uuid = () =>
    crypto.randomUUID
      ? crypto.randomUUID()
      : 'id-' +
        Date.now().toString(36) +
        '-' +
        Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(36)).join('-');
  function toast(message) {
    $('toast').textContent = message;
    $('toast').hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => ($('toast').hidden = true), 4500);
  }
  function empty(container, title, body) {
    const box = node('div', 'empty');
    box.append(node('span', 'empty-mark', '＋'), node('strong', '', title), node('span', '', body));
    container.append(box);
  }
  function showView(name) {
    ['record', 'history', 'summary', 'data'].forEach((v) => ($(`${v}-view`).hidden = v !== name));
    document.querySelectorAll('[data-view]').forEach((b) => {
      const active = b.dataset.view === name;
      b.classList.toggle('active', active);
      if (active) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
    if (name === 'history') renderHistory();
    if (name === 'summary') renderSummary();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  function openDatabase() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DEV_MODE ? 'setnote-training-log-dev' : 'setnote-training-log', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('state');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('ほかのタブを閉じて再読み込みしてください。'));
    });
  }
  function readState() {
    return new Promise((resolve, reject) => {
      const tx = db.transaction('state', 'readonly');
      const req = tx.objectStore('state').get(STORE_KEY);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  function writeState(next) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction('state', 'readwrite');
      tx.objectStore('state').put(next, STORE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('保存が中断されました'));
    });
  }
  function controlsDisabled(disabled) {
    [
      'save-button',
      'import-json',
      'export-json',
      'export-csv',
      'export-day',
      'export-summary',
      'import-exercises',
      'reload-exercises',
      'export-exercises',
    ].forEach((id) => ($(id).disabled = disabled));
    document.querySelectorAll('[data-mutation]').forEach((b) => (b.disabled = disabled));
  }
  async function commit(next) {
    busy = true;
    controlsDisabled(true);
    try {
      await writeState(next);
      state = next;
      render();
      return true;
    } catch (error) {
      console.error(error);
      toast('保存できませんでした。空き容量やブラウザの設定を確認してください。');
      return false;
    } finally {
      busy = false;
      controlsDisabled(false);
    }
  }
  function sortedRecords(records) {
    return [...records].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
  }
  let catalogMessage = '種目一覧を読み込んでいます…';
  function validateExerciseId(id) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,119}$/.test(id))
      throw new Error('種目IDの形式が正しくありません。');
    return id;
  }
  function validateCatalog(items) {
    if (!Array.isArray(items) || items.length > 1000)
      throw new Error('種目一覧は1000件以下の配列にしてください。');
    const entries = items.map((item) => {
      if (
        !item ||
        typeof item.id !== 'string' ||
        !/^[a-z][a-z0-9_-]{0,63}$/.test(item.id) ||
        item.id.startsWith('local-') ||
        typeof item.name !== 'string' ||
        !item.name.trim() ||
        item.name.length > 60 ||
        typeof item.baseline !== 'string' ||
        item.baseline.length > 200
      )
        throw new Error('種目一覧のid・name・baselineを確認してください。');
      return { id: item.id, name: item.name.trim(), baseline: item.baseline };
    });
    if (
      new Set(entries.map((e) => e.id)).size !== entries.length ||
      new Set(entries.map((e) => e.name)).size !== entries.length
    )
      throw new Error('種目IDまたは種目名が重複しています。');
    return entries;
  }
  function exerciseIdFor(name) {
    return (
      state.catalog.find((e) => e.name === name)?.id ||
      [...state.records, ...state.baselines].find((r) => r.exercise === name)?.exerciseId ||
      'local-' + uuid()
    );
  }
  function normalizeState(base) {
    const byId = new Map(base.catalog.map((e) => [e.id, e.name])),
      byName = new Map(base.catalog.map((e) => [e.name, e.id]));
    [...base.records, ...base.baselines].forEach((r) => {
      if (r.exerciseId) {
        if (!byId.has(r.exerciseId)) byId.set(r.exerciseId, r.exercise);
        if (!byName.has(r.exercise)) byName.set(r.exercise, r.exerciseId);
      }
    });
    const canonical = (r) => {
      const exerciseId = r.exerciseId || byName.get(r.exercise) || 'local-' + uuid();
      if (!byId.has(exerciseId)) byId.set(exerciseId, r.exercise);
      if (!byName.has(r.exercise)) byName.set(r.exercise, exerciseId);
      return { ...r, exerciseId, exercise: byId.get(exerciseId) };
    };
    const next = {
      ...base,
      records: base.records.map(canonical),
      baselines: base.baselines.map(canonical),
    };
    const names = new Map();
    [
      ...next.catalog.map((e) => ({ exerciseId: e.id, exercise: e.name })),
      ...next.records,
      ...next.baselines,
    ].forEach((r) => {
      if (names.has(r.exercise) && names.get(r.exercise) !== r.exerciseId)
        throw new Error(
          `「${r.exercise}」に異なる種目IDがあります。既存のIDを変更せずに使用してください。`,
        );
      names.set(r.exercise, r.exerciseId);
    });
    return next;
  }
  function withCatalog(base, entries, source) {
    const byName = new Map(entries.map((e) => [e.name, e.id])),
      names = new Map(entries.map((e) => [e.id, e.name])),
      aliases = new Map();
    [...base.records, ...base.baselines].forEach((r) => {
      if (r.exerciseId?.startsWith('local-') && byName.has(r.exercise))
        aliases.set(r.exerciseId, byName.get(r.exercise));
    });
    const convert = (r) => {
      const exerciseId = aliases.get(r.exerciseId) || r.exerciseId;
      return { ...r, exerciseId, exercise: names.get(exerciseId) || r.exercise };
    };
    return normalizeState({
      ...base,
      catalog: entries,
      catalogSource: source,
      catalogLoadedAt: new Date().toISOString(),
      records: base.records.map(convert),
      baselines: base.baselines.map(convert),
    });
  }
  function renderCatalog() {
    $('catalog-status').textContent = catalogMessage;
    $('catalog-count').textContent = `${state.catalog.length} 種目`;
    const content = $('catalog-content');
    content.replaceChildren();
    if (!state.catalog.length) {
      empty(content, 'ファイルの種目は0件です', '過去の記録や自由入力の種目は引き続き使えます。');
      return;
    }
    const { table, body } = makeTable('catalog-table', [
      'ID',
      '種目名',
      'ファイルの基準',
      '適用中の基準',
    ]);
    state.catalog.forEach((e) => {
      const row = node('tr');
      row.append(
        node('td', '', e.id),
        node('td', 'exercise-cell', e.name),
        node('td', '', e.baseline || '未設定'),
        baselineCell(e.name),
      );
      body.append(row);
    });
    content.append(table);
  }
  function remapSelectedExercise(before, after) {
    const current = $('exercise').value.trim(),
      entry = [
        ...before.catalog.map((e) => ({ exercise: e.name, exerciseId: e.id })),
        ...before.records,
        ...before.baselines,
      ].find((r) => r.exercise === current);
    if (entry) {
      const renamed = after.catalog.find((e) => e.id === entry.exerciseId);
      if (renamed) $('exercise').value = renamed.name;
    }
  }
  async function useCatalog(entries, source, message) {
    const before = state,
      next = withCatalog(state, entries, source);
    if (await commit(next)) {
      remapSelectedExercise(before, next);
      catalogMessage = message;
      $('catalog-notice').hidden = true;
      render();
      return true;
    }
    return false;
  }
  async function fetchDefaultCatalog() {
    const controller = new AbortController(),
      timer = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await fetch('./exercises.json', {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      if (text.length > 2 * 1024 * 1024) throw new Error('種目ファイルが大きすぎます。');
      return validateCatalog(JSON.parse(text.replace(/^\uFEFF/, '')));
    } finally {
      clearTimeout(timer);
    }
  }
  function render() {
    const month = today.slice(0, 7);
    $('month-count').replaceChildren(
      document.createTextNode(
        String(
          new Set(state.records.filter((r) => r.date.startsWith(month)).map((r) => r.date)).size,
        ),
      ),
      node('small', '', '日'),
    );
    $('total-count').replaceChildren(
      document.createTextNode(fmt(state.records.length)),
      node('small', '', 'セット'),
    );
    const last = [...state.records]
      .map((r) => r.date)
      .sort()
      .at(-1);
    $('last-date').textContent = last ? last.slice(5).replace('-', ' / ') : '—';
    $('last-date').title = last ? dateLabel(last) : '記録はまだありません';
    const exercises = [
      ...new Set([
        ...state.catalog.map((e) => e.name),
        ...state.records.map((r) => r.exercise),
        ...state.baselines.map((b) => b.exercise),
      ]),
    ];
    $('exercises').replaceChildren(
      ...exercises.map((e) => {
        const o = node('option');
        o.value = e;
        return o;
      }),
    );
    const selected = $('history-exercise').value;
    $('history-exercise').replaceChildren(
      node('option', '', 'すべての種目'),
      ...exercises.map((e) => {
        const o = node('option', '', e);
        o.value = e;
        return o;
      }),
    );
    $('history-exercise').options[0].value = '';
    $('history-exercise').value = selected;
    $('backup-date').textContent = state.lastBackup
      ? `前回の書き出し操作：${new Date(state.lastBackup).toLocaleString('ja-JP')}（ファイルの保存完了もご確認ください）`
      : 'まだバックアップを書き出していません。';
    renderPrevious();
    renderDay();
    renderHistory();
    renderSummary();
    renderCatalog();
  }
  function renderPrevious() {
    const container = $('previous-content');
    container.replaceChildren();
    const exercise = $('exercise').value.trim(),
      date = $('date').value;
    const records = state.records.filter((r) => r.exercise === exercise && r.date < date);
    if (!records.length) {
      empty(
        container,
        '前回の記録はまだありません',
        '選択日より前の、同じ種目の記録を表示します。',
      );
      return;
    }
    const previousDate = records
      .map((r) => r.date)
      .sort()
      .at(-1);
    const sets = sortedRecords(records.filter((r) => r.date === previousDate));
    container.append(
      node('div', 'previous-exercise', exercise),
      node('p', 'previous-date', dateLabel(previousDate)),
    );
    const max = Math.max(...sets.map((r) => r.weight));
    const top = node('div', 'previous-top');
    top.append(node('span', 'big-number', fmt(max)), node('small', '', 'kg / この日の最大重量'));
    container.append(top);
    sets.forEach((r, i) => {
      const row = node('div', 'previous-set');
      row.append(
        node('span', '', `SET ${String(i + 1).padStart(2, '0')}`),
        node('strong', '', `${fmt(r.weight)} kg × ${r.reps} 回`),
      );
      container.append(row);
    });
    const last = sets.at(-1),
      button = node('button', 'secondary-button', '最後のセットの重量・回数を入力');
    button.type = 'button';
    button.onclick = () => {
      $('weight').value = last.weight;
      $('reps').value = last.reps;
      $('weight').focus();
    };
    container.append(button);
  }
  function recordRow(record, index, editable) {
    const row = node('div', 'set-row');
    row.append(node('span', 'set-number', String(index + 1).padStart(2, '0')));
    const content = node('div'),
      value = node('div', 'set-value');
    value.append(
      document.createTextNode(fmt(record.weight)),
      node('small', '', 'kg ×'),
      document.createTextNode(String(record.reps)),
      node('small', '', '回'),
    );
    content.append(value);
    if (record.note) content.append(node('div', 'set-note', record.note));
    row.append(content);
    if (editable) {
      const actions = node('div', 'row-actions');
      const edit = node('button', '', '編集'),
        del = node('button', 'delete', '削除');
      edit.type = del.type = 'button';
      edit.dataset.mutation = del.dataset.mutation = 'true';
      edit.disabled = del.disabled = busy;
      edit.setAttribute('aria-label', `${record.exercise} ${index + 1}セット目を編集`);
      del.setAttribute('aria-label', `${record.exercise} ${index + 1}セット目を削除`);
      edit.onclick = () => startEdit(record);
      del.onclick = () => deleteRecord(record);
      actions.append(edit, del);
      row.append(actions);
    }
    return row;
  }
  function groupedRows(container, records, editable) {
    const groups = new Map();
    sortedRecords(records).forEach((r) => {
      if (!groups.has(r.exercise)) groups.set(r.exercise, []);
      groups.get(r.exercise).push(r);
    });
    groups.forEach((sets, exercise) => {
      container.append(node('h3', 'exercise-heading', exercise));
      sets.forEach((r, i) => container.append(recordRow(r, i, editable)));
    });
  }
  function renderDay() {
    const date = $('date').value,
      container = $('today-content');
    container.replaceChildren();
    $('overview-date').value = date;
    renderDailyTable();
    $('selected-date-title').textContent = date
      ? `${dateLabel(date)}の記録`
      : '日付を選んでください';
    const records = state.records.filter((r) => r.date === date);
    $('day-set-count').textContent = `${records.length} セット`;
    if (!records.length) {
      empty(container, '最初の1セットから。', '重量と回数を入力して、この日の記録を始めましょう。');
      return;
    }
    groupedRows(container, records, true);
    const summary = node('div', 'day-summary');
    summary.append(
      node('span', '', `${new Set(records.map((r) => r.exercise)).size} 種目`),
      node('span', '', `総負荷量 ${fmt(records.reduce((n, r) => n + r.weight * r.reps, 0))} kg`),
    );
    container.append(summary);
  }
  function renderHistory() {
    const exercise = $('history-exercise').value,
      month = $('history-month').value;
    const records = state.records.filter(
      (r) => (!exercise || r.exercise === exercise) && (!month || r.date.startsWith(month)),
    );
    const dates = [...new Set(records.map((r) => r.date))].sort().reverse(),
      container = $('history-content');
    container.replaceChildren();
    $('history-summary').textContent = `${dates.length} 日 / ${records.length} セット`;
    if (!dates.length)
      empty(
        container,
        '該当する記録はありません',
        '記録を追加するか、絞り込み条件を変更してください。',
      );
    dates.slice(0, historyLimit).forEach((date) => {
      const day = node('article', 'history-day');
      day.append(node('h2', '', dateLabel(date)));
      groupedRows(
        day,
        records.filter((r) => r.date === date),
        false,
      );
      const button = node('button', 'text-button', 'この日の記録を開く →');
      button.onclick = () => {
        cancelEdit();
        $('date').value = date;
        renderDay();
        renderPrevious();
        showView('record');
      };
      day.append(button);
      container.append(day);
    });
    $('more-history').hidden = dates.length <= historyLimit;
  }
  function baselineFor(exercise) {
    const override = state.baselines.find((b) => b.exercise === exercise);
    return override
      ? override.text
      : state.catalog.find((e) => e.name === exercise)?.baseline || '';
  }
  function validateBaselines(value) {
    if (!Array.isArray(value) || value.length > 10000)
      throw new Error('基準データの形式が正しくありません。');
    const items = value.map((b) => {
      if (
        !b ||
        typeof b.exercise !== 'string' ||
        !b.exercise.trim() ||
        b.exercise.length > 60 ||
        typeof b.text !== 'string' ||
        b.text.length > 200 ||
        typeof b.updatedAt !== 'string' ||
        !Number.isFinite(Date.parse(b.updatedAt))
      )
        throw new Error('基準データの形式が正しくありません。');
      return {
        exercise: b.exercise.trim(),
        ...(b.exerciseId !== undefined ? { exerciseId: validateExerciseId(b.exerciseId) } : {}),
        text: b.text,
        updatedAt: new Date(b.updatedAt).toISOString(),
      };
    });
    if (new Set(items.map((b) => b.exercise)).size !== items.length)
      throw new Error('基準データに同じ種目が重複しています。');
    return items;
  }
  async function editBaseline(exercise) {
    if (busy || !db) return;
    const text = prompt(
      `${exercise}の基準（200文字まで）\n例：67.5 kg × 8回を3セット\n基準は全日付・全期間で共通です。`,
      baselineFor(exercise),
    );
    if (text === null) return;
    if (text.length > 200) {
      toast('基準は200文字以内で入力してください');
      return;
    }
    const baseline = {
      exercise,
      exerciseId: exerciseIdFor(exercise),
      text: text.trim(),
      updatedAt: new Date().toISOString(),
    };
    if (
      await commit({
        ...state,
        baselines: [...state.baselines.filter((b) => b.exercise !== exercise), baseline],
      })
    )
      toast('種目の基準を保存しました');
  }
  function baselineCell(exercise) {
    const cell = node('td', 'baseline-cell');
    cell.append(node('div', 'baseline-text', baselineFor(exercise) || '未設定'));
    const button = node('button', 'baseline-edit', '基準を編集');
    button.type = 'button';
    button.dataset.mutation = 'true';
    button.disabled = busy || !db;
    button.setAttribute('aria-label', `${exercise}の基準を編集`);
    button.onclick = () => editBaseline(exercise);
    cell.append(button);
    if (
      state.baselines.some((b) => b.exercise === exercise) &&
      state.catalog.some((e) => e.name === exercise)
    ) {
      const reset = node('button', 'baseline-edit', 'ファイルの基準に戻す');
      reset.type = 'button';
      reset.dataset.mutation = 'true';
      reset.disabled = busy || !db;
      reset.setAttribute('aria-label', `${exercise}をファイルの基準に戻す`);
      reset.onclick = async () => {
        if (
          busy ||
          !confirm(`${exercise}の画面で編集した基準を解除し、ファイルの基準を使いますか？`)
        )
          return;
        if (
          await commit({
            ...state,
            baselines: state.baselines.filter((b) => b.exercise !== exercise),
          })
        )
          toast('ファイルの基準に戻しました');
      };
      cell.append(reset);
    }
    return cell;
  }
  function setText(records) {
    return sortedRecords(records).map((r) => `${fmt(r.weight)} kg × ${r.reps} 回`);
  }
  function dailyData(date) {
    const groups = new Map();
    sortedRecords(state.records.filter((r) => r.date === date)).forEach((r) => {
      if (!groups.has(r.exercise)) groups.set(r.exercise, []);
      groups.get(r.exercise).push(r);
    });
    return [...groups].map(([exercise, records]) => {
      const earlier = state.records.filter((r) => r.exercise === exercise && r.date < date);
      const previousDate = earlier
        .map((r) => r.date)
        .sort()
        .at(-1);
      return {
        exercise,
        records,
        previousDate,
        previous: earlier.filter((r) => r.date === previousDate),
      };
    });
  }
  function makeTable(className, headers) {
    const table = node('table', `report-table ${className}`),
      cols = node('colgroup');
    headers.forEach(() => cols.append(node('col')));
    table.append(cols);
    const head = node('thead'),
      row = node('tr');
    headers.forEach((text) => {
      const th = node('th', '', text);
      th.scope = 'col';
      row.append(th);
    });
    head.append(row);
    table.append(head);
    const body = node('tbody');
    table.append(body);
    return { table, body };
  }
  function renderDailyTable() {
    $('day-image-pages').replaceChildren();
    const container = $('daily-table');
    container.replaceChildren();
    const date = $('date').value;
    if (!validDate(date)) {
      empty(container, '日付を選択してください', '');
      return;
    }
    const rows = dailyData(date);
    if (!rows.length) {
      empty(
        container,
        'この日の種目はまだありません',
        'セットを記録すると、種目ごとの一覧がここに表示されます。',
      );
      return;
    }
    const { table, body } = makeTable('daily-table', [
      '種目名',
      '基準',
      '前回のデータ',
      '今回のデータ',
    ]);
    rows.forEach((r) => {
      const tr = node('tr');
      tr.append(node('td', 'exercise-cell', r.exercise), baselineCell(r.exercise));
      const previous = node('td');
      if (r.previousDate)
        previous.append(
          node('div', 'cell-date', r.previousDate.replaceAll('-', '/')),
          ...setText(r.previous).map((t) => node('div', 'set-line', t)),
        );
      else previous.textContent = '前回の記録なし';
      const current = node('td');
      current.append(...setText(r.records).map((t) => node('div', 'set-line', t)));
      tr.append(previous, current);
      body.append(tr);
    });
    container.append(table);
  }
  function addMonth(month, offset) {
    const [year, m] = month.split('-').map(Number),
      total = year * 12 + m - 1 + offset;
    return `${Math.floor(total / 12)}-${String((((total % 12) + 12) % 12) + 1).padStart(2, '0')}`;
  }
  function validMonth(value) {
    return /^\d{4}-(0[1-9]|1[0-2])$/.test(value) && value >= '1900-01' && value <= '2199-10';
  }
  function monthLabel(month) {
    const [y, m] = month.split('-');
    return `${y}年${Number(m)}月`;
  }
  function bestSet(records) {
    return records.reduce(
      (best, r) =>
        !best || r.weight > best.weight || (r.weight === best.weight && r.reps > best.reps)
          ? r
          : best,
      null,
    );
  }
  function bestLabel(r) {
    return r ? `${fmt(r.weight)} kg × ${r.reps} 回` : '—';
  }
  function summaryData(start) {
    const end = addMonth(start, 3) + '-01',
      begin = start + '-01',
      previousStart = addMonth(start, -3) + '-01';
    const records = state.records.filter((r) => r.date >= begin && r.date < end),
      previous = state.records.filter((r) => r.date >= previousStart && r.date < begin);
    const exercises = [...new Set(records.map((r) => r.exercise))].sort((a, b) =>
      a.localeCompare(b, 'ja'),
    );
    const rows = exercises.map((exercise) => {
      const sets = records.filter((r) => r.exercise === exercise),
        before = bestSet(previous.filter((r) => r.exercise === exercise)),
        best = bestSet(sets);
      return {
        exercise,
        sets,
        before,
        best,
        days: new Set(sets.map((r) => r.date)).size,
        delta: before ? Math.round((best.weight - before.weight) * 100) / 100 : null,
      };
    });
    const months = [0, 1, 2].map((offset) => {
      const month = addMonth(start, offset),
        sets = records.filter((r) => r.date.startsWith(month));
      return { month, days: new Set(sets.map((r) => r.date)).size, sets: sets.length };
    });
    return {
      start,
      end,
      begin,
      previousStart,
      records,
      rows,
      months,
      days: new Set(records.map((r) => r.date)).size,
    };
  }
  function deltaLabel(delta) {
    return delta === null ? '前期の記録なし' : `${delta > 0 ? '+' : ''}${fmt(delta)} kg（前期比）`;
  }
  function renderSummary() {
    $('summary-image-pages').replaceChildren();
    const start = $('summary-start').value;
    if (!validMonth(start)) return;
    const data = summaryData(start);
    $('summary-period').textContent = `${monthLabel(start)} 〜 ${monthLabel(addMonth(start, 2))}`;
    $('comparison-period').textContent =
      `比較期間：${monthLabel(addMonth(start, -3))} 〜 ${monthLabel(addMonth(start, -1))}。開始月を変えると、連続する3か月を集計します。`;
    $('previous-period').disabled = !validMonth(addMonth(start, -3));
    $('next-period').disabled = !validMonth(addMonth(start, 3));
    const stats = $('summary-stats');
    stats.replaceChildren();
    [
      [data.days, 'トレーニング日数', '日'],
      [data.records.length, '総セット数', 'セット'],
      [data.rows.length, '実施した種目', '種目'],
    ].forEach(([value, label, unit]) => {
      const item = node('div'),
        strong = node('strong', '', fmt(value));
      strong.append(node('small', '', unit));
      item.append(node('span', '', label), strong);
      stats.append(item);
    });
    const monthly = $('monthly-content');
    monthly.replaceChildren();
    const max = Math.max(1, ...data.months.map((m) => m.days));
    data.months.forEach((m) => {
      const row = node('div', 'month-row'),
        track = node('div', 'month-track'),
        fill = node('div', 'month-fill');
      fill.style.width = `${(m.days / max) * 100}%`;
      track.append(fill);
      row.append(
        node('span', '', `${Number(m.month.slice(5))}月`),
        track,
        node('span', 'month-value', `${m.days}日 / ${m.sets}セット`),
      );
      monthly.append(row);
    });
    $('summary-exercise-count').textContent = `${data.rows.length} 種目`;
    const container = $('summary-table');
    container.replaceChildren();
    if (!data.rows.length) {
      empty(container, 'この3か月の記録はありません', '記録がある期間を選択してください。');
      return;
    }
    const { table, body } = makeTable('summary-table', [
      '種目名',
      '基準',
      '前3か月の最大重量',
      '今期の最大重量',
      '日数 / セット',
    ]);
    data.rows.forEach((r) => {
      const row = node('tr'),
        current = node('td');
      current.append(node('div', '', bestLabel(r.best)), node('div', 'delta', deltaLabel(r.delta)));
      row.append(
        node('td', 'exercise-cell', r.exercise),
        baselineCell(r.exercise),
        node('td', '', bestLabel(r.before)),
        current,
        node('td', '', `${r.days} 日 / ${r.sets.length} セット`),
      );
      body.append(row);
    });
    container.append(table);
  }
  function wrapCanvas(ctx, text, maxWidth) {
    const result = [];
    String(text)
      .split('\n')
      .forEach((paragraph) => {
        let line = '';
        for (const ch of paragraph) {
          if (line && ctx.measureText(line + ch).width > maxWidth) {
            result.push(line);
            line = ch;
          } else line += ch;
        }
        result.push(line);
      });
    return result;
  }
  function prepareReport(report) {
    const canvas = document.createElement('canvas'),
      ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('このブラウザでは画像を作れません。');
    const widths = report.widths,
      wrapped = [];
    ctx.font = '24px sans-serif';
    report.rows.forEach((row) => {
      const cells = row.map((text, i) => wrapCanvas(ctx, text, widths[i] - 36));
      const count = Math.max(...cells.map((c) => c.length));
      for (let offset = 0; offset < count; offset += 65) {
        const lines = cells.map((c) => c.slice(offset, offset + 65));
        if (offset && !lines[0].length)
          lines[0] = wrapCanvas(ctx, row[0] + '（続き）', widths[0] - 36);
        wrapped.push({ cells: lines, height: Math.max(...lines.map((c) => c.length)) * 36 + 36 });
      }
    });
    const pages = [];
    let rows = [],
      height = 0;
    wrapped.forEach((row) => {
      if (rows.length && height + row.height > 3000) {
        pages.push(rows);
        rows = [];
        height = 0;
      }
      rows.push(row);
      height += row.height;
    });
    if (rows.length) pages.push(rows);
    return pages;
  }
  function drawReport(report, rows, page, total) {
    const width = 1600,
      pad = 64,
      top = report.months ? 435 : 325,
      bodyHeight = rows.reduce((sum, r) => sum + r.height, 0),
      height = top + 66 + bodyHeight + 165;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#f5f7f3';
    ctx.fillRect(0, 0, width, height);
    ctx.textBaseline = 'top';
    ctx.fillStyle = '#172b2a';
    ctx.fillRect(0, 0, width, 17);
    ctx.font = 'bold 24px sans-serif';
    ctx.fillText('SETNOTE / TRAINING JOURNAL', pad, 48);
    ctx.font = 'bold 48px sans-serif';
    ctx.fillText(report.title, pad, 108);
    ctx.font = '26px sans-serif';
    ctx.fillStyle = '#68785f';
    ctx.fillText(report.period, pad, 179);
    const boxY = 236,
      boxWidth = 470;
    report.stats.forEach(([label, value], i) => {
      const x = pad + i * 501;
      ctx.fillStyle = '#e9f0df';
      ctx.fillRect(x, boxY, boxWidth, 73);
      ctx.fillStyle = '#637453';
      ctx.font = '22px sans-serif';
      ctx.fillText(label, x + 22, boxY + 23);
      ctx.fillStyle = '#172b2a';
      ctx.font = 'bold 27px sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText(value, x + boxWidth - 22, boxY + 20);
      ctx.textAlign = 'left';
    });
    if (report.months) {
      ctx.font = '24px sans-serif';
      ctx.fillStyle = '#526849';
      ctx.fillText(report.months, pad, 335);
      ctx.font = '21px sans-serif';
      ctx.fillStyle = '#7b8872';
      ctx.fillText(report.comparison, pad, 384);
    }
    let x = pad;
    ctx.fillStyle = '#243c33';
    ctx.fillRect(pad, top, 1472, 66);
    ctx.fillStyle = '#edf4e5';
    ctx.font = 'bold 23px sans-serif';
    report.headers.forEach((h, i) => {
      ctx.fillText(h, x + 18, top + 22);
      x += report.widths[i];
    });
    let y = top + 66;
    rows.forEach((row, index) => {
      ctx.fillStyle = index % 2 === 0 ? '#ffffff' : '#eef3e8';
      ctx.fillRect(pad, y, 1472, row.height);
      x = pad;
      row.cells.forEach((lines, i) => {
        ctx.fillStyle = i === 0 ? '#233c30' : '#56674c';
        ctx.font = i === 0 ? 'bold 24px sans-serif' : '24px sans-serif';
        lines.forEach((line, j) => ctx.fillText(line, x + 18, y + 18 + j * 36));
        ctx.strokeStyle = '#dce4d3';
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x, y + row.height);
        ctx.stroke();
        x += report.widths[i];
      });
      ctx.strokeStyle = '#dce4d3';
      ctx.beginPath();
      ctx.moveTo(pad, y + row.height);
      ctx.lineTo(width - pad, y + row.height);
      ctx.stroke();
      y += row.height;
    });
    ctx.fillStyle = '#718269';
    ctx.font = '20px sans-serif';
    report.notes.forEach((note, i) => ctx.fillText(note, pad, y + 31 + i * 29));
    ctx.font = '18px sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(`${page + 1} / ${total}`, width - pad, height - 34);
    ctx.textAlign = 'left';
    return canvas;
  }
  async function saveReportPage(report, rows, page, total) {
    const canvas = drawReport(report, rows, page, total),
      blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('画像を作れませんでした。');
    download(blob, `${report.filename}${total > 1 ? `-${page + 1}` : ''}.png`, 'image/png');
    canvas.width = canvas.height = 1;
  }
  async function exportReport(report, button, outputId) {
    if (busy || !db) return;
    if (!report.rows.length) {
      toast('画像に保存する記録がありません');
      return;
    }
    const oldText = button.textContent;
    button.disabled = true;
    button.textContent = '画像を作成中…';
    try {
      if (document.fonts) await document.fonts.ready;
      const pages = prepareReport(report),
        output = $(outputId);
      output.replaceChildren();
      if (pages.length === 1) {
        await saveReportPage(report, pages[0], 0, 1);
        toast('PNGを書き出しました。ダウンロード先をご確認ください。');
      } else {
        pages.forEach((rows, i) => {
          const box = node('div', 'image-page-link'),
            save = node('button', 'secondary-button', `${i + 1}ページ目をPNG保存`);
          save.type = 'button';
          save.onclick = async () => {
            save.disabled = true;
            try {
              await saveReportPage(report, rows, i, pages.length);
            } catch (error) {
              toast(error.message);
            } finally {
              save.disabled = false;
            }
          };
          box.append(node('p', '', `全${pages.length}ページ / ${i + 1}ページ目`), save);
          output.append(box);
        });
        toast(`全${pages.length}ページに分けました。下の保存ボタンで各ページを保存してください。`);
      }
    } catch (error) {
      console.error(error);
      toast(error.message || '画像を保存できませんでした。');
    } finally {
      button.textContent = oldText;
      button.disabled = busy || !db;
    }
  }
  function dailyReport() {
    const date = $('date').value,
      rows = dailyData(date),
      records = rows.flatMap((r) => r.records);
    return {
      title: 'その日のトレーニング',
      period: dateLabel(date),
      headers: ['種目名', '基準', '前回のデータ', '今回のデータ'],
      widths: [254, 370, 424, 424],
      rows: rows.map((r) => [
        r.exercise,
        baselineFor(r.exercise) || '未設定',
        r.previousDate
          ? [r.previousDate.replaceAll('-', '/'), ...setText(r.previous)].join('\n')
          : '前回の記録なし',
        setText(r.records).join('\n'),
      ]),
      stats: [
        ['実施した種目', `${rows.length} 種目`],
        ['セット数', `${records.length} セット`],
        ['総負荷量', `${fmt(records.reduce((sum, r) => sum + r.weight * r.reps, 0))} kg`],
      ],
      notes: [
        '前回：表示日より前の同種目の直近実施日。基準：種目共通の現在値。',
        '全セットを表示。メモは画像には含みません。',
      ],
      filename: `setnote-day-${date}`,
    };
  }
  function summaryReport() {
    const data = summaryData($('summary-start').value);
    return {
      title: '3か月のトレーニングサマリー',
      period: `${monthLabel(data.start)} 〜 ${monthLabel(addMonth(data.start, 2))}`,
      headers: ['種目名', '基準', '前3か月の最大重量', '今期の最大重量', '日数 / セット'],
      widths: [240, 315, 325, 365, 227],
      rows: data.rows.map((r) => [
        r.exercise,
        baselineFor(r.exercise) || '未設定',
        bestLabel(r.before),
        bestLabel(r.best) + '\n' + deltaLabel(r.delta),
        `${r.days} 日 / ${r.sets.length} セット`,
      ]),
      stats: [
        ['実施日数', `${data.days} 日`],
        ['総セット数', `${data.records.length} セット`],
        ['実施した種目', `${data.rows.length} 種目`],
      ],
      months: data.months
        .map((m) => `${Number(m.month.slice(5))}月：${m.days}日 / ${m.sets}セット`)
        .join('      '),
      comparison: `比較期間：${monthLabel(addMonth(data.start, -3))} 〜 ${monthLabel(addMonth(data.start, -1))}`,
      notes: [
        '最大重量は実測。併記した回数は最大重量での最多回数。基準は種目共通の現在値。',
        '差分は最大重量の差です。回数・フォーム・自重分は補正していません。',
      ],
      filename: `setnote-summary-${data.start}`,
    };
  }
  function cancelEdit() {
    editingId = null;
    $('save-button').textContent = '＋ このセットを記録';
    $('cancel-edit').hidden = true;
  }
  function startEdit(record) {
    editingId = record.id;
    $('date').value = record.date;
    $('exercise').value = record.exercise;
    $('weight').value = record.weight;
    $('reps').value = record.reps;
    $('note').value = record.note;
    $('save-button').textContent = '変更を保存';
    $('cancel-edit').hidden = false;
    renderDay();
    renderPrevious();
    showView('record');
    $('weight').focus();
  }
  async function deleteRecord(record) {
    if (
      busy ||
      !confirm(
        `${record.exercise}：${fmt(record.weight)} kg × ${record.reps} 回の記録を削除しますか？`,
      )
    )
      return;
    if (await commit({ ...state, records: state.records.filter((r) => r.id !== record.id) })) {
      if (editingId === record.id) cancelEdit();
      toast('セットを削除しました');
    }
  }
  function validDate(value) {
    if (
      typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      value < '1900-01-01' ||
      value > '2199-12-31'
    )
      return false;
    const d = new Date(`${value}T12:00:00Z`);
    return !isNaN(d) && d.toISOString().slice(0, 10) === value;
  }
  function validateRecord(r) {
    if (
      !r ||
      typeof r !== 'object' ||
      typeof r.id !== 'string' ||
      !/^[\w-]{1,120}$/.test(r.id) ||
      !validDate(r.date) ||
      typeof r.exercise !== 'string' ||
      !r.exercise.trim() ||
      r.exercise.length > 60 ||
      typeof r.weight !== 'number' ||
      !Number.isFinite(r.weight) ||
      r.weight < 0 ||
      r.weight > 2000 ||
      Math.abs(r.weight * 100 - Math.round(r.weight * 100)) > 0.00001 ||
      !Number.isInteger(r.reps) ||
      r.reps < 1 ||
      r.reps > 9999 ||
      typeof r.note !== 'string' ||
      r.note.length > 200 ||
      typeof r.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(r.createdAt)) ||
      typeof r.updatedAt !== 'string' ||
      !Number.isFinite(Date.parse(r.updatedAt))
    )
      throw new Error('記録の形式や値が正しくありません。');
    return {
      id: r.id,
      date: r.date,
      exercise: r.exercise.trim(),
      ...(r.exerciseId !== undefined ? { exerciseId: validateExerciseId(r.exerciseId) } : {}),
      weight: r.weight,
      reps: r.reps,
      note: r.note,
      createdAt: new Date(r.createdAt).toISOString(),
      updatedAt: new Date(r.updatedAt).toISOString(),
    };
  }
  function parseBackup(data) {
    if (
      !data ||
      data.app !== 'setnote' ||
      ![1, 2, 3].includes(data.schemaVersion) ||
      !Array.isArray(data.records) ||
      data.records.length > 100000
    )
      throw new Error('SETNOTEの対応するJSONバックアップではありません。');
    const records = data.records.map(validateRecord);
    if (new Set(records.map((r) => r.id)).size !== records.length)
      throw new Error('ファイル内に重複する記録IDがあります。');
    return {
      records,
      catalog: data.schemaVersion === 3 ? validateCatalog(data.catalog) : null,
      baselines: data.schemaVersion >= 2 ? validateBaselines(data.baselines) : [],
    };
  }
  function download(contents, name, type) {
    const blob = new Blob([contents], { type }),
      url = URL.createObjectURL(blob),
      a = node('a');
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  $('date').value = today;
  $('date').min = '1900-01-01';
  $('date').max = '2199-12-31';
  $('overview-date').value = today;
  $('summary-start').value =
    `${today.slice(0, 4)}-${String(Math.floor((Number(today.slice(5, 7)) - 1) / 3) * 3 + 1).padStart(2, '0')}`;
  $('overview-date').onchange = () => {
    if (validDate($('overview-date').value)) {
      cancelEdit();
      $('date').value = $('overview-date').value;
      renderDay();
      renderPrevious();
    }
  };
  $('summary-start').onchange = () => {
    if (validMonth($('summary-start').value)) renderSummary();
  };
  $('previous-period').onclick = () => {
    const start = addMonth($('summary-start').value, -3);
    if (validMonth(start)) {
      $('summary-start').value = start;
      renderSummary();
    }
  };
  $('next-period').onclick = () => {
    const start = addMonth($('summary-start').value, 3);
    if (validMonth(start)) {
      $('summary-start').value = start;
      renderSummary();
    }
  };
  $('export-day').onclick = () => {
    if (validDate($('date').value)) exportReport(dailyReport(), $('export-day'), 'day-image-pages');
  };
  $('export-summary').onclick = () => {
    if (validMonth($('summary-start').value))
      exportReport(summaryReport(), $('export-summary'), 'summary-image-pages');
  };
  document
    .querySelectorAll('[data-view]')
    .forEach((b) => (b.onclick = () => showView(b.dataset.view)));
  $('date').onchange = () => {
    if (validDate($('date').value)) {
      renderDay();
      renderPrevious();
    }
  };
  $('exercise').oninput = renderPrevious;
  $('cancel-edit').onclick = () => {
    cancelEdit();
    $('note').value = '';
    toast('編集を終了しました');
  };
  $('record-form').onsubmit = async (event) => {
    event.preventDefault();
    if (busy || !db) return;
    const exercise = $('exercise').value.trim();
    if (!exercise) {
      toast('種目名を入力してください');
      return;
    }
    const now = new Date().toISOString(),
      old = state.records.find((r) => r.id === editingId);
    let record;
    try {
      record = validateRecord({
        id: old ? old.id : uuid(),
        date: $('date').value,
        exercise,
        exerciseId: exerciseIdFor(exercise),
        weight: Number($('weight').value),
        reps: Number($('reps').value),
        note: $('note').value.trim(),
        createdAt: old ? old.createdAt : now,
        updatedAt: now,
      });
    } catch {
      toast('日付・種目・重量・回数を確認してください');
      return;
    }
    const records = old
      ? state.records.map((r) => (r.id === old.id ? record : r))
      : [...state.records, record];
    if (await commit({ ...state, records })) {
      cancelEdit();
      $('note').value = '';
      toast(old ? '記録を更新しました' : 'セットを記録しました');
    }
  };
  ['history-exercise', 'history-month'].forEach(
    (id) =>
      ($(id).onchange = () => {
        historyLimit = 20;
        renderHistory();
      }),
  );
  $('reset-filter').onclick = () => {
    $('history-exercise').value = '';
    $('history-month').value = '';
    historyLimit = 20;
    renderHistory();
  };
  $('more-history').onclick = () => {
    historyLimit += 20;
    renderHistory();
  };
  $('export-json').onclick = async () => {
    if (busy) return;
    const now = new Date().toISOString();
    try {
      download(
        JSON.stringify(
          {
            app: 'setnote',
            schemaVersion: 3,
            exportedAt: now,
            records: state.records,
            baselines: state.baselines,
            catalog: state.catalog,
          },
          null,
          2,
        ),
        `setnote-backup-${localDate()}.json`,
        'application/json',
      );
      if (await commit({ ...state, lastBackup: now }))
        toast('書き出しました。ダウンロード先をご確認ください。');
    } catch {
      toast('ファイルを書き出せませんでした。');
    }
  };
  $('export-csv').onclick = () => {
    const cell = (v) =>
      '"' +
      String(typeof v === 'string' && /^[\s]*[=+\-@]/.test(v) ? "'" + v : v).replaceAll('"', '""') +
      '"';
    const rows = [
      ['日付', '種目', '重量(kg)', '回数', 'メモ'],
      ...[...state.records]
        .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt))
        .map((r) => [r.date, r.exercise, r.weight, r.reps, r.note]),
    ];
    download(
      '\uFEFF' + rows.map((row) => row.map(cell).join(',')).join('\r\n'),
      `setnote-${localDate()}.csv`,
      'text/csv;charset=utf-8',
    );
    toast('CSVを書き出しました');
  };
  $('import-exercises').onchange = async (event) => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file || busy || !db) return;
    busy = true;
    controlsDisabled(true);
    try {
      if (file.size > 2 * 1024 * 1024) throw new Error('種目JSONは2MB以下にしてください。');
      const entries = validateCatalog(JSON.parse((await file.text()).replace(/^\uFEFF/, '')));
      if (
        !confirm(
          `${entries.length}種目の一覧を読み込みます。\n過去の記録と画面で編集した基準は保持します。\nこの一覧は標準ファイルへ戻すまで、次回起動時も使います。`,
        )
      )
        return;
      if (
        await useCatalog(
          entries,
          'manual',
          `手動ファイル「${file.name}」を使用中。次回も端末に保存した一覧を使います。`,
        )
      )
        toast('種目一覧を読み込みました');
    } catch (error) {
      toast(error instanceof SyntaxError ? '種目JSONを読み取れませんでした。' : error.message);
    } finally {
      busy = false;
      controlsDisabled(false);
    }
  };
  $('reload-exercises').onclick = async () => {
    if (busy || !db) return;
    if (
      state.catalogSource === 'manual' &&
      !confirm(
        '手動の一覧から標準のexercises.jsonへ戻します。画面で編集した基準と過去の記録は保持します。',
      )
    )
      return;
    busy = true;
    controlsDisabled(true);
    try {
      const entries = await fetchDefaultCatalog();
      if (
        await useCatalog(
          entries,
          'auto',
          '標準ファイル exercises.json を読み込みました。起動時に更新を確認します。',
        )
      )
        toast('標準の種目一覧を読み込みました');
    } catch (error) {
      toast('標準ファイルを読み込めませんでした。保存済みの一覧を保持します。');
      console.warn(error);
    } finally {
      busy = false;
      controlsDisabled(false);
    }
  };
  $('export-exercises').onclick = () =>
    download(
      JSON.stringify(
        state.catalog.map((e) => ({ ...e, baseline: baselineFor(e.name) })),
        null,
        2,
      ),
      'exercises.json',
      'application/json',
    );
  $('import-json').onchange = async (event) => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file || busy) return;
    busy = true;
    controlsDisabled(true);
    try {
      if (file.size > 25 * 1024 * 1024)
        throw new Error('25MB以下のJSONファイルを選択してください。');
      const parsed = parseBackup(JSON.parse(await file.text()));
      const base = parsed.catalog === null ? state : withCatalog(state, parsed.catalog, 'manual');
      const combined = normalizeState({
        ...base,
        records: [...base.records, ...parsed.records],
        baselines: [...base.baselines, ...parsed.baselines],
      });
      const incoming = combined.records.slice(base.records.length),
        incomingBaselines = combined.baselines.slice(base.baselines.length);
      const map = new Map(combined.records.slice(0, base.records.length).map((r) => [r.id, r]));
      let added = 0,
        conflicts = 0;
      incoming.forEach((r) => {
        const current = map.get(r.id);
        if (!current) added++;
        else if (
          ![
            'id',
            'exerciseId',
            'date',
            'exercise',
            'weight',
            'reps',
            'note',
            'createdAt',
            'updatedAt',
          ].every((key) => current[key] === r[key])
        )
          conflicts++;
      });
      const baselineMap = new Map(
        combined.baselines.slice(0, base.baselines.length).map((b) => [b.exerciseId, b]),
      );
      let baselineChanges = 0;
      incomingBaselines.forEach((b) => {
        const old = baselineMap.get(b.exerciseId);
        if (!old || old.text !== b.text) baselineChanges++;
      });
      const catalogChanged =
        parsed.catalog !== null && JSON.stringify(parsed.catalog) !== JSON.stringify(state.catalog);
      if (!added && !conflicts && !baselineChanges && !catalogChanged) {
        toast('すべて読み込み済みの記録です');
        return;
      }
      if (
        !confirm(
          `${added}セットを追加します。${conflicts ? `\n同じIDで内容の異なる${conflicts}セットは、ファイル側の内容で上書きします。` : ''}${baselineChanges ? `\n${baselineChanges}種目の基準をファイル側の内容で追加・更新します。` : ''}${parsed.catalog !== null ? '\nバックアップ内の種目一覧を使います（手動一覧として保持）。' : ''}\n読み込みますか？`,
        )
      )
        return;
      incoming.forEach((r) => map.set(r.id, r));
      incomingBaselines.forEach((b) => baselineMap.set(b.exerciseId, b));
      const next = { ...base, records: [...map.values()], baselines: [...baselineMap.values()] },
        before = state;
      if (await commit(next)) {
        remapSelectedExercise(before, next);
        cancelEdit();
        if (parsed.catalog !== null) {
          catalogMessage =
            'バックアップの種目一覧を使用中（手動）。標準ファイルへ戻すまで保持します。';
          $('catalog-notice').hidden = true;
        }
        render();
        toast(
          `${added}セット追加、${conflicts}セット更新、${baselineChanges}種目の基準を反映しました`,
        );
      }
    } catch (error) {
      console.error(error);
      toast(
        error instanceof SyntaxError
          ? 'JSONを読み取れませんでした。'
          : error.message || '読み込みに失敗しました。',
      );
    } finally {
      busy = false;
      controlsDisabled(false);
    }
  };
  async function init() {
    if (DEV_MODE) {
      const banner = node(
        'div',
        'dev-banner',
        '開発モード：テスト用データを保存します。オフラインキャッシュは無効です。',
      );
      banner.id = 'dev-banner';
      $('startup-error').before(banner);
      document.title = '[DEV] ' + document.title;
    }
    render();
    try {
      db = await openDatabase();
      const saved = await readState();
      if (saved) {
        if (!Array.isArray(saved.records)) throw new Error('保存データの形式を確認できません。');
        state = normalizeState({
          records: saved.records.map(validateRecord),
          baselines: validateBaselines(saved.baselines ?? []),
          catalog: validateCatalog(saved.catalog ?? []),
          catalogSource: saved.catalogSource === 'manual' ? 'manual' : 'auto',
          catalogLoadedAt: typeof saved.catalogLoadedAt === 'string' ? saved.catalogLoadedAt : null,
          lastBackup: typeof saved.lastBackup === 'string' ? saved.lastBackup : null,
        });
      }
      // Persist inferred IDs before fetching the catalog, including while offline.
      await writeState(state);
      if (state.catalogSource === 'manual') {
        catalogMessage =
          '手動で読み込んだ種目一覧を使用中（端末保存）。標準ファイルへ戻すまで保持します。';
      } else {
        try {
          const entries = await fetchDefaultCatalog();
          const next = withCatalog(state, entries, 'auto');
          await writeState(next);
          state = next;
          catalogMessage = '標準ファイル exercises.json を使用中。起動時に更新を確認します。';
        } catch (error) {
          console.warn('種目一覧を更新できませんでした', error);
          catalogMessage = state.catalogLoadedAt
            ? '標準ファイルを取得できないため、最後に保存した種目一覧を使用しています。'
            : '種目ファイルを読み込めませんでした。自由入力での記録、またはデータ管理からファイル選択ができます。';
          $('catalog-notice').textContent = catalogMessage;
          $('catalog-notice').hidden = false;
        }
      }
      const knownNames = new Set([
        ...state.catalog.map((e) => e.name),
        ...state.records.map((r) => r.exercise),
        ...state.baselines.map((b) => b.exercise),
      ]);
      if (knownNames.size && !knownNames.has($('exercise').value.trim()))
        $('exercise').value =
          state.catalog[0]?.name || state.records[0]?.exercise || state.baselines[0]?.exercise;
      db.onversionchange = () => {
        db.close();
        controlsDisabled(true);
        $('startup-error').hidden = false;
        $('startup-error').textContent =
          '別のタブで保存領域が更新されました。再読み込みしてください。';
      };
      render();
      controlsDisabled(false);
    } catch (error) {
      console.error(error);
      db = null;
      $('startup-error').hidden = false;
      $('startup-error').textContent =
        '保存領域を開けませんでした。通常モードのChromeで開き直してください。ローカルファイルで開いている場合はREADMEの方法で起動してください。';
      controlsDisabled(true);
    }
    if (
      !DEV_MODE &&
      'serviceWorker' in navigator &&
      ['https:', 'http:'].includes(location.protocol)
    )
      navigator.serviceWorker
        .register('./sw.js')
        .catch((error) => console.warn('オフライン機能を登録できませんでした', error));
  }
  init();
})();

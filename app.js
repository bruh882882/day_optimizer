'use strict';
/* ===== Константы модели (math-model.md §4) ===== */
const M = {
  FATIGUE_SCALE: 100,
  REF_SLEEP: 8.0,
  W_SLEEP: 0.40,
  W_HEALTH: 0.35,
  W_STRESS: 0.25,
  SLEEP_DEBUFF_THRESHOLD: 6.0,
  K_SLEEP_DEBUFF: 1.5,
  STRESS_SLOPE: 0.5,
  REDZONE_THRESHOLD: 80.0,
  REDZONE_PRODUCTIVITY: 0.5,
  DELAY_HEALTH_THRESHOLD: 40.0,
  DELAY_PROBABILITY: 0.4,
  DELAY_MINUTES: 30,
  BURNOUT_W_PEAK: 0.50,
  BURNOUT_W_REDZONE: 0.30,
  BURNOUT_W_DEADLINE: 0.20,
  BASE_FATIGUE: { cognitive: 0.35, routine: 0.15, transit: 0.05 }
};

const TYPE_RU = { cognitive: 'Умственная', routine: 'Бытовая', transit: 'Дорога' };
const DAY_END_MIN = 24 * 60; // 1440 мин = полночь (00:00 следующего дня) — конец суток

/* ===== Утилиты ===== */
function clamp(v, lo, hi){ return Math.min(hi, Math.max(lo, v)); }
function toMin(s){
  if (s == null) return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s).trim());
  if (!m) return null;
  const h = parseInt(m[1], 10), mm = parseInt(m[2], 10);
  if (h > 23 || mm > 59) return null;
  return h * 60 + mm;
}
function toHHMM(min){
  min = Math.max(0, Math.round(min));
  const days = Math.floor(min / 1440);
  const hh = Math.floor(min / 60) % 24;
  const mm = min % 60;
  let s = String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0');
  if (days > 0) s += ' (+' + days + ' ' + dayWord(days) + ')';
  return s;
}
function dayWord(n){
  const d = n % 10, h = n % 100;
  if (d === 1 && h !== 11) return 'день';
  if (d >= 2 && d <= 4 && (h < 10 || h > 20)) return 'дня';
  return 'дней';
}
function parseNum(v){
  if (typeof v === 'number') return v;
  return parseFloat(String(v).replace(',', '.'));
}
function mulberry32(seed){
  let a = seed >>> 0;
  return function(){
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ===== Настройки (localStorage) ===== */
const LS_KEYS = { key: 'tso_api_key', endpoint: 'tso_endpoint', model: 'tso_model' };
function getSettings(){
  return {
    apiKey: localStorage.getItem(LS_KEYS.key) || '',
    endpoint: localStorage.getItem(LS_KEYS.endpoint) || 'https://api.openai.com/v1/chat/completions',
    model: localStorage.getItem(LS_KEYS.model) || 'gpt-4o-mini'
  };
}
function saveSettings(){
  localStorage.setItem(LS_KEYS.key, apiKeyEl.value.trim());
  localStorage.setItem(LS_KEYS.endpoint, endpointEl.value.trim() || 'https://api.openai.com/v1/chat/completions');
  localStorage.setItem(LS_KEYS.model, modelEl.value.trim() || 'gpt-4o-mini');
}
function loadSettingsIntoForm(){
  const s = getSettings();
  apiKeyEl.value = s.apiKey;
  endpointEl.value = s.endpoint;
  modelEl.value = s.model;
}

/* ===== Синтетические пресеты ===== */
const PRESETS = {
  normal: {
    sleep: 8, health: 80, stress: 30,
    text: "К первой паре в МАИ в 9:00, после пар дорога домой 40 минут, вечером сделать лабу по дискретке 60 минут."
  },
  deadline: {
    sleep: 3.5, health: 45, stress: 85,
    text: "В 9:00 зачёт по матану, потом дорога в МАИ 40 минут, потом курсовая 120 минут, вечером лаба по дискретке 60 минут, ночью готовиться к экзамену 90 минут."
  },
  sick: {
    sleep: 5, health: 30, stress: 60,
    text: "Утром пара в МАИ, потом дорога домой 50 минут, потом сделать лабу по физике 90 минут, потом уборка 30 минут."
  }
};

/* ===== Локальный парсер (по ключевым словам, работает без ИИ) ===== */
const STEMS = {
  cognitive: ['лаб','лабораторн','экзамен','зачёт','зачет','курсов','курсач','дискрет','матан','домашк','конспект','доклад','реферат','задани','задач','программ','код','эссе','отчёт','отчет','подготов','выучить','учит','разобрать','сочинен','презентац','тест','контрольн','проект','решить','вычислить','сесси','зубр'],
  routine: ['пар','занят','лекц','семин','мфц','магаз','убор','стир','готовк','приготов','обед','завтрак','ужин','банк','паспорт','спортзал','тренировк','покуп','документ','декан','очеред','посул','полить','поглад'],
  transit: ['дорог','путь','метро','автобус','электричк','трамва','маршрут','ехать','доехать','добратьс','такси','пешком','иду','еду','пересадк','пробк']
};

function keywordType(clause){
  const words = clause.toLowerCase().split(/[^a-zа-яё0-9]+/).filter(Boolean);
  const score = { cognitive: 0, routine: 0, transit: 0 };
  for (const w of words){
    for (const t of ['cognitive','routine','transit']){
      for (const st of STEMS[t]){ if (w.startsWith(st)){ score[t]++; break; } }
    }
  }
  // «дорога домой» после «пар» не должна классифицироваться как routine (Баг №4):
  // при равенстве счёта приоритет отдаётся transit.
  let best = null, bestScore = 0;
  for (const t of ['transit','cognitive','routine']){
    if (score[t] > bestScore){ best = t; bestScore = score[t]; }
  }
  return best;
}

function splitClauses(text){
  const SPLIT = /[;!?\n]+|\s*\.(?!\d)\s*|\s*,\s*/;
  const seq = /\s+(?:потом|затем|после этого|далее|а потом|и потом|заодно|плюс)\s+/i;
  const out = [];
  for (let p of text.split(SPLIT)){
    p = p.trim();
    if (!p) continue;
    for (let s of p.split(seq)){ s = s.trim(); if (s) out.push(s); }
  }
  return out;
}

function extractMinutes(clause, type){
  const def = type === 'cognitive' ? 60 : (type === 'transit' ? 40 : 90);
  const h = /(\d+(?:[.,]\d+)?)\s*(?:часов|часа|час|ч)(?![a-zа-яё0-9])/i.exec(clause);
  if (h) return Math.max(1, Math.round(parseNum(h[1]) * 60));
  const mn = /(\d+(?:[.,]\d+)?)\s*(?:минут|минуты|минуту|мин)(?![a-zа-яё0-9])/i.exec(clause);
  if (mn) return Math.max(1, Math.round(parseNum(mn[1])));
  return def;
}

function extractWindowStart(clause){
  const lo = clause.toLowerCase();
  const tm = /(\d{1,2}):(\d{2})/.exec(lo);
  if (tm) return String(parseInt(tm[1], 10)).padStart(2, '0') + ':' + tm[2];
  const words = lo.split(/[^a-zа-яё0-9]+/).filter(Boolean);
  for (const w of words){
    if (w.startsWith('утр') || w.startsWith('перв')) return '09:00';
    if (w.startsWith('обед') || w.startsWith('полдень')) return '12:00';
    if (w.startsWith('дн')) return '13:00';
    if (w.startsWith('вечер')) return '18:00';
    if (w.startsWith('ноч')) return '22:00';
  }
  return null;
}

function cleanTitle(clause){
  return clause.replace(/\s+/g, ' ').replace(/^[,.;:!? -]+|[,. —]+$/g, '').trim();
}

function reestimate(estimated, type, state){
  const kStress = 1 + M.STRESS_SLOPE * (state.stress / 100);
  if (type === 'transit') return Math.max(1, Math.round(estimated));
  if (type === 'routine') return Math.max(1, Math.round(estimated * kStress));
  const kSleep = state.sleep_hours < M.SLEEP_DEBUFF_THRESHOLD ? M.K_SLEEP_DEBUFF : 1.0;
  return Math.max(1, Math.round(estimated * kSleep * kStress * 1.15));
}

function offlineParse(text, state){
  const clauses = splitClauses(text);
  const tasks = [];
  let seq = 0, prevId = null;
  for (const c of clauses){
    const type = keywordType(c);
    if (!type) continue;
    seq++;
    const id = 't' + seq;
    const est = extractMinutes(c, type);
    tasks.push({
      id: id,
      title: cleanTitle(c) || ('Задача ' + seq),
      type: type,
      estimated_minutes: est,
      adjusted_minutes: reestimate(est, type, state),
      base_fatigue: M.BASE_FATIGUE[type],
      deadline_time: null,
      depends_on: prevId ? [prevId] : [],
      window_start: extractWindowStart(c),
      window_end: null,
      difficulty: null
    });
    prevId = id;
  }
  return { tasks: tasks, mode: 'offline' };
}

/* ===== LLM-парсер (OpenAI-совместимый fetch) ===== */
function fetchWithTimeout(url, options, ms){
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, Object.assign({}, options, { signal: ctrl.signal })).finally(() => clearTimeout(timer));
}

function extractJSON(str){
  if (str && typeof str === 'object') return str;
  let s = String(str).replace(/```json\s*/gi, '').replace(/```\s*/g, '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a === -1 || b === -1 || b <= a) throw new Error('JSON не найден в ответе LLM');
  return JSON.parse(s.slice(a, b + 1));
}

function buildLLMPrompt(text, state){
  return 'Ты — парсер-планировщик «дня студента». Преобразуй текст в JSON-граф задач. ' +
    'Верни ТОЛЬКО валидный JSON (без markdown и пояснений) вида: ' +
    '{"tasks":[{"id":"t1","title":"Лаба по дискретке","type":"cognitive",' +
    '"estimated_minutes":60,"adjusted_minutes":140,"base_fatigue":0.35,' +
    '"deadline_time":"20:00","depends_on":[],"window_start":null,"window_end":null,"difficulty":4}]}. ' +
    'type: cognitive (умственная), routine (бытовая/пары/МФЦ), transit (дорога). ' +
    'estimated_minutes — оптимистичная оценка (мин); adjusted_minutes — реалистичная переоценка с учётом сна и стресса (обычно больше). ' +
    'depends_on — массив id задач-предшественников (граф без циклов). deadline_time/window_start/window_end — "HH:MM" или null. ' +
    'base_fatigue: cognitive 0.35, routine 0.15, transit 0.05. ' +
    'При недосыпе/высоком стрессе объективно увеличивай adjusted_minutes и difficulty. ' +
    'Текущее состояние: сон ' + state.sleep_hours + ' ч, здоровье ' + state.health + '/100, стресс ' + state.stress + '/100. ' +
    'Текст: "' + text + '"';
}

async function parseTasksWithAI(text, state){
  const s = getSettings();
  if (!s.apiKey || !s.endpoint){
    return offlineParse(text, state);
  }
  try {
    const body = {
      model: s.model,
      temperature: 0,
      messages: [
        { role: 'system', content: 'Ты возвращаешь строгий JSON без markdown.' },
        { role: 'user', content: buildLLMPrompt(text, state) }
      ]
    };
    const resp = await fetchWithTimeout(s.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + s.apiKey },
      body: JSON.stringify(body)
    }, 20000);
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const data = await resp.json();
    const content = data && data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content : null;
    if (content == null) throw new Error('пустой content в ответе');
    const parsed = extractJSON(content);
    if (!parsed || !Array.isArray(parsed.tasks)) throw new Error('нет массива tasks в ответе');
    return { tasks: parsed.tasks, mode: 'llm' };
  } catch (e){
    return offlineParse(text, state);
  }
}

/* ===== Нормализация и валидация JSON-контракта (math-model.md §3.4) ===== */
function normalizeState(raw){
  return {
    sleep_hours: clamp(Number(raw.sleep_hours) || 0, 0, 12),
    health: clamp(Number(raw.health) || 0, 0, 100),
    stress: clamp(Number(raw.stress) || 0, 0, 100),
    day_start: toMin(raw.day_start) != null ? raw.day_start : '09:00',
    day_end: toMin(raw.day_end) != null ? raw.day_end : '23:00',
    seed: (raw.seed != null && String(raw.seed).trim() !== '') ? (Number(raw.seed) || 0) : null
  };
}

function normalizeTasks(rawTasks){
  const ids = rawTasks.map((t, i) => (t.id && String(t.id).trim()) ? String(t.id).trim() : 'task' + (i + 1));
  const idSet = new Set(ids);
  if (idSet.size !== ids.length) throw new Error('Дубликаты id задач');
  return ids.map((id, i) => {
    const t = rawTasks[i];
    const type = t.type;
    if (['cognitive','routine','transit'].indexOf(type) === -1) throw new Error('Недопустимый тип задачи "' + type + '"');
    const est = Number(t.estimated_minutes);
    if (!isFinite(est) || est <= 0) throw new Error('Некорректное estimated_minutes для "' + (t.title || id) + '"');
    let adj = Number(t.adjusted_minutes);
    if (!isFinite(adj) || adj <= 0) adj = est;
    let bf = Number(t.base_fatigue);
    if (!isFinite(bf)) bf = M.BASE_FATIGUE[type];
    bf = clamp(bf, 0, 1);
    const deps = Array.isArray(t.depends_on) ? t.depends_on.map(String).filter(d => idSet.has(d)) : [];
    return {
      id: id,
      title: String(t.title || ('Задача ' + (i + 1))),
      type: type,
      estimated_minutes: est,
      adjusted_minutes: adj,
      base_fatigue: bf,
      deadline: t.deadline_time ? toMin(String(t.deadline_time)) : null,
      window_start: t.window_start ? toMin(String(t.window_start)) : null,
      window_end: t.window_end ? toMin(String(t.window_end)) : null,
      depends_on: deps,
      difficulty: t.difficulty != null ? Number(t.difficulty) : null
    };
  });
}

/* ===== Топологическая сортировка (tie-break: раньше дедлайн → меньше id) ===== */
function topoSort(tasks){
  const adj = {}, indeg = {}, byId = {};
  tasks.forEach(t => { byId[t.id] = t; adj[t.id] = []; indeg[t.id] = 0; });
  tasks.forEach(t => {
    t.depends_on.forEach(d => { if (adj[d]){ adj[d].push(t.id); indeg[t.id]++; } });
  });
  const cmp = (a, b) => {
    const da = a.deadline != null ? a.deadline : Infinity;
    const db = b.deadline != null ? b.deadline : Infinity;
    if (da !== db) return da - db;
    return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
  };
  let ready = tasks.filter(t => indeg[t.id] === 0);
  const order = [];
  while (ready.length){
    ready.sort(cmp);
    const cur = ready.shift();
    order.push(cur);
    (adj[cur.id] || []).forEach(n => { indeg[n]--; if (indeg[n] === 0) ready.push(byId[n]); });
  }
  if (order.length !== tasks.length) throw new Error('Граф содержит цикл (не DAG)');
  return order;
}

/* ===== Оптимистичный таймлайн «Ожидание» (по estimated_minutes) ===== */
function expectedTimeline(order, dayStartMin){
  let cur = dayStartMin;
  for (const t of order){
    let s = cur;
    if (t.window_start != null) s = Math.max(s, t.window_start);
    t.expectedStart = s;
    t.expectedEnd = s + t.estimated_minutes;
    cur = t.expectedEnd;
  }
  return cur;
}

/* ===== Критический путь ===== */
function computeCriticalPath(order){
  const len = {}, par = {};
  let bestId = null, best = 0;
  for (const t of order){
    let m = 0, p = null;
    for (const d of t.depends_on){
      if (len[d] > m){ m = len[d]; p = d; }
    }
    len[t.id] = m + (t.D || t.adjusted_minutes);
    par[t.id] = p;
    if (len[t.id] > best){ best = len[t.id]; bestId = t.id; }
  }
  const chain = new Set();
  let cur = bestId;
  while (cur){ chain.add(cur); cur = par[cur]; }
  return { length: best, chain: chain };
}

/* ===== Поминутная симуляция (math-model.md §5) ===== */
function simulate(state, order, dayStartMin, dayEndMin){
  const prng = state.seed != null ? mulberry32(state.seed) : Math.random;

  const qSleep = clamp(state.sleep_hours / M.REF_SLEEP, 0, 1);
  const qHealth = clamp(state.health / 100, 0, 1);
  const qStress = clamp(1 - state.stress / 100, 0, 1);
  const E0 = M.FATIGUE_SCALE * (M.W_SLEEP * qSleep + M.W_HEALTH * qHealth + M.W_STRESS * qStress);
  const F0 = M.FATIGUE_SCALE - E0;
  const kSleep = state.sleep_hours < M.SLEEP_DEBUFF_THRESHOLD ? M.K_SLEEP_DEBUFF : 1.0;
  const kStress = 1 + M.STRESS_SLOPE * (state.stress / 100);

  let clock = dayStartMin;
  let F = F0, E = E0;
  let Fpeak = F0;
  let tRed = 0, T = 0;
  let firstRed = null;
  let delayCount = 0;
  const series = [{ m: dayStartMin, F: F0 }];
  const ef = {};

  function idle(n){
    for (let k = 0; k < n; k++){ clock++; series.push({ m: clock, F: F }); }
  }

  for (const t of order){
    let es = dayStartMin;
    for (const d of t.depends_on){ if (ef[d] != null) es = Math.max(es, ef[d]); }
    es = Math.max(es, clock);
    if (t.window_start != null) es = Math.max(es, t.window_start);
    while (clock < es) idle(1);

    if (state.health < M.DELAY_HEALTH_THRESHOLD){
      if (prng() < M.DELAY_PROBABILITY){ idle(M.DELAY_MINUTES); delayCount++; t.delayTriggered = true; }
    }

    const dF = t.base_fatigue * kSleep * kStress;
    const startMin = clock;
    let P = 0, D = 0;
    while (P < t.adjusted_minutes - 1e-9){
      const inRed = F > M.REDZONE_THRESHOLD;
      const p = inRed ? M.REDZONE_PRODUCTIVITY : 1.0;
      if (inRed){ tRed++; if (firstRed == null) firstRed = clock; }
      P += p;
      F = Math.min(M.FATIGUE_SCALE, F + dF);
      E = M.FATIGUE_SCALE - F;
      if (F > Fpeak) Fpeak = F;
      clock++; D++; T++;
      series.push({ m: clock, F: F });
    }
    const endMin = clock;
    t.D = D;
    t.startMin = startMin;
    t.endMin = endMin;
    t.slipped = endMin > t.expectedEnd;
    t.missed = t.deadline != null && endMin > t.deadline;
    t.late = t.deadline != null ? Math.max(0, endMin - t.deadline) : 0;
    t.overtime = endMin > dayEndMin;
    ef[t.id] = endMin;
  }

  const crit = computeCriticalPath(order);
  order.forEach(t => { t.critical = crit.chain.has(t.id); });

  const finalClock = clock;
  const makespan = finalClock - dayStartMin;
  const redzoneRatio = T > 0 ? tRed / T : 0;
  const deadlineTasks = order.filter(t => t.deadline != null);
  const missedCount = deadlineTasks.filter(t => t.missed).length;
  const deadlineMiss = deadlineTasks.length ? missedCount / deadlineTasks.length : 0;
  const burnout = 100 * (M.BURNOUT_W_PEAK * (Fpeak / 100) + M.BURNOUT_W_REDZONE * redzoneRatio + M.BURNOUT_W_DEADLINE * deadlineMiss);

  const totalAdj = order.reduce((s, t) => s + t.adjusted_minutes, 0);
  const doneAdj = order.filter(t => t.endMin <= dayEndMin).reduce((s, t) => s + t.adjusted_minutes, 0);
  const completion = totalAdj > 0 ? 100 * doneAdj / totalAdj : 0;

  const latenessSum = deadlineTasks.reduce((s, t) => s + t.late, 0);
  const avgLateness = deadlineTasks.length ? latenessSum / deadlineTasks.length : 0;
  const deadlineSuccess = deadlineTasks.length ? (deadlineTasks.length - missedCount) / deadlineTasks.length : null;

  return {
    state, order, series,
    E0, F0, kSleep, kStress,
    makespan, finalClock, Fpeak, redzoneRatio, tRed, T,
    burnout, completion,
    missedCount, deadlineTasksLen: deadlineTasks.length, deadlineSuccess, avgLateness,
    delayCount, firstRed, crit
  };
}

/* ===== Отрисовка: таймлайны, ось, график усталости, метрики ===== */
function drawTimeline(el, order, axisStart, axisEnd, mode){
  el.innerHTML = '';
  const range = (axisEnd - axisStart) || 1;
  for (const t of order){
    const s = mode === 'expected' ? t.expectedStart : t.startMin;
    const e = mode === 'expected' ? t.expectedEnd : t.endMin;
    const left = ((s - axisStart) / range) * 100;
    const width = Math.max(((e - s) / range) * 100, 0.7);
    const b = document.createElement('div');
    b.className = 'block ' + t.type;
    if (mode === 'expected') b.classList.add('exp');
    else {
      if (t.missed) b.classList.add('missed');
      if (t.critical) b.classList.add('critical');
      if (t.slipped) b.classList.add('slipped');
    }
    b.style.left = left.toFixed(3) + '%';
    b.style.width = width.toFixed(3) + '%';
    const lbl = document.createElement('span');
    lbl.className = 'lbl';
    lbl.textContent = t.title;
    b.appendChild(lbl);
    b.title = t.title + ' · ' + (mode === 'expected' ? t.estimated_minutes + ' мин (оценка)' : t.D + ' мин (факт)') +
      ' · ' + toHHMM(s) + '–' + toHHMM(e) +
      (t.missed ? ' · ⚠ ДЕДЛАЙН СОРВАН' : '') +
      (mode === 'reality' && t.slipped ? ' · сдвинута vs план' : '');
    el.appendChild(b);
  }
}

function addMarkers(el, axisStart, axisEnd, list){
  const range = (axisEnd - axisStart) || 1;
  for (const mk of list){
    const d = document.createElement('div');
    d.className = 'vmarker ' + mk.cls;
    d.style.left = (((mk.min - axisStart) / range) * 100).toFixed(3) + '%';
    if (mk.label) d.title = mk.label;
    el.appendChild(d);
  }
}

function axisTickStep(axisStart, axisEnd){
  const range = (axisEnd - axisStart) || 1;
  const narrow = window.innerWidth <= 600;
  const maxTicks = narrow ? 6 : 20;
  const steps = [60, 120, 180, 240, 360, 480, 720];
  for (const s of steps){ if (range / s <= maxTicks) return s; }
  return steps[steps.length - 1];
}

function drawAxis(el, axisStart, axisEnd){
  el.innerHTML = '';
  const range = (axisEnd - axisStart) || 1;
  const step = axisTickStep(axisStart, axisEnd);
  for (let m = Math.ceil(axisStart / step) * step; m <= axisEnd; m += step){
    const t = document.createElement('span');
    t.className = 'tick';
    t.style.left = (((m - axisStart) / range) * 100).toFixed(3) + '%';
    t.textContent = toHHMM(m);
    el.appendChild(t);
  }
}

function drawChart(svg, series, axisStart, axisEnd, firstRed, dayEnd){
  const W = 1000, H = 320, pl = 46, pr = 14, pt = 16, pb = 28;
  const pw = W - pl - pr, ph = H - pt - pb;
  const X = m => pl + (m - axisStart) / (axisEnd - axisStart || 1) * pw;
  const Y = f => pt + (1 - f / 100) * ph;
  let html = '';
  for (const f of [0, 25, 50, 75, 100]){
    html += '<line x1="' + pl + '" y1="' + Y(f).toFixed(1) + '" x2="' + (W - pr) + '" y2="' + Y(f).toFixed(1) + '" stroke="#2a3242" stroke-width="1"/>';
    html += '<text x="' + (pl - 8) + '" y="' + (Y(f) + 4).toFixed(1) + '" fill="#9aa7b4" font-size="12" text-anchor="end">' + f + '%</text>';
  }
  html += '<line x1="' + pl + '" y1="' + Y(80).toFixed(1) + '" x2="' + (W - pr) + '" y2="' + Y(80).toFixed(1) + '" stroke="#f85149" stroke-width="1.6" stroke-dasharray="6 4"/>';
  html += '<text x="' + (pl + 6) + '" y="' + (Y(80) - 6).toFixed(1) + '" fill="#f85149" font-size="12">порог 80%</text>';
  const dx = X(dayEnd);
  html += '<line x1="' + dx.toFixed(1) + '" y1="' + pt + '" x2="' + dx.toFixed(1) + '" y2="' + (pt + ph) + '" stroke="#9aa7b4" stroke-width="1" stroke-dasharray="3 3"/>';
  html += '<text x="' + (dx - 4).toFixed(1) + '" y="' + (pt + 12) + '" fill="#9aa7b4" font-size="11" text-anchor="end">00:00</text>';

  let line = '', area = '';
  const topY = Y(100).toFixed(1);
  series.forEach((p, i) => {
    const x = X(p.m).toFixed(1), y = Y(p.F).toFixed(1);
    if (i === 0){ line = 'M' + x + ' ' + y; area = 'M' + x + ' ' + topY + ' L' + x + ' ' + y; }
    else { line += ' L' + x + ' ' + y; area += ' L' + x + ' ' + y; }
  });
  if (series.length){
    const lx = X(series[series.length - 1].m).toFixed(1);
    area += ' L' + lx + ' ' + topY + ' Z';
    html += '<path d="' + area + '" fill="#f85149" fill-opacity="0.12"/>';
    html += '<path d="' + line + '" fill="none" stroke="#4f8cff" stroke-width="2.5" stroke-linejoin="round"/>';
  }
  if (firstRed != null){
    const fx = X(firstRed).toFixed(1);
    html += '<line x1="' + fx + '" y1="' + pt + '" x2="' + fx + '" y2="' + (pt + ph) + '" stroke="#d29922" stroke-width="1.5"/>';
  }
  const axStep = axisTickStep(axisStart, axisEnd);
  for (let m = Math.ceil(axisStart / axStep) * axStep; m <= axisEnd; m += axStep){
    html += '<text x="' + X(m).toFixed(1) + '" y="' + (H - 8) + '" fill="#9aa7b4" font-size="11" text-anchor="middle">' + toHHMM(m) + '</text>';
  }
  svg.innerHTML = html;
}

function burnoutVerdict(b){
  if (b >= 70) return { text: 'Критический', cls: 'critical' };
  if (b >= 40) return { text: 'Средний', cls: 'mid' };
  return { text: 'Низкий', cls: 'low' };
}

function renderMetrics(res){
  const expectedFinal = res.order.reduce((m, t) => Math.max(m, t.expectedEnd), 0);
  const verdict = burnoutVerdict(res.burnout);
  const delta = res.finalClock - expectedFinal;
  const deltaText = delta > 0 ? ' (+' + delta + ' мин)' : (delta < 0 ? ' (−' + Math.abs(delta) + ' мин)' : '');
  const items = [
    { k: 'Реальный финиш', v: toHHMM(res.finalClock), s: 'вместо ' + toHHMM(expectedFinal) + ' по плану' + deltaText, cls: 'finish' },
    { k: 'Успеешь до 00:00', v: res.completion.toFixed(0) + '%', s: 'задач закрыто до полуночи', cls: 'success' },
    { k: 'Риск выгорания', v: res.burnout.toFixed(1) + '%', s: verdict.text, cls: 'risk ' + verdict.cls }
  ];
  metricsEl.innerHTML = '';
  for (const it of items){
    const c = document.createElement('div'); c.className = 'metric';
    const k = document.createElement('div'); k.className = 'k'; k.textContent = it.k;
    const v = document.createElement('div'); v.className = 'v ' + it.cls; v.textContent = it.v;
    const s = document.createElement('div'); s.className = 's'; s.textContent = it.s;
    c.appendChild(k); c.appendChild(v); c.appendChild(s);
    metricsEl.appendChild(c);
  }
}

/* ===== DOM-ссылки ===== */
const modeBadge = document.getElementById('modeBadge');
const apiKeyEl = document.getElementById('apiKey');
const endpointEl = document.getElementById('endpoint');
const modelEl = document.getElementById('model');
const seedEl = document.getElementById('seed');
const slSleep = document.getElementById('slSleep');
const outSleep = document.getElementById('outSleep');
const slHealth = document.getElementById('slHealth');
const outHealth = document.getElementById('outHealth');
const slStress = document.getElementById('slStress');
const outStress = document.getElementById('outStress');
const taskText = document.getElementById('taskText');
const simBtn = document.getElementById('simBtn');
const mTitle = document.getElementById('mTitle');
const mType = document.getElementById('mType');
const mMinutes = document.getElementById('mMinutes');
const mAdd = document.getElementById('mAdd');
const mList = document.getElementById('mList');
const resultsEl = document.getElementById('results');
const metricsEl = document.getElementById('metrics');
const tExpected = document.getElementById('tExpected');
const tReality = document.getElementById('tReality');
const tExpectedEnd = document.getElementById('tExpectedEnd');
const tRealityEnd = document.getElementById('tRealityEnd');
const tAxis = document.getElementById('tAxis');
const legendEl = document.getElementById('legend');
const chartEl = document.getElementById('fatigueChart');
const noticeEl = document.getElementById('notice');

let manualTasks = [];

function showNotice(msg, kind){
  noticeEl.textContent = msg;
  noticeEl.className = 'notice ' + (kind === 'error' ? 'error' : 'info');
  noticeEl.hidden = false;
}
function clearNotice(){ noticeEl.hidden = true; noticeEl.textContent = ''; }

function setMode(mode){
  let label, cls;
  if (mode === 'llm'){ label = 'ИИ-анализ активен'; cls = 'llm'; }
  else if (mode === 'offline'){ label = 'Локальный расчёт'; cls = 'offline'; }
  else if (mode === 'preset'){ label = 'Пресет'; cls = 'preset'; }
  else { label = 'Ручной ввод'; cls = 'preset'; }
  modeBadge.className = 'badge ' + cls;
  modeBadge.textContent = label;
}

function renderLegend(){
  legendEl.innerHTML =
    '<span class="chip"><i class="sw cognitive"></i>Умственная</span>' +
    '<span class="chip"><i class="sw routine"></i>Бытовая</span>' +
    '<span class="chip"><i class="sw transit"></i>Дорога</span>' +
    '<span class="chip"><i class="sw miss"></i>Сорван дедлайн</span>';
}

function renderManual(){
  mList.innerHTML = '';
  manualTasks.forEach((t, i) => {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = t.title + ' · ' + t.minutes + ' мин (' + TYPE_RU[t.type] + ')';
    const btn = document.createElement('button');
    btn.textContent = '✕';
    btn.title = 'Удалить';
    btn.addEventListener('click', () => { manualTasks.splice(i, 1); renderManual(); });
    li.appendChild(span); li.appendChild(btn);
    mList.appendChild(li);
  });
}

function updateSliders(){
  outSleep.textContent = slSleep.value + ' ч';
  outHealth.textContent = slHealth.value;
  outStress.textContent = slStress.value;
}

function applyPreset(name){
  const p = PRESETS[name];
  slSleep.value = p.sleep; slHealth.value = p.health; slStress.value = p.stress;
  taskText.value = p.text;
  updateSliders();
  setMode('preset');
}

function buildTasks(parsed, manual, state){
  const tasks = parsed.slice();
  let prevId = tasks.length ? tasks[tasks.length - 1].id : null;
  manual.forEach((m, i) => {
    const id = 'm' + (i + 1);
    tasks.push({
      id: id, title: m.title, type: m.type,
      estimated_minutes: m.minutes,
      adjusted_minutes: reestimate(m.minutes, m.type, state),
      base_fatigue: M.BASE_FATIGUE[m.type],
      deadline_time: null,
      depends_on: prevId ? [prevId] : [],
      window_start: null, window_end: null, difficulty: null
    });
    prevId = id;
  });
  return tasks;
}
async function runSimulation(){
  const rawState = {
    sleep_hours: parseFloat(slSleep.value),
    health: parseInt(slHealth.value, 10),
    stress: parseInt(slStress.value, 10),
    day_start: '09:00',
    seed: seedEl.value.trim() !== '' ? parseInt(seedEl.value, 10) : null
  };
  const state = normalizeState(rawState);
  clearNotice();

  const text = taskText.value.trim();
  let parsedTasks = [], mode = 'manual';
  if (text){
    const r = await parseTasksWithAI(text, state);
    parsedTasks = r.tasks; mode = r.mode;
  }
  const merged = buildTasks(parsedTasks, manualTasks, state);
  if (!merged.length){ showNotice('Нет задач — введите текст или выберите пресет.', 'error'); return; }

  let order;
  try {
    order = topoSort(normalizeTasks(merged));
  } catch(e){
    showNotice('Ошибка валидации: ' + e.message, 'error');
    return;
  }
  const dayStartMin = toMin(state.day_start);
  const dayEndMin = DAY_END_MIN; // конец суток = 00:00 (1440 мин)
  expectedTimeline(order, dayStartMin);
  const res = simulate(state, order, dayStartMin, dayEndMin);

  const expectedFinal = order.reduce((m, t) => Math.max(m, t.expectedEnd), 0);
  const axisStart = dayStartMin;
  const axisEnd = Math.max(dayEndMin, res.finalClock + 30, expectedFinal + 30);

  renderLegend();
  renderMetrics(res);
  drawTimeline(tExpected, order, axisStart, axisEnd, 'expected');
  drawTimeline(tReality, order, axisStart, axisEnd, 'reality');
  addMarkers(tExpected, axisStart, axisEnd, [{ min: dayEndMin, cls: 'dayend', label: 'полночь (00:00)' }]);
  const realityMarks = [];
  for (const t of order){ if (t.deadline != null) realityMarks.push({ min: t.deadline, cls: 'deadline', label: 'дедлайн: ' + t.title }); }
  realityMarks.push({ min: dayEndMin, cls: 'dayend', label: 'полночь (00:00)' });
  if (res.firstRed != null) realityMarks.push({ min: res.firstRed, cls: 'redzone', label: 'вход в красную зону' });
  addMarkers(tReality, axisStart, axisEnd, realityMarks);
  drawAxis(tAxis, axisStart, axisEnd);
  drawChart(chartEl, res.series, axisStart, axisEnd, res.firstRed, dayEndMin);
  tExpectedEnd.textContent = 'финиш ≈ ' + toHHMM(expectedFinal);
  tRealityEnd.textContent = 'финиш ≈ ' + toHHMM(res.finalClock);
  setMode(mode);
  resultsEl.hidden = false;
  resultsEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/* ===== Инициализация ===== */
loadSettingsIntoForm();
renderLegend();
renderManual();
updateSliders();

slSleep.addEventListener('input', () => { outSleep.textContent = slSleep.value + ' ч'; });
slHealth.addEventListener('input', () => { outHealth.textContent = slHealth.value; });
slStress.addEventListener('input', () => { outStress.textContent = slStress.value; });
document.querySelectorAll('.preset').forEach(b => b.addEventListener('click', () => applyPreset(b.dataset.preset)));
simBtn.addEventListener('click', runSimulation);
document.getElementById('saveSettingsBtn').addEventListener('click', () => { saveSettings(); showNotice('Настройки сохранены.', 'info'); });
document.getElementById('clearKeyBtn').addEventListener('click', () => {
  localStorage.removeItem(LS_KEYS.key);
  apiKeyEl.value = '';
  showNotice('Ключ удалён.', 'info');
});
mAdd.addEventListener('click', () => {
  const title = mTitle.value.trim();
  const minutes = parseInt(mMinutes.value, 10);
  if (!title){ showNotice('Введите название задачи.', 'error'); return; }
  if (!isFinite(minutes) || minutes <= 0){ showNotice('Минуты должны быть больше 0.', 'error'); return; }
  manualTasks.push({ title: title, type: mType.value, minutes: minutes });
  mTitle.value = ''; mMinutes.value = 60;
  renderManual();
});
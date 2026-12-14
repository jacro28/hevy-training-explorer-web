/* Hevy Training Explorer — Tableau data app (viz extension).
 * Spec: Resources/.agents/spec.md · Design: Resources/.agents/design.md
 * Queries the embedded "Hevy Sets" datasource live (one row per set) and renders every view as
 * hand-built SVG/DOM (no external libraries, no innerHTML with data).
 * Local preview: if window.__HEVY_DEV_ROWS__ is set (dev/preview.html), Tableau is skipped. */
(function () {
  'use strict';

  var root = document.getElementById('app');
  var DATASOURCE_NAME = 'Hevy Sets';
  var META = window.HEVY_META || {};
  var NS = 'http://www.w3.org/2000/svg';
  var ROLL = 4;           // rolling window (sessions / workouts), spec §5
  var MAX_RELIABLE_REPS = 12;  // e1RM from sets above this is drawn hollow and kept out of trends
  var TARGET = 3, STRETCH = 4;
  var DATA_START = '2025-08-01';
  var FOCI = ['Legs', 'Chest & Triceps', 'Back, Shoulders & Biceps', 'Other'];
  var LADDER_TOP = 10;    // Strength ladder rows shown before 'Show all'
  var SEC_CREDIT = 0.5;   // each secondary muscle counts as half a set (spec decisions log)
  var FOCUS_GAP_DAYS = 14;  // a focus with no workout this long before the range ends is called out (Overview takeaway, Effort rows)
  var EFFORT_FLAT_PCT = 2;  // an Effort avg-per-workout change smaller than this is printed grey, not good/bad
  // Time of day, from the local (Sydney) start time. Boundaries fit when the owner actually trains:
  // starts cluster at 7–8 am and 11 am–1 pm. "to" is exclusive; anything before 4 am counts as Evening.
  var SLOTS = [
    { id: 'morning', label: 'Morning', from: 4, to: 11, range: '4 – 11 am' },
    { id: 'lunch', label: 'Lunch', from: 11, to: 14, range: '11 am – 2 pm' },
    { id: 'afternoon', label: 'Afternoon', from: 14, to: 17, range: '2 – 5 pm' },
    { id: 'evening', label: 'Evening', from: 17, to: 28, range: '5 pm on' }
  ];
  function slotOf(hour) {
    var hh = hour < 4 ? hour + 24 : hour;
    for (var i = 0; i < SLOTS.length; i++) if (hh < SLOTS[i].to) return SLOTS[i];
    return SLOTS[SLOTS.length - 1];
  }
  var COLS = ['workout_id', 'workout_title', 'routine_id', 'workout_focus', 'workout_focus_source',
    'workout_start_local', 'workout_date',
    'workout_duration_min', 'exercise_order', 'exercise_name', 'exercise_template_id',
    'primary_muscle_group', 'secondary_muscle_groups', 'exercise_type', 'set_order', 'set_type', 'is_working_set', 'weight_kg',
    'reps', 'duration_s', 'volume_kg', 'e1rm_kg', 'is_pr_e1rm', 'is_pr_weight'];

  // ======================================================================== utilities
  function extractData(result) { return result && Array.isArray(result.data) ? result.data : []; }
  function norm(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
  function num(v) { if (v === null || v === undefined || v === '') return null; var n = Number(v); return isNaN(n) ? null : n; }

  function h(tag, attrs, kids) {
    var e = document.createElement(tag);
    setAttrs(e, attrs);
    append(e, kids);
    return e;
  }
  function s(tag, attrs, kids) {
    var e = document.createElementNS(NS, tag);
    setAttrs(e, attrs);
    append(e, kids);
    return e;
  }
  function setAttrs(e, attrs) {
    if (!attrs) return;
    Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) return;
      if (k === 'text') e.textContent = v;
      else if (k === 'cls') e.setAttribute('class', v);
      else if (k.slice(0, 2) === 'on' && typeof v === 'function') e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    });
  }
  function append(e, kids) {
    if (kids === null || kids === undefined || kids === false) return;
    if (!Array.isArray(kids)) kids = [kids];
    kids.forEach(function (k) {
      if (k === null || k === undefined || k === false) return;
      if (Array.isArray(k)) append(e, k);
      else e.appendChild(typeof k === 'string' || typeof k === 'number' ? document.createTextNode(String(k)) : k);
    });
  }
  // "In the last 3 months, **Back** got…" -> nodes with <b>
  // **bold**, and a newline starts a new line (the Overview takeaway is a few short lines)
  function rich(str) {
    var out = [];
    String(str).split('\n').forEach(function (line, j) {
      // a line starting "!! " is an alert (a training gap): its own block with a coral ● marker, set apart from the rest
      var alert = line.indexOf('!! ') === 0, parts = [];
      if (alert) line = line.slice(3);
      line.split('**').forEach(function (part, i) { parts.push(i % 2 ? h('b', { text: part }) : part); });
      if (alert) { out.push(h('span', { cls: 'tk-alert' }, parts)); return; }
      if (j && !(out.length && out[out.length - 1].className === 'tk-alert')) out.push(h('br'));
      out.push.apply(out, parts);
    });
    return out;
  }

  var nf0 = new Intl.NumberFormat('en-AU', { maximumFractionDigits: 0 });
  var nf1 = new Intl.NumberFormat('en-AU', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  function f0(v) { return v === null || v === undefined ? '—' : nf0.format(v); }
  function f1(v) { return v === null || v === undefined ? '—' : nf1.format(v); }
  function fKg(v) { return v === null || v === undefined ? '—' : (Math.round(v * 10) % 10 === 0 ? nf0.format(v) : nf1.format(v)); }

  // ---- dates: day numbers (UTC days) from local YYYY-MM-DD strings
  var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  function dn(str) { return Math.round(Date.UTC(+str.slice(0, 4), +str.slice(5, 7) - 1, +str.slice(8, 10)) / 864e5); }
  function ds(n) { var d = new Date(n * 864e5); return d.toISOString().slice(0, 10); }
  function dow(n) { return (new Date(n * 864e5).getUTCDay() + 6) % 7; } // 0 = Mon
  function weekStart(n) { return n - dow(n); }
  function fDate(n, withYear) { var d = new Date(n * 864e5); return d.getUTCDate() + ' ' + MON[d.getUTCMonth()] + (withYear === false ? '' : ' ' + d.getUTCFullYear()); }
  function yearOf(n) { return new Date(n * 864e5).getUTCFullYear(); }  // phone filter summary drops the current year to stay on one line
  function fDateLong(n) { return DOW[dow(n)] + ' ' + fDate(n); }
  function fTime(str) {
    var hh = +str.slice(11, 13), mm = str.slice(14, 16);
    return (hh % 12 || 12) + ':' + mm + (hh < 12 ? ' am' : ' pm');
  }

  // ======================================================================== state
  var state = {
    view: 'overview', preset: '12w', customFrom: null, customTo: null,
    theme: null, focus: 'all', exercise: null, exFocus: null, balanceMetric: 'sets', secondary: true, filtersOpen: false, monthsOpen: false, prOpen: false, ladderAll: false, exOpen: false, loadMetric: 'sets'
  };
  try {
    var saved = window.localStorage && localStorage.getItem('hevy-theme');
    if (saved === 'light' || saved === 'dark') state.theme = saved;
  } catch (e) { /* storage blocked in sandbox */ }
  if (!state.theme) state.theme = (window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';

  var M = null; // the model

  // ======================================================================== data load
  function loadRows() {
    if (window.__HEVY_DEV_ROWS__) return Promise.resolve(window.__HEVY_DEV_ROWS__);
    if (!window.tableau || !tableau.extensions) return Promise.reject(new Error('Extensions API not loaded'));
    var ds;
    return tableau.extensions.initializeAsync().then(function () {
      var wb = tableau.extensions.workbook;
      if (wb && typeof wb.getAllDataSourcesAsync === 'function') return wb.getAllDataSourcesAsync();
      return tableau.extensions.worksheetContent.worksheet.getDataSourcesAsync();
    }).then(function (list) {
      list = list || [];
      ds = list.filter(function (d) { return d && d.name === DATASOURCE_NAME; })[0] || list[0];
      if (!ds) throw new Error('no data source found in the workbook');
      return ds.readMetadataAsync().then(extractData);
    }).then(function (fields) {
      // map our column names to whatever captions Tableau exposes
      var byNorm = {};
      fields.forEach(function (f) { byNorm[norm(f.fieldCaption || f.fieldName)] = f.fieldCaption || f.fieldName; });
      var captions = {};
      var missing = [];
      COLS.forEach(function (c) { if (byNorm[norm(c)]) captions[c] = byNorm[norm(c)]; else missing.push(c); });
      if (missing.length) throw new Error('fields missing from datasource: ' + missing.join(', '));
      // every field as a dimension -> one row per set (workout_id + exercise_order + set_order is unique)
      var query = { fields: COLS.map(function (c) { return { fieldCaption: captions[c] }; }) };
      return ds.queryAsync(query).then(function (res) {
        return extractData(res).map(function (r) {
          var o = {};
          COLS.forEach(function (c) { o[c] = r[captions[c]]; });
          return o;
        });
      });
    });
  }

  // ======================================================================== model
  function splitName(title) {
    var m = /^(.*?)\s*\(([^)]+)\)\s*$/.exec(title || '');
    return m ? { base: m[1], equip: m[2] } : { base: title, equip: '' };
  }

  function buildModel(raw) {
    var sets = raw.map(function (r) {
      var start = String(r.workout_start_local || '').replace('T', ' ');
      var date = String(r.workout_date || start).slice(0, 10);
      return {
        wid: String(r.workout_id), wtitle: r.workout_title || '', routine: r.routine_id || r.workout_title || '',
        focus: FOCI.indexOf(r.workout_focus) >= 0 ? r.workout_focus : 'Other', focusSrc: r.workout_focus_source || '',
        secondary: r.secondary_muscle_groups ? String(r.secondary_muscle_groups).split('|').filter(Boolean) : [],
        start: start, date: date, d: dn(date), dur: num(r.workout_duration_min),
        exOrder: num(r.exercise_order), exName: r.exercise_name || '', exId: String(r.exercise_template_id),
        muscle: r.primary_muscle_group || 'Unknown', exType: r.exercise_type || '',
        setOrder: num(r.set_order), type: r.set_type || 'normal', working: num(r.is_working_set) === 1,
        kg: num(r.weight_kg), reps: num(r.reps), secs: num(r.duration_s), vol: num(r.volume_kg), e1rm: num(r.e1rm_kg),
        prE: num(r.is_pr_e1rm) === 1, prW: num(r.is_pr_weight) === 1
      };
    }).sort(function (a, b) {
      return a.start < b.start ? -1 : a.start > b.start ? 1 : (a.exOrder - b.exOrder) || (a.setOrder - b.setOrder);
    });

    var workouts = [], wById = {};
    var exercises = {}, exList = [];
    sets.forEach(function (st) {
      var w = wById[st.wid];
      if (!w) {
        w = wById[st.wid] = { id: st.wid, title: st.wtitle, routine: st.routine, focus: st.focus, focusSrc: st.focusSrc, start: st.start, date: st.date, d: st.d,
          dur: st.dur, sets: [], workingSets: 0, volume: 0, prs: 0, prsW: 0, exSessions: [],
          hour: +st.start.slice(11, 13) + (+st.start.slice(14, 16)) / 60 };
        w.slot = slotOf(w.hour);
        workouts.push(w);
      }
      w.sets.push(st);
      var counted = st.working && st.reps > 0;
      if (counted) { w.workingSets++; w.volume += st.vol || 0; }

      var ex = exercises[st.exId];
      if (!ex) {
        var sp = splitName(st.exName);
        ex = exercises[st.exId] = { id: st.exId, name: st.exName, base: sp.base, equip: sp.equip, muscle: st.muscle, secondary: st.secondary, sessions: [], setCount: 0 };
        exList.push(ex);
      }
      if (counted) ex.setCount++;
      // A set with no added load (a bodyweight lift logged at 0 kg) has no meaningful est. 1RM or top weight,
      // so it stays out of the strength sessions. Bodyweight lifts keep their best set of reps for the PR table.
      if (st.working && !(st.kg > 0) && st.reps > 0 && st.exType === 'bodyweight_weighted') {
        if (!ex.bwBest || st.reps > ex.bwBest.reps) ex.bwBest = { reps: st.reps, d: st.d, wid: st.wid };
      }
      if (st.working && st.e1rm !== null && st.kg > 0) {
        var last = ex.sessions[ex.sessions.length - 1];
        if (!last || last.wid !== st.wid) {
          last = { wid: st.wid, d: st.d, start: st.start, e1rm: null, top: null, best: null, prE: false, prW: false, nSets: 0,
            reliable: false, hiE1rm: null, hiBest: null };
          ex.sessions.push(last);
        }
        last.nSets++;
        // session e1RM comes from sets of MAX_RELIABLE_REPS or fewer; a session with only
        // high-rep sets keeps its (less reliable) e1RM but is flagged and drawn hollow
        if (st.reps <= MAX_RELIABLE_REPS) {
          if (!last.reliable || st.e1rm > last.e1rm) { last.e1rm = st.e1rm; last.best = st; }
          last.reliable = true;
        } else if (last.hiE1rm === null || st.e1rm > last.hiE1rm) {
          last.hiE1rm = st.e1rm; last.hiBest = st;
          if (!last.reliable) { last.e1rm = st.e1rm; last.best = st; }
        }
        if (last.top === null || st.kg > last.top) last.top = st.kg;
        if (st.prE) last.prE = true;
        if (st.prW) last.prW = true;
      }
    });
    // session derived: rolling avg, change vs previous, PR counts per workout
    // Rolling average and change use reliable sessions only (an exercise only ever done above
    // 12 reps falls back to all its sessions, flagged highRepOnly).
    exList.forEach(function (ex) {
      ex.highRepOnly = ex.sessions.length > 0 && !ex.sessions.some(function (se) { return se.reliable; });
      if (ex.highRepOnly) ex.sessions.forEach(function (se) { se.reliable = true; });
      var rel = [];
      ex.sessions.forEach(function (se) {
        if (se.reliable) {
          var prevRel = rel[rel.length - 1];
          rel.push(se);
          var win = rel.slice(-ROLL);
          se.roll = win.reduce(function (a, q) { return a + q.e1rm; }, 0) / win.length;
          se.change = prevRel ? se.e1rm - prevRel.e1rm : null;
        } else {
          se.roll = rel.length ? rel[rel.length - 1].roll : se.e1rm;  // carried, not drawn
          se.change = null;
        }
        if (se.prE) wById[se.wid].prs++;
        if (se.prW) wById[se.wid].prsW++;
        wById[se.wid].exSessions.push({ ex: ex, se: se });
      });
      ex.maxTop = ex.sessions.reduce(function (m, se) { return Math.max(m, se.top); }, 0);
    });
    // effort: change vs previous workout with the same focus ("Other" workouts are not compared)
    // and a rolling volume average over the last ROLL workouts of the same focus (all history, so a range
    // starts with a settled line)
    // A workout with no load (bodyweight only, volume 0) is left out of both: it would read as a collapse in effort.
    var lastByFocus = {}, histByFocus = {};
    workouts.forEach(function (w, i) {
      w.noLoad = !(w.volume > 0);
      var p = w.focus === 'Other' || w.noLoad ? null : lastByFocus[w.focus];
      w.volChange = p ? w.volume - p.volume : null;
      w.prevSame = p || null;
      if (w.focus !== 'Other' && !w.noLoad) lastByFocus[w.focus] = w;
      var hist = histByFocus[w.focus] || (histByFocus[w.focus] = []);
      if (!w.noLoad) hist.push(w.volume);
      var vw = hist.slice(-ROLL);
      w.volRoll = vw.length ? vw.reduce(function (a, v) { return a + v; }, 0) / vw.length : null;
      var lo = Math.max(0, i - ROLL + 1), sum = 0, n = 0;
      for (var j = lo; j <= i; j++) if (workouts[j].dur !== null) { sum += workouts[j].dur; n++; }
      w.durRoll = n ? sum / n : null;
    });

    var asOf = META.data_as_of_local || (workouts.length ? workouts[workouts.length - 1].start : ds(Math.floor(Date.now() / 864e5)));
    var mostLogged = exList.filter(function (e) { return e.sessions.length; })
      .sort(function (a, b) { return b.sessions.length - a.sessions.length || b.setCount - a.setCount; })[0];
    return {
      sets: sets, workouts: workouts, wById: wById, exercises: exercises, exList: exList,
      today: dn(asOf.slice(0, 10)), asOf: asOf, dataStart: dn(DATA_START), mostLogged: mostLogged ? mostLogged.id : null
    };
  }

  // ======================================================================== ranges
  // Every range is whole Mon–Sun weeks. The week in progress stays out until its Sunday has passed,
  // and the first data week (data starts on a Friday) is left out too, so a range and its comparison
  // period always hold the same number of complete weeks.
  var PRESETS = [
    { id: '4w', label: '4 wks', weeks: 4 },
    { id: '12w', label: '12 wks', weeks: 12 },
    { id: '26w', label: '26 wks', weeks: 26 },
    { id: 'all', label: 'All', weeks: null },
    { id: 'custom', label: 'Custom', weeks: null }
  ];
  function lastFullSunday() { return weekStart(M.today) - 1; }
  function firstFullMonday() { return weekStart(M.dataStart) === M.dataStart ? M.dataStart : weekStart(M.dataStart) + 7; }
  function fRange(a, b) {
    var ya = new Date(a * 864e5).getUTCFullYear(), yb = new Date(b * 864e5).getUTCFullYear();
    return fDate(a, ya !== yb) + ' – ' + fDate(b);
  }
  function fWeeks(n) { return n + ' week' + (n === 1 ? '' : 's'); }
  function getRange() {
    var p = PRESETS.filter(function (x) { return x.id === state.preset; })[0] || PRESETS[1];
    var lastEnd = lastFullSunday(), first = firstFullMonday(), start, end = lastEnd;
    if (p.id === 'all') start = first;
    else if (p.id === 'custom') {
      var a = state.customFrom !== null ? state.customFrom : lastEnd - 83, b = state.customTo !== null ? state.customTo : lastEnd;
      if (a > b) { var t = a; a = b; b = t; }
      start = Math.max(first, weekStart(a));       // snap out to whole weeks
      end = Math.min(lastEnd, weekStart(b) + 6);   // never into the week in progress
      if (end < start) start = end - 6;
    } else start = Math.max(first, lastEnd - p.weeks * 7 + 1);
    var len = end - start + 1, weeks = Math.round(len / 7);
    var phrase = p.id === 'all' ? 'Since ' + fDate(start) : p.id === 'custom' ? 'From ' + fDate(start) + ' to ' + fDate(end) : 'In the last ' + fWeeks(weeks);
    return {
      start: start, end: end, len: len, weeks: weeks, prevStart: start - len, prevEnd: start - 1,
      hasPrev: start - len >= first,
      phrase: phrase + (state.focus !== 'all' ? ' (' + state.focus + ' workouts only)' : ''),
      label: fRange(start, end), prevLabel: fRange(start - len, start - 1),
      vs: 'vs prior ' + weeks + ' wk' + (weeks === 1 ? '' : 's')
    };
  }
  function inR(d, a, b) { return d >= a && d <= b; }
  function workoutsIn(a, b) { return M.workouts.filter(function (w) { return inR(w.d, a, b) && fw(w); }); }
  // focus filter (header): "all" or one of FOCI
  function fw(w) { return state.focus === 'all' || (!!w && w.focus === state.focus); }

  function periodStats(a, b) {
    var ws = workoutsIn(a, b), sets = 0, vol = 0, dur = 0, nd = 0, prs = 0;
    ws.forEach(function (w) { sets += w.workingSets; vol += w.volume; prs += w.prs; if (w.dur !== null) { dur += w.dur; nd++; } });
    return { workouts: ws.length, sets: sets, volume: vol, avgDur: nd ? dur / nd : null, prs: prs, list: ws };
  }
  // Per muscle group: primary sets/volume, plus secondary sets/volume (credited at SEC_CREDIT when shown).
  function muscleStats(a, b) {
    var g = {};
    var get = function (n) { return g[n] || (g[n] = { name: n, sets: 0, volume: 0, secSets: 0, secVolume: 0 }); };
    M.sets.forEach(function (st) {
      if (!inR(st.d, a, b) || !st.working || !(st.reps > 0) || !fw(M.wById[st.wid])) return;
      var o = get(st.muscle);
      o.sets++; o.volume += st.vol || 0;
      st.secondary.forEach(function (m) { var q = get(m); q.secSets++; q.secVolume += st.vol || 0; });
    });
    return g;
  }
  // value shown for a group: primary + half-credit secondary when the toggle is on
  function mval(g, metric, part) {
    if (!g) return 0;
    var p = metric === 'sets' ? g.sets : g.volume, s = (metric === 'sets' ? g.secSets : g.secVolume) * SEC_CREDIT;
    if (part === 'primary') return p;
    if (part === 'secondary') return state.secondary ? s : 0;
    return p + (state.secondary ? s : 0);
  }
  function fSets(v) { return Math.abs(v - Math.round(v)) < 0.01 ? f0(v) : f1(v); }
  function focusStats(a, b) {
    var out = {};
    FOCI.forEach(function (f) { out[f] = { name: f, n: 0, sets: 0 }; });
    M.workouts.forEach(function (w) { if (inR(w.d, a, b)) { out[w.focus].n++; out[w.focus].sets += w.workingSets; } });
    return out;
  }
  function lastOfFocus(f) {
    for (var i = M.workouts.length - 1; i >= 0; i--) if (M.workouts[i].focus === f) return M.workouts[i];
    return null;
  }
  function daysAgo(d) { var n = M.today - d; return n === 0 ? 'today' : n === 1 ? 'yesterday' : n + ' days ago'; }
  function weeksIn(a, b, allFoci) {
    var out = [], byWeek = {};
    M.workouts.forEach(function (w) { if (!allFoci && !fw(w)) return; var k = weekStart(w.d); (byWeek[k] = byWeek[k] || []).push(w); });
    for (var k = weekStart(a); k <= b; k += 7) {
      var list = byWeek[k] || [];
      out.push({ start: k, n: list.length, list: list, partial: k + 6 >= M.today });  // in progress until its Sunday has passed
    }
    return out;
  }
  function weekStatus(n) { return n >= STRETCH ? 'stretch' : n >= TARGET ? 'on' : 'missed'; }
  function streaks() {
    var weeks = weeksIn(M.dataStart, M.today, true), longest = 0, run = 0, best = null;
    weeks.forEach(function (w) {
      if (w.partial) return;
      if (w.n >= TARGET) { run++; if (run > longest) { longest = run; best = w.start; } } else run = 0;
    });
    var cur = run;
    var last = weeks[weeks.length - 1];
    if (last && last.partial && last.n >= TARGET) cur++;  // partial week only adds, never breaks
    if (cur > longest) longest = cur;
    return { current: cur, longest: longest, longestEnd: best };
  }

  // Weeks on target in the range (all workouts, like the weekly bars), and where the misses fall: when every
  // miss (2 or more) is in the later half of the range, an average per week would hide the slide, so say so.
  function targetStats(r) {
    var weeks = weeksIn(r.start, r.end, true).filter(function (k) { return !k.partial; });
    var total = weeks.length, on = weeks.filter(function (k) { return k.n >= TARGET; }).length;
    var perWeek = total ? weeks.reduce(function (a, k) { return a + k.n; }, 0) / total : 0;
    var half = Math.floor(total / 2), missIdx = [];
    weeks.forEach(function (k, i) { if (k.n < TARGET) missIdx.push(i); });
    var late = missIdx.length >= 2 && half >= 2 && missIdx.every(function (i) { return i >= total - half; });
    return { on: on, total: total, misses: missIdx.length, perWeek: perWeek, lateHalf: late ? half : 0 };
  }

  // exercise numbers for a range
  function exInRange(ex, r) {
    var se = ex.sessions.filter(function (x) { return inR(x.d, r.start, r.end) && fw(M.wById[x.wid]); });
    if (!se.length) return null;
    var rel = se.filter(function (x) { return x.reliable; }); if (!rel.length) rel = se;
    var first = rel[0], lastS = rel[rel.length - 1];
    var prs = se.filter(function (x) { return x.prE; });
    var allPrs = ex.sessions.filter(function (x) { return x.prE; });
    var b = bestBy(ex, r.end);
    return { ex: ex, se: se, current: lastS.e1rm, change: rel.length > 1 ? lastS.e1rm - first.e1rm : null,
      pct: rel.length > 1 && first.e1rm > 0 ? (lastS.e1rm - first.e1rm) / first.e1rm * 100 : null,
      prs: prs.length, lastPr: allPrs.length ? allPrs[allPrs.length - 1] : null,
      best: b, pctBest: b ? lastS.e1rm / b.e1rm * 100 : null };
  }
  // Best est. 1RM up to a date, from every workout (any focus), so a gain can be read as new strength or
  // regained strength. Same rule as PRs: sessions with a set of 12 reps or fewer, unless there are none.
  function bestBy(ex, end) {
    var upto = ex.sessions.filter(function (x) { return x.d <= end; });
    var rel = upto.filter(function (x) { return x.reliable; }); if (!rel.length) rel = upto;
    return rel.reduce(function (m, x) { return !m || x.e1rm > m.e1rm ? x : m; }, null);
  }
  // "▲20% (+28 kg)": est. 1RM change, first → latest reliable session in the range
  function fPctKg(it) { var up = it.change > 0; return (up ? '▲' : '▼') + f0(Math.abs(it.pct)) + '% (' + (up ? '+' : '−') + fKg(Math.abs(it.change)) + ' kg)'; }
  function fPctBest(p) { return p >= 99.95 ? 'at best' : f0(Math.min(p, 99.4)) + '% of best'; }

  // ======================================================================== tooltip
  var tip = h('div', { cls: 'tip', hidden: true, role: 'status' });
  function showTip(ev, dateLine, val, ctx) {
    tip.textContent = '';
    append(tip, [h('div', { cls: 't-date', text: dateLine }), h('div', { cls: 't-val', text: val }), ctx ? h('div', { cls: 't-ctx', text: ctx }) : null]);
    tip.hidden = false;
    var x = (ev.clientX !== undefined ? ev.clientX : 0), y = (ev.clientY !== undefined ? ev.clientY : 0);
    if (ev.type === 'focus' && ev.target.getBoundingClientRect) { var bb = ev.target.getBoundingClientRect(); x = bb.right; y = bb.top; }
    var w = tip.offsetWidth, hh = tip.offsetHeight;
    var left = Math.min(window.innerWidth - w - 8, x + 12), top = y - hh - 10;
    if (top < 4) top = y + 16;
    tip.style.left = Math.max(4, left) + 'px';
    tip.style.top = top + 'px';
  }
  function hideTip() { tip.hidden = true; }
  // attach hover/focus/click to an svg/html element
  function interact(elm, tipFn, onClick, label) {
    elm.setAttribute('tabindex', '0');
    if (label) elm.setAttribute('aria-label', label);
    var show = function (ev) { var t = tipFn(); showTip(ev, t[0], t[1], t.slice(2).filter(Boolean).join(' · ') || null); };
    elm.addEventListener('mousemove', show);
    elm.addEventListener('focus', show);
    elm.addEventListener('mouseleave', hideTip);
    elm.addEventListener('blur', hideTip);
    if (onClick) {
      elm.style.cursor = 'pointer';
      elm.addEventListener('click', function (ev) { hideTip(); onClick(ev); });
      elm.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); hideTip(); onClick(ev); } });
    }
  }

  // ======================================================================== svg helpers
  function lin(d0, d1, r0, r1) {
    var k = d1 === d0 ? 0 : (r1 - r0) / (d1 - d0);
    var f = function (v) { return d1 === d0 ? (r0 + r1) / 2 : r0 + (v - d0) * k; };
    return f;
  }
  // Top-set weight scale: the low end reaches down to at least 60% of the heaviest, so a single 2.5 kg step
  // down reads as a small dip rather than falling to the floor of a tight scale.
  function topExtent(vals) {
    var hi = Math.max.apply(null, vals);
    return niceExtent(vals.concat([hi * 0.6]), 0.2);
  }
  function niceExtent(vals, padFrac) {
    var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
    var pad = (hi - lo || Math.max(1, hi * 0.05)) * (padFrac || 0.12);
    return [lo - pad, hi + pad];
  }
  // Round-number axis ticks inside [lo, hi]: the 1-2-5 × 10^k step (0.1 kg and up) whose tick count is closest
  // to n, at least 2 if possible, larger step on a tie. Labels sit at their true values, so two can't round alike.
  function niceTicks(lo, hi, n) {
    var best = null;
    for (var e = -1; e <= 6; e++) [1, 2, 5].forEach(function (f) {
      var step = f * Math.pow(10, e), a = Math.ceil(lo / step - 1e-9), b = Math.floor(hi / step + 1e-9), cnt = b - a + 1;
      if (cnt < 1 || cnt > 12) return;
      var score = Math.abs(cnt - n) + (cnt < 2 ? 10 : 0);
      if (!best || score < best.score || (score === best.score && step > best.step)) best = { score: score, step: step, a: a, b: b };
    });
    var out = [];
    if (best) for (var k = best.a; k <= best.b; k++) out.push(Math.round(k * best.step * 10) / 10 + 0);  // + 0 turns -0 into 0 (it printed as "-0")
    return out;
  }
  function svgBox(w, hgt, label) {
    return s('svg', { width: w, height: hgt, viewBox: '0 0 ' + w + ' ' + hgt, role: 'img', 'aria-label': label });
  }
  function pathOf(pts, step) {
    var d = '';
    pts.forEach(function (p, i) {
      if (!i) d += 'M' + p[0].toFixed(1) + ',' + p[1].toFixed(1);
      else if (step) d += 'H' + p[0].toFixed(1) + 'V' + p[1].toFixed(1);
      else d += 'L' + p[0].toFixed(1) + ',' + p[1].toFixed(1);
    });
    return d;
  }
  function diamond(x, y, r) { return 'M' + x + ',' + (y - r) + 'L' + (x + r) + ',' + y + 'L' + x + ',' + (y + r) + 'L' + (x - r) + ',' + y + 'Z'; }
  // rounded top on bars (4px data-end), anchored to baseline
  function barPath(x, w, y0, y1) {
    var top = Math.min(y0, y1), bot = Math.max(y0, y1), r = Math.min(4, w / 2, bot - top);
    if (y1 <= y0) return 'M' + x + ',' + bot + 'V' + (top + r) + 'Q' + x + ',' + top + ' ' + (x + r) + ',' + top + 'H' + (x + w - r) + 'Q' + (x + w) + ',' + top + ' ' + (x + w) + ',' + (top + r) + 'V' + bot + 'Z';
    return 'M' + x + ',' + top + 'V' + (bot - r) + 'Q' + x + ',' + bot + ' ' + (x + r) + ',' + bot + 'H' + (x + w - r) + 'Q' + (x + w) + ',' + bot + ' ' + (x + w) + ',' + (bot - r) + 'V' + top + 'Z';
  }
  function monthTicks(a, b) {
    var out = [], d = new Date(a * 864e5);
    var m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
    if (b - a < 40) { for (var k = weekStart(a) + 7; k <= b; k += 7) out.push({ d: k, label: fDate(k, false) }); return out; }
    var step = b - a > 400 ? 3 : b - a > 200 ? 2 : 1;
    var i = 0;
    while (m.getTime() / 864e5 <= b) {
      if (i % step === 0) out.push({ d: Math.round(m.getTime() / 864e5), label: MON[m.getUTCMonth()] + (m.getUTCMonth() === 0 ? ' ' + m.getUTCFullYear() : '') });
      m = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 1)); i++;
    }
    return out;
  }
  function xAxis(g, x, a, b, y, w) {
    g.appendChild(s('line', { x1: 0, x2: w, y1: y, y2: y, stroke: 'var(--rule)' }));
    monthTicks(a, b).forEach(function (t) {
      var xx = x(t.d);
      if (xx < 0 || xx > w) return;
      g.appendChild(s('line', { x1: xx, x2: xx, y1: y, y2: y + 3, stroke: 'var(--rule)' }));
      g.appendChild(s('text', { x: xx, y: y + 14, 'text-anchor': 'middle', text: t.label }));
    });
  }
  function legend(items) {
    return h('div', { cls: 'legend' }, items.map(function (it) {
      if (typeof it === 'string') return h('span', { text: it });
      var mark;
      if (it.shape === 'line') mark = h('span', { cls: 'sq', style: 'height:2px;width:14px;vertical-align:3px;background:' + it.color });
      else if (it.shape === 'dash') mark = h('span', { cls: 'sq', style: 'height:0;width:14px;vertical-align:3px;border-top:2px dashed ' + it.color });
      else if (it.shape === 'ring') mark = h('span', { cls: 'dot', style: 'background:transparent;box-shadow:inset 0 0 0 2px ' + it.color });
      else if (it.shape === 'diamond') mark = h('span', { style: 'color:' + it.color, text: '◆ ' });
      else if (it.shape === 'star') mark = h('span', { style: 'color:' + it.color, text: '★ ' });
      else if (it.shape === 'sq') mark = h('span', { cls: 'sq', style: 'background:' + it.color + (it.outline ? ';border:1px solid var(--text-muted);background:transparent' : '') });
      else mark = h('span', { cls: 'dot', style: 'background:' + it.color });
      return h('span', null, [mark, it.label]);
    }));
  }
  // q (Q1–Q4) stays in the calls as a note of which spec question a chart answers; it isn't shown
  function chartTitle(q, pre, bold, post) {
    return h('h3', { cls: 'ctitle' }, [pre, h('b', { text: bold }), post || '']);
  }
  function widthOf(elm, fallback) { return Math.max(240, Math.floor((elm && elm.clientWidth) || fallback || 600)); }

  // ======================================================================== body map
  // Neutral front/back figure in a 100 x 192 box. Shapes are drawn for the figure's left half
  // (x <= 50) and mirrored. Each muscle shape is keyed to a Hevy muscle group name.
  var BODY_BASE = [ // fill only, no stroke, so the mirror seam never shows
    'M50,26C44,26 38,28 31,31C27,33 26,37 27,41L31,58C33,66 35,74 35,84C34,90 34,95 36,100L50,103Z',
    'M27,35C23,37 21,45 21,53C21,61 22,67 23,71L30,71C31,63 32,55 32,45Z',
    'M22,69C19,77 17,87 17,95L22,96C25,87 28,79 30,70Z',
    'M15,96C13,100 14,106 17,109C20,109 22,104 22,97Z',
    'M36,95C33,108 34,124 37,140L49.9,140L50,100Z',
    'M37,138C35,150 36,166 39,181L47,181C48,166 48,150 48,138Z',
    'M38,180L47,180L48,187C44,188 39,188 35,187Z'
  ];
  var BODY = {
    front: [
      ['Neck', 'M46,20L50,20L50,27L45,26Z'],
      ['Traps', 'M45,25C41,27 37,29 33,31L40,32.5L46,30Z'],
      ['Shoulders', 'M31,31.5C26,32 22.5,36 22.5,43C25,46.5 28.5,46 31,44C33,40 34,35.5 35,33Z'],
      ['Chest', 'M49.5,34C44,32.5 38.5,33 35,35C32.5,39 32.5,45 35.5,49C40,52 46,52 49.5,50Z'],
      ['Biceps', 'M24.5,47C22.5,52 22.5,60 24.5,66C27.5,67.5 30,65 31,60C32,54 31.5,48 29.5,45.5Z'],
      ['Forearms', 'M23,71C20,78 18,86 18,94L21.5,95C24.5,87 27.5,79 29.5,71Z'],
      ['Abdominals', 'M49.5,53.5L43,54C42,62 42,74 43,84C44,90 46,95 49.5,97Z'],
      ['Abductors', 'M36.5,90C34.5,95 34.5,101 36,107L38.5,103L39,94Z'],
      ['Quadriceps', 'M37.5,101C35.5,111 35.5,124 38,136L45.5,136C46.5,126 46.5,114 44.5,105L40,98Z'],
      ['Adductors', 'M45,104C46.5,111 47.5,119 47.5,127L49.5,123L49.5,103Z'],
      ['Calves', 'M38,146C36.5,155 37.5,165 40,173L42.5,172C42.5,163 41.5,154 40.5,146Z']
    ],
    back: [
      ['Traps', 'M50,22L45,24C41,27 36,29.5 33,31.5L41,35.5L46.5,47L50,55Z'],
      ['Shoulders', 'M31,31.5C26,32 22.5,36 22.5,43C25,46.5 28.5,46 31,44C33,40 34,35.5 35,33Z'],
      ['Upper Back', 'M40.5,36.5L34.5,35.5C33.5,40.5 34,46 37,50.5L45.5,49.5Z'],
      ['Triceps', 'M24.5,46C22.5,52 22.5,59 24.5,66L30,64C31,58 31,51 29.5,45Z'],
      ['Forearms', 'M23,71C20,78 18,86 18,94L21.5,95C24.5,87 27.5,79 29.5,71Z'],
      ['Lats', 'M36.5,52C34.5,57 34,63 35.5,70C38,75 41.5,79 45,81L45.5,62L45.5,51.5Z'],
      ['Lower Back', 'M49.5,58L47,60L46.5,84C47,88 48,90 49.5,91Z'],
      ['Abductors', 'M36.5,88C34.5,92 34,97 35,102L37.5,99L38.5,90Z'],
      ['Glutes', 'M49.5,92C44,90 39.5,92 37.5,97C36.5,103 39,109 44,111C47,111.5 49,110 49.5,108Z'],
      ['Hamstrings', 'M37.5,113C36.5,122 37,132 39,140L47.5,140C48.5,130 48.5,120 47.5,114Z'],
      ['Calves', 'M38,146C36,154 37,164 40,172L47,172C48,164 48,154 46,146Z']
    ]
  };
  var BODY_MUSCLES = ['Chest', 'Shoulders', 'Biceps', 'Triceps', 'Forearms', 'Abdominals', 'Traps', 'Neck', 'Upper Back', 'Lats', 'Lower Back',
    'Glutes', 'Abductors', 'Adductors', 'Quadriceps', 'Hamstrings', 'Calves'];
  // fixed heat scales so maps can be compared side by side
  var WEEK_BINS = [5, 10];    // working sets per week: under 5, 5 to under 10, 10+
  var WORKOUT_BINS = [3, 6];  // working sets in one workout: under 3, 3 to under 6, 6+
  function heatColor(v, bins) { return !(v > 0) ? null : v < bins[0] ? 'var(--ramp-1)' : v < bins[1] ? 'var(--ramp-2)' : 'var(--ramp-3)'; }

  // one side of the figure. fillOf(muscle) -> colour or null; tipFn(muscle) -> tooltip lines or null
  function bodySide(side, fillOf, tipFn, label) {
    var g = s('g');
    var half = function (draw) {
      var a = s('g'), b = s('g', { transform: 'translate(100,0) scale(-1,1)' });
      draw(a); draw(b); g.appendChild(a); g.appendChild(b);
    };
    g.appendChild(s('ellipse', { cx: 50, cy: 11, rx: 7.5, ry: 9.5, fill: 'var(--body)' }));
    half(function (p) { BODY_BASE.forEach(function (d) { p.appendChild(s('path', { d: d, fill: 'var(--body)' })); }); });
    var shapes = [];
    half(function (p) {
      BODY[side].forEach(function (m) {
        var f = fillOf(m[0]);
        var el = s('path', { d: m[1], fill: f || 'var(--body)', stroke: f ? 'var(--bg)' : 'var(--body-line)', 'stroke-width': f ? 0.6 : 0.5, 'stroke-linejoin': 'round' });
        p.appendChild(el);
        shapes.push([m[0], el]);
      });
    });
    if (tipFn) shapes.forEach(function (x) { var t = tipFn(x[0]); if (t) interact(x[1], function () { return t; }, null, x[0]); });
    if (label) g.appendChild(s('text', { x: 50, y: 199, 'text-anchor': 'middle', text: label, style: 'font-size:8px;letter-spacing:0.06em' }));
    return g;
  }
  // front + back pair. vals: { muscle: value }; returns an <svg>
  function bodyPair(vals, bins, w, ariaLabel, tipFn, opts) {
    opts = opts || {};
    var labels = opts.labels !== false, H = labels ? 202 : 192, scale = w / 210;
    var svg = svgBox(w, Math.round(H * scale), ariaLabel);
    svg.setAttribute('viewBox', '0 0 210 ' + H);
    var fillOf = function (m) { return heatColor(vals[m], bins); };
    var f = bodySide('front', fillOf, tipFn, labels ? 'FRONT' : null), b = bodySide('back', fillOf, tipFn, labels ? 'BACK' : null);
    b.setAttribute('transform', 'translate(110,0)');
    svg.appendChild(f); svg.appendChild(b);
    return svg;
  }
  function heatLegend(title, bins, unit) {
    return legend([title, { shape: 'sq', color: 'var(--ramp-1)', label: 'Under ' + bins[0] }, { shape: 'sq', color: 'var(--ramp-2)', label: bins[0] + ' to under ' + bins[1] },
      { shape: 'sq', color: 'var(--ramp-3)', label: bins[1] + '+' + (unit ? ' ' + unit : '') }, { shape: 'sq', outline: true, label: 'None' }]);
  }
  // sets per muscle (primary + credited secondary when on) between two days, per week
  function muscleRates(a, b) {
    var g = muscleStats(a, b), days = Math.max(1, Math.min(b, M.today) - Math.max(a, M.dataStart) + 1), out = {}, total = {};
    Object.keys(g).forEach(function (k) { total[k] = mval(g[k], 'sets'); out[k] = total[k] / (days / 7); });
    return { perWeek: out, total: total, stats: g, days: days };
  }
  function offFigure(total) {
    var extra = Object.keys(total).filter(function (k) { return BODY_MUSCLES.indexOf(k) < 0 && total[k] > 0; })
      .sort(function (a, b) { return total[b] - total[a]; });
    return extra.length ? 'Not on the figure: ' + extra.map(function (k) { return k + ' ' + fSets(total[k]) + ' sets'; }).join(', ') + '.' : null;
  }

  // ======================================================================== exercise pictograms
  // Our own flat pictograms in a 48 x 48 box: a stick figure in a pose for the movement, plus its
  // equipment. The body part the primary muscle sits on is drawn in --good; equipment in --context.
  // A figure: head [x, y], torso [S, P], arms [[S, E, H], ...], legs [[P, K, F], ...], extra segments.
  var PART_OF = { Chest: 'torso', 'Upper Back': 'torso', Lats: 'torso', 'Lower Back': 'torso', Abdominals: 'torso', Traps: 'torso', Neck: 'torso',
    'Full Body': 'all', Shoulders: 'upper', Biceps: 'upper', Triceps: 'upper', Forearms: 'fore',
    Quadriceps: 'thigh', Hamstrings: 'thigh', Glutes: 'thigh', Abductors: 'thigh', Adductors: 'thigh', Calves: 'shin', Cardio: 'legs' };
  function P(x, y) { return [x, y]; }
  // equipment helpers (return primitive lists)
  function eqFor(equip, x, y) { // what is held at a hand
    if (/barbell/i.test(equip)) return [['plate', x, y]];
    if (/dumbbell/i.test(equip)) return [['db', x, y]];
    if (/plate/i.test(equip)) return [['plate', x, y]];
    return [['grip', x, y]];
  }
  function cableTo(x, y, x2, y2) { return [['ln', [x, y, x2, y2], 1], ['pulley', x2, y2]]; }
  var POSES = {
    stand: function () { return { head: P(24, 6), torso: [P(24, 12), P(24, 26)], arms: [[P(24, 12), P(24, 19), P(24, 26)]], legs: [[P(24, 26), P(24, 35), P(24, 44)]] }; },
    benchFlat: function (eq) {
      return { head: P(7, 24), torso: [P(12, 26), P(26, 26)], arms: [[P(12, 26), P(14, 19), P(13, 11)]], legs: [[P(26, 26), P(35, 24), P(37, 40)]],
        eq: [['pad', 6, 28, 30, 3], ['ln', [10, 31, 10, 40], 1.5], ['ln', [32, 31, 32, 40], 1.5]].concat(eqFor(eq, 13, 9)) };
    },
    benchIncline: function (eq) {
      return { head: P(10, 14), torso: [P(14, 19), P(26, 30)], arms: [[P(14, 19), P(20, 15), P(18, 7)]], legs: [[P(26, 30), P(35, 28), P(37, 42)]],
        eq: [['ln', [9, 19, 25, 33], 3.2, 'pad'], ['pad', 24, 32, 10, 3], ['ln', [29, 35, 29, 42], 1.5]].concat(eqFor(eq, 18, 5)) };
    },
    benchDecline: function (eq) {
      return { head: P(8, 34), torso: [P(12, 31), P(26, 23)], arms: [[P(12, 31), P(17, 25), P(16, 17)]], legs: [[P(26, 23), P(34, 27), P(36, 34)]],
        eq: [['ln', [8, 35, 28, 24], 3.2, 'pad'], ['ln', [18, 30, 18, 42], 1.5], ['pad', 34, 34, 5, 3]].concat(eqFor(eq, 16, 15)) };
    },
    skull: function (eq) {
      return { head: P(7, 24), torso: [P(12, 26), P(26, 26)], arms: [[P(12, 26), P(13, 15), P(6, 17)]], legs: [[P(26, 26), P(35, 24), P(37, 40)]],
        eq: [['pad', 6, 28, 30, 3], ['ln', [10, 31, 10, 40], 1.5], ['ln', [32, 31, 32, 40], 1.5]].concat(eqFor(eq, 5, 15)) };
    },
    inclineRow: function (eq) {
      return { head: P(14, 15), torso: [P(18, 20), P(31, 30)], arms: [[P(18, 20), P(18, 28), P(18, 35)]], legs: [[P(31, 30), P(35, 37), P(38, 44)]],
        eq: [['ln', [14, 24, 32, 35], 3.2, 'pad'], ['ln', [24, 28, 24, 44], 1.5]].concat(eqFor(eq, 18, 37)) };
    },
    pressOverhead: function (eq) { // front view, seated
      var e = eqFor(eq, 15, 2).concat(eqFor(eq, 33, 2));
      return { head: P(24, 7), torso: [P(24, 13), P(24, 27)], arms: [[P(19, 14), P(14, 13), P(15, 4)], [P(29, 14), P(34, 13), P(33, 4)]],
        legs: [[P(21, 27), P(19, 35), P(19, 44)], [P(27, 27), P(29, 35), P(29, 44)]], extra: [[P(19, 14), P(29, 14), 'torso']],
        eq: [['pad', 15, 28, 18, 3]].concat(e) };
    },
    lateral: function (eq, seated) { // front view, arms out to the side
      var legs = seated ? [[P(21, 27), P(19, 35), P(19, 44)], [P(27, 27), P(29, 35), P(29, 44)]] : [[P(22, 27), P(21, 35), P(21, 44)], [P(26, 27), P(27, 35), P(27, 44)]];
      return { head: P(24, 7), torso: [P(24, 13), P(24, 27)], arms: [[P(19, 14), P(12, 14), P(5, 15)], [P(29, 14), P(36, 14), P(43, 15)]], legs: legs,
        extra: [[P(19, 14), P(29, 14), 'torso']], eq: (seated ? [['pad', 15, 28, 18, 3]] : []).concat(/machine/i.test(eq) ? [['pad', 9, 11, 6, 3], ['pad', 33, 11, 6, 3]] : eqFor(eq, 5, 15).concat(eqFor(eq, 43, 15))) };
    },
    frontRaise: function (eq) {
      return { head: P(23, 6), torso: [P(23, 12), P(23, 26)], arms: [[P(23, 12), P(30, 12), P(37, 12)]], legs: [[P(23, 26), P(23, 35), P(23, 44)]], eq: eqFor(eq, 39, 12) };
    },
    fly: function (eq, reverse) { // front view, seated, arms wide
      var arms = reverse ? [[P(19, 14), P(12, 14), P(5, 14)], [P(29, 14), P(36, 14), P(43, 14)]] : [[P(19, 14), P(11, 14), P(11, 6)], [P(29, 14), P(37, 14), P(37, 6)]];
      return { head: P(24, 7), torso: [P(24, 13), P(24, 27)], arms: arms, legs: [[P(21, 27), P(19, 35), P(19, 44)], [P(27, 27), P(29, 35), P(29, 44)]],
        extra: [[P(19, 14), P(29, 14), 'torso']], eq: [['pad', 15, 28, 18, 3]].concat(reverse ? [['pad', 3, 11, 4, 6], ['pad', 41, 11, 4, 6]] : [['pad', 9, 4, 4, 12], ['pad', 35, 4, 4, 12]]) };
    },
    curl: function (eq, cable) {
      var hand = P(31, 14);
      return { head: P(23, 6), torso: [P(23, 12), P(23, 26)], arms: [[P(23, 12), P(24, 20), hand]], legs: [[P(23, 26), P(23, 35), P(23, 44)]],
        eq: (cable ? cableTo(31, 14, 33, 43) : []).concat(eqFor(cable ? 'grip' : eq, hand[0], hand[1])) };
    },
    wristCurl: function (eq) { // seated, forearm on thigh
      return { head: P(16, 9), torso: [P(16, 15), P(16, 29)], arms: [[P(16, 15), P(21, 22), P(31, 25)]], legs: [[P(16, 29), P(28, 29), P(28, 42)]],
        eq: [['pad', 10, 30, 12, 3]].concat(eqFor(eq, 33, 26)) };
    },
    preacher: function (eq) {
      return { head: P(17, 7), torso: [P(18, 13), P(17, 28)], arms: [[P(18, 13), P(28, 22), P(31, 13)]], legs: [[P(17, 28), P(27, 29), P(27, 42)]],
        eq: [['ln', [22, 17, 32, 27], 3, 'pad'], ['ln', [30, 27, 30, 42], 1.5], ['pad', 12, 29, 10, 3]].concat(eqFor(eq, 31, 11)) };
    },
    pushdown: function (eq, seated) {
      if (seated) return { head: P(17, 7), torso: [P(18, 13), P(17, 28)], arms: [[P(18, 13), P(19, 21), P(28, 25)]], legs: [[P(17, 28), P(27, 29), P(27, 42)]],
        eq: [['pad', 12, 29, 10, 3], ['ln', [12, 8, 12, 29], 2, 'pad'], ['pad', 27, 22, 4, 5]] };
      return { head: P(22, 6), torso: [P(22, 12), P(23, 26)], arms: [[P(22, 12), P(23, 20), P(30, 25)]], legs: [[P(23, 26), P(23, 35), P(23, 44)]],
        eq: cableTo(30, 25, 33, 2).concat([['grip', 30, 25]]) };
    },
    dip: function () {
      return { head: P(26, 8), torso: [P(25, 14), P(22, 28)], arms: [[P(25, 14), P(19, 19), P(25, 24)]], legs: [[P(22, 28), P(21, 36), P(27, 40)]],
        eq: [['ln', [16, 24, 36, 24], 2], ['ln', [33, 24, 33, 44], 1.5]] };
    },
    hangingRaise: function (eq, straight) { // on parallel bars, forearms on the bars
      return { head: P(21, 6), torso: [P(21, 12), P(21, 26)], arms: [[P(21, 12), P(21, 19), P(29, 19)]], legs: [straight ? [P(21, 26), P(30, 26), P(39, 25)] : [P(21, 26), P(30, 25), P(30, 34)]],
        extra: [], eq: [['ln', [16, 21, 34, 21], 2], ['ln', [32, 21, 32, 44], 1.5]] };
    },
    pulldown: function (eq, single) { // front view, seated, pulling a bar down
      var arms = [[P(19, 14), P(13, 9), P(12, 3)], single ? [P(29, 14), P(30, 20), P(30, 26)] : [P(29, 14), P(35, 9), P(36, 3)]];
      return { head: P(24, 7), torso: [P(24, 13), P(24, 27)], arms: arms, legs: [[P(21, 27), P(19, 35), P(19, 44)], [P(27, 27), P(29, 35), P(29, 44)]],
        extra: [[P(19, 14), P(29, 14), 'torso']],
        eq: [['pad', 15, 28, 18, 3]].concat(single ? cableTo(12, 3, 18, 1).concat([['grip', 12, 3]]) : [['ln', [5, 3, 43, 3], 2], ['ln', [24, 3, 24, 0], 1]]) };
    },
    hang: function () { // front view, hanging from a bar
      return { head: P(24, 10), torso: [P(24, 16), P(24, 30)], arms: [[P(20, 16), P(16, 10), P(14, 3)], [P(28, 16), P(32, 10), P(34, 3)]],
        legs: [[P(22, 30), P(22, 37), P(22, 44)], [P(26, 30), P(26, 37), P(26, 44)]], extra: [[P(20, 16), P(28, 16), 'torso']],
        eq: [['ln', [6, 3, 42, 3], 2]] };
    },
    row: function (eq, machine) { // seated, pulling towards the torso
      return { head: P(16, 12), torso: [P(16, 18), P(15, 32)], arms: [[P(16, 18), P(11, 25), P(22, 26)]], legs: [[P(15, 32), P(26, 30), P(35, 32)]],
        eq: (machine ? [['pad', 9, 33, 12, 3], ['pad', 24, 16, 3, 10]] : [['ln', [37, 26, 37, 38], 2], ['pad', 9, 33, 12, 3]]).concat(machine ? [['grip', 22, 26]] : cableTo(22, 26, 42, 26).concat([['grip', 22, 26]])) };
    },
    invertedRow: function () {
      return { head: P(32, 22), torso: [P(29, 26), P(17, 34)], arms: [[P(29, 26), P(29, 20), P(33, 15)]], legs: [[P(17, 34), P(10, 38), P(4, 42)]],
        eq: [['ln', [28, 15, 40, 15], 2], ['ln', [38, 15, 38, 44], 1.5]] };
    },
    squat: function (eq, press) {
      var arm = press ? [P(24, 16), P(29, 11), P(33, 5)] : [P(24, 16), P(28, 22), P(29, 17)];
      return { head: P(26, 10), torso: [P(24, 16), P(17, 30)], arms: [arm], legs: [[P(17, 30), P(28, 32), P(26, 44)]],
        eq: press ? [['ln', [33, 5, 6, 44], 1.6], ['grip', 33, 5]] : eqFor(eq, 30, 17) };
    },
    splitSquat: function (eq) {
      return { head: P(23, 6), torso: [P(23, 12), P(22, 27)], arms: [[P(23, 12), P(23, 19), P(23, 26)]], legs: [[P(22, 27), P(31, 31), P(31, 44)], [P(22, 27), P(16, 37), P(8, 33)]],
        eq: [['pad', 2, 34, 11, 3], ['ln', [7, 37, 7, 44], 1.5]].concat(/dumbbell/i.test(eq) ? eqFor(eq, 23, 28) : []) };
    },
    hinge: function (eq) {
      return { head: P(34, 16), torso: [P(30, 19), P(16, 27)], arms: [[P(30, 19), P(30, 26), P(30, 34)]], legs: [[P(16, 27), P(21, 36), P(17, 44)]], eq: eqFor(eq, 30, 36) };
    },
    backExt: function () {
      return { head: P(39, 12), torso: [P(35, 17), P(22, 28)], arms: [[P(35, 17), P(31, 21), P(35, 22)]], legs: [[P(22, 28), P(14, 34), P(7, 40)]],
        eq: [['ln', [16, 34, 26, 27], 4, 'pad'], ['ln', [22, 32, 22, 44], 1.5], ['ln', [6, 43, 9, 39], 2.4, 'pad']] };
    },
    legPress: function () {
      return { head: P(6, 19), torso: [P(9, 24), P(16, 36)], arms: [[P(9, 24), P(12, 31), P(17, 34)]], legs: [[P(16, 36), P(22, 25), P(32, 23)]],
        eq: [['ln', [4, 21, 14, 40], 3, 'pad'], ['ln', [14, 40, 24, 40], 3, 'pad'], ['ln', [31, 14, 36, 30], 2.5]] };
    },
    legExt: function () {
      return { head: P(16, 8), torso: [P(16, 14), P(16, 28)], arms: [[P(16, 14), P(17, 22), P(21, 28)]], legs: [[P(16, 28), P(27, 29), P(37, 25)]],
        eq: [['pad', 11, 30, 18, 3], ['ln', [11, 10, 11, 30], 2.6, 'pad'], ['ln', [20, 33, 20, 44], 1.5], ['pad', 34, 25, 4, 6]] };
    },
    legCurlSeated: function () {
      return { head: P(16, 8), torso: [P(16, 14), P(16, 28)], arms: [[P(16, 14), P(17, 22), P(21, 28)]], legs: [[P(16, 28), P(28, 28), P(25, 40)]],
        eq: [['pad', 11, 30, 18, 3], ['ln', [11, 10, 11, 30], 2.6, 'pad'], ['pad', 22, 23, 9, 3], ['pad', 25, 39, 6, 4]] };
    },
    legCurlLying: function () {
      return { head: P(6, 26), torso: [P(11, 29), P(25, 29)], arms: [[P(11, 29), P(9, 34), P(5, 33)]], legs: [[P(25, 29), P(34, 29), P(31, 19)]],
        eq: [['pad', 6, 31, 32, 3], ['ln', [12, 34, 12, 44], 1.5], ['ln', [32, 34, 32, 44], 1.5], ['pad', 29, 14, 6, 4]] };
    },
    hipMachine: function (eq, inward) { // front view seated, knees out (abduction) or in (adduction)
      var kx = inward ? 2 : 8, px = inward ? 3 : -3; // pads inside the knees (adduction) or outside (abduction)
      return { head: P(24, 7), torso: [P(24, 13), P(24, 27)], arms: [[P(19, 14), P(17, 21), P(18, 27)], [P(29, 14), P(31, 21), P(30, 27)]],
        legs: [[P(21, 27), P(24 - 3 - kx, 34), P(24 - 3 - kx, 44)], [P(27, 27), P(27 + kx, 34), P(27 + kx, 44)]], extra: [[P(19, 14), P(29, 14), 'torso']],
        eq: [['pad', 15, 28, 18, 3], ['pad', 24 - 3 - kx + px - 1.5, 30, 3, 8], ['pad', 27 + kx - px - 1.5, 30, 3, 8], ['arrow', inward ? 'in' : 'out']] };
    },
    calfSeated: function () {
      return { head: P(14, 8), torso: [P(14, 14), P(14, 28)], arms: [[P(14, 14), P(19, 21), P(26, 25)]], legs: [[P(14, 28), P(28, 28), P(28, 39)]],
        extra: [[P(28, 39), P(35, 41), 'shin']], eq: [['pad', 8, 30, 14, 3], ['pad', 23, 24, 10, 3], ['pad', 30, 42, 8, 2]] };
    },
    plank: function () {
      return { head: P(38, 29), torso: [P(33, 32), P(19, 33)], arms: [[P(33, 32), P(33, 40), P(40, 40)]], legs: [[P(19, 33), P(12, 35), P(5, 38)]], eq: [['ln', [2, 41, 46, 41], 1]] };
    },
    landmine: function () {
      return { head: P(20, 6), torso: [P(20, 12), P(20, 26)], arms: [[P(20, 12), P(26, 15), P(31, 17)]], legs: [[P(20, 26), P(18, 35), P(16, 44)], [P(20, 26), P(23, 35), P(25, 44)]],
        eq: [['ln', [31, 17, 46, 44], 1.6], ['grip', 31, 17]] };
    },
    bike: function (eq, spin) {
      return { head: P(31, 8), torso: [P(28, 13), P(17, 22)], arms: [[P(28, 13), P(32, 17), P(36, 19)]], legs: [[P(17, 22), P(25, 28), P(22, 36)]],
        eq: (spin ? [['ring', 34, 36, 6]] : [['ring', 9, 37, 6.5], ['ring', 38, 37, 6.5]]).concat([['ln', [17, 24, 22, 36, 36, 20], 1.5], ['ln', [22, 36, spin ? 34 : 38, spin ? 36 : 37], 1.5]]) };
    },
    rower: function () {
      return { head: P(12, 18), torso: [P(13, 24), P(15, 37)], arms: [[P(13, 24), P(10, 31), P(22, 31)]], legs: [[P(15, 37), P(25, 29), P(32, 37)]],
        eq: [['ln', [4, 40, 44, 40], 2], ['ring', 41, 33, 4], ['ln', [22, 31, 38, 32], 1]] };
    },
    run: function () {
      return { head: P(25, 6), torso: [P(24, 12), P(22, 26)], arms: [[P(24, 12), P(29, 18), P(33, 14)], [P(24, 12), P(19, 18), P(16, 23)]],
        legs: [[P(22, 26), P(29, 31), P(27, 39)], [P(22, 26), P(18, 33), P(11, 35)]], eq: [['ln', [4, 41, 40, 41], 2.4, 'pad'], ['ln', [40, 41, 42, 22], 1.5]] };
    },
    stairs: function () {
      return { head: P(23, 6), torso: [P(23, 12), P(22, 26)], arms: [[P(23, 12), P(28, 18), P(32, 20)]], legs: [[P(22, 26), P(29, 29), P(29, 36)], [P(22, 26), P(20, 35), P(18, 43)]],
        eq: [['ln', [10, 44, 22, 44, 22, 37, 34, 37, 34, 30, 44, 30], 1.5]] };
    },
    stretch: function () {
      return { head: P(31, 24), torso: [P(27, 27), P(13, 38)], arms: [[P(27, 27), P(34, 33), P(40, 37)]], legs: [[P(13, 38), P(26, 39), P(40, 39)]], eq: [['ln', [4, 41, 46, 41], 1]] };
    }
  };
  // exercise name -> pose; first match wins
  var POSE_RULES = [
    [/skull/i, 'skull'], [/decline.*press/i, 'benchDecline'], [/incline.*press/i, 'benchIncline'], [/chest supported|incline row/i, 'inclineRow'],
    [/bench press|around the world|floor press/i, 'benchFlat'], [/reverse fly|rear delt/i, 'flyRev'], [/fly|butterfly|pec deck/i, 'fly'],
    [/landmine.*press/i, 'squatPress'], [/landmine/i, 'landmine'], [/shoulder press|overhead press|military/i, 'pressOverhead'],
    [/seated lateral/i, 'lateralSeated'], [/lateral raise/i, 'lateral'], [/front raise/i, 'frontRaise'],
    [/wrist curl/i, 'wristCurl'], [/preacher/i, 'preacher'], [/leg curl/i, 'legCurl'], [/curl/i, 'curl'],
    [/pushdown|push down/i, 'pushdown'], [/triceps extension|tricep extension/i, 'pushdownSeated'], [/dip/i, 'dip'],
    [/knee raise/i, 'kneeRaise'], [/leg raise/i, 'legRaise'], [/lat pulldown|pulldown|pull down/i, 'pulldown'], [/pull ?up|chin ?up|dead hang/i, 'hang'],
    [/inverted row/i, 'invertedRow'], [/row(ing)? machine|rower/i, 'rower'], [/seated row|low row|machine row/i, 'rowMachine'], [/row/i, 'row'],
    [/bulgarian|split squat|lunge/i, 'splitSquat'], [/squat/i, 'squat'], [/romanian|deadlift|rdl|good morning/i, 'hinge'],
    [/back extension|hyperextension/i, 'backExt'], [/leg press/i, 'legPress'], [/leg extension/i, 'legExt'],
    [/abduction/i, 'hipOut'], [/adduction/i, 'hipIn'], [/calf/i, 'calfSeated'], [/plank/i, 'plank'],
    [/spinning|spin bike/i, 'spin'], [/cycling|bike/i, 'bike'], [/treadmill|running|run/i, 'run'], [/stair/i, 'stairs'], [/stretch/i, 'stretch']
  ];
  function poseFor(name, equip) {
    var id = 'stand';
    for (var i = 0; i < POSE_RULES.length; i++) if (POSE_RULES[i][0].test(name)) { id = POSE_RULES[i][1]; break; }
    var eq = equip || name;
    switch (id) {
      case 'flyRev': return POSES.fly(eq, true);
      case 'lateralSeated': return POSES.lateral(eq, true);
      case 'pushdownSeated': return POSES.pushdown(eq, true);
      case 'kneeRaise': return POSES.hangingRaise(eq, false);
      case 'legRaise': return POSES.hangingRaise(eq, true);
      case 'rowMachine': return POSES.row(eq, true);
      case 'squatPress': return POSES.squat(eq, true);
      case 'legCurl': return /lying/i.test(name) ? POSES.legCurlLying() : POSES.legCurlSeated();
      case 'hipOut': return POSES.hipMachine(eq, false);
      case 'hipIn': return POSES.hipMachine(eq, true);
      case 'spin': return POSES.bike(eq, true);
      case 'curl': return POSES.curl(eq, /cable/i.test(name));
      default: return POSES[id](eq);
    }
  }
  function exIcon(ex, size) {
    var px = size || 28;
    var pose = poseFor(ex.name, ex.equip), part = PART_OF[ex.muscle] || null;
    var svg = s('svg', { cls: 'ex-icon', width: px, height: px, viewBox: '0 0 48 48', 'aria-hidden': 'true', focusable: 'false' });
    var hot = function (p) { return part === 'all' || part === p || (part === 'legs' && (p === 'thigh' || p === 'shin')); };
    var col = function (p) { return hot(p) ? 'var(--good)' : 'var(--icon-fig)'; };
    var seg = function (a, b, p, w) { svg.appendChild(s('line', { x1: a[0], y1: a[1], x2: b[0], y2: b[1], stroke: col(p), 'stroke-width': w, 'stroke-linecap': 'round' })); };
    // equipment behind the figure
    (pose.eq || []).forEach(function (q) {
      var k = q[0];
      if (k === 'pad') { if (typeof q[1] === 'number' && q.length === 5) svg.appendChild(s('rect', { x: q[1], y: q[2], width: q[3], height: q[4], rx: 1.2, fill: 'var(--icon-eq)' })); }
      if (k === 'ln') {
        var pts = q[1], d = 'M' + pts[0] + ',' + pts[1];
        for (var i = 2; i < pts.length; i += 2) d += 'L' + pts[i] + ',' + pts[i + 1];
        var isPad = q[3] === 'pad';
        svg.appendChild(s('path', { d: d, fill: 'none', stroke: isPad ? 'var(--icon-eq)' : 'var(--icon-eq-line)', 'stroke-width': q[2], 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
      }
      if (k === 'ring') svg.appendChild(s('circle', { cx: q[1], cy: q[2], r: q[3], fill: 'none', stroke: 'var(--icon-eq-line)', 'stroke-width': 1.5 }));
      if (k === 'pulley') svg.appendChild(s('circle', { cx: q[1], cy: q[2], r: 1.6, fill: 'var(--icon-eq-line)' }));
      if (k === 'arrow') {
        var dir = q[1] === 'in' ? 1 : -1;
        [[8, 36], [40, 36]].forEach(function (c, j) {
          var sx = j ? -dir : dir, x = c[0], y = c[1];
          svg.appendChild(s('path', { d: 'M' + (x - 2 * sx) + ',' + (y - 3) + 'L' + (x + 1.5 * sx) + ',' + y + 'L' + (x - 2 * sx) + ',' + (y + 3), fill: 'none', stroke: 'var(--icon-eq-line)', 'stroke-width': 1.3, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
        });
      }
    });
    // figure: legs, torso, arms, head
    (pose.legs || []).forEach(function (l) { seg(l[0], l[1], 'thigh', 4.2); seg(l[1], l[2], 'shin', 3.6); });
    seg(pose.torso[0], pose.torso[1], 'torso', 5);
    (pose.extra || []).forEach(function (x) { seg(x[0], x[1], x[2], x[2] === 'torso' ? 4 : 3.4); });
    (pose.arms || []).forEach(function (a) { seg(a[0], a[1], 'upper', 3.4); seg(a[1], a[2], 'fore', 3); });
    svg.appendChild(s('circle', { cx: pose.head[0], cy: pose.head[1], r: 3.8, fill: part === 'all' ? 'var(--good)' : 'var(--icon-fig)' }));
    // what's held, in front of the hand
    (pose.eq || []).forEach(function (q) {
      if (q[0] === 'plate') svg.appendChild(s('circle', { cx: q[1], cy: q[2], r: 4.6, fill: 'var(--icon-eq)', stroke: 'var(--icon-eq-line)', 'stroke-width': 1.2 }));
      if (q[0] === 'db') svg.appendChild(s('rect', { x: q[1] - 3.6, y: q[2] - 2.2, width: 7.2, height: 4.4, rx: 1.4, fill: 'var(--icon-eq-line)' }));
      if (q[0] === 'grip') svg.appendChild(s('circle', { cx: q[1], cy: q[2], r: 1.8, fill: 'var(--icon-eq-line)' }));
      if (q[0] === 'dot') svg.appendChild(s('circle', { cx: q[1], cy: q[2], r: 2.6, fill: 'var(--icon-eq-line)' }));
    });
    return svg;
  }

  // ======================================================================== shell
  var els = {};
  var VIEWS = [
    { id: 'overview', label: 'Overview', q: 'All four questions at a glance', icon: 'overview' },
    { id: 'strength', label: 'Strength', q: 'Am I getting stronger?', icon: 'strength' },
    { id: 'consistency', label: 'Consistency', q: 'Am I consistent? When do I train?', icon: 'consistency' },
    { id: 'balance', label: 'Balance', q: 'Is my training balanced?', icon: 'balance' },
    { id: 'effort', label: 'Effort', q: 'How hard am I working?', icon: 'effort' }
  ];
  // 24 x 24 line icons for the view tabs (own drawings, stroke = currentColor)
  var TAB_ICONS = {
    overview: ['M3.5 3.5h7v8h-7z', 'M13.5 3.5h7v4h-7z', 'M13.5 10.5h7v10h-7z', 'M3.5 14.5h7v6h-7z'],
    strength: ['M7 12h10', 'M4.5 7.5h2.5v9h-2.5z', 'M17 7.5h2.5v9h-2.5z', 'M2 10v4', 'M22 10v4'],
    consistency: ['M3.5 5.5h17v15h-17z', 'M3.5 10h17', 'M8 3v4', 'M16 3v4', 'M8.5 15l2.5 2.5 4.5-4.5'],
    balance: ['M12 4v16', 'M7.5 20h9', 'M5 7h14', 'M5 7l-3 6.5h6z', 'M19 7l-3 6.5h6z'],
    effort: ['M12 3c.6 3.2 5.5 5.4 5.5 10.5a5.5 5.5 0 0 1-11 0c0-2.6 1.3-4.4 2.6-5.6.2 1.8 1 3 2.2 3.6-.3-3.2.2-6.1.7-8.5z']
  };
  function themeIcon(which) {
    var svg = s('svg', { width: 20, height: 20, viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor',
      'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
    if (which === 'dark') svg.appendChild(s('path', { d: 'M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z' }));
    else {
      svg.appendChild(s('circle', { cx: 12, cy: 12, r: 4 }));
      ['M12 2v2', 'M12 20v2', 'M2 12h2', 'M20 12h2', 'M4.9 4.9l1.4 1.4', 'M17.7 17.7l1.4 1.4', 'M4.9 19.1l1.4-1.4', 'M17.7 6.3l1.4-1.4']
        .forEach(function (d) { svg.appendChild(s('path', { d: d })); });
    }
    return svg;
  }
  function tabIcon(name) {
    var svg = s('svg', { width: 20, height: 20, viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor',
      'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
    TAB_ICONS[name].forEach(function (d) { svg.appendChild(s('path', { d: d })); });
    return svg;
  }

  function navEdges() {
    els.nav.classList.toggle('more-l', els.nav.scrollLeft > 4);
    els.nav.classList.toggle('more-r', els.nav.scrollLeft + els.nav.clientWidth < els.nav.scrollWidth - 4);
  }
  function buildShell() {
    document.documentElement.setAttribute('data-theme', state.theme);
    root.textContent = '';
    els.nav = h('nav', { cls: 'tabs more-r', role: 'tablist', 'aria-label': 'Views' });
    // phones: the strip scrolls sideways; a fade on the right edge says so until the last tab is in view
    // and on the left once it has scrolled
    els.nav.addEventListener('scroll', navEdges, { passive: true });
    els.theme = h('button', { cls: 'theme-btn', type: 'button', onclick: function () {
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem('hevy-theme', state.theme); } catch (e) { /* ignore */ }
      document.documentElement.setAttribute('data-theme', state.theme);
      render();
    } });
    // Filters: always on show, above the tabs, because they frame every number below them.
    els.rangeSeg = h('div', { cls: 'seg', role: 'group', 'aria-label': 'Date range' });
    els.focusSeg = h('div', { cls: 'seg', role: 'group', 'aria-label': 'Workout focus' });
    els.custom = h('span', { cls: 'custom' });
    els.period = h('div', { cls: 'period', 'aria-live': 'polite' });
    els.filters = h('section', { cls: 'filters', 'aria-label': 'Filters' }, [
      h('div', { cls: 'fgroup' }, [h('div', { cls: 'flbl', text: 'Date range · whole weeks' }), h('div', { cls: 'frow' }, [els.rangeSeg, els.custom])]),
      h('div', { cls: 'fgroup' }, [h('div', { cls: 'flbl', text: 'Workout focus' }), els.focusSeg]),
      els.period
    ]);
    // phones: a one-line summary of the filters that opens them, so the charts start higher up the screen
    els.fsum = h('button', { cls: 'fsum', type: 'button', onclick: function () { state.filtersOpen = !state.filtersOpen; renderHeader(getRange()); } });
    els.filters.insertBefore(els.fsum, els.filters.firstChild);
    // Header (Dec 2026): a mark, the title (plus the focus when one is picked) and one line saying what the app
    // covers. "Since Aug 2025" left the title because it read as the period of every KPI; the line now says
    // which figures are all-time instead.
    els.sub = h('p', { cls: 'sub' });
    // grid: mark | title | theme button, with the line under the title (full width on phones)
    var hdr = h('header', { cls: 'hdr' }, [
      h('span', { cls: 'mark', 'aria-hidden': 'true' }, tabIcon('strength')),
      h('h1', { cls: 'title' }, ['My Training, Week by Week', els.titleCont = h('span', { cls: 'cont' })]),
      els.theme,
      els.sub
    ]);
    els.kpis = h('section', { cls: 'kpis', 'aria-label': 'Key metrics' });
    els.takeaway = h('p', { cls: 'takeaway', 'aria-live': 'polite' });
    els.view = h('main', { cls: 'view' });
    els.foot = h('footer', { cls: 'foot' });
    els.overlay = h('div', { cls: 'overlay', hidden: true, onclick: function (ev) { if (ev.target === els.overlay) closeDetail(); } });
    append(root, [hdr, els.filters, els.nav, els.kpis, els.takeaway, els.view, els.foot]);
    document.body.appendChild(els.overlay);
    document.body.appendChild(tip);
    document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') { closeDetail(); hideTip(); } });
    document.addEventListener('touchstart', function (ev) { if (!tip.hidden && !ev.target.closest('[tabindex]')) hideTip(); }, { passive: true });
    // Re-render only when the width changes. On phones, scrolling shows and hides the browser's
    // toolbar, which fires resize with a new height only; re-rendering then reset the scroll.
    var rt, lastW = window.innerWidth;
    window.addEventListener('resize', function () {
      clearTimeout(rt);
      rt = setTimeout(function () { if (window.innerWidth === lastW) return; lastW = window.innerWidth; render(); }, 150);
    });
  }

  function renderHeader(r) {
    els.nav.textContent = '';
    VIEWS.forEach(function (v) {
      var on = state.view === v.id;
      els.nav.appendChild(h('button', { cls: 'tab', role: 'tab', 'aria-selected': String(on), title: v.q,
        onclick: function () { goView(v.id); } }, [
        h('span', { cls: 'ticon' }, tabIcon(v.icon)),
        h('span', { cls: 'ttxt' }, [h('span', { cls: 'tlbl', text: v.label }), h('span', { cls: 'tq', text: v.q })])
      ]));
    });
    // phones: the strip scrolls sideways, so bring the selected tab into view (rebuilding the strip
    // resets its scroll to the start). Set scrollLeft directly: scrollIntoView would also scroll the page.
    var selTab = els.nav.querySelector('[aria-selected="true"]');
    if (els.nav.scrollWidth > els.nav.clientWidth && selTab) {
      var nr = els.nav.getBoundingClientRect(), tr = selTab.getBoundingClientRect();
      els.nav.scrollLeft += tr.left - nr.left - (nr.width - tr.width) / 2;
    }
    navEdges();
    var segBtns = function (host, opts, cur, set) {
      host.textContent = '';
      opts.forEach(function (o) {
        host.appendChild(h('button', { cls: 'pill', 'aria-pressed': String(cur === o[0]), text: o[1], title: o[2] || null,
          onclick: function () { set(o[0]); render(); } }));
      });
    };
    segBtns(els.rangeSeg, PRESETS.map(function (p) {
      return [p.id, p.label, p.weeks ? 'Last ' + fWeeks(p.weeks) + ', ending ' + fDate(lastFullSunday()) : p.id === 'all' ? 'Every complete week since ' + fDate(firstFullMonday()) : 'Pick your own weeks'];
    }), state.preset, function (v) {
      if (v === 'custom' && state.customFrom === null) { var cur = getRange(); state.customFrom = cur.start; state.customTo = cur.end; }
      state.preset = v;
    });
    segBtns(els.focusSeg, [['all', 'All workouts']].concat(FOCI.map(function (f) { return [f, f]; })), state.focus, function (v) { state.focus = v; });
    els.titleCont.textContent = state.focus !== 'all' ? ' · ' + state.focus : '';
    els.sub.textContent = 'Strength, consistency, balance and effort from my Hevy workouts. All-time bests, PRs and streaks count from ' + fDate(M.dataStart) + ', when logging began.';
    els.custom.textContent = '';
    if (state.preset === 'custom') {
      var mk = function (val, key) {
        return h('input', { type: 'date', value: ds(val), min: ds(firstFullMonday()), max: ds(lastFullSunday()), 'aria-label': key === 'customFrom' ? 'From (snaps to Monday)' : 'To (snaps to Sunday)',
          onchange: function (ev) { if (ev.target.value) { state[key] = dn(ev.target.value); render(); } } });
      };
      append(els.custom, [mk(r.start, 'customFrom'), '–', mk(r.end, 'customTo')]);
    }
    // What is selected, in exact dates: the range, the period it's compared with, and the week left out
    els.period.textContent = '';
    var cw = weekStart(M.today), soFar = M.workouts.filter(function (w) { return w.d >= cw && fw(w); }).length;
    append(els.period, [
      h('span', { cls: 'pitem' }, [h('span', { cls: 'pk', text: 'Showing' }), h('b', { text: r.label }), h('span', { cls: 'pn', text: fWeeks(r.weeks) })]),
      h('span', { cls: 'pitem' }, [h('span', { cls: 'pk', text: 'Compared with' }),
        r.hasPrev ? h('b', { text: r.prevLabel }) : h('span', { text: 'no earlier period (data starts ' + fDate(firstFullMonday()) + ')' })]),
      h('span', { cls: 'pitem pmuted', text: 'Week of ' + fDate(cw, false) + ' is in progress and not included yet' + (soFar ? ' (' + soFar + ' workout' + (soFar === 1 ? '' : 's') + ' so far)' : '') })
    ]);
    var pre = PRESETS.filter(function (p) { return p.id === state.preset; })[0] || PRESETS[1];
    els.filters.classList.toggle('collapsed', !state.filtersOpen);
    els.fsum.setAttribute('aria-expanded', String(state.filtersOpen));
    els.fsum.textContent = '';
    append(els.fsum, [h('span', { cls: 'fs-txt' }, [h('b', { text: pre.id === 'custom' ? fWeeks(r.weeks) : pre.label }), ' · ' + (state.focus === 'all' ? 'All workouts' : state.focus) + ' · ', h('span', { cls: 'fs-dates', text: yearOf(r.start) === yearOf(M.today) && yearOf(r.end) === yearOf(M.today) ? fDate(r.start, false) + ' – ' + fDate(r.end, false) : r.label })]),
      h('span', { cls: 'fs-act', text: state.filtersOpen ? 'Done ▴' : 'Change ▾' })]);
    // the icon shows the theme a click switches to: a moon in light mode, a sun in dark mode
    var next = state.theme === 'dark' ? 'light' : 'dark';
    els.theme.setAttribute('aria-label', 'Switch to ' + next + ' theme');
    els.theme.setAttribute('title', 'Switch to ' + next + ' theme');
    els.theme.textContent = '';
    els.theme.appendChild(themeIcon(next));
  }

  function deltaEl(cur, prev, opts) {
    opts = opts || {};
    if (prev === null || prev === undefined || cur === null) return h('div', { cls: 'delta', text: 'no earlier period' });
    var d = opts.pct ? (prev ? (cur - prev) / prev * 100 : null) : cur - prev;
    if (d === null) return h('div', { cls: 'delta', text: '—' });
    var dp = opts.dec || opts.pct;  // a % prints one decimal, so round it to one (it was rounded to a whole number, so 26.7% showed as 27.0%)
    var r = Math.round(d * (dp ? 10 : 1)) / (dp ? 10 : 1);
    var cls = r === 0 ? '' : opts.neutral ? '' : (r > 0 ? 'up' : 'down');
    var glyph = r > 0 ? '▲' : r < 0 ? '▼' : '●';
    var txt = (r === 0 ? 'no change' : glyph + (opts.pct ? f1(Math.abs(r)) + '%' : (opts.dec ? f1(Math.abs(r)) : f0(Math.abs(r))) + (opts.unit || '')));
    return h('div', { cls: 'delta ' + cls }, [txt, h('span', { cls: 'vs', text: ' ' + (opts.vs || 'vs prior period') })]);
  }
  function kpi(label, val, unit, delta) {
    return h('div', { cls: 'kpi' }, [h('div', { cls: 'lbl', text: label }), h('div', { cls: 'big' }, [val, unit ? h('span', { cls: 'unit', text: unit }) : null]), delta]);
  }
  function renderKpis(r) {
    var cur = periodStats(r.start, r.end), prev = r.hasPrev ? periodStats(r.prevStart, r.prevEnd) : null;
    var P = function (k) { return prev ? prev[k] : null; };
    els.kpis.textContent = '';
    append(els.kpis, [
      kpi('Workouts', f0(cur.workouts), null, deltaEl(cur.workouts, P('workouts'), { vs: r.vs })),
      kpi('Working sets', f0(cur.sets), null, deltaEl(cur.sets, P('sets'), { vs: r.vs })),
      kpi('Volume', f0(cur.volume), 'kg', deltaEl(cur.volume, P('volume'), { pct: true, vs: r.vs })),
      kpi('Avg duration', f0(cur.avgDur), 'min', deltaEl(cur.avgDur, P('avgDur'), { neutral: true, unit: ' min', vs: r.vs })),
      kpi('PRs', f0(cur.prs), null, deltaEl(cur.prs, P('prs'), { vs: r.vs })),
      h('div', { cls: 'kpi-note', text: r.hasPrev ? '▲▼ ' + r.vs : '' })
    ]);
    els.kpis.setAttribute('title', 'PRs = exercise sessions that set a new all-time estimated 1RM. ' + r.label + (r.hasPrev ? ', compared with ' + r.prevLabel + '.' : '.'));
    return cur;
  }

  function render() {
    if (!M) return;
    hideTip();
    var r = getRange();
    renderHeader(r);
    var cur = renderKpis(r);
    // Hold the view's height while it is rebuilt: charts measure their width as they draw, and a
    // layout with an empty view would clamp the scroll position back to the top.
    els.view.style.minHeight = els.view.offsetHeight + 'px';
    els.view.textContent = '';
    var takeaway;
    if (state.view === 'overview') takeaway = viewOverview(r, cur);
    else if (state.view === 'strength') takeaway = viewStrength(r);
    else if (state.view === 'consistency') takeaway = viewConsistency(r);
    else if (state.view === 'balance') takeaway = viewBalance(r);
    else takeaway = viewEffort(r);
    els.takeaway.textContent = '';
    append(els.takeaway, rich(takeaway));
    els.view.style.minHeight = '';
    els.foot.textContent = 'Data visualisation designed by Jacob Rothemund · Data: Hevy · Data as of ' +
      fDate(dn(M.asOf.slice(0, 10))) + ', ' + fTime(M.asOf.replace('T', ' '));
  }

  // ======================================================================== shared sentences
  function muscleSentence(r) {
    var g = muscleStats(r.start, r.end), arr = Object.keys(g).map(function (k) { return g[k]; })
      .filter(function (x) { return mval(x, 'sets') > 0; }).sort(function (a, b) { return mval(b, 'sets') - mval(a, 'sets'); });
    if (!arr.length) return { text: 'no working sets', arr: arr };
    var lo = arr[arr.length - 1];
    // a .5 in the sentence needs the half-credit rule beside it (the Balance card's key is further down)
    var half = state.secondary && [arr[0], lo].some(function (x) { var v = mval(x, 'sets'); return Math.abs(v - Math.round(v)) > 0.01; });
    return { text: '**' + arr[0].name + '** got the most working sets (' + fSets(mval(arr[0], 'sets')) + ') and **' + lo.name + '** the fewest (' + fSets(mval(lo, 'sets')) + ')' +
      (half ? ', with secondary muscles at ½' : ''), arr: arr };
  }

  // ======================================================================== OVERVIEW
  function viewOverview(r, cur) {
    var weeks = r.len / 7;
    var ms = muscleSentence(r);
    var ladder = M.exList.map(function (ex) { return exInRange(ex, r); }).filter(function (x) { return x && x.pct !== null; })
      .sort(function (a, b) { return b.pct - a.pct; });  // % so a machine lift's big kg numbers don't outrank a dumbbell lift's

    var grid = h('div', { cls: 'grid2' });
    // Q1
    var c1 = h('section', { cls: 'card' }, [chartTitle('Q1', 'Am I getting ', 'stronger', '?'),
      legend(['Est. 1RM change (%), first → latest session in range', { color: 'var(--good)', label: 'Up' }, { color: 'var(--bad)', label: 'Down' }])]);
    var top = ladder.length > 6 ? ladder.slice(0, 4).concat(ladder.slice(-2)) : ladder;
    // Q2
    var c2 = h('section', { cls: 'card' }, [chartTitle('Q2', 'Am I ', 'consistent', '?'), weekLegend()]);
    grid.appendChild(c1); grid.appendChild(c2);
    // Q3
    var c3 = h('section', { cls: 'card' }, [chartTitle('Q3', 'Is my training ', 'balanced', '?'), legend(state.secondary ? ['Working sets by muscle group', { shape: 'sq', color: 'var(--good)', label: 'Primary' }, { shape: 'sq', color: 'var(--secondary)', label: 'Secondary, at ½ credit' }] : ['Working sets by primary muscle group'])]);
    // Q4
    var c4 = h('section', { cls: 'card' }, [chartTitle('Q4', 'How ', 'hard', ' am I working?'), legend(['Volume per workout (kg), by focus', { color: 'var(--text-muted)', label: 'Workout' }, { shape: 'line', color: 'var(--good)', label: ROLL + '-workout avg' }, noLoadKey(r), r.hasPrev ? '▲▼ ' + r.vs : null].filter(Boolean))]);
    grid.appendChild(c3); grid.appendChild(c4);
    els.view.appendChild(grid);
    // charts need laid-out widths
    c1.appendChild(top.length ? changeBars(top, c1) : h('p', { cls: 'note', text: 'No exercise has two sessions in this range yet.' }));
    c1.appendChild(h('p', { cls: 'note', text: (ladder.length > 6 ? 'Top 4 and bottom 2 of ' + ladder.length + ' exercises with two or more sessions in the range; the rest are on the Strength tab. ' : '') +
      'Estimated 1RM uses each session\'s best set of 12 reps or fewer; higher-rep sets are less reliable.' }));
    c1.appendChild(h('button', { cls: 'linkbtn open', text: 'Open the exercise ladder →', onclick: function () { goView('strength'); } }));
    c2.appendChild(weeklyBars(r, widthOf(c2), 150));
    // the target in numbers (fills the space the shorter chart leaves beside the Strength card)
    var ts2 = targetStats(r), st2 = streaks(), wk = function (n) { return n === 1 ? 'wk' : 'wks'; };
    c2.appendChild(h('div', { cls: 'ov-stats' }, [
      h('div', null, [h('div', { cls: 'lbl', text: 'Weeks on target' }), h('div', { cls: 'big' }, [String(ts2.on), h('span', { cls: 'unit', text: '/ ' + ts2.total })])]),
      h('div', null, [h('div', { cls: 'lbl', text: 'Workouts a week' }), h('div', { cls: 'big', text: f1(ts2.perWeek) })]),
      h('div', null, [h('div', { cls: 'lbl', text: 'Current streak' }), h('div', { cls: 'big' }, [String(st2.current), h('span', { cls: 'unit', text: wk(st2.current) })])])
    ]));
    if (ts2.lateHalf) c2.appendChild(h('p', { cls: 'note ov-trend', text: 'All ' + ts2.misses + ' missed weeks were in the last ' + ts2.lateHalf + '.' }));
    if (state.focus !== 'all') c2.appendChild(h('p', { cls: 'note', text: 'All workouts: the weekly target ignores the focus filter.' }));
    c2.appendChild(h('button', { cls: 'linkbtn open', text: 'Open consistency →', onclick: function () { goView('consistency'); } }));
    // most and least trained, so the group the takeaway names as fewest is on the chart
    var shown = ms.arr.length > 8 ? ms.arr.slice(0, 6).concat(ms.arr.slice(-2)) : ms.arr;
    c3.appendChild(muscleBars(shown, null, 'sets', widthOf(c3), true, ms.arr.length > 8 ? { gapAfter: 6, gapText: '⋯ ' + (ms.arr.length - 8) + ' more groups' } : null));
    // biggest rise and drop in working sets vs the prior period (in sets, not %, so a small group's 1 → 3 doesn't lead)
    if (r.hasPrev) {
      var gNow = muscleStats(r.start, r.end), gPrev = muscleStats(r.prevStart, r.prevEnd);
      var ch = Object.keys(gNow).concat(Object.keys(gPrev)).filter(function (n, i, a) { return a.indexOf(n) === i; }).map(function (n) {
        var a = gNow[n] ? mval(gNow[n], 'sets') : 0, b = gPrev[n] ? mval(gPrev[n], 'sets') : 0;
        return { name: n, d: a - b };
      }).sort(function (a, b) { return b.d - a.d; });
      var rise = ch[0] && ch[0].d > 0 ? ch[0] : null, drop = ch.length && ch[ch.length - 1].d < 0 ? ch[ch.length - 1] : null;
      var item = function (lbl, x) { return h('div', null, [h('div', { cls: 'lbl', text: lbl }), h('div', { cls: 'big', text: x.name }),
        h('div', { cls: 'delta', text: (x.d > 0 ? '▲' : '▼') + fSets(Math.abs(x.d)) + ' sets ' + r.vs })]); };
      if (rise || drop) c3.appendChild(h('div', { cls: 'ov-stats' }, [rise ? item('Biggest rise', rise) : null, drop ? item('Biggest drop', drop) : null]));
    }
    if (ms.arr.length > 8) c3.appendChild(h('p', { cls: 'note', text: 'Top 6 and bottom 2 of ' + ms.arr.length + ' muscle groups; the rest are on the Balance tab.' }));
    c3.appendChild(h('button', { cls: 'linkbtn open', text: 'Open balance →', onclick: function () { goView('balance'); } }));
    c4.appendChild(focusVolumeRows(r, widthOf(c4), true));
    c4.appendChild(h('button', { cls: 'linkbtn open', text: 'Open effort →', onclick: function () { goView('effort'); } }));

    // a focus that has gone quiet is the most actionable line, so it comes first (all workouts only; only a focus trained in this range or the one it is compared with, so a long-dropped focus is not named)
    var gaps = state.focus !== 'all' ? [] : FOCI.map(function (f) { var g = focusGap(f, r); return g && g.last.d >= (r.hasPrev ? r.prevStart : r.start) ? { f: f, g: g } : null; }).filter(Boolean);
    var gapTxt = gaps.map(function (x, i) { return (i ? 'n' : 'N') + 'o **' + x.f + '** workout since ' + fDate(x.g.last.d, false) + ' (' + x.g.weeks + ' week' + (x.g.weeks === 1 ? '' : 's') + ')'; }).join(' and ');
    // with all workouts, the weekly target says more than an average per week (which can hide a slide)
    var ts = targetStats(r);
    var freq = state.focus !== 'all' || !ts.total ? 'you trained **' + f1(cur.workouts / weeks) + '×/week**' :
      'you were on target **' + ts.on + ' of ' + ts.total + '** weeks' + (ts.lateHalf ? ', but all ' + ts.misses + ' misses came in the last ' + ts.lateHalf : '');
    // one short line each: the gap, how often, then strength and balance
    var prTxt = 'You set **' + f0(cur.prs) + '** estimated-1RM PR' + (cur.prs === 1 ? '' : 's');
    return (gapTxt ? '!! ' + gapTxt + '.\n' : '') + r.phrase + ' ' + freq + '.\n' + prTxt + '; ' + ms.text + '.';
  }

  // horizontal diverging bars of e1RM change in % (overview Q1). % compares lifts of very different
  // loads fairly; the kg change rides along in the label. The zero line sits where the data needs it
  // (no empty half for drops when there are few or none), so names stay close to their bars.
  function changeBars(items, host) {
    var w = widthOf(host, 560), rowH = 26, hgt = items.length * rowH + 6;
    var names = items.map(function (it) { return it.ex.name.length > 34 ? it.ex.name.slice(0, 33) + '…' : it.ex.name; });
    var labelW = Math.min(220, w * 0.42, Math.max.apply(null, names.map(function (n) { return n.length; })) * 6.8 + 12);  // ~6.8px a character at 12px
    var full = function (it) { var up = it.pct >= 0; return (up ? '▲' : '▼') + f0(Math.abs(it.pct)) + '% (' + (up ? '+' : '−') + fKg(Math.abs(it.change)) + ' kg)'; };
    var posMax = Math.max.apply(null, items.map(function (i) { return i.pct; }).concat([0]));
    var negMax = Math.max.apply(null, items.map(function (i) { return -i.pct; }).concat([0]));
    // phones: too narrow for the kg in the label, so the bar label is % only (the tooltip keeps the kg)
    var room = 112, short = w - labelW - (posMax > 0 ? room : 0) - (negMax > 0 ? room : 0) < 140;
    if (short) room = 48;
    var lbl = short ? function (it) { return (it.pct >= 0 ? '▲' : '▼') + f0(Math.abs(it.pct)) + '%'; } : full;
    var padL = negMax > 0 ? room : 6, padR = posMax > 0 ? room : 6;
    var k = Math.max(0, w - labelW - padL - padR) / Math.max(posMax + negMax, 1);
    var zero = labelW + padL + negMax * k;
    var svg = svgBox(w, hgt, 'Estimated 1RM change by exercise, in percent');
    svg.appendChild(s('line', { x1: zero, x2: zero, y1: 0, y2: hgt, stroke: 'var(--rule)' }));
    items.forEach(function (it, i) {
      var y = i * rowH + 4, up = it.pct >= 0, len = Math.max(1, Math.abs(it.pct) * k);
      var g = s('g');
      g.appendChild(s('text', { x: 0, y: y + 13, text: names[i], style: 'fill:var(--text);font-size:12px' }));
      var bx = up ? zero : zero - len;
      g.appendChild(s('rect', { x: bx, y: y + 3, width: len, height: 12, rx: 2, fill: up ? 'var(--good)' : 'var(--bad)' }));
      g.appendChild(s('text', { x: up ? zero + len + 4 : zero - len - 4, y: y + 13, 'text-anchor': up ? 'start' : 'end',
        text: lbl(it), style: 'fill:' + (up ? 'var(--good-text)' : 'var(--bad-text)') + ';font-size:12px' }));
      var hit = s('rect', { cls: 'hit', x: 0, y: y, width: w, height: rowH });
      interact(hit, function () { return [it.ex.name, fKg(it.current) + ' kg est. 1RM', full(it) + ' over ' + it.se.length + ' sessions in range']; },
        function () { state.view = 'strength'; state.exercise = it.ex.id; state.exFocus = state.focus; state.exOpen = true; render(); scrollToStrengthTop(); }, it.ex.name);
      g.appendChild(hit);
      svg.appendChild(g);
    });
    return svg;
  }

  // Switch page. If the page was scrolled below the tabs (an "Open … →" link at the foot of an Overview
  // card), jump up so the tabs sit at the top and the new page starts under them. Instant, not smooth:
  // it's a new page, not a move within one.
  function goView(id) {
    state.view = id;
    render();
    var top = els.nav.getBoundingClientRect().top + window.scrollY - 8;
    if (window.scrollY > top) window.scrollTo(0, Math.max(0, top));
  }

  // ======================================================================== STRENGTH (Q1)
  // after opening an exercise, bring its ladder row (or the detail above the ladder) to the top of the
  // screen: on phones the header and filters fill most of the first screen
  function scrollToStrengthTop() {
    var el = document.getElementById('ex-open') || document.getElementById('strength-top');
    if (!el) return;
    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: Math.max(0, el.getBoundingClientRect().top + window.scrollY - 8), behavior: reduce ? 'auto' : 'smooth' });
  }
  function viewStrength(r) {
    var rowsAll = M.exList.map(function (ex) { return exInRange(ex, r); }).filter(Boolean);
    var withE1 = rowsAll.filter(function (x) { return x.se.length; });
    withE1.sort(function (a, b) {
      // % change, like the Overview, so a machine lift's big kg numbers don't outrank a dumbbell lift's
      var ca = a.pct === null ? -1e9 : a.pct, cb = b.pct === null ? -1e9 : b.pct;
      return cb - ca || b.se.length - a.se.length;
    });
    // pickList (once the picker's options) lists exercises done in workouts of the chosen focus (all-time, not limited to the date range),
    // most sessions in that focus first. Changing focus resets the selection to the top of the new list
    // (an exercise done once in that focus is a poor default); a missing selection does too.
    var pickList = M.exList.map(function (e) { return { e: e, n: e.sessions.filter(function (x) { return fw(M.wById[x.wid]); }).length }; })
      .filter(function (p) { return p.n; }).sort(function (a, b) { return b.n - a.n; });
    // (a reset closes the open detail: the new default wasn't asked for)
    if (state.exFocus !== state.focus || !pickList.some(function (p) { return p.e.id === state.exercise; })) {
      state.exercise = pickList.length ? pickList[0].e.id : M.mostLogged;
      state.exOpen = false;
    }
    state.exFocus = state.focus;
    var selRow = withE1.some(function (it) { return it.ex.id === state.exercise; });

    // Ladder first (overview), and an exercise's detail opens under its own row (detail). The "Open any
    // exercise" picker was removed on 14 Dec 2026: the rows are the way in. An exercise opened from elsewhere
    // that isn't in the ladder still opens its detail above the ladder.
    var ladderTitle = chartTitle('Q1', 'Am I getting ', 'stronger', '? Exercise ladder');
    ladderTitle.id = 'strength-top';
    els.view.appendChild(ladderTitle);
    els.view.appendChild(h('p', { cls: 'note', text: 'One row per exercise logged in the range, biggest estimated-1RM gain in % first (top ' + LADDER_TOP + ' until you show all). Estimated 1RM (Epley) is an estimate and gets less reliable above about 12 reps. With fewer than ' + ROLL + ' sessions in the range, the trend line joins the sessions instead of averaging them.' }));
    els.view.appendChild(h('p', { cls: 'ladder-hint' }, [h('span', { cls: 'chev', 'aria-hidden': 'true', text: '▸' }), 'Click any row to open that exercise’s full history, PRs and sessions.']));
    function detailBox(id) {
      var box = h('section', { cls: 'ex-detail', id: id });
      var close = h('button', { cls: 'close ex-close', 'aria-label': 'Close the exercise detail', text: '×', onclick: function (ev) { ev.stopPropagation(); state.exOpen = false; render(); } });
      box.appendChild(close);
      return box;
    }
    if (state.exOpen && !selRow) {
      var loose = detailBox('ex-open');
      els.view.appendChild(loose);
      exerciseDetail(loose, M.exercises[state.exercise], r);
    }

    var table = h('table', { cls: 'ladder' });
    var thead = h('thead', null, h('tr', null, [
      h('th', { cls: 'left', text: 'Exercise' }),
      h('th', { cls: 'col-cur' }, ['Current', legend(['Est. 1RM, latest session; change vs first'])]),
      h('th', { cls: 'col-trend' }, ['Est. 1RM ', h('b', { text: 'trend' }), legend([{ color: 'var(--context)', label: 'Session' }, { shape: 'line', color: 'var(--good)', label: ROLL + '-session avg' }, { shape: 'diamond', color: 'var(--good)', label: 'PR' }, { shape: 'dash', color: 'var(--text-muted)', label: 'Best' }])]),
      h('th', { cls: 'col-weight' }, ['Top ', h('b', { text: 'weight' }), legend(['Top set', { shape: 'dash', color: 'var(--text-muted)', label: 'Heaviest' }, 'PR: set in this range'])]),
      h('th', { cls: 'col-best' }, ['All-time ', h('b', { text: 'best' }), legend(['Est. 1RM, any workout'])]),
      h('th', { cls: 'col-prs' }, ['PRs', legend(['In this range'])]),
      h('th', { cls: 'col-last' }, ['Last ', h('b', { text: 'PR' }), legend(['Any workout'])])
    ]));
    var tbody = h('tbody');
    table.appendChild(thead); table.appendChild(tbody);
    els.view.appendChild(h('div', { cls: 'scroll-x' }, table));
    var vw = els.view.clientWidth;
    // Phone/tablet/desktop follow the same window-width breakpoints as styles.css (which hides columns), not the
    // content width: at a 1024-1064px window the two disagreed and the desktop table overflowed.
    var phone = !window.matchMedia('(min-width: 768px)').matches, tablet = !phone && !window.matchMedia('(min-width: 1024px)').matches;
    var tw = phone ? Math.max(90, vw - 250) : Math.max(110, Math.min(240, Math.floor((vw - (tablet ? 340 : 540)) / (tablet ? 1 : 3))));  // 340/540 leave room for the row chevron
    // Top LADDER_TOP by gain unless 'Show all' is on; the selected exercise always stays visible.
    var shown = state.ladderAll ? withE1 : withE1.filter(function (it, i) { return i < LADDER_TOP || (state.exOpen && it.ex.id === state.exercise); });
    shown.forEach(function (it, i) {
      var ex = it.ex, open = state.exOpen && ex.id === state.exercise;
      var tr = h('tr', { cls: (i % 2 ? 'alt' : '') + (open ? ' sel' : ''), tabindex: '0', 'aria-expanded': String(open), 'aria-label': ex.name + ', estimated 1RM ' + fKg(it.current) + ' kg' });
      if (open) tr.id = 'ex-open';
      var go = function () { if (open) { state.exOpen = false; render(); return; } state.exercise = ex.id; state.exOpen = true; render(); scrollToStrengthTop(); };
      tr.addEventListener('click', go);
      tr.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') go(); });
      var ch = it.change;
      append(tr, [
        h('td', null, h('div', { cls: 'ex-cell' }, [h('span', { cls: 'chev', 'aria-hidden': 'true', text: open ? '▾' : '▸' }), exIcon(ex, 30), h('div', null, [h('div', { cls: 'ex-name', text: ex.base }), h('div', { cls: 'ex-sub', text: (ex.equip ? ex.equip + ' · ' : '') + it.se.length + ' session' + (it.se.length === 1 ? '' : 's') + ' · ' + ex.muscle })])])),
        h('td', { cls: 'col-cur kv' }, [h('div', { cls: 'big' }, [fKg(it.current), h('span', { cls: 'unit', text: 'kg' })]),
          h('div', { cls: 'delta ' + (ch > 0 ? 'up' : ch < 0 ? 'down' : '') , text: ch === null ? 'one session' : ch === 0 ? 'no change' : fPctKg(it) }),
          it.best ? h('div', { cls: 'delta pct-best' + (it.pctBest >= 99.95 ? ' up' : ''), text: fPctBest(it.pctBest) }) : null]),
        h('td', { cls: 'col-trend' }, miniTrend(ex, r, tw, 46, it.best)),
        h('td', { cls: 'col-weight' }, miniStep(ex, r, tw, 46)),
        h('td', { cls: 'col-best kv' }, it.best ? [h('div', { cls: 'big' }, [fKg(it.best.e1rm), h('span', { cls: 'unit', text: 'kg' })]),
          h('div', { cls: 'ex-sub', text: fDate(it.best.d, it.best.d < M.today - 300) + ' · ' + fKg(it.best.best.kg) + ' × ' + it.best.best.reps })] : null),
        h('td', { cls: 'col-prs kv' }, h('div', { cls: 'big' + (it.prs ? '' : ' zero'), text: f0(it.prs) })),
        h('td', { cls: 'col-last kv' }, h('div', { cls: 'when' + (it.lastPr ? '' : ' muted'), text: it.lastPr ? fDate(it.lastPr.d, it.lastPr.d < M.today - 300) : 'none yet' }))
      ]);
      tbody.appendChild(tr);
      if (open) {
        var box = detailBox(null);
        tbody.appendChild(h('tr', { cls: 'ex-expand' }, h('td', { colspan: '7' }, box)));
        exerciseDetail(box, ex, r);
      }
    });

    if (withE1.length > LADDER_TOP) els.view.appendChild(h('div', { cls: 'ladder-more' }, h('button', { cls: 'pill', 'aria-expanded': String(state.ladderAll),
      text: state.ladderAll ? 'Show the top ' + LADDER_TOP + ' only' : 'Show all ' + withE1.length + ' exercises',
      onclick: function () { state.ladderAll = !state.ladderAll; render(); } })));

    // all-time PR table, folded away by default (Dec 2026 critique: it made Strength ~3,800px tall)
    var psec = h('details', { cls: 'more-sec', open: !!state.prOpen });
    els.view.appendChild(psec);
    var pbody = h('div');
    var pHint = function () { return prRows.length + ' exercises · ' + (psec.open ? 'hide' : 'show'); };
    psec.addEventListener('toggle', function () { state.prOpen = psec.open; psec.querySelector('.more-hint').textContent = pHint(); });
    pbody.appendChild(h('p', { cls: 'note', text: 'Each exercise’s best estimated 1RM and heaviest top set since Aug 2025, most recent PR first. BW = bodyweight lift (best set of reps). Click a row for that workout.' }));
    // Focus filter picks which exercises are listed (any done in a workout of that focus); the bests stay true all-time
    // PRs across every workout, so a PR is never hidden because it was set in a different focus. Date range is ignored.
    if (state.focus !== 'all') pbody.appendChild(h('p', { cls: 'note', text: 'Exercises done in ' + state.focus + ' workouts. Bests are all-time, from any workout, and ignore the date range.' }));
    // Bodyweight lifts with no loaded sessions list their best set of reps instead of a 0 kg estimate.
    var prRows = M.exList.filter(function (e) {
      if (!e.sessions.length) return e.bwBest && fw(M.wById[e.bwBest.wid]);
      return state.focus === 'all' || e.sessions.some(function (x) { return fw(M.wById[x.wid]); });
    }).map(function (e) {
      if (!e.sessions.length) return { e: e, bw: e.bwBest, last: e.bwBest.d };
      var bestE = e.sessions.reduce(function (m, x) { return !m || x.e1rm > m.e1rm ? x : m; }, null);
      var bestW = e.sessions.reduce(function (m, x) { return !m || x.top > m.top ? x : m; }, null);
      var lastPr = Math.max(bestE.d, bestW.d);
      return { e: e, bestE: bestE, bestW: bestW, last: lastPr };
    }).sort(function (a, b) { return b.last - a.last; });
    var pt = h('table', { cls: 'data pr-table' }, [
      h('thead', null, [
        h('tr', { cls: 'grp' }, [h('th', { rowspan: '2', text: 'Exercise' }), h('th', { colspan: '3', cls: 'g-start', text: 'Best estimated 1RM' }), h('th', { colspan: '2', cls: 'g-start', text: 'Heaviest top set' })]),
        h('tr', null, [h('th', { cls: 'n g-start', text: 'Est. 1RM' }), h('th', { text: 'Set' }), h('th', { text: 'Date' }), h('th', { cls: 'n g-start', text: 'Weight' }), h('th', { text: 'Date' })])]),
      h('tbody', null, prRows.map(function (p) {
        var nameCell = h('td', null, h('span', { cls: 'ex-cell' }, [exIcon(p.e, 26), p.e.name]));
        var tr = h('tr', { cls: 'click', tabindex: '0' }, p.bw ? [
          nameCell, h('td', { cls: 'n muted g-start', text: '–' }),
          h('td', { text: 'BW × ' + p.bw.reps }), h('td', { cls: 'muted', text: fDate(p.bw.d) }),
          h('td', { cls: 'n muted g-start', text: '–' }), h('td', null)
        ] : [
          nameCell, h('td', { cls: 'n g-start' }, [h('b', { text: fKg(p.bestE.e1rm) }), ' kg']),
          h('td', { text: fKg(p.bestE.best.kg) + ' kg × ' + p.bestE.best.reps }), h('td', { cls: 'muted', text: fDate(p.bestE.d) }),
          h('td', { cls: 'n g-start' }, [h('b', { text: fKg(p.bestW.top) }), ' kg']), h('td', { cls: 'muted', text: fDate(p.bestW.d) })
        ]);
        var open = function () { openDetail(p.bw ? p.bw.wid : p.bestE.wid); };
        tr.addEventListener('click', open);
        tr.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') open(); });
        return tr;
      }))
    ]);
    pbody.appendChild(h('div', { cls: 'scroll-x' }, pt));
    psec.appendChild(h('summary', null, [h('span', { cls: 'ctitle' }, ['All-time ', h('b', { text: 'PRs' }), ' per exercise']), h('span', { cls: 'more-hint', text: pHint() })]));
    psec.appendChild(pbody);

    var gains = withE1.filter(function (x) { return x.change > 0; }), drops = withE1.filter(function (x) { return x.change < 0; });
    if (!withE1.length) return r.phrase + ' there are no strength sessions.';
    var b = withE1[0];
    var atBest = withE1.filter(function (x) { return x.pctBest >= 99.95; }).length;
    return r.phrase + ', **' + gains.length + '** exercises went up and **' + drops.length + '** went down in estimated 1RM. Biggest gain: **' + b.ex.name + '** ' +
      (b.change > 0 ? fPctKg(b) : 'no change') + ' to ' + fKg(b.current) + ' kg' + (b.best ? ' (' + fPctBest(b.pctBest) + ')' : '') + '. **' + atBest + '** of ' + withE1.length + ' are at their all-time best.';
  }

  function sessionTip(ex, se) {
    return [fDateLong(se.d), fKg(se.e1rm) + ' kg est. 1RM' + (se.prE ? ' · PR' : ''),
      fKg(se.best.kg) + ' kg × ' + se.best.reps + ' · best of ' + se.nSets + ' working set' + (se.nSets === 1 ? '' : 's') + (se.reliable ? ' · ' + ROLL + '-session avg ' + fKg(se.roll) + ' kg' : '')].concat(se.reliable ? (se.hiBest && se.hiE1rm > se.e1rm ? ['A ' + se.hiBest.reps + '-rep set estimated ' + fKg(se.hiE1rm) + ' kg; sets over ' + MAX_RELIABLE_REPS + ' reps are left out'] : []) : ['Only sets over ' + MAX_RELIABLE_REPS + ' reps: less reliable, left out of the average']);
  }

  function miniTrend(ex, r, w, hgt, best) {
    var se = ex.sessions.filter(function (x) { return inR(x.d, r.start, r.end) && fw(M.wById[x.wid]); });
    var svg = svgBox(w, hgt, ex.name + ' estimated 1RM trend');
    if (!se.length) return svg;
    var x = lin(r.start, r.end, 4, w - 4);
    var ext = niceExtent(se.map(function (q) { return q.e1rm; }).concat(se.map(function (q) { return q.roll; })).concat(best ? [best.e1rm] : []));
    var y = lin(ext[0], ext[1], hgt - 4, 4);
    if (best) svg.appendChild(s('line', { x1: 4, x2: w - 4, y1: y(best.e1rm), y2: y(best.e1rm), stroke: 'var(--text-muted)', 'stroke-dasharray': '3 3', opacity: 0.8 }));
    se.forEach(function (q) { svg.appendChild(s('circle', q.reliable ? { cx: x(q.d), cy: y(q.e1rm), r: 2.2, fill: 'var(--context)' } : { cx: x(q.d), cy: y(q.e1rm), r: 2, fill: 'var(--bg)', stroke: 'var(--context)', 'stroke-width': 1.2 })); });
    var relSe = se.filter(function (q) { return q.reliable; });
    // The rolling average reaches back before the range, so with only a few sessions in range it can fall while the
    // sessions rise (Leg Press, Dec 2026). Under ROLL sessions the line joins the sessions themselves instead.
    var few = relSe.length < ROLL;
    if (relSe.length > 1) svg.appendChild(s('path', { d: pathOf(relSe.map(function (q) { return [x(q.d), y(few ? q.e1rm : q.roll)]; })), fill: 'none', stroke: 'var(--good)', 'stroke-width': few ? 1.5 : 2, 'stroke-linejoin': 'round' }));
    se.filter(function (q) { return q.prE; }).forEach(function (q) { svg.appendChild(s('path', { d: diamond(x(q.d), y(q.e1rm), 4), fill: 'var(--good)', stroke: 'var(--bg)', 'stroke-width': 1 })); });
    return svg;
  }
  function miniStep(ex, r, w, hgt) {
    var se = ex.sessions.filter(function (x) { return inR(x.d, r.start, r.end) && fw(M.wById[x.wid]); });
    var svg = svgBox(w, hgt, ex.name + ' top set weight');
    if (!se.length) return svg;
    var lw = 46, x = lin(r.start, r.end, 4, w - lw);  // right margin holds the "170 kg" label or the PR tag
    var vals = se.map(function (q) { return q.top; }).concat([ex.maxTop]);
    var ext = topExtent(vals), y = lin(ext[0], ext[1], hgt - 4, 6);
    var pts = se.map(function (q) { return [x(q.d), y(q.top)]; });
    pts.push([x(Math.min(r.end, M.today)), y(se[se.length - 1].top)]);
    // Reference: dashed at the all-time heaviest top set, labelled with its weight. The boxed "PR" tag only
    // appears when a weight PR was set in this range, so it no longer shows on rows with no PRs.
    var py = y(ex.maxTop), prIn = se.filter(function (q) { return q.prW; });
    svg.appendChild(s('line', { x1: 4, x2: w - lw, y1: py, y2: py, stroke: 'var(--rule)', 'stroke-dasharray': '3 3' }));
    svg.appendChild(s('path', { d: pathOf(pts, true), fill: 'none', stroke: 'var(--text-muted)', 'stroke-width': 1.6 }));
    var bx = w - lw + 4;
    if (prIn.length) {
      svg.appendChild(s('rect', { x: bx, y: py - 8, width: 27, height: 16, rx: 2, fill: 'var(--bg)', stroke: 'var(--good-text)' }));
      svg.appendChild(s('text', { x: bx + 13.5, y: py + 4, 'text-anchor': 'middle', text: 'PR', style: 'fill:var(--good-text);font-weight:700;font-size:11px' }));
    } else {
      svg.appendChild(s('text', { x: bx, y: py + 3.5, text: fKg(ex.maxTop) + ' kg', style: 'font-size:11px' }));
    }
    var hit = s('rect', { cls: 'hit', x: 0, y: 0, width: w, height: hgt });
    interact(hit, function () { var l = se[se.length - 1]; return ['Top set weight · latest ' + fDate(l.d), fKg(l.top) + ' kg', 'All-time heaviest: ' + fKg(ex.maxTop) + ' kg', prIn.length ? prIn.length + ' weight PR' + (prIn.length === 1 ? '' : 's') + ' in this range' : 'No weight PR in this range']; });
    svg.appendChild(hit);
    return svg;
  }
  function exerciseDetail(host, ex, r) {
    if (!ex) return;
    var se = ex.sessions.filter(function (x) { return inR(x.d, r.start, r.end) && fw(M.wById[x.wid]); });
    var it = exInRange(ex, r);
    var head = h('div', { cls: 'kpis ex-kpis' }, [
      kpi('Est. 1RM (latest)', it ? fKg(it.current) : '—', 'kg', h('div', null, [it && it.change !== null ? h('div', { cls: 'delta ' + (it.change > 0 ? 'up' : it.change < 0 ? 'down' : '') , text: it.change === 0 ? 'no change' : (it.change > 0 ? '▲' : '▼') + fKg(Math.abs(it.change)) + ' kg vs start of range' }) : h('div', { cls: 'delta', text: ' ' }),
        it && it.best ? h('div', { cls: 'delta' + (it.pctBest >= 99.95 ? ' up' : ''), text: fPctBest(it.pctBest) + ' (' + fKg(it.best.e1rm) + ' kg)', title: 'All-time best set on ' + fDateLong(it.best.d) }) : null])),
      kpi('Top weight (all-time)', fKg(ex.maxTop), 'kg', h('div', { cls: 'delta', text: ex.equip || ' ' })),
      kpi('Sessions in range', f0(se.length), null, h('div', { cls: 'delta', text: ex.sessions.length + ' all-time' })),
      kpi('PRs in range', f0(it ? it.prs : 0), null, h('div', { cls: 'delta', text: ex.muscle }))
    ]);
    var left = h('div'), right = h('div');
    append(host, [h('div', { cls: 'ex-cell' }, [exIcon(ex, 40), h('div', null, [h('div', { cls: 'ex-name', style: 'font-size:16px', text: ex.name }), h('div', { cls: 'ex-sub', text: ex.muscle + (ex.secondary && ex.secondary.length ? ' · also ' + ex.secondary.join(', ') : '') })])]), head, h('div', { cls: 'ex-detail-grid' }, [left, right])]);
    append(left, legend([{ color: 'var(--context)', label: 'Session est. 1RM' }, { shape: 'line', color: 'var(--good)', label: ROLL + '-session avg' }, { shape: 'ring', color: 'var(--context)', label: 'Only sets over ' + MAX_RELIABLE_REPS + ' reps (not in avg)' }, { shape: 'diamond', color: 'var(--good)', label: 'PR' }, { shape: 'dash', color: 'var(--text-muted)', label: 'All-time best' }, '· click a point for the workout']));
    var w = widthOf(left, 700);
    if (!se.length) { left.appendChild(h('p', { cls: 'note', text: 'No sessions of this exercise in the selected range.' })); }
    else {
      var pad = { l: 34, r: 40, t: 10, b: 20 };
      var H1 = 200, H2 = 90;
      var x = lin(r.start, r.end, pad.l, w - pad.r);
      // e1RM panel
      var bestE = it && it.best ? it.best.e1rm : null;
      var ext = niceExtent(se.map(function (q) { return q.e1rm; }).concat(se.map(function (q) { return q.roll; })).concat(bestE ? [bestE] : []));
      var y = lin(ext[0], ext[1], H1 - pad.b, pad.t);
      var svg = svgBox(w, H1, ex.name + ' estimated 1RM per session with rolling average and PRs');
      if (bestE) {
        svg.appendChild(s('line', { x1: pad.l, x2: w - pad.r, y1: y(bestE), y2: y(bestE), stroke: 'var(--text-muted)', 'stroke-dasharray': '4 3', opacity: 0.8 }));
        svg.appendChild(s('text', { x: w - pad.r + 4, y: y(bestE) - 3, text: 'Best', style: 'font-size:11px' }));
        svg.appendChild(s('text', { x: w - pad.r + 4, y: y(bestE) + 9, text: fKg(bestE), style: 'font-size:11px' }));
      }
      niceTicks(ext[0], ext[1], 3).filter(function (v, i, a) { return a.length < 3 || y(v) >= pad.t + 12; }).forEach(function (v) {  // keep clear of the KG unit
        svg.appendChild(s('text', { x: pad.l - 6, y: y(v) + 3, 'text-anchor': 'end', text: fKg(v) }));
      });
      svg.appendChild(s('text', { x: 0, y: pad.t, text: 'KG' }));
      xAxis(svg, x, r.start, r.end, H1 - pad.b, w);
      se.forEach(function (q) {
        var c = s('circle', q.reliable ? { cx: x(q.d), cy: y(q.e1rm), r: 4, fill: 'var(--context)' } : { cx: x(q.d), cy: y(q.e1rm), r: 3.5, fill: 'var(--bg)', stroke: 'var(--context)', 'stroke-width': 2 });
        svg.appendChild(c);
      });
      var relSe = se.filter(function (q) { return q.reliable; });
      // The rolling average reaches back before the range, so with only a few sessions in range it can fall while the
    // sessions rise (Leg Press, Dec 2026). Under ROLL sessions the line joins the sessions themselves instead.
    var few = relSe.length < ROLL;
    if (relSe.length > 1) svg.appendChild(s('path', { d: pathOf(relSe.map(function (q) { return [x(q.d), y(few ? q.e1rm : q.roll)]; })), fill: 'none', stroke: 'var(--good)', 'stroke-width': few ? 1.5 : 2, 'stroke-linejoin': 'round' }));
      var last = se[se.length - 1], lastRel = relSe.length ? relSe[relSe.length - 1] : last;
      svg.appendChild(s('text', { x: x(lastRel.d) + 8, y: y(lastRel.roll) + 4, text: fKg(Math.round(lastRel.roll * 10) / 10), style: 'fill:var(--good-text);font-size:11px;font-weight:700' }));
      var prs = se.filter(function (q) { return q.prE; });
      prs.forEach(function (q, i) {
        svg.appendChild(s('path', { d: diamond(x(q.d), y(q.e1rm), 6), fill: 'var(--good)', stroke: 'var(--bg)', 'stroke-width': 2 }));
        if (i === prs.length - 1) svg.appendChild(s('text', { x: x(q.d), y: y(q.e1rm) - 10, 'text-anchor': 'middle', text: 'PR ' + fKg(q.e1rm), style: 'fill:var(--good-text);font-weight:700' }));
      });
      se.forEach(function (q) {
        var hit = s('circle', { cls: 'hit', cx: x(q.d), cy: y(q.e1rm), r: 10 });
        interact(hit, function () { return sessionTip(ex, q); }, function () { openDetail(q.wid); }, fDate(q.d) + ' ' + fKg(q.e1rm) + ' kg');
        svg.appendChild(hit);
      });
      left.appendChild(svg);
      // top weight step panel, shared x
      left.appendChild(legend(['Top set weight (kg)', { shape: 'line', color: 'var(--text-muted)', label: 'Step' }]));
      var ext2 = topExtent(se.map(function (q) { return q.top; }).concat([ex.maxTop]));
      var y2 = lin(ext2[0], ext2[1], H2 - pad.b, pad.t);
      var svg2 = svgBox(w, H2, ex.name + ' top set weight per session');
      xAxis(svg2, x, r.start, r.end, H2 - pad.b, w);
      var py = y2(ex.maxTop);
      svg2.appendChild(s('line', { x1: pad.l, x2: w - pad.r, y1: py, y2: py, stroke: 'var(--rule)', 'stroke-dasharray': '3 3' }));
      var pts = se.map(function (q) { return [x(q.d), y2(q.top)]; });
      pts.push([x(Math.min(r.end, M.today)), y2(last.top)]);
      svg2.appendChild(s('path', { d: pathOf(pts, true), fill: 'none', stroke: 'var(--text-muted)', 'stroke-width': 2 }));
      svg2.appendChild(s('rect', { x: w - pad.r + 4, y: py - 9, width: 42, height: 18, rx: 2, fill: 'var(--bg)', stroke: 'var(--good-text)' }));
      svg2.appendChild(s('text', { x: w - pad.r + 25, y: py + 4, 'text-anchor': 'middle', text: 'PR ' + fKg(ex.maxTop), style: 'fill:var(--good-text);font-weight:700;font-size:11px' }));
      niceTicks(ext2[0], ext2[1], 2).forEach(function (v) {
        svg2.appendChild(s('text', { x: pad.l - 6, y: y2(v) + 3, 'text-anchor': 'end', text: fKg(v) }));
      });
      se.forEach(function (q) {
        var hit = s('circle', { cls: 'hit', cx: x(q.d), cy: y2(q.top), r: 8 });
        interact(hit, function () { return [fDateLong(q.d), fKg(q.top) + ' kg top set' + (q.prW ? ' · weight PR' : ''), 'All-time heaviest ' + fKg(ex.maxTop) + ' kg']; }, function () { openDetail(q.wid); });
        svg2.appendChild(hit);
      });
      left.appendChild(svg2);
    }
    // PR history (right)
    right.appendChild(h('h4', { cls: 'csub', style: 'margin-top:0', text: 'PR history (est. 1RM)' }));
    var prsAll = ex.sessions.filter(function (q) { return q.prE; }).slice().reverse();
    if (!prsAll.length) right.appendChild(h('p', { cls: 'note', text: 'No PRs yet. The first session is the baseline.' }));
    else right.appendChild(h('table', { cls: 'data roomy' }, [
      h('thead', null, h('tr', null, [h('th', { text: 'Date' }), h('th', { text: 'Set' }), h('th', { cls: 'n', text: 'Est. 1RM' })])),
      h('tbody', null, prsAll.slice(0, 12).map(function (q) {
        var tr = h('tr', { cls: 'click', tabindex: '0' }, [h('td', { text: fDate(q.d) }), h('td', { text: fKg(q.best.kg) + ' × ' + q.best.reps }), h('td', { cls: 'n' }, [fKg(q.e1rm) + ' ', h('span', { cls: 'pr-tag', text: 'PR' })])]);
        tr.addEventListener('click', function () { openDetail(q.wid); });
        tr.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') openDetail(q.wid); });
        return tr;
      }))
    ]));
    if (prsAll.length > 12) right.appendChild(h('p', { cls: 'note', text: '+ ' + (prsAll.length - 12) + ' earlier PRs' }));
  }

  // ======================================================================== CONSISTENCY (Q2)
  function weekLegend() {
    return legend([{ color: 'var(--bad)', label: 'Missed (<3)' }, { color: 'var(--good)', label: 'On target (3)' }, { shape: 'star', color: 'var(--good-text)', label: 'Stretch (4+)' }]);
  }
  // One week grid shared by the training-days calendar and the workouts-per-week bars, so each week reads
  // straight down from its seven days to its bar. Columns are capped in width (52px) so short ranges stay readable;
  // long ranges get a minimum width and the two charts scroll sideways together.
  function weekGrid(r, w) {
    var w0 = weekStart(r.start), nW = Math.floor((weekStart(r.end) - w0) / 7) + 1, labelW = 34, padR = 80;  // room for "Stretch 4" at 12px
    // Columns up to 80px so a short range fills the full-width section; cells widen (to 46px) but stay 34px tall.
    var slot = Math.max(14, Math.min(80, Math.floor((w - labelW - padR) / nW)));
    var cell = Math.min(46, slot - 3);
    return { w0: w0, nW: nW, labelW: labelW, padR: padR, slot: slot, cell: cell, cellH: Math.min(34, cell), W: labelW + nW * slot + padR };
  }
  function weeklyBars(r, w, hgt, grid) {
    var weeks = weeksIn(r.start, r.end, true);  // the weekly target is about all training, so ignore the focus filter
    var pad = grid ? { l: grid.labelW, r: grid.padR, t: 16, b: 20 } : { l: 4, r: 80, t: 16, b: 20 };  // 80: room for "STRETCH 4"
    if (grid) w = grid.W;
    var maxN = Math.max(5, Math.max.apply(null, weeks.map(function (k) { return k.n; })));
    var y = lin(0, maxN, hgt - pad.b, pad.t);
    var slot = grid ? grid.slot : (w - pad.l - pad.r) / weeks.length, bw = grid ? grid.cell : Math.max(2, Math.min(22, slot - 2));
    var svg = svgBox(w, hgt, 'Workouts per week. ' + weeks.filter(function (k) { return !k.partial && k.n >= TARGET; }).length + ' of ' + weeks.filter(function (k) { return !k.partial; }).length + ' complete weeks on target.');
    var xr = function (i) { return pad.l + slot * i + (slot - bw) / 2; };
    // reference lines
    [[TARGET, 'Target 3', 'var(--text-muted)', 1], [STRETCH, 'Stretch 4', 'var(--context)', 1]].forEach(function (ref) {
      var yy = y(ref[0]);
      svg.appendChild(s('line', { x1: pad.l, x2: w - pad.r + 4, y1: yy, y2: yy, stroke: ref[2], 'stroke-dasharray': '4 3', 'stroke-width': ref[3] }));
      svg.appendChild(s('text', { x: w - pad.r + 8, y: yy + 4, text: ref[1], style: 'font-size:12px' }));
    });
    svg.appendChild(s('line', { x1: pad.l, x2: w - pad.r + 4, y1: y(0), y2: y(0), stroke: 'var(--rule)' }));
    weeks.forEach(function (k, i) {
      var st = weekStatus(k.n), x0 = xr(i);
      var color = st === 'missed' ? 'var(--bad)' : 'var(--good)';
      // One block per workout, stacked oldest at the bottom with a thin gap, so each block can open its own
      // workout. The whole bar still reads as the week's count; only the top block has rounded corners.
      var weekLine = function () { return (k.partial ? 'Partial week' : st === 'missed' ? 'Missed target' : st === 'on' ? 'On target' : 'Stretch goal ★') + ' · ' + k.n + ' workout' + (k.n === 1 ? '' : 's'); };
      k.list.forEach(function (q, j) {
        var top = y(j + 1) + (j < k.n - 1 ? 1.5 : 0), bot = y(j);
        if (k.partial) svg.appendChild(s('path', { d: j === k.n - 1 ? barPath(x0 + 0.75, bw - 1.5, bot - 0.75, top + 0.75) : 'M' + (x0 + 0.75) + ',' + (bot - 0.75) + 'V' + (top + 0.75) + 'H' + (x0 + bw - 0.75) + 'V' + (bot - 0.75) + 'Z', fill: 'none', stroke: 'var(--text-muted)', 'stroke-width': 1.5 }));
        else svg.appendChild(j === k.n - 1 ? s('path', { d: barPath(x0, bw, bot, top), fill: color }) : s('rect', { x: x0, y: top, width: bw, height: bot - top, fill: color }));
      });
      if (!k.n && !k.partial) svg.appendChild(s('rect', { x: x0, y: y(0) - 2, width: bw, height: 2, fill: 'var(--bad)' }));
      if (st === 'stretch' && !k.partial) svg.appendChild(s('text', { x: x0 + bw / 2, y: y(k.n) - 3, 'text-anchor': 'middle', text: '★', style: 'fill:var(--good-text);font-size:10px' }));
      // empty space above the bar: the week summary, no click
      var hit = s('rect', { cls: 'hit', x: pad.l + slot * i, y: pad.t - 10, width: slot, height: Math.max(0, y(k.n) - pad.t + 10) });
      interact(hit, function () {
        return ['Week of ' + fDate(k.start) + (k.partial ? ' (in progress)' : ''), k.n + ' workout' + (k.n === 1 ? '' : 's'),
          (k.partial ? 'Partial week · ' : st === 'missed' ? 'Missed target · ' : st === 'on' ? 'On target · ' : 'Stretch goal ★ · ') + k.list.map(function (w2) { return DOW[dow(w2.d)]; }).join(', ')];
      }, null, 'Week of ' + fDate(k.start) + ', ' + k.n + ' workouts');
      hit.style.cursor = 'default';
      svg.appendChild(hit);
      k.list.forEach(function (q, j) {
        var bh = s('rect', { cls: 'hit', x: pad.l + slot * i, y: y(j + 1), width: slot, height: y(j) - y(j + 1) });
        interact(bh, function () {
          return ['Week of ' + fDate(k.start) + ' · workout ' + (j + 1) + ' of ' + k.n, fDateLong(q.d), q.focus + ' · ' + fTime(q.start) + ' · ' + f0(q.dur) + ' min · ' + q.workingSets + ' working sets', weekLine()];
        }, function () { openDetail(q.id); }, fDate(q.d) + ', ' + q.focus + ', workout ' + (j + 1) + ' of ' + k.n + ' in the week');
        svg.appendChild(bh);
      });
    });
    // month labels
    var lastM = -1;
    weeks.forEach(function (k, i) {
      var m = new Date((k.start + 3) * 864e5).getUTCMonth();
      if (m !== lastM && (i > 0 || weeks.length < 6)) {
        if (weeks.length <= 10 || i === 0 || m % (weeks.length > 40 ? 2 : 1) === 0) svg.appendChild(s('text', { x: xr(i), y: hgt - 6, text: MON[m] }));
      }
      lastM = m;
    });
    return svg;
  }

  function viewConsistency(r) {
    var weeks = weeksIn(r.start, r.end, true), complete = weeks.filter(function (k) { return !k.partial; });
    var on = complete.filter(function (k) { return k.n >= TARGET; }).length, stretch = complete.filter(function (k) { return k.n >= STRETCH; }).length;
    var st = streaks();
    // Weeks on target and streaks sit in one strip across the top (it used to be a 300px right column that left
    // a third of the page empty beside the weekly bars); the calendar and bars then get the full width.
    var unit = function (n) { return n === 1 ? 'wk' : 'wks'; };
    els.view.appendChild(chartTitle('Q2', 'Am I ', 'consistent', '? Weeks on target'));
    els.view.appendChild(h('div', { cls: 'cons-strip' }, [
      h('div', { cls: 'cs-item cs-ring' }, [ring(on, complete.length - on, 84), h('div', null, [
        h('div', { cls: 'lbl', text: 'Weeks with 3+ workouts' }),
        h('div', { cls: 'big' }, [String(on), h('span', { cls: 'unit', text: '/ ' + complete.length })]),
        legend([{ color: 'var(--good)', label: 'On target' }, { color: 'var(--bad)', label: 'Missed' }, { shape: 'star', color: 'var(--good-text)', label: stretch + ' stretch (4+)' }])])]),
      h('div', { cls: 'cs-item' }, [h('div', { cls: 'lbl', text: 'Current streak' }), h('div', { cls: 'big' }, [String(st.current), h('span', { cls: 'unit', text: unit(st.current) })])]),
      h('div', { cls: 'cs-item' }, [h('div', { cls: 'lbl', text: 'Longest streak' }), h('div', { cls: 'big' }, [String(st.longest), h('span', { cls: 'unit', text: unit(st.longest) })])]),
      h('p', { cls: 'note cs-note', text: 'Streaks count consecutive weeks with 3+ workouts (Mon–Sun), across all data since Aug 2025. The week in progress can add to a streak but never breaks it.' })
    ]));

    var left = h('div');
    els.view.appendChild(left);
    left.appendChild(chartTitle('Q2', 'Am I ', 'consistent', '? Training days'));
    left.appendChild(calendarLegend());
    // calendar and weekly bars share one week grid (and one sideways scroller when the range is long)
    var calHost = h('div', { cls: 'scroll-x' });
    left.appendChild(calHost);
    var grid = weekGrid(r, widthOf(left));
    calHost.appendChild(calendar(r, null, grid));
    calHost.appendChild(h('div', { cls: 'sticky-l' }, [chartTitle('Q2', 'Am I ', 'consistent', '? Workouts per week'), weekLegend()]));
    calHost.appendChild(weeklyBars(r, null, 190, grid));
    if (state.focus !== 'all') left.appendChild(h('p', { cls: 'note', text: 'The weekly target counts every workout, so the weekly bars, the weeks on target and the streaks ignore the ' + state.focus + ' filter. The calendar and the time-of-day charts show ' + state.focus + ' workouts only.' }));

    var tod = timeOfDay(r);

    var pw = complete.length ? (weeks.reduce(function (a, k) { return a + (k.partial ? 0 : k.n); }, 0) / complete.length) : 0;
    return r.phrase.replace(/ \([^)]*workouts only\)$/, '') + ' you hit the target in **' + on + ' of ' + complete.length + '** complete weeks (' + f1(pw) + ' workouts/week). Current streak **' + st.current + ' week' + (st.current === 1 ? '' : 's') + '**; longest **' + st.longest + '**.' +
      (tod ? ' ' + tod : '');
  }

  // ---------------------------------------------------------------- time of day ("When do I train?")
  // Follows the focus filter (it's about the workouts themselves, not the weekly target).
  function fClock(hour) { var hh = Math.floor(hour) % 24, mm = Math.round((hour - Math.floor(hour)) * 60); if (mm === 60) { hh = (hh + 1) % 24; mm = 0; } return fTime('0000-00-00 ' + (hh < 10 ? '0' : '') + hh + ':' + (mm < 10 ? '0' : '') + mm); }
  function fHour(hh) { hh = ((hh % 24) + 24) % 24; return hh === 0 ? '12 am' : hh === 12 ? '12 pm' : hh < 12 ? hh + ' am' : (hh - 12) + ' pm'; }
  function median(vals) { if (!vals.length) return null; var v = vals.slice().sort(function (a, b) { return a - b; }), m = Math.floor(v.length / 2); return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; }
  function quantile(vals, q) { var v = vals.slice().sort(function (a, b) { return a - b; }); if (!v.length) return null; var i = (v.length - 1) * q, lo = Math.floor(i); return v[lo] + (v[Math.min(lo + 1, v.length - 1)] - v[lo]) * (i - lo); }
  // hours past 4 am, so evening-to-early-morning sessions sort after the evening rather than before breakfast
  function dayHour(hour) { return hour < 4 ? hour + 24 : hour; }
  function slotStats(list) {
    var out = {};
    SLOTS.forEach(function (sl) { out[sl.id] = { slot: sl, n: 0, dur: 0, nd: 0, sets: 0, list: [] }; });
    list.forEach(function (w) { var o = out[w.slot.id]; o.n++; o.sets += w.workingSets; o.list.push(w); if (w.dur !== null) { o.dur += w.dur; o.nd++; } });
    return out;
  }

  function timeOfDay(r) {
    var ws = workoutsIn(r.start, r.end), prevWs = r.hasPrev ? workoutsIn(r.prevStart, r.prevEnd) : null;
    var sec = h('section', { cls: 'tod' });
    els.view.appendChild(sec);
    sec.appendChild(chartTitle('Q2', 'When do I ', 'train', '?'));
    sec.appendChild(h('p', { cls: 'note', style: 'margin-top:0', text: 'Workout start times (Sydney time), grouped into ' + SLOTS.map(function (sl) { return sl.label + ' ' + sl.range; }).join(', ') + '.' }));
    if (!ws.length) { sec.appendChild(h('p', { cls: 'note', text: 'No workouts in this range.' })); return null; }

    var cur = slotStats(ws), prev = prevWs ? slotStats(prevWs) : null;
    var hours = ws.map(function (w) { return dayHour(w.hour); });
    var med = median(hours), q1 = quantile(hours, 0.25), q3 = quantile(hours, 0.75);
    var top = SLOTS.map(function (sl) { return cur[sl.id]; }).sort(function (a, b) { return b.n - a.n; })[0];

    // Two views of the same start times: when, over the range (timeline), and which weekday and slot (matrix).
    // The matrix's bottom row holds each slot's total against the prior period, so no separate slot chart.
    var grid = h('div', { cls: 'grid-tod' }), left = h('div'), right = h('div');
    grid.appendChild(left); grid.appendChild(right);
    sec.appendChild(grid);

    left.appendChild(h('h4', { cls: 'csub', text: 'Start time of every workout' }));
    left.appendChild(legend([{ color: 'var(--good)', label: 'Workout (click to open)' }, { shape: 'line', color: 'var(--text-muted)', label: 'Median start' }, { shape: 'sq', color: 'var(--ramp-1)', label: 'Middle half of starts' }]));
    left.appendChild(startTimeline(r, ws, widthOf(left), med, q1, q3));

    right.appendChild(h('h4', { cls: 'csub', text: 'Which days, at which time?' }));
    right.appendChild(legend(['Workouts', 'Fewer', { shape: 'sq', color: 'var(--ramp-1)', label: '' }, { shape: 'sq', color: 'var(--ramp-2)', label: '' }, { shape: 'sq', color: 'var(--ramp-3)', label: 'More' }, { shape: 'sq', outline: true, label: 'None' }]));
    right.appendChild(dayTimeMatrix(ws, widthOf(right, 360), cur, prev, prevWs ? prevWs.length : 0, r));

    var share = Math.round(top.n / ws.length * 100);
    return 'Most workouts start at **' + top.slot.label.toLowerCase() + '** (' + share + '%), and the median start is **' + fClock(med) + '**.';
  }

  // Every workout as a dot (date x start time) over the slot bands, the median start as a line, and the
  // middle half of starts as a bracket in the right margin (it replaces the old by-hour histogram).
  function startTimeline(r, ws, w, med, q1, q3) {
    // Wide: slot names sit in the left margin, beside the hour ticks. Narrow: inside the plot, with a halo so the
    // median line and dots can't run through them (on phones "Lunch" used to collide with the median line).
    var wide = w >= 560;
    var pad = { l: wide ? 118 : 46, r: w < 480 ? 70 : 100, t: 8, b: 22 }, hgt = 270;
    var hrs = ws.map(function (q) { return dayHour(q.hour); });
    var y0 = Math.min(6, Math.floor(Math.min.apply(null, hrs))), y1 = Math.max(22, Math.ceil(Math.max.apply(null, hrs)) + 1);
    var y = lin(y0, y1, pad.t, hgt - pad.b), x = lin(r.start - 0.5, r.end + 0.5, pad.l, w - pad.r);
    var svg = svgBox(w, hgt, 'Start time of each workout. Median start ' + fClock(med) + ', middle half ' + fClock(q1) + ' to ' + fClock(q3) + '.');
    // slot bands: alternate bg / band, labelled on the left inside the plot
    var bandLabels = [];
    SLOTS.forEach(function (sl, i) {
      var a = Math.max(sl.from, y0), b = Math.min(sl.to, y1);
      if (b <= a) return;
      if (i % 2 === 0) svg.appendChild(s('rect', { x: pad.l, y: y(a), width: w - pad.l - pad.r, height: y(b) - y(a), fill: 'var(--bg-band)' }));
      if (wide) {
        svg.appendChild(s('line', { x1: 0, x2: pad.l - 48, y1: y(a), y2: y(a), stroke: 'var(--rule)' }));
        svg.appendChild(s('text', { x: 0, y: y(a) + 15, text: sl.label, style: 'font-size:12px;fill:var(--text)' }));
        svg.appendChild(s('text', { x: 0, y: y(a) + 30, text: sl.range, style: 'font-size:11px' }));
      } else bandLabels.push(s('text', { x: pad.l + 4, y: Math.abs(y(med) - (y(a) + 10)) < 10 ? y(med) + 15 : y(a) + 14, text: sl.label, style: 'font-size:12px;paint-order:stroke;stroke-width:4px;stroke-linejoin:round;stroke:' + (i % 2 === 0 ? 'var(--bg-band)' : 'var(--bg)') }));
    });
    for (var t = Math.ceil(y0 / 3) * 3; t <= y1; t += 3) svg.appendChild(s('text', { x: pad.l - 6, y: y(t) + 4, 'text-anchor': 'end', text: fHour(t) }));
    // median line, then the narrow-layout slot names on top of it
    svg.appendChild(s('line', { x1: pad.l, x2: w - pad.r, y1: y(med), y2: y(med), stroke: 'var(--text-muted)', 'stroke-dasharray': '4 3' }));
    bandLabels.forEach(function (t) { svg.appendChild(t); });
    xAxis(svg, x, r.start, r.end, hgt - pad.b, w - pad.r);
    // dots
    ws.forEach(function (q) {
      var c = s('circle', { cx: x(q.d), cy: y(dayHour(q.hour)), r: 3.5, fill: 'var(--good)', 'fill-opacity': 0.7, stroke: 'var(--bg)', 'stroke-width': 0.8 });
      svg.appendChild(c);
      interact(c, function () { return [fDateLong(q.d) + ' · ' + q.focus, 'Started ' + fTime(q.start), q.slot.label + ' · ' + f0(q.dur) + ' min · ' + q.workingSets + ' working sets']; },
        function () { openDetail(q.id); }, fDate(q.d) + ', started ' + fTime(q.start));
    });
    // margin: middle-half bracket with the median marked and labelled
    var bx = w - pad.r + 8;
    svg.appendChild(s('rect', { x: bx, y: y(q1), width: 6, height: Math.max(2, y(q3) - y(q1)), rx: 2, fill: 'var(--ramp-1)' }));
    svg.appendChild(s('line', { x1: bx - 3, x2: bx + 9, y1: y(med), y2: y(med), stroke: 'var(--text)', 'stroke-width': 2 }));
    svg.appendChild(s('text', { x: bx + 13, y: y(med) - 4, text: 'Median', style: 'font-size:12px' }));
    svg.appendChild(s('text', { x: bx + 13, y: y(med) + 11, text: fClock(med), style: 'fill:var(--text);font-weight:700;font-size:12px' }));
    var mh = s('rect', { cls: 'hit', x: bx - 4, y: y(q1) - 4, width: pad.r - 4, height: y(q3) - y(q1) + 8 });
    interact(mh, function () { return ['Start times in range', 'Median ' + fClock(med), 'Middle half ' + fClock(q1) + ' – ' + fClock(q3)]; }, null, 'Median start ' + fClock(med));
    svg.appendChild(mh);
    return svg;
  }

  // Weekday x slot counts, with workouts per weekday as bars on the right and a bottom row that totals each
  // slot against the prior period (the job the separate slot bars used to do).
  function dayTimeMatrix(ws, w, cur, prev, prevTotal, r) {
    var cells = {}, perDay = [0, 0, 0, 0, 0, 0, 0];
    ws.forEach(function (q) { var k = dow(q.d) + '|' + q.slot.id; (cells[k] = cells[k] || []).push(q); perDay[dow(q.d)]++; });
    var bins = terciles(Object.keys(cells).map(function (k) { return cells[k].length; }));
    var labelW = 40, barW = Math.min(110, Math.max(56, w * 0.2)), gap = 3;
    var cw = Math.max(46, Math.min(96, Math.floor((w - labelW - barW - 12) / SLOTS.length) - gap)), ch = 26, totH = 38;
    var W = labelW + SLOTS.length * (cw + gap) + 12 + barW, gridB = 18 + 7 * (ch + gap), H = gridB + 8 + totH;
    var svg = svgBox(W, H, 'Workouts by weekday and time of day, with totals per time of day');
    SLOTS.forEach(function (sl, j) { svg.appendChild(s('text', { x: labelW + j * (cw + gap) + cw / 2, y: 12, 'text-anchor': 'middle', text: sl.label, style: 'font-size:12px' })); });
    var maxD = Math.max.apply(null, perDay.concat([1])), bx = labelW + SLOTS.length * (cw + gap) + 12;
    DOW.forEach(function (dl, i) {
      var y0 = 18 + i * (ch + gap);
      svg.appendChild(s('text', { x: 0, y: y0 + ch / 2, 'dominant-baseline': 'central', text: dl, style: 'font-size:12px' }));
      SLOTS.forEach(function (sl, j) {
        var list = cells[i + '|' + sl.id] || [], x0 = labelW + j * (cw + gap);
        if (!list.length) { svg.appendChild(s('rect', { x: x0 + 0.5, y: y0 + 0.5, width: cw - 1, height: ch - 1, rx: 3, fill: 'none', stroke: 'var(--rule)' })); return; }
        var n = list.length, step = n <= bins[0] ? 1 : n <= bins[1] ? 2 : 3;
        var rc = s('rect', { x: x0, y: y0, width: cw, height: ch, rx: 3, fill: 'var(--ramp-' + step + ')' });
        svg.appendChild(rc);
        svg.appendChild(s('text', { x: x0 + cw / 2, y: y0 + ch / 2, 'text-anchor': 'middle', 'dominant-baseline': 'central', text: n, style: 'pointer-events:none;font-size:12px;fill:var(--ramp-' + step + '-text)' }));
        var mh = median(list.map(function (q) { return dayHour(q.hour); }));
        interact(rc, function () { return [DOW[i] + ' · ' + sl.label, n + ' workout' + (n === 1 ? '' : 's'), 'Median start ' + fClock(mh) + ' · ' + Math.round(n / perDay[i] * 100) + '% of ' + DOW[i] + ' workouts']; },
          function () { openPicker(DOW[i] + ' · ' + sl.label, n + ' workout' + (n === 1 ? '' : 's') + ', ' + sl.range, list); }, DOW[i] + ' ' + sl.label + ', ' + (n === 1 ? '1 workout. Opens it.' : n + ' workouts. Opens a list of them.'));
      });
      var len = perDay[i] / maxD * (barW - 26);
      if (perDay[i]) svg.appendChild(s('path', { d: hbar(bx, len, y0 + 6, ch - 12, true), fill: 'var(--context)' }));
      svg.appendChild(s('text', { x: bx + len + 4, y: y0 + ch / 2, 'dominant-baseline': 'central', text: perDay[i], style: 'font-size:12px' }));
    });
    // totals row: this period's count per slot, its share, and the prior period's count
    var ty = gridB + 8, total = ws.length;
    svg.appendChild(s('line', { x1: labelW, x2: labelW + SLOTS.length * (cw + gap) - gap, y1: ty - 4, y2: ty - 4, stroke: 'var(--rule)' }));
    svg.appendChild(s('text', { x: 0, y: ty + 12, text: 'Total', style: 'fill:var(--text);font-weight:700;font-size:12px' }));
    SLOTS.forEach(function (sl, j) {
      var c = cur[sl.id], p = prev ? prev[sl.id] : null, cx = labelW + j * (cw + gap) + cw / 2;
      svg.appendChild(s('text', { x: cx, y: ty + 12, 'text-anchor': 'middle', text: c.n + ' · ' + (total ? Math.round(c.n / total * 100) : 0) + '%', style: 'fill:var(--text);font-weight:700;font-size:12px' }));
      if (p) {
        svg.appendChild(s('text', { x: cx, y: ty + 28, 'text-anchor': 'middle', text: 'was ' + p.n }));
      }
      var hit = s('rect', { cls: 'hit', x: cx - cw / 2, y: ty - 2, width: cw, height: totH });
      interact(hit, function () {
        return [sl.label + ' · ' + sl.range, c.n + ' workout' + (c.n === 1 ? '' : 's') + ' (' + (total ? Math.round(c.n / total * 100) : 0) + '%)',
          c.n ? 'Avg ' + f0(c.nd ? c.dur / c.nd : null) + ' min, ' + f0(c.sets / c.n) + ' working sets' : null,
          p ? 'Prior ' + fWeeks(r.weeks) + ': ' + p.n + ' (' + (prevTotal ? Math.round(p.n / prevTotal * 100) : 0) + '%)' : null];
      }, c.list.length ? function () { openPicker(sl.label + ' · all weekdays', c.n + ' workout' + (c.n === 1 ? '' : 's') + ', ' + sl.range, c.list); } : null, sl.label + ' total, ' + c.n + ' workouts' + (p ? ', prior period ' + p.n : ''));
      svg.appendChild(hit);
    });
    svg.appendChild(s('text', { x: bx, y: ty + 12, text: total + ' workouts', style: 'fill:var(--text);font-weight:700;font-size:12px' }));
    if (prev) svg.appendChild(s('text', { x: bx, y: ty + 28, text: 'was ' + prevTotal }));
    return svg;
  }

  function dayData() {
    var byDay = {};
    M.workouts.forEach(function (w) { if (!fw(w)) return; var o = byDay[w.d] || (byDay[w.d] = { sets: 0, list: [] }); o.sets += w.workingSets; o.list.push(w); });
    return byDay;
  }
  // three ramp steps split at the terciles of the values shown, so each step is used
  function terciles(vals) {
    vals = vals.filter(function (v) { return v > 0; }).sort(function (a, b) { return a - b; });
    if (!vals.length) return [1, 2];
    return [vals[Math.floor((vals.length - 1) / 3)], vals[Math.floor((vals.length - 1) * 2 / 3)]];
  }
  function rampColor(v, bins) {
    return v <= bins[0] ? 'var(--ramp-1)' : v <= bins[1] ? 'var(--ramp-2)' : 'var(--ramp-3)';
  }
  function calendarLegend() {
    return legend(['Working sets per day', 'Fewer', { shape: 'sq', color: 'var(--ramp-1)', label: '' }, { shape: 'sq', color: 'var(--ramp-2)', label: '' }, { shape: 'sq', color: 'var(--ramp-3)', label: 'More' }, { shape: 'sq', outline: true, label: 'Rest day' }, '· click a day for the workout']);
  }
  function calendar(r, w, grid) {
    var byDay = dayData();
    var g = grid || weekGrid(r, w);
    var w0 = g.w0, nW = g.nW, labelW = g.labelW, cell = g.cell, cellH = g.cellH || g.cell, gap = 3;
    var bins = terciles(Object.keys(byDay).filter(function (k) { return inR(+k, r.start, r.end); }).map(function (k) { return byDay[k].sets; }));
    var colX = function (col) { return labelW + col * g.slot + (g.slot - cell) / 2; };
    var W = g.W, H = 18 + 7 * (cellH + gap);
    var svg = svgBox(W, H, 'Calendar of training days');
    DOW.forEach(function (l, i) { svg.appendChild(s('text', { x: 0, y: 18 + i * (cellH + gap) + cellH / 2, 'dominant-baseline': 'central', text: l, style: 'font-size:12px' })); });
    var lastM = -1, lastLbl = null;
    for (var wk = 0; wk < nW; wk++) {
      var ws = w0 + wk * 7, m = new Date((ws + 6) * 864e5).getUTCMonth();
      if (m !== lastM) {
        // On narrow grids a part-month first column put "Sep" and "Oct" on top of each other: keep the later one.
        if (lastLbl && colX(wk) - lastLbl.x < 30) svg.removeChild(lastLbl.el);
        lastLbl = { x: colX(wk), el: svg.appendChild(s('text', { x: colX(wk), y: 11, text: MON[m], style: 'font-size:12px' })) };
        lastM = m;
      }
      for (var dd = 0; dd < 7; dd++) {
        (function (day, col, row) {
          if (day < r.start || day > r.end || day > M.today) return;
          var x0 = colX(col), y0 = 18 + row * (cellH + gap);
          var o = byDay[day];
          if (!o) { svg.appendChild(s('rect', { x: x0 + 0.5, y: y0 + 0.5, width: cell - 1, height: cellH - 1, rx: 2, fill: 'none', stroke: 'var(--rule)' })); return; }
          var rc = s('rect', { x: x0, y: y0, width: cell, height: cellH, rx: 2, fill: rampColor(o.sets, bins) });
          svg.appendChild(rc);
          if (o.list.length === 1) {
            interact(rc, function () { return [fDateLong(day), o.sets + ' working sets', o.list.map(function (q) { return q.focus + ' · ' + fTime(q.start) + ' · ' + f0(q.dur) + ' min'; }).join(' / ')]; },
              function () { openDetail(o.list[0].id); }, fDate(day) + ', ' + o.sets + ' working sets');
            return;
          }
          // Two or more workouts that day: the square keeps the day's colour and is split so each part opens its
          // own workout. Two workouts split on the diagonal (earliest top-left); three or more in bands (earliest on top).
          var n = o.list.length, part = cellH / n, x1 = x0 + cell, y1 = y0 + cellH;
          if (n === 2) svg.appendChild(s('line', { x1: x1, y1: y0, x2: x0, y2: y1, stroke: 'var(--bg)', 'stroke-width': 1.5, style: 'pointer-events:none' }));
          else for (var j = 1; j < n; j++) svg.appendChild(s('rect', { x: x0, y: y0 + j * part - 0.75, width: cell, height: 1.5, fill: 'var(--bg)', style: 'pointer-events:none' }));
          o.list.forEach(function (q, j) {
            var bh = n === 2
              ? s('path', { cls: 'hit', d: j === 0 ? 'M' + x0 + ',' + y0 + 'H' + x1 + 'L' + x0 + ',' + y1 + 'Z' : 'M' + x1 + ',' + y0 + 'V' + y1 + 'H' + x0 + 'Z' })
              : s('rect', { cls: 'hit', x: x0, y: y0 + j * part, width: cell, height: part });
            interact(bh, function () { return [fDateLong(day) + ' · workout ' + (j + 1) + ' of ' + n, q.workingSets + ' working sets', q.focus + ' · ' + fTime(q.start) + ' · ' + f0(q.dur) + ' min', o.sets + ' working sets that day']; },
              function () { openDetail(q.id); }, fDate(day) + ', workout ' + (j + 1) + ' of ' + n + ', ' + q.focus);
            svg.appendChild(bh);
          });
        })(ws + dd, wk, dd);
      }
    }
    return svg;
  }
  function ring(on, missed, size) {
    var total = on + missed, rO = size / 2 - 4, rI = rO - 14, cx = size / 2, cy = size / 2;
    var svg = svgBox(size, size, on + ' of ' + total + ' complete weeks on target');
    function arc(a0, a1, color) {
      if (a1 - a0 <= 0) return;
      if (a1 - a0 >= Math.PI * 2 - 1e-6) { svg.appendChild(s('circle', { cx: cx, cy: cy, r: (rO + rI) / 2, fill: 'none', stroke: color, 'stroke-width': rO - rI })); return; }
      var p = function (a, rr) { return [cx + rr * Math.sin(a), cy - rr * Math.cos(a)]; };
      var large = a1 - a0 > Math.PI ? 1 : 0, A = p(a0, rO), B = p(a1, rO), C = p(a1, rI), D = p(a0, rI);
      svg.appendChild(s('path', { d: 'M' + A + 'A' + rO + ',' + rO + ' 0 ' + large + ' 1 ' + B + 'L' + C + 'A' + rI + ',' + rI + ' 0 ' + large + ' 0 ' + D + 'Z', fill: color, stroke: 'var(--bg)', 'stroke-width': 2 }));
    }
    if (!total) svg.appendChild(s('circle', { cx: cx, cy: cy, r: (rO + rI) / 2, fill: 'none', stroke: 'var(--rule)', 'stroke-width': rO - rI }));
    else { var a = on / total * Math.PI * 2; arc(0, a, 'var(--good)'); arc(a, Math.PI * 2, 'var(--bad)'); }
    if (size < 120) {  // small ring (Consistency strip): the fraction and legend sit beside it, so only the % goes inside
      svg.appendChild(s('text', { x: cx, y: cy + 5, 'text-anchor': 'middle', text: total ? Math.round(on / total * 100) + '%' : '–', style: 'fill:var(--text);font-size:15px' }));
      return svg;
    }
    svg.appendChild(s('text', { x: cx, y: cy + 6, 'text-anchor': 'middle', style: 'fill:var(--text);font-size:30px;font-weight:300' }, [
      s('tspan', { text: String(on) }), s('tspan', { text: ' / ' + total, style: 'font-size:18px;fill:var(--text-muted)' })]));
    svg.appendChild(s('text', { x: cx, y: cy + 24, 'text-anchor': 'middle', text: 'WEEKS ≥ 3', style: 'letter-spacing:0.04em' }));
    svg.appendChild(s('text', { x: cx, y: cy - 22, 'text-anchor': 'middle', style: 'font-size:11px;letter-spacing:0.04em' }, [
      s('tspan', { text: '● ', style: 'fill:var(--good)' }), s('tspan', { text: 'ON  ' }), s('tspan', { text: '● ', style: 'fill:var(--bad)' }), s('tspan', { text: 'MISSED' })]));
    return svg;
  }

  // ======================================================================== BALANCE (Q3)
  // horizontal bar with a rounded data end
  function hbar(x0, len, y0, bh, round) {
    var r = round ? Math.min(4, len, bh / 2) : 0;
    return 'M' + x0 + ',' + y0 + 'H' + (x0 + len - r) + 'Q' + (x0 + len) + ',' + y0 + ' ' + (x0 + len) + ',' + (y0 + r) +
      'V' + (y0 + bh - r) + 'Q' + (x0 + len) + ',' + (y0 + bh) + ' ' + (x0 + len - r) + ',' + (y0 + bh) + 'H' + x0 + 'Z';
  }
  // Paired bars per muscle group: primary (solid) + secondary credit (lighter, after a 2px gap); previous period thin bar.
  // opts.gapAfter: leave a row after that many bars, with opts.gapText in it (the overview skips the middle groups)
  function muscleBars(arr, prevMap, metric, w, compact, opts) {
    var rowH = compact ? 22 : 34, labelW = Math.min(120, w * 0.3), right = 8;
    var gap = opts && opts.gapAfter ? opts.gapAfter : null;
    var hgt = (arr.length + (gap ? 1 : 0)) * rowH + 4;
    var svg = svgBox(w, hgt, (metric === 'sets' ? 'Working sets' : 'Volume') + ' by muscle group' + (state.secondary ? ', secondary muscles at half credit' : ', primary muscle only'));
    var maxV = Math.max.apply(null, arr.map(function (g) { return Math.max(mval(g, metric), prevMap ? mval(prevMap[g.name], metric) : 0); }).concat([1]));
    var x = lin(0, maxV, 0, w - labelW - right - 48);
    if (gap) svg.appendChild(s('text', { x: labelW, y: gap * rowH + 2 + 10, text: opts.gapText, style: 'font-size:11px;font-style:italic' }));
    arr.forEach(function (g, i) {
      var y0 = (gap && i >= gap ? i + 1 : i) * rowH + 2, bh = compact ? 12 : 16;
      var pv = mval(g, metric, 'primary'), sv = mval(g, metric, 'secondary'), tot = pv + sv;
      var pl = pv > 0 ? Math.max(1, x(pv)) : 0, sl = sv > 0 ? Math.max(1, x(sv)) : 0;
      var val = metric === 'sets' ? fSets(tot) : f0(tot) + ' kg';
      svg.appendChild(s('text', { x: labelW - 8, y: y0 + bh * 0.8, 'text-anchor': 'end', text: g.name, style: 'fill:var(--text);font-size:12px' }));
      if (pl) svg.appendChild(s('path', { d: hbar(labelW, pl, y0, bh, !sl), fill: 'var(--good)' }));
      var gapX = pl ? 2 : 0;
      if (sl) svg.appendChild(s('path', { d: hbar(labelW + pl + gapX, Math.max(1, sl - gapX), y0, bh, true), fill: 'var(--secondary)' }));
      var end = labelW + pl + sl;
      var inside = false;  // values sit just past the bar end: inside, they lost contrast on the fill
      svg.appendChild(s('text', { x: inside ? end - 5 : end + 4, y: y0 + bh * 0.78, 'text-anchor': inside ? 'end' : 'start', text: val, style: 'font-size:12px;fill:' + (inside ? 'var(--on-good)' : 'var(--text)') }));
      var p = prevMap ? prevMap[g.name] : null, ptot = prevMap ? mval(p, metric) : null;
      if (prevMap && !compact) {
        var ppl = ptot > 0 ? Math.max(1, x(ptot)) : 1;
        svg.appendChild(s('rect', { x: labelW, y: y0 + bh + 3, width: ppl, height: 5, rx: 1.5, fill: 'var(--context)' }));
        svg.appendChild(s('text', { x: labelW + ppl + 4, y: y0 + bh + 8.5, text: metric === 'sets' ? fSets(ptot) : f0(ptot), style: 'font-size:11px' }));
      }
      var hit = s('rect', { cls: 'hit', x: 0, y: y0 - 2, width: w, height: rowH });
      interact(hit, function () {
        var u = metric === 'sets' ? ' sets' : ' kg';
        var parts = (metric === 'sets' ? fSets(pv) : f0(pv)) + u + ' as primary' + (state.secondary ? ' + ' + (metric === 'sets' ? fSets(sv) : f0(sv)) + u + ' secondary (½ credit)' : '');
        return [g.name, val + (metric === 'sets' ? ' working sets' : ' volume'), parts + (prevMap ? ' · previous period ' + (metric === 'sets' ? fSets(ptot) : f0(ptot)) + u : '')];
      }, null, g.name + ' ' + val);
      svg.appendChild(hit);
    });
    return svg;
  }

  // Workouts per focus: this period (solid) vs previous (thin), plus when each focus was last trained.
  function focusBars(r, w) {
    var cur = focusStats(r.start, r.end), prev = r.hasPrev ? focusStats(r.prevStart, r.prevEnd) : null;
    var list = FOCI.filter(function (f) { return f !== 'Other' || cur[f].n || (prev && prev[f].n); });
    var rowH = 34, labelW = Math.min(170, w * 0.36), lastW = w < 500 ? 104 : 140;  // room for the last-trained note after the count
    var hgt = list.length * rowH + 4;
    var svg = svgBox(w, hgt, 'Workouts per focus and when each focus was last trained');
    var maxV = Math.max.apply(null, list.map(function (f) { return Math.max(cur[f].n, prev ? prev[f].n : 0); }).concat([1]));
    var x = lin(0, maxV, 0, w - labelW - lastW - 36);
    list.forEach(function (f, i) {
      var y0 = i * rowH + 2, bh = 16, n = cur[f].n, len = n ? Math.max(1, x(n)) : 0;
      var last = lastOfFocus(f);
      svg.appendChild(s('text', { x: labelW - 8, y: y0 + bh * 0.8, 'text-anchor': 'end', text: f, style: 'fill:var(--text);font-size:11px' }));
      if (len) svg.appendChild(s('path', { d: hbar(labelW, len, y0, bh, true), fill: 'var(--good)' }));
      svg.appendChild(s('text', { x: labelW + len + 4, y: y0 + bh * 0.78, text: String(n), style: 'font-size:11px;fill:var(--text)' }));
      if (prev) {
        var pl = prev[f].n ? Math.max(1, x(prev[f].n)) : 1;
        svg.appendChild(s('rect', { x: labelW, y: y0 + bh + 3, width: pl, height: 5, rx: 1.5, fill: 'var(--context)' }));
        svg.appendChild(s('text', { x: labelW + pl + 4, y: y0 + bh + 8.5, text: String(prev[f].n), style: 'font-size:11px' }));
      }
      // last trained sits right after the count, so it reads with its bar instead of across a gap
      svg.appendChild(s('text', { x: labelW + len + 4 + String(n).length * 7.5 + 6, y: y0 + bh * 0.78, text: '· ' + (last ? 'last ' + daysAgo(last.d) : 'never trained'), style: 'font-size:11px;fill:var(--text-muted)' }));
      var hit = s('rect', { cls: 'hit', x: 0, y: y0 - 2, width: w, height: rowH });
      interact(hit, function () {
        return [f, n + ' workout' + (n === 1 ? '' : 's') + ' in range', (prev ? 'Previous period: ' + prev[f].n + ' · ' : '') + (last ? 'Last: ' + fDateLong(last.d) + ' (' + last.title + ')' : 'Never trained'), last ? 'Click to open it' : null];
      }, last ? function () { openDetail(last.id); } : null, f + ', ' + n + ' workouts');
      svg.appendChild(hit);
    });
    return svg;
  }

  // a labelled segmented control: one choice of a few (radio semantics, arrow keys move the choice)
  function segControl(label, opts, cur, set) {
    var grp = h('div', { cls: 'segc', role: 'radiogroup', 'aria-label': label });
    opts.forEach(function (o, i) {
      var on = cur === o[0];
      grp.appendChild(h('button', { type: 'button', role: 'radio', 'aria-checked': String(on), tabindex: on ? '0' : '-1', text: o[1],
        onclick: function () { if (!on) { set(o[0]); render(); } },
        onkeydown: function (ev) {
          var k = ev.key === 'ArrowRight' || ev.key === 'ArrowDown' ? 1 : ev.key === 'ArrowLeft' || ev.key === 'ArrowUp' ? -1 : 0;
          if (!k) return;
          ev.preventDefault();
          set(opts[(i + k + opts.length) % opts.length][0]); render();
          var b = document.querySelector('.segc[aria-label="' + label + '"] [aria-checked="true"]'); if (b) b.focus();
        } }));
    });
    return h('div', { cls: 'ctl' }, [h('span', { cls: 'ctl-lbl', 'aria-hidden': 'true', text: label }), grp]);
  }
  // a labelled on/off switch
  function toggleControl(label, note, on, set) {
    return h('div', { cls: 'ctl' }, [
      h('button', { type: 'button', cls: 'toggle', role: 'switch', 'aria-checked': String(on), onclick: function () { set(!on); render(); } }, [
        h('span', { cls: 'track' }, h('span', { cls: 'knob' })),
        h('span', { cls: 'tg-txt' }, [label, note ? h('span', { cls: 'tg-note', text: note }) : null])
      ])
    ]);
  }

  function viewBalance(r) {
    var metric = state.balanceMetric;
    var cur = muscleStats(r.start, r.end), prev = r.hasPrev ? muscleStats(r.prevStart, r.prevEnd) : null;
    var names = Object.keys(cur).concat(prev ? Object.keys(prev) : []).filter(function (v, i, a) { return a.indexOf(v) === i; });
    var arr = names.map(function (n) { return cur[n] || { name: n, sets: 0, volume: 0, secSets: 0, secVolume: 0 }; })
      .filter(function (g) { return mval(g, metric) > 0 || (prev && mval(prev[g.name], metric) > 0); })
      .sort(function (a, b) { return mval(b, metric) - mval(a, metric); });

    // Two labelled controls (Dec 2026): a segmented choice of measure, and an on/off switch for secondary
    // muscles. They were four loose pills that read as one choice of four.
    els.view.appendChild(h('div', { cls: 'ctl-bar' }, [
      segControl('Measure', [['sets', 'Working sets'], ['volume', 'Volume (kg)']], metric, function (v) { state.balanceMetric = v; }),
      toggleControl('Count secondary muscles', '½ set each', state.secondary, function (v) { state.secondary = v; })
    ]));

    // focus bars and the range body map share a row on wide screens (stacked below 1024px)
    var balTop = h('div', { cls: 'bal-top' });
    els.view.appendChild(balTop);
    var fsec = h('section');
    balTop.appendChild(fsec);
    fsec.appendChild(chartTitle('Q3', 'Which ', 'focus', ' did I train?'));
    fsec.appendChild(legend([{ color: 'var(--good)', label: 'Workouts this period' }, { color: 'var(--context)', label: r.hasPrev ? 'Prior ' + fWeeks(r.weeks) + ' (' + r.prevLabel + ')' : 'No earlier period' }, 'Last trained, from today']));
    fsec.appendChild(focusBars(r, widthOf(fsec)));

    // body map for the range
    var bsec = h('section');
    balTop.appendChild(bsec);
    bsec.appendChild(chartTitle('Q3', 'Where did my sets ', 'land', '?'));
    bsec.appendChild(heatLegend('Working sets per week' + (state.secondary ? ', secondary at ½' : ', primary only'), WEEK_BINS, 'sets/wk'));
    var rates = muscleRates(r.start, r.end), prevRates = r.hasPrev ? muscleRates(r.prevStart, r.prevEnd) : null;
    var bodyRow = h('div', { cls: 'body-row' });
    bsec.appendChild(bodyRow);
    bodyRow.appendChild(bodyPair(rates.perWeek, WEEK_BINS, Math.min(300, widthOf(bsec) - 8), 'Body map of working sets per week by muscle, ' + r.label, function (m) {
      var v = rates.perWeek[m] || 0, st = rates.stats[m];
      return [m + ' · ' + r.label, fSets(v) + ' sets/week',
        fSets(rates.total[m] || 0) + ' sets in range' + (st && state.secondary && st.secSets ? ' (' + fSets(st.secSets * SEC_CREDIT) + ' as secondary)' : ''),
        prevRates ? 'Previous period ' + fSets(prevRates.perWeek[m] || 0) + '/week' : null];
    }));
    // name the extremes in words, so the reader doesn't have to decode the shades on small shapes
    var onFig = BODY_MUSCLES.map(function (m) { return { m: m, v: rates.perWeek[m] || 0 }; }).sort(function (a, b) { return b.v - a.v; });
    var trained = onFig.filter(function (o) { return o.v > 0; });
    if (trained.length >= 4) {
      var nm = function (o) { return '**' + o.m + '** ' + fSets(o.v); };
      var untrained = onFig.length - trained.length;
      bsec.appendChild(h('p', { cls: 'note body-key' }, rich('Most: ' + trained.slice(0, 3).map(nm).join(', ') + ' sets/wk\nLeast: ' +
        trained.slice(-2).reverse().map(nm).join(', ') + (untrained ? '; ' + untrained + ' not trained (outlined)' : ''))));
    }
    var off = offFigure(rates.total);
    if (off) bsec.appendChild(h('p', { cls: 'note', text: off }));

    var lg = [{ color: 'var(--good)', label: state.secondary ? 'Primary' : 'This period' }];
    if (state.secondary) lg.push({ color: 'var(--secondary)', label: 'Secondary (½ credit)' });
    lg.push({ color: 'var(--context)', label: prev ? 'Prior ' + fWeeks(r.weeks) + ' (' + r.prevLabel + ')' : 'No earlier period' });
    var hmLegend = [(metric === 'sets' ? 'Working sets' : 'Volume') + ' per week', 'Fewer', { shape: 'sq', color: 'var(--ramp-1)', label: '' }, { shape: 'sq', color: 'var(--ramp-2)', label: '' }, { shape: 'sq', color: 'var(--ramp-3)', label: 'More' }, { shape: 'sq', outline: true, label: 'None' }];
    var groups = arr.map(function (g) { return g.name; });
    var lsec = h('section');
    els.view.appendChild(lsec);
    if (widthOf(lsec) >= 760) {
      // one row per muscle: its bars and its weeks side by side, so a group's total and its gaps read together
      lsec.appendChild(chartTitle('Q3', 'Is my training ', 'balanced', '? By muscle group, and when was one neglected?'));
      lsec.appendChild(h('div', { cls: 'ladder-legends' }, [legend(lg), legend(hmLegend)]));
      // long ranges: narrow the bars (down to 360px) before the heatmap has to scroll (cells need 10px a week)
      var LW = widthOf(lsec), hmGap = 24, top = 14, ROW = 34, nWk = Math.floor((weekStart(r.end) - weekStart(r.start)) / 7) + 1;
      var barsW = Math.max(360, Math.min(Math.round(LW * 0.46), LW - hmGap - nWk * 10));
      var bars = muscleBars(arr, prev, metric, barsW, false);
      bars.setAttribute('x', 0); bars.setAttribute('y', top - 2);
      var heat = muscleHeatmap(r, groups, metric, LW - barsW - hmGap, { labelW: 0, rowH: ROW, top: top });
      heat.setAttribute('x', barsW + hmGap); heat.setAttribute('y', 0);
      var hW = barsW + hmGap + Number(heat.getAttribute('width')), hH = Math.max(Number(bars.getAttribute('height')) + top, Number(heat.getAttribute('height')));
      var both = svgBox(hW, hH, 'Muscle groups: ' + (metric === 'sets' ? 'working sets' : 'volume') + ' in the range beside a week-by-week heatmap');
      groups.forEach(function (g, i) { if (i % 2) both.appendChild(s('rect', { x: 0, y: top + i * ROW - 3, width: hW, height: ROW, fill: 'var(--bg-band)' })); });
      both.appendChild(bars); both.appendChild(heat);
      lsec.appendChild(h('div', { cls: 'scroll-x' }, both));
    } else {
      // narrow screens: the bars, then the heatmap with its own labels, in the same order
      lsec.appendChild(chartTitle('Q3', 'Is my training ', 'balanced', '? By muscle group'));
      lsec.appendChild(legend(lg));
      lsec.appendChild(muscleBars(arr, prev, metric, widthOf(lsec), false));
      lsec.appendChild(chartTitle('Q3', 'When was a group ', 'neglected', '?'));
      lsec.appendChild(legend(hmLegend));
      var hm = h('div', { cls: 'scroll-x' });
      lsec.appendChild(hm);
      hm.appendChild(muscleHeatmap(r, groups, metric, widthOf(lsec)));
    }

    // monthly small multiples: every month since the data starts, same fixed scale
    // Folded away by default: the heatmap above already shows week-by-week gaps for the range. Opened, it is
    // the long view (every month since Aug 2025) and a shortcut to set the range to a month.
    var nMonths = (function () { var a = new Date(M.dataStart * 864e5), b = new Date(M.today * 864e5); return (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth() + 1; })();
    var msec = h('details', { cls: 'more-sec', open: !!state.monthsOpen });
    els.view.appendChild(msec);
    msec.appendChild(h('summary', null, [h('span', { cls: 'ctitle' }, ['How has my ', h('b', { text: 'focus' }), ' shifted? Month by month']), h('span', { cls: 'more-hint', text: nMonths + ' body maps · ' + (state.monthsOpen ? 'hide' : 'show') })]));
    var mbody = h('div');
    msec.appendChild(mbody);
    var fillMonths = function () {
      if (mbody.firstChild) return;
      mbody.appendChild(heatLegend('Working sets per week, same scale as above', WEEK_BINS, null));
      mbody.appendChild(h('p', { cls: 'note', text: 'Every month since Aug 2025. Months in the selected range are highlighted. The number is workouts that month (* = month so far). Click a month to set the range to it.' }));
      mbody.appendChild(monthMultiples(r, widthOf(msec)));
    };
    if (state.monthsOpen) fillMonths();
    msec.addEventListener('toggle', function () {
      state.monthsOpen = msec.open;
      msec.querySelector('.more-hint').textContent = nMonths + ' body maps · ' + (msec.open ? 'hide' : 'show');
      if (msec.open) fillMonths();
    });

    var nonzero = arr.filter(function (g) { return mval(g, metric) > 0; });
    if (!nonzero.length) return r.phrase + ' there are no working sets.';
    var hi = nonzero[0], lo = nonzero[nonzero.length - 1];
    var fmt = function (g) { return metric === 'sets' ? fSets(mval(g, metric)) + ' sets' : f0(mval(g, metric)) + ' kg'; };
    var stalest = FOCI.filter(function (f) { return f !== 'Other' && lastOfFocus(f); })
      .map(function (f) { return { f: f, d: lastOfFocus(f).d }; }).sort(function (a, b) { return a.d - b.d; })[0];
    return r.phrase + ', **' + hi.name + '** got the most ' + (metric === 'sets' ? 'working sets' : 'volume') + ' (' + fmt(hi) + '), and **' + lo.name + '** the fewest (' + fmt(lo) + ')' +
      (state.secondary ? ', counting secondary muscles at half credit' : '') + '.' +
      (stalest ? ' Least recent focus: **' + stalest.f + '**, ' + daysAgo(stalest.d) + '.' : '');
  }

  // opts (for the combined ladder): labelW 0 hides the labels; rowH and top line rows up with muscleBars.
  function muscleHeatmap(r, groups, metric, w, opts) {
    opts = opts || {};
    var w0 = weekStart(r.start), nW = Math.floor((weekStart(r.end) - w0) / 7) + 1;
    var cells = {};
    var add = function (m, d, v) { var k = m + '|' + weekStart(d); cells[k] = (cells[k] || 0) + v; };
    M.sets.forEach(function (st) {
      if (!inR(st.d, r.start, r.end) || !st.working || !(st.reps > 0) || !fw(M.wById[st.wid])) return;
      var v = metric === 'sets' ? 1 : (st.vol || 0);
      add(st.muscle, st.d, v);
      if (state.secondary) st.secondary.forEach(function (m) { add(m, st.d, v * SEC_CREDIT); });
    });
    var bins = terciles(Object.keys(cells).map(function (k) { return cells[k]; }));
    var labelW = opts.labelW !== undefined ? opts.labelW : 92, top = opts.top || 14;
    var cell = Math.max(8, Math.min(opts.rowH ? 30 : 18, Math.floor((w - labelW) / nW) - 2)), gap = 2;
    var rowH = opts.rowH || cell + gap, cellH = opts.rowH ? opts.rowH - 10 : cell;
    var W = labelW + nW * (cell + gap), H = top + groups.length * rowH;
    var svg = svgBox(W, H, 'Muscle group by week heatmap');
    var lastM = -1;
    for (var wk = 0; wk < nW; wk++) {
      var m = new Date((w0 + wk * 7 + 3) * 864e5).getUTCMonth();
      if (m !== lastM) { svg.appendChild(s('text', { x: labelW + wk * (cell + gap), y: 9, text: MON[m] })); lastM = m; }
    }
    groups.forEach(function (g, i) {
      var y0 = top + i * rowH;
      if (labelW) svg.appendChild(s('text', { x: labelW - 6, y: y0 + cell * 0.8, 'text-anchor': 'end', text: g, style: 'fill:var(--text)' }));
      for (var k = 0; k < nW; k++) {
        (function (ws2, col) {
          var v = cells[g + '|' + ws2] || 0, x0 = labelW + col * (cell + gap);
          var rc = v ? s('rect', { x: x0, y: y0, width: cell, height: cellH, rx: 2, fill: rampColor(v, bins) })
            : s('rect', { x: x0 + 0.5, y: y0 + 0.5, width: cell - 1, height: cellH - 1, rx: 2, fill: 'none', stroke: 'var(--rule)' });
          svg.appendChild(rc);
          if (v) interact(rc, function () { return ['Week of ' + fDate(ws2) + ' · ' + g, metric === 'sets' ? fSets(v) + ' working sets' : f0(v) + ' kg', state.secondary ? 'Includes secondary muscles at ½ credit' : null]; }, null, g + ' week of ' + fDate(ws2));
        })(w0 + k * 7, k);
      }
    });
    return svg;
  }

  function monthMultiples(r, w) {
    var wrap = h('div', { cls: 'months' });
    var first = new Date(M.dataStart * 864e5), last = new Date(M.today * 864e5);
    var y = first.getUTCFullYear(), m = first.getUTCMonth();
    var cardW = w < 600 ? Math.floor((w - 16) / 3) : 104;
    while (y < last.getUTCFullYear() || (y === last.getUTCFullYear() && m <= last.getUTCMonth())) {
      (function (yy, mm) {
        var a = Math.round(Date.UTC(yy, mm, 1) / 864e5), b = Math.round(Date.UTC(yy, mm + 1, 1) / 864e5) - 1;
        var rt = muscleRates(a, b), name = MON[mm] + ' ' + String(yy).slice(2);
        // the month's whole weeks: those whose Thursday falls in the month (as the weekly bars label them)
        var wkA = a + (3 - dow(a) + 7) % 7 - 3, wkB = b - (dow(b) - 3 + 7) % 7 + 3;
        var inSel = wkA <= r.end && wkB >= r.start, partial = b > M.today;
        var nW = workoutsIn(a, b).length;
        var card = h('button', { cls: 'month' + (inSel ? ' sel' : ''), style: 'width:' + cardW + 'px', 'aria-label': MON[mm] + ' ' + yy + ', ' + nW + ' workouts. Set the range to this month\'s weeks.',
          onclick: function () { state.preset = 'custom'; state.customFrom = wkA; state.customTo = wkB; render(); window.scrollTo({ top: 0, behavior: 'smooth' }); } });
        card.appendChild(h('div', { cls: 'm-lbl' }, [h('b', { text: name }), h('span', { text: nW + (partial ? '*' : '') })]));
        card.appendChild(bodyPair(rt.perWeek, WEEK_BINS, cardW - 8, 'Body map for ' + MON[mm] + ' ' + yy, function (mu) {
          var v = rt.perWeek[mu] || 0;
          return [MON[mm] + ' ' + yy + (partial ? ' (so far)' : '') + ' · ' + mu, fSets(v) + ' sets/week', fSets(rt.total[mu] || 0) + ' sets in the month · ' + nW + ' workouts'];
        }, { labels: false }));
        Array.prototype.forEach.call(card.querySelectorAll('[tabindex]'), function (n) { n.removeAttribute('tabindex'); });
        wrap.appendChild(card);
      })(y, m);
      m++; if (m > 11) { m = 0; y++; }
    }
    return wrap;
  }

  // ======================================================================== EFFORT (Q4)
  function effortX(r, w, pad) { return lin(r.start - 0.5, r.end + 0.5, pad.l, w - pad.r); }
  function fVolK(v) { return v === 0 ? '0' : fKg(v / 1000) + 'k'; }
  // Average volume per workout of one focus in a period (null when that focus has no workouts there).
  // Workouts with no load (volume 0) are left out, as in the rolling average.
  // Legend entry for the hollow no-load ring, only when the range has one.
  function noLoadKey(r) {
    return workoutsIn(r.start, r.end).some(function (q) { return q.noLoad; }) ? { shape: 'ring', color: 'var(--text-muted)', label: 'No load' } : null;
  }
  // The last workout of focus f up to the end of the range (any date, ignoring the focus filter), when it is
  // FOCUS_GAP_DAYS or more before the range ends; otherwise null. "Other" is never called out.
  function focusGap(f, r) {
    if (f === 'Other') return null;
    var last = null;
    M.workouts.forEach(function (q) { if (q.focus === f && q.d <= r.end) last = q; });
    if (!last || r.end - last.d < FOCUS_GAP_DAYS) return null;
    return { last: last, weeks: Math.floor((r.end - last.d) / 7) };
  }
  function focusAvgVolume(list, f) {
    var q = list.filter(function (w) { return w.focus === f && !w.noLoad; });
    return q.length ? q.reduce(function (a, w) { return a + w.volume; }, 0) / q.length : null;
  }
  // Volume per workout, one row per focus. Each workout is a faint dot; the line is the rolling average of
  // the last ROLL workouts of that focus. All rows share one zero-based scale, so a Legs day and an arms day
  // compare fairly, and each row is only ever compared with itself over time.
  function focusVolumeRows(r, w, compact) {
    var ws = workoutsIn(r.start, r.end);
    var prevWs = r.hasPrev ? workoutsIn(r.prevStart, r.prevEnd) : null;
    var foci = FOCI.filter(function (f) { return ws.some(function (q) { return q.focus === f; }); });
    var pad = { l: 34, r: compact ? 40 : 56, t: 30, b: 6 };
    var rowH = compact ? 96 : 112, axisH = 20, H = foci.length * rowH + axisH;
    var svg = svgBox(w, Math.max(H, 40), 'Volume per workout, one row per workout focus, with a ' + ROLL + '-workout rolling average');
    if (!foci.length) return svg;
    var x = effortX(r, w, pad);
    var maxV = Math.max.apply(null, ws.map(function (q) { return Math.max(q.volume, q.volRoll || 0); }).concat([1000]));
    var ticks = niceTicks(0, maxV * 1.15, 3), top = Math.max(maxV * 1.04, ticks[ticks.length - 1]);
    foci.forEach(function (f, i) {
      var y0 = i * rowH, base = y0 + rowH - pad.b, y = lin(0, top, base, y0 + pad.t);
      var rows = ws.filter(function (q) { return q.focus === f; });
      if (i % 2) svg.appendChild(s('rect', { x: 0, y: y0, width: w, height: rowH, fill: 'var(--bg-band)' }));
      // row header: name and count on the left; average per workout and its change on the right.
      // On narrow widths the wording shortens so the two sides never overlap (~6.5px per 12px character).
      var avg = focusAvgVolume(ws, f), pAvg = prevWs ? focusAvgVolume(prevWs, f) : null;
      var d = f !== 'Other' && pAvg && avg !== null ? (avg - pAvg) / pAvg * 100 : null;
      var dTxt = d === null ? '' : '  ' + (Math.round(d) === 0 ? '●' : d >= 0 ? '▲' : '▼') + f0(Math.abs(d)) + '%';
      var dCol = d === null || Math.abs(d) < EFFORT_FLAT_PCT ? 'text-muted' : d >= 0 ? 'good-text' : 'bad-text';  // a change of a percent or so is noise, not good or bad
      var cnt = ' · ' + rows.length + ' workout' + (rows.length === 1 ? '' : 's'), avgTxt = (avg === null ? '—' : fVolK(avg)) + ' avg per workout';
      // a focus with no workout in the last FOCUS_GAP_DAYS of the range says when it was last trained
      var gap = focusGap(f, r), gapTxt = gap ? ' · none since ' + fDate(gap.last.d, false) : '';
      var fits = function () { return (f.length + cnt.length + gapTxt.length + avgTxt.length + dTxt.length) * 6.5 + 16 < w; };
      if (!fits()) avgTxt = (avg === null ? '—' : fVolK(avg)) + ' avg';
      if (!fits()) cnt = ' · ' + rows.length;
      if (!fits() && gap) gapTxt = ' · since ' + fDate(gap.last.d, false);
      var left = [s('tspan', { text: f, style: 'fill:var(--text);font-weight:700' }), s('tspan', { text: cnt })];
      if (gapTxt) left.push(s('tspan', { text: gapTxt, style: 'font-weight:700;fill:var(--bad-text)' }));
      svg.appendChild(s('text', { x: 0, y: y0 + 15, cls: 'rowhead' }, left));
      var right = [s('tspan', { text: avgTxt })];
      if (dTxt) right.push(s('tspan', { text: dTxt, style: 'font-weight:700;fill:var(--' + dCol + ')' }));
      svg.appendChild(s('text', { x: w, y: y0 + 15, 'text-anchor': 'end', cls: 'rowhead' }, right));
      ticks.forEach(function (v) {
        svg.appendChild(s('text', { x: pad.l - 6, y: v ? y(v) + 3 : y(v) - 1, 'text-anchor': 'end', text: fVolK(v) }));  // 0 sits just above the baseline
      });
      svg.appendChild(s('line', { x1: pad.l, x2: w - pad.r, y1: base, y2: base, stroke: 'var(--rule)' }));
      // a workout with no load is a hollow ring: logged, but not part of the average
      rows.forEach(function (q) {
        svg.appendChild(s('circle', q.noLoad ? { cx: x(q.d), cy: y(0), r: compact ? 2.5 : 3.5, fill: 'none', stroke: 'var(--text-muted)', 'stroke-width': 1.25 } :
          { cx: x(q.d), cy: y(q.volume), r: compact ? 2.5 : 3.5, fill: 'var(--text-muted)', opacity: 0.8 }));
      });
      var loaded = rows.filter(function (q) { return !q.noLoad; });
      if (f !== 'Other' && loaded.length > 1) {
        var line = loaded.map(function (q) { return [x(q.d), y(q.volRoll)]; });
        svg.appendChild(s('path', { d: pathOf(line), fill: 'none', stroke: 'var(--good)', 'stroke-width': 2, 'stroke-linejoin': 'round' }));
        var last = loaded[loaded.length - 1];
        svg.appendChild(s('text', { x: x(last.d) + 6, y: y(last.volRoll) + 3, text: fVolK(last.volRoll), style: 'fill:var(--text);font-weight:700' }));
      }
      rows.forEach(function (q) {
        var hit = s('circle', { cls: 'hit', cx: x(q.d), cy: y(q.volume), r: 8 });
        interact(hit, function () {
          if (q.noLoad) return [fDateLong(q.d) + ' · ' + q.title, 'No load logged (0 kg)', 'Left out of the average and the comparisons'];
          var ctx = q.focus === 'Other' ? 'Focus: Other (not compared)' : q.volChange === null ? 'First ' + q.focus + ' workout' :
            (q.volChange >= 0 ? '▲' : '▼') + f0(Math.abs(q.volChange)) + ' kg vs previous ' + q.focus + ' workout (' + fDate(q.prevSame.d) + ')';
          return [fDateLong(q.d) + ' · ' + q.title, f0(q.volume) + ' kg', ctx, q.focus === 'Other' ? null : ROLL + '-workout avg ' + f0(q.volRoll) + ' kg'];
        }, function () { openDetail(q.id); }, q.title + ' ' + fDate(q.d) + ', ' + f0(q.volume) + ' kg');
        svg.appendChild(hit);
      });
    });
    xAxis(svg, x, r.start, r.end, foci.length * rowH, w);
    return svg;
  }
  // Working sets and volume per complete week, as two panels on the same x-axis as the rows above.
  // A dashed line marks this period's weekly average; a faint one the prior period's.
  function weeklyLoad(r, w) {
    var pad = { l: 34, r: 56, t: 8, b: 0 };
    var x = effortX(r, w, pad), weeks = [];
    // a week under the 3-a-week target is coral, as on Consistency (all workouts only: one focus alone is rarely 3 a week)
    var allN = {};
    weeksIn(r.start, r.end, true).forEach(function (k) { allN[k.start] = k.n; });
    for (var k = r.start; k <= r.end; k += 7) {
      var list = workoutsIn(k, k + 6);
      weeks.push({ d: k, sets: list.reduce(function (a, q) { return a + q.workingSets; }, 0), vol: list.reduce(function (a, q) { return a + q.volume; }, 0), n: list.length,
        missed: state.focus === 'all' && (allN[k] || 0) < TARGET });
    }
    var prev = r.hasPrev ? periodStats(r.prevStart, r.prevEnd) : null;
    // One measure at a time (pills above the chart): weekly sets and weekly volume rise and fall together,
    // so two stacked panels mostly repeated each other.
    var panels = [
      { key: 'sets', label: 'Working sets', fmt: f0, prevAvg: prev ? prev.sets / r.weeks : null },
      { key: 'vol', label: 'Volume (kg)', fmt: fVolK, prevAvg: prev ? prev.volume / r.weeks : null }
    ].filter(function (p) { return p.key === state.loadMetric; });
    var panelH = 130, gap = 18, axisY = panels.length * (panelH + gap), H = axisY + 20;
    var svg = svgBox(w, H, (state.loadMetric === 'vol' ? 'Volume' : 'Working sets') + ' per week, with this period\'s and the prior period\'s weekly averages');
    var bw = Math.max(3, Math.min(26, (x(r.start + 7) - x(r.start)) * 0.6));
    panels.forEach(function (p, i) {
      var y0 = i * (panelH + gap), base = y0 + gap + panelH - pad.b;
      var vals = weeks.map(function (wk) { return wk[p.key]; }), avg = vals.reduce(function (a, v) { return a + v; }, 0) / vals.length;
      var maxV = Math.max.apply(null, vals.concat([p.prevAvg || 0, 1]));
      var ticks = niceTicks(0, maxV, 2), top = Math.max(maxV * 1.06, ticks[ticks.length - 1]);
      var y = lin(0, top, base, y0 + gap + pad.t);
      svg.appendChild(s('text', { x: 0, y: y0 + 13, cls: 'rowhead' }, [s('tspan', { text: p.label, style: 'fill:var(--text);font-weight:700' }), s('tspan', { text: ' per week' })]));
      ticks.forEach(function (v) { svg.appendChild(s('text', { x: pad.l - 6, y: v ? y(v) + 3 : y(v) - 2, 'text-anchor': 'end', text: p.fmt(v) })); });  // 0 sits just above the baseline
      svg.appendChild(s('line', { x1: pad.l, x2: w - pad.r, y1: base, y2: base, stroke: 'var(--rule)' }));
      weeks.forEach(function (wk) {
        var xx = x(wk.d + 3);
        if (wk[p.key] > 0) svg.appendChild(s('path', { d: barPath(xx - bw / 2, bw, base, y(wk[p.key])), fill: wk.missed ? 'var(--bad)' : 'var(--good)' }));
        var hit = s('rect', { cls: 'hit', x: xx - Math.max(8, bw / 2), y: y0 + gap, width: Math.max(16, bw), height: panelH });
        interact(hit, function () {
          return ['Week of ' + fDateLong(wk.d), p.fmt(wk[p.key]) + (p.key === 'vol' ? ' kg' : ' working sets'), wk.n + ' workout' + (wk.n === 1 ? '' : 's') + ' · ' + (p.key === 'vol' ? f0(wk.sets) + ' working sets' : f0(wk.vol) + ' kg'),
            wk.missed ? 'Missed the target of ' + TARGET + ' workouts' : null];
        }, null, 'Week of ' + fDate(wk.d) + ': ' + p.fmt(wk[p.key]) + ' ' + p.label.toLowerCase());
        svg.appendChild(hit);
      });
      if (p.prevAvg !== null) {
        svg.appendChild(s('line', { x1: pad.l, x2: w - pad.r, y1: y(p.prevAvg), y2: y(p.prevAvg), stroke: 'var(--text-muted)', 'stroke-dasharray': '2 3', opacity: 0.6 }));
        svg.appendChild(s('text', { x: w - pad.r + 4, y: y(p.prevAvg) + (p.prevAvg > avg ? -2 : 10), text: 'prior ' + p.fmt(p.prevAvg) }));
      }
      svg.appendChild(s('line', { x1: pad.l, x2: w - pad.r, y1: y(avg), y2: y(avg), stroke: 'var(--text)', 'stroke-dasharray': '5 3', 'stroke-width': 1.2 }));
      svg.appendChild(s('text', { x: w - pad.r + 4, y: y(avg) + (p.prevAvg !== null && p.prevAvg > avg ? 10 : -2), text: 'avg ' + p.fmt(avg), style: 'fill:var(--text);font-weight:700' }));
    });
    xAxis(svg, x, r.start, r.end, axisY, w);
    return svg;
  }
  function viewEffort(r) {
    var ws = workoutsIn(r.start, r.end);
    var sec = h('section');
    els.view.appendChild(sec);
    sec.appendChild(chartTitle('Q4', 'How ', 'hard', ' am I working? Volume per workout, by focus'));
    sec.appendChild(legend(['kg × reps, working sets', { color: 'var(--text-muted)', label: 'Workout' }, { shape: 'line', color: 'var(--good)', label: ROLL + '-workout avg, same focus' }, noLoadKey(r),
      r.hasPrev ? '▲▼ avg per workout ' + r.vs : null, '· click a dot for the workout'].filter(Boolean)));
    var w = widthOf(sec), pad = { l: 34, r: 56, t: 10, b: 20 };
    sec.appendChild(focusVolumeRows(r, w, false));
    if (ws.length) {
      // weekly load
      sec.appendChild(chartTitle('Q4', 'Is my weekly ', 'load', ' rising?'));
      sec.appendChild(h('div', { cls: 'ctl-bar tight' }, segControl('Measure', [['sets', 'Working sets'], ['vol', 'Volume (kg)']], state.loadMetric, function (v) { state.loadMetric = v; })));
      sec.appendChild(legend([{ color: 'var(--good)', label: state.focus === 'all' ? 'On target (3+)' : 'Complete week' }, state.focus === 'all' ? { color: 'var(--bad)', label: 'Missed (<3)' } : null,{ shape: 'line', color: 'var(--text)', label: 'Avg this period' }, r.hasPrev ? { shape: 'line', color: 'var(--text-muted)', label: 'Avg prior ' + fWeeks(r.weeks) } : null].filter(Boolean)));
      sec.appendChild(weeklyLoad(r, w));
      var x = effortX(r, w, pad);
      // duration
      sec.appendChild(chartTitle('Q4', 'How ', 'long', ' are my workouts?'));
      sec.appendChild(legend([{ color: 'var(--context)', label: 'Workout (min)' }, { shape: 'line', color: 'var(--text-muted)', label: ROLL + '-workout avg' }]));
      var H = 120, svg = svgBox(w, H, 'Workout duration in minutes with rolling average');
      var durs = ws.map(function (q) { return q.dur; }).filter(function (v) { return v !== null; });
      var ext = [0, Math.max.apply(null, durs.concat([60])) * 1.1], y = lin(ext[0], ext[1], H - 20, 8);
      [0, 30, 60, 90].filter(function (v) { return v < ext[1]; }).forEach(function (v) { svg.appendChild(s('text', { x: pad.l - 6, y: y(v) + 3, 'text-anchor': 'end', text: v })); });
      xAxis(svg, x, r.start, r.end, H - 20, w);
      ws.forEach(function (q) { if (q.dur !== null) svg.appendChild(s('circle', { cx: x(q.d), cy: y(q.dur), r: 3, fill: 'var(--context)' })); });
      var line = ws.filter(function (q) { return q.durRoll !== null; }).map(function (q) { return [x(q.d), y(q.durRoll)]; });
      if (line.length > 1) svg.appendChild(s('path', { d: pathOf(line), fill: 'none', stroke: 'var(--text-muted)', 'stroke-width': 2 }));
      var lastW = ws[ws.length - 1];
      if (lastW.durRoll !== null) svg.appendChild(s('text', { x: x(lastW.d) + 6, y: y(lastW.durRoll) + 3, text: f0(lastW.durRoll) + ' min', style: 'fill:var(--text);font-weight:700' }));
      ws.forEach(function (q) {
        if (q.dur === null) return;
        var hit = s('circle', { cls: 'hit', cx: x(q.d), cy: y(q.dur), r: 8 });
        interact(hit, function () { return [fDateLong(q.d) + ' · ' + q.title, f0(q.dur) + ' min', 'Started ' + fTime(q.start) + ' · ' + ROLL + '-workout avg ' + f0(q.durRoll) + ' min']; }, function () { openDetail(q.id); });
        svg.appendChild(hit);
      });
      sec.appendChild(svg);
    }
    if (!ws.length) return r.phrase + ' there are no workouts.';
    var cur = periodStats(r.start, r.end), prev = r.hasPrev ? periodStats(r.prevStart, r.prevEnd) : null;
    // volume per workout leaves out no-load workouts, like the rows above
    var loadedN = function (list) { return list.filter(function (q) { return !q.noLoad; }).length || 1; };
    var avgV = cur.volume / loadedN(cur.list), avgS = cur.sets / cur.workouts;
    var cmp = '';
    if (prev && prev.workouts) {
      var pv = prev.volume / loadedN(prev.list), d = (avgV - pv) / pv * 100;
      cmp = ', ' + (d >= 0 ? '▲' : '▼') + f1(Math.abs(d)) + '% volume per workout vs the previous period';
      // The Volume KPI tile is the period total, so say how the two differ (more or fewer workouts).
      if (prev.volume) {
        var dt = (cur.volume - prev.volume) / prev.volume * 100, dw = cur.workouts - prev.workouts;
        cmp += ' (total volume ' + (dt >= 0 ? '▲' : '▼') + f1(Math.abs(dt)) + '%' + (dw ? ', with ' + Math.abs(dw) + (dw > 0 ? ' more' : ' fewer') + ' workout' + (Math.abs(dw) === 1 ? '' : 's') : '') + ')';
      }
      // the focus whose average volume per workout moved most
      var moves = FOCI.filter(function (f) { return f !== 'Other'; }).map(function (f) {
        var a = focusAvgVolume(ws, f), b = focusAvgVolume(prev.list, f);
        return a && b ? { f: f, d: (a - b) / b * 100 } : null;
      }).filter(Boolean).sort(function (a, b) { return Math.abs(b.d) - Math.abs(a.d); });
      if (moves.length > 1) cmp += '. Biggest shift: **' + moves[0].f + '**, ' + (moves[0].d >= 0 ? '▲' : '▼') + f0(Math.abs(moves[0].d)) + '% per workout';
    }
    return r.phrase + ' an average workout was **' + f0(avgS) + ' working sets**, **' + f0(avgV) + ' kg** of volume and **' + f0(cur.avgDur) + ' min**' + cmp + '.';
  }

  // ======================================================================== WORKOUT DETAIL (drill-through)
  var lastFocus = null;
  // A mark that stands for several workouts (a weekday x time-of-day cell, a time-of-day total) opens this list
  // first; choosing a row opens that workout, whose sheet then offers a way back to the list.
  function openPicker(title, sub, list) {
    if (!list.length) return;
    if (list.length === 1) { openDetail(list[0].id); return; }
    hideTip();
    if (els.overlay.hidden) lastFocus = document.activeElement;
    var ov = els.overlay;
    ov.textContent = '';
    var close = h('button', { cls: 'close', 'aria-label': 'Close workout list', text: '×', onclick: closeDetail });
    var rows = list.slice().reverse();  // most recent first
    var again = function () { openPicker(title, sub, list); };
    var ul = h('ul', { cls: 'pick-list' }, rows.map(function (q) {
      return h('li', null, h('button', { cls: 'pick', onclick: function () { openDetail(q.id, again); } }, [
        h('span', { cls: 'pick-date', text: fDateLong(q.d) }),
        h('span', { cls: 'pick-title', text: q.title }),
        h('span', { cls: 'pick-meta', text: (q.focus !== q.title ? q.focus + ' · ' : '') + fTime(q.start) + (q.dur !== null ? ' · ' + f0(q.dur) + ' min' : '') + ' · ' + q.workingSets + ' working sets' })
      ]));
    }));
    var sheet = h('div', { cls: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title + ', ' + sub }, [
      h('div', { cls: 'sheet-hdr' }, [h('div', null, [h('h2', null, [title + ' ', h('span', { cls: 'cont', text: sub })]),
        h('div', { cls: 'lbl', style: 'margin-top:4px', text: 'Choose a workout to see its detail' })]), close]),
      ul
    ]);
    ov.appendChild(sheet);
    ov.hidden = false;
    ov.scrollTop = 0;
    var first = ul.querySelector('button');
    (first || close).focus();
  }
  function openDetail(wid, back) {
    var w = M.wById[wid];
    if (!w) return;
    hideTip();
    if (els.overlay.hidden) lastFocus = document.activeElement;
    var ov = els.overlay;
    ov.textContent = '';
    ov.scrollTop = 0;
    var close = h('button', { cls: 'close', 'aria-label': 'Close workout detail', text: '×', onclick: closeDetail });
    var prList = w.exSessions.filter(function (x) { return x.se.prE; });
    var sheet = h('div', { cls: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': w.title + ' on ' + fDate(w.d) }, [
      back ? h('button', { cls: 'back', text: '← Back to the list', onclick: back }) : null,
      h('div', { cls: 'sheet-hdr' }, [h('div', null, [h('h2', null, [w.title + ' ', h('span', { cls: 'cont', text: fDateLong(w.d) + ', ' + fTime(w.start) })]),
        h('div', { cls: 'lbl', style: 'margin-top:4px', text: 'Focus: ' + w.focus + (w.focusSrc && w.focusSrc !== 'title' ? ' (from ' + w.focusSrc + ')' : '') })]), close]),
      h('div', { cls: 'kpis' }, [
        kpi('Duration', f0(w.dur), 'min', null), kpi('Working sets', f0(w.workingSets), null, null),
        kpi('Volume', f0(w.volume), 'kg', null), kpi('PRs', f0(w.prs), null, h('div', { cls: 'delta up', text: prList.map(function (x) { return x.ex.base; }).join(', ') }))
      ]),
      legend([{ shape: 'sq', color: 'var(--neutral)', label: 'W = warm-up (shown, not counted in totals)' }, 'PR = new all-time est. 1RM or top weight', '* = over ' + MAX_RELIABLE_REPS + ' reps, rough estimate'])
    ]);
    sheet.appendChild(workoutBody(w));
    var tb = h('tbody');
    var lastEx = null, setNo = 0;
    w.sets.forEach(function (st) {
      if (st.exOrder !== lastEx) {
        lastEx = st.exOrder; setNo = 0;
        var exo = M.exercises[st.exId];
        tb.appendChild(h('tr', { cls: 'exrow' }, h('td', { colspan: '6' }, h('span', { cls: 'ex-cell' }, [exo ? exIcon(exo, 24) : null, st.exName, h('span', { cls: 'ex-sub', text: st.muscle + (st.secondary.length ? ' · also ' + st.secondary.join(', ') : '') })]))));
      }
      var warm = st.type === 'warmup';
      if (!warm) setNo++;
      var timeBased = st.kg === null && st.reps === null;
      var tags = [];
      if (st.prE || st.prW) tags.push(h('span', { cls: 'pr-tag', text: 'PR' }));
      var setCell = warm ? h('span', { cls: 'wu-tag', text: 'W' }) : (st.type === 'dropset' ? setNo + ' D' : st.type === 'failure' ? setNo + ' F' : String(setNo));
      var cells = [h('td', null, setCell)];
      if (timeBased) {
        var secs = st.secs || 0;
        cells.push(h('td', { colspan: '2', cls: 'n', text: Math.floor(secs / 60) + ':' + ('0' + (secs % 60)).slice(-2) + ' min' + (st.exType && st.exType.indexOf('distance') >= 0 ? '' : '') }));
      } else {
        cells.push(h('td', { cls: 'n', text: st.kg === null ? '—' : fKg(st.kg) }), h('td', { cls: 'n', text: st.reps === null ? '—' : String(st.reps) }));
      }
      // warm-ups: shown, but their e1RM and volume are not counted, so leave those cells empty
      var hiRep = !warm && st.e1rm !== null && st.reps > MAX_RELIABLE_REPS;
      cells.push(h('td', { cls: 'n' + (hiRep ? ' hirep' : ''), text: warm || st.e1rm === null ? '' : fKg(st.e1rm) + (hiRep ? '*' : ''), title: hiRep ? 'Over ' + MAX_RELIABLE_REPS + ' reps: a rough estimate, not used for PRs' : null }), h('td', { cls: 'n', text: warm || st.vol === null ? '' : f0(st.vol) }), h('td', null, tags));
      tb.appendChild(h('tr', { cls: warm ? 'warm' : '' }, cells));
    });
    sheet.appendChild(h('div', { cls: 'scroll-x' }, h('table', { cls: 'data' }, [
      h('thead', null, h('tr', null, [h('th', { text: 'Set' }), h('th', { cls: 'n', text: 'KG' }), h('th', { cls: 'n', text: 'Reps' }), h('th', { cls: 'n', text: 'Est. 1RM' }), h('th', { cls: 'n', text: 'Volume' }), h('th', { text: '' })])),
      tb
    ])));
    ov.appendChild(sheet);
    ov.hidden = false;
    close.focus();
  }
  // body map of one workout: working sets per muscle (secondary at ½ when that switch is on)
  function workoutBody(w) {
    var vals = {}, prim = {}, sec = {};
    w.sets.forEach(function (st) {
      if (!st.working || !(st.reps > 0)) return;
      vals[st.muscle] = (vals[st.muscle] || 0) + 1; prim[st.muscle] = (prim[st.muscle] || 0) + 1;
      if (state.secondary) st.secondary.forEach(function (m) { vals[m] = (vals[m] || 0) + SEC_CREDIT; sec[m] = (sec[m] || 0) + SEC_CREDIT; });
    });
    var box = h('div', { cls: 'wbody' });
    box.appendChild(heatLegend('Muscles worked: working sets' + (state.secondary ? ', secondary at ½' : ''), WORKOUT_BINS, 'sets'));
    box.appendChild(bodyPair(vals, WORKOUT_BINS, 260, 'Body map of muscles worked in this workout', function (m) {
      return [m, fSets(vals[m] || 0) + ' working sets', vals[m] ? fSets(prim[m] || 0) + ' as primary' + (sec[m] ? ' + ' + fSets(sec[m]) + ' secondary (½ credit)' : '') : 'Not worked'];
    }));
    var off = offFigure(vals);
    if (off) box.appendChild(h('p', { cls: 'note', text: off }));
    return box;
  }
  function closeDetail() {
    if (!els.overlay || els.overlay.hidden) return;
    els.overlay.hidden = true;
    if (lastFocus && lastFocus.focus) try { lastFocus.focus(); } catch (e) { /* gone */ }
  }

  // ======================================================================== boot
  function renderError(msg) {
    root.textContent = '';
    root.appendChild(h('p', { cls: 'error', text: 'Live query unavailable: ' + msg }));
  }
  function boot() {
    if (!root) return;
    document.documentElement.setAttribute('data-theme', state.theme);
    root.appendChild(h('p', { cls: 'loading', text: 'Loading workouts…' }));
    loadRows().then(function (rows) {
      if (!rows.length) throw new Error('the datasource returned no rows');
      M = buildModel(rows);
      buildShell();
      render();
    }).catch(function (err) {
      renderError((err && (err.message || err.errorCode)) || String(err));
    });
  }
  // exposed for local preview checks only
  window.__hevyDebug = { get model() { return M; }, state: state, render: function () { render(); }, openDetail: function (id) { openDetail(id); }, exIcon: function (ex, px) { return exIcon(ex, px); } };
  boot();
})();

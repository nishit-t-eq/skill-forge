import type { ScormBoot } from './scorm';

/**
 * The SCORM run-time API object (master spec 5.3, ADR-026).
 *
 * This one function is serialised with `Function.prototype.toString()` and inlined into every page
 * of a launched package, so it must not use anything from outside its own body: no imports, no
 * module-level helpers. The server also calls it, without a window, to check commits with exactly the
 * same rules the browser used.
 *
 * In the browser it defines `window.API_1484_11` (SCORM 2004) or `window.API` (SCORM 1.2) inside the
 * sandboxed package frame. Values are kept here; commits are posted to the player page
 * (`window.top`), which saves them through the normal API with the learner's session. The package
 * frame never talks to the API itself.
 */

/** Messages the API object posts to the player page. */
export interface ScormFrameMessage {
  sf: 'scorm';
  kind: 'initialize' | 'commit' | 'terminate' | 'unload';
  sessionId: string;
  values: Record<string, string>;
}

export interface ScormEngine {
  Initialize(arg: string): string;
  Terminate(arg: string): string;
  GetValue(element: string): string;
  SetValue(element: string, value: string): string;
  Commit(arg: string): string;
  GetLastError(): string;
  GetErrorString(code: string): string;
  GetDiagnostic(code: string): string;
  /** A copy of every value set (or loaded) so far. */
  values(): Record<string, string>;
}

/** Just what the runtime needs from `window`; tests pass a fake. */
export interface RuntimeWindow {
  top: { postMessage(message: unknown, targetOrigin: string): void } | null;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  addEventListener(type: string, fn: () => void): void;
  [key: string]: unknown;
}

export function scormRuntime(win: RuntimeWindow | null, boot: ScormBoot & { post?: (m: ScormFrameMessage) => void }): ScormEngine {
  const v12 = boot.version === '1.2';
  const E = v12
    ? { notInit: 301, afterTerm: 301, undef: 201, ro: 403, wo: 404, type: 405, range: 405, notSet: 0, keyword: 402, gap: 201, children: 202, count: 203, general: 101, already: 101, termBefore: 301, termAfter: 101 }
    : { notInit: 0, afterTerm: 0, undef: 401, ro: 404, wo: 405, type: 406, range: 407, notSet: 403, keyword: 404, gap: 351, children: 301, count: 301, general: 101, already: 103, termBefore: 112, termAfter: 113 };
  const MESSAGES: Record<string, string> = v12
    ? {
        '0': 'No error',
        '101': 'General exception',
        '201': 'Invalid argument error',
        '202': 'Element cannot have children',
        '203': 'Element not an array. Cannot have count.',
        '301': 'Not initialized',
        '401': 'Not implemented error',
        '402': 'Invalid set value, element is a keyword',
        '403': 'Element is read only',
        '404': 'Element is write only',
        '405': 'Incorrect data type',
      }
    : {
        '0': 'No Error',
        '101': 'General Exception',
        '102': 'General Initialization Failure',
        '103': 'Already Initialized',
        '104': 'Content Instance Terminated',
        '111': 'General Termination Failure',
        '112': 'Termination Before Initialization',
        '113': 'Termination After Termination',
        '122': 'Retrieve Data Before Initialization',
        '123': 'Retrieve Data After Termination',
        '132': 'Store Data Before Initialization',
        '133': 'Store Data After Termination',
        '142': 'Commit Before Initialization',
        '143': 'Commit After Termination',
        '201': 'General Argument Error',
        '301': 'General Get Failure',
        '351': 'General Set Failure',
        '391': 'General Commit Failure',
        '401': 'Undefined Data Model Element',
        '402': 'Unimplemented Data Model Element',
        '403': 'Data Model Element Value Not Initialized',
        '404': 'Data Model Element Is Read Only',
        '405': 'Data Model Element Is Write Only',
        '406': 'Data Model Element Type Mismatch',
        '407': 'Data Model Element Value Out Of Range',
        '408': 'Data Model Dependency Not Established',
      };
  const MAX_INDEX = 499;
  const defs = boot.model.map((d) => ({
    d,
    re: new RegExp(
      '^' +
        d.p
          .split('.')
          .map((s) => (s === 'N' ? '(\\d+)' : s === 'T' ? '\\{target=[^}]+\\}' : s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
          .join('\\.') +
        '$',
    ),
  }));
  const values: Record<string, string> = {};
  for (const k of Object.keys(boot.values || {})) values[k] = String(boot.values[k]);
  const ro = boot.ro || {};
  let state: 'new' | 'running' | 'done' = 'new';
  let lastError = 0;
  let timer: unknown = null;
  const readOnlyMode = boot.mode !== 'normal';

  const find = (el: string) => {
    for (const x of defs) {
      const m = x.re.exec(el);
      if (m) return { def: x.d, indexes: m.slice(1).map(Number) };
    }
    return null;
  };
  /** Entries in a collection: one more than the highest index any value uses. */
  const countOf = (prefix: string) => {
    let n = 0;
    const p = prefix + '.';
    for (const k of Object.keys(values)) {
      if (k.indexOf(p) !== 0) continue;
      const i = Number(k.slice(p.length).split('.')[0]);
      if (Number.isInteger(i) && i + 1 > n) n = i + 1;
    }
    return n;
  };
  const fail = (code: number, ret: string) => {
    lastError = code;
    return ret;
  };
  const ok = (ret: string) => {
    lastError = 0;
    return ret;
  };
  const isReal = (s: string) => /^-?(\d+(\.\d*)?|\.\d+)$/.test(s);
  const isTime2004 = (s: string) =>
    /^P(?:\d+Y)?(?:\d+M)?(?:\d+D)?(?:T(?:\d+H)?(?:\d+M)?(?:\d+(?:\.\d{1,2})?S)?)?$/.test(s) && s !== 'P' && s.charAt(s.length - 1) !== 'T';
  const isTime12 = (s: string) => /^\d{2,4}:\d{2}:\d{2}(\.\d{1,2})?$/.test(s);

  /** 0 when the value fits the element's type, else an error code. */
  const check = (d: (typeof defs)[number]['d'], value: string): number => {
    switch (d.t) {
      case 'vocab':
        return d.v && d.v.indexOf(value) >= 0 ? 0 : E.type;
      case 'real': {
        if (!isReal(value)) return E.type;
        const n = Number(value);
        if ((d.min != null && n < d.min) || (d.max != null && n > d.max)) return E.range;
        return 0;
      }
      case 'real12': {
        if (value === '') return 0;
        if (!isReal(value)) return E.type;
        const n = Number(value);
        return n < 0 || n > 100 ? E.range : 0;
      }
      case 'string':
        return value.length > (d.len || 4000) ? E.type : 0;
      case 'time2004':
        return isTime2004(value) ? 0 : E.type;
      case 'time12':
        return isTime12(value) ? 0 : E.type;
      default:
        return E.type;
    }
  };

  const post = (kind: 'initialize' | 'commit' | 'terminate' | 'unload') => {
    if (timer != null && win) win.clearTimeout(timer);
    timer = null;
    const message = { sf: 'scorm' as const, kind, sessionId: boot.sessionId, values: Object.assign({}, values) };
    try {
      if (boot.post) boot.post(message);
      else if (win && win.top) win.top.postMessage(message, boot.parentOrigin);
    } catch {
      /* the player page is gone; nothing more can be saved */
    }
  };
  const schedule = () => {
    if (!win || timer != null) return;
    timer = win.setTimeout(() => {
      timer = null;
      if (state === 'running') post('commit');
    }, boot.debounceMs || 5000);
  };

  const api: ScormEngine = {
    Initialize(arg) {
      if (arg !== '' && arg != null) return fail(v12 ? 201 : 201, 'false');
      if (state === 'running') return fail(E.already, 'false');
      if (state === 'done') return fail(v12 ? 101 : 104, 'false');
      state = 'running';
      post('initialize');
      return ok('true');
    },
    Terminate(arg) {
      if (arg !== '' && arg != null) return fail(201, 'false');
      if (state === 'new') return fail(E.termBefore, 'false');
      if (state === 'done') return fail(E.termAfter, 'false');
      state = 'done';
      post('terminate');
      return ok('true');
    },
    Commit(arg) {
      if (arg !== '' && arg != null) return fail(201, 'false');
      if (state === 'new') return fail(v12 ? 301 : 142, 'false');
      if (state === 'done') return fail(v12 ? 301 : 143, 'false');
      post('commit');
      return ok('true');
    },
    GetValue(el) {
      if (state === 'new') return fail(v12 ? 301 : 122, '');
      if (state === 'done') return fail(v12 ? 301 : 123, '');
      el = String(el == null ? '' : el);
      if (el === '') return fail(v12 ? 201 : 301, '');
      const hit = find(el);
      if (!hit) {
        if (/\._children$/.test(el)) return fail(E.children, '');
        if (/\._count$/.test(el)) return fail(E.count, '');
        return fail(E.undef, '');
      }
      const d = hit.def;
      if (d.a === 'w') return fail(E.wo, '');
      if (d.t === 'children') return ok((d.v || []).join(','));
      if (d.t === 'count') return ok(String(countOf(el.slice(0, -'._count'.length))));
      if (d.t === 'fixed') {
        if (Object.prototype.hasOwnProperty.call(ro, el)) return ok(String(ro[el]));
        if (d.d != null) return ok(d.d);
        return v12 ? ok('') : fail(403, '');
      }
      if (Object.prototype.hasOwnProperty.call(values, el)) return ok(values[el]!);
      if (d.d != null) return ok(d.d);
      return E.notSet ? fail(E.notSet, '') : ok('');
    },
    SetValue(el, value) {
      if (state === 'new') return fail(v12 ? 301 : 132, 'false');
      if (state === 'done') return fail(v12 ? 301 : 133, 'false');
      el = String(el == null ? '' : el);
      const val = String(value == null ? '' : value);
      if (el === '') return fail(v12 ? 201 : 351, 'false');
      const hit = find(el);
      if (!hit) {
        if (/\._(children|count)$/.test(el)) return fail(E.keyword, 'false');
        return fail(E.undef, 'false');
      }
      const d = hit.def;
      if (d.t === 'children' || d.t === 'count') return fail(E.keyword, 'false');
      if (d.a === 'r') return fail(E.ro, 'false');
      // Collections grow one entry at a time: index N may be set only when N <= current count.
      const parts = el.split('.');
      for (let i = 0; i < parts.length; i++) {
        if (!/^\d+$/.test(parts[i]!)) continue;
        const idx = Number(parts[i]);
        if (idx > MAX_INDEX || idx > countOf(parts.slice(0, i).join('.'))) return fail(E.gap, 'false');
      }
      const code = check(d, val);
      if (code) return fail(code, 'false');
      values[el] = val;
      if (!readOnlyMode) schedule();
      return ok('true');
    },
    GetLastError() {
      return String(lastError);
    },
    GetErrorString(code) {
      return MESSAGES[String(code)] || '';
    },
    GetDiagnostic(code) {
      const c = code == null || code === '' ? String(lastError) : String(code);
      return MESSAGES[c] || '';
    },
    values() {
      return Object.assign({}, values);
    },
  };

  if (win) {
    if (v12) {
      win.API = {
        LMSInitialize: api.Initialize,
        LMSFinish: api.Terminate,
        LMSGetValue: api.GetValue,
        LMSSetValue: api.SetValue,
        LMSCommit: api.Commit,
        LMSGetLastError: api.GetLastError,
        LMSGetErrorString: api.GetErrorString,
        LMSGetDiagnostic: api.GetDiagnostic,
      };
    } else {
      win.API_1484_11 = api;
    }
    const leave = () => {
      if (state === 'running') post('unload');
    };
    win.addEventListener('pagehide', leave);
    win.addEventListener('beforeunload', leave);
  }
  return api;
}

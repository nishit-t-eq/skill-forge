/*
 * A small SCORM 2004 API wrapper. It finds the API object the player provides (window.API_1484_11 on
 * this page or a parent page), keeps the session time, and lets the course run without a player too
 * (for example when index.html is opened from disk), in which case nothing is saved.
 */
(function () {
  'use strict';
  var api = null;
  var started = null;
  var finished = false;

  function findApi(win) {
    var tries = 0;
    while (win && tries < 10) {
      try {
        if (win.API_1484_11) return win.API_1484_11;
      } catch (e) {
        return null; // a page from another origin: stop looking
      }
      if (!win.parent || win.parent === win) break;
      win = win.parent;
      tries++;
    }
    return null;
  }

  function duration(ms) {
    var s = Math.max(0, Math.round(ms / 1000));
    return 'PT' + Math.floor(s / 3600) + 'H' + Math.floor((s % 3600) / 60) + 'M' + (s % 60) + 'S';
  }

  var Scorm = {
    /** True when a player is present and the session started. */
    connected: false,
    init: function () {
      api = findApi(window) || (window.opener ? findApi(window.opener) : null);
      started = Date.now();
      if (!api) return false;
      Scorm.connected = api.Initialize('') === 'true';
      return Scorm.connected;
    },
    get: function (name) {
      if (!Scorm.connected) return '';
      return api.GetValue(name);
    },
    set: function (name, value) {
      if (!Scorm.connected) return false;
      var ok = api.SetValue(name, String(value)) === 'true';
      if (!ok && window.console) console.warn('SCORM SetValue failed', name, api.GetLastError(), api.GetErrorString(api.GetLastError()));
      return ok;
    },
    commit: function () {
      return Scorm.connected ? api.Commit('') === 'true' : false;
    },
    /** Ends the session. `exit`: 'suspend' to come back later, '' or 'normal' when done. */
    finish: function (exit) {
      if (!Scorm.connected || finished) return false;
      finished = true;
      Scorm.set('cmi.session_time', duration(Date.now() - started));
      Scorm.set('cmi.exit', exit || '');
      return api.Terminate('') === 'true';
    }
  };

  window.addEventListener('pagehide', function () {
    if (Scorm.connected && !finished) Scorm.finish('suspend');
  });
  window.Scorm = Scorm;
})();

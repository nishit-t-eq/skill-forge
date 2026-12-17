/* global localStorage, document */
// Applies the saved dark theme before the app draws, so the page does not flash light.
// A separate file (not inline) because the site's Content Security Policy blocks inline scripts.
try {
  if (localStorage.getItem('sf-theme') === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
} catch {
  // Storage can be blocked (private mode); the light theme is used then.
}

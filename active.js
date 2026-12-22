/* Snaffle - keep a site active.

   Loaded only into the sites the user has listed, into the page's own world
   and before any of the page's scripts. From then on the page is never told
   that it has stopped being looked at: it reads as visible and focused, and
   the events that say otherwise are stopped before the page hears them.

   What this does not change is what Chrome itself does to a tab that is not
   in front: timers still run slower there and animation frames still stop.
   Only what the page is told changes.

   This file talks to nothing. It has no access to the extension and sends
   no messages. */

(() => {
  const MARK = Symbol.for('snaffle.keepActive');
  if (window[MARK]) return;
  try { Object.defineProperty(window, MARK, { value: true }); } catch (_) { return; }

  // What the page reads when it asks.
  const always = (name, value) => {
    try {
      Object.defineProperty(Document.prototype, name, { get() { return value; }, enumerable: true, configurable: true });
    } catch (_) {}
  };
  always('visibilityState', 'visible');
  always('hidden', false);
  always('webkitVisibilityState', 'visible');
  always('webkitHidden', false);
  try {
    Object.defineProperty(Document.prototype, 'hasFocus', {
      value: function hasFocus() { return true; }, writable: true, enumerable: true, configurable: true
    });
  } catch (_) {}

  // What the page is told. A listener on the window, in the capture phase, is
  // the first to hear anything, so stopping an event here keeps it from every
  // listener the page has, however it was attached. Only events from the
  // browser are stopped: one the page sends to itself is its own business.
  const stop = (type, mine) => {
    window.addEventListener(type, (e) => {
      if (e.isTrusted && mine(e)) e.stopImmediatePropagation();
    }, true);
  };
  const whole = (e) => e.target === window || e.target === document;

  // Another tab was chosen, or the window was covered or minimised.
  stop('visibilitychange', () => true);
  stop('webkitvisibilitychange', () => true);
  // Another window or program was clicked into. A field inside the page
  // losing focus is a different thing and is left alone.
  stop('blur', whole);
  // The pointer left the page altogether.
  stop('mouseleave', (e) => e.target === document || e.target === document.documentElement);
})();

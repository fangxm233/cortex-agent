// Evaluated before pdf.js in the render worker: pdf.js reads two things off a `window`.
// - Its page painter paces itself with window.requestAnimationFrame and, with no window, chains
//   promises instead — the worker would then not return to its event loop until a page is done, so
//   a cancel had to wait for it. Yielding through setTimeout lets messages in between slices.
// - Its core, on loading into a scope with no window, takes the scope over as a pdf.js worker of
//   its own; here the core runs in-thread for the painter, so it must not.

const scope = globalThis as { window?: unknown };

scope.window ??= {
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0),
  cancelAnimationFrame: (handle: number) => clearTimeout(handle),
};

export {};

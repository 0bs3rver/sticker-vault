/**
 * 极简状态（发布订阅，~30 行）
 * @template T
 * @param {T} initialState
 */
export function createStore(initialState) {
  /** @type {T} */
  let state = { ...initialState };
  /** @type {Set<(s: T) => void>} */
  const listeners = new Set();

  return {
    getState: () => state,
    setState(patch) {
      const next = typeof patch === 'function' ? patch(state) : patch;
      state = { ...state, ...next };
      for (const fn of listeners) fn(state);
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

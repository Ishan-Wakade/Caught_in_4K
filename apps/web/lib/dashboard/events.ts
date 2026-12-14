type DashboardEvent = { type: string; payload: unknown };
type Listener = (event: DashboardEvent) => void;

// Share listeners across independently bundled route modules in this process.
const processState = globalThis as typeof globalThis & { dashboardListeners?: Set<Listener> };
const listeners = processState.dashboardListeners ??= new Set<Listener>();

export function subscribeDashboardEvents(listener: Listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function emitDashboardEvent(type: string, payload: unknown) {
  for (const listener of listeners) {
    try {
      listener({ type, payload });
    } catch {
      // A disconnected client must never turn a committed write into an error.
      listeners.delete(listener);
    }
  }
}

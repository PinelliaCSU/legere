// Opt-in, tab-local, bounded. No titles, paths, input strings or extracted text.
type Metrics = Record<string, number | boolean | string>;
export type Trace = (event: string, detail?: Metrics) => void;
export function createTrace(session: number): Trace {
  try {
    if (typeof sessionStorage !== "undefined" && sessionStorage.getItem("legere.perf") === "1") {
      return (event, detail) => window.dispatchEvent(new CustomEvent("legere:perf", {
        detail: { session, event, time: performance.now(), ...detail },
      }));
    }
  } catch { /* storage may be disabled */ }
  return () => {};
}

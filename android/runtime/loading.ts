// Shared page bootstrap for the native players. Older hosts still receive a
// readable status line. Newer hosts draw the measured fraction in their own UI.
export function installLoading(rt: object, send: (message: object) => void) {
  let previous = "";
  const loading = ({ stage, fraction }: { stage: string; fraction: number }) => {
    if (typeof stage !== "string" || !stage.trim() || !Number.isFinite(fraction)) throw new TypeError("Invalid loading progress");
    const label = stage.trim().slice(0, 120), percent = Math.floor(100 * Math.min(1, Math.max(0, fraction)));
    const message = label + " (" + percent + "%)";
    if (previous === message) return;
    previous = message;
    send({ type: "status", message, label, percent });
  };
  Object.defineProperty(rt, "loading", { value: loading, configurable: true, enumerable: true });
}

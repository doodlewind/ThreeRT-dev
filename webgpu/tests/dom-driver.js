// Appended to a private copy of hud.js by check-hybrid-dom. These events run
// inside the real system view. There are no test hooks in the shipped bridge.
(() => {
  let sent = false, asked = false;
  const tick = setInterval(() => {
    const output = document.querySelector("output");
    if (sent) {
      const dialog = document.querySelector("dialog"), field = dialog.querySelector("input");
      if (!asked && dialog.matches(":modal") && document.activeElement === field) {
        asked = true;
        field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", code: "Enter" }));
      }
      if (output?.textContent === "updated" && !dialog.open && document.activeElement === document.querySelector("button.done")) {
        clearInterval(tick);
        // Let the desktop compositor present the final state for pixel checks.
        setTimeout(() => document.querySelector("button span").click(), 1500);
      }
      return;
    }
    if (output?.textContent !== "ready" || document.querySelector("img")?.naturalWidth !== 24) return;
    const field = document.querySelector("input[type=text]");
    if (field.maxLength !== 20 || field.inputMode !== "search" || document.querySelector("input[type=range]").value !== "40") return;
    const canvas = document.querySelector("canvas");
    const button = document.querySelector("button");
    const swatch = document.querySelector("#swatch");
    if (!swatch || swatch.getContext("2d").getImageData(1, 1, 1, 1).data[0] !== 237) return;
    const [width, height] = canvas.dataset.window.split(",").map(Number);
    if (document.querySelector("script,iframe,[onclick]") || window.unsafe || window.__native ||
        Math.abs(innerWidth - width) > 1 || Math.abs(innerHeight - height) > 1 ||
        getComputedStyle(document.body).backgroundColor !== "rgba(0, 0, 0, 0)" ||
        getComputedStyle(canvas).opacity !== "0" || getComputedStyle(output).color !== "rgb(20, 60, 80)" ||
        !button.contains(document.elementFromPoint(80, 42)) || document.elementFromPoint(320, 120) !== canvas) {
      clearInterval(tick);
      // Make the guest report a failed round trip rather than hanging.
      button.click();
      return;
    }
    sent = true;
    const range = document.querySelector("input[type=range]");
    range.value = "73";
    range.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("input[type=checkbox]").click();
    const choice = document.querySelector("select");
    choice.selectedIndex = 1;
    choice.dispatchEvent(new Event("change", { bubbles: true }));
    const text = document.querySelector("input[type=text]");
    text.focus();
    // (A window that is not in front hears of no focus.)
    if (!document.hasFocus()) text.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    text.dispatchEvent(new CompositionEvent("compositionend", { data: "文字", bubbles: true }));
    text.value = "文字";
    text.dispatchEvent(new InputEvent("input", { data: text.value, inputType: "insertText", bubbles: true }));
    text.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "K", code: "KeyK", shiftKey: true }));
    const mouse = { bubbles: true, pointerId: 8, pointerType: "mouse", clientX: 320, clientY: 120 };
    canvas.dispatchEvent(new PointerEvent("pointerdown", { ...mouse, buttons: 1 }));
    button.dispatchEvent(new PointerEvent("pointerup", mouse));
    canvas.dispatchEvent(new WheelEvent("wheel", { ...mouse, deltaY: 12 }));
    button.querySelector("span").click();
  }, 30);
})();

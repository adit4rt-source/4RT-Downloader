// Small DOM helpers for the popup and the options page. Text is only ever put in with textContent and
// icons are built with the DOM API: nothing that comes from a page or from the network is parsed as HTML.
(function (root) {
  const FourRT = (root.FourRT = root.FourRT || {});
  const SVG = "http://www.w3.org/2000/svg";

  const ICONS = {
    sliders: "M4 21v-7 M4 10V3 M12 21v-9 M12 8V3 M20 21v-5 M20 12V3 M1 14h6 M9 8h6 M17 16h6",
    open: "M15 3h6v6 M10 14 21 3 M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
    pause: "M6 4h4v16H6z M14 4h4v16h-4z",
    play: "M7 4l13 8-13 8z",
    folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
    file: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z M14 3v5h5",
    download: "M12 3v12 M7 10l5 5 5-5 M5 21h14",
    link: "M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7 M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7",
    text: "M5 5h14 M12 5v15 M9 20h6",
    globe: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M3 12h18 M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z",
    check: "M20 6 9 17l-5-5",
    alert: "M12 9v4 M12 17h.01 M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z",
    clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M12 7v5l3 2",
    magnet: "M6 3v8a6 6 0 0 0 12 0V3 M6 7h4 M14 7h4",
    film: "M4 4h16v16H4z M4 9h16 M4 15h16 M9 4v16 M15 4v16",
  };

  FourRT.icon = function (name) {
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", "ic");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", ICONS[name] || ICONS.file);
    svg.append(path);
    return svg;
  };

  FourRT.el = function (tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };

  /** A button with an icon and/or a label. */
  FourRT.button = function (className, iconName, label, title) {
    const b = FourRT.el("button", className);
    b.type = "button";
    if (iconName) b.append(FourRT.icon(iconName));
    if (label) b.append(document.createTextNode(label));
    if (title) {
      b.title = title;
      b.setAttribute("aria-label", title);
    }
    return b;
  };

  /** chrome.runtime.sendMessage as a promise; null when the background cannot be reached. */
  FourRT.send = (message) =>
    new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (res) => resolve(chrome.runtime.lastError ? null : res));
      } catch {
        resolve(null);
      }
    });

  /** Wears the theme the app uses: the one it last reported, or Dark / Light by the system setting. */
  FourRT.wearSavedTheme = async function () {
    let id = "";
    try {
      id = (await chrome.storage.local.get("theme")).theme || "";
    } catch {
      // storage not reachable
    }
    if (!id) id = matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
    FourRT.applyTheme(id);
  };

  const timers = new Map();
  /** Shows `text` in `target` for a few seconds. */
  FourRT.say = function (target, text, bad = false) {
    target.textContent = text;
    target.classList.toggle("bad", bad);
    clearTimeout(timers.get(target));
    if (text) timers.set(target, setTimeout(() => (target.textContent = ""), 3500));
  };

  FourRT.verdict = function (res, okText) {
    if (res && res.ok) return [okText, false];
    if (res && res.duplicate) return ["Already in your 4RT list", false];
    return [(res && res.error) || "4RT did not answer", true];
  };

  /** Firefox does not grant the sites an extension asks for at install: this asks for them (needs a click). */
  FourRT.hasSiteAccess = async function () {
    try {
      if (!chrome.permissions || !chrome.permissions.contains) return true;
      return await chrome.permissions.contains({ origins: ["<all_urls>"] });
    } catch {
      return true;
    }
  };
  FourRT.askSiteAccess = async function () {
    try {
      return await chrome.permissions.request({ origins: ["<all_urls>"] });
    } catch {
      return false;
    }
  };
})(globalThis);

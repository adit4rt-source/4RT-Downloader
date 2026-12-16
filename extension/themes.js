// The ten themes of the 4RT app, as colours the popup and the options page can wear.
// Generated from ui/css/app.css and ui/css/themes.css (the same values); the app tells the extension which
// theme is chosen (GET /ping), so the toolbar popup matches the window the user already knows.
(function (root) {
  const FourRT = (root.FourRT = root.FourRT || {});

  FourRT.THEMES = {
    dark: {name: "Dark",base: "dark",bg: "#0f1115",surface: "#161920",surface2: "#1b1f27",hover: "#222733",border: "#252a35",borderStrong: "#343b49",text: "#e9ebf0",muted: "#9aa2b1",accent: "#4c8dff",accentText: "#ffffff",ok: "#34c77b",warn: "#e6b422",err: "#f0565b",radius: "8px",radiusSm: "5px",font: "\"Segoe UI Variable Text\", \"Segoe UI\", system-ui, sans-serif",display: "\"Segoe UI\", system-ui, sans-serif"},
    light: {name: "Light",base: "light",bg: "#f3f5f8",surface: "#ffffff",surface2: "#f6f7fa",hover: "#eceff4",border: "#e1e5ec",borderStrong: "#ccd2dd",text: "#14171d",muted: "#566072",accent: "#2563eb",accentText: "#ffffff",ok: "#138a4b",warn: "#a8780a",err: "#d12f35",radius: "8px",radiusSm: "5px",font: "\"Segoe UI Variable Text\", \"Segoe UI\", system-ui, sans-serif",display: "\"Segoe UI\", system-ui, sans-serif"},
    modern: {name: "Modern",base: "dark",bg: "#0b0c1a",surface: "rgba(255, 255, 255, 0.045)",surface2: "rgba(255, 255, 255, 0.07)",hover: "rgba(255, 255, 255, 0.09)",border: "rgba(255, 255, 255, 0.08)",borderStrong: "rgba(255, 255, 255, 0.16)",text: "#f1f2ff",muted: "#a8abd0",accent: "#8b5cf6",accentText: "#ffffff",ok: "#34d399",warn: "#fbbf24",err: "#fb7185",radius: "12px",radiusSm: "8px",font: "\"Segoe UI Variable Text\", \"Segoe UI\", system-ui, sans-serif",display: "\"Segoe UI Variable Display\", \"Segoe UI\", system-ui, sans-serif"},
    clean: {name: "Clean",base: "light",bg: "#ffffff",surface: "#ffffff",surface2: "#fafafa",hover: "#f4f4f5",border: "#ededf0",borderStrong: "#dcdce1",text: "#18181b",muted: "#5f5f6b",accent: "#18181b",accentText: "#ffffff",ok: "#16a34a",warn: "#ca8a04",err: "#dc2626",radius: "8px",radiusSm: "6px",font: "\"Segoe UI Variable Text\", \"Segoe UI\", system-ui, sans-serif",display: "\"Segoe UI Variable Display\", \"Segoe UI\", system-ui, sans-serif"},
    classic: {name: "Classic",base: "light",bg: "#d4d0c8",surface: "#ffffff",surface2: "#ece9e3",hover: "#e9eef8",border: "#c7c3bb",borderStrong: "#808080",text: "#000000",muted: "#383838",accent: "#0a246a",accentText: "#ffffff",ok: "#007a00",warn: "#9a7000",err: "#c00000",radius: "0px",radiusSm: "0px",font: "Tahoma, Verdana, \"Segoe UI\", sans-serif",display: "Tahoma, Verdana, \"Segoe UI\", sans-serif"},
    elegant: {name: "Elegant",base: "dark",bg: "#0d0c0a",surface: "#14120f",surface2: "#1a1814",hover: "#221e18",border: "#29251e",borderStrong: "#3c3528",text: "#f2ebdc",muted: "#b3a88f",accent: "#c9a45c",accentText: "#17120a",ok: "#8fbf8f",warn: "#d8a44a",err: "#d47766",radius: "4px",radiusSm: "3px",font: "\"Segoe UI Variable Text\", \"Segoe UI\", system-ui, sans-serif",display: "\"Palatino Linotype\", \"Book Antiqua\", Georgia, \"Times New Roman\", serif"},
    retro: {name: "Retro",base: "light",bg: "#f3e6cf",surface: "#fbf2e1",surface2: "#f6e8cf",hover: "#f0dcbb",border: "#e4cfab",borderStrong: "#caa977",text: "#3b2416",muted: "#7b5a43",accent: "#d9622b",accentText: "#fff7ea",ok: "#5d8a2f",warn: "#c98a12",err: "#b8322a",radius: "12px",radiusSm: "8px",font: "\"Trebuchet MS\", \"Segoe UI\", sans-serif",display: "\"Cooper Black\", \"Rockwell Extra Bold\", Rockwell, Georgia, serif"},
    pixel: {name: "Pixel",base: "dark",bg: "#1b1d33",surface: "#26294a",surface2: "#2f335c",hover: "#3b4072",border: "#0d0e1c",borderStrong: "#000000",text: "#fff6e0",muted: "#c0c3e6",accent: "#ffd23f",accentText: "#1b1d33",ok: "#3ddc84",warn: "#ff9f1c",err: "#ff4d6d",radius: "0px",radiusSm: "0px",font: "\"Lucida Console\", Consolas, monospace",display: "\"4RT Pixel\", \"Lucida Console\", Consolas, monospace"},
    chibi: {name: "Chibi",base: "light",bg: "#fff4f9",surface: "#ffffff",surface2: "#fff0f7",hover: "#ffe6f2",border: "#ffd9ea",borderStrong: "#f9bcd7",text: "#4b3654",muted: "#86709a",accent: "#ff6fae",accentText: "#ffffff",ok: "#3fbf94",warn: "#ffa23a",err: "#ff5c7a",radius: "16px",radiusSm: "10px",font: "\"Segoe UI Variable Text\", \"Segoe UI\", system-ui, sans-serif",display: "\"Comic Sans MS\", \"Segoe Print\", \"Chalkboard SE\", cursive"},
    hacker: {name: "Hacker",base: "dark",bg: "#010403",surface: "#040b07",surface2: "#061209",hover: "#0a1f12",border: "#0d3a1d",borderStrong: "#155c2d",text: "#4dff88",muted: "#2ec765",accent: "#39ff14",accentText: "#001a04",ok: "#39ff14",warn: "#e8ff3a",err: "#ff3b5c",radius: "0px",radiusSm: "0px",font: "\"Cascadia Mono\", Consolas, \"Lucida Console\", monospace",display: "\"Cascadia Mono\", Consolas, \"Lucida Console\", monospace"},
  };

  const VARS = {
    bg: '--bg', surface: '--surface', surface2: '--surface-2', hover: '--hover', border: '--border', borderStrong: '--border-strong',
    text: '--text', muted: '--muted', accent: '--accent', accentText: '--accent-text', ok: '--ok', warn: '--warn', err: '--err',
    radius: '--radius', radiusSm: '--radius-sm', font: '--font', display: '--display',
  };

  /** Puts the colours of theme `id` (an unknown id gives Dark) on `el`; returns the id actually used. */
  FourRT.applyTheme = function (id, el) {
    const key = Object.prototype.hasOwnProperty.call(FourRT.THEMES, id) ? id : 'dark';
    const t = FourRT.THEMES[key];
    const target = el || root.document.documentElement;
    for (const [prop, name] of Object.entries(VARS)) target.style.setProperty(name, t[prop]);
    target.style.colorScheme = t.base;
    target.dataset.theme = key;
    return key;
  };
})(globalThis);

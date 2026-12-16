//! The interface themes. The pages style themselves (ui/css/themes.css); the backend only needs
//! to know which names are valid, and how a new window should look before its page is drawn
//! (light or dark frame, background colour).

/// `(name, light, background)`. Keep in step with `U.THEMES` in ui/js/util.js and with
/// ui/css/themes.css — a test below checks all three.
const THEMES: &[(&str, bool, (u8, u8, u8))] = &[
    ("dark", false, (15, 17, 21)),
    ("light", true, (243, 245, 248)),
    ("modern", false, (11, 12, 26)),
    ("clean", true, (255, 255, 255)),
    ("classic", true, (212, 208, 200)),
    ("elegant", false, (13, 12, 10)),
    ("retro", true, (243, 230, 207)),
    ("pixel", false, (27, 29, 51)),
    ("chibi", true, (255, 244, 249)),
    ("hacker", false, (1, 4, 3)),
];

pub const DEFAULT_THEME: &str = "dark";

/// A known theme name, or the default for anything else (old files, typos, hand edits).
pub fn normalize(name: &str) -> String {
    let wanted = name.trim().to_ascii_lowercase();
    THEMES
        .iter()
        .find(|t| t.0 == wanted)
        .map(|t| t.0)
        .unwrap_or(DEFAULT_THEME)
        .to_string()
}

/// How a window in `theme` looks before its page has drawn: light frame or not, and the colour.
pub fn window_look(theme: &str) -> (bool, (u8, u8, u8)) {
    let name = normalize(theme);
    THEMES
        .iter()
        .find(|t| t.0 == name)
        .map(|t| (t.1, t.2))
        .unwrap_or((false, (15, 17, 21)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_names_fall_back_to_dark() {
        assert_eq!(normalize("retro"), "retro");
        assert_eq!(normalize("  Hacker "), "hacker");
        assert_eq!(normalize(""), "dark");
        assert_eq!(normalize("solarized"), "dark");
        assert_eq!(window_look("nope"), window_look("dark"));
        assert!(window_look("classic").0);
        assert!(!window_look("pixel").0);
    }

    #[test]
    fn the_three_theme_lists_agree() {
        let css = include_str!("../../ui/css/themes.css");
        let css_base = include_str!("../../ui/css/app.css");
        let js = include_str!("../../ui/js/util.js");
        for (name, light, _) in THEMES {
            let selector = format!("html[data-theme=\"{name}\"]");
            assert!(
                css.contains(&selector) || css_base.contains(&selector),
                "{name} has no styles in themes.css / app.css"
            );
            let base = if *light { "light" } else { "dark" };
            let entry = format!("id: \"{name}\", name:");
            let line = js
                .lines()
                .find(|l| l.contains(&entry))
                .unwrap_or_else(|| panic!("{name} is missing from U.THEMES in util.js"));
            assert!(line.contains(&format!("base: \"{base}\"")), "{name} should be a {base} theme in util.js");
        }
        // …and nothing in util.js that the backend would turn into "dark".
        let listed = js
            .lines()
            .filter(|l| l.trim_start().starts_with("{ id: \"") && l.contains("base: \""))
            .count();
        assert_eq!(listed, THEMES.len(), "util.js lists a theme the backend does not know");

        // The browser extension wears the same themes (extension/themes.js).
        let ext = include_str!("../../extension/themes.js");
        for (name, light, _) in THEMES {
            let line = ext
                .lines()
                .find(|l| l.trim_start().starts_with(&format!("{name}: {{")))
                .unwrap_or_else(|| panic!("{name} is missing from extension/themes.js"));
            let base = if *light { "light" } else { "dark" };
            assert!(line.contains(&format!("base: \"{base}\"")), "{name} should be a {base} theme in the extension");
        }
        let in_ext = ext.lines().filter(|l| l.contains("base: \"")).count();
        assert_eq!(in_ext, THEMES.len(), "extension/themes.js lists a theme the backend does not know");
    }

    /// The Pixel theme's font travels with the app (the UI is embedded at build time, so
    /// everything in ui/ is inside the exe), and the licence has to stay next to it.
    #[test]
    fn the_pixel_font_is_bundled_with_its_licence() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../ui/fonts");
        let font = std::fs::read(dir.join("PixelifySans-wght.ttf")).expect("the Pixel font is missing from ui/fonts");
        assert_eq!(&font[..4], &[0u8, 1, 0, 0], "ui/fonts/PixelifySans-wght.ttf is not a TrueType file");
        assert!(font.len() > 20_000, "the font file looks cut short ({} bytes)", font.len());
        let licence = std::fs::read_to_string(dir.join("OFL.txt")).expect("OFL.txt must stay next to the font");
        assert!(licence.contains("SIL OPEN FONT LICENSE"), "ui/fonts/OFL.txt is not the font's licence");
        let css = include_str!("../../ui/css/themes.css");
        assert!(css.contains("url(\"../fonts/PixelifySans-wght.ttf\")"), "themes.css does not load the bundled font");
        assert!(css.contains("--font-display: \"4RT Pixel\""), "the Pixel theme does not use the font");
    }
}

// Shared by the service worker (importScripts), the page script and the popup.
// Plain script, no modules. The three tables mirror MEDIA_SOURCES, AUDIO_FIRST and
// ORIGINAL_QUALITY in src-tauri/src/util.rs and ui/js/util.js — a Rust test compares all of
// them, so adding a site means adding one line in each of the three places.
(function (root) {
  const FourRT = (root.FourRT = root.FourRT || {});

  FourRT.MEDIA_SOURCES = [
    ["YouTube", ["youtube.com", "youtu.be", "youtube-nocookie.com"]],
    ["TikTok", ["tiktok.com"]],
    ["Instagram", ["instagram.com"]],
    ["X", ["x.com", "twitter.com"]],
    ["Facebook", ["facebook.com", "fb.watch"]],
    ["Reddit", ["reddit.com", "v.redd.it", "redd.it"]],
    ["Twitch", ["twitch.tv"]],
    ["Bilibili", ["bilibili.com", "b23.tv", "bilibili.tv"]],
    ["SoundCloud", ["soundcloud.com", "snd.sc"]],
    ["Vimeo", ["vimeo.com"]],
    ["Pinterest", ["pinterest.com", "pin.it"]],
    ["Threads", ["threads.net", "threads.com"]],
    ["Dailymotion", ["dailymotion.com", "dai.ly"]],
    ["Bluesky", ["bsky.app"]],
    ["Tumblr", ["tumblr.com"]],
    ["Snapchat", ["snapchat.com"]],
    ["Streamable", ["streamable.com"]],
    ["Loom", ["loom.com"]],
    ["Rutube", ["rutube.ru"]],
    ["VK", ["vk.com", "vk.ru", "vkvideo.ru"]],
    ["OK.ru", ["ok.ru"]],
    ["Newgrounds", ["newgrounds.com"]],
    ["Xiaohongshu", ["xiaohongshu.com", "xhslink.com"]],
    ["Odysee", ["odysee.com"]],
    ["Rumble", ["rumble.com"]],
    ["Bandcamp", ["bandcamp.com"]],
    ["Mixcloud", ["mixcloud.com"]],
    ["Niconico", ["nicovideo.jp", "nico.ms"]],
    ["Kick", ["kick.com"]],
    ["TED", ["ted.com"]],
  ];
  FourRT.AUDIO_FIRST = new Set(["SoundCloud", "Bandcamp", "Mixcloud"]);
  FourRT.ORIGINAL_QUALITY = new Set([
    "YouTube Shorts", "TikTok", "Instagram", "X", "Reddit", "Pinterest", "Threads", "Bluesky",
    "Tumblr", "Snapchat", "Streamable", "Loom", "Newgrounds", "Xiaohongshu",
  ]);

  const hostMatches = (h, d) => h === d || h.endsWith("." + d);

  FourRT.isMagnet = (s) => /^\s*magnet:\?/i.test(String(s || ""));

  /** An address the bridge accepts: http(s) or a magnet link. */
  FourRT.isDownloadable = (s) => FourRT.isMagnet(s) || /^https?:\/\//i.test(String(s || "").trim());

  /**
   * `{ site, audioFirst, autoOriginal }` for a page 4RT can download through yt-dlp, else `null`.
   * Home pages and listings (nothing specific to download) give `null` as well.
   */
  FourRT.classify = function (rawUrl) {
    let u;
    try {
      u = new URL(rawUrl);
    } catch {
      return null;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const h = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();
    for (const [label, hosts] of FourRT.MEDIA_SOURCES) {
      if (!hosts.some((d) => hostMatches(h, d))) continue;
      if (path.length <= 1 && !hostMatches(h, "youtu.be")) return null;
      const shorts = label === "YouTube" && path.startsWith("/shorts/");
      if (label === "YouTube" && hostMatches(h, "youtube.com") && !shorts && !/^\/(watch|live|embed|playlist)/.test(path)) return null;
      const site = shorts ? "YouTube Shorts" : label;
      return { site, audioFirst: FourRT.AUDIO_FIRST.has(label), autoOriginal: FourRT.ORIGINAL_QUALITY.has(site) };
    }
    return null;
  };

  /** File types worth offering when "send the links of this page" is used. */
  FourRT.FILE_EXT_SOURCE =
    "\\.(zip|rar|7z|tar|gz|tgz|bz2|xz|iso|img|dmg|exe|msi|apk|deb|rpm|appimage|pkg|pdf|epub|mobi|djvu|docx?|xlsx?|pptx?|csv|mp4|mkv|webm|avi|mov|wmv|flv|m4v|mp3|m4a|aac|opus|flac|wav|ogg|jpe?g|png|gif|webp|bmp|torrent)$";
})(globalThis);

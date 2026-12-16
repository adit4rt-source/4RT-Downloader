// Magnet links: a click on one opens 4RT's Add window (where the files of the torrent can be picked)
// instead of the browser asking which program should handle "magnet:". Runs in every frame.
// If 4RT is not running the click is left to the browser/OS exactly as if this script did not exist.
(() => {
  if (window.__fourRtLinks) return;
  window.__fourRtLinks = true;

  let enabled = true;
  try {
    chrome.storage.local
      .get("magnets")
      .then((r) => {
        enabled = r.magnets !== false;
      })
      .catch(() => {});
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.magnets) enabled = changes.magnets.newValue !== false;
    });
  } catch {
    return; // the extension was reloaded or removed while this page stayed open
  }

  document.addEventListener(
    "click",
    (e) => {
      if (!enabled || e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      const target = e.target;
      const a = target && target.closest ? target.closest("a[href]") : null;
      if (!a || !/^magnet:\?/i.test(a.getAttribute("href") || "")) return;
      if (!chrome.runtime || !chrome.runtime.id) return;

      const href = a.href;
      e.preventDefault();
      e.stopPropagation();
      try {
        chrome.runtime.sendMessage({ type: "open-4rt", url: href }, (res) => {
          if (chrome.runtime.lastError || !res || !res.ok) location.href = href; // 4RT is not running: the OS decides
        });
      } catch {
        location.href = href;
      }
    },
    true
  );
})();

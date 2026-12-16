/* 4RT — "When done" (quit / sleep / shut down), the clipboard prompt, schedule notices
   and "Verify checksum". */
(function () {
  "use strict";

  const RT = window.RT;
  const U = RT.util;
  const S = RT.state;
  const $ = RT.$;

  // ───────────────────────────── When done ─────────────────────────────

  const AFTER = [
    { id: "none", label: "Do nothing", short: "When done" },
    { id: "quit", label: "Close 4RT", short: "Then: close 4RT" },
    { id: "sleep", label: "Put the computer to sleep", short: "Then: sleep" },
    { id: "shutdown", label: "Shut down the computer", short: "Then: shut down" },
  ];
  let afterAction = "none";
  let countdown = 0;

  async function setAfter(id) {
    const snap = await RT.safe(RT.invoke("set_after_action", { action: id }));
    if (!snap) return;
    RT.applySnapshot(snap);
    if (id === "none") return;
    const busy = S.downloads.some(U.isActive);
    const what = AFTER.find((a) => a.id === id).label.toLowerCase();
    RT.toast(busy ? `4RT will ${what} when every download has finished.` : `Nothing is downloading yet: 4RT will ${what} once the next downloads finish.`, "info", 5000);
  }

  $("btn-after").addEventListener("click", () => {
    const menu = $("after-menu");
    RT.fillMenu(menu, [
      { header: "When every download has finished" },
      ...AFTER.map((a) => ({ label: a.label, radio: true, checked: a.id === afterAction, action: () => setAfter(a.id) })),
    ]);
    RT.toggleMenu(menu, $("btn-after"));
  });
  $("after-cancel").addEventListener("click", () => setAfter("none"));

  RT.on("state", () => {
    const action = S.afterAction || "none";
    if (action !== afterAction) {
      afterAction = action;
      const a = AFTER.find((x) => x.id === action) || AFTER[0];
      $("after-label").textContent = a.short;
      $("btn-after").classList.toggle("armed", action !== "none");
    }
    const left = S.afterCountdown || 0;
    if (left !== countdown) {
      countdown = left;
      const banner = $("after-banner");
      banner.hidden = !left;
      if (left) {
        const verb = { quit: "close", sleep: "put the computer to sleep", shutdown: "shut down the computer" }[action] || "continue";
        $("after-text").textContent = `All downloads finished. 4RT will ${verb} in ${left} s.`;
      }
    }
  });

  // ───────────────────────────── clipboard / schedule ─────────────────────────────

  RT.on("clipboard-links", (payload) => {
    const urls = (payload && payload.urls) || [];
    if (!urls.length) return;
    const text = urls.length === 1 ? `Link copied: ${U.hostOf(urls[0]) || urls[0]}` : `${urls.length} links copied`;
    RT.toast(text, "info", 9000, {
      label: "Download",
      run: () => RT.emit("open-add", urls.length === 1 ? { url: urls[0] } : { urls }),
    });
  });

  RT.on("schedule-event", (what) => {
    RT.toast(what === "start" ? "Scheduler: the queue started." : "Scheduler: the queue paused.", "info", 5000);
  });

  // ───────────────────────────── checksum ─────────────────────────────

  let ckId = null;

  function showResult(res) {
    const box = $("ck-result");
    box.hidden = false;
    box.className = `ck-result ${res.matches === true ? "ok" : res.matches === false ? "bad" : ""}`;
    $("ck-verdict").textContent =
      res.matches === true
        ? `✓ ${res.algo.toUpperCase()} matches — the file is intact.`
        : res.matches === false
        ? `✗ ${res.algo.toUpperCase()} does NOT match. The file is damaged or not the one the website meant.`
        : `${res.algo.toUpperCase()} of the file:`;
    $("ck-hash").textContent = res.actual;
    $("ck-copy").hidden = false;
  }

  RT.on("verify-checksum", (id) => {
    const d = S.byId.get(id);
    if (!d) return;
    ckId = id;
    $("ck-file").textContent = d.filename;
    $("ck-file").title = d.save_path || d.filename;
    $("ck-expected").value = d.checksum_expected || "";
    $("ck-result").hidden = true;
    $("ck-copy").hidden = true;
    if (d.checksum) {
      const [algo, actual] = d.checksum.split(":");
      showResult({ algo, actual, matches: d.checksum_ok });
    }
    RT.openModal("modal-checksum", "ck-expected");
  });

  $("ck-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!ckId) return;
    const btn = $("ck-run");
    btn.disabled = true;
    btn.textContent = "Checking…";
    try {
      const expected = $("ck-expected").value.trim();
      const res = await RT.invoke("verify_checksum", { id: ckId, expected: expected || null, algo: null });
      showResult(res);
    } catch (err) {
      const box = $("ck-result");
      box.hidden = false;
      box.className = "ck-result bad";
      $("ck-verdict").textContent = RT.errorText(err);
      $("ck-hash").textContent = "";
    } finally {
      btn.disabled = false;
      btn.textContent = "Verify";
    }
  });
  $("ck-copy").addEventListener("click", () => RT.copyText($("ck-hash").textContent, "Hash copied"));
})();

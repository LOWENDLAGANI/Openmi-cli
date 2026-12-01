// Openmi Adsterra Responsive Banner Loader
//
// Desktop (>= 768px): 728x90 Leaderboard
// Mobile  (< 768px):  320x50 Banner
// Each banner runs inside an isolated srcdoc iframe so `atOptions` never collides
// with page scripts, and includes `data-cfasync="false"` for Cloudflare compatibility.

(function () {
  const ADSTERRA_BANNERS = {
    desktop: {
      key: "8fb24c62ba068f85c4fc3ad80acd1f06",
      width: 728,
      height: 90,
      src: "https://bauval.org/22/8fb24c62ba068f85c4fc3ad80acd1f06",
    },
    mobile: {
      key: "0657afefd34c7fc42e1493b73e14ea57",
      width: 320,
      height: 50,
      src: "https://bauval.org/22/0657afefd34c7fc42e1493b73e14ea57",
    },
  };

  let hiddenForPaid = false;

  function pickBannerConfig() {
    return window.innerWidth >= 768 ? ADSTERRA_BANNERS.desktop : ADSTERRA_BANNERS.mobile;
  }

  function buildBannerSrcdoc(cfg) {
    return `<!doctype html>
<html>
<head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:transparent;overflow:hidden;display:flex;align-items:center;justify-content:center;}</style></head>
<body>
<script>
  atOptions = {
    'key' : '${cfg.key}',
    'format' : 'iframe',
    'height' : ${cfg.height},
    'width' : ${cfg.width},
    'params' : {}
  };
</script>
<script data-cfasync="false" src="${cfg.src}"></script>
</body>
</html>`;
  }

  function mountSlot(slot) {
    if (hiddenForPaid) {
      slot.style.display = "none";
      slot.innerHTML = "";
      return;
    }
    const cfg = pickBannerConfig();
    if (!cfg || !cfg.key) {
      slot.style.display = "none";
      return;
    }
    if (slot.dataset.adMountedKey === cfg.key) return;

    slot.style.display = "flex";
    slot.style.justifyContent = "center";
    slot.style.alignItems = "center";
    slot.style.margin = "20px auto";
    slot.style.minHeight = cfg.height + "px";
    slot.style.width = "100%";
    slot.style.maxWidth = "100%";
    slot.style.overflow = "hidden";

    const iframe = document.createElement("iframe");
    iframe.width = String(cfg.width);
    iframe.height = String(cfg.height);
    iframe.frameBorder = "0";
    iframe.scrolling = "no";
    iframe.setAttribute("loading", "lazy");
    iframe.setAttribute("title", "Advertisement");
    iframe.style.border = "0";
    iframe.style.width = "100%";
    iframe.style.maxWidth = cfg.width + "px";
    iframe.style.display = "block";
    iframe.srcdoc = buildBannerSrcdoc(cfg);

    slot.innerHTML = "";
    slot.appendChild(iframe);
    slot.dataset.adMountedKey = cfg.key;
  }

  function mountAll() {
    hiddenForPaid = false;
    document.querySelectorAll("[data-adsterra-banner]").forEach(mountSlot);
  }

  function hideAll() {
    hiddenForPaid = true;
    document.querySelectorAll("[data-adsterra-banner]").forEach((slot) => {
      slot.style.display = "none";
      slot.innerHTML = "";
      delete slot.dataset.adMountedKey;
    });
  }

  window.OpenmiAds = { mountAll, hideAll };

  function autoInit() {
    document.querySelectorAll("[data-adsterra-banner]").forEach((slot) => {
      if (slot.getAttribute("data-adsterra-defer") === "true") {
        slot.style.display = "none";
        return;
      }
      mountSlot(slot);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", autoInit);
  } else {
    autoInit();
  }
})();

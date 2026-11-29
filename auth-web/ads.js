// Openmi Adsterra Responsive Banner Loader
//
// Paste your Adsterra banner keys below from your Adsterra Publishers dashboard:
//   - DESKTOP_KEY: 728x90 Leaderboard banner key
//   - MOBILE_KEY:  320x50 Mobile banner key
//   - INVOKE_HOST: the script domain shown in your Adsterra snippet (usually www.highperformanceformat.com)
//
// Leave keys empty to keep ad slots hidden until configured.

(function () {
  const ADSTERRA_CONFIG = {
    DESKTOP_KEY: window.OPENMI_ADSTERRA_DESKTOP_KEY || "",
    MOBILE_KEY: window.OPENMI_ADSTERRA_MOBILE_KEY || "",
    INVOKE_HOST: window.OPENMI_ADSTERRA_HOST || "www.highperformanceformat.com",
  };

  let hiddenForPaid = false;

  function pickBannerConfig() {
    const isDesktop = window.innerWidth >= 768;
    if (isDesktop && ADSTERRA_CONFIG.DESKTOP_KEY) {
      return { key: ADSTERRA_CONFIG.DESKTOP_KEY, width: 728, height: 90 };
    }
    if (ADSTERRA_CONFIG.MOBILE_KEY) {
      return { key: ADSTERRA_CONFIG.MOBILE_KEY, width: 320, height: 50 };
    }
    if (ADSTERRA_CONFIG.DESKTOP_KEY) {
      return { key: ADSTERRA_CONFIG.DESKTOP_KEY, width: 728, height: 90 };
    }
    return null;
  }

  function buildBannerSrcdoc(key, width, height, host) {
    const safeKey = String(key).replace(/[^a-zA-Z0-9_-]/g, "");
    const safeHost = String(host).replace(/[^a-zA-Z0-9.-]/g, "");
    return `<!doctype html>
<html>
<head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:transparent;overflow:hidden;display:flex;align-items:center;justify-content:center;}</style></head>
<body>
<script type="text/javascript">
  atOptions = {
    'key' : '${safeKey}',
    'format' : 'iframe',
    'height' : ${height},
    'width' : ${width},
    'params' : {}
  };
</script>
<script type="text/javascript" src="https://${safeHost}/${safeKey}/invoke.js"></script>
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
    if (!cfg) {
      slot.style.display = "none";
      return;
    }
    if (slot.dataset.adMountedKey === cfg.key) return;

    slot.style.display = "flex";
    slot.style.justifyContent = "center";
    slot.style.alignItems = "center";
    slot.style.margin = "20px auto";
    slot.style.minHeight = cfg.height + "px";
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
    iframe.style.maxWidth = "100%";
    iframe.style.display = "block";
    iframe.srcdoc = buildBannerSrcdoc(cfg.key, cfg.width, cfg.height, ADSTERRA_CONFIG.INVOKE_HOST);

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

(function () {
  const TABS = [
    { label: "Dashboard", href: "/dashboard", match: ["/dashboard"] },
    { label: "Download", href: "/download", match: ["/download"] },
    { label: "BYOK", href: "/provider", match: ["/provider"] },
    { label: "Passes", href: "/pay", match: ["/pay"] },
    { label: "Receipt", href: "/receipt", match: ["/receipt"] },
    { label: "Settings", href: "/settings", match: ["/settings"] },
    { label: "Support", href: "/support", match: ["/support"] },
    { label: "Advertise", href: "/advertise", match: ["/advertise"] }
  ];

  function normalizePath(pathname) {
    if (!pathname) return "/";
    let p = pathname.toLowerCase();
    if (p.endsWith(".html")) p = p.slice(0, -5);
    if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
    if (p === "/index") return "/";
    return p;
  }

  function renderNav() {
    const mount = document.getElementById("openmi-nav");
    if (!mount) return;

    const current = normalizePath(window.location.pathname);

    const pillsHtml = TABS.map((tab) => {
      const isActive = tab.match.some((m) => current === m || current.startsWith(m + "/"));
      const cls = isActive ? "openmi-nav-pill is-active" : "openmi-nav-pill";
      const aria = isActive ? ' aria-current="page"' : "";
      return `<a href="${tab.href}" class="${cls}"${aria}>${tab.label}</a>`;
    }).join("");

    mount.innerHTML =
      `<header class="openmi-topbar">` +
        `<div class="openmi-topbar-inner">` +
          `<a href="/" class="openmi-brand" aria-label="Openmi Home">` +
            `<span class="openmi-brand-mark" aria-hidden="true">O</span>` +
            `<span class="openmi-brand-title">Openmi</span>` +
          `</a>` +
          `<nav class="openmi-nav" aria-label="Primary navigation">${pillsHtml}</nav>` +
        `</div>` +
      `</header>`;

    // Ensure the active tab is scrolled into view on narrow mobile screens
    const activeEl = mount.querySelector(".openmi-nav-pill.is-active");
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ behavior: "instant", block: "nearest", inline: "center" });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", renderNav);
  } else {
    renderNav();
  }
})();

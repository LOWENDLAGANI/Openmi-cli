(function () {
  const TABS = [
    { label: "Try Live", href: "/try", match: ["/try", "/analyze"] },
    { label: "Dashboard", href: "/dashboard", match: ["/dashboard"] },
    { label: "Download", href: "/download", match: ["/download"] },
    { label: "BYOK", href: "/provider", match: ["/provider"] },
    { label: "Passes", href: "/pay", match: ["/pay"] },
    { label: "Receipt", href: "/receipt", match: ["/receipt"] },
    { label: "Settings", href: "/settings", match: ["/settings"] },
    { label: "Support", href: "/support", match: ["/support"] },
    { label: "Advertise", href: "/advertise", match: ["/advertise"] }
  ];

  const SIDEBAR_GROUPS = [
    {
      label: "Explore",
      items: [
        { label: "Home", href: "/", match: ["/"] },
        { label: "Try Live", href: "/try", match: ["/try", "/analyze"] },
        { label: "Dashboard", href: "/dashboard", match: ["/dashboard"] },
        { label: "Download CLI", href: "/download", match: ["/download"] }
      ]
    },
    {
      label: "Account",
      items: [
        { label: "Providers (BYOK)", href: "/provider", match: ["/provider"] },
        { label: "Passes & Billing", href: "/pay", match: ["/pay"] },
        { label: "Receipt", href: "/receipt", match: ["/receipt"] },
        { label: "Settings", href: "/settings", match: ["/settings"] }
      ]
    },
    {
      label: "More",
      items: [
        { label: "Support", href: "/support", match: ["/support"] },
        { label: "Advertise", href: "/advertise", match: ["/advertise"] }
      ]
    }
  ];

  function normalizePath(pathname) {
    if (!pathname) return "/";
    let p = pathname.toLowerCase();
    if (p.endsWith(".html")) p = p.slice(0, -5);
    if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
    if (p === "/index") return "/";
    return p;
  }

  function isRouteActive(current, matchList) {
    return matchList.some((m) => {
      if (m === "/") return current === "/";
      return current === m || current.startsWith(m + "/");
    });
  }

  function renderNav() {
    const mount = document.getElementById("openmi-nav");
    if (!mount) return;

    const current = normalizePath(window.location.pathname);
    const hasCustomSidebar = document.body.classList.contains("has-sidebar");

    const pillsHtml = TABS.map((tab) => {
      const isActive = isRouteActive(current, tab.match);
      const cls = isActive ? "openmi-nav-pill is-active" : "openmi-nav-pill";
      const aria = isActive ? ' aria-current="page"' : "";
      return `<a href="${tab.href}" class="${cls}"${aria}>${tab.label}</a>`;
    }).join("");

    const LOGO_SVG =
      `<svg viewBox="0 0 100 100" fill="currentColor" aria-hidden="true">` +
        `<path fill-rule="evenodd" d="M54.3 11.2A37.5 38.8 0 1 0 54.3 88.8A37.5 38.8 0 1 0 54.3 11.2ZM54.3 23.4A21.7 26.6 0 1 1 54.3 76.6A21.7 26.6 0 1 1 54.3 23.4Z"/>` +
        `<rect x="8" y="36.2" width="78" height="13.8"/>` +
      `</svg>`;

    const topbarHtml =
      `<header class="openmi-topbar">` +
        `<div class="openmi-topbar-inner">` +
          `<a href="/" class="openmi-brand" aria-label="Openmi Home">` +
            `<span class="openmi-brand-mark" aria-hidden="true">${LOGO_SVG}</span>` +
            `<span class="openmi-brand-title">Openmi</span>` +
          `</a>` +
          `<nav class="openmi-nav" aria-label="Mobile navigation">${pillsHtml}</nav>` +
        `</div>` +
      `</header>`;

    let sidebarHtml = "";
    if (!hasCustomSidebar) {
      document.body.classList.add("has-auto-sidebar");
      const groupsHtml = SIDEBAR_GROUPS.map((group) => {
        const linksHtml = group.items.map((item) => {
          const isActive = isRouteActive(current, item.match);
          const cls = isActive ? "openmi-side-link is-active" : "openmi-side-link";
          const aria = isActive ? ' aria-current="page"' : "";
          return `<a href="${item.href}" class="${cls}"${aria}>${item.label}</a>`;
        }).join("");
        return `<div class="openmi-side-group"><div class="openmi-side-label">${group.label}</div>${linksHtml}</div>`;
      }).join("");

      sidebarHtml =
        `<aside class="openmi-sidebar" aria-label="Primary navigation">` +
          `<div class="openmi-sidebar-top">` +
            `<a href="/" class="openmi-brand openmi-side-brand" aria-label="Openmi Home">` +
              `<span class="openmi-brand-mark" aria-hidden="true">${LOGO_SVG}</span>` +
              `<div>` +
                `<div class="openmi-brand-title">Openmi</div>` +
                `<div class="openmi-brand-sub">CLI &amp; Console</div>` +
              `</div>` +
            `</a>` +
            `<nav class="openmi-side-nav">${groupsHtml}</nav>` +
          `</div>` +
        `</aside>`;
    }

    mount.innerHTML = topbarHtml + sidebarHtml;

    // Ensure the active tab is scrolled into view on narrow mobile screens
    if (window.matchMedia && window.matchMedia("(max-width: 760px)").matches) {
      const activeEl = mount.querySelector(".openmi-nav-pill.is-active");
      if (activeEl && typeof activeEl.scrollIntoView === "function") {
        activeEl.scrollIntoView({ behavior: "instant", block: "nearest", inline: "center" });
      }
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", renderNav);
  } else {
    renderNav();
  }
})();

// Fills in the business details from config.js so the documents always match the deployed app.
(function () {
  var c = window.APP_CONFIG || {};
  var map = { PLATFORM: c.platformName || "Informa", LEGAL_NAME: c.legalName || "[Your legal business name]", SUPPORT_EMAIL: c.supportEmail || "[support email]", VERSION: c.termsVersion || "" };
  document.querySelectorAll("[data-f]").forEach(function (el) { el.textContent = map[el.getAttribute("data-f")]; });
  document.querySelectorAll("a[data-mail]").forEach(function (a) { a.href = "mailto:" + map.SUPPORT_EMAIL; });
  if (!c.legalName) { var n = document.getElementById("draft"); if (n) n.hidden = false; }
  document.title = document.title.replace("Informa", map.PLATFORM);
})();

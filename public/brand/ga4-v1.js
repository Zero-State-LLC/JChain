// First-party GA4 loader. gtag.js is injected only on the production hosts.
// Previews, tests, and any other hostname do not contact Google.
(function () {
  var host = location.hostname;
  if (host !== "j-chain.net" && host !== "www.j-chain.net") return;
  var id = "G-750GW6BXSR";
  window.dataLayer = window.dataLayer || [];
  window.gtag = function gtag() {
    window.dataLayer.push(arguments);
  };
  window.gtag("js", new Date());
  window.gtag("config", id);
  var script = document.createElement("script");
  script.async = true;
  script.src = "https://www.googletagmanager.com/gtag/js?id=" + id;
  document.head.appendChild(script);
})();

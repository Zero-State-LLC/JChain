// The /donate page script. Two jobs only: switch which committed QR image is showing,
// and copy the address. The page is complete without this file; the default amount's
// QR is in the HTML. CSP script-src is 'self', so this lives in /brand/, versioned.
(function () {
  var qr = document.getElementById("donate-qr");
  var caption = document.getElementById("donate-qr-caption");
  var address = document.getElementById("donate-address");
  var status = document.getElementById("donate-status");
  if (qr === null || caption === null || address === null) return;
  var buttons = Array.prototype.slice.call(document.querySelectorAll(".donate-amt"));

  function select(button) {
    var amount = button.getAttribute("data-amt");
    var fixed = amount !== "address";
    qr.src = fixed ? "/brand/donate-" + amount + "usd.png" : "/brand/donate-address.png";
    qr.alt = fixed
      ? "QR code encoding a " + amount + " USDC payment on Base to the J-Chain address"
      : "QR code encoding the J-Chain USDC address on Base";
    caption.textContent = fixed ? "$" + amount + " USDC on Base" : "Any amount \u2014 address only";
    for (var i = 0; i < buttons.length; i += 1) {
      buttons[i].setAttribute("aria-pressed", String(buttons[i] === button));
    }
    if (status !== null) status.textContent = "";
  }

  buttons.forEach(function (button) {
    button.addEventListener("click", function () { select(button); });
  });

  var copy = document.getElementById("donate-copy");
  if (copy !== null) copy.addEventListener("click", function () {
    var text = address.textContent.trim();
    function done(ok) {
      if (status !== null) status.textContent = ok ? "Address copied." : "Copy failed \u2014 select and copy manually.";
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); });
      return;
    }
    var area = document.createElement("textarea");
    area.value = text;
    document.body.appendChild(area);
    area.select();
    var ok = false;
    try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
    document.body.removeChild(area);
    done(ok);
  });
})();

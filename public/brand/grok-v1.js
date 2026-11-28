// Progressive enhancement for the Grok Bot modal and copy buttons on j-chain.net.
// Without scripts, "Send your Grok Bot" navigates directly to /grok-bot and prompts remain selectable.
(function () {
  function copyText(text, button, statusEl) {
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") return;
    navigator.clipboard.writeText(text).then(function () {
      if (button) {
        var original = button.getAttribute("data-original-label") || button.textContent || "Copy";
        button.setAttribute("data-original-label", original);
        button.textContent = "Copied";
        setTimeout(function () {
          button.textContent = original;
        }, 2500);
      }
      if (statusEl) {
        statusEl.textContent = "Copied to your clipboard.";
      }
    }).catch(function () {});
  }

  document.addEventListener("click", function (event) {
    var target = event.target;
    if (!(target instanceof Element)) return;

    var openTrigger = target.closest("[data-grok-open]");
    if (openTrigger) {
      var modal = document.getElementById("grok-modal");
      if (modal && typeof modal.showModal === "function") {
        event.preventDefault();
        modal.showModal();
        var modalPrompt = modal.getAttribute("data-grok-prompt");
        var modalStatus = modal.querySelector("[data-grok-status]");
        var modalCopyBtn = modal.querySelector("[data-copy-target]");
        if (modalPrompt) copyText(modalPrompt, modalCopyBtn, modalStatus);
        return;
      }
    }

    var closeTrigger = target.closest("[data-grok-close]");
    if (closeTrigger) {
      var openModal = closeTrigger.closest("dialog");
      if (openModal && typeof openModal.close === "function") {
        event.preventDefault();
        openModal.close();
        return;
      }
    }

    var copyBtn = target.closest("[data-copy-text], [data-copy-target]");
    if (copyBtn) {
      var direct = copyBtn.getAttribute("data-copy-text");
      if (direct) {
        event.preventDefault();
        copyText(direct, copyBtn, null);
        return;
      }
      var targetId = copyBtn.getAttribute("data-copy-target");
      var source = targetId ? document.getElementById(targetId) : null;
      if (source) {
        event.preventDefault();
        var statusId = copyBtn.getAttribute("data-status-target");
        var statusNode = statusId ? document.getElementById(statusId) : null;
        copyText(source.textContent || "", copyBtn, statusNode);
      }
    }
  });

  document.addEventListener("click", function (event) {
    var modal = event.target;
    if (modal instanceof HTMLDialogElement && modal.classList.contains("grok-modal")) {
      var rect = modal.getBoundingClientRect();
      var inside = rect.top <= event.clientY && event.clientY <= rect.bottom &&
        rect.left <= event.clientX && event.clientX <= rect.right;
      if (!inside) modal.close();
    }
  });
})();

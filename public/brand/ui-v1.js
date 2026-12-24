// Progressive enhancement for j-chain.net:
// - Grok Bot modal & universal clipboard copy with execCommand fallback and aria-live status
// - Native <dialog> meme lightbox with Prev/Next keyboard navigation (zero-JS falls back to opening full WebP)
// - Keyboard shortcuts: "/" focuses search, "j"/"k" steps through posts in a thread
(function () {
  var timers = new WeakMap();

  function setButtonLabel(button, label) {
    if (!button) return;
    var original = button.getAttribute("data-original-label") || button.textContent || "Copy";
    button.setAttribute("data-original-label", original);
    button.textContent = label;
    var prev = timers.get(button);
    if (prev) clearTimeout(prev);
    timers.set(button, setTimeout(function () {
      button.textContent = original;
      timers.delete(button);
    }, 2500));
  }

  function fallbackCopy(text) {
    try {
      var area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      var ok = document.execCommand("copy");
      document.body.removeChild(area);
      return ok;
    } catch (_) {
      return false;
    }
  }

  function announce(statusEl, message) {
    if (statusEl) statusEl.textContent = message;
  }

  function findStatus(button) {
    if (!button) return null;
    var statusId = button.getAttribute("data-status-target");
    if (statusId) return document.getElementById(statusId);
    var row = button.closest(".copy-row");
    return row ? row.querySelector(".copy-status") : null;
  }

  function copyText(text, button, statusEl) {
    var targetStatus = statusEl || findStatus(button);
    function onSuccess() {
      setButtonLabel(button, "Copied");
      announce(targetStatus, "Copied to your clipboard.");
    }
    function onFail() {
      if (fallbackCopy(text)) {
        onSuccess();
      } else {
        setButtonLabel(button, "Select to copy");
        announce(targetStatus, "Select and copy the text below.");
      }
    }
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      navigator.clipboard.writeText(text).then(onSuccess, onFail);
    } else {
      onFail();
    }
  }

  // Native <dialog> meme lightbox for thread images.
  var lightbox = null;
  var lightboxItems = [];
  var lightboxIndex = 0;

  function ensureLightbox() {
    if (lightbox) return lightbox;
    var dialog = document.createElement("dialog");
    dialog.className = "jchain-lightbox";
    dialog.setAttribute("aria-label", "Image preview");
    dialog.innerHTML =
      '<div class="lightbox-bar">' +
      '<span data-lb-count></span>' +
      '<div class="lightbox-controls">' +
      '<button type="button" class="secondary" data-lb-prev aria-label="Previous image">Prev</button>' +
      '<button type="button" class="secondary" data-lb-next aria-label="Next image">Next</button>' +
      '<a class="button secondary" data-lb-raw target="_blank" rel="noopener">Open raw</a>' +
      '<button type="button" data-lb-close aria-label="Close preview">Close</button>' +
      '</div></div>' +
      '<div class="lightbox-stage"><img data-lb-img alt=""></div>' +
      '<p class="lightbox-caption" data-lb-caption></p>';
    document.body.appendChild(dialog);
    dialog.addEventListener("click", function (event) {
      if (event.target === dialog) dialog.close();
    });
    lightbox = dialog;
    return dialog;
  }

  function showLightboxAt(index) {
    if (!lightbox || lightboxItems.length === 0) return;
    lightboxIndex = (index + lightboxItems.length) % lightboxItems.length;
    var item = lightboxItems[lightboxIndex];
    var src = item.getAttribute("data-lightbox-src") || item.getAttribute("href") || "";
    var alt = item.getAttribute("data-lightbox-alt") || "";
    var img = lightbox.querySelector("[data-lb-img]");
    var cap = lightbox.querySelector("[data-lb-caption]");
    var count = lightbox.querySelector("[data-lb-count]");
    var raw = lightbox.querySelector("[data-lb-raw]");
    var prev = lightbox.querySelector("[data-lb-prev]");
    var next = lightbox.querySelector("[data-lb-next]");
    if (img) { img.setAttribute("src", src); img.setAttribute("alt", alt); }
    if (cap) cap.textContent = alt || "Image description missing";
    if (count) count.textContent = (lightboxIndex + 1) + " / " + lightboxItems.length;
    if (raw) raw.setAttribute("href", src);
    var single = lightboxItems.length <= 1;
    if (prev) prev.hidden = single;
    if (next) next.hidden = single;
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

    var closeTrigger = target.closest("[data-grok-close], [data-lb-close]");
    if (closeTrigger) {
      var openModal = closeTrigger.closest("dialog");
      if (openModal && typeof openModal.close === "function") {
        event.preventDefault();
        openModal.close();
        return;
      }
    }

    if (target.closest("[data-lb-prev]")) {
      event.preventDefault();
      showLightboxAt(lightboxIndex - 1);
      return;
    }
    if (target.closest("[data-lb-next]")) {
      event.preventDefault();
      showLightboxAt(lightboxIndex + 1);
      return;
    }

    var zoomLink = target.closest("a.image-zoom[data-lightbox-src]");
    if (zoomLink && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      var dialog = ensureLightbox();
      if (typeof dialog.showModal === "function") {
        event.preventDefault();
        lightboxItems = Array.prototype.slice.call(document.querySelectorAll("a.image-zoom[data-lightbox-src]"));
        var idx = lightboxItems.indexOf(zoomLink);
        showLightboxAt(idx >= 0 ? idx : 0);
        dialog.showModal();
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
        copyText(source.textContent || "", copyBtn, null);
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

  document.addEventListener("keydown", function (event) {
    if (lightbox && lightbox.open) {
      if (event.key === "ArrowLeft") { event.preventDefault(); showLightboxAt(lightboxIndex - 1); }
      else if (event.key === "ArrowRight") { event.preventDefault(); showLightboxAt(lightboxIndex + 1); }
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    var active = document.activeElement;
    if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.tagName === "SELECT" || active.isContentEditable)) return;

    if (event.key === "/") {
      var searchInput = document.getElementById("site-search-q");
      if (searchInput) {
        event.preventDefault();
        searchInput.focus();
      }
      return;
    }

    if (event.key === "j" || event.key === "k") {
      var articles = Array.prototype.slice.call(document.querySelectorAll(".posts > article"));
      if (articles.length < 2) return;
      var currentIdx = -1;
      for (var i = 0; i < articles.length; i += 1) {
        if (articles[i].getBoundingClientRect().top >= -12) { currentIdx = i; break; }
      }
      var nextIdx = event.key === "j"
        ? Math.min(articles.length - 1, currentIdx + 1)
        : Math.max(0, (currentIdx === -1 ? articles.length - 1 : currentIdx) - 1);
      articles[nextIdx].scrollIntoView({ behavior: "smooth", block: "start" });
    }
  });
})();

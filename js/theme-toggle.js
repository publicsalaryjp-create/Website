(function () {
  "use strict";

  var storageKey = "salary-calculator-theme";
  var themeClass = "theme-luxe";

  function readSavedTheme() {
    try {
      return window.localStorage.getItem(storageKey) === "luxe";
    } catch (error) {
      return false;
    }
  }

  function saveTheme(enabled) {
    try {
      if (enabled) {
        window.localStorage.setItem(storageKey, "luxe");
      } else {
        window.localStorage.removeItem(storageKey);
      }
    } catch (error) {
      // 保存できない環境でも、その場での表示切り替えは続ける。
    }
  }

  function updateButton(button, enabled) {
    button.setAttribute("aria-pressed", String(enabled));
    button.querySelector(".theme-toggle__label").textContent = enabled
      ? "元の見た目に戻す"
      : "見た目を変える";
  }

  function createToggleButton() {
    var header = document.querySelector(".site-header");
    if (!header || header.querySelector(".theme-toggle")) return;

    var button = document.createElement("button");
    button.type = "button";
    button.className = "theme-toggle";
    button.innerHTML = '<span class="theme-toggle__icon" aria-hidden="true">◐</span><span class="theme-toggle__label"></span>';

    updateButton(button, document.documentElement.classList.contains(themeClass));
    button.addEventListener("click", function () {
      var enabled = document.documentElement.classList.toggle(themeClass);
      saveTheme(enabled);
      updateButton(button, enabled);
    });

    header.appendChild(button);
  }

  document.documentElement.classList.toggle(themeClass, readSavedTheme());

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", createToggleButton, { once: true });
  } else {
    createToggleButton();
  }
})();

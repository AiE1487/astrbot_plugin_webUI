/**
 * theme-init.js — 首屏预置主题（同步经典脚本，在样式表与首次绘制前执行）。
 *
 * 背景：app.js 的 applyThemeMode 需等待 initTransport（bridge/网络探测）与 store
 * 创建后才运行，期间 <html> 无 data-theme，加载屏按 :root 浅色底先画一帧白屏。
 * 这里同步读取本会话缓存的 uiSettings.themeMode（兜底 localStorage 镜像）并立即写
 * data-theme 与 color-scheme；breach 直接落 data-theme="breach"（color-scheme=dark），
 * auto 模式按 URL ?theme= → 系统偏好解析。boot 后 applyThemeMode 仍按宿主上下文与
 * 远端 uiSettings 校正。
 */
(function () {
  try {
    var mode = "";
    try {
      var raw = window.sessionStorage.getItem("webui.uiSettings");
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed.themeMode === "string") mode = parsed.themeMode;
      }
    } catch (e) { /* 会话存储不可用时走 localStorage 兜底 */ }

    if (!mode) {
      try {
        mode = window.localStorage.getItem("webui.themeMode") || "";
      } catch (e) { /* 忽略 */ }
    }

    if (mode !== "light" && mode !== "dark" && mode !== "auto" && mode !== "breach") mode = "light";
    var theme = mode;
    if (mode === "auto") {
      var fromUrl = "";
      try {
        fromUrl = new URLSearchParams(window.location.search).get("theme") || "";
      } catch (e) { /* 忽略 */ }
      if (fromUrl === "dark" || fromUrl === "light") {
        theme = fromUrl;
      } else {
        theme = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
          ? "dark"
          : "light";
      }
    }
    var scheme = theme === "light" ? "light" : "dark";

    var root = document.documentElement;
    root.dataset.theme = theme;
    root.style.colorScheme = scheme;
    var meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.setAttribute("content", scheme);
  } catch (e) { /* 预置失败时回退默认浅色，由 app.js 后续校正 */ }
})();

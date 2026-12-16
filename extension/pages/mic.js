// Asks for the microphone once, on behalf of the offscreen recorder: an
// offscreen document cannot show the permission prompt, a visible extension page can, and
// the grant then covers the whole extension origin. The service worker opens this tab when
// 🎤 in a note finds no grant.
const status = document.getElementById("status");
navigator.mediaDevices.getUserMedia({ audio: true }).then(
  (stream) => {
    stream.getTracks().forEach((t) => t.stop());
    status.textContent = "Микрофон разрешён. Нажмите 🎤 в заметке ещё раз.";
    window.close();
  },
  (e) => {
    status.textContent =
      "Микрофон не разрешён (" + e.message + "). Разрешите его для этого расширения " +
      "в адресной строке, перезагрузите вкладку и снова нажмите 🎤 в заметке.";
  },
);

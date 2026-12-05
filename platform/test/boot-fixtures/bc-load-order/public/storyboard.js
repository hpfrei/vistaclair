// Calls a helper that vm.js (loaded AFTER this file) defines.
(function () {
  var board = document.getElementById("app");
  VM.onReset(function () { board.textContent = ""; });
})();

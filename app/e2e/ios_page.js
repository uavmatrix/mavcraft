// Test builds only (ios.yml puts it in the page; a release never has it): runs
// what app/e2e/ios_smoke.mjs asks for and sends the answer back. A simulator's
// web view has no DevTools port that a script can drive.
(function poll() {
  const host = "http://localhost:8124";
  const send = (path, body) => fetch(host + path, { method: "POST", body: JSON.stringify(body) });
  fetch(host + "/next")
    .then((r) => r.json())
    .then(async ({ id, js }) => {
      if (!js) return;
      const answer = { id };
      try {
        answer.value = await (0, eval)("(async () => {" + js + "})()");
      } catch (e) {
        answer.error = String(e);
      }
      await send("/answer", answer);
    })
    .catch(() => {})
    .finally(() => setTimeout(poll, 150));
})();
addEventListener("error", (e) => fetch("http://localhost:8124/log", { method: "POST", body: JSON.stringify("page error: " + e.message) }).catch(() => {}));

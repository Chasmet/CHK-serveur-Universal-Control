// Local authorization UI for CHK Universal Control.
// Password is sent only to this PC's own HTTPS server, never to another site.
(() => {
  "use strict";
  const form = document.getElementById("chk-oauth-form");
  const button = document.getElementById("chk-oauth-button");
  const feedback = document.getElementById("feedback");
  if (!form || !button || !feedback) return;
  let submitting = false;
  function explain(code, status) {
    if (code === "invalid_password") return "Mot de passe incorrect. Copie le mot de passe administrateur dans CHK SERVEUR PC UNIVERSEL.";
    if (code === "too_many_attempts") return "Trop de tentatives. Attends quelques minutes avant de réessayer.";
    if (code === "invalid_oauth_request") return "La session d’autorisation a expiré. Repars de ton assistant IA et relance la connexion OAuth.";
    return "Échec de l’autorisation (HTTP " + status + "). Réessaie depuis ton assistant IA et consulte le diagnostic du serveur.";
  }
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submitting) return;
    const password = form.elements.namedItem("password")?.value || "";
    if (!password) {
      feedback.textContent = "Saisis le mot de passe administrateur.";
      return;
    }
    submitting = true;
    button.disabled = true;
    feedback.textContent = "Vérification du mot de passe auprès de ton serveur PC…";
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);
    try {
      const response = await fetch(form.action || location.href, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "accept": "application/json" },
        body: new URLSearchParams(new FormData(form)),
        credentials: "same-origin",
        cache: "no-store",
        redirect: "manual",
        signal: controller.signal
      });
      const payload = await response.json();
      if (!response.ok) {
        feedback.textContent = explain(payload?.error, response.status);
        return;
      }
      const next = payload?.redirect_to;
      // The server already checks the registered callback. Independently bind
      // the browser navigation to the exact callback of this authorization.
      let valid = false;
      try {
        const query = new URL(location.href).searchParams;
        const expected = new URL(query.get("redirect_uri"));
        const actual = new URL(next);
        const local = expected.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(expected.hostname);
        const supported = expected.protocol === "https:" || local || expected.href === "fr.sync30.lesfaits://oauth/callback";
        const code = actual.searchParams.get("code");
        if (supported && !expected.username && !expected.password && !expected.hash &&
            typeof next === "string" && /^chkc_[a-f0-9]{36}$/.test(code || "")) {
          expected.searchParams.set("code", code);
          if (query.has("state")) expected.searchParams.set("state", query.get("state"));
          expected.searchParams.set("iss", location.origin);
          valid = actual.href === expected.href;
        }
      } catch { valid = false; }
      if (!valid) {
        feedback.textContent = "Le serveur n’a pas renvoyé l’adresse de retour OAuth attendue. Consulte le diagnostic.";
        return;
      }
      feedback.textContent = "Mot de passe accepté. Retour vers ton assistant IA…";
      window.location.assign(next);
    } catch (error) {
      feedback.textContent = error?.name === "AbortError"
        ? "Le serveur n’a pas répondu dans le délai prévu. Ne reclique pas plusieurs fois ; consulte les erreurs du serveur."
        : "Connexion interrompue pendant l’autorisation. Vérifie que CHK SERVEUR PC UNIVERSEL reste lancé.";
    } finally {
      clearTimeout(timeout);
      submitting = false;
      button.disabled = false;
    }
  });
})();

const form = document.getElementById("login-form");
const password = document.getElementById("password");
const toggle = document.getElementById("password-toggle");
const button = document.getElementById("submit");
const feedback = document.getElementById("feedback");

toggle?.addEventListener("click", () => {
  const show = password.type === "password";
  password.type = show ? "text" : "password";
  toggle.textContent = show ? "Hide" : "Show";
  toggle.setAttribute("aria-label", show ? "Hide password" : "Show password");
  toggle.setAttribute("aria-pressed", String(show));
  password.focus();
});

form?.addEventListener("submit", async (event) => {
  event.preventDefault();
  button.disabled = true;
  button.textContent = "Signing in…";
  feedback.textContent = "";
  try {
    const response = await fetch("/api/auth/login", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: password.value }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || "Sign in failed");
    window.location.href = "/";
  } catch (error) {
    feedback.textContent = error.message;
    password.select();
    button.disabled = false;
    button.textContent = "Sign in";
  }
});

// The page is prerendered; the "password not configured" notice is runtime state.
(async () => {
  try {
    const response = await fetch("/api/auth/session", { cache: "no-store", credentials: "same-origin" });
    const session = await response.json();
    if (!session.authenticated && !session.configured) {
      form?.setAttribute("hidden", "");
      document.getElementById("setup-note")?.removeAttribute("hidden");
    }
  } catch {}
})();

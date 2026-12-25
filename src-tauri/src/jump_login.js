((origin, username, password, submit) => {
  if (window !== top || location.origin !== origin || !/^\/core\/auth\/login\/?$/.test(location.pathname)) return;
  const form = document.querySelector("form#login-form");
  if (!form || form.method !== "post" || new URL(form.action).origin !== origin) return;
  const user = form.querySelector("#id_username");
  const secret = form.querySelector("input#password[type=password]");
  const button = form.querySelector("button#login");
  if (!user || !secret || !button || button.hasAttribute("formaction")) return;
  user.value = username;
  if (!password) return;
  secret.value = password;
  for (const el of [user, secret]) el.dispatchEvent(new Event("input", {bubbles:true}));
  if (submit && !button.disabled && !form.querySelector('[name*="captcha"],[name="otp"],.errorlist,.alert-danger')) button.click();
})

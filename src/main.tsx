import React from "react";
import { installDiagnostics, diagnostic, errorSummary } from "./diagnostics";
import ReactDOM from "react-dom/client";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import "./features.css";
import { installSshPrompts } from "./components/sshPrompts";
import App from "./App";

installDiagnostics();
void installSshPrompts();

window.addEventListener("contextmenu", (e) => {
  const target = e.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable) &&
    !target.classList.contains("xterm-helper-textarea")
  ) {
    return;
  }
  e.preventDefault();
});

ReactDOM.createRoot(document.getElementById("root")!, {
  onCaughtError: (error) => {
    diagnostic("UI", "react_caught " + errorSummary(error), true);
    console.error(error);
  },
  onUncaughtError: (error) => {
    diagnostic("UI", "react_uncaught " + errorSummary(error), true);
    console.error(error);
  },
}).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/geist";
import "./styles/tokens.css";
import "./styles/global.css";
import "./styles/shell.css";
import "./styles/providers.css";
import "./styles/settings.css";
import "./styles/memory.css";
import "./styles/identities.css";
import "./styles/tools.css";
import "./styles/runs.css";
import "./styles/usage.css";
import "./styles/regression.css";
import "./styles/workbench.css";
import "./styles/login.css";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

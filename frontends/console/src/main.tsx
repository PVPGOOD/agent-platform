import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/geist";
import "./styles/tokens.css";
import "./styles/global.css";
import "./styles/layout.css";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

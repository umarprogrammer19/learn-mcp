import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { SalesChartApp } from "./SalesChartApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChartApp />
  </StrictMode>,
);

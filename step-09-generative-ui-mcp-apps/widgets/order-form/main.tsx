import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { OrderFormApp } from "./OrderFormApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderFormApp />
  </StrictMode>,
);

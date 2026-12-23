import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { TaskStatusApp } from "./TaskStatusApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatusApp />
  </StrictMode>,
);

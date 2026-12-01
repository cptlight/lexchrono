import React from "react";
import ReactDOM from "react-dom/client";
import { JuryStage } from "./components/JuryStage";
import "./index.css";
import "./utils/pdfWorker";

// Preview window: renders the exact jury-stage component, but with a decorated,
// resizable window and a `preview-ready` handshake so the control window does
// not mark the real courtroom stage as connected.
ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <JuryStage mode="preview" />
  </React.StrictMode>,
);

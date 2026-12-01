import React from "react";
import ReactDOM from "react-dom/client";
import { JuryStage } from "./components/JuryStage";
import "./index.css";
import "./utils/pdfWorker";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <JuryStage />
  </React.StrictMode>,
);

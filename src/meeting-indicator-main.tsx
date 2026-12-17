import React from "react";
import ReactDOM from "react-dom/client";
import { MeetingIndicatorWindow } from "./MeetingIndicatorWindow";
import { patchBtoaForUnicode } from "./utils/patchBtoa";

patchBtoaForUnicode();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <MeetingIndicatorWindow />
  </React.StrictMode>
);

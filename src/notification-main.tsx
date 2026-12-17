import React from "react";
import ReactDOM from "react-dom/client";
import { NotificationWindow } from "./NotificationWindow";
import { patchBtoaForUnicode } from "./utils/patchBtoa";

patchBtoaForUnicode();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <NotificationWindow />
  </React.StrictMode>
);

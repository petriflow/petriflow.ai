import {createApi} from "./lib/api.js";
import {createConsole} from "./lib/console.js";

// The component is registered before Alpine starts (this module runs first: it comes before the Alpine script in index.html,
// and both are deferred). All behaviour is in lib/console.js; index.html only reads and calls it.
document.addEventListener("alpine:init", () => {
  window.Alpine.data("adminConsole", () => createConsole({
    api: (onUnauthorized) => createApi({onUnauthorized}),
    hash: () => location.hash,
    replaceHash: (view) => { if (location.hash !== `#/${view}`) history.replaceState(null, "", `#/${view}`); },
  }));
});

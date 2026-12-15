// Records how an investor uses the page made for them: that it was open for a few seconds,
// for how long it was in view, which links and buttons were used in which section, and
// whether a video was played to the end. Only a microsite loads it, and only on /i/<id>/.
//
// It sends to the page's own e (so /i/<id>/e) and nowhere else. Nothing is kept in the
// browser: no storage, no cookie. The visit's token is 16 random bytes held in a variable, so
// a reload is a new visit. Nothing is sent before the visit counts, and nothing is queued.
(() => {
  "use strict";
  if (!/^\/i\/([A-Za-z0-9_-]{22})\/$/.test(location.pathname)) return;

  // shared/wire.ts, TRACKING: tests/unit/wire-constants.test.ts keeps this equal to it.
  const LIMITS = {
    visitAfterSeconds: 5,
    heartbeatSeconds: 15,
    maxSeconds: 1800,
    videoCompleteRatio: 0.9,
  };

  // 22 characters of base64url: the 16 bytes, written without padding.
  const token = btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))),
  )
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  let seconds = 0; // whole seconds the page has been visible, to a limit
  let sent = 0; // what the last visit or time event said
  let visited = false; // the visit has been sent

  const send = (event) => {
    const body = JSON.stringify({ v: token, e: [event] });
    try {
      if (!(navigator.sendBeacon && navigator.sendBeacon("e", body)))
        fetch("e", { method: "POST", body, keepalive: true }).catch(() => {});
    } catch (error) {
      // The page goes on without it.
    }
  };

  // The running total, if it has changed since it was last sent.
  const report = () => {
    if (visited && seconds !== sent) {
      sent = seconds;
      send({ t: "time", s: seconds });
    }
  };

  // Visible time only: a second counts only if the page is visible when it ends.
  setInterval(() => {
    if (document.visibilityState !== "visible" || seconds >= LIMITS.maxSeconds)
      return;
    seconds += 1;
    if (visited) {
      if (seconds - sent >= LIMITS.heartbeatSeconds) report();
    } else if (seconds >= LIMITS.visitAfterSeconds) {
      visited = true;
      sent = seconds;
      send({ t: "visit", s: seconds });
    }
  }, 1000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") report();
  });
  window.addEventListener("pagehide", report);

  // The section an element is in, by its id; empty if it is in none.
  const sectionOf = (element) => {
    const section = element.closest("section[id]");
    return section ? section.id : "";
  };
  // Events about a section, once the visit counts and if the element is in one.
  const about = (type, element) => {
    const block = visited && sectionOf(element);
    if (block) send({ t: type, b: block });
  };

  // A link or a button used in a section. In the capture phase, so that a page that stops the
  // click from travelling still counts it.
  document.addEventListener(
    "click",
    (event) => {
      const control = event.target.closest && event.target.closest("a, button");
      if (control) about("click", control);
    },
    true,
  );

  // The first play of each video, and the first time it is 90% of the way through. Neither
  // event travels up the page, so they are caught on the way down.
  const started = new WeakSet();
  const finished = new WeakSet();
  document.addEventListener(
    "play",
    (event) => {
      const video = event.target;
      if (video.tagName !== "VIDEO" || started.has(video)) return;
      started.add(video);
      about("video_start", video);
    },
    true,
  );
  document.addEventListener(
    "timeupdate",
    (event) => {
      const video = event.target;
      if (
        video.tagName !== "VIDEO" ||
        finished.has(video) ||
        !(video.duration > 0) ||
        video.currentTime < video.duration * LIMITS.videoCompleteRatio
      )
        return;
      finished.add(video);
      about("video_complete", video);
    },
    true,
  );
})();

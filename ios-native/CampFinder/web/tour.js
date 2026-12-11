/* Camp Finder tutorial: a short walkthrough of everything the app does.
 * Shown once after the first-time setup (with Skip), and again any time from the ? help button.
 * window.CFTour.open({ onDone }) */
(() => {
  const SLIDES = [
    { art: "tent", tag: "Welcome", title: "A camp for every night of your trip",
      body: "Camp Finder plans road trips around where you'll sleep: free camps, caravan parks, rest areas and national park campgrounds, plus fuel, water and dump points on the way.",
      points: ["About 10,000 camps, rest areas and caravan parks built in", "Works with no phone signal once it's on your phone", "Made for caravans, campers, motorhomes, swags and tents"] },
    { art: "map", tag: "Trip", title: "Tell it where you're going",
      body: "On the Trip tab, type where you're starting and where you're headed, tap the town in the list, pick how many nights and tap Find camps.",
      points: ["\"Use my location\" fills in where you are", "Options: what you're travelling with, where you like to stay, must-haves and places to stop on the way", "Ready-made trips are under the form to start from"] },
    { art: "route", tag: "Your trip", title: "Your nights come first",
      body: "You get one camp for each night: where it is, how far you drive that day and the price. Tap a camp for photos and Navigate.",
      points: ["Tap Change on a night to pick another camp near it, or stay an extra night", "Trip details: the cost, fuel, bookings, things to see and up to three route options", "Save the trip, download it for no signal, or send it to someone"] },
    { art: "compass", tag: "Map", title: "Camps around you",
      body: "The Map tab shows the camps where you are. Tap \"Camp tonight\" for good camps you can reach before dark.",
      points: ["Pick Camps, Free only or Caravan parks, with more filters if you want them", "Tap any camp for photos, reviews, rules and Navigate", "Download an area before you lose signal"] },
    { art: "car", tag: "On the road", title: "Tap Start journey when you leave",
      body: "The next turn shows at the top of the driving screen and your drive is recorded as you go. Tap ⋯ for water, a dump point or fuel ahead on your route.",
      points: ["Me has your saved trips, your journal and badges, and family sharing", "Turn on Bigger text and buttons in Me if you'd like", "Help is the ? next to \"Where are you headed?\". Have a great trip!"] },
  ];
  let el = null;
  function build() {
    el = document.createElement("div");
    el.id = "tour"; el.className = "tour"; el.hidden = true;
    el.setAttribute("role", "dialog"); el.setAttribute("aria-modal", "true"); el.setAttribute("aria-label", "Camp Finder tutorial");
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    el.innerHTML = `<div class="tour-card">
      <div class="tour-top"><span class="tour-step" id="tourStep"></span><button type="button" class="tour-skip" id="tourSkip">Skip</button></div>
      <div class="tour-track" id="tourTrack">${SLIDES.map((s, i) => `<section class="tour-slide" data-i="${i}">
        <div class="tour-art" aria-hidden="true"><span><svg class="ic e" aria-hidden="true"><use href="#i-${s.art}"/></svg></span></div>
        <p class="tour-tag">${esc(s.tag)}</p>
        <h2>${esc(s.title)}</h2>
        <p class="tour-body">${esc(s.body)}</p>
        <ul class="tour-points">${s.points.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>
      </section>`).join("")}</div>
      <div class="tour-dots" id="tourDots">${SLIDES.map(() => "<i></i>").join("")}</div>
      <div class="tour-nav"><button type="button" class="btn" id="tourBack">Back</button><button type="button" class="cta" id="tourNext">Next</button></div>
    </div>`;
    document.body.appendChild(el);
  }
  function open({ onDone } = {}) {
    if (!el) build();
    const track = el.querySelector("#tourTrack"), dots = [...el.querySelectorAll("#tourDots i")], n = SLIDES.length;
    el.hidden = false; el.classList.remove("out"); track.scrollLeft = 0;
    const at = () => Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
    const mark = () => {
      const i = at();
      dots.forEach((d, k) => d.classList.toggle("on", k === i));
      el.querySelector("#tourStep").textContent = `${i + 1} of ${n}`;
      el.querySelector("#tourNext").textContent = i === n - 1 ? "Let's go" : "Next";
      el.querySelector("#tourBack").style.visibility = i === 0 ? "hidden" : "visible";
      el.querySelector("#tourSkip").style.visibility = i === n - 1 ? "hidden" : "visible";
    };
    const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
    const go = (i) => track.scrollTo({ left: i * track.clientWidth, behavior: smooth ? "smooth" : "auto" });
    const done = () => {
      try { localStorage.setItem("cf-tour-seen", "1"); } catch { /* private mode */ }
      el.classList.add("out");
      setTimeout(() => { el.hidden = true; onDone && onDone(); }, smooth ? 380 : 0);
    };
    track.onscroll = () => { clearTimeout(track._t); track._t = setTimeout(mark, 50); };
    el.querySelector("#tourNext").onclick = () => { const i = at(); if (i >= n - 1) return done(); go(i + 1); };
    el.querySelector("#tourBack").onclick = () => go(Math.max(0, at() - 1));
    el.querySelector("#tourSkip").onclick = done;
    el.onkeydown = (e) => { if (e.key === "Escape") done(); if (e.key === "ArrowRight") go(Math.min(n - 1, at() + 1)); if (e.key === "ArrowLeft") go(Math.max(0, at() - 1)); };
    setTimeout(() => { mark(); el.querySelector("#tourNext").focus({ preventScroll: true }); }, 30);
  }
  const seen = () => { try { return localStorage.getItem("cf-tour-seen") === "1"; } catch { return false; } };
  window.CFTour = { open, seen, count: SLIDES.length };
})();

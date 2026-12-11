/* Gone Lappin' Camp Finder
 * Live data: OpenStreetMap via Overpass (camps, boat ramps, dump points),
 * OSRM (driving routes + turn-by-turn), Photon (place search),
 * Wikimedia Commons (photos taken nearby).
 */
(() => {
  "use strict";

  // ---------------------------------------------------------------- config
  const CFG = {
    overpass: [
      "https://overpass-api.de/api/interpreter",
      "https://overpass.kumi.systems/api/interpreter",
      "https://overpass.private.coffee/api/interpreter",
    ],
    // 4WD and island routes, the backup road router and the hill check: Stadia Maps' routing (same key and paid plan as the map)
    trackRouter: "https://api.stadiamaps.com/route/v1",
    mapsIndex: "data/maps.json",   // offline state map files (built by .github/workflows/offline-maps.yml)
    tracksUrl: "tiles/tracks.pmtiles",   // every 4WD track in Australia (built by .github/workflows/tracks.yml)
    mapsIndexLive: "https://raw.githubusercontent.com/Will-Richter/camp-finder/main/docs/data/maps.json",
    photon: "https://photon.komoot.io/api/",
    commons: "https://commons.wikimedia.org/w/api.php",
    auBox: [112.5, -44.5, 154.5, -9.5], // w,s,e,n
    // Camp database built into the app, refreshed weekly from the published copy (tools/build_camp_data.py)
    campData: "data/camps-au.json",
    campDataLive: "https://raw.githubusercontent.com/Will-Richter/camp-finder/main/docs/data/camps-au.json",
    // Google Places photos: paste an iOS-restricted Places API key here to switch them on (see GOOGLE_PHOTOS.md)
    googleKey: "AIzaSyAmDLzNnWpVNQTEFOCiarRRCJCfkdl1EJs", // restricted to the Camp Finder iPhone app and the Places API
    // Satellite view: Esri World Imagery through an ArcGIS Location Platform API key (free tier allows commercial apps).
    // Empty = the Satellite button is hidden (Esri's tiles may not be used without a key)
    esriKey: "",
    stadiaKey: "21bef218-b23a-4eba-bf2e-20bca8e2f73c", // Stadia Maps key for the map background (free while testing). Empty = OpenStreetMap's own tiles
    priceData: "data/prices.json",
    priceDataLive: "https://raw.githubusercontent.com/Will-Richter/camp-finder/main/docs/data/prices.json",
    googleReviews: true, // also show the Google star rating and up to 5 Google reviews (needs googleKey)
    googlePhotos: 10, // photos per camp in the gallery, Google's maximum (each one shown is billed after the free monthly allowance)
    exploreMinZoom: 9,
    boatRampKm: 5,
    dumpKm: 10,
    shareUrl: null, // set to the shared camps API once accounts are switched on
  };

  const AMENITIES = [
    { id: "toilets", label: "Toilets" },
    { id: "water", label: "Drinking water" },
    { id: "showers", label: "Showers" },
    { id: "dogs", label: "Dogs allowed" },
    { id: "boatramp", label: "Boat ramp nearby" },
    { id: "dump", label: "Dump point nearby" },
    { id: "power", label: "Powered sites" },
    { id: "fires", label: "Campfires" },
  ];

  // ---------------------------------------------------------------- helpers
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  function hav(a, b) { // [lat,lon]
    const dLat = toRad(b[0] - a[0]), dLon = toRad(b[1] - a[1]);
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  }
  const km = (m) => (m >= 100000 ? Math.round(m / 1000) : Math.round(m / 100) / 10).toLocaleString("en-AU") + " km";
  function hrs(sec) {
    // round to whole minutes first, so 1 h 59.6 min reads "2 h", never "1 h 60 min"
    const t = Math.round(sec / 60), h = Math.floor(t / 60), m = t % 60;
    return h ? (m ? `${h} h ${m} min` : `${h} h`) : `${m} min`;
  }
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } }, // false = storage full
  };
  function toast(msg, ms = 2600) {
    const t = $("#toast"); t.textContent = msg; t.hidden = false;
    clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
  }
  async function fetchJSON(url, opts = {}, timeoutMs = 30000) {
    const ctl = new AbortController(); const id = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetch(url, { ...opts, signal: ctl.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } finally { clearTimeout(id); }
  }

  // ---------------------------------------------------------------- native fetch bridge (iOS app): no CORS limits, proper app identity
  const nativeFetch = (() => {
    const h = window.webkit?.messageHandlers?.nativeFetch;
    if (!h) return null;
    let n = 0; const cbs = {};
    window.__cfFetchDone = (id, ok, body) => { const c = cbs[id]; delete cbs[id]; if (c) ok ? c.res(body) : c.rej(new Error(body || "Network error")); };
    return (url, opts = {}) => new Promise((res, rej) => {
      const id = ++n, ms = opts.timeout || 30000; cbs[id] = { res, rej };
      h.postMessage({ id, url, method: opts.method, body: opts.body, contentType: opts.contentType, headers: opts.headers, timeout: ms / 1000 });
      setTimeout(() => { if (cbs[id]) { delete cbs[id]; rej(new Error("timeout")); } }, ms + 2000);
    });
  })();

  // Apple Maps bridges (iOS app): place search and driving directions without public servers
  function nativeCall(name, done) {
    const h = window.webkit?.messageHandlers?.[name];
    if (!h) return null;
    let n = 0; const cbs = {};
    window[done] = (id, ok, v) => { const c = cbs[id]; delete cbs[id]; if (c) ok ? c.res(v) : c.rej(new Error(String(v || "Failed"))); };
    return (msg, ms = 20000) => new Promise((res, rej) => {
      const id = ++n; cbs[id] = { res, rej };
      // the journey recorder takes its own id (the journey's) in `id`, so it answers to `reply`: this call's number
      h.postMessage({ id, ...msg, ...(msg.reply ? { reply: id } : {}) });
      setTimeout(() => { if (cbs[id]) { delete cbs[id]; rej(new Error("timeout")); } }, ms);
    });
  }
  const nativePlaces = nativeCall("places", "__cfPlacesDone");
  const nativeRoute = nativeCall("route", "__cfRouteDone");
  const nativeGeocode = nativeCall("geocode", "__cfGeocodeDone");
  const nativeWeather = nativeCall("weather", "__cfWeatherDone");   // Apple WeatherKit (iPhone app only)

  // ================================================================ Camp Finder Pro (monthly or yearly subscription in the iPhone app)
  // Free: plan trips with a camp every night, the full camp map, fuel and water, Camp tonight and one state offline.
  // Pro: 4WD tracks and 4WD trips, every state offline, Camp tonight filters, unlimited saved trips, family sharing, trip videos,
  // and Google Maps photos, reviews and extra places (every Google call costs money, so only Pro makes them; free uses free data).
  // Apple handles the purchase (StoreKit 2 over the "store" message handler); the page only asks and listens.
  const nativeStore = nativeCall("store", "__cfStoreDone");
  const PRO_IDS = { month: "au.com.gonelappin.campfinder.pro.monthly", year: "au.com.gonelappin.campfinder.pro.yearly", once: "au.com.gonelappin.campfinder.pro.lifetime" };
  const PRO_FALLBACK = { month: { price: "A$4.99", value: 4.99 }, year: { price: "A$34.99", value: 34.99 }, once: { price: "A$99.00", value: 99 } };   // until the App Store answers
  const PRO_WHY = { photos: "Seeing Google photos and reviews", tracks: "The 4WD tracks map", fourwd: "Planning 4WD trips along the tracks", states: "Saving more than one state for no signal", tonight: "Using the Camp tonight filters", trips: "Saving more than 3 trips", family: "Family sharing", video: "Making trip videos" };
  const pro = { on: !!store.get("cf-pro", false), forever: !!store.get("cf-pro-forever", false), products: null };
  const isPro = () => pro.on || (!nativeStore && !!store.get("cf-pro-test", false));
  function setPro(st) {
    const on = !!st?.pro, was = pro.on;
    pro.on = on; store.set("cf-pro", on);
    pro.forever = on && !!st?.plan?.lifetime; store.set("cf-pro-forever", pro.forever);
    try { paintPro(); } catch { /* still starting up */ }
    if (on && !was) toast("Camp Finder Pro is on. Enjoy the big lap!", 3500);
    if (on && !was) { try { firstPhotoCache.clear(); gCache.clear(); document.querySelectorAll("[data-ph]").forEach((el) => delete el.dataset.ph); cardPhotos(); } catch { /* still starting up */ } }
  }
  window.__cfProChanged = (st) => setPro(st);
  if (nativeStore) nativeStore({ op: "status" }, 30000).then(setPro).catch(() => {});
  // Tester and gift codes are App Store offer codes: Apple's own sheet takes the code and the App Store hands
  // over Pro like any purchase (codes that unlock things outside the App Store aren't allowed in iPhone apps).
  async function redeemCode(btn) {
    if (!nativeStore) return false;
    const label = btn?.textContent; if (btn) { btn.disabled = true; btn.textContent = "Opening the App Store…"; }
    try {
      const st = await nativeStore({ op: "redeem" }, 600000);
      setPro(st);
      if (!st?.pro) toast("If you redeemed a code, Pro switches on in a moment.", 4000);
      return !!st?.pro;
    } catch (err) { toast(String(err.message || "Couldn't open the App Store"), 4000); return false; }
    finally { if (btn) { btn.disabled = false; btn.textContent = label; } }
  }
  function requirePro(why, then) { if (isPro()) { then?.(); return true; } showPaywall(why, then); return false; }
  const proTag = () => (isPro() ? "" : `<i class="pro-tag">PRO</i>`);
  function paintPro() {
    const on = isPro();
    document.querySelectorAll("[data-pro-tag]").forEach((el) => { el.hidden = on; });
    const r = document.getElementById("stRedeem"); if (r) r.hidden = !nativeStore || on;
    const c = document.getElementById("stPro"); if (!c) return;
    c.classList.toggle("is-pro", on);
    const b = c.querySelector("b"), sm = c.querySelector("small");
    if (b) b.textContent = on ? "Camp Finder Pro is on" : "Get Camp Finder Pro";
    if (sm) sm.textContent = on ? (pro.forever ? "Pro forever. Thanks for supporting the app." : "Tap to manage your subscription") : "7 days free for new subscribers";
  }
  async function showPaywall(why, then) {
    let plan = "year";
    const FEATS = [["photo", "Google photos and reviews", "Photos and reviews of camps, caravan parks, servos and must-sees, wherever Google has them"], ["route", "4WD tracks", "Beach runs, sand and hard 4WD tracks from OpenStreetMap on the map, and trips that follow them"], ["offline", "All of Australia offline", "Download every state for when there's no signal"], ["moon", "Camp tonight filters", "Beach, river, lake, dam or gorge, with toilets, showers or dogs OK"], ["bookmark", "Unlimited saved trips", "Keep every trip you plan"], ["user", "Family sharing", "Let family follow your trip live"], ["film", "Trip videos", "A short film of every trip to share"]];
    const P = (u) => pro.products?.find((p) => p.unit === u) || PRO_FALLBACK[u];
    const draw = () => {
      const m = P("month"), y = P("year"), o = P("once"), sel = P(plan), once = plan === "once";
      const save = m.value && y.value ? Math.round((1 - y.value / (m.value * 12)) * 100) : 0;
      const trial = !once && sel.trialDays && sel.trialEligible !== false ? sel.trialDays : 0;
      const perMonth = y.value ? `about ${(y.price.match(/^[^\d]*/)?.[0] || "$")}${(y.value / 12).toFixed(2)} a month` : "";
      showDetail(`<div class="d-pad pw">
        <div class="pw-hero"><span class="pw-logo" aria-hidden="true">${icon("tent", "ic e")}</span><h2 class="d-title">Camp Finder Pro</h2>
          <p class="d-kind">${why && PRO_WHY[why] ? `${esc(PRO_WHY[why])} is part of Pro. ` : ""}Everything for the big lap.</p></div>
        <ul class="pw-list">${FEATS.map(([e, t, d]) => `<li><span aria-hidden="true">${icon(e, "ic e")}</span><div><b>${t}</b><small>${d}</small></div></li>`).join("")}</ul>
        <div class="pw-plans" role="radiogroup" aria-label="Choose a plan">
          <button type="button" role="radio" class="pw-plan${plan === "year" ? " is-on" : ""}" data-plan="year" aria-checked="${plan === "year"}">${save > 0 ? `<i class="pw-badge">Save ${save}%</i>` : ""}<b>Yearly</b><span>${esc(y.price)} a year</span><small>${perMonth}</small></button>
          <button type="button" role="radio" class="pw-plan${plan === "month" ? " is-on" : ""}" data-plan="month" aria-checked="${plan === "month"}"><b>Monthly</b><span>${esc(m.price)} a month</span><small>Cancel any time</small></button>
          <button type="button" role="radio" class="pw-plan pw-wide${once ? " is-on" : ""}" data-plan="once" aria-checked="${once}"><b>Pro forever</b><span>${esc(o.price)} once</span><small>Pay once and keep Pro. No subscription.</small></button>
        </div>
        ${nativeStore ? `<button class="cta pw-buy" type="button" id="pwBuy">${once ? `Buy Pro forever for ${esc(o.price)}` : trial ? `Start ${trial}-day free trial` : `Subscribe for ${esc(sel.price)} a ${plan}`}</button>
          <p class="pw-then">${once ? "One payment. Pro stays on for good on your Apple ID." : `${trial ? `Free for ${trial} days, then ${esc(sel.price)} a ${plan}. ` : ""}Cancel any time in Settings → your name → Subscriptions.`}</p>
          <button class="link pw-restore" type="button" id="pwRestore">Restore purchases</button>
          <button class="link pw-restore pw-code" type="button" id="pwRedeem">Have a tester or gift code? Redeem it</button>`
        : `<p class="pw-then">Pro is bought in the Camp Finder iPhone app. <a href="https://gonelappin.au" target="_blank" rel="noopener">Get the app</a></p>`}
        <p class="pw-legal">${once ? "Pro forever is a one-off purchase charged to your Apple ID when you confirm. It doesn't renew. " : `Payment is charged to your Apple ID when you confirm${trial ? " (after the free trial ends)" : ""}. `}Subscriptions renew automatically at the same price each ${once ? "period" : plan} unless cancelled at least 24 hours before the end of the current period, and your account is charged for renewal within 24 hours before the period ends. Manage or cancel any time in your Apple ID settings. <a href="https://www.apple.com/legal/internet-services/itunes/dev/stdeula/" target="_blank" rel="noopener">Terms of Use (Apple)</a> · <a href="https://gonelappin.au/terms.html" data-legal="terms">Camp Finder terms</a> · <a href="https://gonelappin.au/privacy.html" data-legal="privacy">Privacy policy</a> · <a href="https://gonelappin.au/refunds.html" data-legal="refunds">Refund policy</a></p>
      </div>`);
      $("#detailBody").querySelectorAll("[data-plan]").forEach((b) => b.addEventListener("click", () => { plan = b.dataset.plan; draw(); }));
      $("#pwBuy")?.addEventListener("click", async (e) => {
        const btn = e.currentTarget; btn.disabled = true; btn.textContent = "Connecting to the App Store…";
        try {
          const r = await nativeStore({ op: "buy", product: PRO_IDS[plan] }, 300000);
          if (r === "ok") { setPro({ pro: true, plan: once ? { lifetime: true } : null }); closeDetail(); then?.(); return; }
          if (r === "pending") toast("Waiting for approval. Pro turns on as soon as it's approved.", 5000);
        } catch (err) { toast(String(err.message || "Couldn't reach the App Store. Try again."), 4000); }
        btn.disabled = false; draw();
      });
      $("#pwRedeem")?.addEventListener("click", async (e) => { if (await redeemCode(e.currentTarget)) { closeDetail(); then?.(); } });
      $("#pwRestore")?.addEventListener("click", async (e) => {
        e.currentTarget.disabled = true; e.currentTarget.textContent = "Checking your Apple ID…";
        try { const st = await nativeStore({ op: "restore" }, 120000); setPro(st); if (st?.pro) { toast("Pro restored"); closeDetail(); then?.(); return; } toast("No Camp Finder Pro purchase found on this Apple ID", 4000); }
        catch (err) { toast(String(err.message || "Couldn't reach the App Store"), 4000); }
        draw();
      });
    };
    draw();
    if (nativeStore && !pro.products) {
      try { const list = await nativeStore({ op: "products" }, 20000); if (Array.isArray(list) && list.length) { pro.products = list; if (!$("#detail").hidden && $("#detailBody .pw")) draw(); } } catch { /* keep the guide prices */ }
    }
  }

  // ---------------------------------------------------------------- data: Overpass
  const CAMP_SEL = 'nwr["tourism"~"^(camp_site|caravan_site)$"]';
  // Ask all public Overpass servers at once and use the first good answer (they're often busy).
  async function overpass(query) {
    const body = "data=" + encodeURIComponent(query);
    const one = async (ep) => {
      const json = nativeFetch
        ? JSON.parse(await nativeFetch(ep, { method: "POST", body, contentType: "application/x-www-form-urlencoded", timeout: 60000 }))
        : await fetchJSON(ep, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body }, 60000);
      if (!json || !Array.isArray(json.elements)) throw new Error("Bad response");
      if (json.remark && /runtime error|timed out|out of memory/i.test(json.remark)) throw new Error(json.remark);
      return json;
    };
    try { return await Promise.any(CFG.overpass.map(one)); }
    catch (e) { throw (e.errors && e.errors[0]) || e; }
  }

  function parseElements(json) {
    const camps = [], ramps = [], dumps = [];
    for (const el of json.elements || []) {
      const t = el.tags || {};
      const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
      if (lat == null || lon == null) continue;
      const p = { id: `${el.type}/${el.id}`, lat, lon, tags: t };
      if (t.tourism === "camp_site" || t.tourism === "caravan_site") camps.push(normalise(p));
      else if (t.leisure === "slipway") ramps.push(p);
      else if (t.amenity === "sanitary_dump_station") dumps.push(p);
    }
    return { camps, ramps, dumps };
  }

  const yes = (v) => v != null && /^(yes|designated|permissive|leashed|customers|limited|free|outside|inside|seasonal)$/i.test(v);
  const no = (v) => v != null && /^(no|none|0)$/i.test(v);
  function tri(v) { return yes(v) ? true : no(v) ? false : null; }

  // A camp with no name gets one from where it is: "Free camp near Gin Gin"
  function placeName(c, town) {
    const t = c.tags || {};
    const what = t.tourism === "caravan_site" ? "RV stop" : t.backcountry === "yes" ? (c.cost === "free" ? "Free bush camp" : "Bush camp") : c.cost === "free" ? "Free camp" : "Camp";
    const where = t.is_in ? String(t.is_in).split(/[,;]/)[0].trim() : "";
    if (!town) return where ? `${what} near ${where}` : `Unnamed ${what.toLowerCase()}`;
    if (town.d < 2500) return `${what} at ${town.name}`;
    if (town.d < 10000) return `${what} near ${town.name}`;
    return `${what}, ${Math.round(town.d / 1000)} km from ${town.name}`;
  }

  // ---- Caravan parks: which places are real parks (not rest areas or dump points), their chain, and a price guide
  const PARK_RE = /\b(caravan|holiday|tourist|tourism|leisure|lifestyle|motor|van|cabin|camping|beach|river|lakes?|family)\s*(park|village|resort|retreat|haven)s?\b|\bbig ?4\b|discovery parks?|ingenia|reflections|holiday haven|showgrounds?|\bcaravan\b/i;
  const NOT_PARK_RE = /rest ?area|free camp|dump|overnight (stop|parking)|truck stop|roadside|lookout/i;
  const CHAINS = [
    { re: /big ?4/i, name: "BIG4", site: "https://www.big4.com.au", price: 62 },
    { re: /discovery (parks?|holiday)/i, name: "Discovery Parks", site: "https://www.discoveryholidayparks.com.au", price: 58 },
    { re: /ingenia/i, name: "Ingenia Holidays", site: "https://www.ingeniaholidays.com.au", price: 60 },
    { re: /\bnrma\b/i, name: "NRMA Parks and Resorts", site: "https://www.nrmaparksandresorts.com.au", price: 55 },
    { re: /\brac\b/i, name: "RAC Parks", site: "https://parksandresorts.rac.com.au", price: 60 },
    { re: /tasman/i, name: "Tasman Holiday Parks", site: "https://www.tasmanholidayparks.com", price: 52 },
    { re: /reflections/i, name: "Reflections Holiday Parks", site: "https://www.reflectionsholidayparks.com.au", price: 48 },
    { re: /holiday haven/i, name: "Holiday Haven", site: "https://www.holidayhaven.com.au", price: 45 },
    { re: /top (tourist )?parks?|top tourism/i, name: "Top Parks", site: "https://www.topparks.com.au", price: 52 },
    { re: /g'?day/i, name: "G'day Parks", site: "https://www.gdayparks.com.au", price: 48 },
    { re: /family parks/i, name: "Family Parks", site: "https://www.familyparks.com.au", price: 48 },
    { re: /\bkui\b/i, name: "Kui Parks", site: "https://www.kuiparks.com.au", price: 42 },
  ];
  function parkChain(t, name) { const txt = `${name} ${t.brand || ""} ${t.operator || ""}`; return CHAINS.find((ch) => ch.re.test(txt)) || null; }
  function isParkTags(t, name, cost) {
    if (cost === "free" || NOT_PARK_RE.test(name)) return false;
    if (t.name && PARK_RE.test(t.name)) return true;
    return t.tourism === "caravan_site" && (cost === "paid" || !!(t.website || t["contact:website"] || t.phone || t["contact:phone"] || t.brand || t.reservation));
  }
  // nightly guide for a powered site (2 adults): chain average, cheaper for showgrounds and council reserves
  function parkPriceGuide(c) {
    const base = PRICES.stay.caravan_powered || 45;
    if (c.chain) return { powered: c.chain.price, unpowered: c.chain.price - 12, cabin: Math.max(PRICES.stay.cabin || 135, c.chain.price * 2.4) };
    if (/showground|recreation reserve|camping reserve|council/i.test(c.name + " " + (c.operator || ""))) return { powered: 32, unpowered: 25, cabin: 0 };
    return { powered: base, unpowered: PRICES.stay.caravan_unpowered || base - 10, cabin: PRICES.stay.cabin || 135 };
  }
  // where to book: the park's own website, else its chain, else a search that finds its booking page
  function bookUrl(c) {
    if (c.website && /^https?:\/\//i.test(c.website)) return { url: c.website, label: "Book or check prices" };
    if (c.gWeb) return { url: c.gWeb, label: "Book or check prices" };
    if (c.chain) return { url: c.chain.site, label: `Book with ${c.chain.name}` };
    return { url: `https://www.google.com/search?q=${encodeURIComponent(`${c.name} ${(typeof campDB !== "undefined" && campDB.townNear?.(c.lat, c.lon)?.name) || ""} book`)}`, label: "Find booking and prices" };
  }

  // a camp's id plus any duplicate listing of it that's hidden, so reviews, photos and reports on either one show
  function campKeys(id) { return [id, ...(typeof campDB !== "undefined" && campDB.aliasesOf ? campDB.aliasesOf(id) : [])]; }
  // "www.glenhelen.com.au" (no https://) is common in OpenStreetMap: make it a link that works
  const withScheme = (u) => { u = String(u || "").trim(); return !u || /^https?:\/\//i.test(u) ? u : /^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(u) ? `https://${u}` : u; };
  function normalise(p) {
    const t = p.tags;
    let cost = "unknown";
    if (no(t.fee) || /^(free|donation)$/i.test(t.fee || "")) cost = "free";
    else if (yes(t.fee) || t.charge) cost = "paid";
    const dogs = tri(t.dog ?? t.dogs ?? t.pets);
    const fires = tri(t.openfire ?? t.fireplace ?? t.campfire);
    return {
      ...p,
      name: String(t.name || t["name:en"] || "").replace(/\s+/g, " ").trim() || placeName({ cost, tags: t }, typeof campDB !== "undefined" && campDB.townNear ? campDB.townNear(p.lat, p.lon) : null),
      named: !!t.name,
      kind: isParkTags(t, t.name || "", cost) ? "Caravan park" : t.tourism === "caravan_site" ? "Caravan / RV site" : (t.backcountry === "yes" ? "Bush camp" : "Campground"),
      cpark: isParkTags(t, t.name || "", cost),
      chain: parkChain(t, t.name || ""),
      email: t.email || t["contact:email"] || "",
      cost,
      donation: /donation/i.test(t.fee || ""),
      charge: t.charge || "",
      a: {
        toilets: tri(t.toilets),
        water: tri(t.drinking_water ?? t.water_point),
        showers: tri(t.shower ?? t.showers),
        dogs,
        power: tri(t.power_supply),
        fires,
        dumpOnSite: tri(t.sanitary_dump_station),
      },
      tents: tri(t.tents), caravans: tri(t.caravans), motorhome: tri(t.motorhome),
      backcountry: t.backcountry === "yes",
      maxstay: t.maxstay || "",
      access: t.access || "",
      website: withScheme(t.website || t["contact:website"] || t.url || ""),
      phone: t.phone || t["contact:phone"] || "",
      operator: t.operator || "",
      desc: t.description || t.note || "",
      image: t.image || "",
      commons: t.wikimedia_commons || "",
      hours: t.opening_hours || "",
    };
  }

  function nearestDist(p, pts) {
    let best = Infinity;
    for (const q of pts) { const d = hav([p.lat, p.lon], [q.lat, q.lon]); if (d < best) best = d; }
    return best;
  }
  function enrich(camps, ramps, dumps) {
    for (const c of camps) {
      c.rampM = ramps.length ? nearestDist(c, ramps) : Infinity;
      c.dumpM = c.a.dumpOnSite ? 0 : (dumps.length ? nearestDist(c, dumps) : Infinity);
    }
    return camps;
  }

  // ---------------------------------------------------------------- matching & scoring
  function rigOK(c, rig) {
    if (c.access === "private" || c.access === "no") return false;
    if (rig === "tent") return c.tents !== false;
    if (rig === "rooftop") return true;
    if (rig === "camper") return !c.backcountry || c.caravans === true;
    if (rig === "caravan") return c.caravans !== false && !c.backcountry && !(c.tents === true && c.caravans == null && c.kind === "Bush camp");
    if (rig === "motorhome") return c.motorhome !== false && c.caravans !== false && !c.backcountry;
    return true;
  }
  function has(c, id) {
    switch (id) {
      case "toilets": return c.a.toilets === true;
      case "water": return c.a.water === true;
      case "showers": return c.a.showers === true;
      case "dogs": return c.a.dogs === true;
      case "power": return c.a.power === true;
      case "fires": return c.a.fires === true;
      case "boatramp": return c.rampM <= CFG.boatRampKm * 1000;
      case "dump": return c.dumpM <= CFG.dumpKm * 1000;
      default: return true;
    }
  }
  function missing(c, wants) { return wants.filter((w) => !has(c, w)); }

  // ---- More filters (explore): big rigs, 2WD / 4WD access, longer stays
  const MORE_FILTERS = [
    { id: "bigrig", label: "Big rig OK", icon: "motorhome" },
    { id: "twowd", label: "2WD access", icon: "car" },
    { id: "fourwd", label: "4WD camps", icon: "compass" },
    { id: "longstay", label: "Stay 3+ nights", icon: "moon" },
  ];
  const textOf = (c) => `${c.name || ""} ${c.desc || ""} ${c.tags?.note || ""} ${c.tags?.description || ""}`;
  function maxStayDays(c) {
    if (!c) return null;
    const v = String(c.maxstay || c.tags?.maxstay || "").toLowerCase();
    const m = /(\d+(?:\.\d+)?)\s*(hour|hr|h\b|day|night|week|month)/.exec(v);
    if (m) {
      const n = +m[1], u = m[2];
      if (/^h/.test(u)) return n >= 18 ? Math.max(1, Math.round(n / 24)) : 0;
      return Math.round(n * (/^w/.test(u) ? 7 : /^m/.test(u) ? 30 : 1));
    }
    if (/overnight/.test(v)) return 1;
    if (c.kind === "Roadside rest area") return 1;
    return null;
  }
  const isFourWD = (c) => c.tags?.["4wd_only"] === "yes" || /\b(4wd|4x4|four.?wheel.?drive|high.?clearance)\b/i.test(textOf(c));
  function bigRigOK(c) {
    const txt = textOf(c);
    if (c.caravans === false || c.backcountry || c.access === "no" || c.access === "private" || isFourWD(c)) return false;
    if (/(no|not suitable for)\s+(big rigs?|large (rigs?|vehicles|vans|caravans)|caravans)|small (rigs?|vehicles|vans) only/i.test(txt)) return false;
    const len = parseFloat(c.tags?.maxlength); if (len && len < 9) return false;
    return !!(c.heavy || c.caravans === true || c.motorhome === true || c.kind === "Caravan / RV site" || c.cpark || len >= 9 || /big rigs?|large rigs?|drive.?through|b-?doubles?|road ?trains?|truck parking/i.test(txt));
  }
  function moreOK(c, f) {
    switch (f) {
      case "bigrig": return bigRigOK(c);
      case "twowd": return !isFourWD(c) && !c.backcountry;
      case "fourwd": return isFourWD(c);
      case "longstay": { const d = maxStayDays(c); return d != null ? d >= 3 : c.kind !== "Roadside rest area"; }
      default: return true;
    }
  }
  // Many camps don't record every amenity. For trip planning, "not recorded" passes a must-have
  // (with a note); only a recorded "no" rules a camp out.
  const SHORT_LABEL = { toilets: "Toilets", water: "Drinking water", showers: "Showers", dogs: "Dogs allowed", power: "Power", fires: "Campfires", boatramp: "Boat ramp", dump: "Dump point" };
  const AMEN_KEY = { toilets: "toilets", water: "water", showers: "showers", dogs: "dogs", power: "power", fires: "fires" };
  const unknownFor = (c, w) => AMEN_KEY[w] ? c.a[AMEN_KEY[w]] == null : false;
  function ruledOut(c, wants) { return wants.filter((w) => !has(c, w) && !unknownFor(c, w)); }
  function unrecorded(c, wants) { return wants.filter((w) => !has(c, w) && unknownFor(c, w)); }
  function costOK(c, mode) { return mode === "parks" ? !!c.cpark : mode === "any" || mode === "cheap" || c.cost === "free"; }

  function score(c, wants, costMode) {
    let s = 0;
    if (costMode === "parks") s += c.cpark ? 40 + (c.chain ? 4 : 0) + (c.website || c.gWeb ? 4 : 0) : -60;
    else if (c.cost === "free") s += 40; else if (c.cost === "unknown") s += 14; else s += costMode === "any" ? 20 : 0;
    for (const id of ["toilets", "water", "showers", "dogs", "power", "fires"]) if (c.a[id] === true) s += 4;
    s += wants.filter((w) => has(c, w)).length * 12;
    s -= wants.filter((w) => unknownFor(c, w)).length * 4;
    if (c.named) s += 5;
    if (c.source === "rest") s -= 22; // a proper camp beats a highway rest area
    if (c.source === "user") s += 3;
    if (c.website || c.phone) s += 2;
    if (c.desc) s += 2;
    if (c.rampM <= CFG.boatRampKm * 1000) s += 3;
    // the best-rated places first: Google Maps rating (enough reviews to trust) and Camp Finder travellers' stars
    const gr = c.rating || (typeof gPlace !== "undefined" && gPlace.get(c.id)?.rating) || 0, gn = c.ratingN || (typeof gPlace !== "undefined" && gPlace.get(c.id)?.count) || 0;
    if (gr && gn >= 5) s += (gr - 3.8) * (gn >= 50 ? 26 : 16);
    const ur = typeof ratingCache !== "undefined" ? ratingCache.get(c.id) : null;
    if (ur?.n) s += (ur.avg - 3.5) * (ur.n >= 3 ? 14 : 8);
    if (c.chain?.name === "BIG4" && costMode !== "free") s += 12;   // BIG4: the go-to for a lot of caravanners
    return s;
  }

  // ---------------------------------------------------------------- routing
  // ---------------------------------------------------------------- islands: barges, ferries and permits
  const bargePick = {};   // island id -> which crossing you chose (index); otherwise the closest
  const QLD_CAMPING = { label: "Book a QPWS camping permit", url: "https://www.qld.gov.au/camping" };
  const ISLANDS = [
    { id: "kgari", name: "K'gari (Fraser Island)", fourWD: true,
      // generous outline of the whole island, Sandy Cape to Hook Point (River Heads and Hervey Bay stay outside)
      poly: [[-24.6, 153.27], [-24.7, 153.34], [-24.95, 153.39], [-25.25, 153.28], [-25.55, 153.17], [-25.79, 153.115], [-25.805, 153.075], [-25.795, 153.03], [-25.77, 152.985], [-25.62, 152.95], [-25.4, 152.99], [-25.2, 152.96], [-25.0, 153.05], [-24.85, 153.1], [-24.75, 153.13], [-24.66, 153.19]],
      crossings: [
        { name: "Inskip Point to Hook Point", who: "Manta Ray barge", from: { name: "Inskip Point barge", lat: -25.8098, lon: 153.0577 }, to: { name: "Hook Point", lat: -25.7961, lon: 153.0489 }, mins: 10, book: "No booking needed, runs all day (first about 6am, last from Inskip about 4:45pm)", url: "https://mantarayfraserislandbarge.com.au/tickets/#timetable-fares" },
        { name: "River Heads to Kingfisher Bay", who: "SeaLink K'gari", from: { name: "River Heads barge", lat: -25.4176, lon: 152.9131 }, to: { name: "Kingfisher Bay", lat: -25.3876, lon: 153.0244 }, mins: 50, book: "Booking required", url: "https://www.islandconnections.com.au/kgari-fraser-island/ferry-information/ferry-timetable" },
        { name: "River Heads to Wanggoolba Creek", who: "SeaLink K'gari", from: { name: "River Heads barge", lat: -25.4176, lon: 152.9131 }, to: { name: "Wanggoolba Creek", lat: -25.4467, lon: 152.9892 }, mins: 30, book: "Booking required", url: "https://www.islandconnections.com.au/kgari-fraser-island/ferry-information/ferry-timetable" },
      ],
      permits: [{ label: "Vehicle access permit (required)", url: "https://book.parks.qld.gov.au/vehicle-access-permit-kgari-fraser-island" }, { label: "Camping permits and rules", url: "https://parks.qld.gov.au/parks/kgari-fraser/camping/camping-permits-and-requirements" }, QLD_CAMPING],
      note: "4WD only: no caravans or motorhomes. Drive the beach around low tide, and keep food and kids dingo-safe (use the fenced campgrounds with young children)." },
    { id: "moreton", name: "Mulgumpin (Moreton Island)", fourWD: true, boxes: [[-27.45, 153.35, -26.98, 153.48]],
      crossings: [{ name: "Port of Brisbane to Moreton Island", who: "Micat vehicle ferry", from: { name: "Micat terminal, Port of Brisbane", lat: -27.385, lon: 153.167 }, to: { name: "Tangalooma", lat: -27.18, lon: 153.37 }, mins: 75, book: "Booking required", url: "https://micat.com.au" }],
      permits: [{ label: "Vehicle access permit (required)", url: "https://book.parks.qld.gov.au/vehicle-permits" }, QLD_CAMPING],
      note: "4WD only on the island's sand tracks. Camping needs a QPWS permit." },
    { id: "straddie", name: "Minjerribah (North Stradbroke Island)", boxes: [[-27.75, 153.38, -27.40, 153.56]],
      crossings: [{ name: "Cleveland to Dunwich", who: "SeaLink vehicle ferry", from: { name: "Cleveland ferry terminal", lat: -27.5282, lon: 153.2835 }, to: { name: "Dunwich", lat: -27.5031, lon: 153.4016 }, mins: 50, book: "Booking recommended", url: "https://www.sealink.com.au/north-stradbroke-island/" }],
      permits: [{ label: "Straddie camping and beach driving permits", url: "https://straddiecamping.com.au/" }],
      note: "Caravans fine on the sealed roads and in the parks; beach driving needs 4WD and a permit." },
    { id: "bribie", name: "Bribie Island", boxes: [[-27.15, 153.08, -26.88, 153.22]], crossings: [],
      permits: [{ label: "Vehicle access permit for the beach", url: "https://book.parks.qld.gov.au/vehicle-permits" }, QLD_CAMPING],
      note: "Drive over the bridge. The beach camping areas are 4WD only and need a vehicle access permit and a camping permit." },
    { id: "ki", name: "Kangaroo Island", boxes: [[-36.10, 136.50, -35.62, 137.95], [-35.90, 137.95, -35.72, 138.14]],
      crossings: [{ name: "Cape Jervis to Penneshaw", who: "SeaLink Kangaroo Island ferry", from: { name: "Cape Jervis ferry terminal", lat: -35.6063, lon: 138.0943 }, to: { name: "Penneshaw", lat: -35.7170, lon: 137.9424 }, mins: 45, book: "Book ahead, especially with a caravan", url: "https://www.sealink.com.au/kangaroo-island/" }],
      permits: [{ label: "National park camping (Parks SA)", url: "https://www.parks.sa.gov.au" }], note: "Caravans go on the ferry; tell them your total length when you book." },
    { id: "bruny", name: "Bruny Island", boxes: [[-43.53, 147.18, -43.25, 147.45], [-43.25, 147.27, -43.06, 147.45]],
      crossings: [{ name: "Kettering to Roberts Point", who: "SeaLink Bruny Island ferry", from: { name: "Kettering ferry terminal", lat: -43.1274, lon: 147.2572 }, to: { name: "Roberts Point", lat: -43.1432, lon: 147.2868 }, mins: 20, book: "Booking recommended in busy times", url: "https://www.sealink.com.au/bruny-island/" }],
      permits: [{ label: "Tasmanian parks pass", url: "https://parks.tas.gov.au" }], note: "Camping in the national park needs a Tasmanian parks pass." },
    { id: "tas", name: "Tasmania", boxes: [[-43.7, 144.5, -40.6, 148.5]],
      crossings: [{ name: "Geelong to Devonport", who: "Spirit of Tasmania", from: { name: "Spirit of Tasmania, Geelong", lat: -38.1068, lon: 144.3600 }, to: { name: "Devonport", lat: -41.1791, lon: 146.3656 }, mins: 660, book: "Book well ahead, especially with a caravan", url: "https://www.spiritoftasmania.com.au" }],
      permits: [{ label: "Tasmanian parks pass", url: "https://parks.tas.gov.au" }], note: "An overnight or day sailing across Bass Strait. National parks need a parks pass." },
    { id: "magnetic", name: "Magnetic Island", boxes: [[-19.20, 146.78, -19.10, 146.90]],
      crossings: [{ name: "Townsville to Nelly Bay", who: "SeaLink and the vehicle ferry", from: { name: "Townsville ferry terminal", lat: -19.255, lon: 146.825 }, to: { name: "Nelly Bay", lat: -19.165, lon: 146.85 }, mins: 40, book: "Book the vehicle ferry ahead", url: "https://www.sealink.com.au/magnetic-island/" }], permits: [], note: "" },
    { id: "hinchinbrook", name: "Hinchinbrook Island", noCars: true, boxes: [[-18.55, 146.10, -18.15, 146.35]], crossings: [], permits: [QLD_CAMPING], note: "Boat access only, no vehicles. Campsites need a QPWS permit, booked well ahead." },
    { id: "whitsundays", name: "Whitsunday Islands", noCars: true, boxes: [[-20.40, 148.80, -20.0, 149.15]], crossings: [], permits: [QLD_CAMPING], note: "Boat access only, no vehicles. Island camping needs a QPWS permit." },
    { id: "rottnest", name: "Wadjemup (Rottnest Island)", noCars: true, boxes: [[-32.03, 115.44, -31.98, 115.56]], crossings: [], permits: [{ label: "Rottnest Island camping", url: "https://www.rottnestisland.com" }], note: "Passenger ferries from Fremantle and Perth only; no cars on the island." },
  ];
  function inPoly(poly, lat, lon) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [yi, xi] = poly[i], [yj, xj] = poly[j];
      if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function islandAt(lat, lon) {
    if (lat == null || lon == null) return null;
    return ISLANDS.find((i) => (i.poly && inPoly(i.poly, lat, lon)) || (i.boxes || []).some(([s, w, n, e]) => lat >= s && lat <= n && lon >= w && lon <= e)) || null;
  }
  // routes that go onto an island by barge or ferry: drive to the terminal, the crossing, then drive on the island
  function ferryLeg(cr) {
    const d = hav([cr.from.lat, cr.from.lon], [cr.to.lat, cr.to.lon]);
    return { distance: d, duration: (cr.mins || 30) * 60 + 1200, ferry: cr, geometry: { type: "LineString", coordinates: [[cr.from.lon, cr.from.lat], [cr.to.lon, cr.to.lat]] }, legs: [{ distance: d, duration: (cr.mins || 30) * 60 + 1200, steps: [] }] };
  }
  // 4WD tracks: Valhalla will use sand and dirt tracks a normal road router skips (K'gari, Moreton, Bribie beach...)
  function poly6(str) {
    const out = []; let i = 0, lat = 0, lon = 0;
    while (i < str.length) {
      for (const k of [0, 1]) {
        let b, shift = 0, res = 0;
        do { b = str.charCodeAt(i++) - 63; res |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
        const d = res & 1 ? ~(res >> 1) : res >> 1;
        if (k) lon += d; else lat += d;
      }
      out.push([lon / 1e6, lat / 1e6]);
    }
    return out;
  }
  async function trackRoute(points, steps = false, roads = false) {
    const opts = roads ? {} : { use_tracks: 1, use_highways: fourWD ? 0.8 : 0.5, use_living_streets: 0.3 };
    const body = { locations: points.map((p) => ({ lat: +p.lat.toFixed(5), lon: +p.lon.toFixed(5) })), costing: "auto", costing_options: { auto: opts }, units: "kilometers", directions_type: steps ? "instructions" : "none", language: "en-AU" };
    const q = `json=${encodeURIComponent(JSON.stringify(body))}`;
    const urls = [];
    if (CFG.trackRouter && CFG.stadiaKey) urls.push(`${CFG.trackRouter}?api_key=${CFG.stadiaKey}&${q}`);   // Stadia Maps (paid plan)
    // straight from the page first, the phone's own fetch as a backup
    let j = null, lastErr = null;
    for (const url of urls) {
      try { j = await fetchJSON(url, {}, 30000); } catch (e) { lastErr = e; try { if (nativeFetch) j = JSON.parse(await nativeFetch(url, { timeout: 30000 })); } catch (e2) { lastErr = e2; } }
      if (j?.trip?.legs?.length) break;
      j = null;
    }
    if (!j) throw lastErr || new Error("No track route");
    const legs = j.trip.legs;
    const coordinates = [], outLegs = [];
    legs.forEach((l, k) => { const c = poly6(l.shape); coordinates.push(...(k ? c.slice(1) : c)); const dist = l.summary.length * 1000; outLegs.push({ steps: steps ? (l.maneuvers || []).map((m) => ({ distance: (m.length || 0) * 1000, text: m.instruction || "", maneuver: { type: "valhalla" } })) : [], distance: dist, duration: Math.min(l.summary.time, dist / (30 / 3.6))  /* Valhalla's time, but never slower than 30 km/h average (its sand-track guess is far too slow) */ }); });
    const distance = outLegs.reduce((a, l) => a + l.distance, 0), duration = outLegs.reduce((a, l) => a + l.duration, 0);
    return { distance, duration, track: !roads, geometry: { type: "LineString", coordinates }, legs: outLegs };
  }
  let fourWD = false;   // the trip's "4WD: tracks and beaches" option: route over tracks everywhere, not just on 4WD islands
  const onTrackIsland = (pts) => pts.length > 1 && (fourWD || pts.every((q) => islandAt(q.lat, q.lon)?.fourWD));
  async function osrm(points, steps = false) {
    const hops = [];
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i], ia = islandAt(a.lat, a.lon), ib = islandAt(b.lat, b.lon);
      if ((ia?.id || "") === (ib?.id || "")) { hops.push([a, b]); continue; }
      // leaving one island and/or arriving on another
      const legs = [];
      let cur = a;
      if (ia?.crossings?.length && bargePick[ia.id] != null && ia.crossings[bargePick[ia.id]]) { const cr = ia.crossings[bargePick[ia.id]]; legs.push([cur, cr.to], { ferry: { ...cr, from: cr.to, to: cr.from, back: true } }); cur = cr.from; }
      else if (ia?.crossings?.length) { const cr = ia.crossings.reduce((x, y) => (hav([a.lat, a.lon], [x.to.lat, x.to.lon]) <= hav([a.lat, a.lon], [y.to.lat, y.to.lon]) ? x : y)); legs.push([cur, cr.to], { ferry: { ...cr, from: cr.to, to: cr.from } }); cur = cr.from; }
      if (ib?.crossings?.length && bargePick[ib.id] != null && ib.crossings[bargePick[ib.id]]) { const cr = ib.crossings[bargePick[ib.id]]; legs.push([cur, cr.from], { ferry: cr }); cur = cr.to; }
      else if (ib?.crossings?.length) { const cr = ib.crossings.reduce((x, y) => (hav([cur.lat, cur.lon], [x.from.lat, x.from.lon]) + hav([x.to.lat, x.to.lon], [b.lat, b.lon]) <= hav([cur.lat, cur.lon], [y.from.lat, y.from.lon]) + hav([y.to.lat, y.to.lon], [b.lat, b.lon]) ? x : y)); legs.push([cur, cr.from], { ferry: cr }); cur = cr.to; }
      legs.push([cur, b]);
      hops.push(...legs);
    }
    if (!hops.some((h) => h.ferry)) {
      if (onTrackIsland(points)) { try { return await trackRoute(points, steps); } catch (e) { /* fall back to the road routers */ } }
      return osrmRaw(points, steps);
    }
    // route each road part, add the crossings, and join them into one route
    const parts = [];
    let road = [];
    // the island part is often sand tracks a road router won't use: fall back to a straight line at track speed
    const trackLeg = (pts) => { let d = 0; for (let i = 1; i < pts.length; i++) d += hav([pts[i - 1].lat, pts[i - 1].lon], [pts[i].lat, pts[i].lon]) * 1.3;
      return { distance: d, duration: d / (30 / 3.6), track: true, geometry: { type: "LineString", coordinates: pts.map((q) => [q.lon, q.lat]) }, legs: [{ distance: d, duration: d / (30 / 3.6), steps: [] }] }; };
    const flush = async () => {
      if (road.length > 1) {
        const onIsland = road.every((q) => islandAt(q.lat, q.lon));
        let r = null;
        if (onTrackIsland(road)) r = await trackRoute(road, steps).catch(() => null);
        if (!r) { try { r = await osrmRaw(road, steps); } catch (e) { if (!onIsland) throw e; r = trackLeg(road); } }
        parts.push(r);
      }
      road = [];
    };
    for (const h of hops) {
      if (h.ferry) { await flush(); parts.push(ferryLeg(h.ferry)); continue; }
      const [a, b] = h;
      if (hav([a.lat, a.lon], [b.lat, b.lon]) < 30) continue;
      if (!road.length) road.push(a);
      road.push(b);
    }
    await flush();
    const out = parts.reduce((acc, r) => (acc ? joinRoutes(acc, r) : r), null);
    out.ferries = parts.filter((r) => r.ferry).map((r) => r.ferry);
    if (parts.some((r) => r.track)) out.tracks = true;
    return out;
  }
  async function osrmRaw(points, steps = false) {
    if (nativeRoute) {
      try { return await appleRoute(points, steps); }
      catch (e) { if (/No route|directions not available/i.test(e.message)) throw new Error("No route"); /* else try the web routers */ }
    }
    // no Apple Maps (the website) or it failed: Stadia Maps' road routing
    try { return await trackRoute(points, steps, true); }
    catch (e) { throw /No track route/.test(e?.message || "") ? new Error("Routing unavailable") : e; }
  }

  // Apple Maps route, shaped like an OSRM route (multi-stop = one leg per pair). Legs are asked for three at a time,
  // and plain legs are remembered for half an hour (route options ask for the same long legs more than once).
  const legMemo = new Map(), legWait = [];
  let legsOut = 0;
  const legTurn = () => new Promise((r) => { if (legsOut < 3) { legsOut++; r(); } else legWait.push(r); });
  const legFree = () => { const next = legWait.shift(); if (next) next(); else legsOut--; };
  function appleLeg(a, b, steps) {
    const key = steps ? "" : `${(+a.lat).toFixed(4)},${(+a.lon).toFixed(4)}>${(+b.lat).toFixed(4)},${(+b.lon).toFixed(4)}`;
    const hit = key && legMemo.get(key);
    if (hit && Date.now() - hit.at < 30 * 60000) return hit.p;
    const p = (async () => { await legTurn(); try { return await nativeRoute({ from: [a.lat, a.lon], to: [b.lat, b.lon], steps }, 30000); } finally { legFree(); } })();
    if (key) {
      legMemo.set(key, { p, at: Date.now() });
      p.catch(() => legMemo.delete(key));
      if (legMemo.size > 80) legMemo.delete(legMemo.keys().next().value);
    }
    return p;
  }
  async function appleRoute(points, steps) {
    const legs = await Promise.all(points.slice(1).map((b, i) => appleLeg(points[i], b, steps)));
    const coordinates = [];
    legs.forEach((l, i) => coordinates.push(...(i ? l.coordinates.slice(1) : l.coordinates)));
    return {
      distance: legs.reduce((a, l) => a + l.distance, 0),
      duration: legs.reduce((a, l) => a + l.duration, 0),
      geometry: { type: "LineString", coordinates },
      legs: legs.map((l) => ({
        distance: l.distance, duration: l.duration,
        steps: (l.steps || []).map((s) => ({ distance: s.distance, text: s.text, maneuver: { type: "apple" } })),
      })),
    };
  }

  function buildLine(route) {
    const pts = route.geometry.coordinates.map(([lon, lat]) => [lat, lon]);
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + hav(pts[i - 1], pts[i]));
    return { pts, cum, total: cum[cum.length - 1] };
  }
  function sample(line, stepM) {
    const out = [line.pts[0]]; let next = stepM;
    for (let i = 1; i < line.pts.length; i++) {
      if (line.cum[i] >= next) { out.push(line.pts[i]); next = line.cum[i] + stepM; }
    }
    out.push(line.pts[line.pts.length - 1]);
    return out;
  }
  // min/max without spreading (spreading a huge route into Math.min throws on very long trips)
  function minOf(a) { let m = Infinity; for (const v of a) if (v < m) m = v; return m; }
  function maxOf(a) { let m = -Infinity; for (const v of a) if (v > m) m = v; return m; }
  // Route points bucketed into ~25 km cells, so finding the nearest point on a 14,000 km route is quick
  function lineGrid(line) {
    if (line._g) return line._g;
    const g = new Map();
    line.pts.forEach((p, i) => { const k = `${Math.floor(p[0] * 4)}:${Math.floor(p[1] * 4)}`; let b = g.get(k); if (!b) g.set(k, (b = [])); b.push(i); });
    return (line._g = g);
  }
  function project(line, c) {
    // nearest route vertex (route geometry is dense enough for camp-scale accuracy)
    let best = Infinity, at = 0;
    const g = lineGrid(line), cy = Math.floor(c.lat * 4), cx = Math.floor(c.lon * 4);
    for (let r = 1; r <= 4 && best === Infinity; r += r < 2 ? 1 : 2) {
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        const b = g.get(`${cy + dy}:${cx + dx}`); if (!b) continue;
        for (const i of b) { const d = hav(line.pts[i], [c.lat, c.lon]); if (d < best) { best = d; at = line.cum[i]; } }
      }
    }
    if (best === Infinity) { // far from the route: check every point
      const step = line.pts.length > 6000 ? 4 : 1;
      for (let i = 0; i < line.pts.length; i += step) { const d = hav(line.pts[i], [c.lat, c.lon]); if (d < best) { best = d; at = line.cum[i]; } }
    }
    return { off: best, along: at };
  }
  // ---- Return trips: the route goes out and comes back, often on the same road, so a camp, servo or sight can be
  // "on the way" twice. These give its position on each leg separately (line.turn = where you turn around).
  function projectRange(line, c, lo, hi) {
    let best = Infinity, at = lo;
    const g = lineGrid(line), cy = Math.floor(c.lat * 4), cx = Math.floor(c.lon * 4);
    for (let r = 1; r <= 4 && best === Infinity; r += r < 2 ? 1 : 2) {
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        const b = g.get(`${cy + dy}:${cx + dx}`); if (!b) continue;
        for (const i of b) { const cu = line.cum[i]; if (cu < lo || cu > hi) continue; const d = hav(line.pts[i], [c.lat, c.lon]); if (d < best) { best = d; at = cu; } }
      }
    }
    if (best === Infinity) { // far from this leg: check every point on it
      const step = line.pts.length > 6000 ? 4 : 1;
      for (let i = 0; i < line.pts.length; i += step) { const cu = line.cum[i]; if (cu < lo || cu > hi) continue; const d = hav(line.pts[i], [c.lat, c.lon]); if (d < best) { best = d; at = cu; } }
    }
    return { off: best, along: at };
  }
  function projectAll(line, c) {
    if (!line.turn) return [{ ...project(line, c), leg: "" }];
    return [{ ...projectRange(line, c, 0, line.turn), leg: "" }, { ...projectRange(line, c, line.turn, line.total), leg: "back" }];
  }
  // one copy per leg it's near (the way-back copy is marked _leg: "back")
  function perLeg(line, list, maxOff, idSuffix = false) {
    if (!line.turn) return list.map((x) => ({ ...x, ...project(line, x) })).filter((x) => x.off <= maxOff);
    const out = [];
    for (const x of list) for (const pr of projectAll(line, x)) {
      if (pr.off > maxOff) continue;
      out.push({ ...x, a: x.a ? { ...x.a } : x.a, along: pr.along, off: pr.off, _leg: pr.leg, ...(idSuffix && pr.leg ? { id: `${x.id}@back` } : {}) });
    }
    return out;
  }
  // ---- The road home for return trips: the same road reversed, your own "way back" stops, or a sensible different road
  function joinRoutes(a, b) {
    return { ferries: [...(a.ferries || (a.ferry ? [a.ferry] : [])), ...(b.ferries || (b.ferry ? [b.ferry] : []))], distance: (a.distance || 0) + (b.distance || 0), duration: (a.duration || 0) + (b.duration || 0),
      geometry: { type: "LineString", coordinates: [...a.geometry.coordinates, ...b.geometry.coordinates.slice(1)] },
      legs: [...(a.legs || [{ distance: a.distance, duration: a.duration }]), ...(b.legs || [{ distance: b.distance, duration: b.duration }])] };
  }
  const reverseRoute = (r) => ({ ferries: (r.ferries || []).map((f) => ({ ...f, from: f.to, to: f.from, back: !f.back })).reverse(), distance: r.distance, duration: r.duration, geometry: { type: "LineString", coordinates: [...r.geometry.coordinates].reverse() }, legs: [{ distance: r.distance, duration: r.duration }] });
  async function homeRoute(from, to, out, backV, way, say = () => {}) {
    if (homePick?.fastest) return { route: await osrm([to, ...backV, from]) };
    const picked = homePickPts();
    if (picked.length) return { route: await osrm(window.CFRoutes ? CFRoutes.order(to, from, backV, picked) : [to, ...picked, ...backV, from]), via: homePick.name };
    if (backV.length) return { route: await osrm([to, ...backV, from]), via: backV.map((v) => short(v.name)).slice(0, 2).join(" and ") };
    if (way !== "diff") return { route: reverseRoute(out) };
    const same = (note) => ({ route: reverseRoute(out), note });
    const straight = hav([from.lat, from.lon], [to.lat, to.lon]);
    if (straight < 60000) return same("It's a short trip, so you'll come home the same way.");
    say("Finding a different road home");
    const outLine = buildLine(out);
    // long trips: first the genuinely different ways across the country (routes.js), e.g. home across the top
    // after going out along the bottom
    let wayBest = null;
    if (straight > 500000 && window.CFRoutes) {
      const ways = [];
      try { for (const c of CFRoutes.corridors(to, from)) { const f = CFRoutes.forcing(to, from, c, outLine); if (f?.length) ways.push(f); if (ways.length >= 3) break; } } catch { /* towns below */ }
      const tried = await Promise.all(ways.map(async (pts) => {
        const r = await soon(osrm([to, ...pts, from]), 40000, null); if (!r) return null;
        const line = buildLine(r), ratio = r.distance / (out.distance || 1), ov = CFRoutes.share(line, outLine);
        if (ratio > 1.6 || ov > 0.6) return null;
        return { sc: ov + Math.max(0, ratio - 1.05) * 1.2, route: r, via: CFRoutes.describe(line, to, from, [outLine]) || pts.map((x) => x.name).slice(0, 2).join(" and ") };
      }));
      wayBest = tried.filter(Boolean).sort((x, y) => x.sc - y.sc)[0] || null;
      if (wayBest && wayBest.sc < 0.4) return { route: wayBest.route, via: wayBest.via };
    }
    const off = Math.min(350000, Math.max(35000, straight * 0.22));
    const cands = [], seen = new Set();
    for (const f of [0.5, 0.35, 0.65]) {
      const a = pointAt(outLine, outLine.total * (f - 0.05)), b = pointAt(outLine, outLine.total * (f + 0.05)), p = pointAt(outLine, outLine.total * f);
      const kx = 111000 * Math.cos(p.lat * Math.PI / 180), ky = 111000;
      let dx = (b.lon - a.lon) * kx, dy = (b.lat - a.lat) * ky; const L = Math.hypot(dx, dy) || 1; dx /= L; dy /= L;
      for (const sgn of [1, -1]) for (const m of [1, 0.6]) {   // either side of the road, a long way out then a bit closer
        const t = campDB.townNear?.(p.lat + sgn * dx * off * m / ky, p.lon - sgn * dy * off * m / kx);
        if (!t || seen.has(t.name) || project(outLine, t).off < off * m * 0.35) continue;
        seen.add(t.name); cands.push(t); break;
      }
    }
    const overlap = (r) => {
      if (window.CFRoutes) return CFRoutes.share(buildLine(r), outLine);
      const pts = sample(buildLine(r), 4000).slice(4, -4); if (!pts.length) return 1; let on = 0; for (const q of pts) if (project(outLine, { lat: q[0], lon: q[1] }).off < 3000) on++; return on / pts.length;
    };
    let best = wayBest;
    for (const t of cands.slice(0, 4)) {
      try {
        const r = await soon(osrm([to, { lat: t.lat, lon: t.lon }, from]), 25000, null); if (!r) continue;
        const ratio = r.distance / (out.distance || 1), ov = overlap(r);
        if (ratio > (straight < 150000 ? 1.3 : 1.6) || ov > 0.6) continue;   // short trips: only if it's barely longer
        const sc = ov + Math.max(0, ratio - 1.05) * 1.2;
        if (!best || sc < best.sc) best = { sc, route: r, via: t.name };
      } catch { /* try the next town */ }
    }
    return best ? { route: best.route, via: best.via } : same("There isn't a sensible different road home, so you'll come back the same way.");
  }
  // where on the route you reach your destination and turn for home
  function markTurn(line, route, to, outLegs) {
    const legs = route.legs || [];
    const outDist = legs.slice(0, outLegs).reduce((a, l) => a + (l.distance || 0), 0);
    const approx = route.distance ? line.total * outDist / route.distance : line.total / 2;
    const win = line.total * 0.12;
    let best = Infinity, at = approx;
    line.pts.forEach((p, i) => { if (Math.abs(line.cum[i] - approx) <= win) { const d = hav(p, [to.lat, to.lon]); if (d < best) { best = d; at = line.cum[i]; } } });
    line.turn = at;
    return at;
  }

  // Turn-by-turn text from OSRM steps
  function stepText(s) {
    if (s.text) return s.text;
    const m = s.maneuver || {}, type = m.type, mod = m.modifier || "", road = s.name || s.ref || "";
    const onto = road ? ` onto ${road}` : "";
    const dir = mod.replace("uturn", "U-turn").replace("straight", "straight ahead");
    switch (type) {
      case "depart": return `Head off${road ? " on " + road : ""}`;
      case "arrive": return "Arrive at the camp";
      case "roundabout": case "rotary": case "roundabout turn":
        return `At the roundabout, take exit ${m.exit || 1}${onto}`;
      case "exit roundabout": case "exit rotary": return `Leave the roundabout${onto}`;
      case "merge": return `Merge ${dir}${onto}`;
      case "on ramp": return `Take the ramp ${dir}${onto}`;
      case "off ramp": return `Take the exit ${dir}${onto}`;
      case "fork": return `Keep ${dir} at the fork${onto}`;
      case "end of road": return `At the end of the road, turn ${dir}${onto}`;
      case "new name": case "continue": return mod && mod !== "straight" ? `Continue ${dir}${onto}` : `Continue${onto}`;
      default: return mod === "straight" ? `Continue${onto}` : `Turn ${dir}${onto}`;
    }
  }

  // ---------------------------------------------------------------- place search (Photon)
  const placeCache = new Map();
  async function searchPlaces(q) {
    const key = q.toLowerCase();
    if (placeCache.has(key)) return placeCache.get(key);
    let out = null;
    if (nativePlaces) { try { out = await nativePlaces({ q }, 10000); } catch { /* fall back to web search */ } }
    if (!out || !out.length) {
      try { out = await photonPlaces(q); }
      catch (e) {
        // no signal: the towns stored on the phone still find "Rockhampton" from "Rockh"
        const near = campDB.townsLike ? campDB.townsLike(q) : [];
        if (near.length) return near;
        if (!out) throw e;
      }
    }
    placeCache.set(key, out);
    return out;
  }
  async function photonPlaces(q) {
    const [w, s, e, n] = CFG.auBox;
    const url = `${CFG.photon}?q=${encodeURIComponent(q)}&limit=8&lang=en&bbox=${w},${s},${e},${n}`;
    const j = await fetchJSON(url, {}, 10000);
    const seen = new Set();
    return (j.features || [])
      .filter((f) => !f.properties.country || /australia/i.test(f.properties.country))
      .map((f) => {
        const p = f.properties, [lon, lat] = f.geometry.coordinates;
        const name = p.name || p.street || q;
        const area = [p.city && p.city !== name ? p.city : "", p.county || "", p.state || ""].filter(Boolean).join(", ");
        return { name, area, lat, lon };
      })
      .filter((r) => { const k = r.name + r.area; if (seen.has(k)) return false; seen.add(k); return true; })
      .slice(0, 6);
  }

  function attachSuggest(input, onPick) {
    const list = $(`#${input.id}-suggest`);
    let timer, active = -1, items = [];
    const close = () => { list.hidden = true; active = -1; };
    const render = () => {
      list.innerHTML = items.map((r, i) => `<li role="option" data-i="${i}" class="${i === active ? "is-active" : ""}">${esc(r.name)}<small>${esc(r.area)}</small></li>`).join("");
      list.hidden = !items.length;
    };
    input.addEventListener("input", () => {
      input.dataset.lat = ""; input.dataset.lon = "";
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 3) { close(); return; }
      timer = setTimeout(async () => {
        try { items = await searchPlaces(q); render(); } catch { items = []; close(); }
      }, 350);
    });
    input.addEventListener("keydown", (e) => {
      if (list.hidden) return;
      if (e.key === "ArrowDown") { active = Math.min(items.length - 1, active + 1); render(); e.preventDefault(); }
      else if (e.key === "ArrowUp") { active = Math.max(0, active - 1); render(); e.preventDefault(); }
      else if (e.key === "Enter" && active >= 0) { pick(items[active]); e.preventDefault(); }
      else if (e.key === "Escape") close();
    });
    list.addEventListener("mousedown", (e) => {
      const li = e.target.closest("li"); if (!li) return;
      e.preventDefault(); pick(items[+li.dataset.i]);
    });
    input.addEventListener("blur", () => setTimeout(close, 150));
    function pick(r) {
      input.value = r.area ? `${r.name}, ${r.area.split(", ").pop()}` : r.name;
      input.dataset.lat = r.lat; input.dataset.lon = r.lon; close(); onPick && onPick(r);
      if (window.innerWidth < 900) input.blur();   // picked: put the keyboard away
    }
  }
  async function resolvePlace(input) {
    if (input.dataset.live === "1" && input.value === "My location") {
      const p = me && lastFixAt && Date.now() - lastFixAt < 10 * 60000 ? me : { lat: +input.dataset.lat, lon: +input.dataset.lon };
      if (!isFinite(p.lat)) throw new Error("Couldn't find where you are. Type your town instead.");
      let name = input.dataset.town;
      if (!name || hav([p.lat, p.lon], [+input.dataset.tlat || 0, +input.dataset.tlon || 0]) > 3000) name = await soon(whereIs(p), 6000, "") || name || "My location";
      return { name: name.split(",")[0], lat: p.lat, lon: p.lon };
    }
    if (input.dataset.lat) return { name: input.value.split(",")[0], lat: +input.dataset.lat, lon: +input.dataset.lon };
    const q = input.value.trim();
    if (!q) throw new Error(`Enter a ${input.id === "from" ? "starting point" : "destination"}.`);
    const r = await searchPlaces(q);
    if (!r.length) throw new Error(`Couldn't find "${q}" in Australia.`);
    input.dataset.lat = r[0].lat; input.dataset.lon = r[0].lon;
    return { name: r[0].name, lat: r[0].lat, lon: r[0].lon };
  }

  // ---------------------------------------------------------------- photos (Wikimedia Commons, near the camp)
  const photoCache = new Map();
  // Photos taken nearby can be anything (selfies, kids pulling faces, a car part). Keep only ones about the place:
  // scenery, or named after the camp. Never people.
  const PEOPLE_RX = /selfie|portrait|people|person|child|children|\bkids?\b|\bboy\b|\bgirl\b|\bman\b|\bwoman\b|\bmen\b|\bwomen\b|family|wedding|\bfaces?\b|crowd|baby|toddler|player|team|\bband\b|concert|headshot|mugshot|funny|group photo|me and|\bmy (son|daughter|wife|husband|mum|dad)/i;
  const SCENE_RX = /beach|river|creek|lake|\bdam\b|falls|waterfall|gorge|camp|park|\bbay\b|coast|island|mount|range|forest|view|landscape|sunset|sunrise|lookout|ocean|\bsea\b|\bpoint\b|headland|estuary|wetland|lagoon|bush|outback|jetty|inlet|harbour|reserve|scenery|panorama|cliff|rock|valley|spring|billabong|dune|sand|reef|swamp|track|trail|walk/i;
  function commonsOK(p, c) {
    const m = p.imageinfo?.[0]?.extmetadata || {};
    const txt = `${p.title || ""} ${m.ObjectName?.value || ""} ${m.ImageDescription?.value || ""} ${m.Categories?.value || ""}`.replace(/<[^>]+>/g, " ");
    if (PEOPLE_RX.test(txt)) return false;
    const words = (c.name || "").toLowerCase().split(/[^a-z']+/).filter((w) => w.length >= 4 && !/^(camp|camping|area|ground|park|rest|reserve|caravan|national|free|site|beach|river|creek|road)$/.test(w));
    return SCENE_RX.test(txt) || words.some((w) => txt.toLowerCase().includes(w));
  }
  async function photosNear(c) {
    if (photoCache.has(c.id)) return photoCache.get(c.id);
    const url = `${CFG.commons}?action=query&generator=geosearch&ggscoord=${c.lat}|${c.lon}&ggsradius=1500&ggslimit=20&ggsnamespace=6&prop=imageinfo&iiprop=url|extmetadata&iiurlwidth=520&format=json&origin=*`;
    let out = [];
    try {
      const j = await fetchJSON(url, {}, 12000);
      out = Object.values(j.query?.pages || {})
        .filter((p) => commonsOK(p, c))
        .map((p) => p.imageinfo?.[0]).filter(Boolean)
        .filter((i) => /\.(jpe?g|png|webp)$/i.test(i.url))
        .map((i) => ({ thumb: i.thumburl, page: i.descriptionurl, by: (i.extmetadata?.Artist?.value || "").replace(/<[^>]+>/g, "").trim().slice(0, 60), lic: (i.extmetadata?.LicenseShortName?.value || "").replace(/<[^>]+>/g, "").trim() }))
        .slice(0, 8);
    } catch { /* photos are optional */ }
    photoCache.set(c.id, out);
    return out;
  }


  // ---------------------------------------------------------------- trip logic
  function friendly(err) {
    const m = String(err?.message || err);
    if (navigator.onLine === false || /offline|internet connection appears/i.test(m)) return "No signal right now. Camps already on your phone are still shown, and routes will fill in when you're back in range.";
    if (/No route/i.test(m)) return "Couldn't find a driving route between those places.";
    if (/^(Enter a|Couldn't find ")/.test(m)) return m; // our own plain-English messages
    return "Camps for this area couldn't be loaded just now. Try again shortly, or download areas while you have signal.";
  }

  // ---------------------------------------------------------------- extra sources: official data, local rules, traveller-added camps
  async function getJSON(url) {
    if (nativeFetch) return JSON.parse(await nativeFetch(url));
    return fetchJSON(url, {}, 25000);
  }

  const SOURCES = {
    rest: { label: "Official rest area", by: "National Formal Rest Areas, Australian Government", url: "https://catalogue.data.infrastructure.gov.au/dataset/national-formal-rest-areas" },
    vicforest: { label: "Official state forest camp", by: "Recreation Sites, Victorian Government (CC BY 3.0)", url: "https://discover.data.vic.gov.au/dataset/recreation-sites" },
    osm: { label: "Community map", by: "OpenStreetMap contributors", url: "https://www.openstreetmap.org/copyright" },
    user: { label: "Added by you", by: "You", url: "" },
    community: { label: "Traveller added", by: "a Camp Finder traveller", url: "" },
    google: { label: "Google Maps", by: "Google Maps", url: "" },
  };

  const YN = (v) => (v === "Y" ? true : v === "N" ? false : null);
  // Australia-wide rest areas (state road authorities, combined by the federal government)
  async function restAreasIn([s, w, n, e]) {
    const base = "https://spatial.infrastructure.gov.au/server/rest/services/Hosted/RADAR_Curated_Prod_restareas/FeatureServer/1/query";
    const url = `${base}?where=1%3D1&geometry=${w},${s},${e},${n}&geometryType=esriGeometryEnvelope&inSR=4326&outSR=4326&spatialRel=esriSpatialRelIntersects&outFields=*&f=geojson&resultRecordCount=2000`;
    const j = await getJSON(url);
    return (j.features || []).map((f) => {
      const p = f.properties || {}, [lon, lat] = f.geometry.coordinates;
      const truckOnly = /heavy vehicle only|trucks? only|no cars/i.test(p.comments || "");
      return {
        id: `rest/${p.radar_id || p.id}`, lat, lon, tags: {}, source: "rest",
        name: p.name || (p.reported_location ? `Rest area, ${p.reported_location}` : `Rest area near ${p.locality || "highway"}`),
        named: !!p.name, kind: "Roadside rest area", cost: "free", donation: false, charge: "",
        a: { toilets: YN(p.toilet), water: YN(p.water), showers: null, dogs: null, power: YN(p.power), fires: null, dumpOnSite: YN(p.waste_water) },
        tents: null, caravans: truckOnly ? false : null, motorhome: truckOnly ? false : null, backcountry: false,
        maxstay: "", access: truckOnly ? "no" : "", website: "", phone: "", operator: p.state ? `${p.state} road authority` : "", hours: "",
        desc: [p.comments, p.road_name].filter(Boolean).join(". "), image: "", commons: "",
        rule: "Overnight stays at rest areas depend on the signs at each site. Many allow up to 20 or 24 hours.",
        heavy: p.heavy_vehicle_area === "Y",
      };
    }).filter((c) => c.access !== "no");
  }

  // Victorian state forest recreation sites with camping
  async function vicForestIn([s, w, n, e]) {
    if (e < 140.9 || s > -33.9 || w > 150.1 || n < -39.3) return []; // outside Victoria
    const url = `https://opendata.maps.vic.gov.au/geoserver/wfs?service=WFS&version=2.0.0&request=GetFeature&typeNames=open-data-platform:recweb_site&outputFormat=application/json&srsName=EPSG:4326&count=1000&CQL_FILTER=${encodeURIComponent(`camping='Y' AND BBOX(geom,${s},${w},${n},${e},'EPSG:4326')`)}`;
    let j;
    try { j = await getJSON(url); }
    catch { j = await getJSON(url.replace(/BBOX\(geom/, "BBOX(the_geom")); }
    const now = Date.now();
    return (j.features || []).map((f) => {
      const p = f.properties || {};
      const lon = p.x_coord ?? f.geometry.coordinates[0], lat = p.y_coord ?? f.geometry.coordinates[1];
      const closed = p.clos_stat && (!p.clos_start || Date.parse(p.clos_start) <= now) && (!p.clos_open || Date.parse(p.clos_open) > now);
      return {
        id: `vic/${p.serial_no}`, lat, lon, tags: {}, source: "vicforest",
        name: p.name || p.label, named: true, kind: "State forest campground",
        cost: p.fee === "N" ? "free" : p.fee === "Y" ? "paid" : "unknown", donation: false, charge: "",
        a: { toilets: p.pct_aframe || p.pct_pedest || p.pct_other ? true : null, water: null, showers: null, dogs: p.walkingdog === "Y" ? true : null, power: null, fires: p.bbq_pit || p.bbq_wood ? true : null, dumpOnSite: null },
        tents: true, caravans: /CARAVAN/i.test(p.campervan_type || "") ? true : p.campervanning === "Y" ? null : null, motorhome: null, backcountry: false,
        maxstay: "", access: "", website: "https://www.ffm.vic.gov.au/recreation-and-tourism", phone: "", operator: "Victorian Government (state forest)", hours: "",
        desc: [p.comments, p.camping_c, p.access_dsc ? `Getting there: ${p.access_dsc}` : ""].filter(Boolean).join("\n\n"),
        image: "", commons: "",
        closed: closed ? (p.clos_desc || "Closed") + (p.clos_open ? ` Expected to reopen ${new Date(p.clos_open).toLocaleDateString("en-AU")}.` : "") : "",
      };
    });
  }

  // National park camps from OpenStreetMap: flag permits, fees and booking site by state
  const PARK_OP = /parks? and wildlife|qpws|national parks|npws|parks victoria|parks australia|dbca|parks tasmania|department of environment|parks sa|natural resources/i;
  function stateOf(lat, lon) { // accurate borders (Murray River, QLD rivers, SA corner) live in badges.js
    const st = window.CFGeo ? CFGeo.stateAt(lat, lon) : "QLD";
    return st === "ACT" ? "NSW" : st;
  }
  const BOOKING = {
    QLD: ["Queensland Parks", "https://qld.gov.au/camping"],
    NSW: ["NSW National Parks", "https://www.nationalparks.nsw.gov.au/camping-and-accommodation"],
    VIC: ["Parks Victoria", "https://www.parks.vic.gov.au/where-to-stay"],
    SA: ["National Parks SA", "https://www.parks.sa.gov.au/booking"],
    WA: ["Parks and Wildlife WA", "https://parks.dbca.wa.gov.au/campgrounds"],
    TAS: ["Parks Tasmania", "https://parks.tas.gov.au/explore-our-parks/know-before-you-go/camping"],
    NT: ["NT Parks", "https://nt.gov.au/parks/book"],
  };
  function markPark(c) {
    const t = c.tags || {};
    const isPark = PARK_OP.test(t.operator || "") || /national park|conservation park|state forest|regional park/i.test(`${t.name || ""} ${t["is_in"] || ""}`);
    if (!isPark) return c;
    const st = stateOf(c.lat, c.lon), [who, url] = BOOKING[st] || [];
    c.park = { state: st, who, url };
    if (st === "QLD" && c.cost === "unknown") { c.cost = "paid"; c.charge = "Camping permit"; }
    return c;
  }

  // Local camping rules (official council or tourism sources only)
  const RULES = [
    { place: "Agnes Water and Seventeen Seventy", lat: -24.2, lon: 151.89, km: 7,
      text: "Camping outside a campground or caravan park is illegal here and fined by police, rangers and the council.",
      src: "https://www.visitagnes1770.com.au/caravanning-camping/" },
  ];
  const rulesNear = (lat, lon) => RULES.filter((r) => hav([lat, lon], [r.lat, r.lon]) <= r.km * 1000);

  // Traveller-added camps (kept on this phone; CFG.shareUrl sends them to the shared database once accounts are switched on)
  const userCamps = () => store.get("cf-user-camps", []);
  function userCampsIn([s, w, n, e]) { return userCamps().filter((c) => c.lat >= s && c.lat <= n && c.lon >= w && c.lon <= e); }

  // Merge everything; an official or user camp within 150 m of a map camp adds to it instead of doubling up
  function mergeSources(osmCamps, extras, ramps = [], dumps = []) {
    osmCamps.forEach((c) => { c.source = c.source || "osm"; markPark(c); });
    const out = [...osmCamps];
    for (const x of extras) {
      const twin = out.find((c) => c.source === "osm" && hav([c.lat, c.lon], [x.lat, x.lon]) < 150);
      if (twin && x.source !== "user" && x.source !== "community") {
        twin.also = x.source; twin.closed = x.closed || twin.closed;
        for (const k of Object.keys(x.a)) if (twin.a[k] == null && x.a[k] != null) twin.a[k] = x.a[k];
        if (!twin.desc && x.desc) twin.desc = x.desc;
        if (twin.cost === "unknown" && x.cost !== "unknown") twin.cost = x.cost;
      } else out.push(x);
    }
    return enrich(out, ramps, dumps);
  }
  async function extrasIn(bbox) {
    const cloud = window.CFCloud?.enabled ? window.CFCloud.campsIn(bbox) : Promise.resolve([]);
    const jobs = [restAreasIn(bbox), vicForestIn(bbox), cloud].map((p) => p.catch(() => []));
    const [rest, vic, shared] = await Promise.all(jobs);
    const sharedIds = new Set(shared.map((c) => c.cloudId));
    const mineLocal = userCampsIn(bbox).filter((c) => !c.cloudId || !sharedIds.has(c.cloudId));
    return [...vic, ...rest, ...shared, ...mineLocal];
  }
  const bboxOf = (pts, padDeg = 0) => {
    const la = pts.map((p) => p[0]), lo = pts.map((p) => p[1]);
    return [minOf(la) - padDeg, minOf(lo) - padDeg, maxOf(la) + padDeg, maxOf(lo) + padDeg];
  };

  // ---------------------------------------------------------------- built-in camp database (no live map server needed)
  // File format: { built, camps: [[id, lat, lon, tags]], ramps: [[lat, lon]], dumps: [[lat, lon]] }
  const campDB = (() => {
    const CELL = 0.5, cellOf = (la, lo) => `${Math.floor(la / CELL)},${Math.floor(lo / CELL)}`;
    let raw = null, grid = null, ready = null, twinCount = 0;
    const aliasOf = new Map();   // a camp kept on the map -> the ids of its hidden duplicates (their reviews and photos still show)
    const norm = new Map();
    const kv = (() => {
      const open = () => new Promise((res, rej) => {
        const r = indexedDB.open("cf-campdb", 1);
        r.onupgradeneeded = () => r.result.createObjectStore("kv");
        r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
      });
      const run = async (mode, fn) => { const db = await open(); return new Promise((res, rej) => { const t = db.transaction("kv", mode); const q = fn(t.objectStore("kv")); t.oncomplete = () => res(q.result); t.onerror = () => rej(t.error); }); };
      return { get: (k) => run("readonly", (s) => s.get(k)), set: (k, v) => run("readwrite", (s) => s.put(v, k)) };
    })();
    const valid = (d) => d && Array.isArray(d.camps) && d.camps.length > 500;
    // Queensland Parks island and beach campgrounds (islands.js): official names, access and facilities, linked to each camp's page
    function qpwsCamp([park, slug, name, lat, lon, f]) {
      const hasF = (ch) => f.includes(ch);
      const drive = /[H4KCVM2]/.test(f), boatOnly = !drive && /[BAL]/.test(f);
      const t = { name, tourism: "camp_site", operator: "Queensland Parks and Wildlife Service", fee: "yes", reservation: "required", tents: "yes",
        website: `https://parks.qld.gov.au/parks/${park}/camping/${slug}`, qpws: "yes" };
      if (hasF("T") || hasF("t")) t.toilets = "yes";
      if (hasF("S") || hasF("s")) t.shower = "yes";
      if (hasF("F")) t.openfire = "yes";
      if (hasF("W")) t.wheelchair = "yes";
      if (hasF("V")) t.caravans = "yes"; else if (drive) t.caravans = "no";
      if (hasF("M")) t.motorhome = "yes"; else if (drive) t.motorhome = "no";
      if (/[H4]/.test(f) && !hasF("V") && !hasF("M")) t["4wd_only"] = "yes";
      if (boatOnly) t.backcountry = "yes";
      const bits = [];
      bits.push(boatOnly ? (hasF("B") ? "Boat or walk-in access only, no vehicles." : "Walk-in only, no vehicles.") : hasF("H") ? "High-clearance 4WD access." : hasF("4") ? "4WD access." : hasF("2") ? "2WD access." : "");
      if (hasF("R") || hasF("O")) t.drinking_water = "yes";
      if (hasF("D")) t.dog = "yes";
      if (hasF("C")) bits.push("Camper trailers OK."); if (hasF("V")) bits.push("Caravans OK.");
      if (hasF("K")) bits.push("Camp beside your car.");
      if (/fenced/i.test(name)) bits.push("Fenced against dingoes, good with young kids.");
      if (hasF("S")) bits.push("Hot showers (coin)."); else if (hasF("s")) bits.push("Cold showers.");
      if (hasF("G")) bits.push("Generators allowed (conditions apply).");
      bits.push("Book a QPWS camping permit before you go.");
      t.description = bits.filter(Boolean).join(" ");
      return [`qpws/${slug}`, lat, lon, t];
    }
    function addQpws(d) {
      const seenQ = new Set(), list = [...(window.CF_QPWS_ALL || []), ...(window.CF_QPWS_CAMPS || [])].filter((r) => { const k = `${r[0]}/${r[1]}`; if (seenQ.has(k)) return false; seenQ.add(k); return true; });
      if (!list.length || d._qpws) return;
      d._qpws = true;
      const words = (n) => String(n || "").toLowerCase().replace(/camp(ing)? ?(area|ground|site|zone)?s?|\(.*?\)|great walk|fenced/g, " ").split(/[^a-z']+/).filter((w) => w.length > 2);
      for (const row of list) {
        const q = qpwsCamp(row), qw = words(q[3].name);
        // an OpenStreetMap twin within 400 m with a shared name word: give it the official details instead of doubling up
        const twin = d.camps.find((c) => Math.abs(c[1] - q[1]) < 0.005 && Math.abs(c[2] - q[2]) < 0.005 && hav([c[1], c[2]], [q[1], q[2]]) < 400 && words(c[3].name).some((w) => qw.includes(w)));
        if (twin) { twin[3] = { ...q[3], ...Object.fromEntries(Object.entries(twin[3]).filter(([k]) => !(k in q[3]) || k === "name")), name: q[3].name, website: q[3].website, description: q[3].description }; }
        else d.camps.push(q);
      }
    }
    function use(d) {
      addQpws(d);
      raw = d; norm.clear(); grid = new Map();
      const put = (kind, la, lo, item) => {
        const k = cellOf(la, lo); let g = grid.get(k);
        if (!g) grid.set(k, (g = { camps: [], ramps: [], dumps: [], fuel: [], water: [], low: [], towns: [] }));
        g[kind].push(item);
      };
      // OpenStreetMap sometimes has the same camp twice (a pin and an outline, or two pins): show it once,
      // keeping the record with more details. Only exact same names less than 300 m apart count as one camp.
      const twins = new Set(), byName = new Map(); aliasOf.clear();
      for (const c of d.camps) {
        const n = String(c[3]?.name || "").toLowerCase().replace(/\s+/g, " ").trim(); if (!n) continue;
        (byName.get(n) || byName.set(n, []).get(n)).push(c);
      }
      const richness = (c) => Object.keys(c[3] || {}).length + (String(c[0]).startsWith("node/") ? 0.5 : 0);
      for (const list of byName.values()) {
        if (list.length < 2) continue;
        list.sort((a, b) => a[1] - b[1]);
        for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length && list[j][1] - list[i][1] < 0.003; j++) {
          const a = list[i], b = list[j];
          if (twins.has(a[0]) || twins.has(b[0]) || hav([a[1], a[2]], [b[1], b[2]]) >= 300) continue;
          const keep = richness(a) >= richness(b) ? a : b, drop = keep === a ? b : a;
          twins.add(drop[0]); (aliasOf.get(keep[0]) || aliasOf.set(keep[0], []).get(keep[0])).push(drop[0]);
        }
      }
      twinCount = twins.size;
      d.camps.forEach((c) => { if (!twins.has(c[0])) put("camps", c[1], c[2], c); });
      (d.ramps || []).forEach((p, i) => put("ramps", p[0], p[1], { id: `ramp/${i}`, lat: p[0], lon: p[1] }));
      (d.dumps || []).forEach((p, i) => put("dumps", p[0], p[1], { id: `dump/${i}`, lat: p[0], lon: p[1] }));
      (d.fuel || []).forEach((p, i) => put("fuel", p[0], p[1], { id: `fuel/${i}`, lat: p[0], lon: p[1], name: p[2] || "Fuel station", addr: "", fuel: null, f: p[3] || "" }));
      (d.water || []).forEach((p, i) => put("water", p[0], p[1], { id: `water/${i}`, lat: p[0], lon: p[1], tank: !!p[2] }));
      (d.low || []).forEach((p, i) => put("low", p[0], p[1], { id: `low/${i}`, lat: p[0], lon: p[1], h: p[2] }));
      (d.towns || []).forEach((p) => put("towns", p[0], p[1], { lat: p[0], lon: p[1], name: p[2], rank: p[3] || 1 }));
    }
    // nearest town (villages count a bit less than real towns), within about 60 km
    function townNear(lat, lon) {
      if (!grid) return null;
      let best = null, bestS = Infinity;
      for (const g of cells([lat - 0.6, lon - 0.6, lat + 0.6, lon + 0.6])) for (const t of g.towns) {
        const d = hav([lat, lon], [t.lat, t.lon]); if (d > 60000) continue;
        const sc = d * (t.rank >= 2 ? 0.7 : 1);
        if (sc < bestS) { bestS = sc; best = { ...t, d }; }
      }
      return best;
    }
    async function load() {
      let cached = null;
      try { cached = await kv.get("data"); } catch { /* private mode etc. */ }
      let bundled = null;
      try { bundled = await fetchJSON(CFG.campData, {}, 15000); } catch { /* not bundled */ }
      // newest wins; on a tie, the copy with more towns, fuel and water (an older saved copy can lack them)
      const size = (d) => (d.towns?.length || 0) + (d.fuel?.length || 0) + (d.water?.length || 0);
      const best = [cached, bundled].filter(valid).sort((a, b) => String(b.built).localeCompare(String(a.built)) || size(b) - size(a))[0];
      if (best) use(best);
      refresh(); // quietly, in the background
      return !!best;
    }
    async function refresh() {
      try {
        if (isOffline()) return;
        const last = +(await kv.get("checked").catch(() => 0)) || 0;
        if (raw && Date.now() - last < 7 * 864e5) return;
        const d = nativeFetch ? JSON.parse(await nativeFetch(CFG.campDataLive, { timeout: 60000 })) : await fetchJSON(CFG.campDataLive, {}, 60000);
        await kv.set("checked", Date.now()).catch(() => {});
        if (!valid(d) || (raw && String(d.built) < String(raw.built)) || (raw && String(d.built) === String(raw.built) && (d.towns?.length || 0) <= (raw.towns?.length || 0))) return;
        await kv.set("data", d).catch(() => {});
        use(d);
      } catch { /* try again next launch */ }
    }
    function cells([s, w, n, e]) {
      const out = [];
      for (let a = Math.floor(s / CELL); a <= Math.floor(n / CELL); a++)
        for (let o = Math.floor(w / CELL); o <= Math.floor(e / CELL); o++) { const g = grid.get(`${a},${o}`); if (g) out.push(g); }
      return out;
    }
    const inBox = ([s, w, n, e]) => (p) => p.lat >= s && p.lat <= n && p.lon >= w && p.lon <= e;
    function campOf(c) {
      let x = norm.get(c[0]);
      if (!x) { x = normalise({ id: c[0], lat: c[1], lon: c[2], tags: c[3] || {} }); if (!x.named) x.name = placeName(x, townNear(x.lat, x.lon)); norm.set(c[0], x); }
      return { ...x, a: { ...x.a } }; // copies, so merging extras never changes the database
    }
    // Same shape as parseElements(): { camps, ramps, dumps }
    function inArea(bbox, padDeg = 0.1) {
      const big = [bbox[0] - padDeg, bbox[1] - padDeg, bbox[2] + padDeg, bbox[3] + padDeg];
      const okBig = inBox(big);
      const camps = [], ramps = [], dumps = [];
      for (const g of cells(bbox)) for (const c of g.camps) if (c[1] >= bbox[0] && c[1] <= bbox[2] && c[2] >= bbox[1] && c[2] <= bbox[3]) camps.push(campOf(c));
      for (const g of cells(big)) { ramps.push(...g.ramps.filter(okBig)); dumps.push(...g.dumps.filter(okBig)); }
      return { camps, ramps, dumps };
    }
    return {
      ready: () => (ready ||= load()),
      has: () => !!raw,
      inArea,
      info: () => (raw ? { count: raw.camps.length - twinCount, built: raw.built } : null),
      waterIn: (bb) => { if (!grid) return []; const out = []; for (const g of cells(bb)) for (const w of g.water) if (w.lat >= bb[0] && w.lat <= bb[2] && w.lon >= bb[1] && w.lon <= bb[3]) out.push({ ...w }); return out; },
      lowIn: (bb) => { if (!grid) return []; const out = []; for (const g of cells(bb)) for (const w of g.low) if (w.lat >= bb[0] && w.lat <= bb[2] && w.lon >= bb[1] && w.lon <= bb[3]) out.push({ ...w }); return out; },
      townNear,
      aliasesOf: (id) => aliasOf.get(id) || [],
      // towns whose name starts with what was typed (bigger towns first), for searching with no signal
      townsLike: (q, n = 6) => {
        if (!raw?.towns) return [];
        const k = String(q).toLowerCase().trim(); if (k.length < 2) return [];
        return raw.towns.filter((t) => String(t[2]).toLowerCase().startsWith(k)).sort((a, b) => (b[3] || 1) - (a[3] || 1)).slice(0, n)
          .map((t) => ({ name: t[2], area: window.CFGeo ? String(CFGeo.STATE_NAME?.[CFGeo.stateAt(t[0], t[1])] || "").replace(/^the /, "") : "", lat: t[0], lon: t[1] }));
      },
      townsIn: (bb) => { if (!grid) return []; const out = []; for (const g of cells(bb)) for (const t of g.towns) if (t.lat >= bb[0] && t.lat <= bb[2] && t.lon >= bb[1] && t.lon <= bb[3]) out.push(t); return out; },
      fuelInBox: (bb) => { if (!grid) return []; const out = []; for (const g of cells(bb)) for (const f of g.fuel) if (f.lat >= bb[0] && f.lat <= bb[2] && f.lon >= bb[1] && f.lon <= bb[3]) out.push(f); return out; },
      fuelIn: (pt, radius) => { if (!grid) return []; const d = radius / 100000; const out = []; for (const g of cells([pt.lat - d, pt.lon - d, pt.lat + d, pt.lon + d])) for (const f of g.fuel) if (hav([pt.lat, pt.lon], [f.lat, f.lon]) <= radius) out.push({ ...f }); return out; },
      _use: use,
    };
  })();
  campDB.ready();

  // Extra sources are a bonus: never wait long for them, never fail because of them
  const soon = (p, ms, fallback) => Promise.race([p.catch(() => fallback), new Promise((r) => setTimeout(() => r(fallback), ms))]);

  // ---------------------------------------------------------------- offline packs (IndexedDB)
  const idb = (() => {
    let dbp;
    const open = () => (dbp ||= new Promise((res, rej) => {
      const r = indexedDB.open("camp-finder", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("packs", { keyPath: "id" });
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    }));
    const tx = async (mode, fn) => { const db = await open(); return new Promise((res, rej) => { const t = db.transaction("packs", mode); const s = t.objectStore("packs"); const r = fn(s); t.oncomplete = () => res(r?.result); t.onerror = () => rej(t.error); }); };
    return {
      put: (v) => tx("readwrite", (s) => s.put(v)),
      del: (id) => tx("readwrite", (s) => s.delete(id)),
      all: () => tx("readonly", (s) => s.getAll()),
    };
  })();
  async function offlineCampsIn([s, w, n, e]) {
    try {
      const packs = await idb.all();
      const m = new Map();
      for (const p of packs) for (const c of p.camps) if (c.lat >= s && c.lat <= n && c.lon >= w && c.lon <= e) m.set(c.id, c);
      return [...m.values()];
    } catch { return []; }
  }
  const isOffline = () => navigator.onLine === false;

  async function campsAlong(route, detourM, progress) {
    const line = buildLine(route);
    const pts = sample(line, Math.max(8000, Math.min(20000, detourM)));
    const chunk = 45, parts = [];
    for (let i = 0; i < pts.length; i += chunk - 1) parts.push(pts.slice(i, i + chunk));
    const all = { camps: new Map(), ramps: new Map(), dumps: new Map() };
    const padDeg = detourM / 100000 + 0.02;
    let extras = [], done = 0, usedOffline = false;
    await campDB.ready();
    if (campDB.has()) {
      // Built-in database: instant, works with no signal. Official and traveller camps join in if they answer quickly.
      const near = (c) => pts.some((p) => Math.abs(p[0] - c.lat) < padDeg + 0.2 && Math.abs(p[1] - c.lon) < padDeg + 0.25);
      const extraJobs = parts.map((part) => soon(extrasIn(bboxOf(part, padDeg)), 9000, []));
      for (const part of parts) {
        const res = campDB.inArea(bboxOf(part, padDeg), CFG.dumpKm / 100);
        res.camps.forEach((c) => { if (near(c)) all.camps.set(c.id, c); });
        res.ramps.forEach((c) => all.ramps.set(c.id, c));
        res.dumps.forEach((c) => all.dumps.set(c.id, c));
      }
      if (parts.length > 2) progress("Adding official camps and rest areas…");
      const exAll = (await Promise.all(extraJobs)).flat();
      const bb = bboxOf(line.pts, padDeg);
      exAll.push(...await offlineCampsIn(bb).then((l) => l.filter((c) => c.source !== "osm")));
      const uniq = [...new Map(exAll.map((x) => [x.id, x])).values()];
      const camps = mergeSources([...all.camps.values()], uniq, [...all.ramps.values()], [...all.dumps.values()]);
      for (const c of camps) Object.assign(c, project(line, c));
      return { line, camps: camps.filter((c) => c.off <= detourM * 1.15), offline: false };
    }
    try {
      for (const part of parts) {
        const poly = part.map(([la, lo]) => `${la.toFixed(4)},${lo.toFixed(4)}`).join(",");
        const extra = detourM + CFG.dumpKm * 1000;
        const q = `[out:json][timeout:80];(${CAMP_SEL}(around:${detourM},${poly});nwr["leisure"="slipway"](around:${extra},${poly});nwr["amenity"="sanitary_dump_station"](around:${extra},${poly}););out center tags;`;
        const [res, ex] = await Promise.all([overpass(q).then(parseElements), extrasIn(bboxOf(part, padDeg))]);
        res.camps.forEach((c) => all.camps.set(c.id, c));
        res.ramps.forEach((c) => all.ramps.set(c.id, c));
        res.dumps.forEach((c) => all.dumps.set(c.id, c));
        extras.push(...ex);
        done++;
        if (parts.length > 1) progress(`Searching for camps along the route… ${Math.round((done / parts.length) * 100)}%`);
      }
    } catch (err) {
      const bb = bboxOf(line.pts, padDeg);
      const saved = [...await offlineCampsIn(bb), ...userCampsIn(bb)];
      if (!saved.length) throw err;
      usedOffline = true; all.camps.clear(); extras = saved;
    }
    const uniq = [...new Map(extras.map((x) => [x.id, x])).values()];
    const camps = usedOffline ? uniq : mergeSources([...all.camps.values()], uniq, [...all.ramps.values()], [...all.dumps.values()]);
    for (const c of camps) Object.assign(c, project(line, c));
    return { line, camps: camps.filter((c) => c.off <= detourM * 1.15), offline: usedOffline };
  }

  const isRestArea = (c) => c.source === "rest" || c.kind === "Roadside rest area" || /\b(rest (area|stop)|truck (bay|stop|parking)|parking bay|roadside stop|driver reviver|roadhouse|servo|service station|truckstop|puma|caltex|ampol|bp|shell|united|liberty)\b/i.test(c.name || "");
  const hasInfo = (c) => !!((c.rating && c.ratingN >= 3) || c.photo || c.desc || (typeof ratingCache !== "undefined" && ratingCache.get(c.id)?.n) || (typeof gPlace !== "undefined" && gPlace.get(c.id)?.count));
  // a camp worth recommending for a night: a real, named camp or a national park camp, not a highway stop
  const genericName = (c) => /^(beach|meadow|boat ramp|bush camp|camp(ing)?( area| ground| site| spot)?( \d+| [a-z])?|reserve|park|picnic area)$/i.test((c.name || "").trim());
  const goodCamp = (c) => !!c && (c.cpark || (!isRestArea(c) && !islandCamp(c) && (isParkCamp(c) || (c.named && !genericName(c)))));
  // an island camp you'd need a barge or boat to reach (Curtis Island, the Keppels, Hinchinbrook...)
  const islandCamp = (c) => /\/parks\/[^/]*island|islands?\b/i.test(`${c.website || c.tags?.website || ""} ${c.name}`) || !!c.backcountry;
  function nightQuality(c, cost, opts = {}) {
    let q = beauty(c);
    if (!opts.fourwd && isFourWD(c)) q -= 150;  // 4WD-only camps only when you've turned on 4WD (or there's nothing else)
    if (islandCamp(c)) q -= 80;                  // not reachable by road
    if (isRestArea(c)) q -= 70;
    if (!hasInfo(c)) q -= c.named && !genericName(c) ? 6 : 18;    // no photos, reviews or description: less likely to be a good spot
    if (c.cpark && cost === "cheap") q -= 10;  // a camp first, a caravan park when there's no good camp
    return q;
  }
  function makePlan({ from, to, route, nights, opts, data }) {
    const { line, camps } = data;
    // a caravan or motorhome can't camp on a 4WD-only island (K'gari, Moreton) or one with no vehicles at all
    const islandOK = (c) => { const i = islandAt(c.lat, c.lon); return !i || (!i.noCars && !(i.fourWD && (opts.rig === "caravan" || opts.rig === "motorhome"))) || islandAt(to.lat, to.lon)?.id === i.id; };
    const usable = camps.filter((c) => rigOK(c, opts.rig) && !c.closed && islandOK(c) && (!settings.dog || (c.a.dogs !== false && !c.park)));
    const picks = [];
    const used = new Set();
    const seg = line.total / (nights + 1);
    let prevAlong = 0;
    for (let k = 1; k <= nights; k++) {
      // re-balance each night from where the last camp actually is
      let target = prevAlong + (line.total - prevAlong) / (nights - k + 2);
      let legRule = null, isTurn = false;
      if (line.turn && opts.retBack != null) {   // return trip: nights going, a camp at the destination, nights coming home
        const outN = opts.retOut, there = opts.retThere > 0 ? 1 : 0;
        if (k <= outN) { target = prevAlong + (line.turn - prevAlong) / (outN - k + 1 + (there ? 1 : 0.5)); legRule = (c) => c._leg !== "back" && c.along <= line.turn + 2000; }
        else if (there && k === outN + 1) { target = line.turn; isTurn = true; legRule = (c) => c._leg !== "back"; }
        else { const j = k - outN - there; target = Math.max(line.turn + 1000, prevAlong + (line.total - prevAlong) / (opts.retBack - j + 2)); legRule = (c) => c._leg === "back"; }
      } else if (line.turn) {   // older saved trips: about half the nights going, the last of them at your destination
        const outN = Math.max(1, Math.ceil(nights / 2));
        target = k <= outN ? prevAlong + (line.turn - prevAlong) / (outN - k + 1) : Math.max(prevAlong, line.turn) + (line.total - Math.max(prevAlong, line.turn)) / (nights - k + 2);
      }
      const win = isTurn ? Math.max(25000, Math.min(60000, seg * 0.45)) : Math.max(25000, seg * 0.45);
      // the best spot to wake up at, not just the cheapest: beaches, rivers, national parks, quiet,
      // well reviewed. Highway rest areas only when there's nothing else.
      const rank = (list) => list
        .map((c) => ({ c, s: score(c, opts.wants, opts.cost) + (opts.cost === "parks" ? 0 : nightQuality(c, opts.cost, opts)) - Math.abs(c.along - target) / 1500 - c.off / 2500 }))
        .sort((a, b) => b.s - a.s).map((x) => x.c);
      const ukey = (c) => c.id + (c._leg || "");
      const inWin = usable.filter((c) => Math.abs(c.along - target) <= win && !used.has(ukey(c)) && (!legRule || legRule(c)));
      let strict = rank(inWin.filter((c) => costOK(c, opts.cost) && ruledOut(c, opts.wants).length === 0));
      let warn = "";
      let list = strict;
      if (!list.length) {
        list = rank(inWin.filter((c) => costOK(c, opts.cost)));
        if (list.length) warn = "No camp here matches every must-have. Best nearby option shown.";
      }
      if (!list.length && opts.cost === "parks") {
        list = rank(usable.filter((c) => c.cpark && !used.has(ukey(c)) && Math.abs(c.along - target) <= seg * 0.9 && (!legRule || legRule(c))));
        if (list.length) warn = "No caravan park close to the ideal stop. Nearest park shown, so this day will be longer or shorter.";
      }
      if (!list.length && opts.cost === "free") {
        list = rank(inWin);
        if (list.length) warn = "No free camp found near this stop. Cheapest nearby options shown.";
      }
      if (!list.length) {
        const wide = usable.filter((c) => !used.has(ukey(c)) && Math.abs(c.along - target) <= seg * 0.9 && (!legRule || legRule(c)));
        list = rank(wide);
        if (list.length) warn = "Nothing close to the ideal stop. Nearest camp shown, so this day will be longer or shorter.";
      }
      // nothing worth camping at near this stop (only rest areas or unknown roadside spots): a well-rated caravan park instead
      if ((opts.cost === "cheap" || opts.cost === "any") && list.length && !goodCamp(list[0])) {
        const parks = rank(usable.filter((c) => c.cpark && !used.has(ukey(c)) && Math.abs(c.along - target) <= Math.max(win, seg * 0.6) && (!legRule || legRule(c)) && ruledOut(c, opts.wants).length === 0));
        if (parks.length) { list = [parks[0], ...list.filter((c) => c !== parks[0])]; warn = "No good camps around here, so a well-rated caravan park is shown. Free spots and rest areas are under other options."; }
        else if (isRestArea(list[0])) warn = "No good camps or caravan parks around here, so this is a roadside rest area. Fine for a night's sleep.";
      }
      const camp = list[0] || null;
      if (camp && opts.cost === "cheap" && camp.cost === "paid") {
        const freeAlt = rank(inWin.filter((c) => c.cost !== "paid" && c.id !== camp.id)).slice(0, 2);
        list.splice(1, 0, ...freeAlt.filter((c) => !list.slice(1, 4).includes(c)));
      }
      if (camp && !warn) { const u = unrecorded(camp, opts.wants); if (u.length) warn = `Not recorded whether it has ${u.map((w) => SHORT_LABEL[w] || w).join(" or ").toLowerCase()}. Check before you rely on it.`; }
      if (camp) used.add(ukey(camp));
      prevAlong = camp ? camp.along : target;
      const altPool = list.slice(1);
      picks.push({ target, camp, alts: [...altPool.filter(goodCamp), ...altPool.filter((c) => !goodCamp(c))].slice(0, 6), ...(isTurn ? { turnPick: true } : {}), warn: camp ? warn : opts.fourwd ? "No camp is recorded near here. On remote tracks, check your permits and track notes for where you're allowed to camp." : "No camps found for this night. Try a bigger detour or fewer must-haves." });
    }
    // "Need a refresh" nights: a real bed instead of camping
    const want = new Set();
    if (opts.bougie && nights) want.add(nights - 1);
    const spread = Math.min(opts.refresh || 0, nights - want.size);
    for (let j = 1; j <= spread; j++) { let k = Math.round(j * nights / (spread + 1)) - 1; while (want.has(k) && k > 0) k--; want.add(Math.max(0, k)); }
    picks.forEach((pk, k) => { if (want.has(k)) pk.refresh = { style: opts.bougie && k === nights - 1 ? "bougie" : (opts.refreshStyle || "motel"), options: null }; });
    return { from, to, route, line, nights, opts, picks, camps: usable, at: Date.now() };
  }


  // ---------------------------------------------------------------- icons & small renderers
  const icon = (id, cls = "ic") => `<svg class="${cls}" aria-hidden="true"><use href="#i-${id}"/></svg>`;
  const RIGS = [
    { id: "tent", label: "Tent or swag" },
    { id: "rooftop", label: "Car or rooftop" },
    { id: "camper", label: "Camper trailer" },
    { id: "caravan", label: "Caravan" },
    { id: "motorhome", label: "Motor&shy;home" },
  ];
  const rigLabel = (id) => (RIGS.find((r) => r.id === id)?.label || "").replace("&shy;", "");
  const AMEN_ICON = { toilets: "toilets", water: "water", showers: "showers", dogs: "dogs", boatramp: "boatramp", dump: "dump", power: "power", fires: "fires" };
  const SHORT = { toilets: "Toilets", water: "Water", showers: "Showers", dogs: "Dogs", boatramp: "Boat ramp", dump: "Dump point", power: "Power", fires: "Fires" };

  function priceTag(c) {
    if (c.cost === "free") return `<span class="price free">${c.donation ? "DONATION" : "FREE"}</span>`;
    const f = typeof campFee === "function" ? campFee(c) : { v: 0, known: false, why: "" };
    if (f.known && f.v > 0) return `<span class="price paid" title="${esc(f.why)}">$${Math.round(f.v)}</span>`;
    if (f.v > 0) return `<span class="price paid est" title="${esc(f.why)}">~$${Math.round(f.v)}</span>`;
    return `<span class="price unknown" title="${esc(f.why || "Price not recorded")}">FREE?</span>`;
  }
  function amenIcons(c) {
    const out = [];
    for (const id of ["toilets", "water", "showers", "dogs", "power", "fires"]) if (c.a[id] === true) out.push(`<span title="${SHORT[id]}">${icon(AMEN_ICON[id])}<span class="sr">${SHORT[id]}</span></span>`);
    if (c.rampM <= CFG.boatRampKm * 1000) out.push(`<span title="Boat ramp">${icon("boatramp")}${km(c.rampM)}</span>`);
    if (c.dumpM <= CFG.dumpKm * 1000) out.push(`<span title="Dump point">${icon("dump")}${c.dumpM === 0 ? "On site" : km(c.dumpM)}</span>`);
    return out.length ? `<div class="icons">${out.join("")}</div>` : "";
  }
  function metaLine(c, ctx = {}) {
    if (ctx.fromCenter != null) return `${c.kind}, ${km(ctx.fromCenter)} from map centre`;
    if (c.off != null) return c.off < 1000 ? `${c.kind}, right on your route` : `${c.kind}, ${km(c.off)} off your route`;
    return c.kind;
  }
  function tagsFor(c) {
    const t = [];
    if (c.closed) t.push(`<span class="tag bad">Closed</span>`);
    if (c.park) t.push(`<span class="tag">National park, permit needed</span>`);
    if (c.source === "rest") t.push(`<span class="tag">Rest area</span>`);
    if (c.source === "vicforest" || c.also === "vicforest") t.push(`<span class="tag">Official listing</span>`);
    if (c.source === "user") t.push(`<span class="tag mine">Added by you</span>`);
    if (c.source === "community") t.push(`<span class="tag mine">Traveller added</span>`);
    return t.length ? `<div class="tags">${t.join("")}</div>` : "";
  }
  function campCard(c, ctx) {
    return `<button type="button" class="camp-card${c.closed ? " is-closed" : ""}" data-id="${esc(c.id)}">
      <div class="cc-top"><div><div class="cc-name">${esc(c.name)}</div><div class="cc-meta">${starChip(c.id)}${c.rating && c.ratingN >= 5 ? `<span class="cc-g">★ ${c.rating.toFixed(1)} <small>(${c.ratingN.toLocaleString("en-AU")})</small></span> · ` : ""}${c.chain ? `<span class="cc-chain">${esc(c.chain.name)}</span> · ` : ""}${esc(metaLine(c, ctx))}</div></div>${priceTag(c)}</div>
      ${tagsFor(c)}${amenIcons(c)}
    </button>`;
  }

  // ---------------------------------------------------------------- lock the screen
  // Pinching anywhere except the map does nothing (stops the whole app zooming); the map handles its own pinch.
  ["gesturestart", "gesturechange", "gestureend"].forEach((ev) => document.addEventListener(ev, (e) => e.preventDefault(), { passive: false }));
  document.addEventListener("click", (e) => { const b = e.target.closest(".ic-see [data-poi]"); if (b) { e.stopPropagation(); openPoi(b.dataset.poi); } }, true);
  document.addEventListener("touchmove", (e) => { if (e.touches.length > 1 && !e.target.closest?.("#map")) e.preventDefault(); }, { passive: false });
  let lastTouchEnd = 0;
  document.addEventListener("touchend", (e) => { const now = Date.now(); if (now - lastTouchEnd < 300 && !e.target.closest?.("#map, input, textarea, button, a, select, label")) e.preventDefault(); lastTouchEnd = now; }, { passive: false });
  window.addEventListener("wheel", (e) => { if (e.ctrlKey && !e.target.closest?.("#map")) e.preventDefault(); }, { passive: false });
  window.addEventListener("scroll", () => { if (window.scrollX || window.scrollY) window.scrollTo(0, 0); });

  // ---------------------------------------------------------------- map
  // Smooth map: no tile fade, keep plenty of tiles around, and a low-detail copy underneath so zooming
  // never flashes grey while the sharp tiles load.
  const map = L.map("map", {
    zoomControl: false, attributionControl: true, preferCanvas: true, renderer: L.canvas({ padding: 0.35, tolerance: 6 }),
    fadeAnimation: false, bounceAtZoomLimits: false, minZoom: 3, maxZoom: 19, worldCopyJump: false,
    zoomSnap: 0, zoomDelta: 0.5, wheelPxPerZoomLevel: 90,   // pinch zoom stops exactly where your fingers do (no snapping jump)
    maxBounds: [[-85, 70], [45, 200]], maxBoundsViscosity: 0.85, // stay around Australia (room below for the panel)
  }).setView([-26.5, 134], 4);
  window.__map ||= map;
  const AU = [[-43.7, 113.1], [-10.6, 153.7]];
  // tiles keep loading while you drag (no blank squares), and the low-detail backdrop that fills gaps is only used when
  // zoomed out: stretched to street level it made the phone redraw enormous images and the map stuttered
  const tileOpts = { maxZoom: 19, keepBuffer: 6, updateWhenZooming: false, updateWhenIdle: false };
  const backdropOpts = { maxZoom: 11, maxNativeZoom: 7, keepBuffer: 4, updateWhenZooming: false, attribution: "" };
  // Map background: Stadia Maps "Outdoors" (shows tracks, terrain and national parks) when the key is set
  const OSM = CFG.stadiaKey ? `https://tiles.stadiamaps.com/tiles/outdoors/{z}/{x}/{y}{r}.png?api_key=${CFG.stadiaKey}` : "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
  const OSM_ATTR = CFG.stadiaKey ? '© <a href="https://stadiamaps.com/">Stadia Maps</a> © <a href="https://openmaptiles.org/">OpenMapTiles</a> © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' : '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';
  // Satellite: Esri World Imagery, only with an ArcGIS key (CFG.esriKey); without one the Satellite button is hidden
  const SAT_OK = !!CFG.esriKey;
  const ESRI = `https://ibasemaps-api.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}?token=${CFG.esriKey}`;
  let streetBase = L.tileLayer(OSM, { ...backdropOpts, className: "tiles-backdrop" });
  let street = L.tileLayer(OSM, { ...tileOpts, attribution: OSM_ATTR });
  // Vector map (Stadia Outdoors drawn by the phone's graphics chip): smooth pinch zoom, sharp at every zoom, no squares
  // loading in. Falls back to the picture tiles above if WebGL or the map library isn't available, or with no signal.
  const glOK = (() => { try { const c = document.createElement("canvas"); return !!(c.getContext("webgl2") || c.getContext("webgl")); } catch { return false; } })();
  // The vector map (MapLibre) looked sharp but made panning laggy on phones; Stadia's own map tiles are smooth and show the same 4WD tracks
  if (CFG.vectorMap && CFG.stadiaKey && glOK && window.maplibregl && L.maplibreGL && !isOffline()) {
    try {
      const vec = L.maplibreGL({
        style: `https://tiles.stadiamaps.com/styles/outdoors.json?api_key=${CFG.stadiaKey}`,
        transformRequest: (url) => (/stadiamaps\.com/.test(url) && !/api_key=/.test(url) ? { url: url + (url.includes("?") ? "&" : "?") + `api_key=${CFG.stadiaKey}` } : { url }),
        attribution: OSM_ATTR, interactive: false, attributionControl: false, fadeDuration: 0,
      });
      const raster = street;
      street = vec; streetBase = L.layerGroup();   // the vector map needs no low-detail backdrop
      // if the vector map can't load (no signal, blocked), quietly go back to the picture tiles
      let fellBack = false;
      const fallBack = () => { if (fellBack) return; fellBack = true; const onMap = map.hasLayer(street); if (onMap) map.removeLayer(street); street = raster; streetBase = L.tileLayer(OSM, { ...backdropOpts, className: "tiles-backdrop" }); if (onMap && !onSat) { streetBase.addTo(map); street.addTo(map); } };
      vec.on?.("add", () => { const gl = vec.getMaplibreMap?.(); if (!gl) return; gl.on("error", (e) => { if (!gl.isStyleLoaded() || /style/i.test(String(e?.error?.message || ""))) fallBack(); }); setTimeout(() => { if (!gl.isStyleLoaded()) fallBack(); }, 12000); });
    } catch { /* keep the picture tiles */ }
  }
  const satBase = L.tileLayer(ESRI, { ...backdropOpts, maxNativeZoom: 8, className: "tiles-backdrop" });
  const sat = L.tileLayer(ESRI, { ...tileOpts, attribution: 'Powered by <a href="https://www.esri.com/">Esri</a> · Imagery © Esri, Maxar, Earthstar Geographics' });
  if (!SAT_OK) {
    document.querySelectorAll("#layerMenu .lm-styles").forEach((b) => { b.style.display = "none"; });
    const ss = document.getElementById("stSat"); ss?.closest("label, .st-row, li")?.style.setProperty("display", "none");
    const dv = document.getElementById("dvSat"); if (dv) dv.hidden = true;   // the driving tray's Satellite button did nothing without a key
  }
  streetBase.addTo(map); street.addTo(map);
  let onSat = false;
  function setSat(on) {
    onSat = !!on && SAT_OK;
    let offline = false; try { offline = offOn; } catch { /* not set up yet */ }
    if (offline) return;   // no signal: the downloaded map stays
    if (onSat) { map.removeLayer(street); map.removeLayer(streetBase); satBase.addTo(map); sat.addTo(map); }
    else { map.removeLayer(sat); map.removeLayer(satBase); streetBase.addTo(map); street.addTo(map); }
  }
  // ---- 4WD tracks: every off-road track in Australia (OpenStreetMap), drawn over the map or satellite like a HEMA map,
  // coloured by kind, with track names. Works with no signal (the track file ships with the app). Each kind is switched on
  // or off in the map menu; normal roads are always there underneath.
  let mapMode = "map", tracksLayer = null;
  const TRACK_KINDS = ["beach", "sand", "4wd", "hard", "dirt", "easy"];
  const TRACK_HUE = { beach: "#E0B000", sand: "#B8860B", "4wd": "#C0392B", hard: "#7A1610", dirt: "#8A5A2B", easy: "#D2691E" };
  const kindOf = (f) => f.props.b || (f.props.s && /beach/i.test(f.props.n || "")) ? "beach" : f.props.s ? "sand" : f.props.g >= 5 ? "hard" : f.props.w || f.props.g >= 4 ? "4wd" : f.props.g === 3 ? "dirt" : "easy";
  const TRACK_COL = (f) => TRACK_HUE[kindOf(f)];
  const savedPrefs = store.get("cf-prefs", {});
  const trackKinds = new Set((savedPrefs.tracksOn || []).filter((k) => TRACK_KINDS.includes(k)));   // off to start with: normal roads only
  const trackOn = (z, f) => trackKinds.has(kindOf(f));
  function paintTrackBar() { document.querySelectorAll("#trackKey [data-tk]").forEach((b) => { const on = trackKinds.has(b.dataset.tk); b.classList.toggle("is-on", on); b.setAttribute("aria-pressed", on); }); }
  function makeTracksLayer() {
    if (!window.protomapsL) return null;
    const P = protomapsL, wz = (b) => (z) => b * (z < 8 ? 0.55 : z < 11 ? 0.85 : z < 14 ? 1.15 : 1.6);
    try {
      return P.leafletLayer({ url: CFG.tracksUrl, maxDataZoom: 12, maxZoom: 19, zIndex: 3, attribution: "4WD tracks © OpenStreetMap",
        paintRules: [
          { dataLayer: "tracks", filter: trackOn, symbolizer: new P.LineSymbolizer({ color: "#FFFFFF", width: wz(5), opacity: 0.85, lineCap: "round" }) },
          { dataLayer: "tracks", filter: trackOn, symbolizer: new P.LineSymbolizer({ color: (z, f) => TRACK_COL(f), width: wz(2.6), lineCap: "round", dash: [6, 4], dashColor: (z, f) => TRACK_COL(f), dashWidth: wz(2.6) }) },
        ],
        labelRules: [
          { dataLayer: "tracks", minzoom: 9, filter: trackOn, symbolizer: new P.LineLabelSymbolizer({ labelProps: ["n"], fill: "#5A3410", stroke: "#FFFFFF", width: 3, font: "700 12px sans-serif" }) },
        ],
      });
    } catch { return null; }
  }
  // draw (or hide) the tracks layer for the kinds that are switched on
  function applyTracks() {
    const p = store.get("cf-prefs", {}); p.tracksOn = [...trackKinds]; store.set("cf-prefs", p);
    try { prefs.tracksOn = p.tracksOn; } catch { /* prefs not set up yet */ }
    paintTrackBar();
    if (!trackKinds.size) { if (tracksLayer && map.hasLayer(tracksLayer)) map.removeLayer(tracksLayer); return; }
    tracksLayer ||= makeTracksLayer();
    if (!tracksLayer) { toast("The 4WD tracks need the latest app version"); return; }
    if (!map.hasLayer(tracksLayer)) tracksLayer.addTo(map);
    else if (tracksLayer.rerenderTiles) tracksLayer.rerenderTiles();
    else { map.removeLayer(tracksLayer); tracksLayer = makeTracksLayer(); tracksLayer?.addTo(map); }
  }
  function showTracks(kinds) { const was = trackKinds.size; trackKinds.clear(); kinds.forEach((k) => trackKinds.add(k)); applyTracks(); if (!was && kinds.length && map.getZoom() < 7) toast("Zoom in to see every track and its name", 3000); }
  function setMapMode(m) {
    mapMode = m === "sat" && SAT_OK ? "sat" : "map";
    setSat(mapMode === "sat");
    document.querySelectorAll("#layerMenu [data-mode]").forEach((b) => { b.classList.toggle("is-on", b.dataset.mode === mapMode); b.setAttribute("aria-pressed", b.dataset.mode === mapMode); });
    const p = store.get("cf-prefs", {}); p.mapMode = mapMode; store.set("cf-prefs", p);
    try { prefs.mapMode = mapMode; } catch { /* prefs not set up yet */ }
  }
  $("#trackKey").addEventListener("click", (e) => {
    const b = e.target.closest("[data-tk]"); if (!b) return;
    const k = b.dataset.tk;
    if (!trackKinds.has(k) && !isPro()) { $("#layerMenu").hidden = true; showPaywall("tracks", () => showTracks([...trackKinds, k])); return; }
    const kinds = new Set(trackKinds); kinds.has(k) ? kinds.delete(k) : kinds.add(k);
    showTracks([...kinds]);
  });
  $("#lmAllTracks").addEventListener("click", () => { if (isPro()) showTracks(TRACK_KINDS); else { $("#layerMenu").hidden = true; showPaywall("tracks", () => showTracks(TRACK_KINDS)); } });
  $("#lmNoTracks").addEventListener("click", () => showTracks([]));
  paintTrackBar();
  if (trackKinds.size) setTimeout(() => (isPro() ? applyTracks() : showTracks([])), 0);
  const openLayerMenu = (open) => { $("#layerMenu").hidden = !open; $("#layerBtn").setAttribute("aria-expanded", open); if (open) paintLayerMenu?.(); };
  $("#layerBtn").addEventListener("click", (e) => { e.stopPropagation(); openLayerMenu($("#layerMenu").hidden); });
  $("#lmClose").addEventListener("click", () => openLayerMenu(false));
  $("#lmAdd").addEventListener("click", () => { openLayerMenu(false); startPinMode(); });
  $("#layerMenu").addEventListener("click", (e) => { const b = e.target.closest("[data-mode]"); if (b) setMapMode(b.dataset.mode); });
  document.addEventListener("click", (e) => { if (!$("#layerMenu").hidden && !e.target.closest("#layerMenu,#layerBtn")) openLayerMenu(false); });
  // ---------------------------------------------------------------- offline state maps (iPhone app)
  // "Download Queensland": the app downloads the state's map file (OpenStreetMap roads, tracks, towns, parks and water,
  // as Protomaps vector tiles) and draws it on the phone whenever there's no signal.
  const STATE_MAPS = [
    { id: "qld", name: "Queensland", short: "QLD", bbox: [-29.18, 137.99, -9.14, 153.56] },
    { id: "nsw", name: "New South Wales and ACT", short: "NSW", bbox: [-37.51, 140.99, -28.15, 153.64] },
    { id: "vic", name: "Victoria", short: "VIC", bbox: [-39.16, 140.96, -33.98, 149.98] },
    { id: "tas", name: "Tasmania", short: "TAS", bbox: [-43.7, 143.8, -39.45, 148.5] },
    { id: "sa", name: "South Australia", short: "SA", bbox: [-38.1, 129.0, -25.99, 141.0] },
    { id: "wa", name: "Western Australia", short: "WA", bbox: [-35.2, 112.9, -13.7, 129.0] },
    { id: "nt", name: "Northern Territory", short: "NT", bbox: [-26.0, 129.0, -10.9, 138.0] },
  ];
  const nativeMaps = window.webkit?.messageHandlers?.offlineMap || null;
  const mapsState = { index: null, have: new Map(), busy: new Map(), err: {} };
  const stateMapById = (id) => STATE_MAPS.find((x) => x.id === id);
  function stateMapAt(lat, lon) {
    const code = window.CFGeo ? CFGeo.stateAt(lat, lon) : null;
    const byCode = code && stateMapById(code === "ACT" ? "nsw" : String(code).toLowerCase());
    return byCode || STATE_MAPS.find((x) => lat >= x.bbox[0] && lat <= x.bbox[2] && lon >= x.bbox[1] && lon <= x.bbox[3]) || null;
  }
  async function mapsIndex() {
    if (mapsState.index?.files) return mapsState.index;
    try { mapsState.index = await fetchJSON(CFG.mapsIndex, {}, 8000); } catch { /* not bundled yet */ }
    if (!mapsState.index?.files && !isOffline()) {
      try { mapsState.index = nativeFetch ? JSON.parse(await nativeFetch(CFG.mapsIndexLive)) : await fetchJSON(CFG.mapsIndexLive, {}, 10000); } catch { /* try later */ }
    }
    return mapsState.index;
  }
  const mb = (b) => b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`;
  window.__cfMapEvent = (e) => {
    const nm = stateMapById(e.state)?.name || "state";
    if (e.type === "list") {
      mapsState.have = new Map((e.have || []).map((h) => [h.state, h]));
      mapsState.busy = new Map((e.busy || []).map((b) => [b.state, b]));
      refreshOfflineMapLayer();
    } else if (e.type === "progress") {
      // progress ticks only move that row's bar and number (redrawing the whole list on every tick made the panel jumpy and laggy)
      const was = mapsState.busy.has(e.state);
      mapsState.busy.set(e.state, e); delete mapsState.err[e.state];
      if (was && $(`#stateMaps [data-sm-row="${e.state}"] .sm-bar`)) { queueMapProgress(e.state); return; }
    }
    else if (e.type === "done") { mapsState.busy.delete(e.state); toast(`${nm} map downloaded. It shows with no signal.`, 4000); nativeMaps?.postMessage({ cmd: "list" }); }
    else if (e.type === "error") { mapsState.busy.delete(e.state); mapsState.err[e.state] = e.message; toast(`Couldn't download the ${nm} map. ${e.message || ""}`, 5000); }
    else if (e.type === "cancelled") mapsState.busy.delete(e.state);
    renderStateMaps(); exploreDownloadLabel?.(); refreshOfflinePill?.();
  };
  const mapTicks = new Set();
  function queueMapProgress(id) {
    mapTicks.add(id);
    if (queueMapProgress.raf) return;
    queueMapProgress.raf = requestAnimationFrame(() => {
      queueMapProgress.raf = 0;
      for (const sid of mapTicks) {
        const row = $(`#stateMaps [data-sm-row="${sid}"]`), busy = mapsState.busy.get(sid); if (!row || !busy) continue;
        const pct = busy.total > 0 ? Math.min(100, Math.round((busy.done / busy.total) * 100)) : 0;
        const bar = row.querySelector(".sm-bar > i"); if (bar) bar.style.width = `${pct}%`;
        const txt = `Downloading… ${pct}%${busy.total > 0 ? ` of ${mb(busy.total)}` : ""}`, sm = row.querySelector("small");
        if (sm && sm.textContent !== txt) sm.textContent = txt;
      }
      mapTicks.clear();
    });
  }
  function renderStateMaps(focus) {
    const ul = $("#stateMaps"); if (!ul) return;
    const saved = [...mapsState.have.keys()].map((id) => stateMapById(id)?.short).filter(Boolean), stat = $("#smStatus");
    if (stat) { stat.querySelector(".ok").innerHTML = icon(saved.length ? "check" : "download", "ic e"); stat.querySelector("b").textContent = saved.length ? `Maps saved: ${saved.join(", ")}` : "No state maps saved yet"; }
    const files = mapsState.index?.files || {};
    ul.innerHTML = STATE_MAPS.map((st) => {
      const have = mapsState.have.get(st.id), busy = mapsState.busy.get(st.id), size = files[st.id];
      const pct = busy && busy.total > 0 ? Math.min(100, Math.round((busy.done / busy.total) * 100)) : 0;
      const sub = busy ? `Downloading… ${pct}%${busy.total > 0 ? ` of ${mb(busy.total)}` : ""}`
        : have ? `Saved on this phone · ${mb(have.bytes)}`
        : mapsState.err[st.id] ? `Didn't finish: ${mapsState.err[st.id]}`
        : size ? `About ${mb(size)} · best on Wi-Fi` : "Map file coming soon";
      const btn = busy ? `<button type="button" class="btn line" data-sm-cancel="${st.id}">Cancel</button>`
        : have ? `<button type="button" class="icon-btn" data-sm-del="${st.id}" aria-label="Delete the ${esc(st.name)} map">${icon("close")}</button>`
        : `<button type="button" class="btn${focus === st.id ? " gold" : ""}" data-sm-get="${st.id}"${size ? "" : " disabled"}>${icon("download")}Download</button>`;
      return `<li class="sm-row${have ? " have" : ""}${focus === st.id ? " focus" : ""}" data-sm-row="${st.id}"><span class="sm-ok${have ? " yes" : ""}">${icon(have ? "check" : busy ? "download" : "map", "ic e")}</span><div><b>${esc(st.name)}</b><small>${esc(sub)}</small>${busy ? `<i class="sm-bar"><i style="width:${pct}%"></i></i>` : ""}</div>${btn}</li>`;
    }).join("");
  }
  async function stateMapAction(e) {
    const b = e.target.closest("[data-sm-get],[data-sm-cancel],[data-sm-del]"); if (!b || !nativeMaps) return;
    if (b.dataset.smGet) {
      if (!isPro() && mapsState.have.size + mapsState.busy.size >= 1) { showPaywall("states"); return; }
      const idx = await mapsIndex(), id = b.dataset.smGet;
      if (!idx?.files?.[id]) { toast("That map isn't ready to download yet"); return; }
      mapsState.busy.set(id, { state: id, done: 0, total: idx.files[id] }); renderStateMaps();
      nativeMaps.postMessage({ cmd: "download", state: id, url: `${idx.base}${id}.pmtiles`, bytes: idx.files[id] });
    } else if (b.dataset.smCancel) nativeMaps.postMessage({ cmd: "cancel", state: b.dataset.smCancel });
    else if (b.dataset.smDel) { const st = stateMapById(b.dataset.smDel); if (confirmDelete(st)) nativeMaps.postMessage({ cmd: "delete", state: st.id }); }
  }
  const confirmDelete = (st) => { const k = `sm-del-${st.id}`; if (confirmDelete[k] && Date.now() - confirmDelete[k] < 4000) return true; confirmDelete[k] = Date.now(); toast(`Tap ✕ again to delete the ${st.name} map`); return false; };
  // draw the downloaded map when there's no signal (raster tiles need the internet)
  let offLayers = [], offOn = false, tileFails = [];
  function setOfflineMap(on) {
    on = !!on && mapsState.have.size > 0 && !!window.protomapsL;
    if (on === offOn) return;
    offOn = on;
    if (on) {
      const maxz = mapsState.index?.maxzoom || 13;
      offLayers = [...mapsState.have.keys()].map((id) => {
        try { return protomapsL.leafletLayer({ url: `maps/${id}.pmtiles`, flavor: "light", theme: "light", lang: "en", maxDataZoom: maxz, maxZoom: 19, attribution: "© OpenStreetMap · Protomaps" }); } catch { return null; }
      }).filter(Boolean);
      [street, streetBase, sat, satBase].forEach((l) => map.hasLayer(l) && map.removeLayer(l));
      offLayers.forEach((l) => l.addTo(map));
      $("#map")?.classList.add("offline-map");
    } else {
      offLayers.forEach((l) => map.removeLayer(l)); offLayers = [];
      if (onSat) { satBase.addTo(map); sat.addTo(map); } else { streetBase.addTo(map); street.addTo(map); }
      $("#map")?.classList.remove("offline-map");
    }
  }
  function refreshOfflineMapLayer() {   // the list of saved states changed: redraw with the new set
    const want = isOffline() || tileFails.length >= 6;
    try { if (offOn) setOfflineMap(false); setOfflineMap(want); } catch { /* map not ready */ }
  }
  street.on("tileerror", () => { const now = Date.now(); tileFails = tileFails.filter((t) => now - t < 15000); tileFails.push(now); if (tileFails.length >= 6 && mapsState.have.size) setOfflineMap(true); });
  window.addEventListener("offline", () => setOfflineMap(true));
  window.addEventListener("online", () => { tileFails = []; setOfflineMap(false); });
  if (nativeMaps) { mapsIndex(); setTimeout(() => nativeMaps.postMessage({ cmd: "list" }), 400); }

  // markers shouldn't slide around while you pinch
  map.on("zoomstart", () => map.getContainer().classList.add("is-zooming"));
  map.on("zoomend", () => setTimeout(() => map.getContainer().classList.remove("is-zooming"), 60));

  // The web view can report its size late on first launch: re-measure so Australia is centred.
  // once you've touched the map it never jumps back to Australia by itself (the keyboard opening used to trigger that)
  let userMovedMap = false;
  // Opening view: about 300 km around you (all of Australia until we know where you are)
  let homeAt = null;
  const aroundMe = (p, r = 300000) => { const dLat = r / 111000, dLon = r / (111000 * Math.cos(p.lat * Math.PI / 180)); return [[p.lat - dLat, p.lon - dLon], [p.lat + dLat, p.lon + dLon]]; };
  const inAustralia = (p) => p && p.lat > -45 && p.lat < -9 && p.lon > 111 && p.lon < 155;
  // Put a point in the middle of the bit of map you can actually see: on a phone that's the strip above the panel
  // (often only the top quarter of the screen), not the middle of the whole screen
  function mapViewCentre() {
    const el = map.getContainer(), h = el.clientHeight, w = el.clientWidth;
    if (window.innerWidth >= 900) return { dx: 190, dy: 0 };          // wide screens: the panel is on the left
    const top = Math.max(60, ($("#offlinePill")?.getBoundingClientRect().bottom || 50) + 10);
    const sheetTop = Math.min(h, Math.max(top + 80, $("#sheet").getBoundingClientRect().top || h * 0.6));
    return { dx: 0, dy: (top + sheetTop) / 2 - h / 2 };
  }
  function showAt(p, zoom, opts = {}) {
    const z = zoom ?? map.getZoom();
    let c = [p.lat, p.lon];
    try { const off = mapViewCentre(); c = map.unproject(map.project([p.lat, p.lon], z).subtract([off.dx, off.dy]), z); } catch { /* fall back to the plain centre */ }
    if (opts.pan) map.panTo(c, { animate: true, duration: opts.duration ?? 0.8 }); else map.setView(c, z, { animate: !!opts.animate });
  }
  const HOME_ZOOM = 13;   // opening view: zoomed in on you (town level)
  map.on("dragstart", () => (userMovedMap = true));
  map.getContainer().addEventListener("touchstart", () => (userMovedMap = true), { passive: true });
  map.getContainer().addEventListener("wheel", () => (userMovedMap = true), { passive: true });
  const fixMapSize = () => {
    const el = map.getContainer?.();
    if (el && (el.clientWidth < 100 || el.clientHeight < 100)) return; // not laid out yet
    map.invalidateSize();
    // you can zoom out to see all of Australia, but not much further
    if (map.getBoundsZoom && map.setMinZoom) { const fp = fitPad(); const pad = L.point(fp.paddingTopLeft).add(fp.paddingBottomRight); map.setMinZoom(Math.max(1.5, map.getBoundsZoom(AU, false, pad) - 0.5)); }
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "");
    if (!plan && !userMovedMap && !typing && view === "plan" && window.innerHeight > 200) { if (homeAt) showAt(homeAt, HOME_ZOOM); else map.fitBounds(AU, fitPad()); }
    if (following && me) showAt(me, null, { pan: true, duration: 0.3 });
  };
  [60, 400, 1200, 2500].forEach((ms) => setTimeout(fixMapSize, ms));
  // keep Australia in the space above the panel whenever the panel or screen changes size, until you move the map
  if (window.ResizeObserver) { const ro = new ResizeObserver(() => { if (userMovedMap) return; clearTimeout(fixMapSize.t); fixMapSize.t = setTimeout(fixMapSize, 80); }); ro.observe($("#sheet")); ro.observe(map.getContainer()); }
  window.addEventListener("load", () => setTimeout(fixMapSize, 120));
  window.addEventListener("resize", () => { clearTimeout(fixMapSize.t); fixMapSize.t = setTimeout(fixMapSize, 120); });
  const tripLayer = L.layerGroup().addTo(map);
  const legLayer = L.layerGroup().addTo(map);
  const ROUTE_GREEN = "#17A34A", DRIVEN_GREEN = "#A6E3B8";   // the road ahead, and where you've already driven
  const travelLayer = L.layerGroup().addTo(map);   // the part of your route you've already driven
  // Explore camps: every camp shown as its own dot (no tap-to-open clusters). Dots are drawn on the map canvas, so even
  // thousands stay smooth; caravan parks keep their little caravan badge.
  const cluster = (() => {
    const g = L.layerGroup().addTo(map);
    g.addLayers = (ms) => ms.forEach((m) => g.addLayer(m));
    g.removeLayers = (ms) => ms.forEach((m) => g.removeLayer(m));
    return g;
  })();
  // Explore markers are kept and reused: moving the map only adds or removes the ones that changed (it used to rebuild them all)
  const exMarkers = new Map(), exShown = new Map();
  function clearExplore() { cluster.clearLayers(); exShown.clear(); }
  function syncExploreMarkers(list) {
    const want = new Map();
    for (const c of list) {
      const key = `${c.id}|${c.cpark ? 1 : 0}|${c.closed ? 1 : 0}`;
      let m = exMarkers.get(key); if (!m) { m = campMarker(c); exMarkers.set(key, m); }
      want.set(key, m);
    }
    const remove = [], add = [];
    exShown.forEach((m, k) => { if (!want.has(k)) remove.push(m); });
    want.forEach((m, k) => { if (!exShown.has(k)) add.push(m); });
    if (remove.length) cluster.removeLayers ? cluster.removeLayers(remove) : remove.forEach((m) => cluster.removeLayer(m));
    if (add.length) cluster.addLayers(add);
    exShown.clear(); want.forEach((m, k) => exShown.set(k, m));
    if (exMarkers.size > 6000) { for (const k of exMarkers.keys()) { if (!exShown.has(k)) exMarkers.delete(k); if (exMarkers.size < 4000) break; } }
  }

  const divIcon = (html, size) => L.divIcon({ className: "", html, iconSize: size, iconAnchor: [size[0] / 2, size[1] / 2] });
  const DOT = { free: "#1F8A4C", paid: "#A9521C", unknown: "#66746D", user: "#5B3FA8", rest: "#2F6FD6", closed: "#9AA19D" };
  function campMarker(c, opts = {}) {
    const ic = opts.night
      ? divIcon(`<div class="mk-night">${esc(opts.label)}</div>`, [34, 32])
      : c.cpark && !c.closed ? divIcon(`<div class="mk park">${icon("caravan", "ic")}</div>`, [22, 22])
      : null;
    const m = ic ? L.marker([c.lat, c.lon], { icon: ic, title: c.name, keyboard: true, zIndexOffset: opts.night ? 1000 : 0 })
      : L.circleMarker([c.lat, c.lon], { radius: 7, color: "#fff", weight: 2.5, opacity: 1, fillOpacity: 1, fillColor: DOT[c.closed ? "closed" : c.source === "user" ? "user" : c.source === "rest" ? "rest" : c.cost] || DOT.unknown });
    m.on("click", () => openDetail(c));
    return m;
  }

  // safe-area aware padding for fitting the map around the panel
  function fitPad() {
    const wide = window.innerWidth >= 900;
    // everything from the top of the panel down is covered, so fit things into the space above it
    const top = $("#sheet").getBoundingClientRect().top || window.innerHeight * 0.4;
    // never more than ~60% of the screen (while the panel is still sliding in it can measure as nearly full height)
    const covered = Math.min(window.innerHeight * 0.6, Math.max(0, window.innerHeight - top));
    return wide ? { paddingTopLeft: [450, 40], paddingBottomRight: [70, 40] } : { paddingTopLeft: [16, 66], paddingBottomRight: [62, covered + 12] };
  }

  let me = null;
  let following = false;
  function locate(then, onFail) {
    if (!navigator.geolocation) { toast("Location isn't available on this device"); onFail?.(); return; }
    navigator.geolocation.getCurrentPosition(
      (pos) => { onPosition(pos); store.set("cf-loc-ok", true); startTracking(); then(me); },
      (err) => { toast(err && err.code === 1 ? "Turn on location for Camp Finder in your phone's settings" : "Couldn't find your location. Try again in a moment."); onFail?.(); },
      { enableHighAccuracy: false, timeout: 12000, maximumAge: 120000 }
    );
  }
  // "Track me": zoom in on your car and keep it in view as you drive (tap again to stop)
  $("#trackBtn").addEventListener("click", () => {
    if (following) { setFollow(false); return; }
    toast("Finding you…", 1500);
    locate((p) => { showAt(p, Math.max(map.getZoom(), 15), { animate: true }); setFollow(true); });
  });
  $("#locateBtn").addEventListener("click", () => {
    if (me && following) { setFollow(false); return; }
    locate((p) => { showAt(p, Math.max(map.getZoom(), 15), { animate: true }); setFollow(true); });
  });
  function setFollow(on) {
    following = on;
    $("#locateBtn").classList.toggle("is-follow", on);
    $("#locateBtn").setAttribute("aria-label", on ? "Stop tracking me" : "Track me");
    $("#trackBtn").classList.toggle("is-on", on);
    $("#trackBtn").setAttribute("aria-pressed", on);
    $("#trackBtn span").textContent = on ? "Tracking you" : "Track me";
    if (on && me) showAt(me, null, { pan: true });
    let on_trip = false; try { on_trip = !!journey; } catch { /* called before the journey is loaded */ }
    const rc = $("#dvCentre"); if (rc) rc.hidden = on || !on_trip;
  }
  map.on("dragstart", () => { if (following) setFollow(false); });

  // Your position is shown as a little car that turns with the road
  const CAR_SVG = `<svg viewBox="-20 -20 40 40" aria-hidden="true"><rect x="-9" y="-15" width="18" height="30" rx="6" fill="#F5C518" stroke="#1A1608" stroke-width="2.4"/><rect x="-6.5" y="-9" width="13" height="7" rx="2" fill="#2B2F2D"/><rect x="-6.5" y="5" width="13" height="5" rx="1.5" fill="#2B2F2D"/><rect x="-10.5" y="-11" width="3" height="6" rx="1.2" fill="#1A1608"/><rect x="7.5" y="-11" width="3" height="6" rx="1.2" fill="#1A1608"/><rect x="-10.5" y="5" width="3" height="6" rx="1.2" fill="#1A1608"/><rect x="7.5" y="5" width="3" height="6" rx="1.2" fill="#1A1608"/><circle cx="-5" cy="-14" r="1.6" fill="#FFF7D1"/><circle cx="5" cy="-14" r="1.6" fill="#FFF7D1"/></svg>`;
  let meMarker = null, lastPos = null, heading = 0, tracking = null;
  function bearing(a, b) {
    const y = Math.sin(toRad(b.lon - a.lon)) * Math.cos(toRad(b.lat));
    const x = Math.cos(toRad(a.lat)) * Math.sin(toRad(b.lat)) - Math.sin(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.cos(toRad(b.lon - a.lon));
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }
  let lastFixAt = 0;
  function onPosition(pos) {
    const c = pos.coords;
    lastFixAt = Date.now();
    me = { lat: c.latitude, lon: c.longitude };
    if (c.heading != null && c.heading >= 0 && (c.speed == null || c.speed > 1)) heading = c.heading;
    else if (lastPos && hav([lastPos.lat, lastPos.lon], [me.lat, me.lon]) > 15) heading = bearing(lastPos, me);
    if (!lastPos || hav([lastPos.lat, lastPos.lon], [me.lat, me.lon]) > 15) lastPos = me;
    const html = `<div class="me-car" style="--rot:${Math.round(heading)}deg"><span class="halo"></span>${myCarTop()}</div>`;
    if (!meMarker) {
      meMarker = L.marker([me.lat, me.lon], { icon: L.divIcon({ className: "me-icon", html, iconSize: [44, 44], iconAnchor: [22, 22] }), keyboard: false, zIndexOffset: 2000, interactive: false }).addTo(map);
    } else {
      meMarker.setLatLng?.([me.lat, me.lon]);
      const el = meMarker.getElement?.()?.querySelector(".me-car");
      if (el) el.style.setProperty("--rot", `${Math.round(heading)}deg`);
    }
    if (following) showAt(me, null, { pan: true });
    if (typeof recordPoint === "function") try { recordPoint(me); } catch {}
    if (typeof onRoadCheck === "function") try { onRoadCheck(me); } catch {}
    if (typeof famOnPos === "function") try { famOnPos(c); } catch {}
    if (typeof travelOnPos === "function") try { travelOnPos(me); } catch {}
    if (typeof navUpdate === "function") try { if (journey) navUpdate(me); } catch {}
    const fromBox = $("#from"); if (fromBox?.dataset.live === "1" && fromBox.value === "My location") { fromBox.dataset.lat = me.lat; fromBox.dataset.lon = me.lon; }
    else if (fromBox && !fromBox.value.trim() && typeof fromFollowsMe === "function" && document.activeElement !== fromBox) try { fromFollowsMe(me); } catch {}
  }
  function startTracking() {
    if (tracking != null || !navigator.geolocation?.watchPosition) return;
    tracking = navigator.geolocation.watchPosition(onPosition, () => {}, { enableHighAccuracy: true, maximumAge: 5000 });
  }

  // ---------------------------------------------------------------- sheet & tabs
  const sheet = $("#sheet");
  function setSheet(state) {
    sheet.classList.toggle("is-peek", state === "peek");
    sheet.classList.toggle("is-full", state === "full");
    if (state === "peek") updatePeek();
    setTimeout(() => map.invalidateSize({ pan: false }), 320);
  }
  // Typing on a phone: the panel fills the space above the keyboard and the box you're in moves to the top,
  // so the suggestions drop down into view and can be tapped with the keyboard still up
  const phoneLayout = () => window.innerWidth < 900;
  function kbLayout() {
    const vv = window.visualViewport;
    const kb = vv ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0;
    document.documentElement.style.setProperty("--kb", `${kb}px`);
    const el = document.activeElement;
    if (el && /^(INPUT|TEXTAREA)$/.test(el.tagName)) {
      const bottomEdge = (vv ? vv.height + vv.offsetTop : window.innerHeight) - 12;
      document.documentElement.style.setProperty("--sugmax", `${Math.max(140, Math.round(bottomEdge - el.getBoundingClientRect().bottom - 10))}px`);
    }
  }
  function bringIntoView(el) {
    const sc = $("#sheetScroll"); if (!sc || !sc.contains(el)) return;
    const box = el.closest(".place, .journey, .add-stop-field, .group") || el;
    sc.scrollTop += box.getBoundingClientRect().top - sc.getBoundingClientRect().top - 10;
    kbLayout();
  }
  sheet.addEventListener("focusin", (e) => {
    const el = e.target;
    if (!phoneLayout() || !/^(INPUT|TEXTAREA)$/.test(el.tagName) || /^(checkbox|radio|range|date|button)$/.test(el.type)) return;
    document.body.classList.add("typing"); kbLayout();
    [60, 320, 650].forEach((ms) => setTimeout(() => { if (document.activeElement === el) bringIntoView(el); }, ms));
  });
  sheet.addEventListener("focusout", () => setTimeout(() => {
    const el = document.activeElement;
    if (!el || !sheet.contains(el) || !/^(INPUT|TEXTAREA)$/.test(el.tagName)) { document.body.classList.remove("typing"); document.documentElement.style.setProperty("--kb", "0px"); }
  }, 120));
  window.visualViewport?.addEventListener("resize", () => { if (document.body.classList.contains("typing")) { kbLayout(); const el = document.activeElement; if (el) bringIntoView(el); } });

  // Typing anywhere else (a camp, feedback, sign-in, the journal): the box you're typing in stays above the keyboard,
  // and when the keyboard goes away the screen goes back to how it was (iPhones can leave it pushed up).
  const isTextField = (el) => !!el && (el.tagName === "TEXTAREA" || el.tagName === "SELECT" || (el.tagName === "INPUT" && !/^(checkbox|radio|range|button|submit|file|color)$/.test(el.type)));
  function keepAboveKeyboard(el) {
    const vv = window.visualViewport;
    const kb = vv ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0;
    document.documentElement.style.setProperty("--kb", `${kb}px`);
    const box = el.closest("#detail, .login, .welcome");
    if (!box || box.scrollHeight <= box.clientHeight + 2) return;
    const r = el.getBoundingClientRect(), top = box.getBoundingClientRect().top + 12;
    const bottom = (vv ? vv.height + vv.offsetTop : window.innerHeight) - 16;
    if (r.bottom > bottom) box.scrollTop += r.bottom - bottom + 8;
    else if (r.top < top) box.scrollTop -= top - r.top;
  }
  document.addEventListener("focusin", (e) => {
    const el = e.target;
    if (!isTextField(el) || sheet.contains(el)) return;
    document.body.classList.add("typing-any");
    [80, 350, 700].forEach((ms) => setTimeout(() => { if (document.activeElement === el) keepAboveKeyboard(el); }, ms));
  });
  window.visualViewport?.addEventListener("resize", () => { const el = document.activeElement; if (document.body.classList.contains("typing-any") && isTextField(el)) keepAboveKeyboard(el); });
  document.addEventListener("focusout", () => setTimeout(() => {
    if (isTextField(document.activeElement)) return;
    if (document.body.classList.contains("typing-any")) { document.body.classList.remove("typing-any"); if (!document.body.classList.contains("typing")) document.documentElement.style.setProperty("--kb", "0px"); }
    if (window.scrollY || window.scrollX) window.scrollTo(0, 0);
  }, 150));
  // Only the panels inside the app scroll, never the app itself. Moving to something off-screen with the keyboard
  // (or the iPhone keyboard opening) can scroll it, which slides everything up and leaves a gap at the bottom.
  const appBox = $("#app");
  appBox.addEventListener("scroll", () => { if (appBox.scrollTop || appBox.scrollLeft) { appBox.scrollTop = 0; appBox.scrollLeft = 0; } });
  window.addEventListener("scroll", () => { if ((window.scrollY || window.scrollX) && !isTextField(document.activeElement)) window.scrollTo(0, 0); }, { passive: true });
  // Moving through map pins with the keyboard: bring the pin you're on into view, clear of the panel
  map.getContainer().addEventListener("focusin", (e) => {
    const el = e.target.closest?.(".leaflet-marker-icon"); if (el) requestAnimationFrame(() => setTimeout(() => pinIntoView(el), 0));
  });
  function pinIntoView(el) {
    if (document.activeElement !== el) return;
    const box = map.getContainer(); box.scrollTop = 0; box.scrollLeft = 0;   // the browser scrolls the map box to show the pin; pan the map instead
    const r = el.getBoundingClientRect(), m = box.getBoundingClientRect(), pad = 56;
    const sh = sheet.getBoundingClientRect(), bottom = (sh.top > m.top && sh.top < m.bottom ? sh.top : m.bottom) - pad;
    let dx = 0, dy = 0;
    if (r.left < m.left + pad) dx = r.left - (m.left + pad); else if (r.right > m.right - pad) dx = r.right - (m.right - pad);
    if (r.top < m.top + pad) dy = r.top - (m.top + pad); else if (r.bottom > bottom) dy = r.bottom - bottom;
    if (dx || dy) { if (following && !journey) setFollow(false); map.panBy([dx, dy], { animate: false }); }   // you're looking around: stop snapping back to you
  }
  const sheetState = () => (sheet.classList.contains("is-peek") ? "peek" : sheet.classList.contains("is-full") ? "full" : "half");
  // what the slim bar says when the panel is swiped down
  function updatePeek() {
    const t = $("#peekText"); if (!t) return;
    const from = $("#from")?.value, to = $("#to")?.value;
    const names = { explore: "Camps near you", me: "Me", saved: "Me", settings: "Me", account: "Me" };
    if (typeof view !== "undefined" && view !== "plan") t.textContent = names[view] || "Open panel";
    else if (!$("#results")?.hidden && to) t.textContent = `${from ? short(from) : "You"} → ${short(to)}`;
    else t.textContent = "Where are you headed?";
  }
  $("#sheetHandle").addEventListener("click", () => setSheet(sheetState() === "peek" ? "half" : sheetState() === "full" ? "peek" : "full"));
  $("#peekBar").addEventListener("click", () => setSheet("half"));

  // Drag the panel up and down: from the grabber, the slim bar, or the content when it's scrolled to the top
  (() => {
    const scroller = $("#sheetScroll");
    let y0 = null, h0 = 0, lastY = 0, lastT = 0, vel = 0, raf = 0, nextH = 0, fromContent = false, dragged = false;
    const minH = () => 74, maxH = () => sheet.parentElement.getBoundingClientRect().height - 120;
    const begin = (y) => { y0 = lastY = y; lastT = performance.now(); vel = 0; h0 = sheet.getBoundingClientRect().height; dragged = false; };
    const move = (y) => {
      if (y0 == null) return false;
      const dy = y0 - y;
      if (!dragged && Math.abs(dy) < 6) return false;
      if (!dragged) { dragged = true; sheet.style.transition = "none"; sheet.classList.add("is-dragging"); }
      const now = performance.now(); vel = (lastY - y) / Math.max(1, now - lastT); lastY = y; lastT = now; // px per ms, + = up
      nextH = Math.min(maxH(), Math.max(minH(), h0 + dy));
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; sheet.style.height = nextH + "px"; });
      return true;
    };
    const end = () => {
      if (y0 == null) return;
      y0 = null;
      if (!dragged) return;
      cancelAnimationFrame(raf); raf = 0;
      const h = nextH, vh = sheet.parentElement.getBoundingClientRect().height;
      sheet.classList.remove("is-dragging"); sheet.style.transition = ""; 
      // flick = go one step in that direction; otherwise snap to the nearest
      let state;
      const order = ["peek", "half", "full"], cur = order.indexOf(sheetState());
      if (vel > 0.55) state = order[Math.min(2, Math.max(cur, h < vh * 0.4 ? 0 : 1) + 1)];
      else if (vel < -0.55) state = order[Math.max(0, Math.min(cur, h > vh * 0.75 ? 2 : 1) - 1)];
      else state = h < vh * 0.3 ? "peek" : h > vh * 0.72 ? "full" : "half";
      requestAnimationFrame(() => { sheet.style.height = ""; setSheet(state); });
    };
    // grabber + slim bar: pointer events
    [$("#sheetHandle"), $("#peekBar")].forEach((g) => {
      g.addEventListener("pointerdown", (e) => { begin(e.clientY); g.setPointerCapture(e.pointerId); });
      g.addEventListener("pointermove", (e) => move(e.clientY));
      g.addEventListener("pointerup", end); g.addEventListener("pointercancel", end);
      g.addEventListener("click", (e) => { if (dragged) { e.stopImmediatePropagation(); e.preventDefault(); dragged = false; } }, true);
    });
    // content: pull down when already at the top to shrink the panel
    scroller.addEventListener("touchstart", (e) => { fromContent = scroller.scrollTop <= 0 && e.touches.length === 1; if (fromContent) begin(e.touches[0].clientY); }, { passive: true });
    scroller.addEventListener("touchmove", (e) => {
      if (!fromContent || y0 == null) return;
      const y = e.touches[0].clientY;
      if (!dragged && y < y0) { fromContent = false; y0 = null; return; } // scrolling up through the list: leave it alone
      if (move(y)) e.preventDefault();
    }, { passive: false });
    scroller.addEventListener("touchend", () => { if (fromContent) end(); fromContent = false; });
    scroller.addEventListener("touchcancel", () => { if (fromContent) end(); fromContent = false; });
  })();

  // Three tabs: Trip, Map and Me. Me opens pages of its own (trips and camps, your car, your account), which keep the Me tab lit.
  let view = "plan";
  const TAB_OF = { plan: "plan", explore: "explore", me: "me", saved: "me", settings: "me", account: "me", tow: "me" };
  $$(".tabbtn").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));
  function setView(v) {
    if (v === "discover") v = "plan";   // the ready-made trips live on the Trip tab now
    const wasMe = TAB_OF[view] === "me";
    view = v; setTimeout(updatePeek, 0);
    $$(".tabbtn").forEach((b) => { const on = b.dataset.view === (TAB_OF[v] || v); b.classList.toggle("is-on", on); on ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current"); });
    $$(".view").forEach((el) => (el.hidden = el.id !== `view-${v}`));
    closeDetail();
    $("#sheetScroll").scrollTop = 0;
    // Me and its pages are lists, so they get the whole screen; Trip and Map go back to half so the map shows
    if (TAB_OF[v] === "me") setSheet("full");
    else if (sheet.classList.contains("is-peek") || (wasMe && sheet.classList.contains("is-full"))) setSheet("half");
    if (v === "explore") { tripLayer.clearLayers(); legLayer.clearLayers(); loadExplore(); }
    else clearExplore();
    setTimeout(() => { try { if (journey) drawTravelled(); } catch {} }, 0);
    if (v === "plan" && plan) drawPlan();
    if (v === "plan") paintOptsSum();
    if (v === "me") renderMe();
    if (v === "saved") { renderSaved(); renderBadges(); }
    if (v === "settings" || v === "account") renderSettings();
    if (v === "account") renderAccount();
    if (v === "tow") { const tb = $("#towBox"); if (tb && !tb.dataset.on) { window.CFTow?.mount(tb); tb.dataset.on = "1"; } }
    try { renderScope(); } catch { /* still starting up */ }
    moveInk();
  }
  // the "‹ Me" button at the top of each Me page
  document.addEventListener("click", (e) => { if (e.target.closest("[data-me-back]")) setView("me"); });

  // ---------------------------------------------------------------- form controls
  const prefs = store.get("cf-prefs", { wants: ["toilets"], exWants: [], rig: "camper", exType: "camps" });
  // the Map tab shows camps (free, bush and national park camps) unless you pick caravan parks: "All" in 1.0.6 becomes "Camps"
  if (prefs.exType === "all") prefs.exType = "camps";
  else if (!prefs.exType) prefs.exType = prefs.exFree ? "free" : "camps";
  $("#rigs").innerHTML = RIGS.map((r) => `<label class="rig"><input type="radio" name="rig" value="${r.id}" ${r.id === prefs.rig ? "checked" : ""}><span>${icon(r.id)}${r.label}</span></label>`).join("");
  $("#planWants").innerHTML = AMENITIES.map((a) => `<label><input type="checkbox" value="${a.id}" ${prefs.wants.includes(a.id) ? "checked" : ""}><span>${icon(AMEN_ICON[a.id], "ic sm")}${esc(a.label)}</span></label>`).join("");
  // Map tab filters: the three kinds of stay up front, everything else behind "More filters"
  $("#explorePills").innerHTML =
    `<div class="pills ex-stay">${[["camps", "Camps"], ["free", "Free only"], ["parks", "Caravan parks"]].map(([v, l]) => `<label class="pill stay"><input type="radio" name="exType" value="${v}" ${prefs.exType === v ? "checked" : ""}><span>${l}</span></label>`).join("")}</div>
    <details class="ex-more" id="exMore"><summary><span>More filters</span><span class="count" id="exMoreN" hidden></span><svg class="ic sm" aria-hidden="true"><use href="#i-chev"/></svg></summary>
      <div class="pills">${AMENITIES.map((a) => `<label class="pill"><input type="checkbox" value="${a.id}" ${prefs.exWants.includes(a.id) ? "checked" : ""}><span>${icon(AMEN_ICON[a.id])}${SHORT[a.id]}</span></label>`).join("")}${MORE_FILTERS.map((f) => `<label class="pill more"><input type="checkbox" data-more="${f.id}" ${(prefs.exMore || []).includes(f.id) ? "checked" : ""}><span><i aria-hidden="true">${icon(f.icon, "ic e")}</i>${esc(f.label)}</span></label>`).join("")}</div>
    </details>`;
  const moreOf = () => $$("#explorePills input[data-more]:checked").map((i) => i.dataset.more);
  // how many of the extra filters are on, shown on "More filters" so nothing is hidden by surprise
  const paintExMore = () => { const n = $$("#exMore input:checked").length, el = $("#exMoreN"); if (el) { el.hidden = !n; el.textContent = n ? `${n} on` : ""; } };
  $("#explorePills").addEventListener("change", paintExMore); paintExMore();
  const radio = (name) => $(`input[name="${name}"]:checked`)?.value;
  const wantsOf = (el) => $$("input[value]:checked", el).map((i) => i.value).filter((v) => AMENITIES.some((a) => a.id === v));
  function savePrefs() {
    Object.assign(prefs, { wants: wantsOf($("#planWants")), exWants: wantsOf($("#explorePills")), exMore: moreOf(), rig: radio("rig"), exType: radio("exType") || "camps", fourwd: $("#fourwd").checked });
    store.set("cf-prefs", prefs); paintCars();
  }
  $("#rigs").addEventListener("change", () => { prefs.rig = radio("rig") || prefs.rig; store.set("cf-prefs", prefs); paintCars(); });
  // "Options" on the trip form folds away what you're towing, where you like to stay, must-haves and stops: one line says what's set
  function paintOptsSum() {
    const el = $("#planOptsSum"); if (!el) return;
    const COST_SHORT = { free: "free camps only", cheap: "free camps first", parks: "caravan parks", any: "anywhere to stay" };
    const bits = [rigLabel(radio("rig")), COST_SHORT[radio("cost")]];
    const w = wantsOf($("#planWants")); if (w.length) bits.push(w.map((x) => SHORT[x].toLowerCase()).join(", "));
    if ($("#fourwd").checked) bits.push("4WD tracks");
    try { if (viaStops.length) bits.push(`${viaStops.length} stop${viaStops.length > 1 ? "s" : ""} on the way`); } catch { /* not set up yet */ }
    const txt = bits.filter(Boolean).join(" · ");
    el.textContent = txt ? txt[0].toUpperCase() + txt.slice(1) : "";
  }
  ["change", "input"].forEach((ev) => $("#planForm").addEventListener(ev, () => paintOptsSum()));
  setTimeout(paintOptsSum, 0);
  $("#fourwd").checked = !!prefs.fourwd && isPro();
  $("#fourwd").addEventListener("change", () => {
    if ($("#fourwd").checked && !isPro()) { $("#fourwd").checked = false; showPaywall("fourwd", () => { $("#fourwd").checked = true; $("#fourwd").dispatchEvent(new Event("change")); }); return; } prefs.fourwd = $("#fourwd").checked; store.set("cf-prefs", prefs); if (prefs.fourwd && radio("rig") === "caravan") toast("4WD tracks: only take an off-road caravan or camper on these", 4000); });

  const nightsIn = $("#nights");
  function setNights(n) {
    n = Math.max(0, Math.min(120, n));
    nightsIn.value = n; $("#nightsOut").textContent = n;
    $("#nightsDown").disabled = n === 0; $("#nightsUp").disabled = n === 120;
    $("#nightsHelp").textContent = n === 0 ? "Straight through, no overnight stops" : `One camp for each night, ${n + 1} days of driving`;
  }
  $("#nightsDown").addEventListener("click", () => { const b = +$("#backOut").textContent; setNights(+nightsIn.value - 1); if (b === +nightsIn.value + 1) setBack(b - 1); else retSum(); });
  $("#nightsUp").addEventListener("click", () => { const b = +$("#backOut").textContent; setNights(+nightsIn.value + 1); if (b === +nightsIn.value - 1) setBack(b + 1); else retSum(); });
  setNights(0);   // nights on the way always start at 0

  // ---- Return trips: nights there, nights at the destination, nights home, and which road home
  const isRet = () => !!$("#retTrip")?.checked;
  const retThere = () => +$("#thereOut").textContent || 0;
  const retBack = () => +$("#backOut").textContent || 0;
  function setThere(n) {
    n = Math.max(0, Math.min(30, n)); $("#thereOut").textContent = n;
    $("#thereDown").disabled = n === 0; $("#thereUp").disabled = n === 30;
    retSum();
  }
  function setBack(n) {
    n = Math.max(0, Math.min(120, n)); $("#backOut").textContent = n;
    $("#backDown").disabled = n === 0; $("#backUp").disabled = n === 120;
    retSum();
  }
  function retSum() {
    const ret = isRet();
    $("#retOpts").hidden = !ret;
    const out = +nightsIn.value, there = retThere(), back = retBack();
    const dest = $("#to").value.trim().split(",")[0] || "your destination";
    $("#nightsLabel").textContent = ret ? "Nights on the way there" : "Nights on the way";
    if (ret) $("#nightsHelp").textContent = out === 0 ? "Drive straight there" : `${out} camp${out > 1 ? "s" : ""} on the drive up`;
    else setNightsHelp(out);
    $("#thereLabel").textContent = `Nights at ${dest}`;
    $("#thereHelp").textContent = there === 0 ? "Turn straight around and head home" : there === 1 ? "One night there, then head home" : `${there} nights there, then head home`;
    $("#backHelp").textContent = back === 0 ? "Drive straight home" : `${back} camp${back > 1 ? "s" : ""} on the drive back`;
    const diff = radio("retWay") !== "same";
    $("#retWayHelp").textContent = diff ? "See new country on the way back. We'll find a sensible loop, or tell you if the same road is the only good way." : "Come home the way you went. Different camps each night.";
    const total = out + there + back;
    $("#retSum").textContent = `${total + 1} day${total ? "s" : ""} in total: ${out} night${out === 1 ? "" : "s"} going, ${there} at ${dest}, ${back} coming home`;
  }
  function setNightsHelp(n) { $("#nightsHelp").textContent = n === 0 ? "Straight through, no overnight stops" : `One camp for each night, ${n + 1} days of driving`; }
  $("#thereDown").addEventListener("click", () => setThere(retThere() - 1));
  $("#thereUp").addEventListener("click", () => setThere(retThere() + 1));
  $("#backDown").addEventListener("click", () => setBack(retBack() - 1));
  $("#backUp").addEventListener("click", () => setBack(retBack() + 1));
  $("#retWaySeg").addEventListener("change", () => { homePick = null; retSum(); });
  $("#tripType").addEventListener("change", retSum);
  $("#to").addEventListener("input", () => { if (isRet()) retSum(); });
  setThere(prefs.retThere ?? 1); setBack(0);
  if (prefs.retWay === "same") $("#retWaySeg input[value=same]").checked = true;
  (() => { const d = new Date(); $("#leaveDate").value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; })();
  const COST_HELP = { free: "Only free camps and rest areas.", cheap: "Free camps where there are good ones, paid camps and caravan parks where there aren't.", parks: "A caravan or holiday park every night, with prices and booking links.", any: "The best-rated place each night, free or paid." };
  const costHelp = () => { const h = $("#costHelp"); if (h) h.textContent = COST_HELP[radio("cost")] || ""; };
  $("#costSeg").addEventListener("change", costHelp); costHelp();
  $("#detourSeg").addEventListener("change", () => ($("#detourShown").textContent = (+radio("detour") / 1000) + " km"));

  // Panels only scroll up and down: if anything nudges one sideways, put it straight back
  ["#sheetScroll", "#detail"].forEach((sel) => { const el = $(sel); if (el) el.addEventListener("scroll", () => { if (el.scrollLeft) el.scrollLeft = 0; }, { passive: true }); });
  window.addEventListener("scroll", () => { if (window.scrollX || window.scrollY) window.scrollTo(0, 0); }, { passive: true });

  // "Use my location": asks permission, shows it's working, then fills in the actual place (e.g. "Bargara, QLD")
  const STATE_AB = { "Queensland": "QLD", "New South Wales": "NSW", "Victoria": "VIC", "Tasmania": "TAS", "South Australia": "SA", "Western Australia": "WA", "Northern Territory": "NT", "Australian Capital Territory": "ACT" };
  const myPlaceName = (p) => { const t = campDB.townNear?.(p.lat, p.lon); return t ? (t.d < 3000 ? t.name : `Near ${t.name}`) : "My location"; };
  async function whereIs(p) {
    // 1. Apple's own place names (iPhone app)  2. OpenStreetMap  3. the nearest town in the built-in list
    if (nativeGeocode) {
      try {
        const g = await nativeGeocode({ lat: p.lat, lon: p.lon }, 6000);
        const place = g.locality || g.sub || g.name;
        if (place) return `${place}${g.area ? ", " + (STATE_AB[g.area] || g.area) : ""}`;
      } catch { /* next */ }
    }
    if (!isOffline()) {
      try {
        const j = await fetchJSON(`https://photon.komoot.io/reverse?lat=${p.lat}&lon=${p.lon}&lang=en`, {}, 5000);
        const q = j.features?.[0]?.properties || {};
        const place = q.district || q.city || q.town || q.village || q.locality || q.name;
        if (place) return `${place}${q.state ? ", " + (STATE_AB[q.state] || q.state) : ""}`;
      } catch { /* next */ }
    }
    return myPlaceName(p);
  }
  let hereBusy = false;
  function locateFrom() {
    const f = $("#from"), b = $("#useHere");
    if (hereBusy) return;
    if (!navigator.geolocation) return toast("Location isn't available on this phone");
    hereBusy = true;
    const busy = (t) => { b.hidden = false; b.classList.add("busy"); b.disabled = true; b.innerHTML = `<span class="spinner"></span>${esc(t)}`; f.value = ""; f.placeholder = `${t}…`; f.classList.add("locating"); };
    const done = () => { hereBusy = false; b.disabled = false; b.classList.remove("busy"); b.textContent = "Use my location"; f.placeholder = "Starting from"; f.classList.remove("locating"); };
    const set = async (p) => { done(); fromFollowsMe(p); f.dispatchEvent(new Event("change")); };
    if (me && lastFixAt && Date.now() - lastFixAt < 5 * 60000) return set(me);   // a recent fix: no GPS wait
    busy("Finding you");
    let settled = false, tries = 0;
    const fail = (msg) => { if (settled) return; settled = true; clearTimeout(timer); done(); if (me) return set(me); toast(msg); };
    // long enough to cover the "Allow Camp Finder to use your location?" question
    const timer = setTimeout(() => fail("Couldn't get a GPS fix. Type your town instead, or try again outside."), 45000);
    const ask = () => navigator.geolocation.getCurrentPosition(
      (pos) => { if (settled) return; settled = true; clearTimeout(timer); onPosition(pos); store.set("cf-loc-ok", true); startTracking(); set(me); },
      (err) => {
        if (err && err.code === 1) return fail("Location is off for Camp Finder. Turn it on in iPhone Settings → Camp Finder → Location → While Using the App.");
        if (++tries < 3 && !settled) return setTimeout(ask, 1200);   // GPS still warming up: try again by itself
        fail("Couldn't find your location. Type your town instead.");
      },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 120000 }
    );
    ask();
  }
  // ✕ at the end of a box wipes what you typed
  document.addEventListener("click", (e) => {
    const b = e.target.closest(".clear-x"); if (!b) return;
    const inp = document.getElementById(b.dataset.clear); if (!inp) return;
    e.preventDefault(); inp.value = ""; delete inp.dataset.lat; delete inp.dataset.lon; delete inp.dataset.here;
    inp.dispatchEvent(new Event("input", { bubbles: true })); inp.focus();
  });
  // The start box says "My location" and follows you: a trip always starts from where you are when you plan it
  function fromFollowsMe(p) {
    const f = $("#from"); if (!p || !f) return;
    f.value = "My location"; f.classList.add("is-live");
    Object.assign(f.dataset, { live: "1", here: "1", lat: p.lat, lon: p.lon });
    $("#useHere").hidden = true;
    if (!f.dataset.town || hav([p.lat, p.lon], [+f.dataset.tlat || 0, +f.dataset.tlon || 0]) > 3000) {
      Object.assign(f.dataset, { tlat: p.lat, tlon: p.lon });
      whereIs(p).then((name) => { if (name && f.dataset.live === "1") f.dataset.town = name; }).catch(() => {});
    }
  }
  function unlive() { const f = $("#from"); delete f.dataset.live; delete f.dataset.town; f.classList.remove("is-live"); }
  function followFromIfEmpty() { const f = $("#from"); if (me && f && (!f.value.trim() || f.dataset.live === "1")) fromFollowsMe(me); }
  $("#useHere").addEventListener("click", locateFrom);
  $("#from").addEventListener("input", () => { const f = $("#from"); $("#useHere").hidden = !!f.value; delete f.dataset.here; delete f.dataset.live; f.classList.remove("is-live"); });
  $("#from").addEventListener("focus", () => { const f = $("#from"); if (f.dataset.live === "1") f.select(); });
  attachSuggest($("#from"), () => ($("#useHere").hidden = true));
  attachSuggest($("#to"));

  // ---------------------------------------------------------------- PLAN
  let plan = null;
  $("#planForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = $("#planMsg"), btn = $("#findBtn");
    msg.className = "msg"; btn.disabled = true;
    const pl = $("#planning"), steps = $$("#plSteps li");
    let stepNow = -1;
    const step = (n, frac) => {
      steps.forEach((li, k) => { li.classList.toggle("done", k < n); li.classList.toggle("now", k === n); });
      const p = Math.min(1, (n + (frac || 0)) / steps.length);
      $("#plFill").style.width = `${p * 100}%`; pl.querySelector(".pl-car").style.setProperty("--p", p);
      stepNow = n;
    };
    const say = (t) => {
      btn.innerHTML = `<span class="spinner"></span>${esc(t)}`;
      const m = /(\d+)%/.exec(t);
      if (/Finding/.test(t)) step(0); else if (/route|drive/i.test(t) && !/camp/i.test(t)) step(1);
      else if (/camp/i.test(t) && stepNow <= 2) step(2, m ? +m[1] / 100 : 0);
    };
    $("#planForm").hidden = true; pl.hidden = false; step(0); $("#sheetScroll").scrollTop = 0;
    try {
      savePrefs();
      const ret = isRet();
      const nights = ret ? +nightsIn.value + (retThere() > 0 ? 1 : 0) + retBack() : +nightsIn.value;
      const opts = { rig: radio("rig"), cost: radio("cost"), detour: +radio("detour"), wants: wantsOf($("#planWants")), refresh: 0, refreshStyle: "motel", bougie: false, leave: $("#leaveDate").value || "", ret, fourwd: $("#fourwd").checked,
        ...(ret ? { retOut: +nightsIn.value, retThere: retThere(), retBack: retBack(), retWay: radio("retWay") || "diff" } : {}) };
      if (ret) { prefs.retThere = opts.retThere; prefs.retBack = opts.retBack; prefs.retWay = opts.retWay; store.set("cf-prefs", prefs); }
      fourWD = opts.fourwd;
      if (fourWD && !trackKinds.size) showTracks(["beach", "sand", "4wd", "hard"]);
      say("Finding places");
      const [from, to] = await Promise.all([resolvePlace($("#from")), resolvePlace($("#to"))]);
      say("Planning the route");
      // return trip: out via your "there" stops, back via your "back" stops, finishing where you started
      const outV = viaStops.filter((v) => v.leg !== "back"), backV = viaStops.filter((v) => v.leg === "back");
      let route, home = null;
      if (opts.ret) {
        const out = await osrm([from, ...outV, to]);
        home = await homeRoute(from, to, out, backV, opts.retWay, say);
        route = joinRoutes(out, home.route);
        route._outLegs = (out.legs || []).length || 1;
      } else route = await osrm([from, ...viaStops, to]);
      say("Looking for camps");
      const data = await campsAlong(route, opts.detour, (t) => say(t.replace("Searching for camps along the route… ", "Looking for camps ")));
      if (opts.ret) { markTurn(data.line, route, to, route._outLegs); data.camps = perLeg(data.line, data.camps, opts.detour * 1.15); }
      if (opts.cost === "parks" || opts.cost === "any") {   // parks Google Maps knows about near each night's stop
        say("Looking for caravan parks");
        const n = Math.min(30, nights), pts = [];
        for (let k = 1; k <= n; k++) pts.push(pointAt(data.line, data.line.total * k / (n + 1)));
        const found = (await Promise.all(pts.map((pt) => soon(googleParksNear(pt.lat, pt.lon, 40000), 8000, [])))).flat();
        const uniq = [...new Map(found.map((g) => [g.id, g])).values()];
        const add = perLeg(data.line, mergeParks(data.camps, uniq), opts.detour * 1.15);
        data.camps = [...data.camps, ...add];
      }
      step(3);
      plan = makePlan({ from, to, route, nights, opts, data });
      plan.offline = data.offline;
      plan.stays = pendingStays || {}; pendingStays = null;
      if (home) { plan.home = { via: home.via || "", note: home.note || "", same: !home.via }; if (opts.retThere > 1 && !plan.stays[opts.retOut]) plan.stays[opts.retOut] = opts.retThere - 1; }
      msg.textContent = "";
      step(4); await sleep(animOn() ? 450 : 0);
      pl.hidden = true;
      showPlan();
    } catch (err) {
      pl.hidden = true; $("#planForm").hidden = false;
      console.warn("Trip planning failed:", err && (err.stack || err.message || err));
      msg.className = "msg is-error";
      msg.textContent = friendly(err);
    } finally { btn.disabled = false; btn.textContent = "Find camps"; }
  });

  // ---- Stay an extra night: plan.stays[i] = extra nights at night i's camp
  let pendingStays = null;
  const extraAt = (i) => Math.max(0, +(plan?.stays?.[i]) || 0);
  const extraBefore = (i) => { let n = 0; for (let k = 0; k < i; k++) n += extraAt(k); return n; };
  const totalDays = (p = plan) => p.nights + 1 + Object.values(p.stays || {}).reduce((a, n) => a + (+n || 0), 0);
  const dayNo = (i) => i + 1 + extraBefore(i);   // which day of the trip you drive leg i


  function nightKm(i) {
    const prevAlong = i === 0 ? 0 : (plan.picks[i - 1].camp?.along ?? plan.picks[i - 1].target);
    const here = plan.picks[i].camp?.along ?? plan.picks[i].target;
    return here - prevAlong;
  }
  const short = (s) => String(s).split(",")[0];

  // "5,862 km and 63 h of driving over 9 days · via the Nullarbor and Perth": long one-way trips say which way they go
  function tripMeta(p) {
    const days = totalDays(p);
    if (p._via == null) { p._via = ""; try { if (window.CFRoutes && !p.opts.ret && p.route.distance > 600000) p._via = CFRoutes.describe(p.line, p.from, p.to); } catch { /* just the numbers */ } }
    const words = days > 1 ? `${km(p.route.distance)} and ${hrs(p.route.duration)} of driving over ${days} days` : `${km(p.route.distance)} · ${hrs(p.route.duration)} drive`;
    return `${esc(words)}${p._via ? `<span class="trip-via">via ${esc(p._via)}</span>` : ""}`;
  }
  function showPlan() {
    const p = plan;
    $("#planForm").hidden = true; $("#results").hidden = false;
    $("#tripTitle").textContent = `${short(p.from.name)} to ${short(p.to.name)}${p.opts.ret ? " and back" : ""}`;
    // long trips with genuinely different ways across say so on the button
    let more = false;
    try { more = !p.opts.ret && !!window.CFRoutes && hav([p.from.lat, p.from.lon], [p.to.lat, p.to.lon]) > 800000 && CFRoutes.corridors(p.from, p.to).length > 1; } catch { /* plain label */ }
    $("#otherRouteHome").hidden = !p.opts.ret; $("#otherRoute").lastChild.textContent = p.opts.ret ? "Routes there" : more ? "Other ways to go" : "Route options";
    $("#otherRoute").closest(".other-route-row").hidden = hav([p.from.lat, p.from.lon], [p.to.lat, p.to.lon]) < 40000 && !p.opts.ret;
    $("#tripMeta").innerHTML = tripMeta(p);
    renderItinerary();
    renderBudget();
    renderTripExtras();
    const along = [...new Map(p.camps.map((c) => [c.id, c])).values()].sort((a, b) => a.along - b.along);
    $("#alongCount").textContent = along.length;
    $("#alongList").innerHTML = along.map((c) => `<li>${campCard(c)}</li>`).join("") || `<li class="empty">No camps within your detour distance. Try a longer detour.</li>`;
    $("#saveTrip").classList.remove("is-on"); $("#saveTrip span").textContent = "Save";
    $("#offlineTrip").classList.toggle("is-on", !!p.legs);
    const on = $("#tripOffline");
    on.hidden = !p.offline;
    on.innerHTML = p.offline ? `${icon("offline", "ic sm")}Showing your offline download. Camp details and saved directions work without signal; the map background needs signal.` : "";
    $("#sheetScroll").scrollTop = 0;
    drawPlan();
    planExtras(p);
  }

  // ---- Things to see on the way: popular sights near your route, pick the ones you want
  const POI_DETOUR = 50000;   // hand-picked sights up to 50 km off the route
  const seeIds = new Set();   // sights you've added to this trip
  const POIS = (window.CF_POIS || []).map(([name, lat, lon, emoji, blurb, star]) => ({ id: `poi:${name}`, name, lat, lon, emoji, blurb, star }));
  function poisAlong(p) {
    if (p._pois) return p._pois;
    const pad = 0.6, lats = p.line.pts.map((x) => x[0]), lons = p.line.pts.map((x) => x[1]);
    const bb = [minOf(lats) - pad, minOf(lons) - pad, maxOf(lats) + pad, maxOf(lons) + pad];
    const cand = POIS.filter((x) => x.lat >= bb[0] && x.lat <= bb[2] && x.lon >= bb[1] && x.lon <= bb[3]);
    // on a return trip a sight can be on the way there, the way back, or both (way-back ids end in "@back")
    const list = perLeg(p.line, cand, 400000, true).filter((x) => x.off <= POI_DETOUR || seeIds.has(x.id));
    for (const g of p._gpois || []) if (!list.some((x) => (x._leg || "") === (g._leg || "") && hav([x.lat, x.lon], [g.lat, g.lon]) < 2500)) list.push(g);
    list.sort((a, b) => a.along - b.along);
    return (p._pois = list);
  }
  const dayOfAlong = (p, along) => { for (let i = 0; i < p.picks.length; i++) { const a = p.picks[i].camp?.along ?? p.picks[i].target; if (along <= a) return i; } return p.picks.length; };
  function poiTeaserHtml(p) {
    const list = poisAlong(p); if (!list.length) return "";
    const picked = list.filter((x) => seeIds.has(x.id));
    const top = [...list].sort((a, b) => (b.star || 0) - (a.star || 0) || (b.count || 0) - (a.count || 0)).slice(0, 3);
    return `<li class="poi-teaser"><span class="pt-ic">${icon("star", "ic e")}</span><div><b>${picked.length ? `Seeing ${picked.length} thing${picked.length > 1 ? "s" : ""} on the way` : "Things to see on the way"}</b>
      <p>${picked.length ? picked.map((x) => esc(x.name)).slice(0, 3).join(", ") : `${top.map((x) => esc(x.name)).join(", ")}${list.length > 3 ? ` and ${list.length - 3} more` : ""}`}</p></div>
      <button type="button" class="btn" data-act="pois">${picked.length ? "Change" : "Pick"}</button></li>`;
  }
  function seeTodayLine(i) {
    if (!seeIds.size || !plan) return "";
    const today = poisAlong(plan).filter((x) => seeIds.has(x.id) && dayOfAlong(plan, x.along) === i);
    return today.length ? `<p class="see-line">See today: ${today.map((x) => `<button type="button" data-poi="${esc(x.id)}">${x.emoji} ${esc(x.name)}</button>`).join("")}</p>` : "";
  }
  // the most-reviewed attractions on Google Maps along the route (only when online with the key)
  async function googlePois(p) {
    if (!CFG.googleKey || !isPro() || p._gpois) return p._gpois || [];
    const centers = []; const step = Math.max(150000, p.line.total / 10);
    for (let a = 0; a <= p.line.total; a += step) centers.push(pointAt(p.line, a));
    const found = new Map();
    await Promise.all(centers.map(async (c) => {
      try {
        const j = await gfetch("https://places.googleapis.com/v1/places:searchNearby", {
          method: "POST", fieldMask: "places.id,places.displayName,places.location,places.rating,places.userRatingCount,places.editorialSummary,places.primaryTypeDisplayName,places.googleMapsUri",
          body: { includedTypes: ["tourist_attraction", "national_park", "beach", "hiking_area"], rankPreference: "POPULARITY", maxResultCount: 10, locationRestriction: { circle: { center: { latitude: c.lat, longitude: c.lon }, radius: 30000 } } },
        });
        for (const g of j.places || []) if ((g.userRatingCount || 0) >= 400 && (g.rating || 0) >= 4.3) found.set(g.id, g);
      } catch { /* skip this stretch */ }
    }));
    const out = [...found.values()].map((g) => ({ id: `g:${g.id}`, name: g.displayName?.text || "Attraction", lat: g.location.latitude, lon: g.location.longitude, emoji: "⭐",
      blurb: g.editorialSummary?.text || g.primaryTypeDisplayName?.text || "Popular with visitors", rating: g.rating, count: g.userRatingCount, uri: g.googleMapsUri, star: g.userRatingCount > 3000 ? 3 : 2 }));
    p._gpois = perLeg(p.line, out, 25000, true); p._pois = null;
    return p._gpois;
  }
  function openPois(focusId) {
    const p = plan; if (!p) return;
    const draft = new Set(seeIds);
    const row = (x) => {
      const day = dayOfAlong(p, x.along) + 1;
      const detour = x.off < 1500 ? "On your route" : `${km(x.off)} off route · about ${hrs((x.off * 2) / 22)} return`;
      return `<li class="poi-row${draft.has(x.id) ? " on" : ""}" id="row-${CSS.escape(x.id)}"><label>
        <input type="checkbox" value="${esc(x.id)}" ${draft.has(x.id) ? "checked" : ""}>
        <span class="pr-ic">${x.emoji}</span>
        <span class="pr-body"><b>${esc(x.name)}${x.star >= 3 ? ` <i class="must">Must see</i>` : ""}</b><small>${esc(x.blurb)}</small>
        <em>Day ${day} · ${detour}${x.rating ? ` · ★ ${x.rating.toFixed(1)} (${x.count.toLocaleString("en-AU")})` : ""}</em></span></label></li>`;
    };
    const draw = () => {
      const list = poisAlong(p);
      // return trip: two sections, so you can pick what to see going and what to see coming home
      const head = (t, sub) => `<li class="poi-head"><b>${t}</b><small>${sub}</small></li>`;
      const there = list.filter((x) => !x._leg), back = list.filter((x) => x._leg === "back");
      $("#poiList").innerHTML = (p.line.turn
        ? (there.length ? head(`On the way to ${esc(short(p.to.name))}`, `${there.length} sight${there.length > 1 ? "s" : ""}`) + there.map(row).join("") : "") +
          (back.length ? head(`On the way back to ${esc(short(p.from.name))}`, `${back.length} sight${back.length > 1 ? "s" : ""}`) + back.map(row).join("") : "")
        : list.map(row).join("")) || `<li class="empty">No well-known sights found near this route.</li>`;
      updateBtn();
    };
    const updateBtn = () => { const n = draft.size; $("#poiApply").textContent = n ? `Add ${n} to my trip` : seeIds.size ? "Remove all from my trip" : "Pick the ones you want to see"; $("#poiApply").disabled = !n && !seeIds.size; };
    showDetail(`<div class="d-pad" style="padding-top:22px"><h2 class="d-title">Things to see on the way</h2>
      <p class="d-kind">${p.line.turn ? "Pick what you want to see on the way there and on the way back. Sights on a road you drive both ways show in both lists." : "Popular sights near your route, in the order you'll pass them. Tick the ones you want and we'll route you past them."}</p>
      <p class="help" id="poiMore">${CFG.googleKey && isPro() ? `<span class="spinner"></span>Finding the most popular spots on Google…` : ""}</p>
      <ul class="poi-list" id="poiList"></ul>
      <div class="poi-bar"><button class="cta" type="button" id="poiApply">Pick the ones you want to see</button></div></div>`);
    draw();
    if (focusId) setTimeout(() => { const el = document.getElementById(`row-${CSS.escape(focusId)}`); el?.scrollIntoView({ block: "center" }); el?.classList.add("flash"); }, 60);
    $("#poiList").addEventListener("change", (e) => { const cb = e.target.closest("input[type=checkbox]"); if (!cb) return; cb.checked ? draft.add(cb.value) : draft.delete(cb.value); cb.closest(".poi-row").classList.toggle("on", cb.checked); updateBtn(); });
    if (CFG.googleKey && isPro()) googlePois(p).then((g) => { if (!$("#poiMore")) return; $("#poiMore").textContent = g.length ? `Includes ${g.length} of the most-reviewed spots on Google Maps.` : ""; draw(); }).catch(() => { if ($("#poiMore")) $("#poiMore").textContent = ""; });
    $("#poiApply").addEventListener("click", () => applySights(draft));
  }
  // re-plan the trip so it routes past the sights you picked
  function applySights(ids) {
    const p = plan; if (!p) return;
    const all = poisAlong(p);
    seeIds.clear(); ids.forEach((id) => seeIds.add(id));
    const chosen = all.filter((x) => seeIds.has(x.id)).slice(0, 10);
    // a few km away counts as on the way: no detour
    const keep = viaStops.filter((v) => !v.poi);
    const wasVia = new Set(viaStops.filter((v) => v.poi).map((v) => v.name + (v.leg || "")));
    const legAlong = (v) => (p.line.turn ? projectAll(p.line, v)[v.leg === "back" ? 1 : 0].along : project(p.line, v).along);
    const vias = [...keep.map((v) => ({ ...v, along: legAlong(v) })), ...chosen.filter((x) => x.off >= 1500 || wasVia.has(x.name + (x._leg || ""))).map((x) => ({ name: x.name, lat: x.lat, lon: x.lon, poi: true, leg: x._leg || "", along: x.along }))]
      .sort((a, b) => a.along - b.along).map(({ along, ...v }) => v);
    viaStops = vias; renderVia();
    closeDetail();
    toast(chosen.length ? `Adding ${chosen.length} sight${chosen.length > 1 ? "s" : ""} to your trip` : "Sights removed");
    $("#results").hidden = true; $("#planForm").hidden = false;
    $("#planForm").requestSubmit ? $("#planForm").requestSubmit() : $("#findBtn").click();
  }
  // One sight, opened straight from the map or the day it's on
  async function openPoi(id) {
    const p = plan?.line ? plan : null;
    const x = (p && poisAlong(p).find((q) => q.id === id)) || POIS.find((q) => q.id === String(id).replace(/@back$/, "")); if (!x) return p ? openPois() : null;
    const along = p ? x.along ?? project(p.line, x).along : 0, off = p ? x.off ?? project(p.line, x).off : 0;
    const day = p ? dayOfAlong(p, along) + 1 : 0, on = seeIds.has(x.id);
    const isl = islandAt(x.lat, x.lon);
    const detour = !p ? (isl ? `On ${isl.name}` : stateOf(x.lat, x.lon)) : off < 1500 ? "Right on your route" : `${km(off)} off your route · about ${hrs((off * 2) / 22)} there and back`;
    const learn = x.uri || `https://www.google.com/search?q=${encodeURIComponent(`${x.name} ${stateOf(x.lat, x.lon)}`)}`;
    const info = (window.CF_POI_INFO || {})[x.name] || {};
    const tips = poiTips(x, isl);
    const list = (title, items, cls) => items?.length ? `<h3 class="h2">${title}</h3><ul class="pd-list ${cls}">${items.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>` : "";
    showDetail(`<div class="poi-detail"><div class="pd-photo" id="pdPhoto"><span class="pd-emoji">${x.emoji}</span></div>
      <div class="d-pad" style="padding-top:14px">
        <h2 class="d-title">${esc(x.name)}${x.star >= 3 ? ` <i class="must">Must see</i>` : ""}</h2>
        <p class="d-kind">${p?.line.turn ? (x._leg === "back" ? "Way back · " : "Way there · ") : ""}${p ? `Day ${day} · ` : ""}${detour}${x.rating ? ` · ★ ${x.rating.toFixed(1)} on Google (${x.count.toLocaleString("en-AU")})` : ""}</p>
        <p class="pd-blurb">${esc(x.blurb || "")}</p>
        ${p ? `<div class="stop-actions">
          <button class="cta" type="button" id="pdToggle">${on ? "Remove from my trip" : "Add to my trip"}</button>
        </div>` : ""}
        <div class="stop-actions">
          <a class="btn line" href="https://maps.apple.com/?daddr=${x.lat},${x.lon}&dirflg=d&q=${encodeURIComponent(x.name)}" target="_blank" rel="noopener">${icon("nav")}Navigate</a>
          <a class="btn line" id="learnMore" href="${esc(learn)}" target="_blank" rel="noopener">${icon("search")}Learn more</a>
          ${p ? `<button class="btn line" type="button" id="pdAll">All sights</button>` : ""}
        </div>
        <h3 class="h2">About</h3>
        <p class="pd-about" id="pdAbout">${info.about ? esc(info.about) : `<span class="spinner"></span> Looking it up…`}</p>
        <p class="caveat" id="pdAboutSrc"></p>
        ${list("Things to do", info.todo || tips.todo, "todo")}
        ${list("What to bring", info.bring || tips.bring, "bring")}
        ${list("Good to know", [...(info.know || []), ...tips.know], "know")}
        <div id="rateBox"></div>
        <p class="caveat" id="pdCredit"></p>
      </div></div>`);
    if (window.innerWidth < 900) map.setView([x.lat, x.lon], Math.max(map.getZoom(), 10));
    $("#pdToggle")?.addEventListener("click", () => { const ids = new Set(seeIds); on ? ids.delete(x.id) : ids.add(x.id); applySights(ids); });
    $("#pdAll")?.addEventListener("click", () => openPois(x.id));
    const g = { id: `poi:${x.id}`, name: x.name, named: true, sight: true, lat: x.lat, lon: x.lon };
    // photos (a swipeable strip), Google rating and reviews, and a description
    soon(googlePhotos(g, 6), 10000, []).then(async (phs) => {
      if (!phs.length) phs = (await soon(photosNear(g), 9000, [])).slice(0, 6).map((p) => ({ src: p.thumb, href: p.page, credit: `${[p.by, p.lic].filter(Boolean).join(" · ") || "Wikimedia Commons"} · Wikimedia` }));
      const el = $("#pdPhoto"); if (!el || !phs.length || !el.isConnected) return;
      el.classList.add("pd-strip");
      el.innerHTML = phs.map((ph) => `<img src="${esc(ph.src)}" alt="" loading="lazy">`).join("");
      const goog = phs.some((ph) => / · Google$/.test(ph.credit));
      $("#pdCredit").textContent = `Photos: ${[...new Set(phs.map((ph) => ph.credit.replace(/ · (Google|Wikimedia)$/, "")))].slice(0, 3).join(", ")} · ${goog ? "Google" : "Wikimedia"}`;
      const gp = gPlace.get(g.id); if (gp) renderGoogleRating(g, gp);
    }).catch(() => {});
    if (!info.about) {
      const show = (txt, src) => { const el = $("#pdAbout"); if (!el || !el.isConnected) return; el.textContent = txt || x.blurb || ""; $("#pdAboutSrc").innerHTML = src || ""; };
      const fromGoogle = async () => { await soon(googlePhotos(g, 1), 9000, []); return gAbout.get(g.id) || ""; };
      const [wiki, goo] = await Promise.all([soon(wikiAbout(x), 9000, null), soon(fromGoogle(), 10000, "")]);
      if (wiki?.text && wiki.text.length > (goo || "").length) show(wiki.text, `From <a href="${esc(wiki.url)}" target="_blank" rel="noopener">Wikipedia</a> (CC BY-SA)`);
      else if (goo) show(goo, "From Google Maps");
      else show(x.blurb, "");
    }
  }
  // A short description from Wikipedia (kept on the phone for a month)
  async function wikiAbout(x) {
    const key = `cf-wiki:${x.name}`, have = store.get(key, null);
    if (have && Date.now() - have.t < 30 * 864e5) return have;
    const q = x.name.replace(/\(.*?\)/g, "").replace(/,.*$/, "").trim();
    const sj = await fetchJSON(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(`${q} ${stateName(stateOf(x.lat, x.lon))}`)}&srlimit=3&format=json&origin=*`, {}, 8000);
    const hit = (sj.query?.search || []).find((h) => q.toLowerCase().split(/\s+/).filter((w) => w.length > 3).some((w) => h.title.toLowerCase().includes(w)));
    if (!hit) { store.set(key, { t: Date.now(), text: "" }); return null; }
    const sm = await fetchJSON(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(hit.title.replace(/ /g, "_"))}`, {}, 8000);
    const out = { t: Date.now(), text: (sm.extract || "").slice(0, 900), url: sm.content_urls?.mobile?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(hit.title)}` };
    store.set(key, out); return out;
  }
  const stateName = (st) => ({ QLD: "Queensland", NSW: "New South Wales", VIC: "Victoria", TAS: "Tasmania", SA: "South Australia", WA: "Western Australia", NT: "Northern Territory" })[st] || "Australia";
  // What to do, bring and know, worked out from the kind of place it is
  function poiTips(x, isl) {
    const t = `${x.name} ${x.blurb || ""} ${x.emoji}`.toLowerCase(), todo = [], bring = [], know = [];
    const has = (re) => re.test(t);
    if (has(/lake|creek|pool|waterhole|swim|springs|lagoon|💧|🫧/)) { todo.push("Have a swim"); bring.push("Swimmers and a towel"); know.push("Check for signs about crocodiles, depth and water quality before swimming"); }
    if (has(/beach|🏖️|🌊|surf/)) { todo.push("Walk the beach"); bring.push("Sunscreen, hat and water"); know.push("Swim between the flags where there are patrols"); }
    if (has(/gorge|falls|waterfall|walk|track|trail|🥾|🏞️/)) { todo.push("Do one of the walks"); bring.push("Good walking shoes"); bring.push("Plenty of water"); }
    if (has(/lookout|view|headland|🌄|🌅|sunset|sunrise/)) { todo.push("Catch the view at sunrise or sunset"); bring.push("Camera"); }
    if (has(/lighthouse|🗼/)) { todo.push("Walk up to the lighthouse"); bring.push("Binoculars for whales and dolphins"); }
    if (has(/wreck|🚢|🤿|snorkel|reef|🐠/)) { todo.push("Snorkel or photograph it"); bring.push("Snorkel gear"); }
    if (has(/dune|sand|desert|🏜️/)) { todo.push("Climb the dunes"); bring.push("Water, a hat and sunglasses"); know.push("Sand gets very hot in the middle of the day"); }
    if (has(/whale|🐋|dolphin|🐬|turtle|🐢|croc|🐊|bird|wildlife/)) { todo.push("Look out for wildlife"); bring.push("Binoculars"); }
    if (has(/rock art|art|cultural|museum|history|historic|🏰|🗿/)) { todo.push("Learn the history"); know.push("Respect cultural sites: look, don't touch"); }
    if (has(/pub|hotel|🍺|winery|🍷|bakery|🥧/)) { todo.push("Stop for a drink or a feed"); }
    if (has(/4wd|four.?wheel|sand track/)) know.push("4WD access only");
    if (isl?.fourWD) { know.push(`On ${isl.name}: 4WD only, with a vehicle access permit`); bring.push("Recovery gear and a tyre deflator"); }
    if (has(/rainforest|daintree|🌳|🌿/)) bring.push("Insect repellent");
    if (!todo.length) todo.push("Stop, look around and take some photos");
    if (!bring.length) bring.push("Water, hat and sunscreen");
    return { todo: [...new Set(todo)].slice(0, 4), bring: [...new Set(bring)].slice(0, 4), know: [...new Set(know)].slice(0, 3) };
  }

  // ---- Arrive before dark: sunset at each night's camp and the time to leave by
  const TOWING_SLOW = 1.12; // towing is a bit slower than the car-only drive times
  function legSeconds(i) {
    const p = plan, dist = nightKm(i);
    const base = p.route.distance ? p.route.duration * dist / p.route.distance : dist / 22;
    const drive = base * (towing(p.opts.rig) ? TOWING_SLOW : 1);
    return drive + Math.floor(drive / 7200) * 900; // a 15 minute break every 2 hours
  }
  function daylightLine(i, at) {
    if (!at || !window.CFGeo) return "";
    const d = new Date(); d.setDate(d.getDate() + dayOffset(plan) + i + extraBefore(i)); d.setHours(12, 0, 0, 0);
    const sunset = sunTimes(at.lat, at.lon, d);
    if (!isFinite(sunset)) return "";
    const secs = legSeconds(i);
    const leaveBy = new Date(sunset.getTime() - 45 * 60000 - secs * 1000);
    const startPt = i === 0 ? plan.from : (plan.picks[i - 1].camp || pointAt(plan.line, plan.picks[i - 1].target));
    const leaveMin = CFGeo.localMinutes(sunset, at.lat, at.lon) - 45 - secs / 60; // minutes after midnight
    const tooLong = secs > 10 * 3600 || leaveMin < 6 * 60;
    return `<p class="daylight${tooLong ? " long" : ""}">${icon("sun", "ic e")} Sunset ${CFGeo.localTime(sunset, at.lat, at.lon)} at camp · ${hrs(secs)} with breaks · <b>${tooLong ? "Long day: consider an extra night" : `Leave by ${CFGeo.localTime(leaveBy, startPt.lat, startPt.lon)}`}</b></p>`;
  }

  // ---- Fuel check: is there any stretch longer than your range?
  function fuelGaps(p) {
    if (p._gaps) return p._gaps;
    const found = new Map();
    for (let a = 0; a <= p.line.total; a += 40000) for (const st of (campDB.fuelIn ? campDB.fuelIn(pointAt(p.line, a), 32000) : [])) found.set(st.id || `${st.lat},${st.lon}`, st);
    (p.fuel || []).forEach((fs) => (fs.options || []).forEach((o) => found.set(o.id, o)));
    const list = perLeg(p.line, [...found.values()], 5000).sort((a, b) => a.along - b.along);
    // nearby stations count as one stop
    const stations = []; for (const st of list) if (!stations.length || st.along - stations.at(-1).along > 1500) stations.push(st);
    const pts = [{ along: 0, name: short(p.from.name), start: true }, ...stations, { along: p.line.total, name: short(p.to.name), end: true }];
    const gaps = [];
    for (let k = 1; k < pts.length; k++) gaps.push({ from: pts[k - 1], to: pts[k], len: pts[k].along - pts[k - 1].along });
    const worst = gaps.reduce((a, g) => (g.len > (a?.len || 0) ? g : a), null);
    return (p._gaps = { stations, gaps, worst, known: stations.length > 0 || p.line.total < 150000 });
  }
  function fuelCheckHtml(p) {
    const range = rangeKm(p.opts.rig) * 1000;
    if (!isFinite(range)) return "";
    const g = fuelGaps(p); if (!g.worst) return "";
    const tow = towing(p.opts.rig) && settings.tow ? " towing" : "";
    const where = `${esc(short(g.worst.from.name || "fuel"))} → ${esc(short(g.worst.to.name || "fuel"))}`;
    if (!g.known) return `<li class="fuel-check warn"><span class="fck-ic">${icon("fuel", "ic e")}</span><div><b>Fuel check</b><p>We don't know the fuel stations on this route. Fill up whenever you can and carry spare fuel.</p></div></li>`;
    if (g.worst.len > range) {
      const per100 = settings.use * (towing(p.opts.rig) ? 1 + settings.tow / 100 : 1);
      const spare = Math.ceil(((g.worst.len - range) / 1000 + 50) * per100 / 100);
      return `<li class="fuel-check bad"><span class="fck-ic">${icon("fuel", "ic e")}</span><div><b>Fuel warning: you can't make it on one tank</b><p>${km(g.worst.len)} with no fuel (${where}). Your range${tow} is about ${km(range)}. Carry at least <b>${spare} L</b> spare (${Math.ceil(spare / 20)} × 20 L jerry can${spare > 20 ? "s" : ""}) and fill up before this stretch.</p></div></li>`;
    }
    if (g.worst.len > range * 0.75) return `<li class="fuel-check warn"><span class="fck-ic">${icon("fuel", "ic e")}</span><div><b>Fuel check: tight</b><p>Longest stretch without fuel is ${km(g.worst.len)} (${where}). Your range${tow} is about ${km(range)}. Fill up at every chance before it.</p></div></li>`;
    return `<li class="fuel-check ok"><span class="fck-ic">${icon("fuel", "ic e")}</span><div><b>Fuel check: looks OK</b><p>Longest stretch without fuel is ${km(g.worst.len)} (${where}). Your range${tow} is about ${km(range)}. Based on the servos we know about, so fill up when you can.</p></div></li>`;
  }
  // stations that are the last fuel before a long stretch (used for alerts on the road)
  function lastFuelList(p) {
    const g = fuelGaps(p), out = [];
    for (const gap of g.gaps) if (gap.len >= 150000 && !gap.from.start) out.push({ name: gap.from.name, lat: gap.from.lat, lon: gap.from.lon, gapKm: Math.round(gap.len / 1000), next: short(gap.to.name || "") });
    return out.slice(0, 40);
  }

  function turnText(p) {
    const home = short(p.from.name), h = p.home;
    if (!h) return `Turn around and head home to ${home}`;
    if (h.via) return `Head home to ${home} a different way, via ${h.via}`;
    return h.note || `Head home to ${home} the same way`;
  }
  // ---- the night list: short lines, with the detail one tap away
  const dayWarnKm = (m) => { const k = m / 1000; return k > rangeKm() && !(plan?.fuel || []).length ? ` · <span class="leg-warn">plan a fuel stop</span>` : settings.maxKm && k > settings.maxKm ? ` · <span class="leg-warn">long day</span>` : ""; };
  const dayWarn = (i) => dayWarnKm(nightKm(i));
  const wxShort = (i) => { const w = plan?.weather?.[i]; if (!w) return ""; const [e, t] = WX[w.code] || ["🌡️", ""]; return ` · <span class="wx-s" title="${esc(t)}">${e} ${Math.round(w.max)}°</span>`; };
  // the price in words, the same rules as the price sign on a camp card
  function priceText(c) {
    if (c.cost === "free") return c.donation ? "Free, donations welcome" : "Free";
    const f = campFee(c);
    if (f.v > 0) return `${f.known ? "" : "~"}${money(Math.round(f.v))}`;
    return "Price not recorded";
  }
  function nightMeta(i, c) {
    const bits = [priceText(c)];
    if (c.closed) bits.unshift(`<span class="bad">Closed</span>`);
    if (c.park) bits.push("permit needed");
    const n = 1 + extraAt(i); if (n > 1) bits.push(`${n} nights here`);
    return bits.map((b) => `<span class="nb">${b}</span>`).join(" · ");
  }
  // One night's panel (from its Change button): the day's drive, the camp, other camps near it, how many nights, directions
  function openNight(i) {
    const p = plan, pk = p?.picks[i]; if (!pk) return;
    const c = pk.camp, at = c || pointAt(p.line, pk.target);
    const most = pk.turnPick ? 30 : 7, cap = Math.min(most, (c && maxStayDays(c)) || most), n = 1 + extraAt(i);
    showDetail(`<div class="d-pad night-panel" style="padding-top:22px">
      <p class="d-kind">Night ${i + 1} · Day ${dayNo(i)}: ${km(nightKm(i))}${legExtra(nightKm(i))}${weatherChip(i)}</p>
      <h2 class="d-title">${c ? esc(c.name) : "No camp found yet"}</h2>
      ${c ? `<p class="help">${esc(metaLine(c))} · ${nightMeta(i, c)}</p>` : ""}
      ${daylightLine(i, at)}${seeTodayLine(i)}
      ${pk.warn ? `<p class="note">${esc(pk.warn)}</p>` : ""}
      ${c ? `<div class="d-actions np-acts"><button class="cta" type="button" data-act="campopen" data-id="${esc(c.id)}">See this camp</button><a class="btn" href="${navUrl(c, "apple")}" target="_blank" rel="noopener">${icon("nav")}Navigate</a></div>` : ""}
      ${pk.alts.length ? `<h3 class="h2">Other camps near here</h3><ul class="list np-alts">${pk.alts.map((a) => `<li class="alt">${campCard(a)}<button class="btn" data-act="swap" data-i="${i}" data-id="${esc(a.id)}" type="button">${icon("swap")}Stay here instead</button></li>`).join("")}</ul>` : ""}
      ${c ? `<h3 class="h2" id="npNightsH">Nights here</h3>
        <div class="stay-row np-stay" role="group" aria-labelledby="npNightsH"><span><b>${n} night${n > 1 ? "s" : ""}</b>${n > 1 ? ` · ${n - 1} rest day${n > 2 ? "s" : ""}` : ""}</span>
          <button type="button" class="st-step" data-act="stay" data-i="${i}" data-d="-1" aria-label="One night fewer"${n <= 1 ? " disabled" : ""}>−</button>
          <button type="button" class="st-step" data-act="stay" data-i="${i}" data-d="1" aria-label="One more night"${n >= cap ? " disabled" : ""}>+</button></div>` : ""}
      <button class="btn line np-leg" type="button" data-act="leg" data-i="${i}">${icon("route")}Directions for day ${dayNo(i)}</button>
    </div>`);
  }
  function swapCamp(i, id) {
    const pk = plan?.picks[i], alt = pk?.alts.find((c) => c.id === id); if (!alt) return;
    pk.alts = [pk.camp, ...pk.alts.filter((c) => c.id !== alt.id)].filter(Boolean);
    pk.camp = alt; pk.warn = "";
    if (plan.legs) { plan.legs[i] = null; plan.legs[i + 1] = null; } // saved directions were to the old camp
    showPlan(); toast(`Night ${i + 1}: ${alt.name}`);
    if ($("#detailBody .night-panel")) openNight(i);
  }
  function changeStay(i, d) {
    const n = Math.max(0, Math.min(plan.picks[i]?.turnPick ? 29 : 6, extraAt(i) + d));
    plan.stays = { ...(plan.stays || {}) }; if (n) plan.stays[i] = n; else delete plan.stays[i];
    $("#tripMeta").innerHTML = tripMeta(plan);
    renderItinerary(); renderBudget(); loadWeather(plan).then(() => renderItinerary()).catch(() => {});
    toast(`Night ${i + 1}: ${n + 1} night${n ? "s" : ""} here`);
    if ($("#detailBody .night-panel")) openNight(i);
  }

  function renderItinerary() {
    const p = plan; if (!p) return;
    const stops = [];
    const fuel = [...(p.fuel || [])];
    const ferries = (p.route?.ferries || []).map((f) => ({ f, along: project(p.line, f.from).along })).sort((a, b) => a.along - b.along);
    const bargeRow = ({ f }) => `<li class="stop barge"><div class="plate barge" aria-hidden="true">${icon("boat", "ic e")}</div><div class="stop-body"><div class="stop-place">${f.back ? "Barge back" : "Catch the barge"}: ${esc(f.from.name.replace(/ barge$/i, ""))}</div>
      <p class="help">${esc(f.who)} to ${esc(f.to.name)} · ${f.mins >= 120 ? `about ${Math.round(f.mins / 60)} h` : `about ${f.mins} min`} · ${esc(f.book)}</p>
      <div class="stop-actions"><a class="btn" href="${esc(f.url)}" target="_blank" rel="noopener">${/no booking/i.test(f.book) ? "Times and fares" : "Book the barge"}</a><button class="btn line" type="button" data-act="barge" data-k="${p.route.ferries.indexOf(f)}">More</button></div></div></li>`;
    const fuelUpTo = (along) => { while (fuel.length && fuel[0].along <= along) stops.push(fuelStopHtml(fuel.shift())); while (ferries.length && ferries[0].along <= along) stops.push(bargeRow(ferries.shift())); };
    stops.push(`<li class="stop"><div class="plate start" aria-hidden="true"></div><div class="stop-body"><div class="stop-place">${esc(short(p.from.name))}</div></div></li>`);
    let turned = !p.line.turn;
    p.picks.forEach((pk, i) => {
      if (!turned && (pk.camp?.along ?? pk.target) > p.line.turn + 2000) {
        turned = true;
        stops.push(`<li class="stop turn"><div class="plate turn" aria-hidden="true">↩</div><div class="stop-body"><div class="stop-place">${esc(short(p.to.name))}</div><p class="help">${esc(turnText(p))}</p></div></li>`);
      }
      fuelUpTo(pk.camp?.along ?? pk.target);
      const leg = `<p class="stop-leg">Day ${dayNo(i)}: ${km(nightKm(i))}${legExtra(nightKm(i))}${weatherChip(i)}</p>${daylightLine(i, pk.camp || pointAt(p.line, pk.target))}${seeTodayLine(i)}`;
      if (pk.refresh) { stops.push(refreshStopHtml(pk, i, leg)); return; }
      // one row per night: where you'll sleep, then the day's drive, the price and the weather, and one Change button
      // (the day's details, other camps near it and extra nights are in the panel Change opens)
      const drive = `<span class="nb">${km(nightKm(i))}</span>${dayWarn(i)}`;
      const change = `<button type="button" class="btn line ng-change" data-act="night" data-i="${i}" aria-label="Change night ${i + 1}">Change</button>`;
      if (!pk.camp) {
        stops.push(`<li class="stop night"><div class="plate" aria-hidden="true">${i + 1}</div><div class="stop-body"><span class="sr">Night ${i + 1}: </span><b class="ng-name">No camp found yet</b><span class="ng-meta">${drive}${wxShort(i)}</span>${pk.warn ? `<p class="note">${esc(pk.warn)}</p>` : ""}</div>${change}</li>`);
        return;
      }
      stops.push(`<li class="stop night"><div class="plate" aria-hidden="true">${i + 1}</div><div class="stop-body">
        <button type="button" class="ng-open" data-act="campopen" data-id="${esc(pk.camp.id)}"><span class="sr">Night ${i + 1}: </span><b class="ng-name">${esc(pk.camp.name)}</b><span class="ng-meta">${drive} · ${nightMeta(i, pk.camp)}${wxShort(i)}</span></button>
        ${pk.warn ? `<p class="note">${esc(pk.warn)}</p>` : ""}
      </div>${change}</li>`);
    });
    const lastAlong = p.picks.at(-1)?.camp?.along ?? p.picks.at(-1)?.target ?? 0;
    fuelUpTo(p.line.total);
    const lastKm = p.line.total - lastAlong;
    stops.push(`<li class="stop end-row"><div class="plate end" aria-hidden="true"></div><div class="stop-body"><b class="ng-name">${esc(short((p.opts.ret ? p.from : p.to).name))}${p.opts.ret ? " (home)" : ""}</b><span class="ng-meta">Day ${totalDays(p)} · ${km(lastKm)} to go${dayWarnKm(lastKm)}</span>${seeTodayLine(p.nights)}</div></li>`);
    // a fuel stretch you can't cover stays in view above the nights; things to see and "fuel looks OK" go in Trip details
    const see = [], warn = [];
    if (p.route.distance > 60000) { const pt = poiTeaserHtml(p); if (pt) see.push(pt); }
    if (p.fuelState === "done") { const fc = fuelCheckHtml(p); if (fc && !/fuel-check ok/.test(fc)) warn.push(fc); else if (fc && p.route.distance > 300000) see.push(fc); }
    if (p.fuelState === "loading") stops.splice(1, 0, `<li class="stop fuel-wait"><div class="plate fuel" aria-hidden="true">${icon("fuel")}</div><div class="stop-body"><p class="help"><span class="spinner"></span>Working out where you'll need fuel</p></div></li>`);
    $("#tripFuelWarn").innerHTML = warn.join("");
    $("#tripSee").innerHTML = see.join("");
    $("#nightList").innerHTML = stops.join("");
    cardPhotos();
  }


  function drawPlan() {
    tripLayer.clearLayers(); legLayer.clearLayers();
    const p = plan; if (!p) return;
    L.polyline(p.line.pts, { color: "#ffffff", weight: 10, opacity: .95, smoothFactor: 1.6, interactive: false }).addTo(tripLayer);
    const line = L.polyline(p.line.pts, { color: ROUTE_GREEN, weight: 6, opacity: 1, smoothFactor: 1.6, interactive: false }).addTo(tripLayer);
    L.marker([p.from.lat, p.from.lon], { icon: divIcon(`<div class="mk-start"></div>`, [18, 18]), interactive: false, keyboard: false }).addTo(tripLayer);
    L.marker([p.to.lat, p.to.lon], { icon: divIcon(`<div class="mk-end"></div>`, [18, 18]), interactive: false, keyboard: false }).addTo(tripLayer);
    const pickIds = new Set(p.picks.map((x) => x.camp?.id));
    const drawn = new Set(), others = [];
    for (const c of p.camps) if (!pickIds.has(c.id) && !drawn.has(c.id)) { drawn.add(c.id); others.push(campMarker(c)); }
    // the other camps along the way, each as its own dot (canvas-drawn, so long trips stay smooth)
    others.forEach((m) => m.addTo(tripLayer));
    for (const f of p.route?.ferries || []) {
      L.polyline([[f.from.lat, f.from.lon], [f.to.lat, f.to.lon]], { color: "#1D7FB8", weight: 5, opacity: .95, dashArray: "8 9" }).addTo(tripLayer);
      const bm = L.marker([f.from.lat, f.from.lon], { icon: divIcon(`<div class="mk-barge" title="Catch the barge">${icon("boat", "ic e")}</div>`, [34, 34]), title: `Barge: ${f.name}`, zIndexOffset: 1500 });
      bm.on("click", () => openBarge(f)); bm.addTo(tripLayer);
    }
    p.picks.forEach((pk, i) => { if (pk.camp) campMarker(pk.camp, { night: true, label: String(i + 1) }).addTo(tripLayer); });
    for (const poi of poisAlong(p).slice(0, 40)) {
      const m = L.marker([poi.lat, poi.lon], { icon: divIcon(`<div class="mk-poi${seeIds.has(poi.id) ? " on" : ""}">${poi.emoji}</div>`, [30, 30]), title: poi.name, zIndexOffset: 500 });
      m.on("click", () => openPoi(poi.id)); m.addTo(tripLayer);
    }
    map.fitBounds(line.getBounds(), fitPad());
    try { if (journey) drawTravelled(); } catch { /* journey not set up yet while the app starts */ }
  }

  // taps on the trip: the night list, the warnings above it, Trip details, and the night panel
  function tripAct(e) {
    const b = e.target.closest("[data-act]"), act = b?.dataset.act;
    if (act === "swap") { swapCamp(+b.dataset.i, b.dataset.id); return; }
    if (act === "stay") { changeStay(+b.dataset.i, +b.dataset.d); return; }
    if (act === "night") { openNight(+b.dataset.i); return; }
    if (act === "campopen") { openDetail(findCamp(b.dataset.id)); return; }
    if (act === "leg") { showLeg(+b.dataset.i); return; }
    if (act === "barge") { const f = plan.route.ferries?.[+b.dataset.k]; if (f) openBarge(f); return; }
    if (act === "pois") { openPois(); return; }
    if (b?.dataset.poi) { openPoi(b.dataset.poi); return; }
    if (act === "fuelpick") { const fs = plan.fuel[+b.dataset.f]; const o = fs.options.find((x) => x.id === b.dataset.id); fs.options = [o, ...fs.options.filter((x) => x !== o)]; renderItinerary(); renderBudget(); return; }
    if (act === "staypick") { const pk = plan.picks[+b.dataset.i]; const o = pk.refresh.options.find((x) => x.id === b.dataset.id); pk.refresh.options = [o, ...pk.refresh.options.filter((x) => x !== o)]; renderItinerary(); renderBudget(); return; }
    if (act === "camphere") { const pk = plan.picks[+b.dataset.i]; pk.refresh = null; renderItinerary(); renderBudget(); toast(`Night ${+b.dataset.i + 1}: camping instead`); return; }
    const card = e.target.closest(".camp-card");
    if (card) openDetail(findCamp(card.dataset.id));
  }
  ["#nightList", "#tripFuelWarn", "#tripSee"].forEach((sel) => $(sel).addEventListener("click", tripAct));
  $("#detailBody").addEventListener("click", (e) => { if (e.target.closest(".night-panel")) tripAct(e); });
  $("#alongList").addEventListener("click", (e) => { const card = e.target.closest(".camp-card"); if (card) openDetail(findCamp(card.dataset.id)); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDetail(); });
  function findCamp(id) {
    return (plan?.camps || []).find((c) => c.id === id) || exploreCamps.find((c) => c.id === id) || store.get("cf-camps", []).find((c) => c.id === id) || userCamps().find((c) => c.id === id);
  }
  // ---- Route options: the main ways to go. Long trips get the genuinely different ways across the country (routes.js:
  // Bundaberg to Exmouth across the top, through the centre or along the bottom), shorter ones the ways through other
  // towns. Shown on a little map as they're found; pick one and the trip is re-planned through its towns.
  let homePick = null;   // a chosen road home: { name, pts: [{name, lat, lon}], key } or { fastest: true } (older: { name, lat, lon })
  const homePickPts = () => homePick?.pts || (homePick?.lat != null ? [{ name: homePick.name, lat: homePick.lat, lon: homePick.lon }] : []);
  function routeNow(home) {
    if (home) return { key: homePick?.fastest ? "" : homePick?.key ?? homePick?.name ?? "", pts: homePickPts() };
    const alt = viaStops.filter((v) => v.alt);
    return { key: alt.length ? alt[0].rk ?? alt.map((v) => v.name).join(" · ") : "", pts: alt.map(({ name, lat, lon }) => ({ name, lat, lon })) };
  }
  // A small map of the options: Australia's outline and each way in its own colour, numbered as in the list
  function routeMap(list, a, b, sel, colour) {
    const C = window.CFRecap?.COAST, T = window.CFRecap?.TAS, R = Math.PI / 180;
    const lines = list.map((o) => { const st = Math.max(2000, o.line.total / 240), pts = sample(o.line, st); return pts; });
    let s = Math.min(a.lat, b.lat), n = Math.max(a.lat, b.lat), w = Math.min(a.lon, b.lon), e = Math.max(a.lon, b.lon);
    for (const l of lines) for (const [la, lo] of l) { if (la < s) s = la; if (la > n) n = la; if (lo < w) w = lo; if (lo > e) e = lo; }
    const k = Math.cos((s + n) / 2 * R), pad = Math.max(n - s, (e - w) * k) * 0.09 + 0.15;
    s -= pad; n += pad; w -= pad / k; e += pad / k;
    const ratio = (n - s) / ((e - w) * k);   // keep it a sensible shape: not a sliver, not a tower
    if (ratio < 0.56) { const add = ((e - w) * k * 0.56 - (n - s)) / 2; s -= add; n += add; }
    else if (ratio > 0.95) { const add = ((n - s) / 0.95 / k - (e - w)) / 2; w -= add; e += add; }
    const W = 600, H = Math.round(W * (n - s) / ((e - w) * k));
    const X = (lo) => ((lo - w) / (e - w) * W).toFixed(1), Y = (la) => ((n - la) / (n - s) * H).toFixed(1);
    const pl = (pts) => pts.map(([la, lo]) => `${X(lo)},${Y(la)}`).join(" ");
    const land = [C, T].filter(Boolean).map((sh) => `<polygon class="ro-land" points="${sh.map(([lo, la]) => `${X(lo)},${Y(la)}`).join(" ")}"/>`).join("");
    const order = list.map((_, i) => i).sort((x, y) => (x === sel) - (y === sel));   // the one you're looking at on top
    const paths = order.map((i) => `<polyline class="ro-case" points="${pl(lines[i])}"/><polyline class="ro-line${i === sel ? " is-sel" : ""}" style="stroke:var(--r${colour(list[i])})" points="${pl(lines[i])}"/>`).join("");
    // each number sits on the part of its line furthest from the others
    const badges = list.length < 2 ? "" : order.map((i) => {
      const others = lines.filter((_, j) => j !== i).flat();
      let best = lines[i][Math.floor(lines[i].length / 2)], bd = -1;
      for (let q = 2; q < lines[i].length - 2; q += 2) {
        const p = lines[i][q]; let m = Infinity;
        for (const o of others) { const d = (o[0] - p[0]) ** 2 + ((o[1] - p[1]) * k) ** 2; if (d < m) m = d; }
        if (m > bd) { bd = m; best = p; }
      }
      return `<g class="ro-badge" transform="translate(${X(best[1])} ${Y(best[0])})"><circle r="15" style="fill:var(--r${colour(list[i])})"/><text dy="6">${i + 1}</text></g>`;
    }).join("");
    return `<svg class="ro-map${sel >= 0 ? " has-sel" : ""}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Map of the ways to go">${land}${paths}<circle class="ro-a" cx="${X(a.lon)}" cy="${Y(a.lat)}" r="9"/><circle class="ro-b" cx="${X(b.lon)}" cy="${Y(b.lat)}" r="9"/>${badges}</svg>`;
  }
  let routeOptsRun = 0;
  async function openRouteOptions(leg) {
    if (!plan) return;
    const p = plan, home = leg === "home", run = ++routeOptsRun;
    const a = home ? p.to : p.from, b = home ? p.from : p.to;
    const mine = viaStops.filter((v) => !v.alt && (home ? v.leg === "back" : v.leg !== "back"));
    const head = home ? "Routes home" : "Route options", there = home ? " home" : "";
    showDetail(`<div class="d-pad" data-ro="${run}"><h2 class="d-title">${head}</h2><p class="d-kind">Finding the main ways to go${there}…</p><p class="msg"><span class="spinner"></span></p></div>`);
    const now = routeNow(home), colours = new Map();
    // the way the trip goes now (for a return trip, the half you're choosing), to mark it Current in the list
    const nowLine = (() => {
      const L = p.line; if (!L?.pts?.length) return null;
      if (!L.turn) return L;
      const lo = home ? L.turn : 0, hi = home ? L.total : L.turn, idx = [];
      L.cum.forEach((c, i) => { if (c >= lo && c <= hi) idx.push(i); });
      if (idx.length < 2) return null;
      return { pts: idx.map((i) => L.pts[i]), cum: idx.map((i) => L.cum[i] - L.cum[idx[0]]), total: L.cum[idx[idx.length - 1]] - L.cum[idx[0]] };
    })();
    const sameAsNow = new Map();
    const markNow = (l) => {
      if (!nowLine || !window.CFRoutes || l.length < 2) return l;
      let best = null, bs = 0.75;
      for (const o of l) {
        if (!sameAsNow.has(o.key)) sameAsNow.set(o.key, Math.min(CFRoutes.share(o.line, nowLine), CFRoutes.share(nowLine, o.line)));
        if (sameAsNow.get(o.key) > bs) { bs = sameAsNow.get(o.key); best = o; }
      }
      if (best) l.forEach((o) => { o.cur = o === best; });
      return l;
    };
    const colour = (o) => { if (!colours.has(o.key)) colours.set(o.key, colours.size % 5 + 1); return colours.get(o.key); };
    let list = [], done = false, sel = -1, failed = false;
    const use = (o) => {
      if (home) homePick = o.pts.length ? { name: o.phrase || o.pts.map((x) => x.name).join(" and "), pts: o.pts.map(({ name, lat, lon }) => ({ name, lat, lon })), key: o.key } : { fastest: true };
      else {
        const label = o.phrase || o.pts.map((x) => x.name).join(" and ");
        viaStops = [...viaStops.filter((v) => !v.alt), ...o.pts.map(({ name, lat, lon }) => ({ name, lat, lon, alt: true, route: label, rk: o.key }))];
        orderStops(); renderVia();
      }
      $("#detailClose")?.click();
      toast(o.pts.length ? `Re-planning ${o.title.replace(/^Via /, "via ")}` : "Re-planning on the fastest route");
      $("#planForm").requestSubmit ? $("#planForm").requestSubmit() : $("#findBtn").click();
    };
    const draw = () => {
      const box = $(`#detailBody [data-ro="${run}"]`);
      if (!box || $("#detail").hidden) return;
      const f = list.find((o) => o.fastest) || list[0], many = list.length > 1;   // each way is compared with the fastest
      if (sel >= list.length) sel = -1;
      // "205 km and 2 h 16 min longer", "40 km shorter but 3 h 5 min longer" (dirt roads), "About the same as the fastest"
      const versus = (o) => {
        if (o === f) return "";
        const dk = o.route.distance - f.route.distance, ds = o.route.duration - f.route.duration, K = km(Math.abs(dk)), T = hrs(Math.abs(ds));
        const kd = Math.abs(dk) >= 5000 ? (dk > 0 ? "longer" : "shorter") : "", td = Math.abs(ds) >= 300 ? (ds > 0 ? "longer" : "quicker") : "";
        if (!kd && !td) return "About the same as the fastest";
        if (!td) return `${K} ${kd}, about the same time`;
        if (!kd) return `About the same distance, ${T} ${td}`;
        if (kd === "longer" && td === "longer") return `${K} and ${T} longer`;
        if (kd === "shorter" && td === "quicker") return `${K} shorter and ${T} quicker`;
        return `${K} ${kd} but ${T} ${td}`;
      };
      const row = (o, i) => {
        const diff = versus(o);
        const tags = `${o.fastest && many ? `<span class="ro-tag fast">Fastest</span>` : ""}${o.dirt.length ? `<span class="ro-tag dirt">Dirt road: ${esc(o.dirt.map((d) => d.replace(/^the /, "")).join(", "))}</span>` : ""}`;
        return `<li class="${o.cur ? "is-cur" : ""}${i === sel ? " is-sel" : ""}" data-k="${i}" style="--rc:var(--r${colour(o)})">
          ${many ? `<span class="ro-num" aria-hidden="true">${i + 1}</span>` : ""}
          <div><b>${esc(o.title)}</b><small>${km(o.route.distance)} · ${hrs(o.route.duration)} driving</small>${diff ? `<small class="ro-vs">${diff}</small>` : ""}${tags ? `<span class="ro-tags">${tags}</span>` : ""}</div>
          ${o.cur ? `<span class="ro-cur">Current</span>` : `<button class="btn" type="button" data-use="${i}">Use this</button>`}</li>`;
      };
      const lead = failed ? `<p class="msg is-error">Couldn't work out the routes just now. Check you have signal and try again.</p>`
        : `<p class="d-kind">${!done ? `Finding the main ways to go${there}…` : many ? `${list.length} ways to go${there}. Pick one and we'll re-plan the camps and fuel stops for it.` : "There's only one sensible way to go for this trip. Add a place you want to stop at to change it."}</p>`;
      box.innerHTML = `<h2 class="d-title">${head}</h2>${lead}
        ${list.length ? routeMap(list, a, b, sel, colour) : ""}
        <ul class="route-opts">${list.map(row).join("")}${done ? "" : `<li class="ro-more"><span class="spinner"></span>Looking for other ways${there}</li>`}</ul>
        ${list.some((o) => o.dirt.length) && done ? `<p class="caveat">Dirt roads can close after rain and some aren't suited to caravans. Check road conditions before you go.</p>` : ""}`;
      box.onclick = (e) => {
        const u = e.target.closest("[data-use]"); if (u) { use(list[+u.dataset.use]); return; }
        const li = e.target.closest("li[data-k]"); if (li && list.length > 1) { sel = +li.dataset.k === sel ? -1 : +li.dataset.k; draw(); }
      };
    };
    try {
      const base = await osrm([a, ...mine, b]);
      const opts = { route: (pts) => osrm(pts), townNear: campDB.townNear, mine, max: 3, current: now.key ? now : null, onUpdate: (l) => { list = markNow(l); draw(); },
        stop: () => routeOptsRun !== run || $("#detail").hidden || !$(`#detailBody [data-ro="${run}"]`) };
      list = window.CFRoutes ? markNow(await CFRoutes.choices(a, b, base, opts)) : [{ key: "", pts: [], route: base, line: buildLine(base), base: true, cur: true, fastest: true, dirt: [], title: "Fastest route" }];
    } catch (e) { console.warn("route options", e); failed = !list.length; }
    done = true; draw();
  }
  $("#otherRoute").addEventListener("click", () => openRouteOptions("there"));
  $("#otherRouteHome").addEventListener("click", () => openRouteOptions("home"));
  $("#editTrip").addEventListener("click", () => { $("#planForm").hidden = false; $("#results").hidden = true; tripLayer.clearLayers(); legLayer.clearLayers(); try { if (journey) drawTravelled(); } catch {} });
  // A trip as it's saved (and kept with a journey, so the plan can come back after the app restarts)
  const tripRecord = (p) => ({
    id: Date.now(), from: p.from, to: p.to, nights: p.nights, opts: p.opts, km: p.route.distance,
    picks: p.picks.map((x) => x.camp && { id: x.camp.id, name: x.camp.name }),
    vias: viaStops.map(({ name, lat, lon, poi, leg, alt, route, rk }) => ({ name, lat, lon, poi: !!poi, ...(leg ? { leg } : {}), ...(alt ? { alt: true, route, rk } : {}) })), see: [...seeIds], stays: p.stays || {},
  });
  $("#saveTrip").addEventListener("click", (e) => {
    if (e.currentTarget.classList.contains("is-on")) { toast("This trip is saved. Find it in Me"); return; }
    const trips = store.get("cf-trips", []);
    if (trips.length >= 3 && !isPro()) { showPaywall("trips"); return; }
    trips.unshift(tripRecord(plan));
    store.set("cf-trips", trips.slice(0, 30));
    e.currentTarget.classList.add("is-on"); e.currentTarget.querySelector("span").textContent = "Saved"; toast("Trip saved. Find it in Me");
  });

  // ---- Send a trip plan: a link anyone can open (gonelappin.au/plan.html#id), no app needed
  const PLAN_PAGE = "https://gonelappin.au/plan.html";
  function planPayload(p) {
    const r = (n, d = 4) => +(+n).toFixed(d);
    const pt = (x) => x && { name: short(x.name || ""), lat: r(x.lat, 2), lon: r(x.lon, 2) };
    const step = Math.max(2000, p.line.total / 600);
    // where the trip starts and ends is often someone's home: only to about a kilometre, and no route line near either
    const ends = [p.from, p.to].filter(Boolean), nearEnd = ([la, lo]) => ends.some((e) => hav([la, lo], [e.lat, e.lon]) < 1500);
    const pts = sample(p.line, step), keep = pts.filter((q) => !nearEnd(q));
    const t = tripCosts(p);
    return {
      v: 1, made: new Date().toISOString().slice(0, 10),
      from: pt(p.from), to: pt(p.to), km: Math.round(p.route.distance / 1000), hours: Math.round(p.route.duration / 360) / 10,
      days: totalDays(p), rig: p.opts.rig, leave: p.opts.leave || "", ret: !!p.opts.ret, via: p.home?.via || "",
      line: (keep.length > 1 ? keep : pts.slice(1, -1)).map(([la, lo]) => [r(la), r(lo)]),
      nights: p.picks.map((pk, i) => {
        const st = pk.refresh?.options?.[0], c = st || pk.camp, x = c || pointAt(p.line, pk.target);
        return { day: dayNo(i), km: Math.round(nightKm(i) / 1000), name: c ? c.name : "No camp found", lat: r(x.lat), lon: r(x.lon), stay: 1 + extraAt(i),
          kind: st ? (st.kind || "Place to stay") : c?.kind || "", cost: st ? "paid" : c?.cost || "", fee: c ? (t?.nightsList?.[i]?.v ? Math.round(t.nightsList[i].v) : 0) : 0,
          a: c?.a ? Object.keys(c.a).filter((k) => c.a[k] === true) : [] };
      }),
      see: poisAlong(p).filter((x) => seeIds.has(x.id)).slice(0, 30).map((x) => ({ name: x.name, emoji: x.emoji, lat: r(x.lat, 3), lon: r(x.lon, 3) })),
      cost: t ? Math.round(t.total) : null,
    };
  }
  async function sharePlan() {
    if (!plan) return;
    const C = window.CFCloud;
    if (!C?.enabled || !C.createPlan) return toast("Sharing isn't switched on in this version yet");
    if (isOffline()) return toast("You need signal to send a trip plan");
    const btn = $("#sharePlan"); btn.disabled = true;
    try {
      const key = tripKey(plan), cached = store.get("cf-plan-links", {});
      const data = planPayload(plan), sig = JSON.stringify(data.nights) + data.line.length + JSON.stringify(data.see);
      let id = cached[key]?.sig === sig ? cached[key].id : null;
      if (!id) { id = await C.createPlan(data); cached[key] = { id, sig }; store.set("cf-plan-links", cached); }
      const link = `${PLAN_PAGE}#${id}`;
      const text = `Here's my trip plan: ${short(plan.from.name)} to ${short(plan.to.name)}, ${totalDays(plan)} days. Camps for every night on Camp Finder:`;
      if (navigator.share) await navigator.share({ title: "Trip plan", text, url: link }).catch(() => {});
      else { await navigator.clipboard?.writeText(`${text} ${link}`).catch(() => {}); toast("Link copied"); }
    } catch (e) { console.warn("plan share failed", e); toast("Couldn't make the link right now. Try again in a minute."); }
    finally { btn.disabled = false; }
  }
  $("#sharePlan").addEventListener("click", sharePlan);

  // ---------------------------------------------------------------- directions
  function navUrl(c, app) {
    return app === "apple"
      ? `https://maps.apple.com/?daddr=${c.lat},${c.lon}&dirflg=d&q=${encodeURIComponent(c.name)}`
      : `https://www.google.com/maps/dir/?api=1&destination=${c.lat},${c.lon}&travelmode=driving`;
  }
  function showLeg(i) {
    const start = i === 0 ? plan.from : plan.picks[i - 1].camp || plan.from;
    const stored = plan.legs?.[i];
    directions(start, plan.picks[i].camp, short(start.name), stored ? { distance: stored.distance, duration: stored.duration, geometry: { coordinates: stored.pts }, legs: [{ steps: stored.steps }] } : null);
  }
  function manIcon(s) {
    if (s.text) {
      const x = s.text.toLowerCase();
      if (/arrive|destination/.test(x)) return "m-arrive";
      if (/roundabout/.test(x)) return "m-round";
      if (/u-turn|make a u/.test(x)) return "m-uturn";
      if (/\bleft\b/.test(x)) return "m-left";
      if (/\bright\b/.test(x)) return "m-right";
      return "m-straight";
    }
    const t = s.maneuver.type, m = s.maneuver.modifier || "";
    if (t === "depart") return "m-depart";
    if (t === "arrive") return "m-arrive";
    if (/roundabout|rotary/.test(t)) return "m-round";
    if (m === "uturn") return "m-uturn";
    if (/left/.test(m)) return "m-left";
    if (/right/.test(m)) return "m-right";
    return "m-straight";
  }
  function stepHtml(s) {
    let text = esc(stepText(s));
    const road = s.name || "";
    if (road) text = text.replace(esc(road), `<b>${esc(road)}</b>`);
    const ref = (s.ref || "").split(";")[0].trim();
    if (ref && /^[MABC]\d{1,3}$/.test(ref)) text += ` <span class="shield">${esc(ref)}</span>`;
    return text;
  }
  async function directions(from, camp, fromName, storedRoute = null) {
    showDetail(`<div class="d-pad" style="padding-top:22px"><h2 class="d-title">To ${esc(camp.name)}</h2><p class="d-kind">From ${esc(fromName || "start")}</p><p class="msg"><span class="spinner"></span>Planning the route</p></div>`);
    try {
      const r = storedRoute || await osrm([from, camp], true);
      legLayer.clearLayers();
      const pts = r.geometry.coordinates.map(([lo, la]) => [la, lo]);
      L.polyline(pts, { color: "#ffffff", weight: 10, opacity: .9 }).addTo(legLayer);
      const pl = L.polyline(pts, { color: "#D9A400", weight: 6, opacity: 1 }).addTo(legLayer);
      map.fitBounds(pl.getBounds(), fitPad());
      const steps = r.legs.flatMap((l) => l.steps);
      $("#detailBody").innerHTML = `<div class="d-pad" style="padding-top:22px">
        <h2 class="d-title">To ${esc(camp.name)}</h2>
        <p class="d-kind">From ${esc(fromName || "start")}</p>
        <div class="dir-sum"><div><b>${km(r.distance)}</b><span>distance</span></div><div><b>${hrs(r.duration)}</b><span>driving</span></div>${fuelFor(r.distance) ? `<div><b>${money(fuelFor(r.distance).cost)}</b><span>fuel</span></div>` : ""}</div>
        <div class="d-actions">
          <a class="cta" href="${navUrl(camp, "apple")}" target="_blank" rel="noopener">${icon("nav")}Apple Maps</a>
          <a class="btn" href="${navUrl(camp, "google")}" target="_blank" rel="noopener">Google Maps</a>
          <button class="icon-btn" style="width:48px;height:48px" type="button" id="backToCamp" aria-label="Camp details">${icon("photo")}</button>
        </div>
        <ol class="steps">${steps.map((s) => `<li><span class="m">${icon(manIcon(s))}</span><span class="t">${stepHtml(s)}</span><span class="d">${s.distance > 0 ? km(s.distance) : ""}</span></li>`).join("")}</ol>
        <p class="caveat">Drive times are for a car and don't allow for towing, roadworks or dirt roads. Check road conditions before you head off.</p>
      </div>`;
      $("#backToCamp").addEventListener("click", () => openDetail(camp));
    } catch (err) {
      $("#detailBody").innerHTML = `<div class="d-pad" style="padding-top:22px"><h2 class="d-title">To ${esc(camp.name)}</h2>
        <p class="msg is-error">${esc(friendly(err))}</p>
        <div class="d-actions"><a class="cta" href="${navUrl(camp, "apple")}" target="_blank" rel="noopener">${icon("nav")}Apple Maps</a><a class="btn" href="${navUrl(camp, "google")}" target="_blank" rel="noopener">Google Maps</a></div></div>`;
    }
  }

  // ---------------------------------------------------------------- camp detail
  let detailReturn = null;
  function showDetail(html) {
    const d = $("#detail");
    if (d.hidden) detailReturn = document.activeElement;
    $("#detailBody").innerHTML = html; d.hidden = false; d.scrollTop = 0; $("#app").classList.add("detail-open");
    coverSync();   // a screen that just closed (like sign in, opening the terms) must let go first, or the focus can't land
    if (!d.contains(document.activeElement) || document.activeElement === $("#detailBody")) focusDetail();
  }
  // the panel's title gets focus, so a screen reader starts reading there and Tab moves through the panel
  function focusDetail() {
    const t = $("#detailBody .d-title") || $("#detailClose"); if (!t) return;
    if (!/^(BUTTON|A|INPUT)$/.test(t.tagName)) t.setAttribute("tabindex", "-1");
    try { t.focus({ preventScroll: true }); } catch { /* not focusable */ }
  }
  function closeDetail() {
    const d = $("#detail"), inside = d.contains(document.activeElement);
    d.hidden = true; $("#app").classList.remove("detail-open");
    if (inside && detailReturn?.isConnected && !detailReturn.closest("[hidden]")) try { detailReturn.focus({ preventScroll: true }); } catch { /* gone */ }
    detailReturn = null;
  }
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#detail").hidden && $("#askPop").hidden) closeDetail(); });
  $("#detailClose").addEventListener("click", closeDetail);

  function amenTile(id, state, extra = "") {
    const word = extra || (state === true ? "Yes" : state === false ? "No" : "Not recorded");
    const cls = state === true ? "" : state === false ? "no" : "unk";
    return `<div class="${cls}">${icon(AMEN_ICON[id])}<span><b>${SHORT[id]}</b><small>${word}</small></span></div>`;
  }
  // Caravan park: what a night costs, and buttons to book or call
  function parkBox(c) {
    const g = parkPriceGuide(c), bk = bookUrl(c);
    const listed = /\d/.test(c.charge || "") ? `<div class="pk-price"><b>${esc(c.charge)}</b><small>listed price</small></div>` : "";
    const guide = listed || `<div class="pk-prices">
        <div><b>~${money(g.powered)}</b><small>powered site</small></div>
        ${g.unpowered ? `<div><b>~${money(g.unpowered)}</b><small>unpowered</small></div>` : ""}
        ${g.cabin ? `<div><b>~${money(g.cabin)}</b><small>cabin</small></div>` : ""}
      </div><p class="pk-note">A night for 2 adults: ${c.chain ? `${esc(c.chain.name)} average` : "typical Australian park"} (estimate). Prices change with the season, so check the live price when you book.</p>`;
    const tel = (c.phone || "").replace(/[^\d+]/g, "");
    return `<section class="park-box" id="parkBox" aria-label="Prices and booking">
      <div class="pk-head"><b>${icon("caravan")}Caravan park</b>${c.chain ? `<span class="pk-chain">${esc(c.chain.name)}</span>` : ""}</div>
      ${guide}
      <div class="pk-actions">
        <a class="cta" id="pkBook" href="${esc(bk.url)}" target="_blank" rel="noopener">${esc(bk.label)}</a>
        <a class="btn" id="pkCall" href="tel:${esc(tel)}" ${tel ? "" : "hidden"}>${icon("phone")}Call</a>
      </div>
    </section>`;
  }
  // Google filled in a park's website or phone: update the buttons (kept in memory only)
  function parkContactFromGoogle(c, web, phone) {
    if (web && !c.website) c.gWeb = web;
    if (phone && !c.phone) c.phone = phone;
    const b = $("#pkBook"); if (b) { const bk = bookUrl(c); b.href = bk.url; b.textContent = bk.label; }
    const t = $("#pkCall"), tel = (c.phone || "").replace(/[^\d+]/g, ""); if (t && tel) { t.href = `tel:${tel}`; t.hidden = false; }
  }
  async function openDetail(c) {
    if (!c) return;
    const saved = store.get("cf-camps", []).some((x) => x.id === c.id);
    const cost = c.cost === "free" ? (c.donation ? "Free, donations welcome" : "Free") : c.cost === "paid" ? (c.charge || "Paid, price not listed") : "Not recorded";
    const site = c.website && /^https?:\/\//i.test(c.website) ? `<a href="${esc(c.website)}" target="_blank" rel="noopener">${esc(c.website.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "").slice(0, 38))}</a>` : "";
    const ownPhoto = c.image && /^https:\/\/upload\.wikimedia\.org\/.+\.(jpe?g|png|webp)$/i.test(c.image) ? c.image : "";
    const ramp = isFinite(c.rampM) && c.rampM <= 20000;
    const dump = isFinite(c.dumpM) && c.dumpM <= 30000;
    const fact = (k, v) => (v ? `<div><dt>${k}</dt><dd>${v}</dd></div>` : "");
    showDetail(`
      <div class="gallery" id="gallery">${ownPhoto ? `<a href="${esc(ownPhoto)}" target="_blank" rel="noopener"><img src="${esc(ownPhoto)}" alt="${esc(c.name)}"></a>` : ""}<div class="none" id="galleryWait"><span class="spinner"></span></div></div>
      <div class="d-pad">
        <p class="d-credit" id="photoNote"></p>
        <div class="d-head"><div><h2 class="d-title" data-camp="${esc(c.id)}">${esc(gNames.get(c.id) || c.name)}</h2><p class="d-kind">${esc(metaLine(c))}</p></div>${priceTag(c)}</div>
        <div class="d-actions">
          <a class="cta" href="${navUrl(c, "apple")}" target="_blank" rel="noopener">${icon("nav")}Navigate</a>
          <button class="btn line save-camp${saved ? " is-on" : ""}" id="saveCamp" type="button" aria-pressed="${saved}">${icon("bookmark")}<span>${saved ? "Saved" : "Save"}</span></button>
        </div>
        ${c.cpark ? parkBox(c) : ""}
        <section class="rate" id="rateBox" aria-label="Ratings and reviews">
          <div class="rate-sum"><span class="stars-lg" id="rateStars" aria-hidden="true">${starsHtml(0)}</span><b id="rateAvg"></b><span class="help" id="rateCount">Loading ratings</span></div>
        </section>
        <div class="amen-grid">
          ${amenTile("toilets", c.a.toilets)}${amenTile("water", c.a.water)}${amenTile("showers", c.a.showers)}${amenTile("dogs", c.a.dogs)}
          ${amenTile("power", c.a.power)}${amenTile("fires", c.a.fires)}
          ${amenTile("boatramp", ramp ? true : null, ramp ? km(c.rampM) + " away" : "None nearby")}
          ${amenTile("dump", dump ? true : null, c.dumpM === 0 ? "On site" : dump ? km(c.dumpM) + " away" : "None nearby")}
        </div>
        ${c.closed ? `<div class="notice bad"><b>Closed</b><span>${esc(c.closed)}</span></div>` : ""}
        ${islandAt(c.lat, c.lon) ? islandCard(islandAt(c.lat, c.lon)) : ""}
        ${c.park ? `<div class="notice"><b>National park camping</b><span>You need a camping permit before you arrive${c.park.state === "QLD" ? ", and fees apply" : ""}. Book with ${esc(c.park.who || "the parks service")}.</span>${c.park.url ? `<a class="btn line" href="${esc(c.park.url)}" target="_blank" rel="noopener">Book with ${esc(c.park.who)}</a>` : ""}</div>` : ""}
        <div class="ci-now">
          <p class="crowd-now" id="crowdNow" hidden></p>
          <p class="help"><b>Latest report:</b> <span id="ciLatest"></span></p>
          <p class="help"><b>Phone signal:</b> <span id="sigSum" class="sig-sum"></span></p>
        </div>
        <details class="tell-box">
          <summary><span class="po-txt"><b>Tell others how it is</b><small>Busy, closed, price changed, phone signal</small></span>${icon("chev", "ic sm po-chev")}</summary>
          <p class="help ci-note">What you tap here is shown to other travellers, without your name.</p>
          <div class="checkin" id="checkinBox">
            <div class="ci-head"><b>Here now?</b></div>
            <div class="ci-btns ci-crowd">${CROWD.map(([k, l]) => `<button class="btn" type="button" data-crowd="${k}">${l}</button>`).join("")}</div>
            <div class="ci-head"><b>Been here lately?</b></div>
            <div class="ci-btns">
              <button class="btn" type="button" data-ci="free">Still free</button>
              <button class="btn" type="button" data-ci="price_changed">Price changed</button>
              <button class="btn" type="button" data-ci="closed">Closed</button>
            </div>
          </div>
          <div class="checkin signal" id="signalBox">
            <div class="ci-head"><b>Phone signal here</b></div>
            <div class="ci-btns">${CARRIERS.map(([k, n]) => `<button class="btn" type="button" data-carrier="${k}">${n}</button>`).join("")}</div>
            <div class="ci-btns" id="sigBars" hidden><button class="btn" type="button" data-bars="0">No signal</button><button class="btn" type="button" data-bars="2">Weak</button><button class="btn" type="button" data-bars="4">Good</button></div>
          </div>
        </details>
        ${c.rule ? `<div class="notice"><b>Overnight stays</b><span>${esc(c.rule)}</span></div>` : ""}
        ${rulesNear(c.lat, c.lon).map((r) => `<div class="notice warn"><b>Local rule: ${esc(r.place)}</b><span>${esc(r.text)}</span><a href="${esc(r.src)}" target="_blank" rel="noopener">Source</a></div>`).join("")}
        <dl class="facts">
          ${fact("Around it", (() => { try { return sceneryOf(c).filter((x) => x.id !== "bush").map((x) => esc(x.label)).join(" · "); } catch { return ""; } })())}
          ${fact("Price", esc(cost))}
          ${fact("Suits", esc(suits(c)))}
          ${fact("Max stay", esc(c.maxstay || (c.kind === "Roadside rest area" ? "Usually 20 to 24 hours (check the signs)" : "")))}
          ${fact("Open", esc(c.hours))}
          ${fact("Run by", esc(c.operator))}
          ${fact("Phone", esc(c.phone))}
          ${fact("Website", site)}
          ${fact("Notes", esc(c.desc))}
          ${fact("Location", `${c.lat.toFixed(5)}, ${c.lon.toFixed(5)}`)}
        </dl>
        <p class="caveat">${sourceLine(c)} Details can be out of date. Check signs, prices, closures and fire bans when you arrive.
          Something wrong? <button class="linkish" type="button" id="campFb">Tell us</button>${c.source === "osm" ? ` or <a href="https://www.openstreetmap.org/${esc(c.id)}" target="_blank" rel="noopener">fix it on OpenStreetMap</a>` : ""}.
          ${c.source === "user" ? `<button class="btn line" type="button" id="editMine">Edit</button> <button class="btn line" type="button" id="delMine">Remove</button>` : ""}
          ${c.source === "community" ? `<button class="btn line" type="button" id="reportCamp">Report a problem</button>` : ""}</p>
      </div>`);
    if (window.innerWidth < 900) map.setView([c.lat, c.lon], Math.max(map.getZoom(), 12));
    $("#campFb")?.addEventListener("click", () => openFeedback("camp", `${c.name} (${c.id}, ${c.lat.toFixed(4)}, ${c.lon.toFixed(4)})\n`));
    $("#saveCamp").addEventListener("click", (e) => {
      const btn = e.currentTarget, list = store.get("cf-camps", []);
      const on = list.some((x) => x.id === c.id);
      store.set("cf-camps", on ? list.filter((x) => x.id !== c.id) : [c, ...list].slice(0, 200));
      btn.classList.toggle("is-on", !on); btn.setAttribute("aria-pressed", !on); btn.querySelector("span").textContent = on ? "Save" : "Saved";
      toast(on ? "Removed from saved" : "Camp saved. Find it in Me");
    });
    wireCheckins(c);
    $("#reportCamp")?.addEventListener("click", async (e) => {
      if (!window.CFCloud?.signedIn()) { toast("Sign in (free) to report a camp"); return goSignIn(); }
      try { await window.CFCloud.reportCamp(c.cloudId); e.currentTarget.disabled = true; e.currentTarget.textContent = "Reported"; toast("Thanks. Camps with several reports are hidden."); }
      catch { toast("Couldn't send the report. Try again later."); }
    });
    $("#editMine")?.addEventListener("click", () => openAddCamp(c));
    $("#delMine")?.addEventListener("click", (e) => {
      if (e.currentTarget.dataset.sure !== "1") { e.currentTarget.dataset.sure = "1"; e.currentTarget.textContent = "Tap again to remove"; return; }
      store.set("cf-user-camps", userCamps().filter((x) => x.id !== c.id));
      if (c.cloudId && window.CFCloud?.signedIn()) window.CFCloud.deleteCamp(c.cloudId).catch(() => toast("Removed here. Couldn't remove the shared copy right now."));
      closeDetail(); refreshAfterUserChange(); toast("Camp removed");
    });
    wireRating(c);
    wireSignal(c);
    loadGallery(c, ownPhoto);
  }
  // ---------------------------------------------------------------- photos: travellers, Google, Wikimedia
  async function loadGallery(c, ownPhoto) {
    const g = $("#gallery"); if (!g) return;
    const key = c.id;
    const shots = []; // { src, href, credit }
    const add = (list) => { for (const p of list) if (p && p.src && !shots.some((x) => x.src === p.src)) shots.push(p); };
    const render = (done) => {
      if (!$("#gallery") || $("#gallery").dataset.key !== key) return;
      const tiles = shots.map((p, i) => `<figure class="ph">${p.href ? `<a href="${esc(p.href)}" target="_blank" rel="noopener">` : ""}<img ${i ? 'loading="lazy"' : ""} src="${esc(p.src)}" alt="Photo of ${esc(c.name)}">${p.href ? "</a>" : ""}${p.credit ? `<figcaption>${esc(p.credit)}</figcaption>` : ""}${p.mine ? `<button class="ph-del" type="button" data-del="${p.id}" aria-label="Remove my photo">×</button>` : p.uid ? `<button class="ph-flag" type="button" data-flag="${p.id}" aria-label="Report or hide this photo">${icon("flag", "ic e")}</button>` : ""}</figure>`).join("");
      const addTile = `<button type="button" class="ph-add" id="phAdd">${icon("photo")}<span>${shots.length ? "Add your photo" : "Be the first to add a photo"}</span></button>`;
      const proTile = !isPro() && CFG.googleKey && !isOffline() ? `<button type="button" class="ph-add ph-pro" id="phPro"><span aria-hidden="true">${icon("photo", "ic e")}</span><span>See Google photos and reviews with Pro</span></button>` : "";
      g.innerHTML = tiles + (done ? proTile + addTile : `<div class="none"><span class="spinner"></span></div>`);
      if (done) { wirePhotoAdd(c); $("#phPro")?.addEventListener("click", () => showPaywall("photos", () => openDetail(c))); }
      g.querySelectorAll("[data-flag]").forEach((b) => b.addEventListener("click", async (e) => {
        e.preventDefault(); const p = shots.find((x) => String(x.id) === b.dataset.flag); if (!p) return;
        const r = await askPopup({ ic: "flag", title: "Report or hide this photo?", cancel: "Cancel", text: "Report it if it's offensive, shows people or number plates, or isn't this camp. Or hide every photo and review from this traveller on your phone.", yes: "Report photo", no: "Hide this traveller" });
        if (r === "yes") {
          try { await window.CFCloud.reportPhoto(p.id); toast("Thanks. We'll check it. Photos with several reports are hidden."); }
          catch { location.href = `mailto:hello@gonelappin.au?subject=${encodeURIComponent("Report a photo")}&body=${encodeURIComponent(`Camp: ${c.name} (${c.id})\nPhoto: ${p.src}\nWhat's wrong: `)}`; }
        } else if (r === "no") { hideTraveller(p.uid); shots.splice(shots.indexOf(p), 1); render(true); }
      }));
      g.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async (e) => {
        e.preventDefault(); const p = shots.find((x) => String(x.id) === b.dataset.del);
        try { await window.CFCloud.deletePhoto(p); shots.splice(shots.indexOf(p), 1); render(true); toast("Photo removed"); } catch { toast("Couldn't remove it right now"); }
      }));
      const gUri = gPlace.get(c.id)?.uri;
      $("#photoNote").innerHTML = shots.some((p) => p.google) ? `Photos from Google Maps, photographer shown on each.${gUri ? ` <a href="${esc(gUri)}" target="_blank" rel="noopener">See every photo on Google Maps</a>` : ""}` : "";
    };
    g.dataset.key = key; g.scrollLeft = 0;
    if (c.photo) add([{ src: c.photo, credit: "Added by a traveller" }]);
    if (ownPhoto) { const f = ownPhoto.match(/\/commons\/(?:thumb\/)?[0-9a-f]\/[0-9a-f]{2}\/([^/?#]+)/)?.[1]; add([{ src: ownPhoto, href: f ? `https://commons.wikimedia.org/wiki/File:${f}` : ownPhoto, credit: "Wikimedia Commons · tap for photographer and licence" }]); }
    render(false);
    const jobs = [
      soon(window.CFCloud?.enabled ? window.CFCloud.photosFor(campKeys(key)) : Promise.resolve([]), 8000, []).then((l) => l.filter((p) => p.mine || !hiddenTravellers().has(p.user_id)).map((p) => ({ src: p.url, credit: "Traveller photo", mine: p.mine, id: p.id, uid: p.user_id }))),
      soon(googlePhotos(c, 3), 12000, []),
      soon(photosNear(c), 10000, []).then((l) => l.map((p) => ({ src: p.thumb, href: p.page, credit: `Nearby · ${[p.by, p.lic, "Wikimedia Commons"].filter(Boolean).join(" · ")}` }))),
    ];
    // travellers first, then Google, then nearby free photos
    const [mine, goog, wiki] = await Promise.all(jobs.map((j, i) => j.then((v) => { if (i === 0) { add(v); render(false); } return v; })));
    add(mine); add(goog); add(wiki);
    render(true);
    // more Google photos (up to 10) only when someone swipes towards the end
    const g2 = $("#gallery");
    if (g2 && goog.length >= 3) {
      const more = async () => {
        if (g2.scrollLeft + g2.clientWidth < g2.scrollWidth - g2.clientWidth * 1.2) return;
        g2.removeEventListener("scroll", more);
        const all = await soon(googlePhotos(c), 12000, []);
        if ($("#gallery")?.dataset.key !== key) return;
        const before = shots.length; add(all);
        if (shots.length > before) { const x = g2.scrollLeft; render(true); g2.scrollLeft = x; }
      };
      g2.addEventListener("scroll", more, { passive: true });
    }
  }
  function wirePhotoAdd(c) {
    const btn = $("#phAdd"); if (!btn) return;
    btn.addEventListener("click", () => {
      if (!window.CFCloud?.enabled) return toast("Photo sharing is being switched on soon");
      if (!window.CFCloud.signedIn()) { toast("Sign in (free) to add photos"); return goSignIn(); }
      const inp = document.createElement("input"); inp.type = "file"; inp.accept = "image/*";
      inp.addEventListener("change", async () => {
        const f = inp.files?.[0]; if (!f) return;
        store.set("cf-photo-ok", true);
        btn.disabled = true; btn.querySelector("span").textContent = "Uploading…";
        try {
          const data = await shrinkImage(f, 1600);
          if (!data) throw new Error("bad image");
          await window.CFCloud.addPhoto(c.id, data);
          toast("Thanks! Your photo is up.");
          await loadGallery(c, ""); const gg = $("#gallery"); if (gg) gg.scrollTo({ left: 0, behavior: "smooth" });
        } catch { toast("Couldn't upload that photo. Try again with signal."); btn.disabled = false; btn.querySelector("span").textContent = "Add your photo"; }
      });
      if (store.get("cf-photo-ok", false)) return inp.click();
      askPopup({ ic: "photo", title: "Share a photo with other travellers?", yes: "Choose a photo", no: "Cancel", onYes: () => inp.click(),
        html: `Your photo will be public in Camp Finder. Only add photos you took yourself, and please leave out people's faces and number plates. <a href="https://gonelappin.au/terms.html" data-legal="terms">Terms</a>` });
    });
  }
  function goSignIn() { closeDetail(); setView("account"); setTimeout(() => $("#acctEmail")?.focus(), 300); }

  // Google Places photos (licensed; switched on by CFG.googleKey). Place IDs are kept; photo links are not.
  const gIds = store.get("cf-gpid3", {});   // v3: forget misses recorded while Google's daily limit was hit
  async function gfetch(url, { method = "GET", body, fieldMask } = {}) {
    // Google charges for every request, so only Pro (and the free trial) uses it. Free uses the built-in data,
    // the government fuel prices and free photos.
    if (!isPro()) throw new Error("Google Maps extras are part of Pro");
    const headers = { "X-Goog-Api-Key": CFG.googleKey };
    if (fieldMask) headers["X-Goog-FieldMask"] = fieldMask;
    if (body) headers["Content-Type"] = "application/json";
    const j = nativeFetch ? JSON.parse(await nativeFetch(url, { method, body: body && JSON.stringify(body), contentType: body && "application/json", headers, timeout: 10000 }))
      : await fetchJSON(url, { method, headers, body: body && JSON.stringify(body) }, 10000);
    // a quota or key error is not "no such place": throw, so the camp isn't remembered as having no photos
    if (j && j.error) throw new Error(`Google ${j.error.code || ""} ${j.error.status || ""}`);
    return j;
  }
  const gCache = new Map(), gPlace = new Map();
  // shared lookups: ask the cloud for many camps at once, so a trip's camps cost one request, not one each
  let gShareQ = null;
  function sharedPlaceId(campId) {
    if (!window.CFCloud?.enabled || !window.CFCloud.gplaceGet) return Promise.resolve(undefined);
    if (!gShareQ) {
      gShareQ = { ids: new Set(), p: null };
      gShareQ.p = new Promise((res) => setTimeout(async () => {
        const q = gShareQ; gShareQ = null;
        try { res(await window.CFCloud.gplaceGet([...q.ids].slice(0, 200))); } catch { res({}); }
      }, 60));
    }
    gShareQ.ids.add(campId);
    return gShareQ.p.then((m) => m[campId]);
  }
  async function googlePlaceId(c) {
    if (c.gid) return c.gid;   // a park that came from Google Maps in the first place
    let id = gIds[c.id];
    if (id === undefined || id === "") {
      const shared = await sharedPlaceId(c.id);
      if (shared) { id = shared; gIds[c.id] = id; store.set("cf-gpid3", gIds); return id; }
    }
    if (id === undefined || (id === "" && Date.now() - (gIds[c.id + "@t"] || 0) > 3 * 864e5)) {
      let hit = null;
      // IDs-only searches are free with Google; the box keeps the match right at this camp
      const box = (m) => { const dLat = m / 111000, dLon = m / (111000 * Math.cos(c.lat * Math.PI / 180));
        return { rectangle: { low: { latitude: c.lat - dLat, longitude: c.lon - dLon }, high: { latitude: c.lat + dLat, longitude: c.lon + dLon } } }; };
      const idsOnly = async (q, m) => (await gfetch("https://places.googleapis.com/v1/places:searchText", {
        method: "POST", fieldMask: "places.id", body: { textQuery: q, pageSize: 1, regionCode: "AU", locationRestriction: box(m) } })).places?.[0] || null;
      if (c.named) hit = await idsOnly(c.name, c.sight ? 12000 : 3500);
      // no name (or no match by name): the campground or caravan park Google knows right at this spot
      if (!hit && !c.sight) hit = await idsOnly(c.cpark ? "caravan park" : "campground", c.named ? 900 : 1300);
      id = hit?.id || "";
      gIds[c.id] = id; if (!id) gIds[c.id + "@t"] = Date.now();
      store.set("cf-gpid3", gIds);
      if (id) window.CFCloud?.gplacePut?.(c.id, id);   // share it so no other phone has to look this camp up again
    }
    return id;
  }
  const gPhotoNames = new Map(), gAbout = new Map();
  const gFull = new Set();
  async function googlePhotos(c, limit = CFG.googlePhotos) {
    if (!CFG.googleKey || !isPro()) return [];
    const have = gCache.get(c.id);
    if (have && (have.length >= limit || have.done)) return have.slice(0, limit);
    const id = await googlePlaceId(c);
    if (!id) { const e = []; e.done = true; gCache.set(c.id, e); return []; }
    let names = gPhotoNames.get(c.id);
    // a camp card needs one photo: ask for photos only (Google's cheapest lookup). Opening a camp asks for the rating and reviews too.
    const wantFull = limit > 1 || !!c.sight;
    if (!names || (wantFull && !gFull.has(c.id))) {
      const wantContact = wantFull && c.cpark && (!c.website || !c.phone) && !c.gWeb;
      const det = await gfetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(id)}`, { fieldMask: !wantFull ? "photos"
        : (CFG.googleReviews ? "photos,rating,userRatingCount,reviews,googleMapsUri" : "photos,googleMapsUri") + (c.named ? "" : ",displayName") + (wantContact ? ",websiteUri,nationalPhoneNumber" : "") + (c.sight ? ",editorialSummary" : "") });
      if (wantFull) gFull.add(c.id);
      if (c.sight && det.editorialSummary?.text) gAbout.set(c.id, det.editorialSummary.text);
      if (!c.named && det.displayName?.text) nameFromGoogle(c, det.displayName.text);
      if (wantContact && (det.websiteUri || det.nationalPhoneNumber)) parkContactFromGoogle(c, det.websiteUri || "", det.nationalPhoneNumber || "");
      if (det.rating) { gPlace.set(c.id, { rating: det.rating, count: det.userRatingCount || 0, reviews: det.reviews || [], uri: det.googleMapsUri || "" }); renderGoogleRating(c, gPlace.get(c.id)); }
      names = det.photos || []; gPhotoNames.set(c.id, names);
    }
    const out = have ? [...have] : [];
    const todo = names.slice(out.length, limit);
    const more = (await Promise.all(todo.map(async (p) => {
      try {
        const m = await gfetch(`https://places.googleapis.com/v1/${p.name}/media?maxWidthPx=900&skipHttpRedirect=true`);
        const who = (p.authorAttributions || [])[0];
        return m.photoUri ? { src: m.photoUri, href: who?.uri || "", credit: `${who?.displayName || "Google user"} · Google`, google: true } : null;
      } catch { return null; }
    }))).filter(Boolean);
    out.push(...more);
    out.done = out.length >= names.length;
    gCache.set(c.id, out);
    return out.slice(0, limit);
  }
  // An unnamed camp that Google knows by name: show that name (kept only while the app is open, per Google's terms)
  const gNames = new Map();
  function nameFromGoogle(c, name) {
    gNames.set(c.id, name);
    for (const x of [findCamp(c.id), c]) if (x && !x.named) { x.name = name; x.gnamed = true; }
    $$(`.camp-card[data-id="${CSS.escape(c.id)}"] .cc-name`).forEach((el) => (el.textContent = name));
    const t = $(`#detailBody .d-title[data-camp="${CSS.escape(c.id)}"]`); if (t) t.textContent = name;
  }
  // "Learn more": the camp's Google Maps page when we know it, otherwise a Google search for it
  function learnUrl(c) {
    const g = gPlace.get(c.id);
    if (g?.uri) return g.uri;
    if (c.named) return `https://www.google.com/search?q=${encodeURIComponent(`${c.name} ${c.kind === "Roadside rest area" ? "rest area" : "camping"} ${stateOf(c.lat, c.lon)}`)}`;
    return `https://www.google.com/maps/search/?api=1&query=${c.lat.toFixed(5)},${c.lon.toFixed(5)}`;
  }
  function googleChip(c) {
    const g = gPlace.get(c.id);
    return g?.rating ? `<span class="g-chip">★ ${g.rating.toFixed(1)} <small>Google (${g.count.toLocaleString("en-AU")})</small></span>` : "";
  }
  // One photo for a camp or caravan park: its own, then travellers', then Google's, then a Wikimedia photo taken nearby
  const firstPhotoCache = new Map();
  async function firstPhoto(c) {
    if (firstPhotoCache.has(c.id)) return firstPhotoCache.get(c.id);
    let src = c.photo || "";
    if (!src && window.CFCloud?.enabled) { try { src = (await window.CFCloud.photosFor(campKeys(c.id)))[0]?.url || ""; } catch {} }
    if (!src) { try { src = (await soon(googlePhotos(c, 1), 8000, []))[0]?.src || ""; } catch {} }
    if (!src) { try { src = (await soon(photosNear(c), 8000, []))[0]?.thumb || ""; } catch {} }
    firstPhotoCache.set(c.id, src);
    return src;
  }
  // A photo on every camp card (trip nights and the Explore list), fetched as each card scrolls into view
  const photoSeen = "IntersectionObserver" in window ? new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { photoSeen.unobserve(e.target); cardPhoto(e.target); } }), { rootMargin: "200px" }) : null;
  function cardPhotos() {
    const cards = $$("#nightList .camp-card[data-id]:not([data-ph]), #exploreList .camp-card[data-id]:not([data-ph])");
    // trip nights load straight away (only a handful); the long Explore list loads as you scroll
    cards.forEach((el) => { el.dataset.ph = "1"; photoSeen && el.closest("#exploreList") ? photoSeen.observe(el) : cardPhoto(el); });
  }
  async function cardPhoto(el) {
    {
      const c = findCamp(el.dataset.id); if (!c) return;
      const src = await firstPhoto(c);
      if (src && el.isConnected && !el.querySelector(".cc-photo")) el.insertAdjacentHTML("afterbegin", `<img class="cc-photo" src="${esc(src)}" alt="" loading="lazy">`);
      if (el.isConnected && !el.querySelector(".g-chip") && gPlace.get(c.id)?.rating) el.querySelector(".cc-meta")?.insertAdjacentHTML("beforeend", googleChip(c));
      const lm = el.closest(".stop-body")?.querySelector(`[data-learn="${CSS.escape(c.id)}"]`); if (lm) lm.href = learnUrl(c);
    }
    crowdTags();
  }

  // ---------------------------------------------------------------- ratings and reviews
  const ratingCache = new Map();
  function starsHtml(v) {
    let h = "";
    for (let i = 1; i <= 5; i++) h += `<i class="${v >= i - 0.25 ? "on" : v >= i - 0.75 ? "half" : ""}">★</i>`;
    return h;
  }
  function starChip(id) {
    const r = ratingCache.get(id);
    return `<span class="cc-stars" data-rk="${esc(id)}">${r && r.n ? `<i>★</i>${r.avg.toFixed(1)} <small>(${r.n})</small> · ` : ""}</span>`;
  }
  // Fill star chips on any camp cards on screen, a batch at a time
  let starTimer;
  const pendingStars = new Set();
  function hydrateStars() {
    if (!window.CFCloud?.enabled) return;
    document.querySelectorAll(".cc-stars[data-rk]:empty").forEach((el) => { if (!ratingCache.has(el.dataset.rk)) pendingStars.add(el.dataset.rk); });
    clearTimeout(starTimer);
    starTimer = setTimeout(async () => {
      const keys = [...pendingStars]; pendingStars.clear();
      if (keys.length) {
        try {
          const res = await window.CFCloud.ratingSummaries([...new Set(keys.flatMap((k) => campKeys(k)))]);
          keys.forEach((k) => {
            const parts = campKeys(k).map((x) => res[x]).filter((r) => r && r.n), n = parts.reduce((a, r) => a + r.n, 0);
            ratingCache.set(k, n ? { avg: parts.reduce((a, r) => a + r.avg * r.n, 0) / n, n } : { avg: 0, n: 0 });
          });
        } catch { return; }
      }
      document.querySelectorAll(".cc-stars[data-rk]").forEach((el) => { const r = ratingCache.get(el.dataset.rk); if (r && r.n && !el.innerHTML) el.innerHTML = `<i>★</i>${r.avg.toFixed(1)} <small>(${r.n})</small> · `; });
    }, 250);
  }
  new MutationObserver(() => { if (document.querySelector(".cc-stars[data-rk]:empty")) hydrateStars(); }).observe(document.body, { childList: true, subtree: true });

  const RIG_WORD = { tent: "Tent", rooftop: "Rooftop tent", camper: "Camper trailer", caravan: "Caravan", motorhome: "Motorhome" };
  async function wireRating(c) {
    const box = $("#rateBox"); if (!box) return;
    if (!window.CFCloud?.enabled) {
      $("#rateCount").textContent = "Ratings and reviews are coming soon.";
      renderGoogleRating(c, gPlace.get(c.id));
      return;
    }
    let data;
    try { data = await window.CFCloud.ratingsFor(campKeys(c.id)); } catch { $("#rateCount").textContent = "Ratings couldn't load just now."; return; }
    if (!$("#rateBox") || $("#rateBox") !== box) return;
    ratingCache.set(c.id, { avg: data.avg, n: data.n });
    const mine = data.mine, hid = hiddenTravellers();
    const revs = data.list.filter((r) => r.review && (r.mine || !hid.has(r.user_id)));
    box.innerHTML = `
      <div class="rate-sum"><span class="stars-lg" role="img" aria-label="${data.n ? `Rated ${data.avg.toFixed(1)} out of 5` : "No ratings yet"}">${starsHtml(data.avg)}</span>${data.n ? `<b>${data.avg.toFixed(1)}</b>` : ""}<span class="help">${data.n ? `${data.n} rating${data.n === 1 ? "" : "s"}` : "No ratings yet"}</span></div>
      <div class="rate-mine">
        <span>${mine ? "Your rating" : "Rate this camp"}</span>
        <div class="star-in" role="radiogroup" aria-label="Your rating">${[1, 2, 3, 4, 5].map((i) => `<button type="button" role="radio" aria-checked="${mine?.stars === i}" aria-label="${i} star${i > 1 ? "s" : ""}" data-star="${i}" class="${mine && mine.stars >= i ? "on" : ""}">★</button>`).join("")}</div>
      </div>
      <div class="rate-form" id="rateForm" ${mine ? "" : "hidden"}>
        <label class="sr" for="rateText">Your review</label>
        <textarea id="rateText" maxlength="600" rows="3" placeholder="What's it like? Shade, flat sites, phone signal, the road in, how busy…">${esc(mine?.review || "")}</textarea>
        <p class="help">Reviews are public. They show your setup (like "Caravan traveller"), never your name. Keep it honest and about your own visit.</p>
        <div class="rate-btns"><button class="cta" type="button" id="rateSave">${mine ? "Update review" : "Post rating"}</button>${mine ? `<button class="btn line" type="button" id="rateDel">Remove</button>` : ""}</div>
      </div>
      ${revs.length ? `<ul class="reviews">${revs.slice(0, 12).map((r, i) => `<li><div class="rv-head"><span class="stars-sm" role="img" aria-label="${r.stars} out of 5 stars">${starsHtml(r.stars)}</span><span class="help">${esc(RIG_WORD[r.rig] ? RIG_WORD[r.rig] + " traveller" : "Traveller")}${r.mine ? " (you)" : ""} · ${new Date(r.updated_at).toLocaleDateString("en-AU", { month: "short", year: "numeric" })}</span>${r.mine ? "" : `<button class="rv-flag" type="button" data-rv="${i}" aria-label="Report or hide this review">${icon("flag", "ic e")}</button>`}</div><p>${esc(r.review)}</p></li>`).join("")}</ul>` : ""}`;
    box.querySelectorAll("[data-rv]").forEach((b) => b.addEventListener("click", async () => {
      const r = revs[+b.dataset.rv]; if (!r) return;
      const a = await askPopup({ ic: "flag", title: "Report or hide this review?", cancel: "Cancel", text: "Report it if it's offensive, untrue or not about this camp. Or hide every review and photo from this traveller on your phone.", yes: "Report review", no: "Hide this traveller" });
      if (a === "yes") location.href = `mailto:hello@gonelappin.au?subject=${encodeURIComponent("Report a review")}&body=${encodeURIComponent(`Camp: ${c.name} (${c.id})\nReview: "${r.review}"\nWhat's wrong: `)}`;
      else if (a === "no") { hideTraveller(r.user_id); wireRating(c); }
    }));
    let picked = mine?.stars || 0;
    box.querySelectorAll("[data-star]").forEach((b) => b.addEventListener("click", () => {
      if (!window.CFCloud.signedIn()) { toast("Sign in (free) to rate camps"); return goSignIn(); }
      picked = +b.dataset.star;
      box.querySelectorAll("[data-star]").forEach((x) => { x.classList.toggle("on", +x.dataset.star <= picked); x.setAttribute("aria-checked", +x.dataset.star === picked); });
      $("#rateForm").hidden = false;
    }));
    $("#rateSave")?.addEventListener("click", async (e) => {
      if (!picked) return toast("Tap the stars first");
      e.currentTarget.disabled = true;
      try {
        await window.CFCloud.rate(c.id, picked, $("#rateText").value.trim(), prefs.rig || "");
        // one rating per traveller per camp: drop yours on a hidden duplicate listing of this camp
        for (const k of campKeys(c.id).slice(1)) await window.CFCloud.deleteRating(k).catch(() => {});
        toast("Thanks for rating this camp");
        ratingCache.delete(c.id);
        wireRating(c);
      } catch { e.currentTarget.disabled = false; toast("Couldn't save your rating. Try again with signal."); }
    });
    renderGoogleRating(c, gPlace.get(c.id));
    $("#rateDel")?.addEventListener("click", async () => {
      try { for (const k of campKeys(c.id)) await window.CFCloud.deleteRating(k); ratingCache.delete(c.id); wireRating(c); toast("Rating removed"); } catch { toast("Couldn't remove it right now"); }
    });
  }

  // Travellers you've chosen to hide: their reviews and photos aren't shown on this phone
  const hiddenTravellers = () => new Set(store.get("cf-hidden-travellers", []));
  function hideTraveller(id) {
    if (!id) return;
    const s = hiddenTravellers(); s.add(id); store.set("cf-hidden-travellers", [...s].slice(-500));
    toast("You won't see reviews or photos from this traveller any more", 3500);
  }

  function sourceLine(c) {
    const src = SOURCES[c.source] || SOURCES.osm;
    const extra = c.also && SOURCES[c.also] ? ` and ${SOURCES[c.also].by}` : "";
    if (c.source === "user") return c.cloudId ? "You added this camp. Other travellers can see it." : "You added this camp. Only you can see it until you sign in.";
    if (c.source === "community") return `Added by a traveller${c.added ? ` on ${new Date(c.added).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" })}` : ""}.`;
    return `From ${src.url ? `<a href="${src.url}" target="_blank" rel="noopener">${esc(src.by)}</a>` : esc(src.by)}${esc(extra)}.`;
  }
  function suits(c) {
    const s = [];
    if (c.tents !== false) s.push("tents");
    if (c.caravans !== false && !c.backcountry) s.push("caravans");
    if (c.motorhome !== false && !c.backcountry) s.push("motorhomes");
    return s.length ? s.join(", ").replace(/^./, (x) => x.toUpperCase()) : "Check on arrival";
  }

  // ---------------------------------------------------------------- EXPLORE
  // ---- Caravan parks Google Maps knows about but OpenStreetMap doesn't (checked once per area, kept a week)
  const gParkCache = new Map();
  try { localStorage.removeItem("cf-gparks"); } catch { /* not kept any more */ }
  function gParkToCamp(g) {
    const name = g.displayName?.text || "Caravan park";
    const t = { name };
    return { id: `g:${g.id}`, gid: g.id, lat: g.location.latitude, lon: g.location.longitude, tags: t, name, named: true, kind: "Caravan park", cpark: true,
      chain: parkChain({}, name), cost: "paid", charge: "", donation: false, source: "google",
      a: { toilets: null, water: null, showers: null, dogs: null, power: null, fires: null, dumpOnSite: null },
      tents: null, caravans: null, motorhome: null, backcountry: false, maxstay: "", access: "",
      website: g.websiteUri || "", gWeb: g.websiteUri || "", phone: g.nationalPhoneNumber || "", operator: "", desc: g.formattedAddress || "",
      image: "", commons: "", hours: "", rating: g.rating || 0, ratingN: g.userRatingCount || 0, gUri: g.googleMapsUri || "", rampM: Infinity, dumpM: Infinity };
  }
  async function googleParksNear(lat, lon, radius) {
    if (!CFG.googleKey || !isPro() || isOffline()) return [];
    // one lookup per ~20 km square, so moving the map around an area doesn't ask Google again
    const key = `${(Math.round(lat * 5) / 5).toFixed(1)},${(Math.round(lon * 5) / 5).toFixed(1)},${Math.round(radius / 10000)}`;
    const hit = gParkCache.get(key); if (hit) return hit.list;
    try {
      const j = await gfetch("https://places.googleapis.com/v1/places:searchNearby", {
        method: "POST", fieldMask: "places.id,places.displayName,places.location,places.types,places.websiteUri,places.nationalPhoneNumber,places.rating,places.userRatingCount,places.googleMapsUri,places.formattedAddress,places.businessStatus",
        body: { includedTypes: ["rv_park", "campground"], maxResultCount: 20, rankPreference: "DISTANCE", locationRestriction: { circle: { center: { latitude: lat, longitude: lon }, radius: Math.min(50000, radius) } } },
      });
      const list = (j.places || []).filter((g) => g.businessStatus !== "CLOSED_PERMANENTLY" && g.location && ((g.types || []).includes("rv_park") || PARK_RE.test(g.displayName?.text || "")))
        .filter((g) => !NOT_PARK_RE.test(g.displayName?.text || "")).map(gParkToCamp);
      gParkCache.set(key, { t: Date.now(), list });
      return list;
    } catch { return []; }
  }
  // add Google parks that aren't already on the map (same place within ~250 m)
  function mergeParks(list, extra) {
    const out = [];
    for (const g of extra) {
      const dup = list.find((c) => (c.cpark || c.kind === "Caravan / RV site" || c.cost !== "free") && hav([c.lat, c.lon], [g.lat, g.lon]) < 250);
      if (dup) { if (!dup.gWeb && g.gWeb) dup.gWeb = g.gWeb; if (!dup.phone && g.phone) dup.phone = g.phone; if (g.rating && !dup.rating) { dup.rating = g.rating; dup.ratingN = g.ratingN; } if (!dup.gid) dup.gid = g.gid; if (!dup.chain && g.chain) dup.chain = g.chain; if (!dup.cpark && dup.cost !== "free") { dup.cpark = true; dup.kind = "Caravan park"; } continue; }
      out.push(g);
    }
    return out;
  }
  let topUpT = 0;
  function topUpParks(b) {
    if (!isPro() || !CFG.googleKey) return;
    clearTimeout(topUpT);
    topUpT = setTimeout(async () => {
      const ctr = b.getCenter ? b.getCenter() : map.getCenter();
      const r = Math.min(50000, hav([b.getSouth(), b.getWest()], [b.getNorth(), b.getEast()]) / 2);
      const got = await googleParksNear(ctr.lat, ctr.lng, Math.max(8000, r));
      const add = mergeParks(exploreCamps, got);
      if (add.length) { exploreCamps = [...exploreCamps, ...add]; renderExplore(); }
    }, 700);
  }
  let exploreCamps = [], exListSig = "";
  let exploreOffline = false;
  const exCache = new Map();
  attachSuggest($("#exploreSearch"), (r) => { map.setView([r.lat, r.lon], 11); setSheet("half"); });
  $("#explorePills").addEventListener("change", () => { savePrefs(); renderExplore(); });
  let exTimer;
  map.on("moveend", () => { if (view === "explore") { clearTimeout(exTimer); exTimer = setTimeout(loadExplore, 450); } });

  function tileKeys(b) {
    const keys = [];
    for (let la = Math.floor(b.getSouth() * 2) / 2; la < b.getNorth(); la += 0.5)
      for (let lo = Math.floor(b.getWest() * 2) / 2; lo < b.getEast(); lo += 0.5) keys.push(`${la.toFixed(1)},${lo.toFixed(1)}`);
    return keys;
  }
  async function loadExplore() {
    if (view !== "explore") return;
    if (map.getZoom() < CFG.exploreMinZoom) {
      $("#exploreCount").textContent = "Zoom in on the map, or search a town, to see its camps.";
      $("#exploreList").innerHTML = ""; exListSig = ""; clearExplore();
      return;
    }
    const keys = tileKeys(map.getBounds()).filter((k) => !exCache.has(k));
    await campDB.ready();
    if (keys.length && campDB.has()) {
      if (keys.length > 40) { $("#exploreCount").textContent = "Zoom in a little further to load camps."; return; }
      const lats = keys.map((k) => +k.split(",")[0]), lons = keys.map((k) => +k.split(",")[1]);
      const bbox = [minOf(lats), minOf(lons), maxOf(lats) + 0.5, maxOf(lons) + 0.5];
      const tileOf = (c) => `${(Math.floor(c.lat * 2) / 2).toFixed(1)},${(Math.floor(c.lon * 2) / 2).toFixed(1)}`;
      const fill = (camps) => {
        const byKey = new Map(keys.map((k) => [k, []]));
        for (const c of camps) { const k = tileOf(c); if (byKey.has(k)) byKey.get(k).push(c); }
        byKey.forEach((v, k) => exCache.set(k, v));
        const all = new Map();
        for (const v of exCache.values()) for (const c of v) all.set(c.id, c);
        exploreCamps = [...all.values()]; exploreOffline = false; renderExplore();
      };
      const res = campDB.inArea(bbox, 0.1);
      const local = userCampsIn(bbox);
      fill(mergeSources(res.camps, local, res.ramps, res.dumps));
      // then add official camps, rest areas and traveller camps when they arrive
      const offl = (await offlineCampsIn(bbox)).filter((c) => c.source !== "osm");
      const ex = await soon(extrasIn(bbox), 9000, []);
      const extra = [...new Map([...offl, ...ex].map((x) => [x.id, x])).values()];
      if (extra.length && view === "explore") fill(mergeSources(campDB.inArea(bbox, 0.1).camps, extra, res.ramps, res.dumps));
      return;
    }
    if (keys.length > 16) { $("#exploreCount").textContent = "Zoom in a little further to load camps."; return; }
    if (keys.length) {
      $("#exploreCount").innerHTML = `<span class="spinner"></span>Loading camps in this area`;
      const lats = keys.map((k) => +k.split(",")[0]), lons = keys.map((k) => +k.split(",")[1]);
      const s = minOf(lats), w = minOf(lons), n = maxOf(lats) + 0.5, e = maxOf(lons) + 0.5;
      const bb = `${s},${w},${n},${e}`, bbx = `${s - 0.1},${w - 0.1},${n + 0.1},${e + 0.1}`;
      const q = `[out:json][timeout:60];(${CAMP_SEL}(${bb});nwr["leisure"="slipway"](${bbx});nwr["amenity"="sanitary_dump_station"](${bbx}););out center tags;`;
      try {
        const [res, ex] = await Promise.all([overpass(q).then(parseElements), extrasIn([s, w, n, e])]);
        const camps = mergeSources(res.camps, ex, res.ramps, res.dumps);
        const byKey = new Map(keys.map((k) => [k, []]));
        for (const c of camps) {
          const k = `${(Math.floor(c.lat * 2) / 2).toFixed(1)},${(Math.floor(c.lon * 2) / 2).toFixed(1)}`;
          if (byKey.has(k)) byKey.get(k).push(c);
        }
        byKey.forEach((v, k) => exCache.set(k, v));
        exploreOffline = false;
      } catch (err) {
        const saved = [...await offlineCampsIn([s, w, n, e]), ...userCampsIn([s, w, n, e])];
        if (!saved.length) { $("#exploreCount").textContent = isOffline() ? "No signal, and this area isn't downloaded. Download areas before you lose signal." : friendly(err); return; }
        exploreOffline = true;
        exploreCamps = saved; renderExplore(); return;
      }
    }
    const all = new Map();
    for (const v of exCache.values()) for (const c of v) all.set(c.id, c);
    exploreCamps = [...all.values()];
    renderExplore();
  }
  function renderExplore() {
    if (view !== "explore" || map.getZoom() < CFG.exploreMinZoom) return;
    const exType = radio("exType") || "camps", freeOnly = exType === "free", parksOnly = exType === "parks", campsOnly = exType === "camps", rig = prefs.rig, wants = wantsOf($("#explorePills")), more = moreOf();
    const b = map.getBounds(), ctr = map.getCenter();
    const inView = exploreCamps.filter((c) => b.contains([c.lat, c.lon]));
    if (parksOnly) topUpParks(b);   // ask Google Maps for any park we don't already know about
    const shown = inView.filter((c) => (!freeOnly || c.cost === "free") && (!parksOnly || c.cpark) && (!campsOnly || !c.cpark) && rigOK(c, rig) && missing(c, wants).length === 0 && more.every((f) => moreOK(c, f)) && layerOK(c));
    shown.forEach((c) => (c._d = hav([ctr.lat, ctr.lng], [c.lat, c.lon])));
    const mode = parksOnly ? "parks" : freeOnly ? "free" : "cheap";
    shown.sort((a, b2) => score(b2, wants, mode) - score(a, wants, mode) || a._d - b2._d);
    syncExploreMarkers(shown);
    // caravan parks left out of "Camps" aren't "hidden by your filters": they're one tap away under Caravan parks
    const parksHere = campsOnly ? inView.filter((c) => c.cpark).length : 0, others = inView.length - parksHere;
    // the ones left out only because they don't suit your rig (set under Options on the Trip tab) are named as that
    const rigOut = inView.filter((c) => !rigOK(c, rig) && (!campsOnly || !c.cpark) && (!freeOnly || c.cost === "free") && (!parksOnly || c.cpark)).length;
    const hidden = others - shown.length, byFilters = Math.max(0, hidden - rigOut);
    const rigName = rigLabel(rig).toLowerCase();
    const leftOut = [byFilters > 0 ? `${byFilters} more hidden by your filters` : "", rigOut > 0 && rigName ? `${rigOut} more not suited to your ${rigName}` : ""].filter(Boolean).join(", ");
    $("#exploreCount").textContent = shown.length
      ? `${shown.length} ${parksOnly ? `caravan park${shown.length === 1 ? "" : "s"}` : `${freeOnly ? "free " : ""}camp${shown.length === 1 ? "" : "s"}`} on the map${leftOut ? `, ${leftOut}` : ""}`
      : parksHere && !others ? `Only caravan parks here. Tap Caravan parks to see ${parksHere === 1 ? "it" : "them"}.`
      : others ? `${others} camp${others === 1 ? "" : "s"} here, but none match your filters.` : "No camps recorded in this area yet.";
    const gNear = guidesNear([[ctr.lat, ctr.lng]]);
    const rc = rulesNear(ctr.lat, ctr.lng);
    $("#exploreRule").innerHTML = gNear.map((g) => guideCard(g, tripKey(plan))).join("") + rc.map((r) => `<div class="notice warn"><b>Local rule: ${esc(r.place)}</b><span>${esc(r.text)}</span><a href="${esc(r.src)}" target="_blank" rel="noopener">Source</a></div>`).join("");
    $("#offlineArea").hidden = exploreOffline || (!inView.length && !nativeMaps);
    exploreDownloadLabel();
    if (exploreOffline) $("#exploreCount").textContent = `Offline: showing ${shown.length} downloaded camp${shown.length === 1 ? "" : "s"}`;
    // the list only redraws when what's in it changes (distances update once you stop moving)
    const top = shown.slice(0, 60), sig = top.map((c) => c.id).join(",") + "|" + Math.round(ctr.lat * 50) + "," + Math.round(ctr.lng * 50);
    if (sig !== exListSig) { exListSig = sig; $("#exploreList").innerHTML = top.map((c) => `<li>${campCard(c, { fromCenter: c._d })}</li>`).join(""); cardPhotos(); }
  }
  $("#exploreList").addEventListener("click", (e) => { const card = e.target.closest(".camp-card"); if (card) openDetail(findCamp(card.dataset.id)); });

  // ---------------------------------------------------------------- map menu: what's on the map
  // Free camps, paid camps, caravan parks and rest areas (when zoomed in), must-sees (always), fuel, dump points and water.
  // Explore uses the same switches; while a trip is on screen its own camps are shown instead.
  const LAYER_DEFAULT = { free: true, paid: true, parks: true, rest: true, sights: true, fuel: false, dump: false, water: false };
  const layers = { ...LAYER_DEFAULT, ...(prefs.layers || {}) };
  const campKind = (c) => c.cpark ? "parks" : c.source === "rest" || c.kind === "Roadside rest area" ? "rest" : c.cost === "free" ? "free" : "paid";
  function layerOK(c) { return !!layers[campKind(c)]; }
  function paintLayerMenu() { $$("#lmPlaces [data-ly]").forEach((b) => { const on = !!layers[b.dataset.ly]; b.classList.toggle("is-on", on); b.setAttribute("aria-pressed", on); }); paintTrackBar(); }
  $("#lmPlaces").addEventListener("click", (e) => {
    const b = e.target.closest("[data-ly]"); if (!b) return;
    layers[b.dataset.ly] = !layers[b.dataset.ly];
    prefs.layers = { ...layers }; store.set("cf-prefs", prefs); paintLayerMenu();
    if (layers[b.dataset.ly] && ["fuel", "dump", "water", "free", "paid", "parks", "rest"].includes(b.dataset.ly) && map.getZoom() < LAYER_ZOOM) toast("Zoom in to a town to see them", 2500);
    if (view === "explore") renderExplore();
    renderScope();
  });
  paintLayerMenu();
  const LAYER_ZOOM = CFG.exploreMinZoom;
  const scopeCamps = L.layerGroup().addTo(map), sightLayer = L.layerGroup().addTo(map), utilLayer = L.layerGroup().addTo(map);
  const scMarkers = new Map(), scShown = new Map();
  function syncLayer(group, shown, list, keyOf, make) {
    const want = new Map();
    for (const x of list) { const k = keyOf(x); let m = scMarkers.get(k); if (!m) { m = make(x); scMarkers.set(k, m); } want.set(k, m); }
    const mine = shown.get(group) || new Map();
    mine.forEach((m, k) => { if (!want.has(k)) group.removeLayer(m); });
    want.forEach((m, k) => { if (!mine.has(k)) group.addLayer(m); });
    shown.set(group, want);
    if (scMarkers.size > 8000) for (const k of scMarkers.keys()) { if (![...shown.values()].some((w) => w.has(k))) scMarkers.delete(k); if (scMarkers.size < 5000) break; }
  }
  const tripOnScreen = () => !!plan && view === "plan" && !$("#results").hidden;
  const utilIcon = (em) => L.divIcon({ className: "", html: `<div class="mk-util ${em}">${icon(em, "ic e")}</div>`, iconSize: [21, 21], iconAnchor: [10, 10] });
  // ---- a fuel station: photos, every fuel and its price, AdBlue, opening hours
  const GFUEL_NAME = { DIESEL: "Diesel", PREMIUM_DIESEL: "Premium diesel", TRUCK_DIESEL: "Truck diesel", BIO_DIESEL: "Bio diesel", REGULAR_UNLEADED: "Unleaded 91", SP91: "Unleaded 91", SP91_E10: "E10", SP95: "Premium 95", MIDGRADE: "Premium 95", SP98: "Premium 98", PREMIUM: "Premium 98", LPG: "LPG", E85: "E85", E80: "E80", METHANE: "Methane" };
  const FUEL_ORDER = ["Diesel", "Premium diesel", "Truck diesel", "Unleaded 91", "E10", "Premium 95", "Premium 98", "LPG", "E85", "Bio diesel"];
  const MY_FUEL = { diesel: /diesel/i, petrol: /unleaded|e10|premium 9/i, lpg: /lpg/i };
  // What travellers said most recently wins (the latest 5 reports within a year), then the map data
  const AD_SAY = { pump: "AdBlue at the pump", drums: "AdBlue in drums only", none: "No AdBlue" };
  function adblueVerdict(reports) {
    const recent = (reports || []).slice(0, 5);
    if (!recent.length) return null;
    const n = {}; recent.forEach((r) => { n[r.adblue] = (n[r.adblue] || 0) + 1; });
    const top = Object.keys(n).sort((a, b) => n[b] - n[a] || (recent.findIndex((r) => r.adblue === a) - recent.findIndex((r) => r.adblue === b)))[0];
    return { say: top, count: reports.length, latest: recent[0].created_at };
  }
  function adblueBlock(x, g, reports) {
    const v = adblueVerdict(reports);
    const head = v ? `<p class="fs-ad ${v.say === "none" ? "unknown" : "yes"}"><b>${AD_SAY[v.say]}</b><span>From ${v.count} traveller report${v.count === 1 ? "" : "s"}, latest ${esc(agoTime(v.latest))}.</span></p>` : adblueLine(x, g);
    const ask = window.CFCloud?.enabled && !isOffline() ? `<div class="fs-ask"><span>Been here? Help other vans:</span><div>${Object.entries({ pump: "At the pump", drums: "Drums only", none: "None" }).map(([k, t]) => `<button type="button" class="chip" data-adblue="${k}">${t}</button>`).join("")}</div></div>` : "";
    return `<div id="fsAd">${head}${ask}</div>`;
  }
  function wireAdblue(x, g) {
    $$("#fsAd [data-adblue]").forEach((b) => b.addEventListener("click", async () => {
      try {
        await CFCloud.adblueReport(x.lat, x.lon, b.dataset.adblue);
        toast("Thanks, that helps everyone with a diesel van", 2500);
        const reports = await soon(CFCloud.adblueNear(x.lat, x.lon), 6000, []);
        const box = $("#fsAd"); if (box) { box.outerHTML = adblueBlock(x, g, reports); wireAdblue(x, g); }
      } catch { toast("Couldn't send that. Check your signal and try again", 3000); }
    }));
  }
  function adblueLine(x, g) {
    const f = x.f || "", nm = `${x.name || ""} ${g?.name || ""}`;
    if (/A/.test(f) || /adblue/i.test(nm)) return `<p class="fs-ad yes"><b>AdBlue sold here</b><span>Recorded on OpenStreetMap. Check it's in stock at the pump.</span></p>`;
    if (/T/.test(f) || /truck ?stop|roadhouse|travel ?cent(re|er)|ampol foodary|bp truckstop/i.test(nm)) return `<p class="fs-ad maybe"><b>AdBlue likely</b><span>Truck stops and roadhouses usually sell AdBlue at the diesel pumps or in 10 L drums.</span></p>`;
    return `<p class="fs-ad unknown"><b>AdBlue not recorded</b><span>Most major servos sell 10 L drums inside. Truck stops have it at the pump.</span></p>`;
  }
  async function fuelStationInfo(x) {
    const box = $("#fsLive"); if (!box) return;
    const [gov, g, adReports] = await Promise.all([
      soon(govStationsNear({ lat: x.lat, lon: x.lon }, 250), 7000, []),
      CFG.googleKey && isPro() && !isOffline() ? soon((async () => {
        const j = await gfetch("https://places.googleapis.com/v1/places:searchNearby", { method: "POST",
          fieldMask: "places.id,places.displayName,places.location,places.fuelOptions,places.photos,places.formattedAddress,places.currentOpeningHours.openNow,places.regularOpeningHours.weekdayDescriptions,places.rating,places.userRatingCount,places.googleMapsUri",
          body: { includedTypes: ["gas_station"], maxResultCount: 3, rankPreference: "DISTANCE", locationRestriction: { circle: { center: { latitude: x.lat, longitude: x.lon }, radius: 150 } } } });
        return (j.places || [])[0] || null;
      })(), 9000, null) : null,
      window.CFCloud?.adblueNear && !isOffline() ? soon(CFCloud.adblueNear(x.lat, x.lon), 6000, []) : [],
    ]);
    if (!$("#fsLive")) return;
    const gs = gov.sort((a, b) => hav([x.lat, x.lon], [a.lat, a.lon]) - hav([x.lat, x.lon], [b.lat, b.lon]))[0];
    // prices: the government scheme wins (stations must report it); Google fills in the rest
    const rows = new Map();
    for (const o of g?.fuelOptions?.fuelPrices || []) {
      const nm = GFUEL_NAME[o.type]; if (!nm || !o.price) continue;
      rows.set(nm, { v: (+o.price.units || 0) + (o.price.nanos || 0) / 1e9, at: o.updateTime, by: "Google Maps" });
    }
    if (gs) for (const [k, v] of Object.entries(gs.all || {})) { const nm = GOV_NAME[k]; if (nm && +v > 0.5 && +v < 5) rows.set(nm, { v: +v, at: gs.updated, by: `${gs.state || ""} government price scheme`.trim() }); }
    const list = [...rows.entries()].sort((a, b) => FUEL_ORDER.indexOf(a[0]) - FUEL_ORDER.indexOf(b[0]));
    const mine = MY_FUEL[settings.fuel];
    const prices = list.length ? `<ul class="fs-prices">${list.map(([nm, r]) => `<li class="${mine?.test(nm) ? "mine" : ""}"><span>${esc(nm)}</span><b>${(r.v * 100).toFixed(1)}<small>c/L</small></b><em>${esc(agoTime(r.at))}${r.by ? ` · ${esc(r.by)}` : ""}</em></li>`).join("")}</ul>`
      : `<p class="msg">${isOffline() ? "No signal, so live prices can't be loaded." : "No live prices for this station yet."}</p>`;
    // photos (Google)
    let photos = "";
    if (g?.photos?.length) {
      const ph = (await Promise.all(g.photos.slice(0, 4).map(async (p) => {
        try { const m = await gfetch(`https://places.googleapis.com/v1/${p.name}/media?maxWidthPx=900&skipHttpRedirect=true`); const who = (p.authorAttributions || [])[0]; return m.photoUri ? { src: m.photoUri, credit: `${who?.displayName || "Google user"} · Google` } : null; } catch { return null; }
      }))).filter(Boolean);
      if (ph.length) photos = `<div class="gallery fs-gallery">${ph.map((p) => `<figure><img src="${esc(p.src)}" alt="" loading="lazy"><figcaption>${esc(p.credit)}</figcaption></figure>`).join("")}</div>`;
    }
    const hours = g?.regularOpeningHours?.weekdayDescriptions;
    const open = g?.currentOpeningHours?.openNow;
    const el = $("#fsLive"); if (!el) return;
    el.innerHTML = `${photos}
      ${g?.formattedAddress || gs?.addr ? `<p class="fs-addr">${esc(g?.formattedAddress || gs.addr)}</p>` : ""}
      ${open != null ? `<p class="fs-open ${open ? "ok" : "shut"}">${open ? "Open now" : "Closed now"}${/2/.test(x.f || "") ? " · open 24 hours" : ""}</p>` : /2/.test(x.f || "") ? `<p class="fs-open ok">Open 24 hours</p>` : ""}
      <h3 class="h2">Fuel prices</h3>${prices}
      ${adblueBlock(x, { name: g?.displayName?.text }, adReports)}
      ${hours?.length ? `<details class="fs-hours"><summary>Opening hours</summary><ul>${hours.map((h) => `<li>${esc(h)}</li>`).join("")}</ul></details>` : ""}
      ${g?.rating ? `<p class="fs-rate">★ ${g.rating.toFixed(1)} <small>Google (${(g.userRatingCount || 0).toLocaleString("en-AU")})</small>${g.googleMapsUri ? ` · <a href="${esc(g.googleMapsUri)}" target="_blank" rel="noopener">Google Maps</a>` : ""}</p>` : ""}
      ${!isPro() && CFG.googleKey && !isOffline() ? `<p class="fs-pro">Photos, opening hours and Google ratings for servos (where Google has them) come with Pro. <button type="button" class="linkish" id="fsPro">See Pro</button></p>` : ""}`;
    $("#fsPro")?.addEventListener("click", () => showPaywall("photos", () => openUtil(x, "fuel")));
    wireAdblue(x, { name: g?.displayName?.text });
    if (g?.displayName?.text && (!x.name || x.name === "Fuel station")) { const t = $("#detailBody .d-title"); if (t) t.textContent = g.displayName.text; }
  }
  function openUtil(x, kind) {
    const name = x.name || { fuel: "Fuel station", dump: "Dump point", water: x.tank ? "Water fill point" : "Drinking water tap" }[kind];
    const where = campDB.townNear?.(x.lat, x.lon);
    showDetail(`<div class="d-pad" style="padding-top:22px"><h2 class="d-title">${esc(name)}</h2>
      <p class="d-kind">${where ? `${where.d < 2000 ? "In" : `${km(where.d)} from`} ${esc(where.name)}` : ""}${me ? `${where ? " · " : ""}${km(hav([me.lat, me.lon], [x.lat, x.lon]))} from you` : ""}</p>
      ${kind === "fuel" ? `<div id="fsLive" class="fs-live"><p class="msg"><span class="spinner"></span>${isPro() ? "Loading photos and prices" : "Loading prices"}</p></div>` : ""}
      <div class="stop-actions" style="margin-top:12px"><a class="cta" href="${navUrl({ lat: x.lat, lon: x.lon, name }, "apple")}" target="_blank" rel="noopener">${icon("nav")}Directions</a></div>
      <p class="caveat">${kind === "fuel" ? `Prices from the state government price schemes${isPro() && CFG.googleKey ? " and Google Maps" : ""}. ` : "From OpenStreetMap. "}${kind === "water" ? "Check the water is drinkable before you rely on it." : kind === "dump" ? "Check it's open before you rely on it." : "Opening hours and prices can change."}</p></div>`);
    if (kind === "fuel") fuelStationInfo(x);
  }
  let scT = 0;
  function renderScope() {
    clearTimeout(scT);
    scT = setTimeout(() => {
      const z = map.getZoom(), b = map.getBounds().pad(0.15);
      const bb = [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()];
      // must-sees: the big ones from far out, every one once you're closer
      const minStar = z < 5.5 ? 3 : z < 7.5 ? 2 : 0;
      // one marker per patch of screen (about 46 px), the best-known first, so zoomed out it stays tidy
      const cellDeg = (360 / Math.pow(2, z)) * (46 / 256), taken = new Set();
      const sights = !layers.sights ? [] : POIS.filter((x) => (x.star || 0) >= minStar && b.contains([x.lat, x.lon]))
        .sort((a, c) => (c.star || 0) - (a.star || 0))
        .filter((x) => { const k = `${Math.floor(x.lat / cellDeg)},${Math.floor(x.lon / cellDeg)}`; if (taken.has(k)) return false; taken.add(k); return true; });
      syncLayer(sightLayer, scShown, sights, (x) => `s|${x.id}`, (x) => {
        const m = L.marker([x.lat, x.lon], { icon: L.divIcon({ className: "", html: `<div class="mk-see${x.star >= 3 ? " star" : ""}">${x.emoji}</div>`, iconSize: x.star >= 3 ? [34, 34] : [30, 30], iconAnchor: x.star >= 3 ? [17, 17] : [15, 15] }), title: x.name, keyboard: true, zIndexOffset: 400 });
        m.on("click", () => openPoi(x.id)); return m;
      });
      const close = z >= LAYER_ZOOM && campDB.has();
      // camps (Explore draws its own; a trip shows its own)
      let camps = [];
      if (close && view !== "explore" && !tripOnScreen() && ["free", "paid", "parks", "rest"].some((k) => layers[k])) {
        const res = campDB.inArea(bb, 0);
        camps = mergeSources(res.camps, userCampsIn(bb), res.ramps, res.dumps).filter((c) => !c.closed && layerOK(c));
      }
      syncLayer(scopeCamps, scShown, camps, (c) => `c|${c.id}|${c.cpark ? 1 : 0}`, (c) => campMarker(c));
      const utils = [];
      if (close && z >= LAYER_ZOOM) {
        if (layers.fuel) campDB.fuelInBox(bb).forEach((x) => utils.push({ ...x, k: "fuel" }));
        if (layers.dump) (campDB.inArea(bb, 0).dumps || []).forEach((x) => utils.push({ ...x, k: "dump" }));
        if (layers.water) campDB.waterIn(bb).forEach((x) => utils.push({ ...x, k: "water" }));
      }
      // fuel, dump and water: one per small patch of screen until you're right in close
      const uCell = (360 / Math.pow(2, z)) * (26 / 256), uTaken = new Set();
      const utilsShown = z >= 14 ? utils : utils.filter((x) => { const k = `${x.k}|${Math.floor(x.lat / uCell)},${Math.floor(x.lon / uCell)}`; if (uTaken.has(k)) return false; uTaken.add(k); return true; });
      // fuel prices on the map (government price feeds), once you're zoomed in on a town
      const priced = layers.fuel && z >= 12 ? mapFuelPrices(bb, utilsShown) : null;
      syncLayer(utilLayer, scShown, utilsShown.slice(0, 600), (x) => `u|${x.k}|${x.id}|${x._p ? x._p.toFixed(3) + (x._cheap ? "c" : "") : ""}`, (x) => {
        const m = L.marker([x.lat, x.lon], { icon: x._p ? priceIcon(x._p, x._cheap) : utilIcon(x.k), title: x.name || x.k, keyboard: true, zIndexOffset: x._p ? 300 : 200 });
        m.on("click", () => openUtil(x, x.k)); return m;
      });
    }, 120);
  }
  // ---- fuel prices for the stations on screen, from the government feeds (cached for 15 minutes per area)
  const fuelAreaCache = new Map();
  const priceIcon = (v, cheap) => L.divIcon({ className: "", html: `<div class="mk-price${cheap ? " cheap" : ""}">${icon("fuel", "ic e")}<b>${(v * 100).toFixed(1)}</b></div>`, iconSize: [64, 22], iconAnchor: [32, 11] });
  function mapFuelPrices(bb, utils) {
    if (isOffline() || !window.CFCloud?.fuelPricesIn) return null;
    const lat = (bb[0] + bb[2]) / 2, lon = (bb[1] + bb[3]) / 2;
    const key = `${lat.toFixed(1)},${lon.toFixed(1)}`, hit = fuelAreaCache.get(key);
    const radius = Math.min(40000, Math.max(hav([bb[0], bb[1]], [bb[2], bb[3]]) / 2 + 2000, 8000));
    if (!hit || Date.now() - hit.t > 15 * 60000) {
      if (!hit?.loading) {
        fuelAreaCache.set(key, { t: hit?.t || 0, rows: hit?.rows || [], loading: true });
        CFCloud.fuelPricesIn(lat, lon, radius).then((rows) => { fuelAreaCache.set(key, { t: Date.now(), rows: rows || [] }); renderScope(); })
          .catch(() => fuelAreaCache.set(key, { t: Date.now(), rows: [] }));
      }
      if (!hit?.rows?.length) return "loading";
    }
    const rows = fuelAreaCache.get(key).rows;
    let best = Infinity;
    for (const x of utils) {
      if (x.k !== "fuel") continue;
      const g = rows.find((r) => Math.abs(r.lat - x.lat) < 0.0015 && Math.abs(r.lon - x.lon) < 0.0015 && hav([x.lat, x.lon], [r.lat, r.lon]) < 150);
      const pr = g && govPrice(g); x._p = pr?.price || 0; x._cheap = false;
      if (x._p && x._p < best) best = x._p;
    }
    for (const x of utils) if (x._p && x._p <= best + 0.005) x._cheap = true;
    return "ok";
  }
  map.on("moveend", renderScope);
  if (window.MutationObserver) new MutationObserver(renderScope).observe($("#results"), { attributes: true, attributeFilter: ["hidden"] });
  campDB.ready().then(renderScope);

  // ---------------------------------------------------------------- SAVED
  function renderSaved() {
    const trips = store.get("cf-trips", []), camps = store.get("cf-camps", []);
    $("#savedTrips").innerHTML = trips.length ? trips.map((t) => `<li class="trip-item">
        <b>${esc(short(t.from.name))} to ${esc(short(t.to.name))}</b>
        <span class="help">${km(t.km)}, ${t.nights} night${t.nights === 1 ? "" : "s"}</span>
        <span class="row"><button class="btn" data-load="${t.id}" type="button">Open</button><button class="icon-btn" data-del="${t.id}" type="button" aria-label="Delete trip">${icon("close")}</button></span>
      </li>`).join("")
      : `<li class="empty">Plan a trip and tap Save to keep it here.</li>`;
    $("#savedCamps").innerHTML = camps.length ? camps.map((c) => `<li>${campCard(c)}</li>`).join("") : `<li class="empty">Tap Save on any camp to keep it here.</li>`;
    const mine = userCamps();
    $("#mineCamps").innerHTML = mine.length ? mine.map((c) => `<li>${campCard(c)}</li>`).join("") : `<li class="empty">Know a good spot? Add it by dropping a pin on the map or entering its coordinates.</li>`;
    renderOffline();
    renderAccount();
    renderJournal();
  }
  $("#savedTrips").addEventListener("click", (e) => {
    const del = e.target.closest("[data-del]"), load = e.target.closest("[data-load]");
    const trips = store.get("cf-trips", []);
    if (del) { store.set("cf-trips", trips.filter((t) => String(t.id) !== del.dataset.del)); renderSaved(); return; }
    if (!load) return;
    const t = trips.find((x) => String(x.id) === load.dataset.load); if (t) loadTrip(t);
  });
  function loadTrip(t) {
    setView("plan");
    const f = $("#from"), to = $("#to");
    f.value = t.from.name; f.dataset.lat = t.from.lat; f.dataset.lon = t.from.lon; $("#useHere").hidden = true; unlive();
    to.value = t.to.name; to.dataset.lat = t.to.lat; to.dataset.lon = t.to.lon;
    setNights(t.opts?.retOut ?? t.nights);
    viaStops = (t.vias || []).map((v) => ({ ...v })); seeIds.clear(); (t.see || []).forEach((id) => seeIds.add(id)); renderVia();
    pendingStays = t.stays && Object.keys(t.stays).length ? { ...t.stays } : null;
    const pick = (name, v) => { const el = $(`input[name="${name}"][value="${v}"]`); if (el) el.checked = true; };
    pick("rig", t.opts.rig); pick("cost", t.opts.cost); pick("detour", t.opts.detour); pick("tripType", t.opts.ret ? "ret" : "one"); if (t.opts.retBack != null) { setThere(t.opts.retThere); setBack(t.opts.retBack); pick("retWay", t.opts.retWay || "diff"); } retSum();
    $$("#planWants input").forEach((i) => (i.checked = (t.opts.wants || []).includes(i.value)));
    $("#planForm").hidden = false; $("#results").hidden = true;
    $("#planForm").requestSubmit();
  }
  $("#savedCamps").addEventListener("click", (e) => { const card = e.target.closest(".camp-card"); if (card) openDetail(findCamp(card.dataset.id)); });
  $("#mineCamps").addEventListener("click", (e) => { const card = e.target.closest(".camp-card"); if (card) openDetail(userCamps().find((c) => c.id === card.dataset.id)); });

  // ---------------------------------------------------------------- ADD A CAMP (drop a pin or type coordinates)
  let pinFor = null; // existing camp being edited, or null for new
  const fmt5 = (n) => (+n).toFixed(5);
  function startPinMode(existing = null) {
    pinFor = existing;
    closeDetail();
    if (existing) map.setView([existing.lat, existing.lon], 16);
    else if (map.getZoom() < 12) map.setView(me ? [me.lat, me.lon] : map.getCenter(), me ? 15 : 12);
    setSheet("peek");
    $("#pinMode").hidden = false; $("#app").classList.add("pinning");
    updatePinCoords();
  }
  function endPinMode() { $("#pinMode").hidden = true; $("#app").classList.remove("pinning"); setSheet("half"); }
  function updatePinCoords() { const c = map.getCenter(); $("#pinCoords").textContent = `${fmt5(c.lat)}, ${fmt5(c.lng)}`; }
  map.on("move", () => { if (!$("#pinMode").hidden) updatePinCoords(); });
  $("#addBtn").addEventListener("click", () => startPinMode());
  $("#addFromSaved").addEventListener("click", () => startPinMode());
  $("#pinCancel").addEventListener("click", endPinMode);
  $("#pinUse").addEventListener("click", () => { const c = map.getCenter(); endPinMode(); openAddCamp(pinFor, { lat: c.lat, lon: c.lng }); });
  $("#pinType").addEventListener("click", () => { endPinMode(); openAddCamp(pinFor, null, true); });

  // Accepts "-24.21, 151.90", "-24.21 151.90", "24°12'36"S 151°54'E" and Google Maps links
  function parseCoords(text) {
    const t = String(text || "").trim();
    const at = t.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/) || t.match(/[?&](?:q|ll|daddr)=(-?\d+\.\d+),\s*(-?\d+\.\d+)/);
    if (at) return check(+at[1], +at[2]);
    const dms = [...t.matchAll(/(\d+(?:\.\d+)?)\s*°\s*(?:(\d+(?:\.\d+)?)\s*['′]\s*)?(?:(\d+(?:\.\d+)?)\s*["″]\s*)?([NSEW])/gi)];
    if (dms.length === 2) {
      const v = dms.map((m) => { let d = +m[1] + (+m[2] || 0) / 60 + (+m[3] || 0) / 3600; if (/[SW]/i.test(m[4])) d = -d; return { d, ax: /[NS]/i.test(m[4]) ? "lat" : "lon" }; });
      const lat = v.find((x) => x.ax === "lat")?.d, lon = v.find((x) => x.ax === "lon")?.d;
      return check(lat, lon);
    }
    const nums = t.match(/-?\d+(?:\.\d+)?/g);
    if (nums && nums.length >= 2) {
      let lat = +nums[0], lon = +nums[1];
      if (Math.abs(lat) > 90 && Math.abs(lon) <= 90) [lat, lon] = [lon, lat];
      if (lat > 0 && lat < 45 && lon > 110) lat = -lat; // Australians often drop the minus sign
      return check(lat, lon);
    }
    return null;
    function check(lat, lon) {
      if (!isFinite(lat) || !isFinite(lon)) return null;
      if (lat > -45 && lat < -9 && lon > 112 && lon < 155) return { lat, lon };
      return { lat, lon, outside: true };
    }
  }

  function openAddCamp(existing = null, at = null, typeCoords = false) {
    const c = existing || {};
    const pos = at || (existing ? { lat: c.lat, lon: c.lon } : null);
    const chk = (id, label, on) => `<label><input type="checkbox" name="am" value="${id}" ${on ? "checked" : ""}><span>${icon(AMEN_ICON[id], "ic sm")}${label}</span></label>`;
    const rigChk = (id, label, on) => `<label><input type="checkbox" name="suit" value="${id}" ${on ? "checked" : ""}><span>${label}</span></label>`;
    const price = c.cost === "paid" ? "paid" : c.donation ? "donation" : "free";
    showDetail(`<div class="d-pad" style="padding-top:22px">
      <h2 class="d-title">${existing ? "Edit camp" : "Add a camp"}</h2>
      <p class="d-kind">${existing ? "Changes are saved on this phone." : "Share a spot you've stayed at. It's saved on this phone and shows on your map and trips."}</p>
      <form id="addForm" class="add-form" novalidate>
        <div class="field">
          <label for="acCoords">Location</label>
          <div class="coord-row">
            <input id="acCoords" type="text" inputmode="decimal" placeholder="-24.21234, 151.90123" value="${pos ? `${fmt5(pos.lat)}, ${fmt5(pos.lon)}` : ""}" ${typeCoords ? "autofocus" : ""}>
            <button class="icon-btn" type="button" id="acPin" aria-label="Drop a pin on the map">${icon("pin")}</button>
          </div>
          <p class="help" id="acCoordHelp">Paste coordinates or a Google Maps link, or tap the pin to place it on the map.</p>
        </div>
        <div class="field"><label for="acName">Camp name</label><input id="acName" type="text" maxlength="80" placeholder="e.g. Futter Creek free camp" value="${esc(c.named === false ? "" : c.name || "")}"></div>
        <fieldset class="group"><legend class="label">Price</legend>
          <div class="seg" id="acPriceSeg">
            <label><input type="radio" name="acPrice" value="free" ${price === "free" ? "checked" : ""}><span>Free</span></label>
            <label><input type="radio" name="acPrice" value="donation" ${price === "donation" ? "checked" : ""}><span>Donation</span></label>
            <label><input type="radio" name="acPrice" value="paid" ${price === "paid" ? "checked" : ""}><span>Paid</span></label>
          </div>
          <div class="field" id="acChargeWrap" ${price === "paid" ? "" : "hidden"} style="margin-top:8px"><label for="acCharge">Cost per night</label><input id="acCharge" type="text" placeholder="e.g. $10 per vehicle" value="${esc(c.charge || "")}"></div>
        </fieldset>
        <fieldset class="group"><legend class="label">Suits</legend>
          <div class="amen-pick">${rigChk("tents", "Tents", c.tents !== false)}${rigChk("caravans", "Caravans", c.caravans === true)}${rigChk("motorhome", "Motorhomes", c.motorhome === true)}${rigChk("big", "Big rigs", c.bigRig === true)}</div>
        </fieldset>
        <fieldset class="group"><legend class="label">What's there</legend>
          <div class="amen-pick">${chk("toilets", "Toilets", c.a?.toilets)}${chk("water", "Drinking water", c.a?.water)}${chk("showers", "Showers", c.a?.showers)}${chk("dogs", "Dogs allowed", c.a?.dogs)}${chk("power", "Power", c.a?.power)}${chk("fires", "Campfires", c.a?.fires)}${chk("dump", "Dump point", c.a?.dumpOnSite)}${chk("boatramp", "Boat ramp", c.ramp)}</div>
        </fieldset>
        <div class="field"><label for="acStay">Maximum stay</label><input id="acStay" type="text" placeholder="e.g. 48 hours" value="${esc(c.maxstay || "")}"></div>
        <div class="field"><label for="acNotes">Notes</label><textarea id="acNotes" rows="3" placeholder="Road in, phone signal, best sites, anything worth knowing">${esc(c.desc || "")}</textarea></div>
        <div class="field"><label for="acPhoto">Photo</label><input id="acPhoto" type="file" accept="image/*"><img id="acPreview" class="ac-preview" alt="Your photo of this camp" ${c.photo ? `src="${esc(c.photo)}"` : "hidden"}></div>
        <p class="help">${window.CFCloud?.signedIn?.() ? "Because you're signed in, this camp and its photo will be shared with other travellers." : "This camp stays on your phone. Sign in to share it with other travellers."} Only add photos you took, and leave out people's faces and number plates. <a href="https://gonelappin.au/terms.html" data-legal="terms">Terms</a></p>
        <button class="cta" type="submit">${existing ? "Save changes" : "Add camp"}</button>
        <p class="msg" id="acMsg" role="status" aria-live="polite"></p>
      </form></div>`);
    let photo = c.photo || "";
    const coordIn = $("#acCoords");
    const showCoordState = () => {
      const r = parseCoords(coordIn.value), help = $("#acCoordHelp");
      if (!coordIn.value.trim()) { help.textContent = "Paste coordinates or a Google Maps link, or tap the pin to place it on the map."; help.className = "help"; return; }
      if (!r) { help.textContent = "Couldn't read those coordinates. Try a format like -24.21234, 151.90123"; help.className = "help is-error"; return; }
      help.textContent = r.outside ? "That spot is outside Australia. Check the numbers." : `Pin at ${fmt5(r.lat)}, ${fmt5(r.lon)}`;
      help.className = r.outside ? "help is-error" : "help";
    };
    coordIn.addEventListener("input", showCoordState); showCoordState();
    $("#acPin").addEventListener("click", () => {
      const r = parseCoords(coordIn.value);
      if (r && !r.outside) map.setView([r.lat, r.lon], 16);
      startPinMode(existing);
    });
    $("#acPriceSeg").addEventListener("change", () => ($("#acChargeWrap").hidden = $('input[name="acPrice"]:checked').value !== "paid"));
    $("#acPhoto").addEventListener("change", async (e) => {
      const f = e.target.files?.[0]; if (!f) return;
      photo = await shrinkImage(f, 1100);
      const img = $("#acPreview"); img.src = photo; img.hidden = false;
    });
    $("#addForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const msg = $("#acMsg"); msg.className = "msg";
      const r = parseCoords(coordIn.value);
      if (!r) { msg.className = "msg is-error"; msg.textContent = "Add the camp's location: drop a pin or enter coordinates."; return; }
      if (r.outside) { msg.className = "msg is-error"; msg.textContent = "That location is outside Australia. Check the coordinates."; return; }
      const name = $("#acName").value.trim();
      if (!name) { msg.className = "msg is-error"; msg.textContent = "Give the camp a name so you can find it again."; $("#acName").focus(); return; }
      const am = new Set($$('input[name="am"]:checked').map((i) => i.value));
      const suit = new Set($$('input[name="suit"]:checked').map((i) => i.value));
      const priceV = $('input[name="acPrice"]:checked').value;
      const camp = {
        id: existing?.id || `user/${Date.now().toString(36)}`, lat: r.lat, lon: r.lon, tags: {}, source: "user",
        name, named: true, kind: "Traveller-added camp",
        cost: priceV === "paid" ? "paid" : "free", donation: priceV === "donation", charge: priceV === "paid" ? $("#acCharge").value.trim() : "",
        a: { toilets: am.has("toilets") || null, water: am.has("water") || null, showers: am.has("showers") || null, dogs: am.has("dogs") || null, power: am.has("power") || null, fires: am.has("fires") || null, dumpOnSite: am.has("dump") || null },
        ramp: am.has("boatramp"), rampM: am.has("boatramp") ? 0 : Infinity, dumpM: am.has("dump") ? 0 : Infinity,
        tents: suit.has("tents"), caravans: suit.has("caravans") || null, motorhome: suit.has("motorhome") || null, bigRig: suit.has("big"), backcountry: false,
        maxstay: $("#acStay").value.trim(), access: "", website: "", phone: "", operator: "", hours: "",
        desc: $("#acNotes").value.trim(), image: "", commons: "", photo,
        added: existing?.added || new Date().toISOString(), updated: new Date().toISOString(),
      };
      const list = userCamps().filter((x) => x.id !== camp.id);
      list.unshift(camp);
      if (!store.set("cf-user-camps", list)) { msg.className = "msg is-error"; msg.textContent = "Your phone's storage is full. Remove the photo and try again."; return; }
      if (existing?.cloudId) camp.cloudId = existing.cloudId;
      const finish = (c, msgText) => {
        const l = userCamps().filter((x) => x.id !== c.id && x.id !== camp.id); l.unshift(c);
        try { store.set("cf-user-camps", l); } catch { /* keep going */ }
        refreshAfterUserChange(); toast(msgText); openDetail(c);
      };
      if (window.CFCloud?.signedIn()) {
        msg.innerHTML = `<span class="spinner"></span>Sharing with other travellers`;
        window.CFCloud.saveCamp(camp)
          .then((shared) => finish({ ...shared, id: camp.id, source: "user", photo: shared.photo || camp.photo }, existing ? "Camp updated for everyone" : "Camp shared with other travellers"))
          .catch(() => finish(camp, "Saved on this phone. Couldn't share it right now."));
        return;
      }
      refreshAfterUserChange();
      toast(existing ? "Camp updated" : "Camp added");
      openDetail(camp);
    });
  }
  function shrinkImage(file, max) {
    return new Promise((res) => {
      const img = new Image(), url = URL.createObjectURL(file);
      img.onload = () => {
        const k = Math.min(1, max / Math.max(img.width, img.height));
        const cv = document.createElement("canvas"); cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
        cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
        URL.revokeObjectURL(url); res(cv.toDataURL("image/jpeg", 0.78));
      };
      img.onerror = () => res("");
      img.src = url;
    });
  }
  function refreshAfterUserChange() {
    exCache.clear();
    if (view === "explore") loadExplore();
    if (view === "saved") renderSaved();
    if (plan) { const mine = userCamps(); plan.camps = plan.camps.filter((c) => c.source !== "user" || mine.some((m) => m.id === c.id)); }
  }

  // ---------------------------------------------------------------- OFFLINE DOWNLOADS
  const sizeOf = (o) => { const n = JSON.stringify(o).length; return n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1000))} KB`; };
  async function saveTripOffline() {
    if (!plan) return;
    const btn = $("#offlineTrip"); btn.disabled = true;
    try {
      const steps = [];
      for (let i = 0; i < plan.picks.length + 1; i++) {
        const from = i === 0 ? plan.from : plan.picks[i - 1].camp || plan.from;
        const to = i < plan.picks.length ? plan.picks[i].camp : plan.to;
        if (!to) { steps.push(null); continue; }
        try { const r = await osrm([from, to], true); steps.push({ distance: r.distance, duration: r.duration, steps: r.legs.flatMap((l) => l.steps).map((s) => ({ maneuver: s.maneuver, name: s.name, ref: s.ref, text: s.text, distance: s.distance })), pts: r.geometry.coordinates }); }
        catch { steps.push(null); }
      }
      const pack = {
        id: `trip-${Date.now()}`, type: "trip", name: `${short(plan.from.name)} to ${short(plan.to.name)}`, created: new Date().toISOString(),
        camps: plan.camps.map(({ _d, ...c }) => c),
        plan: { from: plan.from, to: plan.to, nights: plan.nights, opts: plan.opts, route: { distance: plan.route.distance, duration: plan.route.duration, geometry: plan.route.geometry }, picks: plan.picks.map((p) => ({ target: p.target, warn: p.warn, camp: p.camp?.id || null, alts: p.alts.map((a) => a.id) })), legs: steps },
      };
      await idb.put(pack);
      toast(`Saved for no signal: ${pack.camps.length} camps and directions`);
      refreshOfflinePill?.();
      btn.classList.add("is-on");
    } catch { toast("Couldn't save the download. Check your phone's storage."); }
    finally { btn.disabled = false; }
  }
  $("#offlineTrip").addEventListener("click", saveTripOffline);

  // Explore's download button: the whole state's map (camps, fuel and water are always on the phone already)
  function exploreDownloadLabel() {
    const st = stateMapAt(map.getCenter().lat, map.getCenter().lng);
    const btn = $("#offlineArea"); if (!btn) return;
    btn.textContent = !st ? "Download area" : mapsState.have.has(st.id) ? `${st.short} map saved ✓` : mapsState.busy.has(st.id) ? `Downloading ${st.short}…` : `Download ${st.short} map`;
  }
  async function saveAreaOffline() {
    const st = stateMapAt(map.getCenter().lat, map.getCenter().lng);
    if (st && nativeMaps) { openOffline(st.id); return; }
    const b = map.getBounds(), btn = $("#offlineArea");
    const inView = exploreCamps.filter((c) => b.contains([c.lat, c.lon]));
    if (!inView.length) return toast("No camps here to download");
    btn.disabled = true;
    try {
      const name = (await searchNearName(map.getCenter())) || `Area near ${fmt5(map.getCenter().lat)}, ${fmt5(map.getCenter().lng)}`;
      await idb.put({ id: `area-${Date.now()}`, type: "area", name, created: new Date().toISOString(), bbox: [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()], camps: inView.map(({ _d, ...c }) => c) });
      toast(`Saved ${inView.length} camps around ${name} for offline`);
    } catch { toast("Couldn't save the download. Check your phone's storage."); }
    finally { btn.disabled = false; }
  }
  async function searchNearName(ll) {
    if (nativeGeocode) { try { const g = await nativeGeocode({ lat: ll.lat, lon: ll.lng }, 6000); const n = g.locality || g.sub || g.name; if (n) return n; } catch { /* web lookup below */ } }
    try {
      const j = await fetchJSON(`https://photon.komoot.io/reverse?lat=${ll.lat}&lon=${ll.lng}&lang=en`, {}, 6000);
      const p = j.features?.[0]?.properties || {};
      return p.city || p.town || p.village || p.name || p.county || "";
    } catch { return ""; }
  }
  $("#offlineArea").addEventListener("click", saveAreaOffline);

  async function renderOffline() {
    let packs = [];
    try { packs = (await idb.all()).sort((a, b) => b.created.localeCompare(a.created)); } catch { /* storage unavailable */ }
    $("#offlinePacks").innerHTML = packs.length ? packs.map((p) => `<li class="trip-item">
        <b>${esc(p.name)}</b>
        <span class="help">${p.type === "trip" ? "Trip" : "Area"}, ${p.camps.length} camps, ${sizeOf(p)}</span>
        <span class="row">${p.type === "trip" ? `<button class="btn" data-open-pack="${esc(p.id)}" type="button">Open</button>` : `<button class="btn" data-show-pack="${esc(p.id)}" type="button">Show</button>`}<button class="icon-btn" data-del-pack="${esc(p.id)}" type="button" aria-label="Delete download">${icon("close")}</button></span>
      </li>`).join("")
      : `<li class="empty">Download a trip or an area to see its camps with no signal. Open a trip and tap Trip details, then Download for no signal. Or download the map for an area from the Map tab.</li>`;
  }
  $("#offlinePacks").addEventListener("click", async (e) => {
    const del = e.target.closest("[data-del-pack]"), openP = e.target.closest("[data-open-pack]"), show = e.target.closest("[data-show-pack]");
    const packs = await idb.all().catch(() => []);
    if (del) { await idb.del(del.dataset.delPack); renderOffline(); toast("Download deleted"); return; }
    if (show) {
      const p = packs.find((x) => x.id === show.dataset.showPack); if (!p) return;
      setView("explore");
      const [s, w, n, e2] = p.bbox; map.fitBounds([[s, w], [n, e2]]);
      return;
    }
    if (openP) {
      const p = packs.find((x) => x.id === openP.dataset.openPack); if (!p) return;
      const byId = new Map(p.camps.map((c) => [c.id, c]));
      const line = buildLine(p.plan.route);
      plan = {
        from: p.plan.from, to: p.plan.to, nights: p.plan.nights, opts: p.plan.opts, route: p.plan.route, line, camps: p.camps,
        picks: p.plan.picks.map((x) => ({ target: x.target, warn: x.warn, camp: x.camp ? byId.get(x.camp) : null, alts: x.alts.map((id) => byId.get(id)).filter(Boolean) })),
        legs: p.plan.legs, offline: true,
      };
      setView("plan"); showPlan();
    }
  });

  // ---------------------------------------------------------------- CHECK-INS ("is it still free?")
  const CI_TEXT = { free: "Still free", price_changed: "Price changed", closed: "Closed", full: "Full", great: "Great spot" };
  // "How busy is it right now?" reports, kept low-key
  const CROWD = [["quiet", "Quiet"], ["some", "A few"], ["busy", "Busy"], ["full", "Full"]];
  const CROWD_TEXT = { quiet: "Quiet", some: "A few people", busy: "Busy", full: "Full" };
  const crowdOf = (r) => (r?.note || "").startsWith("crowd:") ? r.note.slice(6) : null;
  const crowdLine = (r) => { const k = crowdOf(r); if (!k || Date.now() - Date.parse(r.created_at) > 36 * 3600e3) return ""; return `${CROWD_TEXT[k] || k} right now · ${agoTime(r.created_at)}`; };
  async function sendCrowd(campId, k) {
    if (!window.CFCloud?.enabled) throw new Error("off");
    if (!window.CFCloud.signedIn()) { toast("Sign in (free) to report"); goSignIn(); throw new Error("signin"); }
    await window.CFCloud.checkin(campId, k === "full" ? "full" : "great", `crowd:${k}`);
  }
  const crowdCache = new Map();
  async function crowdTags() {
    if (!window.CFCloud?.enabled) return;
    const cards = $$(".camp-card[data-id]:not([data-cw])");
    cards.forEach((el) => (el.dataset.cw = "1"));
    const ids = [...new Set(cards.map((el) => el.dataset.id))].filter((id) => !crowdCache.has(id));
    if (ids.length) { try { const rows = await window.CFCloud.crowdFor([...new Set(ids.flatMap((id) => campKeys(id)))]); ids.forEach((id) => { const ks = campKeys(id); crowdCache.set(id, rows.find((r) => ks.includes(r.camp_key)) || null); }); } catch { return; } }
    cards.forEach((el) => { const r = crowdCache.get(el.dataset.id), line = r && crowdLine(r); if (line && el.isConnected && !el.querySelector(".cc-crowd")) el.querySelector(".cc-meta")?.insertAdjacentHTML("beforeend", `<span class="cc-crowd ${crowdOf(r)}">${esc(CROWD_TEXT[crowdOf(r)])} now</span>`); });
  }
  function ago(iso) {
    const d = (Date.now() - Date.parse(iso)) / 86400000;
    if (d < 1) return "today"; if (d < 2) return "yesterday"; if (d < 30) return `${Math.floor(d)} days ago`;
    if (d < 365) return `${Math.floor(d / 30)} month${d >= 60 ? "s" : ""} ago`; return "over a year ago";
  }
  async function wireCheckins(c) {
    const box = $("#checkinBox"); if (!box) return;
    const latest = $("#ciLatest");
    if (!window.CFCloud?.enabled) { latest.textContent = "Check-ins will appear here once sharing is switched on."; }
    else { latest.textContent = "Loading…"; window.CFCloud.latestCheckins(campKeys(c.id)).then((list) => {
      if (!$("#ciLatest")) return;
      const cw = list.find((r) => crowdLine(r)), plain = list.filter((r) => !crowdOf(r));
      if (cw) { $("#crowdNow").hidden = false; $("#crowdNow").textContent = crowdLine(cw); }
      latest.textContent = plain.length ? `${CI_TEXT[plain[0].status]}, reported ${ago(plain[0].created_at)}${plain.length > 1 ? ` (${plain.length} recent reports)` : ""}` : "No reports yet. Be the first.";
    }).catch(() => (latest.textContent = "Couldn't load reports just now")); }
    box.addEventListener("click", async (e) => {
      const cb = e.target.closest("[data-crowd]");
      if (cb) {
        try { await sendCrowd(c.id, cb.dataset.crowd); $("#crowdNow").hidden = false; $("#crowdNow").textContent = `${CROWD_TEXT[cb.dataset.crowd]} right now · just now (you)`; crowdCache.delete(c.id); toast("Thanks! That helps other travellers"); }
        catch (err) { if (err?.message === "off") toast("Check-ins aren't switched on in this version yet"); else if (err?.message !== "signin") toast("Couldn't send that. Try again with signal."); }
        return;
      }
      const b = e.target.closest("[data-ci]"); if (!b) return;
      if (!window.CFCloud?.enabled) return toast("Check-ins aren't switched on in this version yet");
      if (!window.CFCloud.signedIn()) { toast("Sign in (free) to report"); return goSignIn(); }
      try {
        await window.CFCloud.checkin(c.id, b.dataset.ci);
        latest.textContent = `${CI_TEXT[b.dataset.ci]}, reported today by you`;
        toast("Thanks, that helps other travellers");
      } catch { toast("Couldn't send that. Try again when you have signal."); }
    });
  }

  // ---------------------------------------------------------------- ACCOUNT
  function renderAccount() {
    const box = $("#accountBox"); if (!box) return;
    const C = window.CFCloud;
    if (!C?.enabled) {
      box.innerHTML = `<div class="acct"><b>Account</b><p class="help">Sharing camps between travellers isn't switched on in this version yet. Everything you add is kept on this phone.</p></div>`;
      return;
    }
    if (C.signedIn()) {
      box.innerHTML = `<div class="acct"><b>Signed in</b><p class="help">${esc(C.email())}. Camps you add are shared with other travellers, and your trip bookings sync across devices.</p>
        <div class="acct-btns"><button class="btn line" type="button" id="acctOut">Sign out</button><button class="btn line danger" type="button" id="acctDel">Delete account</button></div></div>`;
      $("#acctOut").addEventListener("click", async () => { await C.signOut().catch(() => {}); renderAccount(); toast("Signed out"); });
      $("#acctDel").addEventListener("click", async (e) => {
        if (e.currentTarget.dataset.sure !== "1") { e.currentTarget.dataset.sure = "1"; e.currentTarget.textContent = "Tap again to delete your account"; return; }
        try { await C.deleteAccount(); renderAccount(); toast("Account deleted"); } catch (err) { toast(err.message); }
      });
      return;
    }
    box.innerHTML = `<form class="acct" id="acctForm" novalidate><b>Sign in or create an account</b>
      <p class="help">Share the camps you add, report if spots are still free, and keep your trips on every device. We'll email you a 6-digit code, no password needed.</p>
      <div class="coord-row"><label class="sr" for="acctEmail">Email</label><input id="acctEmail" type="email" inputmode="email" autocomplete="email" placeholder="you@example.com"><button class="btn gold" type="submit" id="acctSend">Send link</button></div>
      <div class="coord-row" id="acctCodeRow" hidden><label class="sr" for="acctCode">Code</label><input id="acctCode" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="8" placeholder="6-digit code"><button class="btn gold" type="button" id="acctVerify">Sign in</button></div>
      <p class="msg" id="acctMsg" role="status" aria-live="polite"></p>
      <p class="help">By signing in you agree to the <a href="https://gonelappin.au/terms.html" data-legal="terms">Terms</a> and <a href="https://gonelappin.au/privacy.html" data-legal="privacy">Privacy policy</a>.</p>
      <details class="acct-pw"><summary>Sign in with a password</summary>
        <div class="coord-row"><label class="sr" for="acctPw">Password</label><input id="acctPw" type="password" autocomplete="current-password" placeholder="Password"><button class="btn line" type="button" id="acctPwGo">Sign in</button></div>
      </details></form>`;
    const msg = $("#acctMsg");
    liftInput($("#acctEmail"), { title: "Your email", hint: "We'll email you a sign-in link and a 6-digit code.", action: "Send", check: emailCheck, onGo: () => $("#acctForm").requestSubmit() });
    liftInput($("#acctCode"), () => ({ title: "Sign-in code", hint: `Type or paste the 6-digit code we sent to <b>${esc($("#acctEmail").value.trim())}</b>.`, action: "Sign in", code: true, check: codeCheck, onGo: () => $("#acctVerify").click() }));
    $("#acctPwGo").addEventListener("click", async () => {
      const email = $("#acctEmail").value.trim(), pw = $("#acctPw").value;
      if (!email || !pw) { msg.className = "msg is-error"; msg.textContent = "Enter your email above and your password."; return; }
      msg.className = "msg"; msg.innerHTML = `<span class="spinner"></span>Signing in`;
      try { await C.signInPassword(email, pw); await afterSignIn(); renderAccount(); toast("Signed in"); }
      catch { msg.className = "msg is-error"; msg.textContent = "That email and password didn't work. Most accounts use the emailed code instead."; }
    });
    $("#acctForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const email = $("#acctEmail").value.trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { msg.className = "msg is-error"; msg.textContent = email ? "That email address doesn't look right. Check it and try again." : "Enter your email address."; return; }
      msg.className = "msg"; msg.innerHTML = `<span class="spinner"></span>Sending your sign-in email`;
      try { await C.sendCode(email); msg.innerHTML = `Email sent to <b>${esc(email)}</b>. Open it <b>on this phone</b> and tap the sign-in link. It brings you straight back here, signed in.<br><small>If your email shows a 6-digit code instead, type it below.</small>`; $("#acctCodeRow").hidden = false; }
      catch (err) { msg.className = "msg is-error"; msg.textContent = err.message; }
    });
    $("#acctVerify").addEventListener("click", async () => {
      const email = $("#acctEmail").value.trim(), code = $("#acctCode").value.trim();
      msg.className = "msg"; msg.innerHTML = `<span class="spinner"></span>Signing in`;
      try { await C.verifyCode(email, code); await afterSignIn(); renderAccount(); toast("Signed in"); }
      catch (err) { msg.className = "msg is-error"; msg.textContent = /expired|invalid/i.test(err.message) ? "That code didn't work. Check it, or send a new one." : err.message; }
    });
  }
  async function afterSignIn() {
    const C = window.CFCloud; if (!C?.signedIn()) return;
    // share camps that were only on this phone
    const local = userCamps();
    for (const c of local.filter((x) => !x.cloudId)) {
      try { const sh = await C.saveCamp(c); c.cloudId = sh.cloudId; if (sh.photo) c.photo = sh.photo; } catch { /* try again next time */ }
    }
    store.set("cf-user-camps", local);
    // merge trip notes, newest wins
    try {
      const remote = await C.loadTripNotes(), mine = notesAll();
      for (const [k, v] of Object.entries(remote)) if (!mine[k] || (v.updated || "") > (mine[k].updated || "")) mine[k] = v;
      store.set("cf-trip-notes", mine);
      for (const [k, v] of Object.entries(mine)) if (!remote[k] || (v.updated || "") > (remote[k].updated || "")) C.saveTripNotes(k, v).catch(() => {});
    } catch { /* offline */ }
    refreshAfterUserChange();
  }
  window.CFCloud?.onChange?.(() => { if (view === "account") renderAccount(); if (view === "me") renderMe(); });
  window.addEventListener("cf-auth-link", async (e) => {
    if (e.detail.ok) { await afterSignIn(); setView("account"); renderAccount(); toast("You're signed in"); }
    else toast(/expired|invalid/i.test(e.detail.text) ? "That sign-in link has expired. Send a new one from Me." : "Sign-in didn't work. Send a new link from Me.", 4500);
  });

  // ---------------------------------------------------------------- DESTINATION GUIDES and TRIP BOOKINGS
  const GUIDES = window.CF_GUIDES || [];
  const BOOK_TYPES = { ferry: "Ferry or barge", permit: "Vehicle permit", camping: "Camping booking", accommodation: "Accommodation", other: "Other" };
  const guideById = (id) => GUIDES.find((g) => g.id === id);
  function guidesNear(points) {
    return GUIDES.filter((g) => points.some(([la, lo]) => hav([la, lo], [g.area.lat, g.area.lon]) <= g.area.km * 1000));
  }
  function guidesForPlan(p) {
    if (!p) return [];
    const pts = [[p.to.lat, p.to.lon], [p.from.lat, p.from.lon], ...sample(p.line, 25000)];
    const byName = GUIDES.filter((g) => g.aliases.some((a) => `${p.to.name} ${p.from.name}`.toLowerCase().includes(a)));
    return [...new Set([...byName, ...guidesNear(pts)])];
  }
  const tripKey = (p) => p ? `${short(p.from.name)}|${short(p.to.name)}`.toLowerCase() : "no-trip";
  const notesAll = () => store.get("cf-trip-notes", {});
  const notesFor = (key) => notesAll()[key] || { bookings: [], ticks: {} };
  function saveNotes(key, n) { const all = notesAll(); all[key] = { ...n, updated: new Date().toISOString() }; store.set("cf-trip-notes", all); if (window.CFCloud?.signedIn()) window.CFCloud.saveTripNotes(key, all[key]).catch(() => {}); }

  function readyCount(g, key) { const t = notesFor(key).ticks[g.id] || []; return `${t.length} of ${g.checklist.length} ready`; }
  function guideCard(g, key) {
    return `<div class="guide-card slim">
      <div class="gc-main"><div class="gc-kicker">Trip essentials · ${readyCount(g, key)}</div><div class="gc-name">${esc(g.name)}</div></div>
      <button class="btn gold" type="button" data-guide="${esc(g.id)}">Open</button>
    </div>`;
  }
  function bookingRow(b) {
    const when = [b.date && new Date(b.date + "T00:00").toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" }), b.time].filter(Boolean).join(", ");
    return `<li class="booking"><div class="bk-main"><b>${esc(b.title || BOOK_TYPES[b.type])}</b><span>${esc(BOOK_TYPES[b.type] || "")}${when ? `, ${esc(when)}` : ""}</span>${b.ref ? `<span>Ref: <span class="ref">${esc(b.ref)}</span></span>` : ""}${b.notes ? `<span class="bk-notes">${esc(b.notes)}</span>` : ""}</div>
      <button class="icon-btn" type="button" data-edit-booking="${esc(b.id)}" aria-label="Edit booking">${icon("edit")}</button></li>`;
  }
  // How to get onto an island: the barge or ferry (with booking links), permits and what vehicles can go
  function islandCard(isl, trip = false) {
    const using = trip && plan?.route?.ferries ? plan.route.ferries.map((f) => f.name) : [];
    const cr = (isl.crossings || []).map((x, k) => `<li class="${using.includes(x.name) ? "is-using" : ""}"><div><b>${using.includes(x.name) ? `${icon("boat", "ic e")} ` : ""}${esc(x.name)}</b><small>${esc(x.who)} · ${x.mins >= 120 ? `about ${Math.round(x.mins / 60)} hours` : `about ${x.mins} min`} · ${esc(x.book)}</small></div>${trip && isl.crossings.length > 1 && !using.includes(x.name) ? `<button class="btn line" type="button" data-use-barge="${esc(isl.id)}:${k}">Use</button>` : ""}<a class="btn" href="${esc(x.url)}" target="_blank" rel="noopener">${/no booking/i.test(x.book) ? "Times" : "Book"}</a></li>`).join("");
    return `<div class="island-card${trip ? " trip" : ""}">
      <div class="ic-head"><span aria-hidden="true">${icon("boat", "ic e")}</span><b>${trip ? `This trip goes to ${esc(isl.name)}` : `On ${esc(isl.name)}`}</b>${isl.fourWD ? `<span class="ic-4wd">4WD only</span>` : isl.noCars ? `<span class="ic-4wd">No vehicles</span>` : ""}</div>
      ${cr ? `<p class="ic-sub">${isl.crossings.length > 1 ? (trip ? "Barges: you're booked through the one with the boat mark. Tap Use to switch" : "Getting there: pick a barge") : "Getting there"}</p><ul class="ic-list">${cr}</ul>` : ""}
      ${isl.note ? `<p class="ic-note">${esc(isl.note)}</p>` : ""}
      ${(() => { const see = POIS.filter((x) => islandAt(x.lat, x.lon)?.id === isl.id).sort((a, b) => b.star - a.star); return see.length ? `<p class="ic-sub">Must-sees on ${esc(isl.name.replace(/ \(.*\)$/, ""))}</p><div class="ic-see">${see.map((x) => `<button type="button" class="chip" data-poi="${esc(x.id)}">${x.emoji} ${esc(x.name)}</button>`).join("")}</div>` : ""; })()}
      ${isl.permits?.length ? `<div class="ic-permits">${isl.permits.map((pm) => `<a href="${esc(pm.url)}" target="_blank" rel="noopener">${esc(pm.label)}</a>`).join("")}</div>` : ""}
    </div>`;
  }
  // the barge or ferry you'll catch: times, booking, and the other places you could leave from
  function openBarge(f) {
    const isl = ISLANDS.find((k) => (k.crossings || []).some((c) => c.name === f.name || (c.from.name === f.to.name && c.to.name === f.from.name)));
    const all = isl?.crossings || [];
    showDetail(`<div class="d-pad" style="padding-top:22px">
      <p class="d-kind">${f.back ? "Barge back to the mainland" : "Catch the barge here"}</p>
      <h2 class="d-title">${esc(f.from.name)}</h2>
      <p class="help">${esc(f.who)} to ${esc(f.to.name)} · ${f.mins >= 120 ? `about ${Math.round(f.mins / 60)} hours` : `about ${f.mins} min`} · ${esc(f.book)}</p>
      <div class="d-actions" style="margin-top:12px">
        <a class="cta" href="${esc(f.url)}" target="_blank" rel="noopener">${/no booking/i.test(f.book) ? "Times and fares" : "Book the barge"}</a>
        <a class="btn" href="${navUrl({ lat: f.from.lat, lon: f.from.lon, name: f.from.name }, "apple")}" target="_blank" rel="noopener">${icon("nav")}Navigate</a>
      </div>
      ${all.length > 1 && !f.back ? `<p class="ic-sub" style="margin-top:16px">Leave from somewhere else?</p><div class="barge-pick">${all.map((c, k) => `<button type="button" class="btn${c.name === f.name ? " is-on" : ""}" data-barge="${k}">${esc(c.from.name.replace(/ barge$/i, ""))} → ${esc(c.to.name)}<small>${esc(c.who)} · about ${c.mins} min${/no booking/i.test(c.book) ? " · no booking" : " · book ahead"}</small></button>`).join("")}</div>` : ""}
      ${isl ? islandCard(isl) : ""}
    </div>`);
    $("#detailBody").querySelectorAll("[data-barge]").forEach((b) => b.addEventListener("click", () => {
      const k = +b.dataset.barge; if (all[k]?.name === f.name) return;
      bargePick[isl.id] = k; closeDetail(); toast(`Re-planning via ${all[k].from.name.replace(/ barge$/i, "")}`);
      $("#planForm").requestSubmit ? $("#planForm").requestSubmit() : $("#findBtn").click();
    }));
  }
  function tripIslands(p) {
    const pts = [p.from, p.to, ...(p.picks || []).map((pk) => pk.camp).filter(Boolean)];
    const seen = new Map();
    for (const x of pts) { const i = islandAt(x.lat, x.lon); if (i && !seen.has(i.id)) seen.set(i.id, i); }
    for (const f of p.route?.ferries || []) { const i = ISLANDS.find((k) => (k.crossings || []).some((c) => c.name === f.name)); if (i && !seen.has(i.id)) seen.set(i.id, i); }
    return [...seen.values()];
  }
  $("#tripExtras").addEventListener("click", (e) => {
    const b = e.target.closest("[data-use-barge]"); if (!b) return;
    const [id, k] = b.dataset.useBarge.split(":"); bargePick[id] = +k;
    toast("Re-planning with that barge"); $("#planForm").requestSubmit ? $("#planForm").requestSubmit() : $("#findBtn").click();
  });
  function renderTripExtras() {
    const box = $("#tripExtras"); if (!box || !plan) return;
    const key = tripKey(plan), gs = guidesForPlan(plan), n = notesFor(key);
    const offroad = plan.opts?.fourwd && tripIslands(plan).length ? `<div class="island-card offroad"><div class="ic-head"><span aria-hidden="true">${icon("car", "ic e")}</span><b>4WD route</b><span class="ic-4wd">High clearance</span></div>
      <p class="ic-note">This plan follows 4WD tracks and beaches (switch kinds of track on and off from the map button). Drive beaches around low tide, let your tyres down for sand, and check track closures, permits and recent rain with the park or council before you go. Times on tracks are rough.</p></div>` : "";
    const bookings = plan.picks.length || n.bookings.length || tripIslands(plan).length;
    box.innerHTML = `${offroad}${tripIslands(plan).map((i) => islandCard(i, true)).join("")}${gs.map((g) => guideCard(g, key)).join("")}
      <div class="bookings-box${n.bookings.length ? "" : " is-empty"}"${bookings ? "" : " hidden"}>
        <div class="bb-head"><b>Bookings for this trip</b><button class="btn line small-btn" type="button" data-add-booking="">${icon("plus", "ic sm")}Add</button></div>
        ${n.bookings.length ? `<ul class="bookings">${n.bookings.map(bookingRow).join("")}</ul>` : ""}
      </div>`;
  }
  document.addEventListener("click", (e) => {
    const g = e.target.closest("[data-guide]"); if (g) { openGuide(guideById(g.dataset.guide)); return; }
    const add = e.target.closest("[data-add-booking]"); if (add) { openBookingForm(null, add.dataset.addBooking || "other", add.dataset.title || ""); return; }
    const ed = e.target.closest("[data-edit-booking]"); if (ed) { const b = notesFor(tripKey(plan)).bookings.find((x) => x.id === ed.dataset.editBooking); if (b) openBookingForm(b); }
  });

  function openGuide(g) {
    if (!g) return;
    const key = tripKey(plan), n = notesFor(key), ticks = new Set(n.ticks[g.id] || []);
    const itemHtml = (it) => `<div class="g-item">
        <b>${esc(it.name)}</b><p>${esc(it.text)}</p>
        <div class="g-actions">
          ${it.link ? `<a class="btn" href="${esc(it.link)}" target="_blank" rel="noopener">${esc(it.linkText || "Open")}</a>` : ""}
          ${it.phone ? `<a class="btn line" href="tel:${esc(it.phone.replace(/\s/g, ""))}">Call ${esc(it.phone)}</a>` : ""}
          ${it.book && plan ? `<button class="btn line" type="button" data-add-booking="${esc(it.book)}" data-title="${esc(it.name.split(":")[0].replace(/\s*\(.*\)\s*/, ""))}">${icon("plus", "ic sm")}Record booking</button>` : ""}
        </div></div>`;
    showDetail(`<div class="d-pad" style="padding-top:22px">
      <div class="gc-kicker">Trip essentials</div>
      <h2 class="d-title">${esc(g.name)}</h2>
      <p class="d-kind">${esc(g.summary)}</p>
      ${g.sections.map((s) => `<h3 class="g-h">${esc(s.title)}</h3>${s.items.map(itemHtml).join("")}`).join("")}
      <h3 class="g-h">Checklist</h3>
      <ul class="g-check" id="gCheck">${g.checklist.map((c, i) => `<li><label><input type="checkbox" data-i="${i}" ${ticks.has(i) ? "checked" : ""}><span>${esc(c)}</span></label></li>`).join("")}</ul>
      ${plan ? `<p class="help">Ticks are saved with your ${esc(short(plan.from.name))} to ${esc(short(plan.to.name))} trip.</p>` : ""}
      <p class="caveat">Details checked ${new Date(g.checked).toLocaleDateString("en-AU", { day: "numeric", month: "long", year: "numeric" })}. Prices, times and closures change, so confirm with each operator. Sources: ${g.sources.map(([t, u]) => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(t)}</a>`).join(", ")}.</p>
    </div>`);
    $("#gCheck").addEventListener("change", (e) => {
      const i = +e.target.dataset.i, nn = notesFor(key), set = new Set(nn.ticks[g.id] || []);
      e.target.checked ? set.add(i) : set.delete(i);
      nn.ticks = { ...nn.ticks, [g.id]: [...set].sort((a, b) => a - b) };
      saveNotes(key, nn); renderTripExtras();
    });
  }

  function openBookingForm(existing = null, type = "other", title = "") {
    if (!plan) { toast("Plan a trip first, then add its bookings"); return; }
    const b = existing || { type, title };
    showDetail(`<div class="d-pad" style="padding-top:22px">
      <h2 class="d-title">${existing ? "Edit booking" : "Record a booking"}</h2>
      <p class="d-kind">${esc(short(plan.from.name))} to ${esc(short(plan.to.name))}</p>
      <form id="bkForm" class="add-form" novalidate>
        <div class="field"><label for="bkType">Type</label><select id="bkType" class="select">${Object.entries(BOOK_TYPES).map(([k, v]) => `<option value="${k}" ${b.type === k ? "selected" : ""}>${v}</option>`).join("")}</select></div>
        <div class="field"><label for="bkTitle">What is it</label><input id="bkTitle" type="text" maxlength="80" placeholder="e.g. Manta Ray barge, Central Station camping" value="${esc(b.title || "")}"></div>
        <div class="row-2"><div class="field"><label for="bkDate">Date</label><input id="bkDate" type="date" value="${esc(b.date || "")}"></div><div class="field"><label for="bkTime">Time</label><input id="bkTime" type="time" value="${esc(b.time || "")}"></div></div>
        <div class="field"><label for="bkRef">Booking or permit number</label><input id="bkRef" type="text" maxlength="60" autocapitalize="characters" value="${esc(b.ref || "")}"></div>
        <div class="field"><label for="bkNotes">Notes</label><textarea id="bkNotes" rows="3" placeholder="Check-in time, site number, what's included">${esc(b.notes || "")}</textarea></div>
        <button class="cta" type="submit">${existing ? "Save booking" : "Add booking"}</button>
        ${existing ? `<button class="btn line" type="button" id="bkDel" style="margin-top:10px">Remove booking</button>` : ""}
      </form></div>`);
    $("#bkForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const key = tripKey(plan), n = notesFor(key);
      const rec = { id: existing?.id || `bk-${Date.now().toString(36)}`, type: $("#bkType").value, title: $("#bkTitle").value.trim(), date: $("#bkDate").value, time: $("#bkTime").value, ref: $("#bkRef").value.trim(), notes: $("#bkNotes").value.trim() };
      n.bookings = [rec, ...n.bookings.filter((x) => x.id !== rec.id)].sort((a, b) => (a.date || "9") .localeCompare(b.date || "9"));
      saveNotes(key, n); renderTripExtras(); closeDetail(); toast(existing ? "Booking saved" : "Booking added");
    });
    $("#bkDel")?.addEventListener("click", (e) => {
      if (e.currentTarget.dataset.sure !== "1") { e.currentTarget.dataset.sure = "1"; e.currentTarget.textContent = "Tap again to remove"; return; }
      const key = tripKey(plan), n = notesFor(key); n.bookings = n.bookings.filter((x) => x.id !== existing.id);
      saveNotes(key, n); renderTripExtras(); closeDetail(); toast("Booking removed");
    });
  }

  // ---------------------------------------------------------------- example trip button
  function showTryExample() { $("#tryExample").hidden = !!($("#from").value.trim() && $("#to").value.trim()); }
  ["#from", "#to"].forEach((s) => $(s).addEventListener("input", showTryExample));
  $("#tryExample").addEventListener("click", () => {
    const f = $("#from"), t = $("#to");
    f.value = "Bundaberg, Queensland"; f.dataset.lat = -24.8661; f.dataset.lon = 152.3489; $("#useHere").hidden = true; unlive();
    t.value = "Agnes Water, Queensland"; t.dataset.lat = -24.2117; t.dataset.lon = 151.9035;
    viaStops = []; seeIds.clear(); renderVia();
    setNights(0); showTryExample();
  });

  // ---------------------------------------------------------------- first open: example trip
  if (!store.get("cf-seen", false)) {
    const f = $("#from"), t = $("#to");
    f.value = "Bundaberg, Queensland"; f.dataset.lat = -24.8661; f.dataset.lon = 152.3489; $("#useHere").hidden = true; unlive();
    t.value = "Cairns, Queensland"; t.dataset.lat = -16.9186; t.dataset.lon = 145.7781;
    $("#planMsg").textContent = "We've filled in an example trip. Change it to yours, or tap Find camps to see how it works.";
    store.set("cf-seen", true);
  }
  showTryExample();

  // ================================================================ settings, budget, opening animation, welcome
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const VEH = window.CF_VEHICLES || { Other: [["Custom", "diesel", 10, 80]] };
  const DEFAULT_PRICE = { diesel: 2.75, petrol: 2.30, lpg: 1.20 };
  const settings = Object.assign({
    make: "", model: "", fuel: "diesel", use: 10.5, tank: 80, prices: { ...DEFAULT_PRICE }, tow: 30,
    campUnknown: 35, daily: 0, maxKm: 500, anim: true, follow: false, sat: false, welcomeAlways: false,
  }, store.get("cf-settings", {}));
  const saveSettings = () => store.set("cf-settings", settings);
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const animOn = () => settings.anim && !reducedMotion;
  const applyMotion = () => document.documentElement.classList.toggle("motion", animOn());
  applyMotion();
  // "Bigger text and buttons" (stored as settings.simple, the name of the old Simple mode it replaced)
  const applyMode = () => { document.documentElement.classList.toggle("big", !!settings.simple); if (typeof moveInk === "function") setTimeout(moveInk, 50); };
  applyMode();
  const money = (v) => !v ? "$0" : "$" + (v >= 100 ? Math.round(v).toLocaleString("en-AU") : v.toFixed(v >= 10 ? 0 : 2));
  const towing = (rig) => rig === "caravan" || rig === "camper";

  // ---------------------------------------------------------------- your own car, everywhere a car is drawn
  const myCar = () => ({ make: settings.make, model: settings.model, color: settings.color || "gold", rig: (typeof prefs !== "undefined" && prefs.rig) || "camper" });
  const myCarTop = () => window.CFCar ? window.CFCar.top(myCar()).svg : CAR_SVG;
  function paintCars() {
    if (!window.CFCar) return;
    const car = myCar();
    // loading screen: your car (towing your caravan or camper if you have one)
    const pl = document.querySelector(".pl-car");
    if (pl) { const sv = CFCar.side(car); pl.setAttribute("viewBox", sv.viewBox); pl.innerHTML = sv.inner; pl.style.setProperty("--cw", `${Math.round(92 * sv.width / 132)}px`); pl.style.height = `${Math.round(45 * sv.height / 64)}px`; pl.style.marginTop = `${-Math.round(45 * (sv.height - 64) / 64)}px`; }
    // splash: the little car driving around Australia
    const sp = document.getElementById("spCarBody");
    if (sp) { sp.setAttribute("transform", "rotate(90) scale(1)"); sp.innerHTML = CFCar.top(car).inner; }
    // your car on the map
    const el = typeof meMarker !== "undefined" && meMarker?.getElement?.()?.querySelector(".me-car");
    if (el) { el.querySelector("svg")?.remove(); el.insertAdjacentHTML("beforeend", CFCar.top(car).svg); }
    // previews in Settings and the welcome screens
    ["#stCarPrev", "#wlCarPrev"].forEach((sel) => { const box = document.querySelector(sel); if (box) box.innerHTML = CFCar.side(car).svg; });
    const cap = document.getElementById("stCarCap");
    if (cap) { const b = CFCar.bodyFor(car.make, car.model, car.rig); const rigName = { caravan: "towing a caravan", camper: "towing a camper trailer", rooftop: "with a rooftop tent", motorhome: "" }[car.rig] || ""; cap.textContent = `${car.model ? car.model : CFCar.LABEL[b]}${rigName && b !== "motorhome" ? ", " + rigName : ""}`; }
    ["#stColors", "#wlColors"].forEach((sel) => {
      const box = document.querySelector(sel); if (!box) return;
      if (!box.childElementCount) {
        box.innerHTML = Object.entries(CFCar.COLORS).map(([k, v]) => `<button type="button" role="radio" class="sw" data-c="${k}" style="--sw:${v}" aria-label="${CFCar.NAMES[k]}"></button>`).join("");
        box.addEventListener("click", (e) => { const b = e.target.closest(".sw"); if (!b) return; settings.color = b.dataset.c; saveSettings(); paintCars(); });
      }
      box.querySelectorAll(".sw").forEach((b) => b.setAttribute("aria-checked", b.dataset.c === car.color));
    });
  }
  function fuelFor(meters, rig = plan?.opts?.rig || prefs.rig) {
    if (!settings.use) return null;
    const k = meters / 1000;
    const litres = k * settings.use / 100 * (towing(rig) ? 1 + settings.tow / 100 : 1);
    return { litres, cost: litres * fuelPrice() };
  }
  // the price per litre you set, or today's typical price when it's blank (never $0)
  function fuelPrice() {
    const mine = +settings.prices?.[settings.fuel];
    if (mine > 0) return mine;
    let today = 0; try { today = +PRICES.fuel?.[settings.fuel] || 0; } catch { /* before the price list loads */ }
    return today || DEFAULT_PRICE[settings.fuel] || DEFAULT_PRICE.petrol;
  }
  const rangeKm = (rig = plan?.opts?.rig || prefs.rig) => settings.tank && settings.use ? settings.tank / (settings.use * (towing(rig) ? 1 + settings.tow / 100 : 1)) * 100 * 0.9 : Infinity;
  function legExtra(meters) {
    const f = fuelFor(meters);
    let out = f ? ` <span class="leg-cost">· ~${money(f.cost)} fuel</span>` : "";
    const k = meters / 1000;
    if (k > rangeKm() && !(plan?.fuel || []).length) out += ` <span class="leg-warn">· plan a fuel stop</span>`;   // the fuel stops already show in the list
    else if (settings.maxKm && k > settings.maxKm) out += ` <span class="leg-warn">· long day</span>`;
    return out;
  }
  // Price for one night. known = the camp lists its price; otherwise it's an estimate from the price guide.
  function campFee(c) {
    if (!c || c.cost === "free") return { v: 0, known: true, why: "Free camp" };
    const m = /(\d+(?:\.\d+)?)/.exec(c.charge || "");
    if (m) {
      let v = +m[1];
      const pp = /person|pp\b|adult/i.test(c.charge);
      if (pp) v *= 2;
      return { v, known: true, why: pp ? `Listed price for 2 people (${c.charge})` : `Listed price (${c.charge})` };
    }
    if (c.cpark) { const g = parkPriceGuide(c); return { v: g.powered, known: false, why: `Price not listed: ${c.chain ? c.chain.name + " average" : "average"} powered site (estimate)` }; }
    const np = parkFee(c); if (np) return np;
    if (c.kind === "Caravan / RV site") return { v: PRICES.stay.caravan_powered, known: false, why: "Price not listed: average powered site" };
    const g = campGuess(c);
    if (c.cost === "unknown") return g;
    return g.v > 0 ? g : { v: settings.campUnknown || PRICES.stay.camp_paid, known: false, why: "Paid camp, price not listed (your estimate)" };
  }
  // National park and state forest camping fees, by state (2 adults, 1 site, off-peak), from each parks service's fee list
  const PARK_FEES = {
    QLD: { pp: 7.75, src: "Queensland Parks: $7.75 per person per night" },
    NSW: { tiers: [0, 13, 20, 28, 38, 54], src: "NSW National Parks fee tiers from July 2026 (per site, off-peak)" },
    VIC: { site: 20, src: "Parks Victoria (half-price fees), about $20 a site" },
    WA: { pp: [10, 15, 20], src: "WA Parks: $10 to $20 per adult" },
    NT: { pp: [10, 10, 15], src: "NT Parks: $10 to $15 per adult" },
    SA: { site: 20, src: "National Parks SA, about $20 a vehicle" },
    TAS: { site: 15, src: "Tasmanian parks, about $15 a site" },
  };
  function isParkCamp(c) {
    return !!c.park || /^qpws\//.test(c.id) || (typeof PARK_OP !== "undefined" && PARK_OP.test(c.tags?.operator || "")) || /national park|conservation park|state forest|regional park|nature reserve/i.test(`${c.name} ${c.tags?.operator || ""}`);
  }
  function parkFee(c) {
    if (!isParkCamp(c)) return null;
    const st = stateOf(c.lat, c.lon), t = { ...PARK_FEES[st], ...(PRICES.parks?.[st] || {}) };
    const forest = /state forest/i.test(`${c.name} ${c.tags?.operator || ""}`);
    if (forest && /NSW|VIC|TAS|SA/.test(st)) return { v: 0, known: false, why: `${st} state forest camps are usually free` };
    const lvl = c.a.showers === true ? 2 : c.a.toilets === true ? 1 : 0;   // no facilities, toilets, showers
    if (t.tiers) { const v = t.tiers[[0, 1, 4][lvl]] ?? 0; return { v, known: false, why: v ? `${t.src}: about ${money(v)} for this kind of campground` : `${t.src}: campgrounds with no facilities are free` }; }
    if (Array.isArray(t.pp)) { const v = t.pp[lvl] * 2; return { v, known: false, why: `${t.src}, about ${money(v)} for 2 people` }; }
    if (t.pp) { const v = t.pp * 2; return { v, known: false, why: `${t.src}, ${money(v)} for 2 people` }; }
    if (t.site) return { v: t.site, known: false, why: t.src };
    return { v: (PRICES.stay.national_park_person || 7.75) * 2, known: false, why: "National park permit, estimate for 2 people" };
  }
  // A camp with no price recorded: a fair guess from what it is and what it has
  function campGuess(c) {
    const txt = `${c.name} ${c.tags?.operator || ""} ${c.desc || ""}`;
    if (c.source === "rest" || c.kind === "Roadside rest area" || /rest area|truck bay|free ?camp/i.test(txt)) return { v: 0, known: false, why: "Rest areas and free camps don't charge" };
    if (/showground|show ground|racecourse|recreation (ground|reserve)|sports ground|pony club|golf club|rodeo|pub|hotel|tavern/i.test(txt)) return { v: 20, known: false, why: "Showgrounds, sports grounds and pub camps usually charge about $15 to $30 (estimate)" };
    if (c.a.showers === true || c.a.power === true) return { v: 20, known: false, why: "Camps with showers or power usually charge (estimate)" };
    if (/council|reserve|camping (area|ground)|campground|caravan/i.test(txt) && (c.a.toilets === true || c.a.water === true)) return { v: 12, known: false, why: "Council camps with toilets often ask a small fee (estimate)" };
    return { v: 0, known: false, why: "Price not recorded. Bush camps like this are usually free, but check the sign" };
  }
  function nightCost(pk) {
    if (pk.refresh) { const st = STAY[pk.refresh.style] || STAY.motel; return { v: st.price(), known: false, why: `${st.label}, average for the area (estimate)`, name: pk.refresh.options?.[0]?.name || st.label }; }
    return { ...campFee(pk.camp), name: pk.camp?.name || "No camp found" };
  }
  function liveFuelPrice(p) {
    const ps = (p.fuel || []).map((f) => f.options?.[0]?.fuel?.price).filter(Boolean);
    return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : null;
  }
  function countUp(el, to, fmt) {
    if (!el) return;
    if (!animOn()) { el.textContent = fmt(to); return; }
    const t0 = performance.now(), dur = 900;
    const tick = (t) => { const k = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - k, 3); el.textContent = fmt(to * e); if (k < 1) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  }
  function tripCosts(p) {
    const f = fuelFor(p.route.distance); if (!f) return null;
    const live = liveFuelPrice(p);
    const price = live || fuelPrice();
    const fuel = f.litres * price;
    const nightsList = p.picks.map((pk, i) => { const c = nightCost(pk), n = 1 + Math.max(0, +(p.stays?.[i]) || 0); return { i, ...c, n, v: c.v * n }; });
    const camps = nightsList.filter((n) => !p.picks[n.i].refresh).reduce((a, n) => a + n.v, 0);
    const stays = nightsList.filter((n) => p.picks[n.i].refresh).reduce((a, n) => a + n.v, 0);
    const days = totalDays(p), daily = (settings.daily || 0) * days;
    const nightsN = nightsList.reduce((a, n) => a + n.n, 0);
    return { f, live, price, fuel, nightsList, nightsN, camps, stays, daily, days, total: fuel + camps + stays + daily };
  }
  // what's folded into Trip details, with the trip cost so it's worth opening
  function paintTripMore() {
    const el = $("#tripMoreSum"); if (!el || !plan) return;
    const t = plan.picks.length ? tripCosts(plan) : null;
    const txt = `${t ? `Trip cost about ${money(t.total)} · ` : ""}bookings, things to see, route options`;
    el.textContent = txt[0].toUpperCase() + txt.slice(1);
  }
  function renderBudget() {
    const box = $("#tripBudget"); if (!box || !plan) return;
    const t = tripCosts(plan);
    paintTripMore();
    if (!t || !plan.picks.length) { box.innerHTML = ""; return; }   // no nights away: the fuel cost shows on the day, and that's all it costs
    const fills = settings.tank ? t.f.litres / settings.tank : 0;
    const refreshN = plan.picks.filter((pk) => pk.refresh).length;
    const vname = settings.model ? `${settings.make === "Other" ? "" : settings.make + " "}${settings.model}` : "your vehicle";
    box.innerHTML = `<div class="budget" id="budgetCard" role="button" tabindex="0" aria-label="See the cost breakdown">
      <div class="bg-top"><span>Trip cost estimate</span><b class="bg-total" id="bgTotal">${money(t.total)}</b></div>
      <div class="bg-rows">
        <div><b id="bgFuel">${money(t.fuel)}</b><small>Fuel · ${Math.round(t.f.litres)} L</small></div>
        <div><b>${t.camps ? money(t.camps) : "Free"}</b><small>Camps</small></div>
        <div><b>${refreshN ? money(t.stays) : t.daily ? money(t.daily) : t.camps + t.stays ? money(t.nightsN ? (t.camps + t.stays) / t.nightsN : 0) : "Free"}</b><small>${refreshN ? `Motels · ${refreshN} night${refreshN > 1 ? "s" : ""}` : t.daily ? `Spending · ${t.days} days` : "Average a night"}</small></div>
      </div>
      <p class="bg-note">${esc(vname)}, ${settings.use} L/100 km${towing(plan.opts.rig) && settings.tow ? ` +${settings.tow}% towing` : ""} at ${money(t.price)}/L ${t.live ? "(live prices on your route)" : "(your set price)"}${fills >= 0.5 ? ` · about ${fills < 1.5 ? "1 tank" : Math.round(fills) + " tanks"}` : ""}. <button type="button" id="bgMore">See breakdown</button></p>
    </div>`;
    const open = (e) => { if (e.target.id === "bgMore" || e.currentTarget === e.target || e.target.closest(".budget")) openBudget(); };
    $("#budgetCard").addEventListener("click", open);
  }
  function openBudget() {
    const t = tripCosts(plan); if (!t) return;
    const row = (a, b, c = "") => `<div class="br-row"><span>${a}${c ? `<small>${c}</small>` : ""}</span><b>${b}</b></div>`;
    showDetail(`<div class="d-pad" style="padding-top:22px">
      <h2 class="d-title">Trip costs</h2><p class="d-kind">${esc(short(plan.from.name))} to ${esc(short(plan.to.name))} · ${t.days} days</p>
      <div class="br-total"><span>Estimated total</span><b>${money(t.total)}</b></div>
      <h3 class="h2">Fuel</h3>
      ${row(`${Math.round(t.f.litres)} litres of ${esc(settings.fuel)}`, money(t.fuel), `${km(plan.route.distance)} at ${settings.use} L/100 km${towing(plan.opts.rig) && settings.tow ? `, +${settings.tow}% for towing` : ""}, ${money(t.price)}/L ${t.live ? "average of live prices at your fuel stops" : "from your Settings"}`)}
      ${(plan.fuel || []).filter((f) => f.options?.[0]).map((f, k) => row(`Fuel stop ${k + 1}: ${esc(f.options[0].name)}`, f.options[0].fuel ? `${money(f.options[0].fuel.price)}/L` : "—", `${km(f.along)} from the start`)).join("")}
      <h3 class="h2">Nights</h3>
      ${t.nightsList.map((n) => row(`Night ${n.i + 1}: ${esc(n.name)}${n.n > 1 ? ` × ${n.n}` : ""}`, n.v ? (n.known ? money(n.v) : "~" + money(n.v)) : "Free", esc(n.why))).join("")}
      ${t.daily ? `<h3 class="h2">Spending money</h3>${row(`${t.days} days at ${money(settings.daily)}`, money(t.daily))}` : ""}
      <p class="caveat">Prices marked ~ are estimates from Camp Finder's price guide (updated ${esc(priceDate())}), used when a place doesn't list its price. Fuel uses live government price feeds (WA, NSW, TAS, QLD) and Google Maps prices where available. Always check the price when you book.</p>
      <button class="btn" type="button" id="brSettings">${icon("gear")}Change vehicle, fuel price or budget</button>
    </div>`);
    $("#brSettings").addEventListener("click", () => { setView("settings"); $$(".set-fold").slice(0, 1).forEach((d) => (d.open = true)); });
  }

  // ================================================================ price guide (reviewed monthly), fuel stops, refresh nights
  let PRICES = { updated: "", fuel: { ...DEFAULT_PRICE }, stay: { camp_paid: 30, national_park_person: 7.75, caravan_powered: 45, caravan_unpowered: 35, cabin: 135, motel: 155, hotel: 210, bougie: 280 } };
  // "2026-12-01" reads better as "1 Dec 2026"
  const priceDate = () => { const d = PRICES?.updated && new Date(`${PRICES.updated}T00:00:00`); return d && !isNaN(d) ? d.toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" }) : "regularly"; };
  (async () => {
    const ok = (d) => d && d.stay && d.fuel;
    let best = null;
    try { const b = await fetchJSON(CFG.priceData, {}, 8000); if (ok(b)) best = b; } catch { /* bundled copy missing */ }
    try { const c = store.get("cf-prices", null); if (ok(c) && (!best || String(c.updated) > String(best.updated))) best = c; } catch {}
    if (best) PRICES = best;
    try {
      if (isOffline() || Date.now() - (store.get("cf-prices-checked", 0)) < 7 * 864e5) return;
      const live = nativeFetch ? JSON.parse(await nativeFetch(CFG.priceDataLive, { timeout: 20000 })) : await fetchJSON(CFG.priceDataLive, {}, 20000);
      store.set("cf-prices-checked", Date.now());
      if (ok(live) && String(live.updated) >= String(PRICES.updated)) { PRICES = live; store.set("cf-prices", live); }
    } catch { /* next time */ }
  })();

  const FUEL_TYPES = { diesel: ["DIESEL", "PREMIUM_DIESEL", "TRUCK_DIESEL", "BIO_DIESEL"], petrol: ["SP91", "REGULAR_UNLEADED", "SP91_E10", "SP95", "MIDGRADE", "SP98", "PREMIUM"], lpg: ["LPG"] };
  function priceFor(fo) {
    for (const t of FUEL_TYPES[settings.fuel] || []) {
      const f = (fo?.fuelPrices || []).find((x) => x.type === t);
      if (f?.price) return { price: (+f.price.units || 0) + (f.price.nanos || 0) / 1e9, type: t, updated: f.updateTime };
    }
    return null;
  }
  const agoTime = (iso) => { if (!iso) return ""; const h = (Date.now() - Date.parse(iso)) / 36e5; return h < 1 ? "just now" : h < 24 ? `${Math.round(h)} h ago` : `${Math.round(h / 24)} day${h < 48 ? "" : "s"} ago`; };
  function pointAt(line, along) {
    let i = line.cum.findIndex((c) => c >= along); if (i < 0) i = line.pts.length - 1;
    return { lat: line.pts[i][0], lon: line.pts[i][1] };
  }

  // Government price schemes (WA FuelWatch, NSW/TAS FuelCheck, QLD, SA) via Camp Finder's database: every station that has to report its prices
  const GOV_FUEL = { petrol: ["ulp", "e10", "p95", "p98"], diesel: ["diesel", "pdiesel"], lpg: ["lpg"] };
  const GOV_NAME = { ulp: "Unleaded 91", e10: "E10", p95: "Premium 95", p98: "Premium 98", diesel: "Diesel", pdiesel: "Premium diesel", lpg: "LPG" };
  function govPrice(row) {
    for (const t of GOV_FUEL[settings.fuel] || []) { const v = +row.prices?.[t]; if (v > 0.5 && v < 5) return { price: v, type: GOV_NAME[t], updated: row.updated_at, gov: true }; }
    return null;
  }
  async function govStationsNear(pt, radius) {
    if (!window.CFCloud?.fuelPricesIn || isOffline()) return [];
    try {
      const rows = await soon(CFCloud.fuelPricesIn(pt.lat, pt.lon, radius), 6000, []);
      return rows.filter((r) => hav([pt.lat, pt.lon], [r.lat, r.lon]) <= radius).map((r) => ({
        id: `gov:${r.id}`, name: r.name || r.brand || "Fuel station", brand: r.brand || "", lat: r.lat, lon: r.lon, addr: r.address || "", fuel: govPrice(r), all: r.prices || {}, updated: r.updated_at, state: r.state }));
    } catch { return []; }
  }
  // Petrol stations near a point: government price feeds + Google Maps (with live prices) + the built-in map data, merged
  async function stationsNear(pt, radius) {
    // the government price schemes first (free). Google only for Pro, and only where there are no government prices (VIC, NT)
    const gov = await govStationsNear(pt, radius);
    let list = [];
    if (CFG.googleKey && isPro() && !gov.some((g) => g.fuel)) {
      try {
        const j = await gfetch("https://places.googleapis.com/v1/places:searchNearby", {
          method: "POST", fieldMask: "places.id,places.displayName,places.location,places.fuelOptions,places.formattedAddress,places.googleMapsUri,places.currentOpeningHours.openNow",
          body: { includedTypes: ["gas_station"], maxResultCount: 20, rankPreference: "DISTANCE", locationRestriction: { circle: { center: { latitude: pt.lat, longitude: pt.lon }, radius } } },
        });
        list = (j.places || []).map((g) => ({ id: g.id, name: g.displayName?.text || "Fuel station", lat: g.location.latitude, lon: g.location.longitude, addr: g.formattedAddress || "", uri: g.googleMapsUri || "", open: g.currentOpeningHours?.openNow, fuel: priceFor(g.fuelOptions) }));
      } catch { /* fall through to the built-in list */ }
    }
    if (!list.length) list = campDB.fuelIn ? campDB.fuelIn(pt, radius) : [];
    // the government price wins (stations must report it); unmatched government stations are added
    for (const g of gov) {
      const m = list.find((x) => hav([x.lat, x.lon], [g.lat, g.lon]) < 150);
      if (m) { if (g.fuel) m.fuel = g.fuel; if (!m.name || m.name === "Fuel station") m.name = g.name; m.gov = true; }
      else list.push(g);
    }
    return list;
  }
  async function computeFuelStops(p) {
    const range = rangeKm(p.opts.rig) * 1000;
    if (!isFinite(range) || range < 50000) return [];
    const out = []; let pos = 0, guard = 0;
    const maxStops = Math.ceil(p.line.total / (range * 0.3)) + 5;
    while (p.line.total - pos > range * 0.92 && guard++ < maxStops) {
      const lo = pos + range * 0.5, hi = Math.min(p.line.total, pos + range * 0.85);
      const pts = [0.35, 0.8].map((f) => pointAt(p.line, lo + (hi - lo) * f));
      const found = new Map();
      for (const pt of pts) for (const st of await stationsNear(pt, 25000)) found.set(st.id, st);
      // the built-in list is on the phone, so look along the whole stretch, not just around those two points:
      // out bush the roadhouses can sit between them (the Nullarbor, the Savannah Way)
      if (campDB.fuelIn) {
        const have = [...found.values()];
        for (let a = pos + range * 0.3; a < Math.min(p.line.total, pos + range * 0.95); a += 30000) {
          for (const st of campDB.fuelIn(pointAt(p.line, a), 20000)) {
            if (found.has(st.id) || have.some((h) => hav([h.lat, h.lon], [st.lat, st.lon]) < 150)) continue;
            found.set(st.id, st); have.push(st);
          }
        }
      }
      const cands = perLeg(p.line, [...found.values()], 6000).filter((st) => st.along > pos + range * 0.3 && st.along < pos + range * 0.95);
      if (!cands.length) {
        out.push({ along: lo, warn: true, options: [], text: `No fuel found between ${km(lo)} and ${km(hi)} from the start. Fill up before this stretch and carry spare fuel.` });
        pos = hi; continue;
      }
      // cheapest without a big detour; with no prices, the furthest safe one
      const priced = cands.some((c) => c.fuel);
      cands.sort((a, b) => (priced ? ((a.fuel?.price ?? 9) + a.off / 20000) - ((b.fuel?.price ?? 9) + b.off / 20000) : b.along - a.along));
      out.push({ along: cands[0].along, options: cands.slice(0, 4) });
      pos = cands[0].along;
    }
    if (p.line.total - pos > range * 0.92) out.push({ along: pos + range * 0.5, warn: true, options: [], text: `We couldn't plan fuel for the rest of the trip from ${km(pos)}. Fill up at every chance and check your range.` });
    return out;
  }
  function fuelStopHtml(fs) {
    const f = plan.fuel.indexOf(fs);
    if (fs.warn) return `<li class="stop fuel"><div class="plate fuel warn" aria-hidden="true">${icon("fuel")}</div><div class="stop-body"><p class="note">${esc(fs.text)}</p></div></li>`;
    const o = fs.options[0];
    const litres = settings.tank ? Math.round(settings.tank * 0.8) : 0;
    return `<li class="stop fuel mini"><div class="plate fuel" aria-hidden="true">${icon("fuel")}</div><div class="stop-body">
      <details class="fuel-mini"><summary><span><span class="fm-line"><b>Fuel stop</b> · ${esc(o.name)}${o.fuel ? ` · <em>${money(o.fuel.price)}/L</em>` : ""}</span><small>${km(fs.along)} from the start${o.off >= 400 ? `, ${km(o.off)} off your route` : ""}</small></span>${icon("chev", "ic sm")}</summary>
      <div class="fuel-card">
        <div class="fc-top"><div><b>${esc(o.name)}</b><small>${o.off < 400 ? "On your route" : `${km(o.off)} off your route`}${o.open === false ? " · closed now" : ""}</small></div>
          ${o.fuel ? `<div class="fc-price"><b>${money(o.fuel.price)}</b><small>${esc(settings.fuel)} /L</small></div>` : `<div class="fc-price none"><small>No price listed</small></div>`}</div>
        <p class="fc-sub">${o.fuel ? `${o.fuel.gov ? "Official price, updated" : "Updated"} ${agoTime(o.fuel.updated)}${litres ? ` · about ${money(o.fuel.price * litres)} to fill up` : ""}` : "Price not listed for this station"}</p>
        <div class="stop-actions"><a class="btn" href="${navUrl({ lat: o.lat, lon: o.lon, name: o.name }, "apple")}" target="_blank" rel="noopener">${icon("nav")}Navigate</a></div>
      </div>
      ${fs.options.length > 1 ? `<details class="alt-wrap"><summary>${fs.options.length - 1} other station${fs.options.length > 2 ? "s" : ""} here ${icon("chev", "ic sm")}</summary>${fs.options.slice(1).map((x) => `<div class="alt fuel-alt"><span><b>${esc(x.name)}</b><small>${x.fuel ? `${money(x.fuel.price)}/L · ` : ""}${x.off < 400 ? "on route" : km(x.off) + " off route"}</small></span><button class="btn" type="button" data-act="fuelpick" data-f="${f}" data-id="${esc(x.id)}">Use this</button></div>`).join("")}</details>` : ""}
      </details>
    </div></li>`;
  }

  // ---- Need a refresh: motels, cabins and hotels for chosen nights
  const STAY = {
    cabin: { label: "Caravan park cabin", types: ["campground", "rv_park", "lodging"], price: () => PRICES.stay.cabin },
    motel: { label: "Motel", types: ["motel"], price: () => PRICES.stay.motel },
    hotel: { label: "Hotel", types: ["hotel"], price: () => PRICES.stay.hotel },
    bougie: { label: "Feeling bougie", types: ["hotel", "resort_hotel", "motel"], price: () => PRICES.stay.bougie },
  };
  async function findStays(p, pk) {
    const st = STAY[pk.refresh.style] || STAY.motel;
    const pt = pointAt(p.line, pk.target);
    if (CFG.googleKey) {
      try {
        const j = await gfetch("https://places.googleapis.com/v1/places:searchNearby", {
          method: "POST", fieldMask: "places.id,places.displayName,places.location,places.rating,places.userRatingCount,places.formattedAddress,places.googleMapsUri,places.websiteUri,places.nationalPhoneNumber,places.primaryTypeDisplayName",
          body: { includedTypes: st.types, maxResultCount: 15, locationRestriction: { circle: { center: { latitude: pt.lat, longitude: pt.lon }, radius: 40000 } } },
        });
        let list = (j.places || []).map((g) => ({ id: g.id, name: g.displayName?.text || "Place to stay", lat: g.location.latitude, lon: g.location.longitude, rating: g.rating || 0, count: g.userRatingCount || 0, addr: g.formattedAddress || "", uri: g.googleMapsUri || "", web: g.websiteUri || "", phone: g.nationalPhoneNumber || "", kind: g.primaryTypeDisplayName?.text || st.label }))
          .map((x) => ({ ...x, ...project(p.line, x) })).filter((x) => x.off < 15000);
        const score = (x) => (pk.refresh.style === "bougie" ? x.rating * 3 : x.rating * 1.5) + Math.min(2, Math.log10(1 + x.count)) - Math.abs(x.along - pk.target) / 40000 - x.off / 8000;
        list.sort((a, b) => score(b) - score(a));
        if (pk.refresh.style === "bougie") list = [...list.filter((x) => x.rating >= 4.2), ...list.filter((x) => x.rating < 4.2)];
        if (list.length) return list.slice(0, 4);
      } catch { /* fall back */ }
    }
    // offline: caravan parks from the built-in camp list (most have cabins)
    return p.camps.filter((c) => (c.cpark || c.kind === "Caravan / RV site") && Math.abs(c.along - pk.target) < 60000)
      .sort((a, b) => Math.abs(a.along - pk.target) - Math.abs(b.along - pk.target)).slice(0, 4)
      .map((c) => ({ id: c.id, name: c.name, lat: c.lat, lon: c.lon, rating: 0, count: 0, addr: "", uri: "", web: c.website, phone: c.phone, kind: "Caravan park (cabins usually available)", along: c.along, off: c.off }));
  }
  function refreshStopHtml(pk, i, leg) {
    const st = STAY[pk.refresh.style] || STAY.motel;
    const o = pk.refresh.options?.[0];
    const head = `<div class="refresh-tag">${pk.refresh.style === "bougie" ? "Feeling bougie" : "Need a refresh"} · ${esc(st.label)}</div>`;
    let body;
    if (!pk.refresh.options) body = `<p class="help"><span class="spinner"></span>Finding a ${esc(st.label.toLowerCase())} near here</p>`;
    else if (!o) body = `<p class="note">No ${esc(st.label.toLowerCase())} found near this stop.</p>${pk.camp ? campCard(pk.camp) : ""}`;
    else body = `<div class="stay-card">
        <div class="fc-top"><div><b>${esc(o.name)}</b><small>${esc(o.kind)}${o.rating ? ` · ★ ${o.rating.toFixed(1)} (${o.count.toLocaleString("en-AU")})` : ""}</small></div><div class="fc-price"><b>~${money(st.price())}</b><small>per night, est.</small></div></div>
        ${o.addr ? `<p class="fc-sub">${esc(o.addr)}</p>` : ""}
        <div class="stop-actions">
          ${o.web ? `<a class="btn" href="${esc(o.web)}" target="_blank" rel="noopener">Book or check prices</a>` : o.uri ? `<a class="btn" href="${esc(o.uri)}" target="_blank" rel="noopener">See on Google Maps</a>` : ""}
          ${o.phone ? `<a class="btn line" href="tel:${esc(o.phone.replace(/\s/g, ""))}">Call</a>` : ""}
          <a class="btn line" href="${navUrl({ lat: o.lat, lon: o.lon, name: o.name }, "apple")}" target="_blank" rel="noopener">${icon("nav")}Navigate</a>
        </div>
      </div>
      ${pk.refresh.options.length > 1 ? `<details class="alt-wrap"><summary>${pk.refresh.options.length - 1} other option${pk.refresh.options.length > 2 ? "s" : ""} ${icon("chev", "ic sm")}</summary>${pk.refresh.options.slice(1).map((x) => `<div class="alt fuel-alt"><span><b>${esc(x.name)}</b><small>${x.rating ? `★ ${x.rating.toFixed(1)} · ` : ""}${esc(x.kind)}</small></span><button class="btn" type="button" data-act="staypick" data-i="${i}" data-id="${esc(x.id)}">Stay here</button></div>`).join("")}</details>` : ""}
      ${pk.camp ? `<button class="btn line small-btn" type="button" data-act="camphere" data-i="${i}">Camp at ${esc(pk.camp.name)} instead</button>` : ""}`;
    return `<li class="stop refresh"><div class="plate refresh" aria-label="Night ${i + 1}">${i + 1}</div><div class="stop-body">${leg}${head}${body}</div></li>`;
  }
  async function planExtras(p) {
    if (p !== plan) return;
    if (!p.alerts) loadAlerts(p); else renderAlerts();
    const jobs = [];
    p.picks.forEach((pk) => { if (pk.refresh && !pk.refresh.options) jobs.push(findStays(p, pk).then((o) => { pk.refresh.options = o; })); });
    if (!p.fuel) { p.fuelState = "loading"; renderItinerary(); jobs.push(computeFuelStops(p).then((f) => { p.fuel = f; }).catch(() => { p.fuel = []; }).finally(() => { p.fuelState = "done"; })); }
    if (!jobs.length) return;
    renderItinerary();
    await Promise.all(jobs.map((j) => j.catch(() => {})));
    if (p === plan) { renderItinerary(); renderBudget(); }
  }

  // ================================================================ weather, bushfires, road links, rig check
  const WX = { 0: ["☀️", "Clear"], 1: ["🌤️", "Mostly clear"], 2: ["⛅", "Partly cloudy"], 3: ["☁️", "Cloudy"], 45: ["🌫️", "Fog"], 48: ["🌫️", "Fog"], 51: ["🌦️", "Drizzle"], 53: ["🌦️", "Drizzle"], 55: ["🌦️", "Drizzle"], 61: ["🌧️", "Rain"], 63: ["🌧️", "Rain"], 65: ["🌧️", "Heavy rain"], 80: ["🌦️", "Showers"], 81: ["🌧️", "Showers"], 82: ["⛈️", "Heavy showers"], 95: ["⛈️", "Storms"], 96: ["⛈️", "Storms, hail"], 99: ["⛈️", "Storms, hail"] };
  const dayOffset = (p) => { const d = p.opts.leave ? new Date(p.opts.leave + "T00:00:00") : new Date(); d.setHours(0, 0, 0, 0); const t = new Date(); t.setHours(0, 0, 0, 0); return Math.round((d - t) / 864e5); };
  async function loadWeather(p) {
    const spots = p.picks.map((pk, i) => ({ i, lat: (pk.refresh?.options?.[0] || pk.camp || pointAt(p.line, pk.target)).lat, lon: (pk.refresh?.options?.[0] || pk.camp || pointAt(p.line, pk.target)).lon }));
    spots.push({ i: p.picks.length, lat: p.to.lat, lon: p.to.lon });
    // Apple Weather (WeatherKit) in the iPhone app; the website has no weather (the free weather services aren't for commercial apps)
    if (!nativeWeather) throw new Error("No weather here");
    const j = await nativeWeather({ spots: spots.map((s) => [+s.lat.toFixed(3), +s.lon.toFixed(3)]) }, 14000);
    const arr = j.days || [];
    p.weatherBy = j.attribution || null;
    const off = dayOffset(p);
    p.weather = spots.map((s, k) => {
      let extra = 0; for (let q = 0; q < s.i; q++) extra += Math.max(0, +(p.stays?.[q]) || 0);
      const d = arr[k]?.daily; const idx = off + s.i + extra;
      if (!d || idx < 0 || idx >= (d.time || []).length) return null;
      return { date: d.time[idx], code: d.weather_code[idx], max: d.temperature_2m_max[idx], min: d.temperature_2m_min[idx], rain: d.precipitation_probability_max[idx], mm: d.precipitation_sum[idx], gust: d.wind_gusts_10m_max[idx] };
    });
  }
  function weatherChip(i) {
    const w = plan?.weather?.[i]; if (!w) return "";
    const [e, t] = WX[w.code] || ["🌡️", ""];
    const warn = w.max >= 40 ? " hot" : (w.rain >= 70 && w.mm >= 10) || w.code >= 95 || w.gust >= 70 ? " wet" : "";
    return `<span class="wx${warn}" title="${esc(t)}">${e} ${Math.round(w.max)}°/${Math.round(w.min)}° · ${w.rain ?? 0}%</span>`;
  }
  function weatherAlerts(p) {
    const out = [];
    (p.weather || []).forEach((w, i) => {
      if (!w) return;
      const where = i < p.picks.length ? `night ${i + 1}${p.picks[i].camp ? ` (${p.picks[i].camp.name})` : ""}` : short(p.to.name);
      if (w.rain >= 70 && w.mm >= 10) out.push({ lvl: 2, icon: "🌧️", title: `Heavy rain likely at ${where}`, text: `${Math.round(w.mm)} mm forecast. Dirt roads and low crossings can close; check before you go.` });
      if (w.code >= 95) out.push({ lvl: 2, icon: "⛈️", title: `Storms forecast at ${where}`, text: "Avoid camping under big trees and secure your awning." });
      if (w.max >= 40) out.push({ lvl: 2, icon: "🥵", title: `Extreme heat at ${where}`, text: `${Math.round(w.max)}°C forecast. Carry extra water and avoid driving in the hottest part of the day.` });
      if (w.gust >= 70) out.push({ lvl: 1, icon: "💨", title: `Strong winds at ${where}`, text: `Gusts to ${Math.round(w.gust)} km/h. Take care towing and pick a sheltered spot.` });
    });
    return out;
  }
  // Bushfire incidents near the route from the state emergency feeds
  const statesOf = (p) => [...new Set(sample(p.line, 50000).map(([la, lo]) => stateOf(la, lo)))];
  function pointOfGeom(g) {
    if (!g) return null;
    if (g.type === "Point") return { lon: g.coordinates[0], lat: g.coordinates[1] };
    if (g.type === "GeometryCollection") { for (const x of g.geometries || []) { const pt = pointOfGeom(x); if (pt) return pt; } return null; }
    if (g.type === "Polygon" || g.type === "MultiPolygon") { const ring = g.type === "Polygon" ? g.coordinates[0] : g.coordinates[0][0]; const n = ring.length; return { lon: ring.reduce((a, c) => a + c[0], 0) / n, lat: ring.reduce((a, c) => a + c[1], 0) / n }; }
    return null;
  }
  const FIRE_LVL = (s) => /emergency/i.test(s) ? 3 : /watch and act/i.test(s) ? 2 : /advice|going|out of control|being controlled/i.test(s) ? 1 : 0;
  async function loadFires(p) {
    const R = window.CF_ROAD; if (!R) return [];
    const out = [];
    await Promise.all(statesOf(p).filter((st) => R.feeds[st]).map(async (st) => {
      try {
        const j = await soon(getJSON(R.feeds[st]), 12000, null); if (!j) return;
        for (const f of j.features || []) {
          const pr = f.properties || {};
          const kind = `${pr.category || ""} ${pr.category1 || ""} ${pr.category2 || ""} ${pr.feedType || ""} ${pr.WarningLevel || ""}`;
          if (st === "VIC" && !/fire|burn|bushfire/i.test(kind)) continue;
          const pt = pointOfGeom(f.geometry); if (!pt) continue;
          const pos = project(p.line, pt);
          if (pos.off > 20000) continue;
          const level = pr.category || pr.action || pr.WarningLevel || pr.status || pr.category2 || "";
          if (/planned burn/i.test(kind) && pos.off > 5000) continue;
          const title = pr.title || pr.sourceTitle || pr.WarningTitle || pr.Header || pr.Locality || "Fire";
          out.push({ lvl: Math.max(1, FIRE_LVL(level + " " + (pr.description || ""))), icon: /planned burn/i.test(kind) ? "🟠" : "🔥", title: `${/planned burn/i.test(kind) ? "Planned burn" : "Fire"}: ${title}`, text: `${level ? level + " · " : ""}${pos.off < 1000 ? "on your route" : km(pos.off) + " from your route"}, about ${km(pos.along)} from the start.`, link: pr.link || pr.url || R.fires[st]?.[1] || "" });
        }
      } catch { /* feed unavailable: links below still work */ }
    }));
    return out.sort((a, b) => b.lvl - a.lvl).slice(0, 6);
  }
  // Rig check: low clearances from the map data and steep climbs from elevation
  const RIG_HEIGHT = { tent: 2.1, rooftop: 2.4, camper: 2.5, caravan: 3.0, motorhome: 3.3 };
  const rigHeight = (rig) => settings.height || RIG_HEIGHT[rig] || 2.5;
  function lowClearances(p) {
    if (!campDB.lowIn) return [];
    const h = rigHeight(p.opts.rig);
    const out = [];
    for (const part of [p.line.pts.filter((_, k) => k % 25 === 0)]) {
      const bb = bboxOf(part.length ? part : p.line.pts, 0.02);
      for (const c of campDB.lowIn(bb)) {
        if (c.h >= h + 0.15) continue;
        const pos = project(p.line, c);
        if (pos.off < 40) out.push({ ...c, ...pos });
      }
    }
    const seen = new Set();
    return out.filter((c) => { const k = Math.round(c.along / 2000); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 8);
  }
  async function steepClimbs(p) {
    // heights along the route from Stadia Maps' routing (elevation every `step` metres), in pieces of up to 3,000 km
    if (!CFG.trackRouter || !CFG.stadiaKey) return [];
    const step = Math.round(Math.max(1500, p.line.total / 499)), pts = [], elev = [];
    const CH = 3000000;
    for (let a0 = 0; a0 < p.line.total; a0 += CH) {
      const a1 = Math.min(p.line.total, a0 + CH), n = 12;
      const locs = Array.from({ length: n + 1 }, (_, i) => { const q = pointAt(p.line, a0 + (a1 - a0) * i / n); return { lat: +q.lat.toFixed(5), lon: +q.lon.toFixed(5), type: i && i < n ? "through" : "break" }; });
      const body = { locations: locs, costing: "auto", costing_options: { auto: fourWD ? { use_tracks: 1 } : {} }, directions_type: "none", elevation_interval: step, units: "kilometers" };
      const j = await getJSON(`${CFG.trackRouter}?api_key=${CFG.stadiaKey}&json=${encodeURIComponent(JSON.stringify(body))}`);
      const hs = (j.trip?.legs || []).flatMap((l, i) => (i ? (l.elevation || []).slice(1) : (l.elevation || [])));
      hs.forEach((h, k) => { const along = a0 + k * step; if (along <= a1 + step) { pts.push({ along }); elev.push(h); } });
    }
    const out = [];
    const real = step;
    for (let k = 1; k < elev.length; k++) {
      const g = (elev[k] - elev[k - 1]) / real * 100;
      if (Math.abs(g) >= 8) out.push({ along: pts[k].along, grade: g, h: elev[k] });
    }
    // merge neighbours into one climb or descent
    const merged = [];
    for (const s of out) { const last = merged.at(-1); if (last && s.along - last.end <= step * 1.5 && Math.sign(s.grade) === Math.sign(last.grade)) { last.end = s.along; last.grade = Math.abs(s.grade) > Math.abs(last.grade) ? s.grade : last.grade; } else merged.push({ start: s.along - step, end: s.along, grade: s.grade }); }
    return merged.sort((a, b) => Math.abs(b.grade) - Math.abs(a.grade)).slice(0, 5).sort((a, b) => a.start - b.start);
  }
  async function loadAlerts(p) {
    const box = $("#tripAlerts"); if (!box) return;
    p.alerts = p.alerts || { loading: true };
    renderAlerts();
    const [w, fires, climbs] = await Promise.all([
      soon(loadWeather(p).then(() => true), 15000, false),
      soon(loadFires(p), 15000, []),
      soon(steepClimbs(p).catch((e) => { console.warn("Elevation check failed:", e && e.message); return []; }), 20000, []),
    ]);
    if (p !== plan) return;
    p.alerts = { fires, climbs, low: lowClearances(p), weather: weatherAlerts(p), weatherOk: w };
    renderAlerts(); renderItinerary();
  }
  function renderAlerts() {
    // serious ones (fire, weather, low bridges, steep climbs) show above the nights; "all clear" sits in Trip details
    const box = $("#tripAlerts"), top = $("#tripAlertsTop"), p = plan; if (!box || !p) return;
    if (top) top.innerHTML = "";
    const a = p.alerts || {};
    if (a.loading) { box.innerHTML = `<div class="alerts"><p class="help"><span class="spinner"></span>Checking weather, fires and the road for your rig</p></div>`; return; }
    const items = [...(a.fires || []), ...(a.weather || [])].sort((x, y) => y.lvl - x.lvl);
    const h = rigHeight(p.opts.rig);
    (a.low || []).forEach((c) => items.push({ lvl: 2, icon: "⚠️", title: `Possible low clearance: ${c.h} m`, text: `About ${km(c.along)} from the start. Your rig is set at ${h} m. Check the sign; this may be on a road that passes over or under your route.` }));
    (a.climbs || []).forEach((c) => items.push({ lvl: Math.abs(c.grade) >= 12 ? 2 : 1, icon: c.grade > 0 ? "⛰️" : "⬇️", title: `${c.grade > 0 ? "Steep climb" : "Steep descent"}, about ${Math.round(Math.abs(c.grade))}%`, text: `Around ${km(c.start)} from the start.${towing(p.opts.rig) ? " Use a lower gear and watch your temperatures when towing." : ""}` }));
    if (settings.dog) items.push({ lvl: 0, icon: "🐕", title: "Dog mode is on", text: "Camps that don't allow dogs and national park camps were left out. Dogs aren't allowed in most national parks, even in the car on some roads, so check the rules for parks on your route." });
    const st = statesOf(p), R = window.CF_ROAD || { roads: {}, fires: {} };
    const links = st.map((s) => R.roads[s] ? `<a href="${R.roads[s][1]}" target="_blank" rel="noopener">${esc(R.roads[s][0])}</a>` : "").filter(Boolean).join(" · ");
    const fireLinks = st.map((s) => R.fires[s] ? `<a href="${R.fires[s][1]}" target="_blank" rel="noopener">${esc(R.fires[s][0])}</a>` : "").filter(Boolean).join(" · ");
    // short by default: one line per thing, tap a line for the details
    const serious = items.filter((x) => x.lvl >= 1).length;
    const row = (x) => `<details class="al lvl${x.lvl}"><summary><span class="al-ic">${icon(x.lvl >= 1 ? "alert" : "info", "ic e")}</span><b>${esc(x.title)}</b></summary><small>${esc(x.text)}${x.link ? ` <a href="${esc(x.link)}" target="_blank" rel="noopener">Details</a>` : ""}</small></details>`;
    const first = items.slice(0, 3), rest = items.slice(3);
    if (!items.length) { box.innerHTML = `<p class="road-ok">${icon("check", "ic e")} Road check: no fire${a.weatherOk ? ", severe weather" : ""} or low bridge warnings found for your rig${a.weatherOk ? weatherCredit(p) : ""}</p>`; return; }
    const html = `<div class="alerts">
      <div class="al-head"><b>${serious ? `${serious} thing${serious > 1 ? "s" : ""} to know` : "Road check: nothing serious found"}</b><span class="help">${a.weatherOk ? "Weather, fires and your rig" : "Fires and your rig"}</span></div>
      ${items.length ? first.map(row).join("") + (rest.length ? `<details class="al-more"><summary>${rest.length} more</summary>${rest.map(row).join("")}</details>` : "") : `<p class="help">No fires, low clearances${a.weatherOk ? " or severe weather" : ""} for your ${h} m rig.</p>`}
      <details class="al-more links"><summary>Road and fire updates</summary><p class="al-links">Road conditions: ${links || "check the state road authority"}<br>Fire warnings: ${fireLinks}</p></details>
      ${a.weatherOk ? weatherCredit(p) : ""}
    </div>`;
    if (serious && top) { top.innerHTML = html; box.innerHTML = ""; } else box.innerHTML = html;
  }
  // Apple requires the Apple Weather mark and a link to its data sources wherever its weather is shown
  function weatherCredit(p) {
    const by = p.weatherBy || {}, legal = by.legal || "https://weatherkit.apple.com/legal-attribution.html";
    const mark = by.logo ? `<img src="${esc(by.logo)}" alt="Apple Weather" class="wx-mark">` : " Weather";
    return `<p class="wx-credit">${mark} <a href="${esc(legal)}" target="_blank" rel="noopener">Weather data sources</a></p>`;
  }

  // ================================================================ need water / dump point / fuel
  function nearbyNeeds(kind, from) {
    let list = [];
    const bb = [from.lat - 0.9, from.lon - 0.9, from.lat + 0.9, from.lon + 0.9];
    if (kind === "dump") list = (campDB.inArea(bb, 0).dumps || []).map((d) => ({ ...d, name: "Dump point" }));
    if (kind === "water") {
      list = (campDB.waterIn ? campDB.waterIn(bb) : []).map((w) => ({ ...w, name: w.tank ? "Water fill point" : "Drinking water tap" }));
      list.push(...campDB.inArea(bb, 0).camps.filter((c) => c.a.water === true).map((c) => ({ id: c.id, lat: c.lat, lon: c.lon, name: `Water at ${c.name}` })));
    }
    if (kind === "fuel" && campDB.fuelIn) {
      list = campDB.fuelIn(from, 90000);
      // on a journey, the next servo can be a long way off in the outback: look further along the route too
      const tr = tripSpot(from);
      if (tr) { const seen = new Set(list.map((x) => `${x.lat},${x.lon}`)); for (const x of campDB.fuelIn(pointAt(tr.line, tr.here + 150000), 90000)) if (!seen.has(`${x.lat},${x.lon}`)) list.push(x); }
    }
    list.forEach((x) => { x.d = hav([from.lat, from.lon], [x.lat, x.lon]); });
    // on a journey: only what's ahead on the route, in the order you get to it (never one behind you)
    const ahead = aheadOnTrip(list, from, kind === "fuel" ? 3000 : 8000);
    if (ahead) return ahead.slice(0, 6);
    return list.sort((a, b) => a.d - b.d).slice(0, 6);
  }
  // Where you are along the journey's route (how far you've driven counts, so the way back of a return trip works),
  // or null with no journey or when you're well away from its route
  function tripSpot(from) {
    const tl = journey ? travelLine() : null;
    if (!tl || !from) return null;
    const near = projectAll(tl.line, from).filter((q) => q.off < 15000).sort((a, b) => a.along - b.along);
    if (!near.length) return null;
    const done = travel && travel.key === tl.key ? travel.done : 0;
    const here = near.find((q) => q.along >= done - 2000)?.along ?? near.at(-1).along;
    return { line: tl.line, here };
  }
  function aheadOnTrip(list, from, maxOff) {
    const tr = tripSpot(from);
    if (!tr) return null;
    const out = [];
    for (const x of list) {
      const pr = projectAll(tr.line, x).filter((q) => q.off <= maxOff && q.along > tr.here + 100).sort((a, b) => a.along - b.along)[0];
      if (pr) out.push({ ...x, along: pr.along, off: pr.off, ahead: pr.along - tr.here });
    }
    return out.sort((a, b) => a.along - b.along);
  }
  async function showNeeds(kind) {
    const title = { water: "Water nearby", dump: "Dump points nearby", fuel: "Fuel nearby" }[kind];
    const go = async (from, label) => {
      let list = nearbyNeeds(kind, from);
      const onRoute = !!tripSpot(from);
      if (kind === "fuel" && (CFG.googleKey || window.CFCloud?.fuelPricesIn) && !isOffline()) {
        let live = (await soon(stationsNear(from, 30000), 8000, [])).map((x) => ({ ...x, d: hav([from.lat, from.lon], [x.lat, x.lon]) }));
        if (onRoute) live = aheadOnTrip(live, from, 3000) || [];
        else live.sort((a, b) => a.d - b.d);
        // live prices for the servos just ahead; the map data's list when none are in reach (further out, no signal)
        if (live.length) list = live.slice(0, 10);
      }
      if (onRoute) label = list.length ? "Ahead of you on your route" : label;
      // AdBlue flags from the map data for stations that came from Google or the price feeds
      if (kind === "fuel" && campDB.fuelIn) for (const x of list) if (x.f == null) { const o = campDB.fuelIn(x, 200).find((y) => hav([x.lat, x.lon], [y.lat, y.lon]) < 150); x.f = o?.f || ""; }
      const priced = list.filter((x) => x.fuel?.price), low = priced.length ? Math.min(...priced.map((x) => x.fuel.price)) : 0;
      const sortBy = (store.get("cf-fuel-sort", "near") === "cheap" && priced.length) ? "cheap" : "near";
      if (sortBy === "cheap") list = [...list].sort((a, b) => (a.fuel?.price || 9) - (b.fuel?.price || 9) || a.d - b.d);
      const fuelName = { diesel: "diesel", petrol: "unleaded", lpg: "LPG" }[settings.fuel] || settings.fuel;
      showDetail(`<div class="d-pad" style="padding-top:22px"><h2 class="d-title">${title}</h2><p class="d-kind">${esc(label)}</p>
        ${kind === "fuel" && priced.length > 1 ? `<div class="seg fuel-sort" role="group" aria-label="Sort"><button type="button" data-fsort="near" class="${sortBy === "near" ? "on" : ""}">Nearest</button><button type="button" data-fsort="cheap" class="${sortBy === "cheap" ? "on" : ""}">Cheapest ${esc(fuelName)}</button></div>` : ""}
        ${list.length ? `<ul class="need-list">${list.map((x, k) => `<li><div${kind === "fuel" ? ` class="need-open" data-need-i="${k}" role="button" tabindex="0"` : ""}><b>${esc(x.name)}${kind === "fuel" && /A/.test(x.f || "") ? ' <span class="ad-chip">AdBlue</span>' : ""}</b><small>${x.ahead != null ? `${km(x.ahead)} ahead on your route` : `${km(x.d)} away`}${x.fuel?.updated ? ` · ${esc(agoTime(x.fuel.updated))}` : ""}</small></div>${x.fuel?.price ? `<span class="fuel-pr${x.fuel.price <= low + 0.005 ? " cheap" : ""}">${(x.fuel.price * 100).toFixed(1)}<small>c/L</small></span>` : ""}<a class="btn" href="${navUrl({ lat: x.lat, lon: x.lon, name: x.name }, "apple")}" target="_blank" rel="noopener">${icon("nav")}Go</a></li>`).join("")}</ul>`
          : `<p class="msg">${onRoute ? "Nothing ahead on your route for a while." : "Nothing found within about 90 km."} ${kind === "water" ? "Town visitor centres, roadhouses and caravan parks usually let you fill up." : kind === "dump" ? "Caravan parks often allow dump use for a small fee." : ""}</p>`}
        <p class="caveat">From OpenStreetMap${kind === "fuel" && CFG.googleKey ? " and Google Maps" : ""}. ${kind === "fuel" ? "Tap a station for photos, every fuel price and AdBlue." : "Check water is drinkable and dump points are open before relying on them."}</p></div>`);
      if (kind === "fuel") {
        $$("[data-need-i]").forEach((el) => el.addEventListener("click", () => openUtil(list[+el.dataset.needI], "fuel")));
        $$("[data-fsort]").forEach((b) => b.addEventListener("click", () => { store.set("cf-fuel-sort", b.dataset.fsort); go(from, label); }));
      }
    };
    if (me) return go(me, "Closest to you");
    showDetail(`<div class="d-pad" style="padding-top:22px"><p class="msg"><span class="spinner"></span>Finding you</p></div>`);
    locate((pt) => go(pt, "Closest to you"));
  }
  document.addEventListener("click", (e) => { const b = e.target.closest("[data-need]"); if (b) showNeeds(b.dataset.need); });

  // ================================================================ journeys, live sharing and the travel journal
  let drive = { supported: false, on: false };   // Drive mode (see below), declared early because the journey bar reads it
  const jkv = (() => {
    const open = () => new Promise((res, rej) => { const r = indexedDB.open("cf-journal", 1); r.onupgradeneeded = () => r.result.createObjectStore("j", { keyPath: "id" }); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const run = async (mode, fn) => { const db = await open(); return new Promise((res, rej) => { const t = db.transaction("j", mode); const q = fn(t.objectStore("j")); t.oncomplete = () => res(q?.result); t.onerror = () => rej(t.error); }); };
    return { put: (v) => run("readwrite", (s) => s.put(v)), get: (id) => run("readonly", (s) => s.get(id)), all: () => run("readonly", (s) => s.getAll()), del: (id) => run("readwrite", (s) => s.delete(id)) };
  })();
  const nativeJourney = nativeCall("journey", "__cfJourneyDone");
  const jcall = (cmd, extra = {}) => nativeJourney ? nativeJourney({ cmd, ...extra, reply: true }, 8000).catch(() => null) : Promise.resolve(null);
  // The journey's details live in localStorage (small), its points and notes in IndexedDB (no 5 MB limit),
  // so a long trip with photos can never fill up storage and lose anything.
  const journeyMeta = (j) => { const m = {}; for (const k in j) if (k !== "points" && k !== "notes" && k[0] !== "_") m[k] = j[k]; return m; };
  let journey = store.get("cf-journey", null);
  if (journey) { journey.points ||= []; journey.notes ||= []; delete journey._line; }
  const journeyLoaded = journey ? jkv.get(journey.id).then((full) => {
    if (!full || !journey || full.id !== journey.id) return;
    if ((full.points || []).length >= journey.points.length) journey.points = full.points;
    if ((full.notes || []).length >= journey.notes.length) journey.notes = full.notes;
  }).catch(() => {}) : Promise.resolve();
  let jsaveT;
  const saveJourney = () => {
    if (!journey) return;
    store.set("cf-journey", journeyMeta(journey));
    clearTimeout(jsaveT); const j = journey;
    jsaveT = setTimeout(() => jkv.put({ ...j }).catch(() => {}), 300);
  };
  const trackKm = (pts) => { let d = 0; for (let k = 1; k < pts.length; k++) d += hav([pts[k - 1][1], pts[k - 1][2]], [pts[k][1], pts[k][2]]); return d; };

  function campAlertList(p) {
    return [...p.camps].filter((c) => c.cost === "free" && !c.closed && c.source !== "rest")
      .map((c) => ({ c, s: score(c, p.opts.wants, "free") + ((ratingCache.get(c.id)?.avg || 0) * 6) }))
      .sort((a, b) => b.s - a.s).slice(0, 40)
      .map(({ c }) => ({ name: c.name, lat: c.lat, lon: c.lon, why: [c.a.toilets ? "toilets" : "", c.a.water ? "water" : "", c.a.dogs ? "dogs OK" : "", ratingCache.get(c.id)?.avg ? `rated ${ratingCache.get(c.id).avg.toFixed(1)}★` : ""].filter(Boolean).join(", ") || "free camp" }));
  }
  // Where you're driving to each day, in order: each night's camp, the destination (a return trip carries on home)
  function journeyTargets(p) {
    const t = p.picks.map((pk) => { const c = pk.refresh?.options?.[0] || pk.camp; return c && c.lat != null && { name: c.name, lat: c.lat, lon: c.lon, along: c.along ?? pk.target ?? null, night: true }; }).filter(Boolean);
    if (p.opts.ret) t.push({ name: short(p.to.name), lat: p.to.lat, lon: p.to.lon, along: p.line.turn ?? null });
    t.sort((x, y) => (x.along ?? 0) - (y.along ?? 0));
    const end = p.opts.ret ? p.from : p.to;
    t.push({ name: short(end.name), lat: end.lat, lon: end.lon, along: p.line.total, final: true });
    return t;
  }
  async function startJourney() {
    if (!plan) return;
    journey = {
      id: `j-${Date.now()}`, name: `${short(plan.from.name)} to ${short(plan.to.name)}`, started: new Date().toISOString(),
      from: plan.from, to: plan.to, nights: plan.picks.map((pk) => ({ name: pk.refresh?.options?.[0]?.name || pk.camp?.name || "", lat: (pk.refresh?.options?.[0] || pk.camp)?.lat, lon: (pk.refresh?.options?.[0] || pk.camp)?.lon })),
      route: plan.route.geometry.coordinates.filter((_, k, a) => k % Math.max(1, Math.floor(a.length / 300)) === 0),
      points: [], notes: [], share: null, fuelAlerts: lastFuelList(plan), alerted: [], asked: [],
      nightSpots: plan.picks.map((pk) => pk.camp && { id: pk.camp.id, name: pk.camp.name, lat: pk.camp.lat, lon: pk.camp.lon }).filter(Boolean),
      targets: journeyTargets(plan), reached: 0, trip: tripRecord(plan),
    };
    drivingView = true; nav = null;
    saveJourney();
    showJourneyBar();   // straight to the driving screen; the rest catches up behind it
    await jcall("start", { id: journey.id, notify: true, camps: settings.campAlerts ? campAlertList(plan) : [], fuel: journey.fuelAlerts });
    const firstGap = fuelGaps(plan).gaps[0];
    if (firstGap && firstGap.len >= 150000) setTimeout(() => roadAlert("fuel", "Fill up before you leave", `No fuel for ${km(firstGap.len)} after ${short(plan.from.name)}.`), 1500);
    startTracking(); setFollow(true);
    await jkv.put({ ...journey }).catch(() => {});
    const driving = drive.supported && settings.driveAuto !== false && !drive.on ? await startDrive(true) : drive.on;
    if (driving && drive.on) dcall("update", driveOptions());
    updateJourneyBar(); toast("Journey started. Safe travels!", 2600);
    if (famMe) { famLastPos = 0; famPushFull(); }
  }
  // One sync at a time, and only points newer than the last one we have, so nothing is counted twice
  let syncing = null, lastBadgeRun = 0;
  function syncJourney() {
    if (!journey) return Promise.resolve();
    if (syncing) return syncing;
    syncing = (async () => {
      await journeyLoaded;
      if (!journey) return;
      const lastT = journey.points.at(-1)?.[0] || 0;
      const pts = await jcall("points", { id: journey.id, from: journey.points.length });
      if (journey && Array.isArray(pts) && pts.length) journey.points.push(...pts.filter((p) => p[0] > lastT));
      saveJourney();
      updateJourneyBar();
      if (Date.now() - lastBadgeRun > 5 * 60000) { lastBadgeRun = Date.now(); updateBadges(true); } // badges every 5 minutes is plenty
    })().finally(() => { syncing = null; });
    return syncing;
  }

  // ---- On the road: "last fuel" alerts and a quiet "how busy is it?" when you arrive at camp
  function roadAlert(ic, title, text, actions = "") {
    const el = $("#roadAlert");
    el.innerHTML = `<span class="ra-ic">${icon(ic, "ic e")}</span><div class="ra-body"><b>${esc(title)}</b><span>${esc(text)}</span>${actions}</div><button type="button" class="ra-x" aria-label="Dismiss">✕</button>`;
    el.hidden = false; el.classList.remove("out");
    clearTimeout(roadAlert.t); roadAlert.t = setTimeout(() => hideRoadAlert(), actions ? 30000 : 15000);
    navigator.vibrate?.(60);
  }
  function hideRoadAlert() { const el = $("#roadAlert"); el.classList.add("out"); setTimeout(() => (el.hidden = true), 300); }
  $("#roadAlert").addEventListener("click", (e) => {
    if (e.target.closest(".ra-x")) return hideRoadAlert();
    const b = e.target.closest("[data-crowd]");
    if (b) { sendCrowd(b.dataset.camp, b.dataset.crowd).then(() => { hideRoadAlert(); toast("Thanks! That helps other travellers"); }).catch(() => toast("Couldn't send that. Try again with signal.")); }
  });
  function onRoadCheck(pos) {
    if (!journey) return;
    const d = (x) => hav([pos.lat, pos.lon], [x.lat, x.lon]);
    // last fuel before a long stretch
    for (const f of journey.fuelAlerts || []) {
      const key = `f:${f.lat},${f.lon}`;
      if (!journey.alerted.includes(key) && d(f) < 2500) {
        journey.alerted.push(key); saveJourney();
        roadAlert("fuel", `Last fuel for ${f.gapKm} km`, `${f.name} is the last fuel before ${f.next || "a long stretch"}. Top up here.`);
        return;
      }
    }
    // arrived at tonight's camp: ask once, quietly, how busy it is (signed-in people only)
    if (!window.CFCloud?.enabled || !window.CFCloud.signedIn()) return;
    const hour = new Date().getHours();
    if (hour < 13 || hour > 21) return;
    for (const c of journey.nightSpots || []) {
      if (journey.asked.includes(c.id) || d(c) > 350) continue;
      journey.asked.push(c.id); saveJourney();
      roadAlert("tent", `At ${c.name}?`, "How busy is it? One tap helps others.",
        `<span class="ra-acts">${CROWD.map(([k, l]) => `<button type="button" data-crowd="${k}" data-camp="${esc(c.id)}">${l}</button>`).join("")}</span>`);
      return;
    }
  }
  function recordPoint(pos) { // used when there's no native recorder (and while the app is open)
    if (!journey || nativeJourney) return;
    const last = journey.points.at(-1);
    if (last && hav([last[1], last[2]], [pos.lat, pos.lon]) < 120) return;
    journey.points.push([Math.round(Date.now() / 1000), +pos.lat.toFixed(5), +pos.lon.toFixed(5)]);
    if (journey.points.length % 5 === 0) saveJourney();
    updateJourneyBar();
  }
  // ---- Driving: while a journey is on, the map follows you, the next turn shows at the top and where you're going at
  // the bottom. Fuel, water, dump points, the trip plan and the rest wait behind ⋯; "Trip plan" shows the whole app
  // with a "Back to driving" button.
  let drivingView = true;
  function showJourneyBar() {
    $("#app").classList.toggle("on-journey", !!journey);
    setDriving(!!journey && drivingView);
    updateJourneyBar();
  }
  function setDriving(on) {
    $("#driveView").hidden = !on;
    $("#backDrive").hidden = !(journey && !on);
    $("#app").classList.toggle("driving", on);
    trayOpen(false);
    if (on) {
      closeDetail(); openLayerMenu(false);
      setFollow(true);
      if (me) showAt(me, Math.max(map.getZoom(), 15), { animate: true });
      navUpdate(me);
    }
    setTimeout(() => map.invalidateSize({ pan: false }), 60);
  }
  function trayOpen(open) {
    $("#dvTray").hidden = !open; $("#dvMore").setAttribute("aria-expanded", open);
    if (open) {
      const cp = $("#dvCarPlay"); cp.hidden = !drive.supported; cp.classList.toggle("is-on", !!drive.on); cp.querySelector("em").textContent = drive.on ? "CarPlay: on" : "CarPlay: off";
      const sat = $("#dvSat"); sat.classList.toggle("is-on", mapMode === "sat"); sat.querySelector("em").textContent = mapMode === "sat" ? "Satellite: on" : "Satellite";
    }
  }
  $("#dvMore").addEventListener("click", () => trayOpen($("#dvTray").hidden));
  $("#dvTray").addEventListener("click", (e) => { if (e.target.closest("[data-need]")) trayOpen(false); });
  $("#dvTrip").addEventListener("click", () => {
    drivingView = false; setDriving(false); setView("plan"); setSheet("half");
    const mine = plan && journey && journey.name === `${short(plan.from.name)} to ${short(plan.to.name)}`;
    if (!mine && journey?.trip) return loadTrip(journey.trip);   // the app was closed: plan it again
    if (plan) { $("#planForm").hidden = true; $("#results").hidden = false; }
  });
  $("#backDrive").addEventListener("click", () => { drivingView = true; setDriving(true); });
  $("#dvShare").addEventListener("click", () => { trayOpen(false); shareJourney(); });
  $("#dvJournal").addEventListener("click", () => { trayOpen(false); if (journey) addJournalEntry(journey); });
  $("#dvCarPlay").addEventListener("click", async () => { if (drive.on) await stopDrive(); else await startDrive(); trayOpen(true); });
  $("#dvSat").addEventListener("click", () => { setMapMode(mapMode === "sat" ? "map" : "sat"); trayOpen(true); });
  $("#dvCentre").addEventListener("click", () => { setFollow(true); if (me) showAt(me, Math.max(map.getZoom(), 15), { animate: true }); });

  // ---- Turn by turn to the next place you're driving to (tonight's camp, then the next, then the end of the trip),
  // from where you are. Asked for again if you go off it.
  let nav = null, navBusy = false, navOff = 0, navAskedAt = 0;
  function navTargets() {
    if (!journey) return [];
    if (!journey.targets) {   // journeys started before turn by turn: the camps, then the destination
      const t = (journey.nights || []).filter((n) => n.lat != null).map((n) => ({ name: n.name, lat: n.lat, lon: n.lon, night: true }));
      if (journey.to) t.push({ name: short(journey.to.name), lat: journey.to.lat, lon: journey.to.lon, final: true });
      journey.targets = t;
    }
    return journey.targets;
  }
  function navTarget() {
    const list = navTargets();
    // gone past a planned stop without stopping (stayed somewhere else): on to the next one
    while (journey && (journey.reached || 0) < list.length - 1 && list[journey.reached || 0].along != null && travel?.done > list[journey.reached || 0].along + 5000) journey.reached = (journey.reached || 0) + 1;
    return list[journey?.reached || 0] || null;
  }
  function navStepsOf(r) {
    const out = []; let at = 0;
    for (const s of (r.legs || []).flatMap((l) => l.steps || [])) {
      const text = String(s.text || (s.maneuver?.type !== "apple" ? stepText(s) : "") || "").trim();
      if (text) out.push({ at, text, icon: manIcon(s.text ? { text } : s) });
      at += s.distance || 0;
    }
    return out;
  }
  async function navFetch(pos) {
    const t = navTarget(); if (!t || !pos || navBusy) return;
    if (nav?.target === t && Date.now() - navAskedAt < 20000) return;   // not more often than every 20 seconds
    navBusy = true; navAskedAt = Date.now();
    try {
      const r = await soon(osrm([{ lat: pos.lat, lon: pos.lon }, { lat: t.lat, lon: t.lon }], true), 25000, null);
      if (r && journey && navTarget() === t) { nav = { target: t, line: buildLine(r), steps: navStepsOf(r), dist: r.distance, dur: r.duration, along: 0 }; navOff = 0; }
    } catch { /* no signal: the green line and the distance left will do */ }
    navBusy = false;
    navPaint(me);
  }
  function navUpdate(pos) {
    if (!journey) return;
    const t = navTarget();
    if (!t || !pos) return navPaint(pos);
    if (hav([pos.lat, pos.lon], [t.lat, t.lon]) < 150) {   // there
      if (!t.final) { journey.reached = (journey.reached || 0) + 1; nav = null; saveJourney(); toast(`You're at ${t.name}`, 3500); }
      else if (!journey.arrivedAt) { journey.arrivedAt = new Date().toISOString(); saveJourney(); }
      return navPaint(pos);
    }
    if (!nav || nav.target !== t) { navFetch(pos); return navPaint(pos); }
    const pr = project(nav.line, pos);
    nav.along = pr.along;
    if (pr.off > 250) { if (++navOff >= 3) { navOff = 0; navFetch(pos); } } else navOff = 0;   // off the route: a new one from here
    navPaint(pos);
  }
  const navDist = (d) => (d < 1000 ? `${Math.max(10, Math.round(d / 10) * 10)} m` : `${(d / 1000).toFixed(d < 10000 ? 1 : 0)} km`);
  function navPaint(pos) {
    if (!journey || $("#driveView").hidden) return;
    const t = navTarget(), arrived = !!(t?.final && journey.arrivedAt);
    let big = "Follow the green line", small = t ? `to ${t.name}` : "", ic = "nav", steps = false;
    if (arrived) { big = "You've arrived"; small = t.name; ic = "m-arrive"; }
    else if (nav && nav.target === t) {
      const next = nav.steps.find((s) => s.at > nav.along + 15);
      if (next) { big = navDist(next.at - nav.along); small = next.text; ic = next.icon; steps = true; }
      else { big = "Nearly there"; small = t.name; ic = "m-arrive"; steps = true; }
    }
    $("#dvTurn").classList.toggle("is-plain", !steps && !arrived);
    $("#dvTurn").classList.toggle("is-here", arrived);
    $("#dvDist").textContent = big; $("#dvText").textContent = small;
    $("#dvIcUse").setAttribute("href", `#i-${ic}`);
    $("#dvDone").hidden = !arrived; $("#dvEnd").hidden = arrived;   // one End button at a time
    $("#dvDest").textContent = t ? (t.final ? t.name : `Tonight: ${t.name}`) : journey.name;
    // time left, distance left and arrival time, shortened until it fits on one line (big text, small phones)
    const left = $("#dvLeft"), ways = navLeft(pos, t);
    if (!ways.length) { const d = trackKm(journey.points); left.textContent = d > 200 ? `${km(d)} driven` : ""; }
    for (const w of ways) { left.textContent = w; if (left.scrollWidth <= left.clientWidth + 1) break; }
  }
  function navLeft(pos, t) {
    if (!t || journey.arrivedAt) return [];
    let m = null, sec = null;
    if (nav && nav.target === t) { m = Math.max(0, nav.dist - nav.along); sec = nav.dur * (m / (nav.dist || 1)); }
    else if (pos) { m = hav([pos.lat, pos.lon], [t.lat, t.lon]) * 1.25; sec = m / 22; }   // rough, until the route's in
    if (m == null) return [];
    const eta = new Date(Date.now() + sec * 1000).toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit" });
    return [`${hrs(sec)} · ${km(m)} · arrive ${eta}`, `Arrive ${eta} · ${km(m)}`, `Arrive ${eta}`];
  }
  // ---- Driven so far: the route changes colour behind you as you travel it
  let travel = null;   // { key, line, done, n, last }
  function travelLine() {
    if (!journey) return null;
    if (plan && journey.name === `${short(plan.from.name)} to ${short(plan.to.name)}`) return { key: `p:${plan.line.total}`, line: plan.line, own: !(tripLayer.getLayers?.() || [1]).length };
    if ((journey.route || []).length > 1) {   // kept off the saved journey (not enumerable)
      if (!journey._line) Object.defineProperty(journey, "_line", { value: buildLine({ geometry: { coordinates: journey.route } }), writable: true, configurable: true });
      return { key: `j:${journey.id}`, line: journey._line, own: true };
    }
    return null;
  }
  // move "done" forward only: a point counts if it's near the route and not an impossible jump ahead
  function travelAdvance(t, lat, lon, prev) {
    // on a return trip, take the position on whichever leg is just ahead of where you've got to
    const all = projectAll(t.line, { lat, lon }).filter((q) => q.off <= 1500 && q.along > t.done);
    const pr = all.sort((a, b) => a.along - b.along)[0] || { off: Infinity, along: 0 };
    if (pr.off > 1500 || pr.along <= t.done) return;
    const step = prev ? hav(prev, [lat, lon]) : 0;
    if (t.done === 0 ? pr.along < 60000 || pr.along < step + 25000 : pr.along - t.done < step * 1.6 + 25000) t.done = pr.along;
  }
  function drawTravelled(live) {
    const tl = travelLine();
    if (!tl) { travelLayer.clearLayers(); travel = null; return; }
    if (!travel || travel.key !== tl.key) travel = { key: tl.key, line: tl.line, done: 0, n: 0, last: null };
    const pts = journey.points || [];
    for (; travel.n < pts.length; travel.n++) { const p = pts[travel.n]; travelAdvance(travel, p[1], p[2], travel.last); travel.last = [p[1], p[2]]; }
    if (live) travelAdvance(travel, live.lat, live.lon, travel.last);
    travelLayer.clearLayers();
    const line = travel.line;
    if (tl.own) { // no plan on screen: show the journey's route too
      L.polyline(line.pts, { color: "#ffffff", weight: 10, opacity: .95, interactive: false }).addTo(travelLayer);
      L.polyline(line.pts, { color: ROUTE_GREEN, weight: 6, opacity: 1, interactive: false }).addTo(travelLayer);
    }
    if (travel.done > 0) {   // where you've driven: light green
      let i = line.cum.findIndex((c) => c >= travel.done); if (i < 0) i = line.pts.length - 1;
      const driven = line.pts.slice(0, i + 1);
      if (driven.length > 1) {
        L.polyline(driven, { color: "#ffffff", weight: 10, opacity: .95, interactive: false }).addTo(travelLayer);
        L.polyline(driven, { color: DRIVEN_GREEN, weight: 6, opacity: 1, interactive: false }).addTo(travelLayer);
      }
    }
  }
  const travelPct = () => (travel && travel.line.total ? Math.min(100, Math.round((travel.done / travel.line.total) * 100)) : 0);
  let travelLiveT = 0;
  window.__cfTravelAt = (m) => { const t = travelLine(); if (!t) return -1; travelLiveT = 0; travelOnPos(pointAt(t.line, m)); return travelPct(); };
  function travelOnPos(pos) { if (journey && Date.now() - travelLiveT > 5000) { travelLiveT = Date.now(); drawTravelled(pos); updateJourneyStats(); } }

  function updateJourneyBar() {
    if (!journey) { drawTravelled(); return; }
    drawTravelled();
    updateJourneyStats();
  }
  function updateJourneyStats() {
    if (!journey) return;
    const day = Math.floor((Date.now() - Date.parse(journey.started)) / 864e5) + 1;
    const pct = travelPct();
    $("#jbTitle").textContent = journey.name;
    $("#jbStats").textContent = `Day ${day} · ${km(trackKm(journey.points))} driven${pct ? ` · ${pct}% of the way` : ""}${journey.share ? " · sharing live" : ""}${drive.on ? " · Drive mode on" : ""}`;
    $("#startJourney").textContent = "Journey in progress";
    $("#startJourney").disabled = true;
  }
  async function endJourney(e) {
    const b = e?.currentTarget?.id === "dvEnd" ? $("#dvEnd") : $("#jbEnd");
    if (b.dataset.sure !== "1") { b.dataset.sure = "1"; b.textContent = "Tap to end"; setTimeout(() => { b.dataset.sure = ""; b.textContent = "End"; }, 3000); return; }
    return finishJourney();
  }
  let finishing = false;   // a quick third tap on "Tap to end" mustn't end the same journey twice
  async function finishJourney() {
    if (!journey || finishing) return;
    finishing = true;
    try { await finishJourneyNow(); } finally { finishing = false; }
  }
  async function finishJourneyNow() {
    await syncJourney();
    if (!journey) return;
    await jcall("stop");
    if (drive.on) await stopDrive();
    if (journey.share && window.CFCloud?.updateShare) window.CFCloud.updateShare(journey.share, me, null, true).catch(() => {});
    journey.ended = new Date().toISOString();
    clearTimeout(jsaveT); await jkv.put({ ...journey }).catch(() => {});
    const done = journey; journey = null; store.set("cf-journey", null); doneJourneys = null; nav = null; drivingView = true;
    showJourneyBar();
    $("#startJourney").disabled = false; $("#startJourney").innerHTML = `${icon("nav")}Start journey`;
    updateBadges(true);
    if (famMe) famPushFull();
    toast(`Journey saved to your journal: ${km(trackKm(done.points))}`);
    setTimeout(() => openJournal(done, true), 600);
  }
  $("#startJourney").addEventListener("click", startJourney);
  $("#jbEnd").addEventListener("click", endJourney);
  $("#dvEnd").addEventListener("click", endJourney);
  $("#dvDone").addEventListener("click", () => finishJourney());

  // ---- A plain question in the middle of the screen. Resolves "yes", "no" or "dismiss" (Escape).
  // onYes runs inside the tap itself, for things iPhones only allow straight after a tap (like choosing a photo).
  function askPopup({ ic = "info", title, text = "", html = "", yes = "OK", no = "Cancel", cancel = "", onYes }) {
    return new Promise((resolve) => {
      const pop = $("#askPop"); if (!pop.hidden) return resolve("dismiss");
      $("#apIc").innerHTML = icon(ic, "ic e"); $("#apTitle").textContent = title;
      if (html) $("#apText").innerHTML = html; else $("#apText").textContent = text;
      $("#apYes").textContent = yes; $("#apNo").textContent = no;
      $("#apCancel").hidden = !cancel; $("#apCancel").textContent = cancel || "Cancel";
      const back = document.activeElement;
      const done = (v) => { pop.hidden = true; coverSync(); document.removeEventListener("keydown", key, true); pop.onclick = null; try { back?.focus?.({ preventScroll: true }); } catch { /* gone */ } resolve(v); };
      const key = (e) => {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); done("dismiss"); return; }
        if (e.key !== "Tab") return;
        const f = [...pop.querySelectorAll("a[href], button")].filter((x) => x.offsetParent);
        const i = f.indexOf(document.activeElement);
        if (e.shiftKey && i <= 0) { e.preventDefault(); f.at(-1).focus(); } else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
      };
      $("#apYes").onclick = () => { try { onYes?.(); } finally { done("yes"); } };
      $("#apNo").onclick = () => done("no");
      $("#apCancel").onclick = () => done("dismiss");
      pop.onclick = (e) => { if (e.target.closest("[data-legal]")) done("dismiss"); };
      document.addEventListener("keydown", key, true);
      pop.hidden = false; setTimeout(() => { try { $("#apYes").focus({ preventScroll: true }); } catch { /* fine */ } }, 30);
    });
  }

  // ---- Coming back to the app with a journey still on: keep going, or end it (it says so if you've arrived)
  async function askJourney() {
    if (!journey || !$("#askPop").hidden) return;
    const list = navTargets(), end = list.at(-1) || { name: short(journey.to?.name || "your destination"), lat: journey.to?.lat, lon: journey.to?.lon };
    // near the end counts once you're on the last leg (a return trip ends where it started)
    const lastLeg = (journey.reached || 0) >= list.length - 1;
    const there = !!journey.arrivedAt || (lastLeg && me && end.lat != null && hav([me.lat, me.lon], [end.lat, end.lon]) < 400);
    const r = await askPopup({
      ic: there ? "check" : "caravan",
      title: there ? `You made it to ${end.name}` : `Still on your way to ${end.name}?`,
      text: there ? "End this journey and keep it in your journal?" : "Keep going with this journey, or end it if you're done.",
      yes: there ? "End journey" : "Keep going", no: there ? "Keep going" : "End journey",
    });
    if (!journey) return;
    if ((there && r === "yes") || (!there && r === "no")) finishJourney();
    else { drivingView = true; showJourneyBar(); }   // keep going (also when the question is just closed)
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) syncJourney(); });
  setInterval(() => { if (journey && !document.hidden) syncJourney(); }, 60000);
  if (journey) { showJourneyBar(); startTracking(); jcall("status").then((s) => { if (s && !s.active) jcall("start", { id: journey.id, notify: !!settings.campAlerts, camps: [] }); }); syncJourney(); }

  // ================================================================ Drive mode (iPhone app): what's coming up on the Lock Screen and CarPlay
  // A Live Activity shows the next camp, servo and must-see ahead (on the Lock Screen, in the Dynamic Island and on the
  // CarPlay Dashboard), with a "Check out ..." heads-up as you get close. Works out ahead along the planned route,
  // or in the direction you're driving without one. The phone does the work (DriveMode.swift), so it keeps going locked.
  const nativeDrive = nativeCall("drive", "__cfDriveDone");
  const dcall = (cmd, extra = {}) => nativeDrive ? nativeDrive({ cmd, ...extra }, 10000).catch((e) => ({ error: String(e.message || e) })) : Promise.resolve(null);
  const thinLine = (coords, max) => { const step = Math.max(1, Math.ceil(coords.length / max)); const out = coords.filter((_, k) => k % step === 0); if (coords.length && out.at(-1) !== coords.at(-1)) out.push(coords.at(-1)); return out.map(([lo, la]) => [+lo.toFixed(5), +la.toFixed(5)]); };
  function driveOptions() {
    const o = { title: "Drive mode", freeFirst: settings.driveFree !== false,
      alerts: { sights: settings.driveSights !== false, camps: settings.driveCamps !== false, fuel: settings.driveFuel !== false } };
    const planName = plan ? `${short(plan.from.name)} to ${short(plan.to.name)}` : "";
    if (journey) {
      o.title = journey.name;
      o.route = plan && journey.name === planName ? thinLine(plan.route.geometry.coordinates, 1500) : thinLine(journey.route || [], 1500);
      o.nights = (journey.nightSpots || []).map(({ name, lat, lon }) => ({ name, lat, lon }));
      o.lastFuel = journey.fuelAlerts || [];
    } else if (plan) {
      o.title = planName;
      o.route = thinLine(plan.route.geometry.coordinates, 1500);
      o.nights = plan.picks.map((pk) => pk.camp && { name: pk.camp.name, lat: pk.camp.lat, lon: pk.camp.lon }).filter(Boolean);
      o.lastFuel = lastFuelList(plan);
    }
    return o;
  }
  function paintDrive() {
    const b = $("#driveBtn"), card = $("#stDrive");
    if (b) { b.hidden = !drive.supported; b.classList.toggle("is-drive", !!drive.on); b.setAttribute("aria-pressed", !!drive.on); }
    if (card) { card.hidden = !drive.supported; const sm = card.querySelector("small"); if (sm) sm.textContent = drive.on ? "On" : ""; }
    if (journey) updateJourneyStats();
  }
  async function startDrive(quiet = false) {
    if (!nativeDrive) return false;
    const r = await dcall("start", driveOptions());
    if (!r || r.error) { if (!quiet) showDrivePanel(r?.error || "Drive mode couldn't start. Try again."); return false; }
    drive = { ...drive, ...r }; paintDrive();
    if (!quiet) { closeDetail(); toast("Drive mode on. Lock your phone or connect CarPlay to see what's coming up.", 4500); }
    return true;
  }
  async function stopDrive() { const r = await dcall("stop"); drive = { ...drive, ...(r || {}), on: false }; paintDrive(); }
  function showDrivePanel(err) {
    const sw = (id, key, title, sub) => `<label class="switch"><span><b>${title}</b><small>${sub}</small></span><input type="checkbox" id="${id}" data-dkey="${key}"${settings[key] !== false ? " checked" : ""}><i></i></label>`;
    showDetail(`<div class="d-pad dm">
      <div class="dm-hero"><span class="dm-logo" aria-hidden="true">${icon("car")}</span><h2 class="d-title">Drive mode</h2>
        <p class="d-kind">The next free camp, servo and must-see ahead, on your Lock Screen and CarPlay. No need to touch your phone.</p></div>
      <div class="dm-card" aria-hidden="true">
        <div class="dm-top"><span>🚙 COMING UP</span><span class="dm-tonight">🌙 Tonight Lake Wuruma Campground · 142 km</span></div>
        <div class="dm-row"><i>⛺</i><div><b>Gin Gin Rest Area</b><small>Rest area</small></div><em>12 km</em></div>
        <div class="dm-row"><i>⛽</i><div><b>Puma Gin Gin</b><small>Fuel</small></div><em>4.2 km</em></div>
        <div class="dm-row"><i>🐢</i><div><b>Mon Repos Turtles</b><small class="gold">Must-see</small></div><em>28 km</em></div>
      </div>
      <div class="dm-ping" aria-hidden="true"><span>🔔</span><div><b>Check out Mon Repos Turtles</b><small>3.0 km ahead · Loggerhead turtles nest Nov–Jan and hatch Jan–Mar.</small></div></div>
      ${err ? `<p class="msg dm-err">${esc(err)}</p>` : ""}
      <button class="cta dm-go${drive.on ? " is-on" : ""}" type="button" id="dmGo">${drive.on ? "Stop Drive mode" : "Start Drive mode"}</button>
      <p class="dm-sub">${drive.on ? "On now. It switches itself off after 45 minutes parked." : journey ? `Follows your journey, ${esc(journey.name)}.` : plan ? `Follows your trip, ${esc(short(plan.from.name))} to ${esc(short(plan.to.name))}.` : "No trip planned, so it looks ahead in the direction you're driving."}</p>
      <h3 class="h2">Heads-ups</h3>
      ${sw("dmSights", "driveSights", "Must-sees", "“Check out …” as you get close")}
      ${sw("dmCamps", "driveCamps", "Camps", "Tonight's camp coming up, and a good free camp in the afternoon")}
      ${sw("dmFuel", "driveFuel", "Last fuel", "Before a long stretch with no servo")}
      ${sw("dmFree", "driveFree", "Free camps first", "Show the next free camp or rest area before caravan parks")}
      ${sw("dmAuto", "driveAuto", "Start with every journey", "Turns on by itself when you tap Start journey")}
      <h3 class="h2">On CarPlay</h3>
      <ol class="dm-steps">
        <li><b>Start Drive mode</b>, then connect CarPlay. The card sits on the CarPlay Dashboard and heads-ups pop up at the bottom of the screen.</li>
        <li><b>Add the Near me widget:</b> on your iPhone go to Settings → General → CarPlay, pick your car, and add Camp Finder to its widgets.</li>
        <li><b>Tap ⛺ ⛽ ⭐ on the widget</b> to switch between the closest camps, fuel and must-sees.</li>
      </ol>
      <p class="caveat">CarPlay widgets and cards need iOS 26 or later. The Lock Screen and Dynamic Island work from iOS 18. Drive mode uses GPS while it's on, like a navigation app, so keep your phone on the charger for long drives.</p>
    </div>`);
    $("#dmGo").addEventListener("click", async (e) => {
      const b = e.currentTarget; b.disabled = true;
      if (drive.on) { await stopDrive(); closeDetail(); toast("Drive mode off"); }
      else { b.textContent = "Starting…"; if (!(await startDrive())) { b.disabled = false; } }
    });
    $$("#detailBody [data-dkey]").forEach((el) => el.addEventListener("change", () => {
      settings[el.dataset.dkey] = el.checked; saveSettings();
      if (drive.on) dcall("update", driveOptions());
    }));
  }
  function driveOpened(e) {
    if (e?.what === "nearby" && e.kind === "fuel") return showNeeds("fuel");
    if (e?.what === "nearby" && e.kind === "camps") return campTonight();
    showDrivePanel();
  }
  window.__cfDriveEvent = (e) => {
    if (e?.type === "state") {
      drive.on = !!e.on; paintDrive();
      if (!e.on && e.reason && e.reason !== "Drive mode off") toast(e.reason, 4000);
    }
    if (e?.type === "open") setTimeout(() => driveOpened(e), 300);
  };
  if (nativeDrive) dcall("status").then((s) => { if (!s || s.error) return; drive = { ...drive, ...s }; paintDrive(); if (s.open) setTimeout(() => driveOpened(s.open), 900); });
  $("#driveBtn")?.addEventListener("click", () => showDrivePanel());
  $("#stDrive")?.addEventListener("click", () => showDrivePanel());

  // Live sharing with family
  const SHARE_PAGE = "https://gonelappin.au/share.html";
  async function shareJourney() {
    if (!journey) return;
    const C = window.CFCloud;
    if (!C?.enabled) return toast("Sharing isn't switched on in this version yet");
    if (!C.signedIn()) { toast("Sign in (free) to share your trip"); return goSignIn(); }
    if (!journey.share) {
      const r = await askPopup({ ic: "pin", title: "Share your trip live?", yes: "Share my trip", no: "Not now",
        html: `Anyone you send the link to can see where you are, how fast you're going and tonight's camp, until you end this journey. <a href="https://gonelappin.au/privacy.html" data-legal="privacy">Privacy policy</a>` });
      if (r !== "yes" || !journey) return;
    }
    try {
      if (!journey.share) {
        const tonight = journey.nights.find((n) => n.name)?.name || short(journey.to.name);
        const route = journey.route.map(([lo, la]) => [+la.toFixed(4), +lo.toFixed(4)]);
        journey.share = await C.createShare(journey.name, { route, to: journey.to.name, nights: journey.nights.map((n) => n.name) }, tonight);
        saveJourney();
        await jcall("share", { share: { url: C.url, key: C.anonKey, id: journey.share.id, secret: journey.share.secret } });
        if (me) C.updateShare(journey.share, me, tonight).catch(() => {});
      }
      const link = `${SHARE_PAGE}#${journey.share.id}`;
      const text = `Follow my trip ${journey.name} live on Camp Finder: ${link}`;
      if (navigator.share) await navigator.share({ title: "My trip", text, url: link }).catch(() => {});
      else { await navigator.clipboard?.writeText(link).catch(() => {}); toast("Link copied. Paste it in a text to family."); }
      updateJourneyBar();
    } catch (e) { toast("Couldn't create the share link right now"); }
  }
  $("#jbShare").addEventListener("click", shareJourney);
  setInterval(() => { if (journey?.share && me && !nativeJourney && window.CFCloud?.updateShare) window.CFCloud.updateShare(journey.share, me, null).catch(() => {}); }, 300000);

  // ================================================================ Family sharing (like Life360, for road trips)
  // You turn it on and get an invite code. Family type the code into their Camp Finder and can watch
  // you live on the map: speed, how far away you are, the trip you're on, where you've camped,
  // kilometres, states and badges. Pause or turn it off any time; a new code locks out old ones.
  const FAM_ME = "cf-family-me", FAM_FOLLOW = "cf-family-follow";
  let famMe = store.get(FAM_ME, null);          // { id, secret, code, name, paused }
  let famFollow = store.get(FAM_FOLLOW, []);    // [{ code, name }]
  const famData = new Map();                    // code -> what they last shared
  const famMarkers = new Map();
  const famLayer = L.layerGroup().addTo(map);
  const famTripLayer = L.layerGroup().addTo(map);
  let famWatch = null, famLastPos = 0, famLastPosAt = null, famLastFull = 0;
  const fmtCode = (c) => (c ? `${c.slice(0, 4)}-${c.slice(4)}` : "");
  const cleanCode = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const r4 = (n) => +(+n).toFixed(4);
  const famCloud = () => window.CFCloud?.enabled && window.CFCloud.getFamily ? window.CFCloud : null;
  const agoText = (iso) => { if (!iso) return "never"; const m = Math.round((Date.now() - Date.parse(iso)) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
  const whereText = (lat, lon) => { const t = campDB.townNear?.(lat, lon); if (t) return t.d < 3000 ? `in ${t.name}` : `near ${t.name}`; return window.CFGeo ? `in ${CFGeo.STATE_NAME[CFGeo.stateAt(lat, lon)] || "Australia"}` : ""; };

  // ---- what you share
  function spotName(j, lat, lon) {
    const ns = (j.nightSpots || []).find((c) => c && hav([c.lat, c.lon], [lat, lon]) < 1500); if (ns) return ns.name;
    if (campDB.has()) {
      const near = campDB.inArea([lat - 0.015, lon - 0.015, lat + 0.015, lon + 0.015], 0).camps.map((c) => ({ c, d: hav([c.lat, c.lon], [lat, lon]) })).sort((a, b) => a.d - b.d)[0];
      if (near && near.d < 1200) return near.c.name;
    }
    const t = campDB.townNear?.(lat, lon);
    return t ? (t.d < 3000 ? t.name : `Near ${t.name}`) : "Overnight stop";
  }
  // Where you stopped overnight: a gap of 5+ hours between points means you slept there
  function campedList(js) {
    const out = [];
    for (const j of js) {
      const pts = (j.points || []).filter((p) => p && p.length >= 3);
      for (let k = 1; k < pts.length; k++) {
        if (pts[k][0] - pts[k - 1][0] < 5 * 3600) continue;
        const [t, lat, lon] = pts[k - 1], prev = out.at(-1);
        if (prev && hav([prev.lat, prev.lon], [lat, lon]) < 1500 && t - prev.t < 40 * 3600) { prev.nights++; prev.t = t; continue; }
        out.push({ name: spotName(j, lat, lon), lat: r4(lat), lon: r4(lon), t, nights: 1 });
      }
    }
    return out;
  }
  async function famStats() {
    const js = await allJourneys();
    const res = window.CFBadges ? CFBadges.compute(js) : { stats: {}, list: [] };
    const got = store.get("cf-badges", {});
    const badges = res.list.filter((b) => b.earned).map((b) => ({ name: b.name, icon: b.icon, short: b.short || "", tier: b.tier, at: got[b.id] || "" }));
    const s = res.stats || {};
    return { km: Math.round(s.km || 0), hours: Math.round(s.hours || 0), nights: s.nights || 0, journeys: s.journeys || 0, states: s.states || [], badges: badges.slice(-80), camped: campedList(js).slice(-40) };
  }
  function famTrip() {
    if (!journey) return null;
    const pts = journey.points || [];
    const visited = (c) => pts.some((p) => Math.abs(p[1] - c.lat) < 0.02 && Math.abs(p[2] - c.lon) < 0.02 && hav([p[1], p[2]], [c.lat, c.lon]) < 1500);
    const nights = (journey.nights || []).filter((n) => n && n.lat != null).map((n) => ({ name: n.name || "Camp", lat: r4(n.lat), lon: r4(n.lon), done: visited(n) }));
    const step = Math.max(1, Math.ceil(pts.length / 400)), track = [];
    for (let i = 0; i < pts.length; i += step) track.push([r4(pts[i][1]), r4(pts[i][2])]);
    if (pts.length) track.push([r4(pts.at(-1)[1]), r4(pts.at(-1)[2])]);
    const pt = (x) => ({ name: short(x.name || ""), lat: r4(x.lat), lon: r4(x.lon) });
    return { name: journey.name, from: pt(journey.from), to: pt(journey.to), started: journey.started, route: (journey.route || []).map(([lo, la]) => [r4(la), r4(lo)]), nights, track, tonight: nights.find((n) => !n.done)?.name || short(journey.to.name) };
  }
  const famNative = () => jcall("family", { family: famMe && !famMe.paused && famCloud() ? { url: CFCloud.url, key: CFCloud.anonKey, id: famMe.id, secret: famMe.secret } : null });
  async function famPushFull() {
    const C = famCloud(); if (!famMe || famMe.paused || !C) return;
    famLastFull = Date.now();
    const trip = famTrip();
    await C.updateFamily(famMe, { name: famMe.name, car: myCar(), stats: await famStats(), trip: trip || undefined, clear_trip: !trip }).catch(() => {});
  }
  // while the app is open (the phone does it in the background on a journey)
  function famOnPos(c) {
    const C = famCloud(); if (!famMe || famMe.paused || !C || isOffline()) return;
    const moving = (c.speed || 0) > 2, since = Date.now() - famLastPos;
    const moved = famLastPosAt ? hav(famLastPosAt, [c.latitude, c.longitude]) : Infinity;
    if (since < (moving ? 20000 : 300000) && !(moved > 400 && since > 10000)) return;
    famLastPos = Date.now(); famLastPosAt = [c.latitude, c.longitude];
    C.updateFamily(famMe, { lat: c.latitude, lon: c.longitude, speed: c.speed != null && c.speed >= 0 ? c.speed : 0, heading: c.heading != null && c.heading >= 0 ? c.heading : (typeof heading === "number" ? heading : null), accuracy: c.accuracy || null }).catch(() => {});
    if (Date.now() - famLastFull > 5 * 60000) famPushFull();
  }
  async function famTurnOn(name) {
    const C = famCloud(); if (!C) return toast("Family sharing isn't switched on in this version yet");
    if (!C.signedIn()) { toast("Sign in (free) to share with family"); return goSignIn(); }
    const r = await C.createFamily(name, myCar());
    famMe = { ...r, name, paused: false }; store.set(FAM_ME, famMe);
    settings.famName = name; saveSettings();
    await famNative();
    if (!me) locate(() => {}); else famOnPos({ latitude: me.lat, longitude: me.lon, speed: 0 });
    famPushFull();
  }
  function famInvite() {
    if (!famMe) return;
    const text = `Follow my trips live. Watch here: https://gonelappin.au/family.html#${famMe.code}\nOr in the Camp Finder app, open Family sharing and type my code ${fmtCode(famMe.code)}`;
    if (navigator.share) navigator.share({ title: "Follow my trip", text }).catch(() => {});
    else { navigator.clipboard?.writeText(text).catch(() => {}); toast("Invite copied. Paste it in a text."); }
  }

  // ---- watching family
  async function famRefresh(codes = famFollow.map((f) => f.code)) {
    const C = famCloud(); if (!C || isOffline() || document.hidden) return;
    await Promise.all(codes.map(async (code) => {
      try {
        const d = famClean(await C.getFamily(code));
        if (!d) { famData.set(code, { gone: true }); return; }
        const old = famData.get(code);
        if (old?.trip && d.trip && JSON.stringify(old.trip.route?.[0]) === JSON.stringify(d.trip.route?.[0])) d._line = old._line;
        d.fetched = Date.now(); famData.set(code, d);
        const f = famFollow.find((x) => x.code === code); if (f && d.name && f.name !== d.name) { f.name = d.name; store.set(FAM_FOLLOW, famFollow); }
      } catch { /* keep what we had */ }
    }));
    famDraw();
    if (view === "saved" && store.get("cf-seg") === "family") renderFamily(true);
  }
  // Between updates the car keeps moving: along their planned route if they're on it, otherwise straight ahead
  function famPredict(d) {
    if (d.lat == null) return null;
    let at = { lat: d.lat, lon: d.lon }, hd = d.heading;
    const age = Math.min(90, Math.max(0, (Date.now() - Date.parse(d.pos_at || d.updated_at)) / 1000));
    if ((d.speed || 0) > 2 && age > 0 && Date.now() - Date.parse(d.pos_at || 0) < 180000) {
      const dist = d.speed * age;
      if (d.trip?.route?.length > 1) {
        d._line ||= buildLine({ geometry: { coordinates: d.trip.route.map(([la, lo]) => [lo, la]) } });
        const pr = project(d._line, at);
        if (pr.off < 400) { const nxt = pointAt(d._line, Math.min(d._line.total, pr.along + dist)); if (hav([at.lat, at.lon], [nxt.lat, nxt.lon]) > 5) hd = bearing(at, nxt); at = nxt; return { ...at, hd }; }
      }
      if (hd != null) { const R = 6371000, b = toRad(hd), la = toRad(at.lat), lo = toRad(at.lon), dr = dist / R;
        const la2 = Math.asin(Math.sin(la) * Math.cos(dr) + Math.cos(la) * Math.sin(dr) * Math.cos(b));
        const lo2 = lo + Math.atan2(Math.sin(b) * Math.sin(dr) * Math.cos(la), Math.cos(dr) - Math.sin(la) * Math.sin(la2));
        at = { lat: la2 * 180 / Math.PI, lon: lo2 * 180 / Math.PI }; }
    }
    return { ...at, hd };
  }
  // Family data is written by whoever shares it, so only trust plain numbers and lists from it
  const famNum = (v) => (typeof v === "number" && isFinite(v) ? v : null);
  function famClean(d) {
    if (!d || typeof d !== "object") return d;
    const s = d.stats && typeof d.stats === "object" ? d.stats : {};
    d.stats = { ...s, km: famNum(s.km) || 0, nights: famNum(s.nights) || 0,
      states: Array.isArray(s.states) ? s.states : [], badges: Array.isArray(s.badges) ? s.badges.filter((b) => b && typeof b === "object") : [],
      camped: (Array.isArray(s.camped) ? s.camped : []).filter((c) => c && famNum(c.lat) != null && famNum(c.lon) != null) };
    for (const k of ["lat", "lon", "speed", "heading", "accuracy"]) if (k in d) d[k] = famNum(d[k]);
    if (d.car && typeof d.car === "object") d.car = { ...d.car, make: String(d.car.make || ""), model: String(d.car.model || ""), color: String(d.car.color || ""), rig: String(d.car.rig || "") };
    else if ("car" in d) d.car = null;
    if (d.trip && typeof d.trip === "object") d.trip.nights = (Array.isArray(d.trip.nights) ? d.trip.nights : []).filter((n) => n && famNum(n.lat) != null && famNum(n.lon) != null);
    return d;
  }
  function famStatus(d) {
    if (!d || d.gone) return { ic: "alert", text: "This code doesn't work any more" };
    if (d.paused) return { ic: "pause", text: "Sharing is paused" };
    if (d.lat == null) return { ic: "info", text: "Waiting for their first location" };
    const stale = Date.now() - Date.parse(d.pos_at || d.updated_at) > 3 * 3600000;
    const kmh = Math.round((d.speed || 0) * 3.6);
    const atCamp = (d.trip?.nights || []).find((n) => hav([n.lat, n.lon], [d.lat, d.lon]) < 600);
    if (!stale && kmh >= 8) return { ic: "car", text: `Driving ${kmh} km/h ${whereText(d.lat, d.lon)}`, moving: true, kmh };
    if (atCamp) return { ic: "tent", text: `At camp: ${atCamp.name}` };
    return { ic: stale ? "offline" : "pin", text: `${stale ? "Last seen" : "Stopped"} ${whereText(d.lat, d.lon)}${stale ? ". Probably out of signal" : ""}` };
  }
  function famIcon(d, name, sub) {
    const car = window.CFCar ? CFCar.top({ ...(d.car || {}), withTrailer: true }).svg : CAR_SVG;
    return `<div class="fam-mk"><div class="fam-car" style="--rot:${Math.round(d._hd ?? d.heading ?? 0)}deg">${car}</div><span class="fam-tag"><b>${esc(name)}</b>${sub ? ` · ${esc(sub)}` : ""}</span></div>`;
  }
  function famDraw() {
    const seen = new Set();
    for (const f of famFollow) {
      const d = famData.get(f.code); if (!d || d.gone || d.paused || d.lat == null) continue;
      seen.add(f.code);
      const p = famPredict(d) || d; d._hd = p.hd ?? d.heading;
      const st = famStatus(d), sub = st.moving ? `${st.kmh} km/h` : "";
      let m = famMarkers.get(f.code);
      const html = famIcon(d, (d.name || f.name || "Family").split(" ")[0], sub);
      if (!m) {
        m = L.marker([p.lat, p.lon], { icon: L.divIcon({ className: "fam-icon", html, iconSize: [46, 46], iconAnchor: [23, 23] }), zIndexOffset: 1800, title: d.name });
        m.on("click", () => famOpen(f.code)); m.addTo(famLayer); famMarkers.set(f.code, m); m._html = html;
      } else {
        m.setLatLng([p.lat, p.lon]);
        if (m._html !== html) { m.setIcon?.(L.divIcon({ className: "fam-icon", html, iconSize: [46, 46], iconAnchor: [23, 23] })); m._html = html; }
      }
      if (famWatch === f.code && !map._cfDragging) map.panTo([p.lat, p.lon], { animate: true, duration: 0.9 });
    }
    for (const [code, m] of famMarkers) if (!seen.has(code)) { famLayer.removeLayer(m); famMarkers.delete(code); }
  }
  map.on("dragstart", () => { if (famWatch) { famWatch = null; renderFamily(); } });
  function famDrawTrip(d) {
    famTripLayer.clearLayers();
    if (!d || !d.trip) return;
    if (d.trip.route?.length > 1) L.polyline(d.trip.route, { color: "#0E5A3E", weight: 4, opacity: .55, dashArray: "6 8" }).addTo(famTripLayer);
    if (d.trip.track?.length > 1) L.polyline(d.trip.track, { color: "#E07A1F", weight: 5, opacity: .9 }).addTo(famTripLayer);
    (d.trip.nights || []).forEach((n, i) => L.marker([n.lat, n.lon], { icon: divIcon(`<div class="fam-night${n.done ? " done" : ""}">${i + 1}</div>`, [24, 24]), title: n.name, interactive: false, keyboard: false }).addTo(famTripLayer));
  }
  function famOpen(code) {
    famWatch = code;
    const d = famData.get(code);
    famDrawTrip(d);
    if (d?.lat != null) map.setView([d.lat, d.lon], Math.max(map.getZoom(), 11));
    setView("saved"); setSeg("family"); setSheet("half");
    setTimeout(() => $(".fam-card.is-watch")?.scrollIntoView({ block: "start", behavior: animOn() ? "smooth" : "auto" }), 80);
    famRefresh([code]);
  }

  // ---- the Family page
  function medalMini(b) { return `<span class="fam-medal" title="${esc(b.name)}">${b.tier === "state" ? `<b>${esc(b.short)}</b>` : esc(b.icon)}</span>`; }
  function famCard(f) {
    const d = famData.get(f.code), st = famStatus(d), name = d?.name || f.name || "Family";
    const dist = me && d?.lat != null ? `${km(hav([me.lat, me.lon], [d.lat, d.lon]))} from you` : "";
    const watching = famWatch === f.code;
    const s = d?.stats || {}, t = d?.trip;
    const car = window.CFCar && d?.car ? CFCar.side(d.car).svg : "";
    let more = "";
    if (watching && d && !d.gone && !d.paused) {
      const done = (t?.nights || []).filter((n) => n.done).length;
      more = `<div class="fam-more">
        ${st.moving ? `<div class="fam-speed"><b>${st.kmh}</b><span>km/h</span></div>` : ""}
        ${t ? `<div class="fam-trip"><span class="fam-k">On a trip</span><b>${esc(t.from.name)} → ${esc(t.to.name)}</b><small>Night ${Math.min(done + 1, t.nights.length || 1)} of ${t.nights.length || 1} · Tonight: ${esc(t.tonight || "")}</small>
          <div class="fam-prog"><i style="width:${Math.round((done / Math.max(1, t.nights.length)) * 100)}%"></i></div></div>` : ""}
        <div class="fam-stats"><div><b>${(Number(s.km) || 0).toLocaleString("en-AU")}</b><span>km driven</span></div><div><b>${Number(s.nights) || 0}</b><span>nights away</span></div><div><b>${Array.isArray(s.states) ? s.states.length : 0}</b><span>states</span></div><div><b>${Array.isArray(s.badges) ? s.badges.length : 0}</b><span>badges</span></div></div>
        ${(s.badges || []).length ? `<h4 class="fam-h">Badges</h4><div class="fam-medals">${s.badges.slice(-24).reverse().map(medalMini).join("")}</div>` : ""}
        ${(s.camped || []).length ? `<h4 class="fam-h">Where they've camped</h4><ul class="fam-camps">${s.camped.slice(-12).reverse().map((c) => `<li data-fam-go="${Number(c.lat)},${Number(c.lon)}"><span>${icon("tent", "ic e")}</span><b>${esc(c.name)}</b><small>${new Date(Number(c.t) * 1000).toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" })}${Number(c.nights) > 1 ? ` · ${Number(c.nights)} nights` : ""}</small></li>`).join("")}</ul>` : ""}
      </div>`;
    }
    return `<li class="fam-card${watching ? " is-watch" : ""}" data-fam="${esc(f.code)}">
      <div class="fam-top">${car ? `<span class="fam-pic">${car}</span>` : ""}<div class="fam-who"><b>${esc(name)}</b><span>${icon(st.ic, "ic e")} ${esc(st.text)}</span><small>${[dist, d && !d.gone ? `updated ${agoText(d.pos_at || d.updated_at)}` : ""].filter(Boolean).join(" · ")}</small></div></div>
      ${more}
      <div class="fam-btns">${d && !d.gone && !d.paused && d.lat != null ? `<button class="btn${watching ? " line" : " gold"}" type="button" data-fam-watch="${esc(f.code)}">${watching ? "Stop watching" : "Watch live"}</button>` : ""}<button class="btn line" type="button" data-fam-del="${esc(f.code)}">Remove</button></div>
    </li>`;
  }
  function renderFamily(quiet = false) {
    const box = $("#famBox"); if (!box) return;
    if (quiet && box.contains(document.activeElement) && document.activeElement.tagName === "INPUT") return; // don't wipe what they're typing
    const C = famCloud(), moreOpen = !!box.querySelector(".fs-more[open]");
    const mine = famMe ? `<div class="fam-share on${famMe.paused ? " paused" : ""}">
        <div class="fs-head"><span class="fs-dot"></span><b>${famMe.paused ? "Sharing paused" : "Family can see you"}</b></div>
        <p class="help">Your invite code. Family type this into Camp Finder to follow you.</p>
        <div class="fs-code" aria-label="Invite code">${fmtCode(famMe.code)}</div>
        <div class="fs-btns"><button class="cta" type="button" id="famInvite">Send invite</button><button class="btn line" type="button" id="famPause">${famMe.paused ? "Resume" : "Pause"}</button></div>
        <details class="fs-more"><summary>Settings and privacy</summary>
          <p class="help">They see your live location and speed, the trip you're on, where you've camped, your kilometres, states and badges. Not your notes or photos.</p>
          <p class="help">On a journey your phone updates every 20 seconds while driving. Otherwise it updates when you move a few hundred metres, if you've allowed location "Always" in iPhone Settings.</p>
          <div class="fs-btns"><button class="btn line" type="button" id="famNewCode">New code</button><button class="btn line danger" type="button" id="famOff">Turn off sharing</button></div>
          <small class="help">A new code stops old codes working, so anyone you gave it to can't see you any more.</small>
        </details></div>`
      : `<div class="fam-share">
        <div class="fs-head"><span class="fs-ic">${icon("pin", "ic e")}</span><b>Share your trips with family</b></div>
        <p class="help">Let family watch you travel live: where you are, how fast you're going, tonight's camp, your kilometres and badges. You get a code to send them, and anyone with the code can see this until you pause or turn it off. <a href="https://gonelappin.au/privacy.html" data-legal="privacy">Privacy policy</a></p>
        <label class="field-lab" for="famName">Your name (what family see)</label>
        <input id="famName" type="text" maxlength="40" autocomplete="name" value="${esc(settings.famName || (C?.email?.() || "").split("@")[0] || "")}" placeholder="e.g. Mum and Dad">
        <button class="cta" type="button" id="famOn" style="width:100%;margin-top:10px">${C && !C.signedIn() ? "Sign in to turn on" : "Turn on family sharing"}</button>
      </div>`;
    const follow = `<h2 class="h2">Family you follow</h2>
      <ul class="list fam-list">${famFollow.map(famCard).join("") || `<li class="empty">No one yet. When family send you their code, add it here to watch their trip.</li>`}</ul>
      <form class="fam-add" id="famAdd"><label class="sr" for="famCode">Their invite code</label><input id="famCode" type="text" maxlength="9" autocapitalize="characters" autocomplete="off" spellcheck="false" placeholder="ABCD-EFGH"><button class="btn gold" type="submit">Follow</button></form>
      <p class="msg" id="famMsg" role="status"></p>`;
    // people you follow come first once you have some; your own sharing below
    box.innerHTML = famFollow.length ? `${follow}<h2 class="h2">Share your trips</h2>${mine}` : `${mine}${follow}`;
    if (moreOpen) box.querySelector(".fs-more")?.setAttribute("open", "");
  }
  $("#view-saved").addEventListener("click", async (e) => {
    const t = e.target;
    try {
      if (t.closest("#famOn") && !isPro()) { showPaywall("family", () => { setView("saved"); setSeg("family"); }); return; }
      if (t.closest("#famOn")) { const n = ($("#famName")?.value || "").trim(); if (!n) { $("#famName").focus(); return toast("Add your name so family know it's you"); } t.closest("#famOn").disabled = true; await famTurnOn(n); renderFamily(); if (famMe) toast("Family sharing is on. Send them your code!"); return; }
      if (t.closest("#famInvite")) return famInvite();
      if (t.closest("#famPause")) { famMe.paused = !famMe.paused; store.set(FAM_ME, famMe); await famCloud()?.updateFamily(famMe, { paused: famMe.paused }); await famNative(); if (!famMe.paused) { famLastPos = 0; famPushFull(); if (me) famOnPos({ latitude: me.lat, longitude: me.lon, speed: 0 }); } renderFamily(); toast(famMe.paused ? "Paused: family can't see where you are" : "Sharing again"); return; }
      if (t.closest("#famNewCode")) { const c = await famCloud().newFamilyCode(famMe); if (c) { famMe.code = c; store.set(FAM_ME, famMe); renderFamily(); toast(`New code ${fmtCode(c)}. Old codes no longer work.`); } return; }
      if (t.closest("#famOff")) { const b = t.closest("#famOff"); if (b.dataset.sure !== "1") { b.dataset.sure = "1"; b.textContent = "Tap again to turn off"; return; } await famCloud()?.stopFamily(famMe).catch(() => {}); famMe = null; store.set(FAM_ME, null); await famNative(); renderFamily(); toast("Family sharing is off and your location was deleted"); return; }
      const w = t.closest("[data-fam-watch]"); if (w) { if (famWatch === w.dataset.famWatch) { famWatch = null; famTripLayer.clearLayers(); renderFamily(); } else famOpen(w.dataset.famWatch); return; }
      const del = t.closest("[data-fam-del]"); if (del) { famFollow = famFollow.filter((f) => f.code !== del.dataset.famDel); store.set(FAM_FOLLOW, famFollow); famData.delete(del.dataset.famDel); if (famWatch === del.dataset.famDel) { famWatch = null; famTripLayer.clearLayers(); } famDraw(); renderFamily(); return; }
      const go = t.closest("[data-fam-go]"); if (go) { const [la, lo] = go.dataset.famGo.split(",").map(Number); famWatch = null; map.setView([la, lo], 13); return; }
    } catch (err) { toast(err?.message === "Sign in first." ? "Sign in (free) first" : "Couldn't do that right now. Check your signal."); renderFamily(); }
  });
  $("#view-saved").addEventListener("submit", async (e) => {
    if (e.target.id !== "famAdd") return;
    e.preventDefault();
    const code = cleanCode($("#famCode").value), msg = $("#famMsg");
    if (code.length !== 8) { msg.className = "msg is-error"; msg.textContent = "Codes are 8 letters and numbers, like ABCD-EFGH."; return; }
    if (famFollow.some((f) => f.code === code)) { msg.textContent = "You already follow them."; return; }
    if (famMe && code === famMe.code) { msg.textContent = "That's your own code. Send it to family instead."; return; }
    const C = famCloud(); if (!C) { msg.textContent = "Family sharing isn't switched on in this version yet."; return; }
    msg.className = "msg"; msg.innerHTML = `<span class="spinner"></span>Looking up the code`;
    try {
      const d = famClean(await C.getFamily(code));
      if (!d) { msg.className = "msg is-error"; msg.textContent = "No one is sharing with that code. Check it with them."; return; }
      famFollow.push({ code, name: d.name || "Family" }); store.set(FAM_FOLLOW, famFollow);
      d.fetched = Date.now(); famData.set(code, d);
      famDraw(); renderFamily(); toast(`Following ${d.name || "them"}`);
      if (d.lat != null) famOpen(code);
    } catch { msg.className = "msg is-error"; msg.textContent = "Couldn't check the code. You need signal."; }
  });
  // keep everything fresh: watching someone every 15 s, otherwise every minute; cars glide in between
  setInterval(() => { if (famWatch) famRefresh([famWatch]); }, 15000);
  setInterval(() => { if (famFollow.length) famRefresh(); }, 60000);
  setInterval(() => { if (famMarkers.size && !document.hidden) famDraw(); }, 1000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && famFollow.length) famRefresh(); });
  if (famFollow.length) setTimeout(() => famRefresh(), 2500);
  window.__cfFam = () => ({ markers: famMarkers.size, watching: famWatch });
  if (famMe) setTimeout(() => { famNative(); famPushFull(); if (store.get("cf-loc-ok", false)) startTracking(); }, 3000);

  // Travel journal
  function addJournalEntry(j) {
    showDetail(`<div class="d-pad" style="padding-top:22px"><h2 class="d-title">Add to journal</h2><p class="d-kind">${esc(j.name)}</p>
      <form id="jnForm" class="jn-form">
        <textarea id="jnText" rows="4" maxlength="2000" placeholder="What happened today? Best camp, a great view, the bloke at the servo…"></textarea>
        <div class="jn-photos" id="jnPhotos"></div>
        <div class="stop-actions"><button class="btn" type="button" id="jnPhoto">${icon("photo")}Add photos</button><button class="cta" type="submit">Save</button></div>
      </form></div>`);
    const photos = [];
    $("#jnPhoto").addEventListener("click", () => {
      const inp = document.createElement("input"); inp.type = "file"; inp.accept = "image/*"; inp.multiple = true;
      inp.addEventListener("change", async () => {
        for (const f of [...inp.files].slice(0, 6)) { const d = await shrinkImage(f, 1400); if (d) photos.push(d); }
        $("#jnPhotos").innerHTML = photos.map((d) => `<img src="${d}" alt="">`).join("");
      });
      inp.click();
    });
    $("#jnForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const text = $("#jnText").value.trim();
      if (!text && !photos.length) return toast("Write something or add a photo");
      j.notes.push({ at: new Date().toISOString(), text, photos, lat: me?.lat, lon: me?.lon });
      if (journey && journey.id === j.id) { journey.notes = j.notes; saveJourney(); }
      try { await jkv.put({ ...j }); } catch { return toast("Your phone's storage is full"); }
      toast("Saved to your journal"); closeDetail(); if (view === "saved") renderJournal();
    });
  }
  $("#jbJournal").addEventListener("click", () => journey && addJournalEntry(journey));
  async function renderJournal() {
    const box = $("#journalList"); if (!box) return;
    let all = [];
    try { all = (await jkv.all()).sort((a, b) => b.started.localeCompare(a.started)); } catch {}
    box.innerHTML = all.length ? all.map((j) => `<li class="trip-item">
        <b>${esc(j.name)}${j.ended ? "" : " (on now)"}</b>
        <span class="help">${new Date(j.started).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" })} · ${km(trackKm(j.points))} · ${j.notes.length} entr${j.notes.length === 1 ? "y" : "ies"}</span>
        <span class="row"><button class="btn" type="button" data-journal="${esc(j.id)}">Open</button></span>
      </li>`).join("") : `<li class="empty">Start a journey from a trip and it's recorded here automatically, with your notes and photos.</li>`;
  }
  $("#journalList").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-journal]"); if (!b) return;
    const j = await jkv.get(b.dataset.journal); if (!j) return;
    openJournal(j);
  });
  function openJournal(j, justEnded = false) {
    tripLayer.clearLayers(); legLayer.clearLayers();
    const pts = j.points.map((p) => [p[1], p[2]]);
    if (j.route?.length) L.polyline(j.route.map(([lo, la]) => [la, lo]), { color: "#0E5A3E", weight: 3, opacity: .35, dashArray: "4 6" }).addTo(legLayer);
    if (pts.length > 1) { const pl = L.polyline(pts, { color: "#D9A400", weight: 6 }).addTo(legLayer); map.fitBounds(pl.getBounds(), fitPad()); }
    const days = j.ended ? Math.max(1, Math.ceil((Date.parse(j.ended) - Date.parse(j.started)) / 864e5)) : Math.floor((Date.now() - Date.parse(j.started)) / 864e5) + 1;
    showDetail(`<div class="d-pad" style="padding-top:22px"><h2 class="d-title">${esc(j.name)}</h2>
      <p class="d-kind">${new Date(j.started).toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "long", year: "numeric" })}${j.ended ? "" : " · still on the road"}</p>
      <div class="dir-sum"><div><b>${km(trackKm(j.points))}</b><span>driven</span></div><div><b>${days}</b><span>day${days > 1 ? "s" : ""}</span></div><div><b>${j.notes.length}</b><span>entries</span></div></div>
      ${j.points.length > 1 || j.route?.length ? `<button class="cta recap-cta" type="button" id="jnRecap">${justEnded ? "Make your trip video" : "Trip video"}</button>` : ""}
      <div class="stop-actions"><button class="btn" type="button" id="jnAdd">${icon("plus")}Add a note or photos</button><button class="btn line" type="button" id="jnDel">Delete</button></div>
      <ol class="jn-entries">${[...j.notes].reverse().map((n) => `<li><small>${new Date(n.at).toLocaleString("en-AU", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}</small>${n.text ? `<p>${esc(n.text)}</p>` : ""}${n.photos?.length ? `<div class="jn-photos">${n.photos.map((d) => `<img src="${d}" alt="Journal photo">`).join("")}</div>` : ""}</li>`).join("") || `<li class="empty">No entries yet.</li>`}</ol>
    </div>`);
    $("#jnAdd").addEventListener("click", () => addJournalEntry(j));
    $("#jnRecap")?.addEventListener("click", () => makeRecap(j));
    $("#jnDel").addEventListener("click", async (e) => {
      if (e.currentTarget.dataset.sure !== "1") { e.currentTarget.dataset.sure = "1"; e.currentTarget.textContent = "Tap again to delete"; return; }
      if (journey?.id === j.id) return toast("End the journey first");
      await jkv.del(j.id).catch(() => {}); doneJourneys = null; closeDetail(); renderJournal(); toast("Journal deleted");
    });
  }

  // ---- Me pages: trips and camps, journal and badges, family sharing (one page at a time, each with its own title)
  const SEG_TITLE = { saved: "Trips and camps", journal: "Journal and badges", family: "Family sharing" };
  function setSeg(name) {
    const badges = name === "badges"; if (badges) name = "journal";   // badges sit under the journal
    if (!SEG_TITLE[name]) name = "saved";
    $$("#view-saved [data-pane]").forEach((p) => (p.hidden = p.dataset.pane !== name));
    $("#savedTitle").textContent = SEG_TITLE[name];
    if (name === "journal") { renderJournal(); renderBadges(); }
    if (name === "family") { renderFamily(); if (famFollow.length) famRefresh(); }
    $("#sheetScroll").scrollTop = 0;
    if (badges) setTimeout(() => $("#badgesH")?.scrollIntoView({ block: "start" }), 60);
  }
  setTimeout(() => setSeg("saved"), 0);

  // ================================================================ badges
  const STATE_COL = { QLD: "#7A1F3D", NSW: "#4FA3D9", VIC: "#1F3B7A", TAS: "#2E6B43", SA: "#C8372D", WA: "#E3A21A", NT: "#B5582C", ACT: "#2F6FD6" };
  const TIER_COL = { bronze: "#C98A4B", silver: "#A9B4BA", gold: "#E3B23C", platinum: "#7FD1CF", special: "#2FA36B" };
  let badgeState = { list: [], stats: null };
  const medalColor = (b) => (b.tier === "state" ? STATE_COL[b.short] : TIER_COL[b.tier]) || "#E3B23C";
  function medalHtml(b, big = false) {
    const isState = b.tier === "state";
    return `<span class="medal${big ? " big" : ""}${b.earned ? "" : " locked"}${isState ? " state" : ""}" style="--mc:${medalColor(b)};--p:${Math.round((b.progress || 0) * 100)}">
      <span class="m-ring"></span><span class="m-face">${isState ? `<b>${esc(b.short)}</b>` : esc(b.icon)}</span></span>`;
  }
  // finished journeys only change when one ends or is deleted, so keep just their points in memory
  let doneJourneys = null;
  async function allJourneys() {
    if (!doneJourneys) { try { doneJourneys = (await jkv.all()).filter((j) => j.ended && (!journey || j.id !== journey.id)).map((j) => ({ id: j.id, points: j.points, started: j.started, ended: j.ended, nightSpots: j.nightSpots || [] })); } catch { doneJourneys = []; } }
    return journey ? [...doneJourneys, journey] : [...doneJourneys];
  }
  async function updateBadges(announce = false) {
    if (!window.CFBadges) return;
    const js = await allJourneys();
    const res = CFBadges.compute(js);
    badgeState = res;
    const had = store.get("cf-badges", null), firstRun = had == null, got = had || {};
    const fresh = res.list.filter((b) => b.earned && !got[b.id]);
    fresh.forEach((b) => (got[b.id] = new Date().toISOString()));
    if (fresh.length || firstRun) store.set("cf-badges", got);
    if (announce && !firstRun && fresh.length) queueBadges(fresh);
    if (view === "saved") renderBadges();
    return res;
  }
  const badgeQueue = [];
  function queueBadges(list) { badgeQueue.push(...list); if ($("#badgePop").hidden) nextBadge(); }
  function nextBadge() {
    const b = badgeQueue.shift(); if (!b) return;
    const more = badgeQueue.length;
    $("#bpMedal").innerHTML = medalHtml(b, true);
    $("#bpName").textContent = b.name;
    $("#bpDesc").textContent = b.desc + (more ? ` (+${more} more)` : "");
    const pop = $("#badgePop"); pop.hidden = false; pop.classList.remove("out");
    navigator.vibrate?.([40, 60, 40]);
  }
  function closeBadgePop(thenAll) {
    const pop = $("#badgePop"); pop.classList.add("out");
    setTimeout(() => { pop.hidden = true; if (thenAll) { badgeQueue.length = 0; setView("saved"); setSeg("badges"); } else nextBadge(); }, 260);
  }
  $("#bpOk").addEventListener("click", () => closeBadgePop(false));
  $("#bpAll").addEventListener("click", () => closeBadgePop(true));
  function renderBadges() {
    const box = $("#badgeBox"); if (!box) return;
    const { list, stats } = badgeState;
    if (!stats) { box.innerHTML = `<p class="help">Loading…</p>`; updateBadges(); return; }
    const earned = list.filter((b) => b.earned).length;
    const LEVELS = [[0, "New on the Road"], [3, "Weekender"], [8, "Explorer"], [15, "Road Tripper"], [25, "Grey Nomad"], [40, "Big Lapper"], [55, "Outback Legend"]];
    let li = 0; LEVELS.forEach((l, i) => { if (earned >= l[0]) li = i; });
    const next = LEVELS[li + 1], from = LEVELS[li][0];
    const pct = next ? Math.round(((earned - from) / (next[0] - from)) * 100) : 100;
    const hero = `<div class="bx-hero"><div class="bx-lvl"><span>Level ${li + 1}</span><b>${LEVELS[li][1]}</b></div>
      <div class="bx-bar"><i style="width:${pct}%"></i></div><p>${next ? `${next[0] - earned} more badge${next[0] - earned === 1 ? "" : "s"} to <b>${next[1]}</b>` : "You've reached the top level. Legend!"}</p></div>`;
    const groups = [["km", "Distance"], ["hours", "Time behind the wheel"], ["nights", "Nights on the road"], ["states", "States and territories"], ["places", "Special places"], ["journeys", "Journeys"]];
    box.innerHTML = hero + `<div class="bx-stats"><div><b>${Math.round(stats.km).toLocaleString("en-AU")}</b><span>km driven</span></div><div><b>${Math.round(stats.hours)}</b><span>hours</span></div><div><b>${stats.states.length}</b><span>of 8 states</span></div><div><b>${earned}</b><span>badges</span></div></div>
      ${groups.map(([g, title]) => { const items = list.filter((b) => b.group === g); if (!items.length) return ""; return `<h3 class="bx-h">${title} <small>${items.filter((b) => b.earned).length}/${items.length}</small></h3><div class="bx-grid">${items.map((b) => `<button type="button" class="bx-item${b.earned ? " got" : ""}" data-badge="${esc(b.id)}">${medalHtml(b)}<span>${esc(b.name)}</span></button>`).join("")}</div>`; }).join("")}
      ${stats.journeys ? "" : `<p class="help bx-empty">Start a journey from any trip and your kilometres, hours and states count towards badges automatically.</p>`}`;
  }
  $("#badgeBox").addEventListener("click", (e) => {
    const el = e.target.closest("[data-badge]"); if (!el) return;
    const b = badgeState.list.find((x) => x.id === el.dataset.badge); if (!b) return;
    const when = store.get("cf-badges", {})[b.id];
    showDetail(`<div class="d-pad bx-detail" style="padding-top:26px">${medalHtml(b, true)}<h2 class="d-title">${esc(b.name)}</h2><p class="d-kind">${esc(b.desc)}</p>
      ${b.earned ? `<p class="bx-when">Earned${when ? ` ${new Date(when).toLocaleDateString("en-AU", { day: "numeric", month: "long", year: "numeric" })}` : ""}</p>`
        : `<div class="bx-prog"><span style="width:${Math.round(b.progress * 100)}%"></span></div><p class="help">${Math.round(b.progress * 100)}% there${b.target ? ` · ${esc(b.target)}` : ""}</p>`}</div>`);
  });

  // ================================================================ trip recap video
  function recapData(j) {
    let track = (j.points || []).map((p) => [p[1], p[2]]);
    if (track.length < 2 && j.route?.length) track = j.route.map(([lo, la]) => [la, lo]);
    const kmDriven = trackKm(j.points || []) / 1000 || (() => { let d = 0; for (let k = 1; k < track.length; k++) d += hav(track[k - 1], track[k]); return d / 1000; })();
    const start = new Date(j.started), end = j.ended ? new Date(j.ended) : new Date();
    const days = Math.max(1, Math.round((new Date(end.toDateString()) - new Date(start.toDateString())) / 864e5) + 1);
    const states = [...new Set(track.filter((_, k) => k % 5 === 0).map((p) => CFGeo.stateAt(p[0], p[1])))];
    const fmt = (d, o) => d.toLocaleDateString("en-AU", o);
    const sub = days > 1 ? `${fmt(start, { day: "numeric", month: "short" })} – ${fmt(end, { day: "numeric", month: "short", year: "numeric" })}` : fmt(start, { day: "numeric", month: "long", year: "numeric" });
    const photos = (j.notes || []).flatMap((n) => n.photos || []).slice(0, 6);
    const got = store.get("cf-badges", {});
    const t0 = start.getTime() - 3600e3, t1 = end.getTime() + 6 * 3600e3;
    let won = badgeState.list.filter((b) => b.earned && got[b.id] && Date.parse(got[b.id]) >= t0 && Date.parse(got[b.id]) <= t1);
    if (!won.length) won = badgeState.list.filter((b) => b.earned && b.group === "states" && b.tier === "state" && states.includes(b.short));
    const badges = won.slice(-6).map((b) => ({ icon: b.tier === "state" ? b.short : b.icon, color: medalColor(b) }));
    return { title: j.name, sub, track, stats: { km: kmDriven, days, nights: Math.max(0, days - 1), states }, photos, badges, carSvg: window.CFCar ? CFCar.top(myCar()).svg : "" };
  }
  async function makeRecap(j) {
    if (!window.CFRecap) return toast("Trip videos aren't available in this version");
    if (!isPro()) return showPaywall("video", () => makeRecap(j));
    await updateBadges();
    showDetail(`<div class="d-pad" style="padding-top:22px"><h2 class="d-title">Your trip video</h2><p class="d-kind">${esc(j.name)}</p><div class="recap-stage" id="recapStage"><span class="spinner"></span></div>
      <div class="d-actions"><button class="cta" type="button" id="recapSave">⬇️ Save / share</button><button class="btn" type="button" id="recapPlay">▶ Play again</button></div>
      <p class="help" id="recapMsg">Share it to Facebook, Instagram or send it to family.</p></div>`);
    const r = await CFRecap.create(recapData(j));
    const stage = $("#recapStage"); if (!stage) return;
    stage.innerHTML = ""; stage.appendChild(r.canvas);
    r.play();
    $("#recapPlay").addEventListener("click", () => r.play());
    $("#recapSave").addEventListener("click", async (e) => {
      const btn = e.currentTarget; btn.disabled = true; $("#recapPlay").disabled = true;
      const name = `${j.name.replace(/[^\w ]+/g, "").replace(/\s+/g, "-").toLowerCase() || "trip"}-camp-finder`;
      try {
        const blob = await r.record((p) => { btn.textContent = `Making your video… ${Math.round(p * 100)}%`; });
        btn.textContent = "Opening share…";
        await shareBlob(blob, `${name}.${/mp4/.test(blob.type) ? "mp4" : "webm"}`);
        $("#recapMsg").textContent = "Video ready. Pick where to send it.";
      } catch (err) {
        const pic = await r.still();
        await shareBlob(pic, `${name}.jpg`).catch(() => {});
        $("#recapMsg").textContent = "Video saving isn't available on this phone, so here's a picture of your trip instead.";
      }
      btn.disabled = false; $("#recapPlay").disabled = false; btn.textContent = "⬇️ Save / share";
    });
  }
  async function shareBlob(blob, name) {
    const nativeShare = window.webkit?.messageHandlers?.shareFile;
    if (nativeShare) {
      // send the file across in 1.5 MB pieces so a long trip video doesn't choke the bridge
      const toB64 = (part) => new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(",")[1] || ""); fr.onerror = rej; fr.readAsDataURL(part); });
      const id = Date.now().toString(36), CH = 1536 * 1024;
      nativeShare.postMessage({ op: "begin", id, name, mime: blob.type });
      for (let off = 0; off < blob.size; off += CH) nativeShare.postMessage({ op: "chunk", id, b64: await toB64(blob.slice(off, off + CH)) });
      nativeShare.postMessage({ op: "end", id });
      return;
    }
    const file = new File([blob], name, { type: blob.type });
    if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: "My trip" }).catch(() => {}); return; }
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }

  // ================================================================ phone signal at camps
  const CARRIERS = [["telstra", "Telstra"], ["optus", "Optus"], ["vodafone", "Vodafone"], ["starlink", "Starlink"]];
  async function wireSignal(c) {
    const box = $("#signalBox"); if (!box) return;
    const sum = $("#sigSum");
    const show = (list) => {
      if (!$("#sigSum")) return;
      const by = {};
      for (const r of list) (by[r.carrier] ||= []).push(r);
      sum.innerHTML = CARRIERS.filter(([k]) => by[k]).map(([k, n]) => { const r = by[k]; const avg = r.reduce((a, x) => a + x.bars, 0) / r.length; return `<span class="sig ${avg >= 2.5 ? "good" : avg >= 1 ? "ok" : "none"}">${n}: ${avg >= 2.5 ? "good" : avg >= 1 ? "weak" : "none"} <small>(${r.length})</small></span>`; }).join("") || `<span class="help">No signal reports yet.</span>`;
    };
    if (window.CFCloud?.enabled) window.CFCloud.signalFor(campKeys(c.id)).then(show).catch(() => {}); else show([]);
    let carrier = null;
    box.addEventListener("click", async (e) => {
      const cb = e.target.closest("[data-carrier]"), bb = e.target.closest("[data-bars]");
      if (cb) { carrier = cb.dataset.carrier; box.querySelectorAll("[data-carrier]").forEach((x) => x.classList.toggle("is-on", x === cb)); $("#sigBars").hidden = false; return; }
      if (bb && carrier) {
        if (!window.CFCloud?.enabled) return toast("Signal reports are coming soon");
        if (!window.CFCloud.signedIn()) { toast("Sign in (free) to report signal"); return goSignIn(); }
        try { await window.CFCloud.reportSignal(c.id, carrier, +bb.dataset.bars); toast("Thanks, that helps other travellers"); window.CFCloud.signalFor(campKeys(c.id)).then(show); $("#sigBars").hidden = true; }
        catch { toast("Couldn't send that. Try again with signal."); }
      }
    });
  }

  // ================================================================ Camp tonight
  function sunTimes(lat, lon, date = new Date()) { // NOAA approximation, returns local Date for sunset
    const rad = Math.PI / 180, day = Math.floor((date - new Date(date.getFullYear(), 0, 0)) / 864e5);
    const g = 2 * Math.PI / 365 * (day - 1);
    const eq = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
    const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
    const ha = Math.acos(Math.cos(90.833 * rad) / (Math.cos(lat * rad) * Math.cos(decl)) - Math.tan(lat * rad) * Math.tan(decl)) / rad;
    const setUTC = 720 - 4 * (lon - ha) - eq; // minutes from UTC midnight
    const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())); // the local day you asked about
    return new Date(d.getTime() + setUTC * 60000);
  }
  // Camp tonight: a few quick questions (how far, which way, before dark, 4WD camps), then the best fits
  const CT_HOURS = [[0.5, "30 min"], [1, "1 hour"], [2, "2 hours"], [3, "3 hours"], [5, "4+ hours"]];
  const bearingOf = (a, b) => { const y = Math.sin(toRad(b.lon - a.lon)) * Math.cos(toRad(b.lat)), x = Math.cos(toRad(a.lat)) * Math.sin(toRad(b.lat)) - Math.sin(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.cos(toRad(b.lon - a.lon)); return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360; };
  const compass = (deg) => ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"][Math.round(deg / 45) % 8];
  const clock = (d) => d.toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit" });
  // a handful of real towns in different directions you could head towards
  function ctPlaces(pt, reachM) {
    const d = 3.3;
    const towns = campDB.townsIn([pt.lat - d, pt.lon - d, pt.lat + d, pt.lon + d])
      .map((t) => ({ ...t, d: hav([pt.lat, pt.lon], [t.lat, t.lon]) }))
      .filter((t) => t.d > 25000 && t.d < 350000)
      .sort((a, b) => ((b.rank || 1) * 150000 - b.d * 0.5) - ((a.rank || 1) * 150000 - a.d * 0.5));   // bigger towns first, nearer ones break ties
    const picked = [];
    for (const t of towns) {
      const br = bearingOf(pt, t);
      if (picked.some((p) => Math.abs(((p.br - br + 540) % 360) - 180) < 35 || p.name === t.name)) continue;
      picked.push({ ...t, br }); if (picked.length >= 6) break;
    }
    return picked.sort((a, b) => a.d - b.d);
  }
  // What's around a camp: beach, river, lake ... from OpenStreetMap (data/camp-features.json, built with the 4WD tracks)
  // plus the camp's own name and description
  const campFeat = (() => {
    let m = null, p = null;
    const load = () => (p ||= fetchJSON("data/camp-features.json", {}, 12000).then((d) => (m = d?.f || {})).catch(() => (m = {})));
    const get = (c) => { if (!m || c?.lat == null) return ""; const k = (a, o) => m[`${a.toFixed(4)},${o.toFixed(4)}`]; return k(c.lat, c.lon) || k(c.lat + 0.00005, c.lon) || k(c.lat - 0.00005, c.lon) || ""; };
    return { load, get };
  })();
  const SCENERY = [
    { id: "beach", label: "Beach", em: "🏖️", ok: (f, t, c) => /B/.test(f) || (/C/.test(f) && !/K/.test(f)) || /\b(beach|foreshore|surf|seaside|ocean)\b/i.test(t) },
    { id: "river", label: "River or creek", em: "🏞️", ok: (f, t) => /R/.test(f) || /\b(river|creek|riverside|billabong|waterhole|crossing)\b/i.test(t) },
    { id: "lake", label: "Lake", em: "🛶", ok: (f, t) => /L/.test(f) || /\b(lake|lagoon)\b/i.test(t) },
    { id: "dam", label: "Dam or weir", em: "🌊", ok: (f, t) => /D/.test(f) || /\b(dam|weir|reservoir)\b/i.test(t) },
    { id: "rocky", label: "Rocky or gorge", em: "🪨", ok: (f, t) => /K/.test(f) || /\b(gorge|rocky|rocks?|cliffs?|bluff|headland|escarpment)\b/i.test(t) },
    { id: "falls", label: "Waterfall", em: "💦", ok: (f, t) => /F/.test(f) || /\b(falls|waterfalls?|cascades?)\b/i.test(t) },
    { id: "bush", label: "Bush camp", em: "🌳", ok: (f, t, c) => c.kind === "Bush camp" || !!c.park || /\b(bush|forest|national park|state park)\b/i.test(t) },
  ];
  const CT_AMEN = [["toilets", "toilets", "Toilets"], ["showers", "showers", "Showers"], ["water", "water", "Water"], ["dogs", "dogs", "Dogs OK"], ["fires", "fires", "Campfires"]];
  const sceneryOf = (c) => { const f = campFeat.get(c), t = textOf(c); return SCENERY.filter((s) => s.ok(f, t, c)); };
  setTimeout(() => campFeat.load(), 4000);
  // How good a spot is to wake up at: water, gorges and falls, national parks, and how far it is from the nearest town
  function seclusion(c) {
    const t = campDB.townNear?.(c.lat, c.lon);
    if (!t) return 22;                                   // nothing within about 60 km
    const d = t.d / (t.rank >= 2 ? 1.6 : 1);             // a real town counts as closer than a village
    return d > 20000 ? 18 : d > 10000 ? 12 : d > 5000 ? 5 : d < 2500 ? -18 : 0;
  }
  function beauty(c) {
    const sc = c._scene || sceneryOf(c);
    const views = sc.filter((x) => x.id !== "bush").length;
    const np = !!c.park || /^qpws\//.test(c.id) || PARK_OP.test(c.tags?.operator || "");   // national park and state forest camps
    let b = Math.min(views, 3) * 14 + (sc.some((x) => x.id === "bush") ? 8 : 0) + (np ? 16 : 0) + seclusion(c);
    if (np && c.cost !== "free") b += 30;                 // a few dollars for a park permit still counts as a cheap bush camp
    if (isFourWD(c)) b += 6;
    if (c.source === "rest") b -= 20;
    c._quiet = seclusion(c) >= 12 && c.source !== "rest";
    return b;
  }
  function campTonight() {
    const q = { hours: prefs.ctHours || 1, sunset: prefs.ctSunset !== false, fourwd: prefs.ctFourwd ?? !!prefs.fourwd, cost: prefs.ctCost || "cheap", to: null, want: new Set(isPro() ? prefs.ctWant || [] : []), amen: new Set(isPro() ? prefs.ctAmen || [] : []) };
    campFeat.load();
    const ask = (pt) => {
      const sun = sunTimes(pt.lat, pt.lon), leftMin = (sun - Date.now()) / 60000;
      const sunLine = leftMin > 0 ? `Sunset ${clock(sun)} · ${hrs(leftMin * 60)} of daylight left` : "It's already dark, so we'll keep it close";
      const reach = () => q.hours * 3600 * 22;   // rough metres you can cover (about 80 km/h on the road)
      const places = ctPlaces(pt, reach());
      showDetail(`<div class="d-pad ct" style="padding-top:22px"><h2 class="d-title">Camp tonight</h2><p class="d-kind">${icon("sun", "ic e")} ${esc(sunLine)}</p>
        <h3 class="h2">How far do you want to drive?</h3>
        <div class="ct-chips" id="ctHours">${CT_HOURS.map(([h, t]) => `<button type="button" class="chip${q.hours === h ? " is-on" : ""}" data-h="${h}">${t}</button>`).join("")}</div>
        ${leftMin > 0 ? `<label class="switch"><span><b>Get there before sunset</b><small>Only camps you can reach in daylight</small></span><input type="checkbox" id="ctSun"${q.sunset ? " checked" : ""}><i></i></label>` : ""}
        <h3 class="h2">Which way are you heading?</h3>
        <div class="ct-chips" id="ctWay"><button type="button" class="chip is-on" data-way="">Any direction</button>${places.map((t, k) => `<button type="button" class="chip" data-way="${k}">Towards ${esc(t.name)} <small>${compass(t.br)}</small></button>`).join("")}</div>
        <div class="place ct-place"><input class="ts-town" id="ctTo" type="text" placeholder="Or type a place, e.g. Agnes Water" autocomplete="off"><button type="button" class="clear-x" data-clear="ctTo" aria-label="Clear">✕</button><ul class="suggest" id="ctTo-suggest" role="listbox" hidden></ul></div>
        <h3 class="h2">What kind of camp?</h3>
        <div class="ct-chips" id="ctCost">${[["cheap", "Bush and free camps"], ["free", "Free only"], ["parks", "Caravan parks"], ["any", "Anything"]].map(([v, t]) => `<button type="button" class="chip${q.cost === v ? " is-on" : ""}" data-cost="${v}">${t}</button>`).join("")}</div>
        <h3 class="h2">What do you want there? ${proTag()}</h3>
        <p class="help ct-help">Pick any. Leave them all off for anything.</p>
        <div class="ct-chips" id="ctWant">${SCENERY.map((x) => `<button type="button" class="chip${q.want.has(x.id) ? " is-on" : ""}" data-want="${x.id}" aria-pressed="${q.want.has(x.id)}">${x.label}</button>`).join("")}</div>
        <div class="ct-chips ct-amen" id="ctAmen">${CT_AMEN.map(([id, em, t]) => `<button type="button" class="chip${q.amen.has(id) ? " is-on" : ""}" data-amen="${id}" aria-pressed="${q.amen.has(id)}">${icon(em, "ic e")} ${t}</button>`).join("")}</div>
        <label class="switch"><span><b>Include 4WD-only camps</b><small>Beach, bush and island camps you need a 4WD for</small></span><input type="checkbox" id="ctFour"${q.fourwd ? " checked" : ""}><i></i></label>
        <button class="cta" type="button" id="ctGo" style="width:100%;margin-top:16px">Find my camp for tonight</button>
      </div>`);
      const pick = (box, attr, fn) => box.addEventListener("click", (e) => { const b = e.target.closest(`[${attr}]`); if (!b) return; box.querySelectorAll(".chip").forEach((x) => x.classList.toggle("is-on", x === b)); fn(b.getAttribute(attr)); });
      pick($("#ctHours"), "data-h", (v) => (q.hours = +v));
      pick($("#ctWay"), "data-way", (v) => { q.to = v === "" ? null : places[+v]; $("#ctTo").value = ""; });
      pick($("#ctCost"), "data-cost", (v) => (q.cost = v));
      const multi = (box, attr, set) => box.addEventListener("click", (e) => { const b = e.target.closest(`[${attr}]`); if (!b) return; const v = b.getAttribute(attr); set.has(v) ? set.delete(v) : set.add(v); b.classList.toggle("is-on", set.has(v)); b.setAttribute("aria-pressed", set.has(v)); });
      if (isPro()) { multi($("#ctWant"), "data-want", q.want); multi($("#ctAmen"), "data-amen", q.amen); }
      else ["#ctWant", "#ctAmen"].forEach((sel) => $(sel).addEventListener("click", (e) => { if (e.target.closest("[data-want],[data-amen]")) showPaywall("tonight", () => campTonight()); }));
      attachSuggest?.($("#ctTo"));
      $("#ctGo").addEventListener("click", async () => {
        q.sunset = $("#ctSun") ? $("#ctSun").checked : false; q.fourwd = $("#ctFour").checked;
        Object.assign(prefs, { ctHours: q.hours, ctSunset: q.sunset, ctFourwd: q.fourwd, ctCost: q.cost, ctWant: [...q.want], ctAmen: [...q.amen] }); store.set("cf-prefs", prefs);
        const typed = $("#ctTo").value.trim();
        if (typed) {
          const el = $("#ctTo");
          if (el.dataset.lat) q.to = { name: typed.split(",")[0], lat: +el.dataset.lat, lon: +el.dataset.lon };
          else { const r = await searchPlaces(typed).catch(() => []); if (!r.length) { toast(`Couldn't find "${typed}"`); return; } q.to = { name: r[0].name, lat: r[0].lat, lon: r[0].lon }; }
        }
        results(pt, sun, leftMin);
      });
    };
    const results = async (pt, sun, leftMin) => {
      showDetail(`<div class="d-pad" style="padding-top:22px"><h2 class="d-title">Camp tonight</h2><p class="msg"><span class="spinner"></span>Finding the best camps for tonight</p></div>`);
      await Promise.all([campDB.ready(), campFeat.load()]);
      // how long can you drive? your choice, but not past dark if you asked for daylight
      let maxS = q.hours * 3600;
      if (q.sunset && leftMin > 0) maxS = Math.min(maxS, Math.max(20, leftMin - 15) * 60);
      const reachM = Math.max(25000, q.hours * 3600 * 22);  // search as far as you'd drive; daylight trims it below
      const straightM = reachM / 1.3;
      const d = straightM / 100000 + 0.1;
      const bb = [pt.lat - d, pt.lon - d, pt.lat + d, pt.lon + d];
      const res = campDB.inArea(bb, 0.1);
      let list = mergeSources(res.camps, userCampsIn(bb), res.ramps, res.dumps)
        .filter((c) => !c.closed && (q.fourwd ? (rigOK(c, prefs.rig) || isFourWD(c)) : rigOK(c, prefs.rig) && !isFourWD(c)) && costOK(c, q.cost) && (!settings.dog || (c.a.dogs !== false && !c.park))
          && (q.cost === "parks" || q.cost === "any" || !c.cpark));   // caravan parks only when you ask for them
      // the kind of spot you asked for (any of them), and nothing that's recorded as missing what you need
      const amen = [...q.amen];
      const PARK_HAS = ["toilets", "showers", "water"];   // caravan parks always have these
      const unrec = (c) => unrecorded(c, amen).filter((w) => !(c.cpark && PARK_HAS.includes(w)));
      const got = (c) => amen.filter((w) => has(c, w) || (c.cpark && PARK_HAS.includes(w))).length;
      list.forEach((c) => { c._scene = sceneryOf(c); });
      if (q.want.size) list = list.filter((c) => c._scene.some((x) => q.want.has(x.id)));
      if (amen.length) list = list.filter((c) => ruledOut(c, amen).length === 0);
      const toD = q.to ? hav([pt.lat, pt.lon], [q.to.lat, q.to.lon]) : 0;
      list.forEach((c) => {
        c._d = hav([pt.lat, pt.lon], [c.lat, c.lon]);
        c._drive = (c._d * 1.3) / (isFourWD(c) ? 9 : 22);      // rough seconds (slower on 4WD tracks)
        c._toward = q.to ? (c._d + hav([c.lat, c.lon], [q.to.lat, q.to.lon])) / Math.max(toD, 1) : 1;   // 1 = right on the way
      });
      const okWay = (c) => c._d > 800 && (!q.to || c._toward < 1.35 || hav([c.lat, c.lon], [q.to.lat, q.to.lon]) < 25000);
      const inTime = list.filter((c) => c._drive <= maxS * 1.1 && okWay(c));
      // not enough daylight left to reach anything: show the closest ones anyway and say they're after dark
      const dusk = !inTime.length && maxS < q.hours * 3600;
      if (dusk) maxS = q.hours * 3600;
      list = dusk ? list.filter((c) => c._drive <= maxS * 1.1 && okWay(c)) : inTime;
      const rank = (c) => score(c, prefs.wants || [], q.cost) + (q.cost === "parks" ? 0 : beauty(c)) + (ratingCache.get(c.id)?.avg || 0) * 6 + (q.to ? (1.35 - c._toward) * 60 + Math.min(c._d, toD) / 8000 : -c._d / 15000) + (c.source === "rest" ? -10 : 0) + (q.fourwd && isFourWD(c) ? 4 : 0) + got(c) * 12 - unrec(c).length * 6;
      list.sort((a, b) => rank(b) - rank(a));
      // the same camp from two sources (e.g. "Wongi Waterholes" and "Wongi Waterholes Camping Area"): keep the better one
      const kept = [];
      for (const c of list) { if (!kept.some((k) => hav([k.lat, k.lon], [c.lat, c.lon]) < 600)) kept.push(c); if (kept.length >= 10) break; }
      let top = kept;
      // real drive times for the best few (Apple Maps on the phone; tracks for 4WD camps), then drop any that are really too far
      await Promise.all(top.slice(0, 8).map(async (c) => {
        const r = await soon((isFourWD(c) ? trackRoute([pt, c]) : osrm([pt, c])), 9000, null);
        if (r) { c._drive = r.duration; c._road = r.distance; }
      }));
      const fits = top.filter((c) => c._drive <= maxS * 1.2);
      const stretch = !fits.length && top.length;
      top = (fits.length ? fits : top.sort((a, b) => a._drive - b._drive)).slice(0, 6);
      const now = Date.now();
      const tag = (c) => { const at = new Date(now + c._drive * 1000); const before = (sun - at) / 60000; return { at, txt: `Arrive about ${clock(at)}`, ok: before > 0, before }; };
      showDetail(`<div class="d-pad" style="padding-top:22px"><h2 class="d-title">Camp tonight</h2>
        <p class="d-kind">${q.to ? `Heading towards ${esc(q.to.name)} · ` : ""}up to ${CT_HOURS.find(([h]) => h === q.hours)?.[1] || ""}${q.sunset && leftMin > 0 ? ` · before sunset (${clock(sun)})` : ""}${q.fourwd ? " · incl. 4WD camps" : ""}${q.want.size ? ` · ${SCENERY.filter((x) => q.want.has(x.id)).map((x) => x.label.toLowerCase()).join(" or ")}` : ""}${amen.length ? ` · ${CT_AMEN.filter(([id]) => q.amen.has(id)).map(([, , t]) => t.toLowerCase()).join(", ")}` : ""}</p>
        ${dusk && top.length ? `<p class="notice"><b>Not enough daylight left</b><span>You can't reach a camp before dark, so these are the closest. Drive carefully: roos are out at dusk.</span></p>` : ""}
        ${stretch && !dusk ? `<p class="notice"><b>A bit further than you wanted</b><span>Nothing fits in that time, so these are the closest good camps.</span></p>` : ""}
        ${top.length ? `<ul class="tonight-list">${top.map((c, k) => { const t = tag(c); return `<li data-id="${esc(c.id)}">
            <div class="tl-ph" id="tlPh${k}"></div>
            <div class="tl-body"><b>${esc(c.name)}</b><small>${km(c._road || c._d * 1.3)} · ${hrs(c._drive)} drive · ${t.txt}${leftMin > 0 ? (t.ok ? ` · <span class="ok-sun">${Math.round(t.before)} min before sunset</span>` : ` · <span class="late-sun">after dark</span>`) : ""}${isFourWD(c) ? " · 4WD" : ""}</small>
              ${c._quiet ? `<div class="tl-scene"><span>Secluded</span>${(c._scene || []).filter((x) => x.id !== "bush" || c._scene.length === 1).slice(0, 2).map((x) => `<span>${x.label}</span>`).join("")}</div>` : c._scene?.length ? `<div class="tl-scene">${c._scene.filter((x) => x.id !== "bush" || c._scene.length === 1).slice(0, 3).map((x) => `<span>${x.label}</span>`).join("")}</div>` : ""}
              ${unrec(c).length ? `<small class="tl-unk">${unrec(c).map((w) => SHORT_LABEL[w]).join(", ")} not recorded</small>` : ""}
              <div class="tl-tags">${priceTag(c)}${amenIcons(c)}</div>
              <div class="stop-actions"><a class="cta" href="${navUrl(c, "apple")}" target="_blank" rel="noopener">${icon("nav")}Go</a><button class="btn" type="button" data-tl="${esc(c.id)}">Details</button></div>
            </div></li>`; }).join("")}</ul>`
          : `<p class="msg">No camps fit that. Try driving a bit further, Any direction, Anything for the kind of camp${q.want.size || amen.length ? ", or fewer of the things you want there" : ""}.</p>`}
        <button class="btn line" type="button" id="ctAgain" style="margin-top:10px">Change my answers</button>
        <p class="caveat">Drive times are from the route where we could get one, otherwise a rough guess. Check signs when you arrive.</p></div>`);
      $("#ctAgain").addEventListener("click", () => ask(pt));
      $$("[data-tl]").forEach((b) => b.addEventListener("click", () => openDetail(top.find((c) => c.id === b.dataset.tl))));
      top.forEach(async (c, k) => {
        const src = await firstPhoto(c);
        const el = $(`#tlPh${k}`); if (el && src) el.innerHTML = `<img src="${esc(src)}" alt="">`;
      });
      if (top.length) { legLayer.clearLayers(); top.forEach((c, k) => campMarker(c, { night: true, label: String(k + 1) }).addTo(legLayer)); map.fitBounds([[pt.lat, pt.lon], ...top.map((c) => [c.lat, c.lon])], fitPad()); }
    };
    showDetail(`<div class="d-pad" style="padding-top:22px"><h2 class="d-title">Camp tonight</h2><p class="msg"><span class="spinner"></span>Finding where you are</p></div>`);
    // no location (turned off or no fix yet): use the middle of the map so you can still pick a camp
    let asked = false;
    const askOnce = (pt) => { if (asked) return; asked = true; ask(pt); };
    const fromMap = () => { const c = map.getCenter(); toast("Couldn't find you, so this is around the middle of the map", 4000); askOnce({ lat: c.lat, lon: c.lng }); };
    campDB.ready().then(() => { if (me) askOnce(me); else { locate(askOnce, fromMap); setTimeout(() => { if (!asked) fromMap(); }, 15000); } });
  }
  $("#tonightBtn").addEventListener("click", campTonight);

  // ================================================================ voice search
  const nativeSpeech = window.webkit?.messageHandlers?.speech;
  const WebSR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let webRec = null;
  if (!nativeSpeech && !WebSR) $("#micBtn").hidden = true;
  let listening = false, safety = null;
  function voiceUI(on) {
    const box = $("#voiceInline");
    listening = on; clearTimeout(safety);
    box.hidden = !on; box.classList.remove("done"); box.classList.toggle("is-listening", on); box.style.setProperty("--lvl", 0);
    $("#micBtn").classList.toggle("is-on", on);
    // while listening: a big Search button you can tap as soon as you've finished talking
    $("#vcActions").hidden = !on; $("#vcSearch").hidden = !on; $("#vcGo").hidden = true; $("#vcAgain").hidden = true;
    if (on) {
      $("#vcHint").innerHTML = 'Listening… say <b>"Bundaberg to Cairns"</b>, then tap <b>Search</b>';
      setView("plan");
      if (!$("#results").hidden) { $("#results").hidden = true; $("#planForm").hidden = false; }
      if (sheet.classList.contains("is-peek")) setSheet("half");
      $("#sheetScroll").scrollTop = 0;
      $("#vcText").textContent = ""; $("#vcHint").hidden = false;
    }
  }
  async function useVoice(text) {
    const t = text.trim().replace(/[.?!]$/, "");
    if (!t) return;
    voiceUI(false);
    if (/camp(site)? (tonight|near (me|here))|where can i (camp|stay)|somewhere to (camp|stay)/i.test(t)) { setView("plan"); return campTonight(); }
    if (/^(need|find|where'?s?( is)?( the)?( nearest)?)\s.*(water|tap)/i.test(t) || /\bwater\b/i.test(t) && t.split(" ").length <= 3) return showNeeds("water");
    if (/dump/i.test(t)) return showNeeds("dump");
    if (/\b(fuel|petrol|diesel|servo)\b/i.test(t)) return showNeeds("fuel");
    let m = /^(?:(?:take me|drive|go|i'?m going|we'?re going|plan(?: a trip)?)\s+)?(?:from\s+)?(.+?)\s+to\s+(.+)$/i.exec(t);
    let fromQ = m ? m[1] : "", toQ = m ? m[2] : t.replace(/^(take me|drive|go|i'?m going|we'?re going|plan a trip|plan)\s+(to\s+)?/i, "");
    if (/^(here|my location|where i am)$/i.test(fromQ)) fromQ = "";
    setView("plan"); if (!$("#results").hidden) { $("#results").hidden = true; $("#planForm").hidden = false; }
    const fill = async (input, q) => {
      const r = await searchPlaces(q).catch(() => []);
      if (!r.length) { toast(`Couldn't find "${q}"`); return false; }
      input.value = r[0].area ? `${r[0].name}, ${r[0].area.split(", ").pop()}` : r[0].name;
      input.dataset.lat = r[0].lat; input.dataset.lon = r[0].lon; return true;
    };
    viaStops = []; seeIds.clear(); renderVia();
    const okTo = await fill($("#to"), toQ);
    let okFrom = true;
    if (fromQ) { unlive(); okFrom = await fill($("#from"), fromQ); }
    else if (!$("#from").dataset.lat) {
      const f = $("#from");
      const here = me || await new Promise((res) => { locate((p) => res(p)); setTimeout(() => res(null), 12000); });
      if (here) { fromFollowsMe(here); }
      else { voiceResult("I couldn't find where you are. Say where you're starting from too, like \"Bundaberg to Cairns\".", false); return; }
    }
    if (okTo && okFrom) {
      // show what we heard with a big Go button
      const fromName = $("#from").dataset.lat ? short($("#from").value) : "your location";
      voiceResult(`${esc(fromName)} → ${esc(short($("#to").value))}`, true);
    } else voiceResult("I couldn't find that place. Try again, or type it in.", false);
  }
  function voiceResult(html, canGo) {
    listening = false; clearTimeout(safety); clearTimeout(voiceTimer);
    const box = $("#voiceInline"); box.hidden = false; box.classList.add("done"); box.classList.remove("is-listening");
    $("#vcHint").hidden = false; $("#vcHint").innerHTML = canGo ? "Got it:" : "Hmm…";
    $("#vcText").innerHTML = html;
    $("#vcActions").hidden = false; $("#vcSearch").hidden = true; $("#vcGo").hidden = !canGo; $("#vcAgain").hidden = false;
    $("#micBtn").classList.remove("is-on");
  }
  let voiceTimer, heard = "";
  // Stop listening and search with whatever has been heard so far
  function finishVoice() {
    if (!listening) return;
    clearTimeout(voiceTimer);
    if (nativeSpeech) {
      nativeSpeech.postMessage({ cmd: "finish" });
      // if the phone doesn't answer quickly, use what we've already shown
      safety = setTimeout(() => window.__cfSpeech({ text: heard, final: true }), 1500);
    } else { try { webRec?.stop(); } catch {} window.__cfSpeech({ text: heard, final: true }); }
  }
  window.__cfSpeechLevel = (v) => { if (listening) $("#voiceInline").style.setProperty("--lvl", v); };
  window.__cfSpeech = (r) => {
    if (!listening) return;
    clearTimeout(voiceTimer);
    if (r.text) heard = r.text;
    if (r.final) {
      listening = false; clearTimeout(safety);
      const text = r.text || heard;
      if (!text) return voiceResult(esc(r.error || "I didn't hear anything. Tap Try again, or type it in."), false);
      $("#voiceInline").classList.remove("is-listening");
      $("#vcActions").hidden = true;
      $("#vcHint").hidden = false; $("#vcHint").textContent = "Searching…";
      $("#vcText").innerHTML = `${esc(text)} <span class="spinner"></span>`;
      useVoice(text).catch(() => voiceResult("Something went wrong. Try again, or type it in.", false));
      return;
    }
    if (r.error && !heard) return voiceResult(esc(r.error), false);
    $("#vcHint").textContent = "I heard:";
    $("#vcText").textContent = heard;
    // finished talking? search automatically after a short pause
    if (heard) voiceTimer = setTimeout(finishVoice, 2200);
  };
  function startVoice() {
    heard = ""; try { webRec?.abort(); } catch {}
    voiceUI(true);
    // never leave someone staring at "Listening…" forever
    safety = setTimeout(() => { if (listening && !heard) { nativeSpeech?.postMessage({ cmd: "stop" }); voiceResult("I didn't hear anything. Check the microphone is allowed, then tap Try again, or type it in.", false); } }, 12000);
    if (nativeSpeech) return nativeSpeech.postMessage({ cmd: "start" });
    try {
      webRec = new WebSR(); webRec.lang = "en-AU"; webRec.interimResults = true;
      webRec.onresult = (e) => { const r = e.results[e.results.length - 1]; window.__cfSpeech({ text: [...e.results].map((x) => x[0].transcript).join(" "), final: r.isFinal }); };
      webRec.onerror = () => window.__cfSpeech({ text: "", final: true, error: "Didn't catch that. Try again, or type it in." });
      webRec.onend = () => { if (listening) window.__cfSpeech({ text: heard, final: true }); };
      webRec.start();
    } catch { voiceUI(false); toast("Voice search isn't available on this device"); }
  }
  $("#micBtn").addEventListener("click", () => (listening ? finishVoice() : startVoice()));
  $("#vcSearch").addEventListener("click", finishVoice);
  $("#vcGo").addEventListener("click", () => { voiceUI(false); $("#planForm").requestSubmit ? $("#planForm").requestSubmit() : $("#findBtn").click(); });
  $("#vcAgain").addEventListener("click", startVoice);
  $("#vcCancel").addEventListener("click", () => { voiceUI(false); nativeSpeech?.postMessage({ cmd: "stop" }); try { webRec?.abort(); } catch {} });

  // ================================================================ Discover: ready-made trips
  let viaStops = [];
  function renderVia() {
    const row = $("#viaRow");
    row.hidden = !viaStops.length;
    paintOptsSum();
    // a picked route (its towns) is one chip, your own stops one each
    let routeChip = false;
    const chips = viaStops.map((v, k) => {
      if (v.alt) {
        if (routeChip) return "";
        routeChip = true;
        const name = v.route || viaStops.filter((x) => x.alt).map((x) => x.name).join(" and ");
        return `<span class="via-chip is-route">${icon("route", "ic sm")}${esc(name)}<button type="button" class="via-x" data-route="1" aria-label="Back to the fastest route">✕</button></span>`;
      }
      return `<span class="via-chip">${esc(v.name)}${v.leg === "back" ? " <small>(back)</small>" : ""}<button type="button" class="via-x" data-k="${k}" aria-label="Remove ${esc(v.name)}">✕</button></span>`;
    }).filter(Boolean);
    row.innerHTML = viaStops.length ? `<span class="help">Via</span>${chips.join("")}${chips.length > 1 ? `<button type="button" class="via-clear" id="viaClear" aria-label="Remove all stops">Clear</button>` : ""}` : "";
    $("#viaClear")?.addEventListener("click", () => { viaStops = []; seeIds.clear(); renderVia(); });
    row.querySelectorAll(".via-x").forEach((b) => b.addEventListener("click", () => {
      if (b.dataset.route) { viaStops = viaStops.filter((v) => !v.alt); renderVia(); return; }
      const v = viaStops[+b.dataset.k]; viaStops.splice(+b.dataset.k, 1); if (v?.poi) seeIds.delete(v.poi); renderVia();
    }));
  }
  // Your own stops: put them in trip order (how far along from your start towards the destination). A picked
  // route's towns keep their own order (a route round the top of Australia isn't in a straight line).
  function orderStops() {
    const f = $("#from").dataset, t = $("#to").dataset;
    if (!f.lat || !t.lat) return;
    const a = [+f.lat, +f.lon], b = [+t.lat, +t.lon], dx = b[1] - a[1], dy = b[0] - a[0], L = dx * dx + dy * dy || 1;
    const along = (v) => ((v.lon - a[1]) * dx + (v.lat - a[0]) * dy) / L;
    const outs = viaStops.filter((v) => v.leg !== "back");
    const out = window.CFRoutes ? CFRoutes.order({ lat: a[0], lon: a[1] }, { lat: b[0], lon: b[1] }, outs.filter((v) => !v.alt), outs.filter((v) => v.alt)).slice(1, -1)
      : outs.sort((p, q) => along(p) - along(q));
    const back = viaStops.filter((v) => v.leg === "back").sort((p, q) => along(q) - along(p));
    viaStops = [...out, ...back];
  }
  $("#addStopBtn").addEventListener("click", () => { const fld = $("#addStopField"); fld.hidden = !fld.hidden; if (!fld.hidden) $("#stopIn").focus(); });
  attachSuggest($("#stopIn"), (r) => {
    const name = r.name;
    if (!viaStops.some((v) => Math.abs(v.lat - r.lat) < 0.001 && Math.abs(v.lon - r.lon) < 0.001)) viaStops.push({ name, lat: +r.lat, lon: +r.lon, mine: true });
    orderStops(); renderVia();
    const i = $("#stopIn"); i.value = ""; i.dataset.lat = ""; i.dataset.lon = "";
    toast(`${name} added to your trip`);
  });
  function renderDiscover() {
    const T = window.CF_TRIPS || [];
    const card = (t) => `<button type="button" class="trip-card" data-trip="${t.id}" style="--a:${t.art[0]};--b:${t.art[1]}">
        <span class="tc-art"><span class="tc-km"><b>${t.km.toLocaleString("en-AU")}</b>km</span></span>
        <span class="tc-body"><b>${esc(t.name)}</b><small>${esc(t.tagline)}</small><span class="tc-meta">${t.nights} night${t.nights > 1 ? "s" : ""} · ${esc(t.road)}</span></span>
      </button>`;
    $("#tripGrid").innerHTML = T.filter((t) => !t.fourwd).map(card).join("");
    const g4 = $("#tripGrid4wd"); if (g4) g4.innerHTML = T.filter((t) => t.fourwd).map(card).join("");
    $("#ideasMore").textContent = `See all ${T.length} trips`;
  }
  // three ideas under the trip form; the rest (and the 4WD trips) behind one button
  $("#ideasMore").addEventListener("click", (e) => {
    const box = $("#planIdeas"), all = !box.classList.contains("all");
    box.classList.toggle("all", all); $("#ideasAll").hidden = !all;
    e.currentTarget.setAttribute("aria-expanded", all);
    e.currentTarget.textContent = all ? "Show fewer trips" : `See all ${(window.CF_TRIPS || []).length} trips`;
  });
  $("#tripGrid4wd")?.addEventListener("click", (e) => { const b = e.target.closest("[data-trip]"); if (b) openTrip(b.dataset.trip); });
  $("#tripGrid").addEventListener("click", (e) => { const b = e.target.closest("[data-trip]"); if (b) openTrip(b.dataset.trip); });
  function openTrip(id) {
    const t = (window.CF_TRIPS || []).find((x) => x.id === id); if (!t) return;
    tripLayer.clearLayers(); legLayer.clearLayers();
    const pts = t.stops.map((s) => [s.lat, s.lon]);
    const pl = L.polyline(pts, { color: "#D9A400", weight: 5, dashArray: "6 8" }).addTo(legLayer);
    t.stops.forEach((s) => L.circleMarker([s.lat, s.lon], { radius: 6, color: "#fff", weight: 2.5, fillColor: "#0E5A3E", fillOpacity: 1 }).addTo(legLayer));
    map.fitBounds(pl.getBounds(), fitPad());
    showDetail(`<div class="trip-hero" style="--a:${t.art[0]};--b:${t.art[1]}"><span class="th-km"><b>${t.km.toLocaleString("en-AU")}</b> km</span></div><div class="d-pad">
      <h2 class="d-title">${esc(t.name)}</h2><p class="d-kind">${esc(t.tagline)}</p>
      <div class="dir-sum"><div><b>${t.km.toLocaleString("en-AU")} km</b><span>roughly</span></div><div><b>${t.nights}</b><span>nights suggested</span></div></div>
      <div class="trip-start">
        <h3 class="h2">Where are you starting from?</h3>
        <div class="ts-seg" role="radiogroup" aria-label="Starting point">
          <button type="button" role="radio" data-start="me">${icon("pin", "ic e")} My location</button>
          <button type="button" role="radio" data-start="town">${icon("home", "ic e")} A town</button>
          <button type="button" role="radio" data-start="trip">Start in ${esc(t.stops[0].name)}</button>
        </div>
        <input class="ts-town" id="tsTown" type="text" placeholder="Type your town, e.g. Bundaberg" autocomplete="off" hidden>
        <label class="ts-home"><input type="checkbox" id="tsHome"> Drive back home at the end</label>
        <p class="help" id="tsNote"></p>
      </div>
      <button class="cta" type="button" id="planTrip" style="width:100%;margin:12px 0">${icon("route")}Plan this trip</button>
      <dl class="facts"><div><dt>Best time</dt><dd>${esc(t.season)}</dd></div><div><dt>Roads</dt><dd>${esc(t.road)}</dd></div><div><dt>Route</dt><dd>${t.stops.map((s) => esc(s.name)).join(" → ")}</dd></div></dl>
      <h3 class="h2">Highlights</h3><ul class="trip-hl">${t.highlights.map((h) => `<li>${esc(h)}</li>`).join("")}</ul>
      <div class="notice"><b>Good to know</b><span>${esc(t.tips)}</span></div>
      ${t.fourwd ? `<p class="caveat">Planned along the 4WD tracks. Track conditions, seasonal closures and permits change: check with the park or road authority before you go.</p>` : ""}
      ${t.guide ? `<button class="btn line" type="button" id="tripGuide">Open the ${esc(t.name)} guide</button>` : ""}
    </div>`);
    $("#tripGuide")?.addEventListener("click", () => openGuide(guideById(t.guide)));
    // Starting point: your location, your home town, or the trip's own start
    const first = t.stops[0], last = t.stops.at(-1);
    const loop = hav([first.lat, first.lon], [last.lat, last.lon]) < 30000;
    let startMode = store.get("cf-trip-start", null) || (me ? "me" : "town");
    const town = $("#tsTown"); town.value = store.get("cf-home-town", "");
    const pick = (mode) => {
      startMode = mode;
      $$(".ts-seg [data-start]").forEach((b) => b.setAttribute("aria-checked", b.dataset.start === mode));
      town.hidden = mode !== "town";
      $(".ts-home").hidden = mode === "trip" || loop;
      $("#tsNote").textContent = mode === "trip" ? `The plan starts in ${first.name}.` : loop ? `It's a round trip, so the plan starts and finishes at ${mode === "me" ? "where you are" : "your town"}.` : `The plan includes the drive from ${mode === "me" ? "where you are" : "your town"} to ${first.name}.`;
      if (mode === "town" && !town.value) setTimeout(() => town.focus(), 50);
    };
    $$(".ts-seg [data-start]").forEach((b) => b.addEventListener("click", () => pick(b.dataset.start)));
    pick(startMode);
    $("#planTrip").addEventListener("click", async () => {
      const btn = $("#planTrip");
      const set = (el, s) => { el.value = s.name; el.dataset.lat = s.lat; el.dataset.lon = s.lon; };
      let start = null; // where the person actually sets off from
      if (startMode === "me") {
        btn.disabled = true; btn.textContent = "Finding you…";
        start = me ? { name: "My location", lat: me.lat, lon: me.lon } : await new Promise((res) => { locate((p) => res({ name: "My location", lat: p.lat, lon: p.lon })); setTimeout(() => res(null), 13000); });
        btn.disabled = false; btn.innerHTML = `${icon("route")}Plan this trip`;
        if (!start) { toast("Couldn't find your location. Pick “A town” instead."); return; }
      } else if (startMode === "town") {
        const q = town.value.trim();
        if (!q) { town.focus(); toast("Type the town you're leaving from"); return; }
        btn.disabled = true; btn.textContent = "Finding your town…";
        const r = await searchPlaces(q).catch(() => []);
        btn.disabled = false; btn.innerHTML = `${icon("route")}Plan this trip`;
        if (!r.length) { toast(`Couldn't find "${q}"`); return; }
        start = { name: r[0].area ? `${r[0].name}, ${r[0].area.split(", ").pop()}` : r[0].name, lat: r[0].lat, lon: r[0].lon };
        store.set("cf-home-town", q);
      }
      store.set("cf-trip-start", startMode);
      let stops = t.stops.slice();
      let extraKm = 0;
      if (start) {
        const d = (a, b) => hav([a.lat, a.lon], [b.lat, b.lon]);
        const near = d(start, first) < 30000;
        if (loop) {
          // a round trip: join the loop at the point nearest home and go all the way round back home
          const L = t.stops.slice(0, -1), n = L.length;
          let best = 0, cost = Infinity;
          for (let i = 0; i < n; i++) { const a = L[i], b = L[(i + 1) % n], c = d(a, start) + d(start, b) - d(a, b); if (c < cost) { cost = c; best = i; } }
          const ring = [...L.slice(best + 1), ...L.slice(0, best + 1)].filter((s) => d(s, start) >= 30000);
          stops = [start, ...ring, start];
          extraKm = cost / 1000 * 1.25;
        } else {
          extraKm = near ? 0 : d(start, first) / 1000 * 1.25;
          stops = near ? [start, ...stops.slice(1)] : [start, ...stops];
          if ($("#tsHome").checked) { stops.push(start); extraKm += d(last, start) / 1000 * 1.25; }
        }
      }
      unlive(); set($("#from"), stops[0]); set($("#to"), stops.at(-1));
      viaStops = stops.slice(1, -1); renderVia();
      setNights(t.nights + Math.round(extraKm / 450));
      if (t.fourwd && !isPro()) { showPaywall("fourwd"); return; }
      $("#fourwd").checked = !!t.fourwd; prefs.fourwd = !!t.fourwd; store.set("cf-prefs", prefs);
      closeDetail(); setView("plan");
      $("#results").hidden = true; $("#planForm").hidden = false;
      $("#planForm").requestSubmit ? $("#planForm").requestSubmit() : $("#findBtn").click();
    });
  }
  renderDiscover();
  paintCars();
  setTimeout(() => updateBadges(false), 1500);
  // changing where you're going drops the suggested sights, but keeps the stops you added yourself
  ["#from", "#to"].forEach((sel) => $(sel).addEventListener("input", () => { seeIds.clear(); homePick = null; for (const k of Object.keys(bargePick)) delete bargePick[k]; if (viaStops.some((v) => !v.mine)) { viaStops = viaStops.filter((v) => v.mine); renderVia(); } }));
  $("#tripType").addEventListener("change", () => { seeIds.clear(); if (viaStops.some((v) => v.poi)) { viaStops = viaStops.filter((v) => !v.poi); renderVia(); } });


  // ================================================================ big typing sheet
  // On a phone, tapping the email or code box opens it large at the top of the screen over a blurred
  // background, so the keyboard never hides what you're typing. Paste button for codes.
  const touchUI = () => matchMedia("(pointer: coarse)").matches || "ontouchstart" in window;
  let typeEl = null;
  function typeSheet(src, o) {
    if (!typeEl) {
      typeEl = document.createElement("div"); typeEl.className = "typesheet"; typeEl.hidden = true;
      typeEl.innerHTML = `<div class="ts-veil"></div><div class="ts-card" role="dialog" aria-modal="true" aria-labelledby="tsTitle">
        <div class="ts-top"><b id="tsTitle"></b><button type="button" class="ts-x" aria-label="Close">Done</button></div>
        <p class="ts-hint" id="tsHint"></p>
        <input id="tsInput" class="ts-input">
        <p class="ts-msg" id="tsMsg" role="status"></p>
        <div class="ts-btns"><button type="button" class="btn line ts-paste" id="tsPaste">Paste</button><button type="button" class="cta ts-go" id="tsGo"></button></div></div>`;
      document.body.appendChild(typeEl);
    }
    const inp = $("#tsInput"), go = $("#tsGo"), paste = $("#tsPaste"), m = $("#tsMsg");
    for (const a of ["type", "inputmode", "autocomplete", "maxlength", "placeholder"]) { const v = src.getAttribute(a); if (v == null) inp.removeAttribute(a); else inp.setAttribute(a, v); }
    inp.setAttribute("autocapitalize", "off"); inp.setAttribute("autocorrect", "off"); inp.spellcheck = false;
    inp.classList.toggle("code", !!o.code);
    if (o.code) inp.placeholder = "000000";
    inp.value = src.value; m.textContent = "";
    $("#tsTitle").textContent = o.title; $("#tsHint").innerHTML = o.hint || "";
    go.textContent = o.action; paste.hidden = !o.code;
    typeEl.hidden = false; document.documentElement.classList.add("typing");
    requestAnimationFrame(() => typeEl.classList.add("on"));
    inp.focus({ preventScroll: true }); // inside the tap, so the keyboard comes up
    const clean = (v) => o.code ? v.replace(/\D/g, "").slice(0, +(src.getAttribute("maxlength") || 8)) : v.trim();
    const sync = () => { src.value = o.code ? clean(inp.value) : inp.value; };
    const close = () => {
      sync(); inp.blur(); typeEl.classList.remove("on"); document.documentElement.classList.remove("typing");
      setTimeout(() => { if (!typeEl.classList.contains("on")) typeEl.hidden = true; }, 220);
    };
    const submit = () => {
      sync();
      const bad = o.check?.(src.value);
      if (bad) { m.textContent = bad; inp.focus(); return; }
      close(); o.onGo?.();
    };
    inp.oninput = () => { if (o.code) { const c = clean(inp.value); if (c !== inp.value) inp.value = c; } sync(); m.textContent = ""; };
    inp.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } };
    go.onclick = submit;
    $(".ts-x", typeEl).onclick = close; $(".ts-veil", typeEl).onclick = close;
    paste.onclick = async () => {
      try {
        const t = clean(await navigator.clipboard.readText());
        if (!t) { m.textContent = "No code copied yet. Copy the code from the email first."; return; }
        inp.value = t; sync(); if (t.length >= 6) submit();
      } catch { m.textContent = "Press and hold in the box above, then tap Paste."; inp.focus(); }
    };
  }
  // the box on the page stays as-is with a mouse; on a phone tapping it opens the big typing sheet
  function liftInput(src, o) {
    if (!src || src.dataset.lift) return; src.dataset.lift = "1";
    if (!touchUI()) return;
    src.readOnly = true; src.classList.add("lift-src");
    src.addEventListener("click", (e) => { e.preventDefault(); typeSheet(src, typeof o === "function" ? o() : o); });
  }
  const emailCheck = (v) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? "" : "That doesn't look like an email address yet.";
  const codeCheck = (v) => v.length >= 6 ? "" : "The code is 6 numbers. Check the email we sent.";

  // ================================================================ first-time sign in
  // shows every time the app opens until you're signed in (Skip just closes it for now)
  async function showLogin() {
    const C = window.CFCloud;
    if (C?.enabled && C.whenReady) await Promise.race([C.whenReady(), sleep(2500)]);
    return new Promise((resolve) => {
      const w = $("#login");
      if (!C?.enabled || C.signedIn()) return resolve();
      w.hidden = false; w.classList.remove("out");
      const msg = $("#lgMsg");
      const finish = async (signedIn) => {
        w.classList.add("out"); await sleep(animOn() ? 560 : 0); w.hidden = true;
        if (signedIn) { await afterSignIn(); toast("You're signed in. Welcome!"); }
        resolve();
      };
      $("#lgSend").onclick = async () => {
        const email = $("#lgEmail").value.trim();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { msg.textContent = email ? "That email address doesn't look right. Check it and try again." : "Enter your email address."; return; }
        $("#lgSend").disabled = true; msg.innerHTML = `<span class="spinner"></span>Sending`;
        try {
          await C.sendCode(email);
          msg.textContent = ""; $("#lgStep1").hidden = true; $("#lgStep2").hidden = false;
          $("#lgSent").innerHTML = `We've sent a sign-in link to <b>${esc(email)}</b>. Open it on this phone and tap <b>Log In</b>.`;
        } catch (e) { msg.textContent = /rate|seconds/i.test(e.message) ? "Too many emails just now. Wait a minute and try again." : "Couldn't send the email. Check your signal and try again."; }
        finally { $("#lgSend").disabled = false; }
      };
      $("#lgVerify").onclick = async () => {
        try { await C.verifyCode($("#lgEmail").value.trim(), $("#lgCode").value.trim()); finish(true); }
        catch { msg.textContent = "That code didn't work. Check it, or send a new link."; }
      };
      $("#lgBack").onclick = () => { $("#lgStep2").hidden = true; $("#lgStep1").hidden = false; msg.textContent = ""; };
      liftInput($("#lgEmail"), { title: "Your email", hint: "We'll email you a sign-in link and a 6-digit code.", action: "Continue", check: emailCheck, onGo: () => $("#lgSend").click() });
      liftInput($("#lgCode"), () => ({ title: "Sign-in code", hint: `Type or paste the 6-digit code we sent to <b>${esc($("#lgEmail").value.trim())}</b>.`, action: "Sign in", code: true, check: codeCheck, onGo: () => $("#lgVerify").click() }));
      $("#lgSkip").onclick = () => finish(false);
      $("#lgTerms").onclick = () => { w.hidden = true; openLegal("terms"); const back = () => { w.hidden = false; $("#detailClose").removeEventListener("click", back); }; $("#detailClose").addEventListener("click", back); };
      $("#lgPrivacy").onclick = () => { w.hidden = true; openLegal("privacy"); const back = () => { w.hidden = false; $("#detailClose").removeEventListener("click", back); }; $("#detailClose").addEventListener("click", back); };
      // tapping the email link while this screen is open
      window.addEventListener("cf-auth-link", (e) => { if (!w.hidden && e.detail.ok) finish(true); });
    });
  }

  // ================================================================ offline hub
  async function offlineSummary() {
    let packs = [];
    try { packs = await idb.all(); } catch {}
    const info = campDB.info();
    return { packs, info, trips: packs.filter((p) => p.type === "trip").length, areas: packs.filter((p) => p.type === "area").length };
  }
  async function refreshOfflinePill() {
    const s = await offlineSummary();
    $("#offlinePill").classList.toggle("ready", s.packs.length > 0);
    const n = s.packs.length + mapsState.have.size;
    $("#offlinePill").classList.toggle("ready", n > 0);
    $("#offlinePill span").textContent = n ? `Offline · ${n}` : "Offline";
    if ($("#stOffline")) $("#stOffline").textContent = `${s.info ? `${s.info.count.toLocaleString("en-AU")} camps are always saved on your phone. ` : ""}${s.trips} trip${s.trips === 1 ? "" : "s"} and ${mapsState.have.size} state map${mapsState.have.size === 1 ? "" : "s"} downloaded.`;
  }
  async function openOffline(focus) {
    focus = typeof focus === "string" ? focus : stateMapAt(map.getCenter().lat, map.getCenter().lng)?.id;
    const s = await offlineSummary();
    if (nativeMaps) { mapsIndex().then(() => renderStateMaps(focus)); nativeMaps.postMessage({ cmd: "list" }); }
    const savedMaps = [...mapsState.have.keys()].map((id) => stateMapById(id)?.short).filter(Boolean);
    const built = s.info ? new Date(s.info.built).toLocaleDateString("en-AU", { day: "numeric", month: "short" }) : "";
    showDetail(`<div class="d-pad" style="padding-top:22px"><h2 class="d-title">Maps for no signal</h2><p class="d-kind">Get ready before you lose signal</p>
      <div class="off-status">
        <div><span class="ok">${icon("check", "ic e")}</span><span><b>${s.info ? s.info.count.toLocaleString("en-AU") : "All"} camps across Australia</b><small>Always on your phone, with fuel, water and dump points. Updated ${esc(built)}.</small></span></div>
        <div><span class="ok">${icon(s.trips ? "check" : "download", "ic e")}</span><span><b>${s.trips ? `${s.trips} trip${s.trips > 1 ? "s" : ""} downloaded` : "No trips downloaded yet"}</b><small>A downloaded trip keeps your route, turn-by-turn directions, camps and fuel stops.</small></span></div>
        <div id="smStatus"><span class="ok">${icon(savedMaps.length ? "check" : "download", "ic e")}</span><span><b>${savedMaps.length ? `Maps saved: ${savedMaps.join(", ")}` : "No state maps saved yet"}</b><small>The map itself (roads, 4WD tracks, towns, parks, lakes) so you can see where you are with no signal.</small></span></div>
      </div>
      <h3 class="h2">Download a state</h3>
      ${nativeMaps ? `<p class="help">Everything for the state: its map, plus the camps, caravan parks, fuel, water and dump points that are already on your phone.</p><ul class="list sm-list" id="stateMaps"><li class="empty">Loading…</li></ul>`
        : `<p class="help">State map downloads work in the Camp Finder iPhone app.</p>`}
      <div class="off-actions">
        ${plan ? `<button class="cta" type="button" id="offTrip">${icon("download")}Download this trip: ${esc(short(plan.from.name))} to ${esc(short(plan.to.name))}</button>` : `<p class="help">Plan a trip, then come back here to download its directions too.</p>`}
      </div>
      <h3 class="h2">Your downloads</h3>
      <ul class="list" id="offList"></ul>
      <p class="caveat">With no signal the app switches to your downloaded state maps by itself. Without one, the map shows only places you've already looked at. Google photos need signal. Camp details, downloaded directions and your journey recording all work offline. Map data © OpenStreetMap contributors.</p>
    </div>`);
    const list = $("#offList");
    const packs = s.packs.sort((a, b) => b.created.localeCompare(a.created));
    list.innerHTML = packs.length ? packs.map((p) => `<li class="trip-item"><b>${esc(p.name)}</b><span class="help">${p.type === "trip" ? "Trip" : "Area"} · ${p.camps.length} camps · ${sizeOf(p)}</span><span class="row">${p.type === "trip" ? `<button class="btn" data-open-pack="${esc(p.id)}" type="button">Open</button>` : `<button class="btn" data-show-pack="${esc(p.id)}" type="button">Show</button>`}<button class="icon-btn" data-del-pack="${esc(p.id)}" type="button" aria-label="Delete download">${icon("close")}</button></span></li>`).join("") : `<li class="empty">Nothing downloaded yet.</li>`;
    list.addEventListener("click", (e) => { const b = e.target.closest("[data-open-pack],[data-show-pack],[data-del-pack]"); if (!b) return; const ul = $("#offlinePacks"); ul.innerHTML = list.innerHTML; ul.querySelector(`[${[...b.attributes].find((a) => a.name.startsWith("data-")).name}="${CSS.escape(Object.values(b.dataset)[0])}"]`)?.click(); setTimeout(() => { refreshOfflinePill(); if (!$("#detail").hidden && $("#offList")) openOffline(); }, 300); });
    $("#offTrip")?.addEventListener("click", async (e) => { e.currentTarget.disabled = true; e.currentTarget.innerHTML = `<span class="spinner"></span>Downloading directions and camps`; await saveTripOffline(); refreshOfflinePill(); openOffline(); });
    $("#stateMaps")?.addEventListener("click", stateMapAction);
    renderStateMaps(focus);
  }
  $("#offlinePill").addEventListener("click", openOffline);
  refreshOfflinePill();

  function openHelp() {
    showDetail(`<div class="d-pad" style="padding-top:22px"><h2 class="d-title">How to use Camp Finder</h2><p class="d-kind">Four easy steps</p>
      <ol class="help-list">
        <li><div><b>Type where you're starting and where you're going</b>Start typing a town and tap it in the list. Or tap "Use my location".</div></li>
        <li><div><b>Choose how many nights</b>Tap Options to say what you're travelling with (tent, caravan, motorhome and so on), where you like to stay and what you must have.</div></li>
        <li><div><b>Tap the big yellow "Find camps" button</b>You'll get one camp for each night. Not keen on one? Tap Change to pick another camp near it or stay an extra night.</div></li>
        <li><div><b>Tap "Start journey" when you leave</b>The next turn shows at the top. Tap ⋯ for water, a dump point or fuel ahead, or to share where you are with family.</div></li>
      </ol>
      <p class="help" style="margin-top:14px">Tap any camp to see photos and Navigate. The Map tab shows the camps around you, and "Camp tonight" finds one you can reach before dark. Your saved trips, family sharing and settings are under Me.</p>
      <button class="cta" type="button" id="helpTour" style="width:100%;margin-top:14px">▶ Watch the tutorial</button>
      <button class="btn" type="button" id="helpMode" style="width:100%;margin-top:8px;justify-content:center">${settings.simple ? "Go back to standard text size" : "Make text and buttons bigger"}</button>
      <button class="btn line" type="button" id="helpFb" style="width:100%;margin-top:8px;justify-content:center">${icon("chat", "ic e")} Send feedback</button>
    </div>`);
    $("#helpTour").addEventListener("click", () => { closeDetail(); window.CFTour?.open(); });
    $("#helpMode").addEventListener("click", () => { settings.simple = !settings.simple; saveSettings(); applyMode(); closeDetail(); toast(settings.simple ? "Bigger text and buttons on" : "Standard text size"); });
    $("#helpFb").addEventListener("click", () => openFeedback());
  }
  $("#helpBtn").addEventListener("click", openHelp);

  // ---- Send feedback (goes to the feedback table in Supabase, with what phone and app it came from)
  const FB_KINDS = [["bug", "Something's broken"], ["camp", "Camp info is wrong"], ["idea", "Idea"], ["other", "Other"]];
  function openFeedback(kind = "bug", prefill = "") {
    const C = window.CFCloud;
    showDetail(`<div class="d-pad" style="padding-top:22px"><h2 class="d-title">Send feedback</h2><p class="d-kind">It goes straight to the person who builds Camp Finder.</p>
      <form id="fbForm" class="fb-form">
        <div class="fb-kinds" role="radiogroup" aria-label="What is it about?">${FB_KINDS.map(([k, l]) => `<label class="pill"><input type="radio" name="fbk" value="${k}" ${k === kind ? "checked" : ""}><span>${l}</span></label>`).join("")}</div>
        <label class="sr" for="fbText">Your feedback</label>
        <textarea id="fbText" rows="6" maxlength="4000" required placeholder="What happened, or what would make the app better?">${esc(prefill)}</textarea>
        <label class="field-lab" for="fbContact">Email, if you'd like a reply (optional)</label>
        <input id="fbContact" type="email" autocomplete="email" maxlength="200" value="${esc(C?.email?.() || "")}">
        <p class="help">We'll also send your app version, phone type and app settings, like your vehicle, to help fix things. Never your location. <a href="https://gonelappin.au/privacy.html" data-legal="privacy">Privacy policy</a></p>
        <button class="cta" type="submit" style="width:100%">Send</button>
        <p class="msg" id="fbMsg" role="status"></p>
      </form></div>`);
    $("#fbForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const text = $("#fbText").value.trim(); if (!text) { $("#fbMsg").textContent = "Type your feedback first."; $("#fbText").focus(); return; }
      const btn = e.target.querySelector("button[type=submit]"); btn.disabled = true; btn.textContent = "Sending…";
      const device = { ua: navigator.userAgent.slice(0, 300), screen: `${screen.width}x${screen.height}@${devicePixelRatio}`, native: !!window.webkit?.messageHandlers?.journey, simple: !!settings.simple, rig: prefs.rig, car: [settings.make, settings.model].filter(Boolean).join(" "), online: navigator.onLine, view, data: campDB.info()?.built || "", lang: navigator.language };
      try {
        if (!C?.enabled || !C.sendFeedback) throw new Error("off");
        await C.sendFeedback(text, $("#fbContact").value.trim(), $("input[name=fbk]:checked")?.value || "other", device);
        closeDetail(); toast("Thanks! Feedback sent.");
      } catch {
        // no signal: fall back to an email
        const body = `${text}\n\n---\n${Object.entries(device).map(([k, v]) => `${k}: ${v}`).join("\n")}`;
        $("#fbMsg").innerHTML = `Couldn't send right now. <a href="mailto:hello@gonelappin.au?subject=${encodeURIComponent("Camp Finder feedback")}&body=${encodeURIComponent(body)}">Email it instead</a>.`;
        btn.disabled = false; btn.textContent = "Try again";
      }
    });
  }

  function openLegal(kind) {
    const L = window.CF_LEGAL; if (!L || !L[kind]) return;
    showDetail(`<div class="d-pad legal" style="padding-top:22px"><h2 class="d-title">${esc(L.titles?.[kind] || "Legal")}</h2><p class="d-kind">Last updated ${esc(L.updated)}</p>${L[kind]}</div>`);
    focusDetail();
  }
  // links from one legal page to another open in the app, not the browser
  document.addEventListener("click", (e) => { const a = e.target.closest("[data-legal]"); if (a && window.CF_LEGAL?.[a.dataset.legal]) { e.preventDefault(); openLegal(a.dataset.legal); } });

  // ---- settings screen
  function fillMakes(sel, make) {
    sel.innerHTML = `<option value="">Choose make</option>` + Object.keys(VEH).map((m) => `<option ${m === make ? "selected" : ""}>${esc(m)}</option>`).join("");
  }
  function fillModels(sel, make, model) {
    const list = VEH[make] || [];
    sel.innerHTML = list.length ? list.map(([n]) => `<option ${n === model ? "selected" : ""}>${esc(n)}</option>`).join("") : `<option value="">Model</option>`;
    sel.disabled = !list.length;
  }
  function pickVehicle(make, model) {
    const v = (VEH[make] || []).find((x) => x[0] === model) || (VEH[make] || [])[0];
    settings.make = make; settings.model = v ? v[0] : "";
    if (v) { settings.fuel = v[1]; settings.use = v[2]; settings.tank = v[3]; }
    saveSettings(); paintCars();
  }
  function renderSettings() {
    fillMakes($("#stMake"), settings.make); fillModels($("#stModel"), settings.make, settings.model);
    $("#stFuel").value = settings.fuel; $("#stUse").value = settings.use; $("#stTank").value = settings.tank;
    $("#stPrice").value = settings.prices[settings.fuel]; $("#stTow").value = settings.tow; $("#stTowOut").textContent = `+${settings.tow}%`;
    $("#stCamp").value = settings.campUnknown; $("#stDaily").value = settings.daily || ""; $("#stMaxKm").value = settings.maxKm;
    $("#stHeight").value = settings.height || RIG_HEIGHT[prefs.rig] || ""; $("#stLength").value = settings.length || "";
    $("#stDog").checked = !!settings.dog; $("#stCampAlerts").checked = !!settings.campAlerts;
    $("#stWelcomeEvery").checked = !!settings.welcomeAlways;
    $("#stAnim").checked = settings.anim; $("#stFollow").checked = settings.follow; $("#stSat").checked = settings.sat;
    const C = window.CFCloud;
    const info = campDB.info();
    $("#stData").textContent = info ? `Camp database: ${info.count.toLocaleString("en-AU")} camps, updated ${new Date(info.built).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" })}. Updates download automatically each week.` : "";
    $("#stPrices").textContent = `Price guide for camps and stays updated ${priceDate()}. Fuel prices come live from the state government price schemes and Google Maps where available.`;
    renderVehicleSummary();
  }
  function renderVehicleSummary() {
    const per100 = settings.use * fuelPrice();
    const rng = rangeKm("tent"), rngTow = rangeKm("caravan");
    $("#stSummary").innerHTML = `<div><b>${money(per100)}</b><span>per 100 km</span></div><div><b>${isFinite(rng) ? Math.round(rng).toLocaleString("en-AU") + " km" : "—"}</b><span>range</span></div><div><b>${isFinite(rngTow) ? Math.round(rngTow).toLocaleString("en-AU") + " km" : "—"}</b><span>range towing</span></div>`;
  }
  (() => {
    const num = (id, key, min, max) => $(id).addEventListener("change", (e) => { const v = parseFloat(e.target.value); if (isFinite(v)) settings[key] = Math.max(min, Math.min(max, v)); saveSettings(); renderVehicleSummary(); });
    $("#stMake").addEventListener("change", (e) => { pickVehicle(e.target.value, ""); renderSettings(); toast(settings.model ? `${settings.model}: ${settings.use} L/100 km` : "Vehicle cleared"); });
    $("#stModel").addEventListener("change", (e) => { pickVehicle(settings.make, e.target.value); renderSettings(); });
    $("#stFuel").addEventListener("change", (e) => { settings.fuel = e.target.value; saveSettings(); renderSettings(); });
    num("#stUse", "use", 3, 40); num("#stTank", "tank", 20, 400);
    num("#stCamp", "campUnknown", 0, 300); num("#stDaily", "daily", 0, 2000); num("#stMaxKm", "maxKm", 100, 1500);
    $("#stPrice").addEventListener("change", (e) => { const v = parseFloat(e.target.value); if (isFinite(v) && v > 0) settings.prices[settings.fuel] = Math.min(5, v); saveSettings(); renderVehicleSummary(); });
    $("#stTow").addEventListener("input", (e) => { settings.tow = +e.target.value; $("#stTowOut").textContent = `+${settings.tow}%`; saveSettings(); renderVehicleSummary(); });
    $("#stAnim").addEventListener("change", (e) => { settings.anim = e.target.checked; saveSettings(); applyMotion(); });
    $("#stFollow").addEventListener("change", (e) => { settings.follow = e.target.checked; saveSettings(); if (settings.follow) locate(() => setFollow(true)); else setFollow(false); });
    $("#stSat").addEventListener("change", (e) => { settings.sat = e.target.checked; saveSettings(); setMapMode(settings.sat ? "sat" : "map"); });
    $("#stWelcome").addEventListener("click", () => showWelcome());
    $("#stTowCheck")?.addEventListener("click", () => setView("tow"));
    num("#stHeight", "height", 1.5, 4.6); num("#stLength", "length", 3, 30);
    $("#stDog").addEventListener("change", (e) => { settings.dog = e.target.checked; saveSettings(); toast(settings.dog ? "Dog mode on: plan a trip to see dog-friendly camps" : "Dog mode off"); });
    $("#stCampAlerts").addEventListener("change", (e) => { settings.campAlerts = e.target.checked; saveSettings(); });
    $("#stWelcomeEvery").addEventListener("change", (e) => { settings.welcomeAlways = e.target.checked; saveSettings(); });
    $("#stRedeem").addEventListener("click", (e) => redeemCode(e.currentTarget.querySelector("b")));
    $("#stPro").addEventListener("click", async () => {
      if (!isPro()) return showPaywall();
      if (pro.forever) return toast("You have Camp Finder Pro forever. Thanks!", 3000);
      if (nativeStore) { try { setPro(await nativeStore({ op: "manage" }, 300000)); } catch { /* closed */ } }
    });
    paintPro();
    $("#stTerms").addEventListener("click", () => openLegal("terms"));
    $("#stPrivacy").addEventListener("click", () => openLegal("privacy"));
    $("#stCookies")?.addEventListener("click", () => openLegal("cookies"));
    $("#stRefunds")?.addEventListener("click", () => openLegal("refunds"));
    $("#stCredits")?.addEventListener("click", () => openLegal("credits"));
    const B = window.CF_LEGAL?.business;
    if (B && $("#stBiz")) $("#stBiz").innerHTML = `Camp Finder is made by ${esc(B.owner)}, ABN ${esc(B.abn)}, ${esc(B.town.replace(/, Australia$/, ""))}. <a href="mailto:${esc(B.email)}">${esc(B.email)}</a> · <a href="tel:+61${B.phone.replace(/\D/g, "").slice(1)}">${esc(B.phone)}</a>`;
  })();
  if (settings.sat || prefs.mapMode === "sat") setMapMode("sat");
  if (store.get("cf-loc-ok", false)) { startTracking(); if (settings.follow) setFollow(true); }

  // ---- Me: one labelled list for everything that's yours, plus the settings
  function renderMe() {
    const C = window.CFCloud, cloud = !!C?.enabled, signed = cloud && C.signedIn();
    $("#meAcctName").textContent = !cloud ? "Your account" : signed ? (C.email() || "Signed in") : "Not signed in";
    $("#meAcctSub").textContent = !cloud ? "Everything is kept on this phone" : signed ? "Account, privacy and terms" : "Keep your trips on every device";
    $("#meAcctGo").hidden = signed || !cloud;
    const trips = store.get("cf-trips", []).length, camps = store.get("cf-camps", []).length;
    $("#meSavedN").textContent = [trips && `${trips} trip${trips > 1 ? "s" : ""}`, camps && `${camps} camp${camps > 1 ? "s" : ""}`].filter(Boolean).join(", ");
    const earned = (badgeState.list || []).filter((b) => b.earned).length;
    $("#meBadgeN").textContent = earned ? `${earned} badge${earned > 1 ? "s" : ""} earned` : "";
    $("#meFamN").textContent = famMe ? (famMe.paused ? "Paused" : "On: family can see you") : "Off";
    const car = settings.model ? `${settings.make === "Other" ? "" : settings.make + " "}${settings.model}` : "";
    $("#meCarN").textContent = [car, rigLabel(prefs.rig)].filter(Boolean).join(", ");
    $("#meBig").checked = !!settings.simple;
    if ($("#meTowN")) $("#meTowN").textContent = window.CFTow ? window.CFTow.summary() : "";
    try { const m = [...mapsState.have.keys()].map((id) => stateMapById(id)?.short).filter(Boolean); $("#meOffN").textContent = m.length ? `${m.join(", ")} saved` : ""; } catch { /* maps not listed yet */ }
    paintPro();
  }
  $("#view-me").addEventListener("click", (e) => {
    const r = e.target.closest("[data-me]"); if (!r) return;
    const k = r.dataset.me;
    if (k === "saved" || k === "journal" || k === "family") { setView("saved"); setSeg(k); }
    else if (k === "offline") openOffline();
    else if (k === "settings") setView("settings");
    else if (k === "tow") setView("tow");
    else if (k === "account") setView("account");
    else if (k === "help") openHelp();
    // drive, pro and redeem keep the handlers they had as Settings cards
  });
  $("#meAcct").addEventListener("click", () => { setView("account"); if (window.CFCloud?.enabled && !window.CFCloud.signedIn()) setTimeout(() => $("#acctEmail")?.focus(), 300); });
  $("#meBig").addEventListener("change", (e) => { settings.simple = e.target.checked; saveSettings(); applyMode(); toast(settings.simple ? "Bigger text and buttons on" : "Standard text size"); });

  // ---- sliding tab indicator
  function moveInk() {
    const on = $(".tabbtn.is-on"), ink = $("#tabInk"); if (!on || !ink) return;
    const r = on.getBoundingClientRect(), pr = on.parentElement.getBoundingClientRect();
    ink.style.setProperty("--x", `${r.left - pr.left + r.width / 2 - 17}px`);
  }
  window.addEventListener("resize", moveInk); setTimeout(moveInk, 50);

  // ---- opening animation, then the welcome screens, every time the app opens
  async function playIntro(first) {
    const sp = $("#splash"); if (!sp) return;
    if (!first) { sp.classList.remove("gone", "out"); void sp.offsetWidth; sp.querySelectorAll("animateMotion").forEach((a) => a.beginElement?.()); }
    const placeHole = () => { const e = $("#spEnd")?.getBoundingClientRect(); if (e && e.width) { sp.style.setProperty("--ox", `${e.left + e.width / 2}px`); sp.style.setProperty("--oy", `${e.top + e.height / 2}px`); } };
    const started = performance.now();
    let skipped = false;
    sp.addEventListener("click", () => (skipped = true), { once: true });
    const minShow = animOn() ? 3700 : 400;
    while (!skipped && performance.now() - started < minShow) await sleep(60);
    await Promise.race([campDB.ready(), sleep(1500)]);
    placeHole(); sp.classList.add("out");
    await sleep(animOn() ? 880 : 0);
    sp.classList.add("gone");
    moveInk(); fixMapSize();
    if (first) { await showLogin(); fixMapSize(); }
    if (settings.welcomeAlways || !hasCar()) showWelcome();   // keeps coming back until you've picked your car
    else if (first && window.CFTour && !CFTour.seen()) CFTour.open({ onDone: () => fixMapSize() });
  }
  // Each time the app opens: centre on where you are, about 300 km around (not while a trip or a drive is on screen)
  async function centreOnMe(ask) {
    if (!navigator.geolocation || (!ask && !store.get("cf-loc-ok", false))) return;
    if (journey || (plan && !$("#results").hidden) || view !== "plan") return;
    const pos = await new Promise((res) => {
      const t = setTimeout(() => res(null), 20000);
      navigator.geolocation.getCurrentPosition((p) => { clearTimeout(t); res(p); }, () => { clearTimeout(t); res(null); }, { enableHighAccuracy: false, timeout: 18000, maximumAge: 10 * 60000 });
    });
    if (!pos) return;
    onPosition(pos); store.set("cf-loc-ok", true); startTracking();
    if (!inAustralia(me) || journey || (plan && !$("#results").hidden) || view !== "plan") return;
    homeAt = { ...me }; userMovedMap = false;
    showAt(homeAt, HOME_ZOOM);
  }
  const centreSoon = centreOnMe(false);   // starts during the opening animation if location is already allowed
  playIntro(true).then(async () => { await centreSoon; if (!homeAt && !journey) centreOnMe(true); if (journey) setTimeout(askJourney, 400); });
  // iPhones keep apps open in the background, so replay the intro when you come back after a while
  let hiddenAt = 0;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    if (hiddenAt && Date.now() - hiddenAt > 3 * 60 * 1000 && $("#welcome").hidden) { playIntro(false); centreOnMe(false); }
    if (hiddenAt && journey && Date.now() - hiddenAt > 2 * 3600 * 1000) setTimeout(askJourney, 900);   // back after a long break
  });

  const hasCar = () => !!(settings.make && (settings.model || settings.make === "Other"));
  function showWelcome() {
    const w = $("#welcome"), track = $("#wlTrack"), slides = $$(".wl-slide", w), dots = $$("#wlDots i");
    w.classList.remove("out"); w.hidden = false; track.scrollLeft = 0;
    $("#wlRigs").innerHTML = RIGS.map((r) => `<label><input type="radio" name="wlRig" value="${r.id}" ${r.id === prefs.rig ? "checked" : ""}><span>${icon(r.id)}${r.label.replace("&shy;", "")}</span></label>`).join("");
    $("#wlRigs").onchange = (e) => {
      prefs.rig = e.target.value; store.set("cf-prefs", prefs); paintCars();
      const f = $(`input[name=rig][value="${prefs.rig}"]`); if (f) f.checked = true;
      $(".ar-rig use").setAttribute("href", `#i-${prefs.rig}`);
    };
    $(".ar-rig use").setAttribute("href", `#i-${prefs.rig}`);
    fillMakes($("#wlMake"), settings.make); fillModels($("#wlModel"), settings.make, settings.model);
    $("#wlMake").onchange = (e) => { pickVehicle(e.target.value, ""); fillModels($("#wlModel"), settings.make, settings.model); };
    $("#wlModel").onchange = (e) => { pickVehicle(settings.make, e.target.value); paintWlFuel(); };
    const paintWlFuel = () => {
      const r = $(`#wlFuel input[value="${settings.fuel}"]`); if (r) r.checked = true;
      $("#wlUse").value = settings.use;
    };
    paintWlFuel();
    $("#wlMake").addEventListener("change", paintWlFuel);
    $("#wlFuel").onchange = (e) => { settings.fuel = e.target.value; saveSettings(); };
    const setUse = (v) => { v = Math.round(Math.min(40, Math.max(3, v)) * 10) / 10; if (!isFinite(v)) return; settings.use = v; $("#wlUse").value = v; saveSettings(); };
    $("#wlUse").onchange = (e) => setUse(parseFloat(e.target.value));
    $("#wlUseDn").onclick = () => setUse((+settings.use || 10) - 0.5);
    $("#wlUseUp").onclick = () => setUse((+settings.use || 10) + 0.5);
    const wm = $(`#wlMode input[value="${settings.simple ? "simple" : "full"}"]`); if (wm) wm.checked = true;
    $("#wlMode").onchange = (e) => { settings.simple = e.target.value === "simple"; saveSettings(); applyMode(); };
    const at = () => Math.round(track.scrollLeft / track.clientWidth);
    const mark = () => {
      const i = at();
      dots.forEach((d, k) => d.classList.toggle("on", k === i));
      $("#wlNext").textContent = i === slides.length - 1 ? "Let's go" : "Next";
      const s = slides[i];
      if (s && !s.classList.contains("seen")) {
        s.classList.add("seen");
        $$("[data-count]", s).forEach((el) => countUp(el, +el.dataset.count, (v) => Math.round(v).toLocaleString("en-AU")));
      }
    };
    slides.forEach((s) => s.classList.remove("seen"));
    // the real number of camps on this phone (the weekly update changes it), or no number at all
    const cnt = $(".am-count b"), n = campDB.info()?.count;
    if (cnt) { if (n) cnt.dataset.count = n; cnt.closest(".am-count").hidden = !n; }
    track.onscroll = () => { clearTimeout(track._t); track._t = setTimeout(mark, 60); };
    setTimeout(mark, 30);
    const done = async () => {
      store.set("cf-welcomed", true);
      w.classList.add("out"); await sleep(animOn() ? 560 : 0); w.hidden = true;
      if (plan) showPlan(); else fixMapSize();
      if (window.CFTour && !CFTour.seen()) CFTour.open({ onDone: () => fixMapSize() });   // the tutorial, once, after setup
    };
    $("#wlNext").onclick = () => { const i = at(); if (i >= slides.length - 1) return done(); track.scrollTo({ left: (i + 1) * track.clientWidth, behavior: animOn() ? "smooth" : "auto" }); };
    $("#wlSkip").onclick = done;
  }

  // ---- Google rating and reviews (shown with photos when the Google key is switched on)
  function renderGoogleRating(c, place) {
    if (place?.uri && $("#learnMore")) $("#learnMore").href = place.uri;
    const box = $("#rateBox"); if (!box || !place || !place.rating || $("#gRate")) return;
    const revs = (place.reviews || []).filter((r) => r.text?.text).slice(0, 5);
    box.insertAdjacentHTML("beforeend", `<div class="g-rate" id="gRate">
      <div class="rate-sum"><span class="stars-sm" role="img" aria-label="Rated ${place.rating.toFixed(1)} out of 5 on Google">${starsHtml(place.rating)}</span><b>${place.rating.toFixed(1)}</b><span class="help">on Google · ${place.count.toLocaleString("en-AU")} review${place.count === 1 ? "" : "s"}</span></div>
      ${revs.length ? `<ul class="reviews">${revs.map((r) => `<li><div class="rv-head"><span class="stars-sm" role="img" aria-label="${r.rating || 0} out of 5 stars">${starsHtml(r.rating || 0)}</span><b>${esc(r.authorAttribution?.displayName || "Google user")}</b><span class="help">${esc(r.relativePublishTimeDescription || "")}</span></div><p>${esc(r.text.text.length > 420 ? r.text.text.slice(0, 420) + "…" : r.text.text)}</p></li>`).join("")}</ul>` : ""}
      <p class="g-attr">Reviews from Google${place.uri ? ` · <a href="${esc(place.uri)}" target="_blank" rel="noopener">See all on Google Maps</a>` : ""}</p>
    </div>`);
  }

  // ---- While the sign-in screen, the welcome screens, the tutorial or a question popup is up, what's behind it
  // can't be reached with the keyboard or VoiceOver (Tab used to go from the sign-in card into the map behind it)
  function coverSync() {
    const app = $("#app"); if (!app) return;
    const shown = (el) => !!el && !el.hidden;
    app.inert = ["#login", "#welcome", "#tour"].some((q) => shown(document.querySelector(q)));
    const pop = ["#askPop", "#badgePop"].map((q) => $(q)).find(shown);
    for (const c of app.children) c.inert = !!pop && c !== pop;
  }
  (() => {
    const watch = (el) => el && new MutationObserver(coverSync).observe(el, { attributes: true, attributeFilter: ["hidden"] });
    ["#login", "#welcome", "#askPop", "#badgePop"].forEach((q) => watch($(q)));
    // the tutorial is built the first time it opens
    new MutationObserver(() => { const t = document.querySelector("#tour"); if (t && !t.dataset.watched) { t.dataset.watched = "1"; watch(t); coverSync(); } }).observe(document.body, { childList: true });
    coverSync();
  })();
  window.__cf = { campDB, settings, fuelFor, campFee, campsAlong, nightQuality, goodCamp, openUtil, parseCoords, normalise, rigOK, has, score, stepText, makePlan, buildLine, project, sample, parseElements, enrich };
})();

/* Tow weight check: is the car and caravan (or camper trailer) within its weight limits?
 * Everything stays on the phone (localStorage "cf-tow"). Free for everyone: it's a safety check.
 * CFTow.mount(el)  draws the page into el (once) and keeps the result live as numbers are typed
 * CFTow.summary()  short line for the Me tab: "Not set up", "All within limits", "1 over the limit"... */
(() => {
  const I = (n) => `<svg class="ic e" aria-hidden="true"><use href="#i-${n}"/></svg>`;
  const KEY = "cf-tow";
  const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } };
  const save = (d) => { try { localStorage.setItem(KEY, JSON.stringify(d)); } catch { /* storage full */ } };
  const kg = (v) => `${Math.round(v).toLocaleString("en-AU")} kg`;
  const pos = (v) => (isFinite(v) && v > 0 ? v : null);

  // [key, label, where to find it]
  const CAR = [
    ["gvm", "GVM (kg)", "Most the car can weigh, loaded"],
    ["gcm", "GCM (kg)", "Most the car and van can weigh together"],
    ["towCap", "Towing capacity (kg)", "Braked, from the owner's manual"],
    ["tbm", "Towball limit (kg)", "Lower of the car's and the towbar's"],
  ];
  const CAR_W = [
    ["kerb", "Kerb weight (kg)", "Empty car with a full tank"],
    ["carLoad", "People and gear (kg)", "Passengers, bar work, drawers, fridge, gear"],
  ];
  const VAN = [
    ["atm", "ATM (kg)", "Most the van can weigh, loaded"],
    ["gtm", "GTM (kg)", "Most on the van's wheels (optional)"],
  ];
  const VAN_W = [
    ["tare", "Tare (kg)", "Empty van, from its plate"],
    ["vanLoad", "What's packed in (kg)", "Water, gas, food, clothes, gear"],
  ];

  function work(d) {
    const n = (k) => pos(parseFloat(d[k]));
    const carW = n("carWeighed") || (n("kerb") ? n("kerb") + (n("carLoad") || 0) : null);
    const vanW = n("vanWeighed") || (n("tare") ? n("tare") + (n("vanLoad") || 0) : null);
    const ballMeasured = n("ball");
    const ballW = ballMeasured || (vanW ? Math.round(vanW * 0.1) : null);
    const est = { car: !n("carWeighed") && !!carW, van: !n("vanWeighed") && !!vanW, ball: !ballMeasured && !!ballW };
    const checks = [];
    const add = (title, actual, limit, need, what) => {
      if (!actual || !limit) { checks.push({ title, state: "skip", need }); return; }
      const spare = limit - actual, pct = actual / limit;
      const state = spare < 0 ? "bad" : pct > 0.95 ? "warn" : "ok";
      checks.push({ title, state, actual, limit, spare, what });
    };
    add("Caravan vs its ATM", vanW, n("atm"), "the van's ATM and its weight", "The loaded van");
    add("Caravan vs what your car can tow", vanW, n("towCap"), "your towing capacity and the van's weight", "The loaded van");
    add("Ball weight vs your towball limit", ballW, n("tbm"), "your towball limit and the van's weight", "Ball weight");
    add("Car vs its GVM, with the van hitched", carW && ballW ? carW + ballW : null, n("gvm"), "the car's GVM and its weight", "The car plus ball weight");
    add("Car and caravan vs GCM", carW && vanW ? carW + vanW : null, n("gcm"), "the GCM and both weights", "Car and van together");
    if (n("gtm")) add("Weight on the van's wheels vs its GTM", vanW && ballW ? vanW - ballW : null, n("gtm"), "the van's weight", "On the van's wheels");
    // ball weight as a share of the van: only meaningful when it was measured
    let share = null;
    if (ballMeasured && vanW) {
      const p = (ballMeasured / vanW) * 100;
      share = { pct: p, state: p < 7 ? "warn" : p > 15 ? "warn" : "ok" };
    }
    return { carW, vanW, ballW, est, checks, share };
  }

  function summary() {
    const d = load(), r = work(d);
    const done = r.checks.filter((c) => c.state !== "skip");
    if (!done.length) return "Not set up";
    const over = done.filter((c) => c.state === "bad").length;
    if (over) return `${over} over the limit`;
    if (done.some((c) => c.state === "warn")) return "Close to a limit";
    return "All within limits";
  }

  const field = (d, [k, label, hint]) =>
    `<label>${label}<input type="number" inputmode="numeric" min="0" max="20000" step="1" data-tow="${k}" value="${d[k] ?? ""}"><small class="tow-hint">${hint}</small></label>`;
  const rows = (d, list) => {
    let h = "";
    for (let i = 0; i < list.length; i += 2) h += `<div class="set-row two">${field(d, list[i])}${list[i + 1] ? field(d, list[i + 1]) : ""}</div>`;
    return h;
  };

  function resultHtml(r) {
    const done = r.checks.filter((c) => c.state !== "skip");
    const skip = r.checks.filter((c) => c.state === "skip");
    if (!done.length) return `<p class="help">Fill in your limits and weights above and the check appears here. Start with what's on the plates.</p>`;
    const over = done.filter((c) => c.state === "bad").length, close = done.filter((c) => c.state === "warn").length;
    const head = over
      ? `<li class="fuel-check bad"><span class="fck-ic">${I("alert")}</span><div><b>${over === 1 ? "One limit is" : `${over} limits are`} over</b><p>Take weight out before you tow, and check it again at a weighbridge.</p></div></li>`
      : close
        ? `<li class="fuel-check warn"><span class="fck-ic">${I("scale")}</span><div><b>Within limits, but close</b><p>Leave some room for water, firewood and shopping picked up on the way.</p></div></li>`
        : `<li class="fuel-check ok"><span class="fck-ic">${I("check")}</span><div><b>All within limits</b><p>${done.length} of ${r.checks.length} checks done${skip.length ? ". Add the missing numbers to finish the rest" : ""}.</p></div></li>`;
    const lines = done.map((c) => {
      const ic = I(c.state === "bad" ? "cross" : c.state === "warn" ? "alert" : "check");
      const tail = c.spare < 0 ? `<b class="tow-over">${kg(-c.spare)} over</b>` : `${kg(c.spare)} to spare`;
      return `<li class="tow-line ${c.state}"><span aria-hidden="true">${ic}</span><div><b>${c.title}</b><small>${c.what} ${kg(c.actual)}, limit ${kg(c.limit)}. ${tail}</small></div></li>`;
    }).join("");
    const todo = skip.map((c) => `<li class="tow-line skip"><span aria-hidden="true">○</span><div><b>${c.title}</b><small>Add ${c.need} to check this.</small></div></li>`).join("");
    let notes = "";
    if (r.share) notes += `<p class="help">Ball weight is ${r.share.pct.toFixed(1)}% of the van's weight.${r.share.pct < 7 ? " Under about 7% can make a van sway, so move some weight forward." : r.share.pct > 15 ? " That's high, so check the car isn't nose-up and the rear isn't overloaded." : " That's in the usual 8 to 12% range many caravan makers aim for."}</p>`;
    const est = [r.est.car && "the car's weight", r.est.van && "the van's weight", r.est.ball && "the ball weight (10% of the van)"].filter(Boolean);
    if (est.length) notes += `<p class="help">These are estimates: ${est.join(", ")}. A weighbridge gives you the real numbers.</p>`;
    return `<ul class="tow-res">${head}${lines}${todo}</ul>${notes}`;
  }

  function mount(el) {
    if (!el) return;
    const d = load();
    el.innerHTML = `
      <p class="help" style="margin-top:4px">Check your car and van are within their legal weight limits before you head off. Everything stays on this phone.</p>
      <div class="set-card"><h2 class="set-h"><span class="sf-ic">${I("car")}</span>Your car's limits</h2>${rows(d, CAR)}
        <p class="help">GVM and GCM are on the car's compliance or tyre placard, or in the owner's manual. Towing capacity and towball limit are in the owner's manual.</p></div>
      <div class="set-card"><h2 class="set-h"><span class="sf-ic">${I("caravan")}</span>Your caravan's limits</h2>${rows(d, VAN)}
        <p class="help">ATM, GTM and Tare are on the van's compliance plate, usually on the A-frame or beside the door.</p></div>
      <div class="set-card"><h2 class="set-h"><span class="sf-ic">${I("scale")}</span>What they weigh loaded</h2>
        <p class="help">Best from a weighbridge, loaded as you travel. If you haven't weighed them, fill in the boxes underneath and we'll estimate.</p>
        <div class="set-row two">${field(d, ["carWeighed", "Car, weighed (kg)", "Loaded, van unhitched"])}${field(d, ["vanWeighed", "Caravan, weighed (kg)", "Whole van, loaded"])}</div>
        <div class="set-row">${field(d, ["ball", "Ball weight, measured (kg)", "From a towball scale. Leave blank to use 10%"])}</div>
        <details class="tow-est"><summary>Not weighed yet? Estimate it</summary>${rows(d, CAR_W)}${rows(d, VAN_W)}</details>
      </div>
      <h2 class="h2">Your check</h2>
      <div id="towResult" aria-live="polite"></div>
      <button class="btn line" type="button" id="towClear">Clear all the numbers</button>
      <p class="fine">A guide only. The plates and manuals for your car, towbar and caravan, and your state's road rules, have the final say.</p>`;
    const paint = () => { el.querySelector("#towResult").innerHTML = resultHtml(work(load())); };
    el.addEventListener("input", (e) => {
      const k = e.target.dataset?.tow; if (!k) return;
      const cur = load(); const v = e.target.value.trim();
      if (v === "") delete cur[k]; else cur[k] = Math.max(0, Math.min(20000, parseFloat(v) || 0));
      save(cur); paint();
    });
    // two taps to clear (the iPhone app shows no browser confirm boxes)
    const clr = el.querySelector("#towClear"); let armed = 0;
    clr.addEventListener("click", () => {
      if (Date.now() - armed > 4000) { armed = Date.now(); clr.textContent = "Tap again to clear them"; setTimeout(() => { if (armed && Date.now() - armed >= 4000) clr.textContent = "Clear all the numbers"; }, 4100); return; }
      armed = 0; clr.textContent = "Clear all the numbers";
      save({}); el.querySelectorAll("[data-tow]").forEach((i) => (i.value = "")); paint();
    });
    paint();
  }

  window.CFTow = { mount, summary, work };
})();

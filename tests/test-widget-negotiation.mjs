// Standalone behavior tests for the vendored widget: the mount, and the S5
// (cinatra#1221) parent↔iframe embed bridge at PROTOCOL 2 (cinatra#2674).
//
// Runs under plain `node tests/test-widget-negotiation.mjs` — no jsdom, no
// bundler, no Drupal. Exit code 0 = all pass, 1 = a failure.
//
// This is the Drupal MIRROR of the WordPress source harness
// (cinatra-ai/wordpress-plugin/tests/test-widget-negotiation.mjs). It differs
// ONLY in the CMS seams: the drupalSettings.cinatra config accessor and the
// node-native content context. The §12 bridge assertions are identical.
//
// WHAT PROTOCOL 2 CHANGED, AND THEREFORE WHAT THIS HARNESS NOW ASSERTS.
// Protocol 1's inbound envelope was a BOOTSTRAP and it carried the credential
// pair: this shell ran the hosted PKCE handshake through same-origin PHP relays,
// minted a `cit_` site token through a third, and posted both into the frame. So
// the old harness asserted DELIVERY — that the tokens were minted once and
// arrived in the bootstrap.
//
// Every one of those assertions is now inverted into an ABSENCE assertion. The
// frame acquires its own credential on the Cinatra origin; this shell sends ONE
// selector-only CONTEXT message and never obtains, holds, composes or forwards a
// bearer. Concretely, in one place:
//
//   MOUNT: the shell mounts unconditionally and makes NO network request AT ALL
//     — not a capability pre-flight, not a token mint, not an auth relay. There
//     is no login window and no login gate in front of the frame.
//
//   RETIRED ENDPOINTS: nothing is called, so the instance's 410 Gone answers on
//     `/api/widget-auth/{init,token}` are never even reached. A fetch double that
//     answers 410 to EVERYTHING changes no behaviour: the widget still mounts and
//     still sends its context message.
//
//   §12 BRIDGE: the iframe is sandboxed (with the popup grant the frame-owned
//     sign-in requires) and framed at /embed/assistant with disambiguators only;
//     on READY the parent posts ONE `cinatra.embed.context` at protocolVersion 2
//     to the EXACT Cinatra origin (never "*"), with NO `auth` field and NO
//     credential-shaped value anywhere in it; a protocol-1 READY is refused;
//     origin + source-window binding rejects a spoofed READY; one context per
//     frame; resize is CLAMPED; the uplink type set is closed (the retired
//     apply signal is dropped, cinatra#4847).
//
//   OUTBOUND CREDENTIAL REFUSAL: if the CMS context itself carries a
//     credential-shaped value (a node bundle that is really a `cwu_…`), the
//     message is NOT SENT AT ALL on either transport.
//
//   §12b PORT TRANSPORT (cinatra#1965/#1970): a READY that TRANSFERS a
//     MessagePort drives the CONTEXT message over the RETAINED port and services
//     uplinks on it; a window-delivered uplink is IGNORED in port mode;
//     `requirePort` refuses a port-less window downgrade.

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WIDGET_SRC = fs.readFileSync(
  path.join(__dirname, "..", "js", "cinatra-widget.js"),
  "utf8",
);

const INSTANCE_ORIGIN = "https://instance.example";
const ID_PATTERN = /^[A-Za-z0-9_-]{22,128}$/;
// The bearer prefixes the platform mints. Nothing carrying one of these may
// appear in an outbound payload, at any depth, in a key or a value.
const CREDENTIAL_TOKEN_RE = /(?:^|[^A-Za-z0-9])(?:cwu|cit|cnx)_/i;

let failures = 0;
function check(label, cond) {
  if (cond) {
    console.log(`  PASS  ${label}`);
  } else {
    console.log(`  FAIL  ${label}`);
    failures++;
  }
}

// Recursive credential-shape scan of an outbound payload — keys as well as
// values, arrays and nested objects alike. This is the harness's OWN
// implementation, deliberately not imported from the widget: a test that reused
// the widget's guard would pass even if that guard were broken.
// Mirrors the SENDER's semantics deliberately: an unknown answer is "yes". A
// scan that returned false at its depth bound would let an assertion that says
// "no credential anywhere, at any depth" pass while being false, which is the
// one thing an absence assertion must never do.
function carriesCredentialShape(value, depth = 0) {
  if (typeof value === "string") return CREDENTIAL_TOKEN_RE.test(value);
  if (value === null || typeof value !== "object") return false;
  if (depth >= 8) return true;
  if (Array.isArray(value)) return value.some((v) => carriesCredentialShape(v, depth + 1));
  if (Object.prototype.toString.call(value) !== "[object Object]") return true;
  for (const key of Object.keys(value)) {
    if (CREDENTIAL_TOKEN_RE.test(key)) return true;
    if (carriesCredentialShape(value[key], depth + 1)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Minimal DOM/window shim. Records attachShadow, the data-cinatra-mounted marker,
// the mounted iframe (sandbox attr + src + contentWindow), the frame window's
// postMessage sink (CONTEXT capture), and any event the widget dispatches on the
// document (which must never happen).
// ---------------------------------------------------------------------------
/** A Map-backed `localStorage`, enough for getItem/setItem/removeItem. */
function makeStorageStub(seed) {
  const map = new Map(Object.entries(seed || {}));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    _map: map,
  };
}

function makeEnv(fetchImpl, sharedRoot, captured) {
  let attachShadowCount = 0;
  let randCalls = 0;
  const messageListeners = [];   // window 'message' listeners (the bridge)
  const openedPopups = [];       // must stay EMPTY: this shell opens no window

  function makeStubEl(isRoot, tag) {
    const el = {
      _tag: tag || "div",
      style: {},
      dataset: {},
      shadowRoot: null,
      classList: { add() {}, remove() {}, contains() { return false; } },
      attributes: {},
      children: [],
      parentNode: null,
      _clickHandlers: [],
      _loadHandlers: [],
      set placeholder(v) {
        this._placeholder = v;
        if (captured) { captured.textarea = this; }
      },
      get placeholder() { return this._placeholder; },
      set className(v) {
        this._className = v;
        if (captured) { captured.byClass[v] = this; }
      },
      get className() { return this._className; },
      set textContent(v) { this._textContent = v; },
      get textContent() { return this._textContent; },
      setAttribute(k, v) {
        this.attributes[k] = v;
        if (captured && this._tag === "iframe" && k === "src") { captured.iframeSrc = v; }
      },
      getAttribute(k) { return this.attributes[k]; },
      appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
      removeChild(c) {
        const i = this.children.indexOf(c);
        if (i !== -1) this.children.splice(i, 1);
        c.parentNode = null;
        return c;
      },
      addEventListener(type, handler) {
        if (type === "click") {
          this._clickHandlers.push(handler);
          if (captured) { captured.clickHandlers.push(handler); }
        } else if (type === "load") {
          this._loadHandlers.push(handler);
        }
      },
      removeEventListener() {},
      querySelector() { return null; },
      attachShadow() {
        attachShadowCount++;
        const sh = makeStubEl(false);
        if (isRoot) { this.shadowRoot = sh; }
        return sh;
      },
      focus() {},
      getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
    };
    if ((tag || "div") === "iframe") {
      // The frame window: the bridge captures it as `frameWindow` and posts the
      // CONTEXT message to it (addressed to the Cinatra origin). Record every post.
      el.contentWindow = {
        postMessage(msg, targetOrigin) {
          if (captured) { captured.windowPosts.push({ msg, targetOrigin }); }
        },
      };
      if (captured) { captured.iframeEl = el; }
    }
    return el;
  }

  const rootEl = sharedRoot || makeStubEl(true);

  const documentStub = {
    getElementById(id) { return id === "cinatra-root" ? rootEl : null; },
    createElement(tag) { return makeStubEl(false, tag); },
    createElementNS() { return makeStubEl(false, "svg"); },
    querySelector() { return null; },
    addEventListener() {},
    // Recorded, so a test can prove that no message from the frame makes the
    // widget dispatch an event on the page.
    dispatchEvent(ev) { if (captured) { captured.documentEvents.push(ev); } return true; },
    documentElement: { clientWidth: 1280, clientHeight: 800 },
    head: makeStubEl(),
    body: makeStubEl(),
    readyState: "complete",
  };

  const sandbox = {
    window: {
      drupalSettings: {
        // Drupal publishes the signed-in user here (core's `user` library); the
        // widget uses it ONLY as the user half of the thread-storage key.
        user: { uid: "7" },
        cinatra: {
          cinatraUrl: INSTANCE_ORIGIN,
          instanceId: "i1",
          // Node-native canonical resource (server-provided; Drupal has no client
          // editor store). buildContentContext() reads these.
          nodeId: 5,
          nodeBundle: "article",
          nodeStatus: "draft",
        },
      },
      innerWidth: 1280,
      innerHeight: 800,
      // Web storage, present and Map-backed. The widget's ONE persistence channel
      // (the remembered thread id) needs a real store to be measured on.
      localStorage: makeStorageStub(),
      location: { href: "https://site.example/node/1", origin: "https://site.example", reload() {} },
      addEventListener(type, handler) { if (type === "message") { messageListeners.push(handler); } },
      removeEventListener(type, handler) {
        if (type === "message") {
          const i = messageListeners.indexOf(handler);
          if (i !== -1) messageListeners.splice(i, 1);
        }
      },
      open(url) { const popup = { url, closed: false, close() { this.closed = true; } }; openedPopups.push(popup); return popup; },
      crypto: {
        // Deterministic but VARYING across calls: a fixed byte pattern would
        // make two successive correlationId mints identical, and a test that
        // asserts a fresh id could then never fail.
        getRandomValues(arr) {
          for (let i = 0; i < arr.length; i++) { arr[i] = (i * 7 + 3 + randCalls * 31) & 0xff; }
          randCalls++;
          return arr;
        },
        subtle: { async digest() { return new ArrayBuffer(32); } },
      },
    },
    document: documentStub,
    console,
    fetch: fetchImpl,
    setTimeout: (fn) => { return 0; },
    clearTimeout: () => {},
    setInterval: () => { return 0; },
    clearInterval: () => {},
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    TextEncoder,
    AbortController: class {
      constructor() { this.signal = {}; }
      abort() {}
    },
    CustomEvent: class {
      constructor(type, init) { this.type = type; this.detail = init && init.detail; }
    },
    Object, Array, JSON, Promise, Date, Math, String, Number, Uint8Array, isFinite,
    URL, RegExp,
    TextDecoder: class { decode() { return ""; } },
  };
  sandbox.crypto = sandbox.window.crypto;
  sandbox.window.document = documentStub;
  sandbox.globalThis = sandbox;
  return {
    sandbox, rootEl,
    attachShadowCount: () => attachShadowCount,
    messageListeners, openedPopups,
  };
}

function jsonResponse(status, body) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
    headers: { get() { return null; } },
  });
}

async function flush(n) { for (let i = 0; i < (n || 20); i++) { await Promise.resolve(); } }

// Boot the IIFE and settle the microtask queue. `fetchImpl` is a spy so a test
// can assert the shell issued NO request of any kind.
async function boot(fetchImpl, sharedRoot) {
  const captured = newCaptured();
  const env = makeEnv(fetchImpl, sharedRoot, captured);
  vm.runInNewContext(WIDGET_SRC, env.sandbox, { filename: "cinatra-widget.js" });
  await flush();
  return {
    env, captured,
    mounted: env.rootEl.dataset.cinatraMounted === "true",
    attachShadow: env.attachShadowCount() > 0,
    attachShadowCount: env.attachShadowCount(),
  };
}

function newCaptured() {
  return { clickHandlers: [], textarea: null, byClass: {}, iframeEl: null, iframeSrc: null, windowPosts: [], documentEvents: [] };
}

// A synchronous MessagePort double for the §12b port transport: captures posts
// (the CONTEXT message; no targetOrigin), a message listener list, start/close
// state, and `deliver(data)` which fires the listener synchronously (an
// iframe->parent uplink over the entangled port). Mirrors the core client test's
// makePort().
function makePort() {
  const posts = [];
  const listeners = [];
  return {
    posts,
    started: false,
    closed: false,
    postMessage(msg) { posts.push(msg); },
    addEventListener(type, l) { if (type === "message") listeners.push(l); },
    removeEventListener(type, l) { const i = listeners.indexOf(l); if (i !== -1) listeners.splice(i, 1); },
    start() { this.started = true; },
    close() { this.closed = true; },
    deliver(data) { for (const l of listeners.slice()) { try { l({ data }); } catch (_) {} } },
  };
}

// Drive a fresh widget from boot to a mounted sandboxed /embed/assistant iframe.
// There is no login step to drive any more: the frame is mounted on the first
// panel open, which is the launcher click. `cfgExtra` merges into
// drupalSettings.cinatra (e.g. { requirePort: true }) BEFORE the widget
// evaluates, so config toggles take effect.
async function driveToMountedFrame(cfgExtra, windowOverrides) {
  const fetched = [];
  const fetchImpl = (url, opts) => {
    fetched.push({ url: String(url), method: (opts && opts.method) || "GET" });
    return jsonResponse(200, {});
  };
  const captured = newCaptured();
  const env = makeEnv(fetchImpl, undefined, captured);
  if (cfgExtra) { Object.assign(env.sandbox.window.drupalSettings.cinatra, cfgExtra); }
  // DESCRIPTORS, not values: a check installs a THROWING `localStorage` getter to
  // stand in for a private window / disabled storage, and copying by VALUE would
  // invoke that getter here instead of leaving it for the widget to trip over.
  if (windowOverrides) {
    Object.defineProperties(env.sandbox.window, Object.getOwnPropertyDescriptors(windowOverrides));
  }
  vm.runInNewContext(WIDGET_SRC, env.sandbox, { filename: "cinatra-widget.js" });
  await flush();
  // Open the panel (the launcher circle click) -> the frame mounts.
  for (const h of captured.clickHandlers) { try { h({}); } catch (_) {} }
  await flush(30);
  const iframe = captured.iframeEl;
  const frameWin = iframe && iframe.contentWindow;
  const deliverToBridge = (ev) => { for (const l of env.messageListeners) { try { l(ev); } catch (_) {} } };
  return { env, captured, fetched, iframe, frameWin, deliverToBridge };
}

const readyMsgV2 = (nonce, seq) => ({
  type: "cinatra.embed.ready",
  protocolVersion: 2,
  nonce,
  seq: seq || 0,
});

async function main() {
  console.log("widget mount + §12 embed bridge (protocol 2)");

  // -------------------------------------------------------------------------
  // MOUNT. The shell has no pre-flight and, since protocol 2, no login gate: it
  // mounts unconditionally and reaches the network for nothing at all.
  // -------------------------------------------------------------------------
  {
    const fetches = [];
    const r = await boot((url) => { fetches.push(String(url)); return jsonResponse(200, {}); });
    check("boot -> MOUNTS unconditionally (attachShadow)", r.mounted && r.attachShadow);
    check("boot -> makes NO network request of ANY kind (no pre-flight, no token mint, no auth relay)", fetches.length === 0);
    check("boot -> opens NO window (the sign-in popup belongs to the frame, not this page)", r.env.openedPopups.length === 0);
  }
  {
    // No pre-flight gate and no broker: even if every network call rejects, the
    // shell mounts. (Nothing calls fetch, so this is belt and braces.)
    const r = await boot(() => Promise.reject(new Error("network down")));
    check("every network call rejects -> STILL MOUNTS (nothing to abort on)", r.mounted && r.attachShadow);
  }
  {
    const first = await boot(() => jsonResponse(200, {}));
    const second = await boot(() => jsonResponse(200, {}), first.env.rootEl);
    check(
      "duplicate include -> mounts exactly once (attachShadow called once total)",
      first.mounted && first.env.rootEl.dataset.cinatraMounted === "true" &&
        (first.attachShadowCount + second.attachShadowCount) === 1,
    );
  }
  {
    // The retired endpoints answer 410 Gone. Nothing here calls them — so a
    // double that answers 410 to EVERYTHING changes nothing: the widget mounts,
    // the frame is framed, and the context message still goes out. "Quiet" is
    // literal: there is no request to fail and no failure to report.
    const fetched = [];
    const gone410 = (url) => {
      fetched.push(String(url));
      return jsonResponse(410, { error: "invalid_request", reason: "widget_auth_site_init_retired" });
    };
    const captured = newCaptured();
    const env = makeEnv(gone410, undefined, captured);
    vm.runInNewContext(WIDGET_SRC, env.sandbox, { filename: "cinatra-widget.js" });
    await flush();
    for (const h of captured.clickHandlers) { try { h({}); } catch (_) {} }
    await flush(30);
    const frameWin = captured.iframeEl && captured.iframeEl.contentWindow;
    for (const l of env.messageListeners) {
      try { l({ origin: INSTANCE_ORIGIN, source: frameWin, data: readyMsgV2("goneNonce0123456789abcde") }); } catch (_) {}
    }
    await flush(30);
    check(
      "retired endpoints: a 410-to-everything instance changes nothing (no request made, frame framed, context sent)",
      fetched.length === 0 && !!captured.iframeEl && captured.windowPosts.length === 1,
    );
  }

  // -------------------------------------------------------------------------
  // §12 BRIDGE — one end-to-end drive over the WINDOW transport.
  // -------------------------------------------------------------------------
  {
    const fetched = [];
    const fetchImpl = (url, opts) => {
      fetched.push({ url: String(url), method: (opts && opts.method) || "GET" });
      return jsonResponse(200, {});
    };

    const captured = newCaptured();
    const env = makeEnv(fetchImpl, undefined, captured);
    vm.runInNewContext(WIDGET_SRC, env.sandbox, { filename: "cinatra-widget.js" });
    await flush();
    const mounted = env.rootEl.dataset.cinatraMounted === "true";

    // (1) Before the panel is opened the frame is NOT mounted: an authenticated
    //     Cinatra surface is not framed on a page the editor merely looked at.
    check("lazy frame: no iframe until the panel is opened", mounted && !captured.iframeEl);

    // (2) Open the panel -> the sandboxed iframe is framed at /embed/assistant
    //     with the disambiguators and no credential in the URL.
    for (const h of captured.clickHandlers) { try { h({}); } catch (_) {} }
    await flush(30);
    const iframe = captured.iframeEl;
    const src = captured.iframeSrc || "";
    const sandboxAttr = iframe ? iframe.getAttribute("sandbox") : "";
    const sandboxTokens = String(sandboxAttr || "").split(/\s+/).filter(Boolean);
    const sandboxOk =
      sandboxTokens.includes("allow-scripts") &&
      sandboxTokens.includes("allow-same-origin") &&
      // The frame-owned sign-in is a TOP-LEVEL Cinatra window; without these it
      // cannot be opened, or cannot follow its own redirect once open.
      sandboxTokens.includes("allow-popups") &&
      sandboxTokens.includes("allow-popups-to-escape-sandbox") &&
      // …and nothing else: the frame still may not navigate or drive this page.
      !sandboxTokens.includes("allow-top-navigation") &&
      !sandboxTokens.includes("allow-forms") &&
      !sandboxTokens.includes("allow-modals") &&
      !sandboxTokens.includes("allow-downloads");
    const srcOk = src.indexOf(INSTANCE_ORIGIN + "/embed/assistant") === 0 &&
      src.indexOf("instanceId=i1") !== -1 && src.indexOf("assistant=drupal") !== -1;
    const noTokenInUrl = !CREDENTIAL_TOKEN_RE.test(src) && src.toLowerCase().indexOf("token") === -1;
    check("panel open: sandboxed iframe framed at /embed/assistant (disambiguators only, NO credential in URL)", !!iframe && srcOk && noTokenInUrl);
    check("panel open: sandbox grants the sign-in popup and nothing more (no top-nav/forms/modals/downloads)", sandboxOk);

    // (3) READY from a SPOOFED origin / SPOOFED source-window is IGNORED.
    const frameWin = iframe && iframe.contentWindow;
    const readyMsg = readyMsgV2("nonce0123456789abcdef012");
    function deliverToBridge(ev) { for (const l of env.messageListeners) { try { l(ev); } catch (_) {} } }
    deliverToBridge({ origin: "https://evil.example", source: frameWin, data: readyMsg });
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: { not: "the frame" }, data: readyMsg });
    await flush();
    check("bridge: READY from wrong origin OR wrong source-window is IGNORED (nothing posted)", captured.windowPosts.length === 0);

    // (4) A PROTOCOL-1 READY is REFUSED. The version literal advanced to 2
    //     precisely so the two halves cannot negotiate: an unmigrated frame gets
    //     no context message rather than a silent downgrade.
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.ready", protocolVersion: 1, nonce: "v1Nonce0123456789abcdef", seq: 0 } });
    await flush();
    check("bridge: a protocol-1 READY is REFUSED (no downgrade path)", captured.windowPosts.length === 0);

    // (5) A well-formed protocol-2 READY -> ONE CONTEXT message posted to the
    //     EXACT Cinatra origin (never "*"), echoing the nonce, seq 0, carrying
    //     the node-native cms selectors — and NO credential field.
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: readyMsg });
    await flush(30);
    const posts = captured.windowPosts;
    const post = posts[0];
    const cmsg = post && post.msg;
    const contextOk = posts.length === 1 && !!cmsg &&
      cmsg.type === "cinatra.embed.context" &&
      cmsg.protocolVersion === 2 &&
      post.targetOrigin === INSTANCE_ORIGIN && post.targetOrigin !== "*" &&
      ID_PATTERN.test(cmsg.correlationId) &&
      cmsg.nonceEcho === readyMsg.nonce &&
      cmsg.seq === 0 &&
      cmsg.session && cmsg.session.assistant === "drupal" && ID_PATTERN.test(cmsg.session.threadId) &&
      cmsg.cms && cmsg.cms.instanceId === "i1" && cmsg.cms.resourceId === "5" && cmsg.cms.resourceType === "article" && cmsg.cms.status === "draft";
    check("bridge: READY -> ONE CONTEXT to the exact origin (v2, nonce echo, seq 0, node cms selectors)", contextOk);

    // (6) THE ABSENCE ASSERTIONS. Protocol 1 asserted the bootstrap DELIVERED
    //     `auth.citToken` + `auth.cwuToken`; there is no such field now, no such
    //     value, and no mint that could have produced one.
    const noAuthField = !!cmsg && !("auth" in cmsg) && !("citToken" in cmsg) && !("cwuToken" in cmsg);
    check("bridge: the CONTEXT message has NO auth field (the credential slot is gone, not emptied)", noAuthField);
    check("bridge: NO credential-shaped value anywhere in the outbound payload (recursive, keys and values)", !!cmsg && !carriesCredentialShape(cmsg));
    check("bridge: the shell made NO request while establishing the session (no bearer was obtained to omit)", fetched.length === 0);

    const correlationId = cmsg && cmsg.correlationId;

    // (7) A REPLAYED READY — same nonce, the one already answered — is IGNORED.
    //     This is the property the single-context latch was really protecting.
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: readyMsg });
    await flush();
    check("bridge: a REPLAYED READY (same nonce) is ignored (no second context)", captured.windowPosts.length === 1);

    // (8) resize: an in-range height ABOVE the panel cap is CLAMPED (not trusted);
    //     a height OVER the schema max is REJECTED. maxPanelHeight() ==
    //     window height (800) - 48 == 752; RESIZE_MAX_HEIGHT == 20000.
    const cwWidget = captured.byClass["cw-widget"];
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.resize", protocolVersion: 2, correlationId, seq: 1, height: 5000 } });
    await flush();
    const clampedH = cwWidget && parseInt(String(cwWidget.style.height || "0"), 10);
    check("bridge: in-range resize height above the cap is CLAMPED (752px)", clampedH === 752);
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.resize", protocolVersion: 2, correlationId, seq: 2, height: 999999 } });
    await flush();
    const afterOverMax = cwWidget && parseInt(String(cwWidget.style.height || "0"), 10);
    check("bridge: over-schema-max resize height (>20000) is REJECTED (height unchanged)", afterOverMax === clampedH);

    // The panel FLOOR: a reported height below it is RAISED to the floor, never
    //     honoured below it. MIN_PANEL_HEIGHT == 460, the height the panel opens
    //     at; 100 and the 55px around the frame are far below it.
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.resize", protocolVersion: 2, correlationId, seq: 3, height: 100 } });
    await flush();
    const flooredH = cwWidget && parseInt(String(cwWidget.style.height || "0"), 10);
    check("bridge: a resize height below the panel floor is RAISED to the floor (exactly 460px)", flooredH === 460);

    // (9) THE CLOSED UPLINK TYPE SET. The retired apply signal (cinatra#4847) is
    //     an unknown type now: nothing happens in the editor, and its high
    //     sequence number is not spent, so the next valid uplink still lands.
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.apply_intent", protocolVersion: 2, correlationId, seq: 999999, viewType: "content_change_proposal", proposalId: "prop-A" } });
    await flush();
    check("bridge: the retired apply signal is dropped (nothing is refreshed in the editor)", captured.documentEvents.length === 0);
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.resize", protocolVersion: 2, correlationId: "WRONGcorrelationId012345", seq: 4, height: 500 } });
    await flush();
    check("bridge: an uplink with a wrong correlationId is ignored (height unchanged)", parseInt(String(cwWidget.style.height || "0"), 10) === flooredH);
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.resize", protocolVersion: 2, correlationId, seq: 4, height: 500 } });
    await flush();
    check(
      "bridge: an unknown uplink with a high seq does NOT starve the gate (a later valid uplink still lands, 500 and the 55px around the frame)",
      parseInt(String(cwWidget.style.height || "0"), 10) === 555,
    );

    // (12) DOCUMENT REPLACEMENT. The frame reloads — protocol 2 says a reload
    //      runs the sign-in ceremony again — and the replacement document
    //      announces itself with a FRESH nonce. It must be served, with a FRESH
    //      correlationId, or the widget would sit at "waiting for the host"
    //      forever. Re-serving is safe in a way re-bootstrapping never was: the
    //      message carries no credential.
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: readyMsgV2("reloadNonce0123456789abc") });
    await flush(30);
    const second = captured.windowPosts[1];
    check(
      "bridge: a READY with a NEW nonce (the frame's document was replaced) is served a FRESH context",
      captured.windowPosts.length === 2 && !!second &&
        second.msg.nonceEcho === "reloadNonce0123456789abc" &&
        second.msg.seq === 0 &&
        second.msg.correlationId !== correlationId &&
        !carriesCredentialShape(second.msg),
    );
  }

  // -------------------------------------------------------------------------
  // OUTBOUND CREDENTIAL REFUSAL. Removing the credential FIELD does not remove
  // the possibility of a credential VALUE: every remaining field is a string the
  // site chooses. A node bundle that is really a `cwu_…` must not travel — and
  // the refusal is at the SEND, not at the far end's parse, so nothing goes out
  // at all. Tested on BOTH transports, because a guard that only covered one
  // would be no guard.
  // -------------------------------------------------------------------------
  {
    const poisoned = { nodeBundle: "cwu_smuggled-bearer-value" };

    // WINDOW transport.
    const w = await driveToMountedFrame(poisoned);
    w.deliverToBridge({ origin: INSTANCE_ORIGIN, source: w.frameWin, data: readyMsgV2("poisonNonce0123456789abc") });
    await flush(30);
    check("outbound guard: a credential-shaped CMS value means NOTHING is posted on the window transport", w.captured.windowPosts.length === 0);

    // PORT transport — same refusal, fresh widget.
    const p = await driveToMountedFrame(poisoned);
    const poisonPort = makePort();
    p.deliverToBridge({ origin: INSTANCE_ORIGIN, source: p.frameWin, data: readyMsgV2("poisonPortNonce012345678"), ports: [poisonPort] });
    await flush(30);
    check("outbound guard: the same refusal holds on the PORT transport (nothing rides the port either)", poisonPort.posts.length === 0 && p.captured.windowPosts.length === 0);

    // THE FRAME URL IS AN OUTBOUND PAYLOAD TOO. The bridge guard cannot reach it:
    // the src is composed from config and leaves the page as an HTTP request,
    // where it also lands in history and in an access log. A credential-shaped
    // instanceId must mean the frame is NOT MOUNTED, not a request with a bearer
    // in its query string.
    const u = await driveToMountedFrame({ instanceId: "cnx_smuggled-site-credential" });
    check("outbound guard: a credential-shaped instanceId means the iframe is NOT mounted (no URL egress)", !u.captured.iframeEl && !u.captured.iframeSrc);

    // A non-string selector is DROPPED, not stringified into nonsense: the
    // frame's schema is strict about types as well as keys, so "[object Object]"
    // in cms.resourceType would make the whole message unparseable there.
    const t = await driveToMountedFrame({ nodeId: 7, nodeBundle: { evil: "object" }, nodeStatus: true });
    t.deliverToBridge({ origin: INSTANCE_ORIGIN, source: t.frameWin, data: readyMsgV2("typedNonce01234567890abc") });
    await flush(30);
    const typed = t.captured.windowPosts[0] && t.captured.windowPosts[0].msg;
    check(
      "outbound guard: every selector is a STRING (a number is normalized, a non-selector is dropped)",
      !!typed && typed.cms.resourceId === "7" && typed.cms.status === "true" && !("resourceType" in typed.cms),
    );

    // ENCODING MUST NOT BE AN ESCAPE HATCH. `encodeURIComponent` destroys the
    // token boundary the guard matches on — `"x cnx_…"` becomes `"x%20cnx_…"`,
    // whose preceding character is a digit — so a scan of the finished URL alone
    // would miss it. The raw components are what is checked.
    const e = await driveToMountedFrame({ instanceId: "x cnx_smuggled-through-encoding" });
    check("outbound guard: a credential that only survives ENCODING is still caught (raw components are scanned)", !e.captured.iframeEl && !e.captured.iframeSrc);

    // The NEGATIVE CONTROL the refusals need: the credential-free twin of the
    // same message must still be sent, or the guard would be indistinguishable
    // from a broken bridge.
    const { captured: c4, deliverToBridge: deliver4, frameWin: win4 } = await driveToMountedFrame({ nodeBundle: "article" });
    deliver4({ origin: INSTANCE_ORIGIN, source: win4, data: readyMsgV2("cleanNonce01234567890abc") });
    await flush(30);
    check("outbound guard NEGATIVE CONTROL: the credential-free twin IS sent", c4.windowPosts.length === 1 && c4.windowPosts[0].msg.cms.resourceType === "article");
  }

  // -------------------------------------------------------------------------
  // §12b DOCUMENT-BOUND MESSAGEPORT TRANSPORT (cinatra#1965/#1970). On a READY
  // that TRANSFERS a MessagePort, the parent sends the CONTEXT message over the
  // RETAINED port and services uplinks on it; a window-delivered uplink is
  // IGNORED in port mode. At protocol 2 this binds the CHANNEL to the realm that
  // ran the handshake — it is no longer a credential wall, because there is no
  // credential on this bridge to wall off.
  // -------------------------------------------------------------------------
  {
    const P_NONCE_1 = "portNonce" + "1".repeat(16); // 25 chars, satisfies ID_PATTERN
    const P_NONCE_2 = "portNonce" + "2".repeat(16);
    const { captured, deliverToBridge, frameWin } = await driveToMountedFrame();
    const port = makePort();

    // (P1) READY TRANSFERS a port -> the CONTEXT rides the PORT, never the
    //      window. No window post; exactly one port post; nonce echo, seq 0, node
    //      cms; no credential field or value; the port is started.
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: readyMsgV2(P_NONCE_1), ports: [port] });
    await flush(30);
    const cmsg = port.posts[0];
    const portContextOk = captured.windowPosts.length === 0 && port.posts.length === 1 && !!cmsg &&
      cmsg.type === "cinatra.embed.context" &&
      cmsg.protocolVersion === 2 &&
      ID_PATTERN.test(cmsg.correlationId) &&
      cmsg.nonceEcho === P_NONCE_1 &&
      cmsg.seq === 0 &&
      !("auth" in cmsg) && !carriesCredentialShape(cmsg) &&
      cmsg.session && cmsg.session.assistant === "drupal" && ID_PATTERN.test(cmsg.session.threadId) &&
      cmsg.cms && cmsg.cms.instanceId === "i1" && cmsg.cms.resourceId === "5" && cmsg.cms.resourceType === "article";
    check("port: READY-with-port -> CONTEXT rides the PORT (no window post), v2/nonce echo/seq0/node cms, credential-free", portContextOk && port.started === true);

    const correlationId = cmsg && cmsg.correlationId;

    // (P2) a REPLAYED READY (same nonce, fresh port) is IGNORED on both
    //      transports — the replay cannot re-open the channel or move it.
    const port2 = makePort();
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: readyMsgV2(P_NONCE_1), ports: [port2] });
    await flush();
    check("port: a REPLAYED READY-with-port is ignored (channel stays where it was)", port.posts.length === 1 && port2.posts.length === 0 && captured.windowPosts.length === 0);

    // (P2b) a READY carrying MORE THAN ONE transferred port is refused outright:
    //       the protocol transfers exactly one, so this is not a frame speaking
    //       it, and reducing it to "the first port" would be a guess.
    const extraA = makePort();
    const extraB = makePort();
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: readyMsgV2("multiPortNonce0123456789"), ports: [extraA, extraB] });
    await flush();
    check(
      "port: a READY transferring MORE than one port is refused (nothing sent on any transport)",
      extraA.posts.length === 0 && extraB.posts.length === 0 && captured.windowPosts.length === 0,
    );
    // …and the refusal must not have COST anything: a malformed READY that is on
    // its way to being rejected must never tear down the established session, or
    // a rejected message would be a denial of service. The original port is
    // still open, and P3/P4 below prove the session still works on it.
    check("port: a refused READY does NOT tear down the established session", port.closed === false);

    // (P3) uplinks ride the PORT: a resize over the port is CLAMPED; a WINDOW-
    //      delivered uplink in port mode is IGNORED (uplinks travel the port only).
    const cwWidget = captured.byClass["cw-widget"];
    port.deliver({ type: "cinatra.embed.resize", protocolVersion: 2, correlationId, seq: 1, height: 5000 });
    await flush();
    const clampedH = cwWidget && parseInt(String(cwWidget.style.height || "0"), 10);
    check("port: resize uplink over the PORT is CLAMPED (752px)", clampedH === 752);
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.resize", protocolVersion: 2, correlationId, seq: 2, height: 100 } });
    await flush();
    const afterWindowUplink = cwWidget && parseInt(String(cwWidget.style.height || "0"), 10);
    check("port: a WINDOW-delivered uplink is IGNORED in port mode (uplinks ride the port only)", afterWindowUplink === clampedH);

    // (P4) the retired apply signal over the PORT is dropped, and its high
    //      sequence number is not spent.
    port.deliver({ type: "cinatra.embed.apply_intent", protocolVersion: 2, correlationId, seq: 999999, viewType: "content_change_proposal", proposalId: "port-prop-A" });
    await flush();
    check("port: the retired apply signal over the PORT is dropped (no event on the page)", captured.documentEvents.length === 0);
    port.deliver({ type: "cinatra.embed.resize", protocolVersion: 2, correlationId, seq: 3, height: 500 });
    await flush();
    check("port: the next valid uplink still lands (500 and the 55px around the frame)", parseInt(String(cwWidget.style.height || "0"), 10) === 555);

    // (P4b) NO REFUSED READY, OF ANY KIND, TEARS DOWN THE ESTABLISHED SESSION.
    //       The epoch reset sits after every validation for exactly this reason,
    //       and "after the port-count check" alone would be a thin claim — a
    //       version, nonce or seq that fails earlier must be just as harmless.
    //       Each of these is refused; after all of them the original port is
    //       still open and still serving uplinks.
    const refusedReadies = [
      { label: "protocol-1 version", data: { type: "cinatra.embed.ready", protocolVersion: 1, nonce: "refuseV1Nonce012345678901", seq: 0 } },
      { label: "nonce too short", data: { type: "cinatra.embed.ready", protocolVersion: 2, nonce: "short", seq: 0 } },
      { label: "non-integer seq", data: { type: "cinatra.embed.ready", protocolVersion: 2, nonce: "refuseSeqNonce0123456789", seq: 1.5 } },
      { label: "negative seq", data: { type: "cinatra.embed.ready", protocolVersion: 2, nonce: "refuseNegNonce0123456789", seq: -1 } },
    ];
    for (const r of refusedReadies) {
      deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: r.data, ports: [makePort()] });
    }
    await flush(30);
    port.deliver({ type: "cinatra.embed.resize", protocolVersion: 2, correlationId, seq: 4, height: 550 });
    await flush();
    check(
      "port: NO refused READY (bad version / bad nonce / bad seq) tears down the established session",
      port.closed === false && port.posts.length === 1 && parseInt(String(cwWidget.style.height || "0"), 10) === 605,
    );

    // (P5) DOCUMENT REPLACEMENT over the port transport: the replacement
    //      document's READY (new nonce, its own fresh channel) is served on the
    //      NEW port, and the previous entangled port is CLOSED rather than left
    //      dangling with a live listener.
    const port3 = makePort();
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: readyMsgV2(P_NONCE_2), ports: [port3] });
    await flush(30);
    check(
      "port: a replacement document is served on its OWN port and the previous port is CLOSED",
      port3.posts.length === 1 &&
        port3.posts[0].nonceEcho === P_NONCE_2 &&
        port3.posts[0].correlationId !== correlationId &&
        port.closed === true &&
        captured.windowPosts.length === 0,
    );
  }

  // (P5) CHANNEL-BINDING REFUSAL: under requirePort, a port-LESS READY sends
  //      NOTHING — the window transport cannot be selected by stripping the port;
  //      a subsequent READY WITH a port still sends over the port.
  {
    const NP_NONCE = "noPortNonce" + "0".repeat(14); // 25 chars
    const RP_NONCE = "reqPortNonce" + "0".repeat(14);
    const { captured, deliverToBridge, frameWin } = await driveToMountedFrame({ requirePort: true });
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: readyMsgV2(NP_NONCE) });
    await flush(30);
    check("port: requirePort REFUSES a port-less READY (no window post; the channel cannot be unbound)", captured.windowPosts.length === 0);
    const port = makePort();
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: readyMsgV2(RP_NONCE), ports: [port] });
    await flush(30);
    check("port: under requirePort a READY-with-port still sends over the PORT", port.posts.length === 1 && captured.windowPosts.length === 0);
  }

  // -------------------------------------------------------------------------
  // THE ORIGIN BOUNDARY IS LOAD-BEARING. Protocol 2's promise — that this site
  // cannot come to possess the person's Cinatra credential — rests on the frame
  // being a different ORIGIN from the page around it. An instance deployed on
  // this site's own origin does not weaken that promise, it removes it: site
  // script could read straight into the frame's realm. The widget refuses to
  // mount rather than claim a protection it does not have.
  // -------------------------------------------------------------------------
  {
    const captured = newCaptured();
    const env = makeEnv(() => jsonResponse(200, {}), undefined, captured);
    // The page origin the shim reports is https://site.example.
    env.sandbox.window.drupalSettings.cinatra.cinatraUrl = "https://site.example";
    vm.runInNewContext(WIDGET_SRC, env.sandbox, { filename: "cinatra-widget.js" });
    await flush();
    check(
      "origin boundary: a same-origin instance is REFUSED (no mount, fallback chrome stays)",
      env.rootEl.dataset.cinatraMounted !== "true" && env.attachShadowCount() === 0 && !captured.iframeEl,
    );
    // Negative control: the identical widget on a cross-origin instance mounts.
    const ok = await boot(() => jsonResponse(200, {}));
    check("origin boundary NEGATIVE CONTROL: a cross-origin instance still mounts", ok.mounted && ok.attachShadow);
  }

  // -------------------------------------------------------------------------
  // THE CONVERSATION SURVIVES A RELOAD (cinatra#2683, epic #2564 S8f).
  //
  // The CONTEXT used to say `threadId: correlationId`, so every page load asked
  // the instance to resume a thread that had never existed: the widget's history
  // ended at every reload, and the instance's restore path could never be
  // exercised. The thread id is now remembered per (site, user) — while the
  // correlationId stays what it always was, a per-document security nonce.
  //
  // The CMS seam is the user: Drupal publishes `drupalSettings.user.uid`, where
  // wp-admin publishes `userSettings.uid`. Everything else about this is shared
  // with the WordPress harness, because the widget is one file.
  // -------------------------------------------------------------------------
  {
    const store = makeStorageStub();
    const first = await driveToMountedFrame(undefined, { localStorage: store });
    first.deliverToBridge({ origin: INSTANCE_ORIGIN, source: first.frameWin, data: readyMsgV2("threadNonce01234567890a") });
    await flush(30);
    const firstMsg = first.captured.windowPosts[0] && first.captured.windowPosts[0].msg;

    const firstStoredAt = JSON.parse(store.getItem([...store._map.keys()][0])).at;
    const second = await driveToMountedFrame(undefined, { localStorage: store });
    second.deliverToBridge({ origin: INSTANCE_ORIGIN, source: second.frameWin, data: readyMsgV2("threadNonce01234567890b") });
    await flush(30);
    const secondMsg = second.captured.windowPosts[0] && second.captured.windowPosts[0].msg;

    check(
      "reload -> the CONTEXT resumes the SAME thread (history survives the page load)",
      !!firstMsg && !!secondMsg &&
        ID_PATTERN.test(firstMsg.session.threadId) &&
        secondMsg.session.threadId === firstMsg.session.threadId,
    );
    check(
      "reload -> the correlationId is NOT the remembered id (a nonce, not a thread)",
      !!firstMsg && !!secondMsg &&
        firstMsg.correlationId !== firstMsg.session.threadId &&
        secondMsg.correlationId !== secondMsg.session.threadId,
    );
    check(
      "the ONE stored entry is a thread id and a timestamp — nothing else, and no credential",
      store._map.size === 1 &&
        (() => {
          const [key, raw] = [...store._map.entries()][0];
          const entry = JSON.parse(raw);
          return key.indexOf("cinatra.widget.thread.v1|") === 0 &&
            key.slice(-2) === "|7" &&
            Object.keys(entry).sort().join(",") === "at,id" &&
            entry.id === firstMsg.session.threadId &&
            !/cwu_|cit_|cnx_/i.test(raw);
        })(),
    );

    // A DIFFERENT Drupal user on the same browser profile must not resume the
    // first person's conversation — the instance refuses every turn on a thread
    // its reader does not own, which is a widget that simply does not work.
    // USE DOES NOT RESTART THE CLOCK — the stored timestamp is the conversation's
    // START, and the boot above resumed the thread without rewriting the entry.
    check(
      "resuming a remembered thread does NOT refresh its timestamp",
      JSON.parse(store.getItem([...store._map.keys()][0])).at === firstStoredAt,
    );

    // Seeded with a distinct id because this harness's RNG is deterministic.
    const SEVENS_THREAD = "SEVENSownTHREADid01234";
    store.setItem([...store._map.keys()][0], JSON.stringify({ id: SEVENS_THREAD, at: Date.now() }));
    const other = await driveToMountedFrame(undefined, {
      localStorage: store,
      drupalSettings: { user: { uid: "9" }, cinatra: { cinatraUrl: INSTANCE_ORIGIN, instanceId: "i1", nodeId: 5, nodeBundle: "article", nodeStatus: "draft" } },
    });
    other.deliverToBridge({ origin: INSTANCE_ORIGIN, source: other.frameWin, data: readyMsgV2("threadNonce01234567890c") });
    await flush(30);
    const otherMsg = other.captured.windowPosts[0] && other.captured.windowPosts[0].msg;
    const keys = [...store._map.keys()];
    check(
      "a DIFFERENT Drupal user on the same profile does NOT resume the first person's thread",
      !!otherMsg && otherMsg.session.threadId !== SEVENS_THREAD &&
        keys.length === 2 && keys.some((k) => k.slice(-2) === "|7") && keys.some((k) => k.slice(-2) === "|9"),
    );

    // NO USER, NO PERSISTENCE — the pre-S8f behaviour rather than a bucket shared
    // by everyone at that browser.
    const anonStore = makeStorageStub();
    const anon = await driveToMountedFrame(undefined, {
      localStorage: anonStore,
      drupalSettings: { cinatra: { cinatraUrl: INSTANCE_ORIGIN, instanceId: "i1", nodeId: 5, nodeBundle: "article", nodeStatus: "draft" } },
    });
    anon.deliverToBridge({ origin: INSTANCE_ORIGIN, source: anon.frameWin, data: readyMsgV2("anonNonce01234567890abc") });
    await flush(30);
    const anonMsg = anon.captured.windowPosts[0] && anon.captured.windowPosts[0].msg;
    check(
      "no Drupal user -> NOTHING is stored (each bootstrap keeps its own thread, as before S8f)",
      !!anonMsg && anonStore._map.size === 0 && ID_PATTERN.test(anonMsg.session.threadId),
    );

    // STORAGE THAT REFUSES (a private window, disabled storage): the ACCESS itself
    // throws, not just the call, and the widget must still send its CONTEXT.
    const hostileWindow = {};
    Object.defineProperty(hostileWindow, "localStorage", {
      get() { throw new Error("storage is disabled"); },
      enumerable: true,
      configurable: true,
    });
    const hostile = await driveToMountedFrame(undefined, hostileWindow);
    hostile.deliverToBridge({ origin: INSTANCE_ORIGIN, source: hostile.frameWin, data: readyMsgV2("hostileNonce0123456789a") });
    await flush(30);
    const hMsg = hostile.captured.windowPosts[0] && hostile.captured.windowPosts[0].msg;
    check(
      "storage that THROWS on access -> the CONTEXT is still sent, with a freshly minted thread",
      !!hMsg && ID_PATTERN.test(hMsg.session.threadId),
    );

    // AN EXPIRED entry is not resumed: the clock runs from when the conversation
    // STARTED, so an entry that cannot be used (a thread this reader does not own)
    // ages out instead of following the machine forever. A FUTURE-DATED one is
    // refused for the same reason — it would outlive every bound.
    const agedStore = makeStorageStub();
    const agedSeed = await driveToMountedFrame(undefined, { localStorage: agedStore });
    agedSeed.deliverToBridge({ origin: INSTANCE_ORIGIN, source: agedSeed.frameWin, data: readyMsgV2("agedSeedNonce0123456789") });
    await flush(30);
    const agedKey = [...agedStore._map.keys()][0];
    // A DISTINCT id, so "was it resumed?" is answerable — this harness's RNG is
    // deterministic per boot, so a fresh mint would look identical to the seed.
    const agedId = "AGEDthreadIDseed012345";
    const EIGHT_DAYS = 8 * 24 * 60 * 60 * 1000;
    agedStore.setItem(agedKey, JSON.stringify({ id: agedId, at: Date.now() - EIGHT_DAYS }));
    const aged = await driveToMountedFrame(undefined, { localStorage: agedStore });
    aged.deliverToBridge({ origin: INSTANCE_ORIGIN, source: aged.frameWin, data: readyMsgV2("agedNonce01234567890abc") });
    await flush(30);
    const agedMsg = aged.captured.windowPosts[0] && aged.captured.windowPosts[0].msg;
    check(
      "an entry older than the bound is NOT resumed (it ages out from when it started)",
      !!agedMsg && agedMsg.session.threadId !== agedId && ID_PATTERN.test(agedMsg.session.threadId),
    );
    agedStore.setItem(agedKey, JSON.stringify({ id: agedId, at: Date.now() + EIGHT_DAYS }));
    const future = await driveToMountedFrame(undefined, { localStorage: agedStore });
    future.deliverToBridge({ origin: INSTANCE_ORIGIN, source: future.frameWin, data: readyMsgV2("futureNonce0123456789ab") });
    await flush(30);
    const futureMsg = future.captured.windowPosts[0] && future.captured.windowPosts[0].msg;
    check(
      "a FUTURE-dated entry is refused rather than trusted",
      !!futureMsg && futureMsg.session.threadId !== agedId,
    );

    // ANONYMOUS IS NOT A PERSON. Both CMSes spell it uid 0, and one bucket shared
    // by every signed-out visitor is the thing keying by user exists to prevent.
    const zeroStore = makeStorageStub();
    const zero = await driveToMountedFrame(undefined, {
      localStorage: zeroStore,
      drupalSettings: { user: { uid: "0" }, cinatra: { cinatraUrl: INSTANCE_ORIGIN, instanceId: "i1", nodeId: 5, nodeBundle: "article", nodeStatus: "draft" } },
    });
    zero.deliverToBridge({ origin: INSTANCE_ORIGIN, source: zero.frameWin, data: readyMsgV2("zeroNonce01234567890abc") });
    await flush(30);
    const zeroMsg = zero.captured.windowPosts[0] && zero.captured.windowPosts[0].msg;
    check(
      "uid 0 (anonymous) gets NO persistence",
      !!zeroMsg && zeroStore._map.size === 0 && ID_PATTERN.test(zeroMsg.session.threadId),
    );

    // A CORRUPT / HAND-EDITED entry mints a fresh thread rather than posting a
    // value the frame's strict schema would reject (which takes the session down).
    const corruptStore = makeStorageStub();
    const seed = await driveToMountedFrame(undefined, { localStorage: corruptStore });
    seed.deliverToBridge({ origin: INSTANCE_ORIGIN, source: seed.frameWin, data: readyMsgV2("corruptSeedNonce0123456") });
    await flush(30);
    const seededKey = [...corruptStore._map.keys()][0];
    corruptStore.setItem(seededKey, JSON.stringify({ id: "!! not an id !!", at: Date.now() }));
    const afterCorrupt = await driveToMountedFrame(undefined, { localStorage: corruptStore });
    afterCorrupt.deliverToBridge({ origin: INSTANCE_ORIGIN, source: afterCorrupt.frameWin, data: readyMsgV2("corruptNonce01234567890") });
    await flush(30);
    const cMsg = afterCorrupt.captured.windowPosts[0] && afterCorrupt.captured.windowPosts[0].msg;
    check(
      "a corrupt stored entry is IGNORED and replaced by a freshly minted thread",
      !!cMsg && ID_PATTERN.test(cMsg.session.threadId) &&
        JSON.parse(corruptStore.getItem(seededKey)).id === cMsg.session.threadId,
    );
  }

  // -------------------------------------------------------------------------
  // SOURCE-LEVEL ABSENCE. The retired ceremony's machinery lived in closure-
  // private state the sandbox cannot reach, so — as this harness already does for
  // structural properties — the absence is pinned against the widget source. A
  // regression that re-adds a broker call or a credential field would be caught by
  // the parity gate too; pinning it here as well means the behavioural harness
  // fails loudly rather than silently passing an inverted contract.
  // -------------------------------------------------------------------------
  {
    const noBrokerCalls = !/config\.(?:tokenEndpoint|authInitEndpoint|authTokenEndpoint)/.test(WIDGET_SRC);
    const noWidgetAuthPath = !/['"]\/(?:api\/)?widget-auth/.test(WIDGET_SRC);
    const noAuthField = !/citToken\s*:/.test(WIDGET_SRC) && !/cwuToken\s*:/.test(WIDGET_SRC);
    check("source: no broker endpoint is read and no widget-auth path is composed", noBrokerCalls && noWidgetAuthPath);
    check("source: no citToken/cwuToken field is composed anywhere", noAuthField);
  }

  // -------------------------------------------------------------------------
  // THE INSTANCE ID, read by the running widget at mount and again at the send.
  // -------------------------------------------------------------------------
  {
    const sentWith = async (atMount, atSend) => {
      const d = await driveToMountedFrame({ instanceId: atMount });
      if (!d.iframe) return "no frame";
      d.env.sandbox.window.drupalSettings.cinatra.instanceId = atSend;
      d.deliverToBridge({ origin: INSTANCE_ORIGIN, source: d.frameWin, data: readyMsgV2("instanceNonce0123456789") });
      await flush(30);
      return d.captured.windowPosts.map((post) => post.msg.cms.instanceId);
    };
    const longest = "i".repeat(200);
    check("instance id: 200 characters are sent", String(await sentWith(longest, longest)) === longest);
    check("instance id: 201 characters mount no frame", (await sentWith("i".repeat(201), "i1")) === "no frame");
    check("instance id: one that is too long at the send is not sent", (await sentWith("i1", "i".repeat(201))).length === 0);
    check("instance id: a number is sent as text", (await sentWith(42, 42))[0] === "42");
  }

  // -------------------------------------------------------------------------
  // THE WINDOW AND THE ROUND BUTTON: the script runs on the stubs, and each check sends it
  // the events of a browser. An event goes from the window down to its target and back up,
  // and a timer of the script runs after the whole release (its events come in one task).
  // The stubs have no layout: `boxes` holds the box that an element reports.
  // -------------------------------------------------------------------------
  const startWindow = async ({ visualViewport, clickOn = "captor" } = {}) => {
    const captured = newCaptured();
    const env = makeEnv(() => Promise.resolve({ ok: true, status: 200 }), undefined, captured);
    const { document: doc, window: win } = env.sandbox;
    const listeners = [];
    const listen = (target) => {
      target.addEventListener = (type, handler, capture) => listeners.push({ target, type, handler, capture: capture === true });
    };
    const boxes = new Map();
    const focus = []; // each focus() of the script: the element and its `focusVisible`
    const create = doc.createElement;
    let captor = null; // the element that captured the mouse
    doc.createElement = (tag) => {
      const el = create(tag);
      listen(el);
      el.setPointerCapture = (id) => {
        if (id !== 1 && id !== 2) throw new Error("NotFoundError"); // neither the mouse nor the finger
        if (id === 1 && mouse.buttons) captor = el;
      };
      el.hasPointerCapture = (id) => id === 1 && captor === el;
      el.releasePointerCapture = (id) => { if (el.hasPointerCapture(id)) captor = null; };
      el.focus = (options) => focus.push([el, options && options.focusVisible]);
      el.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, ...boxes.get(el) });
      return el;
    };
    [doc, win].forEach(listen);
    if (visualViewport) { listen(visualViewport); win.visualViewport = visualViewport; }
    const timers = [];
    env.sandbox.setTimeout = (run) => timers.push(run);
    vm.runInNewContext(WIDGET_SRC, env.sandbox, { filename: "cinatra-widget.js" });
    await flush();

    const pathOf = (target) => {
      if (target === win || target === visualViewport) return [target];
      const path = [];
      for (let at = target; at; at = at.parentNode) path.push(at);
      if (path.includes(env.rootEl.shadowRoot)) path.push(env.rootEl);
      return [...path, doc, win];
    };
    const dispatch = (target, type, init) => {
      const path = pathOf(target);
      let stopped = false;
      const e = {
        type, isTrusted: true, button: 0, buttons: 0, ...(type.startsWith("pointer") && { pointerId: 1, pointerType: "mouse" }), ...init,
        on: target, composedPath: () => path, preventDefault() { e.prevented = true; }, stopPropagation() { stopped = true; },
      };
      for (const capture of [true, false]) {
        for (const at of capture ? [...path].reverse() : path) {
          if (stopped) return;
          for (const l of listeners) if (l.target === at && l.type === type && l.capture === capture) l.handler(e);
        }
      }
    };
    // One task of the browser: the events `types` on `target`, and then a click on `clicked`.
    const send = (target, types, init, clicked) => {
      for (const type of types.split(" ")) dispatch(target, type, init);
      if (clicked) dispatch(clicked, "click", { detail: 1 });
      for (const run of timers.splice(0)) run();
    };
    // The mouse. The first button that goes down sends a pointerdown and the last one that goes up
    // a pointerup; any other one sends a pointermove. All go to the element that captured the
    // mouse, from any place. Without it, a frame of the page keeps what happens above it. The
    // click of the main button goes to the captor or, in another browser, around the press and
    // the release (`clickOn`): to the pressed element, or to the body when the release is on
    // another one.
    const frame = doc.body.appendChild(doc.createElement("iframe"));
    captured.iframeEl = null; // it is not the frame of the assistant
    const mouse = { buttons: 0, clientX: 0, clientY: 0 };
    const mouseSends = (el, types, button, clicked) => {
      if (captor || el !== frame) send(captor || el, types, { ...mouse, button }, clicked);
      if (!mouse.buttons) captor = null;
    };
    let pressed = null;
    const down = (el, button = 0) => {
      const type = mouse.buttons ? "pointermove" : "pointerdown";
      mouse.buttons |= button ? 2 : 1;
      if (!button) pressed = el;
      mouseSends(el, `${type} mousedown`, button);
    };
    const up = (el, button = 0, clicks = !button) => {
      mouse.buttons &= button ? ~2 : ~1;
      const around = el === pressed ? el : doc.body;
      mouseSends(el, `${mouse.buttons ? "pointermove" : "pointerup"} mouseup`, button, clicks && (clickOn === "captor" && captor ? captor : around));
    };
    const move = (el, clientX, clientY) => {
      Object.assign(mouse, { clientX, clientY });
      mouseSends(el, "pointermove mousemove", -1);
    };
    const loseCapture = () => {
      const el = captor;
      captor = null;
      if (el) send(el, "lostpointercapture", { ...mouse });
    };
    // The frame of the assistant tells the height of its content.
    let told = 0;
    const tellHeight = (height) => {
      const tell = (data) => send(win, "message", { origin: INSTANCE_ORIGIN, source: captured.iframeEl.contentWindow, data });
      if (!told) tell({ type: "cinatra.embed.ready", protocolVersion: 2, nonce: "sizeNonce0123456789abcdef", seq: 0 });
      const { correlationId } = captured.windowPosts[0].msg;
      tell({ type: "cinatra.embed.resize", protocolVersion: 2, correlationId, seq: ++told, height });
    };
    // The page: a part of it, and a control that lets no event out.
    const [page, control] = ["p", "button"].map((tag) => doc.body.appendChild(doc.createElement(tag)));
    for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel", "mousedown", "mousemove", "mouseup", "contextmenu", "click"]) {
      control.addEventListener(type, (e) => e.stopPropagation());
    }
    const { "cw-circle": button, "cw-widget": panel, "cw-close": close, "cw-resize": corner } = captured.byClass;
    return {
      win, root: doc.documentElement, page, control, frame, button, panel, close, corner, boxes, focus, dispatch, send, mouse, down, up, move, loseCapture, tellHeight,
      click: (el) => { down(el); up(el); },
      enter: (el) => send(el, "click", { detail: 0 }),
      drag: (el, x, y, end) => { Object.assign(mouse, { clientX: 0, clientY: 0 }); down(el); move(end, x, y); up(end); },
      // The size of the browser window, and the space that its scrollbars take.
      setWindow: (width, height, bars = 0, compatMode = "CSS1Compat") => {
        doc.compatMode = compatMode;
        const [view, other] = compatMode === "BackCompat" ? [doc.body, doc.documentElement] : [doc.documentElement, doc.body];
        Object.assign(win, { innerWidth: width, innerHeight: height });
        Object.assign(view, { clientWidth: width - bars, clientHeight: height - bars });
        Object.assign(other, { clientWidth: width, clientHeight: 9000 }); // as high as the whole page
        send(win, "resize");
      },
      isOpen: () => panel.style.display !== "none",
      // "window" or "button": the one that shows.
      shows: () => [["window", panel], ["button", button]].filter(([, el]) => el.style.display !== "none").map(([name]) => name).join(" and "),
    };
  };

  {
    const w = await startWindow();
    const seen = [w.shows()];
    for (const step of [() => w.click(w.button), () => w.click(w.close), () => w.enter(w.button), () => w.enter(w.close)]) { step(); seen.push(w.shows()); }
    check("window: the open window takes the place of the round button, and its close control brings the button back",
      seen.join() === "button,window,button,window,button");
    const expected = [[w.close, false], [w.button, false], [w.close, true], [w.button, true]];
    check("focus: it goes to the close control on opening and to the round button on closing, with the ring after a key and without it after the mouse",
      w.focus.length === 4 && expected.every(([el, ring], i) => w.focus[i][0] === el && w.focus[i][1] === ring));
  }

  {
    const w = await startWindow();
    let got = 0;
    w.control.addEventListener("click", () => { got++; });
    w.click(w.button);
    w.click(w.control);
    check("window: a click on a control of the page that stops its click closes the window, and the control gets it", !w.isOpen() && got === 1);
  }

  {
    // One table for the drag of the round button and of the corner: the orders in which the main
    // button (L) and the right button (R) of the mouse and a finger (F) go down (+) and up (-),
    // and what else can happen in a drag. Each step has an outcome in the second column.
    //
    // Steps. "it", "page", "ctrl", "frame", "out": the mouse moves by 10px, to the dragged element,
    // to the page, to a control of the page that stops each event, to a frame of the page, or out
    // of the browser. "end" is each of the five in turn, "away" is "page" and "ctrl". Lx, Rx: a
    // release that the page does not get; the mouse is then 10px further. Fx: the finger moves and
    // its pointer is cancelled. "cancel": the browser cancels the mouse pointer. "free": the
    // element loses the capture of the mouse. "gone", "back": the widget leaves the page and comes
    // back. "script": a script of the page clicks, and the other part shows. Ls: a script does that
    // while the main button goes up.
    //
    // Outcomes. First what the page got: the target (i, p, c, o; e for "end", a for "away", f for
    // the finger, w for the window) and the buttons that are down, or "v", "x", "^" for a pointer
    // that comes down, is cancelled, goes up, "m" for a menu, "k" for a click; "-" is no event.
    // Then "+" when the element followed this move by 10px, "~" when another step moved it. Then
    // "d" when a next move with the main button moves it, "." when not. "!" is the other
    // part shows now, "?" the same, but for the corner after a click on the page and for the round
    // button after a tap on it only. A third column has the outcomes when that tap changes nothing.
    // Each "L-" sends a click here; Chrome sends none after a right button that went up.
    const table = [
      ["L+ end L- it", "i1d i1+d i0k. i0."],
      ["L+ end Lx it", "i1d i1+d -d i0."],
      ["L+ menu Lx it", "i1d i1md -d i0."],
      ["L+ away Lx L+ away L- it", "i1d i1+d -d i1. a1. a0k.? i0."],
      ["L+ away R+ Lx L+ away R- L- it", "i1d i1+d i3md -d i3. a3. a1. a0k.? i0."],
      ["L+ it Lx L+ out L- it L+ end L- it", "i1d i1+d -d i1. o1. o0. i0. i1d i1+d i0k. i0."],
      ["away L+ it L-", "a0. a1. i1. i0k.?"],
      ["L+ end L- it R+ it R- it", "i1d i1+d i0k. i0. i2m. i2. i0. i0."],
      ["L+ it R+ end L- end R- it", "i1d i1+d i3md i3+d i2k. e2. e0. i0."],
      ["L+ it R+ it R- end L- it", "i1d i1+d i3md i3+d i1d i1+d i0k. i0."],
      ["L+ end R+ L- it R- it", "i1d i1+d i3md i2k. i2. i0. i0."],
      ["L+ end R+ R- L- it", "i1d i1+d i3md i1d i0k. i0."],
      ["L+ it R+ Lx it R- it", "i1d i1+d i3md -d i2. i0. i0."],
      ["L+ it R+ it Rx end L- it", "i1d i1+d i3md i3+d -d i1+d i0k. i0."],
      ["R+ it L+ end L- end R- it", "i2m. i2. i3d i3+d i2k. e2. e0. i0."],
      ["R+ it L+ it R- end L- it", "i2m. i2. i3d i3+d i1d i1+d i0k. i0."],
      ["R+ it R- it L+ end L- it", "i2m. i2. i0. i0. i1d i1+d i0k. i0."],
      ["away R+ it L+ end L- end R- it", "a0. a2m. i2. i3d i3+d i2k. e2. e0. i0."],
      ["away R+ it L+ it R- end L- it", "a0. a2m. i2. i3d i3+d i1d i1+d i0k. i0."],
      ["R+ away L+ away L- away R- away", "i2m. a2. a3. a3. a2k.? a2. a0. a0."],
      ["R+ away L+ away R- away L- away", "i2m. a2. a3. a3. a1. a1. a0k.? a0."],
      ["L+ end F+ L- it Fx it", "i1d i1+d fvd i0k. i0. fx. i0."],
      ["L+ end F+ Fx L- it", "i1d i1+d fvd fxd i0k. i0."],
      ["L+ it F+ it Fx end L- it", "i1d i1+d fvd i1+d fxd i1+d i0k. i0."],
      ["L+ it F+ end L- it Fx it", "i1d i1+d fvd i1+d i0k. i0. fx. i0."],
      ["F+ it L+ it Fx end L- it", "fv. i0. i1d i1+d fxd i1+d i0k. i0."],
      ["F+ it L+ end L- it Fx it", "fv. i0. i1d i1+d i0k. i0. fx. i0."],
      ["L+ it F+ F- L- it", "i1d i1+d fvd f^k.! i0k. i0.", "i1d i1+d fvd f^kd i0k. i0."],
      ["L+ it F+ it F- end L- it", "i1d i1+d fvd i1+d f^k.! e1. e0k. i0.", "i1d i1+d fvd i1+d f^kd i1+d i0k. i0."],
      ["F+ it L+ it F- end L- it", "fv. i0. i1d i1+d f^k.! e1. e0k. i0.", "fv. i0. i1d i1+d f^kd i1+d i0k. i0."],
      ["L+ it F+ end L- it F- it", "i1d i1+d fvd i1+d i0k. i0. f^k.? i0."],
      ["F+ it L+ end L- it F- it", "fv. i0. i1d i1+d i0k. i0. f^k.? i0."],
      ["L+ it blur end L- it", "i1d i1+d wd i1+d i0k. i0."],
      ["L+ it blur Lx it", "i1d i1+d wd -d i0."],
      ["L+ it cancel end L- it", "i1d i1+d ix. e1. e0k. i0."],
      ["L+ it free end L- it", "i1d i1+d -d e1+d e0k. i0."],
      ["L+ it gone away L- away back it", "i1d i1+d -d a1+d a0. a0. -. i0."],
      ["L+ it script end L- it", "i1d i1+d sk.! e1. e0k. i0."],
      ["L+ it Ls it", "i1d i1+d i0k.! i0."],
    ];
    const nexts = {
      "a click": (w, el) => w.click(el),
      "Enter": (w, el) => w.enter(el),
      "a click whose pointerdown the page cancelled": (w, el) => { w.send(el, "pointerdown", { buttons: 1 }); w.send(el, "pointerup", {}, el); },
    };
    const play = async (dragged, steps, finger, clickOn) => {
      const w = await startWindow({ clickOn });
      if (dragged === "corner") w.click(w.button);
      // How far the drag came: both grow by 10 when it follows a move of 10px to the left and up.
      const far = () => (dragged === "button"
        ? [500 - parseFloat(w.button.style.left || "500"), 500 - parseFloat(w.button.style.top || "500")]
        : [parseFloat(w.panel.style.width), parseFloat(w.panel.style.height)]);
      w.boxes.set(w.button, { get left() { return 500 - far()[0]; }, get top() { return 500 - far()[1]; } });
      w.boxes.set(w.panel, { get width() { return far()[0]; }, get height() { return far()[1]; } });
      const follows = (move) => {
        const [x, y] = far();
        move();
        return far()[0] === x + 10 && far()[1] === y + 10;
      };
      const places = { i: w[dragged], p: w.page, c: w.control, o: w.root, w: w.win };
      const letter = (el) => Object.keys(places).find((name) => places[name] === el);
      const got = []; // the events of one step, as the window sees them first
      for (const type of ["pointerdown", "pointerup", "pointercancel", "mousedown", "mousemove", "mouseup", "contextmenu", "click", "blur"]) {
        w.win.addEventListener(type, (e) => got.push(e), true);
      }
      let gone = false;
      let at = "it";
      const el = (where) => {
        if (where === "it") return !gone && w.isOpen() === (dragged === "corner") ? w[dragged] : w.page;
        return { page: w.page, ctrl: w.control, frame: w.frame, out: w.root }[where];
      };
      const move = () => w.move(el(at), w.mouse.clientX - 10, w.mouse.clientY - 10);
      let fingerOn;
      const touch = { pointerId: 2, pointerType: "touch" };
      const does = {
        "L+": () => w.down(el(at)),
        "L-": () => w.up(el(at), 0, at !== "out" && !gone),
        Lx: () => { w.mouse.buttons &= ~1; w.mouse.clientX -= 10; },
        "R+": () => { w.down(el(at), 2); does.menu(); },
        "R-": () => w.up(el(at), 2),
        Rx: () => { w.mouse.buttons &= ~2; },
        "F+": () => { fingerOn = el(finger); w.send(fingerOn, "pointerdown", { ...touch, buttons: 1 }); },
        Fx: () => {
          w.send(fingerOn, "pointermove", { ...touch, button: -1, buttons: 1 });
          w.send(fingerOn, "pointercancel", touch);
        },
        "F-": () => {
          w.send(fingerOn, "pointerup", touch);
          w.send(fingerOn, "mousemove", { clientX: 0, clientY: 0 });
          w.send(fingerOn, "mousedown", { buttons: 1, clientX: 0, clientY: 0 });
          w.send(fingerOn, "mouseup", { clientX: 0, clientY: 0 }, fingerOn);
        },
        menu: () => w.send(el(at), "contextmenu", { ...w.mouse }),
        blur: () => w.send(w.win, "blur"),
        cancel: () => { w.send(w[dragged], "pointercancel"); w.loseCapture(); },
        free: () => w.loseCapture(),
        gone: () => { gone = true; w.loseCapture(); },
        back: () => { gone = false; },
        script: () => w.send(w.isOpen() ? w.page : w.button, "click", { isTrusted: false }),
        Ls: () => {
          w[dragged].addEventListener("mouseup", () => w.dispatch(w.isOpen() ? w.page : w.button, "click", { isTrusted: false }));
          does["L-"]();
        },
      };
      const seen = steps.map((step) => {
        got.length = 0;
        const open = w.isOpen();
        let followed = "";
        const before = far().join();
        if (!does[step]) { at = step; followed = follows(move) ? "+" : ""; }
        else { does[step](); followed = far().join() === before ? "" : "~"; }
        const [first] = got;
        const has = (type) => got.some((e) => e.type === type);
        let what = "-";
        if (first) {
          what = first.isTrusted ? letter(first.on) : "s";
          if (has("pointercancel")) what += "x";
          else if (first.pointerType === "touch") what += has("pointerup") ? "^" : "v";
          else if (first.isTrusted && first.type !== "blur") what += got.findLast((e) => e.type !== "click").buttons;
          what += (has("contextmenu") ? "m" : "") + (has("click") ? "k" : "");
        }
        return { what: what + followed, turned: w.isOpen() !== open };
      });
      // A move with the main button down, and no press before it: a press ends the old drag.
      const drags = () => {
        const before = far().join();
        w.send(w.page, "pointermove mousemove", { button: -1, buttons: 1, clientX: w.mouse.clientX - 10, clientY: w.mouse.clientY - 10 });
        return far().join() !== before;
      };
      return { w, seen, drags };
    };
    // Each step has an outcome, and no two rows have the same ones.
    const doubtful = table.filter(([steps, outcome, other = outcome], i) =>
      [outcome, other].some((one) => steps.split(" ").length !== one.split(" ").length) ||
      table.findIndex((row) => row[1] === outcome) !== i).map(([steps]) => `${steps}: outcomes are not its own`);
    for (const [name, dragged] of [["the round button", "button"], ["the corner of the window", "corner"]]) {
      const wrong = [...doubtful];
      for (const [row, outcome, unchanged = outcome] of table) {
        const ends = row.includes("away") ? ["page", "ctrl"] : ["it", "page", "ctrl", "frame", "out"];
        // No button and no finger of a person goes down outside of the page.
        const places = !/end|away/.test(row) ? [""] : /end [RF]\+/.test(row) ? ends.slice(0, 3) : ends;
        for (const [end, finger, clickOn] of places.flatMap((place) => (row.includes("F") ? ["page", "it"] : ["page"]).flatMap((on) =>
          [[place, on, "captor"], [place, on, "around"]]))) {
          const steps = row.replace(/end|away/g, end).split(" ");
          const counts = (finger === "page") === (dragged === "corner");
          let turned = false;
          let state = "";
          const expected = (counts ? outcome : unchanged).split(" ").map((one, i) => {
            let token = one.replace(/^[ea]/, end[0]).replace(/^f/, finger[0]).replace("?", counts ? "!" : "");
            if (end === "out" && steps[i] === "L-") token = token.replace("k", "");
            if (end === "frame" && one[0] === "e") token = `-${state}`; // the frame keeps the event
            if (turned) token = token.replace(/^i/, "p"); // the dragged element does not show any more
            turned = turned || token.endsWith("!");
            state = token.includes("d") ? "d" : ".";
            return token;
          }).join(" ");
          const seen = [];
          for (let n = 1; n <= steps.length; n++) {
            const { seen: all, drags } = await play(dragged, steps.slice(0, n), finger, clickOn);
            const last = all.at(-1);
            seen.push(last.what + (drags() ? "d" : ".") + (last.turned ? "!" : ""));
          }
          const which = `${steps.join(" ")} (click on ${clickOn}${row.includes("F") ? `, finger on ${finger}` : ""})`;
          if (seen.join(" ") !== expected) wrong.push(`${which}: ${seen.join(" ")} and not ${expected}`);
          for (const [next, useIt] of Object.entries(nexts)) {
            const { w } = await play(dragged, steps, finger, clickOn);
            const open = w.isOpen();
            if (w.button.style.cursor) wrong.push(`${which}: the cursor stays`);
            useIt(w, open ? w.page : w.button);
            if (w.isOpen() === open) wrong.push(`${which}, then ${next}: no change`);
          }
        }
      }
      check(`drag: ${name} follows the main button of the mouse only and until its release, the click of the release changes nothing, the next one counts` +
        (wrong.length ? `; ${wrong.length} wrong, the first ones: ${wrong.slice(0, 3).join("; ")}` : ""), wrong.length === 0);
    }
  }

  {
    const w = await startWindow();
    const presses = [];
    const onPage = []; // the presses that reach the page
    w.win.addEventListener("mousedown", (e) => presses.push(e), true);
    w.win.addEventListener("mousedown", (e) => onPage.push(e));
    w.boxes.set(w.button, { left: 500, top: 400 });
    w.drag(w.button, 3, -3, w.button);
    const opened = w.isOpen();
    w.drag(w.corner, -10, -10, w.page);
    w.click(w.page);
    w.drag(w.button, 4, 0, w.button);
    check("drag: a press of the round button that moves by 3px is a click, one that moves by 4px is a drag",
      opened && !w.isOpen() && w.button.style.left === "504px" && w.button.style.top === "400px");
    check("drag: the press of the mouse on the round button and on the corner selects no text and leaves the focus",
      presses.map((e) => `${[w.button, w.corner, w.page].indexOf(e.on)}${e.prevented ? " prevented" : ""}`).join() === "0 prevented,1 prevented,2,0 prevented");
    check("drag: the press of the mouse on the corner does not reach the page, the other ones do",
      onPage.map((e) => [w.button, w.corner, w.page].indexOf(e.on)).join() === "0,2,0");
  }

  {
    const w = await startWindow();
    let error = "";
    const byScript = { isTrusted: false, pointerId: 0, buttons: 1, clientX: 0, clientY: 0 };
    try { w.send(w.button, "pointerdown", byScript); } catch (e) { error = e.message; }
    w.send(w.page, "pointermove", { ...byScript, button: -1, clientX: 50, clientY: 50 });
    const still = !w.button.style.left;
    w.click(w.button);
    check("drag: a pointerdown that a script sends gives no error and starts no drag, and the next click counts", error === "" && still && w.isOpen());
  }

  {
    const w = await startWindow();
    w.click(w.button);
    w.tellHeight(500);
    const grown = w.panel.style.height;
    w.boxes.set(w.panel, { width: 580, height: 555 });
    w.drag(w.corner, 0, -20, w.page);
    w.tellHeight(600);
    check("size: the window grows with its conversation until a drag of the corner sets the height",
      `${grown} ${w.panel.style.height}` === "555px 575px");
  }

  {
    const w = await startWindow();
    w.click(w.button);
    w.boxes.set(w.panel, { width: 452, height: 652 });
    w.drag(w.corner, 100, 100, w.page);
    check("size: a drag of the corner starts from the drawn size, not from the wanted one",
      w.panel.style.width === "352px" && w.panel.style.height === "552px");
  }

  for (const [mode, width, height, bars, limit] of [
    ["CSS1Compat", 1000, 700, 15, "937px 637px"],
    ["BackCompat", 1100, 760, 20, "1032px 692px"],
  ]) {
    const w = await startWindow();
    w.setWindow(width, height, bars, mode);
    w.click(w.button);
    w.boxes.set(w.panel, { width: 580, height: 460 });
    w.drag(w.corner, -5000, -5000, w.page);
    const largest = `${w.panel.style.width} ${w.panel.style.height}`;
    w.drag(w.corner, 5000, 5000, w.page);
    check(`size: a drag of the corner stops 48px below the browser window without its scrollbars, and at 320 by 460px (${mode})`,
      largest === limit && `${w.panel.style.width} ${w.panel.style.height}` === "320px 460px");
  }

  for (const [mode, width, height, bars, limit, smaller] of [
    ["CSS1Compat", 1000, 700, 15, "925px 625px", "725px 525px"],
    ["BackCompat", 1100, 760, 20, "1020px 680px", "720px 520px"],
  ]) {
    const w = await startWindow();
    const place = () => `${w.button.style.left} ${w.button.style.top}`;
    w.setWindow(width, height, bars, mode);
    const before = place(); // nobody moved it: the style sheet holds its place
    w.drag(w.button, 5000, 5000, w.button);
    const first = place();
    w.setWindow(800, 600, bars, mode);
    const then = place();
    w.setWindow(width, height, bars, mode);
    const back = place();
    w.setWindow(width + 100, height + 100, bars, mode);
    check(`drag: the round button stops at the scrollbars, stays on the screen when the browser window gets smaller, and then goes back to its place (${mode})`,
      !/px/.test(before) && [first, then, back, place()].join() === [limit, smaller, limit, limit].join());
  }

  {
    // A phone of 360 by 740px. Its keyboard takes the lower 300px, then the part that shows
    // moves down by 100px. The box stands where the script puts its lower edge.
    const seen = { width: 360, height: 740, offsetLeft: 0, offsetTop: 0, scale: 1 };
    const w = await startWindow({ visualViewport: seen });
    w.boxes.set(w.panel, { right: 336, get bottom() { return 740 - parseFloat(w.panel.style.bottom || "24"); } });
    w.click(w.button);
    seen.height = 440;
    w.send(seen, "resize");
    const { bottom, maxWidth, maxHeight } = w.panel.style;
    seen.offsetTop = 100;
    w.send(seen, "scroll");
    check("size: the window stays in the part of the page that shows above the keyboard of a phone, and follows it",
      bottom === "324px" && /\b392px\b/.test(maxHeight) && /\b312px\b/.test(maxWidth) && w.panel.style.bottom === "224px");
  }

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}

main();

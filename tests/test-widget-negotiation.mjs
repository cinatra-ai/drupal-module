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
const FALLBACK_CSS = fs.readFileSync(path.join(__dirname, "..", "css", "cinatra-fallback.css"), "utf8");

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

// In the page: each parent up to the root element holds the element (`isConnected` in a
// browser). An element that the script makes and never inserts is not in the page.
function inPage(el) {
  if (!el || el._tag === "html") return !!el;
  return el.host ? inPage(el.host) : !!el.parentNode && el.parentNode.children.includes(el) && inPage(el.parentNode);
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
        // A check finds an element by its class only while the element is in the page.
        if (captured) { Object.defineProperty(captured.byClass, v, { configurable: true, get: () => (inPage(this) ? this : undefined) }); }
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
        } else if (type === "load") {
          this._loadHandlers.push(handler);
        }
      },
      removeEventListener() {},
      querySelector() { return null; },
      attachShadow() {
        attachShadowCount++;
        const sh = makeStubEl(false);
        sh.host = this;
        if (isRoot) { this.shadowRoot = sh; }
        return sh;
      },
      focus() {},
      getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
    };
    if ((tag || "div") === "iframe") {
      // The frame window: the bridge captures it as `frameWindow` and posts the
      // CONTEXT message to it (addressed to the Cinatra origin). Record every post.
      const frameWindow = {
        postMessage(msg, targetOrigin) {
          if (captured) { captured.windowPosts.push({ msg, targetOrigin }); }
        },
      };
      // As in a browser: a frame has a window only while it is in the page.
      Object.defineProperty(el, "contentWindow", { get: () => (inPage(el) ? frameWindow : null) });
      if (captured) { captured.iframeEl = el; }
    }
    return el;
  }

  const rootEl = sharedRoot || makeStubEl(true);

  const html = makeStubEl(false, "html");
  Object.assign(html, { clientWidth: 1280, clientHeight: 800 });
  const [head, body] = ["head", "body"].map((tag) => html.appendChild(makeStubEl(false, tag)));
  body.appendChild(rootEl);

  const documentStub = {
    getElementById(id) { return id === "cinatra-root" ? rootEl : null; },
    createElement(tag) { return makeStubEl(false, tag); },
    createElementNS() { return makeStubEl(false, "svg"); },
    querySelector() { return null; },
    addEventListener() {},
    // Recorded, so a test can prove that no message from the frame makes the
    // widget dispatch an event on the page.
    dispatchEvent(ev) { if (captured) { captured.documentEvents.push(ev); } return true; },
    documentElement: html,
    head,
    body,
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

// Click the round button: the panel opens and the frame mounts.
function openPanel(captured) {
  const circle = captured.byClass["cw-circle"];
  for (const h of (circle ? circle._clickHandlers : [])) { try { h({}); } catch (_) {} }
}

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
  return { textarea: null, byClass: {}, iframeEl: null, iframeSrc: null, windowPosts: [], documentEvents: [] };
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
  openPanel(captured);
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
    openPanel(captured);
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
    openPanel(captured);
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
    check("panel open: sandboxed iframe framed at /embed/assistant (disambiguators only, NO credential in URL)", inPage(iframe) && srcOk && noTokenInUrl);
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
    // Each boot mints the same ids here, so the stored id gets a value that no boot can mint.
    const [threadKey] = store._map.keys();
    const mintedId = JSON.parse(store.getItem(threadKey)).id;
    const KEPT_THREAD = "KEPTthreadIDofpage1234";
    store.setItem(threadKey, JSON.stringify({ id: KEPT_THREAD, at: firstStoredAt }));
    const second = await driveToMountedFrame(undefined, { localStorage: store });
    second.deliverToBridge({ origin: INSTANCE_ORIGIN, source: second.frameWin, data: readyMsgV2("threadNonce01234567890b") });
    await flush(30);
    const secondMsg = second.captured.windowPosts[0] && second.captured.windowPosts[0].msg;

    check(
      "reload -> the CONTEXT resumes the SAME thread (history survives the page load)",
      !!firstMsg && !!secondMsg &&
        ID_PATTERN.test(firstMsg.session.threadId) &&
        mintedId === firstMsg.session.threadId &&
        secondMsg.session.threadId === KEPT_THREAD,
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
            entry.id === KEPT_THREAD &&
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
  // THE WINDOW AND THE ROUND BUTTON. The real script runs on the stubs, a person clicks
  // and drags, and each check reads what the script did to the elements. The stubs have no
  // layout: `boxes` holds the box that an element reports when the script measures it.
  // Four rules of a browser are in the stubs: an event goes from the window down to its
  // target and back up, a press moves the focus to the pressed control or else to the body,
  // an element that does not show cannot be pressed and cannot have the focus, and what the
  // mouse does above a frame goes into the frame, unless an element captured the pointer.
  // After a captured drag one browser sends the click to the element that captured the
  // pointer, another one to the nearest element around the press and the release (`clickOn`).
  // -------------------------------------------------------------------------
  const startWindow = async (visualViewport, clickOn = "captured") => {
    const captured = newCaptured();
    const env = makeEnv(() => Promise.resolve({ ok: true, status: 200 }), undefined, captured);
    const { document: doc, window: win } = env.sandbox;
    const { documentElement: root, body: page } = doc;
    const listeners = [];
    const listen = (target) => {
      const add = target.addEventListener;
      target.addEventListener = (type, handler, capture) => {
        listeners.push({ target, type, handler, capture: capture === true });
        if (add) add.call(target, type, handler);
      };
    };
    const way = (target) => (target === win || target === visualViewport ? [target]
      : target === doc ? [doc, win] : [target, ...way(target.parentNode || target.host || doc)]);
    const send = (target, type, init) => {
      const path = way(target);
      const e = {
        composedPath: () => path,
        preventDefault() { e.prevented = true; },
        stopPropagation() { e.stopped = true; },
        stopImmediatePropagation() { e.stopped = e.ended = true; },
        ...init,
      };
      for (const capture of [true, false]) {
        for (const at of capture ? [...path].reverse() : path) {
          if (e.stopped) return e;
          for (const l of listeners) if (!e.ended && l.target === at && l.type === type && l.capture === capture) l.handler(e);
        }
      }
      return e;
    };
    // On the screen: in the page, and no element around it is hidden.
    const shown = (el) => inPage(el) && (el === root ||
      (el.style.display !== "none" && el.style.visibility !== "hidden" && !el.hidden && shown(el.parentNode || el.host)));
    const boxes = new Map();
    const rings = [];
    let active = page;
    let holder = null; // the element that captured the pointer
    const focused = () => (shown(active) ? active : page);
    const takesFocus = (el) => shown(el) && ["a", "button", "input"].includes(el._tag);
    const create = doc.createElement;
    doc.createElement = (tag) => {
      const el = create(tag);
      listen(el);
      el.focus = (options) => { if (takesFocus(el)) { active = el; rings.push(options && options.focusVisible); } };
      el.blur = () => { if (active === el) active = page; };
      el.setPointerCapture = () => { holder = el; };
      el.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, ...boxes.get(el) });
      return el;
    };
    [doc, win, page].forEach(listen);
    page.blur = () => {};
    if (visualViewport) { listen(visualViewport); win.visualViewport = visualViewport; }
    vm.runInNewContext(WIDGET_SRC, env.sandbox, { filename: "cinatra-widget.js" });
    await flush();
    const shadow = env.rootEl.shadowRoot;
    const inShadow = (el) => way(el).includes(shadow);
    Object.defineProperty(doc, "activeElement", { get: () => (inShadow(focused()) ? env.rootEl : focused()) });
    Object.defineProperty(shadow, "activeElement", { get: () => (inShadow(focused()) ? focused() : null) });
    // A step on an element that does not show is an error of its own, and nothing is sent.
    const usable = (el) => {
      if (!shown(el)) check(`a person uses ${el ? el._className || el._tag : "an element"}, but it does not show`, false);
      return shown(el);
    };
    const mouse = { pointerId: 1, pointerType: "mouse", clientX: 0, clientY: 0, button: 0, buttons: 0 };
    const emit = (el, step) => {
      const target = holder || el;
      if (target._tag === "iframe") return {};
      send(target, `pointer${step}`, mouse);
      return send(target, `mouse${step}`, mouse);
    };
    let pressed = null;
    const press = (el, button = 0) => {
      if (!usable(el)) return;
      pressed = el;
      Object.assign(mouse, { clientX: 0, clientY: 0, button, buttons: button === 2 ? 2 : 1 });
      if (!emit(el, "down").prevented) active = takesFocus(el) ? el : page;
    };
    // `x` and `y` count from the press; `over` is the element under the mouse.
    const move = (x, y, over, buttons = mouse.buttons) => {
      Object.assign(mouse, { clientX: x, clientY: y, buttons });
      emit(over, "move");
    };
    const letGo = () => { const el = holder; holder = null; if (el) send(el, "lostpointercapture", mouse); };
    const release = (over) => {
      if (!usable(over)) return;
      const captured = holder;
      mouse.buttons = 0;
      emit(over, "up");
      letGo();
      if (over._tag === "iframe" && !captured) return; // the frame got the release
      const target = captured && clickOn === "captured" ? captured : way(pressed).find((el) => way(over).includes(el));
      if (mouse.button === 0) send(target, "click", { detail: 1 });
    };
    // The browser takes the pointer away, for example for a gesture of the system.
    const cancel = () => { mouse.buttons = 0; if (holder) send(holder, "pointercancel", mouse); letGo(); };
    const click = (el) => { press(el); release(el); };
    // A finger. The mouse events come after a tap only.
    const finger = { pointerId: 2, pointerType: "touch", clientX: 0, clientY: 0, button: 0, buttons: 1 };
    const swipe = (el, dx, dy) => {
      if (!usable(el)) return;
      send(el, "pointerdown", finger);
      send(el, "pointermove", { ...finger, clientX: dx, clientY: dy });
      send(el, "pointerup", { ...finger, clientX: dx, clientY: dy, buttons: 0 });
    };
    const tap = (el) => {
      swipe(el, 0, 0);
      for (const step of ["mousemove", "mousedown", "mouseup"]) send(el, step, { clientX: 0, clientY: 0 });
      send(el, "click", { detail: 1 });
    };
    // The Tab key moves the focus to `el`. Enter then makes a click with `detail` 0.
    const tabTo = (el) => { if (usable(el)) active = el; };
    const enter = (el) => { tabTo(el); if (focused() === el) send(el, "click", { detail: 0 }); };
    const escape = () => { for (const type of ["keydown", "keyup"]) send(focused(), type, { key: "Escape", code: "Escape" }); };
    // Press on `el`, move by (dx, dy) to `end`, release there.
    const drag = (el, dx, dy, end) => { press(el); move(dx, dy, end); release(end); };
    // The size of the browser window, and the space that its scrollbars take.
    const setWindow = (width, height, bars = 0) => {
      Object.assign(win, { innerWidth: width, innerHeight: height });
      Object.assign(root, { clientWidth: width - bars, clientHeight: height - bars });
      send(win, "resize");
    };
    // A message of the assistant. Its frame is there from the first opening on.
    let seq = 0;
    const assistant = (type, fields) => {
      const say = (data) => env.messageListeners.forEach((l) =>
        l({ origin: INSTANCE_ORIGIN, source: captured.iframeEl.contentWindow, data: { protocolVersion: 2, ...data } }));
      if (!seq) say({ type: "cinatra.embed.ready", nonce: "windowNonce0123456789abc", seq: 0 });
      const { correlationId } = captured.windowPosts[0].msg;
      say({ type: `cinatra.embed.${type}`, correlationId, seq: ++seq, ...fields });
    };
    const assistantAsks = () => assistant("focus", { focus: true });
    const { "cw-circle": button, "cw-widget": panel, "cw-close": close, "cw-resize": corner, "cw-a11y-live": status } = captured.byClass;
    const [input, link, control, pageFrame] = ["input", "a", "button", "iframe"].map((tag) => page.appendChild(doc.createElement(tag)));
    captured.iframeEl = null; // the frame of the page is not the frame of the assistant
    return {
      root, send, shown, boxes, rings, focused, press, move, release, cancel, click, swipe, tap, tabTo, enter, escape, drag,
      setWindow, assistant, assistantAsks, mouse, page, input, link, control, pageFrame, assistantFrame: () => captured.iframeEl,
      button, panel, close, corner, status, css: shadow.children[0].textContent,
    };
  };

  {
    const { shown, rings, click, enter, button, panel, close } = await startWindow();
    const before = shown(button) && !shown(panel);
    click(button);
    const opened = shown(panel) && shown(close) && !shown(button);
    click(close);
    check("window: on opening the window shows and the round button does not, the close control turns this back",
      before && opened && !shown(panel) && shown(button));
    enter(button);
    enter(close);
    check("window: the script asks for the focus ring after a key and not after the mouse", rings.join() === "false,false,true,true");
  }

  {
    // Each way to close the window with each way to open it again.
    const closings = [
      ["a click on the close control", (w) => w.click(w.close), "button", "the round button"],
      ["Enter on the close control", (w) => w.enter(w.close), "button", "the round button"],
      ["a click beside the window", (w) => w.click(w.page), "page", "the page"],
      ["a click into an input of the page", (w) => w.click(w.input), "input", "that input"],
      ["a click on a link of the page", (w) => w.click(w.link), "link", "that link"],
      ["Enter on a link of the page", (w) => w.enter(w.link), "link", "that link"],
    ];
    const openings = [(w) => w.click(w.button), (w) => w.enter(w.button), (w) => w.assistantAsks()];
    for (const [name, closeIt, place, placeName] of closings) {
      const runs = [];
      for (const openIt of openings) {
        const w = await startWindow();
        w.click(w.button);
        closeIt(w);
        const closed = !w.shown(w.panel) && w.focused() === w[place];
        openIt(w);
        runs.push(closed && w.shown(w.panel) && w.focused() === w.close);
      }
      check(`focus: ${name} closes the window with the focus on ${placeName}; the mouse, Enter or a request of the assistant opens it with the focus on the close control`,
        runs.join() === "true,true,true");
    }
    const w = await startWindow();
    w.click(w.button);
    w.tabTo(w.input);
    w.assistantAsks();
    check("focus: a request of the assistant while the window is open leaves the focus where it is",
      w.shown(w.panel) && w.focused() === w.input);
    const kept = [];
    for (const place of ["close", "input"]) {
      const e = await startWindow();
      e.click(e.button);
      e.tabTo(e[place]);
      e.escape();
      kept.push(e.shown(e.panel) && !e.shown(e.button) && e.focused() === e[place]);
    }
    check("focus: Escape keeps the window open and the focus where it is, on the close control and in an input of the page",
      kept.join() === "true,true");
  }

  {
    // A control of the page that lets no other element see its click.
    const stops = [
      ["stopPropagation", (el, got) => el.addEventListener("click", (e) => { got.push("click"); e.stopPropagation(); })],
      ["stopImmediatePropagation in the capture phase", (el, got) => el.addEventListener("click", (e) => { got.push("click"); e.stopImmediatePropagation(); }, true)],
    ];
    for (const [name, stop] of stops) {
      const runs = [];
      for (const use of ["click", "enter"]) {
        const w = await startWindow();
        const got = [];
        stop(w.control, got);
        w.click(w.button);
        w[use](w.control);
        runs.push(!w.shown(w.panel) && w.shown(w.button) && got.join() === "click" && w.focused() === w.control);
      }
      check(`window: a click or Enter on a control of the page that calls ${name} closes the window; the control gets its click and keeps the focus`,
        runs.join() === "true,true");
    }
  }

  {
    // A control of the page that lets no other element see its press.
    const w = await startWindow(undefined, "around");
    w.control.addEventListener("pointerdown", (e) => e.stopPropagation());
    w.click(w.button);
    w.boxes.set(w.panel, { width: 580, height: 460 });
    w.drag(w.corner, 100, 0, w.page);
    const open = w.shown(w.panel);
    w.click(w.control);
    check("window: after a drag of the corner, a click on a control of the page that stops its press closes the window", open && !w.shown(w.panel));
  }

  {
    const { click, assistant, button, status } = await startWindow();
    const region = () => status && `${status.getAttribute("role")}, ${status.getAttribute("aria-live")}: ${status.textContent || ""}`;
    click(button);
    const steps = [region()];
    for (const [liveRegion, politeness] of [
      ["The answer is ready.", "polite"], ["The connection is lost.", "assertive"], ["The connection is back.", "polite"], ["Not for this region.", "off"],
    ]) {
      assistant("a11y", { liveRegion, politeness });
      steps.push(region());
    }
    check('status: before the first message the region for screen readers is in the page, with role="status" and aria-live="polite"',
      steps[0] === "status, polite: ");
    check("status: a message sets its text and its politeness, assertive too, and the next polite message sets it back",
      steps.slice(1, 4).join("|") === "status, polite: The answer is ready.|status, assertive: The connection is lost.|status, polite: The connection is back.");
    check("status: a message with another politeness changes nothing", steps[4] === steps[3]);
  }

  {
    const runs = [];
    for (const clickOn of ["captured", "around"]) {
      const { shown, boxes, page, click, drag, button, panel, corner } = await startWindow(undefined, clickOn);
      click(button);
      boxes.set(panel, { left: 24, top: 24, right: 476, bottom: 676, width: 452, height: 652 });
      drag(corner, 100, 100, page);
      const size = `${panel.style.width} ${panel.style.height}`;
      const open = shown(panel);
      click(page);
      runs.push({ size, open, closed: !shown(panel) });
    }
    check("size: a drag of the corner starts from the drawn size (452 by 652px), not from the wanted one",
      runs.every((r) => r.size === "352px 552px"));
    check("size: a drag of the corner that ends on the page keeps the window open, the next click there closes it, wherever the browser sends the click",
      runs.every((r) => r.open && r.closed));
  }

  {
    // Both drags, each with every way to end. `then` is the mouse after the end: its moves
    // go above the page and above the dragged element, with (1) or without (0) the button.
    const drags = [
      ["the corner", "corner", "assistantFrame", { width: 580, height: 460 }, [400, 200], (w) => `${w.panel.style.width} ${w.panel.style.height}`, "320px 460px"],
      ["the round button", "button", "pageFrame", { left: 700, top: 500 }, [-300, -200], (w) => `${w.button.style.left} ${w.button.style.top}${w.button.style.cursor || ""}`, "400px 300px"],
    ];
    const ends = [
      ["the release above a frame", (w, frame) => w.release(frame), [0]],
      ["a cancelled pointer", (w) => w.cancel(), [0]],
      ["a release that no event tells", () => {}, [0, 1]],
      ["a release while the right button stays down", () => {}, [2, 1]],
      ["pointerup alone", (w, frame, el) => w.send(el, "pointerup", w.mouse), [1]],
      ["pointercancel alone", (w, frame, el) => w.send(el, "pointercancel", w.mouse), [1]],
      ["lostpointercapture alone", (w, frame, el) => w.send(el, "lostpointercapture", w.mouse), [1]],
    ];
    for (const [name, key, frameKey, box, [dx, dy], read, result] of drags) {
      const pressed = async () => {
        const w = await startWindow();
        if (key === "corner") w.click(w.button);
        const el = w[key];
        w.boxes.set(key === "corner" ? w.panel : el, box);
        w.press(el);
        w.move(dx / 2, dy / 2, w.page);
        return { w, el, frame: key === "corner" ? w[frameKey]() : w[frameKey] };
      };
      for (const [endName, end, then] of ends) {
        const { w, el, frame } = await pressed();
        w.move(dx, dy, frame);
        end(w, frame, el);
        const places = [];
        for (const buttons of then) {
          for (const over of [w.page, el]) { w.move(-90, -90, over, buttons); places.push(read(w)); }
        }
        check(`drag: ${name} follows the mouse above a frame and stops with ${endName}; a later move of the mouse changes nothing`,
          places.every((p) => p === result) && w.shown(w.panel) === (key === "corner"));
      }
      // A finger comes down on the same element, moves and goes up while the mouse drags.
      const { w, el, frame } = await pressed();
      const half = read(w);
      w.swipe(el, -90, -90);
      const kept = read(w) === half;
      for (const type of ["pointercancel", "lostpointercapture"]) w.send(el, type, { pointerId: 2, pointerType: "touch", buttons: 0 });
      w.move(dx, dy, frame);
      w.release(frame);
      check(`drag: a finger on ${name} during a drag with the mouse neither moves nor ends the drag`, kept && half !== result && read(w) === result);
    }
  }

  {
    const w = await startWindow();
    const heights = [];
    const grow = (height) => { w.assistant("resize", { height }); heights.push(w.panel.style.height); };
    w.click(w.button);
    grow(500);
    w.boxes.set(w.panel, { width: 580, height: 555 });
    w.drag(w.corner, 0, 35, w.page);
    heights.push(w.panel.style.height);
    grow(600);
    grow(100);
    check("size: the window grows with the conversation until a drag of the corner; after it, the height stays",
      heights.join() === "555px,520px,520px,520px");
  }

  {
    const w = await startWindow();
    const size = () => `${w.panel.style.width} ${w.panel.style.height}`;
    w.boxes.set(w.button, { left: 700, top: 500 });
    w.swipe(w.button, -300, -200);
    w.press(w.button, 2);
    w.move(-300, -200, w.page);
    w.release(w.page);
    check("drag: a finger and the right mouse button do not drag the round button", w.button.style.left === undefined && !w.shown(w.panel));
    w.tap(w.button);
    const opened = w.shown(w.panel);
    const before = size();
    w.boxes.set(w.panel, { width: 580, height: 460 });
    w.swipe(w.corner, -200, -200);
    check("drag: a tap of a finger opens the window, and a finger does not drag its corner", opened && before === "580px 460px" && size() === before);
  }

  {
    const w = await startWindow();
    let seen = 0;
    w.page.addEventListener("mousedown", () => { seen++; });
    w.click(w.input);
    const start = seen;
    w.boxes.set(w.button, { left: 700, top: 500 });
    w.drag(w.button, -300, -200, w.page);
    const kept = w.focused() === w.input && w.button.style.left === "400px";
    w.click(w.button);
    const before = seen;
    w.boxes.set(w.panel, { width: 580, height: 460 });
    w.drag(w.corner, 100, 0, w.page);
    check("drag: a drag of the round button leaves the focus in the input of the page, a drag of the corner leaves it on the close control",
      kept && w.focused() === w.close && w.panel.style.width === "480px");
    check("drag: the mousedown on the corner does not reach the page", start === 1 && before > start && seen === before);
  }

  {
    // The click that ends the drag goes to the page here, so the round button does not see it.
    const opened = [];
    for (const use of ["tap", "click", "enter"]) {
      const w = await startWindow(undefined, "around");
      w.boxes.set(w.button, { left: 700, top: 500 });
      w.drag(w.button, -5000, -5000, w.page);
      const still = !w.shown(w.panel) && `${w.button.style.left} ${w.button.style.top}` === "0px 0px";
      w[use](w.button);
      opened.push(still && w.shown(w.panel));
    }
    check("drag: the round button stops at the left and the top edge; after a drag that ends beside it, the next tap, click or Enter opens the window",
      opened.join() === "true,true,true");
    const s = await startWindow();
    s.boxes.set(s.button, { left: 700, top: 500 });
    s.drag(s.button, 3, -3, s.button);
    const small = s.button.style.left === undefined && s.shown(s.panel);
    const f = await startWindow();
    f.boxes.set(f.button, { left: 700, top: 500 });
    f.drag(f.button, -4, 0, f.button);
    check("drag: a press that moves by 3px is a click and opens the window, one that moves by 4px is a drag",
      small && f.button.style.left === "696px" && !f.shown(f.panel));
  }

  {
    const { click, drag, setWindow, page, button, panel, corner, css } = await startWindow();
    setWindow(1000, 700, 15);
    click(button);
    drag(corner, -5000, -5000, page);
    check("size: a drag of the corner stops 48px below the window without its scrollbars (985 by 685px)",
      panel.style.width === "937px" && panel.style.height === "637px");
    const [, width, height] = css.match(/\.cw-widget \{[^}]*max-width: ([^;]+); max-height: ([^;]+);/) || [];
    check("size: the style sheet limits the window by 100%, which leaves out the scrollbars, in width and in height",
      width === "min(100% - 48px, 100vw - 48px)" && height === "min(100% - 48px, 100vh - 48px)");
  }

  {
    // A phone of 360 by 740px. Its keyboard takes the lower 300px, then the part that shows
    // moves down the page by 100px. The box stands where the script puts its lower edge.
    const seen = { width: 360, height: 740, offsetLeft: 0, offsetTop: 0, scale: 1 };
    const { send, boxes, click, button, panel } = await startWindow(seen);
    boxes.set(panel, { right: 336, get bottom() { return 740 - parseFloat(panel.style.bottom || "24"); } });
    click(button);
    const before = panel.style.bottom;
    seen.height = 440;
    send(seen, "resize");
    check("size: when the keyboard of a phone opens, the window moves up by its height and is at most as high as the rest less 48px",
      before === "" && panel.style.bottom === "324px" && panel.style.maxHeight === "min(100% - 48px, 100vh - 48px, 392px)");
    check("size: on a phone the window is at most as wide as the part that shows less 48px, and never wider than the style sheet allows",
      panel.style.maxWidth === "min(100% - 48px, 100vw - 48px, 312px)");
    seen.offsetTop = 100;
    send(seen, "scroll");
    check("size: when the part that shows moves down by 100px, the window follows it", panel.style.bottom === "224px");
  }

  {
    const { root, shown, click, drag, setWindow, button, panel, close } = await startWindow();
    const place = () => `${button.style.left} ${button.style.top}`;
    drag(button, 200, 100, button);
    const still = !shown(panel);
    click(button);
    check("drag: the click that ends a drag of the round button does not open the window, the next click does",
      still && shown(panel));
    click(close);
    const kept = place();
    setWindow(150, 120);
    check("drag: the round button keeps the place it was dragged to, and stays on the screen when the browser window gets smaller",
      kept === "200px 100px" && place() === "90px 60px");
    setWindow(1000, 700, 15);
    drag(button, 5000, 5000, button);
    const limit = place();
    setWindow(800, 600, 15);
    check("drag: the round button stops at the scrollbars (15px), in a drag and when the browser window gets smaller",
      limit === "925px 625px" && place() === "725px 525px");
    root.clientHeight = 9000; // a page without a doctype
    drag(button, 5000, 5000, button);
    check("drag: the round button stops at the edge of the window when the root element is higher than the window",
      place() === "725px 540px");
  }

  // -------------------------------------------------------------------------
  // THE RULES OF A HOVER, with a theme in which each colour is different. For each control the
  // check reads the ground and the ink from the rules with exactly its selector, in the style
  // sheet that the running script makes and in the fallback style sheet, and puts in the values
  // of the theme. Nothing is hovered or drawn: another rule for the same element is not seen.
  // The dark rule of the script holds for the elements of the script only.
  // -------------------------------------------------------------------------
  {
    // The literal fallbacks in the light rules of the script: where each one may stand.
    const light = (await startWindow()).css.replace(/\/\*[\s\S]*?\*\//g, "").split("@media (prefers-color-scheme: dark) {")[0];
    const wrong = [];
    for (const [, selectors, body] of light.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
      const inFocus = selectors.split(",").every((s) => /:focus(?:-visible)?$/.test(s.trim()));
      const allowed = inFocus ? /var\(--cinatra-widget-ring(?:-halo|-halo-header)?, #[0-9a-f]{6}\)/g
        : selectors.trim() === ".cw-panel" ? /var\(--cinatra-widget-edge, #[0-9a-f]{6}\)/g : /(?!)/g;
      if (/#[0-9a-f]{3,8}\b/i.test(body.replace(allowed, ""))) wrong.push(selectors.trim());
    }
    check("colour: in the light rules of the script a hex colour is the fallback of the ring in a focus rule, or of the edge of the window",
      wrong.length === 0 && /#[0-9a-f]{6}/.test(light));
  }
  {
    const THEME = {
      "hover": "#1f3a5f", "hover-foreground": "#ffffff", "hover-header": "#e7e7e7", "foreground": "#0a0a0a",
      "dark-hover": "#c9d8e6", "dark-hover-foreground": "#0b0b0b", "dark-hover-header": "#2f2f2f", "dark-foreground": "#fafafa",
    };
    const rulesOf = (css) => Object.fromEntries([...css.matchAll(/([^{};]+)\{([^{}]*)\}/g)].map(([, selector, body]) =>
      [selector.trim(), Object.fromEntries(body.split(";").map((d) => d.trim().split(": ")).filter((d) => d.length === 2))]));
    const [script, fallback] = [(await startWindow()).css, FALLBACK_CSS].map((css) =>
      css.replace(/\/\*[\s\S]*?\*\//g, "").split("@media (prefers-color-scheme: dark) {").map(rulesOf));
    for (const mode of ["light", "dark"]) {
      const hovered = ([light, dark], control, roles) => {
        const own = [light, ...(mode === "dark" ? [dark] : [])]
          .reduce((all, rules) => ({ ...all, ...rules[control], ...rules[control + ":hover"] }), {});
        const value = (text) => {
          const [, role, instead] = text.match(/^var\(--cinatra-widget-([a-z-]+)(?:, (.*))?\)$/);
          const set = roles["--cinatra-widget-" + role];
          return set ? value(set) : THEME[role] || instead;
        };
        return `${value(own["background-color"])} ${value(own.color)}`;
      };
      const inScript = mode === "dark" ? script[1][".cw-circle, .cw-widget"] : {};
      const [ground, ink, header, text] = ["hover", "hover-foreground", "hover-header", "foreground"]
        .map((role) => THEME[(mode === "dark" ? "dark-" : "") + role]);
      check(`hover: the hover rules of the round button and the fallback button name the two hover colours of the theme (${mode})`,
        hovered(script, ".cw-circle", inScript) === `${ground} ${ink}` && hovered(fallback, "#cw-fallback-btn", {}) === `${ground} ${ink}`);
      check(`hover: the rules of the close control name the header hover and the text colour of the theme (${mode})`,
        hovered(script, ".cw-close", inScript) === `${header} ${text}`);
    }
  }

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}

main();

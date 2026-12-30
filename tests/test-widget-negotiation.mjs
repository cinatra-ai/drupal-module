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
import { cascade, readSheet } from "./css-cascade.mjs";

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
    createElementNS(ns, tag) { return makeStubEl(false, tag); },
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

    // (8) resize: a height inside the limits is taken with the chrome around the frame
    //     (55px); a height OVER the schema max is REJECTED, so the panel keeps its
    //     height; an in-range height ABOVE the panel cap is CLAMPED (not trusted).
    //     maxPanelHeight() == window height (800) - 48 == 752; RESIZE_MAX_HEIGHT == 20000.
    const cwWidget = captured.byClass["cw-widget"];
    const panelHeight = () => cwWidget && parseInt(String(cwWidget.style.height || "0"), 10);
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.resize", protocolVersion: 2, correlationId, seq: 1, height: 500 } });
    await flush();
    const grownH = panelHeight();
    check("bridge: a resize height inside the limits is taken, with 55px around the frame (555px)", grownH === 555);
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.resize", protocolVersion: 2, correlationId, seq: 2, height: 999999 } });
    await flush();
    check("bridge: over-schema-max resize height (>20000) is REJECTED (the 555px stay, below the cap)", panelHeight() === 555);
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.resize", protocolVersion: 2, correlationId, seq: 3, height: 5000 } });
    await flush();
    check("bridge: in-range resize height above the cap is CLAMPED (752px)", panelHeight() === 752);

    // The panel FLOOR: a reported height below it is RAISED to the floor, never
    //     honoured below it. MIN_PANEL_HEIGHT == 460, the height the panel opens
    //     at; 100 and the 55px around the frame are far below it.
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.resize", protocolVersion: 2, correlationId, seq: 4, height: 100 } });
    await flush();
    const flooredH = cwWidget && parseInt(String(cwWidget.style.height || "0"), 10);
    check("bridge: a resize height below the panel floor is RAISED to the floor (exactly 460px)", flooredH === 460);

    // (9) THE CLOSED UPLINK TYPE SET. The retired apply signal (cinatra#4847) is
    //     an unknown type now: nothing happens in the editor, and its high
    //     sequence number is not spent, so the next valid uplink still lands.
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.apply_intent", protocolVersion: 2, correlationId, seq: 999999, viewType: "content_change_proposal", proposalId: "prop-A" } });
    await flush();
    check("bridge: the retired apply signal is dropped (nothing is refreshed in the editor)", captured.documentEvents.length === 0);
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.resize", protocolVersion: 2, correlationId: "WRONGcorrelationId012345", seq: 5, height: 500 } });
    await flush();
    check("bridge: an uplink with a wrong correlationId is ignored (height unchanged)", parseInt(String(cwWidget.style.height || "0"), 10) === flooredH);
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.resize", protocolVersion: 2, correlationId, seq: 5, height: 500 } });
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

    // What the first page stored, before this test writes an entry of its own.
    const firstEntries = [...store._map];
    // One entry: the thread `id` of `user` and the time it started, nothing else, no credential.
    const holdsOnlyThread = ([key, raw], user, id) => {
      const entry = JSON.parse(raw);
      return key.startsWith("cinatra.widget.thread.v1|") && key.endsWith(`|${user}`) &&
        Object.keys(entry).sort().join() === "at,id" && entry.id === id && Number.isInteger(entry.at) &&
        !/cwu_|cit_|cnx_/i.test(key + raw);
    };
    const [[threadKey, firstRaw]] = firstEntries;
    const firstStoredAt = JSON.parse(firstRaw).at;
    // Each boot mints the same ids here, so the stored id gets a value that no boot can mint.
    const mintedId = JSON.parse(firstRaw).id;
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
      "the ONE stored entry is a thread id and a timestamp: nothing else, and no credential, as the first page stores it and after a reload",
      firstEntries.length === 1 && holdsOnlyThread(firstEntries[0], "7", firstMsg.session.threadId) &&
        store._map.size === 1 && holdsOnlyThread([...store._map][0], "7", KEPT_THREAD),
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
      "a DIFFERENT Drupal user on the same profile does NOT resume the first person's thread, and has one entry of their own, with a thread id and a timestamp only",
      !!otherMsg && otherMsg.session.threadId !== SEVENS_THREAD &&
        keys.length === 2 && [...store._map].every((entry) => (entry[0].endsWith("|9")
          ? holdsOnlyThread(entry, "9", otherMsg.session.threadId) : holdsOnlyThread(entry, "7", SEVENS_THREAD))),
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
  // These rules of a browser are in the stubs: an event goes from the window down to its
  // target and back up, a press moves the focus to the pressed control or else to the body,
  // an element that does not show cannot be pressed and cannot have the focus, and the click
  // of a press comes in the task of its release: a timer of the script runs after it.
  // `look` gives the value that the style sheets give to an element (css-cascade.mjs).
  // -------------------------------------------------------------------------
  const startWindow = async ({ visualViewport, dark, theme = "" } = {}) => {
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
    const timers = [];
    env.sandbox.setTimeout = (run) => timers.push(run);
    let depth = 0;
    const task = (steps) => {
      depth++;
      const result = steps();
      if (!--depth) for (const run of timers.splice(0)) run();
      return result;
    };
    const dispatch = (target, type, init) => {
      const path = way(target);
      const e = {
        composedPath: () => path,
        isTrusted: true,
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
    const send = (...event) => task(() => dispatch(...event));
    let active = page;
    const state = { dark, hover: null, ring: false, get focus() { return active; } };
    const styles = [];
    const { look, fades } = cascade(() => [
      { css: FALLBACK_CSS }, { css: theme },
      ...styles.filter(inPage).map((el) => ({ css: el.textContent, shadow: el.parentNode.host && el.parentNode })),
    ], state);
    // On the screen: in the page, visible, and neither the element nor one around it, up to the
    // host and the page, has the display "none" or the opacity 0.
    const isSet = (el, name) => !!el[name] || el.getAttribute(name) !== undefined;
    const shown = (el) => inPage(el) && look(el, "visibility") === "visible" && way(el).every((at) =>
      !at.attributes || (look(at, "display") !== "none" && parseFloat(look(at, "opacity")) > 0));
    // There for a screen reader too: nothing takes the element, or one around it, away from it.
    const exposed = (el) => shown(el) && way(el).every((at) => !at.attributes ||
      (!isSet(at, "inert") && (at.ariaHidden || at.getAttribute("aria-hidden") || "false") === "false"));
    const boxes = new Map();
    const rings = [];
    const focused = () => (shown(active) ? active : page);
    const takesFocus = (el) => shown(el) && ["a", "button", "input"].includes(el._tag);
    const create = doc.createElement;
    doc.createElement = (tag) => {
      const el = create(tag);
      listen(el);
      if (tag === "style") styles.push(el);
      el.focus = (options) => {
        if (!takesFocus(el)) return;
        active = el;
        state.ring = !!(options && options.focusVisible);
        rings.push(state.ring);
      };
      el.blur = () => { if (active === el) active = page; };
      el.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, ...boxes.get(el) });
      return el;
    };
    [doc, win].forEach(listen);
    page.blur = () => {};
    if (visualViewport) { listen(visualViewport); win.visualViewport = visualViewport; }
    env.rootEl.id = "cinatra-root";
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
    const mouse = { pointerId: 7, pointerType: "mouse", clientX: 0, clientY: 0, button: 0, buttons: 0 };
    let pressed = null;
    const press = (el, events = ["pointerdown", "mousedown"]) => {
      state.hover = el;
      pressed = usable(el) ? el : null;
      if (!pressed) return;
      Object.assign(mouse, { clientX: 0, clientY: 0, buttons: 1 });
      if (events.map((type) => send(el, type, mouse)).pop().prevented) return;
      active = takesFocus(el) ? el : page;
      state.ring = false;
    };
    // `x` and `y` count from the press; `over` is the element under the mouse.
    const move = (x, y, over) => {
      state.hover = over;
      Object.assign(mouse, { clientX: x, clientY: y });
      for (const type of ["pointermove", "mousemove"]) send(over, type, mouse);
    };
    // The release above `over`. The click goes to the nearest element around the press and the
    // release. It does not come when the mouse is outside the window (`clicks` is false).
    const release = (over, { events = ["pointerup", "mouseup"], clicks = true } = {}) => {
      if (!pressed || !usable(over)) return;
      mouse.buttons = 0;
      task(() => {
        for (const type of events) dispatch(over, type, mouse);
        if (clicks) dispatch(way(pressed).find((el) => way(over).includes(el)), "click", { detail: 1 });
      });
    };
    const click = (el) => { press(el); release(el); };
    // The Tab key moves the focus to `el`. Enter then makes a click with `detail` 0.
    const tabTo = (el) => { if (usable(el)) { active = el; state.ring = true; } };
    const enter = (el) => { tabTo(el); if (focused() === el) send(el, "click", { detail: 0 }); };
    const escape = () => { for (const type of ["keydown", "keyup"]) send(focused(), type, { key: "Escape", code: "Escape" }); };
    // Press on `el`, move by (dx, dy) to `end`, release there.
    const drag = (el, dx, dy, end) => { press(el); move(dx, dy, end); release(end); };
    // The size of the browser window, and the space that its scrollbars take. The root element
    // gives the size without them, in a page without a doctype ("BackCompat") the body does. The
    // other one of the two is as high as the whole page.
    const setWindow = (width, height, bars = 0, compatMode = "CSS1Compat") => {
      doc.compatMode = compatMode;
      const [view, other] = compatMode === "BackCompat" ? [page, root] : [root, page];
      Object.assign(win, { innerWidth: width, innerHeight: height });
      Object.assign(view, { clientWidth: width - bars, clientHeight: height - bars });
      Object.assign(other, { clientWidth: width, clientHeight: 9000 });
      send(win, "resize");
    };
    // A message of the assistant. Its frame is there from the first opening on.
    let seq = 0;
    const assistant = (type, fields) => {
      if (!captured.iframeEl) { check("the assistant speaks, but the window has no frame", false); return; }
      const say = (data) => env.messageListeners.forEach((l) =>
        l({ origin: INSTANCE_ORIGIN, source: captured.iframeEl.contentWindow, data: { protocolVersion: 2, ...data } }));
      if (!seq) say({ type: "cinatra.embed.ready", nonce: "windowNonce0123456789abc", seq: 0 });
      const { correlationId } = captured.windowPosts[0].msg;
      say({ type: `cinatra.embed.${type}`, correlationId, seq: ++seq, ...fields });
    };
    const assistantAsks = () => {
      if (!captured.iframeEl) { click(button); click(close); }
      assistant("focus", { focus: true });
    };
    const { "cw-circle": button, "cw-widget": panel, "cw-close": close, "cw-resize": corner, "cw-a11y-live": status } = captured.byClass;
    const [input, link, control] = ["input", "a", "button"].map((tag) => page.appendChild(doc.createElement(tag)));
    // The fallback button as the CMS prints it. Its sign takes the text colour, like the one of the round button.
    const fallback = page.appendChild(doc.createElement("button"));
    fallback.id = "cw-fallback-btn";
    fallback.appendChild(doc.createElementNS("", "svg")).appendChild(doc.createElementNS("", "path")).setAttribute("fill", "currentColor");
    return {
      win, send, look, fades, shown, exposed, boxes, rings, focused, press, move, release, click, tabTo, enter, escape, drag, setWindow,
      assistant, assistantAsks, assistantFrame: () => captured.iframeEl, point: (el) => { state.hover = el; }, css: styles.map((el) => el.textContent).join("\n"),
      page, input, link, control, button, panel, close, corner, status, fallback,
    };
  };

  {
    // The resolver itself, on `.a > .b.c` in a shadow root. Each row: the style sheet, a property, its value on `.b`.
    const node = (more) => ({ _tag: "div", attributes: {}, style: {}, parentNode: null, ...more });
    const host = node({ id: "h" });
    const shadow = node({ host });
    const outer = node({ _className: "a", parentNode: shadow });
    const inner = node({ _className: "b c", parentNode: outer });
    const state = {};
    const on = (css, page = "") => cascade(() => [{ css, shadow }, { css: page }], state);
    const rows = [
      [".b { display: flex; display: none }", "display", "none"],
      [".b { display: none } .c { display: block }", "display", "block"],
      [".a > .b { display: none } .b { display: block }", "display", "none"],
      [".b { display: none !important } .a .b { display: block }", "display", "none"],
      [".x .b, :host > .b { display: none } .a { display: none }", "display", "inline"],
      [".b { display: none; all: initial }", "display", "inline"],
      [":host { visibility: hidden }", "visibility", "hidden"],
      [":host { visibility: hidden } .a { visibility: visible }", "visibility", "visible"],
      [":host { --x: red } .b { color: var(--x, blue) }", "color", "red"],
      [".b { color: var(--y, var(--z, blue)); background: var(--y) }", "color", "blue"],
      [".b { background-color: red; background: none }", "background-color", "transparent"],
      [".a { color: red } .b { background-color: currentColor }", "background-color", "red"],
      ["@media (prefers-color-scheme: dark) { .b { color: red } } .b { color: blue }", "color", "blue"],
      ["@media (prefers-color-scheme: dark) { .a .b { color: red } } .b { color: blue }", "color", "blue", "red"],
      [".b:hover { color: red } .b { color: blue }", "color", "blue", "red"],
    ];
    const wrong = rows.filter(([css, property, plain, other = plain]) => [[{ dark: false, hover: null }, plain], [{ dark: true, hover: inner }, other]]
      .some(([now, value]) => { Object.assign(state, now); return on(css).look(inner, property) !== value; })).map(([css]) => css);
    if (on(":host { display: block }", "#h { display: none } .b { display: none }").look(host, "display") !== "none") wrong.push("the page over :host");
    if (on("", ".b { display: none }").look(inner, "display") !== "inline") wrong.push("a sheet of the page stops at the shadow root");
    for (const [css, slow] of [
      ["transition: transform 1s", false], ["transition: none", false], ["transition: background 0s", false], ["transition: 1s", true],
      ["transition: transform 1s, background .2s ease-in", true], ["transition-property: color; transition-delay: 1s", true],
      ["animation: turn 1s linear", false], ["animation: 1s glow", true],
    ]) {
      const { fades } = on(`@keyframes turn { to { transform: none } } @keyframes glow { to { color: red } } .b { ${css} }`);
      if (fades(inner, ["background-color", "color"]) !== slow) wrong.push(css);
    }
    for (const css of [".a + .b {}", ".b:is(.c) {}", ".b::before {}", "@media print { .b {} }", "@layer x { .b {} }", ".b { display: hide }", ".b { &:hover {} }", ".b {"]) {
      try { on(css).look(inner, "display"); wrong.push(css); } catch (e) { if (!/^css-cascade: /.test(e.message)) throw e; }
    }
    check(`the resolver of the style sheets: order, weight, !important, parents, the host, var(), both modes, hover, fades; what it cannot read is an error${wrong.length ? `; wrong: ${wrong.join(" | ")}` : ""}`,
      wrong.length === 0);
  }

  // The three ways to open the window: the mouse, Enter, and a request of the assistant.
  const openings = [(w) => w.click(w.button), (w) => w.enter(w.button), (w) => w.assistantAsks()];

  {
    const runs = [];
    for (const dark of [false, true]) {
      for (const openIt of openings) {
        const w = await startWindow({ dark });
        const closed = () => w.exposed(w.button) && !w.shown(w.panel);
        const before = closed();
        openIt(w);
        const opened = [w.close, w.corner, w.status, w.panel].every(w.exposed) && w.exposed(w.assistantFrame()) && !w.shown(w.button);
        w.click(w.close);
        runs.push(before && opened && closed());
      }
    }
    check("window: on opening the window shows with its header and its frame, and the round button does not; the close control turns this back; what shows is there for screen readers (light and dark)",
      runs.length === 6 && runs.every(Boolean));
    const { rings, click, enter, button, close } = await startWindow();
    click(button);
    click(close);
    enter(button);
    enter(close);
    check("window: the script asks for the focus ring after a key and not after the mouse", rings.join() === "false,false,true,true");
  }

  {
    // A click without a press before it: one that a script of the page makes (it is not trusted;
    // `detail` is what the script says), and one that a tool of the browser makes for the person.
    const runs = [];
    for (const openIt of openings) {
      for (const init of [{ isTrusted: false, detail: 0 }, { isTrusted: false, detail: 1 }, { detail: 1 }]) {
        const w = await startWindow();
        openIt(w);
        const open = w.shown(w.panel);
        w.send(w.control, "click", init);
        runs.push(open && !w.shown(w.panel));
      }
    }
    check("window: a click without a press closes the window, also the click of a script, after each way to open it",
      runs.length === 9 && runs.every(Boolean));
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
    for (const [name, closeIt, place, placeName] of closings) {
      const runs = [];
      for (const first of openings) {
        for (const second of openings) {
          const w = await startWindow();
          const opened = (openIt) => { openIt(w); return w.shown(w.panel) && w.focused() === w.close; };
          const before = opened(first);
          closeIt(w);
          runs.push(before && !w.shown(w.panel) && w.focused() === w[place] && opened(second));
        }
      }
      check(`focus: ${name} closes the window with the focus on ${placeName}; before and after it, the mouse, Enter or a request of the assistant opens it with the focus on the close control`,
        runs.length === 9 && runs.every(Boolean));
    }
    const asked = [];
    const kept = [];
    for (const openIt of openings) {
      for (const place of ["close", "input"]) {
        const w = await startWindow();
        const stays = () => w.shown(w.panel) && !w.shown(w.button) && w.focused() === w[place];
        openIt(w);
        w.tabTo(w[place]);
        w.assistantAsks();
        asked.push(stays());
        w.escape();
        kept.push(stays());
      }
    }
    check("focus: a request of the assistant while the window is open leaves the focus where it is, on the close control and in an input of the page",
      asked.length === 6 && asked.every(Boolean));
    check("focus: Escape keeps the window open and the focus where it is, on the close control and in an input of the page",
      kept.length === 6 && kept.every(Boolean));
  }

  {
    // A control of the page that lets no other element see its click.
    const stops = [
      ["stopPropagation", (el, got) => el.addEventListener("click", (e) => { got.push("click"); e.stopPropagation(); })],
      ["stopImmediatePropagation in the capture phase", (el, got) => el.addEventListener("click", (e) => { got.push("click"); e.stopImmediatePropagation(); }, true)],
    ];
    for (const [name, stop] of stops) {
      const runs = [];
      for (const openIt of openings) {
        for (const use of ["click", "enter"]) {
          const w = await startWindow();
          const got = [];
          stop(w.control, got);
          openIt(w);
          w[use](w.control);
          runs.push(!w.shown(w.panel) && w.shown(w.button) && got.join() === "click" && w.focused() === w.control);
        }
      }
      check(`window: a click or Enter on a control of the page that calls ${name} closes the window; the control gets its click and keeps the focus`,
        runs.length === 6 && runs.every(Boolean));
    }
  }

  {
    // Every way in which a press can end, on the round button after a drag and on the corner of
    // the window. The click of the release itself changes nothing. Whatever comes after it does.
    const releaseWithRight = (w, el, over) => {
      w.send(el, "mousedown", { clientX: 0, clientY: 0, button: 2, buttons: 3 });
      w.release(over, { events: ["mouseup"] });
    };
    const ends = [
      ["the release on it", (w, el) => w.release(el)],
      ["the release beside it", (w) => w.release(w.control)],
      ["the release on it while the right button stays down", (w, el) => releaseWithRight(w, el, el)],
      ["the release beside it while the right button stays down", (w, el) => releaseWithRight(w, el, w.control)],
      ["a release outside the browser window", (w) => w.release(w.page, { clicks: false })],
      ["a cancelled pointer", (w, el) => w.send(el, "pointercancel")],
      ["a lost capture of the pointer", (w, el) => w.send(el, "lostpointercapture")],
      ["another window that takes the focus", (w) => w.send(w.win, "blur")],
      ["an end that no event tells", () => {}],
    ];
    const nexts = [
      ["a click", (w, el) => w.click(el)],
      ["Enter", (w, el) => w.enter(el)],
      ["a click without a press", (w, el) => w.send(el, "click", { detail: 1 })],
      ["the click of a script (detail 0)", (w, el) => w.send(el, "click", { isTrusted: false, detail: 0 })],
      ["the click of a script (detail 1)", (w, el) => w.send(el, "click", { isTrusted: false, detail: 1 })],
    ];
    for (const [name, pressOn, then, result] of [
      ["drag: the round button does not open the window with the click that ends its drag; the next one opens it", "button", "button", true],
      ["window: a press on the corner keeps the window open, also when its click goes to the page; the next one on the page closes it", "corner", "control", false],
    ]) {
      const wrong = [];
      for (const [endName, end] of ends) {
        for (const [nextName, next] of nexts) {
          const w = await startWindow();
          // This control of the page lets no element around it see its press.
          for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click"]) w.control.addEventListener(type, (e) => e.stopPropagation());
          if (pressOn === "corner") w.click(w.button);
          w.boxes.set(w.button, { left: 700, top: 500 });
          w.boxes.set(w.panel, { width: 580, height: 460 });
          w.press(w[pressOn]);
          w.move(-100, -100, w[pressOn]);
          end(w, w[pressOn]);
          const still = w.shown(w.panel) === !result && w.button.style.left === (pressOn === "button" ? "600px" : undefined);
          next(w, w[then]);
          if (!still || w.shown(w.panel) !== result) wrong.push(`${nextName} after ${endName}`);
        }
      }
      check(`${name}, whichever way the press ended (${ends.length} ways, ${nexts.length} kinds of click)${wrong.length ? `; wrong: ${wrong.join(", ")}` : ""}`,
        wrong.length === 0);
    }
    // A control of the page whose script makes a click while the mouse goes up above it.
    const scripted = [];
    for (const [pressOn, target] of [["button", "button"], ["corner", "page"]]) {
      const w = await startWindow();
      if (pressOn === "corner") w.click(w.button);
      w.control.addEventListener("mouseup", () => w.send(w[target], "click", { isTrusted: false, detail: 1 }));
      w.drag(w[pressOn], -100, -100, w.control);
      scripted.push(w.shown(w.panel));
    }
    check("window: the click of a script counts also during the release that ends a drag: on the round button it opens the window, on the page it closes it",
      scripted.join() === "true,false");
    // A page that cancels each pointerdown gets no mouse events, but the click.
    const w = await startWindow();
    w.click(w.button);
    w.press(w.corner, ["pointerdown"]);
    w.release(w.page, { events: ["pointerup"] });
    check("window: a press on the corner keeps the window open also on a page that cancels the mouse events", w.shown(w.panel));
  }

  {
    const runs = [];
    const looks = [];
    for (const openIt of openings) {
      const w = await startWindow();
      const region = () => (w.exposed(w.status)
        ? `${w.status.getAttribute("role")}, ${w.status.getAttribute("aria-live")}: ${w.status.textContent || ""}` : "hidden");
      openIt(w);
      const steps = [region()];
      for (const [liveRegion, politeness] of [
        ["The answer is ready.", "polite"], ["The connection is lost.", "assertive"], ["The connection is back.", "polite"], ["Not for this region.", "off"],
      ]) {
        w.assistant("a11y", { liveRegion, politeness });
        steps.push(region());
      }
      runs.push(steps);
      looks.push(w.status && ["position", "clip", "overflow", "width", "height"].map((property) => w.look(w.status, property)).join());
    }
    const each = (test) => runs.length === 3 && runs.every(test);
    check('status: in the open window, nothing takes the region away from screen readers (not on it, not on an element around it), and it has role="status" and aria-live="polite" before the first message',
      each((steps) => steps[0] === "status, polite: "));
    check("status: the style sheet takes the region out of sight, but not away from screen readers",
      each((steps, i) => !steps.includes("hidden") && looks[i] === "absolute,rect(0 0 0 0),hidden,1px,1px"));
    check("status: a message sets its text and its politeness, assertive too, and the next polite message sets it back",
      each((steps) => steps.slice(1, 4).join("|") === "status, polite: The answer is ready.|status, assertive: The connection is lost.|status, polite: The connection is back."));
    check("status: a message with another politeness changes nothing", each((steps) => steps[4] === steps[3]));
  }

  {
    const { shown, boxes, page, click, drag, button, panel, corner } = await startWindow();
    click(button);
    boxes.set(panel, { left: 24, top: 24, right: 476, bottom: 676, width: 452, height: 652 });
    drag(corner, 100, 100, page);
    check("size: a drag of the corner starts from the drawn size (452 by 652px), not from the wanted one",
      panel.style.width === "352px" && panel.style.height === "552px");
    const open = shown(panel);
    click(page);
    check("size: a drag of the corner that ends on the page keeps the window open, the next click there closes it",
      open && !shown(panel));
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
    const { click, drag, setWindow, page, button, panel, corner, look } = await startWindow();
    click(button);
    for (const [mode, page_] of [["CSS1Compat", ""], ["BackCompat", ", in a page without a doctype too"]]) {
      setWindow(1000, 700, 15, mode);
      drag(corner, 5000, 5000, page);
      const smallest = `${panel.style.width} ${panel.style.height}`;
      drag(corner, -5000, -5000, page);
      check(`size: a drag of the corner stops 48px below the window without its scrollbars (985 by 685px)${page_}`,
        smallest === "320px 460px" && panel.style.width === "937px" && panel.style.height === "637px");
    }
    check("size: the style sheet limits the window by 100%, which leaves out the scrollbars, in width and in height",
      look(panel, "max-width") === "min(100% - 48px, 100vw - 48px)" && look(panel, "max-height") === "min(100% - 48px, 100vh - 48px)");
  }

  {
    // A phone of 360 by 740px. Its keyboard takes the lower 300px, then the part that shows
    // moves down the page by 100px. The box stands where the script puts its lower edge.
    const seen = { width: 360, height: 740, offsetLeft: 0, offsetTop: 0, scale: 1 };
    const { send, boxes, click, button, panel } = await startWindow({ visualViewport: seen });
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
    const { click, drag, setWindow, page, button, close } = await startWindow();
    const place = () => `${button.style.left} ${button.style.top}`;
    drag(button, 200, 100, button);
    click(button);
    click(close);
    const kept = place();
    setWindow(150, 120);
    check("drag: the round button keeps the place it was dragged to, also after the window was open, and stays on the screen when the browser window gets smaller",
      kept === "200px 100px" && place() === "90px 60px");
    drag(button, -5000, -5000, page);
    check("drag: the round button stops at the left and the top edge", place() === "0px 0px");
    setWindow(1000, 700, 15);
    drag(button, 5000, 5000, button);
    const limit = place();
    setWindow(800, 600, 15);
    check("drag: the round button stops at the scrollbars (15px), in a drag and when the browser window gets smaller",
      limit === "925px 625px" && place() === "725px 525px");
    setWindow(1000, 700, 15, "BackCompat");
    drag(button, 5000, 5000, button);
    const quirks = place();
    setWindow(800, 600, 15, "BackCompat");
    check("drag: in a page without a doctype, the round button stops at the scrollbars too",
      quirks === "925px 625px" && place() === "725px 525px");
  }

  // -------------------------------------------------------------------------
  // THE COLOURS. The hover checks set a theme in which each colour is different, put the mouse on
  // a control and read its ground and its sign with the resolver. Nothing is drawn.
  // -------------------------------------------------------------------------
  {
    // The literal fallbacks in the light rules of the script: where each one may stand.
    const light = readSheet((await startWindow()).css).rules.filter((rule) => rule.dark !== true);
    const wrong = light.filter(({ selector, declarations }) => {
      const role = /:focus(-visible)?$/.test(selector) ? "ring(?:-halo|-halo-header)?" : selector === ".cw-panel" ? "edge" : "-";
      return declarations.some(({ value }) => /#[0-9a-f]{3,8}\b/i.test(value.replace(new RegExp(`var\\(--cinatra-widget-${role}, #[0-9a-f]{6}\\)`, "g"), "")));
    });
    check("colour: in the light rules of the script a hex colour is the fallback of the ring in a focus rule, or of the edge of the window",
      wrong.length === 0 && light.some(({ declarations }) => declarations.some(({ value }) => /#[0-9a-f]{6}/.test(value))));
  }
  {
    const THEME = {
      "hover": "#1f3a5f", "hover-foreground": "#ffffff", "hover-header": "#e7e7e7", "foreground": "#0a0a0a",
      "dark-hover": "#c9d8e6", "dark-hover-foreground": "#0b0b0b", "dark-hover-header": "#2f2f2f", "dark-foreground": "#fafafa",
    };
    const theme = `#cinatra-root,#cw-fallback-btn,#cw-fallback-error{${Object.entries(THEME).map(([role, value]) => `--cinatra-widget-${role}:${value}`).join(";")}}`;
    const signOf = (el) => el.children[0].children[0];
    const atOnce = [];
    for (const dark of [false, true]) {
      const w = await startWindow({ dark, theme });
      const mode = dark ? "dark" : "light";
      const [ground, ink, header, text] = ["hover", "hover-foreground", "hover-header", "foreground"].map((role) => THEME[(dark ? "dark-" : "") + role]);
      const hovered = (el, paint) => { w.point(el); return `${w.look(el, "background-color")} ${w.look(signOf(el), paint)}`; };
      check(`hover: the round button and the fallback button take the two hover colours of the theme, on the ground and on the sign (${mode})`,
        [w.button, w.fallback].every((el) => hovered(el, "fill") === `${ground} ${ink}`));
      // On the way to the control and on the way back.
      for (const el of [w.button, w.fallback]) {
        for (const at of [el, w.page]) {
          w.point(at);
          atOnce.push(!w.fades(el, ["background-color"]) && [el, el.children[0], signOf(el)].every((part) => !w.fades(part, ["color", "fill"])));
        }
      }
      w.click(w.button);
      check(`hover: the close control takes the header hover and the text colour of the theme (${mode})`, hovered(w.close, "stroke") === `${header} ${text}`);
    }
    check("hover: the ground and the sign of the round button and of the fallback button change at once, without a fade",
      atOnce.length === 8 && atOnce.every(Boolean));
  }

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}

main();

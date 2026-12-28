// Standalone behavior tests for the vendored widget: the mount, and the S5
// (cinatra#1221) parent↔iframe embed bridge at PROTOCOL 2 (cinatra#2674).
//
// Runs under plain `node tests/test-widget-negotiation.mjs` — no jsdom, no
// bundler, no Drupal. Exit code 0 = all pass, 1 = a failure.
//
// This is the Drupal MIRROR of the WordPress source harness
// (cinatra-ai/wordpress-plugin/tests/test-widget-negotiation.mjs). It differs
// ONLY in the CMS seams: the drupalSettings.cinatra config accessor, the
// node-native content context, and the in-place-refresh sink (a same-document
// `cinatra:content-applied` CustomEvent rather than the WP wp.data
// invalidateResolution). The §12 bridge assertions are identical.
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
//     frame; resize is CLAMPED; apply_intent is permission-checked, LRU-deduped,
//     and routes through an IN-PLACE draft refresh (no egress, no reload —
//     #1214).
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
// postMessage sink (CONTEXT capture), and the Drupal in-place-refresh sink (a
// document `cinatra:content-applied` CustomEvent — the apply refresh).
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
      _mousedownHandlers: [],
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
        } else if (type === "mousedown") {
          this._mousedownHandlers.push(handler);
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
      // Records each call of focus(), the focusVisible it was handed, and whether the
      // element and its parents were displayed then. No focus and no ring is modelled.
      focus(options) {
        let shown = true;
        for (let el = this; el; el = el.parentNode) { if (el.style.display === "none") shown = false; }
        if (captured) { captured.focused.push({ el: this, shown, ring: options && options.focusVisible }); }
      },
      getBoundingClientRect() {
        return (captured && captured.rectOf && captured.rectOf(this)) || { left: 0, top: 0, width: 0, height: 0 };
      },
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
    addEventListener(type, handler, capture) {
      if (captured) {
        (captured.documentHandlers[type] = captured.documentHandlers[type] || []).push(handler);
        captured.documentCaptures[type] = capture === true;
      }
    },
    // The Drupal in-place-refresh sink: refreshCurrentDraft() dispatches a
    // `cinatra:content-applied` CustomEvent here (no reload, no egress). Record it.
    dispatchEvent(ev) { if (captured) { captured.applied.push(ev); } return true; },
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
      addEventListener(type, handler) {
        if (type === "message") { messageListeners.push(handler); }
        if (type === "resize" && captured) { captured.resizeHandlers.push(handler); }
      },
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
  return { focused: [], documentHandlers: {}, documentCaptures: {}, resizeHandlers: [], clickHandlers: [], textarea: null, byClass: {}, iframeEl: null, iframeSrc: null, windowPosts: [], applied: [] };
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
    //     innerHeight(800) - 48 == 752; RESIZE_MAX_HEIGHT == 20000.
    const cwWidget = captured.byClass["cw-widget"];
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.resize", protocolVersion: 2, correlationId, seq: 1, height: 5000 } });
    await flush();
    const clampedH = cwWidget && parseInt(String(cwWidget.style.height || "0"), 10);
    check("bridge: in-range resize height above the cap is CLAMPED (exactly 752px)", clampedH === 752);
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.resize", protocolVersion: 2, correlationId, seq: 2, height: 999999 } });
    await flush();
    const afterOverMax = cwWidget && parseInt(String(cwWidget.style.height || "0"), 10);
    check("bridge: over-schema-max resize height (>20000) is REJECTED (height unchanged)", afterOverMax === clampedH);

    // (9) apply_intent (untrusted selector) -> ONE in-place draft refresh via the
    //     Drupal CustomEvent sink; a DUPLICATE id is deduped (LRU); a WRONG
    //     correlationId is ignored; and NO content-egress fetch is made.
    const fetchCountBeforeApply = fetched.length;
    const applyMsg = (seq, id) => ({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.apply_intent", protocolVersion: 2, correlationId, seq, viewType: "content_change_proposal", proposalId: id } });
    deliverToBridge(applyMsg(3, "prop-A"));
    await flush();
    check("bridge: the first apply_intent (seq 3) lands - no earlier uplink spent its sequence number", captured.applied.length === 1);
    deliverToBridge(applyMsg(4, "prop-A"));      // duplicate id -> LRU dedup
    await flush();
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.apply_intent", protocolVersion: 2, correlationId: "WRONGcorrelationId012345", seq: 5, viewType: "content_change_proposal", proposalId: "prop-B" } });
    await flush();
    const oneRefresh = captured.applied.length === 1 &&
      captured.applied[0].type === "cinatra:content-applied" &&
      captured.applied[0].detail && captured.applied[0].detail.resourceId === "5";
    const noApplyEgress = fetched.length === fetchCountBeforeApply; // no fetch at all on apply
    check("bridge: apply_intent -> ONE in-place draft refresh (dup id + wrong correlationId ignored)", oneRefresh);
    check("bridge: apply_intent does NOT egress (no fetch on apply — #1214)", noApplyEgress);

    // (10) a DIFFERENT proposal id refreshes again (proves it was dedup, not a
    //      one-shot latch).
    deliverToBridge(applyMsg(6, "prop-C"));
    await flush();
    check("bridge: a new proposal id refreshes again (dedup, not a one-shot latch)", captured.applied.length === 2);

    // (11) presence-XOR: an apply carrying BOTH selector keys (one empty) is
    //      REJECTED (matches the core presence-XOR schema), so no refresh fires.
    const beforeBoth = captured.applied.length;
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.apply_intent", protocolVersion: 2, correlationId, seq: 7, viewType: "content_change_proposal", proposalId: "", changeSetId: "cs-1" } });
    await flush();
    check("bridge: apply carrying BOTH selector keys is rejected (presence-XOR, no refresh)", captured.applied.length === beforeBoth);

    // (11b) THE SEQ GATE IS NOT SPENT BY A MESSAGE THAT WILL BE DROPPED. An
    //       unknown uplink type carrying a high sequence number must not consume
    //       the gate, or it would silence every legitimate uplink after it. The
    //       closed type set is checked before the gate commits.
    const beforeStarve = captured.applied.length;
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.not_a_real_type", protocolVersion: 2, correlationId, seq: 999999 } });
    await flush();
    deliverToBridge(applyMsg(8, "prop-D"));
    await flush();
    check(
      "bridge: an unknown uplink with a high seq does NOT starve the gate (a later valid uplink still lands)",
      captured.applied.length === beforeStarve + 1,
    );
    // The panel FLOOR: a reported height below it is RAISED to the floor, never
    //     honoured below it. MIN_PANEL_HEIGHT == 460, the height the panel opens
    //     at; 100 and the 55px around the frame are far below it. seq 9 follows the last
    //     accepted uplink (8), so it spends no number another case needs.
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.resize", protocolVersion: 2, correlationId, seq: 9, height: 100 } });
    await flush();
    const flooredH = cwWidget && parseInt(String(cwWidget.style.height || "0"), 10);
    check("bridge: a resize height below the panel floor is RAISED to the floor (exactly 460px)", flooredH === 460);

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
    check("port: resize uplink over the PORT is CLAMPED (exactly 752px)", clampedH === 752);
    deliverToBridge({ origin: INSTANCE_ORIGIN, source: frameWin, data: { type: "cinatra.embed.resize", protocolVersion: 2, correlationId, seq: 2, height: 100 } });
    await flush();
    const afterWindowUplink = cwWidget && parseInt(String(cwWidget.style.height || "0"), 10);
    check("port: a WINDOW-delivered uplink is IGNORED in port mode (uplinks ride the port only)", afterWindowUplink === clampedH);

    // (P4) apply_intent over the PORT -> ONE in-place draft refresh (the Drupal
    //      CustomEvent sink), targeting the parent's OWN canonical resource.
    port.deliver({ type: "cinatra.embed.apply_intent", protocolVersion: 2, correlationId, seq: 3, viewType: "content_change_proposal", proposalId: "port-prop-A" });
    await flush();
    const appliedOk = captured.applied.length === 1 &&
      captured.applied[0].type === "cinatra:content-applied" &&
      captured.applied[0].detail && captured.applied[0].detail.resourceId === "5";
    check("port: apply_intent over the PORT -> ONE in-place draft refresh", appliedOk);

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
    port.deliver({ type: "cinatra.embed.apply_intent", protocolVersion: 2, correlationId, seq: 4, viewType: "content_change_proposal", proposalId: "port-prop-B" });
    await flush();
    check(
      "port: NO refused READY (bad version / bad nonce / bad seq) tears down the established session",
      port.closed === false && port.posts.length === 1 && captured.applied.length === 2,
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
  // THE OPEN PANEL TAKES THE PLACE OF THE ROUND BUTTON. While the panel is open
  // the button has display: none. The close control brings it back, and only then
  // calls focus() on it: a hidden element cannot take the focus. The stubs have
  // no layout, so the place and the limits of the panel are read from its rule.
  // -------------------------------------------------------------------------
  {
    const captured = newCaptured();
    const env = makeEnv(() => Promise.resolve({ ok: true, status: 200 }), undefined, captured);
    vm.runInNewContext(WIDGET_SRC, env.sandbox, { filename: "cinatra-widget.js" });
    await flush();
    const circle = captured.byClass["cw-circle"];
    const cwWidget = captured.byClass["cw-widget"];
    const closeBtn = captured.byClass["cw-close"];
    // `detail` is 1 for a click with the mouse and 0 for a click that a key makes.
    const press = (el, detail = 1) => { for (const h of el._clickHandlers) h({ detail, stopPropagation() {} }); };
    const onDocument = (type, ev) => { for (const h of captured.documentHandlers[type] || []) h(ev); };
    const shown = (el) => el.style.display !== "none";

    check("swap: closed, the round button shows and the panel does not", shown(circle) && !shown(cwWidget));

    press(circle);
    check("swap: open, the panel shows and the round button is not displayed", shown(cwWidget) && !shown(circle));
    check("swap: on opening the script calls focus() on the close control, which is displayed by then",
      captured.focused.length === 1 && captured.focused[0].el === closeBtn && captured.focused[0].shown);

    press(closeBtn);
    check("swap: the close control brings the round button back", shown(circle) && !shown(cwWidget));
    check("swap: on closing the script calls focus() on the round button, which is displayed again by then",
      captured.focused.length === 2 && captured.focused[1].el === circle && captured.focused[1].shown);

    press(circle, 0);
    press(closeBtn, 0);
    check("swap: focus() is handed focusVisible false after a click of a mouse and true after a click of a key",
      captured.focused.map((f) => f.ring).join() === "false,false,true,true");

    // A click on the page closes the panel too.
    press(circle);
    const focusedBefore = captured.focused.length;
    onDocument("click", { composedPath: () => [env.sandbox.document.body] });
    check("swap: a click on the page closes the panel, shows the round button and calls no focus()",
      shown(circle) && !shown(cwWidget) && captured.focused.length === focusedBefore);

    // The style sheet holds the place of a button that nobody dragged.
    const onResize = () => { for (const h of captured.resizeHandlers) h({}); };
    onResize();
    check("swap: a resize of the browser window sets no inline place on a button that nobody dragged",
      captured.resizeHandlers.length === 1 && circle.style.left === undefined && circle.style.top === undefined);

    // The frame asks to open the panel. The round button goes away, so a focus on
    // it has to move to the close control.
    const frameWin = captured.iframeEl.contentWindow;
    const fromFrame = (data) => {
      for (const l of env.messageListeners) l({ origin: INSTANCE_ORIGIN, source: frameWin, data: { protocolVersion: 2, ...data } });
    };
    fromFrame({ type: "cinatra.embed.ready", nonce: "swapNonce0123456789abcd", seq: 0 });
    const correlationId = captured.windowPosts[0].msg.correlationId;
    const askToOpen = (seq, active) => {
      const before = captured.focused.length;
      env.rootEl.shadowRoot.activeElement = active;
      fromFrame({ type: "cinatra.embed.focus", correlationId, seq, focus: true });
      const moved = captured.focused.slice(before);
      const opened = shown(cwWidget) && !shown(circle);
      press(closeBtn);
      return { opened, moved };
    };
    const fromButton = askToOpen(1, circle);
    check("swap: the frame opens the panel while the round button has the focus: the script calls focus() on the close control",
      fromButton.opened && fromButton.moved.length === 1 && fromButton.moved[0].el === closeBtn && fromButton.moved[0].shown);
    const fromPage = askToOpen(2, null);
    check("swap: the frame opens the panel while no element of the widget has the focus: the script calls no focus()",
      fromPage.opened && fromPage.moved.length === 0);

    // A dragged button.
    for (const h of circle._mousedownHandlers) h({ clientX: 10, clientY: 10, preventDefault() {} });
    onDocument("mousemove", { clientX: 210, clientY: 110 });
    onDocument("mouseup", {});
    press(circle); // the click that ends the drag on the button: it does not open the panel
    const closedAfterDrag = shown(circle) && !shown(cwWidget);
    press(circle);
    const panelMoved = ["left", "top", "right", "bottom"].some((side) => cwWidget.style[side]);
    const hiddenAfterDrag = shown(cwWidget) && !shown(circle);
    press(closeBtn);
    check("swap: a dragged button sets no inline place on the panel, and keeps its own inline place (200px, 100px) when it comes back",
      closedAfterDrag && hiddenAfterDrag && !panelMoved && shown(circle) &&
        circle.style.left === "200px" && circle.style.top === "100px");

    // The browser window becomes smaller than the place of the dragged button.
    env.sandbox.window.innerWidth = 150;
    env.sandbox.window.innerHeight = 120;
    onResize();
    check("swap: in a browser window of 150 by 120px a dragged button of 60px gets the place 90px, 60px",
      circle.style.left === "90px" && circle.style.top === "60px");

    // The place and the limits, read from the text of the rule.
    const css = String(env.rootEl.shadowRoot.children[0].textContent);
    const panelRule = (css.match(/\n\.cw-widget \{([^}]*)\}/) || ["", ""])[1];
    check("swap: the rule of the panel names bottom: 24px and right: 24px",
      /position: fixed; bottom: 24px; right: 24px;/.test(panelRule));
    check("swap: the rule of the panel names its two limits, the window less 48px",
      /max-width: calc\(100vw - 48px\);/.test(panelRule) && /max-height: min\(100% - 48px, 100vh - 48px\);/.test(panelRule));
  }

  // -------------------------------------------------------------------------
  // THE NAME OF THE ROUND BUTTON (aria-label) is the name of the fallback button,
  // which the CMS prints on the same page.
  // -------------------------------------------------------------------------
  {
    const nameOfButton = async (fallbackBtn) => {
      const captured = newCaptured();
      const env = makeEnv(() => Promise.resolve({ ok: true, status: 200 }), undefined, captured);
      const doc = env.sandbox.document;
      const byId = doc.getElementById;
      doc.getElementById = (id) => (id === "cw-fallback-btn" ? fallbackBtn : byId(id));
      vm.runInNewContext(WIDGET_SRC, env.sandbox, { filename: "cinatra-widget.js" });
      await flush();
      return captured.byClass["cw-circle"].attributes["aria-label"];
    };
    check("name: the round button takes the aria-label of the fallback button",
      (await nameOfButton({ getAttribute: (k) => (k === "aria-label" ? "Cinatra KI-Assistent" : null) })) === "Cinatra KI-Assistent");
    check("name: without the fallback button the aria-label is \"Cinatra AI Assistant\"",
      (await nameOfButton(null)) === "Cinatra AI Assistant");
  }

  // -------------------------------------------------------------------------
  // A GROUND AND THE SIGN ON IT. The theme of this check has a hover pair of its own: a
  // dark ground with a white ink in light, a light ground with a black ink in dark. It
  // comes from an older instance (eight of the eleven required colours) and from one that
  // also sends the header hover. The check reads the first `background-color` and `color`
  // of each listed selector in both style sheets, resolves var() and color-mix() of greys
  // itself, and compares the colours. Nothing is drawn.
  // -------------------------------------------------------------------------
  {
    const captured = newCaptured();
    const env = makeEnv(() => Promise.resolve({ ok: true, status: 200 }), undefined, captured);
    vm.runInNewContext(WIDGET_SRC, env.sandbox, { filename: "cinatra-widget.js" });
    await flush();
    const split = (css) => ("\n" + css).split("@media (prefers-color-scheme: dark)");
    const [chrome, chromeDark] = split(String(env.rootEl.shadowRoot.children[0].textContent));
    const [fallback, fallbackDark] = split(FALLBACK_CSS);
    const declared = (css, selector, prop) => {
      const at = css.search(new RegExp("\\n\\s*" + selector.replace(/[.#]/g, "\\$&") + " \\{"));
      const body = at < 0 ? "" : css.slice(css.indexOf("{", at) + 1, css.indexOf("}", at));
      return (body.split(";").map((d) => d.trim()).find((d) => d.startsWith(prop + ": ")) || "").slice(prop.length + 2);
    };
    // The luminance of a colour, or null for a var() without a value and without a fallback.
    const luminance = (value, props) => {
      if (value[0] === "#") {
        const [r, g, b] = [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16) / 255)
          .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
      const args = [""];
      let depth = 0;
      for (const c of value.slice(value.indexOf("(") + 1, -1)) {
        depth += c === "(" ? 1 : c === ")" ? -1 : 0;
        if (c === "," && depth === 0) args.push(""); else args[args.length - 1] += c;
      }
      const [first, ...rest] = args.map((a) => a.trim());
      if (value.startsWith("var(")) {
        const own = first in props ? luminance(props[first], props) : null;
        return own !== null || rest.length === 0 ? own : luminance(rest.join(", "), props);
      }
      const share = parseFloat(rest[1].match(/ (\d+)%$/)[1]) / 100; // color-mix(in oklch, a, b N%)
      return ((1 - share) * Math.cbrt(luminance(rest[0], props)) + share * Math.cbrt(luminance(rest[1].replace(/ \d+%$/, ""), props))) ** 3;
    };
    const LIGHT = { surface: "#ffffff", foreground: "#0a0a0a", header: "#f5f5f5", "muted-foreground": "#737373", hover: "#1f3a5f", "hover-foreground": "#ffffff", frame: "#ffffff", logo: "#0a0a0a" };
    const DARK = { surface: "#171717", foreground: "#fafafa", header: "#262626", "muted-foreground": "#a1a1a1", hover: "#c9d8e6", "hover-foreground": "#0a0a0a", frame: "#0a0a0a", logo: "#fafafa" };
    const PAIRS = [
      [".cw-circle", ".cw-circle"], [".cw-circle:hover", ".cw-circle:hover"], [".cw-panel", ".cw-panel"],
      [".cw-panel-header", ".cw-header-left"], [".cw-panel-header", ".cw-wordmark"], [".cw-panel-header", ".cw-close"],
      [".cw-close:hover", ".cw-close:hover"], ["#cw-fallback-btn", "#cw-fallback-btn"], ["#cw-fallback-btn:hover", "#cw-fallback-btn:hover"],
      ["#cw-fallback-error", "#cw-fallback-error"], ["#cw-fallback-error", "#cw-fallback-error .cw-fe-icon"],
    ];
    const misses = [];
    for (const [instance, more, moreDark] of [["older", {}, {}], ["current", { "hover-header": "#e7e7e7" }, { "hover-header": "#2f2f2f" }]]) {
      const printed = {};
      for (const [role, hex] of Object.entries({ ...LIGHT, ...more })) printed["--cinatra-widget-" + role] = hex;
      for (const [role, hex] of Object.entries({ ...DARK, ...moreDark })) printed["--cinatra-widget-dark-" + role] = hex;
      const darkProps = { ...printed };
      for (const [, name, value] of chromeDark.matchAll(/(--cinatra-widget-[a-z-]+): ([^;]+);/g)) darkProps[name] = value;
      for (const mode of ["light", "dark"]) {
        for (const [groundOf, signOf] of PAIRS) {
          const read = (selector, prop) => {
            const [light, dark] = selector[0] === "#" ? [fallback, fallbackDark] : [chrome, ""];
            return (mode === "dark" && declared(dark, selector, prop)) || declared(light, selector, prop) ||
              read(selector.replace(":hover", ""), prop);
          };
          const [a, b] = [read(groundOf, "background-color"), read(signOf, "color")]
            .map((value) => luminance(value, mode === "dark" ? darkProps : printed));
          const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
          if (!(ratio >= 3)) misses.push(`${signOf} ${ratio.toFixed(2)}:1, ${instance} instance, ${mode}`);
        }
      }
    }
    check("theme: with a hover pair of its own, the listed signs have 3:1 or more on their grounds (calculated, at rest and on hover, light and dark)" +
      (misses.length ? ` (${misses.join("; ")})` : ""), misses.length === 0);
  }

  // -------------------------------------------------------------------------
  // THE SIZE AND THE PLACE ON THE SCREEN. The stubs have no layout. This model reads
  // the rule of the panel from the style sheet of the script, puts the inline values
  // of the script on top, and calculates a box. The names below (grow, size, screen, drag)
  // speak of this model and of simulated events, not of a browser. `view` holds the
  // window of `position: fixed` (width, height), the units vw and vh, and `seen`: the
  // visual viewport.
  // -------------------------------------------------------------------------
  async function openStage(view) {
    const captured = newCaptured();
    const env = makeEnv(() => Promise.resolve({ ok: true, status: 200 }), undefined, captured);
    const win = env.sandbox.window;
    const seenHandlers = {};
    const setView = (next, event) => {
      Object.assign(view, next);
      win.innerWidth = view.width;
      win.innerHeight = view.height;
      win.visualViewport = win.visualViewport || {
        addEventListener(type, handler) { (seenHandlers[type] = seenHandlers[type] || []).push(handler); },
      };
      Object.assign(win.visualViewport, { offsetLeft: 0, offsetTop: 0, scale: 1, width: view.width, height: view.height }, view.seen);
      if (event) { for (const h of seenHandlers[event] || []) h({}); }
    };
    setView({});
    let cwWidget = null;
    const box = () => {
      const style = cwWidget.style;
      if (style.display === "none") return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      const rule = String(env.rootEl.shadowRoot.children[0].textContent).match(/\n\.cw-widget \{([^}]*)\}/)[1];
      const value = (inline, name) => inline || rule.match(new RegExp("[ ;]" + name + ": ([^;]+);"))[1];
      const length = (term, whole) => parseFloat(term) *
        (term.endsWith("%") ? whole / 100 : term.endsWith("vw") ? view.vw / 100 : term.endsWith("vh") ? view.vh / 100 : 1);
      const limit = (text, whole) => Math.min(...text.replace(/^(?:min|calc)\(|\)$/g, "").split(", ").map((part) => {
        const [a, b] = part.split(" - ");
        return length(a, whole) - (b ? length(b, whole) : 0);
      }));
      const width = Math.min(parseFloat(style.width), limit(value(style.maxWidth, "max-width"), view.width));
      const height = Math.min(parseFloat(style.height), limit(value(style.maxHeight, "max-height"), view.height));
      const right = view.width - parseFloat(value(style.right, "right"));
      const bottom = view.height - parseFloat(value(style.bottom, "bottom"));
      return { left: right - width, top: bottom - height, right, bottom, width, height };
    };
    captured.rectOf = (el) => (el === cwWidget ? box() : null);
    vm.runInNewContext(WIDGET_SRC, env.sandbox, { filename: "cinatra-widget.js" });
    await flush();
    cwWidget = captured.byClass["cw-widget"];
    const circle = captured.byClass["cw-circle"];
    const closeBtn = captured.byClass["cw-close"];
    const corner = captured.byClass["cw-resize"];
    const page = [env.sandbox.document.body];
    const onDocument = (type, ev) => { for (const h of captured.documentHandlers[type] || []) h(ev); };
    const pressOn = (path) => onDocument("pointerdown", { composedPath: () => path });
    const clickOn = (path, detail = 1) => onDocument("click", { detail, composedPath: () => path });
    const use = (el, detail = 1) => {
      if (detail) { pressOn([el, env.rootEl, ...page]); for (const h of el._mousedownHandlers) h({ clientX: 0, clientY: 0, preventDefault() {}, stopPropagation() {} }); onDocument("mouseup", {}); }
      for (const h of el._clickHandlers) h({ detail, stopPropagation() {} });
    };
    use(circle);
    // The frame speaks on the window, or on a port that it transfers.
    const frameWin = captured.iframeEl.contentWindow;
    const portHandlers = [];
    const port = { posts: [], postMessage(m) { this.posts.push(m); }, addEventListener(type, h) { portHandlers.push(h); }, start() {}, close() {} };
    let seq = 0;
    let session = null;
    const connect = async (onPort) => {
      const ready = { type: "cinatra.embed.ready", protocolVersion: 2, nonce: "stageNonce0123456789abc", seq };
      for (const l of env.messageListeners) l({ origin: INSTANCE_ORIGIN, source: frameWin, data: ready, ports: onPort ? [port] : [] });
      await flush(30);
      session = { onPort, correlationId: (onPort ? port.posts[0] : captured.windowPosts[0].msg).correlationId };
    };
    const reportHeight = async (height) => {
      const data = { type: "cinatra.embed.resize", protocolVersion: 2, correlationId: session.correlationId, seq: ++seq, height };
      for (const h of session.onPort ? portHandlers : env.messageListeners) h({ origin: INSTANCE_ORIGIN, source: frameWin, data });
      await flush();
    };
    // Drags the top left corner by (dx, dy). A release beside the panel sends the
    // click to the page.
    const dragCorner = (dx, dy, releasedOn) => {
      const from = box();
      pressOn([corner, cwWidget, env.rootEl, ...page]);
      for (const h of corner._mousedownHandlers) h({ clientX: from.left, clientY: from.top, preventDefault() {}, stopPropagation() {} });
      onDocument("mousemove", { clientX: from.left + dx, clientY: from.top + dy });
      onDocument("mouseup", {});
      if (releasedOn) clickOn(releasedOn);
    };
    const size = () => { const b = box(); return `${b.width} by ${b.height}`; };
    const isOpen = () => cwWidget.style.display !== "none" && circle.style.display === "none";
    // The panel stands 24px from the right and the bottom of the part that shows,
    // and nothing of it is outside.
    const onScreen = () => {
      const b = box();
      const v = win.visualViewport;
      return b.right === v.offsetLeft + v.width - 24 && b.bottom === v.offsetTop + v.height - 24 &&
        b.left >= v.offsetLeft + 24 && b.top >= v.offsetTop + 24;
    };
    return { captured, rootEl: env.rootEl, view, setView, box, size, isOpen, onScreen, circle, closeBtn, cwWidget, page, onDocument, pressOn, clickOn, use, connect, reportHeight, dragCorner };
  }

  // The frame reports the height of its content. The panel adds its own 55px: the
  // header and the two edges. 500 is between the floor (460) and the cap (752).
  for (const onPort of [false, true]) {
    const stage = await openStage({ width: 1280, height: 800, vw: 1280, vh: 800 });
    await stage.connect(onPort);
    await stage.reportHeight(500);
    check(`grow: a reported height of 500 sets a panel height of 555px (${onPort ? "port" : "window"})`, stage.cwWidget.style.height === "555px");
    await stage.reportHeight(100);
    const floor = stage.cwWidget.style.height;
    await stage.reportHeight(5000);
    check(`grow: a reported height of 100 sets 460px, one of 5000 sets the window less 48px (${onPort ? "port" : "window"})`,
      floor === "460px" && stage.cwWidget.style.height === "752px");
  }

  // A resize drag starts from the size on the screen. The wanted size (580 by 852 here)
  // is larger than the window allows, so a drag that starts from it does nothing at first.
  {
    const stage = await openStage({ width: 500, height: 900, vw: 500, vh: 900 });
    await stage.connect(false);
    await stage.reportHeight(5000);
    const before = stage.size();
    stage.setView({ height: 700, vh: 700 }, "resize");
    const capped = stage.size();
    check("size: in a window of 500 by 700px the box is 452 by 652px", before === "452 by 852" && capped === "452 by 652");
    stage.dragCorner(100, 100);
    check("size: there a drag of 100px to the inside makes the box 100px narrower and 100px lower", stage.size() === "352 by 552");
    stage.dragCorner(-500, -500);
    const largest = stage.size();
    stage.dragCorner(60, 60);
    check("size: there, after a drag past both limits, the next drag starts from the limits", largest === "452 by 652" && stage.size() === "392 by 592");
  }

  // The visual viewport.
  {
    const stage = await openStage({ width: 1440, height: 900, vw: 1440, vh: 900 });
    const opened = stage.size();
    await stage.connect(false);
    await stage.reportHeight(5000);
    check("screen: in a window of 1440 by 900px the box opens at 580 by 460px, grows to 852px and has no inline place",
      opened === "580 by 460" && stage.size() === "580 by 852" && stage.onScreen() && !stage.cwWidget.style.right && !stage.cwWidget.style.bottom);
  }
  {
    const stage = await openStage({ width: 360, height: 740, vw: 360, vh: 740 });
    const opened = stage.box();
    check("screen: in a window of 360 by 740px the box opens at 312 by 460px", stage.size() === "312 by 460" && stage.onScreen());
    stage.setView({ seen: { width: 360, height: 440 } }, "resize");
    check("screen: with a visual viewport of 360 by 440px (a keyboard of 300px) the box is 312 by 392px and inside it", stage.size() === "312 by 392" && stage.onScreen());
    stage.setView({ seen: { width: 360, height: 440, offsetTop: 180 } }, "scroll");
    check("screen: the box follows that visual viewport when it moves by 180px", stage.size() === "312 by 392" && stage.onScreen());
    stage.setView({ seen: null }, "resize");
    check("screen: with the full visual viewport the box is back at its size and its place", JSON.stringify(stage.box()) === JSON.stringify(opened));
  }
  {
    // A page 500px wide on a phone of 360 by 740px, whose address bar takes 56px.
    const stage = await openStage({ width: 500, height: 1028, vw: 360, vh: 740, seen: { width: 360, height: 684 } });
    await stage.connect(false);
    await stage.reportHeight(5000);
    check("screen: on a page 500px wide with a visual viewport of 360 by 684px the box is 312 by 636px and inside it", stage.size() === "312 by 636" && stage.onScreen());
    stage.setView({ seen: { width: 360, height: 684, offsetLeft: 140, offsetTop: 344 } }, "scroll");
    check("screen: the box follows that visual viewport when it moves by 140px and 344px", stage.size() === "312 by 636" && stage.onScreen());
    const still = JSON.stringify(stage.box());
    stage.setView({ seen: { width: 180, height: 342, offsetLeft: 200, offsetTop: 400, scale: 2 } }, "resize");
    stage.setView({ seen: { width: 180, height: 342, offsetLeft: 160, offsetTop: 350, scale: 2 } }, "scroll");
    check("screen: the box does not change on a resize and a scroll of the visual viewport at scale 2", JSON.stringify(stage.box()) === still);
    stage.use(stage.closeBtn);
    stage.use(stage.circle);
    check("screen: a panel that opens at scale 2 has no inline place and no inline limit",
      ["right", "bottom", "maxWidth", "maxHeight"].every((name) => !stage.cwWidget.style[name]));
  }

  // The click that ends a drag. The browser sends it to the button only when the
  // release is on the button; else it goes to the page, or there is none.
  {
    const stage = await openStage({ width: 1280, height: 800, vw: 1280, vh: 800 });
    const { circle, closeBtn, page, onDocument } = stage;
    stage.use(closeBtn);
    const dragCircle = (x, y) => {
      stage.pressOn([circle, stage.rootEl, ...page]);
      for (const h of circle._mousedownHandlers) h({ clientX: 30, clientY: 30, preventDefault() {} });
      onDocument("mousemove", { clientX: x, clientY: y });
      onDocument("mouseup", {});
    };
    dragCircle(1270, 790);
    for (const h of circle._clickHandlers) h({ detail: 1, stopPropagation() {} });
    check("drag: a drag of the round button that ends on the button does not open the panel", !stage.isOpen());
    dragCircle(1279, 799);
    stage.clickOn(page);
    stage.use(circle, 0);
    check("drag: after a drag of the round button that ends beside it, the first click of a key opens the panel", stage.isOpen());

    stage.dragCorner(-200, -900, page);
    check("drag: a resize drag past the height limit, released on the page, does not close the panel", stage.isOpen() && stage.box().height === 752);
    stage.pressOn(page);
    stage.clickOn(page);
    check("drag: the next click on the page closes the panel", !stage.isOpen());
    stage.use(circle);
    stage.dragCorner(-10, -10); // released outside the browser: no click at all
    stage.clickOn(page, 0);
    check("drag: after a drag without a click, a click of a key on the page closes the panel", !stage.isOpen());
    check("drag: the script listens for pointerdown in the capture phase", stage.captured.documentCaptures.pointerdown === true);
  }

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}

main();

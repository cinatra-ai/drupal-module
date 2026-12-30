<?php

/**
 * @file
 * Standalone gate: this module composes no browser-facing credential surface.
 *
 * WHY THIS EXISTS RATHER THAN A PHPUNIT TEST. The module's Kernel and
 * Functional tests are real, but neither CI currently runs them: the
 * drupal.org contrib runner is skipped (SKIP_PHPUNIT — the build does not
 * assemble a test-runnable docroot for this project layout) and the GitHub
 * workflow has no PHPUnit job. A protocol change whose whole point is an
 * ABSENCE cannot rest on assertions nothing executes, so the PHP-side absence
 * is ALSO pinned here, in a harness that needs no Drupal bootstrap and that
 * runs on every pull request.
 *
 * WHAT IT PINS (widget bootstrap protocol 2, cinatra#2674):
 *   1. The three retired broker routes and their two controllers are gone —
 *      routes, controller files, and any reference to them from the routing
 *      file.
 *   2. The drupalSettings the module hands the browser carry no broker
 *      endpoint, no CSRF token for one, and no credential key.
 *   3. No shipped PHP/YAML file composes a credential-shaped value, and none
 *      composes a call to the retired instance endpoints.
 *
 * Run: php tests/test-widget-credential-surface.php
 * Exit 0 = every property holds; 1 = at least one failed.
 */

declare(strict_types=1);

$root = dirname(__DIR__);
$checks = 0;
$failures = 0;

/**
 * Records one assertion.
 */
$check = function (bool $ok, string $label) use (&$checks, &$failures): void {
  $checks++;
  if ($ok) {
    echo "  ok   $label\n";
  }
  else {
    echo "  FAIL $label\n";
    $failures++;
  }
};

// ---------------------------------------------------------------------------
// [1] The retired broker routes and controllers are gone.
// ---------------------------------------------------------------------------
echo "\n[1] the widget credential brokers are retired\n";

$routing = (string) file_get_contents($root . '/cinatra.routing.yml');
foreach (['cinatra.token:', 'cinatra.widget_auth_init:', 'cinatra.widget_auth_token:'] as $route) {
  $check(!str_contains($routing, $route), "the retired route $route is not declared");
}
foreach (['TokenController', 'WidgetAuthController'] as $class) {
  $check(!str_contains($routing, $class), "no route points at $class");
  $check(!file_exists($root . '/src/Controller/' . $class . '.php'), "src/Controller/$class.php is deleted");
}
// The negative control: the routing file still declares what the module keeps,
// so "no retired route" cannot pass by the file having been emptied.
foreach (['cinatra.settings_form:', 'cinatra.connect_callback:', 'cinatra.preview:'] as $route) {
  $check(str_contains($routing, $route), "the surviving route $route is still declared");
}

// ---------------------------------------------------------------------------
// [2] The drupalSettings the module hands the browser are an EXACT, closed set.
//
// Not "these banned keys are absent" — that only ever catches the names someone
// thought to ban, and the module writes into this array in TWO places (a
// per-key assignment for the fallback chrome, and the literal array for the
// bundle), so a check that reads one of them proves nothing about the other
// (codex round 2). Every write is collected and the union must equal the
// allowed set exactly: a new key has to be added here deliberately, which is
// where someone would have to notice they were adding a credential surface.
//
// Read from the source rather than a rendered page, because rendering needs a
// booted Drupal. To keep that honest, the scan ALSO refuses any spelling of
// `drupalSettings` it did not itself understand — an alias or a reference would
// otherwise be a way to write a key this parse never sees.
// ---------------------------------------------------------------------------
echo "\n[2] drupalSettings is an exact, closed set of public selectors\n";

// PHP's own tokenizer strips comments, so prose that merely MENTIONS
// drupalSettings (or a commented-out write) neither satisfies nor trips the
// scan. Only executable code is read.
$moduleRaw = (string) file_get_contents($root . '/cinatra.module');
$module = '';
foreach (token_get_all($moduleRaw) as $token) {
  if (is_array($token)) {
    if ($token[0] === T_COMMENT || $token[0] === T_DOC_COMMENT) {
      continue;
    }
    $module .= $token[1];
    continue;
  }
  $module .= $token;
}

$allowedKeys = [
  'cinatraUrl',
  'nodeId',
  'nodeBundle',
  'nodeStatus',
  'instanceId',
  'drupalAdminUrl',
];

$writtenKeys = [];

// (a) Per-key writes: …['drupalSettings']['cinatra']['<key>'] = …
preg_match_all(
  "/\\['drupalSettings'\\]\\['cinatra'\\]\\['([A-Za-z0-9_]+)'\\]/",
  $module,
  $perKey,
);
foreach ($perKey[1] as $key) {
  $writtenKeys[$key] = TRUE;
}

// (b) Literal-array writes: …['drupalSettings']['cinatra'] = [ 'key' => …, ];
$arrayWrites = 0;
$offset = 0;
$needle = "['drupalSettings']['cinatra'] = [";
while (($at = strpos($module, $needle, $offset)) !== FALSE) {
  $arrayWrites++;
  $bodyStart = $at + strlen($needle);
  $bodyEnd = strpos($module, '];', $bodyStart);
  $body = $bodyEnd === FALSE ? substr($module, $bodyStart) : substr($module, $bodyStart, $bodyEnd - $bodyStart);
  preg_match_all("/'([A-Za-z0-9_]+)'\\s*=>/", $body, $literalKeys);
  foreach ($literalKeys[1] as $key) {
    $writtenKeys[$key] = TRUE;
  }
  $offset = $bodyEnd === FALSE ? strlen($module) : $bodyEnd;
}

// Every `drupalSettings` mention must be one this scan understood, or a write
// could hide behind a spelling the parse never looked at.
$mentions = substr_count($module, 'drupalSettings');
$understood = count($perKey[0]) + $arrayWrites;
$check(
  $mentions === $understood,
  "every drupalSettings write is one this scan parsed ($understood of $mentions)",
);
$check($writtenKeys !== [], 'at least one drupalSettings key was found');

$written = array_keys($writtenKeys);
sort($written);
$allowed = $allowedKeys;
sort($allowed);
$unexpected = array_values(array_diff($written, $allowed));
$missing = array_values(array_diff($allowed, $written));
$check(
  $unexpected === [],
  'drupalSettings writes no key outside the allowed selector set' . ($unexpected ? ' (unexpected: ' . implode(', ', $unexpected) . ')' : ''),
);
// Negative control: the selectors the frame actually needs are all still there,
// so "no unexpected key" cannot pass by the array having been emptied.
$check(
  $missing === [],
  'drupalSettings still writes every expected selector' . ($missing ? ' (missing: ' . implode(', ', $missing) . ')' : ''),
);

// The CSRF token was the only session-varying value in the array; with it gone
// the attachment must no longer force a per-session cache context.
$check(
  !str_contains($module, "\$attachments['#cache']['contexts'][] = 'session';"),
  'the session cache context the CSRF token required is gone',
);

// ---------------------------------------------------------------------------
// [3] No shipped file composes a credential shape or calls a retired endpoint.
//
// The same token-boundary rule the widget applies to its outbound payloads,
// applied to the module's own source: a `cwu_`/`cit_`/`cnx_` literal in shipped
// PHP or YAML would mean this module is minting, matching or forwarding a
// credential again. Tests are exempt (they must be able to NAME the shapes they
// assert are absent), and so is this file.
// ---------------------------------------------------------------------------
echo "\n[3] no credential shape and no retired-endpoint call in shipped source\n";

$credentialShape = '/(?:^|[^A-Za-z0-9])(?:cwu|cit|cnx)_/i';
$retiredEndpoint = '#/api/widget-auth/(?:init|token)|/api/agents/[^/\s]+/token#';

$shipped = [];
$walk = function (string $dir) use (&$walk, &$shipped): void {
  foreach (scandir($dir) ?: [] as $entry) {
    if ($entry === '.' || $entry === '..' || str_starts_with($entry, '.')) {
      continue;
    }
    $full = $dir . '/' . $entry;
    if (is_dir($full)) {
      // tests/ may name the shapes it asserts are absent; vendor/ is not ours.
      if (in_array($entry, ['tests', 'vendor', 'node_modules'], TRUE)) {
        continue;
      }
      $walk($full);
      continue;
    }
    $ext = pathinfo($full, PATHINFO_EXTENSION);
    if (in_array($ext, ['php', 'module', 'install', 'inc', 'yml', 'yaml'], TRUE)) {
      $shipped[] = $full;
    }
  }
};
$walk($root);
$check($shipped !== [], 'the shipped-source scan found files to scan');

$credentialOffenders = [];
$endpointOffenders = [];
foreach ($shipped as $file) {
  $contents = (string) file_get_contents($file);
  $relative = substr($file, strlen($root) + 1);
  if (preg_match($credentialShape, $contents) === 1) {
    $credentialOffenders[] = $relative;
  }
  if (preg_match($retiredEndpoint, $contents) === 1) {
    $endpointOffenders[] = $relative;
  }
}
$check(
  $credentialOffenders === [],
  'no shipped PHP/YAML composes a credential-shaped value' . ($credentialOffenders ? ' (found in: ' . implode(', ', $credentialOffenders) . ')' : ''),
);
$check(
  $endpointOffenders === [],
  'no shipped PHP/YAML composes a call to a retired instance endpoint' . ($endpointOffenders ? ' (found in: ' . implode(', ', $endpointOffenders) . ')' : ''),
);

// ---------------------------------------------------------------------------
// [W] The widget theme: the chrome takes its colours from the instance.
//
// The server reads one small style sheet from the instance, holds it to a
// strict grammar, and prints only names it writes itself with `#rrggbb`
// values. The browser makes no request for it. parse() and css() need no
// Drupal bootstrap, so they are pinned here; read() is the transport.
// ---------------------------------------------------------------------------
echo "\n[W] the widget theme is read by a strict parser and printed whole or not at all\n";

require_once $root . '/src/WidgetTheme.php';
$theme = '\Drupal\cinatra\WidgetTheme';
$roles = $theme::ROLES;
$decls = [];
foreach ($roles as $i => $role) {
  $decls[] = $role . ':#' . str_pad(dechex(0x101010 + $i), 6, '0', STR_PAD_LEFT);
}
$head = "/* cinatra-widget-theme format=1 pack=neutral mode=light */\n";
$good = $head . ':root{' . implode(';', $decls) . "}\n";
$parsed = $theme::parse($good);
$check(count($parsed) === 11 && array_keys($parsed) === $roles, 'a good body gives each of the eleven roles');
$check($parsed['--cinatra-widget-surface'] === '#101010', 'each value is the #rrggbb of the body');
$check(
  count($theme::parse($head . ':root{' . implode(';', $decls) . ";--cinatra-widget-future-role:#abcdef}\n")) === 11,
  'a role this module does not know is left out, the rest stays'
);
$check($theme::parse(str_replace('format=1', 'format=3', $good)) === [], 'another format version is refused');
$check(
  $theme::parse($head . ':root{' . implode(';', array_slice($decls, 1)) . "}\n") === [],
  'a body without one of the eleven roles is refused'
);
$check(
  $theme::parse($head . ':root{' . $decls[0] . ';' . implode(';', $decls) . "}\n") === [],
  'a name twice is refused'
);
$check(
  $theme::parse(str_replace('#101010', 'red', $good)) === []
  && $theme::parse(str_replace('#101010', 'rgb(0,0,0)', $good)) === []
  && $theme::parse(str_replace('#101010', '#FFFFFF', $good)) === []
  && $theme::parse(str_replace('#101010', '#fff', $good)) === [],
  'a value that is not a lower-case #rrggbb is refused'
);
$check(
  $theme::parse(str_replace("}\n", "}</style><script>alert(1)</script>\n", $good)) === []
  && $theme::parse($good . "body{display:none}\n") === []
  && $theme::parse($good . 'x') === []
  && $theme::parse($good . "\n") === []
  && $theme::parse(str_replace("\n", "\r\n", $good)) === [],
  'markup, a second rule, text after the rule, a second line end and CRLF are refused'
);
$check(
  $theme::parse('') === []
  && $theme::parse('<!doctype html><html></html>') === []
  && $theme::parse($good . str_repeat(' ', $theme::MAX_BYTES)) === [],
  'an empty body, an HTML page and a body over the size bound are refused'
);
$css = $theme::css($parsed);
$check(
  preg_match('/^#cinatra-root,#cw-fallback-btn,#cw-fallback-error\{(?:--cinatra-widget-[a-z-]+:#[0-9a-f]{6};?){11}\}$/', $css) === 1
  && !str_contains($css, ':root'),
  'the rule sits on the widget host and the fallback chrome, with exactly the eleven roles'
);
$check($theme::css([]) === '', 'no theme prints nothing');
foreach ([
  'markup' => 'red;}</style><script>alert(1)</script>',
  'three digits' => '#fff',
  'upper case' => '#FFFFFF',
  'a final line end' => "#ffffff\n",
  'not a string' => ['#ffffff'],
] as $label => $bad) {
  $check(
    $theme::css(array_merge($parsed, ['--cinatra-widget-surface' => $bad])) === '',
    "$label in one role prints nothing"
  );
}
$partial = $parsed;
unset($partial['--cinatra-widget-logo']);
$check($theme::css($partial) === '', 'a map without one role prints nothing');
$check(
  !str_contains($theme::css(array_merge($parsed, ['--not-a-role' => '#654321'])), '--not-a-role'),
  'a name outside the list is never printed'
);

// The dark colours and the optional colours of the theme (format 2).
$all = array_merge($roles, [
  '--cinatra-widget-ring',
  '--cinatra-widget-ring-halo',
  '--cinatra-widget-edge',
  '--cinatra-widget-ring-halo-header',
  '--cinatra-widget-hover-header',
]);
// The declarations of these names, each with a value of its own.
$list = static function (array $names, int $first): string {
  foreach ($names as $i => $name) {
    $names[$i] = $name . ':#' . dechex($first + $i);
  }
  return implode(';', $names);
};
$dark = static fn (array $names): array => str_replace('--cinatra-widget-', '--cinatra-widget-dark-', $names);
$body = static fn (array $names): string => "/* cinatra-widget-theme format=2 pack=neutral mode=light,dark */\n:root{"
  . $list($names, 0x101010) . "}\n@media (prefers-color-scheme: dark){:root{" . $list($names, 0x202020) . "}}\n";
$host = '#cinatra-root,#cw-fallback-btn,#cw-fallback-error{';
foreach ([
  'all sixteen colours' => $all,
  'only the eleven that must be there' => $roles,
] as $label => $names) {
  $check(
    $theme::css($theme::parse($body($names)))
    === $host . $list($names, 0x101010) . ';' . $list($dark($names), 0x202020) . '}',
    "an instance that sends $label: the rule has each one, light and dark, under its own name"
  );
}
$surface = '--cinatra-widget-surface:#202020;';
$badDark = [];
foreach (['--cinatra-widget-surface:red</style>;', $surface . $surface, ''] as $bad) {
  $badDark[] = $theme::parse(str_replace($surface, $bad, $body($roles)));
}
$check(
  $badDark === [$parsed, $parsed, $parsed],
  'a dark value that is no colour, a dark name twice, a dark name absent: the light colours stay, no dark one is taken'
);
$printed = [];
foreach (['--cinatra-widget-hover-header', '--cinatra-widget-dark-surface'] as $name) {
  $printed[] = $theme::css(array_merge($theme::parse($body($all)), [$name => 'red;}</style>']));
}
$check(
  $printed === [
    $host . $list(array_slice($all, 0, 15), 0x101010) . ';' . $list($dark($all), 0x202020) . '}',
    $host . $list($all, 0x101010) . '}',
  ],
  'markup in a stored colour is not printed: an optional one is left out alone, a dark one with all dark ones'
);

// The transport: a GET with no credential and no redirect, behind the guard.
$themeSource = (string) file_get_contents($root . '/src/WidgetTheme.php');
$check(
  str_contains($themeSource, "'allow_redirects' => FALSE")
  && str_contains($themeSource, 'Ssrf::isAllowedUrl($endpoint)')
  && str_contains($themeSource, "request('GET', \$endpoint")
  && !str_contains($themeSource, 'Authorization')
  && !str_contains($themeSource, 'api_key'),
  'the read is a GET behind the SSRF guard, follows no redirect and carries no credential'
);

// No colour literal for the chrome in the module but the fallback values.
$fallbackCss = (string) preg_replace('#/\*.*?\*/#s', '', (string) file_get_contents($root . '/css/cinatra-fallback.css'));
$themed = '/var\(--cinatra-widget-(?:ring|ring-halo|dark-[a-z-]+), #[0-9a-f]{6}\)/';
$check(
  preg_match('/#[0-9a-fA-F]{3,8}\b/', (string) preg_replace($themed, '', $fallbackCss)) === 0,
  'the fallback style sheet has no hex colour but the fallback of the ring, of its halo and of the dark colours'
);
$check(
  preg_match_all('/var\(--cinatra-widget-[a-z-]+, [A-Za-z]+\)/', $fallbackCss) >= 8,
  'the fallback style sheet reads the widget theme with a system colour fallback'
);
$check(
  preg_match('/fill="#[0-9a-fA-F]{3,8}"/', (string) file_get_contents($root . '/cinatra.module')) === 0,
  'the fallback logo takes currentColor, not a literal'
);

echo "\n$checks checks, $failures failure(s)\n";
exit($failures === 0 ? 0 : 1);

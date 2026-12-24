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
$check($theme::parse(str_replace('format=1', 'format=2', $good)) === [], 'another format version is refused');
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

// Format 2: the light rule, then the dark rule.
$darkRoles = $theme::darkRoles();
$check(
  $darkRoles === array_map(static fn ($r) => str_replace('--cinatra-widget-', '--cinatra-widget-dark-', $r), $roles),
  'each dark name is its light name with the dark prefix'
);
$darkDecls = [];
foreach ($roles as $i => $role) {
  $darkDecls[] = $role . ':#' . str_pad(dechex(0x202020 + $i), 6, '0', STR_PAD_LEFT);
}
$head2 = "/* cinatra-widget-theme format=2 pack=neutral mode=light,dark */\n";
$darkRule = '@media (prefers-color-scheme: dark){:root{' . implode(';', $darkDecls) . "}}\n";
$good2 = $head2 . ':root{' . implode(';', $decls) . "}\n" . $darkRule;
$parsed2 = $theme::parse($good2);
$check(
  count($parsed2) === 22 && array_keys($parsed2) === array_merge($roles, $darkRoles),
  'a good format 2 body gives the eleven light roles and the eleven dark roles'
);
$check(array_intersect_key($parsed2, $parsed) === $parsed, 'the light values of format 2 are the values of the light rule');
$check(
  $parsed2['--cinatra-widget-dark-surface'] === '#202020' && $parsed2['--cinatra-widget-dark-logo'] === '#20202a',
  'each dark value is under its dark name'
);
$check(
  $theme::parse($head2 . ':root{' . implode(';', $decls) . "}\n"
    . '@media (prefers-color-scheme: dark){:root{' . implode(';', array_slice($darkDecls, 1)) . "}}\n") === $parsed,
  'a dark rule without one role keeps the light values and drops every dark value'
);
$check(
  $theme::parse(str_replace('}}', ';--cinatra-widget-future-role:#abcdef}}', $good2)) === $parsed2,
  'a role this module does not know is left out of the dark rule too'
);
$check(
  $theme::parse($head2 . ':root{' . implode(';', array_slice($decls, 1)) . "}\n" . $darkRule) === [],
  'a light rule without one role refuses the whole body'
);
$check(
  $theme::parse(str_replace('#202020', 'red', $good2)) === $parsed
  && $theme::parse(str_replace('#202020', '#FFFFFF', $good2)) === $parsed
  && $theme::parse(str_replace('#202020', '#fff', $good2)) === $parsed
  && $theme::parse(str_replace('#202020', 'rgb(0,0,0)', $good2)) === $parsed
  && $theme::parse(str_replace('#202020', 'red</style><script>alert(1)</script>', $good2)) === $parsed,
  'a dark value that is not #rrggbb keeps the light values and drops every dark value'
);
$check(
  $theme::parse(str_replace('}}', ';--cinatra-widget-surface:#303030}}', $good2)) === $parsed,
  'a name twice in the dark rule keeps the light values and drops every dark value'
);
$check(
  $theme::parse(str_replace('#101010', 'red', $good2)) === []
  && $theme::parse(str_replace("}\n@media", ";--cinatra-widget-surface:#303030}\n@media", $good2)) === [],
  'a light value that is not #rrggbb, or a name twice in the light rule, still refuses the whole format 2 body'
);
$check(
  $theme::parse($head2 . ':root{' . implode(';', $decls) . "}\n"
    . "@media (prefers-color-scheme: dark){:root{}}\n") === $parsed
  && $theme::parse(str_replace('}}', '}x{}}', $good2)) === [],
  'an empty dark rule keeps the light values; a dark rule with a brace refuses the whole body'
);
$check(
  $theme::parse($head2 . ':root{' . implode(';', $decls) . "}\n"
    . '@media (prefers-color-scheme: dark){:root{' . implode(";\n", $darkDecls) . "}}\n") === []
  && $theme::parse($head2 . ':root{' . implode(';', $decls) . "}\n"
    . '@media (prefers-color-scheme: dark){:root{' . implode(";\r", $darkDecls) . "}}\n") === []
  && $theme::parse(str_replace('dark){:root{', "dark){:root{\n", $good2)) === [],
  'a line end inside the dark rule refuses the whole body, the light values too'
);
$check(
  $theme::parse($head2 . ':root{' . implode(';', $decls) . "}\n") === []
  && $theme::parse($good . $darkRule) === []
  && $theme::parse(str_replace('format=2', 'format=3', $good2)) === [],
  'format 2 without the dark rule, format 1 with it, and an unknown version are refused'
);
$check(
  $theme::parse(str_replace('}}', '}}</style><script>alert(1)</script>', $good2)) === []
  && $theme::parse($good2 . 'x') === []
  && $theme::parse(str_replace('(prefers-color-scheme: dark)', 'print', $good2)) === [],
  'a dark rule that closes and opens markup, text after it, and another media query are refused'
);
$check(strlen($good2) <= $theme::MAX_BYTES, 'the format 2 body is under the size bound');
$css2 = $theme::css($parsed2);
$check(
  preg_match('/^#cinatra-root,#cw-fallback-btn,#cw-fallback-error\{(?:--cinatra-widget-[a-z-]+:#[0-9a-f]{6};){11}(?:--cinatra-widget-dark-[a-z-]+:#[0-9a-f]{6};?){11}\}$/', $css2) === 1
  && str_contains($css2, '--cinatra-widget-dark-surface:#202020')
  && !str_contains($css2, '@media'),
  'format 2 prints the eleven light roles, then the eleven dark roles, in one rule'
);
$check(
  $theme::css(array_merge($parsed, ['--cinatra-widget-dark-surface' => '#202020'])) === $theme::css($parsed),
  'a map with only some dark roles prints the light rule and no dark value'
);
$check(
  $theme::css(array_merge($parsed2, ['--cinatra-widget-dark-logo' => 'red;}</style>'])) === $theme::css($parsed),
  'a dark value that is not a colour prints no dark value'
);

// The ring role is optional: it is taken when the instance sends it, and an
// instance released before it keeps its light and dark values.
$check(
  $theme::OPTIONAL_ROLES === ['--cinatra-widget-ring']
  && $theme::optionalDarkRoles() === ['--cinatra-widget-dark-ring']
  && !in_array('--cinatra-widget-ring', $roles, TRUE),
  'the ring is the one optional role, and its dark name has the dark prefix'
);
$goodRing = $head2 . ':root{' . implode(';', $decls) . ";--cinatra-widget-ring:#44657f}\n"
  . '@media (prefers-color-scheme: dark){:root{' . implode(';', $darkDecls) . ";--cinatra-widget-ring:#8fb0cc}}\n";
$parsedRing = $theme::parse($goodRing);
$check(
  array_keys($parsedRing) === array_merge($roles, ['--cinatra-widget-ring'], $darkRoles, ['--cinatra-widget-dark-ring'])
  && $parsedRing['--cinatra-widget-ring'] === '#44657f'
  && $parsedRing['--cinatra-widget-dark-ring'] === '#8fb0cc',
  'a format 2 body with the ring gives the eleven light roles, the ring, the eleven dark roles and the dark ring'
);
$check(
  count($parsed2) === 22 && !array_key_exists('--cinatra-widget-ring', $parsed2)
  && !array_key_exists('--cinatra-widget-dark-ring', $parsed2)
  && count($parsed) === 11 && !array_key_exists('--cinatra-widget-ring', $parsed),
  'an older instance (format 1, or format 2 without the ring) keeps its values, without a ring'
);
$check(
  $theme::parse($head . ':root{' . implode(';', $decls) . ";--cinatra-widget-ring:#44657f}\n")
    === array_merge($parsed, ['--cinatra-widget-ring' => '#44657f']),
  'format 1 with a ring takes the ring too'
);
$check(
  $theme::parse(str_replace(';--cinatra-widget-ring:#8fb0cc}}', '}}', $goodRing))
    === array_merge($parsed, ['--cinatra-widget-ring' => '#44657f'], array_slice($parsed2, 11))
  && $theme::parse(str_replace(";--cinatra-widget-ring:#44657f}\n", "}\n", $goodRing))
    === array_merge($parsed2, ['--cinatra-widget-dark-ring' => '#8fb0cc']),
  'the ring in one mode only: that mode has it, the other mode has its values without it'
);
$check(
  $theme::parse($head . ":root{--cinatra-widget-ring:#44657f}\n") === [],
  'the ring alone is not a theme: a rule without the required roles is refused'
);
$check(
  $theme::parse(str_replace(";--cinatra-widget-ring:#44657f}\n", ";--cinatra-widget-ring:#44657f;--cinatra-widget-ring:#000000}\n", $goodRing)) === []
  && $theme::parse(str_replace(';--cinatra-widget-ring:#8fb0cc}}', ';--cinatra-widget-ring:#8fb0cc;--cinatra-widget-ring:#000000}}', $goodRing))
    === array_merge($parsed, ['--cinatra-widget-ring' => '#44657f']),
  'the ring twice in the light rule refuses the body; twice in the dark rule drops the dark values'
);
$check(
  $theme::parse(str_replace('ring:#44657f', 'ring:red', $goodRing)) === []
  && $theme::parse(str_replace('ring:#8fb0cc', 'ring:red', $goodRing)) === array_merge($parsed, ['--cinatra-widget-ring' => '#44657f']),
  'a ring that is not #rrggbb is held to the grammar like every role'
);
$check(strlen($goodRing) <= $theme::MAX_BYTES, 'the format 2 body with the ring is under the size bound');
$check(
  preg_match('/^#cinatra-root,#cw-fallback-btn,#cw-fallback-error\{(?:--cinatra-widget-[a-z-]+:#[0-9a-f]{6};){11}--cinatra-widget-ring:#44657f;(?:--cinatra-widget-dark-[a-z-]+:#[0-9a-f]{6};){11}--cinatra-widget-dark-ring:#8fb0cc\}$/', $theme::css($parsedRing)) === 1,
  'the ring is printed after the eleven light roles, the dark ring after the eleven dark roles'
);
$check(
  !str_contains($theme::css($parsed2), '-ring') && str_starts_with($theme::css($parsed2), '#cinatra-root,')
  && !str_contains($theme::css($parsed), '-ring') && str_starts_with($theme::css($parsed), '#cinatra-root,'),
  'an older instance without the ring: the theme is printed whole, with no ring name'
);
$cssBadRing = $theme::css(array_merge($parsedRing, ['--cinatra-widget-ring' => 'red;}</style>']));
$check(
  str_starts_with($cssBadRing, '#cinatra-root,') && !str_contains($cssBadRing, '--cinatra-widget-ring:')
  && !str_contains($cssBadRing, '</style>')
  && str_contains($cssBadRing, '--cinatra-widget-dark-surface:#202020')
  && str_contains($cssBadRing, '--cinatra-widget-dark-ring:#8fb0cc'),
  'a ring that is not a colour is left out alone: the light and the dark values stay'
);
$ringNoDark = $parsedRing;
unset($ringNoDark['--cinatra-widget-dark-logo']);
$check(
  !str_contains($theme::css($ringNoDark), '-dark-') && str_contains($theme::css($ringNoDark), '--cinatra-widget-ring:#44657f'),
  'a map without one dark role prints no dark value, the dark ring neither'
);

// The transport: a GET with no credential and no redirect, behind the guard.
$themeSource = (string) file_get_contents($root . '/src/WidgetTheme.php');
$check(
  str_contains($themeSource, "'allow_redirects' => FALSE")
  && str_contains($themeSource, 'Ssrf::isAllowedUrl($endpoint)')
  && str_contains($themeSource, "request('GET', \$endpoint")
  && str_contains($themeSource, "self::PATH . '?format=' . self::FORMAT")
  && $theme::FORMAT === 2
  && !str_contains($themeSource, 'Authorization')
  && !str_contains($themeSource, 'api_key'),
  'the read is a GET behind the SSRF guard, follows no redirect and carries no credential'
);

// No colour literal for the chrome anywhere in the module.
$fallbackCss = (string) preg_replace('#/\*.*?\*/#s', '', (string) file_get_contents($root . '/css/cinatra-fallback.css'));
// The one place for a literal: the dark rule, where each colour reads the
// dark value of the instance and falls back to the stock neutral dark value.
// Those stock values are the values of the dark rule of the widget script.
$darkBlock = '';
if (preg_match('/@media \(prefers-color-scheme: dark\) \{((?:[^{}]*\{[^{}]*\})+)\s*\}/', $fallbackCss, $darkM) === 1) {
  $darkBlock = $darkM[0];
}
$lightCss = str_replace($darkBlock, '', $fallbackCss);
// The one literal outside the dark rule that is a theme value: the stock
// neutral ring, as the fallback of the ring role in each focus ring.
$ringRef = 'var(--cinatra-widget-ring, #44657f)';
$check(
  substr_count($lightCss, 'outline: 3px solid ' . $ringRef . ';') === 2
  && str_contains($lightCss, "#cw-fallback-btn:focus-visible {\n  outline: 3px solid " . $ringRef . ';')
  && str_contains($lightCss, "#cw-fallback-error .cw-fe-close:focus-visible {\n  outline: 3px solid " . $ringRef . ';')
  && preg_match('/outline[a-z-]*: [^;]*--cinatra-widget-(?:dark-)?border/', $fallbackCss) === 0,
  'each focus ring of the fallback chrome is 3px in the ring role, with the stock neutral ring as fallback'
);
$check(
  substr_count($darkBlock, 'outline-color: var(--cinatra-widget-dark-ring, #8fb0cc);') === 2,
  'in dark each focus ring of the fallback chrome reads the dark ring, with the stock neutral dark ring as fallback'
);
$lightCssNoRing = str_replace($ringRef, '', $lightCss);
$check(
  $darkBlock !== '' && substr_count($fallbackCss, '@media') === 1 && preg_match('/#[0-9a-fA-F]{3,8}\b/', $lightCssNoRing) === 0,
  'the fallback style sheet has no hex colour outside its one dark rule'
);
preg_match_all('/(--cinatra-widget-[a-z-]+): var\(--cinatra-widget-dark-([a-z-]+), (#[0-9a-f]{6})\)/', (string) file_get_contents($root . '/js/cinatra-widget.js'), $jsDark, PREG_SET_ORDER);
$stockDark = [];
foreach ($jsDark as $m) {
  $stockDark['--cinatra-widget-dark-' . $m[2]] = $m[3];
}
preg_match_all('/(?:background-color|color|border-color): ([^;]+);/', $darkBlock, $fbVals);
$fbOk = count($fbVals[1]) >= 8 && count($stockDark) === 12
  && ($stockDark['--cinatra-widget-dark-ring'] ?? '') === '#8fb0cc';
foreach ($fbVals[1] as $val) {
  if (preg_match('/^var\((--cinatra-widget-dark-[a-z-]+), (#[0-9a-f]{6})\)$/', $val, $m) !== 1 || ($stockDark[$m[1]] ?? '') !== $m[2]) {
    $fbOk = FALSE;
  }
}
$check(
  $fbOk && preg_match_all('/#[0-9a-f]{6}/', $darkBlock) === count($fbVals[1]),
  'in the dark rule each colour reads a dark role, with the stock dark value of the widget script as fallback'
);
$check(
  str_contains($darkBlock, '#cw-fallback-btn {') && str_contains($darkBlock, '#cw-fallback-btn:hover {')
  && str_contains($darkBlock, '#cw-fallback-btn:focus-visible {')
  && str_contains($darkBlock, '#cw-fallback-error {') && str_contains($darkBlock, '#cw-fallback-error .cw-fe-close {')
  && str_contains($darkBlock, '#cw-fallback-error .cw-fe-close:hover {')
  && str_contains($darkBlock, '#cw-fallback-error .cw-fe-close:focus-visible {')
  && str_contains($darkBlock, '#cw-fallback-error .cw-fe-msg {'),
  'the dark rule covers the button (at rest, on hover, its focus ring), the notice, its close control (at rest, on hover, its focus ring) and its message'
);
// The notice close and the header close of the widget are one ghost icon
// Button: on hover both take the hover ground and the hover ink.
$hoverDecls = "background-color: var(--cinatra-widget-hover, ButtonFace);\n  color: var(--cinatra-widget-hover-foreground, ButtonText);";
$widgetJs = (string) file_get_contents($root . '/js/cinatra-widget.js');
$check(
  str_contains($lightCss, "#cw-fallback-error .cw-fe-close:hover {\n  " . $hoverDecls . "\n}")
  && str_contains($widgetJs, "'.cw-close:hover { background-color: var(--cinatra-widget-hover, ButtonFace); color: var(--cinatra-widget-hover-foreground, ButtonText); }',"),
  'the notice close on hover takes the same roles as the header close on hover'
);
// The other literal of the style sheet is the black of the notice shadow
// (the Toast shadow). It is not a theme value; no other colour literal may
// appear. The fallback button has no shadow: it is the outline icon Button.
preg_match_all('/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\s*\(/i', $lightCssNoRing, $lightLits);
preg_match_all('/box-shadow: (?:-?[0-9.]+(?:px)? ){2,4}rgba\(0, 0, 0, 0?\.[0-9]+\);/', $lightCss, $shadows);
$check(
  count($shadows[0]) === 1 && count($lightLits[0]) === 1,
  'outside the dark rule the only colour literals are the black of the notice shadow and the stock ring'
);
$check(
  preg_match_all('/var\(--cinatra-widget-[a-z-]+, [A-Za-z]+\)/', $lightCss) >= 8,
  'the fallback style sheet reads the widget theme with a system colour fallback'
);
$check(
  preg_match('/fill="#[0-9a-fA-F]{3,8}"/', (string) file_get_contents($root . '/cinatra.module')) === 0,
  'the fallback logo takes currentColor, not a literal'
);

echo "\n$checks checks, $failures failure(s)\n";
exit($failures === 0 ? 0 : 1);

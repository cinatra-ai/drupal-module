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
  $theme::OPTIONAL_ROLES === [
    '--cinatra-widget-ring',
    '--cinatra-widget-ring-halo',
    '--cinatra-widget-edge',
    '--cinatra-widget-ring-halo-header',
    '--cinatra-widget-hover-header',
  ]
  && $theme::optionalDarkRoles() === [
    '--cinatra-widget-dark-ring',
    '--cinatra-widget-dark-ring-halo',
    '--cinatra-widget-dark-edge',
    '--cinatra-widget-dark-ring-halo-header',
    '--cinatra-widget-dark-hover-header',
  ]
  && !in_array('--cinatra-widget-ring', $roles, TRUE),
  'the ring, the ring halo, the edge and the header halo are the optional roles, and each dark name has the dark prefix'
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
$goodAll = $head2 . ':root{' . implode(';', $decls)
  . ";--cinatra-widget-ring:#44657f;--cinatra-widget-ring-halo:#c7d1d9;--cinatra-widget-edge:#f3f3f3;--cinatra-widget-ring-halo-header:#c0cad2;--cinatra-widget-hover-header:#e7e7e7}\n"
  . '@media (prefers-color-scheme: dark){:root{' . implode(';', $darkDecls)
  . ";--cinatra-widget-ring:#8fb0cc;--cinatra-widget-ring-halo:#323c44;--cinatra-widget-edge:#222222;--cinatra-widget-ring-halo-header:#464f58;--cinatra-widget-hover-header:#2f2f2f}}\n";
$parsedAll = $theme::parse($goodAll);
$check(
  array_keys($parsedAll) === array_merge($roles, $theme::OPTIONAL_ROLES, $darkRoles, $theme::optionalDarkRoles())
  && $parsedAll['--cinatra-widget-ring-halo'] === '#c7d1d9' && $parsedAll['--cinatra-widget-dark-edge'] === '#222222'
  && $parsedAll['--cinatra-widget-ring-halo-header'] === '#c0cad2'
  && $parsedAll['--cinatra-widget-dark-ring-halo-header'] === '#464f58',
  'a body with the ring, the halo and the edge gives each of them in light and in dark, after the required roles'
);
$check(
  $theme::parse(str_replace(['--cinatra-widget-ring:#44657f;', '--cinatra-widget-ring:#8fb0cc;'], '', $goodAll))
    === array_diff_key($parsedAll, ['--cinatra-widget-ring' => 1, '--cinatra-widget-dark-ring' => 1]),
  'a body with the halo and the edge but no ring keeps them and the theme'
);
$cssAll = $theme::css($parsedAll);
$check(
  str_contains($cssAll, ';--cinatra-widget-edge:#f3f3f3;--cinatra-widget-ring-halo-header:#c0cad2;--cinatra-widget-hover-header:#e7e7e7;--cinatra-widget-dark-surface:')
  && str_contains($cssAll, ';--cinatra-widget-logo:#10101a;--cinatra-widget-ring:#44657f;--cinatra-widget-ring-halo:#c7d1d9;')
  && str_ends_with($cssAll, ';--cinatra-widget-dark-edge:#222222;--cinatra-widget-dark-ring-halo-header:#464f58;--cinatra-widget-dark-hover-header:#2f2f2f}'),
  'the ring, the halo and the edge are printed after the light roles, the dark ones after the dark roles'
);
$check(strlen($goodAll) <= $theme::MAX_BYTES, 'the full format 2 body is under the size bound');
// Each optional role on its own may be absent (an instance that cannot read
// its token, or one released before it): the theme applies, the role is left
// out, and the chrome shows its fallback.
$optionalOk = TRUE;
foreach ($theme::OPTIONAL_ROLES as $opt) {
  $cut = preg_replace('/;' . preg_quote($opt, '/') . ':#[0-9a-f]{6}(?=[;}])/', '', $goodAll);
  $cutParsed = $theme::parse($cut);
  $darkOpt = '--cinatra-widget-dark-' . substr($opt, strlen('--cinatra-widget-'));
  if (count($cutParsed) !== count($parsedAll) - 2
    || array_diff_key($parsedAll, [$opt => 1, $darkOpt => 1]) !== $cutParsed) {
    $optionalOk = FALSE;
  }
}
$check($optionalOk, 'each optional role absent on its own (format 2): the theme applies and only that role is left out');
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
$theme_css_file = (string) file_get_contents(__DIR__ . '/../css/cinatra-fallback.css');
$theme_css_code = preg_replace('#/\*.*?\*/#s', '', $theme_css_file);
// The one place for a literal: the dark rule, where each colour reads the
// dark value of the instance and falls back to the stock neutral dark value.
// Those stock values are the values of the dark rule of the widget script.
$theme_dark_block = '';
if (preg_match('/@media \(prefers-color-scheme: dark\) \{((?:[^{}]*\{[^{}]*\})+)\s*\}/', (string) $theme_css_code, $theme_dark_m) === 1) {
  $theme_dark_block = $theme_dark_m[0];
}
$theme_light_code = str_replace($theme_dark_block, '', (string) $theme_css_code);
// The literals outside the dark rule that are theme values: the stock
// neutral ring and ring halo, as the fallbacks of the focus rules.
$theme_ring_ref = 'var(--cinatra-widget-ring, #44657f)';
$theme_halo_ref = 'var(--cinatra-widget-ring-halo, #c7d1d9)';
$check(
  strpos($theme_light_code, "#cw-fallback-btn:focus-visible {\n  border-color: " . $theme_ring_ref . ";\n  outline: 3px solid " . $theme_halo_ref . ";\n  outline-offset: 0;\n}") !== FALSE
  && preg_match('/:focus-visible \{[^}]*--cinatra-widget-(?:dark-)?border/', (string) $theme_css_code) === 0,
  'the focus of the fallback button is the focus of Input and Button: a border in the ring role, a 3px halo in the ring-halo role'
);
$check(
  strpos($theme_light_code, "  font-weight: 500;\n  letter-spacing: normal;\n  text-transform: none;\n  color: inherit;\n  flex: 1;\n  min-width: 0;\n  overflow-wrap: anywhere;\n}") !== FALSE
  && strpos($theme_light_code, "  place-items: center;\n  flex-shrink: 0;\n") !== FALSE,
  'a long message wraps inside the notice row and the close never shrinks'
);
// The notice and the fallback button are in the document of the host page.
// A rule of the host for `p` or `button` reaches them unless their own rule
// (an id selector, which wins over an element selector) sets the same
// property. The fixture holds such host rules.
$theme_host_css = (string) file_get_contents(__DIR__ . '/fixtures/host-element-rules.css');
$theme_host_props = [];
preg_match_all('/^([a-z]+) \{([^}]*)\}/m', $theme_host_css, $theme_host_m, PREG_SET_ORDER);
foreach ($theme_host_m as $theme_host_rule) {
  preg_match_all('/^\s*([a-z-]+):/m', $theme_host_rule[2], $theme_host_names);
  $theme_host_props[$theme_host_rule[1]] = $theme_host_names[1];
}
$theme_own_props = function (string $selector) use ($theme_light_code): array {
  if (preg_match('/^' . preg_quote($selector, '/') . ' \{\n([^}]*)\}/m', $theme_light_code, $m) !== 1) {
    return [];
  }
  preg_match_all('/^\s*([a-z-]+):/m', $m[1], $names);
  return $names[1];
};
$theme_host_missing = [];
$theme_host_targets = [
  'p' => ['#cw-fallback-error .cw-fe-msg'],
  'button' => ['#cw-fallback-btn', '#cw-fallback-error .cw-fe-close'],
];
foreach ($theme_host_targets as $theme_el => $theme_sels) {
  foreach ($theme_sels as $theme_sel) {
    $theme_missing = array_diff($theme_host_props[$theme_el] ?? ['(no host rule)'], $theme_own_props($theme_sel));
    if ($theme_missing !== []) {
      $theme_host_missing[] = $theme_sel . ': ' . implode(', ', $theme_missing);
    }
  }
}
$check(
  count($theme_host_props) === 2 && $theme_host_missing === [],
  'a host rule for p or button does not restyle the notice text or resize the buttons: their own rules set each property of the fixture host sheet'
  . ($theme_host_missing === [] ? '' : ' (missing ' . implode('; ', $theme_host_missing) . ')')
);
$check(
  strpos($theme_light_code, "#cw-fallback-error .cw-fe-msg {\n  margin: 0;\n  padding: 0;\n  font-family: Geist, system-ui, sans-serif;\n  font-size: 13px;\n  line-height: 19.5px;\n  font-style: normal;\n") !== FALSE
  && strpos($theme_light_code, "  flex-shrink: 0;\n  box-sizing: content-box;\n  width: 13px;\n  height: 13px;\n  min-width: 0;\n  min-height: 0;\n  line-height: 0;\n  box-shadow: none;\n}") !== FALSE
  && strpos($theme_light_code, "  padding: 0;\n  margin: 0;\n  box-sizing: border-box;\n  min-width: 0;\n  min-height: 0;\n  line-height: 0;\n  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.18);\n}") !== FALSE,
  'the notice text, the notice close and the fallback button take explicit values against the host rules'
);
$check(
  strpos($theme_light_code, "  padding: 5.5px;\n  margin: -5.5px;\n") !== FALSE,
  'the notice close keeps its 13px glyph with a 24px hit area: 5.5px padding, the same negative margin on every side, so the close takes 13px of the row'
);
$check(
  strpos($theme_light_code, "#cw-fallback-error .cw-fe-close:focus-visible {\n  opacity: 1;\n  outline: 1px solid " . $theme_ring_ref . ";\n  outline-offset: 0;\n}") !== FALSE
  && preg_match('/\.cw-fe-close[^{}]*:hover/', (string) $theme_css_code) === 0
  && strpos($theme_light_code, "opacity: 0.55;") !== FALSE,
  'the notice close is the bare close of the Toast: on focus it is opaque with a 1px outline in the ring role, and it has no hover rule, light or dark'
);
$check(
  substr_count($theme_dark_block, 'border-color: var(--cinatra-widget-dark-ring, #8fb0cc);') === 1
  && substr_count($theme_dark_block, 'outline-color: var(--cinatra-widget-dark-ring-halo, #323c44);') === 1
  && substr_count($theme_dark_block, 'outline-color: var(--cinatra-widget-dark-ring, #8fb0cc);') === 1,
  'in dark the focus reads the dark ring and the dark halo, with the stock neutral dark values as fallback'
);
$check(
  strpos($theme_light_code, "background-color: var(--cinatra-widget-frame, ButtonFace);") !== FALSE
  && strpos((string) $theme_css_code, '--cinatra-widget-launcher,') === FALSE
  && strpos((string) $theme_css_code, '--cinatra-widget-dark-launcher,') === FALSE,
  'the fallback button takes the background colour (the frame role), not the launcher role'
);
$theme_light_code_noring = str_replace([$theme_ring_ref, $theme_halo_ref], '', $theme_light_code);
$check(
  $theme_dark_block !== ''
  && substr_count((string) $theme_css_code, '@media') === 1
  && preg_match('/#[0-9a-fA-F]{3,8}\b/', $theme_light_code_noring) === 0,
  'the fallback style sheet has no hex colour outside its one dark rule and the stock focus values'
);
$theme_widget_js = (string) file_get_contents(__DIR__ . '/../js/cinatra-widget.js');
preg_match_all('/(--cinatra-widget-[a-z-]+): var\(--cinatra-widget-dark-([a-z-]+), (#[0-9a-f]{6})\)/', $theme_widget_js, $theme_js_dark, PREG_SET_ORDER);
$theme_stock_dark = [];
foreach ($theme_js_dark as $theme_js_m) {
  $theme_stock_dark['--cinatra-widget-dark-' . $theme_js_m[2]] = $theme_js_m[3];
}
preg_match_all('/(?:background-color|color|border-color): ([^;]+);/', $theme_dark_block, $theme_fb_vals);
$theme_fb_ok = count($theme_fb_vals[1]) >= 8 && count($theme_stock_dark) === 15
  && ($theme_stock_dark['--cinatra-widget-dark-hover-header'] ?? '') === '#2f2f2f'
  && ($theme_stock_dark['--cinatra-widget-dark-launcher-border'] ?? '') === '#232323'
  && ($theme_stock_dark['--cinatra-widget-dark-ring-halo-header'] ?? '') === '#464f58'
  && ($theme_stock_dark['--cinatra-widget-dark-ring'] ?? '') === '#8fb0cc'
  && ($theme_stock_dark['--cinatra-widget-dark-ring-halo'] ?? '') === '#323c44'
  && ($theme_stock_dark['--cinatra-widget-dark-edge'] ?? '') === '#222222'
  && !isset($theme_stock_dark['--cinatra-widget-dark-launcher']);
foreach ($theme_fb_vals[1] as $theme_fb_val) {
  if (preg_match('/^var\((--cinatra-widget-dark-[a-z-]+), (#[0-9a-f]{6})\)$/', $theme_fb_val, $theme_fb_m) !== 1
      || ($theme_stock_dark[$theme_fb_m[1]] ?? '') !== $theme_fb_m[2]) {
    $theme_fb_ok = FALSE;
  }
}
$check(
  $theme_fb_ok && preg_match_all('/#[0-9a-f]{6}/', $theme_dark_block) === count($theme_fb_vals[1]),
  'in the dark rule each colour reads a dark role, with the stock dark value of the widget script as fallback'
);
$check(
  strpos($theme_dark_block, '#cw-fallback-btn {') !== FALSE
  && strpos($theme_dark_block, '#cw-fallback-btn:hover {') !== FALSE
  && strpos($theme_dark_block, '#cw-fallback-btn:focus-visible {') !== FALSE
  && strpos($theme_dark_block, '#cw-fallback-error {') !== FALSE
  && strpos($theme_dark_block, '#cw-fallback-error .cw-fe-icon {') !== FALSE
  && strpos($theme_dark_block, '#cw-fallback-error .cw-fe-close:focus-visible {') !== FALSE,
  'the dark rule covers the button (at rest, on hover, its focus), the notice, its icon and the focus of its close'
);
// One text in both plugins when the instance answers but the window has not
// loaded, and auto-grow adds the real header height.
$theme_fb_js = (string) file_get_contents(__DIR__ . '/../js/cinatra-fallback.js');
$check(
  strpos($theme_fb_js, '"Cinatra is reachable but the assistant has not loaded yet. Try refreshing the page."') !== FALSE
  && strpos($theme_fb_js, 'the widget has not loaded') === FALSE,
  'the not-loaded notice says the assistant has not loaded, the same text as the WordPress plugin'
);
$check(
  strpos($theme_widget_js, "var CHROME_H = 55;") !== FALSE
  && strpos($theme_widget_js, 'Math.min(height + CHROME_H, maxPanelHeight())') !== FALSE,
  'auto-grow adds the chrome around the frame (55px: the 53px header and the 1px panel edge top and bottom)'
);
// The other literal of the style sheet is the black of the notice shadow
// (the Toast shadow). It is not a theme value; no other colour literal may
// appear, except the black of the shadow of the fallback button (new: the
// launcher keeps its shadow).
preg_match_all('/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\s*\(/i', $theme_light_code_noring, $theme_light_lits);
preg_match_all('/box-shadow: (?:-?[0-9.]+(?:px)? ){2,4}rgba\(0, 0, 0, 0?\.[0-9]+\);/', $theme_light_code, $theme_shadows);
$check(
  count($theme_shadows[0]) === 2 && count($theme_light_lits[0]) === 2,
  'outside the dark rule the only colour literals are the black of the notice shadow, of the fallback button shadow, and the stock focus values'
);
// New: the launcher and the fallback button are 60px
// with a 28px mark, 24px from the bottom and the right, with their shadow. The
// notice sits 12px above the fallback button (bottom 96px). The open panel
// takes the place of the launcher.
$check(
  strpos($theme_light_code, "#cw-fallback-btn {\n  position: fixed;\n  bottom: 24px;\n  right: 24px;\n  width: 60px;\n  height: 60px;\n") !== FALSE
  && strpos($theme_light_code, "#cw-fallback-btn svg {\n  width: 28px;\n  height: 28px;\n}") !== FALSE
  && strpos($theme_light_code, "#cw-fallback-error {\n  position: fixed;\n  bottom: 96px;\n  right: 24px;\n") !== FALSE,
  'the fallback button is 60px with a 28px mark, 24px from the bottom and the right, and the notice sits 12px above it'
);
$check(
  preg_match_all('/var\(--cinatra-widget-[a-z-]+, [A-Za-z]+\)/', $theme_light_code) >= 8,
  'the fallback style sheet reads the widget theme with a system colour fallback'
);
// The notice is the Toast: one row with the icon, the one message line and
// the X close of the Toast. No title line, no text glyph.
$theme_tpl = (string) file_get_contents(__DIR__ . '/../cinatra.module');
$theme_x = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
// The script writes the reason into #cw-fe-msg, so the message stands between
// the icon and the close, in the row. The module joins the markup from strings.
$theme_markup = (string) preg_replace("/'\s*\.\s*'/", '', $theme_tpl);
$theme_row = '~<div id="cw-fallback-error"><div class="cw-fe-row"><svg class="cw-fe-icon"[^>]*>(?:(?!</svg>).)*</svg>'
  . '<p class="cw-fe-msg" id="cw-fe-msg">\' \. \$cannot_connect \. \'</p>'
  . '<button type="button" class="cw-fe-close" id="cw-fe-close"~';
$check(
  preg_match_all($theme_row, $theme_markup) === 1
  && substr_count($theme_tpl, 'id="cw-fe-msg"') === 1
  && strpos($theme_tpl, "\$cannot_connect = Html::escape((string) t('Could not connect to your Cinatra instance.'));") !== FALSE
  && strpos($theme_fb_js, 'document.getElementById("cw-fe-msg")') !== FALSE,
  'the message is in the row of the notice, after the icon and before the close'
);
$check(
  strpos($theme_tpl, 'class="cw-fe-row"') !== FALSE
  && strpos($theme_tpl, '<svg class="cw-fe-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>') !== FALSE
  && substr_count($theme_tpl, $theme_x) === 1
  && strpos($theme_tpl, 'cw-fe-title') === FALSE
  && strpos($theme_tpl, '&times;') === FALSE
  && strpos($theme_tpl, 'Cinatra is unavailable') === FALSE,
  'the notice is one Toast row: the icon, the message and the 13px X close, with no title and no text glyph'
);
$check(
  preg_match('/fill="#[0-9a-fA-F]{3,8}"/', (string) file_get_contents($root . '/cinatra.module')) === 0,
  'the fallback logo takes currentColor, not a literal'
);

echo "\n$checks checks, $failures failure(s)\n";
exit($failures === 0 ? 0 : 1);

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
// The names of the theme file, written here and not read from the module: a
// name that the module loses or misspells shows.
$roles = [
  '--cinatra-widget-surface',
  '--cinatra-widget-foreground',
  '--cinatra-widget-border',
  '--cinatra-widget-header',
  '--cinatra-widget-muted-foreground',
  '--cinatra-widget-hover',
  '--cinatra-widget-hover-foreground',
  '--cinatra-widget-frame',
  '--cinatra-widget-launcher',
  '--cinatra-widget-launcher-border',
  '--cinatra-widget-logo',
];
$decls = [];
foreach ($roles as $i => $role) {
  $decls[] = $role . ':#' . str_pad(dechex(0x101010 + $i), 6, '0', STR_PAD_LEFT);
}
$head = "/* cinatra-widget-theme format=1 pack=neutral mode=light */\n";
$good = $head . ':root{' . implode(';', $decls) . "}\n";
$parsed = $theme::parse($good);
$check(
  $parsed === array_combine($roles, [
    '#101010',
    '#101011',
    '#101012',
    '#101013',
    '#101014',
    '#101015',
    '#101016',
    '#101017',
    '#101018',
    '#101019',
    '#10101a',
  ]),
  'a good body gives each of the eleven roles with its own #rrggbb of the body'
);
$check(
  count($theme::parse($head . ':root{' . implode(';', $decls) . ";--cinatra-widget-future-role:#abcdef}\n")) === 11,
  'a role this module does not know is left out, the rest stays'
);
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
  && $theme::parse($head . ':root{' . implode(';', $decls) . ";--other:#ffffff}\n") === []
  && $theme::parse($good . 'x') === []
  && $theme::parse($good . "\n") === []
  && $theme::parse(str_replace("\n", "\r\n", $good)) === [],
  'markup, a second rule, a property of another prefix, text after the rule, a second line end and CRLF are refused'
);
$check(
  $theme::parse('') === []
  && $theme::parse('<!doctype html><html></html>') === [],
  'an empty body and an HTML page are refused'
);
// Both bodies have the form of format 2: only the size makes the difference.
$sized = static function (int $bytes) use ($decls): string {
  $start = "/* cinatra-widget-theme format=2 pack=neutral mode=light,dark */\n:root{"
    . implode(';', $decls) . "}\n@media (prefers-color-scheme: dark){:root{";
  return $start . str_repeat('x', $bytes - strlen($start) - 3) . "}}\n";
};
$check(
  strlen($sized(2048)) === 2048
  && $theme::parse($sized(2048)) === $parsed
  && $theme::parse($sized(2049)) === [],
  'a body of 2048 bytes is read, one of 2049 bytes is refused'
);
$css = $theme::css($parsed);
$check(
  $css === '#cinatra-root,#cw-fallback-btn,#cw-fallback-error{' . implode(';', $decls) . '}',
  'the rule sits on the widget host and the fallback chrome, with exactly the eleven roles, each with its value'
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
$optional = [
  '--cinatra-widget-ring',
  '--cinatra-widget-ring-halo',
  '--cinatra-widget-edge',
  '--cinatra-widget-ring-halo-header',
  '--cinatra-widget-hover-header',
];
// Declarations for these names. Each has a value of its own, so a value under
// a wrong name shows.
$values = static function (array $names, int $first, string $prefix = '--cinatra-widget-'): string {
  foreach ($names as $i => $name) {
    $names[$i] = str_replace('--cinatra-widget-', $prefix, $name) . ':#' . dechex($first + $i);
  }
  return implode(';', $names);
};
$body = static fn (array $names): string => "/* cinatra-widget-theme format=2 pack=neutral mode=light,dark */\n:root{"
  . $values($names, 0x101010) . "}\n@media (prefers-color-scheme: dark){:root{" . $values($names, 0x202020) . "}}\n";
$rule = static fn (array $names): string => '#cinatra-root,#cw-fallback-btn,#cw-fallback-error{'
  . $values($names, 0x101010) . ';' . $values($names, 0x202020, '--cinatra-widget-dark-') . '}';
$all = array_merge($roles, $optional);
$check(
  $theme::css($theme::parse($body($all))) === $rule($all),
  'an instance with the five optional colours: the rule has all sixteen, light and dark, each under its own name'
);
$check(
  $theme::css($theme::parse($body($roles))) === $rule($roles),
  'an instance without them: the rule has the eleven colours, light and dark, and no optional name'
);
$good2 = $body($roles);
$dark1 = '--cinatra-widget-surface:#202020;';
$check(
  substr_count($good2, $dark1) === 1
  && $theme::parse(str_replace('#202020', 'red</style>', $good2)) === $parsed
  && $theme::parse(str_replace($dark1, $dark1 . $dark1, $good2)) === $parsed
  && $theme::parse(str_replace($dark1, '', $good2)) === $parsed,
  'a dark value that is not a colour, a dark name twice, a dark role absent: no dark colour is taken, the light ones stay'
);
// The bodies are correct but for the version, and each of the two is read with
// its own one.
$otherVersions = [];
foreach (['', '0', '3', '9', '10', '20', '1.0', '2.0'] as $version) {
  $otherVersions[] = $theme::parse(str_replace('format=1', 'format=' . $version, $good));
  $otherVersions[] = $theme::parse(str_replace('format=2', 'format=' . $version, $good2));
}
$check(
  count($parsed) === 11
  && count($theme::parse($good2)) === 22
  && $otherVersions === array_fill(0, 16, []),
  'a body of another format version is refused, in the form of format 1 and in the form of format 2'
);
$head2 = strtok($good2, "\n") . "\n";
$check(
  $theme::parse(str_replace($head, $head2, $good)) === []
  && $theme::parse(str_replace($head2, $head, $good2)) === [],
  'the first line of one format on the rules of the other one is refused'
);
$check(
  $theme::css(array_merge($parsed, ['--cinatra-widget-ring' => 'red;}</style>'])) === $css,
  'markup in an optional colour: the rule leaves that colour out and has the others'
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
// Each declaration that can hold a colour, written here: a light colour is a
// role with a system colour as its fallback, the ring and its halo have a
// literal fallback in a focus rule, and a dark colour is a dark role with a
// literal fallback. The black of the two shadows is no role.
$colours = [
  'light' => [
    '#cw-fallback-btn' => [
      'background-color: var(--cinatra-widget-frame, ButtonFace)',
      'color: var(--cinatra-widget-logo, ButtonText)',
      'border: 1px solid var(--cinatra-widget-launcher-border, ButtonBorder)',
      'box-shadow: 0 4px 16px rgba(0, 0, 0, 0.18)',
    ],
    '#cw-fallback-btn:hover' => [
      'background-color: var(--cinatra-widget-hover, ButtonFace)',
      'color: var(--cinatra-widget-hover-foreground, ButtonText)',
    ],
    '#cw-fallback-btn:focus-visible' => [
      'border-color: var(--cinatra-widget-ring, #44657f)',
      'outline: 3px solid var(--cinatra-widget-ring-halo, #c7d1d9)',
    ],
    '#cw-fallback-error' => [
      'background-color: var(--cinatra-widget-surface, Canvas)',
      'color: var(--cinatra-widget-foreground, CanvasText)',
      'border: 1px solid var(--cinatra-widget-border, ButtonBorder)',
      'box-shadow: 0 4px 12px rgba(0, 0, 0, 0.1)',
    ],
    '#cw-fallback-error .cw-fe-icon' => [
      'color: var(--cinatra-widget-muted-foreground, CanvasText)',
    ],
    '#cw-fallback-error .cw-fe-msg' => [
      'color: inherit',
    ],
    '#cw-fallback-error .cw-fe-close' => [
      'background: none',
      'border: 0',
      'color: currentColor',
      'box-shadow: none',
    ],
    '#cw-fallback-error .cw-fe-close:focus-visible' => [
      'outline: 1px solid var(--cinatra-widget-ring, #44657f)',
    ],
  ],
  'dark' => [
    '#cw-fallback-btn' => [
      'background-color: var(--cinatra-widget-dark-frame, #0a0a0a)',
      'color: var(--cinatra-widget-dark-logo, #fafafa)',
      'border-color: var(--cinatra-widget-dark-launcher-border, #232323)',
    ],
    '#cw-fallback-btn:hover' => [
      'background-color: var(--cinatra-widget-dark-hover, #262626)',
      'color: var(--cinatra-widget-dark-hover-foreground, #fafafa)',
    ],
    '#cw-fallback-btn:focus-visible' => [
      'border-color: var(--cinatra-widget-dark-ring, #8fb0cc)',
      'outline-color: var(--cinatra-widget-dark-ring-halo, #323c44)',
    ],
    '#cw-fallback-error' => [
      'background-color: var(--cinatra-widget-dark-surface, #171717)',
      'color: var(--cinatra-widget-dark-foreground, #fafafa)',
      'border-color: var(--cinatra-widget-dark-border, #2e2e2e)',
    ],
    '#cw-fallback-error .cw-fe-icon' => [
      'color: var(--cinatra-widget-dark-muted-foreground, #a1a1a1)',
    ],
    '#cw-fallback-error .cw-fe-close:focus-visible' => [
      'outline-color: var(--cinatra-widget-dark-ring, #8fb0cc)',
    ],
  ],
];
// The properties that hold no colour. Each other property counts as a colour.
$plain = explode(' ', 'align-items border-radius bottom box-sizing cursor display flex '
  . 'flex-shrink font font-display font-family font-size font-style '
  . 'font-weight gap height justify-content letter-spacing line-height '
  . 'margin min-height min-width opacity outline-offset overflow-wrap '
  . 'padding place-items position right src text-transform transition '
  . 'width z-index');
// The dark block has to be the last thing in the style sheet, with each dark
// rule inside it: a rule after it would win over the dark ones. Without such a
// block all rules count as light. A part that is not a plain rule stands in the
// result as it is.
$readColours = static function (string $css) use ($plain): array {
  $found = [];
  $block = '/^(.*)@media \(prefers-color-scheme: dark\) \{((?:[^{}]*\{[^{}]*\})*)\s*\}\s*$/s';
  $sheet = preg_match($block, $css, $parts)
    ? ['light' => $parts[1], 'dark' => $parts[2]]
    : ['light' => $css];
  foreach ($sheet as $mode => $part) {
    $rule = '/([^{}]+)\{([^{}]*)\}/';
    preg_match_all($rule, $part, $rules, PREG_SET_ORDER);
    foreach ($rules as [, $selector, $declarations]) {
      foreach (array_filter(array_map('trim', explode(';', $declarations))) as $declaration) {
        if (!in_array(trim(explode(':', $declaration)[0]), $plain, TRUE)) {
          $found[$mode][trim($selector)][] = $declaration;
        }
      }
    }
    $rest = trim((string) preg_replace($rule, '', $part));
    if ($rest !== '') {
      $found[$mode]['not read'] = $rest;
    }
  }
  return $found;
};
$check(
  preg_match_all('/@[^{;]+/', $fallbackCss, $atRules) === 2
  && array_map('trim', $atRules[0]) === ['@font-face', '@media (prefers-color-scheme: dark)'],
  'the fallback style sheet has one @media block, for dark, and no other at-rule but the font'
);
$check(
  $readColours($fallbackCss) === $colours,
  'the colours of the fallback style sheet are the expected ones: each in its rule, with its role and its fallback'
);
// The read must see each fault, or the check above proves nothing.
foreach ([
  'the ring literal on the button at rest' => [
    'border: 1px solid var(--cinatra-widget-launcher-border, ButtonBorder);',
    'border: 1px solid var(--cinatra-widget-launcher-border, ButtonBorder); border-color: var(--cinatra-widget-ring, #44657f);',
  ],
  'the ring literal as a ground in a focus rule' => [
    'outline: 3px solid var(--cinatra-widget-ring-halo, #c7d1d9);',
    'outline: 3px solid var(--cinatra-widget-ring-halo, #c7d1d9); background-color: var(--cinatra-widget-ring, #44657f);',
  ],
  'a misspelled dark role' => [
    'var(--cinatra-widget-dark-muted-foreground, #a1a1a1)',
    'var(--cinatra-widget-dark-mutted-foreground, #a1a1a1)',
  ],
  'the dark ground role as the dark text' => [
    'color: var(--cinatra-widget-dark-foreground, #fafafa)',
    'color: var(--cinatra-widget-dark-surface, #171717)',
  ],
  'a colour property outside the list' => [
    'cursor: pointer;',
    'cursor: pointer; caret-color: red;',
  ],
  'a coloured shadow' => [
    '0 4px 16px rgba(0, 0, 0, 0.18)',
    '0 4px 16px rgba(255, 0, 0, 0.18)',
  ],
] as $label => [$right, $fault]) {
  $changed = str_replace($right, $fault, $fallbackCss);
  $check(
    $changed !== $fallbackCss && $readColours($changed) !== $colours,
    "positive control: the read sees $label"
  );
}
foreach ([
  'the end of the dark block after its first rule' => preg_replace(
    ['/\}\s*\}\s*$/', '/(@media[^{]*\{[^{}]*\{[^{}]*\})/'],
    ["}\n", "$1\n}"],
    $fallbackCss
  ),
  'the dark block before the light rules' => preg_replace(
    '/^(.*)(@media.*)$/s',
    '$2$1',
    $fallbackCss
  ),
  'a light rule after the dark block' => $fallbackCss
    . '#cw-fallback-btn { color: var(--cinatra-widget-logo, ButtonText); }',
] as $label => $changed) {
  $check(
    substr_count($changed, '{') === substr_count($changed, '}')
    && $changed !== $fallbackCss && $readColours($changed) !== $colours,
    "positive control: the read sees $label"
  );
}
$moduleSource = (string) file_get_contents($root . '/cinatra.module');
$check(
  substr_count($moduleSource, 'id="cinatra-root"') === 1
  && str_contains($moduleSource, "\$html = '<div id=\"cinatra-root\"></div>'"),
  'the element that holds the window has no attribute that hides it'
);
$check(
  preg_match('/fill="#[0-9a-fA-F]{3,8}"/', $moduleSource) === 0,
  'the fallback logo takes currentColor, not a literal'
);

echo "\n$checks checks, $failures failure(s)\n";
exit($failures === 0 ? 0 : 1);
